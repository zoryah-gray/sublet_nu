// The GET /users/me handler end to end (token check -> session -> own row) against a local
// Postgres. getPool is replaced with a pool on the local database; pool.ts itself needs RDS.

import { randomUUID } from 'crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { Pool } from 'pg';
import { getPool } from '../../db/pool';
import { handler } from '../../functions/users/get-users-me';
import { testDatabaseUrl, uniqueBase } from './test-database';

jest.mock('../../db/pool', () => ({ getPool: jest.fn() }));

const DOMAIN = 'handler.test.subletnu.invalid';
const pool = new Pool({ connectionString: testDatabaseUrl(), max: 2 });
let logLines: string[] = [];

/**
 * An API Gateway event as delivered after the authorizer passed.
 * Input: `claims` (Record<string, string>)
 * Returns: `APIGatewayProxyEventV2WithJWTAuthorizer`
 */
function eventWith(claims: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer {
  return { requestContext: { authorizer: { jwt: { claims, scopes: null } } } } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

/**
 * Claims of an access token for a new sign-in.
 * Input: `overrides` (Record<string, string>)
 * Returns: `Record<string, string>`
 */
function accessClaims(overrides: Record<string, string> = {}): Record<string, string> {
  return { sub: randomUUID(), token_use: 'access', email: `h.${uniqueBase()}@${DOMAIN}`, name: 'Ada Gray', ...overrides };
}

/**
 * Calls the handler.
 * Input: `claims` (Record<string, string>)
 * Returns: `Promise<`: status, parsed body (never an empty string), raw body and headers
 */
async function call(claims: Record<string, string>): Promise<{ status: number; body: Record<string, string>; raw: string; headers: Record<string, string> }> {
  const result = (await handler(eventWith(claims), { getRemainingTimeInMillis: () => 15_000 })) as { statusCode: number; body: string; headers: Record<string, string> };
  return { status: result.statusCode, body: JSON.parse(result.body), raw: result.body, headers: result.headers };
}

beforeAll(async () => {
  await pool.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await pool.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await pool.query("INSERT INTO campuses (name, email_domain) VALUES ('Handler test campus', $1)", [DOMAIN]);
});

beforeEach(() => {
  logLines = [];
  (getPool as jest.Mock).mockReset().mockReturnValue(pool);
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

describe('GET /users/me handler', () => {
  it('returns the caller\'s own row, creating it on first sign-in', async () => {
    const claims = accessClaims();
    const { status, body } = await call(claims);
    expect(status).toBe(200);
    expect(body).toMatchObject({ email: claims.email, fullName: 'Ada Gray' });
    expect(Object.keys(body).sort()).toEqual(['campusId', 'displayName', 'email', 'fullName', 'id']);
  });

  it('returns only the caller, never another user, when both exist', async () => {
    const first = accessClaims();
    const second = accessClaims();
    const a = await call(first);
    const b = await call(second);
    expect(a.body.id).not.toBe(b.body.id);
    expect(b.body.email).toBe(second.email);
    expect((await call(first)).body.id).toBe(a.body.id);
  });

  it('marks every response no-store, success and error alike', async () => {
    expect((await call(accessClaims())).headers['cache-control']).toBe('no-store');
    expect((await call({ ...accessClaims(), token_use: 'id' })).headers['cache-control']).toBe('no-store');
  });

  it('rejects an ID token with 401 before touching the database', async () => {
    const { status, body } = await call({ ...accessClaims(), token_use: 'id' });
    expect(status).toBe(401);
    expect(body).toEqual({ error: 'unauthorized' });
    expect(getPool).not.toHaveBeenCalled();
  });

  it('a missing email is 401 and writes no row (never an empty or invented email)', async () => {
    const claims = accessClaims();
    delete claims.email;
    const { status } = await call(claims);
    expect(status).toBe(401);
    expect(getPool).not.toHaveBeenCalled();
    const { rows } = await pool.query('SELECT 1 FROM users WHERE cognito_sub = $1', [claims.sub]);
    expect(rows).toHaveLength(0);
  });

  it('a soft-deleted user gets 403 and the row is not changed', async () => {
    const claims = accessClaims();
    expect((await call(claims)).status).toBe(200);
    await pool.query('UPDATE users SET deleted_at = now() WHERE cognito_sub = $1', [claims.sub]);
    const before = JSON.stringify((await pool.query('SELECT * FROM users WHERE cognito_sub = $1', [claims.sub])).rows);
    const { status, body } = await call(claims);
    expect(status).toBe(403);
    expect(body).toEqual({ error: 'forbidden' });
    expect(JSON.stringify((await pool.query('SELECT * FROM users WHERE cognito_sub = $1', [claims.sub])).rows)).toBe(before);
  });

  it('an email held by another account is 409 with no email in the response or any log line', async () => {
    const owner = accessClaims();
    await call(owner);
    const intruder = accessClaims({ email: owner.email });
    const { status, body, raw } = await call(intruder);
    expect(status).toBe(409);
    expect(body).toEqual({ error: 'account_conflict' });
    const everything = [raw, ...logLines].join('\n');
    expect(everything).not.toContain(owner.email);
    expect(everything).not.toContain(owner.email.split('@')[0]);
    expect(everything).toContain(`conflicting_sub=${owner.sub}`);
  });

  it('a pooled connection the server killed while idle still gives 200, 20 times in a row', async () => {
    const claims = accessClaims();
    const single = new Pool({ connectionString: testDatabaseUrl(), max: 1 });
    single.on('error', () => undefined);
    (getPool as jest.Mock).mockReturnValue(single);
    try {
      expect((await call(claims)).status).toBe(200);
      for (let round = 0; round < 20; round += 1) {
        // The pool's one idle connection is killed, as an RDS reboot or failover would.
        const { rows } = await single.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
        const { status } = await call(claims);
        expect(status).toBe(200);
      }
    } finally {
      await single.end();
    }
  }, 60_000);

  it('an unexpected failure is a 500 that names no detail', async () => {
    (getPool as jest.Mock).mockReturnValue({ query: () => Promise.reject(new TypeError('secret detail')) });
    const { status, raw } = await call(accessClaims());
    expect(status).toBe(500);
    expect(raw).not.toContain('secret');
  });
});
