#!/usr/bin/env bash
# Compares Cognito users with active users rows and lists the mismatches by Cognito
# sub. A Cognito user with no row is a missed provisioning (PostConfirmation failed
# and Cognito kept the user). Once the API's ensure-user healing exists (HANDOFF 2),
# this only catches users who signed in and never made an API call afterwards.
# Never prints emails or names. Works with macOS bash 3.2.
#
# Usage: scripts/reconcile-users.sh [--counts-only] <dev|prod>
#        scripts/reconcile-users.sh --check-conflict <sub> <dev|prod>
#   --counts-only     counts only (for public CI logs)
#   --check-conflict  triage an AccountEmailConflict alarm (ADR 10): is the blocking
#                     row's sub (conflicting_sub= in ProvisionUserFn's log) still a
#                     Cognito user? GONE = stale leftover; LIVE = both identities exist.
# Exit: 0 when everything matches (or GONE), 1 on any mismatch or error, 2 on bad
# usage, 3 when --check-conflict finds the sub LIVE.
# Needs SubletNU-Reconcile-<env> deployed (CI deploys it) and AWS CLI credentials;
# --check-conflict needs only the user pool.
set -euo pipefail
set -f
export LC_ALL=C

REGION=us-east-2
SUB_PATTERN='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# Prints a CloudFormation stack output, or nothing if the stack doesn't exist.
# Input: stack name, output key. Exits on any other AWS error (e.g. expired credentials).
stack_output() {
  local output
  if ! output=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$1" \
      --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text 2>&1); then
    [[ "$output" == *"does not exist"* ]] && return 0
    echo "AWS error reading $1: $output" >&2
    exit 1
  fi
  [[ "$output" != None ]] && printf '%s' "$output"
  return 0
}

# Exits unless every line of a file is a lowercase UUID. Input: file, source label.
require_subs() {
  if grep -Evq "$SUB_PATTERN" "$1"; then
    echo "Unexpected value in the $2 list; stopping." >&2
    exit 1
  fi
}

usage() {
  echo "Usage: $0 [--counts-only] <dev|prod>" >&2
  echo "       $0 --check-conflict <sub> <dev|prod>" >&2
  exit 2
}

counts_only=false
conflict_sub=
if [[ "${1:-}" == --counts-only ]]; then
  counts_only=true
  shift
elif [[ "${1:-}" == --check-conflict ]]; then
  conflict_sub="${2:-}"
  [[ "$conflict_sub" =~ $SUB_PATTERN ]] || usage
  shift 2
fi
environment="${1:-}"
[[ "$environment" == dev || "$environment" == prod ]] || usage

pool_id=$(stack_output "SubletNU-Auth-$environment" UserPoolId)
if [[ -z "$pool_id" ]]; then
  echo "SubletNU-Auth-$environment isn't deployed." >&2
  exit 1
fi

if [[ -n "$conflict_sub" ]]; then
  # A disabled user still exists, so it counts as LIVE.
  enabled=$(aws cognito-idp list-users --region "$REGION" --user-pool-id "$pool_id" \
    --filter "sub = \"$conflict_sub\"" --query 'Users[0].Enabled' --output text)
  case "$enabled" in
    None) echo "GONE: $conflict_sub is not a Cognito user. Stale leftover row; fast-track (ADR 10)."; exit 0 ;;
    True) echo "LIVE: $conflict_sub is an enabled Cognito user. Both identities exist; full review (ADR 10)."; exit 3 ;;
    False) echo "LIVE (disabled): $conflict_sub is a disabled Cognito user. Both identities exist; full review (ADR 10)."; exit 3 ;;
    *) echo "Unexpected list-users result; stopping." >&2; exit 1 ;;
  esac
fi

function_name=$(stack_output "SubletNU-Reconcile-$environment" UsersSubsListFunctionName)
if [[ -z "$function_name" ]]; then
  echo "SubletNU-Reconcile-$environment isn't deployed." >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# After 14 idle days Lambda reclaims a VPC function's network interface and marks
# it Inactive; the next invoke fails and starts recreating it. Wake it first.
state=$(aws lambda get-function-configuration --region "$REGION" --function-name "$function_name" \
  --query State --output text)
if [[ "$state" == Inactive ]]; then
  echo "Waking $function_name (Inactive after 14 idle days)..."
  aws lambda invoke --region "$REGION" --function-name "$function_name" "$work/wake.json" >/dev/null 2>&1 || true
  aws lambda wait function-active-v2 --region "$REGION" --function-name "$function_name"
fi

# The CLI follows list-users pagination itself.
aws cognito-idp list-users --region "$REGION" --user-pool-id "$pool_id" --attributes-to-get sub \
  --query 'Users[].Attributes[?Name==`sub`].Value[]' --output text \
  | tr '\t' '\n' | sed -e '/^$/d' -e '/^None$/d' | sort > "$work/cognito"

function_error=$(aws lambda invoke --region "$REGION" --function-name "$function_name" \
  --query FunctionError --output text "$work/db.json")
if [[ "$function_error" != None ]]; then
  echo "$function_name failed. Check its CloudWatch logs." >&2
  exit 1
fi
python3 -I -c 'import json, sys; print("\n".join(json.load(open(sys.argv[1]))["subs"]))' "$work/db.json" \
  | sed '/^$/d' | sort > "$work/db"

require_subs "$work/cognito" Cognito
require_subs "$work/db" users
comm -23 "$work/cognito" "$work/db" > "$work/no_row"
comm -13 "$work/cognito" "$work/db" > "$work/no_cognito"

echo "Cognito users:             $(wc -l < "$work/cognito" | tr -d ' ')"
echo "Active users rows:         $(wc -l < "$work/db" | tr -d ' ')"
echo "Cognito users with no row: $(wc -l < "$work/no_row" | tr -d ' ')"
echo "Rows with no Cognito user: $(wc -l < "$work/no_cognito" | tr -d ' ')"

if [[ "$counts_only" != true ]]; then
  if [[ -s "$work/no_row" ]]; then
    echo "Cognito subs with no users row:"
    sed 's/^/  /' "$work/no_row"
  fi
  if [[ -s "$work/no_cognito" ]]; then
    echo "users rows whose sub has no Cognito user:"
    sed 's/^/  /' "$work/no_cognito"
  fi
fi

[[ ! -s "$work/no_row" && ! -s "$work/no_cognito" ]]
