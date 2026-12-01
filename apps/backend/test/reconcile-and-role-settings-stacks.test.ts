import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../lib/data-stack';
import { ReconcileStack } from '../lib/reconcile-stack';
import { RoleSettingsStack } from '../lib/role-settings-stack';

const env = { account: '123456789012', region: 'us-east-2' };

/** Synthesizes both stacks against one DataStack. Bundling is skipped (no pip in tests). */
function synth(): { reconcile: Template; roleSettings: Template } {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const data = new DataStack(app, 'Data', { env });
  const props = { env, vpc: data.vpc, dbInstance: data.dbInstance };
  const reconcile = new ReconcileStack(app, 'Reconcile', props);
  const roleSettings = new RoleSettingsStack(app, 'RoleSettings', props);
  return { reconcile: Template.fromStack(reconcile), roleSettings: Template.fromStack(roleSettings) };
}

/** Every IAM statement in a template. */
function statements(template: Template) {
  return Object.values(template.findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
}

describe('ReconcileStack', () => {
  const { reconcile } = synth();

  it('runs users_subs_list as reconcile_reader with a 10 s connect timeout', () => {
    reconcile.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'users_subs_list.lambda_handler',
      Environment: { Variables: Match.objectLike({ DB_USER: 'reconcile_reader', DB_CONNECT_TIMEOUT: '10' }) },
    });
  });

  it('grants only rds-db:connect, scoped to reconcile_reader (never app_user)', () => {
    const all = statements(reconcile);
    expect(all.map((statement) => statement.Action)).toEqual(['rds-db:connect']);
    expect(JSON.stringify(all[0].Resource)).toMatch(/dbuser:.*\/reconcile_reader"/);
    expect(JSON.stringify(all[0].Resource)).not.toMatch(/app_user/);
  });

  it('allows outbound traffic only to the database security group on 5432', () => {
    reconcile.resourceCountIs('AWS::EC2::SecurityGroupEgress', 1);
    reconcile.hasResourceProperties('AWS::EC2::SecurityGroupEgress', { IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432 });
    reconcile.hasResourceProperties('AWS::EC2::SecurityGroup', { SecurityGroupEgress: Match.absent() });
  });

  it('has no function URL or resource policy, and 7-day log retention', () => {
    reconcile.resourceCountIs('AWS::Lambda::Url', 0);
    reconcile.resourceCountIs('AWS::Lambda::Permission', 0);
    reconcile.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });
});

describe('RoleSettingsStack', () => {
  const { roleSettings } = synth();

  it('grants only GetSecretValue, on the RDS master secret', () => {
    const all = statements(roleSettings);
    expect(all.map((statement) => statement.Action)).toEqual(['secretsmanager:GetSecretValue']);
    expect(JSON.stringify(all[0].Resource)).toMatch(/DatabaseSecret/);
  });

  it('runs role_settings.handler with the master secret ARN and 7-day log retention', () => {
    roleSettings.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'role_settings.handler',
      Environment: { Variables: Match.objectLike({ DB_SECRET_ARN: Match.anyValue() }) },
    });
    roleSettings.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });

  it('reaches Secrets Manager through an endpoint in one subnet, not a NAT', () => {
    roleSettings.resourceCountIs('AWS::EC2::VPCEndpoint', 1);
    roleSettings.resourceCountIs('AWS::EC2::NatGateway', 0);
  });
});
