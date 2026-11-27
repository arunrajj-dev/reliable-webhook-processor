import type Stripe from "stripe";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setTimeout } from "node:timers/promises";
import request from "supertest";
import { createPool } from "../../src/database.js";
import { createApp } from "../../src/app.js";
import { processNext } from "../../src/processor.js";
import { claimNext, finishClaim } from "../../src/queue.js";
import { runWorker } from "../../src/worker.js";
import {
  checkout,
  config,
  event,
  invoice,
  now,
  sign,
  stripeMock,
  subscription,
} from "../fixtures/stripe.js";

const db = createPool(config.DATABASE_URL);
let stripe: ReturnType<typeof stripeMock>;
let app: ReturnType<typeof createApp>;

async function deliver(value: object) {
  const { header, payload } = sign(stripe.stripe, value);
  return request(app)
    .post("/webhooks/stripe")
    .type("application/json")
    .set("Stripe-Signature", header)
    .send(payload)
    .expect(204);
}
const next = (worker = "test-worker") =>
  processNext(db, stripe.stripe, config, worker);
const inspect = async (id: string) =>
  (
    await request(app)
      .get("/api/webhook-events/evt_" + id)
      .expect(200)
  ).body;
async function due() {
  await db.query(
    "UPDATE stripe_webhook_events SET next_attempt_at = clock_timestamp() WHERE status = 'retry'",
  );
}
const subResult = (value: object) =>
  value as unknown as Stripe.Response<Stripe.Subscription>;

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "PostgreSQL durable processing",
  () => {
    beforeEach(async () => {
      const result = await db.query<{ name: string }>(
        "SELECT current_database() AS name",
      );
      if (!result.rows[0]?.name.endsWith("_test"))
        throw new Error(
          "TEST_DATABASE_URL must point to a migrated, dedicated *_test database",
        );
      await db.query(
        "TRUNCATE stripe_webhook_events, subscriptions, invoices RESTART IDENTITY CASCADE",
      );
      stripe = stripeMock();
      app = createApp(db, stripe.stripe, config);
    });
    afterAll(async () => {
      await db.end();
    });

    it("accepts 20 simultaneous signed deliveries once and applies the subscription effect once", async () => {
      const body = event("concurrent");
      await Promise.all(Array.from({ length: 20 }, () => deliver(body)));
      const stored = await db.query(
        "SELECT payload, status, deliveries FROM stripe_webhook_events",
      );
      expect(stored.rows).toEqual([
        { payload: JSON.stringify(body), status: "pending", deliveries: "20" },
      ]);
      expect(
        await Promise.all([
          next("worker-1"),
          next("worker-2"),
          next("worker-3"),
        ]),
      ).toEqual(expect.arrayContaining([true, false, false]));
      expect(stripe.getSubscription).toHaveBeenCalledOnce();
      expect((await inspect("concurrent")).status).toBe("processed");
      expect(
        (await request(app).get("/api/dev/metrics").expect(200)).body
          .duplicate_deliveries,
      ).toBe("19");
      expect(
        (await db.query("SELECT count(*) FROM subscriptions")).rows[0].count,
      ).toBe("1");
    });

    it("claims separate events concurrently and serializes retrieval and writes for the same subscription", async () => {
      await deliver(event("first"));
      await deliver(
        event(
          "second",
          "customer.subscription.updated",
          subscription("trialing"),
          now - 10,
        ),
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      stripe.getSubscription.mockImplementationOnce(async () => {
        await gate;
        return subResult(subscription("past_due"));
      });
      const first = next("worker-1");
      await vi.waitFor(() =>
        expect(stripe.getSubscription).toHaveBeenCalledOnce(),
      );
      const second = next("worker-2");
      try {
        await vi.waitFor(async () => {
          const { rows } = await db.query(
            "SELECT worker_id FROM stripe_webhook_events WHERE status = 'processing'",
          );
          expect(rows.map((row) => row.worker_id)).toEqual(
            expect.arrayContaining(["worker-1", "worker-2"]),
          );
        });
        expect(stripe.getSubscription).toHaveBeenCalledOnce();
      } finally {
        release();
        await Promise.all([first, second]);
      }
      const response = await request(app)
        .get("/api/subscriptions/sub_test")
        .expect(200);
      expect(response.body.status).toBe("active");
      expect(response.body.items[0].price_id).toBe("price_month");
      expect((await inspect("second")).status).toBe("processed");
    });

    it("associates duplicate Checkout events without granting access for incomplete subscriptions", async () => {
      stripe.getSubscription.mockResolvedValue(
        subResult(subscription("incomplete")),
      );
      for (const [id, type] of [
        ["checkout1", "checkout.session.completed"],
        ["checkout2", "checkout.session.async_payment_failed"],
      ]) {
        await deliver(event(id!, type, checkout()));
        await next();
      }
      expect((await db.query("SELECT * FROM checkout_sessions")).rows).toEqual([
        expect.objectContaining({
          id: "cs_test",
          subscription_id: "sub_test",
          payment_status: "unpaid",
        }),
      ]);
      expect(
        (
          await request(app)
            .get("/api/subscriptions/sub_test/access")
            .expect(200)
        ).body.allowed,
      ).toBe(false);
    });

    it("handles trial, activation, plan changes, pause, scheduled cancellation and termination", async () => {
      const trial = {
        ...subscription("trialing"),
        trial_start: now - 5,
        trial_end: now + 3600,
      };
      const annual = subscription();
      annual.items.data[0]!.price = {
        id: "price_year",
        object: "price",
        recurring: { interval: "year", interval_count: 1 },
      };
      const steps = [
        ["created", trial],
        ["trial_will_end", trial],
        ["trial_will_end", trial],
        ["updated", annual],
        ["updated", subscription()],
        ["paused", subscription("paused")],
        ["resumed", { ...subscription(), cancel_at_period_end: true }],
        [
          "deleted",
          { ...subscription("canceled"), canceled_at: now, ended_at: now },
        ],
      ] as const;
      for (const [index, [kind, snapshot]] of steps.entries()) {
        stripe.getSubscription.mockResolvedValue(subResult(snapshot));
        await deliver(
          event("step" + index, "customer.subscription." + kind, snapshot),
        );
        await next();
        const view = (
          await request(app).get("/api/subscriptions/sub_test").expect(200)
        ).body;
        expect(view.status).toBe(snapshot.status);
        expect(view.cancel_at_period_end).toBe(snapshot.cancel_at_period_end);
        expect(view.items[0].price_id).toBe(snapshot.items.data[0]!.price.id);
        expect(
          (
            await request(app)
              .get("/api/subscriptions/sub_test/access")
              .expect(200)
          ).body.allowed,
        ).toBe(["active", "trialing"].includes(snapshot.status));
      }
      expect(
        (await db.query("SELECT count(*) FROM trial_warnings")).rows[0].count,
      ).toBe("1");
    });

    it("persists failed attempts once without reverting a paid invoice after late failure delivery", async () => {
      const failed = invoice("open");
      stripe.getInvoice.mockResolvedValueOnce(
        failed as unknown as Stripe.Response<Stripe.Invoice>,
      );
      stripe.getSubscription.mockResolvedValueOnce(
        subResult(subscription("past_due")),
      );
      await deliver(event("unpaid", "invoice.payment_failed", failed));
      await next();
      expect(
        (await db.query("SELECT status FROM invoices")).rows[0].status,
      ).toBe("open");
      for (const [id, type] of [
        ["paid", "invoice.paid"],
        ["paid2", "invoice.paid"],
        ["late", "invoice.payment_failed"],
      ]) {
        await deliver(
          event(id!, type, type === "invoice.paid" ? invoice() : failed),
        );
        await next();
      }
      const { rows } = await db.query(
        "SELECT id, status, currency, amount_paid FROM invoices",
      );
      expect(rows).toEqual([
        { id: "in_test", status: "paid", currency: "usd", amount_paid: "1200" },
      ]);
      expect(
        (await db.query("SELECT attempt FROM invoice_payment_failures")).rows,
      ).toEqual([{ attempt: 1 }]);
    });

    it("accepts standalone invoices and ignores unhandled event kinds", async () => {
      const standalone = { ...invoice(), parent: null };
      stripe.getInvoice.mockResolvedValueOnce(
        standalone as unknown as Stripe.Response<Stripe.Invoice>,
      );
      await deliver(event("standalone", "invoice.paid", standalone));
      await deliver(
        event("ignored", "customer.created", {
          id: "cus_test",
          object: "customer",
        }),
      );
      await next();
      await next();
      expect(
        (await db.query("SELECT subscription_id FROM invoices")).rows[0]
          .subscription_id,
      ).toBeNull();
      expect(stripe.getSubscription).not.toHaveBeenCalled();
      expect((await inspect("ignored")).status).toBe("ignored");
    });

    it("backs off timeout and rate-limit failures, dead-letters at the limit and audits manual replay", async () => {
      stripe.getSubscription
        .mockRejectedValueOnce({ type: "StripeConnectionError" })
        .mockRejectedValueOnce({ type: "StripeRateLimitError" });
      await deliver(event("transient"));
      await next();
      expect(await inspect("transient")).toMatchObject({
        status: "retry",
        attempts: 1,
        failure_code: "stripe_connection",
      });
      await due();
      await next();
      expect(await inspect("transient")).toMatchObject({
        status: "dead_letter",
        attempts: 2,
        failure_code: "stripe_rate_limit",
      });
      await request(app)
        .post("/api/dev/events/evt_transient/retry")
        .expect(202);
      await request(app)
        .post("/api/dev/events/evt_transient/retry")
        .expect(409);
      await next();
      const result = await inspect("transient");
      expect(result).toMatchObject({
        status: "processed",
        generation: 1,
        attempts: 1,
      });
      expect(
        result.history.map((attempt: { outcome: string }) => attempt.outcome),
      ).toEqual(["retry", "dead_letter", "processed"]);
      expect(result.replays[0]).toMatchObject({
        previous_failure_code: "stripe_rate_limit",
        actor: "loopback",
      });
    });

    it("quarantines permanent errors and rejects replay", async () => {
      await deliver({ ...event("incompatible"), api_version: "2019-05-16" });
      await next();
      expect(await inspect("incompatible")).toMatchObject({
        status: "dead_letter",
        retryable: false,
        failure_code: "unsupported_stripe_api_version",
      });
      await request(app)
        .post("/api/dev/events/evt_incompatible/retry")
        .expect(409);
      expect(stripe.getSubscription).not.toHaveBeenCalled();
    });

    it("rolls back the subscription and invoice if a business effect fails inside the completion transaction", async () => {
      const { attempt_count: ignored, ...withoutAttempt } = invoice("open");
      expect(ignored).toBe(1);
      await deliver(
        event("rollback", "invoice.payment_failed", withoutAttempt),
      );
      await next();
      expect(
        (await db.query("SELECT count(*) FROM subscriptions")).rows[0].count,
      ).toBe("0");
      expect(
        (await db.query("SELECT count(*) FROM invoices")).rows[0].count,
      ).toBe("0");
      expect(await inspect("rollback")).toMatchObject({
        status: "dead_letter",
        failure_code: "invoice_attempt_missing",
      });
    });

    it("recovers a crashed claim and fences the stale attempt", async () => {
      await deliver(event("crash"));
      const client = await db.connect();
      try {
        const stale = (await claimNext(client, config, "crashed-worker"))!;
        await db.query(
          "UPDATE stripe_webhook_events SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
          [stale.id],
        );
        await next("replacement-worker");
        const effect = vi.fn();
        expect(await finishClaim(client, stale, "processed", effect)).toBe(
          false,
        );
        expect(effect).not.toHaveBeenCalled();
        expect(await inspect("crash")).toMatchObject({
          status: "processed",
          attempts: 2,
          history: [{ outcome: "lease_expired" }, { outcome: "processed" }],
        });
      } finally {
        client.release();
      }
    });

    it("dead-letters expired claims that have exhausted their attempt budget", async () => {
      await deliver(event("crashlimit"));
      const limit = { ...config, WEBHOOK_MAX_ATTEMPTS: 1 };
      const client = await db.connect();
      try {
        await claimNext(client, limit, "crashed-worker");
      } finally {
        client.release();
      }
      await db.query(
        "UPDATE stripe_webhook_events SET lease_until = clock_timestamp() - interval '1 second'",
      );
      expect(await processNext(db, stripe.stripe, limit, "replacement")).toBe(
        false,
      );
      expect(await inspect("crashlimit")).toMatchObject({
        status: "dead_letter",
        attempts: 1,
        failure_code: "lease_expired",
      });
    });

    it("reconciles missed events and drops the past-due clock when an account recovers", async () => {
      stripe.getSubscription.mockResolvedValueOnce(
        subResult(subscription("past_due")),
      );
      await request(app)
        .post("/api/dev/reconcile/sub_test")
        .expect(200, { id: "sub_test", status: "past_due" });
      expect(
        (await db.query("SELECT past_due_since FROM subscriptions")).rows[0]
          .past_due_since,
      ).toBeInstanceOf(Date);
      await request(app)
        .post("/api/dev/reconcile/sub_test")
        .expect(200, { id: "sub_test", status: "active" });
      expect(
        (await db.query("SELECT past_due_since FROM subscriptions")).rows[0]
          .past_due_since,
      ).toBeNull();
    });

    it("drains an in-flight claim when the scheduler is stopped", async () => {
      await deliver(event("shutdown"));
      const abort = new AbortController();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      stripe.getSubscription.mockImplementationOnce(async () => {
        await gate;
        return subResult(subscription());
      });
      let settled = false;
      const running = runWorker(db, stripe.stripe, config, abort.signal).then(
        () => {
          settled = true;
        },
      );
      try {
        await vi.waitFor(() =>
          expect(stripe.getSubscription).toHaveBeenCalledOnce(),
        );
        abort.abort();
        await setTimeout(30);
        expect(settled).toBe(false);
      } finally {
        abort.abort();
        release();
        await running;
      }
      expect((await inspect("shutdown")).status).toBe("processed");
    });
  },
);
