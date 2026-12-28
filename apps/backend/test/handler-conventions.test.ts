// Every API handler checks the token first and gets its DB connection only from getPool(). A handler that forgets
// requireAccessToken loses the sub and email validation (the Gateway scope check still rejects ID tokens); one that
// opens its own Pool breaks the max: 1 x reserved-concurrency connection budget (db/pool.ts).

import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';

const BACKEND = path.join(__dirname, '..');
const FUNCTIONS = path.join(BACKEND, 'functions');
// Shared helpers, not handlers.
const SHARED_DIR = path.join(FUNCTIONS, 'helpers');
const HANDLER_START = /export async function handler\([^)]*\)[^{]*\{\s*try\s*\{\s*const claims = requireAccessToken\(event\);/;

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

const handlers = tsFiles(FUNCTIONS).filter((file) => !file.startsWith(SHARED_DIR) && /export async function handler\b/.test(fs.readFileSync(file, 'utf8')));

describe('API handler conventions', () => {
  it('finds at least one handler (the scan itself works)', () => {
    expect(handlers.map((file) => path.relative(BACKEND, file))).toContain(path.join('functions', 'users', 'get-users-me.ts'));
  });

  it.each(handlers.map((file) => [path.relative(BACKEND, file), file]))('%s calls requireAccessToken(event) first and uses getPool() with the retry', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    expect(source).toMatch(HANDLER_START);
    expect(source).toContain('getPool()');
    expect(source).toContain('withConnectionRetry(');
    expect(source).not.toMatch(/new Pool\(/);
  });

  it('no Lambda source except db/pool.ts constructs a Pool', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .filter((file) => file !== path.join(BACKEND, 'db', 'pool.ts'))
      .filter((file) => /new Pool\(/.test(fs.readFileSync(file, 'utf8')));
    expect(offenders.map((file) => path.relative(BACKEND, file))).toEqual([]);
  });

  it('every Lambda in ApiStack is one of the scanned handlers', () => {
    const stackSource = fs.readFileSync(path.join(BACKEND, 'lib', 'api-stack.ts'), 'utf8');
    const entries = [...stackSource.matchAll(/entry: path\.join\(__dirname, '([^']+)'\)/g)].map((m) => path.resolve(BACKEND, 'lib', m[1]));
    for (const entry of entries) expect(handlers).toContain(entry);

    const app = testApp();
    const data = new DataStack(app, 'Data', { env: TEST_ENV });
    const auth = new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
    const api = new ApiStack(app, 'Api', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance, userPool: auth.userPool, audienceClientIds: auth.audienceClientIds });
    const functions = Object.values(Template.fromStack(api).findResources('AWS::Lambda::Function'));
    expect(functions).toHaveLength(entries.length);
  });
});
