import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { KinesisClient, PutRecordsCommand } from "@aws-sdk/client-kinesis";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { openEventStore } from "../server/event-store.ts";
import { forwardToKinesis } from "../server/kinesis.ts";
import { compileProfile } from "./profile.ts";

const stream = process.env.LIATRIS_KINESIS_STREAM;
if (!stream)
	throw new Error("configure LIATRIS_KINESIS_STREAM for the forwarding worker");

const database = process.env.LIATRIS_DB;
if (!database?.trim())
	throw new Error(
		"configure LIATRIS_DB with the receiver's existing SQLite outbox",
	);

const legacyColumns = [
	{ name: "tenant", type: "TEXT", required: 1, pk: 1 },
	{ name: "application", type: "TEXT", required: 1, pk: 2 },
	{ name: "event_id", type: "TEXT", required: 1, pk: 3 },
	{ name: "envelope", type: "TEXT", required: 1, pk: 0 },
	{ name: "received_at", type: "INTEGER", required: 1, pk: 0 },
	{ name: "forwarded_at", type: "INTEGER", required: 0, pk: 0 },
];
const quarantineColumn = {
	name: "quarantined_at",
	type: "INTEGER",
	required: 0,
	pk: 0,
};

/** Checks the receiver's schema in read-only mode before opening a forwarding store. */
function requireOutbox(path: string) {
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const table = db
				.prepare(`
				SELECT 1 FROM pragma_table_list('events')
				WHERE schema = 'main' AND name = 'events' AND type = 'table'
				AND strict = 1 AND wr = 0
			`)
				.get();
			const columns = db
				.prepare(`
				SELECT name, type, "notnull" AS required, pk, hidden
				FROM pragma_table_xinfo('events', 'main') ORDER BY cid
			`)
				.all();
			const expected =
				columns.length === legacyColumns.length
					? legacyColumns
					: [...legacyColumns, quarantineColumn];
			const matches =
				columns.length === expected.length &&
				expected.every((column, index) => {
					const actual = columns[index];
					return (
						actual.name === column.name &&
						actual.type === column.type &&
						actual.required === column.required &&
						actual.pk === column.pk &&
						actual.hidden === 0
					);
				});
			const pendingIndex = db
				.prepare(`
				SELECT tbl_name FROM main.sqlite_schema
				WHERE name = 'pending_events' COLLATE NOCASE AND type = 'index'
			`)
				.get();

			if (
				!table ||
				!matches ||
				(pendingIndex && pendingIndex.tbl_name !== "events")
			)
				throw new Error("unexpected outbox schema");
		} finally {
			db.close();
		}
	} catch (cause) {
		throw new Error(
			"LIATRIS_DB must point to an existing Liatris SQLite outbox",
			{ cause },
		);
	}
}

const profileFile =
	process.env.LIATRIS_PROFILE ??
	new URL("../examples/shop.toml", import.meta.url);
const { profile } = compileProfile(await readFile(profileFile, "utf8"), "toml");
requireOutbox(database);
const store = openEventStore(database, profile);
const outbox = {
	pending: store.pending,
	markForwarded: store.markForwarded,
	markQuarantined(ids: readonly string[]) {
		if (ids.length === 0) return;

		store.markQuarantined(ids);
		console.warn(`Quarantined ${ids.length} event(s) with misplaced metadata`);
	},
};

const endpoint = process.env.AWS_ENDPOINT_URL_KINESIS;
const client = new KinesisClient({
	maxAttempts: 1,
	...(endpoint?.startsWith("http:")
		? { requestHandler: new NodeHttpHandler() }
		: {}),
});
const idlePollMs = 250;
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

let retryMs = 1_000;
try {
	while (!stop.signal.aborted) {
		let failed = false;
		let progressed = false;
		try {
			const signal = AbortSignal.any([
				stop.signal,
				AbortSignal.timeout(15_000),
			]);
			const result = await forwardToKinesis(
				outbox,
				stream,
				(input, abortSignal) =>
					client.send(new PutRecordsCommand(input), { abortSignal }),
				signal,
			);
			failed = result.failed > 0;
			progressed = result.sent > 0 || result.quarantined > 0;
		} catch {
			if (stop.signal.aborted) break;
			failed = true;
		}

		if (failed) {
			console.warn("Kinesis delivery will retry");
			await sleep(retryMs, undefined, { signal: stop.signal });
			retryMs = Math.min(30_000, retryMs * 2);
		} else {
			retryMs = 1_000;
			if (!progressed)
				await sleep(idlePollMs, undefined, { signal: stop.signal });
		}
	}
} catch (error) {
	if (!stop.signal.aborted) throw error;
} finally {
	client.destroy();
	store.close();
}
