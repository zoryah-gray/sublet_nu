// Cognito's OAuth endpoints, through openid-client (OpenID Certified relying party).
// The library owns the protocol checks: PKCE, state, nonce, the RFC 9207 `iss`
// response parameter, and ID-token claims and signature. Access tokens are still
// verified by tokens.ts, because openid-client doesn't validate them.

import * as client from 'openid-client';
import { callbackUrlFor, issuerFor, type AuthConfig } from './config';
import type { SessionTokens } from './cookies';

const configurations = new Map<string, client.Configuration>();

/**
 * openid-client configuration for the pool and app client. Input: config. Output: Configuration.
 *
 * Built from static metadata (the same endpoints Cognito's discovery document
 * lists), so there's no discovery fetch per server instance. One per pool + client
 * per instance, like the JWKS cache in tokens.ts.
 * - None(): public PKCE client, no secret.
 * - Non-repudiation checks: openid-client otherwise trusts TLS and skips the ID
 *   token's signature on token-endpoint responses.
 * - Every fetch is cache: 'no-store', so token responses never touch Next's data cache.
 */
export function cognitoClient(config: AuthConfig): client.Configuration {
  const key = `${issuerFor(config)}|${config.clientId}|${config.cognitoDomain}`;
  let configuration = configurations.get(key);
  if (!configuration) {
    configuration = new client.Configuration(
      {
        issuer: issuerFor(config),
        authorization_endpoint: `${config.cognitoDomain}/oauth2/authorize`,
        token_endpoint: `${config.cognitoDomain}/oauth2/token`,
        revocation_endpoint: `${config.cognitoDomain}/oauth2/revoke`,
        jwks_uri: `${issuerFor(config)}/.well-known/jwks.json`,
      },
      config.clientId,
      undefined,
      client.None(),
    );
    configuration[client.customFetch] = (url, options) => fetch(url, { ...options, cache: 'no-store' });
    client.enableNonRepudiationChecks(configuration);
    configurations.set(key, configuration);
  }
  return configuration;
}

/** Fresh one-time login values. Output: state, PKCE verifier and nonce. */
export function createLoginValues(): { state: string; verifier: string; nonce: string } {
  return { state: client.randomState(), verifier: client.randomPKCECodeVerifier(), nonce: client.randomNonce() };
}

/**
 * Hosted-UI authorize URL that skips Cognito's chooser and goes straight to Google.
 * Input: config, login values. Output: URL to redirect the browser to.
 */
export async function buildAuthorizeUrl(
  config: AuthConfig,
  { state, verifier, nonce }: { state: string; verifier: string; nonce: string },
): Promise<URL> {
  return client.buildAuthorizationUrl(cognitoClient(config), {
    redirect_uri: callbackUrlFor(config),
    identity_provider: 'Google',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
  });
}

/** Maps a token-endpoint response to session tokens. Throws if Cognito omitted the ID token. */
function toSessionTokens(response: client.TokenEndpointResponse): SessionTokens {
  if (!response.id_token) throw new Error('Cognito returned no ID token');
  return { accessToken: response.access_token, idToken: response.id_token, refreshToken: response.refresh_token };
}

/**
 * Validates the callback and exchanges the code (+ PKCE verifier) for tokens.
 * Input: config, the callback's query params, the login values from the cookie.
 * Output: tokens and the verified ID-token `sub`. Throws on any state, nonce, `iss`
 * or ID-token failure, before the exchange when the authorization response itself is wrong.
 */
export async function exchangeCode(
  config: AuthConfig,
  params: URLSearchParams,
  login: { state: string; verifier: string; nonce: string },
): Promise<{ tokens: SessionTokens; sub: string }> {
  // Rebuilt on APP_URL with only the parameters a code response defines: the request
  // URL's host can differ behind Vercel's proxy, and unrelated params (e.g. an injected
  // id_token) would otherwise be read as a hybrid-flow response.
  const callbackUrl = new URL(callbackUrlFor(config));
  for (const name of ['code', 'state', 'iss']) {
    const value = params.get(name);
    if (value !== null) callbackUrl.searchParams.set(name, value);
  }

  const response = await client.authorizationCodeGrant(
    cognitoClient(config),
    callbackUrl,
    { pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce, idTokenExpected: true },
    { redirect_uri: callbackUrlFor(config) },
  );
  const sub = response.claims()?.sub;
  if (!sub) throw new Error('ID token has no sub');
  return { tokens: toSessionTokens(response), sub };
}

/** Gets new access + ID tokens with a refresh token. Input: config, refresh token. Output: tokens (no refresh token). */
export async function refreshTokens(config: AuthConfig, refreshToken: string): Promise<SessionTokens> {
  return toSessionTokens(await client.refreshTokenGrant(cognitoClient(config), refreshToken));
}

/** Revokes a refresh token so a copied cookie can't mint new tokens. Best effort: never throws. */
export async function revokeRefreshToken(config: AuthConfig, refreshToken: string): Promise<void> {
  try {
    await client.tokenRevocation(cognitoClient(config), refreshToken);
  } catch {
    // Logout still clears cookies and ends the hosted-UI session.
  }
}

/**
 * Hosted-UI logout URL; logout_uri must match the client's logoutUrls exactly.
 * Hand-built because Cognito's /logout takes client_id + logout_uri, not the OIDC
 * RP-initiated logout parameters openid-client's buildEndSessionUrl sends.
 */
export function buildLogoutUrl(config: AuthConfig): URL {
  const url = new URL(`${config.cognitoDomain}/logout`);
  url.search = new URLSearchParams({ client_id: config.clientId, logout_uri: `${config.appUrl}/` }).toString();
  return url;
}
