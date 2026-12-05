// Log strings that CloudWatch metric filters match, shared by the Python trigger
// (functions/auth/post_confirmation.py prints them), the TypeScript API handlers and
// MonitoringStack. No imports on purpose: Lambda bundles must not pull in aws-cdk-lib.
// test/log-strings.test.ts pins these against post_confirmation.py.
export const PROVISIONING_DB_ERROR_LOG = 'Provisioning DB error';
export const EMAIL_CONFLICT_LOG = 'constraint=users_email_key';
