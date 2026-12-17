// Cognito's OAuth endpoints via openid-client, which owns PKCE, state, nonce, `iss`
// and ID-token checks. Access tokens are verified in tokens.ts.

import * as client from 'openid-client';
import { callbackUrlFor, issuerFor, type AuthConfig } from './config';
import type { SessionTokens } from './cookies';
import type { PkceSession } from './pkce';

const configurations = new Map<string, client.Configuration>();

/**
 * Cached openid-client configuration from static metadata (no discovery fetch).
 * Non-repudiation checks are required: without them openid-client skips the ID-token signature.
 * Input: `config` (AuthConfig)
 * Returns: `client.Configuration`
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
    // no-store on every Cognito call. Uint8Array bodies are copied because fetch sends
    // SharedArrayBuffer-backed bytes as text.
    configuration[client.customFetch] = (url, { body, ...init }) =>
      fetch(url, { ...init, body: body instanceof Uint8Array ? body.slice() : body, cache: 'no-store' });
    client.enableNonRepudiationChecks(configuration);
    configurations.set(key, configuration);
  }
  return configuration;
}

/**
 * Fresh one-time login values.
 * Returns: `PkceSession`: state, PKCE verifier and nonce
 */
export function createLoginValues(): PkceSession {
  return { state: client.randomState(), verifier: client.randomPKCECodeVerifier(), nonce: client.randomNonce() };
}

/**
 * Hosted-UI authorize URL that skips Cognito's chooser and goes straight to Google.
 * Input: `config` (AuthConfig), `login` (PkceSession)
 * Returns: `URL`: where to redirect the browser
 */
export async function buildAuthorizeUrl(
  config: AuthConfig,
  { state, verifier, nonce }: PkceSession,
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

/**
 * Maps a token-endpoint response to session tokens.
 * Input: `response` (client.TokenEndpointResponse)
 * Returns: `SessionTokens`. Throws if Cognito omitted the ID token
 */
function toSessionTokens(response: client.TokenEndpointResponse): SessionTokens {
  if (!response.id_token) throw new Error('Cognito returned no ID token');
  return { accessToken: response.access_token, idToken: response.id_token, refreshToken: response.refresh_token };
}

/**
 * Validates the callback and exchanges the code for tokens.
 * Input: `config` (AuthConfig), `params` (URLSearchParams), `login` (PkceSession): from the cookie
 * Returns: tokens and the ID-token `sub`. Throws on any state, nonce, `iss` or ID-token failure
 */
export async function exchangeCode(
  config: AuthConfig,
  params: URLSearchParams,
  login: PkceSession,
): Promise<{ tokens: SessionTokens; sub: string }> {
  // Rebuilt on APP_URL (the request host differs behind Vercel's proxy) with only
  // code-flow params; a stray id_token would be read as a hybrid-flow response.
  // openid-client also sends this URL, minus its query, as the token request's redirect_uri.
  const callbackUrl = new URL(callbackUrlFor(config));
  for (const name of ['code', 'state', 'iss']) {
    const value = params.get(name);
    if (value !== null) callbackUrl.searchParams.set(name, value);
  }

  const response = await client.authorizationCodeGrant(
    cognitoClient(config),
    callbackUrl,
    { pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce, idTokenExpected: true },
  );
  const sub = response.claims()?.sub;
  if (!sub) throw new Error('ID token has no sub');
  return { tokens: toSessionTokens(response), sub };
}

/**
 * Gets new access + ID tokens with a refresh token.
 * Input: `config` (AuthConfig), `refreshToken` (string)
 * Returns: `Promise<SessionTokens>`: tokens (no refresh token)
 */
export async function refreshTokens(config: AuthConfig, refreshToken: string): Promise<SessionTokens> {
  return toSessionTokens(await client.refreshTokenGrant(cognitoClient(config), refreshToken));
}

/**
 * Revokes a refresh token so a copied cookie can't mint new tokens. Best effort: never throws.
 * Input: `config` (AuthConfig), `refreshToken` (string)
 * Returns: `Promise<void>`
 */
export async function revokeRefreshToken(config: AuthConfig, refreshToken: string): Promise<void> {
  try {
    await client.tokenRevocation(cognitoClient(config), refreshToken);
  } catch {
    // Logout still clears cookies and ends the hosted-UI session.
  }
}

/**
 * Hosted-UI logout URL, hand-built because Cognito's /logout isn't OIDC RP-initiated logout.
 * logout_uri must match the client's logoutUrls exactly.
 * Input: `config` (AuthConfig)
 * Returns: `URL`
 */
export function buildLogoutUrl(config: AuthConfig): URL {
  const url = new URL(`${config.cognitoDomain}/logout`);
  url.search = new URLSearchParams({ client_id: config.clientId, logout_uri: `${config.appUrl}/` }).toString();
  return url;
}
