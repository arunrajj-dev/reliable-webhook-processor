# Demo 02 — Yearly subscription

## Objective

Verify yearly pricing in the item-level projection.

## Setup and commands

Run product setup, then:

```sh
npm run stripe:checkout -- --plan=yearly
```

Complete hosted Checkout with the Stripe success test card. Record the session and subscription IDs from Workbench.

## Expected events and database changes

Expect `checkout.session.completed`, `customer.subscription.created` and `invoice.paid`. The item has a yearly interval and the configured yearly Price ID.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT subscription_id, price_id, billing_interval, interval_count
FROM subscription_items WHERE billing_interval = 'year';
```

## Observed results

Unit tests observed the yearly Price ID in the Checkout request. The integration test observed a yearly item and a subsequent monthly downgrade. Hosted yearly payment was not run.

## Failure scenarios

A missing price configuration returns a safe error. An inactive or mismatched lookup-key price should be corrected in Stripe.

## Interview explanation

Separate price interval from subscription status and explain why billing periods live on items.
