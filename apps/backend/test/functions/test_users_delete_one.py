"""UsersDeleteOneFn handler, against a fake connection (no database or AWS needed)."""
import psycopg2
import pytest

import users_delete_one


class FakeCursor:
    """Records executed SQL. Raises `error` on execute if set."""

    def __init__(self, rowcount: int, error: Exception | None) -> None:
        """Input: rowcount the DELETE reports, error to raise on execute (or None)."""
        self.rowcount = rowcount
        self.error = error
        self.executed: list[tuple] = []

    def __enter__(self):
        """Opens the `with` block.

        Returns: this cursor
        """
        return self

    def __exit__(self, *exc) -> bool:
        """Closes the `with` block.

        Input: `*exc` (untyped)
        Returns: `bool`: False, so errors propagate
        """
        return False

    def execute(self, sql: str, params: tuple) -> None:
        """Records the statement, or raises the configured error.

        Input: `sql` (str), `params` (tuple)
        Returns: `None`
        """
        if self.error:
            raise self.error
        self.executed.append((sql, params))


class FakeConnection:
    """Context-manager connection like psycopg2's: commits on success, rolls back on error."""

    def __init__(self, rowcount: int = 1, error: Exception | None = None) -> None:
        """Input: rowcount and error passed to its cursor."""
        self.cur = FakeCursor(rowcount, error)
        self.committed = self.rolled_back = self.closed = False

    def __enter__(self):
        """Opens the transaction.

        Returns: this connection
        """
        return self

    def __exit__(self, exc_type, *exc) -> bool:
        """Commits on success, rolls back on error.

        Input: `exc_type` (untyped), `*exc` (untyped)
        Returns: `bool`: False, so errors propagate
        """
        if exc_type:
            self.rolled_back = True
        else:
            self.committed = True
        return False

    def cursor(self) -> FakeCursor:
        """Returns: the one shared fake cursor."""
        return self.cur

    def close(self) -> None:
        """Marks the connection closed."""
        self.closed = True


@pytest.fixture
def connect(monkeypatch: pytest.MonkeyPatch):
    """Sets ENVIRONMENT=dev and swaps get_db_connection. Yields a setter for the fake connection."""
    monkeypatch.setenv('ENVIRONMENT', 'dev')

    def use(conn: FakeConnection) -> FakeConnection:
        """Makes the handler connect to `conn`. Input/output: the fake connection."""
        monkeypatch.setattr(users_delete_one, 'get_db_connection', lambda: conn)
        return conn

    return use


def test_deletes_the_lowercased_email_with_a_bound_parameter(connect) -> None:
    """Happy path: lowercases, binds the email as a parameter, commits, closes."""
    conn = connect(FakeConnection(rowcount=1))
    result = users_delete_one.lambda_handler({'email': 'Test.User@Northwestern.edu'}, None)
    assert result == {'status': 'deleted', 'deleted': 1}
    assert conn.cur.executed == [('DELETE FROM users WHERE email = %s', ('test.user@northwestern.edu',))]
    assert conn.committed and conn.closed


def test_missing_row_is_not_found_so_reruns_succeed(connect) -> None:
    """No matching row is a normal result, so rerunning the script is safe."""
    connect(FakeConnection(rowcount=0))
    assert users_delete_one.lambda_handler({'email': 'gone@northwestern.edu'}, None) == {'status': 'not_found', 'deleted': 0}


@pytest.mark.parametrize('event', [
    {},
    {'email': ''},
    {'email': 123},
    {'email': 'no-at-sign'},
    {'email': 'a@b'},
    {'email': 'x"@northwestern.edu'},
    {'email': "a@b.edu' OR '1'='1"},
    {'email': 'a@b.edu;DROP'},
    {'email': 'a@b.edu\n'},
    {'email': ' a@b.edu'},
    {'email': 'a@b.edu\x00x'},
    {'email': 'ünï@northwestern.edu'},
    {'email': 'İ@northwestern.edu'},
    {'email': 'a@' + 'b' * 250 + '.edu'},
    {'email': ['a@b.edu']},
    None,
    'a@b.edu',
])
def test_invalid_email_never_reaches_the_database(connect, event) -> None:
    """Anything outside the ASCII email allowlist is rejected before any SQL."""
    conn = connect(FakeConnection())
    assert users_delete_one.lambda_handler(event, None) == {'status': 'invalid_email', 'deleted': 0}
    assert conn.cur.executed == []


