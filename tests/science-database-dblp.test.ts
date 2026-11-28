import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	DBLP_MIN_GAP_MS,
	isDblpScienceDatabaseSource,
	searchDblp,
	searchDblpRest,
	setDblpTransportForTests,
} from "../extensions/research-tools/databases/science-database-dblp.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setDblpTransportForTests({ retryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setDblpTransportForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", ...headers },
	});
}

function sparqlResponse(bindings: Array<Record<string, { type: string; value: string }>>): Response {
	return new Response(JSON.stringify({ head: { vars: ["publ", "title", "year", "venue", "doi", "type", "authors", "ee"] }, results: { bindings } }), {
		status: 200,
		headers: { "content-type": "application/sparql-results+json; charset=utf-8" },
	});
}

const ANUBIS_202_HTML = `<!DOCTYPE html><html><head><title>Making sure you're not a bot!</title></head><body><script src="/.within.website/x/cmd/anubis/static/js/main.mjs"></script></body></html>`;

test("dblp: source guard and empty query validation reject without network call", async () => {
	assert.equal(isDblpScienceDatabaseSource("dblp"), true);
	assert.equal(isDblpScienceDatabaseSource("eric"), false);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return sparqlResponse([]);
	}) as typeof fetch;

	await assert.rejects(() => searchDblp({ query: "   " }), /boş olmayan/);
	await assert.rejects(() => searchDblp({ query: '"   "' }), /konu, başlık/);
	await assert.rejects(() => searchDblp({ query: "year_from=2022 year_to=2024" }), /konu, başlık/);
	assert.equal(calls, 0);
});

test("dblp: explicit sparql: topic search normalizes records, merges multi-row bindings, and respects limit/offset", async () => {
	const seenUrls: URL[] = [];
	const seenAccepts: Array<string | null> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		seenUrls.push(new URL(String(input)));
		seenAccepts.push(new Headers(init?.headers).get("accept"));
		return sparqlResponse([
			{
				publ: { type: "uri", value: "https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17" },
				title: { type: "literal", value: "Attention Is <i>All</i> You Need" },
				year: { type: "literal", value: "2017" },
				venue: { type: "literal", value: "NeurIPS" },
				doi: { type: "uri", value: "https://doi.org/10.5555/3295222.3295349" },
				type: { type: "uri", value: "https://dblp.org/rdf/schema#Inproceedings" },
				authors: { type: "literal", value: "Ashish Vaswani||Noam Shazeer" },
				ee: { type: "literal", value: "https://arxiv.org/abs/1706.03762||https://papers.nips.cc/paper/7181.pdf" },
			},
			// Unaggregated multi-row binding for the same publication (e2e fixture shape)
			{
				publ: { type: "uri", value: "https://dblp.org/rec/conf/icml/Paper2" },
				title: { type: "literal", value: "Graph Attention Networks" },
				authorName: { type: "literal", value: "Petar Velickovic" },
				venue: { type: "literal", value: "ICLR" },
				year: { type: "literal", value: "2018" },
				doi: { type: "literal", value: "10.48550/arXiv.1710.10903" },
				docPage: { type: "uri", value: "https://openreview.net/forum?id=rJXMpikCZ" },
			},
			{
				publ: { type: "uri", value: "https://dblp.org/rec/conf/icml/Paper2" },
				title: { type: "literal", value: "Graph Attention Networks" },
				authorName: { type: "literal", value: "Yoshua Bengio" },
				docPage: { type: "uri", value: "https://arxiv.org/pdf/1710.10903.pdf" },
			},
		]);
	}) as typeof fetch;

	const res = await searchDblp({ query: "sparql: attention networks", limit: 15, offset: 5 });
	assert.equal(seenUrls[0]!.origin + seenUrls[0]!.pathname, "https://sparql.dblp.org/sparql");
	assert.match(seenAccepts[0] ?? "", /application\/sparql-results\+json/);
	const sparql = seenUrls[0]!.searchParams.get("query") ?? "";
	assert.match(sparql, /CONTAINS\(LCASE\(STR\(\?title\)\), "attention"\)/);
	assert.match(sparql, /CONTAINS\(LCASE\(STR\(\?title\)\), "networks"\)/);
	assert.match(sparql, /LIMIT 15/);
	assert.match(sparql, /OFFSET 5/);
	assert.doesNotMatch(sparql, /ORDER BY DESC\(\?year\)/);

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "dblp");
	assert.equal(res.mode, "search");
	assert.equal(res.returned, 2);

	const rows = res.results as Array<Record<string, unknown>>;
	assert.equal(rows[0]!.id, "dblp:conf/nips/VaswaniSPUJGKP17");
	assert.equal(rows[0]!.dblpKey, "conf/nips/VaswaniSPUJGKP17");
	assert.equal(rows[0]!.title, "Attention Is All You Need");
	assert.deepEqual(rows[0]!.authors, ["Ashish Vaswani", "Noam Shazeer"]);
	assert.equal(rows[0]!.year, 2017);
	assert.equal(rows[0]!.venue, "NeurIPS");
	assert.equal(rows[0]!.doi, "10.5555/3295222.3295349");
	assert.equal(rows[0]!.doiUrl, "https://doi.org/10.5555/3295222.3295349");
	assert.equal(rows[0]!.url, "https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17");
	assert.equal(rows[0]!.type, "Inproceedings");
	assert.deepEqual(rows[0]!.ee, ["https://arxiv.org/abs/1706.03762", "https://papers.nips.cc/paper/7181.pdf"]);
	assert.equal(rows[0]!.pdfUrl, "https://papers.nips.cc/paper/7181.pdf");

	assert.deepEqual(rows[1]!.authors, ["Petar Velickovic", "Yoshua Bengio"]);
	assert.deepEqual(rows[1]!.ee, ["https://openreview.net/forum?id=rJXMpikCZ", "https://arxiv.org/pdf/1710.10903.pdf"]);
	assert.equal(rows[1]!.doi, "10.48550/arxiv.1710.10903");
});

