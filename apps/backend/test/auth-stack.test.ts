import { Match, Template } from 'aws-cdk-lib/assertions';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';

/**
 * Synthesizes the Auth stack with its database dependencies.
 * Returns: `Template`: the Auth template
 */
function synthAuth(): Template {
  const app = testApp();
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  const authStack = new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
  return Template.fromStack(authStack);
}

const template = synthAuth();

describe('Cognito attribute permissions', () => {
  it('the app client has an explicit write list that does not include email', () => {
    const clients = Object.values(template.findResources('AWS::Cognito::UserPoolClient'));
    expect(clients).toHaveLength(1);
    const writable = clients[0].Properties.WriteAttributes;
    expect(Array.isArray(writable)).toBe(true);
    expect(writable).not.toContain('email');
  });

  it('the user pool keeps email mutable, because Google sign-in rewrites it on each login', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      Schema: Match.arrayWith([Match.objectLike({ Name: 'email', Mutable: true })]),
    });
  });
});
