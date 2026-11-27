import Stripe from "stripe";
import { z } from "zod";

export const apiVersion = "2026-11-18.endive";
export const stripeKey = z.string().regex(/^sk_test_[A-Za-z0-9]+$/);
const webhookSecret = z.string().regex(/^whsec_[A-Za-z0-9]+$/);
const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const integer = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);
const configSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: integer(1, 65535, 3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  STRIPE_SECRET_KEY: stripeKey,
  STRIPE_WEBHOOK_SECRET: webhookSecret,
  STRIPE_PREVIOUS_WEBHOOK_SECRET: z.preprocess(
    emptyToUndefined,
    webhookSecret.optional(),
  ),
  ADMIN_TOKEN: z.preprocess(emptyToUndefined, z.string().min(32).optional()),
  WEBHOOK_WORKER_CONCURRENCY: integer(1, 32, 3),
  WEBHOOK_MAX_ATTEMPTS: integer(1, 50, 5),
  WEBHOOK_POLL_INTERVAL_MS: integer(10, 60000, 1000),
  WEBHOOK_LEASE_MS: integer(1000, 900000, 60000),
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS: integer(1, 300, 300),
  TRIAL_ACCESS_ENABLED: z.stringbool().default(true),
  PAUSED_ACCESS_ENABLED: z.stringbool().default(false),
  PAST_DUE_GRACE_HOURS: integer(0, 720, 0),
});
export const checkoutConfig = z.object({
  STRIPE_MONTHLY_PRICE_ID: z.string().regex(/^price_[A-Za-z0-9]+$/),
  STRIPE_YEARLY_PRICE_ID: z.string().regex(/^price_[A-Za-z0-9]+$/),
  CHECKOUT_SUCCESS_URL: z.url({ protocol: /^https?$/ }),
  CHECKOUT_CANCEL_URL: z.url({ protocol: /^https?$/ }),
});
export type Config = z.infer<typeof configSchema>;

export function getConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      "Invalid environment fields: " +
        parsed.error.issues.map((issue) => issue.path.join(".")).join(", "),
    );
  }
  return parsed.data;
}

export function createStripe(key: string) {
  return new Stripe(stripeKey.parse(key), {
    apiVersion,
    timeout: 8000,
    maxNetworkRetries: 0,
    telemetry: false,
  });
}
