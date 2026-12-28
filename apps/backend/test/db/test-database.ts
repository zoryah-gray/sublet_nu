import { randomUUID } from 'crypto';
import { Client, DatabaseError } from 'pg';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * DATABASE_URL for DB tests, refusing anything but a local Postgres (several tests commit and delete rows, so RDS would take real writes). Throws when it's unset, unparseable or not local.
 * Returns: `string`: the URL
 */
export function testDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set — DB tests need a migrated Postgres to run against.');
  }
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a URL — DB tests only run against a local Postgres.');
  }
  // An empty host falls back to PGHOST, and ?host= / ?hostaddr= override the URL's host.
  const overridden = url.searchParams.has('host') || url.searchParams.has('hostaddr');
  if (!LOCAL_HOSTS.has(url.hostname) || overridden) {
    throw new Error(`DATABASE_URL host "${url.hostname}" is not local — DB tests commit and delete rows, so they only run against localhost.`);
  }
  return databaseUrl;
}

/**
 * Registers Jest hooks that connect the client once and run every test in a rolled-back transaction. Call before the file's own beforeEach hooks so they run inside it.
 * Input: `client` (Client)
 * Returns: `void`
 */
export function useRolledBackTransaction(client: Client): void {
  beforeAll(async () => {
    await client.connect();
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await client.query('BEGIN');
  });
  afterEach(async () => {
    await client.query('ROLLBACK');
  });
}

/**
 * A throwaway name for a test row.
 * Input: `prefix` (string, says which test made it)
 * Returns: `string`
 */
export function randomName(prefix: string): string {
  return `${prefix}.${Math.random().toString(36).slice(2)}`;
}

/**
 * A display-name base no real row uses.
 * Returns: `string`: lowercase letters only, so trailing-digit stripping can't change it
 */
export function uniqueBase(): string {
  return `t${randomUUID().replace(/[^a-f]/g, '').slice(0, 10)}`;
}

/**
 * Inserts a users row on the campus its email's domain maps to, with a random display name.
 * Input: `client` (Client, connected), `email` (string)
 * Returns: `Promise<{ id: string; cognitoSub: string }>`
 */
export async function insertUser(client: Client, email: string): Promise<{ id: string; cognitoSub: string }> {
  const { rows } = await client.query<{ id: string; cognitoSub: string }>(
    `INSERT INTO users (cognito_sub, display_name, email, campus_id)
     VALUES (gen_random_uuid(), $1, $2, campus_for_email($2)) RETURNING id, cognito_sub AS "cognitoSub"`,
    [randomName('test.user'), email],
  );
  return rows[0];
}

/**
 * Runs a query expected to fail.
 * Input: `query` (Promise<unknown>)
 * Returns: `Promise<{ code?: string; constraint?: string }>`: the SQLSTATE and constraint it failed with
 */
export async function errorOf(query: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await query;
  } catch (err) {
    if (err instanceof DatabaseError) return { code: err.code, constraint: err.constraint };
    throw err;
  }
  throw new Error('Expected the query to fail, but it succeeded.');
}
