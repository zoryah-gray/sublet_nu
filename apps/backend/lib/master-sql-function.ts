import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { DB_NAME } from './data-stack';
import { MIGRATION_FUNCTIONS_RUNTIME, migrationFunctionCode } from './migration-function-code';

export interface MasterSqlFunctionProps {
  /** Construct id of the function; its log group is `${functionId}Logs`. */
  functionId: string;
  /** File in functions/migrations, e.g. 'role_settings.mjs'; the handler is its `handler` export. */
  handlerFile: string;
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

/**
 * A Lambda that logs in as the RDS master user, for one-time stacks only
 * (bootstrap, role settings). Adds a Secrets Manager endpoint, because the
 * isolated subnets have no route to the API. Input: scope (the stack), props.
 * Output: the function. Throws if the instance has no generated master secret.
 */
export function masterSqlFunction(scope: Construct, props: MasterSqlFunctionProps): lambda.Function {
  const { functionId, handlerFile, vpc, dbInstance } = props;
  const masterSecret = dbInstance.secret;
  if (!masterSecret) throw new Error('dbInstance has no generated master secret');

  // One subnet only: halves the hourly cost; private DNS resolves VPC-wide.
  // No outbound rules: SGs are stateful, so replies to the Lambda's inbound 443
  // connection are allowed without one. The default would allow all egress.
  const secretsEndpointSg = new ec2.SecurityGroup(scope, 'SecretsManagerEndpointSg', {
    vpc,
    allowAllOutbound: false,
    description: `Secrets Manager endpoint for the one-time ${functionId}`,
  });

  const secretsEndpoint = new ec2.InterfaceVpcEndpoint(scope, 'SecretsManagerEndpoint', {
    vpc,
    service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
    subnets: { subnets: [vpc.isolatedSubnets[0]] },
    privateDnsEnabled: true,
    open: false,
    securityGroups: [secretsEndpointSg],
  });

  const fn = new lambda.Function(scope, functionId, {
    runtime: MIGRATION_FUNCTIONS_RUNTIME,
    architecture: lambda.Architecture.X86_64,
    handler: `${handlerFile.replace(/\.mjs$/, '')}.handler`,
    code: migrationFunctionCode(handlerFile, false),
    vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    allowAllOutbound: false,
    memorySize: 256,
    timeout: cdk.Duration.seconds(30),
    environment: {
      DB_HOST: dbInstance.dbInstanceEndpointAddress,
      DB_PORT: dbInstance.dbInstanceEndpointPort,
      DB_NAME,
      DB_SECRET_ARN: masterSecret.secretArn,
    },
    logGroup: new logs.LogGroup(scope, `${functionId}Logs`, {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }),
  });

  fn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), `${functionId} to Postgres`);
  fn.connections.allowTo(secretsEndpoint, ec2.Port.tcp(443), `${functionId} to Secrets Manager`);

  // Exactly one action on exactly the master secret (not grantRead, which adds DescribeSecret).
  fn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['secretsmanager:GetSecretValue'],
    resources: [masterSecret.secretArn],
  }));

  return fn;
}
