import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

/**
 * A Lambda's log group. Retention is always explicit, because CloudWatch's default
 * is never-expire (.claude/docs/cost-guardrails.md), and it's deleted with its stack.
 * Input: stack scope, construct id, retention (default one week). Output: the log group.
 */
export function functionLogGroup(
  scope: Construct,
  id: string,
  retention: logs.RetentionDays = logs.RetentionDays.ONE_WEEK,
): logs.LogGroup {
  return new logs.LogGroup(scope, id, { retention, removalPolicy: cdk.RemovalPolicy.DESTROY });
}
