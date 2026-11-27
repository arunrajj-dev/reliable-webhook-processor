import type { Pool, PoolClient } from "pg";
import type Stripe from "stripe";
import { z } from "zod";
import { apiVersion, type Config } from "./config.js";
import {
  claimNext,
  classify,
  finishClaim,
  invalid,
  type Claim,
} from "./queue.js";
import { log } from "./observability.js";
import {
  fetchSubscription,
  refId,
  serializeResource,
  storeSubscription,
  stripeDate,
} from "./subscriptions.js";

const subscriptionEvents = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.trial_will_end",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);
const checkoutEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
]);
const invoiceEvents = new Set(["invoice.paid", "invoice.payment_failed"]);
const payloadSchema = z.object({
  created: z.number().int(),
  data: z.object({
    object: z.object({
      id: z.string(),
      object: z.string(),
      mode: z.string().optional(),
      trial_end: z.number().int().nullish(),
      attempt_count: z.number().int().nonnegative().optional(),
    }),
  }),
});
const invoiceFields = z.object({
  status: z.string().nullable(),
  attempt_count: z.number().int().nonnegative(),
  amount_due: z.number().int(),
  amount_paid: z.number().int(),
  currency: z.string().regex(/^[a-z]{3}$/),
  status_transitions: z.object({ paid_at: z.number().int().nullable() }),
});

async function withSubscription(
  client: PoolClient,
  stripe: Stripe,
  event: Claim,
  id: string | undefined,
  effect: (customerId?: string) => Promise<void>,
) {
  if (!id) return finishClaim(client, event, "processed", () => effect());
  return serializeResource(client, id, async () => {
    const snapshot = await fetchSubscription(stripe, id);
    return finishClaim(client, event, "processed", async () => {
      await storeSubscription(client, snapshot);
      await effect(snapshot.customerId);
    });
  });
}

