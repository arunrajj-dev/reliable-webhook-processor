import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Config } from "./config.js";
import { transaction } from "./database.js";

export type Claim = {
  id: string;
  stripe_event_id: string;
  event_type: string;
  api_version: string | null;
  payload: string;
  attempts: number;
  generation: number;
  claim_token: string;
};
export type Failure = { code: string; retryable: boolean };
export class ProcessingError extends Error {
  constructor(public readonly failure: Failure) {
    super(failure.code);
  }
}
export function invalid(code: string): never {
  throw new ProcessingError({ code, retryable: false });
}

export function classify(error: unknown): Failure {
  if (error instanceof ProcessingError) return error.failure;
  if (
    error &&
    typeof error === "object" &&
    "type" in error &&
    typeof error.type === "string" &&
    error.type.startsWith("Stripe")
  ) {
    if (error.type === "StripeRateLimitError")
      return { code: "stripe_rate_limit", retryable: true };
    if (error.type === "StripeConnectionError")
      return { code: "stripe_connection", retryable: true };
    if (error.type === "StripeAPIError")
      return { code: "stripe_api_unavailable", retryable: true };
    if ("code" in error && error.code === "resource_missing")
      return { code: "stripe_resource_missing", retryable: false };
    return { code: "stripe_request_failed", retryable: false };
  }
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^(22|23|42)/.test(error.code)
  ) {
    return { code: "database_statement_rejected", retryable: false };
  }
  return { code: "processing_unavailable", retryable: true };
}

export function retryDelay(attempt: number, random = Math.random): number {
  const cap = Math.min(30_000, 500 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(cap * (0.5 + random() * 0.5));
}

export async function claimNext(
  client: PoolClient,
  config: Config,
  worker: string,
): Promise<Claim | undefined> {
  return transaction(client, async () => {
    const expired = await client.query<Claim>(`
      SELECT id, generation, attempts FROM stripe_webhook_events
      WHERE status = 'processing' AND lease_until <= clock_timestamp()
      ORDER BY lease_until, id LIMIT 20 FOR UPDATE SKIP LOCKED`);
    for (const event of expired.rows) {
      await client.query(
        `
        UPDATE stripe_webhook_events SET
          status = CASE WHEN attempts >= $2 THEN 'dead_letter' ELSE 'retry' END,
          failure_code = 'lease_expired', retryable = true, worker_id = NULL, claim_token = NULL,
          lease_until = NULL, next_attempt_at = clock_timestamp(),
          processed_at = CASE WHEN attempts >= $2 THEN clock_timestamp() ELSE NULL END
        WHERE id = $1`,
        [event.id, config.WEBHOOK_MAX_ATTEMPTS],
      );
      await recordOutcome(client, event, "lease_expired", "lease_expired");
    }
    const result = await client.query<Claim>(
      `
      WITH candidate AS (
        SELECT id FROM stripe_webhook_events
        WHERE status IN ('pending','retry') AND next_attempt_at <= clock_timestamp()
        ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE stripe_webhook_events AS event SET
        status = 'processing', attempts = attempts + 1, worker_id = $1, claim_token = $2,
        lease_until = clock_timestamp() + $3 * interval '1 millisecond'
      FROM candidate WHERE event.id = candidate.id
      RETURNING event.id, stripe_event_id, event_type, api_version, payload, attempts, generation, claim_token`,
      [worker, randomUUID(), config.WEBHOOK_LEASE_MS],
    );
    const claim = result.rows[0];
    if (claim) {
      await client.query(
        "INSERT INTO webhook_attempts (event_id,generation,attempt,worker_id) VALUES ($1,$2,$3,$4)",
        [claim.id, claim.generation, claim.attempts, worker],
      );
    }
    return claim;
  });
}

async function recordOutcome(
  client: PoolClient,
  event: Claim,
  outcome: string,
  code: string | null,
) {
  await client.query(
    `
    UPDATE webhook_attempts SET finished_at = clock_timestamp(), outcome = $4, failure_code = $5
    WHERE event_id = $1 AND generation = $2 AND attempt = $3`,
    [event.id, event.generation, event.attempts, outcome, code],
  );
}

export async function finishClaim(
  client: PoolClient,
  event: Claim,
  status: "processed" | "ignored" | "retry" | "dead_letter",
  effect: () => Promise<void>,
  failure?: Failure,
) {
  return transaction(client, async () => {
    const owned = await client.query(
      `
      SELECT id FROM stripe_webhook_events
      WHERE id = $1 AND claim_token = $2 AND lease_until > clock_timestamp()
      FOR UPDATE`,
      [event.id, event.claim_token],
    );
    if (!owned.rowCount) return false;
    await effect();
    const result = await client.query(
      `
      UPDATE stripe_webhook_events SET status = $3::text, failure_code = $4, retryable = $5,
        worker_id = NULL, claim_token = NULL, lease_until = NULL,
        next_attempt_at = clock_timestamp() + $6 * interval '1 millisecond',
        processed_at = CASE WHEN $3 = 'retry' THEN NULL ELSE clock_timestamp() END
      WHERE id = $1 AND claim_token = $2 AND lease_until > clock_timestamp()`,
      [
        event.id,
        event.claim_token,
        status,
        failure?.code ?? null,
        failure?.retryable ?? null,
        status === "retry" ? retryDelay(event.attempts) : 0,
      ],
    );
    if (!result.rowCount)
      throw new ProcessingError({ code: "lease_expired", retryable: true });
    await recordOutcome(client, event, status, failure?.code ?? null);
    return true;
  });
}

export async function replay(db: Pool, stripeId: string, actor: string) {
  const result = await db.query(
    `
    WITH eligible AS (
      SELECT id, failure_code FROM stripe_webhook_events
      WHERE stripe_event_id = $1 AND status = 'dead_letter' AND retryable IS TRUE FOR UPDATE
    ), reset AS (
      UPDATE stripe_webhook_events AS event SET status = 'pending', generation = generation + 1,
        attempts = 0, next_attempt_at = clock_timestamp(), processed_at = NULL, failure_code = NULL, retryable = NULL
      FROM eligible WHERE event.id = eligible.id RETURNING event.id, event.generation, eligible.failure_code
    )
    INSERT INTO webhook_replays (event_id, generation, actor, previous_failure_code)
    SELECT id, generation, $2, failure_code FROM reset`,
    [stripeId, actor],
  );
  return result.rowCount === 1;
}

export async function inspectEvent(db: Pool, stripeId: string) {
  const result = await db.query(
    `
    SELECT e.stripe_event_id, e.event_type, e.api_version, e.status, e.attempts, e.generation,
      e.deliveries, e.received_at, e.next_attempt_at, e.processed_at, e.failure_code, e.retryable, e.lease_until,
      (SELECT COALESCE(jsonb_agg(to_jsonb(a) - 'event_id' ORDER BY a.generation, a.attempt), '[]') FROM webhook_attempts a WHERE a.event_id = e.id) AS history,
      (SELECT COALESCE(jsonb_agg(to_jsonb(r) - 'event_id' ORDER BY r.generation), '[]') FROM webhook_replays r WHERE r.event_id = e.id) AS replays
    FROM stripe_webhook_events e WHERE e.stripe_event_id = $1`,
    [stripeId],
  );
  return result.rows[0];
}
