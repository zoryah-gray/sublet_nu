// @vitest-environment node
// Session and token behavior: proxy.ts session handling (finalized tests 1–7), route
// protection, the Data Access Layer and Server Action checks (test 10), token verification
// and pinning, token cookie size budget, and the public-route rules (robots.txt, no-store).
// Sign-in and sign-out routes live in login-logout.test.ts.

import { readdirSync } from 'fs';
import path from 'path';
import { SignJWT, generateKeyPair, type JWTPayload } from 'jose';
import { NextRequest } from 'next/server';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config as proxyConfig, PROTECTED_SEGMENTS, proxy, requiresSession } from '@/proxy';
import { getAuthConfig } from '@/app/lib/auth/config';
import { TOKEN_COOKIE_WARN_BYTES } from '@/app/lib/auth/cookies';
import { verifyAccessToken, verifyIdToken } from '@/app/lib/auth/tokens';
import {
  ISSUER, TEST_ENV, accessToken, idToken, nowSeconds, setCookieLine, setupKeys, stubAuthEnv, stubCognitoFetch, tamperPayload, tokenCalls,
} from './helpers';

const jar = vi.hoisted(() => ({}) as Record<string, string>);

vi.mock('server-only', () => ({}));
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), cache: <T>(fn: T) => fn }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar[name] === undefined ? undefined : { value: jar[name] }) }),
}));

const LOGIN_URL = 'http://localhost:3000/login';
const LOGGED_IN_DIR = path.join(__dirname, '../../app/(all_pages)/(logged_in)');

/**
 * First URL segments under a directory, looking through (route groups).
 * Input: `dir` (string)
 * Returns: `string[]`: segment names
 */
function urlSegments(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      entry.name.startsWith('(') ? urlSegments(path.join(dir, entry.name)) : [entry.name],
    );
}

/** GET /browse carrying the given session cookies. */
function browseRequest(cookies: Record<string, string> = {}): NextRequest {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  return new NextRequest('http://localhost:3000/browse', { headers: cookie ? { cookie } : {} });
}

/** A successful refresh_token response from Cognito (no new refresh token). */
async function refreshSuccess(): Promise<Response> {
  return Response.json({ access_token: await accessToken(), id_token: await idToken(), token_type: 'Bearer', expires_in: 3600 });
}

/** Asserts a redirect to /login that expires every session cookie. */
function expectSignedOutRedirect(response: Response): void {
  expect(response.headers.get('location')).toBe(LOGIN_URL);
  for (const name of ['subletnu-access', 'subletnu-id', 'subletnu-refresh']) {
    expect(setCookieLine(response.headers, name)).toMatch(/Max-Age=0/);
  }
}

// Token-size fixtures: Cognito-shaped claims at the longest planned values.
const LONG_NAME = 'Maximiliana Alexandrina Featherstonehaugh-Montgomery';
const LONG_EMAIL = 'maximiliana.alexandrina.featherstonehaugh2029@u.northwestern.edu';
// Placeholders for headroom; the app defines no groups or custom attributes yet.
const GROUPS = ['admin', 'moderator', 'verified-student', 'northwestern', 'beta-tester'];
const CUSTOM_ATTRIBUTES = { 'custom:campus': 'northwestern' };
const SIZE_ISS = 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_abcdefghi';
const SIZE_CLIENT_ID = 'a'.repeat(26);
const UUID = '8f2c1b9e-3d4a-4e5f-9a6b-7c8d9e0f1a2b';
const USERNAME = 'google_109876543210987654321';
const COOKIE_NAME_BYTES = '__Host-subletnu-access'.length;

let sizePrivateKey: CryptoKey;

/**
 * Signs claims the way Cognito does (RS256, 2048-bit key, 44-char kid).
 * Input: `claims` (JWTPayload)
 * Returns: `Promise<string>`: JWT
 */
