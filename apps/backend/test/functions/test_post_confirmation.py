"""Tier 1: PostConfirmation handler against the local Docker Postgres (never AWS).

Needs DATABASE_URL pointing at a migrated database, same as the jest DB tests.
get_db_connection is swapped for a plain psycopg2 connection, so the IAM-token
path is NOT covered here (Tier 2 covers it). Rows use an @test.subletnu.invalid
email on a test campus; both are deleted before and after each test.
"""
import os
import re
import uuid
from urllib.parse import parse_qs, urlsplit

import psycopg2
import pytest

import post_confirmation

TEST_EMAIL_DOMAIN = 'test.subletnu.invalid'
UNMATCHED_DOMAIN = 'example.invalid'
LOCAL_HOSTS = {'localhost', '127.0.0.1', '::1'}


class FakeContext:
    """Stands in for the Lambda context: only the remaining-time clock is used."""

    def __init__(self, remaining_ms: int = 4000):
        self.remaining_ms = remaining_ms

    def get_remaining_time_in_millis(self) -> int:
        return self.remaining_ms


@pytest.fixture
def db_url() -> str:
    """Returns DATABASE_URL, refusing anything but a local Postgres (like test/db/test-database.ts).

    These tests commit and delete rows. Fails loudly instead of skipping.
    """
    url = os.environ.get('DATABASE_URL')
    if not url:
        raise RuntimeError('DATABASE_URL is not set — provisioning tests need a migrated local Postgres.')
    parts = urlsplit(url)
    # An empty host falls back to PGHOST, and ?host= / ?hostaddr= override the URL's host.
    overridden = {'host', 'hostaddr'} & parse_qs(parts.query).keys()
    if parts.hostname not in LOCAL_HOSTS or overridden:
        raise RuntimeError(f'DATABASE_URL host "{parts.hostname}" is not local — these tests commit and delete rows.')
    return url


def cleanup(conn) -> None:
    """Deletes test rows, then the test campus (users.campus_id is ON DELETE RESTRICT)."""
    with conn.cursor() as cur:
        cur.execute('DELETE FROM users WHERE email LIKE %s', (f'%@{TEST_EMAIL_DOMAIN}',))
        cur.execute('DELETE FROM campuses WHERE email_domain = %s', (TEST_EMAIL_DOMAIN,))


@pytest.fixture
def local_db(monkeypatch: pytest.MonkeyPatch, db_url: str):
    """Points the handler at local Postgres with a test campus. Yields a verification connection."""
    monkeypatch.setattr(post_confirmation, 'get_db_connection', lambda: psycopg2.connect(db_url))
    conn = psycopg2.connect(db_url)
    conn.autocommit = True
    cleanup(conn)
    with conn.cursor() as cur:
        cur.execute("INSERT INTO campuses (name, email_domain) VALUES ('Provisioning test campus', %s)", (TEST_EMAIL_DOMAIN,))
    yield conn
    cleanup(conn)
    conn.close()


def postconfirmation_event(attributes: dict[str, str]) -> dict:
    """Builds a minimal PostConfirmation event.

    Input: `attributes` (dict[str, str])
    Returns: `dict`: event dict
    """
    return {
        'triggerSource': 'PostConfirmation_ConfirmSignUp',
        'request': {'userAttributes': attributes},
        'response': {},
    }


def provision(sub: str, email: str, **claims: str) -> dict:
    """Runs the handler for one user with 4 s left.

    Input: `sub` (str), `email` (str), `**claims` (str)
    Returns: `dict`: the returned event
    """
    return post_confirmation.lambda_handler(postconfirmation_event({'sub': sub, 'email': email, **claims}), FakeContext())


def row_for_sub(conn, sub: str) -> tuple | None:
    """Returns (email, display_name, full_name, campus domain) for a sub, or None."""
    with conn.cursor() as cur:
        cur.execute(
            '''SELECT u.email, u.display_name, u.full_name, c.email_domain
               FROM users u JOIN campuses c ON c.id = u.campus_id WHERE u.cognito_sub = %s''',
            (sub,),
        )
        return cur.fetchone()


def count_for_sub(conn, sub: str) -> int:
    """Number of users rows for a sub."""
    with conn.cursor() as cur:
        cur.execute('SELECT count(*) FROM users WHERE cognito_sub = %s', (sub,))
        return cur.fetchone()[0]


def test_creates_row_through_ensure_user_with_campus(local_db) -> None:
    sub = str(uuid.uuid4())
    email = f'Provision.Test2021@{TEST_EMAIL_DOMAIN}'
    provision(sub, email, given_name='Ally', family_name='Goodman')
    assert row_for_sub(local_db, sub) == (email.lower(), 'provision.test', 'Ally Goodman', TEST_EMAIL_DOMAIN)


def test_second_call_with_same_sub_is_idempotent(local_db) -> None:
    sub = str(uuid.uuid4())
    provision(sub, f'idempotent@{TEST_EMAIL_DOMAIN}')
    provision(sub, f'idempotent@{TEST_EMAIL_DOMAIN}')  # Cognito retry: must not raise
    assert count_for_sub(local_db, sub) == 1


