import {
	ConsentWithdrawalError,
	createCollector,
	createHttpBatchDelivery,
	type WithdrawalRetry,
} from "../../../src/collector.ts";
import { observeEngagement } from "../../../src/engagement.ts";
import { observeResultImpressions } from "../../../src/impressions.ts";
import type { Profile } from "../../../src/profile.ts";
import { createQueuedDelivery } from "../../../src/queued-delivery.ts";
import type { EventInput } from "../../../src/records.ts";
import {
	createSearchMeasurement,
	type DisplayedSearchResults,
} from "../../../src/search-measurement.ts";

type Target = { id: string; title: string };
const catalog: Record<string, Target[]> = {
	"garden tools": [
		{ id: "gloves", title: "Garden gloves" },
		{ id: "spade", title: "Garden spade" },
	],
	"no results": [],
};

const config = await fetch("/demo-config.json", {
	cache: "no-store",
	credentials: "omit",
});
if (!config.ok) throw new Error("could not load the demo profile");
const { profile, sha256 } = (await config.json()) as {
	profile: Profile;
	sha256: string;
};
const collector = createCollector({
	profile,
	profileHash: sha256,
	queue: createQueuedDelivery({
		profile,
		profileHash: sha256,
		sendBatch: createHttpBatchDelivery(profile.endpoint),
		parallelBatches: 2,
	}),
});

function element<T extends Element>(selector: string): T {
	const found = document.querySelector<T>(selector);
	if (!found) throw new Error(`missing demo element ${selector}`);
	return found;
}

const consent = element<HTMLInputElement>("#consent");
const consentStatus = element<HTMLParagraphElement>("#consent-status");
const retryWithdrawal = element<HTMLButtonElement>("#retry-withdrawal");
const form = element<HTMLFormElement>("#search");
const searchTerm = element<HTMLSelectElement>("#term");
const results = element<HTMLUListElement>("#results");
const status = element<HTMLParagraphElement>("#status");
const summary = element<HTMLParagraphElement>("#summary");
const detail = element<HTMLElement>("#detail");
const detailTitle = element<HTMLHeadingElement>("#detail-title");
const closeDetailButton = element<HTMLButtonElement>("#close-detail");
let engagement: ReturnType<typeof observeEngagement> | undefined;

function stopEngagement() {
	engagement?.close();
	engagement = undefined;
}

function closeDetail() {
	engagement?.checkpoint();
	stopEngagement();
	detail.hidden = true;
}

closeDetailButton.addEventListener("click", closeDetail);

async function report(operation: Promise<string>) {
	try {
		status.textContent = await operation;
	} catch {
		status.textContent = "Capture failed.";
	}
}

const searchMeasurement = createSearchMeasurement(collector);
let impressions: ReturnType<typeof observeResultImpressions> | undefined;

function resultEvent(
	display: DisplayedSearchResults,
	target: Target,
	ordinal: number,
): EventInput {
	return {
		query_id: display.queryId,
		event_attributes: {
			position: { ordinal },
			object: { object_id: target.id, object_id_type: "product" },
		},
		metadata: { result_set: display.resultSet },
	};
}

function openDetail(
	display: DisplayedSearchResults | undefined,
	target: Target,
	ordinal: number,
) {
	closeDetail();
	detailTitle.textContent = target.title;
	detail.hidden = false;
	closeDetailButton.focus();
	if (!display || display.signal.aborted) return;

	const detailId = crypto.randomUUID();
	const event = resultEvent(display, target, ordinal);
	const metadata = { ...event.metadata, detail_view_id: detailId };
	const firstClickMs = display.firstClickDelay();
	const { delivery, observation } = collector.trackEventWithObservation(
		"click",
		{
			...event,
			metadata:
				firstClickMs === undefined
					? metadata
					: { ...metadata, first_click_ms: firstClickMs },
		},
	);
	void report(delivery);
	if (!observation) return;

	engagement = observeEngagement({
		signal: observation.signal,
		onCheckpoint(engagedMs) {
			const checkpointAt = Date.now();
			void observation
				.sessionElapsedMs(checkpointAt)
				.then((elapsed) => {
					if (elapsed === undefined) return;
					return observation.trackEvent("result_dwell", {
						...event,
						metadata: {
							...metadata,
							engaged_ms: engagedMs,
							session_elapsed_ms: Math.floor(elapsed / 1000) * 1000,
						},
					});
				})
				.catch(() => {
					status.textContent = "Dwell capture failed.";
				});
		},
	});
}

