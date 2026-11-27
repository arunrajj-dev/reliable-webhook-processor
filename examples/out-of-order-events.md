# Out-of-order events

Prepare the dedicated integration database and run:

```sh
npm run test:integration -- -t "serializes retrieval and writes"
```

The fixture sends a newer event, blocks its Stripe snapshot read, then submits an older payload for the same subscription. Two workers claim both rows. The second waits for the resource lock. After the first commits `past_due`, the second reads `active` from the current Stripe mock and commits that state. This test exercised PostgreSQL lock and commit behavior with mocked Stripe retrievals.
