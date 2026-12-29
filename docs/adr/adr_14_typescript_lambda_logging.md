# ADR 14: Logging in the TypeScript Lambdas

Title: Logging in the TypeScript Lambdas

Date: 2026-12-28

Status:
**proposed**

## Summary:

Issue and Context:

> The TypeScript Lambdas need log lines that can be traced to one request and that cannot print personal data from an error.

Decision:

> _For the owner._

## Details

### Context and Problem Statement

> `GET /users/me` logged plain strings with `console.log`. A line could not be tied to an API Gateway request, and a logged Postgres error can carry an email in its `message`, `detail` or `cause`. Two CloudWatch metric filters match literal text in these lines, so that text must survive any change. More route groups are planned, each with its own Lambda.

## Considered Options

1. **Powertools for AWS Lambda (TypeScript) Logger**
   - Roadmap
     - One shared logger in `functions/helpers/typescript/logger.ts`, plain functions, no Middy or decorators.
     - `jsonReplacerFn` reduces every Error to its name and code. `startRequestLog` and `endRequestLog` add and reset the request keys.
   - Pros
     - JSON lines with the Lambda context, service name and custom keys, so CloudWatch Logs Insights can filter on fields.
     - Log levels set by environment variable; one place to reduce errors.
   - Cons
     - A dependency to keep current. The `UsersFn` bundle grew by about 82 KB (1,222,176 to 1,304,213 bytes).
     - Each line is about 525 bytes; the same message through `console.log` is about 125 with Lambda's prefix. A successful request writes none of them.
     - About 3 ms more module load time, measured on a laptop; not measured on Lambda.
     - The replacer does not protect an Error passed as the first argument, so a convention test must forbid it.
     - Tests must set `POWERTOOLS_DEV=true` to see the output.
2. **Plain `console.log`**
   - Roadmap
     - Keep the existing calls. Add the request id to each message by hand.
   - Pros
     - No dependency, no bundle growth, easy to test with a spy.
   - Cons
     - Free text: filtering depends on each author's wording.
     - Nothing reduces an Error; every call site must remember to.
     - Passing the request id through the helpers changes their signatures.
3. **Lambda's built-in JSON log format**
   - Roadmap
     - Set `loggingFormat: lambda.LoggingFormat.JSON` in `createApiFunction`; keep `console.*`.
   - Pros
     - No dependency. Lambda adds the timestamp, level and Lambda request id.
     - Log level filtering is a function setting.
   - Cons
     - No API Gateway request id or custom keys without putting them in every message object.
     - A logged Error is serialized with its message and stack, which can carry personal data.
     - Also changes the format of Lambda's own system log lines.

### Decision outcome

> _For the owner._

#### **Chosen option**: _for the owner_, because _for the owner_

### Consequences

> _For the owner._

## Revisit trigger

> _For the owner._

---

## Confirmation

> `test/handler-conventions.test.ts` fails `console.*` and non-literal first arguments in TypeScript Lambda code. `test/functions/logger.test.ts` checks that no email reaches the output and that the alarm text does. The branch that drafted this ADR implements option 1.
