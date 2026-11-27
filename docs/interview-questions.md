# Stripe webhook interview questions

The examples refer to this repository unless the answer describes an extension. Stripe snapshot fixtures and reads target API version `2026-11-18.endive`.

## 1. What is a webhook?

**30-second answer.** A webhook is an HTTP delivery initiated by another service when something happens.

**Two-minute explanation.** Stripe serializes a billing event into a signed snapshot and pushes it to our receiver. The receiver validates and persists it, then acknowledges it. Events are signals for asynchronous work, and consumers must account for delivery retries.

**Example**

```ts
app.use("/webhooks/stripe", webhookRouter(db, stripe, config, metrics));
```

**Stripe scenario.** A subscription update arrives after a plan change.

**Failure case.** The endpoint may be unreachable at the time Stripe sends the request.

**Trade-off.** Push reduces polling traffic but needs a publicly reachable receiver when hosted.

**Common misconception.** An HTTP webhook does not imply a synchronous business workflow.

**Follow-up.** How would you authenticate deliveries?

## 2. Why does Stripe use webhooks?

**30-second answer.** They notify an integration about outcomes that happen outside its original API request.

**Two-minute explanation.** Stripe manages renewals, trial transitions and payment collection independently. Our app can persist a notification on arrival and use the indicated resource ID to refresh its local billing view.

**Example**

```ts
if (event.event_type === "invoice.paid") {
  /* refresh billing */
}
```

**Stripe scenario.** A monthly renewal completes while the customer is offline.

**Failure case.** A customer can close Checkout before a browser redirect occurs.

**Trade-off.** Receiving notifications improves freshness but still calls for recovery of missed deliveries.

**Common misconception.** The success redirect is not a reliable billing notification.

**Follow-up.** What else can happen outside the Checkout request?

## 3. How do webhooks differ from polling?

**30-second answer.** Webhooks push change notifications. Polling repeatedly asks a provider for state.

**Two-minute explanation.** The service takes webhook events as the fast path and supports an explicit Stripe read when an operator detects drift. The worker polls PostgreSQL for its own due jobs, which is independent of polling Stripe for a billing inventory.

**Example**

```ts
const snapshot = await stripe.subscriptions.retrieve(id);
```

**Stripe scenario.** Refresh a known subscription after a missed update.

**Failure case.** Polling too aggressively can exhaust Stripe rate limits.

**Trade-off.** Push converges quickly when available. A periodic sweep improves coverage at the cost of API calls.

**Common misconception.** Our worker polling PostgreSQL does not mean Stripe is polled for all customers.

**Follow-up.** How would you budget calls for a periodic reconciliation sweep?

## 4. How do you verify Stripe webhook signatures?

**30-second answer.** Pass the exact raw bytes, the signature header and the destination secret to the Stripe SDK.

**Two-minute explanation.** Express raw middleware runs on the webhook route before any JSON parsing. The SDK verifies the signature and timestamp, and only then does the app validate the single-account test-mode envelope.

**Example**

```ts
stripe.webhooks.constructEvent(body, signature, secret, 300);
```

**Stripe scenario.** The Stripe CLI signs a locally forwarded event.

**Failure case.** The wrong destination secret or stale timestamp yields HTTP 400.

**Trade-off.** A short tolerance limits replay while requiring accurate host clocks.

**Common misconception.** The SDK call does not validate the app’s accepted event types.

**Follow-up.** How would you rotate the signing secret?

## 5. Why does Stripe signature verification require the raw body?

**30-second answer.** The signature covers the serialized request bytes.

**Two-minute explanation.** JSON parsers preserve values but may change spaces, ordering or encoding when the object is serialized again. The middleware preserves the incoming body for the SDK, and JSON fields are inspected only after verification succeeds.

**Example**

```ts
express.raw({ type: "application/json", limit: "1mb", inflate: false });
```

**Stripe scenario.** A signed fixture gains a trailing space in transit.

