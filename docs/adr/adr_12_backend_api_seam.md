# Architectural Decision Record (ADR)

Title: Backend API seam: per-user JWT token relay vs. a shared service key

Date: 12/04/26

Status:
**accepted** (12/27/26)

## Summary:

Issue and Context:

> The Next.js frontend (Vercel) needs to call the data API (API Gateway HTTP API + Lambda, ADR 4) on behalf of a signed-in student. The API must know which user is calling, and every query that returns a message, address or match must be scoped by that user in SQL (CLAUDE.md rule 4). Who proves the user's identity to the API: the user's own token, or the frontend?

Decision:

> Option 1, the per-user JWT token relay with the native HTTP API JWT authorizer, is chosen. The branch `feature/api-auth-session-api-gateway` already implements it.

## Details

### Context and Problem Statement

> The distributed-systems audit (`docs/reports/distributed-systems-audit-2026-11-21.md` §5.1, §8.1) recommends a per-user token relay. Vercel forwards the signed-in user's own Cognito access token as `Authorization: Bearer`, and API Gateway's native JWT authorizer verifies it. The alternative is a shared secret between Vercel and the API, with the user's identity passed as a header.
>
> The decision sets the trust boundary for every future data route (listings, matches, messages). It is expensive to reverse once routes depend on it: handlers read the caller from the authorizer context, not from a header.
>
> Constraints: production data (names, university emails, addresses, private messages); a personal AWS account with a budget under $30/month; no always-on compute; isolated subnets with no NAT.

## Considered Options

1. **Per-user JWT token relay (native HTTP API JWT authorizer)**
   - Roadmap
     - `HttpApi` with `HttpJwtAuthorizer` as the default authorizer, issuer = the Cognito pool, audience = the web client.
     - Vercel's server forwards the user's access token. Handlers read `sub` from the authorizer claims, resolve it to `users.id`, and scope SQL by that id.
     - The API requires the `openid` scope on every route (`defaultAuthorizationScopes`). Cognito access tokens carry the scopes the client requested and ID tokens carry none, so the Gateway rejects an ID token (403 expected; the AWS docs do not state the status code, so it is unconfirmed until the first live run) before any Lambda runs; the audience check alone accepts both (access tokens carry `client_id`, not `aud`).
     - A Lambda-side `requireAccessToken` check keeps the `token_use` check as a second layer and validates the `sub` and `email` claims.
     - Stage-level throttling and per-Lambda reserved concurrency protect the connection budget.
   - Pros
     - The token is the user's authority: a bug in the frontend cannot act as another user, because it never holds anyone else's token.
     - Free and fast: no authorizer Lambda, no extra cold start, and AWS owns the JWKS fetching and caching.
     - Rejections happen at Gateway before any Lambda runs, so invalid traffic costs nothing and never touches the database.
     - Supports CLAUDE.md rule 4 directly: the user id comes from a verified token, not from a request field.
   - Cons
     - The API is reachable from the internet by anyone with a valid token, including a student calling it directly. The handlers must be written as if every caller is hostile.
     - An access token that expires mid-request produces a 401 the frontend must refresh and retry (`proxy.ts` already refreshes before page loads, so this should be rare).
     - A token cannot be revoked instantly (it lives up to 1 hour); a soft-deleted user is caught by the Lambda's own `deleted_at` check, not by the token.
     - Needs a Pre Token Generation trigger to put `email`/`name` in the access token (Essentials feature plan, $0 at this scale).
2. **Shared service key between Vercel and the API**
   - Roadmap
     - Vercel holds one secret and sends it as an API key or custom header, plus an `X-User-Id` header naming the user.
     - The API trusts the header once the key checks out.
   - Pros
     - Simpler to wire: no Cognito claims, no token refresh path, no Pre Token Generation trigger.
     - The frontend's session logic is the only identity code.
   - Cons
     - A confused deputy: Vercel becomes a superuser that can act as any user. One frontend bug (or a leaked key) exposes every user's messages, addresses and matches.
     - The secret has to live in Vercel's environment and be rotated; CLAUDE.md rule 5 forbids it in the repo, a Dockerfile or CDK context, so it needs Secrets Manager plus a rotation story.
     - Breaks rule 4 in spirit: the "session user" in SQL becomes whatever header the frontend sent.
     - Invalid traffic still reaches a Lambda (and so the database) to be rejected, unless an authorizer Lambda is added.

