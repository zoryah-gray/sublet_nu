// reconcile_reader's privileges, from the real 1796101774483_reconcile-reader-grant SQL.
//
// Local and CI databases have no reconcile_reader (RoleSettingsFn creates it on RDS),
// so each test creates the role inside a rolled-back transaction (CREATE ROLE is
// transactional), runs the migration's up SQL, then acts as the role with SET LOCAL ROLE.
// Needs a superuser DATABASE_URL, as local Docker and CI have.

import { execFileSync } from 'child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { Client } from 'pg';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set — DB tests need a migrated Postgres to run against.');
}

const MIGRATION = path.join(__dirname, '../../db/migrations/1796101774483_reconcile-reader-grant.mjs');
const client = new Client({ connectionString: databaseUrl });

/**
 * The SQL a migration's up or down passes to pgm.sql. Runs in a child Node process
 * because Jest (ts-jest, CommonJS) can't import the .mjs migration directly.
 * Input: 'up' | 'down'. Output: the concatenated SQL.
 */
function migrationSql(direction: 'up' | 'down'): string {
  const script = `
    const migration = await import(process.argv[1]);
    let sql = '';
    migration[process.argv[2]]({ sql: (text) => { sql += text; } });
    process.stdout.write(sql);`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, pathToFileURL(MIGRATION).href, direction], {
    encoding: 'utf8',
  });
}

const upSql = migrationSql('up');
const downSql = migrationSql('down');

/** Runs sql as reconcile_reader, inside a savepoint so a permission error doesn't abort the test's transaction. */
async function asReader(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
  await client.query('SAVEPOINT reader');
  try {
    await client.query('SET LOCAL ROLE reconcile_reader');
    const result = await client.query(sql);
    await client.query('RESET ROLE');
    await client.query('RELEASE SAVEPOINT reader');
    return result;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT reader');
    throw error;
  }
}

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

describe('reconcile_reader grant migration', () => {
  beforeEach(async () => {
    await client.query('CREATE ROLE reconcile_reader LOGIN');
    await client.query(upSql);
    const local = `reconcile.test.${Math.random().toString(36).slice(2)}`;
    await client.query(
      `INSERT INTO users (cognito_sub, display_name, email, campus_id)
       VALUES (gen_random_uuid(), $1, $2, campus_for_email($2))`,
      [local, `${local}@northwestern.edu`],
    );
  });

  test('can run the reconcile query (happy path)', async () => {
    const { rows } = await asReader('SELECT cognito_sub::text FROM users WHERE deleted_at IS NULL ORDER BY 1');
    expect(rows.length).toBeGreaterThan(0);
  });

  test.each([
    ['email', 'SELECT email FROM users'],
    ['full_name', 'SELECT full_name FROM users'],
    ['every column', 'SELECT * FROM users'],
    ['sublets', 'SELECT 1 FROM sublets'],
  ])('cannot read %s (authorization failure)', async (_label, sql) => {
    await expect(asReader(sql)).rejects.toMatchObject({ code: '42501' });
  });

  test.each([
    ['insert', "INSERT INTO users (cognito_sub, display_name, email) VALUES (gen_random_uuid(), 'x', 'x@northwestern.edu')"],
    ['update', 'UPDATE users SET deleted_at = now()'],
    ['delete', 'DELETE FROM users'],
  ])('cannot %s users (authorization failure)', async (_label, sql) => {
    await expect(asReader(sql)).rejects.toMatchObject({ code: '42501' });
  });

  test('down revokes the grant', async () => {
    await client.query(downSql);
    await expect(asReader('SELECT cognito_sub FROM users')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('reconcile_reader grant migration, deploy order', () => {
  test('on RDS (rds_iam exists) without the role, it raises instead of skipping', async () => {
    // Stands in for RDS's rds_iam role; rolled back with the transaction.
    const hasRdsIam = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'rds_iam'");
    if (hasRdsIam.rowCount === 0) await client.query('CREATE ROLE rds_iam');
    await expect(client.query(upSql)).rejects.toThrow(/reconcile_reader does not exist.*RoleSettings/);
  });

  test('locally (no rds_iam, no role), it does nothing', async () => {
    await expect(client.query(upSql)).resolves.toBeDefined();
  });
});