**Failure case.** Verifying reserialized JSON can fail for a legitimate delivery.

**Trade-off.** Raw middleware requires route-specific parsing and safe body limits.

**Common misconception.** Semantically equivalent JSON need not have the same signature.

**Follow-up.** Where should global JSON middleware run?

## 6. What is the difference between a Stripe API key and a webhook signing secret?

**30-second answer.** The API key authorizes outbound Stripe calls. The webhook signing secret authenticates inbound events.

**Two-minute explanation.** They have separate lifecycles. The test API key is restricted to creating and reading sandbox resources. A CLI signing secret authenticates that forwarding listener, and a Workbench destination has its own signing secret.

**Example**

```ts
const stripe = createStripe(config.STRIPE_SECRET_KEY);
```

**Stripe scenario.** A CLI listener produces a secret for local testing.

**Failure case.** Using the API key as a signing secret causes legitimate deliveries to fail.

**Trade-off.** Separate credentials reduce blast radius and support separate rotation.

**Common misconception.** The signing secret cannot create or retrieve a subscription.

**Follow-up.** Which secret changes when a forwarding destination changes?

## 7. Why might Stripe deliver the same event multiple times?

**30-second answer.** An unsuccessful or lost acknowledgement can cause redelivery.

**Two-minute explanation.** The database may commit before the response reaches Stripe. A retry with the same event ID must be accepted while preserving the original work and payload. Manual resends also reuse the event identity.

**Example**

```sql
ON CONFLICT (stripe_event_id) DO UPDATE SET deliveries = stripe_webhook_events.deliveries + 1
```

**Stripe scenario.** A process exits just after the inbox commit.

**Failure case.** Responding before persistence can lose the only accepted copy.

**Trade-off.** Tracking duplicates adds a row update for each repeat.

**Common misconception.** A new signature timestamp does not imply a new event ID.

**Follow-up.** What if two different event IDs describe the same invoice?

## 8. What does at-least-once delivery mean?

**30-second answer.** A notification may arrive repeatedly and the consumer must handle those repeats.

**Two-minute explanation.** Stripe retries failed deliveries within its documented window. Internally, an expired lease allows another attempt. Durable input and idempotent writes handle repetition, while reconciliation helps address delivery gaps.

**Example**

```sql
SELECT stripe_event_id, deliveries, attempts FROM stripe_webhook_events;
```

**Stripe scenario.** One Stripe delivery results in two worker attempts after a crash.

**Failure case.** Retries can still exhaust their budget.

**Trade-off.** Retries improve recovery and create duplicate execution opportunities.

**Common misconception.** At-least-once is not an indefinite delivery guarantee.

**Follow-up.** How does the application detect a missing event?

## 9. How do you implement webhook idempotency?

**30-second answer.** Use unique event identity and separate uniqueness for business effects.

**Two-minute explanation.** The inbox upsert handles simultaneous requests. A session row uses the Checkout ID, invoices use invoice ID, and invoice failures use invoice and attempt. Effects and event completion commit together.

**Example**

```sql
PRIMARY KEY (invoice_id, attempt)
```

**Stripe scenario.** Two failed-payment event IDs refer to the same invoice attempt.

**Failure case.** A select-then-insert without a constraint races under concurrency.

**Trade-off.** Dedupe scopes need to reflect business identity.

**Common misconception.** Event-ID dedupe is insufficient for every side effect.

**Follow-up.** How would you make an external notification idempotent?

## 10. Why are database unique constraints important?

**30-second answer.** They enforce identity atomically across processes.

**Two-minute explanation.** Express replicas and workers can hit PostgreSQL concurrently. A unique index gives all contenders one arbitration point. An upsert specifies precisely which existing fields can change.

**Example**

```sql
stripe_event_id text NOT NULL UNIQUE
```

**Stripe scenario.** Twenty simultaneous webhook requests target one event ID.

**Failure case.** An in-memory set is isolated per process and lost on restart.

