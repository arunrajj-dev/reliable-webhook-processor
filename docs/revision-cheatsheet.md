# Revision guide

- **What persists before 204?** Verified event bytes and metadata in the PostgreSQL inbox. Duplicate delivery increments the counter.
- **What can run twice?** Worker attempts and Stripe reads. Event identity, projections, attempt effects and completion fencing keep local state consistent.
- **Where do locks apply?** `SKIP LOCKED` chooses queue rows. Session advisory locks serialize snapshot reads and writes for a Stripe resource. The claim token gates the final transaction.
- **What if an old event arrives late?** Fetch current Stripe state. The event snapshot supplies routing and historical facts such as a failed invoice attempt.
- **What if the database fails?** Before durable ingestion return 503. After ingestion use backoff when possible and expired-lease recovery when the attempt cannot be updated.
- **How does access change?** Evaluate the current local projection with configurable trials, paused access, scheduled cancellation and past-due grace.
- **What would change at higher scale?** Monitor lock and queue pressure, tune polling and pool sizes, then consider a broker plus outbox. Resource serialization and idempotency remain necessary.
