import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import {
	isOpenCitationsScienceDatabaseSource,
	OPENCITATIONS_MIN_GAP_MS,
	searchOpenCitations,
} from "../extensions/research-tools/databases/science-database-opencitations.js";

const originalFetch = globalThis.fetch;
const originalToken = process.env.OPENCITATIONS_TOKEN;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalToken === undefined) delete process.env.OPENCITATIONS_TOKEN;
	else process.env.OPENCITATIONS_TOKEN = originalToken;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

test("opencitations: source guard and synchronous non-DOI / empty query rejection", async () => {
	assert.equal(isOpenCitationsScienceDatabaseSource("opencitations"), true);
	assert.equal(isOpenCitationsScienceDatabaseSource("citations"), false);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse([]);
	}) as typeof fetch;

	await assert.rejects(() => searchOpenCitations({ query: "   " }), /geçerli bir DOI/);
	await assert.rejects(() => searchOpenCitations({ query: "attention is all you need" }), /serbest metin/);
	await assert.rejects(() => searchOpenCitations({ query: "metadata:not-a-doi" }), /geçerli DOI/);
	assert.equal(calls, 0);
});

test("opencitations: bare DOI defaults to citations, extracts multi-ID DOIs, and sorts by pub_date", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse([
			{
				oci: "06101-06201",
				citing: "omid:br/06012708740 doi:10.53730/ijhs.v9n2.15534 openalex:W4411604700",
				cited: "omid:br/06010000001 doi:10.1108/jd-12-2013-0166",
				creation: "2021-04-10",
				timespan: "P7Y3M",
				journal_sc: "no",
				author_sc: "yes",
			},
			{
				oci: "06102-06201",
				citing: "omid:br/06012708741 doi:10.1000/newer.citer openalex:W4411604799",
				cited: "omid:br/06010000001 doi:10.1108/jd-12-2013-0166",
				creation: "2024-09-01",
				timespan: "P10Y8M",
				journal_sc: "yes",
				author_sc: "no",
			},
		]);
	}) as typeof fetch;

	const res = await searchOpenCitations({ query: "https://doi.org/10.1108/JD-12-2013-0166", sort: "pub_date", limit: 5 });
	assert.equal(seenUrls[0]!.toString(), "https://api.opencitations.net/index/v2/citations/doi:10.1108/jd-12-2013-0166");
	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "opencitations");
	assert.equal(res.mode, "citations");
	assert.equal(res.totalCount, 2);
	assert.equal(res.returned, 2);

	const rows = res.results as Array<Record<string, unknown>>;
	assert.equal(rows[0]!.oci, "06102-06201");
	assert.equal(rows[0]!.doi, "10.1000/newer.citer");
	assert.equal(rows[0]!.citingDoi, "10.1000/newer.citer");
	assert.equal(rows[0]!.citedDoi, "10.1108/jd-12-2013-0166");
	assert.equal(rows[0]!.year, 2024);
	assert.equal(rows[0]!.journalSelfCitation, true);
	assert.equal(rows[0]!.authorSelfCitation, false);
	assert.equal(rows[1]!.doi, "10.53730/ijhs.v9n2.15534");
	assert.equal(rows[1]!.authorSelfCitation, true);
});

