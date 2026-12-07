import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { acquireFileLock } from "../extensions/research-tools/databases/fs-lock.js";

import {
	buildArxivNotFoundLogEntries,
	formatArxivChannelDetail,
	formatArxivErrorAttribution,
	OPENALEX_ARXIV_SOURCE_ID,
	resolveArxivDoi,
	resolveArxivDoisBatch,
} from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import {
	fetchSemanticScholar,
	postSemanticScholar,
	ScienceDatabaseRequestError,
} from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
	"SEMANTIC_SCHOLAR_API_KEY",
	"KATIP_NO_REQUEST_PACING",
	"OPENALEX_API_KEY",
	"OPENALEX_MAILTO",
	"CROSSREF_MAILTO",
	"KATIP_HOME",
] as const;
const savedEnv: Record<string, string | undefined> = {};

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

describe("session 01a24ba9 arXiv DOI batch fallback & S2 429 hint regressions", () => {
	beforeEach(() => snapshotEnv());
	afterEach(() => {
		globalThis.fetch = originalFetch;
		restoreEnv();
	});

	it("classifies OpenAlex fallback 3 ways (found without fallbackFrom, indexed not_found with fallbackFrom, absent/failed error) and keeps 10.1101/ DOIs", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") {
				return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
			}
			if (url.hostname === "api.openalex.org") {
				return jsonResponse({
					results: [
						// Duplicate DOI: first entry lacks arXiv, second carries it -> found must win.
						{ doi: "https://doi.org/10.1000/dup-hit", locations: [] },
						{
							doi: "https://doi.org/10.1000/dup-hit",
							locations: [{ landing_page_url: "https://arxiv.org/abs/2409.11111", source: { id: OPENALEX_ARXIV_SOURCE_ID } }],
						},
						// Indexed works without arXiv link -> honest not_found via openalex-batch.
						{ doi: "https://doi.org/10.2147/opto.s25571", locations: [{ landing_page_url: "https://example.org/paper" }] },
						{ doi: "https://doi.org/10.1101/2024.04.26.591292", locations: [] },
						// 10.1000/absent intentionally omitted from OpenAlex results -> stays error.
					],
				});
			}
			throw new Error(`unexpected host: ${url.hostname}`);
		}) as typeof fetch;

		const map = await resolveArxivDoisBatch(
			[
				"10.48550/arXiv.1706.03762",
				"10.1000/dup-hit",
				"10.2147/opto.s25571",
				"10.1101/2024.04.26.591292",
				"10.1000/absent",
			],
			{ maxAttempts: 1, baseRetryDelayMs: 0 },
		);

		assert.deepEqual(map.get("10.48550/arxiv.1706.03762"), {
			status: "found",
			arxivId: "1706.03762",
			method: "arxiv-doi",
		});
		const foundEntry = map.get("10.1000/dup-hit");
		assert.deepEqual(foundEntry, { status: "found", arxivId: "2409.11111", method: "openalex-batch" });
		assert.equal("fallbackFrom" in (foundEntry ?? {}), false, "found omits fallbackFrom to preserve deepEqual contracts");

		assert.deepEqual(map.get("10.2147/opto.s25571"), {
			status: "not_found",
			method: "openalex-batch",
			fallbackFrom: "semanticscholar-batch",
		});
		assert.deepEqual(map.get("10.1101/2024.04.26.591292"), {
			status: "not_found",
			method: "openalex-batch",
			fallbackFrom: "semanticscholar-batch",
		});

		const absent = map.get("10.1000/absent");
		assert.equal(absent?.status, "error");
		assert.equal(absent?.method, "semanticscholar-batch");
		assert.match(absent?.error ?? "", /429/);
		assert.match(absent?.error ?? "", /OpenAlex yedek sorgusunda kayıt bulunamadı/);

		// OpenAlex chunk HTTP 503 -> error with explicit OpenAlex fallback failure note.
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({}, 429, { "retry-after": "0" });
			return jsonResponse({ error: "unavailable" }, 503);
		}) as typeof fetch;
		const failedOa = await resolveArxivDoisBatch(["10.1000/oa-503"], { maxAttempts: 1 });
		assert.equal(failedOa.get("10.1000/oa-503")?.status, "error");
		assert.match(failedOa.get("10.1000/oa-503")?.error ?? "", /OpenAlex yedek hatası: OpenAlex HTTP 503/);

		// Malformed OpenAlex HTTP 200 payload (missing results array) -> error, never false not_found.
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({}, 429, { "retry-after": "0" });
			return jsonResponse({ unexpected: true }, 200);
		}) as typeof fetch;
		const badOa = await resolveArxivDoisBatch(["10.1000/oa-bad"], { maxAttempts: 1 });
		assert.equal(badOa.get("10.1000/oa-bad")?.status, "error");
		assert.match(badOa.get("10.1000/oa-bad")?.error ?? "", /OpenAlex geçersiz yanıt biçimi/);
	});

	it("skips re-fetching openAlexCheckedDois on S2 fallback while keeping S2 primary when healthy", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		const oaFilters: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({}, 429, { "retry-after": "0" });
			if (url.hostname === "api.openalex.org") {
				oaFilters.push(url.searchParams.get("filter") ?? "");
				return jsonResponse({ results: [{ doi: "https://doi.org/10.1000/new-1", locations: [] }] });
			}
			throw new Error(`unexpected ${url.href}`);
		}) as typeof fetch;

		const checked = new Set(["HTTPS://DOI.ORG/10.1000/Pre-1", "10.1000/PRE-2"]);
		const partial = await resolveArxivDoisBatch(["10.1000/pre-1", "10.1000/pre-2", "10.1000/new-1"], {
			maxAttempts: 1,
			openAlexCheckedDois: checked,
		});
		assert.equal(oaFilters.length, 1);
		assert.equal(oaFilters[0], "doi:https://doi.org/10.1000/new-1");
		assert.deepEqual(partial.get("10.1000/pre-1"), {
			status: "not_found",
			method: "openalex-batch",
			fallbackFrom: "semanticscholar-batch",
		});
		assert.deepEqual(partial.get("10.1000/pre-2"), {
			status: "not_found",
			method: "openalex-batch",
			fallbackFrom: "semanticscholar-batch",
		});
		assert.deepEqual(partial.get("10.1000/new-1"), {
			status: "not_found",
			method: "openalex-batch",
			fallbackFrom: "semanticscholar-batch",
		});

		// When all fallback DOIs are already checked, zero OpenAlex HTTP requests are sent.
		oaFilters.length = 0;
		const zeroFetch = await resolveArxivDoisBatch(["10.1000/pre-1", "10.1000/pre-2"], {
			maxAttempts: 1,
			openAlexCheckedDois: checked,
		});
		assert.equal(oaFilters.length, 0);
		assert.equal(zeroFetch.get("10.1000/pre-1")?.status, "not_found");
		assert.equal(zeroFetch.get("10.1000/pre-2")?.method, "openalex-batch");

		// When S2 is healthy, S2 still runs as primary even for openAlexCheckedDois (e.g. ResNet).
		let s2Calls = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") {
				s2Calls += 1;
				return jsonResponse([{ externalIds: { DOI: "10.1109/cvpr.2016.90", ArXiv: "1512.03385" } }]);
			}
			throw new Error(`unexpected ${url.href}`);
		}) as typeof fetch;
		const healthy = await resolveArxivDoisBatch(["10.1109/cvpr.2016.90"], {
			openAlexCheckedDois: new Set(["10.1109/cvpr.2016.90"]),
		});
		assert.equal(s2Calls, 1);
		assert.deepEqual(healthy.get("10.1109/cvpr.2016.90"), {
			status: "found",
			arxivId: "1512.03385",
			method: "semanticscholar-batch",
		});
	});

	it("bypasses S2 quota lock & sleep when already cooling down, mid-batch cooldown, and respects pre-aborted signal", async () => {
		delete process.env.KATIP_NO_REQUEST_PACING;
		const apiKey = "katip-01a24ba9-cooldown-bypass";
		process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
		const statePath = s2StatePath(apiKey);
		mkdirSync(dirname(statePath), { recursive: true });
		// Short cooldown (4s <= maxRetryWaitMs 8s) + held lock: without pre-check this would block/sleep.
		writeFileSync(statePath, JSON.stringify({ lastStartedAt: Date.now(), cooldownUntil: Date.now() + 4_000 }), "utf8");
		const release = await acquireFileLock(statePath, { staleMs: 30_000 });
		try {
			let s2Calls = 0;
			let oaCalls = 0;
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = new URL(String(input));
				if (url.hostname === "api.semanticscholar.org") { s2Calls += 1; return jsonResponse({}, 429); }
				if (url.hostname === "api.openalex.org") {
					oaCalls += 1;
					return jsonResponse({ results: [{ doi: "https://doi.org/10.1000/cd-1", locations: [] }] });
				}
				throw new Error(`unexpected ${url.href}`);
			}) as typeof fetch;

			const t0 = Date.now();
			const map = await resolveArxivDoisBatch(["10.1000/cd-1", "10.1000/cd-2"], {
				openAlexCheckedDois: new Set(["10.1000/cd-2"]),
			});
			const elapsed = Date.now() - t0;
			assert.equal(s2Calls, 0);
			assert.equal(oaCalls, 1);
			assert.ok(elapsed < 1_500, `expected immediate cooldown bypass without lock/sleep, got ${elapsed}ms`);
			assert.deepEqual(map.get("10.1000/cd-1"), {
				status: "not_found",
				method: "openalex-batch",
				fallbackFrom: "semanticscholar-batch",
			});
			assert.deepEqual(map.get("10.1000/cd-2"), {
				status: "not_found",
				method: "openalex-batch",
				fallbackFrom: "semanticscholar-batch",
			});

			// Pre-aborted signal during cooldown skips both S2 and OpenAlex.
			oaCalls = 0;
			const ac = new AbortController();
			ac.abort(new Error("user stopped"));
			const aborted = await resolveArxivDoisBatch(["10.1000/cd-abort"], { signal: ac.signal });
			assert.equal(s2Calls, 0);
			assert.equal(oaCalls, 0);
			assert.equal(aborted.get("10.1000/cd-abort")?.status, "error");
			assert.match(aborted.get("10.1000/cd-abort")?.error ?? "", /user stopped/);
		} finally {
			await release().catch(() => {});
			rmSync(statePath, { force: true });
		}

		// Mid-batch cooldown tripped externally between chunk 0 (100) and chunk 1 (5) skips chunk 1 S2 call.
		const midKey = "katip-01a24ba9-midbatch-cd";
		process.env.SEMANTIC_SCHOLAR_API_KEY = midKey;
		const midPath = s2StatePath(midKey);
		rmSync(midPath, { force: true });
		try {
			let s2Calls = 0;
			let oaCalls = 0;
			globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.hostname === "api.semanticscholar.org") {
					s2Calls += 1;
					const ids = (JSON.parse(String(init?.body ?? "{}")) as { ids: string[] }).ids;
					writeFileSync(midPath, JSON.stringify({ lastStartedAt: Date.now(), cooldownUntil: Date.now() + 20_000 }), "utf8");
					return jsonResponse(ids.map((id) => ({ externalIds: { DOI: id.replace(/^DOI:/, "") } })));
				}
				if (url.hostname === "api.openalex.org") {
					oaCalls += 1;
					return jsonResponse({ results: [{ doi: "https://doi.org/10.1000/m-100", locations: [] }] });
				}
				throw new Error(`unexpected ${url.href}`);
			}) as typeof fetch;
			const dois = Array.from({ length: 105 }, (_, i) => `10.1000/m-${i}`);
			const midMap = await resolveArxivDoisBatch(dois);
			assert.equal(s2Calls, 1);
			assert.equal(oaCalls, 1);
			assert.equal(midMap.get("10.1000/m-0")?.method, "semanticscholar-batch");
			assert.equal(midMap.get("10.1000/m-100")?.method, "openalex-batch");
			assert.equal(midMap.get("10.1000/m-100")?.status, "not_found");
			assert.equal(midMap.get("10.1000/m-101")?.status, "error");
		} finally {
			rmSync(midPath, { force: true });
		}
	});

	it("falls back to OpenAlex and short-circuits remaining S2 chunks on 5xx, timeout, and network errors (not 400 or caller abort)", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		const dois120 = Array.from({ length: 120 }, (_, i) => `10.1000/t-${i}`);

		const transientScenarios: Array<{ label: string; fail: () => Promise<Response> }> = [
			{ label: "HTTP 503", fail: async () => jsonResponse({ error: "busy" }, 503) },
			{ label: "TimeoutError", fail: async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); } },
			{
				label: "ECONNRESET",
				fail: async () => {
					const err = new TypeError("fetch failed");
					err.cause = Object.assign(new Error("reset"), { code: "ECONNRESET" });
					throw err;
				},
			},
		];

		for (const scenario of transientScenarios) {
			let s2Calls = 0;
			let oaCalls = 0;
			globalThis.fetch = (async (input: string | URL | Request) => {
				const url = new URL(String(input));
				if (url.hostname === "api.semanticscholar.org") { s2Calls += 1; return await scenario.fail(); }
				if (url.hostname === "api.openalex.org") {
					oaCalls += 1;
					return jsonResponse({
						results: [
							{ doi: "https://doi.org/10.1000/t-0", locations: [{ pdf_url: "https://arxiv.org/pdf/2501.00001.pdf" }] },
							{ doi: "https://doi.org/10.1000/t-105", locations: [] },
						],
					});
				}
				throw new Error(`unexpected ${url.href}`);
			}) as typeof fetch;

			const res = await resolveArxivDoisBatch(dois120, { maxAttempts: 1 });
			assert.equal(s2Calls, 1, `${scenario.label}: must short-circuit chunk 2 off S2`);
			assert.equal(oaCalls, 3, `${scenario.label}: 120 DOIs split into 50+50+20 OpenAlex GETs`);
			assert.deepEqual(res.get("10.1000/t-0"), { status: "found", arxivId: "2501.00001", method: "openalex-batch" });
			assert.deepEqual(res.get("10.1000/t-105"), {
				status: "not_found",
				method: "openalex-batch",
				fallbackFrom: "semanticscholar-batch",
			});
			assert.equal(res.get("10.1000/t-1")?.status, "error");
		}

		// HTTP 400 is non-transient: must NOT trigger OpenAlex fallback.
		let oaCalls400 = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.openalex.org") oaCalls400 += 1;
			return jsonResponse({ error: "bad request" }, 400);
		}) as typeof fetch;
		const map400 = await resolveArxivDoisBatch(["10.1000/bad"]);
		assert.equal(oaCalls400, 0);
		assert.equal(map400.get("10.1000/bad")?.status, "error");

		// Caller abort mid-request must NOT trigger OpenAlex fallback.
		const ac = new AbortController();
		let oaCallsAbort = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.openalex.org") oaCallsAbort += 1;
			ac.abort(new Error("cancelled mid-batch"));
			throw Object.assign(new Error("aborted"), { name: "AbortError" });
		}) as typeof fetch;
		const mapAbort = await resolveArxivDoisBatch(["10.1000/a1", "10.1000/a2"], { signal: ac.signal });
		assert.equal(oaCallsAbort, 0);
		assert.equal(mapAbort.get("10.1000/a1")?.status, "error");
		assert.equal(mapAbort.get("10.1000/a2")?.status, "error");
	});

	it("clarifies keyed S2 HTTP 429 hint on 'apply for a key' body without leaking secrets", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		const secretKey = "super-secret-s2-key-do-not-leak-1234567890";
		process.env.SEMANTIC_SCHOLAR_API_KEY = secretKey;

		// Attempt 0 returns 'apply for a key', attempt 1 returns plain 429 -> terminal error retains hint.
		let attempt = 0;
		globalThis.fetch = (async () => {
			attempt += 1;
			if (attempt === 1) {
				return jsonResponse(
					{ message: "Too Many Requests. Please wait and try again or apply for a key for higher rate limits. RAW_TOKEN_XYZ" },
					429,
					{ "retry-after": "0" },
				);
			}
			return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
		}) as typeof fetch;

		await assert.rejects(
			() => postSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/batch"), { ids: [] }, undefined, { maxAttempts: 2, baseRetryDelayMs: 0 }),
			(err: unknown) => {
				assert.ok(err instanceof ScienceDatabaseRequestError);
				assert.equal(err.status, 429);
				assert.match(err.message, /bu API anahtarına hız sınırı uyguladı \(HTTP 429\)/);
				assert.match(err.message, /apply for a key.*SEMANTIC_SCHOLAR_API_KEY/);
				assert.equal(err.message.includes(secretKey), false, "must never leak API key");
				assert.equal(err.message.includes("RAW_TOKEN_XYZ"), false, "must never echo raw response body");
				return true;
			},
		);

		// Long Retry-After keyed 429 with 'apply for a key' also includes hint on GET.
		globalThis.fetch = (async () =>
			jsonResponse({ message: "Please wait or apply for a key for higher rate limits." }, 429, { "retry-after": "45" })) as typeof fetch;
		await assert.rejects(
			() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=x"), undefined, { maxRetryWaitMs: 8_000 }),
			(err: unknown) => {
				assert.ok(err instanceof ScienceDatabaseRequestError);
				assert.equal(err.status, 429);
				assert.match(err.message, /apply for a key.*SEMANTIC_SCHOLAR_API_KEY/);
				assert.equal(err.message.includes(secretKey), false);
				return true;
			},
		);

		// Plain keyed 429 omits 'apply for a key' hint.
		globalThis.fetch = (async () => jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" })) as typeof fetch;
		await assert.rejects(
			() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=y"), undefined, { maxAttempts: 1 }),
			(err: unknown) => err instanceof ScienceDatabaseRequestError && !err.message.includes("apply for a key"),
		);

		// Anonymous 429 uses standard anonymous message without keyed hint.
		delete process.env.SEMANTIC_SCHOLAR_API_KEY;
		globalThis.fetch = (async () =>
			jsonResponse({ message: "apply for a key for higher rate limits" }, 429, { "retry-after": "0" })) as typeof fetch;
		await assert.rejects(
			() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=z"), undefined, { maxAttempts: 1 }),
			(err: unknown) =>
				err instanceof ScienceDatabaseRequestError &&
				/ortak anonim havuzuna/.test(err.message) &&
				!err.message.includes("biçimini/etkinliğini doğrulayın"),
		);
	});

	it("formats arXiv error attribution, channel detail, and not_found queryLog entries consistently", () => {
		assert.equal(formatArxivErrorAttribution(0, 0), "");
		assert.equal(formatArxivErrorAttribution(164, 164), " (semanticscholar-batch)");
		assert.equal(formatArxivErrorAttribution(3, 0, "semanticscholar-batch"), " (semanticscholar-batch)");
		assert.equal(formatArxivErrorAttribution(144, 143), " (143 semanticscholar-batch)");
		assert.equal(formatArxivErrorAttribution(2, 0), "");

		assert.equal(
			formatArxivChannelDetail({ found: 0, notFound: 0, errors: 164, s2BatchErrors: 164, majorityError: true }),
			"164 DOI sorgulandı (0 eşleşti, 0 not_found, 164 hata (semanticscholar-batch))",
		);
		assert.equal(
			formatArxivChannelDetail({
				found: 0,
				notFound: 137,
				errors: 7,
				s2BatchErrors: 7,
				openAlexFallbackNotFound: 137,
				majorityError: false,
			}),
			"144 DOI sorgulandı (0 eşleşti, 137 not_found [OpenAlex yedeği], 7 hata (semanticscholar-batch))",
		);
		assert.equal(
			formatArxivChannelDetail({
				found: 2,
				notFound: 120,
				errors: 5,
				s2BatchErrors: 5,
				openAlexFallbackFound: 1,
				openAlexFallbackNotFound: 20,
				majorityError: false,
			}),
			"127 DOI sorgulandı (2 eşleşti [1 OpenAlex yedeği], 120 not_found [20 OpenAlex yedeği], 5 hata (semanticscholar-batch))",
		);
		assert.equal(
			formatArxivChannelDetail({ found: 1, notFound: 0, errors: 5, s2BatchErrors: 5, majorityError: true }),
			"6 DOI sorgulandı (1 eşleşti, 0 not_found, 5 hata (semanticscholar-batch) — kısmi hata)",
		);

		assert.deepEqual(buildArxivNotFoundLogEntries({ s2: 0, openAlex: 0 }), []);
		const mixed = buildArxivNotFoundLogEntries({ s2: 10, openAlex: 137 });
		assert.equal(mixed.length, 2);
		assert.equal(mixed[0]?.effectiveSource, "semanticscholar-batch");
		assert.equal(mixed[0]?.query, "10 DOI (toplu Semantic Scholar)");
		assert.equal(mixed[1]?.effectiveSource, "openalex-batch");
		assert.equal(mixed[1]?.query, "137 DOI (toplu OpenAlex yedeği)");
	});

	it("single-DOI resolveArxivDoi Crossref fallback URL never sends unsupported ?select= parameter", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";
		let crossrefUrl: URL | undefined;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "api.semanticscholar.org") return jsonResponse({}, 429, { "retry-after": "0" });
			if (url.hostname === "api.openalex.org") return jsonResponse({}, 404);
			if (url.hostname === "api.crossref.org") {
				crossrefUrl = url;
				return jsonResponse({
					message: { DOI: "10.1000/cr-noselect", relation: { "has-preprint": [{ "id-type": "arxiv", id: "2405.12345" }] } },
				});
			}
			throw new Error(`unexpected ${url.href}`);
		}) as typeof fetch;

		const res = await resolveArxivDoi(
			{ query: "10.1000/cr-noselect" },
			"10.1000/cr-noselect",
			async (id) => ({ schema: "katip.scienceDatabaseSearch.v1", source: "arxiv", returned: 1, results: [{ arxiv_id: id }], provenance: { endpoints: [] } }),
		);
		assert.ok(crossrefUrl);
		assert.equal(crossrefUrl.searchParams.has("select"), false);
		assert.equal((res.resolution as { arxivId: string }).arxivId, "2405.12345");
	});
});
