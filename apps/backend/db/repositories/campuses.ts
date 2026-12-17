// Campus rules for writes. isWithinOwnerCampus runs before a sublet insert: the bounds depend on the owner's campus,
// which a CHECK constraint can't look up. Raw lat/lng are validated before any SQL because geography silently wraps
// out-of-range values (95°N becomes 85°N), so nothing after the conversion can see them.

import type { Queryable } from './sublets';

export type CoordinateInputField = 'latitude' | 'longitude';

/** Invalid coordinate input, raised before any SQL is sent. The message names the rule but never repeats the value, so it is safe to show the user. */
export class CoordinateInputError extends RangeError {
  readonly field: CoordinateInputField;

  constructor(field: CoordinateInputField, rule: string) {
    super(`${field} ${rule}`);
    this.name = 'CoordinateInputError';
    this.field = field;
  }
}

/**
 * Throws CoordinateInputError unless the value is a finite number within ±limit.
 * Input: `field` (CoordinateInputField), `value` (unknown), `limit` (number)
 * Returns: `number`: the validated value
 */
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
 * Whether a point lies inside any bounding box of the owner's campus. Throws CoordinateInputError for a non-finite or out-of-range coordinate.
 * Input: `db` (Queryable), `ownerId` (string, users.id), `latitude` (number), `longitude` (number)
 * Returns: `Promise<boolean>`: false when outside, or when the owner is missing, deleted or their campus has no bounds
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
