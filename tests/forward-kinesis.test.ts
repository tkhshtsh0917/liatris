import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
});
