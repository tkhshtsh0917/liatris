# Durable event delivery

[日本語](ja/delivery.md)

## Browser and intake

Pass a `createQueuedDelivery` instance as the collector's `queue`. Give it the profile, its hash, and a `sendBatch` created with `createHttpBatchDelivery(endpoint)`. Grant consent through the collector before capture. A `queued` status means IndexedDB committed the envelope. Direct mode returns `sent` when its configured delivery resolves.

The queue holds up to 512 records per origin, tenant and application. It reserves the last 64 places for records other than `result_impression` and `impression`, and prioritizes those records among items ready to send. At the applicable limit, it rejects new records. Entries expire after 24 hours and are removed when the queue is active. Transient failures retry with the same content and event ID and honor bounded `Retry-After` delays. Tokens are obtained per request and stay outside the queue. Retry resumes on consent, reconnect or a visibility change.

The current integration example sets `parallelBatches: 2` to send two disjoint batches at a time per queue. The receiver can acknowledge the two requests in either order. Custom senders use one batch at a time by default. A saved click can start a new send immediately when the queue is idle.

Concurrent captures share IndexedDB write transactions of up to 32 events. Each event reports `queued` after the transaction commits. Concurrent activity is evaluated in capture order, then only the final session state is written. The consent generation is checked before the write.

Tabs share a consent generation, session and queue in IndexedDB. Withdrawal reads the current generation and notifies open tabs before saving a new generation without a session and marking queued data for deletion. If the read fails, the withdrawing tab uses its known active generation to notify peers when available. A notice stops active delivery for its generation. A new notice for the scope also interrupts consent initialization, even before the tab has read the generation. Subscribed tabs retain notices while collection is disabled, including after a failed initialization. If a notified tab grants consent again while IndexedDB still holds the withdrawn generation, it clears the old queue and starts a new generation before resuming delivery.

After the withdrawal marker is saved, a second transaction deletes the queued events and clears the marker. If deletion fails, the marker survives reload. A new grant must finish deletion before it can start delivery. An active tab targets its own grant when withdrawing. Consent generations are ordered within the same storage history, so an old withdrawal or notification can neither revoke nor interrupt a newer grant the tab has already verified. Late callbacks recheck the generation before updating storage. The host can save the failed withdrawal's retry object and retry it after reload without changing a newer generation. The retry can also finish a pending deletion that another tab recorded for the same withdrawn generation. A request that already reached the collector service may have been accepted. Removal of received data is a server-side operation. [Integration guide](integration.md)

`queue.close()` stops delivery, cancels any grant in progress, and waits for withdrawals and retries already started on the queue before releasing its resources. Await the withdrawal or retry call for its result, including any recoverable error. Create a new queue and collector to collect again after closing a queue. If the browser deletes or replaces the IndexedDB connection, the existing collector stops capture and waits for an explicit consent update.

The storage upgrade preserves existing sessions and queued events. Once upgraded, the browser requires an SDK that understands the pending deletion marker to open the queue.

A batch is a JSON array sent as `application/vnd.liatris.batch+json`. Each request is limited to 32 records and 128 KiB, and each record to 32 KiB. A valid batch request receives HTTP 200 with exactly one receipt per submitted `event_id`. An invalid batch structure, such as duplicate event IDs, receives HTTP 400.

| Status | Queue behavior |
| --- | --- |
| `accepted` | Remove the record after the receiver confirms it was committed. |
| `rejected` | Remove the record after a permanent failure. |
| `retry` | Retain the record for retry after a transient failure. |

Missing, duplicate or unusable receipts cause the whole batch to be retried. The reference intake commits valid events in a batch in one SQLite transaction before acknowledging them. It rejects content conflicts by event ID. If a storage error rolls back the write, every record in that transaction can be retried. A replay of identical content within the tenant and application still leaves one stored event. Reusing its event ID with different content is a permanent failure. Single-record `application/json` remains supported with HTTP 204 for acceptance and HTTP 409 for conflicting content. Establish retention and deletion policies and protect the database file before storing production data.

