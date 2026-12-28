// The one Postgres pool for every TypeScript Lambda: use getPool(), never `new Pool()`.
// max: 1 means one connection per execution environment, so a function holds at most its reservedConcurrentExecutions.
// That sum across every VPC Lambda (plus the Python triggers) must stay under DB_CONNECTIONS_ALARM (lib/monitoring-stack.ts,
// 60); raising `max` or a reservation without redoing it fails silently until real load exhausts RDS's connections.
// statement_timeout (5 s) and lock_timeout (2 s) are role-level settings on app_user, so none are set here.
import { readFileSync } from 'fs';
import * as path from 'path';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { logger } from '../functions/helpers/typescript/logger';
import { CONNECT_TIMEOUT_MS } from '../lib/runtime-constants';

const IDLE_TIMEOUT_MS = 30_000;
// Amazon's public RDS root CAs; the bundle step in lib/api-stack.ts copies the file next to the handler.
const CA_BUNDLE_FILE = 'rds-global-bundle.pem';

let pool: Pool | undefined;

/**
 * Reads a required environment variable; throws without echoing any value.
 * Input: `name` (string)
 * Returns: `string`
 */
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

/**
 * The shared pool, created on first use at module scope so a warm container reuses its connection. The password is an IAM auth token (new per connect, valid 15 min); the server certificate and hostname are verified so the token never goes to an impostor.
 * Returns: `Pool`: the same one on every call in a container
 */
export function getPool(): Pool {
  if (pool) {
    return pool;
  }
  const host = requireEnv('DB_HOST');
  const port = Number(requireEnv('DB_PORT'));
  const user = requireEnv('DB_USER');
  const region = requireEnv('AWS_REGION');
  const signer = new Signer({ hostname: host, port, username: user, region });
  pool = new Pool({
    host,
    port,
    user,
    database: requireEnv('DB_NAME'),
    password: () => signer.getAuthToken(),
    ssl: { ca: readFileSync(path.join(__dirname, CA_BUNDLE_FILE), 'utf8'), rejectUnauthorized: true },
    max: 1,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
  });
  // An idle connection the server closes emits 'error'; unhandled, it would crash the container.
  pool.on('error', (err) => logger.warn(`Pool idle client error: ${err.name}`));
  return pool;
}
