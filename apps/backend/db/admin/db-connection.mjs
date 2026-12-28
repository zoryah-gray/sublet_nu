import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readFileSync } from 'fs';
import pg from 'pg';

const CA_BUNDLE_URL = new URL('./rds-global-bundle.pem', import.meta.url);
const MASTER_CONNECT_TIMEOUT_MS = 5000;

/**
 * TLS options for pg, equivalent to psycopg2's sslmode=verify-full in utils.get_db_connection: the server cert must chain to the bundled RDS CA and match the hostname.
 * Returns: pg `ssl` config
 */
export function sslOptions() {
  return {
    ca: readFileSync(CA_BUNDLE_URL, 'utf8'),
    rejectUnauthorized: true,
  };
}

/**
 * A pg client that logs in as the RDS master user with credentials from the RDS-generated secret (DB_SECRET_ARN). One-time stacks only; throws if the secret can't be read.
 * Returns: `pg.Client`: unconnected
 */
export async function masterClient() {
  const response = await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }),
  );
  const { username, password } = JSON.parse(response.SecretString);
  return new pg.Client({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: username,
    password,
    ssl: sslOptions(),
    connectionTimeoutMillis: MASTER_CONNECT_TIMEOUT_MS,
  });
}

/**
 * Runs static [label, sql] steps in one transaction; the caller rolls back on error.
 * Input: `client` (connected pg.Client), `steps` ([label, sql][]), `onStep` (called with the label before each step so the caller can say which failed)
 * Returns: `Promise<void>`
 */
export async function runSteps(client, steps, onStep) {
  await client.query('BEGIN');
  for (const [label, sql] of steps) {
    onStep(label);
    await client.query(sql);
  }
  await client.query('COMMIT');
}

/**
 * The only parts of an error safe to log or return (its message can carry statement text or row values).
 * Input: `error` (unknown)
 * Returns: `{ pgcode, errorType }`
 */
export function describeError(error) {
  return { pgcode: error?.code ?? 'none', errorType: error?.constructor?.name ?? 'Error' };
}
