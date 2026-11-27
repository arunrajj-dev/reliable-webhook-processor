# Stripe sandbox setup

1. Use a Stripe sandbox with a test secret key and sign in with `stripe login`. Select the same sandbox for API calls and CLI forwarding.
2. Prepare `.env` as described in the README. Run `npm run stripe:setup` to reuse the named product and its monthly and yearly price lookup keys. It prints price IDs. A mismatch fails so you can inspect the sandbox catalog.
3. Run `stripe listen --forward-to localhost:3000/webhooks/stripe`. Its `whsec_…` secret is specific to the CLI listener. A Dashboard destination has its own secret.
4. Confirm the CLI output or Stripe Workbench shows API version `2026-11-18.endive`. Upgrade the sandbox or configure a snapshot webhook destination explicitly at that version. When forwarding an existing destination, check the installed CLI’s `stripe listen --help` for the destination-loading options and verify the stored event version. The Stripe SDK request version does not change webhook snapshots already emitted.
5. Run the HTTP process and worker. Create a Checkout URL with `npm run stripe:checkout -- --plan=monthly`, then complete the hosted form with an official test card. The optional `--customer=cus_…` reuses a customer and `--trial-days=7` requests a free trial.

Subscribe to snapshot events:

- `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`
- `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `customer.subscription.paused`, `customer.subscription.resumed`
- `invoice.paid`, `invoice.payment_failed`

An unsupported event kind is recorded and ignored. A supported kind with an incompatible API version is quarantined for operator inspection. Do not reinterpret stored snapshots under another API version. For test events prefer completing Checkout or using Billing simulations. Check `stripe trigger --help` and its fixture list before relying on a particular trigger.

Subscription item periods use `current_period_start` and `current_period_end` on each item. Invoice subscription linkage uses `parent.subscription_details.subscription`. Customer and subscription references can be IDs or expanded objects. Invoice status is nullable. Checkout `payment_status` is recorded independently of the subscription’s status. [Stripe event delivery](https://docs.stripe.com/webhooks) · [Item-level periods](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end) · [Invoice object](https://docs.stripe.com/api/invoices/object) · [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment).
