import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	CreateStreamCommand,
	GetRecordsCommand,
	GetShardIteratorCommand,
	KinesisClient,
	ListShardsCommand,
	ListStreamsCommand,
} from "@aws-sdk/client-kinesis";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { openEventStore } from "../../server/event-store.ts";
import { createHttpReceiver } from "../../server/http.ts";
import { batchMediaType, readBatchReceipts } from "../../src/batch.ts";
import type { Envelope } from "../../src/records.ts";
import { compileProfile } from "../../tools/profile.ts";

if (process.env.AWS_ENDPOINT_URL_KINESIS !== "http://moto:5000") {
	throw new Error("the verification requires the Compose Moto endpoint");
}
const client = new KinesisClient({
	maxAttempts: 1,
	requestHandler: new NodeHttpHandler(),
});
const { profile, sha256 } = compileProfile(
	await readFile(new URL("../../examples/shop.toml", import.meta.url), "utf8"),
	"toml",
);
const database = "/tmp/intake.sqlite";
const store = openEventStore(database, profile);
const token = crypto.randomUUID();
const receiver = createHttpReceiver(profile, sha256, store.accept, {
	audience: "integration",
	acceptBatch: store.acceptBatch,
	async verifyBearer(credential) {
		if (credential === token)
			return {
				tenant: profile.tenant,
				application: profile.application,
				audience: "integration",
				permission: "liatris:write",
				expiresAtMs: Date.now() + 60_000,
			};
	},
});
const server = createServer(receiver);

/** Waits for the CLI to drain the receiver's configured outbox. */
async function runWorker(stream: string) {
	const entry = fileURLToPath(
		new URL("../../tools/forward-kinesis.ts", import.meta.url),
	);
	const worker = spawn(process.execPath, [entry], {
		env: {
			...process.env,
			LIATRIS_KINESIS_STREAM: stream,
			LIATRIS_DB: database,
		},
		stdio: "inherit",
	});
	try {
		for (let attempt = 0; store.pending(1).length > 0; attempt++) {
			assert.equal(
				worker.exitCode,
				null,
				"Kinesis worker exited before forwarding",
			);
			assert.ok(attempt < 100, "Kinesis worker did not drain the outbox");
			await sleep(100);
		}
	} finally {
		if (worker.exitCode === null && worker.signalCode === null) {
			const stopped = once(worker, "exit");
			worker.kill();
			await stopped;
		}
	}
}

try {
	for (let attempt = 0; ; attempt++) {
		try {
			await client.send(new ListStreamsCommand({}), {
				abortSignal: AbortSignal.timeout(1_000),
			});
			break;
		} catch (error) {
			if (attempt === 29) throw error;
			await sleep(500);
		}
	}
	const stream = `liatris-${crypto.randomUUID()}`;
	await client.send(
		new CreateStreamCommand({ StreamName: stream, ShardCount: 1 }),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const post = (value: Envelope | Envelope[]) =>
		fetch(`http://127.0.0.1:${address.port}/api/ubi`, {
			method: "POST",
			headers: {
				"content-type": Array.isArray(value)
					? batchMediaType
					: "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(value),
		});
	const record: Envelope = {
		event_id: crypto.randomUUID(),
		kind: "event",
		profile_hash: sha256,
		payload: {
			action_name: "add_cart",
			application: profile.application,
			timestamp: new Date().toISOString(),
			session_id: crypto.randomUUID(),
		},
	};
	const next: Envelope = { ...record, event_id: crypto.randomUUID() };
	assert.equal((await post(record)).status, 204);
	const events = [record, next];
	const receipt = await post(events);
	assert.equal(receipt.status, 200);
	assert.deepEqual(
		readBatchReceipts(await receipt.json(), events),
		events.map(({ event_id }) => ({ event_id, status: "accepted" })),
	);
	await runWorker(stream);

	const { Shards } = await client.send(
		new ListShardsCommand({ StreamName: stream }),
	);
	assert.ok(Shards?.[0]?.ShardId);
	const { ShardIterator } = await client.send(
		new GetShardIteratorCommand({
			StreamName: stream,
			ShardId: Shards[0].ShardId,
			ShardIteratorType: "TRIM_HORIZON",
		}),
	);
	assert.ok(ShardIterator);
	const { Records } = await client.send(
		new GetRecordsCommand({ ShardIterator }),
	);
	const read = Records?.map(
		({ Data }) => JSON.parse(Buffer.from(Data ?? []).toString()) as Envelope,
	);
	assert.equal(read?.length, events.length);
	assert.deepEqual(
		new Map(read?.map((event) => [event.event_id, event])),
		new Map(events.map((event) => [event.event_id, event])),
	);
	console.log("Kinesis round trip passed");
} finally {
	server.close();
	client.destroy();
	store.close();
}
