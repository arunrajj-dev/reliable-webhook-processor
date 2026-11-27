# Verification and practice record

The automated suite exercises Stripe SDK signature verification and PostgreSQL behavior with mocked Stripe reads. The observed checks include a 20-request burst, a lock contention race, a transactional rollback, abandoned-lease recovery, retry exhaustion and manual replay.

The sandbox steps remain open until a real test key and matching Stripe CLI or webhook destination are available. Use the eight practical demos to record actual event IDs, test-clock transitions and observed subscription and invoice rows after running them. Keep customer details and credentials outside this repository.

Before an interview, reproduce the duplicate-delivery and worker-crash scenarios locally, then explain what would happen if the commit succeeded just before the response or worker process was lost.
