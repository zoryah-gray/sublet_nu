# SubletNU

A short-term housing marketplace for Northwestern University students: find, list, and book sublets from fellow Wildcats.

This page covers how to set up and run the repository on your machine, and how deploys happen. It does not describe how the code works; start at [docs/README.md](docs/README.md) for that. It is for engineers working on the project.

## Tech Stack

The project uses these tools.

### Frontend

The frontend uses:

| Layer | Choice |
|---|---|
| Framework | [Next.js 16](https://nextjs.org) (App Router) |
| Language | TypeScript 5 |
| UI Library | [React 19](https://react.dev) |
| Styling | [Tailwind CSS v4](https://tailwindcss.com) |
| Component Library | [shadcn/ui](https://ui.shadcn.com) |
| Map | [shadcn-map](https://shadcn-map.vercel.app) (Leaflet + react-leaflet + leaflet.markercluster) |
| Icons | [Heroicons v2](https://heroicons.com) · [Lucide React](https://lucide.dev/icons) |
| Fonts | [Geist](https://vercel.com/font) (via `next/font`) |
| Testing | [Vitest](https://vitest.dev) · [Testing Library](https://testing-library.com) |

### Backend

The backend uses:

| Layer | Choice |
|---|---|
| Infrastructure | [AWS CDK](https://aws.amazon.com/cdk/) (TypeScript) |
| Database | PostgreSQL 17 on Amazon RDS |
| Auth | Amazon Cognito with Google sign-in |
| API | Amazon API Gateway HTTP API and AWS Lambda |

## Project Structure

The repository is an npm-workspaces monorepo ([ADR 5](docs/adr/adr_5_project_structure_backend_frontend.md)):

```text
apps/
  frontend/   Next.js app
  backend/    AWS CDK app, Lambdas, database
packages/
  shared/     types and helpers used by both apps
docs/         onboarding and decision records
```

## Getting Started

Run these steps from the repository root.

### Install

`.nvmrc` sets the Node version for local development and CI (run `nvm use`). At the next Node upgrade, also change `NODE_LAMBDA_RUNTIME` in `apps/backend/lib/lambda-helpers.ts`, the `node:` images in the `Dockerfile` and `docker-compose.yml`, and `engines.node` in `apps/frontend/package.json`.

Install the whole workspace:

```bash
npm install
```

### Settings for sign-in

Every signed-in page needs Cognito settings.

1. Copy `.env.example` to `.env.local` at the repository root.
2. Fill in `COGNITO_DOMAIN`, `COGNITO_CLIENT_ID` and `COGNITO_USER_POOL_ID` from the `CognitoDomainUrl`, `UserPoolClientId` and `UserPoolId` outputs of `SubletNU-Auth-dev`. Keep `COGNITO_REGION=us-east-2` and `APP_URL=http://localhost:3000`.
3. Link the file into the frontend: `ln -s ../../.env.local apps/frontend/.env.local`.
4. Check the link with `ls -la apps/frontend/.env.local`. It must be a symlink to `../../.env.local`.

Restart the dev server after you change these values. `vercel env pull` overwrites `.env.local`, so add the values again after it. Without them, protected pages return a 500.

The `dev` environment accepts Gmail accounts only.

### Run without Docker

Start the dev server, then open [http://localhost:3000](http://localhost:3000):

```bash
npm run dev --workspace=apps/frontend
```

### Run with Docker

The development container reloads on change. It also starts Postgres, so set the `POSTGRES_` values in `.env.local` first:

```bash
docker compose --env-file .env.local up dev
```

The production container runs `next build` and starts the server. It does not read `.env.local`, so sign-in does not work in it:

```bash
docker compose up prod
```

For the database alone, see [Local database](apps/backend/README.md#local-database).

The mock listings belong partly to the mock user Jon Doe (`user-jon`), who owns sublets 1, 3, 6 and 13.

## Deploy

Merging to `main` deploys the backend `dev` stacks from GitHub Actions. There is no production deployment yet. Full steps are in [Deploy](apps/backend/README.md#deploy).

## Scripts

Run the frontend scripts from the root:

```bash
npm run dev --workspace=apps/frontend         # Start development server
npm run build --workspace=apps/frontend       # Production build
npm run start --workspace=apps/frontend       # Start production server
npm run lint --workspace=apps/frontend        # Run ESLint
npm run typecheck --workspace=apps/frontend   # Type check
npm run test --workspace=apps/frontend        # Run test suite
```

Backend commands are in the [backend README](apps/backend/README.md).

## Current Features

The app has these features, on mock data except sign-in:

- **Browse** — search, filter by price/quarter/dates/place type, paginated results with interactive map (marker clusters, popup previews, click-to-scroll card sync)
- **Sublet detail** — image gallery, availability, details, match request modal
- **Dashboard** — profile, listings preview, incoming requests, favorites carousel
- **Listings management** — create (3-step form), edit, archive/restore, delete with confirmation dialogs
- **Messages** — threaded conversation view
- **Favorites** — saved listings with scroll carousel
- **Notifications** — bell with unread count, dismiss individual or clear all
- **Sign-in**: Google through Amazon Cognito

## Planned

These are not built yet:

- Real data from PostgreSQL in place of mock data
- File uploads for listing images and videos
- Matches page (accepted requests pending confirmation)
- Public profile pages
- Saving settings
- Real-time notifications

## Claude Code tooling (note to self)

This note records where two review skills came from.

The AWS skills `aws-security` and `aws-well-architected-review` were **copied** from `aws/agent-toolkit-for-aws` @ `e70c297d` into `.claude/skills/`. They are **not** installed through the `aws-core` plugin; the plugin/MCP route was deliberately deferred and should be revisited. Details and refresh steps: `.claude/docs/skills-registry.md`.
