# Reliable Stripe Webhook Processor

A test-mode billing backend that accepts signed Stripe events, commits them to a PostgreSQL inbox and updates local subscription and invoice projections asynchronously. Stripe owns billing state. This service maintains the local view an application can use to decide access.

```mermaid
flowchart LR
  C[Stripe-hosted Checkout] --> S[Stripe Billing]
  S -->|Signed webhook| H[Express ingestion]
  H -->|Commit before 204| Q[(PostgreSQL inbox)]
  Q -->|Claim with SKIP LOCKED| W[Workers]
  W -->|Read current billing state| S
  W -->|Fenced transaction| P[(Subscription and invoice projections)]
  P --> A[Inspection and access APIs]
```

## Local setup

Use Node.js 26 LTS (Node.js 24 LTS is also supported), npm, Docker Compose, a Stripe sandbox and the Stripe CLI. The application uses TypeScript strict mode, Express 5, PostgreSQL 17, node-postgres, Zod and Stripe SDK **23.2.0** with API version **`2026-11-18.endive`**.

```sh
npm ci
docker compose up -d --wait
```

Copy `.env.example` to `.env`. Keep the database URL on port 55439 unless you set a different Compose port. Add a sandbox `sk_test_…` key and run:

```sh
npm run migrate
npm run stripe:setup
stripe login
stripe listen --forward-to localhost:3000/webhooks/stripe
```

Copy the two price IDs printed by setup into `.env`. Copy the signing secret printed by the listener into `STRIPE_WEBHOOK_SECRET`. Use the listener’s test sandbox and verify that its event API version matches the pin. See the [Stripe setup guide](docs/stripe-setup.md) for version matching and the exact supported event list.

Run these in separate terminals:

```sh
npm start
npm run worker
```

```sh
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/ready
npm run stripe:customer -- --email=demo@example.test
npm run stripe:checkout -- --plan=monthly
npm run stripe:checkout -- --plan=yearly
npm run stripe:checkout -- --plan=monthly --trial-days=7
```

Open the printed URL and use Stripe’s successful card `4242 4242 4242 4242`, any future expiration and any three-digit CVC. Use a separate `--request-id` for each intentional creation. Reuse the same key and arguments when retrying the same request. Checkout supplies `client_reference_id` and metadata for correlation. [Stripe test payment methods](https://docs.stripe.com/testing).

## API

| Route                               | Purpose                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `GET /health`                       | Process liveness                                                               |
| `GET /ready`                        | Inbox schema and database connectivity                                         |
| `POST /webhooks/stripe`             | Verify raw bytes and accept test events durably                                |
| `GET /api/subscriptions/:id`        | Current local subscription and items                                           |
| `GET /api/subscriptions/:id/access` | Application access decision                                                    |
| `GET /api/webhook-events/:id`       | Safe event metadata, attempts and replays                                      |
| `POST /api/dev/customers`           | Create test customer with `email` and `requestId`                              |
| `POST /api/dev/checkout-session`    | Accept `customerId`, `requestId`, `plan`, optional `reference` and `trialDays` |
| `GET /api/dev/metrics`              | Queue totals, failures, retries, duplicate deliveries and local counters       |
| `POST /api/dev/events/:id/retry`    | Replay a retryable dead letter                                                 |
| `POST /api/dev/reconcile/:id`       | Refresh a known test subscription from Stripe                                  |

The default loopback listener allows direct local development requests. Configure a high-entropy `ADMIN_TOKEN` and send `Authorization: Bearer …` for hosted environments or whenever a token is configured. Production disables the development routes and requires the token for inspection. Terminate HTTPS at a trusted ingress and use a token even when the service itself binds to loopback behind a proxy.

## Processing guarantees

- The official SDK verifies the exact raw body and enforces timestamp tolerance. A valid event returns 204 after PostgreSQL commits. Database failures return 503 for Stripe redelivery.
- The inbox deduplicates Stripe event IDs and counts duplicate deliveries. Separate unique keys cover sessions, invoices, invoice failure attempts and trial warnings.
- Workers use short claims with `SKIP LOCKED`. Session-level advisory locks serialize Stripe reads and commits per resource. Claim fencing prevents a superseded worker from writing.
- Checkout completion, invoice success and webhook order do not determine access. Workers reconcile the current subscription. The application lets active subscriptions through, optionally allows unexpired trials and paused subscriptions, and supports a configurable grace window from first observed `past_due`. Scheduled and effective termination timestamps override access.
- Transient failures get bounded exponential backoff with jitter. Exhausted and permanent failures enter the dead-letter state. Expired leases are recovered by any worker. Replaying an eligible event resets its attempt budget and preserves its history.
- Raw verified payloads may contain personal data. Restrict database access and configure retention, backups and encryption before hosting. Rotate signing secrets with `STRIPE_PREVIOUS_WEBHOOK_SECRET` during overlap and remove it afterward.

## Test and demonstrate

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
docker compose exec -T postgres createdb -U app stripe_webhooks_test
DATABASE_URL=postgresql://app:local_password@127.0.0.1:55439/stripe_webhooks_test npm run migrate
TEST_DATABASE_URL=postgresql://app:local_password@127.0.0.1:55439/stripe_webhooks_test npm run test:integration
```

In PowerShell, set these variables with `$env:DATABASE_URL='…'` and `$env:TEST_DATABASE_URL='…'` before the respective commands. The integration suite truncates its tables and requires a dedicated database ending in `_test`. For optional sandbox smoke coverage, set `RUN_STRIPE_E2E=1` and export a real test key before running `npm run test:e2e`.

Locally verified with Node.js 24.13.0 and Docker PostgreSQL 17. The migrations ran twice against the application database, and the second run applied zero migrations. Vitest reported **36 passed** across unit and PostgreSQL integration suites. In a separate process smoke test, health and readiness returned 200, a signed fixture returned 204, and the worker recorded it as ignored after one attempt. The optional Stripe sandbox test was **skipped**. The local tests use SDK-signed event fixtures and mocked Stripe retrievals. Real Checkout, Stripe CLI delivery and test-clock renewals require an authenticated sandbox.

[Eight practical demonstrations](examples/README.md) · [Architecture and operations](docs/architecture.md) · [System design case study](docs/system-design-case-study.md) · [Interview questions](docs/interview-questions.md) · [Revision guide](docs/revision-cheatsheet.md)

## Scope and trade-offs

The service is single-account and test-only. Hosted deployments need an external identity and authorization layer for per-customer access, automated payload retention, external alerting and scheduled reconciliation. A Stripe outage can temporarily leave the local projection stale. Session advisory locks need direct PostgreSQL or session pooling. The service does not maintain a ledger or send customer notifications.
