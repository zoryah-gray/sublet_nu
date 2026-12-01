// ensure_user() against a real Postgres (1796101774482_ensure-user-function).
// Expects every migration applied to DATABASE_URL, like the other DB tests.
//
// The concurrency cases need two sessions and committed rows, so unlike the
// rolled-back tests in sublets.db.test.ts these commit. Every row uses the
// @test.subletnu.invalid campus created in beforeAll, or a sub recorded in
// `created`, and is deleted afterwards.

import { randomUUID } from 'crypto';
import { Client, DatabaseError } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set — DB tests need a migrated Postgres to run against.');
}

const TEST_DOMAIN = 'test.subletnu.invalid';
const first = new Client({ connectionString: databaseUrl });
const second = new Client({ connectionString: databaseUrl });
const observer = new Client({ connectionString: databaseUrl });
const created: string[] = [];

/** A display-name base no real row uses. Output: lowercase letters only. */
function uniqueBase(): string {
  return `t${randomUUID().replace(/[^a-f]/g, '').slice(0, 10)}`;
}

/** Calls ensure_user on a client and records the sub for cleanup. Output: users.id. */
async function ensureUser(client: Client, sub: string, email: string, fullName: string | null = null): Promise<string> {
  created.push(sub);
  const result = await client.query<{ id: string }>('SELECT ensure_user($1, $2, $3) AS id', [sub, email, fullName]);
  return result.rows[0].id;
}

/** The users row for a sub. Output: display_name, email, full_name, campus domain. */
async function rowFor(sub: string) {
  const result = await observer.query<{ display_name: string; email: string; full_name: string | null; email_domain: string }>(
    `SELECT u.display_name, u.email, u.full_name, c.email_domain
     FROM users u JOIN campuses c ON c.id = u.campus_id WHERE u.cognito_sub = $1`,
    [sub],
  );
  return result.rows;
}

/**
 * Polls pg_stat_activity until the session with this pid waits on a lock, so a
 * race test proves real contention instead of two sequential calls. Throws after ~5 s.
 */
async function blockedOnLock(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await observer.query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (result.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('second session never waited on a lock');
}

/** Runs a query expected to fail. Output: its SQLSTATE and constraint name. */
async function errorOf(query: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await query;
  } catch (err) {
    if (err instanceof DatabaseError) return { code: err.code, constraint: err.constraint };
    throw err;
  }
  throw new Error('expected the query to fail');
}

beforeAll(async () => {
  await Promise.all([first.connect(), second.connect(), observer.connect()]);
  await observer.query(
    `INSERT INTO campuses (name, email_domain) VALUES ('ensure_user test campus', $1) ON CONFLICT (email_domain) DO NOTHING`,
    [TEST_DOMAIN],
  );
});

afterEach(async () => {
  await observer.query('DELETE FROM users WHERE cognito_sub = ANY($1::uuid[])', [created.splice(0)]);
});

afterAll(async () => {
  await observer.query('DELETE FROM campuses WHERE email_domain = $1', [TEST_DOMAIN]);
  await Promise.all([first.end(), second.end(), observer.end()]);
});

describe('ensure_user', () => {
  test('a new sub creates one row: lowercased email, trimmed name, campus from the domain', async () => {
    const sub = randomUUID();
    const base = uniqueBase();
    await ensureUser(first, sub, `${base.toUpperCase()}2021@${TEST_DOMAIN}`, '  Ally Goodman ');
    expect(await rowFor(sub)).toEqual([
      { display_name: base, email: `${base}2021@${TEST_DOMAIN}`, full_name: 'Ally Goodman', email_domain: TEST_DOMAIN },
    ]);
  });

  test('the same sub twice returns the same id and leaves one row', async () => {
    const sub = randomUUID();
    const email = `${uniqueBase()}@${TEST_DOMAIN}`;
    const id = await ensureUser(first, sub, email);
    expect(await ensureUser(first, sub, email)).toBe(id);
    expect(await rowFor(sub)).toHaveLength(1);
  });

  test('two concurrent calls for the same new sub create exactly one row', async () => {
    const sub = randomUUID();
    const email = `${uniqueBase()}@${TEST_DOMAIN}`;
    await first.query('BEGIN');
    const firstId = await ensureUser(first, sub, email);
    const secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const secondCall = ensureUser(second, sub, email);
    await blockedOnLock(secondPid);
    await first.query('COMMIT');
    expect(await secondCall).toBe(firstId);
    expect(await rowFor(sub)).toHaveLength(1);
  });

  test('a display-name collision gets the smallest free suffix >= 2', async () => {
    const base = uniqueBase();
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await ensureUser(first, a, `${base}@${TEST_DOMAIN}`);
    await ensureUser(first, b, `${base}99@${TEST_DOMAIN}`);
    await ensureUser(first, c, `${base}7@${TEST_DOMAIN}`);
    expect((await rowFor(b))[0].display_name).toBe(`${base}2`);
    expect((await rowFor(c))[0].display_name).toBe(`${base}3`);
  });

  test('two different subs racing on the same name base both succeed', async () => {
    const base = uniqueBase();
    const [a, b] = [randomUUID(), randomUUID()];
    await first.query('BEGIN');
    await ensureUser(first, a, `${base}@${TEST_DOMAIN}`);
    const secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    // Can't see the uncommitted name, so it picks the same one, then waits on the unique index.
    const secondCall = ensureUser(second, b, `${base}5@${TEST_DOMAIN}`);
    await blockedOnLock(secondPid);
    await first.query('COMMIT');
    await secondCall;
    expect((await rowFor(a))[0].display_name).toBe(base);
    expect((await rowFor(b))[0].display_name).toBe(`${base}2`);
  });

  test('an email already under another sub raises on users_email_key (account conflict)', async () => {
    const email = `${uniqueBase()}@${TEST_DOMAIN}`;
    await ensureUser(first, randomUUID(), email);
    expect(await errorOf(ensureUser(first, randomUUID(), email.toUpperCase()))).toEqual({ code: '23505', constraint: 'users_email_key' });
  });

  test('an email domain with no campus raises SNU01 and writes nothing', async () => {
    const sub = randomUUID();
    expect((await errorOf(ensureUser(first, sub, `${uniqueBase()}@nowhere.invalid`))).code).toBe('SNU01');
    expect((await observer.query('SELECT 1 FROM users WHERE cognito_sub = $1', [sub])).rowCount).toBe(0);
  });

  test('a subdomain matches a campus that allows subdomains (u.northwestern.edu -> northwestern.edu)', async () => {
    const sub = randomUUID();
    await ensureUser(first, sub, `${uniqueBase()}@u.northwestern.edu`);
    expect((await rowFor(sub))[0].email_domain).toBe('northwestern.edu');
  });

  test('a subdomain does not match a campus that requires an exact domain', async () => {
    expect((await errorOf(ensureUser(first, randomUUID(), `${uniqueBase()}@mail.${TEST_DOMAIN}`))).code).toBe('SNU01');
  });

  test('an existing sub is returned even when soft-deleted (authorization is the caller\'s job)', async () => {
    const sub = randomUUID();
    const id = await ensureUser(first, sub, `${uniqueBase()}@${TEST_DOMAIN}`);
    await observer.query('UPDATE users SET deleted_at = now() WHERE id = $1', [id]);
    expect(await ensureUser(first, sub, `${uniqueBase()}@${TEST_DOMAIN}`)).toBe(id);
  });
});
