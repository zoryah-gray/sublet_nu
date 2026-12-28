#!/usr/bin/env bash
# Deletes one test user from the dev users table, then from the dev Cognito pool.
# DB first: a failure after it leaves a Cognito user with no row, which a rerun fixes;
# the other order leaves a row that blocks re-provisioning (UNIQUE email).
# Safe to rerun. Dev only: stack names are fixed to -dev. Works with macOS bash 3.2.
#
# Usage: scripts/reset-test-user.sh [--yes] <email>
# Needs SubletNU-TestUserReset-dev deployed (lib/one-time-stacks/test-user-reset-stack.ts) and AWS CLI credentials.
set -euo pipefail
# No filename expansion anywhere; ASCII-only character ranges and lowercasing.
set -f
export LC_ALL=C

REGION=us-east-2
RESET_STACK=SubletNU-TestUserReset-dev
AUTH_STACK=SubletNU-Auth-dev
# ASCII allowlist, identical to users_delete_one.py. Keeps the JSON payload and the
# Cognito filter injection-free, and both sides lowercase the same way.
EMAIL_PATTERN='^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}$'
EMAIL_MAX_LENGTH=254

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

yes=false
if [[ "${1:-}" == --yes ]]; then
  yes=true
  shift
fi
email=$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')
if (( ${#email} > EMAIL_MAX_LENGTH )) || [[ ! "$email" =~ $EMAIL_PATTERN ]]; then
  echo "Usage: $0 [--yes] <email>" >&2
  exit 2
fi

# Fails fast on missing or expired credentials, and names the account for the prompt.
account=$(aws sts get-caller-identity --query Account --output text)
function_name=$(stack_output "$RESET_STACK" UsersDeleteOneFunctionName)
pool_id=$(stack_output "$AUTH_STACK" UserPoolId)
if [[ -z "$function_name" ]]; then
  echo "$RESET_STACK isn't deployed. From apps/backend:" >&2
  echo "  npx cdk deploy $RESET_STACK -c environment=dev -c testUserReset=true" >&2
  exit 1
fi
if [[ -z "$pool_id" ]]; then
  echo "Couldn't read UserPoolId from $AUTH_STACK." >&2
  exit 1
fi

if [[ "$yes" != true ]]; then
  if [[ ! -t 0 ]]; then
    echo "Not a terminal; pass --yes to confirm." >&2
    exit 2
  fi
  read -r -p "Delete $email from the dev users table and pool $pool_id (account $account)? [y/N] " answer
  [[ "$answer" == y || "$answer" == Y ]] || { echo "Cancelled."; exit 1; }
fi

result=$(mktemp)
trap 'rm -f "$result"' EXIT

echo "1/2 Deleting the users row..."
function_error=$(aws lambda invoke --region "$REGION" --function-name "$function_name" \
  --cli-binary-format raw-in-base64-out --payload "{\"email\":\"$email\"}" \
  --query FunctionError --output text "$result")
if [[ "$function_error" != None ]]; then
  echo "UsersDeleteOneFn failed. Cognito untouched; rerunning is safe. Check its CloudWatch logs." >&2
  exit 1
fi
status=$(sed -nE 's/.*"status": *"([a-z_]+)".*/\1/p' "$result")
case "$status" in
  deleted)        echo "    deleted" ;;
  not_found)      echo "    no row (already deleted)" ;;
  has_dependents) echo "User has sublets, requests or messages; nothing deleted. Cognito untouched." >&2; exit 1 ;;
  *)              echo "Unexpected response from UsersDeleteOneFn. Cognito untouched." >&2; exit 1 ;;
esac

echo "2/2 Deleting the Cognito user..."
# Captured first, not read through < <(...): a failed lookup must stop the script,
# not look like "no Cognito user".
usernames=$(aws cognito-idp list-users --region "$REGION" --user-pool-id "$pool_id" \
  --filter "email = \"$email\"" --query 'Users[].Username' --output text | tr '\t' '\n')
count=0
# One username per line; read -r keeps each value literal.
while IFS= read -r username; do
  [[ -z "$username" || "$username" == None ]] && continue
  aws cognito-idp admin-delete-user --region "$REGION" --user-pool-id "$pool_id" --username "$username"
  count=$((count + 1))
done <<< "$usernames"
if (( count == 0 )); then
  echo "    no Cognito user (already deleted)"
else
  echo "    deleted $count Cognito user(s)"
fi

echo "Done. Destroy the stack when you're finished testing:"
echo "  npx cdk destroy $RESET_STACK -c environment=dev -c testUserReset=true"
