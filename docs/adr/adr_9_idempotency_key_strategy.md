# Architectural Decision Record (ADR)

Title: Idempotency key strategy for create-once operations

Date: 11/29/26

Status:
proposed | rejected | **accepted** | deprecated

## Summary:

Issue and Context:

> Sending a message (and later possibly match requests and others) must tolerate a client retrying the same logical attempt (a timeout, a dropped connection, a double-tap on a slow network) without performing the side effect twice. The question is what mechanism enforces that, and at what level it's configured.

Decision:

> Narrow pattern of enforcement for idempotency keys with single unique column addition

## Details

### Context and Problem Statement

> Several operations need to tolerate a client retrying the same logical attempt without performing the underlying side effect twice. Two real options exist, not one spectrum: a key stored on the row the operation creates, or a dedicated table of keys and stored responses.

## Considered Options

1. **Narrow: a unique column on the resource's own table**
   - Roadmap
     - The key is a plain column on the row the operation produces, e.g. `messages.client_request_id`, enforced by `UNIQUE (sender_id, client_request_id)` and `INSERT ... ON CONFLICT (sender_id, client_request_id) DO NOTHING`.
     - There's no separate key-to-response mapping. The key _is_ a column on the one row the action created, so "have I seen this key before" and "what row did it produce" are the same question, answered by the same index.
   - Pros
     - Minimal: one column, one constraint, no new table, no cleanup job.
     - Reuses the `UNIQUE` + `ON CONFLICT` conventions this schema already has.
   - Cons
     - Only works for "create exactly one row" operations; there has to be a natural resource row to attach the key to. An update, a delete, or a side-effecting action with no single created row doesn't fit.
     - No protection against a client reusing the same key for a genuinely different request body: the constraint sees only the key, not the payload.
     - No TTL: the key lives as long as the row. That's fine as long as nothing needs to reclaim idempotency records independently of the business data.
2. **General: a dedicated idempotency-keys table (Stripe's pattern)**
   - Roadmap
     - A standalone table, decoupled from any business table: `idempotency_keys(key, user_id, request_hash, response_status, response_body, created_at, expires_at)`.
     - Before running _any_ side-effecting operation, the server inserts into this table. A conflict means "already seen", and the stored response is replayed without re-running the operation.
   - Pros
     - Generalizes to any operation (updates, deletes, anything), because the record doesn't depend on the shape of the table the operation touches.
     - Catches key reuse with a different payload via `request_hash`, which option 1 can't.
   - Cons
     - Needs its own TTL/prune job.
     - Adds a second round trip on every protected request: insert-check, then the real operation, then a response write-back.
     - Real infrastructure to build and maintain for a capability nothing in scope today needs yet.

### Decision outcome

#### **Option 1**:

To adhere to idempotency, use a unique key column attached to db tables where client requests carry same logical attempt (without performing the side effect twice) since at current scope that only applies to two tables: messages and matches

### Consequences

> **Easier:** no new table, no TTL or cleanup job, and it reuses the pattern this schema already has conventions for (`UNIQUE` + `ON CONFLICT`). Adding idempotency to a new create-once endpoint later is a one-column, one-constraint change, not new infrastructure.
>
> **Harder:** if a future operation needs idempotency protection but doesn't produce a single row to attach a key to (an idempotent PATCH, a multi-table side effect), option 1 doesn't extend to it. That operation needs its own bespoke handling, or forces reopening this decision.

## Revisit trigger

> An ADR without a reversal condition is a preference, not a decision.

- An operation enters scope that needs idempotency protection but isn't a single-row create (an update, a delete, a fan-out). At that point, decide per operation whether a column-based approach still works or whether option 2's general table is finally worth building.
- More than one or two of these narrow columns accumulate across unrelated tables with near-identical semantics. That repetition is itself a signal the general table would now pay for itself.

---

## Confirmation

> **How will compliance with this ADR be verified?**

- `messages` has a `client_request_id` column and a `UNIQUE (sender_id, client_request_id)` constraint (`1796101774481_messages-client-request-id`).
- No `idempotency_keys` table exists in the schema. Its absence is the signal that option 1 is still the live decision, not an oversight.
