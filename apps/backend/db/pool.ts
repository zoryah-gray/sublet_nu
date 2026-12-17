// The ONE Postgres pool for every TypeScript Lambda. Import getPool(); never `new Pool()`.
//
// max: 1 means one connection per Lambda execution environment, so the most connections
// a function can hold is its reservedConcurrentExecutions. The sum of reserved
// concurrency across every VPC Lambda that imports this, plus the Python triggers, must
// stay under DB_CONNECTIONS_ALARM (lib/monitoring-stack.ts, 60). Raising `max` or a
// function's reservedConcurrentExecutions without redoing that sum fails silently, with
// no error until real load exhausts RDS's connection limit. UsersFn: 10.
//
// The pool lives at module scope so a warm container reuses its connection. statement_timeout
// (5 s) and lock_timeout (2 s) are role-level settings on app_user, so there are none here.
import { readFileSync } from 'fs';
import * as path from 'path';
import { Signer } from '@aws-sdk/rds-signer';
import { Pool } from 'pg';
import { CONNECT_TIMEOUT_MS } from '../lib/runtime-constants';

const IDLE_TIMEOUT_MS = 30_000;
// Amazon's public RDS root CAs; the bundle step in lib/api-stack.ts copies the file next to the handler.
const CA_BUNDLE_FILE = 'rds-global-bundle.pem';

let pool: Pool | undefined;

/** Reads a required environment variable. Input: its name. Throws without echoing any value. */
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

/**
 * The shared pool, created on first use. Output: the same Pool on every call in a container.
 * Connections use an IAM auth token as the password (a new one per connect, valid 15 min)
 * and verify the server certificate and hostname, so the token never goes to an impostor.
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
  pool.on('error', (err) => console.log(`Pool idle client error: ${err.name}`));
  return pool;
}