3. **Lambda authorizer built on `aws-jwt-verify`**
   - Roadmap
     - An authorizer Lambda replaces the native JWT authorizer. It verifies the token with the awslabs `aws-jwt-verify` library (`CognitoJwtVerifier`, `tokenUse: 'access'`, `customJwtCheck` for the `sub` and email rules) and returns `{ isAuthorized, context }` as the API's default authorizer.
     - Handlers read the verified claims from the authorizer context instead of the JWT claims.
   - Pros
     - A maintained library owns signature, `kid`, issuer, expiry, client and `token_use` checks, so less hand-written code sits in the token path.
     - One place for custom claim rules, with no Gateway-versus-Lambda split.
   - Cons
     - An extra Lambda invocation on every authorizer cache miss, plus a cold start; billed against the account's shared free tier.
     - API Gateway caches the authorizer result (CDK default 5 minutes, up to 1 hour), so a disabled or erased user's token keeps working for the cache window; the native authorizer has no such window beyond the token's 1 hour life.
     - The authorizer must be outside the VPC to fetch Cognito's JWKS (there is no NAT), adding an internet-facing code path.
     - Still leaves some custom code (`customJwtCheck`, the context mapping), so it reduces rather than removes it.

### Decision outcome

> Option 1 is accepted and is the design already on the branch. Every data route uses the default authorizer and calls `requireAccessToken` first. Vercel forwards the signed-in user's own access token and retries once on 401.

#### **Chosen option**: Option 1, the per-user JWT token relay, because AWS's built-in JWT authorizer verifies tokens reliably and at no extra cost, which keeps the project inside its budget. It keeps the authority with each user's own token, which avoids the superuser risk of Option 2.

### Consequences

- **Harder to build than Options 2 and 3.** Option 1 needs token verification at two layers (Gateway and `requireAccessToken`), a Pre Token Generation trigger, and a frontend that forwards the token and retries once on 401.
- **No superuser.** Vercel holds only each user's own token, so a frontend bug can act only as the user it is serving. Option 2 was rejected because it made Vercel a superuser over every user's messages, addresses and matches, and it needed a shared secret to store and rotate. It also let invalid traffic reach the database and broke the rule that the session user comes from a verified source.
- **Option 3 was rejected for cost and exposure.** Its authorizer Lambda adds an invocation and a cold start on every cache miss, which runs against the free tier. Its cache window (5 minutes by default, up to an hour) lets a disabled or erased user's token keep working for that long, where the native authorizer has no window beyond the token's one-hour life. The authorizer also needs a path outside the VPC to fetch Cognito's keys, and it still leaves custom token code in the path.
- **The session user stays in SQL.** Every query is scoped by the `users.id` resolved from the verified token, never by a request field (CLAUDE.md rule 4). Option 2 would have made the session user whatever header the frontend sent.
- **Higher exposure, handled per handler.** The API is reachable from the internet, so each handler must authorize its own queries and is written as if its caller is hostile.
- **No extra cost.** The native authorizer adds no Lambda invocations, so the API stays within the $30/month budget.

## Revisit trigger

- A data route needs to be called by something that has no user token (a scheduled job, a webhook): add a separate, narrowly scoped internal path rather than a shared key on the public API.
- Access-token size pushes the cookies over their budget (`apps/frontend/__tests__/auth/token-size.test.ts`).
- Gateway request cost exceeds $5 / month.

---

## Confirmation

> **How will compliance with this ADR be verified?**

- `cdk synth` shows the authorizer attached at the API level (default authorizer), not per route; `apps/backend/test/api-stack.test.ts` asserts it.
- Every handler's first line is `requireAccessToken`; a test proves an ID token is rejected from inside the Lambda.
- No shared API key or `X-User-Id`-style header exists in the repo.
