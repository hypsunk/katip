import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import {
	isZenodoScienceDatabaseSource,
	searchZenodo,
	ZENODO_MIN_GAP_MS,
	zenodoRecordId,
} from "../extensions/research-tools/databases/science-database-zenodo.js";

const originalFetch = globalThis.fetch;
const originalToken = process.env.ZENODO_TOKEN;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalToken === undefined) delete process.env.ZENODO_TOKEN;
	else process.env.ZENODO_TOKEN = originalToken;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function zenodoHit(id: number, overrides: Record<string, unknown> = {}) {
	return {
		id,
		doi: `10.5281/zenodo.${id}`,
		conceptdoi: `10.5281/zenodo.${id - 1}`,
		doi_url: `https://doi.org/10.5281/zenodo.${id}`,
		created: "2024-07-01T00:00:00Z",
		metadata: {
			title: `Open Benchmark Dataset #${id}`,
			publication_date: "2024-06-20",
			creators: [{ name: "Ada Lovelace" }, { name: "Alan Turing" }],
			description: "<p>Structured benchmark corpus with <em>clean</em> labels (<i>N</i> &lt; 1000) &amp; metadata &#8212; verified.</p>",
			access_right: "open",
			resource_type: { type: "dataset", title: "Dataset" },
			license: { id: "cc-by-4.0" },
		},
		files: [
			{ id: `f-${id}-csv`, key: "metrics.csv", links: { self: `https://zenodo.org/api/records/${id}/files/metrics.csv/content` } },
			{ id: `f-${id}-pdf`, key: "report.pdf", links: { self: `https://zenodo.org/api/records/${id}/files/report.pdf/content` } },
		],
		links: {
			self_html: `https://zenodo.org/records/${id}`,
		},
		...overrides,
	};
}

test("zenodo: source guard, record ID parser, and empty query validation", async () => {
	assert.equal(isZenodoScienceDatabaseSource("zenodo"), true);
	assert.equal(isZenodoScienceDatabaseSource("osf"), false);
	assert.equal(zenodoRecordId("zenodo:123456"), "123456");
	assert.equal(zenodoRecordId("https://zenodo.org/records/789012"), "789012");
	assert.equal(zenodoRecordId("https://zenodo.org/record/345678/"), "345678");
	assert.equal(zenodoRecordId("transformer dataset"), undefined);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({});
	}) as typeof fetch;

	await assert.rejects(() => searchZenodo({ query: "   " }), /boş olmayan/);
	await assert.rejects(() => searchZenodo({ query: "type=dataset year_from=2023" }), /konu, başlık/);
	assert.equal(calls, 0);
});

test("zenodo: anonymous search paginates at size<=25 up to limit, strips HTML, prioritizes PDFs, and maps sort", async () => {
	delete process.env.ZENODO_TOKEN;
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		const page = Number(url.searchParams.get("page") ?? "1");
		const size = Number(url.searchParams.get("size") ?? "25");
		const hits = Array.from({ length: size }, (_, idx) => zenodoHit((page - 1) * size + idx + 1));
		return jsonResponse({ hits: { total: 80, hits } });
	}) as typeof fetch;

	const res = await searchZenodo({ query: "benchmark type=dataset", limit: 60, sort: "pub_date", abstractChars: 55 });
	assert.equal(seenUrls.length, 3);
	assert.deepEqual(seenUrls.map((u) => u.searchParams.get("size")), ["25", "25", "25"]);
	assert.deepEqual(seenUrls.map((u) => u.searchParams.get("page")), ["1", "2", "3"]);
	assert.equal(seenUrls[0]!.searchParams.get("sort"), "newest");
	assert.equal(seenUrls[0]!.searchParams.get("type"), "dataset");

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "zenodo");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 80);
	assert.equal(res.returned, 60);
	assert.equal((res.provenance as { endpoints: string[] }).endpoints.length, 3);

	const first = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(first.zenodoId, "1");
	assert.deepEqual(first.authors, ["Ada Lovelace", "Alan Turing"]);
	assert.equal(first.doi, "10.5281/zenodo.1");
	assert.equal(first.isOpenAccess, true);
	assert.equal(first.oaStatus, "open");
	assert.equal(first.license, "cc-by-4.0");
	assert.equal(first.pdfUrl, "https://zenodo.org/api/records/1/files/report.pdf/content");
	assert.deepEqual(first.pdfUrls, ["https://zenodo.org/api/records/1/files/report.pdf/content"]);
	assert.deepEqual((first.extra as { fileUrls: string[] }).fileUrls, [
		"https://zenodo.org/api/records/1/files/metrics.csv/content",
		"https://zenodo.org/api/records/1/files/report.pdf/content",
	]);
	assert.equal((first.extra as { conceptDoi: string }).conceptDoi, "10.5281/zenodo.0");
	assert.doesNotMatch(String(first.abstract), /<\/?(p|em|i)>/);
	assert.ok(String(first.abstract).length <= 56);
});

