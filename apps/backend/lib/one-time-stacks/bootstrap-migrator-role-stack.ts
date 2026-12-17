// ============================================================================
// ONE-TIME STACK. DESTROY AFTER USE.
// ============================================================================
// Deploy once (only with -c bootstrapMigrator=true), invoke BootstrapMigratorRoleFn
// once from the Lambda console's Test button, confirm app_user and migrator_role
// exist, then:
//   npx cdk destroy SubletNU-BootstrapMigratorRole-<env> -c environment=<env> -c bootstrapMigrator=true
// Destroy BEFORE removing this stack from bin/backend.ts: it imports DataStack
// exports, and DataStack can't drop an export that's still in use.
//
// While it exists, this is the only thing in the account that can read the RDS
// master password, and its Secrets Manager endpoint costs ~$0.01/hour.
// ============================================================================

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { DeployEnvironment } from '../auth-stack';
import { masterSqlFunction } from '../admin-function-helpers';

export interface BootstrapMigratorRoleStackProps extends cdk.StackProps {
  environment: DeployEnvironment;
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

/**
 * Temporary: BootstrapMigratorRoleFn creates app_user and migrator_role as the
 * RDS master user, plus a Secrets Manager endpoint so it can read that password
 * from the isolated subnets.
 */
export class BootstrapMigratorRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BootstrapMigratorRoleStackProps) {
    super(scope, id, props);
    const { vpc, dbInstance } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const bootstrapFn = masterSqlFunction(this, {
      functionId: 'BootstrapMigratorRoleFn',
      handlerFile: 'bootstrap-migrator-role.mjs',
      vpc,
      dbInstance,
    });

    new cdk.CfnOutput(this, 'BootstrapFunctionName', { value: bootstrapFn.functionName });
  }
}
