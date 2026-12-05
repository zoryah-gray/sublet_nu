// GET /users/me: the caller's own users row. The caller is whoever the access token says;
// there is no path or query parameter that could pick another user.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import type { Pool } from 'pg';
import { getPool } from '../../db/pool';
import { withConnectionRetry } from '../http/connection-retry';
import { errorResponse, HttpError, jsonResponse } from '../http/http-error';
import { requireAccessToken } from '../http/require-access-token';
import { resolveSession } from '../http/resolve-session';

interface UserRow {
  id: string;
  display_name: string;
  full_name: string | null;
  email: string;
  campus_id: string;
}

/**
 * Reads the caller's row by the id resolveSession returned (scoped in SQL, never by a request field).
 * Input: pool, users.id. Output: the row; a row deleted since the session check is a 403.
 */
async function readOwnUser(pool: Pool, userId: string): Promise<UserRow> {
  const result = await pool.query<UserRow>(
    'SELECT id, display_name, full_name, email, campus_id FROM users WHERE id = $1 AND deleted_at IS NULL',
    [userId],
  );
  if (result.rows.length === 0) {
    throw new HttpError('forbidden');
  }
  return result.rows[0];
}

/** Lambda entry point. Input: API Gateway v2 event, Lambda context. Output: 200 with the caller's user, or the mapped error. */
export async function handler(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  context: Pick<Context, 'getRemainingTimeInMillis'>,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const claims = requireAccessToken(event);
    const pool = getPool();
    const user = await withConnectionRetry(async () => readOwnUser(pool, await resolveSession(pool, claims)), () => context.getRemainingTimeInMillis());
    return jsonResponse(200, user);
  } catch (err) {
    return errorResponse(err);
  }
}
