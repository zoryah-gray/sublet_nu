"""Cognito Pre Token Generation trigger (event V2_0): puts email and name in the access token.

Access tokens carry no user attributes, and the API needs them to provision a missing users
row. Runs on every sign-in and every token refresh. Standard library only, outside the VPC,
no database: it must finish well inside Cognito's 5 s limit.
"""

# Standard-library-only duplicate of derive_full_name in post_confirmation.py (that module
# imports psycopg2, which this unbundled function doesn't ship). test_pre_token_generation.py
# asserts the two agree.
MAX_NAME_LENGTH = 200


def derive_full_name(attributes: dict[str, str]) -> str | None:
    """Full name from Google claims: `name`, else `given_name family_name`.

    Input: Cognito userAttributes. Output: the name, or None if absent.
    """
    name = attributes.get('name', '').strip()
    if name:
        return name
    joined = ' '.join(
        part for part in (attributes.get('given_name', '').strip(), attributes.get('family_name', '').strip()) if part
    )
    return joined or None


def lambda_handler(event: dict, context: object) -> dict:
    """Adds `email` and `name` to the access token's claims.

    Input: Cognito trigger event, Lambda context. Output: the same event with
    response.claimsAndScopeOverrideDetails set. A missing or unverified email adds nothing (never
    an empty or invented one), so the API rejects the token instead of provisioning a row from an
    address nobody proved they own. pre_sign_up.py checks email_verified at sign-up only;
    federated attributes re-sync from Google on later sign-ins, so it is checked here too.
    The domain rule is not repeated: ensure_user() refuses a domain with no campus.
    """
    attributes = event['request'].get('userAttributes', {})
    claims: dict[str, str] = {}
    email = attributes.get('email', '').strip()
    if email and attributes.get('email_verified') == 'true':
        claims['email'] = email
    name = derive_full_name(attributes)
    if name:
        claims['name'] = name[:MAX_NAME_LENGTH]
    if claims:
        event['response']['claimsAndScopeOverrideDetails'] = {
            'accessTokenGeneration': {'claimsToAddOrOverride': claims},
        }
    # Keys only; the values are PII.
    print(f"PreTokenGeneration added claims: {sorted(claims.keys())}")
    return event
