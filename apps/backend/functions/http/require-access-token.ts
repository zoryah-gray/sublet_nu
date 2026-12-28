// Every API handler calls this first. The Gateway's required scope already rejects an ID token (no scope claim); the
// token_use check here is a second layer, and the sub and email checks are the only ones that validate identity claims.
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
 * Rejects anything but a Cognito access token carrying a usable identity (the authorizer already verified signature, issuer, expiry and client). Throws HttpError('unauthorized') for an ID token, a non-UUID sub, or a missing or empty email.
 * Input: `event` (APIGatewayProxyEventV2WithJWTAuthorizer)
 * Returns: `AccessClaims`: { sub, email (trimmed), name }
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
  // Trimmed once so the checks and the returned value use the same string.
  const trimmedEmail = typeof email === 'string' ? email.trim() : '';
  if (trimmedEmail === '' || trimmedEmail.length > MAX_EMAIL_LENGTH) {
    throw new HttpError('unauthorized');
  }
  const fullName = typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, MAX_NAME_LENGTH) : null;
  return { sub, email: trimmedEmail, name: fullName };
}
