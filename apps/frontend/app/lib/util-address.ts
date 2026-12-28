// Separate from utils.ts, which imports a React hook that Next won't bundle into the Server Component detail page.
// Privacy rule (.claude/docs/security-review.md): only the owner and confirmed renter see the exact address.

import { approximateCoords, formatApproximateStreet } from '@sublet-nu/shared/utils';
import type { PublicSublet, Sublet } from '@sublet-nu/shared/types';

// Masking rules live in packages/shared so the DB's generated columns are tested against the same code.
export { approximateCoords, formatApproximateStreet } from '@sublet-nu/shared/utils';
export { APPROXIMATE_RADIUS_METERS, GRID_DEGREES } from '@sublet-nu/shared/constants';

type AddressParts = Pick<Sublet, 'streetAddress' | 'city' | 'state' | 'zipCode'>;

/**
 * Full address line, e.g. "1234 Hinman Ave, Evanston, IL 60202".
 * Input: `sublet` (AddressParts)
 * Returns: `string`
 */
export function formatFullAddress(sublet: AddressParts): string {
  return `${sublet.streetAddress}, ${sublet.city}, ${sublet.state} ${sublet.zipCode}`;
}

/**
 * Block-level address line, e.g. "1200 block of Hinman Ave, Evanston, IL 60202".
 * Input: `sublet` (AddressParts)
 * Returns: `string`
 */
export function formatApproximateAddress(sublet: AddressParts): string {
  return `${formatApproximateStreet(sublet.streetAddress)}, ${sublet.city}, ${sublet.state} ${sublet.zipCode}`;
}

/**
 * Whether the user may see the exact address: the owner, or the confirmed renter.
 * Input: `sublet` (Pick<Sublet, 'ownerId' | 'confirmedRenterId'>), `userId` (string)
 * Returns: `boolean`
 */
export function canSeeExactAddress(sublet: Pick<Sublet, 'ownerId' | 'confirmedRenterId'>, userId: string): boolean {
  return sublet.ownerId === userId || sublet.confirmedRenterId === userId;
}

/**
 * Strips the street address and approximates coordinates. Call in Server Components before passing
 * listings to Client Components: client props are serialized into the page payload.
 * Input: `sublet` (Sublet)
 * Returns: `PublicSublet`
 */
export function toPublicSublet(sublet: Sublet): PublicSublet {
  // Destructured only to leave it out of the result.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { streetAddress, ...publicFields } = sublet;
  return { ...publicFields, coords: approximateCoords(sublet.coords) };
}

export type MapViewport = { zoom: number; west: number; south: number; east: number; north: number };

/**
 * Items whose map point is inside the viewport, so circles draw only where the user is looking.
 * Input: `items` (T[]), `viewport` (MapViewport | null), `minZoom` (number)
 * Returns: `T[]`: the visible items, or none below minZoom or without a viewport
 */
export function filterInViewport<T extends { center: Sublet['coords'] }>(items: T[], viewport: MapViewport | null, minZoom: number): T[] {
  if (!viewport || viewport.zoom < minZoom) return [];
  return items.filter(({ center }) =>
    center.lat >= viewport.south && center.lat <= viewport.north &&
    center.lng >= viewport.west && center.lng <= viewport.east,
  );
}
