"""Tier 1 (pure unit): Pre Token Generation adds email and name to the access token. No AWS, no network."""
import pytest

import post_confirmation
import pre_token_generation as trigger


def token_event(attributes: dict[str, str], source: str = 'TokenGeneration_HostedAuth') -> dict:
    """Builds a minimal V2 event.

    Input: `attributes` (dict[str, str]), `source` (str)
    Returns: `dict`: event dict
    """
    return {'version': '2', 'triggerSource': source, 'request': {'userAttributes': attributes}, 'response': {}}


def added_claims(event: dict) -> dict:
    """The claims the trigger asked Cognito to add to the access token.

    Input: `event` (dict)
    Returns: `dict`
    """
    return event['response']['claimsAndScopeOverrideDetails']['accessTokenGeneration']['claimsToAddOrOverride']


@pytest.mark.parametrize('source', ['TokenGeneration_HostedAuth', 'TokenGeneration_RefreshTokens'])
def test_adds_email_and_name_on_sign_in_and_refresh(source: str) -> None:
    event = token_event({'email': 'ag2021@u.northwestern.edu', 'email_verified': 'true', 'name': 'Ada Gray'}, source)
    assert added_claims(trigger.lambda_handler(event, None)) == {'email': 'ag2021@u.northwestern.edu', 'name': 'Ada Gray'}


def test_name_falls_back_to_given_and_family_name() -> None:
    event = token_event({'email': 'ag@u.northwestern.edu', 'email_verified': 'true', 'given_name': 'Ada', 'family_name': 'Gray'})
    assert added_claims(trigger.lambda_handler(event, None))['name'] == 'Ada Gray'


def test_no_name_adds_only_email() -> None:
    assert added_claims(trigger.lambda_handler(token_event({'email': 'ag@u.northwestern.edu', 'email_verified': 'true'}), None)) == {'email': 'ag@u.northwestern.edu'}


@pytest.mark.parametrize('attributes', [{}, {'email': ''}, {'email': '   ', 'email_verified': 'true', 'name': 'Ada Gray'}])
def test_missing_or_blank_email_is_never_added(attributes: dict[str, str]) -> None:
    claims = trigger.lambda_handler(token_event(attributes), None)['response'].get('claimsAndScopeOverrideDetails', {})
    assert 'email' not in claims.get('accessTokenGeneration', {}).get('claimsToAddOrOverride', {})


@pytest.mark.parametrize('verified', ['false', '', None])
def test_unverified_email_is_never_added(verified: str | None) -> None:
    attributes = {'email': 'ag@u.northwestern.edu', 'name': 'Ada Gray'}
    if verified is not None:
        attributes['email_verified'] = verified
    claims = added_claims(trigger.lambda_handler(token_event(attributes), None))
    assert claims == {'name': 'Ada Gray'}


def test_does_not_touch_the_id_token() -> None:
    response = trigger.lambda_handler(token_event({'email': 'ag@u.northwestern.edu', 'email_verified': 'true', 'name': 'Ada Gray'}), None)['response']
    assert 'idTokenGeneration' not in response['claimsAndScopeOverrideDetails']


def test_name_is_capped() -> None:
    long_name = 'x' * 500
    assert len(added_claims(trigger.lambda_handler(token_event({'email': 'a@u.northwestern.edu', 'email_verified': 'true', 'name': long_name}), None))['name']) == trigger.MAX_NAME_LENGTH


@pytest.mark.parametrize('attributes', [
    {'name': '  Ada Gray  '},
    {'given_name': 'Ada', 'family_name': 'Gray'},
    {'given_name': 'Ada'},
    {'name': '', 'family_name': 'Gray'},
    {},
])
def test_derive_full_name_matches_post_confirmation(attributes: dict[str, str]) -> None:
    assert trigger.derive_full_name(attributes) == post_confirmation.derive_full_name(attributes)
