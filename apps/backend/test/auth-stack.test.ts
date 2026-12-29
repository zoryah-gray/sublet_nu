import { readdirSync } from 'fs';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AuthStack, type DeployEnvironment } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';

/**
 * Synthesizes the Auth stack with its database dependencies.
 * Input: `environment` (DeployEnvironment)
 * Returns: `Template`: the Auth template
 */
function synthAuth(environment: DeployEnvironment): Template {
  const app = testApp();
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  const authStack = new AuthStack(app, 'Auth', { env: TEST_ENV, environment, vpc: data.vpc, dbInstance: data.dbInstance });
  return Template.fromStack(authStack);
}

const template = synthAuth('dev');
const prodTemplate = synthAuth('prod');
const REFRESH_MINUTES_5_DAYS = 5 * 24 * 60;
const REFRESH_MINUTES_30_DAYS = 30 * 24 * 60;

describe('Cognito app clients', () => {
  it('dev has the web client and the API test client; prod has only the web client', () => {
    expect(Object.keys(template.findResources('AWS::Cognito::UserPoolClient'))).toHaveLength(2);
    expect(Object.keys(prodTemplate.findResources('AWS::Cognito::UserPoolClient'))).toHaveLength(1);
    expect(template.findOutputs('ApiTestClientId')).not.toEqual({});
    expect(prodTemplate.findOutputs('ApiTestClientId')).toEqual({});
  });

  it('only the test client has a 30-day refresh token; the web client keeps 5 days', () => {
    const byName = (name: string) => Object.values(template.findResources('AWS::Cognito::UserPoolClient')).find((client) => client.Properties.ClientName === name);
    expect(byName('subletnu-client-dev')?.Properties.RefreshTokenValidity).toBe(REFRESH_MINUTES_5_DAYS);
    expect(byName('subletnu-api-test-dev')?.Properties.RefreshTokenValidity).toBe(REFRESH_MINUTES_30_DAYS);
  });

  it('every client is Google-only, public, refresh-only and revocable', () => {
    for (const client of Object.values(template.findResources('AWS::Cognito::UserPoolClient'))) {
      expect(client.Properties.SupportedIdentityProviders).toEqual(['Google']);
      expect(client.Properties.GenerateSecret).toBe(false);
      expect(client.Properties.ExplicitAuthFlows).toEqual(['ALLOW_REFRESH_TOKEN_AUTH']);
      expect(client.Properties.EnableTokenRevocation).toBe(true);
      expect(client.Properties.AllowedOAuthFlows).toEqual(['code']);
    }
  });
});

describe('Cognito attribute permissions', () => {
  it('every app client has an explicit write list that does not include email', () => {
    for (const t of [template, prodTemplate]) {
      const clients = Object.values(t.findResources('AWS::Cognito::UserPoolClient'));
      expect(clients.length).toBeGreaterThan(0);
      for (const client of clients) {
        const writable = client.Properties.WriteAttributes;
        expect(Array.isArray(writable)).toBe(true);
        expect(writable).not.toContain('email');
      }
    }
  });

  it('the user pool keeps email mutable, because Google sign-in rewrites it on each login', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      Schema: Match.arrayWith([Match.objectLike({ Name: 'email', Mutable: true })]),
    });
  });
});

describe('utils layer', () => {
  it('holds only python/, so /opt/python resolves and no other helper ships', () => {
    const app = testApp();
    const data = new DataStack(app, 'Data', { env: TEST_ENV });
    new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
    const assembly = app.synth();
    const [layer] = Object.values(Template.fromJSON(assembly.getStackByName('Auth').template).findResources('AWS::Lambda::LayerVersion'));
    const asset = path.join(assembly.directory, `asset.${layer.Properties.Content.S3Key.replace('.zip', '')}`);
    expect(readdirSync(asset)).toEqual(['python']);
    expect(readdirSync(path.join(asset, 'python')).sort()).toEqual(['rds-global-bundle.pem', 'utils.py']);
  });
});