function signSized(claims: JWTPayload): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ kid: `${'k'.repeat(43)}=`, alg: 'RS256' }).sign(sizePrivateKey);
}

/** Every claim Cognito puts in an access token for a Google-federated user, plus the trigger's email and name. */
function sizedAccessClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: UUID, 'cognito:groups': GROUPS, iss: SIZE_ISS, version: 2, client_id: SIZE_CLIENT_ID, origin_jti: UUID, event_id: UUID,
    token_use: 'access', scope: 'openid profile email', auth_time: now, exp: now + 3600, iat: now, jti: UUID, username: USERNAME,
    // Added by the Pre Token Generation trigger (apps/backend/functions/auth/pre_token_generation.py).
    email: LONG_EMAIL, name: LONG_NAME,
  };
}

/** Every claim Cognito puts in an ID token for a Google-federated user, at the longest planned values. */
function sizedIdClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  const [givenName, ...familyName] = LONG_NAME.split(' ');
  return {
    at_hash: 'h'.repeat(22), sub: UUID, 'cognito:groups': GROUPS, email_verified: true, iss: SIZE_ISS, 'cognito:username': USERNAME,
    nonce: 'n'.repeat(43), given_name: givenName, family_name: familyName.join(' '), name: LONG_NAME, origin_jti: UUID,
    aud: SIZE_CLIENT_ID, token_use: 'id', auth_time: now, exp: now + 3600, iat: now, jti: UUID, email: LONG_EMAIL,
    identities: [{ dateCreated: '1795000000000', userId: '109876543210987654321', providerName: 'Google', providerType: 'Google', issuer: null, primary: 'true' }],
    ...CUSTOM_ATTRIBUTES,
  };
}