## Streaming destination contract

Choose a low-latency streaming service for the deployment and connect it through a server-side adapter. Read committed events from the outbox, preserve the UBI envelope and `event_id`, and mark each event as forwarded only after the destination confirms acceptance. Keep unacknowledged records available for retry, including records that fail individually in a batch. Apply the destination's limits and error handling in the adapter. The browser and intake API use the same acknowledgement contract for every destination.

A process can stop after the destination accepts a record and before the outbox records that acceptance. Consumers can use `event_id` to deduplicate deliveries in their collection scope.

## Reference adapter for Amazon Kinesis Data Streams

Run one forwarding worker per SQLite outbox and stream. Provide `LIATRIS_KINESIS_STREAM`, `AWS_REGION` and a server-side AWS credential provider. Set `LIATRIS_DB` to the receiver's existing SQLite outbox. Start intake first so it creates the outbox schema. Set `LIATRIS_PROFILE` to the receiver's TOML profile if its tenant or application differs from the sample profile. It uses HTTP/1.1 when a plain HTTP Kinesis endpoint override is configured for local tests. The worker checks an empty outbox every 250 ms and applies exponential backoff after a forwarding error.

On startup, the worker checks for the receiver’s SQLite table and composite primary key using a read-only connection before upgrading the outbox schema. If an older receiver stored an unsent event with `metadata` inside its UBI `payload`, the worker sets `quarantined_at` and skips that event. It logs the count after committing quarantine, before sending the remaining records to Kinesis. The original envelope stays in SQLite for review under the deployment's retention policy. Valid events from earlier profiles remain eligible for forwarding. Replace any older forwarding worker before resuming delivery.

```sh
LIATRIS_DB=path/to/events.sqlite LIATRIS_PROFILE=path/to/profile.toml mise exec -- npm run forward:kinesis
mise exec -- npm run test:kinesis
```

The Compose test submits a single event and a batch through the reference HTTP receiver, repeats one ID across the two requests, and runs the worker against the explicit receiver database, and checks both envelopes after reading them from Moto. The unit test verifies partial batch responses. Scope the AWS role to writing the selected stream, and validate the production IAM policy and service limits against AWS. [Kinesis IAM documentation](https://docs.aws.amazon.com/streams/latest/dev/controlling-access.html)

The receiver checks the schema and composite primary key of an existing `events` table before changing the SQLite journal mode or migrating the table. When upgrading a v0.3.0 SQLite outbox, the receiver and forwarding worker replace the original Liatris `pending_events` index with `liatris_pending_events`. An application-defined index named `pending_events` is preserved.

## Verification

For browser delivery tests, install Chromium, Firefox and WebKit with `mise exec -- npx playwright install chromium firefox webkit` and run `mise exec -- npm run test:browser`. The suite checks lost acknowledgements, storage across reloads, revocation from another tab, priority under impression pressure, partial receipts and migration of the previous queue format, offline recovery, 429 backoff, quota recovery and delivery after a suspended page becomes visible. It also checks that after the page and SDK have loaded, the first event can be queued while offline and a session persisted by v0.2.0 can be reused.

## Performance under impression bursts

We compared v0.1.0 and v0.2.0 in three local runs on each of three browser engines. For 250 simultaneous impressions with a simulated 40 ms acknowledgement delay, the median of each run’s p95 fell from 97 ms to 19 ms for queue persistence and from 384 ms to 206 ms for receipt. Both versions recorded every impression. In the same scenario, the median time from click to receipt increased from 72 ms to 83 ms.

The local SQLite receiver with a test token verifier rose from about 16,600 to 43,600 events per second at eight concurrent HTTP requests with up to 32 events per request. [Run the local benchmarks](../benchmarks/README.md)
