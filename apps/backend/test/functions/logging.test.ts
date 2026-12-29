// Lambda's JSON log format writes whatever console receives, so nothing scrubs a line after the fact (ADR 14). The first
// half checks the shape of every log call in the source; the second checks what the real code prints.

import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { DatabaseError } from 'pg';
import { getPool } from '../../db/pool';
import { handler } from '../../functions/users/get-users-me';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../lib/runtime-constants';
import { BACKEND, captureLogs, FUNCTIONS, lambdaContext, tsFiles } from '../lambda-test-helpers';

jest.mock('../../db/pool', () => ({ getPool: jest.fn() }));

const LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'log']);
const MESSAGE_CONSTANT = /^[A-Z][A-Z0-9_]*$/;
// Fields of an error that can hold a row, an email or a host.
const UNSAFE_FIELDS = new Set(['message', 'detail', 'stack', 'cause']);
const USUAL_ERROR_NAMES = ['e', 'err', 'error'];
// Error fields that name a thing in the code or schema and never hold row data.
const SAFE_ERROR_FIELDS = new Set(['name', 'code', 'constraint']);
const EMAIL = 'ada.marker@example.invalid';
const TOKEN = 'token-marker-123';
const CLAIMS = { sub: '11111111-2222-3333-4444-555555555555', email: EMAIL, name: 'Ada Gray' };

/**
 * The names a file binds to a caught error: the usual ones, `catch` variables, and `.catch` or `.on('error')` callback parameters.
 * Input: `file` (ts.SourceFile)
 * Returns: `Set<string>`
 */
function errorNames(file: ts.SourceFile): Set<string> {
  const names = new Set(USUAL_ERROR_NAMES);
  const bind = (binding: ts.BindingName): void => {
    if (ts.isIdentifier(binding)) names.add(binding.text);
    else binding.elements.forEach((element) => ts.isBindingElement(element) && bind(element.name));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration) bind(node.variableDeclaration.name);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [first, second] = node.arguments;
      const callback = method === 'catch' ? first : method === 'on' && first && ts.isStringLiteralLike(first) && first.text === 'error' ? second : undefined;
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters[0]) bind(callback.parameters[0].name);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

/**
 * Whether an identifier only reads something harmless from an error: a SAFE_ERROR_FIELDS field, its type or class.
 * Input: `node` (ts.Identifier)
 * Returns: `boolean`
 */
function isHarmlessUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node || SAFE_ERROR_FIELDS.has(parent.name.text);
  if (ts.isPropertyAssignment(parent)) return parent.name === node;
  if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && parent.left === node;
  return ts.isTypeOfExpression(parent);
}

/**
 * Whether anything inside a log argument could carry error text: a spread, an error field, or an error used whole.
 * Input: `node` (ts.Node), `errors` (Set<string>)
 * Returns: `boolean`
 */
function holdsErrorData(node: ts.Node, errors: Set<string>): boolean {
  if (ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) return true;
  if (ts.isPropertyAccessExpression(node) && UNSAFE_FIELDS.has(node.name.text)) return true;
  if (ts.isIdentifier(node) && errors.has(node.text) && !isHarmlessUse(node)) return true;
  return ts.forEachChild(node, (child) => holdsErrorData(child, errors) || undefined) ?? false;
}

/**
 * Whether a message is fixed in the source: a string, an ALL_CAPS constant or a template.
 * Input: `node` (ts.Expression)
 * Returns: `boolean`
 */
function isFixedText(node: ts.Expression): boolean {
  return ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || (ts.isIdentifier(node) && MESSAGE_CONSTANT.test(node.text));
}

/**
 * Whether a log argument has an allowed shape: fixed text, or an object with a fixed `message`.
 * Input: `node` (ts.Expression)
 * Returns: `boolean`
 */
function hasAllowedShape(node: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(node)) return isFixedText(node);
  return node.properties.some((property) => ts.isPropertyAssignment(property) && property.name.getText() === 'message' && isFixedText(property.initializer));
}

/**
 * Uses of console that could print data: anything but a direct console method call with one safe argument.
 * Input: `source` (string)
 * Returns: `string[]`: the offending code
 */
function unsafeLogCalls(source: string): string[] {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const errors = errorNames(file);
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'console') {
      const access = node.parent;
      const call = access.parent;
      if (!(ts.isPropertyAccessExpression(access) && LOG_METHODS.has(access.name.text) && ts.isCallExpression(call) && call.expression === access)) {
        offenders.push(access.getText());
      } else {
        const [first] = call.arguments;
        if (call.arguments.length !== 1 || !hasAllowedShape(first) || holdsErrorData(first, errors)) offenders.push(call.getText());
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return offenders;
}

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

describe('log call rules', () => {
  it.each([
    ['one argument only', "console.info('a')", "console.info('a', id)"],
    ['a fixed message', 'console.warn(FIXED_MESSAGE)', 'console.warn(message)'],
    ['no concatenated message', 'console.info(`a ${id}`)', "console.info('a' + id)"],
    ['no caught error', 'console.error(`x ${err instanceof Error ? err.name : typeof err}`)', 'console.error(`x ${err}`)'],
    ['no caught error under another name', 'try {} catch (failure) { console.error(`x ${failure.code}`) }', 'try {} catch (failure) { console.error(`x ${failure}`) }'],
    ['no error from a callback', "pool.on('error', (boom) => console.warn(`x ${boom.name}`))", "pool.on('error', (boom) => console.warn(`x ${boom}`))"],
    ['only safe fields of an error', 'console.error(`x ${err.constraint}`)', 'console.error(`x ${err.where}`)'],
    ['no .message', 'console.error(`x ${err.name}`)', 'console.error(`x ${result.message}`)'],
    ['no .detail', "console.error({ message: 'a', code: err.code })", "console.error({ message: 'a', why: result.detail })"],
    ['no .stack', "console.error({ message: 'a', type: err.name })", "console.error({ message: 'a', at: result.stack })"],
    ['no .cause', "console.error({ message: 'a', id })", "console.error({ message: 'a', from: result.cause })"],
    ['an object needs a fixed message', "console.info({ message: 'Sublet fetched', subletId })", 'console.info({ subletId })'],
    ['an object holds no error', "console.info({ message: 'a', error: code })", "console.info({ message: 'a', err })"],
    ['an object holds no nested error', "console.info({ message: 'a', in: { code: err.code } })", "console.info({ message: 'a', in: [err] })"],
    ['an object holds no spread', "console.info({ message: 'a', id: claims.sub })", "console.info({ message: 'a', ...claims })"],
    ['console is not aliased or indexed', "console.debug('a')", 'const write = console.log'],
    ['console is not indexed', "console.log('a')", "console['log'](value)"],
  ])('%s', (_rule, allowed, rejected) => {
    expect(unsafeLogCalls(allowed)).toEqual([]);
    expect(unsafeLogCalls(rejected)).toHaveLength(1);
  });

  it('no TypeScript Lambda code breaks them', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .flatMap((file) => unsafeLogCalls(fs.readFileSync(file, 'utf8')).map((call) => `${path.relative(BACKEND, file)}: ${call}`));
    expect(offenders).toEqual([]);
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
