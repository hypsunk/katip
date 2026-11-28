import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import { searchOpenAire, setOpenAireTransportForTests } from "../extensions/research-tools/databases/science-database-openaire.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalToken = process.env.OPENAIRE_API_TOKEN;

process.env.KATIP_NO_REQUEST_PACING = "1";

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	if (originalToken === undefined) delete process.env.OPENAIRE_API_TOKEN;
	else process.env.OPENAIRE_API_TOKEN = originalToken;
	setOpenAireTransportForTests({});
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

function openAireResultFixture() {
	return {
		id: "doi_dedup___::abc123",
		mainTitle: "Open Science Repositories in Europe",
		subTitle: "A Longitudinal Analysis",
		publicationDate: "2024-05-15",
		type: "publication",
		descriptions: [
			"<jats:title>Abstract</jats:title><jats:p>Effect was significant (<i>p</i> < 0.05) and n > 10 across sites.</jats:p>",
		],
		authors: [
			{ fullName: "Ada Lovelace", rank: 1 },
			{ name: "Alan", surname: "Turing", rank: 2 },
		],
		pids: [
			{ scheme: "doi", value: "10.1038/s41586-024-00001-1" },
			{ scheme: "pmid", value: "38700001" },
			{ scheme: "pmc", value: "PMC10999999" },
			{ scheme: "arxiv", value: "2401.00001" },
		],
		bestAccessRight: { code: "OPEN", label: "OPEN" },
		openAccessColor: "green",
		isGreen: true,
		instances: [
			{
				urls: [
					"https://repo.example.edu/handle/12345",
					"https://repo.example.edu/bitstream/12345/paper.pdf",
				],
				license: "CC BY 4.0",
				accessRight: { label: "OPEN", openAccessRoute: "green" },
				hostedBy: { key: "repo1", value: "Example Institutional Repository" },
			},
		],
		projects: [
			{
				id: "proj-1",
				code: "101000001",
				acronym: "OPENEU",
				title: "Open Research Infrastructure",
				callIdentifier: "HORIZON-INFRA",
				fundings: [{ funder: { name: "European Commission", shortName: "EC" } }],
			},
		],
	};
}

test("searchOpenAire sends topic search params, clamps pageSize <= 100, maps page and sort", async () => {
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		requestedUrls.push(new URL(String(input instanceof Request ? input.url : input)));
		return jsonResponse({
			header: { numFound: 250, page: 2, pageSize: 10 },
			results: [openAireResultFixture()],
		});
	};

	const res = await searchOpenAire({
		query: "open science type=publication year_from=2022 year_to=2025",
		limit: 10,
		offset: 10,
		sort: "pub_date",
	});

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "openaire");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 250);
	assert.equal(res.returned, 1);

	const url = requestedUrls[0]!;
	assert.equal(url.origin + url.pathname, "https://api.openaire.eu/graph/v3/research-products");
	assert.equal(url.searchParams.get("search"), "open science");
	assert.equal(url.searchParams.get("type"), "publication");
	assert.equal(url.searchParams.get("fromPublicationYear"), "2022");
	assert.equal(url.searchParams.get("toPublicationYear"), "2025");
	assert.equal(url.searchParams.get("page"), "2");
	assert.equal(url.searchParams.get("pageSize"), "10");
	assert.equal(url.searchParams.get("sortBy"), "publicationDate DESC");

	// Clamp >100 and omit sortBy for relevance
	await searchOpenAire({ query: "machine learning", limit: 150, sort: "relevance" });
	const secondUrl = requestedUrls[1]!;
	assert.equal(secondUrl.searchParams.get("pageSize"), "100");
	assert.equal(secondUrl.searchParams.get("sortBy"), null);
});

