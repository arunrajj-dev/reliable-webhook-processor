# Demo 07 — Duplicate delivery

## Objective

Prove database deduplication under simultaneous delivery.

## Setup and commands

Migrate the dedicated test database as described in the README, export `TEST_DATABASE_URL` and run:

```sh
npm run test:integration -- -t "20 simultaneous signed deliveries"
```

The test uses a signing secret and submits the same signed snapshot twenty times. In a separate authenticated sandbox, redeliver the same event through the configured webhook destination to check production-like delivery.

## Expected events and database changes

The fixture is `customer.subscription.updated`. Expect one inbox row, one subscription projection update and 19 duplicates in metrics.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT stripe_event_id, deliveries, attempts, status FROM stripe_webhook_events;
SELECT count(*) FROM subscriptions;
```

## Observed results

Observed 20 accepted requests, one exact stored payload, one Stripe retrieval, one local subscription row, and 19 duplicate deliveries. Real Stripe redelivery was not run.

## Failure scenarios

If database persistence fails, the receiver returns 503. Stripe can retry the same event identity.

## Interview explanation

Explain the concurrent conflict upsert and independent business-effect keys.
