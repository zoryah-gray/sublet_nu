# Backend onboarding

`apps/backend/` holds the AWS CDK app (TypeScript), Lambda functions (Python 3.12), and the Postgres schema and migrations. Local DB setup and commands: `apps/backend/README.md`. Code conventions: `apps/backend/docs/conventions.md`.

## What exists today

| Piece | Where | Deployed? |
|---|---|---|
| Billing guardrails: SNS topic + 4 budgets | `lib/budget-alerts-stack.ts` → `BudgetAlertsStack` (stack ID `BackendStack`) | Yes |
| VPC (2 isolated subnets, no NAT) + RDS Postgres 17, db.t4g.micro | `lib/data-stack.ts` → `SubletNU-Data-<env>` | Not yet |
| Cognito user pool, Google IdP, app client, 2 trigger Lambdas, utils Layer | `lib/auth-stack.ts` → `SubletNU-Auth-<env>` | Not yet |
| `MigrationRunnerFn` (Node, invoke-only, runs as `migrator_role`) | `lib/migration-stack.ts` → `SubletNU-Migration-<env>` | Not yet |
| **One-time** `BootstrapMigratorRoleFn` + Secrets Manager endpoint (creates `app_user`, `migrator_role`; destroy after use) | `lib/bootstrap-migrator-role-stack.ts` → `SubletNU-BootstrapMigratorRole-<env>`, only with `-c bootstrapMigrator=true` | Not yet |
| **One-time** `RoleSettingsFn` + Secrets Manager endpoint (sets `app_user`'s `statement_timeout` 5s, `lock_timeout` 2s, `idle_in_transaction_session_timeout` 10s; creates the `reconcile_reader` login; destroy after use) | `lib/role-settings-stack.ts` → `SubletNU-RoleSettings-<env>`, only with `-c roleSettings=true` | Not yet |
| 7 CloudWatch alarms (RDS connections/storage, Cognito federation throttles, Lambda throttles, provisioning errors, email conflicts) → the budget-alerts topic | `lib/monitoring-stack.ts` → `SubletNU-Monitoring-<env>` | Not yet |
| `UsersSubsListFn` (read-only, `reconcile_reader`): active users' subs for `scripts/reconcile-users.sh`, run monthly by `.github/workflows/reconcile-users.yml` | `lib/reconcile-stack.ts` → `SubletNU-Reconcile-<env>` (permanent; $0 idle) | Not yet |
| Schema + migrations (node-pg-migrate, raw SQL) | `db/migrations/`, snapshot in `db/schema.sql`. The Lambdas that apply them and set up roles: `db/admin/` | Local docker + CI only |
| CI: typecheck, migrate up → down-all → up, jest DB tests | `.github/workflows/ci-backend.yml` | — |

Not built yet: API Gateway, the repository layer, and any Lambda that reads data for the frontend. The frontend's login/callback/session layer is built (see `frontend.md`).

## Architecture

```mermaid
flowchart LR
  B[Browser] -->|Next.js| V[Vercel]
  B -->|OAuth redirects| C[Cognito Hosted UI]
  C <-->|OIDC| G[Google]
  C -->|PreSignUp| D[AuthDomainFn]
  C -->|PostConfirmation| P[ProvisionUserFn]
  subgraph VPC [VPC: isolated subnets, no internet route]
    P -->|IAM token, TLS :5432| R[(RDS Postgres)]
    M[MigrationRunnerFn] -->|IAM token as migrator_role| R
  end
  L[[utils Layer]] -.-> P
```

## Auth flow (four hops)

Line-by-line walkthrough of every auth file, in request order (valid / expired / invalid JWT, logout), with a security map: [auth-walkthrough.md](auth-walkthrough.md).

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Next.js app
  participant C as Cognito
  participant G as Google
  participant T as Trigger Lambdas
  participant DB as RDS
  B->>C: 1. /oauth2/authorize (code_challenge, identity_provider=Google)
  C->>G: 2. redirect to Google consent (scopes: openid email profile)
  G->>C: 3. /oauth2/idpresponse with Google's code
  Note over C,T: first sign-in only
  C->>T: PreSignUp (AuthDomainFn): verified email on allowed domain?
  C->>T: PostConfirmation (ProvisionUserFn)
  T->>DB: INSERT users (cognito_sub, email, display_name, full_name)
  C->>A: 4. /api/auth/callback/cognito?code=...
  A->>C: /oauth2/token (code + code_verifier) → tokens
  A->>B: session, then redirect /browse
```

- **AuthDomainFn** (`functions/auth/pre_sign_up.py`, no VPC, no DB). Fails closed: rejects if `ENVIRONMENT` is missing or unknown, the sign-up isn't Google, `email_verified` isn't `true`, or the domain isn't `northwestern.edu` or any subdomain like `u.`/`alum.` (prod), or exactly `gmail.com` (dev). Standard library only, so its zip holds just that one file.
- **ProvisionUserFn** (`functions/auth/post_confirmation.py`, in the VPC). Takes `full_name` from Google's `name` claim (or given + family), else NULL, and calls `ensure_user(sub, email, full_name)`. That function picks the campus from the email domain and builds `display_name` from the email's local part (lowercased, trailing digits stripped, smallest free numeric suffix, retried on a race). Idempotent on `cognito_sub`, because Cognito retries.
  - **Transient DB errors** (connect failure, statement or lock timeout, deadlock) return the event, so sign-in proceeds without a row and reconciliation repairs it. Blocking wouldn't help: Cognito keeps the user anyway and never reruns PostConfirmation for Google users. Each query is capped at the Lambda's remaining time minus 500 ms, so a slow query fails inside Cognito's 5 s budget instead of failing the sign-in.
  - **Everything else blocks sign-in:** an email held by another sub (ADR 10; the log names the blocking row's sub via `account_conflict_owner`, never the email), no campus for the domain (`SNU01`), or anything unexpected.
- **utils Layer** (`functions/layer/python/`). Lambda extracts it to `/opt/python`, so functions write `from utils import get_db_connection`. Holds DB connection helpers, `avatar_initials`, and `rds-global-bundle.pem` (Amazon's public RDS root CAs) for `sslmode=verify-full`.
- Callback/logout URLs come from `ENVIRONMENT`: `http://localhost:3000/...` (dev), `https://sublet-nu.vercel.app/...` (prod). The callback is the code-exchange route, never `/browse`.

## Tests

| Tier | Where | Runs |
|---|---|---|
| 1: PreSignUp domain gate (pure) | `test/functions/test_pre_sign_up.py` | CI + `python -m pytest` (from `apps/backend`) |
| 1: PostConfirmation against local Postgres | `test/functions/test_post_confirmation.py` | CI. Locally needs `DATABASE_URL` (docker `db`) |
| 1: access-token guard, session resolution, GET /users/me | `test/functions/require-access-token.test.ts`, `test/db/resolve-session.db.test.ts`, `test/db/get-users-me.db.test.ts` | CI. DB tests need `DATABASE_URL` (docker `db`) |
| 1: Pre Token Generation trigger | `test/functions/test_pre_token_generation.py` | CI + `python -m pytest` |
| 1: API / monitoring stacks, log-string pin | `test/api-stack.test.ts`, `test/monitoring-stack.test.ts`, `test/runtime-constants.test.ts` | CI (jest) |
| 2: deployed API: 401 (bad token) and 403 (ID token) at Gateway with zero Lambda invocations | `scripts/api-smoke.sh` | Manual, after `cdk deploy SubletNU-Api-dev` |
| 2: real sandbox Cognito + RDS (tokens, authorizer, IAM DB auth) | `test/integration/test_auth_sandbox.py` | Manual only: `SUBLETNU_SANDBOX=1` plus env listed in the file |
| 2: deployed `GET /users/me` with real tokens (status, body, ID-token rejection) | `test/integration/test_api_live.py` | CI after each deploy on `main` (`live-api-test` job); by hand with `SUBLETNU_LIVE_API=1` and the env listed in the file. See § Live API test token |
| 3: E2E route guards | `apps/frontend/e2e/auth.spec.ts` | Manual: `npm run test:e2e -w apps/frontend` |

Python test deps: `pip install -r apps/backend/requirements-dev.txt`. TypeScript DB tests: `npm test -w apps/backend` (jest). It runs every suite except `session-pressure.db.test.ts` in parallel, then runs that one alone (`npm run test:pressure`): it saturates `users` writes under a 2 s `lock_timeout` and gets flaky when other suites share the DB. A bare `npx jest` runs everything at once and can flake.

## Live API test token

The `live-api-test` job (and `test/integration/test_api_live.py`) refreshes a token for a domain-valid test Google account through `ApiTestClient`, a dev-only Cognito app client (30-day refresh token, rotation off). `dev` is the environment real students use, so treat this refresh token like a password for that account: it lives only in a GitHub secret, never in a file, issue, log or chat.

Create or rotate it (no frontend, no AWS credentials; do this at least every 30 days and whenever the job fails with "test refresh token expired or revoked"):

1. Read the stack outputs `ApiTestClientId` (SubletNU-Auth-dev), `CognitoDomainUrl` (SubletNU-Auth-dev) and `ApiUrl` (SubletNU-Api-dev) from the CloudFormation console.
2. Make a PKCE pair in a terminal: `verifier=$(openssl rand -base64 48 | tr -d '=+/' | cut -c1-64)`, then `challenge=$(printf %s "$verifier" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')`.
3. Open `<CognitoDomainUrl>/oauth2/authorize?response_type=code&client_id=<ApiTestClientId>&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fcallback%2Fcognito&scope=openid+email+profile&code_challenge=<challenge>&code_challenge_method=S256` in a browser and sign in with the test Google account. Use a dedicated test account, not your own: the refresh token is a 30-day credential for whoever it signs in as.
4. Stop any local dev server on port 3000 first, or it will answer the redirect and spend the code. The browser should land on a `localhost:3000/...` page that fails to load. Copy the `code` value from its address bar (it works once, for about a minute).
5. Exchange it: `curl -s -X POST <CognitoDomainUrl>/oauth2/token -H 'Content-Type: application/x-www-form-urlencoded' --data-urlencode grant_type=authorization_code --data-urlencode client_id=<ApiTestClientId> --data-urlencode code=<code> --data-urlencode code_verifier="$verifier" --data-urlencode redirect_uri=http://localhost:3000/api/auth/callback/cognito`. Copy only the `refresh_token` value; do not paste the response anywhere.
6. In GitHub, set the repository secret `LIVE_API_REFRESH_TOKEN` to it, and the repository variables `LIVE_API_URL` (no trailing slash), `LIVE_COGNITO_DOMAIN` and `LIVE_CLIENT_ID`. Clear the terminal history of the `curl` line and the `verifier`.
7. To cancel a token (leak or rotation), revoke it: `curl -s -X POST <CognitoDomainUrl>/oauth2/revoke --data-urlencode token=<refresh_token> --data-urlencode client_id=<ApiTestClientId>`.

Until the secret and variables exist (always true on the first merge, because `ApiTestClient` is created by that deploy) the job shows a "Live API test not configured" warning and passes. If the secret exists but Cognito rejects it, the job fails. Do not turn on refresh-token rotation for `ApiTestClient`: each refresh would invalidate the stored token.

If the dev stack is ever recreated, its `ApiUrl` and `ApiTestClientId` change: update the repository variables, or the job calls a stale target. The job also passes with a warning whenever any of the four values is missing, so after the first merge check that the warning is gone.

Optional: set `LIVE_EXPIRED_ACCESS_TOKEN` (a stored access token older than 1 h) to enable the expired-token case; it is skipped otherwise.

## Deploying

**Region: every stack deploys to `us-east-2`** (`bin/backend.ts`, `env.region`). SSM parameters and Secrets Manager secrets are regional, so the Google credentials below must exist in us-east-2, as must the CDK bootstrap (`CDKToolkit`). All three are there today.

Prerequisites (one-time, per account):

1. SSM parameter `/subletnu/google-client-id` and Secrets Manager secret `subletnu/google-client-secret` (exact names, including the slash on the SSM one). Both exist in the account today.
2. CDK CLI `aws-cdk@^2.1147` (pinned in `apps/backend/package.json`). Older CLIs can't read manifests from `aws-cdk-lib@2.271`.
3. Python 3.12 + pip locally (assets bundle with `pip --platform manylinux2014_x86_64`; Docker is only a fallback).

```sh
cd apps/backend
npx cdk synth -c environment=dev -c alertEmail=you@example.com
npx cdk deploy SubletNU-Data-dev SubletNU-Auth-dev -c environment=dev -c alertEmail=...
# Then the API. Order matters: Auth first (the pool gains the Pre Token Generation trigger), then Api, then Monitoring (it reads Api's outputs).
npx cdk deploy SubletNU-Api-dev SubletNU-Monitoring-dev -c environment=dev -c alertEmail=...
```

After the first DB deploy, the Postgres roles and schema go in through Lambdas (RDS is unreachable from a laptop or CI). Order matters:

1. **Bootstrap (one-time, destroy after use):** `npx cdk deploy SubletNU-BootstrapMigratorRole-dev -c environment=dev -c bootstrapMigrator=true -c alertEmail=...`, then invoke `BootstrapMigratorRoleFn` once (console Test button). As master, in one transaction, it creates `app_user` and `migrator_role`, grants both `rds_iam`, grants `migrator_role` `CREATE` on schema `public`, and creates the `postgis` extension (needs `rds_superuser`). Confirm the roles exist, then `npx cdk destroy` the same stack with the same flags. Destroy it **before** removing it from `bin/backend.ts`.
2. **Role settings (one-time per environment, destroy after use), before migrating:** `npx cdk deploy SubletNU-RoleSettings-dev -c environment=dev -c roleSettings=true -c alertEmail=...`, invoke `RoleSettingsFn` once (it returns the settings it applied and `reconcileReaderIam: true`), then `npx cdk destroy` the same stack with the same flags. As master it sets `app_user`'s timeouts and creates `reconcile_reader`. A migration can't: `ALTER ROLE` and `CREATE ROLE` need CREATEROLE, which `migrator_role` doesn't have. It must run before step 3: the `reconcile-reader-grant` migration fails on RDS if `reconcile_reader` doesn't exist yet.
3. **Migrate:** invoke `MigrationRunnerFn` (steps in `apps/backend/README.md` § Migrations on RDS). The `add-rds-iam-grant-guard` migration grants `app_user` `SELECT, INSERT` on `users`, and `reconcile-reader-grant` grants `reconcile_reader` `SELECT (cognito_sub, deleted_at)` on `users`; both need `users` to exist.
4. Only then can sign-up work: `ProvisionUserFn` logs in as `app_user`.

## Design choices and assumptions

| Choice | Why |
|---|---|
| Cognito, not NextAuth | Domain gate and user creation run inside the auth system, before any token exists. One token issuer for future APIs. No passwords stored (ADR 8) |
| No RDS Proxy yet | ~$11+/month for a pool we don't need at signup volume. Lambdas hit the instance endpoint directly. Revisit near the ~80-connection t4g.micro limit |
| Isolated subnets, no NAT | NAT is ~$33/month. The only Lambda in the VPC talks only to RDS, and IAM tokens are signed locally (no AWS API call) |
| IAM DB auth for Lambdas | No DB password in Lambda config. `rds-db:connect` is scoped to one DB user on one instance (`db-` resource ID) |
| User-creation logic in SQL (`ensure_user`), not Python | One copy for every caller: the Python trigger now, the TypeScript API later (ADR 11: logic shared across the Python/TypeScript boundary lives in Postgres functions). The DB also enforces the invariant: `UNIQUE(display_name)` |
| Derived fields never stored | `avatarInitials` is computed on read from `full_name`/`display_name`, so edits can't leave it stale |
| `users.display_name` UNIQUE + retry | Concurrent sign-ups with the same base name can race. The constraint rejects the loser and `ensure_user` retries with a fresh name, up to 3 times |
| `email` attribute mutable (since 11/21/26) | Two reasons. (1) Cognito requires it: CDK's `StandardAttribute.mutable` docs say any attribute mapped to an IdP attribute must be mutable, and an immutable mapped `email` breaks every sign-in after the first. (2) A student's NU email can legitimately change over their time there (`u.northwestern.edu` → `northwestern.edu`), and that should be supported, not blocked. "No arbitrary self-serve email changes" is enforced in application code (no `UpdateUserAttributes`/`AdminUpdateUserAttributes` path is exposed), not by the schema. This was never a defense against one person creating multiple accounts with different emails; that's a separate concern, mitigated by the domain restriction in PreSignUp |
| `allowTo` instead of `dbInstance.connections.allowFrom` | Same SG-to-SG rule, but it's created in the Auth stack. `allowFrom` creates a Data↔Auth dependency cycle |
| Four Postgres credentials | `app_user`: `SELECT, INSERT` on `users` only (runtime). `reconcile_reader`: `SELECT (cognito_sub, deleted_at)` on `users` only, for the monthly reconcile; not `app_user`, so the permanent reconcile Lambda can't write, and not master, which would need a permanent Secrets Manager endpoint. `migrator_role`: `CREATE` on schema `public` only, plus whatever its migrations create and so own; no grants on data tables beyond that. Master: used only by the one-time bootstrap and role-settings stacks, which are destroyed right after their single run. An app bug can't change the schema, and routine migrations never touch the master password |
| `MigrationRunnerFn` has no event source | No API, schedule or S3 trigger can start a schema change; only an explicit invoke through the hand-made `DbMigrationRunnerInvoker` role. The event is ignored, so a caller can't pick files or SQL |
| Bootstrap as a separate, temporary stack | Reading the master secret needs a Secrets Manager VPC endpoint (~$0.01/h) and a Lambda that can log in as master. Both exist only for the minutes it takes to bootstrap. Gated behind `-c bootstrapMigrator=true` so `cdk deploy --all` (CI) never recreates it |
| `postgis` created by the bootstrap, not only by the migration | `CREATE EXTENSION postgis` needs `rds_superuser`. Once it exists, the migration's `IF NOT EXISTS` is a no-op that `migrator_role` can run |
| `restrictDefaultSecurityGroup: false` | `true` adds a custom-resource Lambda with a never-expiring log group. Nothing uses the default SG |

## Security posture (audited 11/01/26)

| Control | Where | Why |
|---|---|---|
| DB TLS `verify-full` + RDS CA bundle | `utils.get_db_connection` | `require` encrypts but never checks the server cert, so an impostor inside the VPC could collect IAM tokens. RDS on PG 17 also forces SSL server-side (`rds.force_ssl=1` default) |
| No DB error text in logs | `post_confirmation.py` | Postgres messages can include the failing row (emails, names). Only `pgcode` / constraint name is logged |
| Migration logs: names and `pgcode` only | `db/admin/migration-runner.mjs`, `db/admin/bootstrap-migrator-role.mjs` | node-pg-migrate's own logger prints raw SQL on error, so it's replaced. Success logs the applied names; failure logs the migration (or bootstrap step) name, `pgcode` and error type, then throws a fresh error so the invocation shows as failed without statement text |
| Four DB credentials | bootstrap stack, role-settings stack, `migration-stack.ts`, `auth-stack.ts`, `reconcile-stack.ts` | `app_user` (SELECT/INSERT on `users`), `reconcile_reader` (SELECT on `users.cognito_sub`, `deleted_at`), `migrator_role` (CREATE on `public`), master (once, then its only reader is destroyed). `rds-db:connect` is scoped per role to this instance |
| Runner can't read the master secret | `migration-stack.ts` | Its role has only `rds-db:connect` on `.../migrator_role`, with no `secretsmanager:*`. Only the temporary bootstrap Lambda gets `GetSecretValue`, on that one secret |
| Migration runner: no event source | `migration-stack.ts` | Invoke-only, through the hand-made `DbMigrationRunnerInvoker` role. Runs every pending bundled migration in one transaction; the event can't name files or SQL |
| App client: only `ALLOW_REFRESH_TOKEN_AUTH` | `auth-stack.ts` (`authFlows: { userSrp: false }`) | The default also enables SRP and custom auth; this pool has no passwords, so those are pure attack surface |
| Token revocation on, user-existence errors hidden | `enableTokenRevocation`, `preventUserExistenceErrors` | Logout revokes the refresh token; no account enumeration |
| `accountRecovery: NONE` | user pool | No passwords exist to recover |
| `deletionProtection` (prod) | user pool | The pool holds every `users.cognito_sub` mapping; deleting it orphans every account |
| Trigger invocation scoped | CDK-generated `AWS::Lambda::Permission` | `cognito-idp.amazonaws.com` with `SourceArn` = this pool only |
| Token lifetimes | app client | access 1 h, ID 1 h, refresh 5 days (the dev-only `ApiTestClient`: 30 days) |
| Region pinned to `us-east-2` | `bin/backend.ts` | Regional secrets and the CDK bootstrap live there; `cdk.context.json` caches the AZ lookup (commit it) |
| No local junk in Lambda zips | `auth-stack.ts` `PACKAGING_JUNK` | `__pycache__`, `*.pyc`, `.DS_Store` from local runs never ship |
| API: JWT authorizer on the whole API, then `requireAccessToken` in every handler | `lib/api-stack.ts`, `functions/helpers/typescript/require-access-token.ts` | Gateway verifies signature/issuer/expiry/client and requires the `openid` scope (ID tokens have none) before any Lambda runs; the handler repeats the `token_use` check and validates `sub` and email. `test/handler-conventions.test.ts` fails a handler that skips it |
| API: the caller is the token, never a request field | `functions/helpers/typescript/resolve-session.ts` | `GET /users/me` reads by the `users.id` resolved from the token's `sub` (CLAUDE.md rule 4) |
| API responses never cached, never carry driver text | `functions/helpers/typescript/http-error.ts` | `cache-control: no-store` on every response; bodies are a short code only |
| CA bundle committed | `.gitignore` exception | `*.pem` would otherwise drop it from git; CI deploys from a clean checkout and `verify-full` would fail every DB connection |

**Erasing a user.** The API recreates a `users` row for any valid token whose `sub` has none: that is how it heals a failed PostConfirmation. So a hard-deleted row comes back on the user's next request while their Cognito account still exists (access tokens last up to 1 h, refresh tokens 5 days). To erase someone: (1) disable the Cognito user and revoke its refresh tokens (`AdminUserGlobalSignOut`); (2) **wait out the access-token lifetime, 1 hour** (`accessTokenValidity` in `auth-stack.ts`), because the API's JWT authorizer verifies tokens locally and never sees a revocation, so a token issued before step 1 still works; (3) then delete the row, and delete the Cognito user. Deleting sooner leaves an up-to-1-hour window in which any API call recreates the row with the person's email and name. Only the erasure-tombstone backlog item removes that window. Soft-delete (`deleted_at`) needs none of this: the API answers 403 and never revives it.

Known, accepted: `npm audit --omit=dev` still lists `aws-cdk-lib`'s bundled `minimatch`/`brace-expansion` (DoS in glob parsing). They run only at synth time on a developer/CI machine, never in a deployed Lambda or page, and there's no upstream fix yet.

## Monthly cost (us-east-2, on-demand, when Data + Auth are deployed)

us-east-2 (Ohio) list prices match us-east-1 for these services; re-check in the AWS Pricing Calculator before deploying.

| Resource | ≈ $/month |
|---|---|
| RDS db.t4g.micro single-AZ (730 h × $0.016) | 11.68 |
| RDS gp3 20 GiB | 2.30 |
| RDS master-credential secret (Secrets Manager) | 0.40 |
| Backups (7 days, ≤ DB size) | 0 |
| Cognito (Lite tier, < 10,000 MAU) | 0 |
| Lambdas + Layer (signups only) | ~0 |
| `MigrationRunnerFn` (a few invokes per month) | ~0 |
| CloudWatch Logs (2 groups at 7 days, 1 at 30 days) | ~0 |
| **Total** | **~14.40** |

The one-time bootstrap stack adds a Secrets Manager interface endpoint (one AZ): ~$0.01/hour while it exists (~$7.30/month if it's forgotten), so destroy it right after use.

Only one environment is deployed at a time. Deploying `dev` and `prod` together would double the RDS lines (~$29/month).

CloudWatch Logs: log groups themselves are free. Ingestion is $0.50/GB and storage $0.03/GB-month, with 5 GB/month free. Trigger logs are ~1 KB per sign-up, so ≈ $0. Lambda writes these logs whether or not the groups are declared; declaring them only adds the 7-day retention.
