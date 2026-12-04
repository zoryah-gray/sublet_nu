// The one error type API handlers throw for an outcome the caller should see, and the
// one place that turns it (or anything unexpected) into an HTTP response. Bodies carry
// a short machine-readable code only: never a message, email or driver text.
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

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

  /** Input: the error code, which fixes the HTTP status; the error that caused it, if any (never sent to the client). */
  constructor(code: ErrorCode, cause?: unknown) {
    super(code, { cause });
    this.code = code;
  }
}

/**
 * Builds a JSON response. Input: status, body object, extra headers. Output: API Gateway v2 result.
 * no-store on every response: bodies can carry PII and must never be kept by a cache (ADVERSARIAL_REVIEW.md AR-5).
 */
export function jsonResponse(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body: JSON.stringify(body) };
}

/**
 * Maps a thrown value to a response. Input: anything thrown by a handler.
 * Output: the HttpError's status and code; any other error is a 500 and only its type is logged.
 */
export function errorResponse(err: unknown): APIGatewayProxyStructuredResultV2 {
  if (err instanceof HttpError) {
    const headers: Record<string, string> = err.code === 'service_unavailable' ? { 'retry-after': String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS) } : {};
    return jsonResponse(STATUS_BY_CODE[err.code], { error: err.code }, headers);
  }
  console.log(`Unhandled error: ${err instanceof Error ? err.name : typeof err}`);
  return jsonResponse(500, { error: 'internal_error' satisfies ErrorCode });
}
