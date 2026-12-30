import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from './runtime-constants';

export interface MonitoringStackProps extends cdk.StackProps {
  alertsTopic: sns.ITopic;
  dbInstance: rds.DatabaseInstance;
  provisionUserFn: lambda.IFunction;
  provisionUserLogGroup: logs.ILogGroup;
  preTokenGenerationFn: lambda.IFunction;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
  httpApi: apigwv2.IHttpApi;
  // ApiStack.logGroups: by route group id.
  apiLogGroups: Readonly<Record<string, logs.ILogGroup>>;
}

const METRIC_NAMESPACE = 'SubletNU';
const FIVE_MINUTES = cdk.Duration.minutes(5);
// Percent of API requests answered 5xx, over one period, above which the API alarm fires.
const API_5XX_PERCENT_ALARM = 1;
// Below this many requests a percentage is noise (one 503 in 4 requests is 25%), so only an absolute count of 5xx fires the alarm there.
const API_5XX_MIN_REQUESTS = 20;
const API_5XX_LOW_TRAFFIC_COUNT = 5;
// t4g.micro allows roughly 80-110 connections (RDS formula); 60 is the audit's connection budget.
export const DB_CONNECTIONS_ALARM = 60;
// 10% of the 20 GiB allocated in DataStack.
const FREE_STORAGE_ALARM_BYTES = 2 * 1024 ** 3;

/** CloudWatch alarms for provisioning, the database, Cognito, Lambda throttling and the API. Every alarm notifies the BudgetAlertsStack alerts topic; missing data counts as OK because most metrics only report when something happens. */
export class MonitoringStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);
    const { alertsTopic, dbInstance, provisionUserFn, provisionUserLogGroup, preTokenGenerationFn, userPool, userPoolClient, httpApi, apiLogGroups } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const notify = new cloudwatchActions.SnsAction(alertsTopic);

    // Creates an alarm that notifies the topic.
    const alarm = (alarmId: string, alarmProps: cloudwatch.AlarmProps): void => {
      new cloudwatch.Alarm(this, alarmId, {
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...alarmProps,
      }).addAlarmAction(notify);
    };

    // 5-minute sum of log lines containing a literal string; filters on different log groups that share a metric name feed one metric.
    const logCount = (filterId: string, metricName: string, text: string, logGroup: logs.ILogGroup = provisionUserLogGroup): cloudwatch.IMetric => {
      new logs.MetricFilter(this, filterId, {
        logGroup,
        filterPattern: logs.FilterPattern.literal(`"${text}"`),
        metricNamespace: METRIC_NAMESPACE,
        metricName,
        metricValue: '1',
      });
      return new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, statistic: 'Sum', period: FIVE_MINUTES });
    };

    /**
     * For a string that ProvisionUserFn and every API route group log: a filter on each group, all feeding one metric.
     * Input: `name` (string, the filter id stem), `metricName` (string), `text` (string)
     * Returns: `cloudwatch.IMetric`
     */
    const provisioningLogCount = (name: string, metricName: string, text: string): cloudwatch.IMetric => {
      for (const [groupId, logGroup] of Object.entries(apiLogGroups)) {
        // The users filters have no suffix: a changed ID would replace a deployed filter.
        logCount(`Api${name}Filter${groupId === 'users' ? '' : `-${groupId}`}`, metricName, text, logGroup);
      }
      return logCount(`${name}Filter`, metricName, text);
    };

    alarm('DbConnectionsHigh', {
      alarmDescription: `RDS connections above ${DB_CONNECTIONS_ALARM}, near the t4g.micro limit.`,
      metric: dbInstance.metricDatabaseConnections({ statistic: 'Maximum', period: FIVE_MINUTES }),
      threshold: DB_CONNECTIONS_ALARM,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
    });

    alarm('DbFreeStorageLow', {
      alarmDescription: 'RDS free storage below 2 GiB.',
      metric: dbInstance.metricFreeStorageSpace({ statistic: 'Minimum', period: FIVE_MINUTES }),
      threshold: FREE_STORAGE_ALARM_BYTES,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    // Pressure on the UserFederation quota (default 25 RPS), the first Cognito
    // quota expected to near its limit. ThrottleCount is an AWS/Usage metric, not Cognito's.
    alarm('CognitoFederationThrottles', {
      alarmDescription: 'Cognito throttled Google federation requests.',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Cognito',
        metricName: 'FederationThrottles',
        dimensionsMap: { UserPool: userPool.userPoolId, UserPoolClient: userPoolClient.userPoolClientId, IdentityProvider: 'Google' },
        statistic: 'Sum',
        period: FIVE_MINUTES,
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    // Account-wide: frequent firing is a concurrency-tuning signal, not necessarily a bug.
    alarm('LambdaThrottles', {
      alarmDescription: 'A Lambda function in this account was throttled.',
      metric: lambda.Function.metricAllThrottles({ statistic: 'Sum', period: FIVE_MINUTES }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    alarm('ProvisionUserErrors', {
      alarmDescription: 'ProvisionUserFn returned an error, so a sign-up may have no users row.',
      metric: provisionUserFn.metricErrors({ statistic: 'Sum', period: FIVE_MINUTES }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    // Runs on every sign-in and token refresh: if it fails, Cognito fails both and users are locked out once their access token expires.
    alarm('PreTokenGenerationErrors', {
      alarmDescription: 'The Pre Token Generation trigger failed, so sign-ins and token refreshes are failing.',
      metric: preTokenGenerationFn.metricErrors({ statistic: 'Sum', period: FIVE_MINUTES }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    alarm('ProvisioningDbError', {
      alarmDescription: 'ProvisionUserFn or the API logged a provisioning database error. Run scripts/reconcile-users.sh.',
      metric: provisioningLogCount('ProvisioningDbError', 'ProvisioningDbErrors', PROVISIONING_DB_ERROR_LOG),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    alarm('AccountEmailConflict', {
      alarmDescription: 'A sign-up hit users_email_key: the email belongs to another Cognito sub (ADR 10).',
      metric: provisioningLogCount('EmailConflict', 'AccountEmailConflicts', EMAIL_CONFLICT_LOG),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    // 5xx only: 4xx (401 from the authorizer, 403, 409, 429) is the API working as designed.
    // With enough traffic: the 5xx percentage. With little: 100% only if 5 or more 5xx (an
    // outage), else 0. An idle period is 0, never a divide by zero.
    alarm('ApiServerErrorRate', {
      alarmDescription: `More than ${API_5XX_PERCENT_ALARM}% of API requests returned 5xx over 5 minutes (at least ${API_5XX_MIN_REQUESTS} requests), or ${API_5XX_LOW_TRAFFIC_COUNT}+ 5xx at lower traffic.`,
      metric: new cloudwatch.MathExpression({
        expression: `IF(requests >= ${API_5XX_MIN_REQUESTS}, 100 * errors / requests, IF(errors >= ${API_5XX_LOW_TRAFFIC_COUNT}, 100, 0))`,
        usingMetrics: {
          errors: httpApi.metricServerError({ statistic: 'Sum', period: FIVE_MINUTES }),
          requests: httpApi.metricCount({ statistic: 'Sum', period: FIVE_MINUTES }),
        },
        period: FIVE_MINUTES,
      }),
      threshold: API_5XX_PERCENT_ALARM,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });
  }
}
