import { useSyncExternalStore } from 'react';
import type { Sublet, SubletStatus } from '@sublet-nu/shared/types';

/**
 * Formats an ISO date string for display, e.g. "Mar 5, 2026".
 * Input: `dateStr` (string), `locale` (string, default 'en-US')
 * Returns: `string`: the formatted date
 */
export function formatDateToLocal(
  dateStr: string,
  locale: string = 'en-US',
): string {
  const date = new Date(dateStr);
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  };
  const formatter = new Intl.DateTimeFormat(locale, options);
  return formatter.format(date);
}

/**
 * Relative time such as "5m ago", "2h ago", "3d ago".
 * Input: `iso` (string): ISO timestamp
 * Returns: `string`: the relative time
 */
export function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/**
 * Avatar initials from the first letters of the first and last words of a name.
 * Input: `name` (string)
 * Returns: `string`: the initials, or '?' when blank
 */
export function toInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0][0].toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/**
 * Checks for a northwestern.edu domain or subdomain.
 * Input: `email` (string)
 * Returns: `boolean`
 */
export function isNorthwesternEmail(email: string): boolean {
  const domain = email.toLowerCase().split('@').pop() ?? '';
  return domain === 'northwestern.edu' || domain.endsWith('.northwestern.edu');
}

export const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
export const ALLOWED_VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime']);
export const MAX_IMAGE_BYTES     = 10 * 1024 * 1024;  // 10 MB
export const MAX_VIDEO_BYTES     = 100 * 1024 * 1024; // 100 MB

export type FileValidationError = { file: string; reason: string };

/**
 * Splits a FileList into files that pass the media type and size limits and per-file errors.
 * Input: `files` (FileList)
 * Returns: `{ valid: File[]; errors: FileValidationError[] }`
 */
export function validateMediaFiles(files: FileList): { valid: File[]; errors: FileValidationError[] } {
  const valid: File[] = [];
  const errors: FileValidationError[] = [];

  Array.from(files).forEach((f) => {
    const isImage = ALLOWED_IMAGE_TYPES.has(f.type);
    const isVideo = ALLOWED_VIDEO_TYPES.has(f.type);

    if (!isImage && !isVideo) {
      errors.push({ file: f.name, reason: 'Unsupported file type' });
      return;
    }
    const limit = isImage ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
    if (f.size > limit) {
      const mb = Math.round(limit / 1024 / 1024);
      errors.push({ file: f.name, reason: `Exceeds ${mb} MB limit` });
      return;
    }
    valid.push(f);
  });

  return { valid, errors };
}

/**
 * Display status for a sublet from its stored visibility fields.
 * Input: `sublet` (Pick<Sublet, 'displayStatus' | 'isDraft'>)
 * Returns: `SubletStatus | null`: null for 'deleted', which list callers should skip
 */
export function deriveSubletStatus(
  sublet: Pick<Sublet, 'displayStatus' | 'isDraft'>,
): SubletStatus | null {
  switch (sublet.displayStatus) {
    case 'restricted': return 'rented';
    case 'public':     return 'active';
    case 'private':    return sublet.isDraft ? 'draft' : 'archived';
    case 'deleted':    return null;
  }
}

/**
 * Whether a nav link is active: an exact match, or a sub-route of href (dashboard and home match exactly).
 * Input: `href` (string), `pathname` (string)
 * Returns: `boolean`
 */
export function isActive(href: string, pathname: string): boolean {
  if (href === '/' || href === '/dashboard') return pathname === href;
  return pathname === href || pathname.startsWith(href + '/');
}

/**
 * Tracks a CSS media query without a hydration mismatch: the server and first client pass read false.
 * useSyncExternalStore replaces a mounted-gate Effect (react-hooks/set-state-in-effect).
 * Input: `query` (string): e.g. '(min-width: 1024px)'
 * Returns: `boolean`: whether the query matches
 */
export function useSSRSafeMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

// navigator.connection is Chromium-only and missing from TypeScript's DOM lib, hence the local type.
type NetworkInformationLike = EventTarget & { saveData?: boolean };

/**
 * Returns: `NetworkInformationLike | undefined`: navigator.connection, where the browser has it
 */
function getConnection(): NetworkInformationLike | undefined {
  return (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
}

/**
 * Whether Data Saver or prefers-reduced-data is on. Browsers with neither (Safari, Firefox) read false.
 * Returns: `boolean`: false on the server, matching useSSRSafeMediaQuery
 */
export function useSaveData(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const connection = getConnection();
      const mql = window.matchMedia('(prefers-reduced-data: reduce)');
      connection?.addEventListener('change', onChange);
      mql.addEventListener('change', onChange);
      return () => {
        connection?.removeEventListener('change', onChange);
        mql.removeEventListener('change', onChange);
      };
    },
    () => getConnection()?.saveData === true || window.matchMedia('(prefers-reduced-data: reduce)').matches,
    () => false,
  );
}
