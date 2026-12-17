// Values derived from stored data at read time. The address rules must stay identical to the
// generated columns in apps/backend/db/migrations/1793032424185_add-public-safe-columns.mjs
// (approx_coordinates, approximate_street); the backend DB test asserts parity.

import { GRID_DEGREES } from './constants';
import type { AvatarNameParts, Coords } from './types';

/**
 * Center of the grid cell containing the point. Deterministic: random jitter would leak the true point once enough page loads were averaged.
 * Input: `coords` (Coords)
 * Returns: `Coords`: the cell center
 */
export function approximateCoords(coords: Coords): Coords {
  const snap = (value: number) => Math.floor(value / GRID_DEGREES) * GRID_DEGREES + GRID_DEGREES / 2;
  return { lat: snap(coords.lat), lng: snap(coords.lng) };
}

/**
 * Rounds the house number down to its hundred block ("1234 Hinman Ave" -> "1200 block of Hinman Ave"). Numbers under 100, or no leading number, give the street name alone.
 * Input: `streetAddress` (string)
 * Returns: `string`: the approximate street line
 */
export function formatApproximateStreet(streetAddress: string): string {
  const match = streetAddress.trim().match(/^(\d+)\s+(.+)$/);
  if (!match) return streetAddress.trim();

  const block = Math.floor(Number(match[1]) / 100) * 100;
  return block === 0 ? match[2] : `${block} block of ${match[2]}`;
}

/**
 * First character of a trimmed string (a whole code point).
 * Input: `value` (string | null | undefined)
 * Returns: `string`: the character, or '' when blank
 */
function firstCharacter(value: string | null | undefined): string {
  return Array.from((value ?? '').trim())[0] ?? '';
}

/**
 * Avatar initials, uppercased, from the first source that has them: given + family name ("Ally" "Goodman" -> "AG"); the first and last words of the full name (one word -> "A"); the first two letters of the display name.
 * Input: `parts` (AvatarNameParts)
 * Returns: `string`: the initials
 */
export function avatarInitials({ givenName, familyName, fullName, displayName }: AvatarNameParts): string {
  const given = firstCharacter(givenName);
  const family = firstCharacter(familyName);
  if (given && family) return (given + family).toUpperCase();

  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 1) return firstCharacter(words[0]).toUpperCase();
  if (words.length > 1) return (firstCharacter(words[0]) + firstCharacter(words[words.length - 1])).toUpperCase();

  return Array.from(displayName.trim()).slice(0, 2).join('').toUpperCase();
}
