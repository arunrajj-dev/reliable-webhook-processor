# Demo 01 — Monthly subscription

## Objective

Activate a new monthly subscription through hosted Checkout.

## Setup and commands

Use the sandbox and listener from the README. Run:

```sh
npm run stripe:customer -- --email=monthly@example.test
npm run stripe:checkout -- --plan=monthly --customer="$CUSTOMER_ID"
```

Set `CUSTOMER_ID` to the printed ID, open the URL and pay with the Stripe success test card. Use the resulting `sub_…` ID in the verification queries.

## Expected events and database changes

Expect `checkout.session.completed`, `customer.subscription.created` and `invoice.paid`. The order may vary. Expect one Checkout association, an active subscription and one monthly item.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT id, status FROM subscriptions;
SELECT billing_interval, price_id FROM subscription_items;
SELECT id, subscription_id, payment_status FROM checkout_sessions;
```

## Observed results

The PostgreSQL suite persisted a signed Checkout completion, associated its subscription and denied incomplete access. The suite separately observed an active monthly projection. Sandbox Checkout and card payment were not run.

## Failure scenarios

An abandoned or incomplete Checkout does not establish access. A DB outage before commit causes a 503.

## Interview explanation

Explain why Checkout completion is an association signal and Stripe subscription reads own access inputs.
