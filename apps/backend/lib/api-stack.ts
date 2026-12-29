import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { DB_IAM_USER } from './auth-stack';
import { DB_NAME } from './data-stack';
import { functionLogGroup } from './lambda-helpers';
import { USERS_FN_RESERVED_CONCURRENCY } from './runtime-constants';

export interface ApiStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
  userPool: cognito.IUserPool;
  // AuthStack.audienceClientIds: every app client of the pool whose tokens the API accepts.
  audienceClientIds: string[];
}

// Amazon's public RDS root CAs; shared with the Python layer, copied into each bundle.
const CA_BUNDLE_PATH = 'apps/backend/functions/helpers/python/rds-global-bundle.pem';

interface ApiRoute {
  method: apigwv2.HttpMethod;
  path: string;
}

interface ApiRouteGroup {
  // Names the group's constructs: 'users' gives UsersFn and UsersFnLogs. Changing it replaces both.
  id: string;
  // Part of the logical ID of the group's integration and invoke permissions, so it is kept as data.
  integrationId: string;
  // Handler file, relative to apps/backend.
  entry: string;
  reservedConcurrency: number;
  // One until in-Lambda routing exists: every route here runs `entry` (test/api-stack.test.ts).
  routes: readonly ApiRoute[];
}

// A route holds only a method and a path, so no entry can opt out of the API-wide JWT authorizer or its required scope.
export const API_ROUTE_GROUPS: readonly ApiRouteGroup[] = [
  {
    id: 'users',
    integrationId: 'UsersMeIntegration',
    entry: 'functions/users/get-users-me.ts',
    reservedConcurrency: USERS_FN_RESERVED_CONCURRENCY,
    routes: [{ method: apigwv2.HttpMethod.GET, path: '/users/me' }],
  },
];

/**
 * One route group's Lambda in the isolated subnets, with its log group, database ingress and IAM database login. Constructs go directly into `scope` so their logical IDs depend only on the group.
 * Input: `scope` (Construct), `group` (ApiRouteGroup), `database` ({ vpc: ec2.IVpc; dbInstance: rds.DatabaseInstance })
 * Returns: `{ fn: NodejsFunction; logGroup: logs.LogGroup }`
 */
function createApiFunction(
  scope: Construct,
  group: ApiRouteGroup,
  database: { vpc: ec2.IVpc; dbInstance: rds.DatabaseInstance },
): { fn: NodejsFunction; logGroup: logs.LogGroup } {
  const { vpc, dbInstance } = database;
  const { region, account } = cdk.Stack.of(scope);
  const name = `${group.id[0].toUpperCase()}${group.id.slice(1)}Fn`;
  const logGroup = functionLogGroup(scope, `${name}Logs`);

  const fn = new NodejsFunction(scope, name, {
    entry: path.join(__dirname, '..', group.entry),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.X86_64,
    vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    allowAllOutbound: false,
    memorySize: 512,
    // Must exceed one worst-case attempt (8 s connect + 5 s statement = 13 s). A retry starts only if that much remains (connection-retry.ts), so a full connect timeout returns 503 instead of retrying.
    timeout: cdk.Duration.seconds(15),
    reservedConcurrentExecutions: group.reservedConcurrency,
    environment: {
      DB_HOST: dbInstance.dbInstanceEndpointAddress,
      DB_PORT: dbInstance.dbInstanceEndpointPort,
      DB_USER: DB_IAM_USER,
      DB_NAME: DB_NAME,
      POWERTOOLS_SERVICE_NAME: group.id,
      POWERTOOLS_LOG_LEVEL: 'INFO',
      // Events carry the access token's claims (email, name); never log them.
      POWERTOOLS_LOGGER_LOG_EVENT: 'false',
    },
    logGroup,
    bundling: {
      target: 'node22',
      // Bundle the AWS SDK too (default is to use the runtime's copy) so the signer version is pinned by the lockfile.
      externalModules: [],
      commandHooks: {
        beforeBundling: () => [],
        beforeInstall: () => [],
        afterBundling: (inputDir: string, outputDir: string) => [`cp "${path.join(inputDir, CA_BUNDLE_PATH)}" "${outputDir}"`],
      },
    },
  });

  // SG-to-SG: DB ingress on 5432 from this function's security group only (allowTo keeps
  // the rule in this stack; allowFrom would put it in DataStack and create a cycle).
  fn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), `${name} to Postgres`);

  // Lets the execution role mint IAM auth tokens for exactly one DB user on exactly this instance.
  fn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['rds-db:connect'],
    resources: [`arn:aws:rds-db:${region}:${account}:dbuser:${dbInstance.instanceResourceId}/${DB_IAM_USER}`],
  }));

  return { fn, logGroup };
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

/** The HTTP API in front of the TypeScript data Lambdas: one JWT authorizer on the whole API, a throttled default stage, and the routes in API_ROUTE_GROUPS. Separate from AuthStack so API changes never touch the deletion-protected pool. */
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
