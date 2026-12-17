// @vitest-environment node
// Sign-in and sign-out: the login route (PKCE start), the OAuth callback (code exchange,
// CSRF/mix-up/nonce checks, cookie budget) and the logout route (revocation, cross-site refusal).
// Finalized auth tests 9 (logout), 11–15 (callback) and the login start checks.

import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as callbackGET } from '@/app/api/auth/callback/cognito/route';
import { POST as logoutPOST } from '@/app/api/auth/logout/route';
import { GET as loginGET } from '@/app/api/auth/login/route';
import { TOKEN_COOKIE_MAX_BYTES, TOKEN_COOKIE_WARN_BYTES } from '@/app/lib/auth/cookies';
import { decodePkceCookie, encodePkceCookie } from '@/app/lib/auth/pkce';
import {
  TEST_ENV, accessToken, idToken, setCookieLine, setupKeys, stubAuthEnv, stubCognitoFetch, tokenCalls,
} from './helpers';

const PKCE = { state: 'state-abc', verifier: 'verifier-xyz', nonce: 'nonce-123' };
const REFRESH_TOKEN = 'refresh-token-opaque-value';
const TOKEN_COOKIES = ['subletnu-access', 'subletnu-id', 'subletnu-refresh'];

/** Base64url SHA-256 of a PKCE verifier, the S256 challenge a client must send. */
const s256 = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

/**
 * Callback request.
 * Input: `query` (string), `options` ({ prefix = '', withPkce = true } = {})
 * Returns: `NextRequest`
 */
function callbackRequest(query: string, { prefix = '', withPkce = true } = {}): NextRequest {
  const headers: Record<string, string> = withPkce ? { cookie: `${prefix}subletnu-pkce=${encodePkceCookie(PKCE)}` } : {};
  return new NextRequest(`http://localhost:3000/api/auth/callback/cognito?${query}`, { headers });
}

/**
 * Stubs a successful code exchange.
 * Input: `nonce` (inferred), `options` ({ access?: string; id?: string } = {})
 * Returns: tokens and recorded calls
 */
async function stubExchange(nonce = PKCE.nonce, { access, id }: { access?: string; id?: string } = {}) {
  const tokens = { access: access ?? (await accessToken()), id: id ?? (await idToken({ nonce })) };
  const calls = stubCognitoFetch(() =>
    Response.json({ access_token: tokens.access, id_token: tokens.id, refresh_token: REFRESH_TOKEN, token_type: 'Bearer', expires_in: 3600 }),
  );
  return { tokens, calls };
}

/** Asserts a failed login: /login?error=failed and no token cookie set (only cleared PKCE). */
function expectFailedWithoutTokens(response: Response): void {
  expect(response.headers.get('location')).toBe('http://localhost:3000/login?error=failed');
  for (const name of TOKEN_COOKIES) expect(setCookieLine(response.headers, name)).toBeUndefined();
}

