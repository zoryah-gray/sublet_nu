// Every API handler checks the token first and gets its DB connection only from getPool(). A handler that forgets
// requireAccessToken loses the sub and email validation (the Gateway scope check still rejects ID tokens); one that
// opens its own Pool breaks the max: 1 x reserved-concurrency connection budget (db/pool.ts).

import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { Template } from 'aws-cdk-lib/assertions';
import { API_ROUTE_GROUPS } from '../lib/api-routes';
import { ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';

const BACKEND = path.join(__dirname, '..');
const FUNCTIONS = path.join(BACKEND, 'functions');
// Shared helpers, not handlers.
const SHARED_DIR = path.join(FUNCTIONS, 'helpers');
const HANDLER_START = /export async function handler\([^)]*\)[^{]*\{\s*startRequestLog\(event, context\);\s*try\s*\{\s*const claims = requireAccessToken\(event\);/;
const LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'critical']);
const MESSAGE_CONSTANT = /^[A-Z][A-Z0-9_]*$/;
// A caught error, or an error field that can hold a row or an email, interpolated into a message.
const UNSAFE_INTERPOLATION = /^(e|err|error)$|\.(message|detail|stack|cause)\b/;

/**
 * Every .ts file under a directory.
 * Input: `root` (string)
 * Returns: `string[]`: absolute paths
 */
function tsFiles(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : tsFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

/**
 * Log calls that could print data unreduced: any console call, and a logger call whose first argument is not a string literal, ALL_CAPS constant, or template literal that interpolates no error or error text.
 * Input: `source` (string)
 * Returns: `string[]`: the offending calls' text
 */
function unsafeLogCalls(source: string): string[] {
  const offenders: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.expression.getText() === 'console') offenders.push(node.parent.getText());
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.getText() === 'logger' && LOG_METHODS.has(node.expression.name.text)) {
      const first = node.arguments[0];
      const safe = first !== undefined && (ts.isStringLiteralLike(first) || (ts.isTemplateExpression(first) && !first.templateSpans.some((span) => UNSAFE_INTERPOLATION.test(span.expression.getText()))) || (ts.isIdentifier(first) && MESSAGE_CONSTANT.test(first.text)));
      if (!safe) offenders.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true));
  return offenders;
}

const handlers = tsFiles(FUNCTIONS).filter((file) => !file.startsWith(SHARED_DIR) && /export async function handler\b/.test(fs.readFileSync(file, 'utf8')));

describe('API handler conventions', () => {
  it('finds at least one handler (the scan itself works)', () => {
    expect(handlers.map((file) => path.relative(BACKEND, file))).toContain(path.join('functions', 'users', 'get-users-me.ts'));
  });

  it.each(handlers.map((file) => [path.relative(BACKEND, file), file]))('%s starts the request log, calls requireAccessToken(event) first and uses getPool() with the retry', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    expect(source).toMatch(HANDLER_START);
    expect(source).toContain('getPool()');
    expect(source).toContain('withConnectionRetry(');
    expect(source).not.toMatch(/new Pool\(/);
    expect(source).toMatch(/finally \{\s*endRequestLog\(\);/);
  });

  it('no Lambda source except db/pool.ts constructs a Pool', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .filter((file) => file !== path.join(BACKEND, 'db', 'pool.ts'))
      .filter((file) => /new Pool\(/.test(fs.readFileSync(file, 'utf8')));
    expect(offenders.map((file) => path.relative(BACKEND, file))).toEqual([]);
  });

  it('the log check rejects what it should and accepts what it should', () => {
    for (const bad of ['console.log(1)', 'logger.error(err)', 'logger.info({ a: 1 })', 'logger.warn(message)', "logger.error('a' + b)", 'logger.error(`x ${err}`)', 'logger.error(`x ${err.message}`)']) {
      expect(unsafeLogCalls(bad)).toHaveLength(1);
    }
    expect(unsafeLogCalls("logger.info('a'); logger.warn(`b ${c} ${err.name}`); logger.error(FIXED_MESSAGE, err);")).toEqual([]);
  });

  it('no TypeScript Lambda code calls console or logs a non-literal message', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .flatMap((file) => unsafeLogCalls(fs.readFileSync(file, 'utf8')).map((call) => `${path.relative(BACKEND, file)}: ${call}`));
    expect(offenders).toEqual([]);
  });

  it('every Lambda in ApiStack is a route-table entry, and every entry is a scanned handler', () => {
    const entries = API_ROUTE_GROUPS.map((group) => path.join(BACKEND, group.entry));
    for (const entry of entries) expect(handlers).toContain(entry);

    const app = testApp();
    const data = new DataStack(app, 'Data', { env: TEST_ENV });
    const auth = new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
    const api = new ApiStack(app, 'Api', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance, userPool: auth.userPool, audienceClientIds: auth.audienceClientIds });
    const functions = Object.values(Template.fromStack(api).findResources('AWS::Lambda::Function'));
    expect(functions).toHaveLength(entries.length);
  });
});
