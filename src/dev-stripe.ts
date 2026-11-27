import { z } from "zod";
import type Stripe from "stripe";
import type { checkoutConfig } from "./config.js";

const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
export const customerInput = z.object({
  email: z.email(),
  requestId: idempotencyKey,
});
export const checkoutInput = z.object({
  customerId: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  requestId: idempotencyKey,
  reference: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,100}$/)
    .optional(),
  plan: z.enum(["monthly", "yearly"]),
  trialDays: z.coerce.number().int().min(1).max(730).optional(),
});

export function createCustomer(
  stripe: Stripe,
  input: z.infer<typeof customerInput>,
) {
  return stripe.customers.create(
    { email: input.email },
    { idempotencyKey: "customer:" + input.requestId },
  );
}

export async function createCheckout(
  stripe: Stripe,
  config: z.infer<typeof checkoutConfig>,
  input: z.infer<typeof checkoutInput>,
) {
  const reference = input.reference ?? input.requestId;
  const session = await stripe.checkout.sessions.create(
    {
      mode: "subscription",
      customer: input.customerId,
      client_reference_id: reference,
      metadata: { reference, plan: input.plan },
      line_items: [
        {
          price:
            input.plan === "monthly"
              ? config.STRIPE_MONTHLY_PRICE_ID
              : config.STRIPE_YEARLY_PRICE_ID,
          quantity: 1,
        },
      ],
      subscription_data: {
        metadata: { reference },
        trial_period_days: input.trialDays,
      },
      success_url: config.CHECKOUT_SUCCESS_URL,
      cancel_url: config.CHECKOUT_CANCEL_URL,
    },
    { idempotencyKey: "checkout:" + input.requestId },
  );
  if (!session.url) throw new Error("checkout_url_missing");
  return { id: session.id, url: session.url };
}

export async function setupProducts(stripe: Stripe) {
  // A deterministic product ID and unique price lookup keys survive Stripe's idempotency cache.
  const productId = "reliable_webhooks_demo_v1";
  try {
    const product = await stripe.products.retrieve(productId);
    if (!product.active || product.livemode)
      throw new Error("configured_product_unavailable");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "resource_missing"
    )
      throw error;
    await stripe.products.create(
      { id: productId, name: "Reliable Webhooks Demo" },
      { idempotencyKey: productId },
    );
  }
  const plans = [
    { interval: "month", amount: 1200 },
    { interval: "year", amount: 12000 },
  ] as const;
  const ids: string[] = [];
  for (const { interval, amount } of plans) {
    const key = productId + "_" + interval;
    const { data } = await stripe.prices.list({
      lookup_keys: [key],
      active: true,
    });
    if (!data.length) {
      const archived = await stripe.prices.list({
        lookup_keys: [key],
        active: false,
      });
      if (archived.data.length) throw new Error("configured_price_archived");
    }
    const price =
      data[0] ??
      (await stripe.prices.create(
        {
          product: productId,
          lookup_key: key,
          currency: "usd",
          unit_amount: amount,
          recurring: { interval },
        },
        { idempotencyKey: key },
      ));
    if (
      !price.active ||
      price.livemode ||
      price.product !== productId ||
      price.unit_amount !== amount ||
      price.currency !== "usd" ||
      price.recurring?.interval !== interval ||
      price.recurring.interval_count !== 1
    ) {
      throw new Error("configured_price_mismatch");
    }
    ids.push(price.id);
  }
  return { STRIPE_MONTHLY_PRICE_ID: ids[0], STRIPE_YEARLY_PRICE_ID: ids[1] };
}
