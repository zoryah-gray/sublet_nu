import { Match, Template } from 'aws-cdk-lib/assertions';
import { API_ROUTE_GROUPS, ApiStack, REQUIRED_ACCESS_SCOPE } from '../lib/api-stack';
import { DB_CONNECTIONS_ALARM } from '../lib/monitoring-stack';
import { CONNECT_TIMEOUT_MS, USERS_FN_RESERVED_CONCURRENCY } from '../lib/runtime-constants';
import { STATEMENT_TIMEOUT_MS } from '../functions/helpers/typescript/connection-retry';
import { AuthStack, type DeployEnvironment } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { TEST_ENV, testApp } from './cdk-test-app';

/**
 * Synthesizes Data, Auth and Api the way bin/backend.ts wires them (the dev test client joins the audience).
 * Input: `environment` (DeployEnvironment, optional, default 'dev')
 * Returns: `{ auth: Template, api: Template }`: the Auth and Api templates
 */
function synth(environment: DeployEnvironment = 'dev'): { auth: Template; api: Template } {
  const app = testApp();
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  const auth = new AuthStack(app, 'Auth', { env: TEST_ENV, environment, vpc: data.vpc, dbInstance: data.dbInstance });
  const api = new ApiStack(app, 'Api', {
    env: TEST_ENV,
    vpc: data.vpc,
    dbInstance: data.dbInstance,
    userPool: auth.userPool,
    audienceClientIds: auth.audienceClientIds,
  });
  return { auth: Template.fromStack(auth), api: Template.fromStack(api) };
}

describe('ApiStack audience', () => {
  it('accepts the web client and the test client in dev', () => {
    const [authorizer] = Object.values(synth('dev').api.findResources('AWS::ApiGatewayV2::Authorizer'));
    expect(authorizer.Properties.JwtConfiguration.Audience).toHaveLength(2);
  });

  it('accepts only the web client in prod', () => {
    const [authorizer] = Object.values(synth('prod').api.findResources('AWS::ApiGatewayV2::Authorizer'));
    expect(authorizer.Properties.JwtConfiguration.Audience).toHaveLength(1);
  });
});

