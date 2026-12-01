import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface MonitoringStackProps extends cdk.StackProps {
  alertsTopic: sns.ITopic;
  dbInstance: rds.DatabaseInstance;
  provisionUserFn: lambda.IFunction;
  provisionUserLogGroup: logs.ILogGroup;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
}

const METRIC_NAMESPACE = 'SubletNU';
const FIVE_MINUTES = cdk.Duration.minutes(5);
// t4g.micro allows roughly 80-110 connections (RDS formula); 60 is the audit's connection budget.
const DB_CONNECTIONS_ALARM = 60;
// 10% of the 20 GiB allocated in DataStack.
const FREE_STORAGE_ALARM_BYTES = 2 * 1024 ** 3;
// Log strings post_confirmation.py prints; the filters below break if they change.
export const PROVISIONING_DB_ERROR_LOG = 'Provisioning DB error';
export const EMAIL_CONFLICT_LOG = 'constraint=users_email_key';

/**
 * CloudWatch alarms for provisioning, the database, Cognito federation and
 * Lambda throttling. Every alarm notifies the BackendStack alerts topic. Missing
 * data counts as OK: most of these metrics only report when something happens.
 */
export class MonitoringStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);
    const { alertsTopic, dbInstance, provisionUserFn, provisionUserLogGroup, userPool, userPoolClient } = props;

    cdk.Tags.of(this).add('Project', 'SubletNU');

    const notify = new cloudwatchActions.SnsAction(alertsTopic);

    /** Creates an alarm that notifies the topic. Input: construct id, alarm props. */
    const alarm = (alarmId: string, alarmProps: cloudwatch.AlarmProps): void => {
      new cloudwatch.Alarm(this, alarmId, {
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...alarmProps,
      }).addAlarmAction(notify);
    };

    /** Counts log lines containing a literal string. Input: construct id, metric name, text. Output: 5-minute sum. */
    const logCount = (filterId: string, metricName: string, text: string): cloudwatch.IMetric => {
      new logs.MetricFilter(this, filterId, {
        logGroup: provisionUserLogGroup,
        filterPattern: logs.FilterPattern.literal(`"${text}"`),
        metricNamespace: METRIC_NAMESPACE,
        metricName,
        metricValue: '1',
      });
      return new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, statistic: 'Sum', period: FIVE_MINUTES });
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

    alarm('ProvisioningDbError', {
      alarmDescription: 'ProvisionUserFn logged a database error. Run scripts/reconcile-users.sh.',
      metric: logCount('ProvisioningDbErrorFilter', 'ProvisioningDbErrors', PROVISIONING_DB_ERROR_LOG),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });

    alarm('AccountEmailConflict', {
      alarmDescription: 'A sign-up hit users_email_key: the email belongs to another Cognito sub (ADR 10).',
      metric: logCount('EmailConflictFilter', 'AccountEmailConflicts', EMAIL_CONFLICT_LOG),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
    });
  }
}
