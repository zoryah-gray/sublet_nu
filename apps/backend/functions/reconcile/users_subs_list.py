"""UsersSubsListFn: returns every active users row's cognito_sub, for scripts/reconcile-users.sh.

Logs in as reconcile_reader, which can only SELECT users.cognito_sub and deleted_at.
The VPC has no route to Cognito, so the comparison with the user pool happens in
the script; this function is only the database's side of it.
Returns subs only, never emails or names, and never passes Postgres error text on.
"""
import psycopg2

from utils import get_db_connection

QUERY = 'SELECT cognito_sub::text FROM users WHERE deleted_at IS NULL ORDER BY 1'
GENERIC_FAILURE = 'UsersSubsListFn failed; see its CloudWatch logs'


def lambda_handler(event: dict, context: object) -> dict:
    """Lists active users' Cognito subs.

    Raises a generic message on any database error.

    Input: `event` (dict): ignored, `context` (object)
    Returns: `dict`: {'subs': [str, ...]}, sorted
    """
    try:
        conn = get_db_connection()
    except psycopg2.OperationalError:
        print('Connect failed')
        raise Exception(GENERIC_FAILURE) from None

    try:
        with conn.cursor() as cur:
            cur.execute(QUERY)
            subs = [row[0] for row in cur.fetchall()]
    except psycopg2.Error as e:
        print(f'Query failed: pgcode={e.pgcode}')
        raise Exception(GENERIC_FAILURE) from None
    finally:
        conn.close()

    print(f'Listed {len(subs)} active sub(s)')
    return {'subs': subs}
