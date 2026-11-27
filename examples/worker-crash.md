# Demo 08 — Worker crash and recovery

## Objective

Recover an expired claim and block stale writes.

## Setup and commands

Migrate the test database and export `TEST_DATABASE_URL`. Run:

```sh
npm run test:integration -- -t "recovers a crashed claim"
```

The test claims a verified inbox event without completing it, expires the lease in PostgreSQL, then lets a replacement worker process the event. Run the test individually before querying its database.

## Expected events and database changes

The fixture is `customer.subscription.updated`. Expect one processed inbox event, an expired first attempt and a successful second attempt.

## Verification SQL

Filter by the ID from your run if the database contains other demos.

```sql
SELECT stripe_event_id, status, attempts FROM stripe_webhook_events;
SELECT worker_id, attempt, outcome FROM webhook_attempts ORDER BY attempt;
```

## Observed results

Observed an expired attempt, a successful replacement attempt and rejection of the stale completion callback. The test simulated abandonment by leaving a claim unfinished.

## Failure scenarios

Repeated crashes at the final permitted attempt enter dead-letter handling. A blocked database connection may delay recovery until it closes.

## Interview explanation

Explain why a lease admits duplicate attempts and a fence blocks stale transactional effects.
