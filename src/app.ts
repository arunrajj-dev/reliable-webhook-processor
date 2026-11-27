import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import type Stripe from "stripe";
import { z } from "zod";
import type { Config, checkoutConfig } from "./config.js";
import {
  checkoutInput,
  createCheckout,
  createCustomer,
  customerInput,
} from "./dev-stripe.js";
import { log, Metrics } from "./observability.js";
import { classify, inspectEvent, replay } from "./queue.js";
import {
  evaluateSubscriptionAccess,
  reconcileSubscription,
  type LocalSubscription,
} from "./subscriptions.js";
import { webhookRouter } from "./webhook.js";

const digest = (value: string) => createHash("sha256").update(value).digest();
const subscriptionId = z
  .string()
  .regex(/^sub_[A-Za-z0-9]+$/)
  .max(255);
const eventId = z
  .string()
  .regex(/^evt_[A-Za-z0-9_]+$/)
  .max(255);

export function createApp(
  db: Pool,
  stripe: Stripe,
  config: Config,
  checkout?: z.infer<typeof checkoutConfig>,
) {
  const app = express();
  const metrics = new Metrics();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set("X-Request-Id", res.locals.requestId);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", "no-store");
    next();
  });
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.get("/ready", async (_req, res) => {
    try {
      await db.query("SELECT 1 FROM stripe_webhook_events LIMIT 0");
      res.json({ ok: true });
    } catch {
      res.status(503).json({ error: "database_unavailable" });
    }
  });
  app.use("/webhooks/stripe", webhookRouter(db, stripe, config, metrics));

  const api = express.Router();
  app.use("/api", api);
  api.use((req, res, next) => {
    const peer = req.socket.remoteAddress;
    const local =
      config.HOST === "127.0.0.1" &&
      ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(peer ?? "") &&
      /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.get("host") ?? "") &&
      !req.get("origin") &&
      !req.get("forwarded") &&
      !req.get("x-forwarded-for");
    const token = req.get("authorization") ?? "";
    if (
      config.ADMIN_TOKEN &&
      timingSafeEqual(digest(token), digest("Bearer " + config.ADMIN_TOKEN))
    ) {
      res.locals.actor = "admin_token";
      next();
      return;
    }
    if (!config.ADMIN_TOKEN && local && config.NODE_ENV !== "production") {
      res.locals.actor = "loopback";
      next();
      return;
    }
    res.status(401).json({ error: "unauthorized" });
  });
  api.get("/subscriptions/:id", async (req, res) => {
    const parsed = subscriptionId.safeParse(req.params.id);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_subscription_id" });
      return;
    }
    const result = await db.query(
      `
      SELECT s.*, (SELECT COALESCE(jsonb_agg(i ORDER BY i.id), '[]') FROM subscription_items i WHERE i.subscription_id = s.id) AS items
      FROM subscriptions s WHERE s.id = $1`,
      [parsed.data],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: "subscription_not_found" });
      return;
    }
    res.json(result.rows[0]);
  });
  api.get("/subscriptions/:id/access", async (req, res) => {
    const parsed = subscriptionId.safeParse(req.params.id);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_subscription_id" });
      return;
    }
    const result = await db.query<LocalSubscription>(
      "SELECT * FROM subscriptions WHERE id = $1",
      [parsed.data],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: "subscription_not_found" });
      return;
    }
    res.json(evaluateSubscriptionAccess(result.rows[0], config));
  });
  api.get("/webhook-events/:id", async (req, res) => {
    const parsed = eventId.safeParse(req.params.id);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_event_id" });
      return;
    }
    const event = await inspectEvent(db, parsed.data);
    if (!event) {
      res.status(404).json({ error: "event_not_found" });
      return;
    }
    res.json(event);
  });
  const dev = express.Router();
  if (config.NODE_ENV !== "production")
    api.use("/dev", express.json({ limit: "16kb", inflate: false }), dev);
  dev.post("/customers", async (req, res) => {
    const input = customerInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: "invalid_customer_input" });
      return;
    }
    const customer = await createCustomer(stripe, input.data);
    res.status(201).json({ id: customer.id });
  });
  dev.post("/checkout-session", async (req, res) => {
    const input = checkoutInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ error: "invalid_checkout_input" });
      return;
    }
    if (!checkout) {
      res.status(503).json({ error: "checkout_not_configured" });
      return;
    }
    res.status(201).json(await createCheckout(stripe, checkout, input.data));
  });
  dev.post("/events/:id/retry", async (req, res) => {
    const parsed = eventId.safeParse(req.params.id);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_event_id" });
      return;
    }
    if (!(await replay(db, parsed.data, res.locals.actor))) {
      res.status(409).json({ error: "event_not_replayable" });
      return;
    }
    res.sendStatus(202);
  });
  dev.post("/reconcile/:id", async (req, res) => {
    const parsed = subscriptionId.safeParse(req.params.id);
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_subscription_id" });
      return;
    }
    const client = await db.connect();
    try {
      const status = await reconcileSubscription(client, stripe, parsed.data);
      metrics.increment("manual_reconcile_success");
      log("manual_reconcile_success", {
        subscriptionId: parsed.data,
        requestId: res.locals.requestId,
      });
      res.json({ id: parsed.data, status });
    } catch (error) {
      metrics.increment("manual_reconcile_failure");
      if (classify(error).code === "stripe_resource_missing") {
        res.status(404).json({ error: "stripe_subscription_not_found" });
        return;
      }
      throw error;
    } finally {
      client.release(true);
    }
  });
  dev.get("/metrics", async (_req, res) => {
    const queue = await db.query(`
      SELECT count(*) FILTER (WHERE status IN ('pending','retry')) AS queue_depth,
        count(*) FILTER (WHERE status = 'dead_letter') AS dead_letters,
        COALESCE(sum(deliveries - 1), 0) AS duplicate_deliveries,
        extract(epoch FROM clock_timestamp() - min(received_at) FILTER (WHERE status IN ('pending','retry'))) AS oldest_pending_seconds
      FROM stripe_webhook_events`);
    const attempts = await db.query(`
      SELECT count(*) FILTER (WHERE outcome = 'retry') AS retries,
        count(*) FILTER (WHERE failure_code LIKE 'stripe\\_%' ESCAPE '\\') AS stripe_api_failures,
        count(*) FILTER (WHERE outcome = 'lease_expired') AS lease_expirations
      FROM webhook_attempts`);
    res.json({
      ...queue.rows[0],
      ...attempts.rows[0],
      process: metrics.counts,
    });
  });

  if (config.NODE_ENV !== "production") {
    app.get("/dev/success", (_req, res) =>
      res.send(
        "Checkout completed. Check the subscription projection for the current billing status.",
      ),
    );
    app.get("/dev/cancel", (_req, res) => res.send("Checkout canceled."));
  }
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = [400, 413, 415].includes(error?.status)
      ? Number(error.status)
      : 503;
    log("request_failed", {
      requestId: res.locals.requestId,
      status,
      code: classify(error).code,
    });
    res.status(status).json({
      error:
        status === 413
          ? "body_too_large"
          : status === 415
            ? "unsupported_encoding"
            : status === 400
              ? "invalid_request"
              : "service_unavailable",
    });
  };
  app.use(errors);
  return app;
}
