// Three steps, deliberately not collapsed: (1) fast-path lookup by sub; (2) on a miss, ensure_user() creates the row
// (a failed PostConfirmation heals here); (3) a separate deleted_at check. ensure_user() returns the id of an existing
// row whether or not it is soft-deleted and never revives it, so folding step 3 into step 2 lets a deleted user through.
import { DatabaseError, type Pool } from 'pg';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../../lib/runtime-constants';
import { isConnectionLoss } from './connection-retry';
import { HttpError } from './http-error';
import type { AccessClaims } from './require-access-token';

const EMAIL_CONSTRAINT = 'users_email_key';
const DISPLAY_NAME_CONSTRAINT = 'users_display_name_key';
// Raised by ensure_user when no campus matches the email domain.
const NO_CAMPUS_SQLSTATE = 'SNU01';
// Contention (deadlock, serialization failure, lock_timeout, statement_timeout): the caller retries.
const TRANSIENT_SQLSTATES = new Set(['40P01', '40001', '55P03', '57014']);
const UNIQUE_VIOLATION_SQLSTATE = '23505';

// All this module needs from the pool, so tests can wrap it to record the SQL.
export type Queryable = Pick<Pool, 'query'>;

/**
 * Finds or creates the caller's users row and refuses a soft-deleted account. Throws HttpError: 403 (deleted, or no campus), 409 account_conflict, 503 (contention or connection loss, cause kept for the retry), 500.
 * Logs ids and error classes, never the email, name or driver message.
 * Input: `pool` (Queryable), `claims` (AccessClaims)
 * Returns: `Promise<string>`: users.id
 */
export async function resolveSession(pool: Queryable, claims: AccessClaims): Promise<string> {
  const { sub } = claims;
  // Only a failed ensure_user may write the alarm text: a failed read leaves no user without a row.
  let provisioning = false;
  try {
    const found = await pool.query<{ id: string; is_deleted: boolean }>(
      'SELECT id, deleted_at IS NOT NULL AS is_deleted FROM users WHERE cognito_sub = $1',
      [sub],
    );
    if (found.rows.length > 0) {
      return requireActive(found.rows[0].id, found.rows[0].is_deleted);
    }
    provisioning = true;
    const userId = await provisionUser(pool, claims);
    provisioning = false;
    const state = await pool.query<{ is_deleted: boolean }>('SELECT deleted_at IS NOT NULL AS is_deleted FROM users WHERE id = $1', [userId]);
    return requireActive(userId, state.rows[0]?.is_deleted ?? true);
  } catch (err) {
    throw await classify(pool, claims, err, provisioning);
  }
}

/**
 * Passes the id through unless the account is soft-deleted (403).
 * Input: `userId` (string), `isDeleted` (boolean)
 * Returns: `string`: userId
 */
function requireActive(userId: string, isDeleted: boolean): string {
  if (isDeleted) {
    throw new HttpError('forbidden');
  }
  return userId;
}

/**
 * Runs ensure_user for a sub with no row yet and logs the heal.
 * Input: `pool` (Queryable), `claims` (AccessClaims)
 * Returns: `Promise<string>`: users.id
 */
async function provisionUser(pool: Queryable, claims: AccessClaims): Promise<string> {
  const created = await pool.query<{ id: string }>('SELECT ensure_user($1, $2, $3) AS id', [claims.sub, claims.email, claims.name]);
  console.info(`user-provisioned-by-api sub=${claims.sub}`);
  return created.rows[0].id;
}

/**
 * Names the row that holds a conflicting email (its sub and whether it is soft-deleted), never the email. Same shape as post_confirmation.py.
 * Input: `pool` (Queryable), `email` (string)
 * Returns: `Promise<string>`: "conflicting_sub=<sub> old_row_deleted=<bool>", "conflicting_sub=none", or "conflicting_sub=unknown" when the lookup fails
 */
async function describeConflictOwner(pool: Queryable, email: string): Promise<string> {
  try {
    const owner = await pool.query<{ cognito_sub: string; is_deleted: boolean }>(
      'SELECT cognito_sub::text, is_deleted FROM account_conflict_owner($1)',
      [email],
    );
    if (owner.rows.length === 0) {
      return 'conflicting_sub=none';
    }
    return `conflicting_sub=${owner.rows[0].cognito_sub} old_row_deleted=${owner.rows[0].is_deleted}`;
  } catch {
    return 'conflicting_sub=unknown';
  }
}

/**
 * Turns anything thrown during resolution into the HttpError the caller sees, logging the cause.
 * Input: `pool` (Queryable), `claims` (AccessClaims), `err` (unknown), `provisioning` (boolean): ensure_user was running
 * Returns: `Promise<HttpError>`
 */
async function classify(pool: Queryable, claims: AccessClaims, err: unknown, provisioning: boolean): Promise<HttpError> {
  if (err instanceof HttpError) {
    return err;
  }
  if (err instanceof DatabaseError) {
    return classifyDatabaseError(pool, claims, err, provisioning);
  }
  const code = (err as { code?: unknown }).code;
  const transient = isConnectionLoss(err);
  // Name and errno code only: a driver message can carry hosts and addresses.
  console.error(`Session resolution failed for sub=${claims.sub}: ${err instanceof Error ? err.name : typeof err} code=${typeof code === 'string' ? code : 'none'}${transient ? ' transient' : ''}`);
  return new HttpError(transient ? 'service_unavailable' : 'internal_error', err);
}

/**
 * The Postgres-error half of classify.
 * Input: `pool` (Queryable), `claims` (AccessClaims), `err` (DatabaseError), `provisioning` (boolean)
 * Returns: `Promise<HttpError>`
 */
async function classifyDatabaseError(pool: Queryable, claims: AccessClaims, err: DatabaseError, provisioning: boolean): Promise<HttpError> {
  const { sub } = claims;
  if (err.code === UNIQUE_VIOLATION_SQLSTATE && err.constraint === EMAIL_CONSTRAINT) {
    console.warn(`Provisioning unique violation for sub=${sub}: ${EMAIL_CONFLICT_LOG} ${await describeConflictOwner(pool, claims.email)}`);
    return new HttpError('account_conflict');
  }
  if (err.code === UNIQUE_VIOLATION_SQLSTATE && err.constraint === DISPLAY_NAME_CONSTRAINT) {
    console.error(`${PROVISIONING_DB_ERROR_LOG} for sub=${sub}: UniqueViolation constraint=${err.constraint} transient`);
    return new HttpError('service_unavailable', err);
  }
  if (err.code === NO_CAMPUS_SQLSTATE) {
    console.warn(`Provisioning refused for sub=${sub}: no campus for the email domain`);
    return new HttpError('forbidden');
  }
  const transient = isConnectionLoss(err) || (err.code !== undefined && TRANSIENT_SQLSTATES.has(err.code));
  // SQLSTATE and constraint only: Postgres messages can embed the failing row.
  console.error(`${provisioning ? PROVISIONING_DB_ERROR_LOG : 'Session query failed'} for sub=${sub}: DatabaseError pgcode=${err.code}${err.constraint ? ` constraint=${err.constraint}` : ''}${transient ? ' transient' : ''}`);
  return new HttpError(transient ? 'service_unavailable' : 'internal_error', err);
}
