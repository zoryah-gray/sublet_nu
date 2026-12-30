// Pressure test for session resolution: as many "containers" as UsersFn's reserved
// concurrency, each holding one connection (db/pool.ts max: 1) with app_user's role
// timeouts, all running at once. Proves the connection count never exceeds the reservation,
// every request ends in a defined outcome (no 500, no hang), and lock contention surfaces
// as 503 within lock_timeout. Gateway throttling and Lambda's own concurrency limit can
// only be measured against a deployed API (scripts/api-smoke.sh is the starting point).

import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { HttpError } from '../../functions/helpers/typescript/http-error';
import { resolveSession } from '../../functions/helpers/typescript/resolve-session';
import { captureLogs } from '../lambda-test-helpers';
import { USERS_FN_RESERVED_CONCURRENCY } from '../../lib/runtime-constants';
import { testDatabaseUrl, uniqueBase } from './test-database';

const DOMAIN = 'pressure.test.subletnu.invalid';
const APP_NAME = 'subletnu-pressure-test';
// app_user's role-level settings on RDS; the local test role has none, so set them per connection.
const APP_USER_TIMEOUTS = '-c statement_timeout=5000 -c lock_timeout=2000';
const REQUESTS_PER_CONTAINER = 30;
const databaseUrl = testDatabaseUrl();

const containers = Array.from({ length: USERS_FN_RESERVED_CONCURRENCY }, () => new Pool({
  connectionString: databaseUrl, max: 1, application_name: APP_NAME, options: APP_USER_TIMEOUTS,
}));
const admin = new Pool({ connectionString: databaseUrl, max: 2 });

type Kind = 'existing' | 'new' | 'conflict' | 'deleted';
interface Job { kind: Kind; claims: { sub: string; email: string; name: string | null } }

/** Runs resolveSession and returns the id or the HttpError code; any other throw is reported as raw. */
async function outcome(pool: Pool, claims: Job['claims']): Promise<string> {
  try {
    return await resolveSession(pool, claims);
  } catch (err) {
    return err instanceof HttpError ? err.code : `raw:${(err as Error).name}`;
  }
}

/**
 * Inserts a committed user.
 * Input: `sub` (string), `email` (string), `deleted` (inferred)
 * Returns: `Promise<string>`: users.id
 */
async function insertUser(sub: string, email: string, deleted = false): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO users (cognito_sub, display_name, email, campus_id, deleted_at)
     VALUES ($1, $2, $3, campus_for_email($3), CASE WHEN $4 THEN now() END) RETURNING id`,
    [sub, `p.${uniqueBase()}`, email, deleted],
  );
  return rows[0].id;
}

/**
 * Samples this test's open connections every 10 ms until stopped.
 * Returns: `()`: stop() returning the peak
 */
function watchConnections(): () => Promise<number> {
  let peak = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      const { rows } = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [APP_NAME]);
      peak = Math.max(peak, rows[0].n);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  })();
  return async () => {
    running = false;
    await loop;
    return peak;
  };
}

beforeAll(async () => {
  await admin.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await admin.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await admin.query("INSERT INTO campuses (name, email_domain) VALUES ('Pressure test campus', $1)", [DOMAIN]);
  captureLogs();
});

afterAll(async () => {
  jest.restoreAllMocks();
  await admin.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
  await admin.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await Promise.all([...containers, admin].map((pool) => pool.end()));
});

describe(`session resolution under ${USERS_FN_RESERVED_CONCURRENCY} concurrent containers`, () => {
  test('mixed load: never more connections than containers, every request a defined outcome', async () => {
    const existing = await Promise.all(Array.from({ length: 20 }, async () => {
      const claims = { sub: randomUUID(), email: `e.${uniqueBase()}@${DOMAIN}`, name: null };
      return { claims, id: await insertUser(claims.sub, claims.email) };
    }));
    const deleted = await Promise.all(Array.from({ length: 5 }, async () => {
      const claims = { sub: randomUUID(), email: `d.${uniqueBase()}@${DOMAIN}`, name: null };
      await insertUser(claims.sub, claims.email, true);
      return claims;
    }));
    // Every new sub is requested by several containers at once (parallel first-login requests).
    const newUsers = Array.from({ length: 30 }, () => ({ sub: randomUUID(), email: `n.${uniqueBase()}@${DOMAIN}`, name: 'Pressure Test' }));

    const queues: Job[][] = containers.map((_, c) => Array.from({ length: REQUESTS_PER_CONTAINER }, (_, i) => {
      const n = c * REQUESTS_PER_CONTAINER + i;
      switch (n % 10) {
        case 0: case 1: case 2: case 3: return { kind: 'existing' as const, claims: existing[n % existing.length].claims };
        case 4: case 5: case 6: return { kind: 'new' as const, claims: newUsers[(i + (n % 3)) % newUsers.length] };
        case 7: case 8: return { kind: 'conflict' as const, claims: { sub: randomUUID(), email: existing[n % existing.length].claims.email, name: null } };
        default: return { kind: 'deleted' as const, claims: deleted[n % deleted.length] };
      }
    }));

    const stop = watchConnections();
    const started = Date.now();
    const results = await Promise.all(containers.map(async (pool, c) => {
      const out: { job: Job; result: string }[] = [];
      for (const job of queues[c]) out.push({ job, result: await outcome(pool, job.claims) });
      return out;
    }));
    const elapsed = Date.now() - started;
    const peak = await stop();
    const flat = results.flat();

    expect(peak).toBeLessThanOrEqual(USERS_FN_RESERVED_CONCURRENCY);
    expect(elapsed).toBeLessThan(30_000);
    const byId = new Map<string, string>(existing.map((e) => [e.claims.sub, e.id]));
    for (const { job, result } of flat) {
      if (job.kind === 'existing') expect(result).toBe(byId.get(job.claims.sub));
      if (job.kind === 'conflict') expect(result).toBe('account_conflict');
      if (job.kind === 'deleted') expect(result).toBe('forbidden');
      if (job.kind === 'new') expect(result).toMatch(/^[0-9a-f-]{36}$/);
    }
    // Racing first logins for one sub all landed on one row.
    for (const user of newUsers) {
      const ids = new Set(flat.filter(({ job }) => job.claims.sub === user.sub).map(({ result }) => result));
      expect(ids.size).toBeLessThanOrEqual(1);
      const { rows } = await admin.query('SELECT 1 FROM users WHERE cognito_sub = $1', [user.sub]);
      expect(rows.length).toBe(ids.size);
    }
    console.warn(`pressure: ${flat.length} requests, ${containers.length} containers, peak ${peak} connections, ${elapsed} ms`);
  }, 60_000);

  test('lock contention surfaces as 503 within lock_timeout, never a hang or a 500', async () => {
    const email = `lock.${uniqueBase()}@${DOMAIN}`;
    const holder = await admin.connect();
    try {
      // An uncommitted insert of this email: every concurrent insert of it must wait on the index entry.
      await holder.query('BEGIN');
      await holder.query('SELECT ensure_user($1, $2, NULL)', [randomUUID(), email]);
      const started = Date.now();
      const results = await Promise.all(containers.map((pool) => outcome(pool, { sub: randomUUID(), email, name: null })));
      const elapsed = Date.now() - started;
      expect(results).toEqual(containers.map(() => 'service_unavailable'));
      // lock_timeout is 2 s and the containers wait in parallel.
      expect(elapsed).toBeLessThan(4_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 30_000);
});
