// ============================================================================
// ONE-TIME. Destroy SubletNU-RoleSettings-<env> after use.
// ============================================================================
// RoleSettingsFn: logs in as the RDS master user, sets app_user's session
// timeouts (distributed-systems audit §4.2) and creates reconcile_reader, the
// read-only login for UsersSubsListFn. A migration can't do either: ALTER ROLE
// and CREATE ROLE need CREATEROLE, which migrator_role deliberately lacks.
// reconcile_reader's column grant on users is a migration
// (1796101774483_reconcile-reader-grant), which must run after this.
// Every step is idempotent, so rerunning is safe. The timeouts apply to sessions
// opened after the run; Lambdas reconnect per container. The event is ignored.

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import pg from 'pg';
import { sslOptions } from './db_ssl.mjs';

// [step label, SQL]. Static SQL only; labels are what gets logged.
// statement_timeout: no app query should run longer. lock_timeout: fail fast
// instead of queueing behind a lock. idle_in_transaction_session_timeout: a
// frozen Lambda mid-transaction (e.g. inside ensure_user) releases its locks.
const STEPS = [
  ['set statement_timeout', "ALTER ROLE app_user SET statement_timeout = '5s'"],
  ['set lock_timeout', "ALTER ROLE app_user SET lock_timeout = '2s'"],
  ['set idle_in_transaction_session_timeout', "ALTER ROLE app_user SET idle_in_transaction_session_timeout = '10s'"],
  // No privileges beyond login: its only grant comes from the migration above.
  ['create reconcile_reader', `DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reconcile_reader') THEN
        CREATE ROLE reconcile_reader LOGIN;
      END IF;
    END $$`],
  ['grant rds_iam to reconcile_reader', 'GRANT rds_iam TO reconcile_reader'],
];

/**
 * Reads the master username/password from the RDS-generated secret.
 * Output: { username, password }.
 */
async function masterCredentials() {
  const response = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }),
  );
  const { username, password } = JSON.parse(response.SecretString);
  return { username, password };
}

/**
 * Runs every step as master in one transaction, then reads the settings back.
 * Input: ignored. Output: { completed: step labels, settings: app_user's role settings,
 * reconcileReaderIam: whether reconcile_reader can log in with IAM }.
 * Throws on any failure (nothing is kept).
 */
export const handler = async () => {
  const { username, password } = await masterCredentials();
  const client = new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: username,
    password,
    ssl: sslOptions(),
    connectionTimeoutMillis: 5000,
  });

  let step = 'connect';
  try {
    await client.connect();
    await client.query('BEGIN');
    for (const [label, sql] of STEPS) {
      step = label;
      await client.query(sql);
    }
    await client.query('COMMIT');
    step = 'read back';
    const { rows } = await client.query(
      "SELECT unnest(setconfig) AS setting FROM pg_db_role_setting WHERE setrole = 'app_user'::regrole AND setdatabase = 0",
    );
    const { rows: [reconcileReader] } = await client.query(
      "SELECT pg_has_role('reconcile_reader', 'rds_iam', 'MEMBER') AS iam",
    );
    const completed = STEPS.map(([label]) => label);
    const settings = rows.map((row) => row.setting);
    const result = { completed, settings, reconcileReaderIam: reconcileReader.iam };
    console.log(`Role settings applied: ${JSON.stringify(result)}`);
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    const pgcode = error?.code ?? 'none';
    const errorType = error?.constructor?.name ?? 'Error';
    console.error(`Role settings failed: step=${step} pgcode=${pgcode} type=${errorType}`);
    throw new Error(`Role settings failed at "${step}" (pgcode=${pgcode}, type=${errorType})`);
  } finally {
    await client.end().catch(() => {});
  }
};
