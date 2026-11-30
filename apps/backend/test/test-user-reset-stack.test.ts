import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../lib/data-stack';
import { TestUserResetStack } from '../lib/test-user-reset-stack';
import type { DeployEnvironment } from '../lib/auth-stack';

const env = { account: '123456789012', region: 'us-east-2' };

/** Synthesizes the stack for an environment. Bundling is skipped (no pip in tests). */
function synth(environment: DeployEnvironment): Template {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const data = new DataStack(app, 'Data', { env });
  const stack = new TestUserResetStack(app, 'Reset', { env, environment, vpc: data.vpc, dbInstance: data.dbInstance });
  return Template.fromStack(stack);
}

describe('TestUserResetStack', () => {
  it('refuses to build for prod', () => {
    expect(() => synth('prod')).toThrow('dev only');
  });

  it('runs the delete handler as migrator_role with ENVIRONMENT=dev', () => {
    synth('dev').hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'users_delete_one.lambda_handler',
      Environment: { Variables: Match.objectLike({ ENVIRONMENT: 'dev', DB_USER: 'migrator_role', DB_CONNECT_TIMEOUT: '10' }) },
    });
  });

  it('grants only rds-db:connect, scoped to migrator_role', () => {
    const policies = Object.values(synth('dev').findResources('AWS::IAM::Policy'));
    const statements = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    expect(statements.map((statement) => statement.Action)).toEqual(['rds-db:connect']);
    expect(JSON.stringify(statements[0].Resource)).toMatch(/dbuser:.*\/migrator_role"/);
  });

  it('has no function URL or resource policy, so only IAM principals in this account can invoke it', () => {
    const template = synth('dev');
    template.resourceCountIs('AWS::Lambda::Url', 0);
    template.resourceCountIs('AWS::Lambda::Permission', 0);
  });

  it('sets log retention', () => {
    synth('dev').hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });

  it('allows outbound traffic only to the database security group on 5432', () => {
    const template = synth('dev');
    template.resourceCountIs('AWS::EC2::SecurityGroupEgress', 1);
    template.hasResourceProperties('AWS::EC2::SecurityGroupEgress', {
      IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432,
      DestinationSecurityGroupId: { 'Fn::ImportValue': Match.stringLikeRegexp('DatabaseSecurityGroup') },
    });
    template.hasResourceProperties('AWS::EC2::SecurityGroup', { SecurityGroupEgress: Match.absent() });
  });
});
