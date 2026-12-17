import { Match, Template } from 'aws-cdk-lib/assertions';
import { DataStack } from '../lib/data-stack';
import { ReconcileStack } from '../lib/reconcile-stack';
import { TEST_ENV, statements, testApp } from './cdk-test-app';

/**
 * Synthesizes the Reconcile stack against a DataStack.
 * Returns: `Template`: the Reconcile template
 */
function synth(): Template {
  const app = testApp();
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  return Template.fromStack(new ReconcileStack(app, 'Reconcile', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance }));
}

const reconcile = synth();

describe('ReconcileStack', () => {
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
