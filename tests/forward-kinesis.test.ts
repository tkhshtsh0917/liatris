import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openEventStore } from "../server/event-store.ts";
import type { Envelope } from "../src/records.ts";
import { compileProfile } from "../tools/profile.ts";

const entry = fileURLToPath(
	new URL("../tools/forward-kinesis.ts", import.meta.url),
);

test("the Kinesis worker refuses to create or initialize a database at startup", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "liatris-forwarding-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const env: NodeJS.ProcessEnv = {
		...process.env,
		LIATRIS_KINESIS_STREAM: "startup-test",
		AWS_ENDPOINT_URL_KINESIS: "http://127.0.0.1:9",
		AWS_EC2_METADATA_DISABLED: "true",
	};
	delete env.LIATRIS_DB;
	function run() {
		const result = spawnSync(process.execPath, [entry], {
			cwd,
			env,
			encoding: "utf8",
			timeout: 8_000,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 1);
		return result.stderr;
	}

	assert.match(run(), /configure LIATRIS_DB/);
	assert.deepEqual(await readdir(cwd), []);

	env.LIATRIS_DB = "mistyped.sqlite";
	assert.match(run(), /must point to an existing Liatris SQLite outbox/);
	assert.deepEqual(await readdir(cwd), []);

	const empty = new DatabaseSync(join(cwd, "empty.sqlite"));
	empty.close();
	env.LIATRIS_DB = "empty.sqlite";
	assert.match(run(), /must point to an existing Liatris SQLite outbox/);

	const unchanged = new DatabaseSync(join(cwd, "empty.sqlite"), {
		readOnly: true,
	});
	try {
		assert.deepEqual(
			unchanged.prepare("SELECT name FROM sqlite_schema").all(),
			[],
		);
	} finally {
		unchanged.close();
	}

	const reportPath = join(cwd, "report.sqlite");
	const report = new DatabaseSync(reportPath);
	try {
		report.exec(`
			CREATE TABLE events AS
			SELECT 'sample' AS tenant, 'storefront' AS application, 'one' AS event_id,
				'{}' AS envelope, 0 AS received_at, NULL AS forwarded_at;
			CREATE INDEX pending_events ON events (received_at);
		`);
	} finally {
		report.close();
	}
	const original = await readFile(reportPath);

	env.LIATRIS_DB = reportPath;
	assert.match(run(), /must point to an existing Liatris SQLite outbox/);
	assert.deepEqual(await readFile(reportPath), original);
});

test("the worker reports committed quarantine even when the same batch must retry", {
	timeout: 15_000,
}, async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "liatris-forwarding-"));
	const database = join(cwd, "outbox.sqlite");
	const { profile, sha256 } = compileProfile(
		await readFile(new URL("../examples/shop.toml", import.meta.url), "utf8"),
		"toml",
	);
	const store = openEventStore(database, profile);
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const valid: Envelope = {
		event_id: crypto.randomUUID(),
		profile_hash: sha256,
		kind: "event",
		payload: {
			application: profile.application,
			action_name: "search_submitted",
			timestamp: new Date().toISOString(),
			session_id: crypto.randomUUID(),
		},
	};
	try {
		await store.accept({
			...valid,
			event_id: crypto.randomUUID(),
			payload: { ...valid.payload, metadata: { legacy_marker: true } },
		});
		await store.accept(valid);
	} finally {
		store.close();
	}

	const db = new DatabaseSync(database);
	t.after(() => db.close());
	db.exec(`
		DROP INDEX liatris_pending_events;
		ALTER TABLE events DROP COLUMN quarantined_at;
		CREATE TABLE jobs (job_id TEXT);
		CREATE UNIQUE INDEX pending_events ON jobs (job_id);
		INSERT INTO jobs VALUES ('demo');
	`);
	const isForwarded = db.prepare(
		"SELECT forwarded_at FROM events WHERE event_id = ?",
	);

	const submissions: string[] = [];
	const destination = createServer((request, response) => {
		request.setEncoding("utf8");
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			submissions.push(body);
			const headers = { "content-type": "application/x-amz-json-1.1" };
			if (submissions.length === 1) {
				response.writeHead(500, headers).end(
					JSON.stringify({
						__type: "InternalFailure",
						message: "simulated outage",
					}),
				);
				return;
			}

			response.writeHead(200, headers).end(
				JSON.stringify({
					FailedRecordCount: 0,
					Records: [{ ShardId: "shard", SequenceNumber: "1" }],
				}),
			);
		});
	});
	const listening = once(destination, "listening");
	destination.listen(0, "127.0.0.1");
	await listening;
	t.after(() => {
		destination.close();
		destination.closeAllConnections();
	});
	const address = destination.address();
	assert.ok(address && typeof address !== "string");
	const worker = spawn(process.execPath, [entry], {
		cwd,
		env: {
			LIATRIS_DB: database,
			LIATRIS_KINESIS_STREAM: "retry-test",
			AWS_ENDPOINT_URL_KINESIS: `http://127.0.0.1:${address.port}`,
			AWS_REGION: "us-east-1",
			AWS_ACCESS_KEY_ID: "test",
			AWS_SECRET_ACCESS_KEY: "test",
			AWS_EC2_METADATA_DISABLED: "true",
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	const closed = once(worker, "close");
	let warnings = "";
	worker.stderr.setEncoding("utf8").on("data", (chunk) => {
		warnings += chunk;
	});
	try {
		for (
			let attempt = 0;
			isForwarded.get(valid.event_id)?.forwarded_at === null;
			attempt++
		) {
			assert.equal(worker.exitCode, null, warnings);
			assert.ok(
				attempt < 100,
				`The worker did not drain the outbox. ${warnings}`,
			);
			await sleep(50);
		}
	} finally {
		worker.kill();
		await closed;
	}

	assert.throws(
		() => db.exec("INSERT INTO jobs VALUES ('demo')"),
		/UNIQUE constraint failed: jobs.job_id/,
	);

	const lines = warnings.trim().split("\n");
	const quarantine = "Quarantined 1 event(s) with misplaced metadata";
	const retry = "Kinesis delivery will retry";
	assert.equal(lines.filter((line) => line === quarantine).length, 1);
	assert.equal(lines.filter((line) => line === retry).length, 1);
	assert.ok(lines.indexOf(quarantine) < lines.indexOf(retry));
	assert.deepEqual(
		submissions.map((body) => {
			const { Records } = JSON.parse(body) as { Records: { Data: string }[] };
			return Records.map(({ Data }) =>
				JSON.parse(Buffer.from(Data, "base64").toString()),
			);
		}),
		[[valid], [valid]],
	);
});