**Trade-off.** A hot unique key may serialize many repeated writes.

**Common misconception.** Transaction isolation by itself cannot express business uniqueness.

**Follow-up.** What key would change for Stripe Connect?

## 11. Why should webhook handlers acknowledge quickly?

**30-second answer.** Acknowledging after a short durable write reduces timeouts and Stripe retries.

**Two-minute explanation.** The receiver verifies the signature and persists the snapshot. Stripe API calls, subscription mapping and retries run in the separate worker. This keeps request handling independent of downstream latency.

**Example**

```ts
res.sendStatus(204);
```

**Stripe scenario.** An invoice lands while Stripe retrievals are rate limited.

**Failure case.** A slow or unavailable database prevents durable acknowledgement.

**Trade-off.** Fast responses shift correctness work to the async queue.

**Common misconception.** Quick acknowledgement still depends on a successful database write.

**Follow-up.** What metrics show queue pressure behind fast ingestion?

## 12. Why persist webhook events before responding?

**30-second answer.** Once Stripe sees success, the application owns processing and recovery.

**Two-minute explanation.** A committed inbox entry can be found after a restart. If persistence fails, the service returns 503. If the response is lost after the commit, the next delivery increments the same row.

**Example**

```sql
INSERT INTO stripe_webhook_events (stripe_event_id, event_type, payload, livemode, stripe_created_at) VALUES ($1,$2,$3,false,$4);
```

**Stripe scenario.** The ingress process is restarted after accepting a trial event.

**Failure case.** Acknowledging an in-memory job can lose it permanently.

**Trade-off.** A synchronous database write adds acknowledgement latency.

**Common misconception.** Persisting the event does not require synchronizing the subscription inline.

**Follow-up.** How would failover change the durability assumptions?

## 13. How do you handle out-of-order Stripe events?

**30-second answer.** Reconcile current Stripe state and serialize reads and commits per resource.

**Two-minute explanation.** The signed event supplies routing IDs and selected historical facts. The worker retrieves the subscription under a session advisory lock, then commits under the same lock. No event timestamp is treated as a monotonic state version.

**Example**

```ts
await serializeResource(client, id, () => fetchSubscription(stripe, id));
```

**Stripe scenario.** An old subscription update arrives after a newer price change.

**Failure case.** A read can become stale if Stripe changes independently before the commit.

**Trade-off.** Serialization reduces parallelism per hot resource.

**Common misconception.** Receipt time cannot establish authoritative billing order.

**Follow-up.** What ordering problem remains with paginated API reads?

## 14. Why should Stripe remain the billing source of truth?

**30-second answer.** Stripe owns payment collection and subscription transitions.

**Two-minute explanation.** The database keeps a projection for low-latency application reads. Stripe owns billing amounts and status, and the app adds its distinct entitlement policy. Any local drift is repaired by authoritative reads.

**Example**

```ts
const current = await stripe.subscriptions.retrieve(id);
```

**Stripe scenario.** Stripe moves a subscription to unpaid after collection retries.

**Failure case.** A Stripe outage can leave the local projection temporarily stale.

**Trade-off.** Local projections improve availability at the cost of short-lived drift.

**Common misconception.** An application entitlement decision is not a Stripe billing status.

**Follow-up.** When would stale local access be unacceptable?

## 15. How would you synchronize subscription state?

**30-second answer.** Read current status and all items, then commit a consistent projection.

**Two-minute explanation.** The service maps expanded or string customer references, copies cancellation and trial fields and replaces item rows atomically. It uses each item’s billing periods and follows pagination when necessary.

**Example**

```ts
for await (const item of stripe.subscriptionItems.list({
  subscription: id,
  limit: 100,
})) {
  /* validate */
}
```

**Stripe scenario.** A yearly upgrade changes the subscription’s price ID.

**Failure case.** Partial item retrieval could accidentally remove valid local items.

**Trade-off.** Replacing rows simplifies consistency but increases database writes.

