# Backend reference

This page lists what exists in `apps/backend/` and where it is. It holds no how-to steps (see the [backend README](../../apps/backend/README.md)) and few reasons (see [design decisions](design-decisions.md)).

`apps/backend/` holds the AWS Cloud Development Kit (CDK) app in TypeScript, the Lambda functions (Python 3.12 and TypeScript), and the Postgres schema and migrations.

## Stacks

Every stack deploys to `us-east-2`. `<env>` is `dev` or `prod`. `dev` is deployed by continuous integration (CI) on each merge to `main`. `prod` is not deployed.

The permanent stacks are:

| Stack                       | Holds                                                                                                     | File                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `BackendStack`              | Account-wide alerts topic (Simple Notification Service)                                                  | [budget-alerts-stack.ts](../../apps/backend/lib/budget-alerts-stack.ts) |
| `SubletNU-Data-<env>`       | Virtual private cloud (VPC) with 2 isolated subnets and no NAT gateway; RDS Postgres 17 on `db.t4g.micro` | [data-stack.ts](../../apps/backend/lib/data-stack.ts)                   |
| `SubletNU-Auth-<env>`       | Cognito user pool, Google sign-in, app clients, 3 trigger Lambdas, utils layer                            | [auth-stack.ts](../../apps/backend/lib/auth-stack.ts)                   |
| `SubletNU-Migration-<env>`  | `MigrationRunnerFn`                                                                                       | [migration-stack.ts](../../apps/backend/lib/migration-stack.ts)         |
| `SubletNU-Api-<env>`        | HTTP API, JSON Web Token (JWT) authorizer, `UsersFn`                                                      | [api-stack.ts](../../apps/backend/lib/api-stack.ts)                     |
| `SubletNU-Monitoring-<env>` | Monitoring                                                                         | [monitoring-stack.ts](../../apps/backend/lib/monitoring-stack.ts)       |
| `SubletNU-Reconcile-<env>`  | `UsersSubsListFn`                                                                                         | [reconcile-stack.ts](../../apps/backend/lib/reconcile-stack.ts)         |

The one-time stacks exist only while you use them. Each one is synthesized only with its `-c` flag, so CI never creates it. `SubletNU-BootstrapMigratorRole` has been run and removed.

| Stack                                  | Flag                        | What it does                               |
| -------------------------------------- | --------------------------- | ------------------------------------------ |
| `SubletNU-BootstrapMigratorRole-<env>` | `-c bootstrapMigrator=true` | Creates `app_user` and `migrator_role`     |
| `SubletNU-TestUserReset-dev`           | `-c testUserReset=true`     | Deletes one test user by email. `dev` only |

Their files are in [lib/one-time-stacks](../../apps/backend/lib/one-time-stacks/). Destroy a one-time stack before you remove it from [bin/backend.ts](../../apps/backend/bin/backend.ts).

## Functions

The permanent Lambda functions are below. "VPC" means the function runs in the isolated subnets with outbound traffic to the database only.

| Function               | Handler                                                                              | Runs when                       | Memory, timeout | VPC | Database role      |
| ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------- | --------------- | --- | ------------------ |
| `AuthDomainFn`         | [pre_sign_up.py](../../apps/backend/functions/auth/pre_sign_up.py)                   | Cognito PreSignUp               | default, 3 s    | No  | None               |
| `ProvisionUserFn`      | [post_confirmation.py](../../apps/backend/functions/auth/post_confirmation.py)       | Cognito PostConfirmation        | 1024 MB, 5 s    | Yes | `app_user`         |
| `PreTokenGenerationFn` | [pre_token_generation.py](../../apps/backend/functions/auth/pre_token_generation.py) | Every sign-in and token refresh | default, 3 s    | No  | None               |
| `UsersFn`              | [get-users-me.ts](../../apps/backend/functions/users/get-users-me.ts)                | `GET /users/me`                 | 512 MB, 15 s    | Yes | `app_user`         |
| `MigrationRunnerFn`    | [migration-runner.mjs](../../apps/backend/db/admin/migration-runner.mjs)             | Manual invoke only              | 512 MB, 5 min   | Yes | `migrator_role`    |
| `UsersSubsListFn`      | [users_subs_list.py](../../apps/backend/functions/reconcile/users_subs_list.py)      | `reconcile-users.sh`            | 256 MB, 15 s    | Yes | `reconcile_reader` |

Runtimes are Python 3.12 for `.py`, Node.js 22 for `UsersFn` and Node.js 24 for `.mjs`. All are x86_64.

## API routes

