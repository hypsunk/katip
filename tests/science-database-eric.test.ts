import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	ERIC_MIN_GAP_MS,
	isEricScienceDatabaseSource,
	parseEricId,
	searchEric,
	setEricTransportForTests,
} from "../extensions/research-tools/databases/science-database-eric.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setEricTransportForTests({ retryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEricTransportForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", ...headers },
	});
}

function ericPayload(docs: Array<Record<string, unknown>>, numFound = docs.length) {
	return {
		response: {
			numFound,
			start: 0,
			numFoundExact: true,
			docs,
		},
	};
}

test("eric: source guard, parseEricId, and empty query validation reject without network call", async () => {
	assert.equal(isEricScienceDatabaseSource("eric"), true);
	assert.equal(isEricScienceDatabaseSource("dblp"), false);

	assert.equal(parseEricId("ED123456"), "ED123456");
	assert.equal(parseEricId("ej654321"), "EJ654321");
	assert.equal(parseEricId("eric:ED123456"), "ED123456");
	assert.equal(parseEricId("https://eric.ed.gov/?id=EJ654321"), "EJ654321");
	assert.equal(parseEricId("https://files.eric.ed.gov/fulltext/ED123456.pdf"), "ED123456");
	assert.equal(parseEricId("ED12345"), undefined);
	assert.equal(parseEricId("formative assessment"), undefined);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse(ericPayload([]));
	}) as typeof fetch;

	await assert.rejects(() => searchEric({ query: "   " }), /boş olmayan/);
	await assert.rejects(() => searchEric({ query: "peer_reviewed=true fulltext=true" }), /konu, başlık/);
	assert.equal(calls, 0);
});

test("eric: topic search maps peerreviewed T/F, e_fulltextauth PDF derivation, abstractChars, and metadata", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse(ericPayload([
			{
				id: "EJ1390123",
				title: "AI-Assisted Formative Assessment in Secondary Mathematics",
				author: ["Smith, Jane", "Doe, John"],
				description: "<p>Empirical evaluation showing statistically significant learning gains (<i>p</i> &lt; 0.01) across twelve schools &#8212; detailed findings reported.</p>",
				publicationdateyear: 2024,
				source: "Journal of Educational Technology Research",
				publisher: "AERA",
				subject: ["Artificial Intelligence", "Mathematics Education"],
				publicationtype: ["Journal Articles", "Reports - Research"],
				peerreviewed: "T",
				e_fulltextauth: 1,
				url: "https://doi.org/10.1234/jetr.2024.001",
				language: ["English"],
				issn: ["0013-189X"],
			},
			{
				id: "ED612345",
				title: "District Curriculum Implementation Report",
				author: "Dewey, John",
				description: "Policy briefing without ERIC-hosted PDF.",
				publicationdateyear: "2022",
				source: "Regional Education Laboratory",
				subject: ["Curriculum Design"],
				publicationtype: ["Reports - Descriptive"],
				peerreviewed: "F",
				e_fulltextauth: 0,
			},
			{
				id: "ED699001",
				title: "Open Pedagogy Handbook",
				author: ["Freire, Paulo"],
				description: "String fulltext flag.",
				publicationdateyear: 2023,
				source: "Open Education Press",
				peerreviewed: "T",
				e_fulltextauth: "1",
			},
		], 148));
	}) as typeof fetch;

	const res = await searchEric({ query: "formative assessment", limit: 10, offset: 0, abstractChars: 75 });
	assert.equal(seenUrls[0]!.origin + seenUrls[0]!.pathname, "https://api.ies.ed.gov/eric/");
	assert.equal(seenUrls[0]!.searchParams.get("format"), "json");
	assert.equal(seenUrls[0]!.searchParams.get("search"), "formative assessment");
	assert.equal(seenUrls[0]!.searchParams.get("rows"), "10");
	assert.equal(seenUrls[0]!.searchParams.get("start"), "0");
	assert.equal(seenUrls[0]!.searchParams.get("sort"), null);

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "eric");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 148);
	assert.equal(res.returned, 3);

	const rows = res.results as Array<Record<string, unknown>>;
	const first = rows[0]!;
	assert.equal(first.id, "EJ1390123");
	assert.equal(first.ericId, "EJ1390123");
	assert.equal(first.title, "AI-Assisted Formative Assessment in Secondary Mathematics");
	assert.deepEqual(first.authors, ["Smith, Jane", "Doe, John"]);
	assert.equal(first.year, 2024);
	assert.equal(first.venue, "Journal of Educational Technology Research");
	assert.equal(first.url, "https://eric.ed.gov/?id=EJ1390123");
	assert.equal(first.doi, "10.1234/jetr.2024.001");
	assert.equal(first.doiUrl, "https://doi.org/10.1234/jetr.2024.001");
	assert.equal(first.peerReviewed, true);
	assert.equal(first.pdfUrl, "https://files.eric.ed.gov/fulltext/EJ1390123.pdf");
	assert.deepEqual(first.pdfUrls, ["https://files.eric.ed.gov/fulltext/EJ1390123.pdf"]);
	assert.equal(first.isOpenAccess, true);
	assert.deepEqual(first.subjects, ["Artificial Intelligence", "Mathematics Education"]);
	assert.deepEqual(first.publicationType, ["Journal Articles", "Reports - Research"]);
	assert.equal(first.type, "Journal Articles");
	assert.match(String(first.abstract), /…$/);
	assert.ok(String(first.abstract).length <= 76);
	assert.doesNotMatch(String(first.abstract), /<\/?(p|i)>/);

	const second = rows[1]!;
	assert.equal(second.id, "ED612345");
	assert.deepEqual(second.authors, ["Dewey, John"]);
	assert.equal(second.year, 2022);
	assert.equal(second.peerReviewed, false);
	assert.equal(second.pdfUrl, undefined);
	assert.equal(second.pdfUrls, undefined);
	assert.equal(second.isOpenAccess, false);
	assert.equal(second.url, "https://eric.ed.gov/?id=ED612345");

	const third = rows[2]!;
	assert.equal(third.pdfUrl, "https://files.eric.ed.gov/fulltext/ED699001.pdf");
	assert.deepEqual(third.pdfUrls, ["https://files.eric.ed.gov/fulltext/ED699001.pdf"]);
	assert.equal(third.isOpenAccess, true);
});

