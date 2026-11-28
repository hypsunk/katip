import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { resolveArxivDoisBatch } from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import { MAX_SCIENCE_DATABASE_INLINE_BYTES } from "../extensions/research-tools/databases/science-database-dispatch.js";
import { setDblpTransportForTests } from "../extensions/research-tools/databases/science-database-dblp.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import {
	fetchSemanticScholar,
	ScienceDatabaseRequestError,
	setSemanticScholarRetryForTests,
} from "../extensions/research-tools/databases/science-database-http.js";
import { searchExactOpenAlex } from "../extensions/research-tools/databases/science-database-openalex-exact.js";
import { registerScienceDatabaseTools, scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalKatipHome = process.env.KATIP_HOME;
const originalS2Key = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalOpenAlexKey = process.env.OPENALEX_API_KEY;
const isolatedKatipHome = mkdtempSync(join(tmpdir(), "katip-w2-db-home-"));

type Tool = {
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: { cwd?: string },
	) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

function registerTool(): Tool {
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	return tools.get("katip_science_database_search")!;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", ...headers },
	});
}

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_HOME = isolatedKatipHome;
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	delete process.env.OPENALEX_API_KEY;
	setDblpTransportForTests({ retryDelayMs: 0 });
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	setSemanticScholarRetryForTests({ baseRetryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setDblpTransportForTests({});
	setEuropePmcTransportForTests({});
	setSemanticScholarRetryForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
	if (originalS2Key === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalS2Key;
	if (originalOpenAlexKey === undefined) delete process.env.OPENALEX_API_KEY;
	else process.env.OPENALEX_API_KEY = originalOpenAlexKey;
});

after(() => {
	rmSync(isolatedKatipHome, { recursive: true, force: true });
});

test("OpenAlex exact modes serialize results only once while keeping non-enumerable records alias and honoring sort=pub_date", async () => {
	const seenUrls: URL[] = [];
	const uniqueTitle = "Forced-Air Cooling Optimization of 21700 Lithium-Ion Modules";
	const sampleWork = {
		id: "https://openalex.org/W9001",
		doi: "https://doi.org/10.1016/j.applthermaleng.2025.125001",
		title: uniqueTitle,
		publication_year: 2025,
		publication_date: "2025-05-12",
		cited_by_count: 14,
	};

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		return jsonResponse({ meta: { count: 2 }, results: [sampleWork, { ...sampleWork, id: "https://openalex.org/W9002", title: "Secondary Pack Airflow Study" }] });
	}) as typeof fetch;

	const direct = await searchExactOpenAlex("openalex_search_works:forced air cooling", 10, "pub_date");
	assert.ok(direct);
	assert.equal(seenUrls[0]?.searchParams.get("sort"), "publication_date:desc");
	assert.equal(direct.sort, "pub_date");
	assert.equal(Object.keys(direct).includes("records"), false);
	assert.equal(Object.keys(direct).includes("results"), true);
	assert.strictEqual(direct.records, direct.results);
	const directJson = JSON.stringify(direct);
	assert.equal(directJson.split(uniqueTitle).length - 1, 1, "work title must appear exactly once in serialized JSON");
	assert.equal(directJson.includes('"records":'), false);

	// Through scienceDatabaseSearch (including pagination + sort forwarding)
	const dispatched = await scienceDatabaseSearch({
		source: "openalex",
		query: "openalex_search_works:forced air cooling",
		limit: 1,
		sort: "pub_date",
	});
	assert.equal(seenUrls[1]?.searchParams.get("sort"), "publication_date:desc");
	assert.equal(dispatched.sort, "pub_date");
	assert.equal(Object.keys(dispatched).includes("records"), false);
	assert.strictEqual(dispatched.records, dispatched.results);
	assert.equal((dispatched.records as Array<Record<string, unknown>>).length, 1);
	const dispatchedJson = JSON.stringify(dispatched);
	assert.equal(dispatchedJson.split(uniqueTitle).length - 1, 1);

	// Explicit query flag sort= takes precedence over params.sort
	await scienceDatabaseSearch({
		source: "openalex",
		query: "openalex_search_works:forced air cooling sort=cited_by_count",
		limit: 1,
		sort: "pub_date",
	});
	assert.equal(seenUrls[2]?.searchParams.get("sort"), "cited_by_count:desc");
});

