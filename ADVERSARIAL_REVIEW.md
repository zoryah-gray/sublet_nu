# ADVERSARIAL_REVIEW — feature/api-auth-session-api-gateway (Task 9)

Every finding is written here **before** any code changes for it. Each applied fix is its own commit, and the commit message names the finding (`AR-n`), so "found X / proposed Y" and "applied Y" can be reverted separately.

Severity order. **Status** is `proposed` until its commit lands; this file is updated with the commit hash once applied.

---

## AR-1 · High · A dropped pooled connection turns the next request into a 500 (or 503)

**Found.** A container's pooled connection can die while the container is idle or frozen: RDS reboot, maintenance or failover, an admin `pg_terminate_backend`, or the server's TCP keepalive giving up on a frozen Lambda. The next request reuses it. Reproduced locally (`pg_terminate_backend` on the pool's idle connection, then `resolveSession`): about 1 in 12 runs got `DatabaseError 57P01 admin_shutdown`. `classifyDatabaseError` maps `57P01` to **500 `internal_error`**. When the socket is simply dead, pg throws "Connection terminated unexpectedly", which maps to a 503: better, but still a user-visible error for something one retry fixes. After an RDS reboot, every warm container fails its next request this way, and the 5xx alarm fires.

**Proposed.**
1. Classify connection loss as transient: SQLSTATE class `08` (connection exception), `57P01`/`57P02`/`57P03` (shutdown / crash / cannot connect now), plus the existing network errno codes and messages. Never 500.
2. Retry the handler's whole DB section **once** on connection loss. It is safe: the fast-path read, `ensure_user` (idempotent per sub) and the `deleted_at` read are all repeatable, and pg drops the broken client so the retry opens a fresh connection. One retry, so the loop is bounded. Implemented as `withConnectionRetry` in `functions/http/connection-retry.ts`. `HttpError` keeps the original error as `cause` so the wrapper can tell a connection-loss 503 from a contention 503 (contention is **not** retried here: the client gets `Retry-After`).
3. Test: kill the pool's connection, then call the handler; it must return 200 every time over 20 runs.

**Status:** applied in `9e7aa92`. `get-users-me.db.test.ts` kills the connection 20 times; all return 200. Without the wrapper the same test gets 503, so it fails against the unfixed code. While fixing this I found `instanceof Error` is false for Node `net` errors under Jest's VM, so `isConnectionLoss` is duck-typed.

## AR-2 · Medium · Nothing stops a future handler from skipping `requireAccessToken` or opening its own pool

**Found.** Today the only handler does both correctly, but the guarantee is a convention. A missed `requireAccessToken` is a silent bypass: Gateway still accepts a same-pool **ID** token, and the handler would skip the `deleted_at` check. A handler that writes `new Pool()` silently breaks the `max: 1 × reserved concurrency` budget in `db/pool.ts`.

**Proposed.** A structural test (`test/handler-conventions.test.ts`) that scans every TypeScript handler under `functions/` (files exporting `handler`, excluding `functions/http/`) and fails unless:
- the handler's first call inside its `try` is `requireAccessToken(event)`;
- it gets the pool only through `getPool()`;
- no file outside `db/pool.ts` constructs `new Pool(`.

It also asserts every Lambda in `ApiStack` is a handler the scan found, so a new function can't dodge the scan by living elsewhere.

**Status:** applied in `f7ee552`. Checked by mutation: replacing `requireAccessToken(event)` in the handler fails the test. The test also requires `withConnectionRetry` (AR-1).

## AR-3 · Medium · No alarm on the Pre Token Generation trigger, which every sign-in and refresh depends on

**Found.** If `PreTokenGenerationFn` throws, times out (Cognito's 5 s cap) or is throttled, Cognito fails the sign-in **and** the token refresh. That locks every user out once their access token expires. No existing alarm watches it: `ProvisionUserErrors` is PostConfirmation only, and `LambdaThrottles` covers throttling but not errors.

**Proposed.** `PreTokenGenerationErrors` alarm in `MonitoringStack`: `Errors` Sum > 0 over 5 min, same alerts topic, `notBreaching` for missing data. `MonitoringStackProps` gains `preTokenGenerationFn`, and `AuthStack` exposes it.

**Status:** applied in `7bbd17f`. The alarm count goes from 8 to 9; `monitoring-stack.test.ts` asserts it watches that function.

## AR-4 · Medium · The healing path resurrects a hard-deleted user while their Cognito account lives on

**Found.** `resolveSession` creates a users row for any valid token whose sub has none: that is its job, healing a failed PostConfirmation. Suppose a row is ever **hard**-deleted, e.g. an erasure request or the dev tool `functions/checks/users_delete_one.py`, while the Cognito user still exists. Then the user's next API call silently recreates it: access tokens are valid up to 1 h, and the refresh token for 5 days. Soft-delete is safe (`deleted_at` → 403); hard-delete is not.

**Proposed.** Not code in this branch. The only code fix is a schema change (a tombstone of erased subs that `ensure_user` refuses), which belongs to its own migration branch if you want it. For now, document the rule where an erasure would be performed (`docs/onboarding/backend.md`): **delete or disable the Cognito user and revoke its refresh tokens before or with the row**, because the API heals any sub Cognito still vouches for. Flagged in the PLAN.md delta as a backlog item.

**Status:** applied (documentation) in `83816f6`: `docs/onboarding/backend.md` § Security posture. The code-level tombstone is **not** done here; it's a backlog item.

## AR-5 · Low · `/users/me` returns PII with no `Cache-Control`

**Found.** The response carries email and name. HTTP API doesn't cache, but nothing tells a caching layer in front of or behind it (Next's data cache on the Vercel side, a future CDN) that it mustn't keep or share the response.

**Proposed.** `jsonResponse` sets `cache-control: no-store` on every API response, success or error. Test asserts the header.

**Status:** applied in `982942b`.

---

## From the pre-PR `code-review` pass (written up before fixing, same rules)

### AR-12 · High · The erasure runbook added for AR-4 still lets the row come back for up to an hour
**Found.** AR-4's doc says to disable the Cognito user and run `AdminUserGlobalSignOut` before deleting the row. That stops **refresh**, but the HTTP API's JWT authorizer verifies signature and expiry locally and never asks Cognito about revocation. So an access token issued before the sign-out keeps working for up to 1 h, and the next `GET /users/me` with it recreates the row with the person's email and name. The runbook, followed exactly, leaks the PII it meant to erase.
**Proposed.** Fix the runbook: disable + global sign-out, then **wait out the access-token lifetime (1 h, `accessTokenValidity`) before deleting the row**, or delete and check again after an hour. Say plainly that only the tombstone backlog item removes the window.
**Status:** applied in `067fe54`.

### AR-13 · Medium · Gateway burst (40) exceeds UsersFn's reserved concurrency (10), so the throttle doesn't protect the Lambda
**Found.** Gateway admits a burst of 40 at once, but only 10 environments can run, and a cold one takes about a second. The other ~30 are throttled by Lambda, and HTTP API returns those as **5xx**, not 429. That also fires the 5xx alarm. The `api-stack.ts` comment claims the opposite. This sharpens AR-9: it's a fix, not just a measurement.
**Proposed.** Burst = 10 (= `USERS_FN_RESERVED_CONCURRENCY`, so a simultaneous wave fits), rate = 10 req/s (10 environments at ~1 s cold latency). Derive both from the constant so they can't drift apart, and fix the comment. AR-9's post-deploy load test then checks whether warm traffic justifies raising the rate.
**Status:** applied in `09d1ef3`.

### AR-14 · Medium · `api-smoke.sh` crashes on CloudWatch's float output
**Found.** `get-metric-statistics … --output text` prints `Sum` as `3.0`. Bash's `$((after - before))` errors on it, and under `set -e` the script stops before the ID-token and access-token checks.
**Proposed.** Compare with `awk`, no shell arithmetic on floats.
**Status:** applied in `40f31e7`.

### AR-15 · Medium · `api-smoke.sh`'s invocation delta compares two different sliding windows
**Found.** Each read sums "the last 10 minutes" at a different moment, and takes `Datapoints[0]` of possibly two datapoints in arbitrary order. Older invocations falling out of the window produce false failures (negative deltas) or hide real invocations.
**Proposed.** Record one fixed start time right before the bad-token calls; after the wait, read once over [start, now] at 60 s resolution and sum **all** datapoints (`sum(Datapoints[].Sum)`). The check is "that sum is 0". Dev must have no other traffic during the run (stated in the script).
**Status:** applied in `8983658`. Not run against AWS (no deploy); syntax-checked only.

### AR-16 · Low · The AR-1 retry can outlive the Lambda's 10 s timeout
**Found.** A failed attempt can spend the 4 s connect timeout (plus IAM signing), and the retry can spend 4 s connect plus up to 5 s `statement_timeout`. If the Lambda is killed mid-retry, the client gets Gateway's untyped error instead of the designed 503 + `Retry-After`.
**Proposed.** Deadline-aware retry, like `post_confirmation.py`'s: retry only when the remaining time covers a full attempt (4 s connect + 5 s statement = 9 s), else return the 503 at once. Raise `UsersFn`'s timeout from 10 s to 15 s so the normal "connect failed fast, retry" case fits.
**Status:** applied in `9faf788`. Retries only with ≥ 9 s left (`RETRY_MIN_REMAINING_MS`). Verified on the real esbuild bundle with fake credentials against an unreachable host: retry once, then typed 503 + `Retry-After`. The same commit fixes `pool.ts`'s `import path from 'path'` (needs `esModuleInterop`; esbuild hid it).

### AR-17 · Low · The 5xx-rate alarm fires on one expected 503 at night
**Found.** With 4 requests in 5 minutes, a single 503 is 25%, far over 1%. The API returns 503 by design for contention and repeated connection loss, so low-traffic periods would page on noise.
**Proposed.** Keep "5xx > 1% over 5 min" (the handoff's spec) but require a minimum sample: `IF(requests >= 20, 100 * errors / requests, IF(errors >= 5, 100, 0))`. Below 20 requests, only 5 or more 5xx (a real outage) fires it.
**Status:** applied in `1a9340b`.

### AR-18 · Low · `requireAccessToken` checks the trimmed email but returns the untrimmed one
**Found.** The empty check trims; the returned claim doesn't. `ensure_user` only lowercases, so whitespace would be stored or fail the campus lookup.
**Proposed.** Trim once, check emptiness and length on the trimmed value, return it.
**Status:** applied in `be888b1`.

### AR-19 · Nit · New `preTokenGenerationCode` block sits under `provisionUserCode`'s comment
**Found.** `auth-stack.ts`: the psycopg2 bundling comment now sits above the standard-library asset, followed by a contradicting comment.
**Proposed.** Move the new block above that comment.
**Status:** applied in `4e0b576`.

## From the final verification run (written up before fixing, same rules)

### AR-20 · Medium · The pressure suite is flaky when Jest runs every DB suite in parallel (CI included)
**Found.** In the final `npx jest` runs, 1 of 3 full runs failed: a racing first login in `session-pressure.db.test.ts` returned `service_unavailable`. An earlier run also failed 12 tests in `ensure-user`, `ensure-user-concurrency` and `account-conflict-owner`. Run alone, the same suites passed 20/20. Jest runs test files in parallel workers against one Postgres, and so does CI (`npm run test --workspace=apps/backend`). The pressure test saturates `users` writes under a 2 s `lock_timeout`, so another suite's inserts in the same window push a legitimate wait past the timeout. That gives a correct 503 (production behaves the same) on a test that assumes it has the DB to itself, and the pressure load slows the other suites the same way. The handler is fine; the test harness is flaky, which would block unrelated PRs.
**Proposed.** Keep the assertion strict and isolate the suite: `npm test` runs every other suite with `--testPathIgnorePatterns session-pressure`, then runs the pressure suite alone. CI uses `npm test`, so it inherits the split, and no test is dropped.
**Status:** applied in `07921c4` (`npm test` 3/3 green, 322 tests).

## Checked, not fixed (and why)

### AR-6 · Timing side channel: conflict path vs. normal provisioning
The 409 path runs one extra query (`account_conflict_owner`), so it is measurably slower than a fresh provision. **Not exploitable for enumeration:** the email being tested is the caller's **own verified** email from a Cognito-signed token, not request input. To probe address X, an attacker must already hold a token whose verified email is X, and the 409 body tells them the same thing directly, which is ADR 10's accepted disclosure. Not fixed.

### AR-7 · Stale JWT used after `deleted_at` is set elsewhere
Checked: every request re-reads `deleted_at` (fast path), and `readOwnUser` re-filters `deleted_at IS NULL`, so a delete landing between the two still yields 403. Tests: `resolve-session.db.test.ts` (fast path and forced healing path) and `get-users-me.db.test.ts`. A token issued before deletion buys nothing. Not fixed: nothing to fix.

### AR-8 · The web client may write the `email` attribute
CDK's default lets the client write every writable attribute. Restricting `writeAttributes` was considered and **rejected**: Cognito requires attributes mapped from an IdP to be writable by the app client, or federated sign-ins fail to update them. It's mitigated twice already: tokens from the Hosted UI carry `openid profile email` scopes, not `aws.cognito.signin.user.admin`, so they can't call `UpdateUserAttributes`; and a changed email becomes unverified, which the Pre Token trigger now refuses to put in a token.

### AR-9 · Gateway throttle vs. cold starts (deploy-time measurement)
If all 10 environments are cold at once (init + TLS + IAM token, about 0.5–1 s each), a burst could reach Lambda's reserved limit before Gateway's limit (20 rps when written; 10 rps / burst 10 since AR-13, which narrows this gap). That shows up as 5xx, not 429. It can only be measured against a deployed API. **Not fixed here:** after the dev deploy, run sustained load slightly above 10 rps and confirm the 429s come from Gateway. If Lambda throttles first, lower the stage limits.

### AR-10 · Contention 503s count toward `ApiServerErrorRate`
Intended. A sustained rate of lock or statement timeouts above 1% is real degradation worth an email. Not changed.

### AR-11 · Pool `idleTimeoutMillis` (30 s) and Lambda freeze
Timers fire on thaw, so a request after a gap of 30 s or more usually reconnects (≈ 100–300 ms of TLS + IAM token). That is churn, not incorrectness, and it shrinks the stale-socket window AR-1 covers. Kept as is; revisit if p95 latency matters.

## Verified from this branch's calling code (known-fixed elsewhere)

- **Same-new-sub double insert** (fixed by `1796101774486`): `resolve-session.db.test.ts` runs two concurrent first requests for one sub, and `session-pressure.db.test.ts` sends 30 new subs, each hit by several containers at once. Every case lands on exactly one row, with no false 409. Holds.
- **IAM scope:** `cdk diff` (12/04/26, dev) shows `UsersFn`'s only custom statement is `rds-db:connect` on `dbuser:<instance>/app_user`, plus the same two managed policies as `ProvisionUserFn`. Its invoke permission is scoped to `…/*/*/users/me`. `PreTokenGenerationFn` has only basic execution. Holds.
- **Every DB-touching Lambda uses `getPool()`:** only `get-users-me.ts` calls it; `resolveSession` receives the pool as an argument. AR-2's test enforces this from now on.

## Pressure test (local, `test/db/session-pressure.db.test.ts`)

10 simulated containers (= `USERS_FN_RESERVED_CONCURRENCY`), each one connection with app_user's `statement_timeout=5s` / `lock_timeout=2s`, running in parallel:
- **Mixed load:** 300 requests (40% existing, 30% racing first logins, 20% email conflicts, 10% soft-deleted). Peak **10** connections (never more than the reservation), ~2.7 s, every request a defined outcome, **no 500s**.
- **Lock contention:** all 10 containers insert an email another transaction holds. All get **503** in under 4 s (`lock_timeout` 2 s, in parallel), with no hangs.
- **Repeated 20×**, along with `resolve-session.db.test.ts`: 20/20 passed.
- **Not covered:** Gateway throttling and Lambda's own reserved-concurrency limit need a deployed API (AR-9).