test("eric: direct ERIC ID lookup (ED/EJ) and not_found handling", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		if (url.searchParams.get("search") === "id:ED999999") {
			return jsonResponse(ericPayload([], 0));
		}
		return jsonResponse(ericPayload([
			{
				id: "ED612345",
				title: "STEM Inquiry Learning Synthesis",
				author: ["Vygotsky, Lev"],
				publicationdateyear: 2025,
				source: "ERIC Clearinghouse",
				peerreviewed: "T",
				e_fulltextauth: true,
			},
		], 1));
	}) as typeof fetch;

	const found = await searchEric({ query: "https://eric.ed.gov/?id=ed612345" });
	assert.equal(seenUrls[0]!.searchParams.get("search"), "id:ED612345");
	assert.equal(seenUrls[0]!.searchParams.get("rows"), "1");
	assert.equal(seenUrls[0]!.searchParams.get("start"), "0");
	assert.equal(found.mode, "id");
	assert.equal(found.ericId, "ED612345");
	assert.equal(found.returned, 1);
	const row = (found.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.pdfUrl, "https://files.eric.ed.gov/fulltext/ED612345.pdf");
	assert.equal(row.isOpenAccess, true);

	const missing = await searchEric({ query: "ED999999" });
	assert.equal(missing.mode, "id");
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.results, []);
	assert.deepEqual(missing.not_found, ["ED999999"]);
});

test("eric: pub_date sort sends publicationdateyear desc, pagination uses rows/start, and inline filters compose Solr query", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse(ericPayload([], 0));
	}) as typeof fetch;

	const res = await searchEric({
		query: "stem literacy peer_reviewed=true fulltext=true year_from=2020 year_to=2024",
		limit: 15,
		offset: 30,
		sort: "pub_date",
	});

	const url = seenUrls[0]!;
	assert.equal(url.searchParams.get("format"), "json");
	assert.equal(url.searchParams.get("search"), "(stem literacy) AND peerreviewed:T AND e_fulltextauth:1 AND publicationdateyear:[2020 TO 2024]");
	assert.equal(url.searchParams.get("rows"), "15");
	assert.equal(url.searchParams.get("start"), "30");
	assert.equal(url.searchParams.get("sort"), "publicationdateyear desc");
	assert.equal(res.returned, 0);
	assert.deepEqual(res.not_found, ["stem literacy"]);
});

test("eric: handles HTML-200, malformed JSON, missing docs shape, 429/503 retry-once, and body-read timeout", async () => {
	globalThis.fetch = (async () => new Response("<html><body>Maintenance</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(
		() => searchEric({ query: "literacy" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = (async () => new Response("{invalid", {
		status: 200,
		headers: { "content-type": "application/json" },
	})) as typeof fetch;
	await assert.rejects(
		() => searchEric({ query: "literacy" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = (async () => jsonResponse({ unexpected: true })) as typeof fetch;
	await assert.rejects(
		() => searchEric({ query: "literacy" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError,
	);

	// 429 retry-once succeeds on attempt 2
	let calls429 = 0;
	globalThis.fetch = (async () => {
		calls429 += 1;
		if (calls429 === 1) return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse(ericPayload([], 0));
	}) as typeof fetch;
	const retried429 = await searchEric({ query: "literacy" });
	assert.equal(calls429, 2);
	assert.equal(retried429.returned, 0);

	// 503 retry-once succeeds on attempt 2
	let calls503 = 0;
	globalThis.fetch = (async () => {
		calls503 += 1;
		if (calls503 === 1) return new Response("Service Unavailable", { status: 503 });
		return jsonResponse(ericPayload([], 0));
	}) as typeof fetch;
	await searchEric({ query: "literacy" });
	assert.equal(calls503, 2);

	// Long Retry-After (>10s) fails fast without retrying
	let callsLong = 0;
	globalThis.fetch = (async () => {
		callsLong += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } });
	}) as typeof fetch;
	await assert.rejects(
		() => searchEric({ query: "literacy" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429,
	);
	assert.equal(callsLong, 1);

	// Body-read timeout aborts cleanly
	setEricTransportForTests({ retryDelayMs: 0, timeoutMs: 40 });
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"response":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	await assert.rejects(
		() => searchEric({ query: "slow body" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
	);
});

test("eric: active request pacer spaces consecutive requests when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse(ericPayload([], 0));
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchEric({ query: "query one" }),
			searchEric({ query: "query two" }),
		]);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(calls, 1);
		for (let i = 0; i < 6 && calls < 2; i += 1) {
			t.mock.timers.tick(ERIC_MIN_GAP_MS);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
	}
});
