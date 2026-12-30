// Lambda's JSON log format writes whatever console receives, so nothing scrubs a line after the fact (ADR 14). The first
// half checks that every log call goes through log(); the second checks what the real code prints.

import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { DatabaseError } from 'pg';
import { getPool } from '../../db/pool';
import { log } from '../../functions/helpers/typescript/log';
import { handler } from '../../functions/users/get-users-me';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../lib/runtime-constants';
import { BACKEND, captureLogs, FUNCTIONS, lambdaContext, tsFiles } from '../lambda-test-helpers';

jest.mock('../../db/pool', () => ({ getPool: jest.fn() }));

// Writing to the output any other way would skip the allowed lists in log.ts.
const DIRECT_OUTPUT = /\bconsole\b|process\.std(out|err)/;
const LOG_FILE = path.join(FUNCTIONS, 'helpers', 'typescript', 'log.ts');
const EMAIL = 'ada.marker@example.invalid';
const TOKEN = 'token-marker-123';
const CLAIMS = { sub: '11111111-2222-3333-4444-555555555555', email: EMAIL, name: 'Ada Gray' };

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
 * Calls GET /users/me as an access-token caller.
 * Input: `claims` (Record<string, string>)
 * Returns: the response
 */
function request(claims: Record<string, string> = { ...CLAIMS, token_use: 'access' }) {
  const event = {
    routeKey: 'GET /users/me',
    headers: { authorization: `Bearer ${TOKEN}` },
    requestContext: { requestId: 'api-request-1', authorizer: { jwt: { claims } } },
  };
  return handler(event as unknown as APIGatewayProxyEventV2WithJWTAuthorizer, lambdaContext());
}

/**
 * Makes every query fail with the same error.
 * Input: `error` (Error)
 * Returns: `void`
 */
function failQueries(error: Error): void {
  (getPool as jest.Mock).mockReturnValue({ query: () => Promise.reject(error) });
}

/**
 * A user with no row yet whose ensure_user call fails: the lookup finds nothing, everything after it rejects.
 * Input: `error` (Error)
 * Returns: `void`
 */
function failProvisioning(error: Error): void {
  const query = (sql: string) => (sql.includes('cognito_sub = $1') ? Promise.resolve({ rows: [] }) : Promise.reject(error));
  (getPool as jest.Mock).mockReturnValue({ query });
}

/**
 * The one line errorResponse wrote, parsed.
 * Input: `lines` (string[])
 * Returns: `Record<string, unknown>`
 */
function errorLine(lines: string[]): Record<string, unknown> {
  const found = lines.filter((line) => line.includes('"Request failed"'));
  expect(found).toHaveLength(1);
  return JSON.parse(found[0]);
}

/**
 * Never called: `npm run typecheck` fails here if log() ever accepts an unlisted message or field.
 * Returns: `void`
 */
export function typecheckOnly(): void {
  // @ts-expect-error: a message outside the list
  log('info', `Signed up ${CLAIMS.sub}`);
  // @ts-expect-error: a field outside the list
  log('info', 'Request failed', { email: EMAIL });
}

describe('log calls', () => {
  it('go through log(): no other TypeScript Lambda code writes to the output', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .filter((file) => file !== LOG_FILE && DIRECT_OUTPUT.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(BACKEND, file));
    expect(offenders).toEqual([]);
    expect(DIRECT_OUTPUT.test(fs.readFileSync(LOG_FILE, 'utf8'))).toBe(true);
  });
});

describe('log output', () => {
  let lines: string[] = [];

  beforeEach(() => {
    lines = captureLogs();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('is captured, including what an Error or an object holds, so a leak would be seen', () => {
    console.info('capture-marker');
    console.error(postgresError('23505'));
    console.warn({ message: 'nested', inside: { id: 'object-marker' } });
    expect(lines[0]).toBe('capture-marker');
    expect(lines[1]).toContain(`Key (email)=(${EMAIL})`);
    expect(lines[1]).toContain(`cause ${EMAIL}`);
    expect(lines[2]).toContain('object-marker');
  });

  it('holds only the listed fields, even when a wider object is passed', () => {
    const wider = { ...CLAIMS, status: 200 };
    log('info', 'Request failed', wider);
    expect(JSON.parse(lines[0])).toEqual({ message: 'Request failed', sub: CLAIMS.sub, status: 200 });
    expect(console.info).toHaveBeenCalledTimes(1);
  });

  it('removes an email put under an allowed field', () => {
    log('warn', 'Request failed', { sub: EMAIL });
    expect(JSON.parse(lines[0])).toEqual({ message: 'Request failed', sub: '[removed]' });
  });

  it.each([
    ['a database error', () => failQueries(postgresError('42501')), 500],
    ['an account conflict', () => failQueries(postgresError('23505', 'users_email_key')), 409],
    ['an unhandled error', () => (getPool as jest.Mock).mockImplementation(() => { throw postgresError('XX000'); }), 500],
  ])('keeps the email and token out for %s', async (_case, arrange, statusCode) => {
    arrange();
    await expect(request()).resolves.toMatchObject({ statusCode });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(EMAIL);
    expect(lines.join('\n')).not.toContain(TOKEN);
  });

  it('writes one line per error response with the API Gateway request id', async () => {
    (getPool as jest.Mock).mockImplementation(() => {
      throw new TypeError(`secret ${EMAIL}`);
    });
    await request();
    expect(errorLine(lines)).toEqual({ message: 'Request failed', status: 500, errorCode: 'internal_error', routeKey: 'GET /users/me', apiRequestId: 'api-request-1', errorType: 'TypeError' });
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('writes a 4xx as a warning, with no error type', async () => {
    await expect(request({})).resolves.toMatchObject({ statusCode: 401 });
    expect(errorLine(lines)).toEqual({ message: 'Request failed', status: 401, errorCode: 'unauthorized', routeKey: 'GET /users/me', apiRequestId: 'api-request-1' });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    [EMAIL_CONFLICT_LOG, postgresError('23505', 'users_email_key')],
    [PROVISIONING_DB_ERROR_LOG, postgresError('42501')],
  ])('writes the alarm text "%s" when ensure_user fails', async (text, error) => {
    failProvisioning(error);
    await request();
    expect(lines.join('\n')).toContain(text);
  });

  it('keeps the provisioning alarm text out of a failed read', async () => {
    failQueries(postgresError('57014'));
    await request();
    expect(lines.join('\n')).toContain('Session query failed');
    expect(lines.join('\n')).not.toContain(PROVISIONING_DB_ERROR_LOG);
  });
});
