import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AuthStack } from '../lib/auth-stack';
import { BackendStack } from '../lib/backend-stack';
import { DataStack } from '../lib/data-stack';
import { EMAIL_CONFLICT_LOG, MonitoringStack, PROVISIONING_DB_ERROR_LOG } from '../lib/monitoring-stack';

const env = { account: '123456789012', region: 'us-east-2' };

/** Synthesizes Backend, Auth and Monitoring. Bundling is skipped (no pip in tests). */
function synth(): { backend: Template; auth: Template; monitoring: Template } {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [], alertEmail: 'alerts@example.invalid' } });
  const backend = new BackendStack(app, 'Backend', { env });
  const data = new DataStack(app, 'Data', { env });
  const auth = new AuthStack(app, 'Auth', { env, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
  const monitoring = new MonitoringStack(app, 'Monitoring', {
    env,
    alertsTopic: backend.billingAlertsTopic,
    dbInstance: data.dbInstance,
    provisionUserFn: auth.provisionUserFn,
    provisionUserLogGroup: auth.provisionUserLogGroup,
    userPool: auth.userPool,
    userPoolClient: auth.userPoolClient,
  });
  return { backend: Template.fromStack(backend), auth: Template.fromStack(auth), monitoring: Template.fromStack(monitoring) };
}

describe('MonitoringStack', () => {
  const { backend, auth, monitoring } = synth();
  const alarms = Object.values(monitoring.findResources('AWS::CloudWatch::Alarm'));

  it('has exactly 7 alarms, each notifying the alerts topic and treating missing data as OK', () => {
    expect(alarms).toHaveLength(7);
    for (const alarm of alarms) {
      expect(alarm.Properties.AlarmActions).toEqual([{ 'Fn::ImportValue': expect.stringMatching(/BillingAlertsTopic/) }]);
      expect(alarm.Properties.TreatMissingData).toBe('notBreaching');
    }
  });

  it.each([
    ['AWS/RDS', 'DatabaseConnections', 60, 'GreaterThanThreshold'],
    ['AWS/RDS', 'FreeStorageSpace', 2 * 1024 ** 3, 'LessThanThreshold'],
    ['AWS/Cognito', 'FederationThrottles', 0, 'GreaterThanThreshold'],
    ['AWS/Lambda', 'Throttles', 0, 'GreaterThanThreshold'],
    ['AWS/Lambda', 'Errors', 0, 'GreaterThanThreshold'],
    ['SubletNU', 'ProvisioningDbErrors', 0, 'GreaterThanThreshold'],
    ['SubletNU', 'AccountEmailConflicts', 0, 'GreaterThanThreshold'],
  ])('alarms on %s %s (threshold %d)', (namespace, metricName, threshold, operator) => {
    monitoring.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: namespace,
      MetricName: metricName,
      Threshold: threshold,
      ComparisonOperator: operator,
    });
  });

  it('watches Google federation throttles on this pool and client', () => {
    monitoring.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'FederationThrottles',
      Dimensions: Match.arrayWith([{ Name: 'IdentityProvider', Value: 'Google' }]),
    });
  });

  it('account-wide Lambda throttles have no dimensions', () => {
    const throttles = alarms.filter((alarm) => alarm.Properties.MetricName === 'Throttles');
    expect(throttles).toHaveLength(1);
    expect(throttles[0].Properties.Dimensions).toBeUndefined();
  });

  it('filters ProvisionUserFn logs for the two provisioning strings, creating no new log groups', () => {
    monitoring.resourceCountIs('AWS::Logs::MetricFilter', 2);
    for (const text of [PROVISIONING_DB_ERROR_LOG, EMAIL_CONFLICT_LOG]) {
      monitoring.hasResourceProperties('AWS::Logs::MetricFilter', {
        FilterPattern: `"${text}"`,
        LogGroupName: { 'Fn::ImportValue': Match.stringLikeRegexp('ProvisionUserFnLogs') },
      });
    }
    monitoring.resourceCountIs('AWS::Logs::LogGroup', 0);
  });

  it('lets CloudWatch publish to the alerts topic, only from this account', () => {
    backend.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowCloudWatchAlarmsPublish',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: { StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } } },
          }),
        ]),
      },
    });
  });

  it('gives ProvisionUserFn 1024 MB and keeps its 7-day log group', () => {
    auth.hasResourceProperties('AWS::Lambda::Function', { Handler: 'post_confirmation.lambda_handler', MemorySize: 1024 });
    auth.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
  });
});
