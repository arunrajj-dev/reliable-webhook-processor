CREATE TABLE stripe_webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stripe_event_id text NOT NULL UNIQUE,
  event_type text NOT NULL,
  api_version text,
  account text,
  stripe_context text,
  livemode boolean NOT NULL CHECK (NOT livemode),
  stripe_created_at timestamptz NOT NULL,
  payload text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','retry','processed','dead_letter','ignored')),
  attempts integer NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 0,
  deliveries bigint NOT NULL DEFAULT 1,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  failure_code text,
  retryable boolean,
  worker_id text,
  claim_token uuid,
  lease_until timestamptz,
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until IS NOT NULL AND worker_id IS NOT NULL))
);
CREATE TABLE webhook_attempts (
  event_id bigint REFERENCES stripe_webhook_events ON DELETE CASCADE,
  generation integer,
  attempt integer,
  worker_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text,
  failure_code text,
  PRIMARY KEY (event_id, generation, attempt)
);
CREATE TABLE webhook_replays (
  event_id bigint REFERENCES stripe_webhook_events ON DELETE CASCADE,
  generation integer,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL,
  previous_failure_code text,
  PRIMARY KEY (event_id, generation)
);
CREATE TABLE subscriptions (
  id text PRIMARY KEY,
  customer_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('incomplete','incomplete_expired','trialing','active','past_due','canceled','unpaid','paused')),
  cancel_at_period_end boolean NOT NULL,
  cancel_at timestamptz,
  canceled_at timestamptz,
  ended_at timestamptz,
  trial_start timestamptz,
  trial_end timestamptz,
  period_end timestamptz,
  past_due_since timestamptz,
  synced_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE subscription_items (
  id text PRIMARY KEY,
  subscription_id text NOT NULL REFERENCES subscriptions ON DELETE CASCADE,
  price_id text NOT NULL,
  quantity integer,
  billing_interval text,
  interval_count integer,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL
);
CREATE TABLE checkout_sessions (
  id text PRIMARY KEY,
  customer_id text NOT NULL,
  subscription_id text NOT NULL REFERENCES subscriptions,
  client_reference_id text,
  payment_status text NOT NULL
);
CREATE TABLE invoices (
  id text PRIMARY KEY,
  customer_id text,
  subscription_id text REFERENCES subscriptions,
  status text,
  attempt_count integer NOT NULL,
  amount_due bigint NOT NULL,
  amount_paid bigint NOT NULL,
  currency text NOT NULL,
  paid_at timestamptz
);
CREATE TABLE invoice_payment_failures (
  invoice_id text REFERENCES invoices ON DELETE CASCADE,
  attempt integer,
  event_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  failure_code text,
  PRIMARY KEY (invoice_id, attempt)
);
CREATE TABLE trial_warnings (
  subscription_id text REFERENCES subscriptions ON DELETE CASCADE,
  trial_end timestamptz,
  event_id text NOT NULL,
  PRIMARY KEY (subscription_id, trial_end)
);
