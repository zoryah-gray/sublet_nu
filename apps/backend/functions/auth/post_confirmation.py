"""Cognito PostConfirmation trigger: creates the users row on a user's first sign-in, via ensure_user()."""
import psycopg2
from psycopg2.extensions import connection, cursor

from utils import LambdaContext, connect_failure_kind, get_db_connection

# Raised messages reach the user via the callback URL; details stay in CloudWatch.
GENERIC_FAILURE = 'Account setup failed. Please try signing in again later.'
EMAIL_CONSTRAINT = 'users_email_key'
DISPLAY_NAME_CONSTRAINT = 'users_display_name_key'
# Cognito's 5 s clock starts before the Lambda's (cold init, invoke latency), so the
# margin covers that as well as logging and returning after a canceled query.
DEADLINE_MARGIN_MS = 1000
MIN_STATEMENT_TIMEOUT_MS = 100
# 40P01 and 40001. ensure_user is idempotent per sub, so re-running it is safe.
RETRYABLE_ROLLBACKS = (psycopg2.errors.DeadlockDetected, psycopg2.errors.SerializationFailure)
ROLLBACK_RETRIES = 1


def set_query_deadline(cur: cursor, context: LambdaContext) -> None:
    """Caps this transaction's statements at the Lambda's remaining time, minus a margin.

    app_user's own statement_timeout (5 s) outlasts Cognito's whole trigger budget.

    Input: `cur` (cursor), `context` (LambdaContext)
    Returns: None
    """
    timeout_ms = max(context.get_remaining_time_in_millis() - DEADLINE_MARGIN_MS, MIN_STATEMENT_TIMEOUT_MS)
    cur.execute("SELECT set_config('statement_timeout', %s, true)", (str(timeout_ms),))


def derive_full_name(attributes: dict[str, str]) -> str | None:
    """Full name from Google claims: `name`, else `given_name family_name`.

    Input: `attributes` (dict[str, str]): Cognito userAttributes
    Returns: `str | None`: the name, or None if absent
    """
    name = attributes.get('name', '').strip()
    if name:
        return name
    joined = ' '.join(
        part for part in (attributes.get('given_name', '').strip(), attributes.get('family_name', '').strip()) if part
    )
    return joined or None


def describe_conflict_owner(conn: connection, email: str, context: LambdaContext) -> str:
    """Which row already holds this email: its sub and whether it's soft-deleted, never the email.

    Input: `conn` (connection): previous transaction rolled back, `email` (str), `context` (LambdaContext)
    Returns: `str`: "conflicting_sub=<sub> old_row_deleted=<true|false>", "conflicting_sub=none"
    if the row is gone, or "conflicting_sub=unknown" if the lookup itself fails
    """
    try:
        with conn:
            with conn.cursor() as cur:
                set_query_deadline(cur, context)
                cur.execute('SELECT cognito_sub::text, is_deleted FROM account_conflict_owner(%s)', (email,))
                row = cur.fetchone()
    except psycopg2.Error:
        return 'conflicting_sub=unknown'
    if row is None:
        return 'conflicting_sub=none'
    return f'conflicting_sub={row[0]} old_row_deleted={str(row[1]).lower()}'


def run_ensure_user(conn: connection, sub: str, email: str, full_name: str | None, context: LambdaContext) -> None:
    """Runs ensure_user in its own transaction, retried once after a deadlock or serialization failure.

    Postgres aborts the whole transaction for those two errors, so the retry has to be a new
    transaction here; ensure_user can't catch them itself. Skipped when the deadline can't fit another attempt.

    Input: `conn` (connection), `sub` (str), `email` (str), `full_name` (str | None), `context` (LambdaContext)
    Returns: None. Raises the last error otherwise
    """
    for attempt in range(ROLLBACK_RETRIES + 1):
        try:
            with conn:
                with conn.cursor() as cur:
                    set_query_deadline(cur, context)
                    cur.execute('SELECT ensure_user(%s, %s, %s)', (sub, email, full_name))
            return
        except RETRYABLE_ROLLBACKS as e:
            out_of_time = context.get_remaining_time_in_millis() - DEADLINE_MARGIN_MS <= MIN_STATEMENT_TIMEOUT_MS
            if attempt == ROLLBACK_RETRIES or out_of_time:
                raise
            print(f"Provisioning retry for sub={sub}: {type(e).__name__} pgcode={e.pgcode}")


def lambda_handler(event: dict, context: LambdaContext) -> dict:
    """Creates the users row for PostConfirmation_ConfirmSignUp events.

    Transient DB errors return the event (sign-in proceeds; reconciliation repairs the missing row).
    Anything else raises GENERIC_FAILURE, which blocks sign-in.

    Input: `event` (dict): Cognito trigger event, `context` (LambdaContext)
    Returns: `dict`: the same event
    """
    if event.get('triggerSource') != 'PostConfirmation_ConfirmSignUp':
        return event

    attributes = event['request']['userAttributes']
    # Keys only; values are PII.
    print(f"PostConfirmation attribute keys: {sorted(attributes.keys())}")

    sub = attributes.get('sub')
    email = attributes.get('email')
    if not sub or not email:
        print("PostConfirmation event missing 'sub' and/or 'email'")
        raise Exception(GENERIC_FAILURE)

    conn = None
    try:
        conn = get_db_connection()
        run_ensure_user(conn, sub, email, derive_full_name(attributes), context)
    except psycopg2.errors.UniqueViolation as e:
        constraint = e.diag.constraint_name
        if constraint == DISPLAY_NAME_CONSTRAINT:
            # ensure_user's retries lost to concurrent sign-ups with the same name base:
            # contention, so it passes through like the transient errors below.
            print(f"Provisioning DB error for sub={sub}: UniqueViolation constraint={constraint} transient")
            return event
        owner = f' {describe_conflict_owner(conn, email, context)}' if constraint == EMAIL_CONSTRAINT else ''
        print(f"Provisioning unique violation for sub={sub}: constraint={constraint}{owner}")
        raise Exception(GENERIC_FAILURE) from e
    except psycopg2.OperationalError as e:
        # Failing doesn't help: Cognito keeps the user either way and never reruns this
        # trigger for Google users, so sign-in proceeds and reconciliation repairs the row.
        detail = f'connect={connect_failure_kind(e)}' if conn is None else f'pgcode={e.pgcode}'
        print(f"Provisioning DB error for sub={sub}: {type(e).__name__} {detail} transient")
        return event
    except psycopg2.Error as e:
        # pgcode only: Postgres messages can include the failing row (emails, names).
        print(f"Provisioning DB error for sub={sub}: {type(e).__name__} pgcode={e.pgcode}")
        raise Exception(GENERIC_FAILURE) from e
    except Exception as e:
        print(f"Provisioning failed for sub={sub}: {type(e).__name__}")
        raise Exception(GENERIC_FAILURE) from e
    finally:
        if conn is not None:
            conn.close()

    return event
