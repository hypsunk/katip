import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
	EUROPE_PMC_REST_BASE,
	fetchEuropePmcJson,
	fetchEuropePmcPostJson,
	fetchEuropePmcText,
	setEuropePmcTransportForTests,
} from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import {
	EUROPE_PMC_PREPRINT_TIMEOUT_MS,
	NATIVE_REQUEST_TIMEOUT_MS,
	REQUEST_TIMEOUT_MS,
	searchPreprints,
	setPreprintRequestTimeoutForTests,
} from "../extensions/research-tools/databases/science-database-preprints.js";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { DEFAULT_CHANNEL_TIMEOUT_MS } from "../extensions/research-tools/engine/batch-discovery-routing.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setPreprintRequestTimeoutForTests();
	setEuropePmcTransportForTests({});
});

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
	return new Response(JSON.stringify(body), {
		status,
		statusText,
		headers: { "content-type": "application/json" },
	});
}

function hangingFetchResponse(signal: AbortSignal | null | undefined): Promise<Response> {
	return new Promise<Response>((_resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new DOMException("aborted", "AbortError"));
			return;
		}
		signal?.addEventListener(
			"abort",
			() => reject(signal.reason ?? new DOMException("aborted", "AbortError")),
			{ once: true },
		);
	});
}

describe("bioRxiv / Europe PMC discovery timeout resilience", () => {
	it("Europe PMC transport defaults to 6 concurrent slots to avoid sibling channel starvation", async () => {
		setEuropePmcTransportForTests({ minGapMs: 0, retryDelayMs: 0 });
		let active = 0;
		let peakActive = 0;
		const releases: Array<() => void> = [];

		globalThis.fetch = (async () => {
			active += 1;
			peakActive = Math.max(peakActive, active);
			await new Promise<void>((resolve) => {
				releases.push(resolve);
				if (releases.length === 6) {
					setTimeout(() => {
						while (releases.length > 0) releases.shift()?.();
					}, 25);
				}
			});
			active -= 1;
			return jsonResponse({ hitCount: 0, resultList: { result: [] } });
		}) as typeof fetch;

		const calls = Array.from({ length: 8 }, (_, i) =>
			fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=slot-${i}`)),
		);
		await new Promise((resolve) => setTimeout(resolve, 60));
		while (releases.length > 0) releases.shift()?.();
		await Promise.all(calls);

		assert.equal(peakActive, 6, `expected default maxConcurrent=6, saw peak ${peakActive}`);
	});

	it("Europe PMC transport honors per-call timeoutMs across JSON, POST JSON, and text helpers and cleans up timers/listeners", async () => {
		// Leave module timeoutMs at default 25_000ms so per-call override is verified directly.
		setEuropePmcTransportForTests({ retryDelayMs: 10 });
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const tracked = new Set<unknown>();
		const cleared = new Set<unknown>();
		globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
			const handle = origSetTimeout(fn, ms, ...args);
			if (ms === 45 || ms === 40) tracked.add(handle);
			return handle;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((handle: unknown) => {
			cleared.add(handle);
			return origClearTimeout(handle as never);
		}) as typeof clearTimeout;

		try {
			const caller = new AbortController();
			let added = 0;
			let removed = 0;
			const origAdd = caller.signal.addEventListener.bind(caller.signal);
			const origRemove = caller.signal.removeEventListener.bind(caller.signal);
			caller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
				added += 1;
				return origAdd(...args);
			}) as AbortSignal["addEventListener"];
			caller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
				removed += 1;
				return origRemove(...args);
			}) as AbortSignal["removeEventListener"];

			// Attempt 1 hangs and aborts at 45ms; attempt 2 succeeds well below 25s.
			let jsonCalls = 0;
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				jsonCalls += 1;
				if (jsonCalls === 1) return hangingFetchResponse(init?.signal);
				return jsonResponse({ hitCount: 1, resultList: { result: [] } });
			}) as typeof fetch;

			const started = Date.now();
			const payload = await fetchEuropePmcJson(
				new URL(`${EUROPE_PMC_REST_BASE}/search?query=retry-test`),
				caller.signal,
				{ timeoutMs: 45 },
			);
			assert.equal(payload.hitCount, 1);
			assert.equal(jsonCalls, 2);
			assert.ok(Date.now() - started < 1_000, "per-call timeoutMs should abort attempt 1 promptly");

			// POST JSON & text also honor per-call timeoutMs
			let postCalls = 0;
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				postCalls += 1;
				if (postCalls === 1) return hangingFetchResponse(init?.signal);
				return jsonResponse({ hitCount: 2, resultList: { result: [] } });
			}) as typeof fetch;
			const postRes = await fetchEuropePmcPostJson(
				new URL(`${EUROPE_PMC_REST_BASE}/searchPOST`),
				{ query: "CRISPR", format: "json" },
				caller.signal,
				{ timeoutMs: 40 },
			);
			assert.equal(postRes.hitCount, 2);
			assert.equal(postCalls, 2);

			let textCalls = 0;
			globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
				textCalls += 1;
				if (textCalls === 1) return hangingFetchResponse(init?.signal);
				return new Response("<article/>", { status: 200, headers: { "content-type": "application/xml" } });
			}) as typeof fetch;
			const textRes = await fetchEuropePmcText(
				new URL(`${EUROPE_PMC_REST_BASE}/PMC1/fullTextXML`),
				caller.signal,
				{ timeoutMs: 40 },
			);
			assert.equal(textRes.status, 200);
			assert.equal(textCalls, 2);

			assert.ok(tracked.size >= 6, `expected timeout timers to be created, got ${tracked.size}`);
			const leaked = [...tracked].filter((h) => !cleared.has(h));
			assert.equal(leaked.length, 0, `${leaked.length} timeout timer(s) leaked`);
			assert.equal(added, removed, "caller AbortSignal listeners must be cleaned up in finally");
		} finally {
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	});

	it("preprint start pacer overlaps bioRxiv and medRxiv HTTP RTTs without head-of-line blocking", async () => {
		delete process.env.KATIP_NO_REQUEST_PACING;
		let active = 0;
		let peakActive = 0;
		const startTimes: number[] = [];

		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			startTimes.push(Date.now());
			active += 1;
			peakActive = Math.max(peakActive, active);
			const delayMs = url.includes("/biorxiv/") ? 380 : 60;
			await new Promise((resolve) => setTimeout(resolve, delayMs));
			active -= 1;
			const isMed = url.includes("/medrxiv/");
			return jsonResponse({
				messages: [{ status: "ok", total: "1", cursor: 0 }],
				collection: [{
					doi: isMed ? "10.1101/2025.01.02.000002" : "10.1101/2025.01.01.000001",
					title: isMed ? "medRxiv overlap" : "bioRxiv overlap",
					server: isMed ? "medrxiv" : "biorxiv",
				}],
			});
		}) as typeof fetch;

		const t0 = Date.now();
		await Promise.all([
			searchPreprints({ source: "biorxiv", query: "10.1101/2025.01.01.000001" }, "biorxiv"),
			searchPreprints({ source: "medrxiv", query: "10.1101/2025.01.02.000002" }, "medrxiv"),
		]);
		const elapsed = Date.now() - t0;

		assert.equal(peakActive, 2, "biorxiv and medrxiv requests must overlap once start gap elapses");
		assert.ok(startTimes.length === 2 && startTimes[1]! - startTimes[0]! >= 150, "start spacing should stay active");
		assert.ok(elapsed < 560, `expected overlapped completion faster than serial (380+200+60ms), got ${elapsed}ms`);
	});

	it("Europe PMC topic search allows retry #2 inside preprint budget, labels timeouts honestly, and preserves HTTP 504 & caller AbortError", async () => {
		assert.equal(REQUEST_TIMEOUT_MS, 18_000);
		assert.ok(REQUEST_TIMEOUT_MS < DEFAULT_CHANNEL_TIMEOUT_MS);
		assert.equal(EUROPE_PMC_PREPRINT_TIMEOUT_MS, 9_000);
		assert.equal(NATIVE_REQUEST_TIMEOUT_MS, 10_000);

		// 1. Retry #2 succeeds inside outer preprint timeout when attempt 1 times out
		setEuropePmcTransportForTests({ timeoutMs: 40, retryDelayMs: 10 });
		setPreprintRequestTimeoutForTests(500);
		let attempts = 0;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			attempts += 1;
			if (attempts === 1) return hangingFetchResponse(init?.signal);
			return jsonResponse({
				hitCount: 1,
				resultList: {
					result: [{
						id: "PPR555",
						source: "PPR",
						doi: "10.1101/2025.02.01.111111",
						title: "Recovered on retry 2",
						bookOrReportDetails: { publisher: "bioRxiv" },
					}],
				},
			});
		}) as typeof fetch;

		const recovered = await searchPreprints({ source: "biorxiv", query: "CRISPR recovery" }, "biorxiv");
		assert.equal(attempts, 2);
		assert.equal(recovered.returned, 1);

		// 2. Both attempts timing out via per-attempt timeout still surface honest `${server} (Europe PMC)` label
		setEuropePmcTransportForTests({ timeoutMs: 35, retryDelayMs: 0 });
		setPreprintRequestTimeoutForTests(500);
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => hangingFetchResponse(init?.signal)) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "CRISPR double timeout" }, "biorxiv"),
			(err: unknown) =>
				err instanceof Error
				&& err.name === "TimeoutError"
				&& /biorxiv \(Europe PMC\) isteği zaman aşımına uğradı \(/u.test(err.message),
		);

		// 3. HTTP 504 Gateway Timeout remains ScienceDatabaseRequestError (not misclassified as TimeoutError)
		setEuropePmcTransportForTests({ timeoutMs: 5_000, retryDelayMs: 0 });
		globalThis.fetch = (async () => jsonResponse({ error: "gateway" }, 504, "Gateway Timeout")) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "CRISPR 504" }, "biorxiv"),
			(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 504,
		);

		// 4. Caller abort stays AbortError
		const ac = new AbortController();
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			setTimeout(() => ac.abort(new DOMException("caller halted", "AbortError")), 15);
			return hangingFetchResponse(init?.signal);
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "medrxiv", query: "CRISPR abort", signal: ac.signal }, "medrxiv"),
			(err: unknown) => err instanceof Error && err.name === "AbortError" && /caller halted/u.test(err.message),
		);
	});

	it("caps native api.biorxiv.org per-request timeout at 10_000ms and defaults window to 14 days", async () => {
		setPreprintRequestTimeoutForTests(15_000);
		const origSetTimeout = globalThis.setTimeout;
		const recordedDelays: number[] = [];
		const seenUrls: string[] = [];
		globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
			if (typeof ms === "number") recordedDelays.push(ms);
			return origSetTimeout(fn, ms, ...args);
		}) as typeof setTimeout;

		try {
			globalThis.fetch = (async (input: string | URL | Request) => {
				seenUrls.push(String(input));
				return jsonResponse({ messages: [{ status: "ok", total: "0", cursor: 0 }], collection: [] });
			}) as typeof fetch;

			await searchPreprints({ source: "biorxiv", query: "category=genomics" }, "biorxiv");
			assert.equal(recordedDelays.includes(10_000), true, `expected 10_000ms native cap, saw ${recordedDelays.join(",")}`);
			assert.equal(recordedDelays.includes(15_000), false, "native request must not exceed 10_000ms cap");

			const match = seenUrls[0]?.match(/\/details\/biorxiv\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})\//);
			assert.ok(match, `unexpected native URL: ${seenUrls[0]}`);
			const diffDays = Math.round((Date.parse(`${match[2]}T00:00:00Z`) - Date.parse(`${match[1]}T00:00:00Z`)) / 86_400_000);
			assert.equal(diffDays, 14, `expected DEFAULT_WINDOW_DAYS=14, got ${diffDays}`);
		} finally {
			globalThis.setTimeout = origSetTimeout;
		}
	});

	it("falls back native DOI lookup to official Europe PMC REST on timeout and 5xx, skips 4xx & caller abort, and filters wrong publisher", async () => {
		setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
		setPreprintRequestTimeoutForTests(40);

		// 1. Timeout -> Europe PMC fallback (resultType=core, SRC:PPR AND DOI:"...")
		const timeoutUrls: URL[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			timeoutUrls.push(url);
			if (url.hostname === "api.biorxiv.org") return hangingFetchResponse(init?.signal);
			return jsonResponse({
				hitCount: 1,
				resultList: {
					result: [{
						id: "PPR9001",
						source: "PPR",
						doi: "10.1101/2025.03.01.123456",
						title: "Fallback <i>bioRxiv</i> DOI",
						authorString: "Ada Lovelace",
						firstPublicationDate: "2025-03-01",
						abstractText: "<p>Resolved via Europe PMC.</p>",
						bookOrReportDetails: { publisher: "bioRxiv" },
					}],
				},
			});
		}) as typeof fetch;

		const fromTimeout = await searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.01.123456" }, "biorxiv");
		assert.equal(timeoutUrls.length, 2);
		assert.equal(timeoutUrls[0]?.hostname, "api.biorxiv.org");
		assert.equal(timeoutUrls[1]?.origin + timeoutUrls[1]?.pathname, `${EUROPE_PMC_REST_BASE}/search`);
		assert.equal(timeoutUrls[1]?.searchParams.get("resultType"), "core");
		assert.equal(timeoutUrls[1]?.searchParams.get("query"), 'SRC:PPR AND DOI:"10.1101/2025.03.01.123456"');
		assert.equal(fromTimeout.searchMode, "doi");
		assert.equal(fromTimeout.returned, 1);
		const timeoutRow = (fromTimeout.results as Array<Record<string, unknown>>)[0]!;
		assert.equal(timeoutRow.title, "Fallback bioRxiv DOI");
		assert.equal(timeoutRow.abstract, "Resolved via Europe PMC.");
		const timeoutProv = fromTimeout.provenance as { resolvedVia?: string; fallbackFrom?: string; endpoints?: string[] };
		assert.equal(timeoutProv.resolvedVia, "europepmc");
		assert.equal(timeoutProv.fallbackFrom, "api.biorxiv.org");
		assert.equal(timeoutProv.endpoints?.length, 2);

		// 2. HTTP 503 -> Europe PMC fallback; filters mismatched publisher row
		setPreprintRequestTimeoutForTests(2_000);
		const srvErrUrls: URL[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			srvErrUrls.push(url);
			if (url.hostname === "api.biorxiv.org") return new Response("Unavailable", { status: 503, statusText: "Service Unavailable" });
			return jsonResponse({
				hitCount: 1,
				resultList: {
					result: [{
						id: "PPR9002",
						source: "PPR",
						doi: "10.1101/2025.03.02.654321",
						title: "Actually medRxiv",
						bookOrReportDetails: { publisher: "medRxiv" },
					}],
				},
			});
		}) as typeof fetch;

		const wrongPub = await searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.02.654321" }, "biorxiv");
		assert.equal(srvErrUrls.length, 2);
		assert.equal(wrongPub.returned, 0);
		assert.equal(wrongPub.totalCount, 0);

		// 3. HTTP 404 -> NO fallback
		let calls404 = 0;
		globalThis.fetch = (async () => {
			calls404 += 1;
			return new Response("Not Found", { status: 404, statusText: "Not Found" });
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.03.000000" }, "biorxiv"),
			(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 404,
		);
		assert.equal(calls404, 1);

		// 4. Caller abort -> NO fallback
		let abortCalls = 0;
		const ac = new AbortController();
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			abortCalls += 1;
			setTimeout(() => ac.abort(new DOMException("stop doi", "AbortError")), 15);
			return hangingFetchResponse(init?.signal);
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.04.000000", signal: ac.signal }, "biorxiv"),
			(err: unknown) => err instanceof Error && err.name === "AbortError" && /stop doi/u.test(err.message),
		);
		assert.equal(abortCalls, 1);

		// 5. Native 503 + fallback 503 -> rethrows original native error (no error swallowing)
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.biorxiv.org") return new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
			return new Response("Unavailable", { status: 503, statusText: "Service Unavailable" });
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.05.000000" }, "biorxiv"),
			(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 502,
		);

		// 6. Caller abort during fallback preserves caller AbortError (not native 502)
		const acDuringFallback = new AbortController();
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.hostname === "api.biorxiv.org") return new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
			setTimeout(() => acDuringFallback.abort(new DOMException("cancelled in fallback", "AbortError")), 15);
			return hangingFetchResponse(init?.signal);
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.03.06.000000", signal: acDuringFallback.signal }, "biorxiv"),
			(err: unknown) => err instanceof Error && err.name === "AbortError" && /cancelled in fallback/u.test(err.message),
		);
	});

	it("falls back date-only window timeout (without category=/recent_count=) to Europe PMC, keeping category=/recent_count= native", async () => {
		setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
		setPreprintRequestTimeoutForTests(40);

		const windowUrls: URL[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			windowUrls.push(url);
			if (url.hostname === "api.biorxiv.org") return hangingFetchResponse(init?.signal);
			return jsonResponse({
				hitCount: 2,
				resultList: {
					result: [
						{
							id: "PPR801",
							source: "PPR",
							doi: "10.1101/2025.03.02.800001",
							title: "Window fallback medRxiv",
							firstPublicationDate: "2025-03-02",
							bookOrReportDetails: { publisher: "medRxiv" },
						},
					],
				},
			});
		}) as typeof fetch;

		const res = await searchPreprints({ source: "medrxiv", query: "2025-03-01..2025-03-10", limit: 1 }, "medrxiv");
		assert.equal(windowUrls.length, 2);
		assert.equal(windowUrls[1]?.searchParams.get("query"), "SRC:PPR AND PUBLISHER:medRxiv AND FIRST_PDATE:[2025-03-01 TO 2025-03-10]");
		assert.equal(res.searchMode, "native-window");
		assert.equal(res.returned, 1);
		assert.equal(res.totalCount, 2);
		assert.equal(res.hasMore, true);
		const prov = res.provenance as { resolvedVia?: string; fallbackFrom?: string };
		assert.equal(prov.resolvedVia, "europepmc");
		assert.equal(prov.fallbackFrom, "api.biorxiv.org");

		// category= must NOT fall back on timeout
		let catCalls = 0;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			catCalls += 1;
			return hangingFetchResponse(init?.signal);
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "2025-03-01..2025-03-10 category=genomics" }, "biorxiv"),
			(err: unknown) => err instanceof Error && err.name === "TimeoutError" && /biorxiv isteği zaman aşımına uğradı/u.test(err.message),
		);
		assert.equal(catCalls, 1);

		// recent_count= must NOT fall back on timeout
		let recentCalls = 0;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			recentCalls += 1;
			return hangingFetchResponse(init?.signal);
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "recent_count=5" }, "biorxiv"),
			(err: unknown) => err instanceof Error && err.name === "TimeoutError",
		);
		assert.equal(recentCalls, 1);
	});

	it("batch-discovery tightens defaultFrom to biorxiv=2013 and medrxiv=2019", async (t) => {
		const ws = mkdtempSync(join(tmpdir(), "katip-biorxiv-defaultfrom-"));
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const seen2025: Array<{ source: string; query: string }> = [];
		await runBatchDiscovery(
			{
				workspace: ws,
				slug: "default-from-2025",
				englishQuery: "crispr editing",
				turkishDirect: "crispr duzenleme",
				channels: ["biorxiv", "medrxiv", "pubmed"],
				yearTo: 2025,
			},
			{
				searchFn: async (params) => {
					seen2025.push({ source: params.source, query: params.query });
					return { totalCount: 0, results: [] };
				},
			},
		);

		assert.equal(seen2025.find((s) => s.source === "biorxiv")?.query, "crispr editing date_from=2013-01-01 date_to=2025-12-31");
		assert.equal(seen2025.find((s) => s.source === "medrxiv")?.query, "crispr editing date_from=2019-01-01 date_to=2025-12-31");
		assert.equal(seen2025.find((s) => s.source === "pubmed")?.query, "crispr editing date_from=1900/01/01 date_to=2025/12/31");

		const seen2016: Array<{ source: string; query: string }> = [];
		await runBatchDiscovery(
			{
				workspace: ws,
				slug: "default-from-2016",
				englishQuery: "crispr editing",
				turkishDirect: "crispr duzenleme",
				channels: ["biorxiv", "medrxiv"],
				yearTo: 2016,
			},
			{
				searchFn: async (params) => {
					seen2016.push({ source: params.source, query: params.query });
					return { totalCount: 0, results: [] };
				},
			},
		);

		assert.equal(seen2016.find((s) => s.source === "biorxiv")?.query, "crispr editing date_from=2013-01-01 date_to=2016-12-31");
		assert.equal(seen2016.find((s) => s.source === "medrxiv")?.query, "crispr editing date_from=2016-01-01 date_to=2016-12-31");
	});
});