async function dispatch(client: PoolClient, stripe: Stripe, event: Claim) {
  const subscription = subscriptionEvents.has(event.event_type);
  const checkout = checkoutEvents.has(event.event_type);
  const invoice = invoiceEvents.has(event.event_type);
  if (!subscription && !checkout && !invoice)
    return finishClaim(client, event, "ignored", async () => {});
  if (event.api_version !== apiVersion)
    invalid("unsupported_stripe_api_version");
  const parsed = payloadSchema.safeParse(JSON.parse(event.payload));
  if (!parsed.success) invalid("invalid_event_payload");
  const {
    created,
    data: { object },
  } = parsed.data;
  if (subscription) {
    const id = refId(object.id, "sub");
    if (object.object !== "subscription" || !id)
      invalid("invalid_subscription_event");
    log("subscription_reconcile", {
      eventId: event.stripe_event_id,
      subscriptionId: id,
    });
    return withSubscription(client, stripe, event, id, async () => {
      if (
        event.event_type !== "customer.subscription.trial_will_end" ||
        object.trial_end == null
      )
        return;
      await client.query(
        "INSERT INTO trial_warnings VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [id, stripeDate(object.trial_end), event.stripe_event_id],
      );
    });
  }
  if (checkout) {
    const id = refId(object.id, "cs");
    if (object.object !== "checkout.session" || !id)
      invalid("invalid_checkout_event");
    if (object.mode === undefined) invalid("checkout_mode_missing");
    if (object.mode !== "subscription")
      return finishClaim(client, event, "ignored", async () => {});
    return serializeResource(client, id, async () => {
      const session = await stripe.checkout.sessions.retrieve(id);
      const subId = refId(session.subscription, "sub");
      const customerId = refId(session.customer, "cus");
      if (
        session.id !== id ||
        session.livemode !== false ||
        session.mode !== "subscription" ||
        !subId ||
        !customerId ||
        typeof session.payment_status !== "string"
      ) {
        invalid("invalid_checkout_snapshot");
      }
      log("subscription_reconcile", {
        eventId: event.stripe_event_id,
        subscriptionId: subId,
      });
      return withSubscription(
        client,
        stripe,
        event,
        subId,
        async (authoritativeCustomer) => {
          if (authoritativeCustomer !== customerId)
            invalid("checkout_customer_mismatch");
          await client.query(
            `
          INSERT INTO checkout_sessions VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (id) DO UPDATE SET customer_id = EXCLUDED.customer_id, subscription_id = EXCLUDED.subscription_id,
            client_reference_id = EXCLUDED.client_reference_id, payment_status = EXCLUDED.payment_status`,
            [
              id,
              customerId,
              subId,
              session.client_reference_id,
              session.payment_status,
            ],
          );
        },
      );
    });
  }
  const id = refId(object.id, "in");
  if (object.object !== "invoice" || !id) invalid("invalid_invoice_event");
  return serializeResource(client, id, async () => {
    const latest = await stripe.invoices.retrieve(id);
    const fields = invoiceFields.safeParse(latest);
    const related = latest.parent?.subscription_details?.subscription;
    const subId = refId(related, "sub");
    const customerId = refId(latest.customer, "cus");
    if (
      latest.id !== id ||
      latest.livemode !== false ||
      !fields.success ||
      (latest.parent?.type === "subscription_details" && !subId) ||
      (related && !subId) ||
      (latest.customer && !customerId)
    )
      invalid("invalid_invoice_snapshot");
    const snapshot = fields.data;
    if (subId)
      log("subscription_reconcile", {
        eventId: event.stripe_event_id,
        subscriptionId: subId,
      });
    return withSubscription(client, stripe, event, subId, async () => {
      await client.query(
        `
        INSERT INTO invoices VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (id) DO UPDATE SET customer_id = EXCLUDED.customer_id, subscription_id = EXCLUDED.subscription_id,
          status = EXCLUDED.status, attempt_count = EXCLUDED.attempt_count, amount_due = EXCLUDED.amount_due,
          amount_paid = EXCLUDED.amount_paid, currency = EXCLUDED.currency, paid_at = EXCLUDED.paid_at`,
        [
          id,
          customerId,
          subId,
          snapshot.status,
          snapshot.attempt_count,
          snapshot.amount_due,
          snapshot.amount_paid,
          snapshot.currency,
          stripeDate(snapshot.status_transitions.paid_at),
        ],
      );
      if (event.event_type === "invoice.payment_failed") {
        if (object.attempt_count === undefined)
          invalid("invoice_attempt_missing");
        await client.query(
          "INSERT INTO invoice_payment_failures VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
          [
            id,
            object.attempt_count,
            event.stripe_event_id,
            stripeDate(created),
            "payment_failed",
          ],
        );
      }
    });
  });
}

export async function processNext(
  db: Pool,
  stripe: Stripe,
  config: Config,
  workerId: string,
) {
  const client = await db.connect();
  let reusable = false;
  try {
    const event = await claimNext(client, config, workerId);
    if (!event) {
      reusable = true;
      return false;
    }
    const started = Date.now();
    const fields = {
      workerId,
      eventId: event.stripe_event_id,
      attempt: event.attempts,
    };
    try {
      const committed = await dispatch(client, stripe, event);
      reusable = true;
      log(committed ? "worker_attempt_finished" : "worker_lease_lost", {
        ...fields,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const failure = classify(error);
      const status =
        failure.retryable && event.attempts < config.WEBHOOK_MAX_ATTEMPTS
          ? "retry"
          : "dead_letter";
      const committed = await finishClaim(
        client,
        event,
        status,
        async () => {},
        failure,
      );
      log(committed ? "worker_" + status : "worker_lease_lost", {
        ...fields,
        code: failure.code,
        durationMs: Date.now() - started,
      });
    }
    return true;
  } finally {
    client.release(!reusable);
  }
}
