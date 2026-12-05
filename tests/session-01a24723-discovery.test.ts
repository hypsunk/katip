import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";

import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import {
	REQUEST_TIMEOUT_MS as PREPRINT_REQUEST_TIMEOUT_MS,
	searchPreprints,
	setPreprintRequestTimeoutForTests,
} from "../extensions/research-tools/databases/science-database-preprints.js";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { DEFAULT_CHANNEL_TIMEOUT_MS } from "../extensions/research-tools/engine/batch-discovery-routing.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const ROOT = resolve(import.meta.dirname, "..");
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	setPreprintRequestTimeoutForTests();
	setEuropePmcTransportForTests({});
});

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-01a24723-disc-"));
}

describe("session 01a24723 — Groups B + E discovery, preprints & prompts regressions", () => {
	it("ISS-13: preview header reports actual emitted row count when 1500-byte cap stops before 15 rows", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const discovery = await runBatchDiscovery(
			{
				workspace: ws,
				slug: "osteoporoz-preview-cap",
				englishQuery: "osteoporosis therapy 2027",
				turkishDirect: "kemik erimesi tedavisi",
				channels: ["openalex", "semanticscholar", "dergipark", "trdizin", "yoktez", "harman"],
			},
			{
				searchFn: async (params) => {
					if (params.source === "openalex" && params.query.includes("semantic:")) {
						return {
							totalCount: 25,
							results: Array.from({ length: 20 }, (_, i) => ({
								title: `Comprehensive Multicenter Randomized Osteoporosis Fracture Prevention Trial Cohort Number ${i + 1}`,
								authors: [`Researcher${i + 1}, A.`],
								year: 2026 - (i % 3),
								doi: `10.1016/j.bone.2026.1172${String(i + 10).padStart(2, "0")}.longid`,
								abstract: "Osteoporosis therapy reduces vertebral fracture risk across postmenopausal cohorts.",
							})),
						};
					}
					if (params.source === "semanticscholar") {
						return {
							totalCount: 20,
							results: Array.from({ length: 20 }, (_, i) => ({
								title: `Comprehensive Multicenter Randomized Osteoporosis Fracture Prevention Trial Cohort Number ${i + 1}`,
								authors: [`Researcher${i + 1}, A.`],
								year: 2026 - (i % 3),
								doi: `10.1016/j.bone.2026.1172${String(i + 10).padStart(2, "0")}.longid`,
							})),
						};
					}
					return { totalCount: 0, results: [] };
				},
			},
		);

		assert.equal(discovery.inventory.records.length, 20);
		const previewStart = discovery.summaryText.indexOf("TR kanalları:");
		const previewEnd = discovery.summaryText.indexOf("\nSonraki adım:");
		assert.ok(previewStart >= 0 && previewEnd > previewStart);
		const previewSlice = discovery.summaryText.slice(previewStart, previewEnd);
		assert.ok(
			Buffer.byteLength(previewSlice, "utf8") <= 1500,
			`preview slice exceeded 1500 bytes: ${Buffer.byteLength(previewSlice, "utf8")}`,
		);

		const headerMatch = previewSlice.match(/Ön sıralanan ilk (\d+)\/(\d+) kayıt:/u);
		assert.ok(headerMatch, `missing preview header in:\n${previewSlice}`);
		const headerShown = Number(headerMatch[1]);
		const headerTotal = Number(headerMatch[2]);
		const emittedRows = previewSlice.split("\n").filter((line) => /^R\d+:\s/u.test(line));

		assert.equal(headerTotal, 20);
		assert.ok(emittedRows.length > 0 && emittedRows.length < 15, `expected truncation below 15 rows, got ${emittedRows.length}`);
		assert.equal(headerShown, emittedRows.length, `header claimed ${headerShown} rows but emitted ${emittedRows.length}`);
	});

	it("ISS-13: preview header stays exact and <= 1500 bytes when no TR channels are present", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const discovery = await runBatchDiscovery(
			{
				workspace: ws,
				slug: "no-tr-preview-cap",
				englishQuery: "osteoporosis romosozumab",
				turkishDirect: "osteoporoz romosozumab",
				channels: ["crossref"],
			},
			{
				searchFn: async (params) => {
					if (params.query.startsWith("osteoporosis")) {
						return {
							totalCount: 18,
							results: Array.from({ length: 18 }, (_, i) => ({
								title: `Longitudinal Romosozumab Sequential Antiresorptive Therapy Study Protocol Identifier ${i + 1}`,
								year: 2025,
								doi: `10.1000/osteoporosis.romosozumab.protocol.2025.${String(i + 1).padStart(4, "0")}`,
							})),
						};
					}
					return { totalCount: 0, results: [] };
				},
			},
		);

		assert.equal(discovery.summaryText.includes("TR kanalları:"), false);
		const headerStart = discovery.summaryText.indexOf("Ön sıralanan ilk ");
		const previewEnd = discovery.summaryText.indexOf("\nSonraki adım:");
		assert.ok(headerStart >= 0 && previewEnd > headerStart);
		const previewSlice = discovery.summaryText.slice(headerStart, previewEnd);
		assert.ok(Buffer.byteLength(previewSlice, "utf8") <= 1500);

		const match = previewSlice.match(/^Ön sıralanan ilk (\d+)\/18 kayıt:/u);
		assert.ok(match);
		const emittedRows = previewSlice.split("\n").filter((line) => /^R\d+:\s/u.test(line));
		assert.ok(emittedRows.length < 15);
		assert.equal(Number(match[1]), emittedRows.length);
	});

	it("ISS-13: summarizeChannelStats reports partial error/block counts and concise primary reasons instead of bare 'kısmi hata ile tamamlandı'", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const result = await runBatchDiscovery(
			{
				workspace: ws,
				slug: "partial-channel-reasons",
				englishQuery: "osteoporosis therapy",
				extraEnglishQueries: ["bone density romosozumab", "fracture prevention"],
				turkishDirect: "osteoporoz tedavisi",
				turkishSynonym: "kemik erimesi",
				channels: ["biorxiv", "trdizin", "pubmed", "medrxiv", "core"],
			},
			{
				channelTimeoutMs: 40,
				searchFn: async (params) => {
					// biorxiv: 2 ok + 1 timeout -> status "ok", exposes 1/3 sorgu + timeout reason
					if (params.source === "biorxiv") {
						if (params.query === "fracture prevention") {
							return await new Promise<Record<string, unknown>>(() => {});
						}
						return {
							totalCount: 1,
							results: [{ title: `bioRxiv hit ${params.query}`, doi: `10.1101/${params.query.replace(/\s+/g, ".")}`, year: 2025 }],
						};
					}
					// trdizin: 1 ok + 1 error + 1 blocked -> exposes BOTH partial error & partial block
					if (params.source === "trdizin") {
						if (params.query === "osteoporoz tedavisi") throw new Error("HTTP 503 Service Unavailable.");
						if (params.query === "kemik erimesi") return { blocked: true, reason: "Cloudflare challenge" };
						return { totalCount: 1, results: [{ title: "TR Dizin Osteoporoz", year: 2024 }] };
					}
					// pubmed: 3/3 errors (2 identical, 1 distinct) -> status "error", primary reason is the 2x error
					if (params.source === "pubmed") {
						if (params.query === "fracture prevention") throw new Error("transient DNS glitch");
						throw new Error("HTTP 429 rate limit exceeded.");
					}
					// medrxiv: 2 empty + 1 error -> status "empty", exposes 1/3 sorgu + reason
					if (params.source === "medrxiv") {
						if (params.query === "fracture prevention") throw new Error("upstream gateway reset");
						return { totalCount: 0, results: [] };
					}
					// core: single query error -> no redundant 1/1 prefix
					throw new Error("CORE API 502 bad gateway.");
				},
			},
		);

		const bio = result.inventory.channelStats.find((s) => s.channel === "biorxiv")!;
		assert.equal(bio.status, "ok");
		assert.equal(bio.returned, 2);
		assert.notEqual(bio.detail, "kısmi hata ile tamamlandı");
		assert.match(bio.detail, /kısmi hata: 1\/3 sorgu — biorxiv kanalı zaman aşımına uğradı \(40 ms\)/u);

		const tr = result.inventory.channelStats.find((s) => s.channel === "trdizin")!;
		assert.equal(tr.status, "ok");
		assert.match(tr.detail, /kısmi hata: 1\/3 sorgu — HTTP 503 Service Unavailable/u);
		assert.match(tr.detail, /kısmi engel: 1\/3 sorgu — Cloudflare challenge/u);

		const pm = result.inventory.channelStats.find((s) => s.channel === "pubmed")!;
		assert.equal(pm.status, "error");
		assert.equal(pm.returned, 0);
		assert.equal(pm.detail, "3/3 sorgu hata: HTTP 429 rate limit exceeded");

		const med = result.inventory.channelStats.find((s) => s.channel === "medrxiv")!;
		assert.equal(med.status, "empty");
		assert.equal(med.returned, 0);
		assert.match(med.detail, /kısmi hata: 1\/3 sorgu — upstream gateway reset/u);

		const core = result.inventory.channelStats.find((s) => s.channel === "core")!;
		assert.equal(core.status, "error");
		assert.equal(core.detail, "CORE API 502 bad gateway");
	});

	it("ISS-13: preprint REQUEST_TIMEOUT_MS stays strictly below 22s discovery timeout and cleans up AbortSignal on both native & Europe PMC paths", async () => {
		assert.ok(
			PREPRINT_REQUEST_TIMEOUT_MS > 0 && PREPRINT_REQUEST_TIMEOUT_MS < DEFAULT_CHANNEL_TIMEOUT_MS,
			`expected preprint timeout (${PREPRINT_REQUEST_TIMEOUT_MS}) < channel timeout (${DEFAULT_CHANNEL_TIMEOUT_MS})`,
		);

		// 1. Pre-aborted signal makes zero fetch calls
		const preAborted = new AbortController();
		preAborted.abort(new DOMException("cancelled before start", "AbortError"));
		let fetchCalls = 0;
		globalThis.fetch = (async () => {
			fetchCalls += 1;
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch;
		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.01.01.000001", signal: preAborted.signal }, "biorxiv"),
			/cancelled before start/u,
		);
		await assert.rejects(
			() => searchPreprints({ source: "medrxiv", query: "osteoporosis therapy", signal: preAborted.signal }, "medrxiv"),
			/cancelled before start/u,
		);
		assert.equal(fetchCalls, 0);

		// 2. Native api.biorxiv.org path times out cleanly inside client and removes parent abort listener
		setPreprintRequestTimeoutForTests(35);
		const parentNative = new AbortController();
		let addedListeners = 0;
		let removedListeners = 0;
		const origAdd = parentNative.signal.addEventListener.bind(parentNative.signal);
		const origRemove = parentNative.signal.removeEventListener.bind(parentNative.signal);
		parentNative.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
			addedListeners += 1;
			return origAdd(...args);
		}) as AbortSignal["addEventListener"];
		parentNative.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
			removedListeners += 1;
			return origRemove(...args);
		}) as AbortSignal["removeEventListener"];

		let nativeSignal: AbortSignal | undefined;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			nativeSignal = init?.signal ?? undefined;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new DOMException("aborted", "AbortError")), { once: true });
			});
		}) as typeof fetch;

		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "10.1101/2025.01.01.000001", signal: parentNative.signal }, "biorxiv"),
			(err: unknown) =>
				err instanceof Error
				&& err.name === "TimeoutError"
				&& /biorxiv isteği zaman aşımına uğradı \(35 ms\)/u.test(err.message),
		);
		assert.equal(nativeSignal?.aborted, true);
		assert.equal(parentNative.signal.aborted, false);
		assert.equal(addedListeners, removedListeners, "parent AbortSignal listener must be removed after timeout");

		// 3. Europe PMC topic path also enforces preprint timeout below outer discovery channel timeout
		setEuropePmcTransportForTests({ timeoutMs: 5_000, retryDelayMs: 1_000 });
		setPreprintRequestTimeoutForTests(40);
		let topicSignal: AbortSignal | undefined;
		let topicAttempts = 0;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			topicAttempts += 1;
			topicSignal = init?.signal ?? undefined;
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new DOMException("aborted", "AbortError")), { once: true });
			});
		}) as typeof fetch;

		const started = Date.now();
		await assert.rejects(
			() => searchPreprints({ source: "medrxiv", query: "osteoporosis therapy" }, "medrxiv"),
			(err: unknown) =>
				err instanceof Error
				&& err.name === "TimeoutError"
				&& /medrxiv \(Europe PMC\) isteği zaman aşımına uğradı \(40 ms\)/u.test(err.message),
		);
		assert.ok(Date.now() - started < 1_000, "topic request must abort promptly without retrying past preprint timeout");
		assert.equal(topicAttempts, 1, "timed-out topic signal must stop Europe PMC retry loop");
		assert.equal(topicSignal?.aborted, true);

		// 4. Caller abort on topic path preserves caller error (not rewritten as TimeoutError)
		setPreprintRequestTimeoutForTests(5_000);
		const callerAbort = new AbortController();
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) =>
			await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new DOMException("aborted", "AbortError")), { once: true });
				setTimeout(() => callerAbort.abort(new DOMException("user stopped", "AbortError")), 15);
			})) as typeof fetch;

		await assert.rejects(
			() => searchPreprints({ source: "biorxiv", query: "osteoporosis therapy", signal: callerAbort.signal }, "biorxiv"),
			(err: unknown) => err instanceof Error && err.name === "AbortError" && /user stopped/u.test(err.message),
		);
	});

	it("ISS-15: .katip/SYSTEM.md gates alphaXiv account tools on login/active list and prompts/arastir.md documents overwrite: true + optional readFullTextIds with LF endings", () => {
		const systemMd = readFileSync(join(ROOT, ".katip", "SYSTEM.md"), "utf8");
		assert.equal(systemMd.includes("\r"), false, ".katip/SYSTEM.md must use LF endings");
		const line13 = systemMd.split("\n")[12] ?? "";
		assert.match(line13, /yalnızca alphaXiv oturumu açıksa/u);
		assert.match(line13, /aktif araç listesinde kayıtlıysa/u);
		for (const tool of ["alpha_search", "alpha_get_paper", "alpha_ask_paper", "alpha_read_code"]) {
			assert.ok(line13.includes(`\`${tool}\``), `.katip/SYSTEM.md line 13 should still reference ${tool}`);
		}

		const arastirMd = readFileSync(join(ROOT, "prompts", "arastir.md"), "utf8");
		assert.equal(arastirMd.includes("\r"), false, "prompts/arastir.md must use LF endings");
		assert.match(arastirMd, /"overwrite"\?:\s*true/u);
		assert.match(arastirMd, /-2` soneki üretmeden.*`overwrite:\s*true`/u);
		const step4Read = arastirMd.split("\n")[40] ?? "";
		const step5Read = arastirMd.split("\n")[56] ?? "";
		assert.match(step4Read, /readFullTextIds.*isteğe bağlı/u);
		assert.match(step5Read, /readFullTextIds.*isteğe bağlı/u);
		assert.match(step5Read, /abstract_only/u);
	});
});
