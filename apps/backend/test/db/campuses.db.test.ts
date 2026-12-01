// isWithinOwnerCampus (db/repositories/campuses.ts) against a real Postgres.
// Each test runs in a rolled-back transaction, like sublets.db.test.ts.
//
// Authorization: the bounds come from the owner named by id, scoped in the SQL,
// so another campus's owner gets a different answer for the same point.

import { Client } from 'pg';
import { CoordinateInputError, isWithinOwnerCampus } from '../../db/repositories/campuses';
import type { Queryable } from '../../db/repositories/sublets';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set — DB tests need a migrated Postgres to run against.');
}

const client = new Client({ connectionString: databaseUrl });
const EVANSTON = { lat: 42.0565, lng: -87.6753 };
const MANHATTAN = { lat: 40.8075, lng: -73.9626 };

/** Inserts a user on the campus for an email domain. Output: users.id. */
async function insertOwner(domain: string): Promise<string> {
  const local = `campus.test.${Math.random().toString(36).slice(2)}`;
  const result = await client.query<{ id: string }>(
    `INSERT INTO users (cognito_sub, display_name, email, campus_id)
     VALUES (gen_random_uuid(), $1, $2, campus_for_email($2)) RETURNING id`,
    [local, `${local}@${domain}`],
  );
  return result.rows[0].id;
}

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query('BEGIN');
  // A second campus with its own box, to show the bounds follow the owner.
  await client.query(`
    WITH campus AS (
      INSERT INTO campuses (name, email_domain) VALUES ('Bounds test campus', 'bounds.test.invalid') RETURNING id
    )
    INSERT INTO campus_coordinate_bounds (campus_id, min_lat, max_lat, min_lng, max_lng)
    SELECT id, 40.7, 40.9, -74.1, -73.8 FROM campus`);
});

afterEach(async () => {
  await client.query('ROLLBACK');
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

  test('an owner with no campus yet, or an unknown owner, is rejected', async () => {
    const owner = await insertOwner('northwestern.edu');
    await client.query('UPDATE users SET campus_id = NULL WHERE id = $1', [owner]);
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
