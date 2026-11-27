import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { checkoutConfig, createStripe } from "../src/config.js";
import { createPool } from "../src/database.js";
import {
  checkoutInput,
  createCheckout,
  createCustomer,
  customerInput,
  setupProducts,
} from "../src/dev-stripe.js";
import { classify, inspectEvent } from "../src/queue.js";
import { reconcileSubscription } from "../src/subscriptions.js";

try {
  const {
    positionals: [command],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      customer: { type: "string" },
      email: { type: "string" },
      plan: { type: "string" },
      "trial-days": { type: "string" },
      "request-id": { type: "string" },
      subscription: { type: "string" },
      event: { type: "string" },
    },
  });
  if (
    !["setup", "customer", "checkout", "reconcile", "inspect"].includes(
      command ?? "",
    )
  )
    throw new Error("unknown_command");
  const stripe =
    command === "inspect"
      ? undefined
      : createStripe(process.env.STRIPE_SECRET_KEY ?? "");
  const requestId = values["request-id"] ?? randomUUID();
  if (command === "setup" && stripe) {
    for (const [name, id] of Object.entries(await setupProducts(stripe)))
      console.log(name + "=" + id);
  }
  if (command === "customer" && stripe) {
    console.log(
      (
        await createCustomer(
          stripe,
          customerInput.parse({ email: values.email, requestId }),
        )
      ).id,
    );
  }
  if (command === "checkout" && stripe) {
    const config = checkoutConfig.parse(process.env);
    const input = checkoutInput.omit({ customerId: true }).parse({
      requestId,
      plan: values.plan,
      trialDays: values["trial-days"],
    });
    const customerId =
      values.customer ??
      (
        await createCustomer(
          stripe,
          customerInput.parse({
            email: values.email ?? "checkout-demo@example.test",
            requestId,
          }),
        )
      ).id;
    console.log(
      (
        await createCheckout(
          stripe,
          config,
          checkoutInput.parse({ ...input, customerId }),
        )
      ).url,
    );
  }
  if (command === "reconcile" || command === "inspect") {
    const db = createPool(
      z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.DATABASE_URL),
    );
    try {
      if (command === "inspect") {
        const result = await inspectEvent(
          db,
          z
            .string()
            .regex(/^evt_[A-Za-z0-9_]+$/)
            .parse(values.event),
        );
        if (!result) throw new Error("unknown_event");
        console.log(JSON.stringify(result, null, 2));
      } else if (stripe) {
        const id = z
          .string()
          .regex(/^sub_[A-Za-z0-9]+$/)
          .parse(values.subscription);
        const client = await db.connect();
        try {
          console.log(
            JSON.stringify({
              subscriptionId: id,
              status: await reconcileSubscription(client, stripe, id),
            }),
          );
        } finally {
          client.release(true);
        }
      }
    } finally {
      await db.end();
    }
  }
} catch (error) {
  console.error(
    error instanceof z.ZodError
      ? "invalid_configuration_or_arguments"
      : classify(error).code,
  );
  process.exitCode = 1;
}
