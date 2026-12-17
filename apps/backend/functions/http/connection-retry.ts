// Connection loss (ADVERSARIAL_REVIEW.md AR-1): a warm container's pooled connection can be
// dead on arrival after an RDS reboot, maintenance, failover or a frozen container's socket
// timing out. One retry on a fresh connection turns that into a normal response. Lock and
// statement timeouts are NOT connection loss: they are returned as 503 for the client to retry.
import { DatabaseError } from 'pg';
import { CONNECT_TIMEOUT_MS } from '../../lib/runtime-constants';
import { HttpError } from './http-error';

// admin_shutdown, crash_shutdown, cannot_connect_now; class 08 is "connection exception".
const CONNECTION_LOSS_SQLSTATES = new Set(['57P01', '57P02', '57P03']);
const CONNECTION_EXCEPTION_CLASS = '08';
// Not a DatabaseError: the driver or socket failed before Postgres answered.
const NETWORK_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE']);
const NETWORK_ERROR_MESSAGES = ['timeout exceeded when trying to connect', 'Connection terminated', 'Client has encountered a connection error'];
// app_user's role-level statement_timeout on RDS.
const STATEMENT_TIMEOUT_MS = 5000;
// A retry is only started if a whole worst-case attempt (connect, then one statement at its
// timeout) still fits before Lambda kills the invocation (ADVERSARIAL_REVIEW.md AR-16).
export const RETRY_MIN_REMAINING_MS = CONNECT_TIMEOUT_MS + STATEMENT_TIMEOUT_MS;

/** Whether an error means the connection is gone (worth one retry on a new one). Input: anything thrown. */
export function isConnectionLoss(err: unknown): boolean {
  if (err instanceof HttpError) {
    return isConnectionLoss(err.cause);
  }
  if (err instanceof DatabaseError) {
    return err.code !== undefined && (CONNECTION_LOSS_SQLSTATES.has(err.code) || err.code.startsWith(CONNECTION_EXCEPTION_CLASS));
  }
  // Duck-typed, not instanceof Error: errors from Node's own net module can come from another realm.
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const { code, message } = err as { code?: unknown; message?: unknown };
  return (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) || (typeof message === 'string' && NETWORK_ERROR_MESSAGES.some((m) => message.includes(m)));
}

/**
 * Runs a handler's database section, and once more if the first attempt lost its connection.
 * Input: the work (it must be safe to repeat: reads, ensure_user); the Lambda's remaining time.
 * Output: its result. Connection loss with too little time left for a full retry, or a
 * second connection loss, becomes HttpError('service_unavailable'), a typed 503 the client
 * can retry, rather than Lambda's own timeout. Anything else is rethrown as is.
 */
export async function withConnectionRetry<T>(work: () => Promise<T>, remainingMs: () => number): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (!isConnectionLoss(err)) {
      throw err;
    }
    if (remainingMs() < RETRY_MIN_REMAINING_MS) {
      console.log('Connection loss with no time left to retry');
      throw err instanceof HttpError ? err : new HttpError('service_unavailable', err);
    }
    console.log('Retrying once after connection loss');
  }
  try {
    return await work();
  } catch (err) {
    if (isConnectionLoss(err) && !(err instanceof HttpError)) {
      throw new HttpError('service_unavailable', err);
    }
    throw err;
  }
}
