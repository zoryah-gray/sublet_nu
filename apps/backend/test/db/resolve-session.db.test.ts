// resolveSession() against a migrated local Postgres. The paths under test commit rows
// (and one aborts a transaction), so they use a real pool on a throwaway test campus and
// clean up after themselves.

import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { HttpError } from '../../functions/helpers/typescript/http-error';
import { resolveSession, type Queryable } from '../../functions/helpers/typescript/resolve-session';
import { EMAIL_CONFLICT_LOG } from '../../lib/runtime-constants';
import { testDatabaseUrl, uniqueBase } from './test-database';

const DOMAIN = 'session.test.subletnu.invalid';
const pool = new Pool({ connectionString: testDatabaseUrl(), max: 2 });
let logLines: string[] = [];

/**
 * The email and sub of a user that would sign in for the first time.
 * Returns: fresh claims
 */
function newClaims(): { sub: string; email: string; name: string | null } {
  return { sub: randomUUID(), email: `s.${uniqueBase()}@${DOMAIN}`, name: 'Ada Gray' };
}

/**
 * Wraps the pool, recording each statement's text.
 * Input: `skipFirstRead` (inferred)
 */
function recording(skipFirstRead = false): { db: Queryable; sql: string[] } {
  const sql: string[] = [];
  const db: Queryable = {
    query: ((text: string, values?: unknown[]) => {
      sql.push(text);
      // Simulates "fast path missed": the lookup returns no rows although the row exists.
      if (skipFirstRead && sql.length === 1) return Promise.resolve({ rows: [], rowCount: 0 });
      return pool.query(text, values);
    }) as Queryable['query'],
  };
  return { db, sql };
}

/**
 * Inserts a committed users row on the test campus.
 * Input: `sub` (string), `email` (string), `deleted` (inferred)
 * Returns: `Promise<string>`: users.id
 */
