import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openEventStore } from "../server/event-store.ts";
import { forwardToKinesis } from "../server/kinesis.ts";
import type { Envelope } from "../src/records.ts";

test("marks accepted Kinesis records and retries just the failed records with their original IDs", async (t) => {
	const store = openEventStore(":memory:", {
		tenant: "test",
		application: "search",
	});
	t.after(() => store.close());
	const first: Envelope = {
		event_id: crypto.randomUUID(),
		profile_hash: "test",
		kind: "event",
		payload: { session_id: "session" },
	};
	const second: Envelope = { ...first, event_id: crypto.randomUUID() };
	await store.accept(first);
	await store.accept(second);

	await assert.rejects(
		forwardToKinesis(store, "ubi", async () => {
			throw new Error("batch unreachable");
		}),
		/unreachable/,
	);
	const partial = await forwardToKinesis(store, "ubi", async (input) => {
		assert.deepEqual(
			input.Records?.map((record) =>
				JSON.parse(Buffer.from(record.Data ?? []).toString()),
			),
			[first, second],
		);
		assert.deepEqual(
			input.Records?.map((record) => record.PartitionKey),
			["session", "session"],
		);
		return {
			$metadata: {},
			FailedRecordCount: 1,
			Records: [
				{ ShardId: "shard", SequenceNumber: "1" },
				{ ErrorCode: "ProvisionedThroughputExceededException" },
			],
		};
	});
	assert.deepEqual(partial, { sent: 1, failed: 1, quarantined: 0 });
	assert.deepEqual(store.pending(5), [second]);

	const retried = await forwardToKinesis(store, "ubi", async (input) => {
		assert.deepEqual(
			input.Records?.map((record) =>
				JSON.parse(Buffer.from(record.Data ?? []).toString()),
			),
			[second],
		);
		return {
			$metadata: {},
			FailedRecordCount: 0,
			Records: [{ ShardId: "shard", SequenceNumber: "2" }],
		};
	});
	assert.deepEqual(retried, { sent: 1, failed: 0, quarantined: 0 });
	assert.deepEqual(store.pending(5), []);
});

/** Creates a pre-quarantine outbox with records in their original storage format. */
function writeLegacyOutbox(path: string, records: Envelope[]) {
	const db = new DatabaseSync(path);
	try {
		db.exec(`
			CREATE TABLE events (
				tenant TEXT NOT NULL,
				application TEXT NOT NULL,
				event_id TEXT NOT NULL,
				envelope TEXT NOT NULL,
				received_at INTEGER NOT NULL,
				forwarded_at INTEGER,
				PRIMARY KEY (tenant, application, event_id)
			) STRICT;
			CREATE INDEX IF NOT EXISTS pending_events ON events (tenant, application, received_at)
				WHERE forwarded_at IS NULL;
		`);
		const insert = db.prepare(
			"INSERT INTO events VALUES ('test', 'search', ?, ?, ?, NULL)",
		);
		for (const [index, record] of records.entries())
			insert.run(record.event_id, JSON.stringify(record), index);
	} finally {
		db.close();
	}
}

test("migrating a legacy receiver preserves an application index with the old outbox index name", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-kinesis-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "shared.sqlite");
	const db = new DatabaseSync(path);
	try {
		db.exec(`
			CREATE TABLE jobs (job_id TEXT);
			CREATE UNIQUE INDEX pending_events ON jobs (job_id);
			INSERT INTO jobs VALUES ('demo');
		`);
		writeLegacyOutbox(path, []);

		const store = openEventStore(path, {
			tenant: "test",
			application: "search",
		});
		store.close();

		assert.throws(
			() => db.exec("INSERT INTO jobs VALUES ('demo')"),
			/UNIQUE constraint failed: jobs.job_id/,
		);
		const index = db.prepare(
			"SELECT tbl_name FROM sqlite_schema WHERE name = 'liatris_pending_events'",
		);
		assert.equal(index.get()?.tbl_name, "events");
	} finally {
		db.close();
	}
});

test("quarantines misplaced metadata from an older outbox and forwards valid records from that profile", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-kinesis-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "outbox.sqlite");
	const scope = { tenant: "test", application: "search" };
	const valid: Envelope = {
		event_id: crypto.randomUUID(),
		profile_hash: "a".repeat(64),
		kind: "event",
		payload: {
			application: scope.application,
			action_name: "search_submitted",
			timestamp: "2026-01-01T00:00:00.000Z",
			session_id: crypto.randomUUID(),
		},
	};
	const invalid: Envelope = {
		...valid,
		event_id: crypto.randomUUID(),
		payload: { ...valid.payload, metadata: { legacy_marker: true } },
	};
	writeLegacyOutbox(path, [invalid, valid]);

	const first = openEventStore(path, scope);
	try {
		const forwarded = await forwardToKinesis(first, "ubi", async (input) => {
			assert.deepEqual(
				input.Records?.map(({ Data }) =>
					JSON.parse(Buffer.from(Data ?? []).toString()),
				),
				[valid],
			);
			return {
				$metadata: {},
				Records: [{ ShardId: "shard", SequenceNumber: "1" }],
			};
		});
		assert.deepEqual(forwarded, { sent: 1, failed: 0, quarantined: 1 });
	} finally {
		first.close();
	}

	const reopened = openEventStore(path, scope);
	try {
		assert.deepEqual(reopened.pending(10), []);
	} finally {
		reopened.close();
	}

	const db = new DatabaseSync(path, { readOnly: true });
	t.after(() => db.close());
	assert.deepEqual(
		db
			.prepare(
				"SELECT name FROM sqlite_schema WHERE name IN ('pending_events', 'liatris_pending_events')",
			)
			.all()
			.map(({ name }) => name),
		["liatris_pending_events"],
	);
	const find = db.prepare(
		"SELECT envelope, forwarded_at, quarantined_at FROM events WHERE event_id = ?",
	);
	const quarantined = find.get(invalid.event_id);
	assert.equal(quarantined?.envelope, JSON.stringify(invalid));
	assert.equal(quarantined.forwarded_at, null);
	assert.equal(typeof quarantined.quarantined_at, "number");
	const forwarded = find.get(valid.event_id);
	assert.equal(typeof forwarded?.forwarded_at, "number");
	assert.equal(forwarded?.quarantined_at, null);
});
