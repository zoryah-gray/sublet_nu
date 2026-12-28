import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { issuerFor, type AuthConfig } from './config';

export type AccessTokenResult =
  | { status: 'valid'; claims: JWTPayload }
  | { status: 'expired' }
  | { status: 'invalid' };

const keySets = new Map<string, JWTVerifyGetKey>();

/**
 * Cognito's JWKS for the pool, cached per server instance.
 * Input: `config` (AuthConfig)
 * Returns: `JWTVerifyGetKey`: key resolver
 * Refetches early only for an unknown `kid`, at most once per cooldown, so forged `kid`s can't cause a fetch storm.
 */
export function cognitoKeySet(config: AuthConfig): JWTVerifyGetKey {
  const issuer = issuerFor(config);
  let keySet = keySets.get(issuer);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
      cacheMaxAge: 10 * 60 * 1000,
      cooldownDuration: 30 * 1000,
      // Fail fast: proxy.ts blocks the request while this runs.
      timeoutDuration: 3000,
    });
    keySets.set(issuer, keySet);
  }
  return keySet;
}

/** True if the claims are an access token for this app client. */
function isOurAccessToken(claims: JWTPayload | undefined, config: AuthConfig): boolean {
  return claims?.token_use === 'access' && claims.client_id === config.clientId;
}

/**
 * Verifies a Cognito access token.
 * Input: `token` (string), `config` (AuthConfig)
 * Returns: valid (with claims), expired, or invalid
 * Cognito access tokens have no `aud`; `client_id` is their audience. `expired` means
 * correctly signed and issued for this client with exp ≤ now, the only case that may refresh.
 */
export async function verifyAccessToken(token: string, config: AuthConfig): Promise<AccessTokenResult> {
  try {
    const { payload } = await jwtVerify(token, cognitoKeySet(config), {
      issuer: issuerFor(config),
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'client_id', 'token_use'],
    });
    return isOurAccessToken(payload, config) ? { status: 'valid', claims: payload } : { status: 'invalid' };
  } catch (error) {
    // jose checks signature, iss and claim presence before exp, so JWTExpired implies those passed.
    if (error instanceof errors.JWTExpired && isOurAccessToken(error.payload, config)) return { status: 'expired' };
    return { status: 'invalid' };
  }
}

/**
 * Verifies an ID token read back from its cookie (fresh logins are checked in cognito.ts).
 * Input: `token` (string), `config` (AuthConfig)
 * Returns: `JWTPayload`: claims. Throws on any failure, including expiry
 */
export async function verifyIdToken(token: string, config: AuthConfig): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, cognitoKeySet(config), {
    issuer: issuerFor(config),
    audience: config.clientId,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'sub', 'token_use'],
  });
  if (payload.token_use !== 'id') throw new Error('Not an ID token');
  return payload;
}
