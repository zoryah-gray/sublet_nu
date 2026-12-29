import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { HttpError } from '../../functions/helpers/typescript/http-error';
import { requireAccessToken } from '../../functions/helpers/typescript/require-access-token';
import { apiLambdaFiles, BACKEND } from '../lambda-test-helpers';

const SUB = '8f2c1b9e-3d4a-4e5f-9a6b-7c8d9e0f1a2b';

/** An event as API Gateway delivers it after the authorizer passed: claim values are strings. */
function eventWith(claims: Record<string, string> | undefined): APIGatewayProxyEventV2WithJWTAuthorizer {
  return { requestContext: { authorizer: claims && { jwt: { claims, scopes: null } } } } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

/**
 * The claims of a valid access token, with overrides.
 * Input: `overrides` (Record<string, string | undefined>)
 * Returns: `Record<string, string>`
 */
function accessClaims(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const claims: Record<string, string | undefined> = {
    sub: SUB, token_use: 'access', client_id: 'a'.repeat(26), scope: 'openid profile email', email: 'ag2021@u.northwestern.edu', name: 'Ada Gray', ...overrides,
  };
  return Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined)) as Record<string, string>;
}

/** Runs the check and returns the HttpError code it threw, or 'passed'. */
function outcome(event: APIGatewayProxyEventV2WithJWTAuthorizer): string {
  try {
    requireAccessToken(event);
    return 'passed';
  } catch (err) {
    if (err instanceof HttpError) return err.code;
    throw err;
  }
}

describe('requireAccessToken', () => {
  it('returns the identity from an access token', () => {
    expect(requireAccessToken(eventWith(accessClaims()))).toEqual({ sub: SUB, email: 'ag2021@u.northwestern.edu', name: 'Ada Gray' });
  });

  it('returns the email trimmed, as it was checked', () => {
    expect(requireAccessToken(eventWith(accessClaims({ email: '  ag2021@u.northwestern.edu \n' }))).email).toBe('ag2021@u.northwestern.edu');
  });

  it('treats a missing name as null', () => {
    expect(requireAccessToken(eventWith(accessClaims({ name: undefined }))).name).toBeNull();
  });

  it('rejects an ID token (which Gateway would have let through) from inside the Lambda', () => {
    const idToken = accessClaims({ token_use: 'id', client_id: undefined, aud: 'a'.repeat(26) });
    expect(outcome(eventWith(idToken))).toBe('unauthorized');
  });

  it.each([
    ['no token_use', { token_use: undefined }],
    ['a missing email', { email: undefined }],
    ['an empty email', { email: '' }],
    ['a blank email', { email: '   ' }],
    ['an over-long email', { email: `${'a'.repeat(250)}@x.edu` }],
    ['a missing sub', { sub: undefined }],
    ['a non-UUID sub', { sub: "1' OR '1'='1" }],
  ])('rejects %s', (_label, overrides) => {
    expect(outcome(eventWith(accessClaims(overrides)))).toBe('unauthorized');
  });

  it('rejects an event with no authorizer context at all', () => {
    expect(outcome(eventWith(undefined))).toBe('unauthorized');
  });
});

// A Lambda that skips the check loses the sub and email validation; the Gateway scope check still rejects ID tokens.
describe('every API Lambda', () => {
  const starts = /export async function handler\([^)]*\)[^{]*\{\s*try\s*\{\s*const claims = requireAccessToken\(event\);/;

  it.each(apiLambdaFiles().map((file) => [path.relative(BACKEND, file), file]))('%s checks the token before anything else', (_name, file) => {
    expect(fs.readFileSync(file, 'utf8')).toMatch(starts);
  });
});