beforeAll(async () => {
  await setupKeys();
  ({ privateKey: sizePrivateKey } = await generateKeyPair('RS256', { modulusLength: 2048 }));
});
beforeEach(() => {
  stubAuthEnv();
  stubCognitoFetch();
  for (const key of Object.keys(jar)) delete jar[key];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('proxy.ts session handling', () => {
  it('1. no session cookie on a protected route redirects to sign-in', async () => {
    const calls = stubCognitoFetch();
    const response = await proxy(browseRequest());
    expect(response.headers.get('location')).toBe(LOGIN_URL);
    expect(tokenCalls(calls)).toHaveLength(0);
  });

  it('2. valid, unexpired access token proceeds with no refresh and no cookie writes', async () => {
    const calls = stubCognitoFetch();
    const response = await proxy(browseRequest({ 'subletnu-access': await accessToken(), 'subletnu-refresh': 'refresh-1' }));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
    expect(tokenCalls(calls)).toHaveLength(0);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('3. expired access token + valid refresh token refreshes silently and proceeds', async () => {
    const calls = stubCognitoFetch(refreshSuccess);
    const expired = await accessToken({ iat: nowSeconds() - 7200, exp: nowSeconds() - 3600 });
    const response = await proxy(browseRequest({ 'subletnu-access': expired, 'subletnu-refresh': 'refresh-1' }));

    const [call] = tokenCalls(calls);
    expect(call.init?.cache).toBe('no-store');
    const body = new URLSearchParams(String(call.init?.body));
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('refresh-1');

    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-next')).toBe('1');
    const newAccess = setCookieLine(response.headers, 'subletnu-access');
    expect(newAccess).toBeDefined();
    expect(newAccess).not.toContain(expired);
    expect(setCookieLine(response.headers, 'subletnu-id')).toBeDefined();
    // The original request is forwarded with the fresh token, not the expired one.
    expect(response.headers.get('x-middleware-request-cookie')).not.toContain(expired);
  });

  it('4. expired access token + expired/revoked refresh token clears the session and redirects', async () => {
    const calls = stubCognitoFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const expired = await accessToken({ iat: nowSeconds() - 7200, exp: nowSeconds() - 3600 });
    const response = await proxy(browseRequest({ 'subletnu-access': expired, 'subletnu-refresh': 'revoked' }));
    expect(tokenCalls(calls)).toHaveLength(1);
    expectSignedOutRedirect(response);
  });

  it.each([
    ['payload edited after signing', async () => tamperPayload(await accessToken({ exp: nowSeconds() - 60 }), { sub: 'someone-else' })],
    ['signed by a different key', async () => accessToken({ exp: nowSeconds() - 60 }, { attacker: true })],
  ])('5. signature failure (%s) clears the session and redirects without refreshing', async (_label, makeToken) => {
    const calls = stubCognitoFetch(refreshSuccess);
    const response = await proxy(browseRequest({ 'subletnu-access': await makeToken(), 'subletnu-refresh': 'refresh-1' }));
    expect(tokenCalls(calls)).toHaveLength(0);
    expectSignedOutRedirect(response);
  });

  it.each(['not-a-jwt', 'a.b.c', '%%%', 'eyJhbGciOiJSUzI1NiJ9'])(
    '6. malformed cookie value %j is treated as unauthenticated without throwing',
    async (value) => {
      const calls = stubCognitoFetch(refreshSuccess);
      const response = await proxy(browseRequest({ 'subletnu-access': value, 'subletnu-refresh': 'refresh-1' }));
      expect(tokenCalls(calls)).toHaveLength(0);
      expectSignedOutRedirect(response);
    },
  );

  it('7. exp exactly equal to now is treated as expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T12:00:00Z'));
    const calls = stubCognitoFetch(refreshSuccess);
    const atExpiry = await accessToken({ iat: nowSeconds() - 3600, exp: nowSeconds() });
    const response = await proxy(browseRequest({ 'subletnu-access': atExpiry, 'subletnu-refresh': 'refresh-1' }));
    // Expired → the refresh path ran; a still-valid token would have made no token call.
    expect(tokenCalls(calls)).toHaveLength(1);
    expect(response.headers.get('x-middleware-next')).toBe('1');
  });
});

describe('protected route list', () => {
  it('covers every (logged_in) route (a new route must be added to PROTECTED_SEGMENTS)', () => {
    const segments = urlSegments(LOGGED_IN_DIR);
    expect(segments.length).toBeGreaterThan(0);
    for (const segment of segments) expect(PROTECTED_SEGMENTS, segment).toContain(segment);
  });

  it.each(['/browse', '/dashboard', '/listings/1/edit', '/sublet/abc', '/profile/u1', '/api/anything'])(
    'requires a session for %s',
    (pathname) => expect(requiresSession(pathname)).toBe(true),
  );

  it.each(['/', '/login', '/api/auth/login', '/robots.txt', '/does-not-exist', '/browsee', '/foo/bar'])(
    'does not require a session for %s',
    (pathname) => expect(requiresSession(pathname)).toBe(false),
  );
});

describe('logged-out user', () => {
  it('on an unknown path is passed through to the 404 page, not redirected', async () => {
    const calls = stubCognitoFetch();
    const response = await proxy(new NextRequest('http://localhost:3000/does-not-exist'));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
    expect(tokenCalls(calls)).toHaveLength(0);
  });

  it('on a real protected route is still redirected to sign-in', async () => {
    const response = await proxy(new NextRequest('http://localhost:3000/favorites'));
    expect(response.headers.get('location')).toBe(LOGIN_URL);
  });
});

describe('proxy matcher', () => {
  it.each(['/profile/user-jon.png', '/sublet/abc.svg', '/browse/x.jpg', '/listings/1.webp'])(
    'still runs proxy for page URLs ending in an image extension (%s)',
    (url) => {
      expect(unstable_doesMiddlewareMatch({ config: proxyConfig, url })).toBe(true);
    },
  );

  it.each(['/_next/static/chunks/main.js', '/stock_images/room.jpg', '/favicon.ico', '/api/auth/callback/cognito'])(
    'skips static assets and the OAuth callback (%s)',
    (url) => {
      expect(unstable_doesMiddlewareMatch({ config: proxyConfig, url })).toBe(false);
    },
  );
});

describe('token verification and pinning', () => {
  it('rejects a correctly signed token from a different user pool (iss pinned)', async () => {
    const token = await accessToken({ iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_OtherPool' });
    expect(await verifyAccessToken(token, getAuthConfig())).toEqual({ status: 'invalid' });
  });

  it('rejects an access token for a different app client (client_id pinned)', async () => {
    const token = await accessToken({ client_id: 'some-other-client' });
    expect(await verifyAccessToken(token, getAuthConfig())).toEqual({ status: 'invalid' });
  });

  it('does not refresh an EXPIRED token minted for a different app client', async () => {
    const calls = stubCognitoFetch(() => Response.json({}));
    const token = await accessToken({ client_id: 'some-other-client', iat: nowSeconds() - 7200, exp: nowSeconds() - 3600 });
    const request = new NextRequest('http://localhost:3000/browse', {
      headers: { cookie: `subletnu-access=${token}; subletnu-refresh=r` },
    });
    const response = await proxy(request);
    expect(tokenCalls(calls)).toHaveLength(0);
    expect(response.headers.get('location')).toBe(LOGIN_URL);
  });

  it('rejects an ID token used as an access token (token_use pinned)', async () => {
    expect(await verifyAccessToken(await idToken(), getAuthConfig())).toEqual({ status: 'invalid' });
  });

  it('rejects a signed token with no exp claim', async () => {
    const noExp = await accessToken({ exp: undefined });
    expect(await verifyAccessToken(noExp, getAuthConfig())).toEqual({ status: 'invalid' });
  });

  it('rejects an ID token issued for a different app client (aud pinned)', async () => {
    const token = await idToken({ aud: 'some-other-client' });
    await expect(verifyIdToken(token, getAuthConfig())).rejects.toThrow();
  });

  it('rejects a token signed with an unexpected algorithm (alg pinned to RS256)', async () => {
    const hsToken = await new SignJWT({ iss: ISSUER, client_id: TEST_ENV.COGNITO_CLIENT_ID, token_use: 'access', sub: 's' })
      .setProtectedHeader({ alg: 'HS256', kid: 'test-key-1' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('x'.repeat(32)));
    expect(await verifyAccessToken(hsToken, getAuthConfig())).toEqual({ status: 'invalid' });
  });
});

describe('Data Access Layer (verifySession, requireSession, getSessionUser)', () => {
  it('verifySession returns null with no access-token cookie', async () => {
    const { verifySession } = await import('@/app/lib/dal');
    expect(await verifySession()).toBeNull();
  });

  it('verifySession returns the verified access token subject for a valid access token', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' });
    const { verifySession } = await import('@/app/lib/dal');
    expect(await verifySession()).toEqual({ sub: 'user-sub-1' });
  });

  it('verifySession rejects an ID token placed in the access-token cookie (token_use pinned)', async () => {
    jar['subletnu-access'] = await idToken({ sub: 'user-sub-1' });
    const { verifySession } = await import('@/app/lib/dal');
    expect(await verifySession()).toBeNull();
  });

  it('verifySession rejects a token signed by a key Cognito does not publish', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' }, { attacker: true });
    const { verifySession } = await import('@/app/lib/dal');
    expect(await verifySession()).toBeNull();
  });

  it('requireSession throws UnauthorizedError when signed out', async () => {
    const { requireSession, UnauthorizedError } = await import('@/app/lib/dal');
    await expect(requireSession()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('getSessionUser returns null when the ID-token cookie is missing, even with a valid access token', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' });
    const { getSessionUser } = await import('@/app/lib/dal');
    expect(await getSessionUser()).toBeNull();
  });

  it('getSessionUser returns null when the ID token belongs to a different user than the access token (no identity mixing)', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' });
    jar['subletnu-id'] = await idToken({ sub: 'user-sub-2', email: 'someone@u.northwestern.edu' });
    const { getSessionUser } = await import('@/app/lib/dal');
    expect(await getSessionUser()).toBeNull();
  });

  it('getSessionUser returns the signed-in user only when both tokens share the same sub', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' });
    jar['subletnu-id'] = await idToken({ sub: 'user-sub-1', email: 'ag2021@u.northwestern.edu', name: 'Ally Goodman' });
    const { getSessionUser } = await import('@/app/lib/dal');
    expect(await getSessionUser()).toEqual({
      sub: 'user-sub-1',
      fullName: 'Ally Goodman',
      email: 'ag2021@u.northwestern.edu',
      avatarInitials: 'AG',
    });
  });

  it('getSessionUser returns null for a forged ID token even when its sub matches', async () => {
    jar['subletnu-access'] = await accessToken({ sub: 'user-sub-1' });
    jar['subletnu-id'] = await idToken({ sub: 'user-sub-1' }, { attacker: true });
    const { getSessionUser } = await import('@/app/lib/dal');
    expect(await getSessionUser()).toBeNull();
  });
});

describe('Server Actions verify the session themselves', () => {
  it('10. updateContactMethod rejects an unauthenticated direct call', async () => {
    const { updateContactMethod } = await import('@/app/actions/settings');
    const { UnauthorizedError } = await import('@/app/lib/dal');
    await expect(updateContactMethod('in_app')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('updateContactMethod rejects a token minted for another app client', async () => {
    jar['subletnu-access'] = await accessToken({ client_id: 'some-other-app' });
    const { updateContactMethod } = await import('@/app/actions/settings');
    const { UnauthorizedError } = await import('@/app/lib/dal');
    await expect(updateContactMethod('email')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('updateContactMethod rejects a value outside the allowed contact methods for a signed-in user', async () => {
    jar['subletnu-access'] = await accessToken();
    const { updateContactMethod } = await import('@/app/actions/settings');
    await expect(updateContactMethod('sms' as 'in_app')).rejects.toThrow('Invalid contact method');
  });

  it('updateContactMethod accepts an allowed value for a signed-in user', async () => {
    jar['subletnu-access'] = await accessToken();
    const { updateContactMethod } = await import('@/app/actions/settings');
    await expect(updateContactMethod('email')).resolves.toEqual({ ok: true });
  });
});

describe('token cookie size budget', () => {
  it('worst-case access token stays under the warn size', async () => {
    expect((await signSized(sizedAccessClaims())).length + COOKIE_NAME_BYTES).toBeLessThan(TOKEN_COOKIE_WARN_BYTES);
  });

  it('worst-case ID token stays under the warn size', async () => {
    expect((await signSized(sizedIdClaims())).length + COOKIE_NAME_BYTES).toBeLessThan(TOKEN_COOKIE_WARN_BYTES);
  });

  it('access + ID tokens together stay under 3,500 bytes (the refresh token and other cookies share the Cookie header)', async () => {
    const total = (await signSized(sizedAccessClaims())).length + (await signSized(sizedIdClaims())).length;
    expect(total).toBeLessThan(3500);
  });
});

describe('public routes and caching', () => {
  it('robots.txt is reachable without a session so crawlers can read the disallow rules', async () => {
    const response = await proxy(new NextRequest('http://localhost:3000/robots.txt'));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
  });

  it('robots.txt disallows every path for every crawler', async () => {
    const { default: robots } = await import('@/app/robots');
    expect(robots()).toEqual({ rules: { userAgent: '*', disallow: '/' } });
  });

  it('auth responses are never cached: proxy redirects are marked no-store', async () => {
    const response = await proxy(new NextRequest('http://localhost:3000/browse'));
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