test("searchOpenAire strips JATS tags preserving inequalities and extracts rich OA/PDF/project metadata", async () => {
	globalThis.fetch = async () => jsonResponse({
		header: { numFound: 1, page: 1, pageSize: 10 },
		results: [openAireResultFixture()],
	});

	const res = await searchOpenAire({ query: "repositories" });
	const row = (res.results as Array<Record<string, unknown>>)[0]!;

	assert.equal(row.title, "Open Science Repositories in Europe: A Longitudinal Analysis");
	assert.deepEqual(row.authors, ["Ada Lovelace", "Alan Turing"]);
	assert.equal(row.year, 2024);
	assert.equal(row.doi, "10.1038/s41586-024-00001-1");
	assert.equal(row.pmid, "38700001");
	assert.equal(row.pmcid, "PMC10999999");
	assert.equal(row.arxivId, "2401.00001");
	assert.equal(row.abstract, "Abstract Effect was significant (p < 0.05) and n > 10 across sites.");
	assert.equal(row.oaStatus, "open");
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.license, "CC BY 4.0");
	assert.deepEqual(row.pdfUrls, ["https://repo.example.edu/bitstream/12345/paper.pdf"]);
	assert.equal(row.pdfUrl, "https://repo.example.edu/bitstream/12345/paper.pdf");
	assert.deepEqual(row.repositoryUrls, ["https://repo.example.edu/handle/12345"]);
	assert.deepEqual(row.funders, ["EC"]);
	assert.equal((row.projects as Array<Record<string, unknown>>)[0]?.acronym, "OPENEU");
});

test("searchOpenAire supports DOI pid lookup, exact filtering, and not_found", async () => {
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		requestedUrls.push(new URL(String(input instanceof Request ? input.url : input)));
		return jsonResponse({ header: { numFound: 0, page: 1, pageSize: 10 }, results: [] });
	};

	const emptyRes = await searchOpenAire({ query: "10.1038/missing-doi" });
	assert.equal(requestedUrls[0]?.searchParams.get("pid"), "10.1038/missing-doi");
	assert.equal(emptyRes.mode, "doi");
	assert.equal(emptyRes.returned, 0);
	assert.deepEqual(emptyRes.not_found, ["10.1038/missing-doi"]);
});

test("searchOpenAire sends OPENAIRE_API_TOKEN as Bearer header and never leaks it in provenance", async () => {
	process.env.OPENAIRE_API_TOKEN = "secret-openaire-token";
	let seenAuth: string | null = null;
	globalThis.fetch = async (_input, init) => {
		const headers = new Headers(init?.headers);
		seenAuth = headers.get("authorization");
		return jsonResponse({ header: { numFound: 0 }, results: [] });
	};

	const res = await searchOpenAire({ query: "climate" });
	assert.equal(seenAuth, "Bearer secret-openaire-token");
	assert.equal(JSON.stringify(res.provenance).includes("secret-openaire-token"), false);
});

test("searchOpenAire handles HTML-200, malformed JSON, 429 Retry-After, and body-read timeout", async () => {
	globalThis.fetch = async () => new Response("<html><body>Error</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	});
	await assert.rejects(
		() => searchOpenAire({ query: "climate" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = async () => new Response("{bad-json", { status: 200, headers: { "content-type": "application/json" } });
	await assert.rejects(
		() => searchOpenAire({ query: "climate" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	setOpenAireTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ message: "rate limit" }, 429, { "retry-after": "0" });
		return jsonResponse({ header: { numFound: 1 }, results: [openAireResultFixture()] });
	};
	const retried = await searchOpenAire({ query: "climate" });
	assert.equal(calls, 2);
	assert.equal(retried.returned, 1);

	calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ message: "rate limit" }, 429, { "retry-after": "60" });
	};
	await assert.rejects(
		() => searchOpenAire({ query: "climate" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 60_000,
	);
	assert.equal(calls, 1);

	setOpenAireTransportForTests({ retryDelayMs: 0, timeoutMs: 50 });
	globalThis.fetch = async (_input, init) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"header":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};
	await assert.rejects(
		() => searchOpenAire({ query: "climate" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
	);
});
