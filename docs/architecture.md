# Architecture and operations

The HTTP process verifies and stores events. A separate worker claims them, fetches current Stripe objects and commits local effects. Both use the same PostgreSQL database. Stripe owns billing state and the local rows serve application reads.

| Table                      | Identity or purpose                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `schema_migrations`        | Applied SQL filenames                                                               |
| `stripe_webhook_events`    | Unique Stripe event ID, exact verified JSON, delivery count, next attempt and lease |
| `webhook_attempts`         | Event, replay generation and attempt number                                         |
| `webhook_replays`          | Event and replay generation, actor and prior failure                                |
| `subscriptions`            | Stripe subscription ID, local billing and access inputs                             |
| `subscription_items`       | Stripe item ID, price, quantity and item-level billing period                       |
| `checkout_sessions`        | Stripe session ID and correlation fields                                            |
| `invoices`                 | Stripe invoice ID and current monetary/status fields                                |
| `invoice_payment_failures` | Invoice ID and Stripe attempt count                                                 |
| `trial_warnings`           | Subscription ID and Stripe trial end                                                |

Migration 001 creates the tables and constraints. Migration 002 indexes due work, expired leases and projection joins. Migrations are transactional and serialized by an advisory transaction lock.

## Delivery and ordering

A single upsert increments the delivery counter on conflict without changing the payload, claim or work state. In Connect, use a composite account/context and event identity, scope projection keys and advisory locks by account, validate each account’s scope and pass the account context through every Stripe API request.

Stripe API calls happen outside transactions. For a resource, PostgreSQL session advisory locks cover retrieval and the subsequent database commit. Invoice and Checkout work first takes its own lock, then the associated subscription lock. Subscription-only work and manual reconciliation take only the subscription lock. This acquisition order avoids cycles. Every entry point with write access must use the same strategy. A worker can wait up to the PostgreSQL statement timeout for a busy lock before backing off. A hash collision serializes unrelated resources.

This strategy orders local retrievals and commits. It cannot prevent Stripe changing state after a read or guarantee a consistent snapshot across paginated Stripe responses. Later events or reconciliation close that gap. When `items.has_more` is true, fetch the full list before replacing local items.

## Recovery and reconciliation

Each claim increments attempts, including crashes. Audit history tracks the outcome. Lease recovery records expired work and either requeues immediately or dead-letters the final attempt. A database error while writing retry state leaves the old lease recoverable. If the worker loses a lease before its final write, its transaction rolls back or never starts. The fence is evaluated in PostgreSQL using its clock. External reads can repeat.

For a transient dead letter, inspect `GET /api/webhook-events/:id`, restore the dependency, then call `POST /api/dev/events/:id/retry` with authorization. Permanent data and API version failures require diagnosis and a corrected source event or targeted reconciliation. Inspecting events never returns verified raw payloads.

Use `npm run reconcile -- --subscription="$SUBSCRIPTION_ID"` to refresh a known subscription and repair missed subscription events. A missing Stripe resource is surfaced as an error and the existing projection is preserved for investigation. Invoice and Checkout effects recover through their own event replay. A deployed sweep could page through local Stripe IDs ordered by `synced_at`, rate limit requests and reuse the same locking path. Detecting unknown local IDs requires a separate Stripe-side inventory or historical event source.

Queue metrics aggregate durable inbox and attempt data. Signature failures and manual reconciliation counters are process-local. Use structured HTTP and worker logs to correlate event IDs, subscriptions, attempt codes, worker IDs and processing durations. Alert on oldest pending age, dead letters, sustained API failures, expired leases and database readiness. Limit inbox access and define payload retention before deploying.