beforeAll(setupKeys);
beforeEach(stubAuthEnv);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('login Route Handler', () => {
  it('redirects to Cognito /oauth2/authorize with Google, PKCE S256, state, nonce and the callback URL', async () => {
    const response = await loginGET();

    expect(response.status).toBe(307);
    const location = new URL(response.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(`${TEST_ENV.COGNITO_DOMAIN}/oauth2/authorize`);
    expect(location.searchParams.get('identity_provider')).toBe('Google');
    expect(location.searchParams.get('client_id')).toBe(TEST_ENV.COGNITO_CLIENT_ID);
    expect(location.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/callback/cognito');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('state')).toBeTruthy();
    expect(location.searchParams.get('nonce')).toBeTruthy();
  });

  it('stores the verifier in the PKCE cookie and sends only its S256 challenge to Cognito', async () => {
    const response = await loginGET();
    const location = new URL(response.headers.get('location')!);
    const session = decodePkceCookie(response.cookies.get('subletnu-pkce')?.value)!;

    expect(location.searchParams.get('code_challenge')).toBe(s256(session.verifier));
    expect(location.searchParams.get('state')).toBe(session.state);
    expect(location.searchParams.get('nonce')).toBe(session.nonce);
    expect(location.href).not.toContain(session.verifier);
  });

  it('sets the PKCE cookie HttpOnly, SameSite=Lax, 10 minutes, and sets no token cookies', async () => {
    const response = await loginGET();
    const pkce = setCookieLine(response.headers, 'subletnu-pkce')!;

    expect(pkce).toMatch(/HttpOnly/i);
    expect(pkce).toMatch(/SameSite=Lax/i);
    expect(pkce).toMatch(/Max-Age=600/);
    for (const name of ['subletnu-access', 'subletnu-id', 'subletnu-refresh']) {
      expect(setCookieLine(response.headers, name)).toBeUndefined();
    }
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('gives every sign-in attempt fresh state, verifier and nonce', async () => {
    const first = setCookieLine((await loginGET()).headers, 'subletnu-pkce');
    const second = setCookieLine((await loginGET()).headers, 'subletnu-pkce');

    expect(first).not.toBe(second);
  });
});

describe('OAuth callback Route Handler', () => {
  it.each([
    ['production', '__Host-', true],
    ['development', '', false],
  ])('11. Set-Cookie headers (%s): HttpOnly on every token cookie, Secure only in prod, SameSite=Lax', async (env, prefix, secure) => {
    vi.stubEnv('NODE_ENV', env);
    await stubExchange();
    const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`, { prefix }));
    for (const name of TOKEN_COOKIES) {
      const line = setCookieLine(response.headers, `${prefix}${name}`);
      expect(line, name).toBeDefined();
      expect(line).toMatch(/;\s*HttpOnly/i);
      expect(line).toMatch(/;\s*SameSite=Lax/i);
      expect(/;\s*Secure/i.test(line!)).toBe(secure);
    }
  });

  it('12. final redirect is exactly /browse with no token material in query or fragment', async () => {
    const { tokens } = await stubExchange();
    const response = await callbackGET(
      callbackRequest(`code=code-1&state=${PKCE.state}&access_token=leak&id_token=leak&extra=1#frag`),
    );
    const location = response.headers.get('location')!;
    expect(location).toBe('http://localhost:3000/browse');
    expect(location).not.toMatch(/[?#]/);
    for (const secret of [tokens.access, tokens.id, REFRESH_TOKEN, 'code-1', 'leak']) expect(location).not.toContain(secret);
  });

  it('13. state mismatch is rejected before any token exchange', async () => {
    const { calls } = await stubExchange();
    const response = await callbackGET(callbackRequest('code=code-1&state=forged-state'));
    expect(tokenCalls(calls)).toHaveLength(0);
    expectFailedWithoutTokens(response);
  });

  it('14. missing PKCE cookie is rejected before any token exchange', async () => {
    const { calls } = await stubExchange();
    const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`, { withPkce: false }));
    expect(tokenCalls(calls)).toHaveLength(0);
    expectFailedWithoutTokens(response);
  });

  it('15. ID-token nonce mismatch sets no session', async () => {
    const { calls } = await stubExchange('nonce-from-another-login');
    const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`));
    expect(tokenCalls(calls)).toHaveLength(1);
    expectFailedWithoutTokens(response);
  });

  it('rejects an authorization response whose iss parameter names another issuer (RFC 9207 mix-up)', async () => {
    const { calls } = await stubExchange();
    const iss = encodeURIComponent('https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Attacker');
    const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}&iss=${iss}`));
    expect(tokenCalls(calls)).toHaveLength(0);
    expectFailedWithoutTokens(response);
  });

  it('rejects a token response whose ID token is signed by an unknown key (non-repudiation checks on)', async () => {
    await stubExchange(PKCE.nonce, { id: await idToken({ nonce: PKCE.nonce }, { attacker: true }) });
    const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`));
    expectFailedWithoutTokens(response);
  });

  describe('token cookie size budget', () => {
    afterEach(() => vi.restoreAllMocks());

    it('refuses a token too large for its cookie and sets no session', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const huge = await accessToken({ padding: 'x'.repeat(TOKEN_COOKIE_MAX_BYTES) });
      const { calls } = await stubExchange(PKCE.nonce, { access: huge });
      const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`));
      expectFailedWithoutTokens(response);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"auth-token-large"'));
      // The refresh token Cognito just issued is revoked, since no cookie holds it.
      const revokes = calls.filter((c) => c.url.endsWith('/oauth2/revoke'));
      expect(revokes).toHaveLength(1);
      expect(new URLSearchParams(String(revokes[0].init?.body)).get('token')).toBe(REFRESH_TOKEN);
    });

    it('logs a large-but-allowed token by name and length only, then signs in', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      // ~2,000 claim bytes base64-encode to ~2,700, landing the token between the two limits.
      const large = await accessToken({ padding: 'x'.repeat(2000) });
      expect(large.length).toBeGreaterThan(TOKEN_COOKIE_WARN_BYTES);
      expect(large.length).toBeLessThan(TOKEN_COOKIE_MAX_BYTES);
      await stubExchange(PKCE.nonce, { access: large });
      const response = await callbackGET(callbackRequest(`code=code-1&state=${PKCE.state}`));
      expect(response.headers.get('location')).toBe('http://localhost:3000/browse');
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0][0]);
      expect(JSON.parse(logged)).toEqual({ event: 'auth-token-large', cookie: 'accessToken', bytes: large.length });
      expect(logged).not.toContain(large);
    });
  });
});

describe('logout Route Handler', () => {
  it('9. clears session cookies and redirects to Cognito hosted-UI /logout', async () => {
    const calls = stubCognitoFetch();
    const request = new NextRequest('http://localhost:3000/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'subletnu-access=a; subletnu-id=i; subletnu-refresh=r', origin: 'http://localhost:3000' },
    });
    const response = await logoutPOST(request);

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(`${TEST_ENV.COGNITO_DOMAIN}/logout`);
    expect(location.searchParams.get('client_id')).toBe(TEST_ENV.COGNITO_CLIENT_ID);
    expect(location.searchParams.get('logout_uri')).toBe('http://localhost:3000/');

    for (const name of ['subletnu-access', 'subletnu-id', 'subletnu-refresh']) {
      expect(setCookieLine(response.headers, name)).toMatch(/Max-Age=0/);
    }
    expect(calls.some((c) => c.url === `${TEST_ENV.COGNITO_DOMAIN}/oauth2/revoke`)).toBe(true);
  });

  it('refuses a cross-site POST with 403: no revoke, no cookie changes (forced-logout CSRF)', async () => {
    const calls = stubCognitoFetch();
    const request = new NextRequest('http://localhost:3000/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'subletnu-refresh=r', origin: 'https://evil.example' },
    });
    const response = await logoutPOST(request);

    expect(response.status).toBe(403);
    expect(calls.some((c) => c.url.endsWith('/oauth2/revoke'))).toBe(false);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it('signs out without a revoke call when no refresh cookie is present, still clearing every session cookie', async () => {
    const calls = stubCognitoFetch();
    const request = new NextRequest('http://localhost:3000/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'subletnu-access=a', origin: 'http://localhost:3000' },
    });
    const response = await logoutPOST(request);

    expect(response.status).toBe(303);
    expect(calls.some((c) => c.url.endsWith('/oauth2/revoke'))).toBe(false);
    expect(setCookieLine(response.headers, 'subletnu-access')).toMatch(/Max-Age=0/);
  });

  it('still clears cookies and redirects to Cognito /logout when the revoke call fails', async () => {
    stubCognitoFetch();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith('/oauth2/revoke')) return new Response('boom', { status: 500 });
      return new Response(null, { status: 500 });
    }));
    const request = new NextRequest('http://localhost:3000/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'subletnu-access=a; subletnu-id=i; subletnu-refresh=r', origin: 'http://localhost:3000' },
    });
    const response = await logoutPOST(request);

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toContain('/logout');
    for (const name of ['subletnu-access', 'subletnu-id', 'subletnu-refresh']) {
      expect(setCookieLine(response.headers, name)).toMatch(/Max-Age=0/);
    }
  });
});
