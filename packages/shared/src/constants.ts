// No runtime imports, so Lambda bundles and the frontend can both take what they use.

import type { ContactMethod } from './types';

export const DAY_MS = 86_400_000;

/** Max search length in characters after trimming (code points). GitHub's search API uses the same cap. */
export const MAX_SEARCH_LENGTH = 256;

/** Matches the /browse page size on the frontend and searchSublets' default. */
export const DEFAULT_PAGE_SIZE = 6;
export const MAX_PAGE_SIZE = 100;

export const CONTACT_METHODS: readonly ContactMethod[] = ['in_app', 'email'];

/** Grid size for approximate map locations: 0.001 degrees is about 111 m north-south and 83 m east-west at Evanston's latitude. */
export const GRID_DEGREES = 0.001;

/** The true point is at most half a cell's diagonal (about 69 m) from the cell center, so a 200 m circle around approximateCoords() always contains it. */
export const APPROXIMATE_RADIUS_METERS = 200;

export const MIN_TERM_OVERLAP_DAYS = 14;

/** Move-out window around the 1-year anniversary that makes a lease "year-long". Mirrored in SQL by searchSublets and the sublets_availability_year_long statistics. */
export const YEAR_LONG_WINDOW_DAYS = { before: 14, after: 7 } as const;

/** Fall starts on this month-day every year; Summer ends the day before. */
export const FALL_STARTS = '09-01';
