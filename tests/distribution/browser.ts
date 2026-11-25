import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { openEventStore } from "../../server/event-store.ts";
import { createHttpReceiver } from "../../server/http.ts";
import type { Profile } from "../../src/profile.ts";
import type { Envelope } from "../../src/records.ts";

const root = new URL("../../", import.meta.url);
const example = new URL("examples/browser/", root);
const dist = new URL("dist/sdk/", root);
const archive = new URL("liatris-browser.tar.gz", dist);

async function loadSite(directory: string) {
	const checksum = await readFile(new URL("SHA256SUMS", dist), "utf8");
	const digest = createHash("sha256")
		.update(await readFile(archive))
		.digest("hex");
	assert.equal(checksum, `${digest}  liatris-browser.tar.gz\n`);
	execFileSync("tar", ["-xzf", fileURLToPath(archive), "-C", directory]);
	const sdk = join(directory, "liatris-browser");
	const license = await readFile(new URL("LICENSE", root), "utf8");
	assert.equal(await readFile(join(sdk, "LICENSE"), "utf8"), license);
	const manifest = JSON.parse(
		await readFile(join(sdk, "package.json"), "utf8"),
	);
	const source = JSON.parse(
		await readFile(new URL("package.json", root), "utf8"),
	);
	const lockfile = JSON.parse(
		await readFile(new URL("package-lock.json", root), "utf8"),
	);
	assert.equal(manifest.version, source.version);
	assert.equal(lockfile.version, source.version);
	assert.equal(lockfile.packages[""].version, source.version);
	assert.equal(manifest.license, "MIT");

	const app = await readFile(new URL("app.mjs", example), "utf8");
	const typeFixture = join(directory, "app.mjs");
	await writeFile(
		typeFixture,
		app.replaceAll('"/assets/liatris/', '"./liatris-browser/'),
	);
	execFileSync(
		"tsc",
		[
			"--noEmit",
			"--strict",
			"--allowJs",
			"--checkJs",
			"--target",
			"es2024",
			"--module",
			"nodenext",
			typeFixture,
		],
		{ cwd: directory, stdio: "inherit" },
	);

	const profilePath = join(directory, "profile.json");
	const hash = execFileSync(
		process.execPath,
		[
			fileURLToPath(new URL("tools/compile-profile.ts", root)),
			fileURLToPath(new URL("examples/browser/profile.toml", root)),
			profilePath,
		],
		{ encoding: "utf8" },
	).trim();
	const json = await readFile(profilePath, "utf8");
	const profile = JSON.parse(json) as Profile;
	const assets = new Map<string, { type: string; body: Buffer | string }>([
		[
			"/",
			{
				type: "text/html",
				body: await readFile(new URL("index.html", example)),
			},
		],
		[
			"/app.mjs",
			{
				type: "text/javascript",
				body: app,
			},
		],
		["/assets/liatris/profile.json", { type: "application/json", body: json }],
		["/assets/liatris/profile.sha256", { type: "text/plain", body: hash }],
	]);
	const files = await readdir(sdk);
	assert.ok(
		files.every((file) =>
			/^(?:[a-z-]+\.(?:js|d\.ts)|LICENSE|package\.json)$/.test(file),
		),
	);
	for (const file of files) {
		if (!file.endsWith(".js")) continue;
		assets.set(`/assets/liatris/${file}`, {
			type: "text/javascript",
			body: await readFile(join(sdk, file)),
		});
	}
	return { assets, profile, hash };
}

async function acceptedEvent(page: Page, action: string) {
	const response = await page.waitForResponse((response) => {
		if (new URL(response.url()).pathname !== "/api/ubi" || !response.ok())
			return false;

		const batch = response.request().postDataJSON() as Envelope[];
		return batch.some(({ payload }) => payload.action_name === action);
	});
	const batch = response.request().postDataJSON() as Envelope[];
	const event = batch.find(({ payload }) => payload.action_name === action);
	assert.ok(event);
	const receipts = await response.json();
	assert.ok(
		receipts.some(
			(receipt: { event_id: string; status: string }) =>
				receipt.event_id === event.event_id && receipt.status === "accepted",
		),
	);
	return event;
}

async function verifyDelayedExposure(page: Page, origin: string) {
	const start = Date.now();
	await page.clock.setFixedTime(start);
	await page.goto(origin);
	await page.locator("#results").evaluate((list) => {
		list.style.marginTop = "200vh";
	});
	await page.getByRole("checkbox").check();
	await page.getByText("Collection enabled.", { exact: true }).waitFor();

	const search = page.getByRole("button", { name: "Search for account help" });
	const rendered = acceptedEvent(page, "results_shown");
	await search.click();
	const display = await rendered;
	const result = page.getByRole("button", { name: "Reset your password" });
	assert.equal(
		await result.evaluate(
			(card) => card.getBoundingClientRect().top >= window.innerHeight,
		),
		true,
	);

	await page.clock.setFixedTime(start + 31 * 60_000);
	const exposed = acceptedEvent(page, "result_impression");
	await result.scrollIntoViewIfNeeded();
	const impression = await exposed;
	assert.equal(
		impression.payload.timestamp,
		new Date(start + 31 * 60_000).toISOString(),
	);
	assert.equal(impression.payload.session_id, display.payload.session_id);
	assert.equal(impression.payload.query_id, display.payload.query_id);
	assert.equal(impression.metadata?.result_set, display.metadata?.result_set);

	const submitted = acceptedEvent(page, "search_submitted");
	await search.click();
	assert.notEqual(
		(await submitted).payload.session_id,
		display.payload.session_id,
	);
}