**Common misconception.** The current API does not expose top-level subscription period fields.

**Follow-up.** How would you optimize a projection with many items?

## 16. How do you distinguish Checkout completion from successful payment?

**30-second answer.** Checkout completion is a session event. Payment state and subscription state need independent checks.

**Two-minute explanation.** Stripe supports delayed payment methods and trials. The service stores session payment status and separately retrieves the subscription. Invoice events update invoice state. Entitlement decisions use the subscription policy.

**Example**

```ts
const subId = refId(session.subscription, "sub");
```

**Stripe scenario.** A completed session reports unpaid while a payment clears.

**Failure case.** Granting access on completion alone can admit incomplete subscriptions.

**Trade-off.** Checking more resources uses API calls but gives a precise view.

**Common misconception.** A hosted success page does not establish settled payment.

**Follow-up.** Which async Checkout events are relevant?

## 17. What are Stripe subscription statuses?

**30-second answer.** The app supports incomplete, incomplete_expired, trialing, active, past_due, canceled, unpaid and paused.

**Two-minute explanation.** The projection stores Stripe’s exact status values. Access applies application policy separately and uses effective cancellation and trial timestamps where relevant. Pausing collection can differ from the paused status.

**Example**

```sql
SELECT status, cancel_at_period_end FROM subscriptions;
```

**Stripe scenario.** A failed first invoice can leave a subscription incomplete.

**Failure case.** A new Stripe status requires schema and mapping review.

**Trade-off.** Exact enums catch drift and create an upgrade obligation.

**Common misconception.** A local boolean such as access allowed is a policy output.

**Follow-up.** How does Stripe paused differ from pause_collection?

## 18. How do free trials work?

**30-second answer.** Checkout can request a trial and Stripe owns the trial’s lifecycle.

**Two-minute explanation.** A trial projection records start and end, and the policy may permit access before the end. A trial warning is tracked historically. At expiration, Stripe may collect or take another action according to the subscription settings.

**Example**

```ts
subscription_data: {
  trial_period_days: 7;
}
```

**Stripe scenario.** Stripe emits a trial warning before a seven-day trial ends.

**Failure case.** Missing payment details can change the outcome at expiration.

**Trade-off.** Trials improve onboarding but require explicit conversion and access handling.

**Common misconception.** A trial warning does not terminate a subscription.

**Follow-up.** How would you test a missing-payment-method trial?

## 19. How would you restrict access after subscription expiration?

**30-second answer.** Evaluate status and timestamps in one centralized policy.

**Two-minute explanation.** The application denies terminal and incomplete states. A scheduled cancellation takes effect at the configured boundary. Trial access requires an unexpired trial, and past-due grace is bounded from first local observation.

**Example**

```ts
evaluateSubscriptionAccess(subscription, config, new Date());
```

**Stripe scenario.** A trial has passed its end and the update is delayed.

**Failure case.** The local clock can disagree with Stripe’s simulated test clock.

**Trade-off.** Wall-clock checks limit overgranting when a known end passes.

**Common misconception.** An active row alone may not grant access after its recorded cancel time.

**Follow-up.** What would you do if local data is too old?

## 20. How do you handle subscription cancellation?

**30-second answer.** Separate scheduling a future cancellation from effective termination.

**Two-minute explanation.** Stripe may keep an active subscription until the scheduled end. Project cancel_at, cancel_at_period_end and ended_at, then deny once the policy boundary is reached. Treat a missing Stripe resource as an error rather than inventing state.

**Example**

```sql
SELECT cancel_at, cancel_at_period_end, canceled_at, ended_at FROM subscriptions;
```

**Stripe scenario.** A tester cancels immediately or at the end of a month.

**Failure case.** Using canceled_at alone can revoke access when cancellation is merely requested.

**Trade-off.** A local time check guards against delayed final delivery.

**Common misconception.** The request time can differ from the date access ends.

**Follow-up.** What changes when a customer reverses a scheduled cancellation?

