// Values read by both CDK code and Lambda code. No imports: a Lambda bundle must never pull in aws-cdk-lib.

/** CloudWatch metric filters match these; functions/auth/post_confirmation.py prints them and test/runtime-constants.test.ts pins them. */
export const PROVISIONING_DB_ERROR_LOG = 'Provisioning DB error';
export const EMAIL_CONFLICT_LOG = 'constraint=users_email_key';

/**
 * Each execution environment holds one DB connection (db/pool.ts, max: 1), so this is the most connections UsersFn can hold.
 * Budget: DB_CONNECTIONS_ALARM (60) in lib/monitoring-stack.ts. Planned split across API route groups: sublets 15,
 * users 10, favorites 5 (30 of 60), provisional until all routes exist. Only users is reserved today. The Python VPC
 * Lambdas reserve nothing and hold connections on top of this.
 */
export const USERS_FN_RESERVED_CONCURRENCY = 10;

/** TS Lambdas' connect budget, covering a cold VPC + TLS + IAM-token connect. ProvisionUserFn is separate (DB_CONNECT_TIMEOUT 4, inside Cognito's 5 s limit). UsersFn's timeout must exceed this plus STATEMENT_TIMEOUT_MS (test/api-stack.test.ts). */
export const CONNECT_TIMEOUT_MS = 8000;

/** Amazon's public RDS root CAs, shipped with every Lambda that connects to the database. utils.py and db-connection.mjs cannot import this and repeat the file name. */
export const CA_BUNDLE_FILE = 'rds-global-bundle.pem';
/** Where the bundle sits, from the repository root. */
export const CA_BUNDLE_PATH = `apps/backend/functions/helpers/python/${CA_BUNDLE_FILE}`;
