import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { acquireFileLock } from "../extensions/research-tools/databases/fs-lock.js";

import { INVENTORY_SCHEMA_VERSION, extractCanonicalRow, type CanonicalRecord, type QueryLogEntry, type ResearchInventory } from "../scripts/lib/research/index.mjs";
import { fetchSemanticScholar, isSemanticScholarCoolingDown, ScienceDatabaseRequestError, SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_ANON_MS, SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_KEYED_MS } from "../extensions/research-tools/databases/science-database-http.js";
import { extractArxivIdFromOpenAlexWork, extractArxivIdFromRecord, extractArxivIdFromUrl, OPENALEX_ARXIV_BATCH_SIZE, OPENALEX_ARXIV_SOURCE_ID, resolveArxivDoi, resolveArxivDoisBatch, S2_BATCH_SIZE } from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import { fetchScidbViaBrowser, ScidbBrowserError, scidbBrowserEnabled, waitForChallenge, type CdpSocket } from "../extensions/research-tools/databases/scidb-browser.js";
import { getPersistedSciDbInfraBlock, SCIDB_MIRROR_INFRA_BLOCK_TTL_MS, SCIDB_OFFICIAL_MIRRORS } from "../extensions/research-tools/databases/scidb-mirrors.js";
import { isScidbInfraBlocked, resetSciDbTransportForTests, SCIDB_REQUEST_TIMEOUT_MS, SciDbBlockedError, searchSciDb, setSciDbBrowserHooksForTests, setSciDbTransportHooksForTests } from "../extensions/research-tools/databases/science-database-scidb.js";
import { OPENALEX_BATCH_SELECT_FIELDS, summarizeAccessChannelStats } from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { isSciDbSkippedByEnv, reconcileWaveA, reconcileWaveB, SCIDB_COLD_FIRST_DOI_TIMEOUT_MS, SCIDB_PER_DOI_TIMEOUT_MS, SCIDB_STAGE_BUDGET_MS } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";

const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["SEMANTIC_SCHOLAR_API_KEY", "KATIP_NO_REQUEST_PACING", "KATIP_SKIP_SCIDB", "KATIP_SCIDB_BROWSER", "KATIP_SCIDB_PROBE", "ANNAS_ARCHIVE_MIRROR", "ANNAS_ARCHIVE_COOKIE", "OPENALEX_API_KEY", "OPENALEX_MAILTO", "KATIP_HOME", "KATIP_CHROME_PATH"] as const;

function snapshotEnv(): void {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const val = savedEnv[key];
		if (val === undefined) delete process.env[key];
		else process.env[key] = val;
	}
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function s2StatePath(apiKey?: string): string {
	const bucket = createHash("sha256").update(apiKey ?? "anonymous").digest("hex");
	return join(tmpdir(), "katip-semantic-scholar", `${bucket}.json`);
}

function makeRecord(overrides: Partial<CanonicalRecord> & { title: string }): CanonicalRecord {
	const base = extractCanonicalRow(
		{ title: overrides.title, doi: overrides.doi ?? undefined, year: overrides.year ?? 2025, authors: overrides.authors ?? [] },
		overrides.sources?.[0] ?? "openalex",
	);
	return { ...base, ...overrides };
}

