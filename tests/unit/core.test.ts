import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Pool } from "pg";
import { createApp } from "../../src/app.js";
import { createStripe, getConfig } from "../../src/config.js";
import { classify, retryDelay } from "../../src/queue.js";
import {
  evaluateSubscriptionAccess,
  type LocalSubscription,
} from "../../src/subscriptions.js";
import {
  checkoutInput,
  createCheckout,
  createCustomer,
  setupProducts,
} from "../../src/dev-stripe.js";
import { config, event, now, sign, testKey } from "../fixtures/stripe.js";
import type Stripe from "stripe";

afterEach(() => vi.restoreAllMocks());
const stripe = createStripe(testKey);
it("reuses catalog price lookup keys and refuses to duplicate archived test prices", async () => {
  const product = "reliable_webhooks_demo_v1";
  vi.spyOn(stripe.products, "retrieve").mockResolvedValue({
    id: product,
    active: true,
    livemode: false,
  } as Stripe.Response<Stripe.Product>);
  const create = vi.spyOn(stripe.prices, "create");
  const list = vi.spyOn(stripe.prices, "list");
  const price = (interval: "month" | "year") => ({
    id: "price_" + interval,
    active: true,
    livemode: false,
    product,
    currency: "usd",
    unit_amount: interval === "month" ? 1200 : 12000,
    recurring: { interval, interval_count: 1 },
  });
  // Listing is awaited by setup, and the SDK's pagination methods are unused here.
  type PriceList = ReturnType<typeof stripe.prices.list>;
  list.mockImplementation((params) => {
    const interval = params?.lookup_keys?.[0]?.endsWith("_month")
      ? "month"
      : "year";
    return Promise.resolve({ data: [price(interval)] }) as unknown as PriceList;
  });
  const expected = {
    STRIPE_MONTHLY_PRICE_ID: "price_month",
    STRIPE_YEARLY_PRICE_ID: "price_year",
  };
  expect(await setupProducts(stripe)).toEqual(expected);
  expect(await setupProducts(stripe)).toEqual(expected);
  list.mockImplementationOnce(
    () => Promise.resolve({ data: [] }) as unknown as PriceList,
  );
  list.mockImplementationOnce(
    () =>
      Promise.resolve({
        data: [{ ...price("month"), active: false }],
      }) as unknown as PriceList,
  );
  await expect(setupProducts(stripe)).rejects.toThrow(
    "configured_price_archived",
  );
  expect(create).not.toHaveBeenCalled();
});
const policy = {
  TRIAL_ACCESS_ENABLED: true,
  PAUSED_ACCESS_ENABLED: false,
  PAST_DUE_GRACE_HOURS: 2,
};
const date = new Date(now * 1000);
const local: LocalSubscription = {
  status: "active",
  cancel_at_period_end: false,
  cancel_at: null,
  ended_at: null,
  period_end: null,
  trial_end: null,
  past_due_since: null,
};

describe("access and failure policy", () => {
  it.each([
    "incomplete",
    "incomplete_expired",
    "unpaid",
    "paused",
    "canceled",
  ] as const)("denies %s by default", (status) => {
    expect(
      evaluateSubscriptionAccess({ ...local, status }, policy, date).allowed,
    ).toBe(false);
  });
  it("permits active access and enforces scheduled cancellation at its effective time", () => {
    expect(evaluateSubscriptionAccess(local, policy, date).allowed).toBe(true);
    const sub = { ...local, cancel_at_period_end: true, period_end: date };
    expect(
      evaluateSubscriptionAccess(sub, policy, new Date(+date - 1)).allowed,
    ).toBe(true);
    expect(evaluateSubscriptionAccess(sub, policy, date).allowed).toBe(false);
  });
  it("expires trials and supports disabling trial access", () => {
    const trial = {
      ...local,
      status: "trialing" as const,
      trial_end: new Date(+date + 1),
    };
    expect(evaluateSubscriptionAccess(trial, policy, date).allowed).toBe(true);
    expect(
      evaluateSubscriptionAccess(
        trial,
        { ...policy, TRIAL_ACCESS_ENABLED: false },
        date,
      ).allowed,
    ).toBe(false);
    expect(
      evaluateSubscriptionAccess(trial, policy, trial.trial_end).allowed,
    ).toBe(false);
  });
  it("bounds past-due grace and permits explicit pause access", () => {
    const sub = { ...local, status: "past_due" as const, past_due_since: date };
    expect(evaluateSubscriptionAccess(sub, policy, date).allowed).toBe(true);
    expect(
      evaluateSubscriptionAccess(sub, policy, new Date(+date + 7200000))
        .allowed,
    ).toBe(false);
    expect(
      evaluateSubscriptionAccess(
        { ...local, status: "paused" },
        { ...policy, PAUSED_ACCESS_ENABLED: true },
        date,
      ).allowed,
    ).toBe(true);
  });
  it.each(["StripeConnectionError", "StripeRateLimitError", "StripeAPIError"])(
    "retries %s",
    (type) => {
      expect(classify({ type }).retryable).toBe(true);
    },
  );
  it("quarantines genuine missing resources and caps jitter", () => {
    expect(
      classify({ type: "StripeInvalidRequestError", code: "resource_missing" }),
    ).toEqual({ code: "stripe_resource_missing", retryable: false });
    expect(retryDelay(1, () => 0)).toBe(250);
    expect(retryDelay(2, () => 0)).toBe(500);
    expect(retryDelay(20, () => 0.99)).toBeLessThan(30000);
  });
  it("rejects live keys and invalid lease settings", () => {
    expect(() => createStripe("sk_live_fake")).toThrow();
    expect(() =>
      getConfig({
        ...process.env,
        STRIPE_SECRET_KEY: testKey,
        WEBHOOK_LEASE_MS: "0",
      }),
    ).toThrow();
  });
});

