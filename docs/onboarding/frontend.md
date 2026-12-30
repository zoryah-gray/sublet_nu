# Frontend reference

This page lists the routes, components, session code and tests in `apps/frontend/`. It holds no setup steps (see [Getting started](../../README.md#getting-started)) and few reasons (see [design decisions](design-decisions.md#frontend)).

The frontend uses Next.js 16.4.6 (App Router), React 19, TypeScript, Tailwind CSS v4, shadcn/ui and Vitest, hosted on Vercel ([ADR 4](../adr/adr_4_revisiting_architecture.md)). Next.js 16 differs from older versions. Read `node_modules/next/dist/docs/` before you use an API; for example, `middleware.ts` is now `proxy.ts`.

## What exists today

The state of the app is:

- Every version 1 page uses **mock data** ([mock-data.ts](../../apps/frontend/app/lib/mock-data.ts)). No page calls the backend yet.
- Sessions are **real Cognito sessions**. Ownership logic still uses the mock `CURRENT_USER_ID = 'user-jon'` until the data routes exist.
- `app/robots.ts` tells every crawler `Disallow: /`. This is advisory; the sign-in wall is the real control.
- S3 (Amazon Simple Storage Service) images are planned. They must use a private bucket and presigned URLs issued after `requireSession()`. With `next/image`, limit `images.remotePatterns` to the bucket and do not optimize presigned URLs.

## Routes

Pages are under `app/(all_pages)/`:

| URL                                                               | Folder                                    | Session  |
| ----------------------------------------------------------------- | ----------------------------------------- | -------- |
| `/`                                                               | `app/page.tsx`                            | Public   |
| `/login`                                                          | `(all_pages)/login/`                      | Public   |
| `/signup`                                                         | Redirects to `/login` in `next.config.ts` | Public   |
| `/browse`                                                         | `(logged_in)/browse/`                     | Required |
| `/sublet/[id]`                                                    | `(logged_in)/sublet/[id]/`                | Required |
| `/profile/[userId]`                                               | `(logged_in)/profile/[userId]/`           | Required |
| `/dashboard`, `/favorites`, `/messages`, `/requests`, `/settings` | `(logged_in)/(_dashboard)/`               | Required |
| `/listings`, `/listings/new`, `/listings/[id]/edit`               | `(logged_in)/(_dashboard)/listings/`      | Required |

The route handlers are under `app/api/auth/`: `login`, `callback/cognito` and `logout`.

## Components and libraries

The main folders are:

| Path                                            | Holds                                                                                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/components/`                               | Client components and UI pieces: `dashboard`, `listings`, `login_signup`, `map`, `match`, `messages`, `modals`, `requests`, `sublet`, `ui`, plus single files such as `navbar.tsx` |
| `components/ui/`                                | shadcn/ui and map components                                                                                                                                                       |
| `app/context/notifications.tsx`                 | Notification bell state                                                                                                                                                            |
| `app/actions/`                                  | Server Actions                                                                                                                                                                     |
| `app/lib/definitions.ts`                        | Frontend-only style maps, labels and form shapes                                                                                                                                   |
| `app/lib/utils.ts`, `app/lib/academic-terms.ts` | Shared utilities                                                                                                                                                                   |
| `app/lib/util-address.ts`                       | Address privacy helpers                                                                                                                                                            |
| `packages/shared`                               | Types and constants, imported by subpath such as `@sublet-nu/shared/types`                                                                                                         |

Rules: server components by default, small `'use client'` islands, and never pass another student's exact address to a client component (use `toPublicSublet`).

## Session code

The session files are:

| Path                                                                 | Holds                                                             |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [proxy.ts](../../apps/frontend/proxy.ts)                             | Session gate before every matched request                         |
| `app/lib/auth/session.ts`                                            | The gate's logic: proceed, refresh or redirect                    |
| `app/lib/auth/tokens.ts`                                             | Token verification                                                |
| `app/lib/auth/cookies.ts`                                            | Cookie names, options and size limits                             |
| `app/lib/auth/cognito.ts`, `pkce.ts`, `config.ts`, `login-errors.ts` | Cognito calls, PKCE, settings, error codes                        |
| `app/lib/dal.ts`                                                     | `verifySession`, `requireSession`, `getSessionUser` (server only) |

PKCE is Proof Key for Code Exchange. The sign-in sequence from the browser's side is:

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as proxy.ts
  participant L as /api/auth/login
  participant C as Cognito and Google
  participant CB as /api/auth/callback/cognito
  B->>P: GET /browse (no cookie)
  P-->>B: 307 /login
  B->>L: Continue with Google
  L-->>B: 307 Cognito authorize (PKCE challenge, state, nonce) + pkce cookie
  B->>C: sign in
  C-->>B: 302 callback with code and state
  B->>CB: GET callback
  CB->>C: POST /oauth2/token (code and verifier)
  CB-->>B: 307 /browse + access, id and refresh cookies
  B->>P: GET /browse (cookies)
  P-->>B: proceed, or refresh silently if the access token expired
```

The behavior is:

- **Cookies:** `subletnu-access`, `-id`, `-refresh` and a 10-minute `-pkce`. All are `HttpOnly`, `SameSite=Lax` and `Path=/`, with a 5-day maximum age (`-pkce`: 10 minutes). Production adds `Secure` and the `__Host-` prefix.
- **Protected paths:** `PROTECTED_SEGMENTS` in `proxy.ts` lists them, including all of `/api` except the auth handlers. Unknown paths pass through to the 404 page. A new signed-in route must be added to the list.
- **Gate:** a valid token proceeds; an expired one gets one refresh; a bad signature or malformed token clears the cookies and redirects without a refresh.
- **Token checks:** RS256 only. The issuer is pinned to this user pool. Access tokens must match `client_id` and `token_use: 'access'`. ID tokens must match `aud`, `token_use: 'id'`, and the nonce at sign-in. `exp`, `iat` and `sub` are required. An expired token is refreshable only if it was issued to this client.
- **Signing keys:** `jose` caches Cognito's public keys in memory for 10 minutes with a 3 s fetch timeout. It refetches early only for an unknown key id, at most once every 30 s.
- **Matcher:** it skips only `_next/static/`, `_next/image`, `favicon.ico`, `stock_images/` and the callback. New public files go in `public/stock_images/` or are added to the matcher.
- **Caching:** every auth route handler response and every proxy redirect or refresh sends `Cache-Control: no-store`.
- **Security headers** (`next.config.ts`): `X-Frame-Options: DENY`, a content security policy (CSP) with `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` and HTTP Strict Transport Security. There is no script CSP yet.
- **Server Actions:** each one calls `requireSession()` itself.
- **Errors:** they reach `/login?error=<code>` from a fixed list. Query text is never rendered.
- **Display:** `getSessionUser()` verifies the ID token (signature, issuer, audience, same `sub` as the access token) and feeds the dashboard sidebar. Initials come from `avatarInitials` in `packages/shared`.

## Settings

The app reads `COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`, `COGNITO_USER_POOL_ID`, `COGNITO_REGION` and `APP_URL`. A missing value makes protected routes fail closed with a 500. Setup is in [Getting started](../../README.md#getting-started).

## Tests

The frontend tests are:

| Path                                  | Covers                                                                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `__tests__/auth/auth-tokens.test.ts`  | Proxy branches, protected list, matcher, token pinning, data access functions, the Server Action, cookie size, no-store |
| `__tests__/auth/login-logout.test.ts` | Login, callback (redirect, state, PKCE, nonce) and logout                                                               |
| `__tests__/*.test.ts(x)`              | Components, pages and utilities                                                                                         |
| `e2e/auth.spec.ts`                    | Route guards in a browser (Playwright)                                                                                  |

Playwright 1.64 has no Chromium build for macOS 13.