test("opencitations: references, count, and Meta v1 multi-DOI metadata parsing strip bracketed IDs", async () => {
	const seenUrls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		seenUrls.push(url);
		if (url.includes("/index/v2/references/")) {
			return jsonResponse([{
				oci: "06201-06099",
				citing: "omid:br/1 doi:10.1000/source",
				cited: "omid:br/2 doi:10.1000/target openalex:W123",
				creation: "2020-01-01",
				timespan: "P2Y",
				journal_sc: "no",
				author_sc: "no",
			}]);
		}
		if (url.includes("/index/v2/citation-count/")) return jsonResponse([{ count: "57" }]);
		if (url.includes("/index/v2/reference-count/")) return jsonResponse([{ count: "23" }]);
		if (url.includes("/meta/v1/metadata/")) {
			return jsonResponse([{
				id: "omid:br/06101 doi:10.1000/a openalex:W1",
				title: "Knowledge Graphs in Practice",
				author: "Peroni, Silvio [omid:ra/1 orcid:0000-0003-0530-4305]; Shotton, David [omid:ra/2]",
				pub_date: "2020-02-15",
				issue: "1",
				volume: "11",
				venue: "Quantitative Science Studies [issn:2641-3337 omid:br/99]",
				page: "428-444",
				type: "journal article",
				publisher: "MIT Press [omid:ra/3]",
			}]);
		}
		throw new Error(`Unexpected URL: ${url}`);
	}) as typeof fetch;

	const refs = await searchOpenCitations({ query: "references:10.1000/source" });
	assert.equal(refs.mode, "references");
	assert.equal((refs.results as Array<Record<string, unknown>>)[0]!.doi, "10.1000/target");

	const counts = await searchOpenCitations({ query: "count:10.1000/source" });
	assert.equal(counts.mode, "count");
	assert.equal((counts.results as Array<Record<string, unknown>>)[0]!.citationCount, 57);
	assert.equal((counts.results as Array<Record<string, unknown>>)[0]!.referenceCount, 23);

	const meta = await searchOpenCitations({ query: "metadata:10.1000/a, 10.1000/b" });
	assert.equal(meta.mode, "metadata");
	assert.equal(seenUrls.some((u) => u.includes("/index/v2/metadata")), false);
	assert.equal(seenUrls.at(-1), "https://api.opencitations.net/meta/v1/metadata/doi:10.1000/a__doi:10.1000/b");
	const metaRow = (meta.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(metaRow.doi, "10.1000/a");
	assert.deepEqual(metaRow.authors, ["Peroni, Silvio", "Shotton, David"]);
	assert.equal(metaRow.venue, "Quantitative Science Studies");
	assert.equal(metaRow.year, 2020);
	assert.equal(metaRow.pages, "428-444");
});

test("opencitations: empty [] returns not_found, sends OPENCITATIONS_TOKEN redacted, and handles 429/HTML/malformed JSON", async () => {
	process.env.OPENCITATIONS_TOKEN = "oc-secret-token-777";
	let seenAuth: string | undefined;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		seenAuth = new Headers(init?.headers).get("authorization") ?? undefined;
		return jsonResponse([]);
	}) as typeof fetch;

	const empty = await searchOpenCitations({ query: "10.1000/unknown" });
	assert.equal(seenAuth, "oc-secret-token-777");
	assert.equal(empty.returned, 0);
	assert.deepEqual(empty.not_found, ["10.1000/unknown"]);
	assert.equal(JSON.stringify(empty).includes("oc-secret-token-777"), false);

	let retryCalls = 0;
	globalThis.fetch = (async () => {
		retryCalls += 1;
		if (retryCalls === 1) return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse([{ count: "3" }]);
	}) as typeof fetch;
	const retried = await searchOpenCitations({ query: "count:10.1000/ok" });
	assert.equal(retryCalls, 3); // 1st citation-count (429), 2nd citation-count (200), 3rd reference-count (200)
	assert.equal(retried.returned, 1);

	let termCalls = 0;
	globalThis.fetch = (async () => {
		termCalls += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
	}) as typeof fetch;
	await assert.rejects(() => searchOpenCitations({ query: "10.1000/term" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		assert.equal(err.message.includes("oc-secret-token-777"), false);
		return true;
	});
	assert.equal(termCalls, 2);

	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "60" } });
	}) as typeof fetch;
	await assert.rejects(() => searchOpenCitations({ query: "10.1000/long" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		return true;
	});
	assert.equal(longCalls, 1);

	globalThis.fetch = (async () => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } })) as typeof fetch;
	await assert.rejects(() => searchOpenCitations({ query: "10.1000/bad" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 502);
		assert.doesNotMatch(err.message, /<html>/);
		return true;
	});

	globalThis.fetch = (async () => new Response('[{"oci":', { status: 200 })) as typeof fetch;
	await assert.rejects(() => searchOpenCitations({ query: "10.1000/badjson" }), /JSON/);
});

test("opencitations: active pacer spaces consecutive requests when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse([]);
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchOpenCitations({ query: "10.1000/p1" }),
			searchOpenCitations({ query: "10.1000/p2" }),
		]);
		for (let i = 0; i < 10 && calls < 2; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(OPENCITATIONS_MIN_GAP_MS);
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
		if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
		else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	}
});
