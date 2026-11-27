import express from "express";
import type { Pool } from "pg";
import type Stripe from "stripe";
import { z } from "zod";
import type { Config } from "./config.js";
import { log, type Metrics } from "./observability.js";

const envelope = z.object({
  id: z
    .string()
    .regex(/^evt_[A-Za-z0-9_]+$/)
    .max(255),
  object: z.literal("event"),
  type: z
    .string()
    .regex(/^[a-z._]+$/)
    .max(200),
  created: z.number().int().nonnegative().max(253402300799),
  livemode: z.literal(false),
  api_version: z.string().max(100).nullish(),
  account: z.string().max(255).nullish(),
  context: z.string().max(255).nullish(),
});

export function webhookRouter(
  db: Pool,
  stripe: Stripe,
  config: Config,
  metrics: Metrics,
) {
  const router = express.Router();
  router.post(
    "/",
    express.raw({ type: "application/json", limit: "1mb", inflate: false }),
    async (req, res) => {
      const signature = req.get("stripe-signature");
      if (!signature || !Buffer.isBuffer(req.body)) {
        metrics.increment("signature_failures");
        res.status(400).json({ error: "invalid_signature_or_body" });
        return;
      }
      let verified: Stripe.Event | undefined;
      for (const secret of [
        config.STRIPE_WEBHOOK_SECRET,
        config.STRIPE_PREVIOUS_WEBHOOK_SECRET,
      ]) {
        if (!secret) continue;
        try {
          verified = stripe.webhooks.constructEvent(
            req.body,
            signature,
            secret,
            config.WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
          );
          break;
        } catch {
          // Stripe errors can contain the full payload.
        }
      }
      if (!verified) {
        metrics.increment("signature_failures");
        res.status(400).json({ error: "invalid_webhook" });
        return;
      }
      const checked = envelope.safeParse(verified);
      if (!checked.success || checked.data.account || checked.data.context) {
        res.status(400).json({ error: "unsupported_event_envelope" });
        return;
      }
      const event = checked.data;
      try {
        const result = await db.query<{ deliveries: string }>(
          `
        INSERT INTO stripe_webhook_events
          (stripe_event_id, event_type, api_version, account, stripe_context, livemode, stripe_created_at, payload)
        VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7),$8)
        ON CONFLICT (stripe_event_id) DO UPDATE SET deliveries = stripe_webhook_events.deliveries + 1
        RETURNING deliveries`,
          [
            event.id,
            event.type,
            event.api_version,
            event.account,
            event.context,
            event.livemode,
            event.created,
            req.body.toString("utf8"),
          ],
        );
        log("webhook_accepted", {
          eventId: event.id,
          requestId: res.locals.requestId,
          deliveries: Number(result.rows[0]?.deliveries),
        });
        res.sendStatus(204);
      } catch {
        log("webhook_persistence_failed", {
          eventId: event.id,
          requestId: res.locals.requestId,
        });
        res.status(503).json({ error: "webhook_persistence_unavailable" });
      }
    },
  );
  return router;
}