def test_display_name_collision_gets_a_suffix(local_db) -> None:
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    provision(first, f'samename@{TEST_EMAIL_DOMAIN}')
    provision(second, f'samename1@{TEST_EMAIL_DOMAIN}')  # trailing digits stripped: same base
    assert row_for_sub(local_db, second)[1] == 'samename2'


def test_sets_statement_timeout_from_remaining_time() -> None:
    executed = []

    class RecordingCursor:
        def execute(self, sql, params=None):
            executed.append((sql, params))

    post_confirmation.set_query_deadline(RecordingCursor(), FakeContext(remaining_ms=3200))
    post_confirmation.set_query_deadline(RecordingCursor(), FakeContext(remaining_ms=900))
    assert [params for _, params in executed] == [('2200',), ('100',)]
    assert all("set_config('statement_timeout', %s, true)" in sql for sql, _ in executed)


def test_connect_failure_is_transient_and_logs_its_kind(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    def refuse():
        raise psycopg2.OperationalError('connection to server at "db.internal" failed: timeout expired')

    monkeypatch.setattr(post_confirmation, 'get_db_connection', refuse)
    sub = str(uuid.uuid4())
    event = postconfirmation_event({'sub': sub, 'email': f'transient@{TEST_EMAIL_DOMAIN}'})
    assert post_confirmation.lambda_handler(event, FakeContext()) is event
    out = capsys.readouterr().out
    assert f'Provisioning DB error for sub={sub}: OperationalError connect=timeout transient' in out
    assert 'db.internal' not in out


def test_statement_timeout_is_transient(local_db, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    # No time left: the deadline floors at 100 ms, and pg_sleep outlasts it.
    sub = str(uuid.uuid4())
    original = post_confirmation.set_query_deadline

    def deadline_then_sleep(cur, context):
        original(cur, FakeContext(remaining_ms=0))
        cur.execute('SELECT pg_sleep(1)')

    monkeypatch.setattr(post_confirmation, 'set_query_deadline', deadline_then_sleep)
    event = postconfirmation_event({'sub': sub, 'email': f'slow@{TEST_EMAIL_DOMAIN}'})
    assert post_confirmation.lambda_handler(event, FakeContext()) is event
    assert 'QueryCanceled pgcode=57014 transient' in capsys.readouterr().out
    assert count_for_sub(local_db, sub) == 0


def test_email_conflict_raises_and_logs_the_blocking_sub_not_the_email(local_db, capsys) -> None:
    old_sub, new_sub = str(uuid.uuid4()), str(uuid.uuid4())
    email = f'conflict@{TEST_EMAIL_DOMAIN}'
    provision(old_sub, email)
    capsys.readouterr()
    with pytest.raises(Exception) as excinfo:
        provision(new_sub, email.upper())
    assert str(excinfo.value) == post_confirmation.GENERIC_FAILURE
    out = capsys.readouterr().out
    assert (f'Provisioning unique violation for sub={new_sub}: constraint=users_email_key '
            f'conflicting_sub={old_sub} old_row_deleted=false') in out
    assert re.search('conflict@', out, re.IGNORECASE) is None
    assert count_for_sub(local_db, new_sub) == 0


def test_email_conflict_with_soft_deleted_row_says_so(local_db, capsys) -> None:
    old_sub, new_sub = str(uuid.uuid4()), str(uuid.uuid4())
    email = f'deleted@{TEST_EMAIL_DOMAIN}'
    provision(old_sub, email)
    with local_db.cursor() as cur:
        cur.execute('UPDATE users SET deleted_at = now() WHERE cognito_sub = %s', (old_sub,))
    with pytest.raises(Exception):
        provision(new_sub, email)
    assert f'conflicting_sub={old_sub} old_row_deleted=true' in capsys.readouterr().out


def test_display_name_exhaustion_is_transient(local_db, capsys) -> None:
    # Stands in for 11+ concurrent sign-ups with one name base: every insert loses the name.
    sub = str(uuid.uuid4())
    with local_db.cursor() as cur:
        cur.execute('''
            CREATE FUNCTION test_name_taken() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              RAISE unique_violation USING CONSTRAINT = 'users_display_name_key';
            END $$;
            CREATE TRIGGER name_taken BEFORE INSERT ON users FOR EACH ROW
              WHEN (NEW.email LIKE 'nametaken@%') EXECUTE FUNCTION test_name_taken();
        ''')
    try:
        event = postconfirmation_event({'sub': sub, 'email': f'nametaken@{TEST_EMAIL_DOMAIN}'})
        assert post_confirmation.lambda_handler(event, FakeContext()) is event
    finally:
        with local_db.cursor() as cur:
            cur.execute('DROP TRIGGER name_taken ON users; DROP FUNCTION test_name_taken()')
    assert (f'Provisioning DB error for sub={sub}: UniqueViolation '
            'constraint=users_display_name_key transient') in capsys.readouterr().out
    assert count_for_sub(local_db, sub) == 0


@pytest.fixture
def rollback_trigger(local_db):
    """Installs a trigger that fails inserts for rollback@ emails with a given SQLSTATE.

    Yields install(sqlstate, failures) -> attempts(), where attempts() counts inserts
    tried (a sequence, so the count survives the rollbacks). Dropped afterwards.
    """
    def install(sqlstate: str, failures: int):
        with local_db.cursor() as cur:
            cur.execute(f'''
                CREATE SEQUENCE test_rollback_attempts;
                CREATE FUNCTION test_rollback_fail() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                  IF nextval('test_rollback_attempts') <= {failures} THEN
                    RAISE EXCEPTION 'test rollback' USING ERRCODE = '{sqlstate}';
                  END IF;
                  RETURN NEW;
                END $$;
                CREATE TRIGGER rollback_fail BEFORE INSERT ON users FOR EACH ROW
                  WHEN (NEW.email LIKE 'rollback@%') EXECUTE FUNCTION test_rollback_fail();
            ''')

        def attempts() -> int:
            with local_db.cursor() as cur:
                cur.execute('SELECT last_value FROM test_rollback_attempts')
                return cur.fetchone()[0]
        return attempts

    yield install
    with local_db.cursor() as cur:
        cur.execute('''DROP TRIGGER IF EXISTS rollback_fail ON users;
                       DROP FUNCTION IF EXISTS test_rollback_fail();
                       DROP SEQUENCE IF EXISTS test_rollback_attempts''')


@pytest.mark.parametrize('sqlstate, name', [('40P01', 'DeadlockDetected'), ('40001', 'SerializationFailure')])
def test_deadlock_or_serialization_failure_is_retried_once(local_db, rollback_trigger, capsys, sqlstate: str, name: str) -> None:
    attempts = rollback_trigger(sqlstate, failures=1)
    sub = str(uuid.uuid4())
    provision(sub, f'rollback@{TEST_EMAIL_DOMAIN}')
    assert attempts() == 2
    assert count_for_sub(local_db, sub) == 1
    out = capsys.readouterr().out
    assert f'Provisioning retry for sub={sub}: {name} pgcode={sqlstate}' in out
    assert 'Provisioning DB error' not in out


def test_second_rollback_failure_passes_through_as_transient(local_db, rollback_trigger, capsys) -> None:
    attempts = rollback_trigger('40P01', failures=2)
    sub = str(uuid.uuid4())
    event = postconfirmation_event({'sub': sub, 'email': f'rollback@{TEST_EMAIL_DOMAIN}'})
    assert post_confirmation.lambda_handler(event, FakeContext()) is event
    assert attempts() == 2
    assert f'Provisioning DB error for sub={sub}: DeadlockDetected pgcode=40P01 transient' in capsys.readouterr().out
    assert count_for_sub(local_db, sub) == 0


def test_rollback_failure_is_not_retried_without_time_for_it(local_db, rollback_trigger, capsys) -> None:
    attempts = rollback_trigger('40001', failures=1)
    sub = str(uuid.uuid4())
    event = postconfirmation_event({'sub': sub, 'email': f'rollback@{TEST_EMAIL_DOMAIN}'})
    # 1100 ms left: the deadline margin (1000) leaves exactly the 100 ms floor, not enough to retry.
    assert post_confirmation.lambda_handler(event, FakeContext(remaining_ms=1100)) is event
    assert attempts() == 1
    assert 'Provisioning retry' not in capsys.readouterr().out


def test_unknown_campus_domain_blocks_sign_in(local_db, capsys) -> None:
    sub = str(uuid.uuid4())
    with pytest.raises(Exception) as excinfo:
        provision(sub, f'nocampus@{UNMATCHED_DOMAIN}')
    assert str(excinfo.value) == post_confirmation.GENERIC_FAILURE
    out = capsys.readouterr().out
    assert f'Provisioning DB error for sub={sub}:' in out
    assert 'pgcode=SNU01' in out
    assert 'transient' not in out
    assert count_for_sub(local_db, sub) == 0


@pytest.mark.parametrize('attributes', [
    {'email': f'nosub@{TEST_EMAIL_DOMAIN}'},
    {'sub': str(uuid.uuid4())},
    {'sub': '', 'email': f'emptysub@{TEST_EMAIL_DOMAIN}'},
    {'sub': str(uuid.uuid4()), 'email': ''},
])
def test_missing_sub_or_email_raises_before_db(monkeypatch: pytest.MonkeyPatch, attributes: dict) -> None:
    calls = []
    monkeypatch.setattr(post_confirmation, 'get_db_connection', lambda: calls.append(1))
    with pytest.raises(Exception) as excinfo:
        post_confirmation.lambda_handler(postconfirmation_event(attributes), FakeContext())
    assert str(excinfo.value) == post_confirmation.GENERIC_FAILURE
    assert calls == []
