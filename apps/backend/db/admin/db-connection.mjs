import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readFileSync } from 'fs';
import pg from 'pg';

const CA_BUNDLE_URL = new URL('./rds-global-bundle.pem', import.meta.url);
const MASTER_CONNECT_TIMEOUT_MS = 5000;

/**
 * TLS options for pg, equivalent to psycopg2's sslmode=verify-full in utils.get_db_connection:
 * the server cert must chain to the bundled RDS CA and match the hostname.
 * Output: pg `ssl` config.
 */
export function sslOptions() {
  return {
    ca: readFileSync(CA_BUNDLE_URL, 'utf8'),
    rejectUnauthorized: true,
  };
}

/**
 * A pg client that logs in as the RDS master user, with the credentials read from
 * the RDS-generated secret (DB_SECRET_ARN). For the one-time stacks only.
 * Output: unconnected pg.Client. Throws if the secret can't be read.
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
 * Runs static [label, sql] steps in one transaction; nothing is kept if one fails.
 * Input: connected client, steps, onStep(label) called before each step so the
 * caller can say which one failed. The caller rolls back on error.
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
 * The only parts of an error that are safe to log or return: its message can
 * carry statement text or row values. Input: any thrown value. Output: { pgcode, errorType }.
 */
export function describeError(error) {
  return { pgcode: error?.code ?? 'none', errorType: error?.constructor?.name ?? 'Error' };
}
