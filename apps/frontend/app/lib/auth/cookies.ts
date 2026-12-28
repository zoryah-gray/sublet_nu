import type { NextResponse } from 'next/server';

type ResponseCookies = NextResponse['cookies'];

/** Matches the Cognito client's refreshTokenValidity (auth-stack.ts). */
export const SESSION_MAX_AGE_SECONDS = 5 * 24 * 60 * 60; // 5 days
export const PKCE_MAX_AGE_SECONDS = 10 * 60;
// Browsers silently drop cookies over 4,096 bytes, which shows up as a login loop.
// Sizes today: __tests__/auth/token-size.test.ts.
export const TOKEN_COOKIE_WARN_BYTES = 3000;
export const TOKEN_COOKIE_MAX_BYTES = 3800;

export interface SessionTokens {
  accessToken: string;
  idToken: string;
  /** Cognito returns a refresh token on the code exchange only, not on refresh. */
  refreshToken?: string;
}

const isProduction = (): boolean => process.env.NODE_ENV === 'production';

/** Cookie names. __Host- (prod only; it requires Secure) rejects subdomain-set or non-root copies. */
export function cookieNames() {
  const prefix = isProduction() ? '__Host-' : '';
  return {
    access: `${prefix}subletnu-access`,
    id: `${prefix}subletnu-id`,
    refresh: `${prefix}subletnu-refresh`,
    pkce: `${prefix}subletnu-pkce`,
  };
}

/**
 * Options for every auth cookie.
 * Input: `maxAge` (number): seconds, defaults to the session length
 * Returns: cookie options
 *
 * SameSite=Lax, not Strict: Strict cookies aren't sent on the redirect chain from
 * Cognito, so the first /browse load would look signed out. Token cookies live for the
 * whole session, past the 1 h access token, so an expired token still reaches proxy.ts to refresh.
 */
export function cookieOptions(maxAge: number = SESSION_MAX_AGE_SECONDS) {
  return { httpOnly: true, secure: isProduction(), sameSite: 'lax' as const, path: '/', maxAge };
}

/**
 * Writes the session token cookies.
 * Input: `jar` (ResponseCookies), `tokens` (SessionTokens)
 * Returns: `void`
 */
export function setSessionCookies(jar: ResponseCookies, tokens: SessionTokens): void {
  const names = cookieNames();
  jar.set(names.access, tokens.accessToken, cookieOptions());
  jar.set(names.id, tokens.idToken, cookieOptions());
  if (tokens.refreshToken) jar.set(names.refresh, tokens.refreshToken, cookieOptions());
}

/**
 * Checks every token against the cookie size budget.
 * Input: `tokens` (SessionTokens)
 * Returns: `boolean`: true if all fit
 * Logs name and length (never the value) for any token over the warn size.
 */
export function tokensFitInCookies(tokens: SessionTokens): boolean {
  let fits = true;
  for (const [cookie, value] of Object.entries(tokens)) {
    // Tokens are ASCII, so length = bytes.
    if (!value || value.length <= TOKEN_COOKIE_WARN_BYTES) continue;
    console.warn(JSON.stringify({ event: 'auth-token-large', cookie, bytes: value.length }));
    if (value.length > TOKEN_COOKIE_MAX_BYTES) fits = false;
  }
  return fits;
}

/** Marks a response uncacheable; required on anything that sets or clears session cookies. */
export function noStore<T extends NextResponse>(response: T): T {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/** Expires every session cookie (same attributes, so __Host- deletions are accepted). */
export function clearSessionCookies(jar: ResponseCookies): void {
  const names = cookieNames();
  for (const name of [names.access, names.id, names.refresh]) jar.set(name, '', cookieOptions(0));
}
