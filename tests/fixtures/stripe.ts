import type Stripe from "stripe";
import { vi } from "vitest";
import { apiVersion, getConfig, createStripe } from "../../src/config.js";

export const secret = "whsec_localtestfixture";
export const testKey = "sk_test_localtestfixture";
export const now = Math.floor(Date.now() / 1000);
export const config = getConfig({
  NODE_ENV: "test",
  STRIPE_SECRET_KEY: testKey,
  STRIPE_WEBHOOK_SECRET: secret,
  DATABASE_URL:
    process.env.TEST_DATABASE_URL ??
    "postgresql://app:local_password@127.0.0.1:55439/stripe_webhooks_test",
  WEBHOOK_MAX_ATTEMPTS: "2",
  WEBHOOK_WORKER_CONCURRENCY: "2",
  WEBHOOK_POLL_INTERVAL_MS: "20",
});
export const subscription = (
  status: Stripe.Subscription.Status = "active",
) => ({
  id: "sub_test",
  object: "subscription",
  customer: { id: "cus_test", object: "customer" },
  livemode: false,
  status,
  cancel_at_period_end: false,
  cancel_at: null,
  canceled_at: null,
  ended_at: null,
  trial_start: null,
  trial_end: null,
  items: {
    object: "list",
    data: [
      {
        id: "si_test",
        object: "subscription_item",
        quantity: 1,
        current_period_start: now,
        current_period_end: now + 86400,
        price: {
          id: "price_month",
          object: "price",
          recurring: { interval: "month", interval_count: 1 },
        },
      },
    ],
    has_more: false,
  },
});
export const invoice = (status: "paid" | "open" = "paid") => ({
  id: "in_test",
  object: "invoice",
  customer: "cus_test",
  livemode: false,
  parent: {
    type: "subscription_details",
    subscription_details: { subscription: "sub_test", metadata: null },
  },
  status,
  attempt_count: status === "paid" ? 2 : 1,
  amount_due: 1200,
  amount_paid: status === "paid" ? 1200 : 0,
  currency: "usd",
  status_transitions: { paid_at: status === "paid" ? now : null },
});
export const checkout = () => ({
  id: "cs_test",
  object: "checkout.session",
  mode: "subscription",
  livemode: false,
  subscription: "sub_test",
  customer: "cus_test",
  client_reference_id: "demo",
  payment_status: "unpaid",
});
export function stripeMock() {
  const stripe = createStripe(testKey);
  const getSubscription = vi
    .spyOn(stripe.subscriptions, "retrieve")
    .mockImplementation(
      async () =>
        subscription() as unknown as Stripe.Response<Stripe.Subscription>,
    );
  const getInvoice = vi
    .spyOn(stripe.invoices, "retrieve")
    .mockImplementation(
      async () => invoice() as unknown as Stripe.Response<Stripe.Invoice>,
    );
  const getCheckout = vi
    .spyOn(stripe.checkout.sessions, "retrieve")
    .mockImplementation(
      async () =>
        checkout() as unknown as Stripe.Response<Stripe.Checkout.Session>,
    );
  return { stripe, getSubscription, getInvoice, getCheckout };
}

export function event(
  suffix: string,
  type = "customer.subscription.updated",
  object: object = subscription(),
  created = now,
) {
  return {
    id: "evt_" + suffix,
    object: "event",
    api_version: apiVersion,
    created,
    data: { object },
    livemode: false,
    pending_webhooks: 1,
    request: null,
    type,
  };
}

export function sign(
  stripe: Stripe,
  value: object,
  timestamp?: number,
  signingSecret = secret,
) {
  const payload = JSON.stringify(value);
  return {
    payload,
    header: stripe.webhooks.generateTestHeaderString({
      payload,
      secret: signingSecret,
      timestamp,
    }),
  };
}