test("dblp: DOI lookup via SPARQL, pub_date sort (DESC(?year)), year bounds, and empty not_found", async () => {
	const queries: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		const q = url.searchParams.get("query") ?? "";
		queries.push(q);
		if (q.includes("10.5555/missing")) return sparqlResponse([]);
		if (q.includes("10.1145/3292500.3330701")) {
			return sparqlResponse([
				{
					publ: { type: "uri", value: "https://dblp.org/rec/conf/kdd/AkibaSYO19" },
					title: { type: "literal", value: "Optuna: A Next-generation Hyperparameter Optimization Framework" },
					year: { type: "literal", value: "2019" },
					venue: { type: "literal", value: "KDD" },
					doi: { type: "uri", value: "https://doi.org/10.1145/3292500.3330701" },
					authors: { type: "literal", value: "Takuya Akiba||Shotaro Sano" },
				},
			]);
		}
		return sparqlResponse([
			{
				publ: { type: "uri", value: "https://dblp.org/rec/conf/iclr/Old2021" },
				title: { type: "literal", value: "Older Paper" },
				year: { type: "literal", value: "2021" },
			},
			{
				publ: { type: "uri", value: "https://dblp.org/rec/conf/iclr/New2024" },
				title: { type: "literal", value: "Newer Paper" },
				year: { type: "literal", value: "2024" },
			},
		]);
	}) as typeof fetch;

	const doiHit = await searchDblp({ query: "https://doi.org/10.1145/3292500.3330701" });
	assert.equal(doiHit.mode, "doi");
	assert.equal(doiHit.doi, "10.1145/3292500.3330701");
	assert.equal(doiHit.returned, 1);
	assert.match(queries[0]!, /LCASE\(STR\(\?doi\)\) = "https:\/\/doi\.org\/10\.1145\/3292500\.3330701"/);

	const doiMiss = await searchDblp({ query: "10.5555/missing" });
	assert.equal(doiMiss.mode, "doi");
	assert.equal(doiMiss.returned, 0);
	assert.deepEqual(doiMiss.not_found, ["10.5555/missing"]);

	const sorted = await searchDblp({ query: "sparql: neural architecture year_from=2020 year_to=2025", sort: "pub_date", limit: 5 });
	assert.match(queries[2]!, /ORDER BY DESC\(\?year\)/);
	assert.match(queries[2]!, />= 2020/);
	assert.match(queries[2]!, /<= 2025/);
	assert.deepEqual((sorted.results as Array<Record<string, unknown>>).map((r) => r.year), [2024, 2021]);
});

