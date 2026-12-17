// ensure_user() under concurrent calls (1796101774486). Races need separate
// connections that commit, so race rows go on a test campus and are deleted
// afterwards; the retry-limit and down tests run in a rolled-back transaction.

import { Client } from 'pg';
import { randomUUID } from 'crypto';
import { migrationSql } from './migration-sql';
import { testDatabaseUrl, uniqueBase } from './test-database';

const databaseUrl = testDatabaseUrl();

const DOMAIN = 'race.test.subletnu.invalid';
// One more than ensure_user's 10 display-name retries.
const RACERS = 11;
const clients = Array.from({ length: RACERS + 1 }, () => new Client({ connectionString: databaseUrl }));
const [admin, ...racers] = clients;

/**
 * Calls ensure_user once per argument set, each on its own connection at the same time.
 * Input: `calls` ([string, string][])
 * Returns: `Promise<PromiseSettledResult<string>[]>`: settled results
 */
function race(calls: [string, string][]): Promise<PromiseSettledResult<string>[]> {
  return Promise.allSettled(calls.map(async ([sub, email], i) => {
    const { rows } = await racers[i].query<{ id: string }>('SELECT ensure_user($1, $2, NULL) AS id', [sub, email]);
    return rows[0].id;
  }));
}

/** Rejection codes and constraints from settled results, for readable failures. */
function failures(results: PromiseSettledResult<string>[]): string[] {
  return results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => `${result.reason.code}:${result.reason.constraint}`);
}

/** ensure_user's definition, whitespace-collapsed for comparison. */
async function ensureUserDefinition(): Promise<string> {
  const { rows } = await admin.query("SELECT pg_get_functiondef('ensure_user'::regproc) AS def");
  return rows[0].def.replace(/\s+/g, ' ').trim();
}

/**
 * Inside the current transaction: makes every insert of an exhaust.* email lose its
 * display name, then calls ensure_user once.
 * Returns: `{ code: string; constraint: string; attempts: number }`: the error and how many inserts it tried
 */
async function attemptsUntilExhausted(): Promise<{ code: string; constraint: string; attempts: number }> {
  await admin.query('ALTER SEQUENCE test_name_attempts RESTART');
  await admin.query('SAVEPOINT exhaust');
  try {
    await admin.query('SELECT ensure_user($1, $2, NULL)', [randomUUID(), `exhaust.${uniqueBase()}@${DOMAIN}`]);
    throw new Error('expected ensure_user to give up');
  } catch (error) {
    await admin.query('ROLLBACK TO SAVEPOINT exhaust');
    const { rows } = await admin.query<{ attempts: string }>('SELECT last_value AS attempts FROM test_name_attempts');
    const { code, constraint } = error as { code: string; constraint: string };
    return { code, constraint, attempts: Number(rows[0].attempts) };
  }
}

beforeAll(async () => {
  await Promise.all(clients.map((client) => client.connect()));
  // A hang becomes a 57014 failure instead of a stuck test run.
  await Promise.all(racers.map((racer) => racer.query("SET statement_timeout = '5s'")));
  await admin.query(`DELETE FROM users WHERE email LIKE '%@' || $1`, [DOMAIN]);
  await admin.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await admin.query("INSERT INTO campuses (name, email_domain) VALUES ('Race test campus', $1)", [DOMAIN]);
});

afterAll(async () => {
  await admin.query(`DELETE FROM users WHERE email LIKE '%@' || $1`, [DOMAIN]);
  await admin.query('DELETE FROM campuses WHERE email_domain = $1', [DOMAIN]);
  await Promise.all(clients.map((client) => client.end()));
});

describe('ensure_user concurrency', () => {
  test('two calls for one new sub both return its row, never a false email conflict', async () => {
    // Before 1796101774486, about 49 of 50 rounds failed with users_email_key.
    for (let round = 0; round < 20; round += 1) {
      const sub = randomUUID();
      const email = `same.sub.${uniqueBase()}@${DOMAIN}`;
      const results = await race([[sub, email], [sub, email]]);
      expect(failures(results)).toEqual([]);
      const ids = results.map((result) => (result as PromiseFulfilledResult<string>).value);
      expect(new Set(ids).size).toBe(1);
    }
  });

  test('two different subs racing on one email: exactly one wins, the other gets users_email_key', async () => {
    for (let round = 0; round < 20; round += 1) {
      const email = `same.email.${uniqueBase()}@${DOMAIN}`;
      const results = await race([[randomUUID(), email], [randomUUID(), email]]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(failures(results)).toEqual(['23505:users_email_key']);
    }
  });

  test(`${RACERS} new users with one name base all get distinct names`, async () => {
    // Each lost insert means another racer committed that name, so a racer loses at
    // most RACERS - 1 = 10 times: exactly the retry limit, never past it.
    for (let round = 0; round < 3; round += 1) {
      const base = uniqueBase();
      const results = await race(racers.map((_, i) => [randomUUID(), `${base}${i + 1}@${DOMAIN}`]));
      expect(failures(results)).toEqual([]);
      const { rows } = await admin.query<{ n: number }>(
        'SELECT count(DISTINCT display_name)::int AS n FROM users WHERE display_name LIKE $1',
        [`${base}%`],
      );
      expect(rows[0].n).toBe(RACERS);
    }
  });

  test('an email held by another sub still raises users_email_key (account conflict)', async () => {
    const email = `taken.${uniqueBase()}@${DOMAIN}`;
    await admin.query('SELECT ensure_user($1, $2, NULL)', [randomUUID(), email]);
    await expect(admin.query('SELECT ensure_user($1, $2, NULL)', [randomUUID(), email]))
      .rejects.toMatchObject({ code: '23505', constraint: 'users_email_key' });
  });
});

describe('ensure_user retry limit and down (rolled back)', () => {
  beforeEach(async () => {
    await admin.query('BEGIN');
    await admin.query('CREATE SEQUENCE test_name_attempts');
    await admin.query(`
      CREATE FUNCTION test_name_taken() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM nextval('test_name_attempts');
        RAISE unique_violation USING CONSTRAINT = 'users_display_name_key';
      END $$`);
    await admin.query(`
      CREATE TRIGGER name_taken BEFORE INSERT ON users FOR EACH ROW
        WHEN (NEW.email LIKE 'exhaust.%') EXECUTE FUNCTION test_name_taken()`);
  });

  afterEach(async () => {
    await admin.query('ROLLBACK');
  });

  test('gives up after 1 + 10 inserts with users_display_name_key (retry exhaustion)', async () => {
    expect(await attemptsUntilExhausted()).toEqual({ code: '23505', constraint: 'users_display_name_key', attempts: 11 });
  });

  test('down restores 1796101774482: 3 retries and its exact definition', async () => {
    await admin.query(migrationSql('1796101774486_ensure-user-concurrency.mjs', 'down'));
    expect((await attemptsUntilExhausted()).attempts).toBe(4);

    const restored = await ensureUserDefinition();
    await admin.query('DROP FUNCTION ensure_user(uuid, text, text)');
    await admin.query(migrationSql('1796101774482_ensure-user-function.mjs', 'up'));
    expect(restored).toBe(await ensureUserDefinition());
  });
});
