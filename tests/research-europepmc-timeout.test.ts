import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

import { searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const TIMEOUT_MS = 1_000;
const RETRY_MS = 100;
const originalFetch = globalThis.fetch;
const signalStatics = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
const originalTimeout = signalStatics.timeout;

beforeEach(() => {
	setEuropePmcTransportForTests({ timeoutMs: TIMEOUT_MS, retryDelayMs: RETRY_MS });
	// Yerel AbortSignal.timeout sahte saate bağlanamaz. Kaynak, statik yoksa
	// setTimeout yedeğine düşer; böylece zaman aşımı mock.timers ile sürülür.
	signalStatics.timeout = undefined;
	mock.timers.enable({ apis: ["setTimeout"] });
});

afterEach(() => {
	mock.timers.reset();
	signalStatics.timeout = originalTimeout;
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
});

const SEARCH_HIT = {
	resultList: {
		result: [{ id: "29456894", source: "MED", pmid: "29456894", pmcid: "PMC5815332", title: "T", isOpenAccess: "Y", inEPMC: "Y", inPMC: "Y" }],
	},
};
const JATS = "<article><front><article-meta><title-group><article-title>Fetched</article-title></title-group></article-meta></front><body><sec><title>Intro</title><p>x</p></sec></body></article>";

function searchResponse(): Response {
	return new Response(JSON.stringify(SEARCH_HIT), { status: 200, headers: { "content-type": "application/json" } });
}

// Başlıklar hemen gelir, gövde sinyal iptal edene kadar asılı kalır (undici gibi).
function stalledBody(signal: AbortSignal | null | undefined): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("<article><body>"));
			signal?.addEventListener("abort", () => controller.error(signal.reason ?? new DOMException("aborted", "AbortError")), { once: true });
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "application/xml" } });
}

async function flush(): Promise<void> {
	for (let i = 0; i < 5; i += 1) {
		const step = Promise.withResolvers<void>();
		setImmediate(step.resolve);
		await step.promise;
	}
}

async function driveUntil(done: () => boolean, maxMs: number, stepMs = 50): Promise<void> {
	for (let elapsed = 0; elapsed <= maxMs && !done(); elapsed += stepMs) {
		await flush();
		mock.timers.tick(stepMs);
	}
	await flush();
}

test("Europe PMC fulltext: gövde okunurken zaman aşımı isteği iptal eder, asılı kalmaz", async () => {
	const xmlSignals: AbortSignal[] = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		if (String(input).includes("/search?")) return searchResponse();
		xmlSignals.push(init!.signal!);
		return stalledBody(init?.signal);
	}) as typeof fetch;

	let settled = false;
	let outcome: unknown;
	const run = searchEuropePmcFullText({ query: "fulltext:PMC5815332", limit: 1 })
		.then((value) => { outcome = value; }, (error: unknown) => { outcome = error; })
		.finally(() => { settled = true; });

	await driveUntil(() => settled, 10_000);
	assert.equal(settled, true, "zaman aşımı gövde okumasını kesmedi; istek asılı kaldı");
	await run;

	assert.ok(xmlSignals.length >= 1 && xmlSignals.length <= 2, `fullTextXML deneme sayısı ${xmlSignals.length}`);
	assert.ok(xmlSignals.every((signal) => signal.aborted), "her fullTextXML denemesinin sinyali iptal edilmiş olmalı");
	assert.ok(outcome instanceof Error, "zaman aşımı sessizce sonuca dönüşmemeli");
});

test("Europe PMC fulltext: iptal tam zaman aşımında olur, erken değil", async () => {
	const xmlSignals: AbortSignal[] = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		if (String(input).includes("/search?")) return searchResponse();
		xmlSignals.push(init!.signal!);
		return stalledBody(init?.signal);
	}) as typeof fetch;

	const run = searchEuropePmcFullText({ query: "fulltext:PMC5815332", limit: 1 }).catch(() => undefined);
	await driveUntil(() => xmlSignals.length > 0, 1_000, 1);
	assert.equal(xmlSignals.length, 1);
	mock.timers.tick(TIMEOUT_MS - 100);
	await flush();
	assert.equal(xmlSignals[0]!.aborted, false, "zaman aşımı erken tetiklenmemeli");
	mock.timers.tick(200);
	await flush();
	assert.equal(xmlSignals[0]!.aborted, true);
	await driveUntil(() => false, 5_000);
	await run;
});

test("Europe PMC fulltext: başarılı okumadan sonra zaman aşımı timer'ı temizlenir", async () => {
	const mockedSetTimeout = globalThis.setTimeout;
	const mockedClearTimeout = globalThis.clearTimeout;
	const timeoutTimers = new Set<unknown>();
	const cleared = new Set<unknown>();
	globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
		const handle = mockedSetTimeout(fn, ms, ...args);
		if (ms === TIMEOUT_MS) timeoutTimers.add(handle);
		return handle;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle: unknown) => {
		cleared.add(handle);
		return mockedClearTimeout(handle as never);
	}) as typeof clearTimeout;

	globalThis.fetch = (async (input: string | URL) => {
		if (String(input).includes("/search?")) return searchResponse();
		return new Response(JATS, { status: 200 });
	}) as typeof fetch;

	try {
		let settled = false;
		const run = searchEuropePmcFullText({ query: "fulltext:PMC5815332", limit: 1 }).finally(() => { settled = true; });
		await driveUntil(() => settled, 1_000, 1);
		const result = await run;
		assert.equal((result.results as Array<{ fullTextAvailable?: boolean }>)[0]?.fullTextAvailable, true);
		assert.ok(timeoutTimers.size >= 1, "zaman aşımı timer'ı kurulmalı");
		const leaked = [...timeoutTimers].filter((handle) => !cleared.has(handle));
		assert.equal(leaked.length, 0, `${leaked.length} zaman aşımı timer'ı istek bittikten sonra açık kaldı`);
	} finally {
		globalThis.setTimeout = mockedSetTimeout;
		globalThis.clearTimeout = mockedClearTimeout;
	}
});
