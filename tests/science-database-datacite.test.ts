import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { fetchDataCiteBatch, searchDataCite, setDataCiteTransportForTests } from "../extensions/research-tools/databases/science-database-datacite.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalMailto = process.env.DATACITE_MAILTO;

process.env.KATIP_NO_REQUEST_PACING = "1";

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	if (originalMailto === undefined) delete process.env.DATACITE_MAILTO;
	else process.env.DATACITE_MAILTO = originalMailto;
	setDataCiteTransportForTests({});
});

after(() => {
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function dataCiteItemFixture(doi = "10.5281/zenodo.123456") {
	return {
		id: doi,
		type: "dois",
		attributes: {
			doi,
			titles: [{ title: "Benchmark Climate Dataset v2" }],
			creators: [
				{ name: "Grace Hopper" },
				{ givenName: "Katherine", familyName: "Johnson" },
			],
			publisher: "Zenodo",
			publicationYear: 2024,
			dates: [{ date: "2024-03-10", dateType: "Issued" }],
			types: { resourceTypeGeneral: "Dataset", resourceType: "CSV Archive" },
			descriptions: [
				{ descriptionType: "Abstract", description: "<p>Temperature anomalies with <i>p</i> &lt; 0.01.</p>" },
			],
			url: "https://zenodo.org/records/123456",
			contentUrl: ["https://zenodo.org/records/123456/files/report.pdf"],
			rightsList: [{ rightsIdentifier: "CC-BY-4.0" }],
			fundingReferences: [{ funderName: "Horizon Europe" }],
			relatedIdentifiers: [
				{ relatedIdentifier: "10.1038/s41586-024-00001-1", relatedIdentifierType: "DOI", relationType: "IsSupplementTo" },
			],
		},
	};
}

test("searchDataCite supports topic search, resource-type-id filtering, pagination, and sort mapping", async () => {
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		requestedUrls.push(new URL(String(input instanceof Request ? input.url : input)));
		return jsonResponse({
			data: [dataCiteItemFixture()],
			meta: { total: 42, totalPages: 5, page: 2 },
		});
	};

	const res = await searchDataCite({
		query: "climate anomalies type=Dataset,Software year_from=2020 year_to=2024",
		limit: 10,
		offset: 10,
		sort: "pub_date",
	});

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "datacite");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 42);
	assert.equal(res.returned, 1);

	const url = requestedUrls[0]!;
	assert.equal(url.origin + url.pathname, "https://api.datacite.org/dois");
	assert.equal(url.searchParams.get("resource-type-id"), "dataset,software");
	assert.equal(url.searchParams.get("query"), "climate anomalies AND publicationYear:[2020 TO 2024]");
	assert.equal(url.searchParams.get("page[size]"), "10");
	assert.equal(url.searchParams.get("page[number]"), "2");
	assert.equal(url.searchParams.get("sort"), "-published");

	await searchDataCite({ query: "neural simulator type=Preprint,Report", sort: "relevance" });
	assert.equal(requestedUrls[1]?.searchParams.get("resource-type-id"), "preprint,report");
	assert.equal(requestedUrls[1]?.searchParams.get("sort"), "relevance");
});

test("searchDataCite normalizes single DOI lookup metadata, handles special chars, and maps 404 to not_found", async () => {
	const requestedUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		requestedUrls.push(url);
		if (url.includes("missing")) return new Response("", { status: 404 });
		return jsonResponse({ data: dataCiteItemFixture("10.5281/zenodo(123)") });
	};

	const ok = await searchDataCite({ query: "10.5281/zenodo(123)" });
	assert.equal(requestedUrls[0], "https://api.datacite.org/dois/10.5281/zenodo(123)");
	assert.equal(ok.mode, "doi");
	assert.equal(ok.returned, 1);

	const row = (ok.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.doi, "10.5281/zenodo(123)");
	assert.equal(row.title, "Benchmark Climate Dataset v2");
	assert.deepEqual(row.authors, ["Grace Hopper", "Katherine Johnson"]);
	assert.equal(row.type, "Dataset");
	assert.equal(row.abstract, "Temperature anomalies with p < 0.01.");
	assert.deepEqual(row.pdfUrls, ["https://zenodo.org/records/123456/files/report.pdf"]);
	assert.equal(row.pdfUrl, "https://zenodo.org/records/123456/files/report.pdf");
	assert.deepEqual(row.repositoryUrls, ["https://zenodo.org/records/123456"]);
	assert.equal(row.license, "CC-BY-4.0");
	assert.deepEqual(row.funders, ["Horizon Europe"]);
	assert.equal((row.relatedIdentifiers as Array<Record<string, unknown>>).length, 1);

	const missing = await searchDataCite({ query: "10.5281/missing-dataset" });
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.results, []);
	assert.deepEqual(missing.not_found, ["10.5281/missing-dataset"]);
});

