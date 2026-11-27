import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import type Stripe from "stripe";
import { getConfig, createStripe, type Config } from "./config.js";
import { createPool } from "./database.js";
import { log } from "./observability.js";
import { processNext } from "./processor.js";

export async function runWorker(
  db: Pool,
  stripe: Stripe,
  config: Config,
  signal: AbortSignal,
) {
  const identity = randomUUID();
  log("worker_started", {
    workerId: identity,
    concurrency: config.WEBHOOK_WORKER_CONCURRENCY,
  });
  await Promise.all(
    Array.from(
      { length: config.WEBHOOK_WORKER_CONCURRENCY },
      async (_, index) => {
        const workerId = identity + ":" + index;
        while (!signal.aborted) {
          try {
            if (await processNext(db, stripe, config, workerId)) continue;
          } catch {
            log("worker_database_unavailable", { workerId });
          }
          await setTimeout(config.WEBHOOK_POLL_INTERVAL_MS, undefined, {
            signal,
          }).catch(() => {});
        }
      },
    ),
  );
  log("worker_stopped", { workerId: identity });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const config = getConfig(process.env);
    const stripe = createStripe(config.STRIPE_SECRET_KEY);
    const db = createPool(
      config.DATABASE_URL,
      config.WEBHOOK_WORKER_CONCURRENCY,
    );
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    process.once("SIGTERM", () => stop.abort());
    try {
      await runWorker(db, stripe, config, stop.signal);
    } finally {
      await db.end();
    }
  } catch {
    log("worker_startup_failed");
    process.exitCode = 1;
  }
}
