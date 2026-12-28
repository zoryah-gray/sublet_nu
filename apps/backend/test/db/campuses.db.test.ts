// isWithinOwnerCampus (db/repositories/campuses.ts) against a real Postgres.
// Each test runs in a rolled-back transaction, like sublets.db.test.ts.
//
// Authorization: the bounds come from the owner named by id, scoped in the SQL,
// so another campus's owner gets a different answer for the same point.

import { Client } from 'pg';
import { CoordinateInputError, isWithinOwnerCampus } from '../../db/repositories/campuses';
import type { Queryable } from '../../db/repositories/sublets';
import { insertUser, randomName, testDatabaseUrl, useRolledBackTransaction } from './test-database';

const databaseUrl = testDatabaseUrl();

const client = new Client({ connectionString: databaseUrl });
const EVANSTON = { lat: 42.0565, lng: -87.6753 };
const MANHATTAN = { lat: 40.8075, lng: -73.9626 };

/**
 * Inserts a user on the campus for an email domain.
 * Input: `domain` (string)
 * Returns: `Promise<string>`: users.id
 */
async function insertOwner(domain: string): Promise<string> {
  return (await insertUser(client, `${randomName('campus.test')}@${domain}`)).id;
}

useRolledBackTransaction(client);

beforeEach(async () => {
  // A second campus with its own box, to show the bounds follow the owner.
  await client.query(`
    WITH campus AS (
      INSERT INTO campuses (name, email_domain) VALUES ('Bounds test campus', 'bounds.test.invalid') RETURNING id
    )
    INSERT INTO campus_coordinate_bounds (campus_id, min_lat, max_lat, min_lng, max_lng)
    SELECT id, 40.7, 40.9, -74.1, -73.8 FROM campus`);
});

describe('isWithinOwnerCampus', () => {
  test('a point inside the owner\'s campus box is accepted', async () => {
    const owner = await insertOwner('u.northwestern.edu');
    expect(await isWithinOwnerCampus(client, owner, EVANSTON.lat, EVANSTON.lng)).toBe(true);
  });

  test('a point outside the owner\'s campus box is rejected', async () => {
    const owner = await insertOwner('u.northwestern.edu');
    expect(await isWithinOwnerCampus(client, owner, 41.0, -87.68)).toBe(false);
  });

  test('the same point gets each owner\'s own campus answer', async () => {
    const northwestern = await insertOwner('northwestern.edu');
    const other = await insertOwner('bounds.test.invalid');
    expect(await isWithinOwnerCampus(client, northwestern, MANHATTAN.lat, MANHATTAN.lng)).toBe(false);
    expect(await isWithinOwnerCampus(client, other, MANHATTAN.lat, MANHATTAN.lng)).toBe(true);
    expect(await isWithinOwnerCampus(client, other, EVANSTON.lat, EVANSTON.lng)).toBe(false);
  });

  test('a point inside any of a campus\'s boxes is accepted', async () => {
    const owner = await insertOwner('bounds.test.invalid');
    await client.query(
      `INSERT INTO campus_coordinate_bounds (campus_id, min_lat, max_lat, min_lng, max_lng)
       SELECT campus_id, 41.6, 42.2, -88.0, -87.5 FROM users WHERE id = $1`,
      [owner],
    );
    expect(await isWithinOwnerCampus(client, owner, EVANSTON.lat, EVANSTON.lng)).toBe(true);
  });

  test('a soft-deleted owner is rejected (authorization failure)', async () => {
    const owner = await insertOwner('northwestern.edu');
    await client.query('UPDATE users SET deleted_at = now() WHERE id = $1', [owner]);
    expect(await isWithinOwnerCampus(client, owner, EVANSTON.lat, EVANSTON.lng)).toBe(false);
  });

  test('an owner whose campus has no bounds yet, or an unknown owner, is rejected', async () => {
    await client.query("INSERT INTO campuses (name, email_domain) VALUES ('Unbounded test campus', 'unbounded.test.invalid')");
    const owner = await insertOwner('unbounded.test.invalid');
    expect(await isWithinOwnerCampus(client, owner, EVANSTON.lat, EVANSTON.lng)).toBe(false);
    expect(await isWithinOwnerCampus(client, '00000000-0000-0000-0000-000000000000', EVANSTON.lat, EVANSTON.lng)).toBe(false);
  });

  test.each([
    ['latitude', Number.NaN, EVANSTON.lng],
    ['latitude', 95, EVANSTON.lng],
    ['latitude', '42.05', EVANSTON.lng],
    ['longitude', EVANSTON.lat, Number.POSITIVE_INFINITY],
    ['longitude', EVANSTON.lat, -181],
    ['longitude', EVANSTON.lat, null],
  ])('invalid %s input is rejected before any SQL (validation failure): %p, %p', async (field, lat, lng) => {
    const neverCalled: Queryable = { query: jest.fn() } as unknown as Queryable;
    const call = isWithinOwnerCampus(neverCalled, 'owner', lat, lng);
    await expect(call).rejects.toBeInstanceOf(CoordinateInputError);
    await expect(call).rejects.toMatchObject({ field });
    expect(neverCalled.query).not.toHaveBeenCalled();
  });
});
