import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { API_ROUTE_GROUPS, createApiFunction } from './api-routes';
import { USERS_FN_RESERVED_CONCURRENCY } from './runtime-constants';

export interface ApiStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
  userPool: cognito.IUserPool;
  // AuthStack.audienceClientIds: every app client of the pool whose tokens the API accepts.
  audienceClientIds: string[];
}

// Gateway must return 429s before Lambda's reserved-concurrency limit does, because a throttled Lambda surfaces through
// HTTP API as a 5xx. So the burst equals the reservation, and the steady rate assumes a typical cold request holds an
// environment ~1 s (VPC, TLS, IAM token): reservation / 1 s. That is typical, not a bound: a slow connect can hold one up
// to 13 s (8 s connect timeout + 5 s statement), and sustained load like that surfaces as Lambda throttling, not a 429.
// Derived, so raising the reservation raises both.
// Per-route limits are due when a second route group is added: one stage limit lets any route take the whole burst.
const COLD_REQUEST_SECONDS = 1;
const STAGE_THROTTLE_BURST_LIMIT = USERS_FN_RESERVED_CONCURRENCY;
const STAGE_THROTTLE_RATE_LIMIT = USERS_FN_RESERVED_CONCURRENCY / COLD_REQUEST_SECONDS;
// Cognito access tokens carry the scopes the client requested; ID tokens carry none. Every route requires this one, and
// WebClient requests it (auth-stack.ts), so a route added later inherits the check.
export const REQUIRED_ACCESS_SCOPE = 'openid';

/** The HTTP API in front of the TypeScript data Lambdas: one JWT authorizer on the whole API, a throttled default stage, and the routes in lib/api-routes.ts. Separate from AuthStack so API changes never touch the deletion-protected pool. */
export class ApiStack extends cdk.Stack {
  readonly httpApi: apigwv2.HttpApi;
  // By route group id. MonitoringStack puts the account-conflict metric filter on each.
  readonly logGroups: Readonly<Record<string, logs.ILogGroup>>;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { vpc, dbInstance, userPool, audienceClientIds } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    // Native JWT authorizer (no Lambda of ours), attached as the default so a later route is protected unless it opts out.
    // Its audience check accepts an ID token (aud) as well as an access token (client_id); the default scope below is what
    // rejects the ID token, which carries no scope claim. require-access-token.ts repeats the token_use check in the Lambda.
    const authorizer = new HttpJwtAuthorizer('CognitoJwt', `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      jwtAudience: audienceClientIds,
    });

    // No CORS: only Vercel's server calls this, never the browser.
    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      defaultAuthorizer: authorizer,
      defaultAuthorizationScopes: [REQUIRED_ACCESS_SCOPE],
      createDefaultStage: false,
    });

    new apigwv2.HttpStage(this, 'DefaultStage', {
      httpApi: this.httpApi,
      autoDeploy: true,
      throttle: { rateLimit: STAGE_THROTTLE_RATE_LIMIT, burstLimit: STAGE_THROTTLE_BURST_LIMIT },
    });

    const logGroups: Record<string, logs.ILogGroup> = {};
    for (const group of API_ROUTE_GROUPS) {
      const { fn, logGroup } = createApiFunction(this, group, { vpc, dbInstance });
      logGroups[group.id] = logGroup;
      const integration = new HttpLambdaIntegration(group.integrationId, fn);
      for (const route of group.routes) {
        this.httpApi.addRoutes({ path: route.path, methods: [route.method], integration });
      }
    }
    this.logGroups = logGroups;

    new cdk.CfnOutput(this, 'ApiUrl', { value: this.httpApi.apiEndpoint });
  }
}
