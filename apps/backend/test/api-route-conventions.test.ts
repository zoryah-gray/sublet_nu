// What every API route must hold to: its DB connection comes only from getPool() (a second Pool breaks the max: 1 x
// reserved-concurrency connection budget, db/pool.ts), and the route table and the API Lambdas match each other.

import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { API_ROUTE_GROUPS, ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';
import { apiLambdaFiles, BACKEND, FUNCTIONS, tsFiles } from './lambda-test-helpers';

const lambdas = apiLambdaFiles();

describe('API route conventions', () => {
  it('finds at least one API Lambda (the scan itself works)', () => {
    expect(lambdas.map((file) => path.relative(BACKEND, file))).toContain(path.join('functions', 'users', 'get-users-me.ts'));
  });

  it.each(lambdas.map((file) => [path.relative(BACKEND, file), file]))('%s uses getPool() with the retry', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8');
    expect(source).toContain('getPool()');
    expect(source).toContain('withConnectionRetry(');
  });

  it('no Lambda source except db/pool.ts constructs a Pool', () => {
    const offenders = [...tsFiles(FUNCTIONS), ...tsFiles(path.join(BACKEND, 'db'))]
      .filter((file) => file !== path.join(BACKEND, 'db', 'pool.ts'))
      .filter((file) => /new Pool\(/.test(fs.readFileSync(file, 'utf8')));
    expect(offenders.map((file) => path.relative(BACKEND, file))).toEqual([]);
  });

  it('every Lambda in ApiStack is a route-table entry, and every entry is a scanned API Lambda', () => {
    const entries = API_ROUTE_GROUPS.map((group) => path.join(BACKEND, group.entry));
    for (const entry of entries) expect(lambdas).toContain(entry);

    const app = testApp();
    const data = new DataStack(app, 'Data', { env: TEST_ENV });
    const auth = new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
    const api = new ApiStack(app, 'Api', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance, userPool: auth.userPool, audienceClientIds: auth.audienceClientIds });
    const functions = Object.values(Template.fromStack(api).findResources('AWS::Lambda::Function'));
    expect(functions).toHaveLength(entries.length);
  });
});