function writeInventory(workspace: string, slug: string, records: CanonicalRecord[]): void {
	const drafts = join(workspace, "outputs", ".drafts");
	mkdirSync(drafts, { recursive: true });
	const now = new Date().toISOString();
	const inv: ResearchInventory = {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		topic: slug,
		createdAt: now,
		updatedAt: now,
		queries: { englishQuery: "test query", turkishDirect: "test", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [],
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records,
	};
	writeFileSync(join(drafts, `${slug}-inventory.json`), JSON.stringify(inv, null, 2), "utf8");
}

function socketError(code: string): TypeError {
	const err = new TypeError("fetch failed");
	err.cause = Object.assign(new Error(`socket ${code}`), { code });
	return err;
}

async function driveTimers<T>(t: TestContext, promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	try {
		const outcome: { value?: T; error?: unknown } = {};
		let settled = false;
		promise.then(
			(value) => { outcome.value = value; settled = true; },
			(error: unknown) => { outcome.error = error; settled = true; },
		);
		for (let i = 0; i < 4_000 && !settled; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(250);
		}
		if (!settled) throw new Error("Timed out driving fake timers");
		return outcome;
	} finally {
		t.mock.timers.reset();
	}
}

describe("S2 HTTP 429 & OpenAlex/Crossref fallback resilience", () => {
	beforeEach(() => {
		snapshotEnv();
		resetSciDbTransportForTests();
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
		resetSciDbTransportForTests();
		restoreEnv();
	});

	it("publishes 30s keyed / 60s anon cooldown on terminal 429 without Retry-After and fast-fails follow-up calls", async () => {
		delete process.env.KATIP_NO_REQUEST_PACING;
		assert.equal(SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_KEYED_MS, 30_000);
		assert.equal(SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_ANON_MS, 60_000);

		const apiKey = "katip-resilience-keyed-429";
		process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
		const keyedPath = s2StatePath(apiKey);
		rmSync(keyedPath, { force: true });
		try {
			assert.equal(isSemanticScholarCoolingDown(), false);
			let calls = 0;
			globalThis.fetch = (async () => {
				calls += 1;
				return jsonResponse({ message: "Too Many Requests" }, 429);
			}) as typeof fetch;

			await assert.rejects(
				() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=a"), undefined, { maxAttempts: 1 }),
				(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 30_000,
			);
			assert.equal(calls, 1);
			assert.equal(isSemanticScholarCoolingDown(), true);

			// Follow-up fast-fails immediately with 0 network calls because 30s > maxRetryWaitMs (8s).
			await assert.rejects(
				() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=b")),
				(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && (err.retryAfterMs ?? 0) > 20_000,
			);
			assert.equal(calls, 1);
		} finally {
			rmSync(keyedPath, { force: true });
		}

		// Anonymous bucket gets 60s terminal cooldown.
		delete process.env.SEMANTIC_SCHOLAR_API_KEY;
		const anonPath = s2StatePath(undefined);
		rmSync(anonPath, { force: true });
		try {
			globalThis.fetch = (async () => jsonResponse({ message: "Too Many Requests" }, 429)) as typeof fetch;
			await assert.rejects(
				() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=anon"), undefined, { maxAttempts: 1 }),
				(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 60_000,
			);
			assert.equal(isSemanticScholarCoolingDown(), true);
			assert.equal(isSemanticScholarCoolingDown(Date.now() + 61_000), false);
			process.env.KATIP_NO_REQUEST_PACING = "1";
			assert.equal(isSemanticScholarCoolingDown(), false);
		} finally {
			rmSync(anonPath, { force: true });
		}
	});

	it("adds 0-250ms jitter to S2 exponential backoff on non-terminal 429", async (t) => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		const origRandom = Math.random;
		Math.random = () => 0.8; // floor(0.8 * 251) = 200ms jitter
		t.after(() => { Math.random = origRandom; });

		const starts: number[] = [];
		globalThis.fetch = (async () => {
			starts.push(Date.now());
			if (starts.length === 1) return jsonResponse({ message: "rate limited" }, 429);
			return jsonResponse({ ok: true });
		}) as typeof fetch;

		const outcome = await driveTimers(
			t,
			fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=jitter"), undefined, {
				maxAttempts: 2,
				baseRetryDelayMs: 1_000,
				maxRetryWaitMs: 8_000,
			}),
		);
		assert.equal(outcome.error, undefined, String(outcome.error));
		assert.equal(starts.length, 2);
		const wait = starts[1]! - starts[0]!;
		assert.ok(wait >= 1_200 && wait <= 1_500, `expected jittered backoff >=1200ms, got ${wait}ms`);
	});

	it("checks AbortSignal inside acquireQuotaLock retry loop instead of blocking 60s", async () => {
		delete process.env.KATIP_NO_REQUEST_PACING;
		const apiKey = "katip-resilience-lock-abort";
		process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
		const statePath = s2StatePath(apiKey);
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(statePath, JSON.stringify({ lastStartedAt: 0, cooldownUntil: 0 }), "utf8");
		const release = await acquireFileLock(statePath, { staleMs: 30_000 });
		try {
			const ac = new AbortController();
			setTimeout(() => ac.abort(Object.assign(new Error("cancelled while waiting for lock"), { name: "AbortError" })), 60);
			const t0 = Date.now();
			await assert.rejects(
				() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=locked"), ac.signal),
				(err: unknown) => err instanceof Error && err.name === "AbortError",
			);
			const elapsed = Date.now() - t0;
			assert.ok(elapsed < 2_000, `expected prompt abort under ELOCKED, got ${elapsed}ms`);
		} finally {
			await release().catch(() => {});
			rmSync(statePath, { force: true });
		}
	});

	it("resolveArxivDoisBatch uses S2_BATCH_SIZE=100, breaks immediately on 429/403, routes remaining DOIs to OpenAlex batch (50/chunk), and keeps S2 429 note on unresolved DOIs", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		assert.equal(S2_BATCH_SIZE, 100);
		assert.equal(OPENALEX_ARXIV_BATCH_SIZE, 50);

		const s2Chunks: number[] = [];
		const oaChunkUrls: URL[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] };
				const ids = body.ids ?? [];
				s2Chunks.push(ids.length);
				if (s2Chunks.length === 1) {
					return jsonResponse(ids.map((id, i) => ({
						externalIds: { DOI: id.replace(/^DOI:/, ""), ...(i === 0 ? { ArXiv: "2401.00001" } : {}) },
					})));
				}
				return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
			}
			if (url.hostname === "api.openalex.org") {
				oaChunkUrls.push(url);
				assert.equal(url.searchParams.get("select"), "doi,ids,locations");
				return jsonResponse({
					results: [
						{
							doi: "https://doi.org/10.1000/d-100",
							locations: [{ landing_page_url: "http://arxiv.org/abs/2402.11111", source: { id: OPENALEX_ARXIV_SOURCE_ID } }],
						},
						{
							doi: "https://doi.org/10.1000/d-101",
							locations: [{ pdf_url: "https://arxiv.org/pdf/2402.22222.pdf" }],
						},
						{
							doi: "https://doi.org/10.1000/d-155",
							locations: [{ id: "pmh:oai:arXiv.org:2402.33333", source: { id: OPENALEX_ARXIV_SOURCE_ID } }],
						},
					],
				});
			}
			throw new Error(`unexpected host: ${url.hostname}`);
		}) as typeof fetch;

		// 210 DOIs -> chunk 0 (100 ok), chunk 1 (100 -> 429), chunk 2 (10) MUST NOT hit S2!
		// Remaining 110 DOIs -> OpenAlex chunks of 50, 50, 10 (3 GETs).
		const dois = Array.from({ length: 210 }, (_, i) => `10.1000/d-${i}`);
		const map = await resolveArxivDoisBatch(dois, { maxAttempts: 1, baseRetryDelayMs: 0 });
		assert.deepEqual(s2Chunks, [100, 100], "must break immediately on 429 without sending chunk 3 to S2");
		assert.equal(oaChunkUrls.length, 3, "110 fallback DOIs must split into 50+50+10 OpenAlex GETs");
		assert.deepEqual(map.get("10.1000/d-0"), { status: "found", arxivId: "2401.00001", method: "semanticscholar-batch" });
		assert.deepEqual(map.get("10.1000/d-100"), { status: "found", arxivId: "2402.11111", method: "openalex-batch" });
		assert.deepEqual(map.get("10.1000/d-101"), { status: "found", arxivId: "2402.22222", method: "openalex-batch" });
		assert.deepEqual(map.get("10.1000/d-155"), { status: "found", arxivId: "2402.33333", method: "openalex-batch" });

		const unresolved = map.get("10.1000/d-102");
		assert.equal(unresolved?.status, "error", "unresolved DOI after S2 429 must stay error, not false not_found");
		assert.equal(unresolved?.method, "semanticscholar-batch");
		assert.match(unresolved?.error ?? "", /429/);

		// HTTP 403 also breaks immediately and falls back to OpenAlex.
		let s2Calls403 = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") {
				s2Calls403 += 1;
				return jsonResponse({ message: "Forbidden" }, 403);
			}
			return jsonResponse({
				results: [{ doi: "https://doi.org/10.1000/f-0", locations: [{ landing_page_url: "https://arxiv.org/html/2403.00001v2" }] }],
			});
		}) as typeof fetch;
		const dois403 = Array.from({ length: 120 }, (_, i) => `10.1000/f-${i}`);
		const map403 = await resolveArxivDoisBatch(dois403, { maxAttempts: 1 });
		assert.equal(s2Calls403, 1);
		assert.deepEqual(map403.get("10.1000/f-0"), { status: "found", arxivId: "2403.00001v2", method: "openalex-batch" });
		assert.equal(map403.get("10.1000/f-1")?.status, "error");
	});

	it("single-DOI resolveArxivDoi falls back to OpenAlex work and Crossref has-preprint on S2 429 and cooldown", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		process.env.OPENALEX_API_KEY = "oa-secret-xyz";
		const fetchedIds: string[] = [];
		const fakeArxiv = async (id: string) => {
			fetchedIds.push(id);
			return { schema: "katip.scienceDatabaseSearch.v1", source: "arxiv", returned: 1, results: [{ arxiv_id: id }], provenance: { endpoints: [`https://export.arxiv.org/api/query?id_list=${id}`] } };
		};

		// 1. S2 429 -> OpenAlex work hit (scrubs api_key from endpoint provenance)
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({ message: "429" }, 429, { "retry-after": "0" });
			if (url.hostname === "api.openalex.org") {
				return jsonResponse({
					doi: "https://doi.org/10.1000/oa-hit",
					locations: [{ landing_page_url: "https://arxiv.org/abs/2404.12345v1", source: { id: OPENALEX_ARXIV_SOURCE_ID } }],
				});
			}
			throw new Error(`unexpected ${url.href}`);
		}) as typeof fetch;
		const oaRes = await resolveArxivDoi({ query: "10.1000/oa-hit" }, "10.1000/oa-hit", fakeArxiv);
		assert.deepEqual(oaRes.resolution, { doi: "10.1000/oa-hit", arxivId: "2404.12345v1", method: "openalex", fallbackFrom: "semanticscholar" });
		const oaEndpoints = (oaRes.provenance as { endpoints: string[] }).endpoints;
		assert.equal(oaEndpoints.some((e) => e.includes("oa-secret-xyz")), false, "must redact api_key");

		// 2. S2 429 -> OpenAlex miss -> Crossref relation["has-preprint"] hit
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({ message: "429" }, 429, { "retry-after": "0" });
			if (url.hostname === "api.openalex.org") return jsonResponse({ doi: "https://doi.org/10.1000/cr-hit", locations: [] });
			if (url.hostname === "api.crossref.org") {
				return jsonResponse({
					message: {
						DOI: "10.1000/cr-hit",
						relation: { "has-preprint": [{ "id-type": "doi", id: "10.48550/arXiv.2405.54321" }] },
					},
				});
			}
			throw new Error(`unexpected ${url.href}`);
		}) as typeof fetch;
		const crRes = await resolveArxivDoi({ query: "10.1000/cr-hit" }, "10.1000/cr-hit", fakeArxiv);
		assert.deepEqual(crRes.resolution, { doi: "10.1000/cr-hit", arxivId: "2405.54321", method: "crossref", fallbackFrom: "semanticscholar" });

		// 3. Active S2 cooldown skips calling api.semanticscholar.org completely
		delete process.env.KATIP_NO_REQUEST_PACING;
		const apiKey = "katip-resilience-single-cd";
		process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
		const statePath = s2StatePath(apiKey);
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(statePath, JSON.stringify({ lastStartedAt: Date.now(), cooldownUntil: Date.now() + 45_000 }), "utf8");
		try {
			let s2Hits = 0;
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = new URL(String(input));
				if (url.hostname === "api.semanticscholar.org") { s2Hits += 1; return jsonResponse({}, 429); }
				if (url.hostname === "api.openalex.org") return jsonResponse({ doi: "https://doi.org/10.1000/cd-hit", locations: [{ pdf_url: "https://arxiv.org/pdf/2406.00009.pdf" }] });
				return jsonResponse({}, 404);
			}) as typeof fetch;
			const cdRes = await resolveArxivDoi({ query: "10.1000/cd-hit" }, "10.1000/cd-hit", fakeArxiv);
			assert.equal(s2Hits, 0);
			assert.equal((cdRes.resolution as { arxivId: string }).arxivId, "2406.00009");

			// Pre-aborted signal during active cooldown rejects with AbortError, not HTTP 429.
			const abortedCtrl = new AbortController();
			abortedCtrl.abort(Object.assign(new Error("user cancelled"), { name: "AbortError" }));
			await assert.rejects(
				() => resolveArxivDoi({ query: "10.1000/cd-abort", signal: abortedCtrl.signal }, "10.1000/cd-abort", fakeArxiv),
				(err: unknown) => err instanceof Error && err.name === "AbortError",
			);
		} finally {
			rmSync(statePath, { force: true });
		}
		assert.deepEqual(fetchedIds, ["2404.12345v1", "2405.54321", "2406.00009"]);
	});

	it("extractArxivIdFromUrl / extractArxivIdFromOpenAlexWork parse all arXiv forms and batch-reconcile harvests before S2", async (t) => {
		assert.equal(extractArxivIdFromUrl("http://arxiv.org/abs/1706.03762"), "1706.03762");
		assert.equal(extractArxivIdFromUrl("https://export.arxiv.org/pdf/2401.12345V2.pdf"), "2401.12345v2");
		assert.equal(extractArxivIdFromUrl("https://arxiv.org/html/hep-th/9901001v1"), "hep-th/9901001v1");
		assert.equal(extractArxivIdFromUrl("https://doi.org/10.48550/arXiv.2312.00007"), "2312.00007");
		assert.equal(extractArxivIdFromUrl("https://example.org/pdf/2401.12345.pdf"), undefined);
		assert.equal(extractArxivIdFromRecord({ openAccessPdf: "https://arxiv.org/pdf/2407.01010.pdf" }), "2407.01010");
		assert.equal(extractArxivIdFromOpenAlexWork({
			locations: [
				{ landing_page_url: "https://publisher.example/paper", source: { id: "https://openalex.org/S1" } },
				{ landing_page_url: "https://arxiv.org/abs/2408.02020", source: { id: OPENALEX_ARXIV_SOURCE_ID } },
			],
		}), "2408.02020");
		assert.equal(OPENALEX_BATCH_SELECT_FIELDS.split(",").includes("locations"), true);

		const ws = mkdtempSync(join(tmpdir(), "katip-s2-harvest-"));
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		writeInventory(ws, "harvest", [
			makeRecord({ recordId: "R1", title: "Has OpenAlex arXiv location", doi: "10.1000/h.1", abstract: null }),
			makeRecord({ recordId: "R2", title: "Has arXiv PDF URL", doi: "10.1000/h.2", openAccessPdf: "https://arxiv.org/pdf/2409.03030.pdf", abstract: null }),
			makeRecord({ recordId: "R3", title: "Needs S2 lookup", doi: "10.1000/h.3", abstract: null }),
		]);

		const events: string[] = [];
		let s2RequestedDois: string[] = [];
		const res = await runBatchReconcile(
			{ workspace: ws, slug: "harvest", skipSciDb: true },
			{
				unpaywallEmail: "",
				alphaSignedIn: false,
				batchOpenAlexLookupFn: async () => {
					events.push("oa:start");
					await new Promise((r) => setTimeout(r, 30));
					events.push("oa:end");
					return [
						{
							doi: "https://doi.org/10.1000/h.1",
							locations: [{ landing_page_url: "http://arxiv.org/abs/2409.01010", source: { id: OPENALEX_ARXIV_SOURCE_ID } }],
						},
					];
				},
				integrityCheckFn: async (params) => {
					events.push("integrity:start");
					return { results: params.query.split(",").map((doi) => ({ doi, status: "clean" })) };
				},
				batchArxivLookupFn: async (dois) => {
					events.push("s2:start");
					s2RequestedDois = [...dois];
					return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
				},
			},
		);
		assert.ok(events.indexOf("integrity:start") < events.indexOf("oa:end"), "integrity must remain parallel with OpenAlex");
		assert.ok(events.indexOf("oa:end") < events.indexOf("s2:start"), "S2 batch must run AFTER OpenAlex enrichment");
		assert.deepEqual(s2RequestedDois, ["10.1000/h.3"], "OpenAlex + record-URL arXiv IDs must skip S2");
		assert.equal(res.inventory.records.find((r) => r.doi === "10.1000/h.1")?.arxivId, "2409.01010");
		assert.equal(res.inventory.records.find((r) => r.doi === "10.1000/h.2")?.arxivId, "2409.03030");
	});
});