test("zenodo: ZENODO_TOKEN enables size<=100 single-page fetch and is redacted from provenance and errors", async () => {
	process.env.ZENODO_TOKEN = "zenodo-secret-token-xyz";
	const seenUrls: URL[] = [];
	let seenAuth: string | undefined;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		seenUrls.push(new URL(String(input)));
		seenAuth = new Headers(init?.headers).get("authorization") ?? undefined;
		return jsonResponse({
			hits: {
				total: 60,
				hits: Array.from({ length: 60 }, (_, idx) => zenodoHit(idx + 1, {
					metadata: {
						title: `Closed Software #${idx + 1}`,
						publication_date: "2023-01-01",
						creators: [{ name: "Grace Hopper" }],
						access_right: "closed",
						resource_type: { type: "software" },
					},
					files: [],
				})),
			},
		});
	}) as typeof fetch;

	const res = await searchZenodo({ query: "compiler", limit: 60, sort: "relevance" });
	assert.equal(seenUrls.length, 1);
	assert.equal(seenUrls[0]!.searchParams.get("size"), "60");
	assert.equal(seenUrls[0]!.searchParams.get("sort"), "bestmatch");
	assert.equal(seenAuth, "Bearer zenodo-secret-token-xyz");
	assert.equal(res.returned, 60);
	const first = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(first.isOpenAccess, false);
	assert.equal(first.oaStatus, "closed");
	assert.equal(JSON.stringify(res).includes("zenodo-secret-token-xyz"), false);
});

test("zenodo: DOI lookup and single record lookup handle hits and 404 not_found", async () => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		assert.equal(url.searchParams.get("q"), 'doi:"10.5281/zenodo.42"');
		return jsonResponse({ hits: { total: 1, hits: [zenodoHit(42)] } });
	}) as typeof fetch;

	const doiRes = await searchZenodo({ query: "https://doi.org/10.5281/zenodo.42" });
	assert.equal(doiRes.mode, "doi");
	assert.equal(doiRes.returned, 1);

	globalThis.fetch = (async () => new Response(JSON.stringify({ status: 404, message: "PID does not exist." }), { status: 404 })) as typeof fetch;
	const missing = await searchZenodo({ query: "zenodo:99999999" });
	assert.equal(missing.mode, "record");
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.not_found, ["zenodo:99999999"]);
});

test("zenodo: 429 retry-once, terminal 429, long Retry-After fail-fast, HTML, and malformed JSON", async () => {
	process.env.ZENODO_TOKEN = "zenodo-secret-token-xyz";
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		if (calls === 1) return new Response("Slow down", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse({ hits: { total: 1, hits: [zenodoHit(7)] } });
	}) as typeof fetch;
	const retried = await searchZenodo({ query: "crispr" });
	assert.equal(calls, 2);
	assert.equal(retried.returned, 1);

	let termCalls = 0;
	globalThis.fetch = (async () => {
		termCalls += 1;
		return new Response("Slow down", { status: 429, headers: { "retry-after": "0" } });
	}) as typeof fetch;
	await assert.rejects(() => searchZenodo({ query: "crispr" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		assert.equal(err.message.includes("zenodo-secret-token-xyz"), false);
		return true;
	});
	assert.equal(termCalls, 2);

	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return new Response("Slow down", { status: 429, headers: { "retry-after": "45" } });
	}) as typeof fetch;
	await assert.rejects(() => searchZenodo({ query: "crispr" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		return true;
	});
	assert.equal(longCalls, 1);

	globalThis.fetch = (async () => new Response("<html><body>Zenodo Maintenance</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(() => searchZenodo({ query: "crispr" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.doesNotMatch(err.message, /Maintenance/);
		return true;
	});

	globalThis.fetch = (async () => new Response("{bad json", { status: 200 })) as typeof fetch;
	await assert.rejects(() => searchZenodo({ query: "crispr" }), /JSON/);
});

test("zenodo: active pacer enforces gap between requests when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchZenodo({ query: "one" }),
			searchZenodo({ query: "two" }),
		]);
		for (let i = 0; i < 10 && calls < 2; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(ZENODO_MIN_GAP_MS);
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
		if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
		else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	}
});

test("zenodo: sends a User-Agent header to avoid 403 Forbidden", async () => {
	let seenUserAgent = "";
	globalThis.fetch = (async (_url, init) => {
		seenUserAgent = new Headers(init?.headers).get("user-agent") ?? "";
		return jsonResponse({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;
	await searchZenodo({ query: "retrieval augmented generation" });
	assert.ok(seenUserAgent.includes("katip"), `expected katip user-agent, got ${seenUserAgent}`);
});
