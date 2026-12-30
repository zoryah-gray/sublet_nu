# Quality verification

Run this over the whole branch diff **after implementation and before the explain-back gate and the PR**. Mechanical findings (moves, renames, de-duplication, constant placement) are fixed in the same PR. Judgment calls (a folder move that changes a deploy, deleting a diagnostic) are flagged to the user with a proposed fix before anything changes.

Rules that already have a home are linked, not restated: naming `apps/backend/docs/conventions.md`, migrations `.claude/docs/migrations.md`, SQL `.claude/docs/sql.md`, security `.claude/docs/security-review.md`, IaC `.claude/docs/iac-review.md`, cost `.claude/docs/cost-guardrails.md`, tests `.claude/docs/testing.md`.

## 1. Organization: does something already own this?

Before creating a file or folder, look for an existing one that handles the same kind of logic, even if it isn't one-to-one, and put the new code there.

- [ ] **One home per concern.** Everything about the database lives under `apps/backend/db/`: migrations (`db/migrations/`), the Lambdas that apply them and set up roles (`db/admin/`), repositories, seeds, the schema snapshot. Lambda handlers by domain live in `functions/<domain>/`; Python shared by every Lambda lives in the layer `functions/helpers/python/utils.py`; code shared by TypeScript handlers lives in `functions/helpers/typescript/`; CDK constructs live flat in `lib/`; domain types shared with the frontend live in `packages/shared`.
- [ ] **No two folders with the same name for different things.** If a name appears under two parents (`migrations/` under `db/` and under `functions/`), one of them is in the wrong place.
- [ ] **Tests mirror the code.** `test/db/` for `db/`, `test/functions/` for `functions/`, `test/<stack>.test.ts` for `lib/<stack>.ts`. Test helpers live in one shared module per kind: `test/db/test-database.ts`, `test/cdk-test-app.ts`.
- [ ] **A moved file leaves no stale path.** Grep the old path and old file name across code, CDK handler strings, CI workflows, `docs/`, `.claude/`, ADRs and comments. Handler strings in `lib/*.ts` must match the file name exactly.
- [ ] **No empty or speculative folders** unless the layout in `conventions.md` names them (the `.gitkeep` domain folders under `functions/` are that planned layout).

## 2. File names

- [ ] One naming rule per kind of file, from the table in `conventions.md`. A file that breaks the rule is renamed, not excused.
- [ ] A new kind of file adds a row to that table in the same PR.
- [ ] Documented exceptions only: ADR files (`docs/adr/adr_<n>_<snake>.md`, set by `adr_template.md`), frontend folders listed under "Left as-is" in `conventions.md`, and generated or vendored components (`apps/frontend/components/ui/`).

## 3. Duplication

- [ ] **No function defined twice.** List every function name across the changed packages and check each name that appears in two files. Same behavior in two places moves to the shared home from §1. Same name with different behavior is renamed (the existing copy may already do what the new one does: extend it).
- [ ] **A block repeated 3 or more times becomes a helper**, and a block repeated twice is checked first. Typical offenders: client setup, transaction and rollback wrappers, error-to-log-line formatting, CDK resources with identical props, test fixtures that insert the same row.
- [ ] **One source for a constant, pattern or magic string** used in two files, including across languages. A value shared between Python and TypeScript (log strings that alarms filter on) is pinned by a test that fails when either side changes.
- [ ] **A rule lives in one doc**; the others link to it.

## 4. Order inside a file

Header comment or docstring, imports, then **all constants and module-level state** (ALL_CAPS values, lookup tables, caches, mutable globals), then types, then functions, with the exported entry point last or clearly marked.

- [ ] No module-level constant or `let` appears below the first function, test or hook. Lazy caches and counters go with the constants.
- [ ] Constants that several files need are exported from one place, not redeclared.

## 5. Functions, comments, style

Project rules are in `CLAUDE.md` (MUST DOs) and `conventions.md` (Python section).

