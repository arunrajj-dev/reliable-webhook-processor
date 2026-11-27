# Demo 04 — Successful renewal

## Objective

Persist a real test renewal invoice once.

## Setup and commands

Use a clock-backed test customer with a successful default test payment method and a monthly subscription. In Stripe Billing simulations, advance past the item's next billing period boundary, wait until ready, and advance farther if Stripe has left the invoice in draft for finalization. Find the renewal invoice in Stripe, then run:

```sh
npm run events:inspect -- --event="$INVOICE_PAID_EVENT_ID"
```

Set the variable to the renewal event ID shown in Workbench. [Stripe Billing simulations](https://docs.stripe.com/billing/testing/test-clocks/simulate-subscriptions).

## Expected events and database changes

Expect `invoice.paid` and possible subscription updates. The renewal invoice has a paid status, a paid timestamp and an amount in minor units. The current subscription remains authoritative.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT id, subscription_id, status, amount_paid, currency, paid_at
FROM invoices WHERE status = 'paid';
SELECT id, count(*) FROM invoices GROUP BY id HAVING count(*) > 1;
```

## Observed results

Two distinct signed paid events plus a delayed failure left a single paid invoice for 1200 USD minor units in PostgreSQL. No actual sandbox renewal was run.

## Failure scenarios

If the clock has completed and the invoice is still draft, inspect invoice finalization before expecting a paid event.

## Interview explanation

Explain invoice identity, historical failure attempts and reconciliation after successful renewal.
