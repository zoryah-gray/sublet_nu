// account_conflict_owner(email) (1796101774484) against a real Postgres. Each test
// runs in a rolled-back transaction, like sublets.db.test.ts.

import { Client } from 'pg';
import { insertUser, testDatabaseUrl, useRolledBackTransaction } from './test-database';

const databaseUrl = testDatabaseUrl();

const client = new Client({ connectionString: databaseUrl });

useRolledBackTransaction(client);

describe('account_conflict_owner', () => {
  test('returns the owning sub and is_deleted=false for a live row (happy path)', async () => {
    const { cognitoSub: sub } = await insertUser(client, 'owner.live@northwestern.edu');
    const { rows } = await client.query('SELECT * FROM account_conflict_owner($1)', ['owner.live@northwestern.edu']);
    expect(rows).toEqual([{ cognito_sub: sub, is_deleted: false }]);
  });

  test('reports a soft-deleted owner, which still holds the email', async () => {
    const { cognitoSub: sub } = await insertUser(client, 'owner.gone@northwestern.edu');
    await client.query('UPDATE users SET deleted_at = now() WHERE cognito_sub = $1', [sub]);
    const { rows } = await client.query('SELECT * FROM account_conflict_owner($1)', ['owner.gone@northwestern.edu']);
    expect(rows).toEqual([{ cognito_sub: sub, is_deleted: true }]);
  });

  test('matches the email case-insensitively', async () => {
    const { cognitoSub: sub } = await insertUser(client, 'owner.case@northwestern.edu');
    const { rows } = await client.query('SELECT cognito_sub FROM account_conflict_owner($1)', ['Owner.CASE@Northwestern.EDU']);
    expect(rows).toEqual([{ cognito_sub: sub }]);
  });

  test('returns no row for an email nobody holds', async () => {
    const { rows } = await client.query('SELECT * FROM account_conflict_owner($1)', ['nobody@northwestern.edu']);
    expect(rows).toEqual([]);
  });

  test('never returns the email', async () => {
    await insertUser(client, 'owner.columns@northwestern.edu');
    const { fields } = await client.query('SELECT * FROM account_conflict_owner($1)', ['owner.columns@northwestern.edu']);
    expect(fields.map((field) => field.name)).toEqual(['cognito_sub', 'is_deleted']);
  });

  test('a role without EXECUTE is refused (authorization failure)', async () => {
    await client.query('CREATE ROLE conflict_owner_outsider');
    await client.query('SET LOCAL ROLE conflict_owner_outsider');
    await expect(client.query('SELECT * FROM account_conflict_owner($1)', ['x@northwestern.edu']))
      .rejects.toMatchObject({ code: '42501' });
  });
});
