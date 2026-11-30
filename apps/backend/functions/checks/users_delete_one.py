"""UsersDeleteOneFn (throwaway, dev only): hard-deletes one test user's users row by email.

Runs as migrator_role, the owner of users: app_user has no DELETE grant, and granting one
for a test tool would reach prod. Never logs or returns the email or the row (PII), and
never passes Postgres error text on, because its DETAIL lines can quote row values.
"""
import os
import re

import psycopg2

from utils import get_db_connection

STATEMENT = 'DELETE FROM users WHERE email = %s'
# ASCII allowlist, matched in full. Must stay identical to scripts/reset-test-user.sh,
# so both sides lowercase the same way and the Cognito filter can't be injected.
EMAIL_PATTERN = re.compile(r'[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}')
EMAIL_MAX_LENGTH = 254
GENERIC_FAILURE = 'UsersDeleteOneFn failed; see its CloudWatch logs'


class TooManyRows(Exception):
    """More than one row matched; raised inside the transaction so it rolls back."""


def connect_failure_kind(error: psycopg2.OperationalError) -> str:
    """Classifies a connection failure without logging its text.

    Input: error from get_db_connection (no query has run, so it holds no row data).
    Output: 'timeout', 'auth' or 'other'.
    """
    message = str(error).lower()
    if 'timeout expired' in message:
        return 'timeout'
    if 'authentication' in message or 'password' in message:
        return 'auth'
    return 'other'


def lambda_handler(event, context):
    """Deletes the users row for event['email'].

    Input: {'email': str}. Output: {'status': 'deleted' | 'not_found' | 'has_dependents' | 'invalid_email', 'deleted': int}.
    Raises outside dev, and with a generic message on any other failure.
    has_dependents means ON DELETE RESTRICT blocked it (sublets, messages, ...).
    """
    if os.environ.get('ENVIRONMENT') != 'dev':
        raise Exception('UsersDeleteOneFn runs only in dev')

    email = event.get('email') if isinstance(event, dict) else None
    if not isinstance(email, str) or len(email) > EMAIL_MAX_LENGTH or not EMAIL_PATTERN.fullmatch(email):
        return {'status': 'invalid_email', 'deleted': 0}

    try:
        conn = get_db_connection()
    except psycopg2.OperationalError as e:
        print(f'Connect failed: {connect_failure_kind(e)}')
        raise Exception(GENERIC_FAILURE) from None

    try:
        with conn:
            with conn.cursor() as cur:
                # post_confirmation.py stores emails lowercased.
                cur.execute(STATEMENT, (email.lower(),))
                deleted = cur.rowcount
                # users.email is UNIQUE, so this only fires if that constraint is ever dropped.
                if deleted > 1:
                    raise TooManyRows()
    except psycopg2.errors.ForeignKeyViolation:
        print('Delete blocked by a foreign key (user has dependent rows)')
        return {'status': 'has_dependents', 'deleted': 0}
    except psycopg2.Error as e:
        print(f'Delete failed: {type(e).__name__} pgcode={e.pgcode}')
        raise Exception(GENERIC_FAILURE) from None
    except Exception as e:
        print(f'Delete failed: {type(e).__name__}')
        raise Exception(GENERIC_FAILURE) from None
    finally:
        conn.close()

    print(f'Deleted {deleted} users row(s)')
    return {'status': 'deleted' if deleted else 'not_found', 'deleted': deleted}
