import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { DB_NAME } from './data-stack';
import { pythonFunctionCode, utilsLayerCopy } from './python-function-code';

export interface ReconcileStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

const RECONCILE_DIR = path.join(__dirname, '../functions/reconcile');
// Created by RoleSettingsFn; SELECT on users (cognito_sub, deleted_at) only
// (1796101774483_reconcile-reader-grant). Not app_user, whose privileges grow with the API.
export const RECONCILE_DB_USER = 'reconcile_reader';

/**
 * Permanent, read-only: UsersSubsListFn returns active users' Cognito subs so
 * scripts/reconcile-users.sh (run monthly by CI) can find Cognito users with no
 * users row. Costs nothing while idle: Lambda bills per request and duration.
 */
export class ReconcileStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ReconcileStackProps) {
    super(scope, id, props);
    const { vpc, dbInstance } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const subsListFn = new lambda.Function(this, 'UsersSubsListFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'users_subs_list.lambda_handler',
      code: pythonFunctionCode(RECONCILE_DIR, 'users_subs_list.py'),
      layers: [utilsLayerCopy(this, 'SubletNU shared Python helpers (copy for ReconcileStack)')],
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allowAllOutbound: false,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      environment: {
        DB_HOST: dbInstance.dbInstanceEndpointAddress,
        DB_PORT: dbInstance.dbInstanceEndpointPort,
        DB_USER: RECONCILE_DB_USER,
        DB_NAME,
        // Not a Cognito trigger, so it can wait out a cold start's first connection.
        DB_CONNECT_TIMEOUT: '10',
      },
      logGroup: new logs.LogGroup(this, 'UsersSubsListFnLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    subsListFn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), 'UsersSubsListFn to Postgres');

    // IAM token for exactly reconcile_reader on exactly this instance.
    subsListFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [`arn:aws:rds-db:${this.region}:${this.account}:dbuser:${dbInstance.instanceResourceId}/${RECONCILE_DB_USER}`],
    }));

    new cdk.CfnOutput(this, 'UsersSubsListFunctionName', { value: subsListFn.functionName });
  }
}
