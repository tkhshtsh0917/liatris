import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { KinesisClient, PutRecordsCommand } from "@aws-sdk/client-kinesis";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { openEventStore } from "../server/event-store.ts";
import { forwardToKinesis } from "../server/kinesis.ts";
import { readOutboxSchema } from "../server/outbox-schema.ts";
import { compileProfile } from "./profile.ts";

const stream = process.env.LIATRIS_KINESIS_STREAM;
if (!stream)
	throw new Error("configure LIATRIS_KINESIS_STREAM for the forwarding worker");

const database = process.env.LIATRIS_DB;
if (!database?.trim())
	throw new Error(
		"configure LIATRIS_DB with the receiver's existing SQLite outbox",
	);

/** Checks the receiver's schema in read-only mode before opening a forwarding store. */
function requireOutbox(path: string) {
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			if (readOutboxSchema(db) === "missing")
				throw new Error("outbox table does not exist");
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
