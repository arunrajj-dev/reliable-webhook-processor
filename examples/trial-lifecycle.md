# Demo 03 — Free trial

## Objective

Observe trial access, warnings and the transition after trial expiration.

## Setup and commands

First create a Checkout trial:

```sh
npm run stripe:checkout -- --plan=monthly --trial-days=7
```

Complete the session and check `GET /api/subscriptions/$SUBSCRIPTION_ID/access`. In a sandbox, use Billing simulation on an eligible subscription or create a separate clock-backed customer and trial subscription directly in Stripe. Advance first to within three days of trial end, then beyond the trial end. Wait for the clock to become ready between advances. Reconcile with:

```sh
npm run reconcile -- --subscription="$SUBSCRIPTION_ID"
```

Use the clock-backed subscription ID when testing the simulation. Checkout and its payment method flow can limit clock-backed scenarios. The application uses wall time for local access expiration. [Stripe simulations](https://docs.stripe.com/billing/testing/test-clocks/simulate-subscriptions).

## Expected events and database changes

Expect `customer.subscription.trial_will_end` and `customer.subscription.updated`. A successful collection can activate the subscription. Missing payment method behavior depends on the test subscription's Stripe settings. Expect trial timestamps and a unique warning per trial end.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT id, status, trial_start, trial_end FROM subscriptions;
SELECT subscription_id, trial_end, event_id FROM trial_warnings;
```

## Observed results

The integration suite stored a trial and a single warning from two events, then observed transition to active. Unit tests observed expiration at the configured time. No Stripe clock was advanced.

## Failure scenarios

Wait for Stripe to finish advancing and check the subscription's configured missing-payment-method behavior before interpreting results.

## Interview explanation

Explain why trial access is a policy and why a warning event is a historical fact rather than a state transition.
