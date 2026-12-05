// EVERY API handler calls requireAccessToken(event) first; none re-implements it.
// Cognito access tokens carry client_id, not aud, so the Gateway's audience check also
// accepts a same-pool ID token. token_use is the one thing only the Lambda can check.
// Claim names follow apps/frontend/__tests__/auth/token-size.test.ts (accessClaims).
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { HttpError } from './http-error';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// RFC 5321's path limit; anything longer is not an email.
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 200;

export interface AccessClaims {
  sub: string;
  email: string;
  name: string | null;
}

/**
 * Rejects anything but a Cognito access token that carries a usable identity.
 * Input: the API Gateway v2 event (the authorizer already verified signature, issuer,
 * expiry and client). Output: the typed claims. Throws HttpError('unauthorized') for an
 * ID token, a non-UUID sub, or a missing or empty email; a missing email is never
 * replaced by an empty or invented one.
 */
export function requireAccessToken(event: APIGatewayProxyEventV2WithJWTAuthorizer): AccessClaims {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  if (!claims || claims.token_use !== 'access') {
    throw new HttpError('unauthorized');
  }
  const { sub, email, name } = claims;
  if (typeof sub !== 'string' || !UUID_PATTERN.test(sub)) {
    throw new HttpError('unauthorized');
  }
  // Trimmed once; the checks and the returned value use the same string (AR-18).
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';
  if (trimmedEmail === '' || trimmedEmail.length > MAX_EMAIL_LENGTH) {
    throw new HttpError('unauthorized');
  }
  const fullName = typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, MAX_NAME_LENGTH) : null;
  return { sub, email: trimmedEmail, name: fullName };
}