test("katip_science_database_search caps inline text <= 14 KB, spills raw JSON to disk, and preserves full details", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-w2-db-spill-"));
	try {
		const longAbstract = "Thermal runaway mitigation via forced-air manifold design with staggered cell spacing. ".repeat(35);
		const works = Array.from({ length: 15 }, (_, idx) => ({
			id: `https://openalex.org/W${5000 + idx}`,
			doi: `https://doi.org/10.1000/ev.${idx}`,
			title: `Forced-Air Battery Thermal Management Study #${idx + 1}`,
			publication_year: 2025,
			primary_location: { license: "cc-by", source: { id: "https://openalex.org/S1", display_name: "Applied Thermal Engineering" } },
			abstract_inverted_index: Object.fromEntries(longAbstract.trim().split(/\s+/).map((w, pos) => [`${w}_${pos}`, [pos]])),
		}));

		globalThis.fetch = (async () => jsonResponse({ meta: { count: 15 }, results: works })) as typeof fetch;

		const tool = registerTool();
		const res = await tool.execute(
			"call-big-oa",
			{ source: "openalex", query: "forced air battery abstracts=true", limit: 15 },
			undefined,
			undefined,
			{ cwd: workspace },
		);

		const inlineText = res.content[0]!.text;
		assert.ok(Buffer.byteLength(inlineText, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES, `inline text ${Buffer.byteLength(inlineText, "utf8")} exceeds 14 KB`);
		const parsedInline = JSON.parse(inlineText) as { inlineTruncated?: boolean; fullResultPath?: string; results?: unknown[] };
		assert.equal(parsedInline.inlineTruncated, true);
		assert.ok(parsedInline.fullResultPath?.startsWith("outputs/.drafts/.tool-cache/sd-openalex-"));

		const spilledAbs = join(workspace, parsedInline.fullResultPath!);
		assert.equal(existsSync(spilledAbs), true);
		const spilled = JSON.parse(readFileSync(spilledAbs, "utf8")) as { results: Array<{ abstract?: string }> };
		assert.equal(spilled.results.length, 15);

		// Structured `details` remains completely intact for WorkspaceReceiptStore snapshots
		const details = res.details as { results: Array<{ abstract?: string }> };
		assert.equal(details.results.length, 15);
		assert.ok((details.results[0]?.abstract?.length ?? 0) > 1000);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("biorxiv/medrxiv topic queries use resultType=lite by default (core on abstracts=true) and accept live lite rows", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		const isCore = url.searchParams.get("resultType") === "core";
		return jsonResponse({
			hitCount: 1,
			resultList: {
				result: [{
					id: "PPR777001",
					source: "PPR",
					doi: "10.1101/2025.01.01.777001",
					title: "Lithium-ion cell thermal model",
					authorString: "Demir A, Kaya B",
					firstPublicationDate: "2025-01-15",
					...(isCore ? { bookOrReportDetails: { publisher: "bioRxiv" }, abstractText: "Full core abstract." } : {}),
				}],
			},
		});
	}) as typeof fetch;

	const lite = await scienceDatabaseSearch({ source: "biorxiv", query: "lithium thermal", limit: 5 });
	assert.equal(seenUrls[0]?.searchParams.get("resultType"), "lite");
	assert.equal((lite.results as Array<Record<string, unknown>>).length, 1);

	const core = await scienceDatabaseSearch({ source: "biorxiv", query: "lithium thermal abstracts=true", limit: 5 });
	assert.equal(seenUrls[1]?.searchParams.get("resultType"), "core");
	assert.equal((core.results as Array<{ abstract?: string }>)[0]?.abstract, "Full core abstract.");
});

test("DBLP keyword search prefers REST API over SPARQL while DOI lookup stays SPARQL-first", async () => {
	const hosts: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		hosts.push(url.hostname);
		if (url.hostname === "dblp.org") {
			return jsonResponse({
				result: {
					hits: {
						"@total": "10",
						hit: [{
							"@id": "1",
							info: {
								title: "Battery Management Optimization",
								authors: { author: [{ text: "Jane Doe" }] },
								venue: "IEEE Trans.",
								year: "2024",
								key: "journals/ieee/Doe24",
								doi: "10.1109/bms.2024.1",
							},
						}],
					},
				},
			});
		}
		return jsonResponse({
			head: { vars: ["publ", "title", "year", "doi"] },
			results: {
				bindings: [{
					publ: { type: "uri", value: "https://dblp.org/rec/journals/ieee/Doe24" },
					title: { type: "literal", value: "Battery Management Optimization" },
					year: { type: "literal", value: "2024" },
					doi: { type: "uri", value: "https://doi.org/10.1109/bms.2024.1" },
				}],
			},
		});
	}) as typeof fetch;

	const kw = await scienceDatabaseSearch({ source: "dblp", query: "battery management", limit: 5 });
	assert.deepEqual(hosts, ["dblp.org"]);
	assert.equal(kw.returned, 1);
	assert.equal(kw.hasMore, true);

	hosts.length = 0;
	const doiRes = await scienceDatabaseSearch({ source: "dblp", query: "10.1109/bms.2024.1" });
	assert.deepEqual(hosts, ["sparql.dblp.org"]);
	assert.equal(doiRes.mode, "doi");
	assert.equal(doiRes.returned, 1);
});