The API is a table of route groups in `API_ROUTE_GROUPS` in [api-stack.ts](../../apps/backend/lib/api-stack.ts). Each group is one Lambda, built by `createApiFunction` in the same file.

| Group   | Route           | Handler                                                               | Reserved concurrency |
| ------- | --------------- | --------------------------------------------------------------------- | -------------------- |
| `users` | `GET /users/me` | [get-users-me.ts](../../apps/backend/functions/users/get-users-me.ts) | 10                   |

Each group has one route today. A group has one handler and nothing dispatches on the route, so a second route in a group would run the first route's code.

To add a route:

1. Write the handler in `functions/<domain>/`. Copy the shape of `get-users-me.ts`.
2. Add a new group to `API_ROUTE_GROUPS` with that handler and the route.
3. Add per-route throttle limits and check the [connection limits](#limits).

[handler-conventions.test.ts](../../apps/backend/test/handler-conventions.test.ts) fails a handler that does not do all of these:

- call `startRequestLog` before `try` and `endRequestLog` in `finally`
- call `requireAccessToken(event)` first
- get its connection from `getPool()` inside `withConnectionRetry`
- log only a literal, template or constant message

## Shared code

Shared handler code is in [functions/helpers](../../apps/backend/functions/helpers/), split by language. TypeScript code shared by handlers is in [functions/helpers/typescript](../../apps/backend/functions/helpers/typescript/):

| File                      | Holds                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `require-access-token.ts` | Checks the token type, `sub` and email. **This is the JWT check inside the Lambda** |
| `resolve-session.ts`      | Finds or creates the caller's `users` row and refuses a deleted one                 |
| `connection-retry.ts`     | One retry after a lost connection; `STATEMENT_TIMEOUT_MS`                           |
| `http-error.ts`           | Error codes, status codes and JSON responses                                        |
| `logger.ts`               | The one Powertools Logger and the per-request keys                                  |

Other shared code is here:

| Path                                                                                      | Holds                                                                                                                              |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [db/pool.ts](../../apps/backend/db/pool.ts)                                               | The one Postgres pool (`max: 1`), IAM login, TLS check. IAM is AWS Identity and Access Management; TLS is Transport Layer Security |
| [functions/helpers/python/utils.py](../../apps/backend/functions/helpers/python/utils.py) | Python layer: database connection, IAM token, RDS certificate bundle                                                               |
| [lib/runtime-constants.ts](../../apps/backend/lib/runtime-constants.ts)                   | Values used by both CDK and Lambda code: log strings, reserved concurrency, connect timeout                                      |
| [lib/lambda-helpers.ts](../../apps/backend/lib/lambda-helpers.ts)                         | Log groups, Python bundling, layer copies                                                                           |
| [packages/shared/src](../../packages/shared/src/)                                         | Types and helpers shared with the frontend, including `avatarInitials`                                                             |

## Database

The database files are:

| Path                                                   | Holds                                                     |
| ------------------------------------------------------ | --------------------------------------------------------- |
| [db/migrations](../../apps/backend/db/migrations/)     | node-pg-migrate files, raw SQL                            |
| [db/schema.sql](../../apps/backend/db/schema.sql)      | Hand-kept snapshot of the schema                          |
| [db/erd.md](../../apps/backend/db/erd.md)              | Entity diagram                                            |
| [db/repositories](../../apps/backend/db/repositories/) | Sublet search and campus checks. No Lambda calls them yet |
| [db/admin](../../apps/backend/db/admin/)               | Node Lambdas that migrate and set up roles                |
| [db/seeds](../../apps/backend/db/seeds/)               | Local seed data                                           |

The tables are `campuses`, `campus_coordinate_bounds`, `users`, `sublets`, `sublet_images`, `sublet_videos`, `academic_calendar`, `favorites`, `match_requests`, `message_threads`, `messages`, `message_media`, `thread_read_state` and `notifications`.

## The path of one request

This is `GET /users/me`. Today only tests and the live API test call it.

```mermaid
sequenceDiagram
  participant Caller
  participant API as HTTP API
  participant Fn as UsersFn
  participant DB as RDS
  Caller->>API: GET /users/me with access token
  API->>API: JWT authorizer: signature, issuer, expiry, client, openid scope
  API->>Fn: event with verified claims
  Fn->>Fn: requireAccessToken
  Fn->>DB: find users row by sub
  opt no row
    Fn->>DB: ensure_user()
  end
  Fn->>DB: read own row by id
  Fn-->>Caller: 200 User
```

The steps are:

1. The API's JWT authorizer verifies the token. It is set for the whole API in [api-stack.ts](../../apps/backend/lib/api-stack.ts). A bad token gets 401 and no Lambda runs. An ID token gets 403 because it has no `openid` scope.
2. [get-users-me.ts](../../apps/backend/functions/users/get-users-me.ts) starts the request log and calls `requireAccessToken`.
3. `getPool()` returns the pooled connection. A new one logs in with an IAM token over TLS.
4. `resolveSession` looks the user up by `sub`. With no row, it calls `ensure_user()`. It then refuses a soft-deleted row with 403.
5. The handler reads the row by the `users.id` that step 4 returned, in SQL.
6. The response is JSON with `cache-control: no-store`.

The errors a caller can get are:

| Status | Code                  | When                                                                                 |
| ------ | --------------------- | ------------------------------------------------------------------------------------ |
| 401    | `unauthorized`        | Not an access token, bad `sub`, or no email                                          |
| 403    | `forbidden`           | Deleted account, or no campus for the email domain                                   |
| 409    | `account_conflict`    | Another account holds the email ([ADR 10](../adr/adr_10_account_conflict_policy.md)) |
| 503    | `service_unavailable` | Lost connection or database contention; has `retry-after`                            |
| 500    | `internal_error`      | Anything else                                                                        |

## Sign-in

Sign-in uses Google through Cognito with Proof Key for Code Exchange (PKCE).

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Next.js app
  participant C as Cognito
  participant G as Google
  participant T as Trigger Lambdas
  participant DB as RDS
  B->>C: 1. /oauth2/authorize (code_challenge, identity_provider=Google)
  C->>G: 2. redirect to Google consent (openid email profile)
  G->>C: 3. /oauth2/idpresponse with Google's code
  Note over C,T: first sign-in only
  C->>T: PreSignUp: verified email on an allowed domain?
  C->>T: PostConfirmation
  T->>DB: ensure_user(sub, email, full_name)
  C->>A: 4. /api/auth/callback/cognito?code=...
  A->>C: /oauth2/token (code + code_verifier)
  A->>B: session cookies, then /browse
```

The triggers behave as follows:

- **`AuthDomainFn`** fails closed. It rejects a sign-up when `ENVIRONMENT` is missing or unknown, the provider is not Google, `email_verified` is not `true`, or the domain is not allowed. `prod` allows `northwestern.edu` and any subdomain such as `u.` or `alum.`. `dev` allows exactly `gmail.com`.
- **`ProvisionUserFn`** takes `full_name` from Google's `name` claim (or given and family name), else NULL, and calls `ensure_user`. That function picks the campus from the email domain and builds a unique `display_name`. It is idempotent on `cognito_sub`.
  - A temporary database error (connect failure, timeout, deadlock) lets sign-in continue without a row. The API or reconciliation repairs it.
  - Any other error blocks sign-in: another account holds the email, no campus matches, or something unexpected.
- **`PreTokenGenerationFn`** adds email and name to the access token.

Callback and logout URLs follow the environment: `http://localhost:3000` for `dev`, `https://sublet-nu.vercel.app` for `prod`. The callback is the code-exchange route, never `/browse`.

## Roles, limits and settings

This section lists database roles, limits and token lifetimes.

### Database roles

Each role has one job:

| Role                | Can                                                      | Used by                      |
| ------------------- | -------------------------------------------------------- | ---------------------------- |
| `app_user`          | `SELECT, INSERT` on `users`                              | `ProvisionUserFn`, `UsersFn` |
| `reconcile_reader`  | `SELECT (cognito_sub, deleted_at)` on `users`            | `UsersSubsListFn`            |
| `migrator_role`     | `CREATE` on schema `public`; owns what migrations create | `MigrationRunnerFn`          |
| Master (`postgres`) | Everything                                               | The one-time stacks only     |

Each Lambda's `rds-db:connect` permission names one role on this one instance.

### Limits

The limits are:

| Setting                                                                               | Value                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------- |
| `UsersFn` reserved concurrency                                                        | 10                                          |
| Planned split (provisional until all routes exist)                                    | sublets 15, users 10, favorites 5 |
| API throttle, whole stage                                                             | 10 requests/s, burst 10                     |
| Connect timeout, TypeScript Lambdas                                                   | 8 s                                         |
| Connect timeout, `ProvisionUserFn` / `UsersSubsListFn`                                | 4 s / 10 s                                  |
| `app_user` `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` | 5 s, 2 s, 10 s                              |

### Token lifetimes

Access and ID tokens last 1 hour. The refresh token lasts 5 days. The `dev`-only `ApiTestClient` refresh token lasts 30 days.

### Environment variables

`UsersFn` gets `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME`, `POWERTOOLS_SERVICE_NAME` (the group name), `POWERTOOLS_LOG_LEVEL` (`INFO`) and `POWERTOOLS_LOGGER_LOG_EVENT` (`false`). CDK needs `environment` (`dev` or `prod`) and `alertEmail`; neither has a default.

## Security controls

The table lists each control and where it is.

| Control                                                                                                                                 | Where                                     |
| --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Database TLS `verify-full` with the RDS certificate bundle                                                                              | `utils.get_db_connection`, `db/pool.ts`   |
| The certificate bundle is committed despite the `*.pem` ignore rule                                                                     | `.gitignore`                              |
| No database error text in Python logs; only `pgcode` and constraint name                                                                | `post_confirmation.py`                    |
| TypeScript logs reduce every Error to name and code; event logging is off                                                               | `logger.ts`, `api-stack.ts`               |
| Migration and bootstrap logs hold names and `pgcode` only, and a failure throws a fresh error                                           | `db/admin/`                               |
| Separate database roles, each scoped by `rds-db:connect`                                                                                | CDK stacks                                |
| The migration runner cannot read the master secret (no `secretsmanager:*`)                                                              | `migration-stack.ts`                      |
| The migration runner has no event source; a manual invoke through the `DbMigrationRunnerInvoker` role runs it, and the event is ignored | `migration-stack.ts`                      |
| App client allows only `ALLOW_REFRESH_TOKEN_AUTH`                                                                                       | `auth-stack.ts`                           |
| Token revocation on; user-existence errors hidden; no account recovery                                                                  | `auth-stack.ts`                           |
| User pool deletion protection in `prod`                                                                                                 | `auth-stack.ts`                           |
| Only this user pool can invoke the triggers                                                                                             | CDK-generated `AWS::Lambda::Permission`   |
| JWT authorizer on the whole API, then `requireAccessToken` in every handler                                                             | `api-stack.ts`, `require-access-token.ts` |
| The caller is the token, never a request field                                                                                          | `resolve-session.ts`                      |
| API responses are `no-store` and carry a short code only                                                                                | `http-error.ts`                           |
| No local junk (`__pycache__`, `*.pyc`, `.DS_Store`) in Lambda zips                                                                      | `lambda-helpers.ts`, `auth-stack.ts`      |
| Region pinned to `us-east-2`; `cdk.context.json` is committed                                                                           | `bin/backend.ts`                          |

Known and accepted: `npm audit --omit=dev` lists `minimatch` and `brace-expansion` bundled in `aws-cdk-lib`. They run only at synth time on a developer or CI machine, and there is no upstream fix yet.

## Tests

The tests are:

| What                                                   | Where                                                                                       | Runs                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| PreSignUp domain gate                                  | `test/functions/test_pre_sign_up.py`                                                        | CI, pytest                                                                        |
| PostConfirmation against local Postgres                | `test/functions/test_post_confirmation.py`                                                  | CI, pytest; needs `DATABASE_URL`                                                  |
| Pre Token Generation                                   | `test/functions/test_pre_token_generation.py`                                               | CI, pytest                                                                        |
| Access-token check                                     | `test/functions/require-access-token.test.ts`                                               | CI, jest                                                                          |
| Session resolution                                     | `test/db/resolve-session.db.test.ts`                                                        | CI, jest with database                                                            |
| `GET /users/me`, including **a deleted user**          | [get-users-me.db.test.ts](../../apps/backend/test/db/get-users-me.db.test.ts)               | CI, jest with database                                                            |
| Logger output and privacy                              | `test/functions/logger.test.ts`                                                             | CI, jest                                                                          |
| Handler and log conventions                            | `test/handler-conventions.test.ts`                                                          | CI, jest                                                                          |
| Stacks and shared strings                               | `test/api-stack.test.ts`, `test/monitoring-stack.test.ts`, `test/runtime-constants.test.ts` | CI, jest                                                                          |
| Deployed API: bad and ID tokens never reach the Lambda | `scripts/api-smoke.sh`                                                                      | By hand after an API deploy                                                       |
| Real Cognito and RDS                                   | `test/integration/test_auth_sandbox.py`                                                     | By hand, `SUBLETNU_SANDBOX=1`                                                     |
| Deployed `GET /users/me` with real tokens              | `test/integration/test_api_live.py`                                                         | CI after each deploy (`live-api-test` job), or by hand with `SUBLETNU_LIVE_API=1` |
| Browser route guards                                   | `apps/frontend/e2e/auth.spec.ts`                                                            | By hand                                                                           |

Paths without `apps/` are under `apps/backend/`. Commands are in the [backend README](../../apps/backend/README.md#tests).
