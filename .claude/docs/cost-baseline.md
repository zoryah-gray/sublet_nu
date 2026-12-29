# Cost Baseline

> **Status:** template — fill in on Day 1 from the AWS Pricing Calculator (https://calculator.aws/), then update the Actual column on Day 16 and monthly thereafter.
> This file exists so that "is this too expensive?" has an answer a reviewer can check, rather than a judgment call made fresh each time.

**Hard ceiling:** $**\_\_** / month. Above this, something gets removed — not absorbed.
**Comfortable target:** $**\_\_** / month.
**Region:** **\_\_**

---

## Estimated vs. actual

| Service         | Configuration   | Estimated | Actual (Day 16) | Actual (M+1) | Notes                                  |
| --------------- | --------------- | --------- | --------------- | ------------ | -------------------------------------- |
| RDS PostgreSQL  |                 |           |                 |              |                                        |
| Lambda          |                 |           |                 |              |                                        |
| API Gateway     | HTTP API        |           |                 |              |                                        |
| S3              |                 |           |                 |              |                                        |
| CloudFront      |                 |           |                 |              |                                        |
| SQS             |                 |           |                 |              |                                        |
| SES             |                 |           |                 |              |                                        |
| Cognito         |                 |           |                 |              | verify current MAU free tier           |
| VPC endpoints   |                 |           |                 |              | per-AZ pricing                         |
| Route 53        | hosted zone     |           |                 |              | + domain registration, billed annually |
| CloudWatch Logs | 7-day retention |           |                 |              |                                        |
| Vercel          |                 |           |                 |              |                                        |
| **Total**       |                 |           |                 |              |                                        |

**Estimate vs. actual gap:** **\_\_**%
**Where the estimate was most wrong, and why:** **\_\_**

> The gap analysis is the point of this table. Being off by 40% on one line is the lesson; a total that happens to match is luck. Whatever you were most wrong about is the service whose pricing model you don't yet understand.

---

## Per-resource decision log

Every resource above should be traceable to a decision. When Claude Code or a future you asks "why RDS and not Aurora," the answer lives here.

| Resource | Alternative considered | Cost delta | Why chosen | Revisit when |
| -------- | ---------------------- | ---------- | ---------- | ------------ |
| HTTP API (`SubletNU-Api-<env>`) | REST API; ALB | HTTP API ~$1 per million requests; REST ~$3.50; ALB ~$16-22/month always-on | Native JWT authorizer is free, no always-on cost | A REST-only feature is needed |
| `UsersFn` (Node 22, 512 MB, reserved concurrency 10, VPC isolated subnets, no NAT) | Always-on container | $0 inside Lambda's free tier at NU scale | Pay per request; reserved concurrency 10 caps DB connections at 10 of the 60 budget | Sum of reserved concurrency across VPC Lambdas nears 60 |
| Powertools Logger JSON lines from `UsersFn` | Plain `console.log`; Lambda's JSON log format (ADR 14) | $0: about 525 bytes a line against 125 for `console.log`, written only on warnings, errors and provisioning; 100,000 lines is about 52 MB of the 5 GB free tier | Request ids on every line and Errors reduced to name and code | Log ingestion nears 5 GB a month |
| `ApiTestClient` (Cognito app client, dev only) and the CI `live-api-test` job | None needed; a smoke test by hand | $0: app clients have no charge, the job uses GitHub Actions minutes (free on a public repo), no new always-on resource | The live test needs a long-lived refresh token that the web client's 5 days can't give | The repo goes private (Actions minutes bill) |
| Pre Token Generation Lambda (Cognito V2_0, Essentials plan) | Lite plan (can't customize access tokens); Plus (no free tier) | $0 Cognito under 10,000 MAU; Lambda worst case about $0.52/month (3.6M invocations) | Only Essentials/Plus support V2_0; Essentials is already the plan | MAU nears 10,000 ($0.015/MAU above) |

---

## Known cost cliffs

Things that are cheap now and stop being cheap at a specific, nameable threshold. Fill these in as you discover them — this is the "reasoning about cost and scaling implications of service choices" artifact.

| Trigger                                      | Current headroom | What happens                        | Est. cost after |
| -------------------------------------------- | ---------------- | ----------------------------------- | --------------- |
| Lambda free tier (1M req/mo) exhausted       | Pre Token Generation runs on every sign-in and refresh: about 450k/month at 5,000 MAU, 3.6M if all were always active | Requests past 1M bill at $0.20 per million | about $0.52/month worst case |
| CloudFront free tier (1 TB/mo out) exhausted |                  |                                     |                 |
| SQS free tier (1M req/mo) exhausted          |                  |                                     |                 |
| RDS storage fills                            |                  |                                     |                 |
| RDS connection limit reached                 | UsersFn reserves 10 of the 60 budget (`DB_CONNECTIONS_ALARM`); each environment holds one (`db/pool.ts`, `max: 1`) | RDS Proxy or pool resizing required | RDS Proxy ~$11+/month |
| Polling volume at N active users             |                  |                                     |                 |

---

## Monthly review checklist

Run at the start of the first session each month.

- [ ] Cost Explorer, grouped by the `Project=SubletNU` tag — any service that moved more than 20%?
- [ ] Any resource in the bill that isn't in the table above? (That's an orphan or an untagged resource.)
- [ ] Any CloudWatch log group without a retention policy?
- [ ] Trusted Advisor cost-optimization checks — idle resources, unassociated Elastic IPs, unattached volumes.
- [ ] Update the Actual column. Do not skip this; the trend is worth more than any single month.
