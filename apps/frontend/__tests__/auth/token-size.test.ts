// @vitest-environment node
// Cookie size budget: worst-case Cognito tokens must fit their cookies with room to
// spare. Browsers silently drop a cookie over 4,096 bytes, which shows up as a login
// loop, not an error. The fixture is the contract: when a mapped attribute
// (auth-stack.ts attributeMapping) or a Cognito group is added, add it here too.

import { generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { TOKEN_COOKIE_WARN_BYTES } from '@/app/lib/auth/cookies';

// Longest values worth planning for (Google allows longer, but these are generous).
const LONG_NAME = 'Maximiliana Alexandrina Featherstonehaugh-Montgomery';
const LONG_EMAIL = 'maximiliana.alexandrina.featherstonehaugh2029@u.northwestern.edu';
// Groups and custom attributes the app defines. None exist yet; these are headroom placeholders.
const GROUPS = ['admin', 'moderator', 'verified-student', 'northwestern', 'beta-tester'];
const CUSTOM_ATTRIBUTES = { 'custom:campus': 'northwestern' };

const ISS = 'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_abcdefghi';
const CLIENT_ID = 'a'.repeat(26);
const UUID = '8f2c1b9e-3d4a-4e5f-9a6b-7c8d9e0f1a2b';
const USERNAME = 'google_109876543210987654321';
const COOKIE_NAME_BYTES = '__Host-subletnu-access'.length;

let privateKey: CryptoKey;

/** Signs claims the way Cognito does (RS256, 2048-bit key, 44-char kid). Input: claims. Output: JWT. */
function sign(claims: JWTPayload): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ kid: `${'k'.repeat(43)}=`, alg: 'RS256' }).sign(privateKey);
}

/** Every claim Cognito puts in an access token for a Google-federated user. */
function accessClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: UUID, 'cognito:groups': GROUPS, iss: ISS, version: 2, client_id: CLIENT_ID, origin_jti: UUID, event_id: UUID,
    token_use: 'access', scope: 'openid profile email', auth_time: now, exp: now + 3600, iat: now, jti: UUID, username: USERNAME,
  };
}

/** Every claim Cognito puts in an ID token for a Google-federated user, at the longest planned values. */
function idClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  const [givenName, ...familyName] = LONG_NAME.split(' ');
  return {
    at_hash: 'h'.repeat(22), sub: UUID, 'cognito:groups': GROUPS, email_verified: true, iss: ISS, 'cognito:username': USERNAME,
    nonce: 'n'.repeat(43), given_name: givenName, family_name: familyName.join(' '), name: LONG_NAME, origin_jti: UUID,
    aud: CLIENT_ID, token_use: 'id', auth_time: now, exp: now + 3600, iat: now, jti: UUID, email: LONG_EMAIL,
    identities: [{ dateCreated: '1795000000000', userId: '109876543210987654321', providerName: 'Google', providerType: 'Google', issuer: null, primary: 'true' }],
    ...CUSTOM_ATTRIBUTES,
  };
}

beforeAll(async () => {
  ({ privateKey } = await generateKeyPair('RS256', { modulusLength: 2048 }));
});

describe('token cookie size budget', () => {
  it('worst-case access token stays under the warn size', async () => {
    expect((await sign(accessClaims())).length + COOKIE_NAME_BYTES).toBeLessThan(TOKEN_COOKIE_WARN_BYTES);
  });

  it('worst-case ID token stays under the warn size', async () => {
    expect((await sign(idClaims())).length + COOKIE_NAME_BYTES).toBeLessThan(TOKEN_COOKIE_WARN_BYTES);
  });

  it('access + ID tokens together stay under 3,500 bytes (the refresh token and other cookies share the Cookie header)', async () => {
    const total = (await sign(accessClaims())).length + (await sign(idClaims())).length;
    expect(total).toBeLessThan(3500);
  });
});
