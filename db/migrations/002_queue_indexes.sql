CREATE INDEX webhook_due ON stripe_webhook_events (next_attempt_at, id) WHERE status IN ('pending','retry');
CREATE INDEX webhook_expired ON stripe_webhook_events (lease_until, id) WHERE status = 'processing';
CREATE INDEX subscription_items_subscription ON subscription_items (subscription_id);
CREATE INDEX invoices_subscription ON invoices (subscription_id);
