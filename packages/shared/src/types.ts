// Type-only: no runtime imports, so a Lambda importing from here bundles nothing.

export type Quarter = 'Fall' | 'Winter' | 'Spring' | 'Summer';

export type Coords = { lat: number; lng: number };

export type SortOrder = 'asc' | 'desc' | 'new';
export type PlaceType = 'entire' | 'private';

/** Stored visibility. The display label (SubletStatus) is derived from it by deriveSubletStatus in apps/frontend/app/lib/utils.ts. */
export type SubletDisplayStatus = 'public' | 'restricted' | 'private' | 'deleted';
export type SubletStatus = 'active' | 'archived' | 'draft' | 'rented';
export type MatchStatus = 'pending' | 'accepted' | 'declined' | 'confirmed' | 'cancelled' | 'listing_removed';
export type NotificationKind =
  | 'match_request_received'
  | 'match_request_accepted'
  | 'match_request_declined'
  | 'match_request_cancelled'
  | 'match_request_confirmed'
  | 'match_request_listing_removed'
  | 'new_message'
  | 'favorited_sublet_updated';

/** Matches the users.contact_method CHECK constraint. */
export type ContactMethod = 'in_app' | 'email';

export interface Sublet {
  id: string;
  title: string;
  /** Street line only, e.g. '1234 Hinman Ave'. */
  streetAddress: string;
  city: string;
  /** 2-letter code, e.g. 'IL'. */
  state: string;
  /** 5 digits, kept as a string so leading zeros survive. */
  zipCode: string;
  coords: Coords;
  monthlyRent: number;
  /** 0 = studio. */
  bedroomCount: number;
  bathroomCount: number;
  /** Derived from startDate/endDate and the academic calendar; never stored or entered. */
  terms: TermBadge[];
  startDate: string;
  endDate: string;
  description: string;
  imageHue: string;
  images?: string[];
  /** Set to images[0] at runtime if not explicitly provided. */
  featuredImage?: string;
  videos?: string[];
  placeType?: PlaceType;
  roommateCount?: number;
  utilitiesIncluded?: boolean;
  /** Estimated monthly utilities cost when not included in rent. */
  monthlyUtilitiesCost?: number;
  ownerId: string;
  displayStatus: SubletDisplayStatus;
  /** true until the first time displayStatus becomes 'public'; never flips back. */
  isDraft: boolean;
  /** Set when a match_request against this sublet reaches 'confirmed'. With the owner, the only user who can still see a 'restricted' sublet. */
  confirmedRenterId?: string;
}

/** A sublet as it may be sent to any student's browser: no exact street address, coords snapped to a grid cell. Built by toPublicSublet in apps/frontend/app/lib/util-address.ts. */
export type PublicSublet = Omit<Sublet, 'streetAddress'>;

/** One row of searchSublets (apps/backend/db/repositories/sublets.ts), read from the public_sublets view. */
export type PublicSubletSearchRow = {
  id: string;
  title: string;
  approximateStreet: string;
  city: string;
  monthlyRent: number;
  placeType: string;
  createdAt: Date;
  /** 'YYYY-MM-DD'. */
  startDate: string;
  /** 'YYYY-MM-DD', the move-out day (stored range upper bound minus 1). */
  moveOutDate: string;
  /** ts_rank against the search text; null when no search text was given. */
  rank: number | null;
};

/** The signed-in user, as returned by GET /users/me. */
export interface User {
  id: string;
  displayName: string;
  fullName: string | null;
  email: string;
  campusId: string;
}

export type UserProfile = Pick<User, 'id' | 'email'> & {
  name: string;
  bio: string;
  isPublic: boolean;
  joinedAt: string;
  avatarInitials: string;
};

export type AvatarNameParts = {
  givenName?: string | null;
  familyName?: string | null;
  fullName?: string | null;
  displayName: string;
};

/** One academic year's Registrar anchors. 2026 = the 2026-27 academic year. */
export interface AcademicCalendarYear {
  academicYear: number;
  fallExamsEnd: string | null;
  winterExamsEnd: string | null;
  springExamsEnd: string | null;
}

export interface Term {
  /** e.g. 'fall-2026', 'winter-2027'. */
  id: string;
  quarter: Quarter;
  academicYear: number;
  /** Year in the label: Fall Y, then Winter/Spring/Summer Y+1. */
  labelYear: number;
  /** e.g. 'Winter 2027'. */
  label: string;
  start: string;
  /** Exclusive. */
  end: string;
}

/** What a card or form shows for a covered term. */
export type TermBadge = Pick<Term, 'id' | 'quarter' | 'label'>;

export type TermSelectionResult =
  | { ok: true; terms: Term[] }
  | { ok: false; reason: 'not-a-list' | 'empty' | 'too-many' | 'unknown' | 'duplicate' | 'gap' };

export interface MatchRequest {
  id: string;
  subletId: string;
  subletTitle: string;
  ownerId: string;
  requesterId: string;
  requesterName: string;
  requesterInitials: string;
  requesterEmail: string;
  isRequesterPublic: boolean;
  message: string;
  status: MatchStatus;
  createdAt: string;
  /** Set when the owner accepts the request; links to a message thread. */
  threadId?: string;
}

/** A match request plus the sublet's monthly rent, the owner's profile, and the current user's role. */
export type EnrichedRequest = MatchRequest & {
  monthlyRent: number;
  ownerName: string;
  isOwnerPublic: boolean;
  role: 'received' | 'sent';
};

export interface Notification {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string;
  timestamp: string;
  read: boolean;
}

export interface Thread {
  id: string;
  name: string;
  email: string;
  initials: string;
  preview: string;
  timestamp: string;
  unread: number;
  userId?: string;
}

export interface MessageMedia {
  type: 'image' | 'video';
  url: string;
  /** Original upload filename; url is a generated storage key. */
  fileName: string;
}

export interface Message {
  id: string;
  threadId: string;
  fromMe: boolean;
  body: string;
  timestamp: string;
  media?: MessageMedia[];
}
