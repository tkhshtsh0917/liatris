import { DatabaseSync } from "node:sqlite";
import { type BatchReceipt, maxBatchEvents } from "../src/batch.ts";
import type { Profile } from "../src/profile.ts";
import type { Envelope } from "../src/records.ts";
import { EventConflictError } from "./intake-error.ts";
import { readOutboxSchema } from "./outbox-schema.ts";

type Scope = Pick<Profile, "tenant" | "application">;

const legacyPendingIndex =
	"CREATE INDEX pending_events ON events (tenant, application, received_at) WHERE forwarded_at IS NULL";

/** Serializes validated JSON consistently for idempotency comparisons. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	const entries = Object.entries(value).sort(([a], [b]) =>
		a < b ? -1 : Number(a > b),
	);
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/** Saves each accepted event and its forwarding status in one SQLite row. */
export function openEventStore(path: string, { tenant, application }: Scope) {
	const db = new DatabaseSync(path);
	try {
		// Changing the journal mode can persist even if schema setup later fails.
		readOutboxSchema(db);
		db.exec(`
			PRAGMA busy_timeout = 5000;
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = FULL;
		`);
		transaction(() => {
			const schema = readOutboxSchema(db);
			if (schema === "missing")
				db.exec(`
				CREATE TABLE events (
					tenant TEXT NOT NULL,
					application TEXT NOT NULL,
					event_id TEXT NOT NULL,
					envelope TEXT NOT NULL,
					received_at INTEGER NOT NULL,
					forwarded_at INTEGER,
					quarantined_at INTEGER,
					PRIMARY KEY (tenant, application, event_id)
				) STRICT;
			`);
			if (schema === "legacy") {
				db.exec("ALTER TABLE events ADD COLUMN quarantined_at INTEGER");

				const legacy = db
					.prepare(`
					SELECT sql FROM main.sqlite_schema
					WHERE type = 'index' AND name = 'pending_events' AND tbl_name = 'events'
				`)
					.get();
				// A deployment can have its own index with the same name.
				if (
					typeof legacy?.sql === "string" &&
					legacy.sql.replace(/\s+/g, " ").trim() === legacyPendingIndex
				)
					db.exec("DROP INDEX main.pending_events");
			}
			db.exec(`
				CREATE INDEX IF NOT EXISTS main.liatris_pending_events
				ON events (tenant, application, received_at)
				WHERE forwarded_at IS NULL AND quarantined_at IS NULL;
			`);
		});
	} catch (error) {
		db.close();
		throw error;
	}

	const insert = db.prepare(`
		INSERT INTO events (tenant, application, event_id, envelope, received_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (tenant, application, event_id) DO NOTHING
	`);
	const find = db.prepare(`
		SELECT envelope FROM events WHERE tenant = ? AND application = ? AND event_id = ?
	`);
	const pending = db.prepare(`
		SELECT envelope FROM events WHERE tenant = ? AND application = ?
		AND forwarded_at IS NULL AND quarantined_at IS NULL
		ORDER BY received_at, rowid LIMIT ?
	`);
	const forwarded = db.prepare(`
		UPDATE events SET forwarded_at = ? WHERE tenant = ? AND application = ? AND event_id = ?
		AND forwarded_at IS NULL AND quarantined_at IS NULL
	`);
	const quarantined = db.prepare(`
		UPDATE events SET quarantined_at = ? WHERE tenant = ? AND application = ? AND event_id = ?
		AND forwarded_at IS NULL AND quarantined_at IS NULL
	`);

	function transaction<T>(write: () => T): T {
		db.exec("BEGIN IMMEDIATE");
		try {
			const value = write();
			db.exec("COMMIT");
			return value;
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	function acceptRecord(record: Envelope, receivedAt: number) {
		const body = canonical(record);
		const { changes } = insert.run(
			tenant,
			application,
			record.event_id,
			body,
			receivedAt,
		);
		return (
			changes !== 0 ||
			find.get(tenant, application, record.event_id)?.envelope === body
		);
	}

	return {
		async accept(record: Envelope): Promise<void> {
			if (!acceptRecord(record, Date.now()))
				throw new EventConflictError(
					"event ID already has a different payload",
				);
		},

		/** Commits one HTTP batch, keeping conflicts local to their event IDs. */
		async acceptBatch(records: readonly Envelope[]): Promise<BatchReceipt[]> {
			if (records.length === 0 || records.length > maxBatchEvents)
				throw new RangeError("invalid intake batch size");
			const now = Date.now();
			return transaction(() =>
				records.map((record) => ({
					event_id: record.event_id,
					status: acceptRecord(record, now) ? "accepted" : "rejected",
				})),
			);
		},

		pending(limit: number): Envelope[] {
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
				throw new RangeError("pending limit must be between 1 and 500");
			}
			return pending
				.all(tenant, application, limit)
				.map((row) => JSON.parse(String(row.envelope)) as Envelope);
		},
		markForwarded(ids: readonly string[]) {
			if (ids.length === 0) return;
			const now = Date.now();
			transaction(() => {
				for (const id of ids) forwarded.run(now, tenant, application, id);
			});
		},
		/** Stops sending invalid rows while retaining their original envelopes. */
		markQuarantined(ids: readonly string[]) {
			if (ids.length === 0) return;
			const now = Date.now();
			transaction(() => {
				for (const id of ids) quarantined.run(now, tenant, application, id);
			});
		},
		close() {
			db.close();
		},
	};
}
