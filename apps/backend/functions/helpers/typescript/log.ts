// The only place TypeScript Lambda code writes to console (test/functions/logging.test.ts). Nothing scrubs a line later
// (ADR 14), so only the messages and fields listed here can be printed. To log something new, add it to these lists.
import type { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../../../lib/runtime-constants';

// CloudWatch alarms match the text of the two imported messages.
type LogMessage =
  | typeof PROVISIONING_DB_ERROR_LOG
  | `Provisioning unique violation: ${typeof EMAIL_CONFLICT_LOG}`
  | 'Provisioning refused: no campus for the email domain'
  | 'user-provisioned-by-api'
  | 'Session resolution failed'
  | 'Session query failed'
  | 'Request failed'
  | 'Retrying once after connection loss'
  | 'Connection loss with no time left to retry'
  | 'Pool idle client error';

// Ids, codes and flags. Never a field that holds a person's details or an error's text.
const ALLOWED_FIELDS = [
  'sub',
  'conflicting_sub',
  'old_row_deleted',
  'status',
  'errorCode',
  'routeKey',
  'apiRequestId',
  'errorType',
  'code',
  'pgcode',
  'constraint',
  'transient',
] as const;

export type LogFields = Partial<Record<(typeof ALLOWED_FIELDS)[number], string | number | boolean>>;

/**
 * Writes one log object. Copies only allowed fields, so a wider object such as the token claims cannot carry others, and removes any text that looks like an email.
 * Input: `level` ('info' | 'warn' | 'error'), `message` (LogMessage), `fields` (LogFields, optional)
 * Returns: `void`
 */
export function log(level: 'info' | 'warn' | 'error', message: LogMessage, fields: LogFields = {}): void {
  const line: Record<string, unknown> = { message };
  for (const name of ALLOWED_FIELDS) {
    const value = fields[name];
    if (value !== undefined) line[name] = typeof value === 'string' && value.includes('@') ? '[removed]' : value;
  }
  console[level](line);
}
