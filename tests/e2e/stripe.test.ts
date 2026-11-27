import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { checkoutConfig, createStripe } from "../../src/config.js";
import {
  createCheckout,
  createCustomer,
  setupProducts,
} from "../../src/dev-stripe.js";

describe.skipIf(process.env.RUN_STRIPE_E2E !== "1")(
  "Stripe Test Mode API smoke",
  () => {
    it("creates test products, a customer, and monthly/yearly/trial Checkout Sessions", async () => {
      const stripe = createStripe(process.env.STRIPE_SECRET_KEY ?? "");
      const prices = await setupProducts(stripe);
      expect(await setupProducts(stripe)).toEqual(prices);
      const config = checkoutConfig.parse({
        CHECKOUT_SUCCESS_URL: "http://localhost:3000/dev/success",
        CHECKOUT_CANCEL_URL: "http://localhost:3000/dev/cancel",
        ...prices,
      });
      const customer = await createCustomer(stripe, {
        email: "stripe-e2e@example.test",
        requestId: randomUUID(),
      });
      for (const [plan, trialDays] of [
        ["monthly", undefined],
        ["yearly", undefined],
        ["monthly", 7],
      ] as const) {
        const session = await createCheckout(stripe, config, {
          plan,
          trialDays,
          customerId: customer.id,
          requestId: randomUUID(),
        });
        expect(new URL(session.url).hostname).toBe("checkout.stripe.com");
        expect(
          (await stripe.checkout.sessions.retrieve(session.id)).livemode,
        ).toBe(false);
        await stripe.checkout.sessions.expire(session.id);
      }
    }, 60000);
  },
);
