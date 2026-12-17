import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../lib/data-stack';
import { RoleSettingsStack } from '../lib/one-time-stacks/role-settings-stack';
import { TEST_ENV, statements, testApp } from './cdk-test-app';

/**
 * Synthesizes the RoleSettings stack against a DataStack.
 * Returns: `Template`: the RoleSettings template
 */
function synth(): Template {
  const app = testApp();
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  return Template.fromStack(new RoleSettingsStack(app, 'RoleSettings', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance }));
}

const roleSettings = synth();

describe('RoleSettingsStack', () => {
  it('grants only GetSecretValue, on the RDS master secret', () => {
    const all = statements(roleSettings);
    expect(all.map((statement) => statement.Action)).toEqual(['secretsmanager:GetSecretValue']);
    expect(JSON.stringify(all[0].Resource)).toMatch(/DatabaseSecret/);
  });

  it('runs role-settings.handler with the master secret ARN and 7-day log retention', () => {
    roleSettings.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'role-settings.handler',
      Environment: { Variables: Match.objectLike({ DB_SECRET_ARN: Match.anyValue() }) },
    });
    roleSettings.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });

  it('reaches Secrets Manager through an endpoint in one subnet, not a NAT', () => {
    roleSettings.resourceCountIs('AWS::EC2::VPCEndpoint', 1);
    roleSettings.resourceCountIs('AWS::EC2::NatGateway', 0);
  });
});
