// The login cookie: one-time values created by /api/auth/login and checked by the
// callback. PKCE: Cognito only releases tokens to whoever holds the verifier behind
// the challenge it saw. state: the callback must belong to a login this browser
// started (login CSRF). nonce: the ID token must have been minted for this login
// (replay). The values come from openid-client (cognito.ts), which also checks them.

export interface PkceSession {
  state: string;
  verifier: string;
  nonce: string;
}

/** Serializes the session for its cookie. Input: session. Output: cookie value. */
export function encodePkceCookie(session: PkceSession): string {
  return Buffer.from(JSON.stringify(session)).toString('base64url');
}

/** Parses the cookie value. Input: raw value. Output: session, or null if missing or malformed. */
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
