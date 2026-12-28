// GET /users/me: the caller's own users row. The caller is whoever the access token says; no path or query parameter can pick another user.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import type { Pool } from 'pg';
import type { User } from '@sublet-nu/shared/types';
import { getPool } from '../../db/pool';
import { withConnectionRetry } from '../helpers/typescript/connection-retry';
import { errorResponse, HttpError, jsonResponse } from '../helpers/typescript/http-error';
import { endRequestLog, startRequestLog } from '../helpers/typescript/logger';
import { requireAccessToken } from '../helpers/typescript/require-access-token';
import { resolveSession } from '../helpers/typescript/resolve-session';

/**
 * Reads the caller's row by the id resolveSession returned (scoped in SQL, never by a request field). A row deleted since the session check is a 403.
 * Input: `pool` (Pool), `userId` (string)
 * Returns: `Promise<User>`
 */
async function readOwnUser(pool: Pool, userId: string): Promise<User> {
  const result = await pool.query<User>(
    'SELECT id, display_name AS "displayName", full_name AS "fullName", email, campus_id AS "campusId" FROM users WHERE id = $1 AND deleted_at IS NULL',
    [userId],
  );
  if (result.rows.length === 0) {
    throw new HttpError('forbidden');
  }
  return result.rows[0];
}

/**
 * Lambda entry point.
 * Input: `event` (APIGatewayProxyEventV2WithJWTAuthorizer), `context` (Context)
 * Returns: `Promise<APIGatewayProxyStructuredResultV2>`: 200 with the caller's `User`, or the mapped error
 */
export async function handler(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
  context: Context,
): Promise<APIGatewayProxyStructuredResultV2> {
  startRequestLog(event, context);
  try {
    const claims = requireAccessToken(event);
    const pool = getPool();
    const user = await withConnectionRetry(async () => readOwnUser(pool, await resolveSession(pool, claims)), () => context.getRemainingTimeInMillis());
    return jsonResponse(200, user);
  } catch (err) {
    return errorResponse(err);
  } finally {
    endRequestLog();
  }
}
