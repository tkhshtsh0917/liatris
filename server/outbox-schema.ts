import type { DatabaseSync } from "node:sqlite";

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

/** Identifies an uninitialized, v0.3.0, or current receiver database. */
export function readOutboxSchema(db: DatabaseSync) {
	const entry = db
		.prepare(`
		SELECT name, type FROM main.sqlite_schema
		WHERE name = 'events' COLLATE NOCASE AND type <> 'trigger'
	`)
		.get();
	if (!entry) return "missing";
	if (entry.name !== "events" || entry.type !== "table")
		throw new Error("unexpected outbox schema");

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
	const legacy = columns.length === legacyColumns.length;
	const expected = legacy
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

	if (!table || !matches) throw new Error("unexpected outbox schema");
	return legacy ? "legacy" : "current";
}
