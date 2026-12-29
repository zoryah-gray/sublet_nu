// The one error type handlers throw for an outcome the caller should see, and the one place that turns it (or anything
// unexpected) into a response. Bodies carry a short machine-readable code only, never a message, email or driver text.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

const SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS = 1;

export type ErrorCode = 'unauthorized' | 'forbidden' | 'account_conflict' | 'service_unavailable' | 'internal_error';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  account_conflict: 409,
  service_unavailable: 503,
  internal_error: 500,
};

export class HttpError extends Error {
  readonly code: ErrorCode;

  // `cause` is never sent to the client.
  constructor(code: ErrorCode, cause?: unknown) {
    super(code, { cause });
    this.code = code;
  }
}

/**
 * Builds a JSON response. Sends no-store on every response: bodies can carry PII and must never be cached.
 * Input: `statusCode` (number), `body` (object), `headers` (Record<string, string>, optional)
 * Returns: `APIGatewayProxyStructuredResultV2`
 */
export function jsonResponse(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return { statusCode: statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body: JSON.stringify(body) };
}

/**
 * Maps a thrown value to a response (any non-HttpError is a 500) and logs one line for it: warn for 4xx, error for 5xx.
 * Input: `err` (unknown), `event` (APIGatewayProxyEventV2WithJWTAuthorizer)
 * Returns: `APIGatewayProxyStructuredResultV2`: the HttpError's status and code
 */
export function errorResponse(err: unknown, event: APIGatewayProxyEventV2WithJWTAuthorizer): APIGatewayProxyStructuredResultV2 {
  const code: ErrorCode = err instanceof HttpError ? err.code : 'internal_error';
  const status = STATUS_BY_CODE[code];
  // Only the type of an unhandled error: its text can hold an email or a row.
  let errorType: string | undefined;
  if (!(err instanceof HttpError)) {
    errorType = err instanceof Error ? err.name : typeof err;
  }
  const { routeKey } = event;
  const apiRequestId = event.requestContext?.requestId;
  if (status >= 500) {
    console.error({ message: 'Request failed', status, errorCode: code, routeKey, apiRequestId, errorType });
  } else {
    console.warn({ message: 'Request failed', status, errorCode: code, routeKey, apiRequestId, errorType });
  }
  const headers: Record<string, string> = code === 'service_unavailable' ? { 'retry-after': String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS) } : {};
  return jsonResponse(status, { error: code }, headers);
}