## 21. How does invoice payment success affect subscription access?

**30-second answer.** It is a trigger to refresh billing state. The resulting subscription drives access.

**Two-minute explanation.** An invoice can be standalone or cover a subscription. Store its current status and paid minor units, then reconcile the linked subscription when present. Successful invoice payment can be unrelated to another product’s entitlement.

**Example**

```ts
const parent = invoice.parent?.subscription_details?.subscription;
```

**Stripe scenario.** A renewal invoice becomes paid while a later subscription cancellation is already effective.

**Failure case.** Granting access from the paid event alone ignores cancellation.

**Trade-off.** Current state reads increase API use and improve correctness.

**Common misconception.** A paid invoice does not mean all products should be enabled forever.

**Follow-up.** How would multiple product items influence an entitlement model?

## 22. How do you handle failed invoices?

**30-second answer.** Record an idempotent failure attempt, then refresh invoice and subscription state.

**Two-minute explanation.** Event data records which attempt failed. A current Stripe read supplies invoice status and monetary totals. A late failure adds history without reverting a paid invoice, and grace decisions use the subscription status.

**Example**

```sql
INSERT INTO invoice_payment_failures VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING;
```

**Stripe scenario.** An invoice pays on its second attempt before the first failure event arrives.

**Failure case.** Attempt metadata may be absent in an incompatible snapshot.

**Trade-off.** Keeping history and current state needs separate rows.

**Common misconception.** A failed attempt does not always mean the subscription is already unpaid.

**Follow-up.** How do you prevent duplicate failure notifications?

## 23. What is exponential backoff?

**30-second answer.** Retry delays grow with attempt number and stop growing at a cap.

**Two-minute explanation.** The worker calculates a bounded delay from the number of attempts and stores the next due time in PostgreSQL. This spreads retry work across outages and keeps idle worker threads available.

**Example**

```ts
const cap = Math.min(30_000, 500 * 2 ** (attempt - 1));
```

**Stripe scenario.** A temporary Stripe API error triggers a delayed second attempt.

**Failure case.** Delaying permanent failures wastes time and resources.

**Trade-off.** Longer backoff protects dependencies but slows recovery.

**Common misconception.** Stripe delivery retries and application attempt retries are separate.

**Follow-up.** How should you respond to rate-limit headers?

## 24. Why use jitter?

**30-second answer.** It prevents many retries from arriving simultaneously after a shared failure.

**Two-minute explanation.** The retry policy randomizes between half of the capped delay and the cap. Tests inject a deterministic random function. Due times persist, so workers restart without resetting all retries to the same instant.

**Example**

```ts
retryDelay(attempt, Math.random);
```

**Stripe scenario.** A Stripe outage temporarily affects hundreds of invoice events.

**Failure case.** Without jitter, retries can reproduce the same traffic spike.

**Trade-off.** Wider jitter spreads load but makes timing less predictable.

**Common misconception.** Jitter does not increase the maximum attempt budget.

**Follow-up.** How would you test jitter without flaky timing assertions?

## 25. What is a dead-letter queue?

**30-second answer.** It retains failed work after exhaustion or a permanent error for inspection and recovery.

**Two-minute explanation.** Here the inbox row changes to dead_letter and stores a safe failure code, while attempts retain their outcomes. An authorized operator can replay an eligible transient failure, creating a new attempt generation.

**Example**

```sql
SELECT stripe_event_id, failure_code FROM stripe_webhook_events WHERE status = 'dead_letter';
```

**Stripe scenario.** A persistent Stripe rate limit exhausts the attempt budget.

**Failure case.** Replaying while the dependency is still down can exhaust the budget again.

**Trade-off.** Retention aids diagnosis but increases storage and privacy obligations.

**Common misconception.** Permanent schema failures are not eligible for the regular replay path.

**Follow-up.** What should an operator check before retrying?

## 26. How does PostgreSQL FOR UPDATE SKIP LOCKED work?

