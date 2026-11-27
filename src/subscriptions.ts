import type { PoolClient } from "pg";
import type Stripe from "stripe";
import { z } from "zod";
import { transaction } from "./database.js";
import { invalid } from "./queue.js";

const statuses = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const satisfies readonly Stripe.Subscription.Status[];
type Status = (typeof statuses)[number];
export type LocalSubscription = {
  status: Status;
  cancel_at_period_end: boolean;
  cancel_at: Date | null;
  ended_at: Date | null;
  period_end: Date | null;
  trial_end: Date | null;
  past_due_since: Date | null;
};
export type AccessDecision = { allowed: boolean; reason: string };
type AccessPolicy = {
  TRIAL_ACCESS_ENABLED: boolean;
  PAUSED_ACCESS_ENABLED: boolean;
  PAST_DUE_GRACE_HOURS: number;
};

export function evaluateSubscriptionAccess(
  subscription: LocalSubscription,
  policy: AccessPolicy,
  now = new Date(),
): AccessDecision {
  const scheduledEnd =
    subscription.cancel_at ??
    (subscription.cancel_at_period_end ? subscription.period_end : null);
  if (
    subscription.status === "canceled" ||
    (subscription.ended_at && subscription.ended_at <= now)
  ) {
    return { allowed: false, reason: "terminated" };
  }
  if (scheduledEnd && scheduledEnd <= now)
    return { allowed: false, reason: "scheduled_end_reached" };
  switch (subscription.status) {
    case "active":
      return { allowed: true, reason: "active" };
    case "trialing": {
      const currentTrial =
        !!subscription.trial_end && subscription.trial_end > now;
      return {
        allowed: policy.TRIAL_ACCESS_ENABLED && currentTrial,
        reason: !currentTrial
          ? "trial_ended_or_unknown"
          : policy.TRIAL_ACCESS_ENABLED
            ? "trial"
            : "trial_disabled",
      };
    }
    case "past_due": {
      const allowed =
        !!subscription.past_due_since &&
        policy.PAST_DUE_GRACE_HOURS > 0 &&
        now.getTime() <
          subscription.past_due_since.getTime() +
            policy.PAST_DUE_GRACE_HOURS * 3_600_000;
      return { allowed, reason: allowed ? "past_due_grace" : "past_due" };
    }
    case "paused":
      return { allowed: policy.PAUSED_ACCESS_ENABLED, reason: "paused" };
    default:
      return { allowed: false, reason: subscription.status };
  }
}

export function refId(reference: unknown, prefix: string): string | undefined {
  const id =
    reference && typeof reference === "object" && "id" in reference
      ? reference.id
      : reference;
  return typeof id === "string" &&
    id.startsWith(prefix + "_") &&
    /^[a-zA-Z0-9_]+$/.test(id)
    ? id
    : undefined;
}

export function stripeDate(seconds: number | null | undefined): Date | null {
  return seconds == null ? null : new Date(seconds * 1000);
}

export async function serializeResource<T>(
  client: PoolClient,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  await client.query(
    "SELECT pg_advisory_lock(hashtextextended($1, 40833211::bigint))",
    [key],
  );
  try {
    return await work();
  } finally {
    // An unlock failure propagates so callers can discard the session.
    await client.query(
      "SELECT pg_advisory_unlock(hashtextextended($1, 40833211::bigint))",
      [key],
    );
  }
}

const itemSchema = z.object({
  id: z.string(),
  quantity: z.number().int().optional(),
  current_period_start: z.number().int(),
  current_period_end: z.number().int(),
  price: z.object({
    id: z.string(),
    recurring: z
      .object({ interval: z.string(), interval_count: z.number().int() })
      .nullable(),
  }),
});
const subscriptionSchema = z.object({
  id: z.string(),
  livemode: z.literal(false),
  status: z.enum(statuses),
  cancel_at_period_end: z.boolean(),
  cancel_at: z.number().int().nullable(),
  canceled_at: z.number().int().nullable(),
  ended_at: z.number().int().nullable(),
  trial_start: z.number().int().nullable(),
  trial_end: z.number().int().nullable(),
  items: z.object({ data: z.array(itemSchema), has_more: z.boolean() }),
});

export async function fetchSubscription(stripe: Stripe, id: string) {
  const subscription = await stripe.subscriptions.retrieve(id);
  const checked = subscriptionSchema.safeParse(subscription);
  const customerId = refId(subscription.customer, "cus");
  if (!checked.success || subscription.id !== id || !customerId)
    invalid("invalid_subscription_snapshot");
  const items = checked.data.items.data;
  if (checked.data.items.has_more) {
    items.length = 0;
    for await (const item of stripe.subscriptionItems.list({
      subscription: id,
      limit: 100,
    })) {
      const parsed = itemSchema.safeParse(item);
      if (!parsed.success || item.subscription !== id)
        invalid("invalid_subscription_item");
      items.push(parsed.data);
    }
  }
  return { subscription: checked.data, items, customerId };
}

export async function storeSubscription(
  client: PoolClient,
  snapshot: Awaited<ReturnType<typeof fetchSubscription>>,
) {
  const { subscription: sub, items, customerId } = snapshot;
  const periodEnd = items.reduce<number | null>(
    (end, item) =>
      end === null
        ? item.current_period_end
        : Math.min(end, item.current_period_end),
    null,
  );
  await client.query(
    `
    INSERT INTO subscriptions
      (id, customer_id, status, cancel_at_period_end, cancel_at, canceled_at, ended_at, trial_start, trial_end, period_end, past_due_since)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $3 = 'past_due' THEN clock_timestamp() END)
    ON CONFLICT (id) DO UPDATE SET
      customer_id = EXCLUDED.customer_id, status = EXCLUDED.status,
      cancel_at_period_end = EXCLUDED.cancel_at_period_end, cancel_at = EXCLUDED.cancel_at,
      canceled_at = EXCLUDED.canceled_at, ended_at = EXCLUDED.ended_at, trial_start = EXCLUDED.trial_start,
      trial_end = EXCLUDED.trial_end, period_end = EXCLUDED.period_end, synced_at = clock_timestamp(),
      past_due_since = CASE WHEN EXCLUDED.status = 'past_due' THEN COALESCE(subscriptions.past_due_since, EXCLUDED.past_due_since) END`,
    [
      sub.id,
      customerId,
      sub.status,
      sub.cancel_at_period_end,
      stripeDate(sub.cancel_at),
      stripeDate(sub.canceled_at),
      stripeDate(sub.ended_at),
      stripeDate(sub.trial_start),
      stripeDate(sub.trial_end),
      stripeDate(periodEnd),
    ],
  );
  await client.query(
    "DELETE FROM subscription_items WHERE subscription_id = $1",
    [sub.id],
  );
  for (const item of items) {
    await client.query(
      `
      INSERT INTO subscription_items (id, subscription_id, price_id, quantity, billing_interval, interval_count, period_start, period_end)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        item.id,
        sub.id,
        item.price.id,
        item.quantity,
        item.price.recurring?.interval,
        item.price.recurring?.interval_count,
        stripeDate(item.current_period_start),
        stripeDate(item.current_period_end),
      ],
    );
  }
}

export async function reconcileSubscription(
  client: PoolClient,
  stripe: Stripe,
  id: string,
) {
  return serializeResource(client, id, async () => {
    const snapshot = await fetchSubscription(stripe, id);
    await transaction(client, () => storeSubscription(client, snapshot));
    return snapshot.subscription.status;
  });
}
