// Frontend-only definitions: Tailwind style maps, display labels, form and props shapes.
// Types shared with the backend live in packages/shared/src/types.ts.

import { LatLngExpression } from 'leaflet';
import type { MatchStatus, Quarter, SubletStatus } from '@sublet-nu/shared/types';

/** Pill badge classes for quarter tags on cards. */
export const QUARTER_COLORS: Record<Quarter, string> = {
  Fall: 'bg-amber-50 text-amber-700 border-amber-200',
  Winter: 'bg-sky-50 text-sky-700 border-sky-200',
  Spring: 'bg-green-50 text-green-700 border-green-200',
  Summer: 'bg-orange-50 text-orange-700 border-orange-200',
};

/** Pill badge classes for MatchRequest status. */
export const MATCH_STATUS_STYLES: Record<MatchStatus, string> = {
  pending: 'bg-amber-50 text-amber-700',
  accepted: 'bg-green-50 text-green-700',
  declined: 'bg-red-50 text-red-700',
  confirmed: 'bg-violet-50 text-violet-700',
  cancelled: 'bg-gray-100 text-gray-400',
  listing_removed: 'bg-gray-100 text-gray-500',
};

/** Display labels for MatchRequest status. */
export const MATCH_STATUS_LABELS: Record<MatchStatus, string> = {
  pending: 'Pending',
  accepted: 'Accepted',
  declined: 'Declined',
  confirmed: 'Confirmed',
  cancelled: 'Withdrawn',
  listing_removed: 'Listing Removed',
};

/** Pill badge classes for Sublet status. */
export const SUBLET_STATUS_STYLES: Record<SubletStatus, string> = {
  active: 'bg-green-50 text-green-700',
  archived: 'bg-gray-100 text-gray-500',
  draft: 'bg-amber-50 text-amber-700',
  rented: 'bg-violet-50 text-violet-700',
};

/** Display labels for Sublet status. */
export const SUBLET_STATUS_LABELS: Record<SubletStatus, string> = {
  active: 'Active',
  archived: 'Archived',
  draft: 'Draft',
  rented: 'Rented',
};

export interface ListingFormData {
  placeType: 'entire' | 'private';
  roommateCount: number;
  streetAddress: string;
  city: string;
  state: string;
  zipCode: string;
  bedroomCount: number;
  bathroomCount: number;
  monthlyRent: number;
  utilitiesIncluded: boolean;
  monthlyUtilitiesCost: number;
  startDate: string;
  endDate: string;
  title: string;
  description: string;
}

export interface EditProfileFormProps {
  initialName: string;
  initialBio: string;
}

export interface ConfirmSubletButtonProps {
  requesterName: string;
  onConfirm: () => void;
}

export const EVANSTON_COORDINATES = [42.056828, -87.687217] satisfies LatLngExpression;
