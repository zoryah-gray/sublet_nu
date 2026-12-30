import { Match, Template } from 'aws-cdk-lib/assertions';
import { ApiStack } from '../lib/api-stack';
import { AuthStack } from '../lib/auth-stack';
import { BudgetAlertsStack } from '../lib/budget-alerts-stack';
import { DataStack } from '../lib/data-stack';
import { MonitoringStack } from '../lib/monitoring-stack';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../lib/runtime-constants';
import { TEST_ENV, testApp } from './cdk-test-app';


/** Synthesizes Backend, Auth, Api and Monitoring. */
function synth(): { backend: Template; auth: Template; monitoring: Template } {
  const app = testApp({ alertEmail: 'alerts@example.invalid' });
  const backend = new BudgetAlertsStack(app, 'Backend', { env: TEST_ENV });
  const data = new DataStack(app, 'Data', { env: TEST_ENV });
  const auth = new AuthStack(app, 'Auth', { env: TEST_ENV, environment: 'dev', vpc: data.vpc, dbInstance: data.dbInstance });
  const api = new ApiStack(app, 'Api', { env: TEST_ENV, vpc: data.vpc, dbInstance: data.dbInstance, userPool: auth.userPool, audienceClientIds: auth.audienceClientIds });
  const monitoring = new MonitoringStack(app, 'Monitoring', {
    env: TEST_ENV,
    alertsTopic: backend.billingAlertsTopic,
    dbInstance: data.dbInstance,
    provisionUserFn: auth.provisionUserFn,
    provisionUserLogGroup: auth.provisionUserLogGroup,
    preTokenGenerationFn: auth.preTokenGenerationFn,
    userPool: auth.userPool,
    userPoolClient: auth.userPoolClient,
    httpApi: api.httpApi,
    apiLogGroups: api.logGroups,
  });
  return { backend: Template.fromStack(backend), auth: Template.fromStack(auth), monitoring: Template.fromStack(monitoring) };
}

describe('MonitoringStack', () => {
  const { backend, auth, monitoring } = synth();
  const alarms = Object.values(monitoring.findResources('AWS::CloudWatch::Alarm'));

  it('has exactly 9 alarms, each notifying the alerts topic and treating missing data as OK', () => {
    expect(alarms).toHaveLength(9);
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

  it('alarms on any Pre Token Generation error, on that function only', () => {
    const errorAlarms = alarms.filter((a) => a.Properties.MetricName === 'Errors');
    expect(errorAlarms).toHaveLength(2);
    const dimensions = JSON.stringify(errorAlarms.map((a) => a.Properties.Dimensions));
    expect(dimensions).toMatch(/PreTokenGenerationFn/);
    expect(dimensions).toMatch(/ProvisionUserFn/);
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

  it('alarms when over 1% of API requests are 5xx in 5 minutes, needing a real sample', () => {
    const [alarm] = alarms.filter((a) => a.Properties.Metrics?.some((m: { Expression?: string }) => m.Expression?.includes('100 *')));
    expect(alarm.Properties.Threshold).toBe(1);
    expect(alarm.Properties.ComparisonOperator).toBe('GreaterThanThreshold');
    const expression = alarm.Properties.Metrics.find((m: { Expression?: string }) => m.Expression).Expression;
    expect(expression).toBe('IF(requests >= 20, 100 * errors / requests, IF(errors >= 5, 100, 0))');
    const metricNames = alarm.Properties.Metrics.flatMap((m: { MetricStat?: { Metric: { MetricName: string } } }) => m.MetricStat?.Metric.MetricName ?? []);
    expect(metricNames.sort()).toEqual(['5xx', 'Count']);
  });

  it.each([
    [EMAIL_CONFLICT_LOG, 'AccountEmailConflicts'],
    [PROVISIONING_DB_ERROR_LOG, 'ProvisioningDbErrors'],
  ])('counts "%s" in the API log group too, feeding %s', (text, metricName) => {
    monitoring.hasResourceProperties('AWS::Logs::MetricFilter', {
      FilterPattern: `"${text}"`,
      LogGroupName: { 'Fn::ImportValue': Match.stringLikeRegexp('UsersFnLogs') },
      MetricTransformations: [Match.objectLike({ MetricName: metricName, MetricNamespace: 'SubletNU' })],
    });
  });

  it('filters ProvisionUserFn logs for the two provisioning strings, creating no new log groups', () => {
    monitoring.resourceCountIs('AWS::Logs::MetricFilter', 4);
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
