// Data Access Layer: the session check that runs next to the data, independent of proxy.ts.

import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { avatarInitials } from '@sublet-nu/shared/utils';
import { getAuthConfig } from '@/app/lib/auth/config';
import { cookieNames } from '@/app/lib/auth/cookies';
import { verifyAccessToken, verifyIdToken } from '@/app/lib/auth/tokens';

export class UnauthorizedError extends Error {
  constructor() {
    super('Not signed in');
  }
}

export interface SessionUser {
  sub: string;
  fullName: string | null;
  email: string;
  avatarInitials: string;
}

/**
 * Verifies the access-token cookie (signature, exp, issuer, client).
 * Returns: `{ sub: string } | null`. Memoized per render pass
 */
export const verifySession = cache(async (): Promise<{ sub: string } | null> => {
  const token = (await cookies()).get(cookieNames().access)?.value;
  if (!token) return null;
  const result = await verifyAccessToken(token, getAuthConfig());
  return result.status === 'valid' && typeof result.claims.sub === 'string' ? { sub: result.claims.sub } : null;
});

/**
 * Like verifySession, but throws UnauthorizedError when signed out. Use at the top of every Server Action.
 * Returns: `Promise<{ sub: string }>`
 */
export async function requireSession(): Promise<{ sub: string }> {
  const session = await verifySession();
  if (!session) throw new UnauthorizedError();
  return session;
}

/**
 * Display info for the signed-in user from the ID-token cookie. The ID token must verify and carry
 * the access token's sub, so its email and name can be trusted. Initials fall back to the email's local part.
 * Returns: `Promise<SessionUser | null>`: null when signed out or the ID token doesn't verify
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const session = await verifySession();
  if (!session) return null;
  const idToken = (await cookies()).get(cookieNames().id)?.value;
  if (!idToken) return null;
  try {
    const claims = await verifyIdToken(idToken, getAuthConfig());
    if (claims.sub !== session.sub || typeof claims.email !== 'string') return null;
    const fullName = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : null;
    const initials = avatarInitials({
      givenName: typeof claims.given_name === 'string' ? claims.given_name : null,
      familyName: typeof claims.family_name === 'string' ? claims.family_name : null,
      fullName,
      displayName: claims.email.split('@')[0],
    });
    return { sub: session.sub, fullName, email: claims.email, avatarInitials: initials };
  } catch {
    return null;
  }
});
