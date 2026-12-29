// What the shared logger actually writes: capture works, errors are reduced, request keys do not leak, and the two
// alarm strings reach the line.

import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { runInNewContext } from 'vm';
import { DatabaseError } from 'pg';
import { getPool } from '../../db/pool';
import { logger } from '../../functions/helpers/typescript/logger';
import { resolveSession, type Queryable } from '../../functions/helpers/typescript/resolve-session';
import { handler } from '../../functions/users/get-users-me';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../lib/runtime-constants';
import { captureLogs, lambdaContext } from '../lambda-test-helpers';

jest.mock('../../db/pool', () => ({ getPool: jest.fn() }));

const EMAIL = 'ada.marker@example.invalid';
const CLAIMS = { sub: '11111111-2222-3333-4444-555555555555', email: EMAIL, name: 'Ada Gray' };
let lines: string[] = [];

/**
 * A Postgres-style error carrying the email everywhere Postgres or a driver could put it.
 * Input: `code` (string), `constraint` (string, optional)
 * Returns: `DatabaseError`
 */
function postgresError(code: string, constraint?: string): DatabaseError {
  const error = new DatabaseError(`duplicate key for ${EMAIL}`, 0, 'error');
  Object.assign(error, { code, constraint, detail: `Key (email)=(${EMAIL}) already exists.`, cause: new Error(`cause ${EMAIL}`) });
  return error;
}

/**
 * Calls the handler with a database that fails, so it logs one line.
 * Input: `requestId` (string)
 * Returns: `Promise<void>`
 */
async function failingRequest(requestId: string): Promise<void> {
  (getPool as jest.Mock).mockImplementation(() => {
    throw new TypeError(`secret ${EMAIL}`);
  });
  const event = { requestContext: { requestId, authorizer: { jwt: { claims: { ...CLAIMS, token_use: 'access' } } } } };
  await handler(event as unknown as APIGatewayProxyEventV2WithJWTAuthorizer, lambdaContext({ awsRequestId: `lambda-${requestId}`, functionName: 'UsersFn' }));
}

/**
 * A database whose every query fails with the same error.
 * Input: `error` (Error)
 * Returns: `Queryable`
 */
function failingDb(error: Error): Queryable {
  return { query: (() => Promise.reject(error)) as unknown as Queryable['query'] };
}

beforeEach(() => {
  lines = captureLogs();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('shared logger', () => {
  it('writes where the test capture can see it', () => {
    logger.info('capture-marker');
    expect(lines.join('\n')).toContain('capture-marker');
  });

  it.each([
    ['an extra argument', () => logger.error('failed', postgresError('23505'))],
    ['a named field', () => logger.error('failed', { failure: postgresError('23505') })],
    ['a nested field', () => logger.warn('failed', { context: { failure: postgresError('23505') } })],
  ])('prints only name and code for an Error logged as %s', (_label, log) => {
    log();
    const output = lines.join('\n');
    expect(output).toContain('"code": "23505"');
    expect(output).not.toContain(EMAIL);
    expect(output).not.toContain('detail');
    expect(output).not.toContain('stack');
  });

  it('reduces an Error from another realm, which fails instanceof', () => {
    const foreign: unknown = runInNewContext(`Object.assign(new TypeError('${EMAIL}'), { code: 'E1' })`);
    expect(foreign).not.toBeInstanceOf(Error);
    logger.error('failed', { failure: foreign });
    expect(lines.join('\n')).toContain('"code": "E1"');
    expect(lines.join('\n')).not.toContain(EMAIL);
  });

  it('gives each request its own request id and Lambda context, and keeps nothing for the next', async () => {
    await failingRequest('request-one');
    logger.appendKeys({ leftover: 'from-request-one' });
    await failingRequest('request-two');
    lines.length = 0;
    await failingRequest('request-three');
    logger.info('between requests');
    const [during, after] = lines.map((line) => JSON.parse(line));
    expect(during).toMatchObject({ api_request_id: 'request-three', function_request_id: 'lambda-request-three', function_name: 'UsersFn' });
    expect(JSON.stringify(during)).not.toMatch(/request-one|request-two|leftover/);
    expect(after).not.toHaveProperty('api_request_id');
    expect(after).not.toHaveProperty('leftover');
  });

  it('keeps the email out of the line for an unhandled error', async () => {
    await failingRequest('request-private');
    expect(lines.join('\n')).toContain('Unhandled error: TypeError');
    expect(lines.join('\n')).not.toContain(EMAIL);
  });

  it.each([
    [EMAIL_CONFLICT_LOG, postgresError('23505', 'users_email_key')],
    [PROVISIONING_DB_ERROR_LOG, postgresError('42501')],
  ])('writes the alarm text "%s" without the email', async (text, error) => {
    await expect(resolveSession(failingDb(error), CLAIMS)).rejects.toThrow();
    expect(lines.join('\n')).toContain(text);
    expect(lines.join('\n')).not.toContain(EMAIL);
  });
});
