import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { parseSemanticScholarQuery, registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";

// Sahte fetch sunucusu gerçek kotayı beklemez; pacing yalnız duvar saati ekler.
process.env.KATIP_NO_REQUEST_PACING = "1";

type Tool = {
	execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

type SemanticScholarDetails = {
	source: string;
	sort: string;
	totalCount: number;
	returned: number;
	results: Array<{ paperId: string; title?: string; arxivId?: string; doi?: string; abstract?: string; openAccessPdf?: string; citationCount?: number; authors: string[] }>;
	provenance: { endpoints: string[] };
};

// Recorded 2026-09-23 from /graph/v1/paper/search/bulk?query=test-time compute scaling LLM reasoning&sort=citationCount:desc (first 10 rows).
const bulkFixture = JSON.parse(readFileSync(new URL("./fixtures/semanticscholar-bulk-test-time-compute.json", import.meta.url), "utf8")) as { total: number; data: unknown[] };

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalKatipHome = process.env.KATIP_HOME;
const isolatedKatipHome = mkdtempSync(join(tmpdir(), "katip-sd-s2-home-"));

beforeEach(() => {
	process.env.KATIP_HOME = isolatedKatipHome;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalApiKey === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalApiKey;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
});

after(() => {
	rmSync(isolatedKatipHome, { recursive: true, force: true });
});

function searchTool(): Tool {
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	const tool = tools.get("katip_science_database_search");
	assert.ok(tool);
	return tool;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

test("semanticscholar defaults to citation-sorted bulk search and keeps only the top rows", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "";
	const requests: Array<{ url: URL; headers: Headers }> = [];
	globalThis.fetch = async (input, init) => {
		requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
		return jsonResponse(bulkFixture);
	};

	const result = await searchTool().execute("s2-bulk", {
		source: "semanticscholar",
		query: "test-time compute scaling LLM reasoning",
		limit: 3,
	});
	const details = result.details as SemanticScholarDetails;

	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.url.pathname, "/graph/v1/paper/search/bulk");
	assert.equal(requests[0]!.url.searchParams.get("sort"), "citationCount:desc");
	assert.equal(requests[0]!.url.searchParams.get("fields"), "title,year,authors,venue,citationCount,externalIds,openAccessPdf,abstract,publicationTypes");
	assert.equal(requests[0]!.url.searchParams.has("limit"), false);
	assert.equal(requests[0]!.headers.has("x-api-key"), false);
	assert.equal(details.source, "semanticscholar");
	assert.equal(details.sort, "citationCount:desc");
	assert.equal(details.totalCount, 218);
	assert.equal(details.returned, 3);
	assert.equal(details.results[1]?.title, "Scaling LLM Test-Time Compute Optimally Can be More Effective than Scaling Parameters for Reasoning");
	assert.equal(details.results[1]?.citationCount, 499);
	assert.equal(details.results[1]?.abstract, undefined);
	assert.equal(details.results[1]?.openAccessPdf, undefined);
	assert.equal(details.results[0]?.arxivId, "2408.15240");
	assert.equal(details.results[0]?.doi, "10.48550/arXiv.2408.15240");
	assert.ok((details.results[0]?.abstract?.length ?? 0) <= 601);
	assert.ok(result.content[0]!.text.length < 20_000, "the tool result stays bounded");
});

test("semanticscholar relevance mode uses relevance search and sends the API key header", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "s2-test-key";
	const requests: Array<{ url: URL; headers: Headers }> = [];
	globalThis.fetch = async (input, init) => {
		requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
		return jsonResponse({ total: 1, offset: 0, data: [bulkFixture.data[1]] });
	};

	const result = await searchTool().execute("s2-relevance", {
		source: "semanticscholar",
		query: "test-time compute",
		limit: 2,
		sort: "relevance",
	});
	const details = result.details as SemanticScholarDetails;

	assert.equal(requests[0]!.url.pathname, "/graph/v1/paper/search");
	assert.equal(requests[0]!.url.searchParams.get("limit"), "2");
	assert.equal(requests[0]!.url.searchParams.has("sort"), false);
	assert.equal(requests[0]!.headers.get("x-api-key"), "s2-test-key");
	assert.equal(details.sort, "relevance");
	assert.equal(details.results[0]?.authors[0], "C. Snell");
	assert.equal(details.provenance.endpoints[0]?.includes("s2-test-key"), false);
	// Anahtar yalnız istek üstbilgisinde kalır; sonuç/köken metnine sızmaz.
	assert.equal(JSON.stringify(details).includes("s2-test-key"), false);
});

test("semanticscholar retries one 429 and then succeeds", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ message: "Too Many Requests.", code: "429" }, 429, { "retry-after": "0" });
		return jsonResponse(bulkFixture);
	};

	const result = await searchTool().execute("s2-retry", { source: "semanticscholar", query: "speculative decoding", sort: "pub_date", limit: 1 });

	assert.equal(calls, 2);
	assert.equal((result.details as SemanticScholarDetails).sort, "publicationDate:desc");
	assert.equal((result.details as SemanticScholarDetails).returned, 1);
});

test("semanticscholar stops after one retry", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async (input) => {
		if (new URL(String(input)).hostname === "api.semanticscholar.org") calls += 1;
		return jsonResponse({ message: "Too Many Requests.", code: "429" }, 429, { "retry-after": "0" });
	};

	await assert.rejects(
		searchTool().execute("s2-429", { source: "semanticscholar", query: "sparse autoencoders" }),
	);
	assert.equal(calls, 2);
});


