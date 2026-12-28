"""Live API test: the deployed GET /users/me with real Cognito tokens. Opt-in only.

Run by the live-api-test job in ci-backend.yml after a deploy, or by hand:

    SUBLETNU_LIVE_API=1 pytest test/integration/test_api_live.py

Needs no AWS credentials and no database connection, only HTTPS to Cognito and the API.
Required env:
  LIVE_API_URL           The ApiUrl stack output, no trailing slash.
  LIVE_COGNITO_DOMAIN    The CognitoDomainUrl stack output (https://<prefix>.auth.<region>.amazoncognito.com).
  LIVE_CLIENT_ID         The ApiTestClientId stack output.
  LIVE_REFRESH_TOKEN     Refresh token for a domain-valid test user (runbook: docs/onboarding/backend.md).
Optional env:
  LIVE_EXPIRED_ACCESS_TOKEN   An access token past its 1 h life; the expired-token case skips without it.

The repo and its CI logs are public, so nothing here prints a token, an email or a response body. Failures raise a fixed
label through expect(), never an assert on a value, so pytest's assertion introspection has nothing sensitive to show.
"""
import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request

import pytest

pytestmark = pytest.mark.skipif(
    os.environ.get('SUBLETNU_LIVE_API') != '1',
    reason='opt-in: set SUBLETNU_LIVE_API=1 to call the deployed API',
)

REFRESH_FAILED = 'test refresh token expired or revoked'
REQUIRED_SCOPE = 'openid'
# The shared User type (packages/shared/src/types.ts). Update both together: this test is the wire-contract check.
USER_FIELDS = {'id', 'displayName', 'fullName', 'email', 'campusId'}
REQUEST_TIMEOUT_SECONDS = 15


def expect(condition: bool, label: str) -> None:
    """Fails with a fixed label and no traceback, so no value ever reaches the output.

    Input: `condition` (bool), `label` (str)
    Returns: `None`
    """
    if not condition:
        pytest.fail(label, pytrace=False)


def required_env(name: str) -> str:
    """Reads a required env var; fails naming the variable, never its value.

    Input: `name` (str)
    Returns: `str`: the value
    """
    value = os.environ.get(name)
    expect(bool(value), f'{name} is required for the live API test')
    return value


def jwt_claims(token: str) -> dict:
    """Decodes a JWT payload without verifying it.

    Input: `token` (str)
    Returns: `dict`: the claims
    """
    payload = token.split('.')[1]
    return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))


def send(request: urllib.request.Request) -> tuple[int, dict, str]:
    """Sends a request and returns the answer without echoing anything on an HTTP error.

    Input: `request` (urllib.request.Request)
    Returns: `tuple[int, dict, str]`: (status, lower-cased headers, body)
    """
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode()
    except (urllib.error.URLError, TimeoutError):
        pytest.fail('network error reaching Cognito or the API', pytrace=False)


def get_me(token: str | None) -> tuple[int, dict, str]:
    """GETs /users/me, with a bearer token when one is given.

    Input: `token` (str | None)
    Returns: `tuple[int, dict, str]`: (status, lower-cased headers, body)
    """
    headers = {'Authorization': f'Bearer {token}'} if token is not None else {}
    return send(urllib.request.Request(f"{required_env('LIVE_API_URL')}/users/me", headers=headers))


def parse_json(body: str) -> dict:
    """Parses a JSON object body; fails with a fixed label when it is not one.

    Input: `body` (str)
    Returns: `dict`: the parsed body
    """
    try:
        parsed = json.loads(body)
    except ValueError:
        pytest.fail('response body is not JSON', pytrace=False)
    expect(isinstance(parsed, dict), 'response body is not a JSON object')
    return parsed


