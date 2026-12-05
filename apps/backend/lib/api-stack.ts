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
import { functionLogGroup } from './function-log-group';

export interface ApiStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
}

// Each execution environment holds one DB connection (db/pool.ts, max: 1), so this is the
// most connections UsersFn can hold. Budget: lib/monitoring-stack.ts DB_CONNECTIONS_ALARM (60).
// Running total of reserved concurrency across VPC Lambdas: UsersFn 10. Add new ones here.
export const USERS_FN_RESERVED_CONCURRENCY = 10;
// Gateway must turn excess traffic into 429s BEFORE Lambda's reserved-concurrency limit
// does, because a throttled Lambda surfaces through HTTP API as a 5xx. So the burst (requests
// admitted at once) equals the reservation, and the steady rate assumes the worst case: every
// environment cold, ~1 s a request (VPC, TLS, IAM token) -> reservation / 1 s. Derived, so
// raising the reservation raises both (ADVERSARIAL_REVIEW.md AR-13; AR-9 measures it deployed).
const COLD_REQUEST_SECONDS = 1;
const STAGE_THROTTLE_BURST_LIMIT = USERS_FN_RESERVED_CONCURRENCY;
const STAGE_THROTTLE_RATE_LIMIT = USERS_FN_RESERVED_CONCURRENCY / COLD_REQUEST_SECONDS;
// Amazon's public RDS root CAs; lives with the Python layer, copied into the bundle below.
const CA_BUNDLE_PATH = 'apps/backend/functions/layer/python/rds-global-bundle.pem';

/**
 * The HTTP API in front of the TypeScript data Lambdas. One JWT authorizer on the whole API
 * (Cognito pool, web client), a throttled default stage, and GET /users/me.
 * A separate stack from AuthStack so API changes never touch the deletion-protected pool.
 */
export class ApiStack extends cdk.Stack {
  readonly httpApi: apigwv2.HttpApi;
  readonly usersFn: lambda.IFunction;
  // Read by MonitoringStack for the account-conflict metric filter.
  readonly usersLogGroup: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { vpc, dbInstance, userPool, userPoolClient } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    // Native JWT authorizer: Gateway verifies signature, issuer, expiry and client with no
    // Lambda of ours. Attached as defaultAuthorizer, so a route added later is protected
    // unless it explicitly opts out. It can't tell an ID token from an access token (the
    // access token has client_id, not aud); functions/http/require-access-token.ts does.
    const authorizer = new HttpJwtAuthorizer('CognitoJwt', `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`, {
      jwtAudience: [userPoolClient.userPoolClientId],
    });

    // No CORS: only Vercel's server calls this, never the browser.
    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      defaultAuthorizer: authorizer,
    });

    // HttpStage in this CDK version has no throttle option, so set it on the default stage's CfnStage.
    const defaultStage = this.httpApi.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    defaultStage.defaultRouteSettings = {
      throttlingRateLimit: STAGE_THROTTLE_RATE_LIMIT,
      throttlingBurstLimit: STAGE_THROTTLE_BURST_LIMIT,
    };

    this.usersLogGroup = functionLogGroup(this, 'UsersFnLogs');
    const usersFn = new NodejsFunction(this, 'UsersFn', {
      entry: path.join(__dirname, '../functions/users/get-users-me.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.X86_64,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allowAllOutbound: false,
      // CPU scales with memory; the cold connect (TLS + IAM token signing) is CPU-bound.
      memorySize: 512,
      // A failed first attempt (4 s connect) plus a full retry (4 s connect + 5 s statement) fits (AR-16).
      timeout: cdk.Duration.seconds(15),
      reservedConcurrentExecutions: USERS_FN_RESERVED_CONCURRENCY,
      environment: {
        DB_HOST: dbInstance.dbInstanceEndpointAddress,
        DB_PORT: dbInstance.dbInstanceEndpointPort,
        DB_USER: DB_IAM_USER,
        DB_NAME: DB_NAME,
      },
      logGroup: this.usersLogGroup,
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
    this.usersFn = usersFn;

    // SG-to-SG: DB ingress on 5432 from this function's security group only (allowTo keeps
    // the rule in this stack; allowFrom would put it in DataStack and create a cycle).
    usersFn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), 'UsersFn to Postgres');

    // Lets the execution role mint IAM auth tokens for exactly one DB user on exactly this instance.
    usersFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [`arn:aws:rds-db:${this.region}:${this.account}:dbuser:${dbInstance.instanceResourceId}/${DB_IAM_USER}`],
    }));

    this.httpApi.addRoutes({
      path: '/users/me',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('UsersMeIntegration', usersFn),
    });

    new cdk.CfnOutput(this, 'ApiUrl', { value: this.httpApi.apiEndpoint });
  }
}