test("keyed semanticscholar relevance search still fails after a 429", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "s2-test-key";
	let calls = 0;
	globalThis.fetch = async (input) => {
		if (new URL(String(input)).hostname === "api.semanticscholar.org") calls += 1;
		return jsonResponse({ message: "Too Many Requests.", code: "429" }, 429, { "retry-after": "0" });
	};

	await assert.rejects(
		searchTool().execute("s2-keyed-429", { source: "semanticscholar", query: "speculative decoding", sort: "relevance" }),
	);
	assert.equal(calls, 2);
});

test("a rejected Semantic Scholar key fails the request", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "s2-bad-key";
	globalThis.fetch = async () => jsonResponse({ message: "Forbidden" }, 403);

	await assert.rejects(
		searchTool().execute("s2-bad-key", { source: "semanticscholar", query: "speculative decoding" }),
	);
});

test("Semantic Scholar accepts the OpenAlex-style semantic: prefix and year flags", () => {
	assert.deepEqual(parseSemanticScholarQuery("semantic: test-time compute scaling year_from=2024"), { query: "test-time compute scaling", year: "2024-" });
	assert.deepEqual(parseSemanticScholarQuery("RLHF alternatives year_from=2020 year_to=2023"), { query: "RLHF alternatives", year: "2020-2023" });
	assert.deepEqual(parseSemanticScholarQuery("attention is all you need"), { query: "attention is all you need" });
});

const openAlexWork = {
	id: "https://openalex.org/W4406492615",
	title: "Scaling LLM Test-Time Compute Optimally",
	publication_year: 2024,
	authorships: [],
};

test("terminal bir Semantic Scholar 429 aynı sorguyu toplu aramaya çevirmez", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	const paths: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.hostname === "api.semanticscholar.org") {
			paths.push(url.pathname);
			return jsonResponse({ message: "Too Many Requests", code: "429" }, 429, { "retry-after": "0" });
		}
		return jsonResponse({ meta: { count: 1 }, results: [openAlexWork] });
	};

	const result = await searchTool().execute("s2-no-bulk-fallback", {
		source: "semanticscholar",
		query: "speculative decoding",
		sort: "relevance",
		limit: 2,
	});
	const details = result.details as {
		source: string;
		fallbackNote?: string;
		results: Array<{ openalexId?: string }>;
		provenance: { endpoints: string[] };
	};

	// İki deneme de ilgililik ucuna gider; sessizce toplu aramaya dönülmez.
	assert.deepEqual(paths, ["/graph/v1/paper/search", "/graph/v1/paper/search"]);
	// Yedek sonuç kendi kaynağını ve uç noktasını taşır.
	assert.equal(details.source, "openalex");
	assert.equal(details.results[0]?.openalexId, "W4406492615");
	assert.equal(details.provenance.endpoints.every((endpoint) => endpoint.startsWith("https://api.openalex.org/")), true);
	assert.match(details.fallbackNote ?? "", /OpenAlex kaynağından alındı/);
});

test("a rate-limited Semantic Scholar search is answered from OpenAlex", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.hostname === "api.semanticscholar.org") return jsonResponse({ message: "Too Many Requests" }, 429, { "retry-after": "0" });
		return jsonResponse({ meta: { count: 1 }, results: [openAlexWork] });
	};

	const result = await searchTool().execute("s2-fallback", { source: "semanticscholar", query: "test-time compute scaling" });
	const details = result.details as { results: Array<{ openalexId?: string }> };
	assert.equal(details.results[0]?.openalexId, "W4406492615");
});

test("an overloaded OpenAlex topic search is answered from Semantic Scholar, but lookups are not", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	delete process.env.OPENALEX_API_KEY;
	const hosts: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		hosts.push(url.hostname);
		if (url.hostname === "api.openalex.org") return new Response("Please retry in 30s", { status: 429, statusText: "Too Many Requests" });
		return jsonResponse(bulkFixture);
	};

	const result = await searchTool().execute("oa-fallback", { source: "openalex", query: "semantic: test-time compute scaling year_from=2024" });
	const details = result.details as { source: string; returned: number };
	assert.equal(details.source, "semanticscholar");
	assert.ok(details.returned > 0);

	hosts.length = 0;
	await assert.rejects(searchTool().execute("oa-lookup", { source: "openalex", query: "openalex_get_work:W4406492615" }));
	assert.deepEqual([...new Set(hosts)], ["api.openalex.org"]);
});

test("a search rejects when both indexes are down", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	globalThis.fetch = async () => new Response("down", { status: 503, statusText: "Service Unavailable" });
	await assert.rejects(
		searchTool().execute("both-down", { source: "semanticscholar", query: "sparse autoencoders" }),
	);
});

test("a timed-out search falls back to the other index, and a lookup without a fallback rejects", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	const abort = () => Promise.reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
	globalThis.fetch = (async (input: string | URL | Request) => {
		if (new URL(String(input)).hostname === "api.semanticscholar.org") return abort();
		return jsonResponse({ meta: { count: 1 }, results: [openAlexWork] });
	}) as typeof fetch;
	const fallback = await searchTool().execute("s2-timeout", { source: "semanticscholar", query: "test-time compute" });
	const fallbackDetails = fallback.details;
	assert.ok(fallbackDetails && typeof fallbackDetails === "object" && "results" in fallbackDetails);
	assert.ok(Array.isArray(fallbackDetails.results));
	assert.equal(fallbackDetails.results[0]?.openalexId, "W4406492615");

	globalThis.fetch = (async () => abort()) as typeof fetch;
	await assert.rejects(
		searchTool().execute("crossref-timeout", { source: "crossref", query: "10.1038/nature14539" }),
	);
});