test("dblp: REST-first keyword search and SPARQL-to-REST fallback normalize hits accurately", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		if (url.hostname === "sparql.dblp.org") {
			return new Response("Backend error", { status: 503, statusText: "Service Unavailable" });
		}
		return jsonResponse({
			result: {
				hits: {
					"@total": "2",
					hit: [
						{
							"@id": "1",
							info: {
								title: "Legacy Older Study",
								authors: { author: { text: "Ada Lovelace" } },
								venue: ["Proc. ACM", "OOPSLA"],
								volume: "7",
								number: "2",
								pages: "10-22",
								year: "2020",
								type: "Journal Articles",
								key: "journals/pacmpl/Lovelace20",
								ee: ["https://doi.org/10.1145/3428200", "https://example.org/lovelace.pdf"],
								url: "https://dblp.org/rec/journals/pacmpl/Lovelace20",
							},
						},
						{
							"@id": "2",
							info: {
								title: "Legacy Newer Study",
								authors: { author: [{ text: "Grace Hopper" }, "Alan Turing"] },
								venue: "ICML",
								year: "2024",
								type: "Conference and Workshop Papers",
								doi: "10.5555/icml.2024.2",
								ee: "https://doi.org/10.5555/icml.2024.2",
								key: "conf/icml/Hopper24",
							},
						},
					],
				},
			},
		});
	}) as typeof fetch;

	// Keyword search hits REST API directly without touching SPARQL
	const restPrimary = await searchDblp({ query: "compiler verification", sort: "pub_date", limit: 5, offset: 2 });
	assert.equal(seenUrls.filter((u) => u.hostname === "sparql.dblp.org").length, 0);
	const restUrl = seenUrls.find((u) => u.hostname === "dblp.org")!;
	assert.equal(restUrl.pathname, "/search/publ/api");
	assert.equal(restUrl.searchParams.get("format"), "json");
	assert.equal(restUrl.searchParams.get("h"), "5");
	assert.equal(restUrl.searchParams.get("f"), "2");

	assert.equal(restPrimary.returned, 2);
	const rows = restPrimary.results as Array<Record<string, unknown>>;
	assert.equal(rows[0]!.title, "Legacy Newer Study");
	assert.deepEqual(rows[0]!.authors, ["Grace Hopper", "Alan Turing"]);
	assert.equal(rows[1]!.title, "Legacy Older Study");
	assert.deepEqual(rows[1]!.authors, ["Ada Lovelace"]);
	assert.equal(rows[1]!.venue, "Proc. ACM, OOPSLA");
	assert.equal(rows[1]!.doi, "10.1145/3428200");
	assert.equal(rows[1]!.pdfUrl, "https://example.org/lovelace.pdf");
	assert.equal(rows[1]!.volume, "7");
	assert.equal(rows[1]!.issue, "2");
	assert.equal(rows[1]!.pages, "10-22");
	assert.equal(((restPrimary.provenance as { endpoints: string[] }).endpoints).length, 1);

	// Automatic fallback from SPARQL 503 -> REST JSON for DOI lookup
	seenUrls.length = 0;
	const doiFallback = await searchDblp({ query: "10.5555/icml.2024.2" });
	assert.equal(seenUrls.filter((u) => u.hostname === "sparql.dblp.org").length, 2);
	assert.equal(doiFallback.mode, "doi");
	assert.equal(doiFallback.returned, 1);
	assert.equal((doiFallback.results as Array<Record<string, unknown>>)[0]!.doi, "10.5555/icml.2024.2");
	assert.equal(((doiFallback.provenance as { endpoints: string[] }).endpoints).length, 2);

	// Direct legacy REST helper
	const directRest = await searchDblpRest({ query: "10.5555/icml.2024.2" });
	assert.equal(directRest.mode, "doi");
	assert.equal(directRest.returned, 1);
	assert.equal((directRest.results as Array<Record<string, unknown>>)[0]!.doi, "10.5555/icml.2024.2");
});

test("dblp: SPARQL timeout (AbortError) on DOI/sparql: falls back to REST and handles Anubis 202 gracefully", async () => {
	const seenHosts: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenHosts.push(url.hostname);
		if (url.hostname === "sparql.dblp.org") {
			throw new DOMException("This operation was aborted", "AbortError");
		}
		return new Response(ANUBIS_202_HTML, {
			status: 202,
			statusText: "Accepted",
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	}) as typeof fetch;

	const res = await searchDblp({ query: "sparql: salmon oil cat coat skin omega-3 year_from=2000 year_to=2026" });
	assert.deepEqual(seenHosts, ["sparql.dblp.org", "dblp.org"]);
	assert.equal(res.status, "blocked");
	assert.equal(res.blocked, true);
	assert.equal((res.provenance as { endpoints: string[] }).endpoints.length, 2);
});

