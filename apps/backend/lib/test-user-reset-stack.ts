// ============================================================================
// THROWAWAY STACK, DEV ONLY. DESTROY AFTER USE.
// ============================================================================
// Deploy with -c testUserReset=true, run scripts/reset-test-user.sh <email>, then:
//   npx cdk destroy SubletNU-TestUserReset-dev -c environment=dev -c testUserReset=true
// Destroy BEFORE removing this stack from bin/backend.ts: it imports Data stack exports.
//
// Self-contained like UsersTableCheckStack (own utils layer copy, own role-name
// constant), so it never blocks an Auth or Migration deploy.
// ============================================================================

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Construct } from 'constructs';
import type { DeployEnvironment } from './auth-stack';
import { DB_NAME } from './data-stack';

export interface TestUserResetStackProps extends cdk.StackProps {
  environment: DeployEnvironment;
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

const CHECKS_DIR = path.join(__dirname, '../functions/checks');
const LAYER_DIR = path.join(__dirname, '../functions/layer');
const PACKAGING_JUNK = ['**/__pycache__', '**/*.pyc', '**/.DS_Store'];
const HANDLER_FILE = 'users_delete_one.py';
// Owns users; app_user has no DELETE grant (lib/migration-stack.ts uses the same name).
const DB_MIGRATOR_USER = 'migrator_role';

/**
 * Temporary: UsersDeleteOneFn deletes one users row by email, so
 * scripts/reset-test-user.sh can remove a test user from the DB before Cognito.
 * Throws for any environment other than dev.
 */
export class TestUserResetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: TestUserResetStackProps) {
    super(scope, id, props);
    const { environment, vpc, dbInstance } = props;
    if (environment !== 'dev') throw new Error('TestUserResetStack is dev only');

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const utilsLayer = new lambda.LayerVersion(this, 'UtilsLayer', {
      code: lambda.Code.fromAsset(LAYER_DIR, { exclude: PACKAGING_JUNK }),
      compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
      compatibleArchitectures: [lambda.Architecture.X86_64],
      description: 'SubletNU shared Python helpers (throwaway copy for TestUserResetStack)',
    });

    // Same bundling as ProvisionUserFn: psycopg2-binary isn't in the utils layer.
    const code = lambda.Code.fromAsset(CHECKS_DIR, {
      exclude: PACKAGING_JUNK,
      bundling: {
        image: lambda.Runtime.PYTHON_3_12.bundlingImage,
        platform: 'linux/amd64',
        command: ['bash', '-c', `pip install -r requirements.txt -t /asset-output && cp ${HANDLER_FILE} /asset-output`],
        local: {
          tryBundle(outputDir: string): boolean {
            try {
              execSync(
                `python3 -m pip install -r requirements.txt -t "${outputDir}" --platform manylinux2014_x86_64 ` +
                  '--implementation cp --python-version 3.12 --only-binary=:all: --no-cache-dir --quiet',
                { cwd: CHECKS_DIR, stdio: 'inherit' },
              );
              fs.copyFileSync(path.join(CHECKS_DIR, HANDLER_FILE), path.join(outputDir, HANDLER_FILE));
              return true;
            } catch {
              return false;
            }
          },
        },
      },
    });

    const deleteFn = new lambda.Function(this, 'UsersDeleteOneFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'users_delete_one.lambda_handler',
      code,
      layers: [utilsLayer],
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      allowAllOutbound: false,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      environment: {
        ENVIRONMENT: environment,
        DB_HOST: dbInstance.dbInstanceEndpointAddress,
        DB_PORT: dbInstance.dbInstanceEndpointPort,
        DB_USER: DB_MIGRATOR_USER,
        DB_NAME,
        // Not a Cognito trigger, so it can wait out a cold start's first connection (seen at > 3 s).
        DB_CONNECT_TIMEOUT: '10',
      },
      logGroup: new logs.LogGroup(this, 'UsersDeleteOneFnLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    deleteFn.connections.allowTo(dbInstance, ec2.Port.tcp(5432), 'UsersDeleteOneFn to Postgres');

    // IAM token for exactly migrator_role on exactly this instance. No Cognito
    // permissions: the VPC has no route to Cognito, so the script deletes that side.
    deleteFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [`arn:aws:rds-db:${this.region}:${this.account}:dbuser:${dbInstance.instanceResourceId}/${DB_MIGRATOR_USER}`],
    }));

    new cdk.CfnOutput(this, 'UsersDeleteOneFunctionName', { value: deleteFn.functionName });
  }
}
