# Architectural Decision Record (ADR)

Title: Account identity-conflict policy (ensure_user / users_email_key)

Date: 11/30/26

Status:
proposed | rejected | **accepted** | deprecated

## Summary:

Issue and Context:

> `ensure_user()` can hit `users_email_key`: the email already belongs to a _different_ `cognito_sub`. This happens when a Cognito user is deleted and recreated (new sub, same email), which is what blocked provisioning on 11/29/26. What does the system do when this happens?

Decision:

> _To be written by Z._

## Details

### Context and Problem Statement

> `ensure_user()` (`1796101774482_ensure-user-function`) is the shared Postgres function that the Cognito PostConfirmation trigger, and later every API request, call to resolve or create a `users` row for a given `cognito_sub`. It re-raises a `users_email_key` unique violation instead of handling it. Each caller then has to decide what an email that already belongs to another sub means.

## Considered Options

1. **Reject, surface, alarm (no automatic action)**
   - Roadmap
     - `ensure_user()` re-raises the `unique_violation`.
     - The caller catches it: the API returns `409 account_conflict`; the trigger blocks sign-in.
     - A metric filter on `constraint=users_email_key` fires an alarm (`AccountEmailConflict` in `lib/monitoring-stack.ts`).
     - Nothing in the database changes; a human looks at it.
   - Pros
     - Never silently merges two identities on the assumption "same email means same person". That assumption can be wrong: a recycled or compromised email, or someone deliberately attaching to an existing email. Getting it wrong could hand one person another's messages, listings and match history.
   - Cons
     - A real person can be stuck mid-conflict until someone looks at the alarm: a genuine availability cost, not just a security-conservative inconvenience.
     - Requires someone to actually respond to the alarm. Without that, this is "reject and ignore", not "reject and resolve".
2. **Automatic re-link (the old sub's row gets the new sub)**
   - Roadmap
     - On an email conflict, `ensure_user()` (or the caller) updates the existing row's `cognito_sub` to the new value instead of raising, treating "same email" as enough proof of "same person".
   - Pros
     - Resolves the conflict with no human involved, and never blocks a sign-in.
   - Cons
     - Trusts a single weak signal (email string equality) to re-point an identity that controls access to another person's private messages and listing data: the kind of account-takeover surface `.claude/docs/security-review.md` exists to catch early, not after launch.
     - Nothing (from Cognito, the user or an admin) confirms that the new Cognito identity is the same human as the old one; the match is inferred entirely from a string.

### Decision outcome

#### **Option 1**: Reject and require human approval

For security reasons, it is best to raise a 409 and investigate the cause. The situation is expected to be, the alarm the revisit trigger specifies will confirm it. if it happens in a real setting, the cause may be malicious or a unique situation (a user deletion that was interuppted and never cleaned up; a user deletes their account and later signs up again; a new signup blocked by someone else's stale leftover row).

### Consequences

> **Easier:** no re-identification logic to get wrong. The alarm on `users_email_key` is the single place this ever needs attention, and it's already part of the provisioning alarm set.
>
> **Harder:** a real student who, say, deletes and recreates their Google account with the same email is stuck until someone resolves it by hand. There's no self-service path in v1. That's an accepted gap, not an oversight, given the alternative is auto-trusting an identity merge.

## Revisit trigger

> An ADR without a reversal condition is a preference, not a decision.

- The alarm fires more than a handful of times in a real semester. At that volume, a manual admin action to resolve each one (not automatic re-linking) becomes worth building, before automation is ever considered.
- A legitimate, low-risk version of "same person, new sub" becomes common enough to matter, e.g. an auditable re-auth flow where the user proves control of both identities. That's a deliberate, verified re-link feature, not option 2's unverified auto-merge.

### Implementation note

> Account deletion is meant to remove both the Cognito user and the `users` row, so this conflict should only come from an orphaned row. Causes:
>
> - a deletion that removed the Cognito user but not the row;
> - a Cognito user deleted outside the app;
> - a soft-deleted row that still holds the email, because `UNIQUE (email)` covers deleted rows.
>
> To triage, check whether the blocking row's sub is still a live Cognito user.
>
> - ProvisionUserFn's conflict log line names that sub (`conflicting_sub=… old_row_deleted=…`), looked up with `account_conflict_owner(email)`, a Postgres function so the TypeScript API can reuse it (ADR 11).
> - `scripts/reconcile-users.sh --check-conflict <sub> <env>` answers with one `list-users` call.
>
> - **Gone:** stale leftover. Fast-track it by soft-deleting the row and freeing its email so `ensure_user` creates a fresh row. Never re-point the old row to the new sub.
> - **Live:** both identities exist right now. Do a full review.
>
> Flagged for later in `.claude/plans/PLAN.md` §7, with what to build and when.

---

## Confirmation

> **How will compliance with this ADR be verified?**

- The API returns `409 account_conflict` on an email conflict, never a silently re-pointed row (HANDOFF 2).
- A metric filter on `constraint=users_email_key` exists and is wired to the project's alerts SNS topic (`AccountEmailConflict`, `lib/monitoring-stack.ts`).
- No code path updates `users.cognito_sub` for an existing row outside an explicit, human-reviewed path.
