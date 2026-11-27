# Demo 05 — Failed payment

## Objective

Record a failed renewal and evaluate past-due access.

## Setup and commands

In a sandbox Billing simulation, create a test subscription with a successful first payment. Change its default test payment method to Stripe’s documented card that attaches successfully and fails later charges, then advance past renewal and invoice finalization. Wait for the simulation to become ready. Inspect the resulting event and local access:

```sh
npm run events:inspect -- --event="$FAILURE_EVENT_ID"
curl "http://127.0.0.1:3000/api/subscriptions/$SUBSCRIPTION_ID/access"
```

Set `PAST_DUE_GRACE_HOURS=2` and restart the API if you want to demonstrate grace while the local projection is past due. [Stripe decline test cards](https://docs.stripe.com/testing#declined-payments).

## Expected events and database changes

Expect `invoice.payment_failed`. The invoice attempt is stored once, and Stripe's current subscription may be `past_due` depending on collection and retry settings.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT id, status, past_due_since FROM subscriptions;
SELECT invoice_id, attempt, occurred_at, failure_code FROM invoice_payment_failures;
```

## Observed results

The staged open invoice and failed attempt persisted. A delayed copy of the failure did not regress the later paid invoice. Grace cutoff passed unit tests. No real Stripe charge failure was run.

## Failure scenarios

A different retry policy can change the final Stripe status. Compare the local result to the latest Stripe subscription.

## Interview explanation

Separate failed invoice attempts from billing status and access. Explain grace based on first observation.
