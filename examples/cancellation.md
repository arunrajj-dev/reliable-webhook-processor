# Demo 06 — Subscription cancellation

## Objective

Compare period-end cancellation with immediate termination.

## Setup and commands

Create two monthly test subscriptions via the first demo. In the sandbox Dashboard, schedule one to cancel at period end and cancel the other immediately. For each ID run:

```sh
npm run reconcile -- --subscription="$SUBSCRIPTION_ID"
curl "http://127.0.0.1:3000/api/subscriptions/$SUBSCRIPTION_ID/access"
```

For a clock-backed subscription, advance to the scheduled cancellation boundary and wait for the simulation.

## Expected events and database changes

Expect `customer.subscription.updated` when cancellation is scheduled and `customer.subscription.deleted` when it takes effect. A scheduled active subscription remains allowed before its effective end. A canceled subscription is denied.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT id, status, cancel_at_period_end, cancel_at, canceled_at, ended_at FROM subscriptions;
```

## Observed results

The integration suite observed scheduled cancellation followed by termination. Unit tests enforced time-bound access. No sandbox cancellation was run.

## Failure scenarios

The cancellation request timestamp is separate from effective termination. Use the scheduled end or ended timestamp.

## Interview explanation

Explain why a stale cancellation event cannot overwrite a later authoritative view.
