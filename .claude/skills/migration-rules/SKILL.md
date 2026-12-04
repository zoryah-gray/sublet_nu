---
name: migration-rules
description: Use when writing, reviewing or planning database migrations in SubletNU: adding, renaming or dropping columns, NOT NULL, indexes, backfills, expand/contract, or anything that must be safe while the previous app version is serving traffic.
---

# Migration Rules

**Every migration must be safe to run while the previous version of the app is
still serving traffic.** During a deploy, old and new code run simultaneously.

## Expand/contract — the only pattern used here

Renaming or dropping a column in one step breaks in-flight requests. Instead:

1. **Expand** — add the new column, nullable, no constraint. Deploy.
2. **Backfill** — populate it in batches. Deploy nothing.
3. **Dual-write** — new code writes both columns, reads the old. Deploy.
4. **Switch reads** — new code reads the new column. Deploy.
5. **Contract** — drop the old column. Deploy.

Each step is its own PR and its own deploy. Steps 1 and 5 are never in the same PR.

## Always

- Every migration has a tested `down`.
- No migration holds a lock on a large table without a `lock_timeout`.
- Adding an index on a populated table uses `CREATE INDEX CONCURRENTLY`.
- Adding a `NOT NULL` column with a default is safe on modern Postgres.
- Adding `NOT NULL` to an existing column: MigrationRunnerFn applies all pending
  migrations in **one transaction** (`singleTransaction: true`), and every lock is
  held until it commits. So the validated-CHECK pattern (`ADD CONSTRAINT … NOT VALID`,
  `VALIDATE`, then `SET NOT NULL`) only shortens the lock if the migration calls
  `pgm.noTransaction()`, which costs atomicity and `SET LOCAL lock_timeout`. Use a plain
  `SET NOT NULL` until a full scan of the table would take about a second; past that,
  use the pattern with `noTransaction()` and make every step safe to re-run.
- Migrations are reviewed against the currently deployed schema, not against main.