describe("SciDB timeout resilience, OA-first ordering, and fail-fast compliance", () => {
	beforeEach(() => {
		snapshotEnv();
		resetSciDbTransportForTests();
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
		resetSciDbTransportForTests();
		restoreEnv();
	});

	it("enforces tighter default budgets and runs Unpaywall before SciDB, skipping OA-resolved DOIs", async () => {
		assert.equal(SCIDB_STAGE_BUDGET_MS, 30_000);
		assert.equal(SCIDB_COLD_FIRST_DOI_TIMEOUT_MS, 10_000);
		assert.equal(SCIDB_PER_DOI_TIMEOUT_MS, 8_000);
		assert.equal(SCIDB_REQUEST_TIMEOUT_MS, 8_000);

		const recs = [
			makeRecord({ recordId: "U1", title: "Gets OA PDF from Unpaywall", doi: "10.1000/uw.1" }),
			makeRecord({ recordId: "U2", title: "Gets OA landing from Unpaywall", doi: "10.1000/uw.2" }),
			makeRecord({ recordId: "U3", title: "Remains closed", doi: "10.1000/uw.3" }),
		];
		const order: string[] = [];
		const scidbQueried: string[] = [];
		await reconcileWaveB({
			records: recs,
			unpaywallEmail: "oa@example.org",
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (params) => {
				order.push(`${params.source}:${params.query}`);
				if (params.source === "unpaywall") {
					await new Promise((r) => setTimeout(r, 15));
					if (params.query === "10.1000/uw.1") return { results: [{ is_oa: true, url_for_pdf: "https://repo.example/u1.pdf" }] };
					if (params.query === "10.1000/uw.2") return { results: [{ is_oa: true, url_for_landing_page: "https://repo.example/u2" }] };
					return { results: [{ is_oa: false }] };
				}
				if (params.source === "scidb") {
					scidbQueried.push(params.query);
					return { mode: "doi", results: [], doiNotInSciDb: true };
				}
				return { results: [] };
			},
		});
		const lastUwIdx = Math.max(...order.map((e, i) => (e.startsWith("unpaywall:") ? i : -1)));
		const firstSciDbIdx = order.findIndex((e) => e.startsWith("scidb:"));
		assert.ok(lastUwIdx < firstSciDbIdx, `Unpaywall must finish before SciDB starts: ${order.join(", ")}`);
		assert.deepEqual(scidbQueried, ["10.1000/uw.3"]);
	});

	it("honors KATIP_SKIP_SCIDB=1|true opt-out in reconcileWaveB and channel stats", async (t) => {
		delete process.env.KATIP_SKIP_SCIDB;
		assert.equal(isSciDbSkippedByEnv(), false);

		for (const val of ["1", "true", "TRUE"]) {
			process.env.KATIP_SKIP_SCIDB = val;
			assert.equal(isSciDbSkippedByEnv(), true);
			let scidbCalls = 0;
			await reconcileWaveB({
				records: [makeRecord({ recordId: "SK1", title: "Closed", doi: "10.1000/sk.1" })],
				unpaywallEmail: "",
				queryLog: [],
				logReceipt: () => undefined,
				searchFn: async (params) => {
					if (params.source === "scidb") scidbCalls += 1;
					return { results: [] };
				},
			});
			assert.equal(scidbCalls, 0);
		}

		const ws = mkdtempSync(join(tmpdir(), "katip-skip-scidb-"));
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		process.env.KATIP_SKIP_SCIDB = "1";
		writeInventory(ws, "skip-env", [makeRecord({ recordId: "S1", title: "Closed Paper", doi: "10.1000/env.1" })]);
		const runRes = await runBatchReconcile(
			{ workspace: ws, slug: "skip-env" },
			{
				unpaywallEmail: "",
				alphaSignedIn: false,
				batchOpenAlexLookupFn: async () => [],
				batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found", method: "semanticscholar-batch" }])),
				integrityCheckFn: async (p) => ({ results: p.query.split(",").map((doi) => ({ doi, status: "clean" })) }),
				searchFn: async (p) => {
					if (p.source === "scidb") throw new Error("SciDB should be skipped");
					return { results: [] };
				},
			},
		);
		assert.equal(runRes.inventory.channelStats.find((c) => c.channel === "scidb")?.detail, "SciDB taraması atlandı");
	});

	it("trips SciDB breaker on 1 cold timeout, or 2 consecutive warm timeouts after a prior success", async () => {
		process.env.KATIP_SCIDB_BROWSER = "0";
		const coldRecs = [1, 2, 3].map((n) => makeRecord({ recordId: `C${n}`, title: `Cold ${n}`, doi: `10.1000/cold.${n}` }));
		const coldQueried: string[] = [];
		const coldSum = await reconcileWaveB({
			records: coldRecs,
			unpaywallEmail: "",
			scidbBudgetMs: 1_000,
			scidbColdFirstDoiTimeoutMs: 40,
			scidbPerDoiTimeoutMs: 30,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (p) => {
				if (p.source !== "scidb") return { results: [] };
				coldQueried.push(p.query);
				return await new Promise(() => undefined);
			},
		});
		assert.deepEqual(coldQueried, ["10.1000/cold.1"]);
		assert.equal(coldSum.scidbErrors, 1);
		assert.equal(coldSum.scidbBlocked, 2);
		assert.equal(isScidbInfraBlocked(), true);

		// After a prior success: 1 timeout survives; 2 consecutive timeouts trip breaker.
		resetSciDbTransportForTests();
		const warmRecs = [1, 2, 3, 4, 5].map((n) => makeRecord({ recordId: `W${n}`, title: `Warm ${n}`, doi: `10.1000/warm.${n}` }));
		const warmQueried: string[] = [];
		const warmSum = await reconcileWaveB({
			records: warmRecs,
			unpaywallEmail: "",
			scidbBudgetMs: 1_000,
			scidbColdFirstDoiTimeoutMs: 40,
			scidbPerDoiTimeoutMs: 30,
			queryLog: [],
			logReceipt: () => undefined,
			searchFn: async (p) => {
				if (p.source !== "scidb") return { results: [] };
				warmQueried.push(p.query);
				if (p.query === "10.1000/warm.1") return { mode: "doi", results: [{ pdfUrl: "https://example.org/w1.pdf" }] };
				return await new Promise(() => undefined);
			},
		});
		assert.deepEqual(warmQueried, ["10.1000/warm.1", "10.1000/warm.2", "10.1000/warm.3"]);
		assert.equal(warmSum.scidbFound, 1);
		assert.equal(warmSum.scidbErrors, 2);
		assert.equal(warmSum.scidbBlocked, 2);
		assert.equal(isScidbInfraBlocked(), true);
		const stats = summarizeAccessChannelStats(warmRecs, { unpaywallEmail: "", skipSciDb: false, integrityErrors: 0 });
		assert.match(stats.scidb.detail, /2 hata, 2 devre kesiciyle atlandı/);
	});

	it("short-circuits dead mirror pool after probe (zero re-fetches) and persists 10-min infraBlockedUntil in scidb-mirror.json", async (t) => {
		const home = mkdtempSync(join(tmpdir(), "katip-scidb-home-"));
		t.after(() => rmSync(home, { recursive: true, force: true }));
		process.env.KATIP_HOME = home;
		process.env.KATIP_NO_REQUEST_PACING = "1";
		process.env.KATIP_SCIDB_PROBE = "1";
		process.env.KATIP_SCIDB_BROWSER = "0";
		resetSciDbTransportForTests();

		const fetchedPaths: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			fetchedPaths.push(`${url.host}${url.pathname}`);
			throw socketError("ENOTFOUND");
		}) as typeof fetch;

		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539" }),
			(err: unknown) => err instanceof SciDbBlockedError && err.allMirrorsExhausted === true && err.infraBlocked === true && err.browserAttempted === false,
		);
		// Only the 3 `/scidb` probe requests ran — NO `/scidb/10.1038%2Fnature14539/` re-fetches!
		assert.equal(fetchedPaths.length, SCIDB_OFFICIAL_MIRRORS.length);
		assert.equal(fetchedPaths.every((p) => p.endsWith("/scidb")), true, `expected probe-only paths, got ${fetchedPaths.join(", ")}`);

		const cacheFile = join(home, ".katip", ".state", "scidb-mirror.json");
		assert.equal(existsSync(cacheFile), true);
		const disk = JSON.parse(readFileSync(cacheFile, "utf8")) as { infraBlockedUntil?: number };
		assert.ok(typeof disk.infraBlockedUntil === "number" && disk.infraBlockedUntil > Date.now() + SCIDB_MIRROR_INFRA_BLOCK_TTL_MS - 30_000);
		assert.ok(getPersistedSciDbInfraBlock() !== null);

		// Subsequent searchSciDb call skips immediately with 0 fetch calls.
		const skipped = await searchSciDb({ query: "10.1038/nature14539" });
		assert.equal(fetchedPaths.length, SCIDB_OFFICIAL_MIRRORS.length);
		assert.equal(skipped.skipped, true);
		assert.equal(skipped.infraBlocked, true);

		// Clean reset removes persisted file.
		resetSciDbTransportForTests();
		assert.equal(isScidbInfraBlocked(), false);
		assert.equal(existsSync(cacheFile), false);
	});

	it("uses 1 attempt per mirror on HTTP timeout", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		process.env.KATIP_SCIDB_BROWSER = "0";
		setSciDbTransportHooksForTests({ requestTimeoutMs: 25, retryDelayMs: 0 });
		const seenHosts: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seenHosts.push(new URL(String(input)).host);
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
			});
		}) as typeof fetch;

		await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), SciDbBlockedError);
		assert.equal(seenHosts.length, SCIDB_OFFICIAL_MIRRORS.length, `expected 1 attempt per mirror on timeout, got ${seenHosts.join(", ")}`);
	});

	it("defaults KATIP_SCIDB_BROWSER on, falls through HTTP bot challenge to the browser, and fails manual checks fast without polling", async () => {
		delete process.env.KATIP_SCIDB_BROWSER;
		assert.equal(scidbBrowserEnabled(), true);
		for (const off of ["0", "false", "off", "no"]) {
			process.env.KATIP_SCIDB_BROWSER = off;
			assert.equal(scidbBrowserEnabled(), false, off);
		}
		for (const on of ["1", "true", "yes", "on"]) {
			process.env.KATIP_SCIDB_BROWSER = on;
			assert.equal(scidbBrowserEnabled(), true, on);
		}

		// HTTP bot challenge must not abort before the browser fallback runs.
		delete process.env.KATIP_SCIDB_BROWSER;
		process.env.KATIP_NO_REQUEST_PACING = "1";
		process.env.KATIP_SCIDB_PROBE = "0";
		let browserCalls = 0;
		setSciDbBrowserHooksForTests({
			enabled: () => true,
			fetchViaBrowser: async () => {
				browserCalls += 1;
				throw new ScidbBrowserError("manuel doğrulama", { manualCheckRequired: true });
			},
		});
		globalThis.fetch = (async () =>
			new Response("<html><title>Just a moment...</title><div class=\"cf-turnstile\"></div></html>", { status: 403 })) as typeof fetch;
		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539" }),
			(err: unknown) =>
				err instanceof SciDbBlockedError &&
				err.browserAttempted === true &&
				err.manualCheckRequired === true &&
				err.blockCategory === "bot_challenge" &&
				err.infraBlocked === false &&
				err.allMirrorsExhausted === false &&
				/manuel doğrulama/i.test(err.message) &&
				/scidb:clearance/.test(err.message),
		);
		assert.equal(browserCalls, SCIDB_OFFICIAL_MIRRORS.length);

		// Manual-check snapshot fails fast on the very first eval (never solved).
		let now = 0;
		let evalCount = 0;
		const snapshotSocket = (snapshot: Record<string, unknown>): CdpSocket => ({
			close: () => {},
			send: async (method) => {
				if (method === "Page.navigate") return {};
				evalCount += 1;
				return { result: { value: snapshot } };
			},
		});
		const manualCheckSocket = snapshotSocket({
			title: "DDoS-Guard",
			href: "https://annas-archive.gl/scidb/10.1038/nature14539/",
			readyState: "complete",
			size: 1_800,
			sample: "<div class=\"ddg-captcha-page\">Complete the manual check</div>",
		});
		await assert.rejects(
			() => waitForChallenge(manualCheckSocket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: () => now,
				sleepMs: async (ms) => { now += ms; },
				pollMs: 400,
			}),
			(err: unknown) => err instanceof ScidbBrowserError && err.challengeDetected === true && err.manualCheckRequired === true,
		);
		assert.equal(evalCount, 1);
		assert.equal(now, 400);

		// Body sample Turnstile marker is manual too, even with a neutral title.
		now = 0;
		evalCount = 0;
		const bodyChallengeSocket = snapshotSocket({
			title: "Loading...",
			href: "https://annas-archive.gl/scidb/10.1038/nature14539/",
			readyState: "complete",
			size: 2_400,
			sample: "<div class=\"cf-turnstile\" data-sitekey=\"x\"></div>",
		});
		await assert.rejects(
			() => waitForChallenge(bodyChallengeSocket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: () => now,
				sleepMs: async (ms) => { now += ms; },
				pollMs: 400,
			}),
			(err: unknown) => err instanceof ScidbBrowserError && err.challengeDetected === true && err.manualCheckRequired === true,
		);
		assert.equal(evalCount, 1);

		// DDoS-Guard's auto-passing JS challenge is waited out to the ready budget
		// (no clicking/solving); only then is it reported as challengeDetected.
		now = 0;
		evalCount = 0;
		const jsChallengeSocket = snapshotSocket({
			title: "DDoS-Guard",
			href: "https://annas-archive.gl/.well-known/ddos-guard/js-challenge/",
			readyState: "complete",
			size: 1_800,
		});
		await assert.rejects(
			() => waitForChallenge(jsChallengeSocket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: () => now,
				sleepMs: async (ms) => { now += ms; },
				pollMs: 400,
			}),
			(err: unknown) => err instanceof ScidbBrowserError && err.challengeDetected === true && err.manualCheckRequired === false,
		);
		assert.ok(evalCount > 1, `expected polling before the ready budget, got ${evalCount} eval(s)`);
		assert.ok(now >= 12_000, `expected the ready budget to elapse, got ${now}ms`);
	});

	it("reconcileWaveA pre-extracts arxivId from record url/oaLandingUrl without calling batchArxivLookupFn", async () => {
		const recs = [
			makeRecord({ recordId: "P1", title: "URL arXiv", doi: "10.1000/pre.1", url: "https://arxiv.org/abs/2410.00001" }),
			makeRecord({ recordId: "P2", title: "Landing arXiv", doi: "10.1000/pre.2", oaLandingUrl: "https://arxiv.org/html/2410.00002" }),
			makeRecord({ recordId: "P3", title: "No arXiv", doi: "10.1000/pre.3" }),
		];
		let asked: string[] = [];
		const queryLog: QueryLogEntry[] = [];
		const summary = await reconcileWaveA({
			records: recs,
			attemptedArxivIds: new Set(),
			queryLog,
			searchFn: async () => ({ results: [] }),
			batchArxivLookupFn: async (dois) => {
				asked = [...dois];
				return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
			},
			integrityCheckFn: async (p) => ({ results: p.query.split(",").map((doi) => ({ doi, status: "clean" })) }),
			logReceipt: () => undefined,
		});
		assert.deepEqual(asked, ["10.1000/pre.3"]);
		assert.equal(summary.arxivDoiFound, 2);
		assert.equal(recs[0]!.arxivId, "2410.00001");
		assert.equal(recs[1]!.arxivId, "2410.00002");
	});

	it("aborts scidb-browser launch(signal) promptly without leaking spawned child process or stalling queue", async (t) => {
		const home = mkdtempSync(join(tmpdir(), "katip-scidb-launch-abort-"));
		t.after(() => rmSync(home, { recursive: true, force: true }));
		process.env.KATIP_HOME = home;
		process.env.KATIP_CHROME_PATH = process.execPath;
		globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 80);
		const t0 = Date.now();
		await assert.rejects(
			() => fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1038/nature14539/", { signal: ac.signal }),
			(err: unknown) => err instanceof ScidbBrowserError && err.disconnected === true,
		);
		assert.ok(Date.now() - t0 < 3_000, "aborted launch must exit well under 20s LAUNCH_BUDGET_MS");

		const ac2 = new AbortController();
		setTimeout(() => ac2.abort(), 60);
		const t1 = Date.now();
		await assert.rejects(
			() => fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1038/nature14540/", { signal: ac2.signal }),
			(err: unknown) => err instanceof ScidbBrowserError && err.disconnected === true,
		);
		assert.ok(Date.now() - t1 < 3_000, "queue must not remain blocked after aborted launch");
	});
});
