// The login cookie: one-time state (login CSRF), PKCE verifier and nonce (ID-token
// replay), set by /api/auth/login and checked by openid-client in the callback.

export interface PkceSession {
  state: string;
  verifier: string;
  nonce: string;
}

/**
 * Serializes the session for its cookie.
 * Input: `session` (PkceSession)
 * Returns: `string`: cookie value
 */
export function encodePkceCookie(session: PkceSession): string {
  return Buffer.from(JSON.stringify(session)).toString('base64url');
}

/**
 * Parses the cookie value.
 * Input: `value` (string | undefined)
 * Returns: `PkceSession | null`: session, or null if missing or malformed
 */
export function decodePkceCookie(value: string | undefined): PkceSession | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const valid = ['state', 'verifier', 'nonce'].every((key) => typeof parsed?.[key] === 'string' && parsed[key]);
    return valid ? (parsed as PkceSession) : null;
  } catch {
    return null;
  }
}
