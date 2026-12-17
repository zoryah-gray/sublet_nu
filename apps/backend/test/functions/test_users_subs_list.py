"""UsersSubsListFn handler, against a fake connection (no database or AWS needed)."""
import psycopg2
import pytest

import users_subs_list

SUBS = ['0b1e3c52-6d0f-4a8e-9a43-2f6f7f1a0001', '0b1e3c52-6d0f-4a8e-9a43-2f6f7f1a0002']


class FakeCursor:
    """Returns fixed rows, or raises `error` on execute if set."""

    def __init__(self, error: Exception | None) -> None:
        """Input: error to raise on execute (or None)."""
        self.error = error
        self.executed: list[str] = []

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

    def execute(self, sql: str) -> None:
        """Records the statement, or raises the configured error."""
        if self.error:
            raise self.error
        self.executed.append(sql)

    def fetchall(self) -> list[tuple]:
        """Returns: one row per sub."""
        return [(sub,) for sub in SUBS]


class FakeConnection:
    """Hands out one fake cursor and records close()."""

    def __init__(self, error: Exception | None = None) -> None:
        """Input: error passed to the cursor."""
        self.cur = FakeCursor(error)
        self.closed = False

    def cursor(self) -> FakeCursor:
        """Returns: the shared fake cursor."""
        return self.cur

    def close(self) -> None:
        """Marks the connection closed."""
        self.closed = True


def test_returns_active_subs_only_and_closes(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    """Happy path: the fixed query, subs only, connection closed, count logged without values."""
    conn = FakeConnection()
    monkeypatch.setattr(users_subs_list, 'get_db_connection', lambda: conn)
    assert users_subs_list.lambda_handler({}, None) == {'subs': SUBS}
    assert conn.cur.executed == ['SELECT cognito_sub::text FROM users WHERE deleted_at IS NULL ORDER BY 1']
    assert conn.closed
    out = capsys.readouterr().out
    assert 'Listed 2 active sub(s)' in out and SUBS[0] not in out


def test_query_errors_are_generic_and_never_expose_postgres_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    """A Postgres error raises the generic message with no chained cause, and still closes."""
    conn = FakeConnection(error=psycopg2.errors.InsufficientPrivilege('DETAIL: real.student@u.northwestern.edu'))
    monkeypatch.setattr(users_subs_list, 'get_db_connection', lambda: conn)
    with pytest.raises(Exception) as raised:
        users_subs_list.lambda_handler({}, None)
    assert str(raised.value) == users_subs_list.GENERIC_FAILURE
    assert raised.value.__cause__ is None and raised.value.__suppress_context__
    assert conn.closed


def test_connect_failure_is_generic(monkeypatch: pytest.MonkeyPatch) -> None:
    """A connection failure raises the generic message without its text."""
    def refuse():
        """Fails like an unreachable database."""
        raise psycopg2.OperationalError('connection to server at "db.internal" failed: timeout expired')
    monkeypatch.setattr(users_subs_list, 'get_db_connection', refuse)
    with pytest.raises(Exception, match='^UsersSubsListFn failed'):
        users_subs_list.lambda_handler({}, None)
