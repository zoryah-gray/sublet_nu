import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { UsersTableCheckStack } from '../lib/users-table-check-stack';

const env = { account: '123456789012', region: 'us-east-2' };

/** Synthesizes the Auth and UsersTableCheck stacks. Bundling is skipped (no pip in tests). */
function synth(): { auth: Template; check: Template } {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const data = new DataStack(app, 'Data', { env });
  const props = { env, environment: 'dev' as const, vpc: data.vpc, dbInstance: data.dbInstance };
  // Both stacks exist before the first synth: CDK forbids adding constructs afterwards.
  const authStack = new AuthStack(app, 'Auth', props);
  const checkStack = new UsersTableCheckStack(app, 'Check', props);
  return { auth: Template.fromStack(authStack), check: Template.fromStack(checkStack) };
}

/** DB_CONNECT_TIMEOUT of the function with this handler. Input: template, handler. Output: value or undefined. */
function connectTimeout(template: Template, handler: string): string | undefined {
  const functions = Object.values(template.findResources('AWS::Lambda::Function', { Properties: { Handler: handler } }));
  expect(functions).toHaveLength(1);
  return functions[0].Properties.Environment.Variables.DB_CONNECT_TIMEOUT;
}

describe('DB_CONNECT_TIMEOUT per function', () => {
  const { auth, check } = synth();

  it('ProvisionUserFn gets 4 s, which fits inside its 5 s timeout (Cognito\'s limit)', () => {
    expect(connectTimeout(auth, 'post_confirmation.lambda_handler')).toBe('4');
    auth.hasResourceProperties('AWS::Lambda::Function', { Handler: 'post_confirmation.lambda_handler', Timeout: 5 });
  });

  it.each(['users_table_check.lambda_handler', 'users_table_reset.lambda_handler'])('%s gets 10 s inside its 15 s timeout', (handler) => {
    expect(connectTimeout(check, handler)).toBe('10');
    check.hasResourceProperties('AWS::Lambda::Function', { Handler: handler, Timeout: 15 });
  });

  it('the domain gate (no database) sets none', () => {
    auth.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'pre_sign_up.lambda_handler',
      Environment: { Variables: Match.not(Match.objectLike({ DB_CONNECT_TIMEOUT: Match.anyValue() })) },
    });
  });
});