test("an independent site captures a search using only the extracted SDK", {
	timeout: 30_000,
}, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "liatris-release-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await mkdir(join(directory, "intake"));
	const { assets, profile, hash } = await loadSite(directory);
	const store = openEventStore(
		join(directory, "intake", "events.sqlite"),
		profile,
	);
	const server = createServer();
	t.after(() => {
		server.close();
		store.close();
	});
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const origin = `http://127.0.0.1:${address.port}`;
	const receive = createHttpReceiver(profile, hash, store.accept, {
		loopbackOrigin: origin,
		acceptBatch: store.acceptBatch,
	});
	server.on("request", (request: IncomingMessage, response: ServerResponse) => {
		if (request.url === profile.endpoint) return receive(request, response);
		const asset =
			request.method === "GET" ? assets.get(request.url ?? "") : undefined;
		if (!asset) return response.writeHead(404).end();
		response
			.writeHead(200, {
				"content-type": asset.type,
				"content-security-policy":
					"default-src 'none'; script-src 'self'; connect-src 'self'",
			})
			.end(asset.body);
	});

	const browser = await chromium.launch();
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto(origin);
		await page.locator("#consent:enabled").waitFor();
		const consent = page.getByRole("checkbox");
		await consent.focus();
		await page.keyboard.press("Space");
		await page.getByText("Collection enabled.", { exact: true }).waitFor();
		assert.equal(
			await consent.evaluate((box) => document.activeElement === box),
			true,
		);
		await page.getByRole("button", { name: "Search for account help" }).click();
		await page.getByRole("button", { name: "Reset your password" }).click();

		let records = store.pending(10);
		for (let i = 0; records.length < 4 && i < 100; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			records = store.pending(10);
		}
		assert.deepEqual(records.map(({ payload }) => payload.action_name).sort(), [
			"click",
			"result_impression",
			"results_shown",
			"search_submitted",
		]);
		assert.equal(
			new Set(records.map(({ payload }) => payload.query_id)).size,
			1,
		);
		assert.equal(
			new Set(records.map(({ payload }) => payload.session_id)).size,
			1,
		);
		assert.equal(
			new Set(
				records.flatMap(({ metadata }) =>
					metadata?.result_set ? [metadata.result_set] : [],
				),
			).size,
			1,
		);
		assert.ok(records.every(({ payload }) => !("user_query" in payload)));

		const peer = await context.newPage();
		await peer.goto(origin);
		const peerConsent = peer.getByRole("checkbox");
		await peerConsent.check();
		await peer.getByText("Collection enabled.", { exact: true }).waitFor();
		await peer.evaluate(() => {
			const getAllKeys = IDBIndex.prototype.getAllKeys;
			IDBIndex.prototype.getAllKeys = function (...args) {
				if (this.name === "scope") {
					IDBIndex.prototype.getAllKeys = getAllKeys;
					throw new DOMException(
						"simulated queue deletion failure",
						"UnknownError",
					);
				}
				return getAllKeys.apply(this, args);
			};
		});
		await peerConsent.focus();
		await peer.keyboard.press("Space");
		await peer.getByText("Could not complete withdrawal.").waitFor();
		assert.equal(
			await peerConsent.evaluate((box) => document.activeElement === box),
			true,
		);

		await page.getByText("Collection disabled.", { exact: true }).waitFor();
		assert.equal(await consent.isChecked(), false);
		assert.equal(await peer.evaluate(() => sessionStorage.length), 1);
		await peer.reload();
		await peer.locator("#consent:enabled:not([aria-disabled])").waitFor();
		await peer.getByText("Collection disabled.", { exact: true }).waitFor();
		assert.equal(await peer.evaluate(() => sessionStorage.length), 0);

		await consent.check();
		await page.getByText("Collection enabled.", { exact: true }).waitFor();

		const oldQueryId = records[0].payload.query_id;
		await page.getByRole("button", { name: "Reset your password" }).click();
		const freshSearch = page.waitForResponse((response) => {
			if (!response.url().endsWith(profile.endpoint) || !response.ok())
				return false;

			const batch = response.request().postDataJSON() as typeof records;
			return batch.some(
				({ payload }) =>
					payload.action_name === "search_submitted" &&
					payload.query_id !== oldQueryId,
			);
		});
		await page.getByRole("button", { name: "Search for account help" }).click();
		await freshSearch;
		assert.equal(
			store.pending(20).filter(({ payload }) => payload.query_id === oldQueryId)
				.length,
			records.length,
		);
		await verifyDelayedExposure(await browser.newPage(), origin);
	} finally {
		await browser.close();
	}
});