test("fetchDataCiteBatch chunks <= 25 DOIs and <= 1800 URL chars, correlates DOIs, and falls back on 400/414", async () => {
	const dois = Array.from({ length: 55 }, (_, i) => `10.5281/zenodo.${1000 + i}`);
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		requestedUrls.push(url);
		const q = url.searchParams.get("query") ?? "";
		const hits = [...q.matchAll(/doi:"([^"]+)"/g)].map((m) => m[1]!).filter((d) => !d.endsWith("1054"));
		return jsonResponse({ data: hits.map((d) => dataCiteItemFixture(d)) });
	};

	const batch = await fetchDataCiteBatch(dois);
	assert.equal(requestedUrls.length, 3);
	for (const url of requestedUrls) {
		assert.ok(url.toString().length <= 1_800, `batch URL exceeded 1800 chars: ${url.toString().length}`);
		const size = Number(url.searchParams.get("page[size]"));
		assert.ok(size <= 25, `chunk exceeded 25 DOIs: ${size}`);
	}
	assert.equal(batch.byDoi.size, 54);
	assert.deepEqual(batch.notFound, ["10.5281/zenodo.1054"]);

	// Fallback to single-DOI requests when batch query returns 400 or 414
	const fallbackUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		fallbackUrls.push(url);
		if (url.includes("?query=")) return new Response("Bad Query", { status: 400 });
		if (url.endsWith("/10.5281/a")) return jsonResponse({ data: dataCiteItemFixture("10.5281/a") });
		return new Response("", { status: 404 });
	};
	const fb = await fetchDataCiteBatch(["10.5281/a", "10.5281/b"]);
	assert.equal(fallbackUrls.length, 3);
	assert.equal(fb.byDoi.size, 1);
	assert.deepEqual(fb.notFound, ["10.5281/b"]);
});

test("searchDataCite sends polite mailto and scrubs it from provenance.endpoints", async () => {
	process.env.DATACITE_MAILTO = "researcher@example.edu";
	let seenUrl = "";
	let seenUa: string | null = null;
	globalThis.fetch = async (input, init) => {
		seenUrl = String(input instanceof Request ? input.url : input);
		seenUa = new Headers(init?.headers).get("user-agent");
		return jsonResponse({ data: [], meta: { total: 0 } });
	};

	const res = await searchDataCite({ query: "genomics" });
	assert.equal(new URL(seenUrl).searchParams.get("mailto"), "researcher@example.edu");
	assert.match(seenUa ?? "", /mailto:researcher@example\.edu/);
	assert.equal(JSON.stringify(res.provenance).includes("researcher@example.edu"), false);
});

test("searchDataCite handles HTML-200, malformed JSON, 429 retry, and body-read timeout", async () => {
	globalThis.fetch = async () => new Response("<html>Error</html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	});
	await assert.rejects(
		() => searchDataCite({ query: "genomics" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = async () => new Response("{bad", { status: 200, headers: { "content-type": "application/json" } });
	await assert.rejects(
		() => searchDataCite({ query: "genomics" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	setDataCiteTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ errors: [] }, 429, { "retry-after": "0" });
		return jsonResponse({ data: [], meta: { total: 0 } });
	};
	const empty = await searchDataCite({ query: "genomics" });
	assert.equal(calls, 2);
	assert.equal(empty.returned, 0);

	setDataCiteTransportForTests({ retryDelayMs: 0, timeoutMs: 50 });
	globalThis.fetch = async (_input, init) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"data":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};
	await assert.rejects(
		() => searchDataCite({ query: "genomics" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
	);
});
