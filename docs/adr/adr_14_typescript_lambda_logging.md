# ADR 14: Logging in the TypeScript Lambdas

Title: Logging in the TypeScript Lambdas

Date: 2026-12-28

Status:
**accepted** (2026-12-29)

## Summary:

Issue and Context:

> The TypeScript Lambdas need log lines that can be traced to one request and that cannot print personal data from an error.

Decision:

> Use Lambda's built-in JSON log format with `console`. Move to Powertools Logger later if debugging in production calls for it.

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
     - No API Gateway request id on every line. Tracing a failed request from its response takes two searches: one for the API Gateway id, then one for the Lambda request id on that line.
     - Custom fields are searchable only when the call passes one object. `console.info('text', { id })` flattens the object into the message text.
     - A logged Error is serialized with its message and stack, which can carry personal data.
     - Also changes the format of Lambda's own system log lines.

### Decision outcome

#### **Chosen option**: 3, Lambda's built-in JSON log format, because it needs less upkeep and gives me what I need today

> I was leaning towards Powertools to help with debugging and to check that the routes I build work as I expect. Tests do that second job. For debugging, the main thing Powertools would add right now is finding a failed request in one search instead of two. I won't know whether that matters until I am building and debugging the routes.
>
> That is not enough to justify what it costs to keep: another dependency, and starting and ending a request log in every handler. It does not settle the personal data problem either. With any of the three options, a raw error can still print an email, so the protection has to come from our own convention test.

### Consequences

> - Good: no logging dependency, a smaller bundle, and no start and end calls to remember in each route.
> - Good: moving to Powertools later is a contained change, because log calls stay short and follow one convention.
> - Bad: tracing a failed request takes two searches.
> - Bad: no buffered debug lines, which would help most with bugs that only show up intermittently.
> - Neutral: keeping personal data out of logs still depends on the convention and privacy tests.

## Revisit trigger

> Reconsider Powertools Logger when any of these happens:
>
> - Production has a lot of bugs, or debugging it becomes frequent.
> - A race condition or other intermittent bug shows up that the logs cannot explain.
> - One action spans several services, such as the planned SQS notification flow.

---

## Confirmation

> Log calls go through `functions/helpers/typescript/log.ts`, which prints only listed messages and fields; `test/functions/logging.test.ts` fails other code that calls `console`. `test/functions/logging.test.ts` checks that no email reaches the output and that the alarm text does. `test/api-stack.test.ts` checks that every API Lambda uses the JSON log format. PR #19 first implemented option 1 and replaced it with option 3 before merging.