**30-second answer.** It locks available candidate rows and skips rows held by other transactions.

**Two-minute explanation.** Claimers select due inbox rows ordered by due time and ID, skip rows currently locked by another transaction, then update their claim tokens and attempts in short transactions. The lock is released at commit.

**Example**

```sql
SELECT id FROM stripe_webhook_events WHERE status = 'pending' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED;
```

**Stripe scenario.** Two workers try to claim pending invoice events.

**Failure case.** A long claim transaction can temporarily hide rows from others.

**Trade-off.** Skipping improves throughput but cannot guarantee global FIFO processing.

**Common misconception.** A short row lock and a persisted worker lease serve different purposes.

**Follow-up.** How would you index the claim query?

## 27. How do multiple workers coordinate?

**30-second answer.** They use PostgreSQL for claims and per-resource serialization for authoritative writes.

**Two-minute explanation.** The claim state identifies a worker, token and expiry. Multiple replicas can take different rows. When events refer to a shared Stripe resource, session advisory locks serialize retrieval and completion across replicas.

**Example**

```sql
SELECT pg_advisory_lock(hashtextextended($1, 40833211::bigint));
```

**Stripe scenario.** Invoice and subscription events concurrently affect the same subscription.

**Failure case.** Hot resources can cause contention or lock timeouts.

**Trade-off.** Resource ordering trades same-resource concurrency for consistency.

**Common misconception.** SKIP LOCKED does not order work for different events sharing a resource.

**Follow-up.** How do you avoid cyclic resource acquisition?

## 28. What happens when a worker crashes?

**30-second answer.** A committed claim becomes recoverable once its lease expires.

**Two-minute explanation.** The next worker closes the expired attempt and either retries or dead-letters it. Partial writes inside an uncommitted transaction roll back. A successful transaction records both projection and event completion.

**Example**

```sql
SELECT id FROM stripe_webhook_events WHERE lease_until <= clock_timestamp();
```

**Stripe scenario.** A worker exits during a Stripe retrieval.

**Failure case.** A broken database session can delay release of an advisory lock.

**Trade-off.** Long leases reduce false expiration but slow crash recovery.

**Common misconception.** Lease expiry does not stop the original computation immediately.

**Follow-up.** What happens if a process dies right after COMMIT?

## 29. What is a worker lease?

**30-second answer.** It is time-limited ownership of a durable queue claim.

**Two-minute explanation.** A claim token identifies a specific lease. The completion transaction verifies the token and PostgreSQL time before applying effects. After a different worker acquires a newer lease, the old token no longer satisfies the fence.

**Example**

```sql
WHERE id = $1 AND claim_token = $2 AND lease_until > clock_timestamp()
```

**Stripe scenario.** A slow Stripe read outlasts the configured lease.

**Failure case.** An expired worker can continue running until its call returns.

**Trade-off.** Short leases recover faster and may duplicate valid work.

**Common misconception.** The lease is not a distributed guarantee of exactly-once execution.

**Follow-up.** Where is the database clock used?

## 30. Why are database transactions important?

**30-second answer.** They ensure related database updates succeed or fail as a unit.

**Two-minute explanation.** Subscription rows, item replacement, invoice effects and event completion are one transaction per event. A failure after an early write rolls back the group. Stripe calls happen outside the transaction under session locks.

**Example**

```ts
await transaction(client, () => storeSubscription(client, snapshot));
```

**Stripe scenario.** An invalid invoice attempt is detected after projection writes begin.

**Failure case.** Without rollback, an event can appear partially applied.

**Trade-off.** Short transactions reduce time holding row locks and old snapshots.

**Common misconception.** A transaction cannot roll back an external Stripe API call.

**Follow-up.** How would an outbox fit here?

## 31. Can exactly-once webhook execution be guaranteed?

**30-second answer.** Worker execution can repeat. The service targets idempotent observable database effects.

