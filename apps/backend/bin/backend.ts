#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { BudgetAlertsStack } from '../lib/budget-alerts-stack';
import { DataStack } from '../lib/data-stack';
import { AuthStack, DeployEnvironment } from '../lib/auth-stack';
import { MigrationStack } from '../lib/migration-stack';
import { BootstrapMigratorRoleStack } from '../lib/one-time-stacks/bootstrap-migrator-role-stack';
import { UsersTableCheckStack } from '../lib/one-time-stacks/users-table-check-stack';
import { TestUserResetStack } from '../lib/one-time-stacks/test-user-reset-stack';
import { ApiStack } from '../lib/api-stack';
import { MonitoringStack } from '../lib/monitoring-stack';
import { ReconcileStack } from '../lib/reconcile-stack';
import { RoleSettingsStack } from '../lib/one-time-stacks/role-settings-stack';

const app = new cdk.App();

// Every stack deploys to us-east-2: the CDK bootstrap and the Google client
// id/secret (SSM + Secrets Manager, both regional) live there. The account comes
// from the CLI credentials in use.
const env: cdk.Environment = { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-2' };

const backend = new BudgetAlertsStack(app, 'BackendStack', { env });

// Required, no default: a missing value must not deploy dev settings (gmail
// sign-ups, localhost callbacks) into the production account.
const environment = app.node.tryGetContext('environment') ?? process.env.ENVIRONMENT;
if (environment !== 'dev' && environment !== 'prod') {
  throw new Error('Set environment via -c environment=dev|prod or the ENVIRONMENT env var');
}

const data = new DataStack(app, `SubletNU-Data-${environment}`, { env });
new MigrationStack(app, `SubletNU-Migration-${environment}`, {
  env,
  environment: environment as DeployEnvironment,
  vpc: data.vpc,
  dbInstance: data.dbInstance,
});

// ONE-TIME, destroy after use (see lib/one-time-stacks/bootstrap-migrator-role-stack.ts). Only in
// the app with -c bootstrapMigrator=true, so `cdk deploy --all` (CI) never recreates it.
if (app.node.tryGetContext('bootstrapMigrator') === 'true') {
  new BootstrapMigratorRoleStack(app, `SubletNU-BootstrapMigratorRole-${environment}`, {
    env,
    environment: environment as DeployEnvironment,
    vpc: data.vpc,
    dbInstance: data.dbInstance,
  });
}
const auth = new AuthStack(app, `SubletNU-Auth-${environment}`, {
  env,
  environment: environment as DeployEnvironment,
  vpc: data.vpc,
  dbInstance: data.dbInstance,
});

const api = new ApiStack(app, `SubletNU-Api-${environment}`, {
  env,
  vpc: data.vpc,
  dbInstance: data.dbInstance,
  userPool: auth.userPool,
  userPoolClient: auth.userPoolClient,
  extraAudienceClientIds: auth.apiTestClient ? [auth.apiTestClient.userPoolClientId] : [],
});

new MonitoringStack(app, `SubletNU-Monitoring-${environment}`, {
  env,
  alertsTopic: backend.billingAlertsTopic,
  dbInstance: data.dbInstance,
  provisionUserFn: auth.provisionUserFn,
  provisionUserLogGroup: auth.provisionUserLogGroup,
  preTokenGenerationFn: auth.preTokenGenerationFn,
  userPool: auth.userPool,
  userPoolClient: auth.userPoolClient,
  httpApi: api.httpApi,
  usersLogGroup: api.usersLogGroup,
});

// Permanent and read-only; scripts/reconcile-users.sh invokes it (monthly in CI).
new ReconcileStack(app, `SubletNU-Reconcile-${environment}`, {
  env,
  vpc: data.vpc,
  dbInstance: data.dbInstance,
});

// ONE-TIME, destroy after use (see lib/one-time-stacks/role-settings-stack.ts). Only in the app
// with -c roleSettings=true, so `cdk deploy --all` (CI) never creates it.
if (app.node.tryGetContext('roleSettings') === 'true') {
  new RoleSettingsStack(app, `SubletNU-RoleSettings-${environment}`, {
    env,
    vpc: data.vpc,
    dbInstance: data.dbInstance,
  });
}

// THROWAWAY, destroy after use (see lib/one-time-stacks/users-table-check-stack.ts). Only in the
// app with -c usersTableCheck=true, so `cdk deploy --all` (CI) never creates it.
if (app.node.tryGetContext('usersTableCheck') === 'true') {
  new UsersTableCheckStack(app, `SubletNU-UsersTableCheck-${environment}`, {
    env,
    environment: environment as DeployEnvironment,
    vpc: data.vpc,
    dbInstance: data.dbInstance,
  });
}

// THROWAWAY, DEV ONLY, destroy after use (see lib/one-time-stacks/test-user-reset-stack.ts). Only in
// the app with -c testUserReset=true; the stack itself throws for prod.
if (app.node.tryGetContext('testUserReset') === 'true') {
  new TestUserResetStack(app, `SubletNU-TestUserReset-${environment}`, {
    env,
    environment: environment as DeployEnvironment,
    vpc: data.vpc,
    dbInstance: data.dbInstance,
  });
}
