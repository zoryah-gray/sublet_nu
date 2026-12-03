// Campus rules for writes. isWithinOwnerCampus is what createSublet (HANDOFF 2)
// calls before inserting: the bounds depend on the owner's campus, which a CHECK
// constraint can't look up, and POST /sublets is the only path that creates a sublet.
//
// Raw lat/lng are validated before any SQL: geography silently wraps out-of-range
// values (95°N becomes 85°N), so nothing after the conversion can see them.

import type { Queryable } from './sublets';

export type CoordinateInputField = 'latitude' | 'longitude';

/**
 * Invalid coordinate input, raised before any SQL is sent. The message names
 * the rule but never repeats the value, so it is safe to show to the user.
 */
export class CoordinateInputError extends RangeError {
  readonly field: CoordinateInputField;

  /** Records which coordinate broke which rule. */
  constructor(field: CoordinateInputField, rule: string) {
    super(`${field} ${rule}`);
    this.name = 'CoordinateInputError';
    this.field = field;
  }
}

/** Throws CoordinateInputError unless value is a finite number within ±limit. */
function requireCoordinate(field: CoordinateInputField, value: unknown, limit: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CoordinateInputError(field, 'must be a finite number');
  }
  if (value < -limit || value > limit) {
    throw new CoordinateInputError(field, `must be between -${limit} and ${limit}`);
  }
  return value;
}

/**
 * Whether a point lies inside any bounding box of the owner's campus.
 * Input: db, owner users.id, latitude, longitude.
 * Output: true inside; false outside, or when the owner is missing, deleted or their campus has no bounds.
 * Throws CoordinateInputError for a non-finite or out-of-range coordinate.
 */
export async function isWithinOwnerCampus(
  db: Queryable,
  ownerId: string,
  latitude: unknown,
  longitude: unknown,
): Promise<boolean> {
  const lat = requireCoordinate('latitude', latitude, 90);
  const lng = requireCoordinate('longitude', longitude, 180);
  const result = await db.query<{ inside: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM users u
       JOIN campus_coordinate_bounds b ON b.campus_id = u.campus_id
       WHERE u.id = $1
         AND u.deleted_at IS NULL
         AND $2::numeric BETWEEN b.min_lat AND b.max_lat
         AND $3::numeric BETWEEN b.min_lng AND b.max_lng
     ) AS inside`,
    [ownerId, lat, lng],
  );
  return result.rows[0].inside;
}
