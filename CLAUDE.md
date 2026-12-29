@AGENTS.md

# SubletNU

## Project Overview

A Nextjs web application for a short-term housing marketplace for Northwestern University students — find, list, and book sublets from fellow Northwestern students.

### Tech Stack

#### Frontend

| Layer             | Choice                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Framework         | [Next.js 16](https://nextjs.org) (App Router)                                                 |
| Language          | TypeScript 5                                                                                  |
| UI Library        | [React 19](https://react.dev)                                                                 |
| Styling           | [Tailwind CSS v4](https://tailwindcss.com)                                                    |
| Component Library | [shadcn/ui](https://ui.shadcn.com)                                                            |
| Map               | [shadcn-map](https://shadcn-map.vercel.app) (Leaflet + react-leaflet + leaflet.markercluster) |
| Icons             | [Heroicons v2](https://heroicons.com) · [Lucide React](https://lucide.dev/icons)              |
| Fonts             | [Geist](https://vercel.com/font) (via `next/font`)                                            |
| Testing           | [Vitest](https://vitest.dev) · [Testing Library](https://testing-library.com)                 |

#### Backend

| Layer          | Choice                                              |
| -------------- | --------------------------------------------------- |
| Infrastructure | [AWS CDK](https://aws.amazon.com/cdk/) (TypeScript) |
| Database       | PostgreSQL 17 on Amazon RDS                         |
| Auth           | Amazon Cognito with Google sign-in (ADR 8)          |

---

## Project Architecture

- Monorepo (npm workspaces): `apps/frontend`, `apps/backend`, `packages/shared` — see `docs/adr/adr_5_project_structure_backend_frontend.md`
- Route groups: (all_pages), (logged_in), (\_dashboard)
- Server components by default, 'use client' islands for interactivity, make server vs client distinctions
- Mock data in apps/frontend/app/lib/mock-data.ts -- to be replaced with DB later

### Key Files and directories

| Layer                                  | Choice                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/frontend/app/`                    | the Next.js app's root file                                                                                                                                                                                                                                                                                                |
| `apps/frontend/app/(all_pages)`         | all route pages are in this directory                                                                                                                                                                                                                                                                                      |
| `apps/frontend/app/components`          | all client components and UI elements are in this directory                                                                                                                                                                                                                                                                |
| `apps/frontend/app/lib/definitions.ts`  | Frontend-only definitions: Tailwind style maps, display labels, form and props shapes. Types shared with the backend live in `packages/shared/src/types.ts` (import `@sublet-nu/shared/types`) |
| `apps/frontend/app/lib/utils.ts`        | Utility functions used by multiple components and routes                                                                                                                                                                                                                                                                   |
| `apps/backend/`                         | AWS CDK infrastructure stack                                                                                                                                                                                                                                                                                                |
| `apps/backend/lib/api-stack.ts`        | The API stack and its route table (`API_ROUTE_GROUPS`); add routes here                                                                                                                                                                                                                                                              |
| `apps/backend/functions/helpers/typescript/` | Code shared by TypeScript handlers: access check, session resolution, errors, retry, logging                                                                                                                                                                                                                      |
| `apps/backend/functions/helpers/python/` | The Python Lambda layer (`utils.py`) and the RDS certificate bundle every Lambda uses |
| `packages/shared/`                      | Domain types shared between `apps/frontend` and `apps/backend` (DB-schema-relevant enums/types — see the `sql-conventions` skill)                                                                                                                                                                                              |
| `references_mockups/`                   | files with the suffix _\_references are design inspiration reference photos and files with suffix _\_mockups are directly designed implementation and supercede any major design designs from \*\_references. For example, if given a dashboard_reference and dashboard_mockup, dashboard_mockup should be followed first. |

## Production Constraints

**IMPORTANT**: SubletNU is not deployed to production yet, but it will be, and it will serve real Northwestern students (today only `dev` is deployed, for test accounts and testers with real Gmail addresses). It holds
names, university emails, home addresses, and private messages. It runs on a personal
AWS account with a target budget under $30/month.

Always-read docs: `.claude/docs/cost-guardrails.md`, `.claude/docs/cost-baseline.md`,
`.claude/docs/quality-verification.md` (code-quality audit run over the branch before the explain-back gate and the PR — read it before every pull request).

Task-triggered rules are skills in `.claude/skills/` (load by description; the matching `.claude/docs/*.md` file is only a pointer): `subletnu-security-review`, `iac-review`, `migration-rules`, `sql-conventions`, `data-validation` (which layer — form, server, DB — enforces each rule), `react-state-placement`, `testing-strategy`.

### Non-negotiable

1. Never provision a NAT Gateway, Application Load Balancer, Multi-AZ RDS, provisioned
   Aurora, or any always-on compute without stopping and asking first. State the monthly
   cost in dollars and offer the cheaper alternative before proceeding.
2. Every new AWS resource in a CDK diff must be accompanied by its estimated monthly
   cost in the PR description.
3. Every CloudWatch log group must set an explicit retention period. Default is never-expire.
4. Any query returning a message, address, or match must be scoped by session user ID
   **in the SQL**, not filtered in JavaScript after the fact.
5. Secrets never enter the repo, a Dockerfile, or a CDK context value.

## Adding New Features or Fixing Bugs

**IMPORTANT**: When you work on a new feature or bug, create a git branch first. Then work on changes in that branch for the remainder of the session.

1. **Open New Git Branch**: Every new feature must open a new git-branch
2. **Enter Plan Mode**: a plan must be generated based off `.claude/PLAN.md`, `docs/adr` for architectural decisions, and asking elaboration questions. Security and feature tradeoffs must be included.
   1. Extract patterns you observe into separate files: If key architectural decisions need to be made, document the architectural patterns, design decisions, and conventions used with the `docs/adr/adr_template.md`
3. **Explain-Back Gate**: after implementation, before tests, produce an
   `EXPLAIN_BACK.md` in the branch listing every non-obvious decision made — each
   index and why that column order, each IAM statement and what it permits, each
   error path and what the user sees. I must be able to explain each item without
   the file open before the branch merges. If I cannot, we revert the change and
   re-derive it together rather than keeping it.

4. **Write Test Cases**: Tests must pass before continuing. At minimum, every PR that changes behavior must test: the happy path, one validation failure, one authorization failure, and — for any state transition — the illegal transition. See the `testing-strategy` skill for component/browser testing strategy.

## Prompt & Instruction Handling

Use progressive disclosure, instead of including all instructions, create a brief index pointing to other markdown files in .claude/docs for specialized topics

- Include file:line references instead of code snippets

## Coding Conventions

- Quarters not Seasons
- Use ' not &apos;
- setState placement — see the `react-state-placement` skill
- File grouping: a file holds several related exports, never one lone export (no `search.ts` with a single constant). Group by domain or behavior; only framework entry points (Next.js page or route, Lambda handler, migration, CDK stack class) stand alone. A type or literal used by both apps lives in `packages/shared` (`types.ts` type-only, `constants.ts` with no imports, functions by behavior), imported by subpath, with no barrel. One-time CDK stacks live in `apps/backend/lib/one-time-stacks/`. If unsure where something belongs, flag it instead of guessing.

## IMPORTANT! MUST DOs

### Commenting and Variable Assignment Conventions

- Every function has a function comment in this form: a description of at most 3 concise lines, then `Input:` and `Returns:` each on its own line, listing the name and type (`Input: \`name\` (Type), ...`, `Returns: \`Type\`: what it holds`). Python docstrings use the same lines.

```ts
/**
 * Rounds the house number down to its hundred block.
 * Input: `streetAddress` (string)
 * Returns: `string`: the approximate street line
 */
```

- Other comments only for non-obvious behavior (ordering, security reasons, cross-file contracts). Never restate code, narrate history, cite review IDs, leave commented-out code, or draw banner lines. Docs (`.md`), SQL, `db/migrations/` and vendored `components/ui/map.tsx` are exempt.
- Variable assignments and defintions do not need to be aligned and should have single spaces between each other. For example,

```ts
const someVariable: {
    placeType: sublet.placeType ?? 'entire',
    roommates: sublet.roommates ?? 0,
    address: sublet.address,
};
```

NOT

```ts
const someVariable: {
    placeType:         sublet.placeType         ?? 'entire',
    roommates:         sublet.roommates          ?? 0,
    address:           sublet.address,
};
```

## Skills, Reviewers & Doc Upkeep

- Before any code change: re-read this file and the .claude/docs/ files relevant to the task.
- Installed reviewers are listed in .claude/docs/skills-registry.md. They review; they do not generate.
  - Plan Mode: aws-well-architected-review and aws-security for CDK, Lambda, IAM review.
  - While coding: security-guidance stays on; fix its warnings before moving on.
  - Before every PR: run code-review and a security-guidance diff pass; list findings in the PR.
  - Alongside those reviews, before every PR: review AI-generated code for technical debt, security vulnerabilities and over-engineered logic; list findings in the PR.
- Any plugin, skill, hook or MCP server that would touch AWS credentials: flag it and ask first.
- Never deploy from a plugin. Deploys run from CI on merge to `main` (`.github/workflows/ci-backend.yml`) and follow cost-guardrails.md; merging a branch deploys its stacks.
- After any code change, update the affected .claude/docs file or skill in the same branch.
- EXPLAIN_BACK.md still comes before tests; reviewers do not replace it.

## Project Plan

Continue from .claude/plans/PLAN.md
