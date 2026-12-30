# SubletNU backend

This page covers how to work on and operate the backend: the local database, tests, deploys, migrations, the live-test token and erasing a user. It does not list what exists (see the [backend reference](../../docs/onboarding/backend.md)). It is for engineers who run or deploy the backend.

The AWS Cloud Development Kit (CDK) app and the Postgres schema live here. `cdk.json` tells the CDK command-line tool how to run the app.

## Commands

Run these in `apps/backend/`:

- `npm run build`: compile TypeScript
- `npm run watch`: compile on change
- `npm run typecheck`: type check only
- `npm test`: jest tests (needs `DATABASE_URL`, see [Local database](#local-database))
- `npx cdk synth`, `npx cdk diff`: build templates, or compare them with what is deployed

Every `cdk` command needs `-c environment=dev` (or `prod`) and `-c alertEmail=you@example.com`, or the `ENVIRONMENT` and `ALERT_EMAIL` variables.

## Local database

Migrations live in `db/migrations/` and are applied by
[node-pg-migrate](https://salsita.github.io/node-pg-migrate/) (see
`docs/adr/adr_6_migration_tooling.md`). `db/schema.sql` is a hand-maintained
snapshot of the schema after the latest migration. Keep it in sync.

**Rule:** migrations use `pgm.sql(...)` only, never `pgm.createTable()` or any
other DSL call.

### First-time setup

Run these from the repository root.

1. Copy the keys from `.env.example` into `.env.local`. Generate the password
   with `openssl rand -hex 24` (hex, because base64 characters like `/` break
   `DATABASE_URL`). `DATABASE_URL` is required: node-pg-migrate and jest run on
   your machine, not in a container, so they can't use the URL docker-compose
   builds for the `dev` container (its host `db` only resolves on the compose
   network). Write it in terms of the other keys so the password lives in one
   place — `source` expands it (and set `POSTGRES_PORT=5432`, which compose
   also uses for the published port; if it's missing the URL has no port):
   `DATABASE_URL=postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@localhost:${POSTGRES_PORT}/${POSTGRES_DB}`
2. Start Postgres: `docker compose --env-file .env.local up -d db`
3. Load the env into your shell (**every new terminal**, before any command in
   the table below): `set -a && source .env.local && set +a`
4. Run the migrations and tests:

| Command | What it does |
| --- | --- |
| `npm run migrate:up -w apps/backend` | apply every pending migration |
| `npm run migrate:down -w apps/backend` | revert the most recent migration |
| `npm run migrate:down:all -w apps/backend` | revert every migration (`down 0 --timestamp`) |
| `npm run migrate:create -w apps/backend -- <name>` | new `.mjs` migration from the template |
| `npm test -w apps/backend` | jest, including the DB tests in `test/db/` (the pressure suite runs alone, last) |

`docker compose down` keeps the data volume; `docker compose down -v` wipes it.

The `db` service runs `postgis/postgis:17-3.5-alpine` (Postgres 17 + PostGIS
3.5, matching RDS). PostGIS is available but **not installed** — migrations
enable it, as they must on RDS. The image is amd64-only, so on Apple Silicon it
runs under Rosetta: plan shapes and `Buffers:` counts are reliable, absolute
milliseconds are not.

### Query analysis (EXPLAIN ANALYZE)

Unlike the migration and test commands above, **these three** don't need
`.env.local` sourced: psql runs inside the `db` container, which already has
`POSTGRES_USER` / `POSTGRES_DB`. The database still needs its schema first —
`db:seed` fails with `relation "users" does not exist` on a fresh volume until
the migrations have run.

| Command | What it does |
| --- | --- |
| `npm run db:psql -w apps/backend` | interactive psql in the `db` container |
| `npm run db:seed -w apps/backend` | load `db/seeds/seed-browse.sql`: ~5,000 reproducible sublets (re-runnable; only replaces its own `@seed.subletnu.invalid` rows), then `ANALYZE` |
| `npm run db:run -w apps/backend -- <file.sql>` | pipe any SQL file through psql, output to the terminal |
| `npm run db:run -w apps/backend -- <file.sql> <out.txt>` | same, stdout + stderr written to `<out.txt>` (for before/after diffs) |

- File paths resolve from where you ran npm (usually the repo root), falling
  back to `apps/backend/`.
- Pass the output path as the second argument rather than redirecting with
  `>`: without `--silent`, npm prints its own header to stdout, which would end
  up in the file.
- psql runs with `-X` (ignores `~/.psqlrc`, so output stays diffable) and
  `ON_ERROR_STOP` (first failing statement aborts with a non-zero exit).
- A different seed size: `docker compose exec -T db sh -c 'psql -X -v ON_ERROR_STOP=1 -v rows=50000 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < apps/backend/db/seeds/seed-browse.sql`.
  At 5,000 rows `sublets` is only ~384 heap pages, so the planner correctly
  seq-scans unselective predicates; larger sizes move the crossover points.
- Committed EXPLAIN output lives in `db/explain/`.

## Tests

Run the TypeScript tests with `npm test -w apps/backend`. It runs every suite in parallel except `session-pressure.db.test.ts`, which then runs alone (`npm run test:pressure`): it saturates `users` writes under a 2 s `lock_timeout` and fails at random when other suites share the database. A bare `npx jest` runs everything at once and can fail at random.

Run the Python tests from `apps/backend/`:

```sh
pip install -r requirements-dev.txt
python -m pytest
```

After an API deploy, `scripts/api-smoke.sh` checks that rejected tokens never reach the Lambda. Its header lists the variables it needs.

## Deploy

Continuous integration (CI) deploys `dev` on every merge to `main`: it runs `cdk diff`, then `cdk deploy --all --require-approval never`, then the live API test ([ci-backend.yml](../../.github/workflows/ci-backend.yml)). Nothing asks for approval, so the pull request review is the check. `prod` is not deployed.

**Every stack deploys to `us-east-2`.** Systems Manager (SSM) parameters and Secrets Manager secrets are regional.

### Prerequisites

You need these once per AWS account:

1. CDK bootstrap (`CDKToolkit`) in `us-east-2`.
2. SSM parameter `/subletnu/google-client-id` and secret `subletnu/google-client-secret` in `us-east-2`. Use these exact names, including the leading slash on the parameter.
3. CDK command-line tool `aws-cdk@^2.1147`. Older versions cannot read the output of the current `aws-cdk-lib`.
4. Python 3.12 and pip, used to bundle the Python Lambdas. Docker is only a fallback.

### By hand

Run these from `apps/backend/`. Order matters: Auth before Api, and Monitoring after Api.

```sh
npx cdk synth -c environment=dev -c alertEmail=you@example.com
npx cdk deploy SubletNU-Data-dev SubletNU-Auth-dev -c environment=dev -c alertEmail=...
npx cdk deploy SubletNU-Api-dev SubletNU-Monitoring-dev -c environment=dev -c alertEmail=...
```

### Set up a new database

RDS is not reachable from a laptop or CI, so roles and schema go in through Lambdas. This has been done for `dev`. For a new environment, order matters:

1. **Bootstrap (one-time):** run `npx cdk deploy SubletNU-BootstrapMigratorRole-dev -c environment=dev -c bootstrapMigrator=true -c alertEmail=...`, then invoke `BootstrapMigratorRoleFn` once from the console's Test button. In one transaction it creates `app_user` and `migrator_role`, grants both `rds_iam`, grants `migrator_role` `CREATE` on schema `public`, and creates the `postgis` extension. Confirm the roles exist, then `cdk destroy` the stack with the same flags.
2. **Role settings (one-time), before migrating:** run `npx cdk deploy SubletNU-RoleSettings-dev -c environment=dev -c roleSettings=true -c alertEmail=...` and invoke `RoleSettingsFn` once. It returns the settings it applied and `reconcileReaderIam: true`. Then `cdk destroy` it with the same flags. The `reconcile-reader-grant` migration fails if `reconcile_reader` does not exist.
3. **Migrate:** follow [Run a migration](#run-a-migration).
4. Sign-up works only after these steps, because `ProvisionUserFn` logs in as `app_user`.

Destroy a one-time stack before you remove it from `bin/backend.ts`, and destroy it right after use: it can read the master secret.

## Migrations on RDS

RDS sits in isolated subnets, so migrations there run through
`MigrationRunnerFn` (`lib/migration-stack.ts`), not from a laptop or CI. It
logs in as **`migrator_role`** with an IAM token and applies every pending file
bundled from `db/migrations/` in one transaction (`pgmigrations` tracks them). The runner's code, and the one-time role Lambdas, are in `db/admin/`.

Four Postgres credentials each have one job:

| Role | Can | Used by |
| --- | --- | --- |
| `app_user` | `SELECT, INSERT` on `users` only | `ProvisionUserFn`, `UsersFn` (runtime) |
| `reconcile_reader` | `SELECT (cognito_sub, deleted_at)` on `users` only | `UsersSubsListFn` (monthly reconcile) |
| `migrator_role` | `CREATE` on schema `public`; owns what migrations create | `MigrationRunnerFn` |
| master (`postgres`) | everything | **once each**, by the bootstrap and role-settings stacks |

`migrator_role` is separate from `app_user` so a bug or injection in the app
can't alter the schema, and separate from the master user so the routine
migration path never touches the master password (the runner has no Secrets
Manager access at all). The runner has no event source; only an explicit
invoke runs it.

**One-time bootstrap (destroy after use):** `lib/one-time-stacks/bootstrap-migrator-role-stack.ts`
creates both roles as master. Deploy it with `-c bootstrapMigrator=true`, invoke
`BootstrapMigratorRoleFn` once from the console's Test button, confirm the roles
exist, then `cdk destroy` it (same `-c` flags). It is never part of `cdk deploy --all`.

### Run a migration

Follow these steps (a fuller walkthrough lives outside this repository):

1. Merge the migration; the deploy re-bundles `db/migrations/` into `MigrationRunnerFn`.
2. Switch into the **`DbMigrationRunnerInvoker`** IAM role in the console.
3. Lambda console → the function named in the `MigrationRunnerFunctionName`
   output of `SubletNU-Migration-<env>` → Test with `{}` (the event is ignored).
4. CloudWatch (`MigrationRunnerFn` log group, 30-day retention): expect
   `Applied migrations: [...]` then `Migration run complete`. A failure logs the
   migration name and `pgcode` only, and the whole run is rolled back.
5. Switch back to your normal role.

## Trace a failed request

1. Take the `apigw-requestid` header from the failed response. This header name is not yet verified against the deployed API.
2. In the function's log group, open Logs Insights and find the error line: `filter message.apiRequestId = "<id>"`.
3. Copy that line's `requestId` and search for it, `filter requestId = "<id>"`, to see every line of the request.

## Reconcile users

`scripts/reconcile-users.sh dev` lists Cognito users with no `users` row, and the reverse, by `sub` only. CI runs it monthly. Its header documents `--check-conflict` for account conflicts.

## Rotate the live-test token

The `live-api-test` job refreshes a token for a domain-valid test Google account through `ApiTestClient`, a `dev`-only Cognito app client (30-day refresh token, rotation off). **Treat this refresh token like a password for that account.** It lives only in a GitHub secret, never in a file, issue, log or chat.

Do this at least every 30 days, and when the job fails with "test refresh token expired or revoked". You need no frontend and no AWS credentials on your machine.

1. Read the stack outputs `ApiTestClientId` and `CognitoDomainUrl` (`SubletNU-Auth-dev`) and `ApiUrl` (`SubletNU-Api-dev`) from the CloudFormation console.
2. Make a Proof Key for Code Exchange (PKCE) pair in a terminal: `verifier=$(openssl rand -base64 48 | tr -d '=+/' | cut -c1-64)`, then `challenge=$(printf %s "$verifier" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')`.
3. Open `<CognitoDomainUrl>/oauth2/authorize?response_type=code&client_id=<ApiTestClientId>&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fcallback%2Fcognito&scope=openid+email+profile&code_challenge=<challenge>&code_challenge_method=S256` in a browser and sign in with the test Google account. **Use a dedicated test account, not your own:** the refresh token is a 30-day credential for whoever it signs in as.
4. Stop any local dev server on port 3000 first, or it answers the redirect and spends the code. The browser lands on a `localhost:3000/...` page that fails to load. Copy the `code` value from the address bar. It works once, for about a minute.
5. Exchange it: `curl -s -X POST <CognitoDomainUrl>/oauth2/token -H 'Content-Type: application/x-www-form-urlencoded' --data-urlencode grant_type=authorization_code --data-urlencode client_id=<ApiTestClientId> --data-urlencode code=<code> --data-urlencode code_verifier="$verifier" --data-urlencode redirect_uri=http://localhost:3000/api/auth/callback/cognito`. Copy only the `refresh_token` value. Do not paste the response anywhere.
6. In GitHub, set the repository secret `LIVE_API_REFRESH_TOKEN` to it, and the repository variables `LIVE_API_URL` (no trailing slash), `LIVE_COGNITO_DOMAIN` and `LIVE_CLIENT_ID`. Clear the `curl` line and the `verifier` from your terminal history.
7. To cancel a token after a leak or rotation, revoke it: `curl -s -X POST <CognitoDomainUrl>/oauth2/revoke --data-urlencode token=<refresh_token> --data-urlencode client_id=<ApiTestClientId>`.

While the secret or any variable is missing, the job shows a "Live API test not configured" warning and passes. If the secret exists but Cognito rejects it, the job fails. **Do not turn on refresh-token rotation for `ApiTestClient`:** each refresh would invalidate the stored token.

If the `dev` stack is recreated, `ApiUrl` and `ApiTestClientId` change. Update the variables, or the job calls a stale target.

Optional: set `LIVE_EXPIRED_ACCESS_TOKEN` (an access token older than 1 hour) when you run the test by hand, to include the expired-token case.

## Erase a user

The API recreates a `users` row for any valid token whose `sub` has none. That is how it repairs a failed PostConfirmation. So a deleted row comes back on the user's next request while their Cognito account exists. Follow this order:

1. Disable the Cognito user and revoke its refresh tokens (`AdminUserGlobalSignOut`).
2. **Wait 1 hour**, the access-token lifetime. The API's authorizer checks tokens locally and never sees a revocation, so a token issued before step 1 still works.
3. Delete the row, then delete the Cognito user.

**Deleting sooner leaves a window of up to 1 hour in which any API call recreates the row with the person's email and name.** A soft delete (`deleted_at`) needs none of this: the API answers 403 and never revives the row.

To remove a `dev` test user, `scripts/reset-test-user.sh` does the row and the Cognito user; its header lists what it needs.