function showResults(
	display: DisplayedSearchResults | undefined,
	hits: Target[],
	observed: ReturnType<typeof collector.bindObservation>,
) {
	impressions?.close();
	impressions =
		display && observed && hits.length
			? observeResultImpressions(profile.impressions, (ordinal) => {
					const hit = hits[ordinal - 1];
					if (!hit || display.signal.aborted) return;

					void observed
						.trackEvent("result_impression", resultEvent(display, hit, ordinal))
						.catch(() => {
							status.textContent = "Impression capture failed.";
						});
				})
			: undefined;

	const items = hits.map((hit, index) => {
		const item = document.createElement("li");
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = hit.title;
		button.addEventListener("click", () => openDetail(display, hit, index + 1));
		item.append(button);
		return { item, button };
	});
	results.replaceChildren(...items.map(({ item }) => item));
	items.forEach(({ button }, index) => {
		impressions?.observe(button, index + 1);
	});
}

function stopResultTracking() {
	impressions?.close();
	impressions = undefined;
	stopEngagement();
}

function showConsent(message?: string) {
	consent.checked = collector.consentSignal !== undefined;
	consentStatus.textContent =
		message ??
		(consent.checked ? "Collection enabled." : "Collection disabled.");
}

let updatingConsent = false;
const retryKey = JSON.stringify([
	"liatris-demo-withdrawal",
	profile.tenant,
	profile.application,
]);
let savedWithdrawal: WithdrawalRetry | undefined;
try {
	const stored = sessionStorage.getItem(retryKey);
	if (stored) savedWithdrawal = JSON.parse(stored) as WithdrawalRetry;
} catch {
	// In-page retries also work when sessionStorage is unavailable.
}

function rememberWithdrawal(retry?: WithdrawalRetry) {
	savedWithdrawal = retry;
	try {
		if (retry) sessionStorage.setItem(retryKey, JSON.stringify(retry));
		else sessionStorage.removeItem(retryKey);
	} catch {
		// Retain the in-page retry target.
	}
}

/** Applies an explicit choice and keeps failed withdrawals available for retry. */
async function updateConsent(granted: boolean) {
	updatingConsent = true;
	consent.setAttribute("aria-disabled", "true");
	retryWithdrawal.setAttribute("aria-disabled", "true");

	try {
		if (!granted && savedWithdrawal)
			await collector.retryConsentWithdrawal(savedWithdrawal);
		else await collector.setConsent(granted);

		if (!granted) rememberWithdrawal();
		collector.consentSignal?.addEventListener(
			"abort",
			() => {
				stopResultTracking();
				if (!updatingConsent) showConsent();
			},
			{ once: true },
		);
		if (document.activeElement === retryWithdrawal) consent.focus();
		retryWithdrawal.hidden = true;
		showConsent();
	} catch (error) {
		if (error instanceof ConsentWithdrawalError && error.retry)
			rememberWithdrawal(error.retry);
		retryWithdrawal.hidden = granted;
		showConsent(
			granted
				? "Could not enable collection."
				: "Could not complete withdrawal.",
		);
	} finally {
		updatingConsent = false;
		retryWithdrawal.removeAttribute("aria-disabled");
		if (retryWithdrawal.hidden) consent.removeAttribute("aria-disabled");
	}
}

consent.addEventListener("click", (event) => {
	if (updatingConsent || !retryWithdrawal.hidden) event.preventDefault();
});
consent.addEventListener("change", () => {
	void updateConsent(consent.checked);
});
retryWithdrawal.addEventListener("click", () => {
	if (!updatingConsent) void updateConsent(false);
});
consent.disabled = false;
if (savedWithdrawal) void updateConsent(false);

form.addEventListener("submit", (event) => {
	event.preventDefault();
	closeDetail();

	const term = searchTerm.value;
	const hits = catalog[term] ?? [];
	const search = searchMeasurement.beginSearch(crypto.randomUUID());
	const observed = collector.bindObservation();
	const draw = (display?: DisplayedSearchResults) => {
		showResults(display, hits, observed);
		summary.textContent = `${hits.length} result(s)`;
	};
	void report(search.submitted);
	const query = search.trackQueryText(term);
	if (query) void report(query);
	const rendered = search.render(
		{ resultCount: hits.length, rankingVersion: "sample-v1" },
		draw,
	);
	if (rendered) void report(rendered);
});
