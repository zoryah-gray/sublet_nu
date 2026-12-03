// ============================================================================
// ONE-TIME BOOTSTRAP. Destroy SubletNU-BootstrapMigratorRole-<env> after use.
// ============================================================================
// BootstrapMigratorRoleFn: logs in as the RDS master user once and creates the
// two IAM-auth roles. Everything after this runs as migrator_role through
// MigrationRunnerFn. Invoked once from the console's Test button; the event is ignored.

import { describeError, masterClient, runSteps } from './db-connection.mjs';

// [step label, SQL]. Static SQL only; labels are what gets logged.
// The app_user grant on users is NOT here: users doesn't exist until the first
// migration run, so the add-rds-iam-grant-guard migration grants it instead.
// postgis is created here because CREATE EXTENSION postgis needs rds_superuser,
// which migrator_role deliberately doesn't have.
const STEPS = [
  ['create app_user', 'CREATE ROLE app_user LOGIN'],
  ['grant rds_iam to app_user', 'GRANT rds_iam TO app_user'],
  ['create migrator_role', 'CREATE ROLE migrator_role LOGIN'],
  ['grant rds_iam to migrator_role', 'GRANT rds_iam TO migrator_role'],
  ['grant create on schema public to migrator_role', 'GRANT CREATE ON SCHEMA public TO migrator_role'],
  ['create extension postgis', 'CREATE EXTENSION IF NOT EXISTS postgis'],
];

/**
 * Runs every bootstrap step as master in one transaction.
 * Input: ignored. Output: { completed: step labels }. Throws on any failure (nothing is kept).
 */
export const handler = async () => {
  const client = await masterClient();

  let step = 'connect';
  try {
    await client.connect();
    await runSteps(client, STEPS, (label) => { step = label; });
    const completed = STEPS.map(([label]) => label);
    console.log(`Bootstrap steps applied: ${JSON.stringify(completed)}`);
    console.log('Bootstrap complete');
    return { completed };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    const { pgcode, errorType } = describeError(error);
    console.error(`Bootstrap failed: step=${step} pgcode=${pgcode} type=${errorType}`);
    throw new Error(`Bootstrap failed at "${step}" (pgcode=${pgcode}, type=${errorType})`);
  } finally {
    await client.end().catch(() => {});
  }
};
