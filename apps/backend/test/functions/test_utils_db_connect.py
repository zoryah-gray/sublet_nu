"""get_db_connection's db-connect timing log, with psycopg2.connect and the IAM token faked."""
import importlib
import json

import psycopg2
import pytest

import utils


@pytest.fixture
def fresh_utils(monkeypatch: pytest.MonkeyPatch):
    """Reloads utils (so the container starts cold) with token signing and connect stubbed. Yields the module."""
    module = importlib.reload(utils)
    monkeypatch.setattr(module, 'get_auth_token', lambda: 'iam-token-secret')
    monkeypatch.setattr(module.psycopg2, 'connect', lambda **kwargs: object())
    yield module
    importlib.reload(utils)


def logged_events(capsys) -> list[dict]:
    """Parses every printed line as JSON.

    Input: `capsys` (untyped)
    Returns: `list[dict]`: list of log objects
    """
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def test_logs_numbers_only_and_cold_only_on_the_first_connection(fresh_utils, capsys) -> None:
    """The first call is cold, later ones warm; each log has exactly the four keys."""
    fresh_utils.get_db_connection()
    fresh_utils.get_db_connection()
    first, second = logged_events(capsys)
    assert set(first) == {'event', 'token_ms', 'connect_ms', 'cold'}
    assert first['event'] == 'db-connect'
    assert isinstance(first['token_ms'], int) and isinstance(first['connect_ms'], int)
    assert first['cold'] is True and second['cold'] is False


def test_never_logs_the_token_or_connection_details(fresh_utils, capsys) -> None:
    """Only numbers and the cold flag reach the log: no token, host or user."""
    fresh_utils.get_db_connection()
    out = capsys.readouterr().out
    assert 'iam-token-secret' not in out
    assert 'host' not in out and 'user' not in out


def test_failed_connection_logs_nothing_and_stays_cold(fresh_utils, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    """A failed connect prints nothing here (callers log it), and the next success still counts as cold."""
    def refuse(**kwargs):
        """Fails like an unreachable database."""
        raise fresh_utils.psycopg2.OperationalError('timeout expired')
    monkeypatch.setattr(fresh_utils.psycopg2, 'connect', refuse)
    with pytest.raises(fresh_utils.psycopg2.OperationalError):
        fresh_utils.get_db_connection()
    assert capsys.readouterr().out == ''
    monkeypatch.setattr(fresh_utils.psycopg2, 'connect', lambda **kwargs: object())
    fresh_utils.get_db_connection()
    assert logged_events(capsys)[0]['cold'] is True


@pytest.mark.parametrize('message, kind', [
    ('connection to server at "db.internal" (10.0.3.7), port 5432 failed: timeout expired', 'timeout'),
    ('connection to server at "db.internal" (10.0.3.7), port 5432 failed: FATAL:  PAM authentication failed for user "app_user"', 'auth'),
    ('FATAL:  password authentication failed for user "migrator_role"', 'auth'),
    ('SSL error: certificate verify failed', 'tls'),
    ('could not translate host name "db.internal" to address', 'dns'),
    ('connection to server at "db.internal" (10.0.3.7), port 5432 failed: Connection refused', 'refused'),
    ('something new', 'other'),
])
def test_connect_failure_kind_classifies_without_returning_the_message(message: str, kind: str) -> None:
    """Every libpq failure maps to one fixed word, and the word never contains the host."""
    assert utils.connect_failure_kind(psycopg2.OperationalError(message)) == kind
