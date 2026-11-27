# Designing a Reliable Stripe Subscription Webhook Processing System

## Problem and requirements

A subscription backend must surface up-to-date access decisions even when payment notifications are duplicated, delayed, unordered or temporarily undeliverable. It must support monthly and yearly plans, trials, invoice outcomes, plan changes and termination. The receiver must authenticate deliveries, acknowledge quickly after durable persistence and tolerate application restarts. Operators need a bounded recovery path and enough audit metadata to diagnose failures without exposing payloads.

## Checkout and webhook lifecycle

```mermaid
sequenceDiagram
  actor Tester
  participant API
  participant Stripe
  participant Inbox
  Tester->>API: Request monthly/yearly Checkout
  API->>Stripe: Create Session with idempotency key
  Stripe-->>Tester: Hosted Checkout URL via API
  Tester->>Stripe: Enter Stripe test payment method
  Stripe->>Inbox: Signed Checkout and billing notifications via receiver
```

The hosted form handles payment data. Checkout completion associates IDs. Delayed payment methods can emit asynchronous success and failure. The subscription projection and application policy determine access.

## Webhook ingestion

```mermaid
sequenceDiagram
  participant Stripe
  participant HTTP
  participant PostgreSQL
  Stripe->>HTTP: Raw JSON and Stripe-Signature
  HTTP->>HTTP: SDK verification and envelope validation
  HTTP->>PostgreSQL: Insert or count duplicate
  alt Commit succeeds
    PostgreSQL-->>HTTP: Commit complete
    HTTP-->>Stripe: 204
  else Database unavailable
    HTTP-->>Stripe: 503
  end
```

Raw bytes and timestamp tolerance protect the authenticated envelope. Invalid deliveries are rejected before storage. A valid acknowledgement means the inbox owns eventual processing. PostgreSQL survives worker loss and can atomically update the inbox and projections. An in-memory queue would lose acknowledged work on process termination.

## Background processing

```mermaid
sequenceDiagram
  participant Worker
  participant PG as PostgreSQL
  participant Stripe
  Worker->>PG: Claim one event and write attempt
  PG-->>Worker: Commit claim token and lease
  Worker->>PG: Lock resource on the session
  Worker->>Stripe: Retrieve current resource
  Stripe-->>Worker: Current billing snapshot
  Worker->>PG: Check fence and commit projection + outcome
  Worker->>PG: Release resource lock
```

`FOR UPDATE SKIP LOCKED` lets independent workers choose distinct rows without blocking each other during claims. Claim transactions stay short. One PostgreSQL session is occupied while the worker retrieves Stripe state, but the transaction is closed. The fence checks the token and expiration before writing and again before final status update. A replacement claim invalidates the original token.

## Subscription synchronization and access

```mermaid
flowchart LR
  S[Subscription ID from signed event] --> L[Per-subscription advisory lock]
  L --> R[Read current subscription and items]
  R --> U[Upsert subscription and replace items atomically]
  U --> A[Evaluate application access policy]
```

Stripe owns subscription lifecycle, renewal, price and collection. An event can be old by the time it reaches this service. Fetching under a per-resource lock prevents a slow local reader from overwriting a later local refresh. Distinct subscriptions can reconcile concurrently. Stripe state may still change after retrieval. A later event or reconciliation converges the projection.

Active allows access. Trialing requires policy permission and an unexpired trial. Past due can receive an observation-based grace window. Paused requires explicit permission. Terminal and incomplete states deny access. A scheduled end can override an otherwise allowed status when its effective boundary passes.

## Invoice processing

```mermaid
flowchart LR
  E[Paid or failed event] --> I[Lock and retrieve latest invoice]
  I --> P{Subscription parent?}
  P -->|Yes| S[Lock and refresh subscription]
  P -->|No| T[Commit invoice transaction]
  S --> T
  T --> H[Store failed attempt by invoice and attempt number]
```

The invoice stores current status, minor units, currency and payment timestamp. Failed attempts are historical and keyed by invoice and attempt. Standalone invoices are valid. A late failure notification does not regress the current paid invoice or grant access.

## Idempotency and duplicate delivery

```mermaid
flowchart LR
  D[Repeated event ID] --> U[Unique inbox upsert]
  U --> N[Increment deliveries]
  U --> J[One logical inbox job]
  J --> B[Resource and effect unique keys]
```

Event identity handles delivery duplicates. Separate resource keys handle distinct event IDs reporting one business transition. Retry runs may duplicate Stripe reads. Local effects and completion share one transaction.

## Retry and dead-letter flow

```mermaid
flowchart TD
  A[Attempt fails] --> R{Transient and budget remains?}
  R -->|Yes| B[Exponential backoff with jitter]
  B --> W[Claim when due]
  R -->|No| D[Dead letter with sanitized code]
  D --> M[Authorized replay of retryable failures]
  M --> W
```

Rate limits, network errors and server errors can retry. Invalid schemas and missing resources are quarantined. Attempts include crashed claims. Replay starts a new generation without deleting the preceding attempts. Stripe retries only deliveries the receiver fails to acknowledge.

## Crash recovery

```mermaid
sequenceDiagram
  participant Old as Original worker
  participant PG as PostgreSQL
  participant New as Replacement worker
  Old->>PG: Commit lease and claim token A
  Old--xPG: Connection lost
  New->>PG: Expire A and claim token B
  New->>PG: Commit using token B
  Old->>PG: Stale completion with token A
  PG-->>Old: Fence rejects stale attempt
```

A crash before the claim commits leaves the event pending. A crash after the claim commits leaves a lease. A crash during the final transaction rolls back its business effects unless the commit succeeded. A worker that cannot persist failure can leave recovery to lease expiry.

## Reconciliation

```mermaid
flowchart LR
  O[Operator or future periodic sweep] --> K[Known subscription ID]
  K --> L[Acquire the same subscription lock]
  L --> R[Retrieve from Stripe]
  R --> C[Commit projection]
  R --> F[Surface failure and preserve existing state]
```

The operator can refresh known IDs after missed events. A scheduled sweep would use bounded pages and rate limits. Finding IDs missing from PostgreSQL requires a Stripe-side discovery step.

## Scaling, monitoring and security

Increase worker replicas and concurrency while watching queue depth, oldest outstanding work, PostgreSQL connections, lock contention and Stripe rate limits. Investigate dead-letter counts, retry rates and lease expiration. Structured logs link request, event, resource and worker IDs without exposing secrets or full payloads. Require HTTPS at ingress, scoped database access, high-entropy administrative credentials and signing-secret rotation. Introduce payload retention and alerting before deployment.

PostgreSQL provides atomicity and fewer moving parts at small scale. A broker becomes useful when queue traffic competes substantially with billing reads, workers need independent scaling or multiple consumers need durable fan-out. Use an outbox or equivalent handoff when ingestion must cover both database durability and publication. Consumer idempotency and reconciliation remain necessary.

## Limits

This is one sandbox account with an operator API. Stripe snapshots are pinned to the SDK version, so multi-version migrations require a deliberate compatibility plan. API reads can be stale between updates, connection loss can delay a lock release until the database detects it and multiple hot events can consume retries while waiting. There is no scheduled sweep, external alert pipeline, customer-specific authorization or accounting ledger. See the [operations guide](architecture.md) for mitigations.
