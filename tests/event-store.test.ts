import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openEventStore } from "../server/event-store.ts";
import { createHttpReceiver } from "../server/http.ts";
import { batchMediaType } from "../src/batch.ts";
import type { Envelope } from "../src/records.ts";
import { compileProfile } from "../tools/profile.ts";

const { profile, sha256 } = compileProfile(
	await readFile(new URL("../examples/shop.toml", import.meta.url), "utf8"),
	"toml",
);

function record(): Envelope {
	return {
		event_id: crypto.randomUUID(),
		profile_hash: sha256,
		kind: "event",
		payload: {
			application: profile.application,
			action_name: "add_cart",
			timestamp: new Date().toISOString(),
			session_id: crypto.randomUUID(),
		},
	};
}

test("rejects an incompatible events table without modifying the database", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-events-"));
	t.after(() => rm(directory, { recursive: true }));
	const path = join(directory, "report.sqlite");
	const report = new DatabaseSync(path);
	try {
		report.exec(`
			CREATE TABLE events AS
			SELECT 'test' AS tenant, 'shop' AS application, 'one' AS event_id,
				'{}' AS envelope, 0 AS received_at, NULL AS forwarded_at;
			CREATE INDEX pending_events ON events (received_at);
		`);
	} finally {
		report.close();
	}
	const original = await readFile(path);

	assert.throws(
		() => openEventStore(path, profile),
		/unexpected outbox schema/,
	);
	assert.deepEqual(await readFile(path), original);
});

test("keeps acknowledgements idempotent across restarts and isolates tenants", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-events-"));
	t.after(() => rm(directory, { recursive: true }));

	const path = join(directory, "intake.sqlite");
	const first = record();
	const original = openEventStore(path, profile);
	try {
		assert.equal(await original.accept(first), undefined);
	} finally {
		original.close();
	}

	const reopened = openEventStore(path, profile);
	const other = openEventStore(path, { ...profile, tenant: "other" });
	try {
		const reversed = Object.fromEntries(
			Object.entries(first).reverse(),
		) as Envelope;
		assert.equal(await reopened.accept(reversed), undefined);
		await assert.rejects(
			reopened.accept({ ...first, metadata: { different: true } }),
			/different payload/,
		);
		assert.deepEqual(reopened.pending(5), [first]);
		assert.deepEqual(other.pending(5), []);
		assert.equal(await other.accept(first), undefined);

		reopened.markForwarded([first.event_id]);
		assert.deepEqual(reopened.pending(5), []);
		assert.deepEqual(other.pending(5), [first]);
		assert.equal(await reopened.accept(first), undefined);
		assert.deepEqual(reopened.pending(5), []);
	} finally {
		other.close();
		reopened.close();
	}
});

test("returns 204 after storing duplicates and 409 for conflicting data", async (t) => {
	const store = openEventStore(":memory:", profile);
	const server = createServer();
	t.after(() => {
		server.close();
		store.close();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const origin = `http://127.0.0.1:${address.port}`;
	server.on(
		"request",
		createHttpReceiver(profile, sha256, store.accept, {
			loopbackOrigin: origin,
			acceptBatch: store.acceptBatch,
		}),
	);

	const event = record();
	const post = (body: Envelope) =>
		fetch(origin, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	assert.equal((await post(event)).status, 204);
	assert.equal((await post(event)).status, 204);
	assert.equal(
		(
			await post({
				...event,
				payload: { ...event.payload, session_id: crypto.randomUUID() },
			})
		).status,
		409,
	);
	const fresh = record();
	const conflict = {
		...event,
		payload: { ...event.payload, session_id: crypto.randomUUID() },
	};
	const invalid = { ...record(), profile_hash: "invalid" };
	const batch = await fetch(origin, {
		method: "POST",
		headers: { "content-type": batchMediaType },
		body: JSON.stringify([conflict, invalid, fresh]),
	});
	assert.equal(batch.status, 200);
	assert.deepEqual(await batch.json(), [
		{ event_id: conflict.event_id, status: "rejected" },
		{ event_id: invalid.event_id, status: "rejected" },
		{ event_id: fresh.event_id, status: "accepted" },
	]);

	assert.deepEqual(store.pending(5), [event, fresh]);
});

test("rolls back the whole SQLite batch and accepts the unchanged replay", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-events-"));
	t.after(() => rm(directory, { recursive: true }));
	const path = join(directory, "intake.sqlite");
	const store = openEventStore(path, profile);
	const fault = new DatabaseSync(path);
	try {
		const first = record();
		const second = record();
		fault.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON events
			WHEN NEW.event_id = '${second.event_id}'
			BEGIN SELECT RAISE(ABORT, 'test write unavailable'); END;`);
		await assert.rejects(
			store.acceptBatch([first, second]),
			/test write unavailable/,
		);
		assert.deepEqual(store.pending(5), []);

		fault.exec("DROP TRIGGER fail_write");
		assert.deepEqual(await store.acceptBatch([first, second]), [
			{ event_id: first.event_id, status: "accepted" },
			{ event_id: second.event_id, status: "accepted" },
		]);
		assert.deepEqual(store.pending(5), [first, second]);
	} finally {
		fault.close();
		store.close();
	}
});