describe('ApiStack', () => {
  const { auth, api } = synth();

  it('has one JWT authorizer, and every route uses it (set at the API level, not per route)', () => {
    api.resourceCountIs('AWS::ApiGatewayV2::Authorizer', 1);
    api.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: Match.objectLike({ Issuer: Match.anyValue(), Audience: Match.anyValue() }),
    });
    const routes = Object.values(api.findResources('AWS::ApiGatewayV2::Route'));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.Properties.AuthorizationType).toBe('JWT');
      expect(route.Properties.AuthorizerId).toBeDefined();
    }
  });

  it('requires the openid scope on every route, which rejects ID tokens at the Gateway', () => {
    const routes = Object.values(api.findResources('AWS::ApiGatewayV2::Route'));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.Properties.AuthorizationScopes).toEqual([REQUIRED_ACCESS_SCOPE]);
    }
    expect(REQUIRED_ACCESS_SCOPE).toBe('openid');
  });

  it('every app client requests the scope the routes require, so its access tokens carry it', () => {
    const clients = Object.values(auth.findResources('AWS::Cognito::UserPoolClient'));
    expect(clients.length).toBeGreaterThan(0);
    for (const client of clients) {
      expect(client.Properties.AllowedOAuthScopes).toContain(REQUIRED_ACCESS_SCOPE);
    }
  });

  it('serves exactly the routes in the table', () => {
    const served = Object.values(api.findResources('AWS::ApiGatewayV2::Route')).map((route) => route.Properties.RouteKey);
    const expected = API_ROUTE_GROUPS.flatMap((group) => group.routes.map((route) => `${route.method} ${route.path}`));
    expect(served.sort()).toEqual(expected.sort());
  });

  // A group has one handler and nothing dispatches on the route, so a second route would run the first one's code.
  it('gives each group one route until in-Lambda routing exists', () => {
    for (const group of API_ROUTE_GROUPS) expect(group.routes).toHaveLength(1);
  });

  it('has no duplicate group id, integration id or route in the table', () => {
    for (const values of [
      API_ROUTE_GROUPS.map((group) => group.id),
      API_ROUTE_GROUPS.map((group) => group.integrationId),
      API_ROUTE_GROUPS.flatMap((group) => group.routes.map((route) => `${route.method} ${route.path}`)),
    ]) {
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it('reserves less concurrency across all route groups than the DB connections alarm', () => {
    const reserved = Object.values(api.findResources('AWS::Lambda::Function')).map((fn) => fn.Properties.ReservedConcurrentExecutions);
    expect(reserved).toEqual(API_ROUTE_GROUPS.map((group) => group.reservedConcurrency));
    expect(reserved.reduce((sum, value) => sum + value, 0)).toBeLessThan(DB_CONNECTIONS_ALARM);
  });

  it('writes every API Lambda log as JSON at INFO, with only the database settings', () => {
    const functions = Object.values(api.findResources('AWS::Lambda::Function'));
    expect(functions).toHaveLength(API_ROUTE_GROUPS.length);
    for (const fn of functions) {
      expect(fn.Properties.LoggingConfig).toMatchObject({ LogFormat: 'JSON', ApplicationLogLevel: 'INFO' });
      expect(Object.keys(fn.Properties.Environment.Variables).sort()).toEqual(['DB_HOST', 'DB_NAME', 'DB_PORT', 'DB_USER']);
    }
  });

  it('serves only GET /users/me', () => {
    const keys = Object.values(api.findResources('AWS::ApiGatewayV2::Route')).map((r) => r.Properties.RouteKey);
    expect(keys).toEqual(['GET /users/me']);
  });

  it('throttles the default stage at or below what UsersFn\'s reservation can run', () => {
    api.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 10 },
    });
    const [stage] = Object.values(api.findResources('AWS::ApiGatewayV2::Stage'));
    expect(stage.Properties.DefaultRouteSettings.ThrottlingBurstLimit).toBeLessThanOrEqual(USERS_FN_RESERVED_CONCURRENCY);
  });

  it('reserves 10 concurrent executions for UsersFn (one DB connection each)', () => {
    api.hasResourceProperties('AWS::Lambda::Function', { ReservedConcurrentExecutions: 10, Runtime: 'nodejs26.x', Timeout: 15 });
  });

  it('gives UsersFn a Lambda timeout longer than one worst-case attempt (connect timeout + statement timeout)', () => {
    const [usersFn] = Object.values(api.findResources('AWS::Lambda::Function', { Properties: { ReservedConcurrentExecutions: USERS_FN_RESERVED_CONCURRENCY } }));
    expect(CONNECT_TIMEOUT_MS + STATEMENT_TIMEOUT_MS).toBeLessThan(usersFn.Properties.Timeout * 1000);
  });

  it('grants exactly one rds-db:connect statement, scoped to app_user on this instance', () => {
    const statements = Object.values(api.findResources('AWS::IAM::Policy')).flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements).toHaveLength(1);
    expect(statements[0].Action).toBe('rds-db:connect');
    expect(JSON.stringify(statements[0].Resource)).toMatch(/dbuser:.*\/app_user"/);
  });

  it('puts UsersFn in the isolated subnets with egress only to the database', () => {
    api.resourceCountIs('AWS::EC2::SecurityGroupEgress', 1);
    api.hasResourceProperties('AWS::EC2::SecurityGroupEgress', { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432 });
    api.resourceCountIs('AWS::EC2::NatGateway', 0);
  });

  it('keeps a 7-day log group and no function URL', () => {
    api.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
    api.resourceCountIs('AWS::Lambda::Url', 0);
  });

  it('runs Pre Token Generation V2_0 (access-token claims) on the Essentials plan, outside the VPC', () => {
    auth.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolTier: 'ESSENTIALS',
      LambdaConfig: Match.objectLike({ PreTokenGenerationConfig: Match.objectLike({ LambdaVersion: 'V2_0' }) }),
    });
    auth.hasResourceProperties('AWS::Lambda::Function', { Handler: 'pre_token_generation.lambda_handler', VpcConfig: Match.absent() });
  });
});