- [ ] Every function has a comment definition (what, inputs, output); migration `up`/`down` are covered by the file header.
- [ ] Other comments only where the code isn't self-explanatory: the why, never the what. No commented-out code, no stale references ("see above" to something removed), no `TODO`/`TEMPORARY` without a removal condition. Grep for markers.
- [ ] Python: type hints on every parameter and return.
- [ ] No aligned assignments; single spaces. `'` not `&apos;`. Quarters, not seasons.
- [ ] No unused imports, variables, exports, parameters or dependencies.

## 6. Correctness under failure

- [ ] **Every call that leaves the process has a bound:** connect and statement timeouts, a deadline derived from the caller's own limit, a size limit on input.
- [ ] **Every loop or retry has a hard maximum** and is safe to repeat (idempotent). Check "all pending" style options for what they actually iterate.
- [ ] **Errors are classified:** transient (retry or pass through), permanent (fail), conflict (a defined path). Each path says what the user sees and what is logged.
- [ ] **Shared-state writes are race-safe:** one statement or constraint decides the outcome, not a read followed by a write. Unique violations are handled by name. Anything with a race gets a concurrent test (§9).
- [ ] **No silent failure:** every swallowed error is logged with a reason, and an alarm exists for the ones that matter.

## 7. Security and privacy in code

Detail in `.claude/docs/security-review.md`.

- [ ] Logs and thrown errors never carry email, name, address, message text, tokens or a database driver's error text. Log ids, error types, SQLSTATE and constraint names.
- [ ] Every query that returns a message, address or match is scoped by the session user in SQL.
- [ ] User-influenced values reach SQL, shell, filters and URLs only through parameters or an allowlist validated in full.
- [ ] No secret in the repo, a Dockerfile or CDK context. Least-privilege grants: new IAM statements and DB grants are as narrow as the single caller needs.
- [ ] Anything a test or script can do to data (delete, truncate) is refused outside local or dev.

## 8. Database and infrastructure

Detail in `migrations.md`, `sql.md`, `iac-review.md`, `cost-guardrails.md`.

- [ ] Migrations: expand/contract, tested `down`, `lock_timeout`, and a check of what the runner actually does (all pending migrations run in one transaction, so locks are held until the last one commits).
- [ ] `db/schema.sql`, seeds, fixtures and ERD match the latest migration.
- [ ] Every new resource has an explicit log retention (through `functionLogGroup` in `lib/lambda-helpers.ts`), a removal policy, a cost line in the PR, and nothing always-on without asking.
- [ ] Deploy order is written down, and each step is safe if the next one is delayed.

## 9. Tests

- [ ] Happy path, one validation failure, one authorization failure, and the illegal transition for any state change (`CLAUDE.md`).
- [ ] Concurrency primitives are tested with real concurrent connections that commit, and the test **fails against the unfixed code**.
- [ ] Timing-sensitive tests are run in a loop (at least 20 runs, all must pass) before the PR.
- [ ] Tests that commit data only run against a local database, delete only their own rows, and assert nothing about global counts.
- [ ] A migration test runs the migration's real SQL, both directions.
- [ ] Tests assert behavior (what the user or caller sees), not the wording of a comment or a log line, except log lines an alarm depends on.
- [ ] Run against a **fully migrated** database. Failures that appear after a `migrate:down` or on a stale database are setup errors, not bugs.

## 10. Docs and decisions

- [ ] A decision others would have to reverse-engineer has an ADR (`docs/adr/adr_template.md`).
- [ ] The docs that describe the changed area are updated in the same PR: `docs/onboarding/`, `conventions.md`, `.claude/plans/PLAN.md`, the README of the package.
- [ ] `EXPLAIN_BACK.md` is complete before tests are written and matches what shipped.

## How to run it

1. `git diff main --stat` for the file list; read every file once against §1 to §10.
2. List function names per package and look for repeats; grep each changed path's old name; grep `TODO|TEMPORARY|FIXME`.
3. Run the whole test suite, the Python suite, type checks, `cdk synth` for every stack (flag-gated ones included) and `cdk diff` for the stacks the PR touches. A refactor that should change nothing must show nothing in the diff.
4. Report findings as: what is wrong, where (`file:line`), the fix. Apply the mechanical ones; list the judgment calls.
