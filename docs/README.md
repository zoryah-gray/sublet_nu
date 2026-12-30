# SubletNU documentation

This page covers what SubletNU is and where to read about it. It holds no setup steps and no reference detail. It is for software engineers who are working on the project or want to understand it.

## What SubletNU is

SubletNU is a short-term housing marketplace for Northwestern University students: find, list and book sublets from fellow students. It is a web app (Next.js, hosted on Vercel) with a backend on Amazon Web Services (AWS).

The project is not in production yet. It will be, and will then serve real Northwestern students. The `dev` environment is deployed for test accounts and people testing the app. Testers are real people with real Gmail addresses, so every rule about protecting emails, tokens and logs applies to `dev` too.

The pages still show mock data. Sign-in is real, and the API serves one route, `GET /users/me`, which the frontend does not call yet.

## Architecture

The diagram shows the deployed pieces and who calls whom. A virtual private cloud (VPC) is a private network inside AWS. RDS is the AWS Relational Database Service.

```mermaid
flowchart LR
  B[Browser] -->|pages| V[Next.js on Vercel]
  B -->|sign-in redirects| C[Cognito]
  C <--> G[Google]
  C --> T1[AuthDomainFn]
  C --> T2[PreTokenGenerationFn]
  C --> P[ProvisionUserFn]
  V -.->|planned| A[HTTP API]
  CI[CI live test] --> A
  A -->|checks token| C
  subgraph VPC [VPC with no internet route]
    A --> U[UsersFn]
    U --> R[(RDS Postgres)]
    P --> R
    M[MigrationRunnerFn] --> R
    S[UsersSubsListFn] --> R
  end
```

## If you are working on it

Read these in order:

1. [Getting started](../README.md#getting-started): run the app on your machine.
2. [Local database](../apps/backend/README.md#local-database): Postgres, migrations and backend tests.
3. [Backend reference](onboarding/backend.md): find a stack, function, table or test.
4. [Frontend reference](onboarding/frontend.md): find a route, component or session file.
5. [Backend conventions](../apps/backend/docs/conventions.md): file names and code rules.

Common tasks:

- [Add an API route](onboarding/backend.md#api-routes)
- [Deploy](../apps/backend/README.md#deploy)
- [Run migrations on RDS](../apps/backend/README.md#migrations-on-rds)
- [Rotate the live-test token](../apps/backend/README.md#rotate-the-live-test-token)
- [Erase a user](../apps/backend/README.md#erase-a-user)

## If you want to understand it

Read these in order:

1. [The path of one request](onboarding/backend.md#the-path-of-one-request): from browser to database.
2. [Sign-in](onboarding/backend.md#sign-in): how Google, Cognito and the database fit together.
3. [Design decisions](onboarding/design-decisions.md): why the non-obvious choices were made.
4. The architecture decision records (ADRs) in [adr](adr/): the longer arguments.