describe("signed ingestion", () => {
  it.each(["missing", "wrong", "tampered", "expired"] as const)(
    "rejects %s signatures before storage",
    async (kind) => {
      const query = vi.fn();
      const app = createApp({ query } as unknown as Pool, stripe, config);
      const { header, payload } = sign(
        stripe,
        event(kind),
        kind === "expired" ? now - 360 : undefined,
        kind === "wrong" ? "whsec_wrong" : undefined,
      );
      const post = request(app)
        .post("/webhooks/stripe")
        .type("application/json");
      if (kind !== "missing") post.set("Stripe-Signature", header);
      await post.send(payload + (kind === "tampered" ? " " : "")).expect(400);
      expect(query).not.toHaveBeenCalled();
    },
  );
  it("waits for storage before acknowledging", async () => {
    let release!: (value: unknown) => void;
    const query = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const { header, payload } = sign(stripe, event("durable"));
    let responded = false;
    const result = request(
      createApp({ query } as unknown as Pool, stripe, config),
    )
      .post("/webhooks/stripe")
      .type("application/json")
      .set("Stripe-Signature", header)
      .send(payload)
      .then((res) => {
        responded = true;
        return res;
      });
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
    expect(responded).toBe(false);
    release({ rows: [{ deliveries: "1" }] });
    expect((await result).status).toBe(204);
  });
  it("returns a sanitized 503 when durable insertion fails", async () => {
    const logger = vi.spyOn(console, "log").mockImplementation(() => {});
    const query = vi
      .fn()
      .mockRejectedValue(new Error("sensitive payload and connection details"));
    const { header, payload } = sign(stripe, event("dbdown"));
    const response = await request(
      createApp({ query } as unknown as Pool, stripe, config),
    )
      .post("/webhooks/stripe")
      .type("application/json")
      .set("Stripe-Signature", header)
      .send(payload)
      .expect(503);
    expect(response.body).toEqual({ error: "webhook_persistence_unavailable" });
    expect(JSON.stringify(logger.mock.calls)).not.toContain(
      "sensitive payload",
    );
  });
  it("accepts a rotating previous secret and rejects signed live-mode events", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ deliveries: "1" }] });
    const previous = "whsec_previous";
    const app = createApp({ query } as unknown as Pool, stripe, {
      ...config,
      STRIPE_PREVIOUS_WEBHOOK_SECRET: previous,
    });
    for (const [livemode, status] of [
      [false, 204],
      [true, 400],
    ] as const) {
      const { header, payload } = sign(
        stripe,
        { ...event("rotation"), livemode },
        undefined,
        previous,
      );
      await request(app)
        .post("/webhooks/stripe")
        .type("application/json")
        .set("Stripe-Signature", header)
        .send(payload)
        .expect(status);
    }
    expect(query).toHaveBeenCalledOnce();
  });
  it("rejects oversized bodies and protects nonlocal and production operations", async () => {
    const db = { query: vi.fn() } as unknown as Pool;
    const token = "local-fixture-only-1234567890-abcdef";
    const production = createApp(db, stripe, {
      ...config,
      NODE_ENV: "production",
      ADMIN_TOKEN: token,
    });
    await request(production)
      .get("/api/subscriptions/sub_test/access")
      .expect(401);
    await request(production)
      .get("/api/dev/metrics")
      .set("Authorization", "Bearer " + token)
      .expect(404);
    await request(production)
      .post("/webhooks/stripe")
      .type("application/json")
      .send("x".repeat(1024 * 1024 + 1))
      .expect(413);
    await request(createApp(db, stripe, { ...config, HOST: "0.0.0.0" }))
      .post("/api/dev/customers")
      .send({})
      .expect(401);
  });
});

it("uses Stripe idempotency keys, hosted Checkout, plan mapping and trial metadata", async () => {
  const create = vi
    .spyOn(stripe.checkout.sessions, "create")
    .mockImplementation(
      async () =>
        ({
          id: "cs_test",
          url: "https://checkout.stripe.com/test",
        }) as Stripe.Response<Stripe.Checkout.Session>,
    );
  const customer = vi
    .spyOn(stripe.customers, "create")
    .mockImplementation(
      async () => ({ id: "cus_test" }) as Stripe.Response<Stripe.Customer>,
    );
  await createCustomer(stripe, {
    email: "demo@example.test",
    requestId: "test-key",
  });
  expect(customer).toHaveBeenCalledWith(
    { email: "demo@example.test" },
    { idempotencyKey: "customer:test-key" },
  );
  const urls = {
    STRIPE_MONTHLY_PRICE_ID: "price_month",
    STRIPE_YEARLY_PRICE_ID: "price_year",
    CHECKOUT_SUCCESS_URL: "http://localhost:3000/dev/success",
    CHECKOUT_CANCEL_URL: "http://localhost:3000/dev/cancel",
  };
  for (const [plan, price] of [
    ["monthly", "price_month"],
    ["yearly", "price_year"],
  ] as const) {
    const result = await createCheckout(
      stripe,
      urls,
      checkoutInput.parse({
        customerId: "cus_test",
        plan,
        requestId: "test-key",
        trialDays: 7,
      }),
    );
    expect(result.url).toBe("https://checkout.stripe.com/test");
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "subscription",
        line_items: [{ price, quantity: 1 }],
        subscription_data: {
          metadata: { reference: "test-key" },
          trial_period_days: 7,
        },
      }),
      { idempotencyKey: "checkout:test-key" },
    );
  }
});