async function insertUser(sub: string, email: string, deleted = false): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO users (cognito_sub, display_name, email, campus_id, deleted_at)
     VALUES ($1, $2, $3, campus_for_email($3), CASE WHEN $4 THEN now() END) RETURNING id`,
    [sub, `t.${uniqueBase()}`, email, deleted],
  );
  return rows[0].id;
}

/** The whole users table slice for the test campus, serialized, to prove nothing was written. */
async function snapshot(): Promise<string> {
  const { rows } = await pool.query('SELECT * FROM users WHERE email LIKE $1 ORDER BY id', [`%@${DOMAIN}`]);
  return JSON.stringify(rows);
}

/** Runs resolveSession and returns the id, or the HttpError code. */
async function resolveOutcome(db: Queryable, claims: ReturnType<typeof newClaims>): Promise<string> {
  try {
    return await resolveSession(db, claims);
  } catch (err) {
    if (err instanceof HttpError) return err.code;
    throw err;
  }
}

beforeAll(async () => {
  await pool.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await pool.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await pool.query("INSERT INTO campuses (name, email_domain) VALUES ('Session test campus', $1)", [DOMAIN]);
});

beforeEach(() => {
  logLines = [];
  jest.spyOn(console, 'log').mockImplementation((line: string) => {
    logLines.push(String(line));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await pool.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await pool.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await pool.end();
});

describe('resolveSession', () => {
  it('happy path: a known sub resolves on the fast path, without calling ensure_user', async () => {
    const claims = newClaims();
    const id = await insertUser(claims.sub, claims.email);
    const { db, sql } = recording();
    expect(await resolveOutcome(db, claims)).toBe(id);
    expect(sql).toHaveLength(1);
    expect(sql.join(' ')).not.toContain('ensure_user');
    expect(logLines.join('\n')).not.toContain('user-provisioned-by-api');
  });

  it('healing path: a sub with no row gets one, and the heal is logged by sub', async () => {
    const claims = newClaims();
    const id = await resolveOutcome(recording().db, claims);
    const { rows } = await pool.query('SELECT id, email, full_name FROM users WHERE cognito_sub = $1', [claims.sub]);
    expect(rows).toHaveLength(1);
    expect(id).toBe(rows[0].id);
    expect(rows[0].full_name).toBe('Ada Gray');
    expect(logLines).toContain(`user-provisioned-by-api sub=${claims.sub}`);
  });

  it('two concurrent first requests for one sub both succeed with the same row', async () => {
    const claims = newClaims();
    const [a, b] = await Promise.all([resolveOutcome(recording().db, claims), resolveOutcome(recording().db, claims)]);
    expect(a).toBe(b);
    const { rows } = await pool.query('SELECT 1 FROM users WHERE cognito_sub = $1', [claims.sub]);
    expect(rows).toHaveLength(1);
  });

  it('soft-deleted user on the fast path: 403, no mutation', async () => {
    const claims = newClaims();
    await insertUser(claims.sub, claims.email, true);
    const before = await snapshot();
    expect(await resolveOutcome(recording().db, claims)).toBe('forbidden');
    expect(await snapshot()).toBe(before);
  });

  it('soft-deleted user reaching ensure_user (fast path missed): still 403, row not revived or touched', async () => {
    // ensure_user returns a deleted row's id as if it were fine; only the separate deleted_at check stops it.
    const claims = newClaims();
    const id = await insertUser(claims.sub, claims.email, true);
    const before = await snapshot();
    const { db, sql } = recording(true);
    expect(await resolveOutcome(db, claims)).toBe('forbidden');
    expect(sql.some((text) => text.includes('ensure_user'))).toBe(true);
    expect(sql[sql.length - 1]).toContain('deleted_at IS NOT NULL');
    expect(await snapshot()).toBe(before);
    const { rows } = await pool.query('SELECT deleted_at FROM users WHERE id = $1', [id]);
    expect(rows[0].deleted_at).not.toBeNull();
  });

  it('email held by another sub: 409 account_conflict, logging the owner sub but never the email', async () => {
    const claims = newClaims();
    const ownerSub = randomUUID();
    await insertUser(ownerSub, claims.email);
    const before = await snapshot();
    expect(await resolveOutcome(recording().db, claims)).toBe('account_conflict');
    const logged = logLines.join('\n');
    expect(logged).toContain(EMAIL_CONFLICT_LOG);
    expect(logged).toContain(`conflicting_sub=${ownerSub} old_row_deleted=false`);
    expect(logged).not.toContain(claims.email);
    expect(logged).not.toContain(claims.email.split('@')[0]);
    expect(logged).not.toContain('Ada Gray');
    expect(await snapshot()).toBe(before);
  });

  it('conflict with a soft-deleted owner is logged as old_row_deleted=true', async () => {
    const claims = newClaims();
    const ownerSub = randomUUID();
    await insertUser(ownerSub, claims.email, true);
    expect(await resolveOutcome(recording().db, claims)).toBe('account_conflict');
    expect(logLines.join('\n')).toContain(`conflicting_sub=${ownerSub} old_row_deleted=true`);
  });

  it('an email on a domain with no campus: 403, nothing written', async () => {
    const claims = { sub: randomUUID(), email: `nobody@no-campus.${DOMAIN}.invalid`, name: null };
    expect(await resolveOutcome(recording().db, claims)).toBe('forbidden');
    const { rows } = await pool.query('SELECT 1 FROM users WHERE cognito_sub = $1', [claims.sub]);
    expect(rows).toHaveLength(0);
  });

  it('a lock or statement timeout is a 503, not a 500 or a hang', async () => {
    const claims = newClaims();
    const holder = await pool.connect();
    try {
      // Lock the unique index entry the new row would need: a concurrent insert of the same email waits.
      await holder.query('BEGIN');
      await holder.query('SELECT ensure_user($1, $2, NULL)', [randomUUID(), claims.email]);
      const waiting = new Pool({ connectionString: testDatabaseUrl(), max: 1, options: '-c lock_timeout=300 -c statement_timeout=2000' });
      try {
        expect(await resolveOutcome(waiting, claims)).toBe('service_unavailable');
      } finally {
        await waiting.end();
      }
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('a connection failure is a 503', async () => {
    const dead = new Pool({ host: '127.0.0.1', port: 1, user: 'x', database: 'x', max: 1, connectionTimeoutMillis: 500 });
    try {
      expect(await resolveOutcome(dead, newClaims())).toBe('service_unavailable');
    } finally {
      await dead.end();
    }
  });
});
