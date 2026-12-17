# SubletNU — Feature & Architecture Plan

> Edit this file freely. Claude reads it at the start of relevant sessions.
> Status tags: `[ ]` not started · `[~]` in progress · `[x]` done
> Last reconciled with the repo: 10/13/26 (after PR #9, `migration-tooling-implementation`).

**NOTE** While planning check if there's a shadcn equivalent.

**Paths:** npm-workspaces monorepo (ADR 5). Frontend paths below are relative to
`apps/frontend/` unless they start with `apps/` or `packages/`.

---

## 0. Where things stand

| Area | State |
|---|---|
| Frontend | All v1 pages built on **mock data** (`app/lib/mock-data.ts`); auth simulated with `CURRENT_USER_ID = 'user-jon'` |
| Frontend hosting | **Vercel Hobby** (ADR 4) |
| Shared types | `packages/shared` (`Sublet`, `Quarter`, `SubletDisplayStatus`), re-exported via `app/lib/definitions.ts` |
| Database | Schema + 4 migrations (`apps/backend/db/migrations/`, node-pg-migrate, raw SQL only — ADR 6); runs in local docker and CI only. **No deployed RDS, no repository layer, no app code reads Postgres yet** |
| AWS (CDK) | Only billing guardrails deployed: SNS alert topic + 4 budgets ($10/$25/$50 actual, $30 forecast). `apps/backend/functions/*` are empty placeholders |
| CI | `ci-frontend.yml` (typecheck, lint, vitest, build) · `ci-backend.yml` (typecheck, migrate up → down-all → up, jest DB tests) |

---

## 1. Navigation Architecture `[x]`

The hamburger **NavSidebar** (`app/components/nav-sidebar.tsx`) holds only top-level destinations; the **DashboardSidebar** (`app/components/dashboard-sidebar.tsx`) navigates within the account area.

| NavSidebar (hamburger) | DashboardSidebar |
| --- | --- |
| Home | Dashboard |
| Browse | My Listings |
| Dashboard _(entry point)_ | Favorites |
| | Requests & Matches (`/requests`) |
| | Messages |
| | Settings (`/settings`) |

**Rationale:** account-level features in both sidebars signal the wrong hierarchy. The hamburger gets you _to_ the account area; the dashboard sidebar navigates _within_ it.

---

## 2. Rendering Architecture

> **Sources:** [Next.js Rendering Strategies](https://medium.com/@md-lens/exploring-next-js-rendering-strategies-a-comprehensive-guide-f06cb3941f22) · [PPR in Production 2026](https://samcheek.com/blog/nextjs-partial-prerendering-production-2026) · [PPR Deep Dive](https://dev.to/pockit_tools/nextjs-partial-prerendering-ppr-deep-dive-how-it-works-when-to-use-it-and-why-it-changes-48dk) · [PPR in Next.js 16](https://www.ashishgogula.in/blogs/a-practical-guide-to-partial-prerendering-in-next-js-16) · [Next.js PPR Platform Guide](https://nextjs.org/docs/app/guides/ppr-platform-guide)

### 2a. Component-Level: Server vs Client

**Default: server component unless interactivity is required.**

| Needs | Use |
| --- | --- |
| Display data, no events | **Server component** — no bundle cost, zero hydration |
| `useState`, event handlers, forms | **`'use client'`** — isolated island |
| Browser APIs (`window`, `router.back`) | **`'use client'`** — not available on server |
| Context providers | **`'use client'`** — must wrap client tree |

**Pattern:** `page.tsx` (server) → passes data as props → imports small `'use client'` islands.

**Privacy rule at the boundary:** props passed to a Client Component are serialized into the page payload. Never pass another student's full `Sublet` to a client island — convert with `toPublicSublet()` (`app/lib/util-address.ts`) to a `PublicSublet` (no `streetAddress`, approximate coords) first. Exact address only for owner / confirmed renter (`canSeeExactAddress`).

**Anti-patterns to avoid:**

- Adding `'use client'` to a whole page just to use `useRouter` — extract a tiny `<BackButton>` instead
- Fetching data inside a client component when a server parent could pass it as props
- Wrapping entire layouts in `'use client'` context — keep contexts narrow
- setState placement — see `.claude/docs/react-state.md` (subscriptions via `useSyncExternalStore`, not setState-in-effect)

**Current pages (verified 10/13/26):**

```
Server pages:  /, /browse (+ browse-filters-client island), /sublet/[id], /dashboard,
               /listings, /listings/[id]/edit (ownership check → ListingForm island),
               /requests, /messages (+ messages-client island), /profile/[userId],
               /login, /signup
Client pages:  /favorites, /listings/new, /settings
404:           app/not-found.tsx — unmatched URLs and every notFound() call
```

### 2b. Page-Level: Partial Prerendering (PPR) `[ ]` — planned, not enabled

Next.js 16 ships PPR via `cacheComponents: true`. **`next.config.ts` does not set it yet** (it currently sets only `output: 'standalone'` and `outputFileTracingRoot`). Enable it once real data fetching exists — with mock data there's nothing dynamic to stream.

The dividing line is `<Suspense>`: everything outside = static shell, everything inside = streamed.

**Measured performance gains (p75 mobile, from the sources above):**

| Metric | Full SSR | PPR | Gain |
|---|---|---|---|
| TTFB | 300–800 ms | 20–80 ms | **4–10×** |
| LCP | 1.8–2.4 s | 0.6–1.2 s | **~3×** |
| CLS | variable | 0 (with sized skeletons) | eliminated |

### 2c. Per-Route Rendering Targets

| Route | Target | Notes |
| --- | --- | --- |
| `/` (home) | **SSG** | Pure static marketing content |
| `/browse` | **PPR** | Shell: layout, filter sidebar. Holes: results, pagination, map |
| `/sublet/[id]` | **PPR** | Shell: title, description, images, specs. Holes: favorite state, request/owner controls |
| `/listings` | **PPR** | Shell: header. Holes: listing cards with live request counts |
| `/listings/new` | **CSR** | Multi-step form |
| `/listings/[id]/edit` | **Server check → CSR form** | Ownership check must run before anything suspends (see §7, 404 status) |
| `/dashboard` | **PPR** | Shell: section headers. Holes: each card section |
| `/requests` | **PPR** | Shell: tabs/header. Holes: request tables |
| `/favorites` | **CSR** | Unfavoriting mutates the list in real time |
| `/messages` | **CSR island** | Polling per ADR 3 (WebSockets in v2) |
| `/profile/[userId]` | **PPR** | Shell: bio, name. Holes: public listings |
| `/settings` | **CSR** | All forms |

### 2d. PPR Suspense Boundary Rules

1. **One boundary per independent concern** — slow queries don't block fast ones.
2. **≤ 5–6 Suspense boundaries per route** — beyond that streaming overhead outweighs parallelism.
3. **Keep `searchParams` inside Suspense** — reading it in the static shell forces the whole page to SSR.
4. **Skeleton dimensions must match final content** — mismatched fallbacks cause CLS > 0.1.
5. **LCP images belong in the static shell** — `next/image` there emits `<link rel="preload">`.
6. **Call `notFound()` before any Suspense boundary or suspending `await`** — once streaming starts the status code is locked at 200 (Next docs, `loading.md` → Status Codes).

### 2e. Deployment Architecture — decided in ADR 4

**Split: Vercel Hobby (frontend) + API Gateway → Lambda → RDS PostgreSQL on AWS via CDK (backend).**

- RDS in a private subnet, reachable by security group only; Lambda in the VPC.
- Budget: **< $30/month** total (CLAUDE.md). Hard rules: no NAT Gateway, ALB, Multi-AZ RDS, provisioned Aurora, or always-on compute without stopping to ask with a $ estimate and cheaper alternative; every new resource's monthly cost in the PR; every log group with explicit retention.
- Hobby-tier eligibility depends on SubletNU staying non-commercial (no payments, ads, affiliate links, donations) — ADR 4's revisit trigger.
- _Superseded:_ the earlier SST/OpenNext → ECS Fargate + ALB + ElastiCache plan (~$50–100/month) broke the budget and the no-ALB rule.

### 2f. Client Component Folder Layout (actual)

```
app/components/
  sublet/      back-button, favorite-button, card-favorite-button, image-gallery,
               owner-controls, request-match-modal, sublet-card, sublet-mini-card
  listings/    listing-card, listing-form, listings-pagination, request-inbox,
               archive-button, delete-confirm-dialog
  dashboard/   received-requests-table, sent-requests-table, favorites-scroll-card
  requests/    cards-layout
  match/       confirm-sublet-button
  messages/    messages-client, conversation-panel, thread-row
  map/         interactive-map
  login_signup/ login-form, signup-form
  ui/          edit-profile-form, visibility-toggle
  (root)       navbar, nav-sidebar, dashboard-sidebar, search-bar, pagination,
               skeletons, confirm-dialog, loading-spinner, notification-banner, …
components/ui/ shadcn primitives + vendored map.tsx (shadcn-map)
app/lib/       definitions.ts, mock-data.ts, utils.ts (client hooks OK),
               util-address.ts (server-safe: no React imports)
```

`app/lib/utils.ts` imports a React hook, so **Server Components must not import it** — server-safe helpers go in their own module (precedent: `util-address.ts`).

---

## 3. Data Model

Sources of truth — read these, don't copy them here (an inline copy drifted before):

- **Schema:** `apps/backend/db/migrations/` builds it; `apps/backend/db/schema.sql` is the hand-maintained snapshot after the latest migration (verified identical on PR #9); `apps/backend/db/erd.md`.
- **Types and constants:** `packages/shared/src/types.ts` (`Sublet`, `PublicSublet`, `MatchRequest`, `User`, …) and `constants.ts`, imported as `@sublet-nu/shared/types` / `/constants` / `/terms` / `/utils` (no barrel). Frontend-only style maps and form/props shapes stay in `app/lib/definitions.ts`.
- **Conventions:** `.claude/docs/sql.md`, `.claude/docs/migrations.md`.

Notable decisions so far:

- Day 2: `Sublet.status` → `displayStatus` + `isDraft` + `confirmedRenterId` (stored), with `deriveSubletStatus()` in `app/lib/utils.ts` computing the display label. `MatchStatus` includes `cancelled` / `listing_removed`.
- Day 3 renames (DB → TS): `street_address`/`streetAddress` + new `city`, `state`, `zip_code`/`zipCode` (neighborhood dropped for specificity); `bedroom_count`, `bathroom_count`, `monthly_rent`, `roommate_count`, `monthly_utilities_cost`; `message_media.file_name`/`fileName`. `sublet_images.alt` added (no width/height — upload-pipeline concern).

---

## 4. Frontend Feature Roadmap

### Phase 1 — Match Request Flow `[x]`

1. `[x]` `MatchRequest`, `UserProfile`, `SubletStatus`, `MatchStatus` types + mock data (`CURRENT_USER_ID = 'user-jon'`; 13 mock sublets, 5+ profiles, mixed sent/received requests)
2. `[x]` `ownerId` on `Sublet` (visibility now via `displayStatus`/`isDraft` — see §3)
3. `[x]` **Request Match** on `/sublet/[id]` for non-owners (`request-match-modal.tsx`); owners get `owner-controls.tsx` (Edit / Archive / Delete with confirmation)
4. `[x]` **Owner badge** on SubletCard ("Your listing") and SubletMiniCard ("Yours")
5. `[x]` **Favorites guard** — can't favorite your own sublet (UI-only; enforce server-side when auth is real)

### Phase 2 — Listings Management `[x]`

Route: `app/(all_pages)/(logged_in)/(_dashboard)/listings/`

- `[x]` `page.tsx` (server) — owner's listings with status badge, request count, actions
- `[~]` Archive / Delete — confirmation dialogs built, but the actions are a simulated delay with no state change (`owner-controls.tsx` TODO). Real behavior: archive = `displayStatus → 'private'` (data kept); delete = soft delete (`display_status = 'deleted'`), per schema.sql's no-hard-delete convention
- `[x]` `/listings/new` — multi-step form (The Basics → Pricing, Availability & Details → Review)
- `[x]` `/listings/[id]/edit` — same form pre-filled; non-owner → 404
- `[x]` Per-listing request inbox (`request-inbox.tsx`)
- `[x]` Form fields: place type (+ roommate count for private room), street address / city / state / ZIP, bedrooms, bathrooms, monthly rent, utilities (included or monthly estimate), quarters, dates, title, description
- `[ ]` Media upload + featured image — placeholder panel only (see §5 photo upload)

### Phase 3 — Dashboard Enhancements `[x]`

Sections: Incoming Requests · In Talks · Confirmed Sublets · My Applications · My Listings. Withdraw/accept/decline/confirm are optimistic UI on mock data (see §7).

### Phase 4 — Requests & Matches Page `[x]`

Route: `/requests` (sidebar "Requests & Matches"). ReceivedRequestsTable (owner) + SentRequestsTable (renter), both with `fullPage` prop. `confirm-sublet-button.tsx` reused in the messages header.

### Phase 5 — Public Profile Pages `[x]`

Route: `/profile/[userId]` (server). Name, bio, joined date, public listings (as `PublicSublet`). Unknown id → 404; private profile card when `isPublic === false` and not own profile.

### Phase 6 — Settings Page `[x]`

Route: `/settings` (client). Profile, Notifications, Account, Listing defaults, Danger zone. `edit-profile-form.tsx` and `visibility-toggle.tsx` live in `app/components/ui/`. Helpers `toInitials`, `isNorthwesternEmail` in `app/lib/utils.ts`.

### Phase 7 — Browse + Owner Awareness `[x]` (one item deferred)

- `[x]` Browse shows only `displayStatus === 'public'`
- `[x]` "Your listing" indicator + "Edit listing" button replaces heart on own cards
- `[ ]` Match count badge on owner's cards (e.g. "3 requests") — deferred

### Phase 8 — Messages Enhancements `[x]`

Linked-sublet header, owner "Confirm Sublet" in header, match status chip in thread list.

### Phase 9 — Login / Signup `[x]` (UI only)

Login + 2-step signup, password strength, client validation, WCAG labels. Real auth is §5.

### Phase 10 — Map `[x]`

- `[x]` `coords` on `Sublet`; map shows all filtered sublets; marker click scrolls/pages to the card
- `[x]` **Privacy:** pins + shaded 200m circles at grid-snapped approximate coords (never exact); block-level address ("1200 block of …") for non-owners
- `[x]` **Performance:** marker clustering with chunked loading; circles culled to viewport at zoom ≥ 14 on a shared canvas; memoized markers; `useLeaflet` cached and draw/fullscreen plugins opt-in
- `[x]` **Data Saver** (`useSaveData`): desktop map waits for "Load map"; no animations, tiles fetched when idle. Real-world reach is small (`prefers-reduced-data` is flag-only; Chrome Lite mode removed 2022)
- `[ ]` Geocoding (`addressToLatLng` / `latLngToAddress`) via AWS Location Service when listings are created for real
- `[ ]` Optional: in-app "Data saver" setting (reliable, unlike the browser signals)

---

## 5. Backend Track

Done:

- `[x]` **Day 1** — cost baseline template (`.claude/docs/cost-baseline.md`), CDK billing alerts + budgets (PR #4)
- `[x]` **Day 2** — schema + ERD, frontend types aligned (PR #6); monorepo restructure + `packages/shared` (PR #7, ADR 5)
- `[x]` **Day 3** — node-pg-migrate + 4 migrations, local Postgres in docker-compose, backend CI, first DB test, column-rename audit, address privacy model, 404 page (PR #9, ADR 6)

Next candidates (order to be decided — each needs its own plan/branch per CLAUDE.md):

- `[ ]` **Repository layer** (`UserRepository`, `ListingRepository`, `MatchRepository`, `MessageRepository` per sql.md) — raw parameterized SQL; browse/search returns the `PublicSublet` shape **in SQL** and selects `street_address` only when the session user is owner or confirmed renter (CLAUDE.md rule 4). Removes the remaining exposure: `mock-data.ts` is bundled into ~12 client components today.
- `[~]` **Index optimization** — current branch `index-optimization`. Composite index column order must be justified (sql.md); `EXPLAIN (ANALYZE, BUFFERS)` for queries on tables > ~1,000 rows.
- `[ ]` **Match state machine** in `MatchRepository` — transitions in a row-locked transaction; withdraw becomes a real `→ cancelled` transition (fixes §7).
- `[~]` **Auth** — branch `implement-authentication`, ADR 8: Cognito + Google-only + Code/PKCE (replaces the NextAuth plan). Backend done in CDK (not deployed): `SubletNU-Data-<env>` (VPC + RDS) and `SubletNU-Auth-<env>` (user pool, PreSignUp domain gate, PostConfirmation provisioning, utils Layer). Frontend done (security-audited 11/01/26, re-audited 11/18/26; Next 16.4.6; all stacks pinned to us-east-2): Google-only `/login`, `/api/auth/{login,callback/cognito,logout}`, `proxy.ts` (hand-rolled `jose` sessions, 5-day cookies, silent refresh), DAL + first Server Action, password/email-change UI removed. Still to do (Day 6): replace `CURRENT_USER_ID` in ownership logic (`docs/onboarding/frontend.md`). Prod domain: `northwestern.edu` and any subdomain (`u.`, `alum.`, ...). Every `(logged_in)` route, including `/browse`, requires a session. Tests: `docs/onboarding/backend.md` § Tests. Auth env keys are in `.env.example`.
- `[~]` **AWS backend per ADR 4** — branch `feature/api-auth-session-api-gateway` (HANDOFF 2): `SubletNU-Api-<env>` (HTTP API + native JWT authorizer as default, stage throttle 10 rps / burst 10, `UsersFn` reserved concurrency 10 = 10 of the 60-connection budget), `GET /users/me`, `requireAccessToken`, `db/pool.ts` (`getPool`, `max: 1`), session resolution (fast path → `ensure_user` → separate `deleted_at` check), ADR 10's `409 account_conflict`, Pre Token Generation V2_0 (email/name in the access token), API 5xx + Pre Token error alarms. ADR 12 proposed, decision pending. Not deployed. Remaining: data routes on the repository layer. RDS (private subnet), Lambda, API Gateway via CDK. API and business-logic Lambdas are TypeScript; Cognito triggers and identity tooling stay Python (ADR 11). Cost estimate per resource before provisioning; explicit log retention. `postgis` is created as master by the one-time bootstrap stack, so `migrator_role` doesn't need `rds_superuser`.
- `[ ]` **Photo upload** — presigned S3 URLs (scoped prefix, short expiry, size-limited); revisit image width/height at that point.
- `[ ]` **Messaging** — persisted + polling (ADR 3); WebSockets in v2.
- `[ ]` **Notifications** — fan-out in application code (schema.sql notes why not triggers); email via SES later.
- `[ ]` **Quality Gates agent** — a dedicated Claude Code subagent (not the implementer) whose job is running `.claude/docs/quality-verification.md`'s checklist plus the `subletnu-security-review`/`iac-review` skills as an independent review pass, separate from whoever writes the code — to be designed in its own session, after `feature/api-auth-session-api-gateway` ships.
- `[ ]` **ADR 12 decision** — fill in Decision outcome (token relay is implemented; the ADR is `proposed`).
- `[ ]` **API post-deploy checks** — run `apps/backend/scripts/api-smoke.sh` on dev; sustained load just above 10 rps to confirm 429s come from Gateway, not Lambda throttling (ADVERSARIAL_REVIEW.md AR-9).
- `[ ]` **Erasure tombstone** — `ensure_user` should refuse a sub whose row was erased; today only the runbook order (disable Cognito user first) prevents resurrection (ADVERSARIAL_REVIEW.md AR-4).
- `[ ]` **Cognito UserAuthentication quota alarm** — sign-ins and token refreshes (and so the Pre Token trigger) share a 120 RPS default; nothing alarms on it yet.

---

## 6. Deferred / Out of Scope for Now

- Real-time notifications/messaging (v2 per ADR 3) — currently mock
- Email notifications — deferred to backend
- Mobile app — web-only
- Pages linked but not built: `/forgot-password`, `/terms` (see `TODO.md`)
- `components/ui/map.tsx` `react-hooks/exhaustive-deps` warnings (5) — vendored component; non-blocking
- Data retention purge job (1-year soft-delete purge, documented in `schema.sql`)

## 7. Known Structural Inconsistencies

- **A transient DB error leaves a Cognito user with no `users` row** (by design since PR B). `ProvisionUserFn` lets sign-in proceed on connect, statement or lock timeouts and deadlocks, because failing wouldn't help: Cognito keeps the user anyway and never reruns PostConfirmation for Google users. The log line `Provisioning DB error ... transient` fires the `ProvisioningDbError` alarm, and `scripts/reconcile-users.sh` finds the missing row. Closed for good by HANDOFF 2's API calling `ensure_user` on each request.
- ~~**`display_name` check-then-insert race**~~ Closed in PR B: `ensure_user` retries a `users_display_name_key` violation with a fresh name, up to 3 times.
- **Orphaned `users` row can block a new sign-up's email** (flagged 12/01/26, not built). Deleting an account should remove both the Cognito user and the row. If only the Cognito user goes, or the row is soft-deleted (`UNIQUE (email)` still covers it), a later sign-up with that email hits `users_email_key` (ADR 10, alarm `AccountEmailConflict`). Triage: is the blocking row's sub still live in Cognito? Gone = stale leftover; fast-track by freeing the email, never re-linking. Live = both identities exist; full review. Work, by when:
  - ~~**PR B:** the trigger logs `conflicting_sub` and `old_row_deleted` (never the email); then `reconcile-users.sh --check-conflict`.~~ Done. The lookup is the Postgres function `account_conflict_owner(email)` (ADR 11).
  - **HANDOFF 2:** the TypeScript API's 409 path calls `account_conflict_owner` and logs the same fields.
  - **With account deletion:** free the row's email before deleting the Cognito user, and decide between an active-rows-only unique index and tombstoning the email.
  - **When ADR 10's revisit trigger fires:** an admin fast-track action.
- **Concurrent refresh race** (accepted, documented instead of tested: finalized auth test 8). Two requests arriving with the same expired access token each call `/oauth2/token` with the same refresh token. Benign today: Cognito refresh-token rotation is off, so both succeed and the last `Set-Cookie` wins. Becomes a real bug (one request's refresh token invalidated) only if rotation is enabled.
- **Migrations on RDS: built, not yet run.** `MigrationRunnerFn` (`lib/migration-stack.ts`, invoke-only, runs as `migrator_role`). Blocker for end-to-end sign-in: `app_user` doesn't exist on RDS yet, so PostConfirmation fails with `role "app_user" does not exist`. Fix order: deploy the **one-time** `SubletNU-BootstrapMigratorRole-<env>` stack (`-c bootstrapMigrator=true`), invoke it once, confirm both roles, **`cdk destroy` it** (it can read the master secret and its VPC endpoint bills hourly), then invoke `MigrationRunnerFn` through the hand-made `DbMigrationRunnerInvoker` role. Steps: `apps/backend/README.md` § Migrations on RDS.

- **Withdraw is local UI state, not a status transition.** `app/components/dashboard/sent-requests-table.tsx` (and the same pattern in `app/components/requests/cards-layout.tsx`) keeps a `Set<string>` of "withdrawn" ids. The schema models withdrawal as `→ cancelled`; deleting the row would destroy the `last_transitioned_at` history the 7-day re-request cooldown needs. Fix with the match state machine (§5).
- **`/listings/[id]/edit` 404 returns HTTP 200** — `listings/loading.tsx` starts streaming before `notFound()`. No data leaks; options weighed in `TODO.md` ("Revisit later"). Revisit with the repository layer.
- **Exact addresses still in the client bundle** via `mock-data.ts` imports in client components — UI and page payloads are clean; the repository layer closes this (§5).
- **`docker compose up dev` requires DB keys** because `dev` depends on `db`, though the frontend doesn't read `DATABASE_URL` yet — decide whether to keep the dependency.
