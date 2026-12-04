// Every route handler calls resolveSession(pool, claims) right after requireAccessToken.
//
// Three steps, deliberately NOT collapsed into one:
//   1. fast path: look the sub up (one indexed read, the normal case);
//   2. on a miss, ensure_user() creates the row (a failed PostConfirmation heals here);
//   3. a separate deleted_at check before proceeding.
// ensure_user() returns the id of an existing row for a sub whether or not it is
// soft-deleted, and never revives it. So "ensure_user returned an id" does not mean
// "this user may proceed": folding step 3 into step 2 lets a deleted user through with a 200.
import { DatabaseError, type Pool } from 'pg';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../lib/log-strings';
import { HttpError } from './http-error';
import type { AccessClaims } from './require-access-token';

const EMAIL_CONSTRAINT = 'users_email_key';
const DISPLAY_NAME_CONSTRAINT = 'users_display_name_key';
// ensure_user raises SNU01 when no campus matches the email domain.
const NO_CAMPUS_SQLSTATE = 'SNU01';
// deadlock, serialization failure, lock_timeout, statement_timeout: contention, so the caller retries.
const TRANSIENT_SQLSTATES = new Set(['40P01', '40001', '55P03', '57014']);
const UNIQUE_VIOLATION_SQLSTATE = '23505';
// Not a DatabaseError: the driver or socket failed before Postgres answered.
const TRANSIENT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE']);
const TRANSIENT_NETWORK_MESSAGES = ['timeout exceeded when trying to connect', 'Connection terminated', 'Client has encountered a connection error'];

// All this module needs from the pool, so tests can wrap it to record the SQL it runs.
export type Queryable = Pick<Pool, 'query'>;

/**
 * Finds or creates the caller's users row, and refuses a soft-deleted account.
 * Input: the shared pool, the verified claims. Output: users.id.
 * Throws HttpError: 403 (deleted, or no campus for the email domain), 409 account_conflict,
 * 503 (contention or connection trouble), 500 (anything else). Logs ids and error classes,
 * never the email, the name or the driver's message.
 */
export async function resolveSession(pool: Queryable, claims: AccessClaims): Promise<string> {
  const { sub } = claims;
  try {
    const found = await pool.query<{ id: string; is_deleted: boolean }>(
      'SELECT id, deleted_at IS NOT NULL AS is_deleted FROM users WHERE cognito_sub = $1',
      [sub],
    );
    if (found.rows.length > 0) {
      return requireActive(found.rows[0].id, found.rows[0].is_deleted);
    }
    const userId = await provisionUser(pool, claims);
    const state = await pool.query<{ is_deleted: boolean }>('SELECT deleted_at IS NOT NULL AS is_deleted FROM users WHERE id = $1', [userId]);
    return requireActive(userId, state.rows[0]?.is_deleted ?? true);
  } catch (err) {
    throw await classify(pool, claims, err);
  }
}

/** Passes the id through unless the account is soft-deleted. Input: users.id, deleted flag. Throws 403. */
function requireActive(userId: string, isDeleted: boolean): string {
  if (isDeleted) {
    throw new HttpError('forbidden');
  }
  return userId;
}

/** Runs ensure_user for a sub with no row yet. Input: pool, claims. Output: users.id; logs the heal. */
async function provisionUser(pool: Queryable, claims: AccessClaims): Promise<string> {
  const created = await pool.query<{ id: string }>('SELECT ensure_user($1, $2, $3) AS id', [claims.sub, claims.email, claims.name]);
  console.log(`user-provisioned-by-api sub=${claims.sub}`);
  return created.rows[0].id;
}

/**
 * Names the row that holds a conflicting email: its sub and whether it is soft-deleted, never the email.
 * Input: pool, email. Output: "conflicting_sub=<sub> old_row_deleted=<bool>", "conflicting_sub=none",
 * or "conflicting_sub=unknown" when the lookup itself fails. Same shape as post_confirmation.py.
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
 * Input: pool, claims, the thrown value. Output: the error to throw.
 */
async function classify(pool: Queryable, claims: AccessClaims, err: unknown): Promise<HttpError> {
  if (err instanceof HttpError) {
    return err;
  }
  if (err instanceof DatabaseError) {
    return classifyDatabaseError(pool, claims, err);
  }
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : '';
  const transient = (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) || TRANSIENT_NETWORK_MESSAGES.some((m) => message.includes(m));
  // Name and errno code only: a driver message can carry hosts and addresses.
  console.log(`Session resolution failed for sub=${claims.sub}: ${err instanceof Error ? err.name : typeof err} code=${typeof code === 'string' ? code : 'none'}${transient ? ' transient' : ''}`);
  return new HttpError(transient ? 'service_unavailable' : 'internal_error');
}

/** The Postgres-error half of classify. Input: pool, claims, the DatabaseError. Output: the error to throw. */
async function classifyDatabaseError(pool: Queryable, claims: AccessClaims, err: DatabaseError): Promise<HttpError> {
  const { sub } = claims;
  if (err.code === UNIQUE_VIOLATION_SQLSTATE && err.constraint === EMAIL_CONSTRAINT) {
    console.log(`Provisioning unique violation for sub=${sub}: ${EMAIL_CONFLICT_LOG} ${await describeConflictOwner(pool, claims.email)}`);
    return new HttpError('account_conflict');
  }
  if (err.code === UNIQUE_VIOLATION_SQLSTATE && err.constraint === DISPLAY_NAME_CONSTRAINT) {
    console.log(`${PROVISIONING_DB_ERROR_LOG} for sub=${sub}: UniqueViolation constraint=${err.constraint} transient`);
    return new HttpError('service_unavailable');
  }
  if (err.code === NO_CAMPUS_SQLSTATE) {
    console.log(`Provisioning refused for sub=${sub}: no campus for the email domain`);
    return new HttpError('forbidden');
  }
  // SQLSTATE and constraint only: Postgres messages can embed the failing row.
  console.log(`${PROVISIONING_DB_ERROR_LOG} for sub=${sub}: DatabaseError pgcode=${err.code}${err.constraint ? ` constraint=${err.constraint}` : ''}`);
  return new HttpError(err.code !== undefined && TRANSIENT_SQLSTATES.has(err.code) ? 'service_unavailable' : 'internal_error');
}