test("AbortSignal propagates through dispatchScienceDatabaseSource and cancels in-flight fetches without fallback", async () => {
	const sources = ["biorxiv", "europepmc", "dblp", "openalex", "crossref", "semanticscholar"] as const;
	for (const source of sources) {
		let fetchCalls = 0;
		const controller = new AbortController();
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			fetchCalls += 1;
			const sig = init?.signal;
			assert.ok(sig, `${source} must pass AbortSignal to fetch`);
			return await new Promise<Response>((_resolve, reject) => {
				const abort = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
				if (sig.aborted) abort();
				else sig.addEventListener("abort", abort, { once: true });
			});
		}) as typeof fetch;

		const pending = scienceDatabaseSearch({ source, query: "thermal airflow", limit: 3, signal: controller.signal });
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await assert.rejects(pending, (err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)));
		assert.equal(fetchCalls, 1, `${source} must cancel immediately without launching fallback calls`);
	}
});

test("S2 HTTP 429 retries up to 3 attempts (both fetchSemanticScholar and resolveArxivDoisBatch) honoring Retry-After", async () => {
	let singleCalls = 0;
	globalThis.fetch = (async () => {
		singleCalls += 1;
		if (singleCalls < 3) return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
		return jsonResponse({ data: [{ paperId: "ok-on-3rd" }] });
	}) as typeof fetch;

	const singleRes = await fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=test")) as { data: Array<{ paperId: string }> };
	assert.equal(singleCalls, 3);
	assert.equal(singleRes.data[0]?.paperId, "ok-on-3rd");

	// Batch lookup succeeds on 3rd attempt
	let batchCalls = 0;
	globalThis.fetch = (async () => {
		batchCalls += 1;
		if (batchCalls < 3) return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
		return jsonResponse([{ externalIds: { DOI: "10.1000/a", ArXiv: "2501.00001" } }]);
	}) as typeof fetch;

	const batchMap = await resolveArxivDoisBatch(["10.1000/a"], { maxAttempts: 3, baseRetryDelayMs: 0, maxRetryWaitMs: 8000 });
	assert.equal(batchCalls, 3);
	assert.equal(batchMap.get("10.1000/a")?.status, "found");
	assert.equal(batchMap.get("10.1000/a")?.arxivId, "2501.00001");

	// Long Retry-After (> maxRetryWaitMs) fails fast on 1st attempt without sleeping/clipping
	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "30" });
	}) as typeof fetch;
	await assert.rejects(
		() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/search?query=slow"), undefined, { maxRetryWaitMs: 8000 }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && (err.retryAfterMs ?? 0) >= 30_000,
	);
	assert.equal(longCalls, 1);
});

test("semanticscholar -> openalex fallback sets fallback provenance and does NOT inflate totalCount", async () => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.semanticscholar.org") {
			return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
		}
		return jsonResponse({
			meta: { count: 60281 },
			results: [{ id: "https://openalex.org/W4406492615", title: "Forced Air Cooling Battery", publication_year: 2024, authorships: [] }],
		});
	}) as typeof fetch;

	const res = await scienceDatabaseSearch({ source: "semanticscholar", query: "forced air cooling battery", limit: 5 });
	assert.equal(res.source, "openalex");
	assert.equal(res.fallbackFrom, "semanticscholar");
	assert.equal(res.effectiveSource, "openalex");
	assert.match(String(res.fallbackNote ?? ""), /OpenAlex kaynağından alındı/);
	assert.equal(res.totalCount, undefined, "semanticscholar fallback must NOT inherit OpenAlex corpus totalCount");
	assert.equal(res.fallbackTotalCount, 60281);
	assert.equal(res.hasMore, true);
});