**Two-minute explanation.** A crash can occur at an ambiguous point around a commit or during remote reads. The design adds unique keys, atomically commits completion, and fences ownership. A future external producer would need its own idempotency or an outbox.

**Example**

```sql
SELECT stripe_event_id, attempts, status FROM stripe_webhook_events;
```

**Stripe scenario.** A prior worker crashes and a second worker repeats the read.

**Failure case.** An external email API might accept a send before the worker loses its response.

**Trade-off.** Stronger effect guarantees require cooperation from each external system.

**Common misconception.** A single projection row does not prove every handler ran once.

**Follow-up.** How would you design a deduplicated email delivery?

## 32. How would you reconcile missing Stripe events?

**30-second answer.** Use a known subscription ID to fetch current Stripe state and update its projection.

**Two-minute explanation.** The operator path shares the worker’s subscription lock. A scheduled version could walk stale local IDs using bounded pages and respect Stripe rate limits. Unknown local IDs require discovery through a Stripe inventory or historical events.

**Example**

```ts
await reconcileSubscription(client, stripe, id);
```

**Stripe scenario.** A destination misconfiguration drops subscription updates.

**Failure case.** Reconciling known IDs cannot discover subscriptions absent locally.

**Trade-off.** More frequent sweeps improve freshness and increase API cost.

**Common misconception.** A subscription refresh does not synthesize invoice failure history.

**Follow-up.** How would you reconcile a whole account after a lengthy outage?

## 33. How do Stripe test clocks help?

**30-second answer.** They let a sandbox advance billing time without waiting actual months.

**Two-minute explanation.** Attach an eligible customer and subscription to a simulation and advance in permitted increments. Wait for Stripe to finish, then inspect renewal and trial events. Stripe’s simulated time differs from the app’s wall clock.

**Example**

```ts
const clock = await stripe.testHelpers.testClocks.retrieve(clockId);
```

**Stripe scenario.** Advance a monthly subscription past renewal.

**Failure case.** Checkout flow or payment method compatibility can limit the setup.

**Trade-off.** Simulations test Stripe lifecycle more faithfully than local mocks and need a live sandbox connection.

**Common misconception.** A clock does not advance the backend system time.

**Follow-up.** How would you verify that a failed renewal actually happened?

## 34. When would you replace PostgreSQL workers with a message broker?

**30-second answer.** When measured throughput, fan-out or isolation needs outweigh the extra operational cost.

**Two-minute explanation.** The existing queue shares transaction boundaries with the inbox and projections. A broker can scale consumers and durable fan-out separately, but a transactional handoff is needed to bridge PostgreSQL persistence and publication safely.

**Example**

```sql
SELECT count(*) FROM stripe_webhook_events WHERE status IN ('pending', 'retry');
```

**Stripe scenario.** Queue traffic begins to affect billing reads consistently.

**Failure case.** A broker alone does not preserve database business idempotency.

**Trade-off.** A separate broker adds operations and failure modes while offering independent capacity.

**Common misconception.** Adding a broker does not remove the need for resource serialization.

**Follow-up.** What measurements would justify the migration?

## 35. How would you design reliable Stripe subscription processing for a multi-tenant SaaS?

**30-second answer.** Scope ingestion, retrieval, keys, access and recovery by the authenticated Stripe account or context.

**Two-minute explanation.** Verify each destination's authentication configuration, route Stripe requests with the correct account context and make IDs tenant-scoped in database constraints and resource locks. Authorize operator and customer reads against tenant identity and consider tenant quotas.

**Example**

```sql
UNIQUE (stripe_account_id, stripe_event_id)
```

**Stripe scenario.** Two connected accounts generate billing updates independently.

**Failure case.** Processing an event in the wrong context can update another tenant’s projection.

**Trade-off.** Tenant isolation adds operational complexity and enables quotas and safe delegation.

**Common misconception.** A public Stripe resource ID is not authorization.

**Follow-up.** How would you handle account disconnects and per-tenant replay?
