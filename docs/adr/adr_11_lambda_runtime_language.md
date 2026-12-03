# Architectural Decision Record (ADR)

Title: Lambda runtime language: Python for the identity layer, TypeScript for everything else

Date: 11/30/26

Status:
proposed | rejected | **accepted** | deprecated

## Summary:

Issue and Context:

> Today the Cognito trigger Lambdas are Python, while CDK and the frontend are TypeScript. No API-backed business-logic Lambda (sublets, favorites, messages, matches) exists yet. Which language should those Lambdas use, and should the existing Python change?

Decision:

> Split by domain. Python for the auth/identity layer, TypeScript for every other Lambda, alongside CDK and the frontend.

## Details

### Context and Problem Statement

> The distributed-systems audit (11/21/26) recommended TypeScript for API Lambdas, framed as upholding distributed-systems patterns. That framing doesn't hold: every correctness pattern this project relies on works equally well in Python. That includes the transactional outbox, idempotency keys via `UNIQUE` + `ON CONFLICT`, `SELECT ... FOR UPDATE SKIP LOCKED`, reserved-concurrency bulkheads and retry with backoff.
>
> The defensible argument is narrower, and has two parts:
>
> - **Shared types:** types shared between frontend and backend eliminate contract drift, which a written contract can only mitigate.
> - **One toolchain:** one toolchain is cheaper to maintain than two.
>
> This ADR decides how far to take that argument.

## Considered Options

1. **TypeScript everywhere (convert the existing Python triggers too)**
   - Pros
     - Contract drift is eliminated as fully as this stack allows: a changed shape anywhere is a compile error.
     - One toolchain: one package manager, linter, test runner, dependency audit and AWS SDK.
   - Cons
     - Rewrites working, auth-critical code that handles students' PII for consistency, not function.
2. **Python everywhere for Lambda (new API Lambdas included)**
   - Pros
     - Meets every distributed-systems pattern above.
     - One shared Python layer for connection handling, retries and logging across all Lambdas.
   - Cons
     - Does nothing for contract drift: no compiler-enforced agreement between a Python API and a TypeScript frontend.
     - The Python footprint grows with every feature, so the two-toolchain cost compounds.
3. **Split by domain: Python for the auth/identity layer, TypeScript for everything else**
   - Pros
     - The Python footprint is bounded by domain, not by the calendar. It doesn't grow as features ship, so the two-toolchain cost stays roughly fixed.
     - Contract drift is closed for the whole growing surface: new Lambdas import the same `packages/shared` types and zod schemas as the frontend.
     - No rewrite of working auth code.
   - Cons
     - The Python/TypeScript boundary itself (token claims, what `ensure_user()`'s callers expect) still relies on written-contract discipline.
     - Two toolchains persist permanently: bounded, but not zero.

### Decision outcome

> Option 3 targets both concerns instead of trading one for the other:
>
> - **Contract drift** is closed for the part of the system that keeps growing, because every new API Lambda shares types with the frontend from day one.
> - **Maintenance cost** stays bounded. The Python side is scoped to a domain that is already built and stable, not to "whatever existed before some date".
>
> A split that let Python grow alongside TypeScript would compound exactly the maintenance risk this decision is meant to avoid.

#### **Chosen option**: Option 3, split by domain, because it closes contract drift for every new Lambda while keeping the two-toolchain cost fixed, which resolves the audit's concern without rewriting working auth code.

#### Scope

| Side | Lambdas |
|---|---|
| **Python** (auth/identity) | Cognito triggers: `pre_sign_up.py`, `post_confirmation.py`, the planned Pre Token Generation trigger (HANDOFF 2), and any future auth trigger (e.g. Custom Message). Identity reconciliation: `functions/reconcile/users_subs_list.py`. Dev-only identity tools: `functions/checks/*` |
| **Node** | Every API-Gateway-backed and business-logic Lambda, in TypeScript. The migration and master-SQL Lambdas (`apps/backend/db/admin/*.mjs`) count as this side: same toolchain, and they handle no request/response shapes |
| **Across the boundary** | Logic that both Python and TypeScript callers need lives in **Postgres functions** (`ensure_user`, `campus_for_email`, `account_conflict_owner`). The function and its migration header are the written contract, so neither language reimplements it |

### Consequences

> **Easier:**
>
> - New Lambdas import `packages/shared`, so a renamed field or a changed nullability fails the build, not a student's request.
> - Connection handling, retries and logging for the growing part of the system are written once, in TypeScript.
> - No rewrite of auth-critical Python, and the Python surface doesn't grow with the product.
>
> **Harder:**
>
> - The Python/TypeScript boundary relies on written contracts, as it does today. This decision doesn't make it worse, but doesn't eliminate it either.
> - Two runtimes and their tooling persist indefinitely.
> - A new trigger that is only loosely auth-related needs a judgment call on which side it belongs to.

## Revisit trigger

> An ADR without a reversal condition is a preference, not a decision.

- The Python footprint stops being small and stable: an identity or security feature needs meaningfully more Python, or the auth layer starts calling into the TypeScript layer in ways that blur the boundary.
- `psycopg2`'s Lambda packaging friction (matching manylinux wheels to the architecture) becomes a recurring cost rather than a one-time setup.
- A second contributor joins who would need fluency in both stacks.
- Written-contract discipline at the boundary actually fails in production: a real drift bug reaches a real student.

---

## Confirmation

> **How will compliance with this ADR be verified?**

- Every Lambda behind a sublets, favorites, messages or matches route is TypeScript and imports its request/response types from `packages/shared`.
- The Python files in the Scope table gain no non-identity business logic.
- HANDOFF 2's Pre Token Generation trigger is written in Python.
