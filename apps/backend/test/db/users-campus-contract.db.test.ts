// users.campus_id contract (1796101774485) against a real Postgres, using the
// migration's real SQL (./migration-sql). Each test runs in a rolled-back transaction.

import { Client } from 'pg';
import { migrationSql } from './migration-sql';
import { testDatabaseUrl, useRolledBackTransaction } from './test-database';

const databaseUrl = testDatabaseUrl();

const MIGRATION = '1796101774485_users-campus-id-contract.mjs';
const client = new Client({ connectionString: databaseUrl });
const upSql = migrationSql(MIGRATION, 'up');
const downSql = migrationSql(MIGRATION, 'down');

/**
 * Inserts a users row with no campus (only possible after down).
 * Input: `email` (string)
 * Returns: `Promise<string>`: its id
 */
async function insertWithoutCampus(email: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO users (cognito_sub, display_name, email) VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
    [`contract.${Math.random().toString(36).slice(2)}`, email],
  );
  return result.rows[0].id;
}

/** Whether users.campus_id allows NULL right now. */
async function campusIdNullable(): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT is_nullable FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'campus_id'",
  );
  return rows[0].is_nullable === 'YES';
}

useRolledBackTransaction(client);

describe('users.campus_id contract', () => {
  test('a users row without a campus is rejected (illegal transition)', async () => {
    await expect(insertWithoutCampus('no.campus@northwestern.edu')).rejects.toMatchObject({
      code: '23502',
      column: 'campus_id',
    });
  });

  test('up backfills rows the old trigger left without a campus, then sets NOT NULL (happy path)', async () => {
    await client.query(downSql);
    expect(await campusIdNullable()).toBe(true);
    const id = await insertWithoutCampus('late.signup@u.northwestern.edu');

    await client.query(upSql);

    expect(await campusIdNullable()).toBe(false);
    const { rows } = await client.query(
      'SELECT c.email_domain FROM users u JOIN campuses c ON c.id = u.campus_id WHERE u.id = $1',
      [id],
    );
    expect(rows).toEqual([{ email_domain: 'northwestern.edu' }]);
  });

  test('up fails readably on a row no campus matches, naming the domain but not the email (validation failure)', async () => {
    await client.query(downSql);
    await insertWithoutCampus('secret.person@nocampus.invalid');
    const failure = client.query(upSql);
    await expect(failure).rejects.toThrow(/1 users row\(s\) match no campus \(domains: nocampus\.invalid\)/);
    await expect(failure).rejects.not.toThrow(/secret\.person/);
  });
});
