import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

export const TEST_ENV = { account: '123456789012', region: 'us-east-2' };

/**
 * A CDK app for stack tests, with asset bundling skipped (no pip or Docker in tests).
 * Input: `context` (Record<string, string>): extra context, e.g. alertEmail
 * Returns: `cdk.App`: the app
 */
export function testApp(context: Record<string, string> = {}): cdk.App {
  return new cdk.App({ context: { 'aws:cdk:bundling-stacks': [], ...context } });
}

/**
 * Every IAM statement across a template's policies.
 * Input: `template` (Template)
 * Returns: statements
 */
export function statements(template: Template) {
  return Object.values(template.findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
}
