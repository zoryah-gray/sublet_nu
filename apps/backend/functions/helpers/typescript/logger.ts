// The one logger for every TypeScript Lambda. Pass a message string first, never an Error or an object: jsonReplacerFn
// reduces Errors logged as extra arguments, but a first argument is copied field by field (test/handler-conventions.test.ts).
import { Logger } from '@aws-lambda-powertools/logger';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, Context } from 'aws-lambda';

/**
 * Cuts any Error object down to its name and code, dropping message, stack, cause and Postgres detail.
 * Text already copied out of an error is not caught.
 * Input: `_key` (string), `value` (unknown)
 * Returns: `unknown`: `{ name, code }` for an Error, else the value
 */
function reduceError(_key: string, value: unknown): unknown {
  // The toString check also catches an Error from another realm, which fails instanceof.
  if (value instanceof Error || Object.prototype.toString.call(value) === '[object Error]') {
    const { name, code } = value as Error & { code?: unknown };
    return { name, code };
  }
  return value;
}

export const logger = new Logger({ jsonReplacerFn: reduceError });

/**
 * Adds the Lambda context and the API Gateway request id to every log line until endRequestLog.
 * Input: `event` (APIGatewayProxyEventV2WithJWTAuthorizer), `context` (Context)
 * Returns: `void`
 */
export function startRequestLog(event: APIGatewayProxyEventV2WithJWTAuthorizer, context: Context): void {
  logger.addContext(context);
  logger.appendKeys({ api_request_id: event.requestContext?.requestId });
}

/**
 * Drops the per-request keys, which would otherwise carry into the next request on a warm container.
 * Returns: `void`
 */
export function endRequestLog(): void {
  logger.resetKeys();
}
