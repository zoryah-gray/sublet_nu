#!/usr/bin/env bash
# Post-deploy smoke test for GET /users/me. Run by hand after `cdk deploy SubletNU-Api-dev`.
# Proves what unit tests can't: Gateway rejects bad tokens with zero Lambda invocations, and
# the Lambda itself rejects an ID token.
#
# Env (tokens go in the environment, never argv, so they stay out of `ps` and shell history):
#   API_URL        the ApiUrl output of SubletNU-Api-<env>, no trailing slash
#   ACCESS_TOKEN   a current Cognito access token for a test user
#   ID_TOKEN       that user's current ID token
#   FUNCTION_NAME  UsersFn's physical name (CloudFormation output / console), for the invocation count.
#                  Nothing else may call the dev API during the run: the check is "zero invocations".
#   AWS_REGION     us-east-2 (default)
# Needs curl, and the AWS CLI for the invocation check (skipped if FUNCTION_NAME is unset).
set -euo pipefail

: "${API_URL:?set API_URL}" "${ACCESS_TOKEN:?set ACCESS_TOKEN}" "${ID_TOKEN:?set ID_TOKEN}"
REGION="${AWS_REGION:-us-east-2}"
failures=0

# Prints the HTTP status of GET /users/me. Input: an optional bearer token ('' sends none).
status_of() {
  if [ -n "$1" ]; then
    # The header goes in on stdin (-H @-, curl 7.55+): a -H argument would show the token in `ps`.
    printf 'Authorization: Bearer %s\n' "$1" | curl -s -o /dev/null -w '%{http_code}' -H @- "$API_URL/users/me"
  else
    curl -s -o /dev/null -w '%{http_code}' "$API_URL/users/me"
  fi
}

# Prints UsersFn's total Invocations from a fixed start time until now, summing every
# datapoint (one window, read once: AR-15). Input: start time, ISO 8601 UTC.
invocations_since() {
  aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/Lambda --metric-name Invocations \
    --dimensions "Name=FunctionName,Value=$FUNCTION_NAME" --statistics Sum --period 60 \
    --start-time "$1" --end-time "$(date -u +%FT%TZ)" \
    --query 'sum(Datapoints[].Sum)' --output text
}

# Compares an observed status with the expected one. Input: label, expected, observed.
check() {
  if [ "$2" = "$3" ]; then echo "ok   $1 -> $3"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}

# A tampered token: valid shape, signature will not verify.
TAMPERED="${ACCESS_TOKEN%.*}.AAAA"

# The window starts here, just before the calls Gateway must reject.
window_start="$(date -u +%FT%TZ)"

check "no token (Gateway)" 401 "$(status_of '')"
check "tampered signature (Gateway)" 401 "$(status_of "$TAMPERED")"
check "garbage token (Gateway)" 401 "$(status_of 'not-a-jwt')"

if [ -n "${FUNCTION_NAME:-}" ]; then
  echo "Waiting 200 s for CloudWatch (it lags 1-3 min) to show whether those three calls reached the Lambda..."
  sleep 200
  total="$(invocations_since "$window_start")"
  # CloudWatch prints floats ("3.0") or "None"; bash arithmetic can't, so awk does it (AR-14).
  count="$(awk -v t="$total" 'BEGIN { if (t == "None") t = 0; printf "%d", t }')"
  check "Gateway-rejected calls invoked UsersFn 0 times" 0 "$count"
fi

check "ID token (rejected inside the Lambda)" 401 "$(status_of "$ID_TOKEN")"
check "access token" 200 "$(status_of "$ACCESS_TOKEN")"

[ "$failures" -eq 0 ] && echo "All checks passed." || { echo "$failures check(s) failed."; exit 1; }