@pytest.mark.parametrize('environment', ['prod', '', None])
def test_refuses_to_run_outside_dev(connect, monkeypatch: pytest.MonkeyPatch, environment) -> None:
    """Raises before connecting unless ENVIRONMENT is exactly dev."""
    conn = connect(FakeConnection())
    if environment is None:
        monkeypatch.delenv('ENVIRONMENT')
    else:
        monkeypatch.setenv('ENVIRONMENT', environment)
    with pytest.raises(Exception, match='only in dev'):
        users_delete_one.lambda_handler({'email': 'test@northwestern.edu'}, None)
    assert conn.cur.executed == []


def test_user_with_dependent_rows_is_rolled_back_and_reported(connect) -> None:
    """A foreign-key violation rolls back and reports has_dependents."""
    conn = connect(FakeConnection(error=psycopg2.errors.ForeignKeyViolation()))
    result = users_delete_one.lambda_handler({'email': 'owner@northwestern.edu'}, None)
    assert result == {'status': 'has_dependents', 'deleted': 0}
    assert conn.rolled_back and not conn.committed and conn.closed


def test_database_errors_are_generic_and_never_expose_postgres_detail(connect) -> None:
    """Other database errors raise the generic message with no chained cause (Postgres DETAIL can hold PII)."""
    detail = 'DETAIL:  Key (email)=(real.student@u.northwestern.edu) already exists.'
    conn = connect(FakeConnection(error=psycopg2.errors.UniqueViolation(detail)))
    with pytest.raises(Exception) as raised:
        users_delete_one.lambda_handler({'email': 'test@northwestern.edu'}, None)
    assert str(raised.value) == users_delete_one.GENERIC_FAILURE
    assert raised.value.__cause__ is None and raised.value.__suppress_context__
    assert conn.closed


@pytest.mark.parametrize('message, kind', [
    ('connection to server at "db.internal" (10.0.3.7), port 5432 failed: timeout expired', 'timeout'),
    ('connection to server at "db.internal" (10.0.3.7), port 5432 failed: FATAL:  PAM authentication failed for user "migrator_role"', 'auth'),
    ('could not translate host name "db.internal" to address', 'dns'),
])
def test_connection_failure_is_generic_and_logs_only_its_kind(monkeypatch: pytest.MonkeyPatch, connect, capsys, message, kind) -> None:
    """Connect failures log only their category (utils.connect_failure_kind), never the host, and raise the generic message."""
    def refuse():
        """Fails to connect with the parametrized psycopg2 message."""
        raise psycopg2.OperationalError(message)
    monkeypatch.setattr(users_delete_one, 'get_db_connection', refuse)
    with pytest.raises(Exception, match='^UsersDeleteOneFn failed'):
        users_delete_one.lambda_handler({'email': 'test@northwestern.edu'}, None)
    assert capsys.readouterr().out.strip() == f'Connect failed: {kind}'


def test_more_than_one_row_rolls_back(connect) -> None:
    """A DELETE matching more than one row rolls back instead of committing."""
    conn = connect(FakeConnection(rowcount=2))
    with pytest.raises(Exception, match='^UsersDeleteOneFn failed'):
        users_delete_one.lambda_handler({'email': 'test@northwestern.edu'}, None)
    assert conn.rolled_back and not conn.committed


def test_never_prints_the_email(connect, capsys) -> None:
    """Neither the success nor the dependents path prints the email."""
    connect(FakeConnection(rowcount=1))
    users_delete_one.lambda_handler({'email': 'secret.person@northwestern.edu'}, None)
    connect(FakeConnection(error=psycopg2.errors.ForeignKeyViolation()))
    users_delete_one.lambda_handler({'email': 'secret.person@northwestern.edu'}, None)
    assert 'secret' not in capsys.readouterr().out
