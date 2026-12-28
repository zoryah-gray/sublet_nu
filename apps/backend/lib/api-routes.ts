// The HTTP API as data: one Lambda per route group, each built by createApiFunction. A route holds only a method and a
// path, so no entry can opt out of the API-wide JWT authorizer or its required scope (lib/api-stack.ts).
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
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

// Amazon's public RDS root CAs; shared with the Python layer, copied into each bundle.
const CA_BUNDLE_PATH = 'apps/backend/functions/layer/python/rds-global-bundle.pem';

export interface ApiRoute {
  method: apigwv2.HttpMethod;
  path: string;
}

export interface ApiRouteGroup {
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
export function createApiFunction(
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
