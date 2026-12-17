// Decides what proxy.ts does with a request's session cookies. No Next imports, so it's easy to test.

import { refreshTokens } from './cognito';
import type { AuthConfig } from './config';
import { tokensFitInCookies, type SessionTokens } from './cookies';
import { verifyAccessToken } from './tokens';

export type SessionDecision =
  | { kind: 'proceed' }
  | { kind: 'refreshed'; tokens: SessionTokens }
  | { kind: 'unauthenticated' };

/**
 * Resolves a request's session.
 * Input: `cookies` ({ accessToken?: string; refreshToken?: string }), `config` (AuthConfig)
 * Returns: proceed, refreshed (new tokens), or unauthenticated
 * - valid → proceed
 * - expired → refresh once; any failure or oversized token → unauthenticated
 * - missing or invalid → unauthenticated, never refreshed (nothing in a forged cookie set is trusted)
 */
export async function resolveSession(
  cookies: { accessToken?: string; refreshToken?: string },
  config: AuthConfig,
): Promise<SessionDecision> {
  if (!cookies.accessToken) return { kind: 'unauthenticated' };

  const result = await verifyAccessToken(cookies.accessToken, config);
  if (result.status === 'valid') return { kind: 'proceed' };
  if (result.status === 'invalid' || !cookies.refreshToken) return { kind: 'unauthenticated' };

  try {
    const tokens = await refreshTokens(config, cookies.refreshToken);
    const refreshed = await verifyAccessToken(tokens.accessToken, config);
    return refreshed.status === 'valid' && tokensFitInCookies(tokens) ? { kind: 'refreshed', tokens } : { kind: 'unauthenticated' };
  } catch {
    return { kind: 'unauthenticated' };
  }
}
