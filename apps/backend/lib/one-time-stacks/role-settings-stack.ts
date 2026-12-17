// ============================================================================
// ONE-TIME STACK. DESTROY AFTER USE.
// ============================================================================
// Deploy (only with -c roleSettings=true), invoke RoleSettingsFn once, check the
// returned settings, then:
//   npx cdk destroy SubletNU-RoleSettings-<env> -c environment=<env> -c roleSettings=true
// Destroy BEFORE removing this stack from bin/backend.ts: it imports DataStack exports.
//
// While it exists, this is the only thing in the account that can read the RDS
// master password, and its Secrets Manager endpoint costs ~$0.01/hour.
// ============================================================================

import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { masterSqlFunction } from '../admin-function-helpers';

export interface RoleSettingsStackProps extends cdk.StackProps {
  vpc: ec2.IVpc;
  dbInstance: rds.DatabaseInstance;
}

/** Temporary: RoleSettingsFn, as the RDS master user, sets app_user's session timeouts and creates reconcile_reader. */
export class RoleSettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: RoleSettingsStackProps) {
    super(scope, id, props);
    const { vpc, dbInstance } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const roleSettingsFn = masterSqlFunction(this, {
      functionId: 'RoleSettingsFn',
      handlerFile: 'role-settings.mjs',
      vpc,
      dbInstance,
    });

    new cdk.CfnOutput(this, 'RoleSettingsFunctionName', { value: roleSettingsFn.functionName });
  }
}