test("dblp: HTTP 202 Anubis HTML proof-of-work returns graceful blocked envelope without SyntaxError or bypass", async () => {
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return new Response(ANUBIS_202_HTML, {
			status: 202,
			statusText: "Accepted",
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	}) as typeof fetch;

	const blocked = await searchDblp({ query: "formal verification" });
	assert.equal(calls, 1);
	assert.equal(blocked.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(blocked.source, "dblp");
	assert.equal(blocked.status, "blocked");
	assert.equal(blocked.blocked, true);
	assert.equal(blocked.totalCount, 0);
	assert.equal(blocked.returned, 0);
	assert.deepEqual(blocked.results, []);
	assert.match(String(blocked.blockedReason), /202.*Anubis/i);
	assert.doesNotMatch(String(blocked.blockedReason), /<html/i);
	assert.doesNotMatch(String(blocked.note), /<script/i);

	const blockedRest = await searchDblpRest({ query: "formal verification" });
	assert.equal(calls, 2);
	assert.equal(blockedRest.status, "blocked");
	assert.equal(blockedRest.blocked, true);
});

test("dblp: handles HTML-200, malformed JSON, 429/503 retry-once, and body-read timeout", async () => {
	globalThis.fetch = (async () => new Response("<html><body>Gateway Error</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(
		() => searchDblp({ query: "distributed systems" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = (async () => new Response("{broken json", {
		status: 200,
		headers: { "content-type": "application/json" },
	})) as typeof fetch;
	await assert.rejects(
		() => searchDblp({ query: "distributed systems" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	// 429 retry-once succeeds on attempt 2 (REST primary for keyword search)
	let calls429 = 0;
	globalThis.fetch = (async () => {
		calls429 += 1;
		if (calls429 === 1) return new Response("Rate limited", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse({ result: { hits: { "@total": "0", hit: [] } } });
	}) as typeof fetch;
	const retried429 = await searchDblp({ query: "zero results topic" });
	assert.equal(calls429, 2);
	assert.equal(retried429.returned, 0);
	assert.deepEqual(retried429.not_found, ["zero results topic"]);

	// 503 retry-once succeeds on attempt 2 (no fallback triggered)
	let calls503 = 0;
	globalThis.fetch = (async () => {
		calls503 += 1;
		if (calls503 === 1) return new Response("Busy", { status: 503 });
		return jsonResponse({ result: { hits: { "@total": "0", hit: [] } } });
	}) as typeof fetch;
	await searchDblp({ query: "retry 503" });
	assert.equal(calls503, 2);

	// Body-read timeout aborts cleanly
	setDblpTransportForTests({ retryDelayMs: 0, timeoutMs: 40 });
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"result":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	await assert.rejects(
		() => searchDblp({ query: "slow body" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError" || /abort|timeout/i.test(err.message)),
	);
});

test("dblp: active request pacer spaces consecutive requests when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({ result: { hits: { "@total": "0", hit: [] } } });
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchDblp({ query: "query one" }),
			searchDblp({ query: "query two" }),
		]);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(calls, 1);
		for (let i = 0; i < 6 && calls < 2; i += 1) {
			t.mock.timers.tick(DBLP_MIN_GAP_MS);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
	}
});

test("dblp: SPARQL search sets hasMore=true when results fill limit and hasMore=false otherwise", async () => {
	globalThis.fetch = (async () => sparqlResponse([
		{ publ: { type: "uri", value: "https://dblp.org/rec/1" }, title: { type: "literal", value: "Paper 1" }, year: { type: "literal", value: "2024" } },
		{ publ: { type: "uri", value: "https://dblp.org/rec/2" }, title: { type: "literal", value: "Paper 2" }, year: { type: "literal", value: "2024" } },
	])) as typeof fetch;
	const full = await searchDblp({ query: "sparql: retrieval", limit: 2 });
	assert.equal(full.returned, 2);
	assert.equal(full.hasMore, true);

	const partial = await searchDblp({ query: "sparql: retrieval", limit: 5 });
	assert.equal(partial.returned, 2);
	assert.equal(partial.hasMore, false);
});
