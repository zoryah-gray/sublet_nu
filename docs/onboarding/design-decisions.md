# Design decisions

This page explains the choices that are not obvious from the code. It does not list what exists (see the [backend](backend.md) and [frontend](frontend.md) references). It is for engineers who want to know why before they change something.

## Architecture

These choices shape the whole system.

### Cognito for identity

The domain check and user creation run inside the sign-in system, before any token exists. Cognito also gives the API one token issuer and means the app stores no passwords. See [ADR 8](../adr/adr_8_authentication_cognito_google.md).

### A separate API between the app and the database

The frontend will reach data through an HTTP API that relays each user's token, not through a database connection from Vercel. See [ADR 12](../adr/adr_12_backend_api_seam.md). The API has no cross-origin (CORS) settings because only Vercel's server should call it, never the browser.

### TypeScript for data Lambdas, Python for identity

API and business logic are TypeScript, while Cognito triggers and identity tooling stay Python. Logic needed by both lives in Postgres functions such as `ensure_user`, so there is one copy. See [ADR 11](../adr/adr_11_lambda_runtime_language.md).

### No NAT gateway and no RDS Proxy

The VPC Lambdas talk only to the database, so they need no route out through a network address translation (NAT) gateway. Current volume does not need the connection pooling that RDS Proxy gives. Revisit as database connections grow.

## API

These choices affect route handlers.

### One Lambda per route group

A table of groups gives each domain its own role, log group and concurrency. Several routes per group need routing inside the Lambda, which is not built. A route entry holds only a method and path, so it cannot switch off the authorizer.

### The stage throttle equals the reservation

The API must answer 429 before Lambda throttles, because a throttled Lambda surfaces as a 5xx. The rate assumes a cold request holds an environment for about 1 s; a slow connect can hold it for up to 13 s. One stage limit works for one group only, so a second group needs per-route limits.

### Two token checks

The authorizer's audience check accepts ID tokens too, so the required `openid` scope is what rejects them. The handler checks `token_use` again and is the only check of `sub` and email.

### One connection per environment

The pool has `max: 1`, so reserved concurrency is also the most connections a group can hold. Raising either without rechecking the database connection limit fails only under real load.

### Logging

The TypeScript Lambdas write to `console` in Lambda's JSON log format, with no logging library. They do so through one function, `log()`, which prints only listed messages and fields, so adding something to the logs is a visible change to those lists. [ADR 14](../adr/adr_14_typescript_lambda_logging.md) compares this with Powertools Logger and says when to reconsider.

## Database and users

These choices affect data and accounts.

### IAM database login

Lambda settings hold no database password. Each permission names one database user on one instance.

### User creation in SQL

`ensure_user` serves both the sign-up trigger and the API. The database also enforces unique `display_name`, so when two sign-ups race, the loser retries with a new name.

### Temporary database errors do not block sign-in

Cognito keeps the user even when the trigger fails, and never reruns it for Google users. So the trigger lets sign-in continue, and each query stops early enough to fit Cognito's 5 s limit. The API and reconciliation repair the missing row.

### Session resolution in three steps

The API looks up the row, creates it if missing, and then checks `deleted_at` separately. `ensure_user` returns a deleted row's id without reviving it, so merging the last two steps would let a deleted user in.

### Derived fields are never stored

Values such as avatar initials are computed when read, so an edit cannot leave them stale.

### A changeable email attribute

Cognito requires attributes mapped from Google to be changeable, or later sign-ins fail. A student's address can also change from `u.northwestern.edu` to `northwestern.edu`. The app exposes no way for a user to edit it, and the sign-up domain check is what limits multiple accounts.

### Account conflicts are refused, not linked

A second identity with an existing email gets an error. See [ADR 10](../adr/adr_10_account_conflict_policy.md).

## Infrastructure

These choices affect CDK stacks.

### Four database credentials

An app bug cannot change the schema, and routine migrations never touch the master password. Reconciliation has its own read-only role because the permanent Lambda must not write, and using the master would need a permanent Secrets Manager endpoint.

### Temporary bootstrap stacks

Reading the master secret needs an extra endpoint and a Lambda that can log in as master. Both exist only for the minutes the job takes. The bootstrap also creates PostGIS, because that needs `rds_superuser`.

### An invoke-only migration runner

No API, schedule or upload can start a schema change. See [ADR 6](../adr/adr_6_migration_tooling.md).

### `allowTo` for database access

`allowTo` creates the security-group rule in the calling stack. `allowFrom` would create it in the Data stack and make a dependency cycle.

### No restriction on the default security group

The CDK option for it adds a Lambda with a log group that never expires. Nothing uses the default security group.

## Frontend

These choices affect the Next.js app.

### The proxy is not the only gate

A Server Action can be called by a direct POST that the proxy's matcher never sees. So every Server Action checks the session itself.

### An explicit matcher list

A rule such as "skip anything ending in `.png`" would let `/profile/<id>.png` skip authentication. The matcher names each skipped location.

### A pinned Next.js version

Some 16.x releases have Proxy-bypass and data-leak advisories that would defeat `proxy.ts`. Keep `next` and `eslint-config-next` pinned together.

### A symlink for `.env.local`

Next.js reads `.env.local` only from `apps/frontend/`, while the backend tools read the one at the repository root. A symlink keeps one file, so nothing drifts.

### Server components and shared types

Pages render on the server, and only interactive parts are client components. Types that cross the frontend and backend line live in `packages/shared`, so replacing mock data should not change page code types. The price histogram is computed on the server so raw listing data stays out of the browser bundle.