@pytest.fixture(scope='module')
def tokens() -> dict:
    """Fresh tokens from the refresh-token grant, the same call the frontend makes.

    Returns: `dict`: {'access': str, 'id': str}
    """
    form = urllib.parse.urlencode({
        'grant_type': 'refresh_token',
        'client_id': required_env('LIVE_CLIENT_ID'),
        'refresh_token': required_env('LIVE_REFRESH_TOKEN'),
    }).encode()
    request = urllib.request.Request(
        f"{required_env('LIVE_COGNITO_DOMAIN')}/oauth2/token",
        data=form,
        headers={'Content-Type': 'application/x-www-form-urlencoded'},
        method='POST',
    )
    status, _, body = send(request)
    if status != 200:
        pytest.fail(f'{REFRESH_FAILED} (token endpoint status {status})' if status in (400, 401) else f'token endpoint failed (status {status})', pytrace=False)
    parsed = parse_json(body)
    expect('access_token' in parsed and 'id_token' in parsed, 'token endpoint response lacks access_token or id_token')
    return {'access': parsed['access_token'], 'id': parsed['id_token']}


def test_access_token_carries_openid_scope_and_email(tokens: dict) -> None:
    claims = jwt_claims(tokens['access'])
    expect(claims.get('token_use') == 'access', 'access token has token_use=access')
    expect(REQUIRED_SCOPE in str(claims.get('scope', '')).split(), 'access token carries the openid scope')
    expect(isinstance(claims.get('email'), str) and claims['email'] != '', 'access token carries an email claim')


def test_valid_access_token_returns_own_user(tokens: dict) -> None:
    status, headers, body = get_me(tokens['access'])
    expect(status == 200, f'valid access token: expected 200, got {status}')
    expect(headers.get('cache-control') == 'no-store', 'response has cache-control: no-store')
    user = parse_json(body)
    expect(set(user) == USER_FIELDS, f'response fields are exactly {sorted(USER_FIELDS)}')
    expect(user['email'] == jwt_claims(tokens['access'])['email'], 'response email equals the token email')


def test_same_user_gets_the_same_id_twice(tokens: dict) -> None:
    first_status, _, first_body = get_me(tokens['access'])
    second_status, _, second_body = get_me(tokens['access'])
    expect(first_status == 200 and second_status == 200, 'both calls return 200')
    expect(parse_json(first_body)['id'] == parse_json(second_body)['id'], 'both calls return the same id')


def test_no_token_is_rejected_by_the_gateway() -> None:
    status, _, body = get_me(None)
    expect(status == 401, f'no token: expected 401, got {status}')
    expect(parse_json(body) == {'message': 'Unauthorized'}, "no token: body is the Gateway's Unauthorized message")


def test_garbage_token_is_rejected_by_the_gateway() -> None:
    status, _, body = get_me('not-a-jwt')
    expect(status == 401, f'garbage token: expected 401, got {status}')
    expect(parse_json(body) == {'message': 'Unauthorized'}, "garbage token: body is the Gateway's Unauthorized message")


def test_tampered_signature_is_rejected_by_the_gateway(tokens: dict) -> None:
    header, payload, signature = tokens['access'].split('.')
    tampered = '.'.join([header, payload, ('A' if signature[0] != 'A' else 'B') + signature[1:]])
    status, _, body = get_me(tampered)
    expect(status == 401, f'tampered signature: expected 401, got {status}')
    expect(parse_json(body) == {'message': 'Unauthorized'}, "tampered signature: body is the Gateway's Unauthorized message")


def test_id_token_is_rejected_by_the_gateway_for_lacking_the_scope(tokens: dict) -> None:
    status, _, body = get_me(tokens['id'])
    expect(status == 403, f'ID token: expected 403, got {status}')
    expect(parse_json(body) == {'message': 'Forbidden'}, "ID token: body is the Gateway's Forbidden message")


def test_expired_access_token_is_rejected_by_the_gateway() -> None:
    expired = os.environ.get('LIVE_EXPIRED_ACCESS_TOKEN')
    if not expired:
        pytest.skip('set LIVE_EXPIRED_ACCESS_TOKEN to an access token older than 1 h to run this case')
    status, _, body = get_me(expired)
    expect(status == 401, f'expired token: expected 401, got {status}')
    expect(parse_json(body) == {'message': 'Unauthorized'}, "expired token: body is the Gateway's Unauthorized message")
