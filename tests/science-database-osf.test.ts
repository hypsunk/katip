import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	isOsfScienceDatabaseSource,
	OSF_MIN_GAP_MS,
	osfPreprintId,
	searchOsf,
} from "../extensions/research-tools/databases/science-database-osf.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalToken = process.env.OSF_TOKEN;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalToken === undefined) delete process.env.OSF_TOKEN;
	else process.env.OSF_TOKEN = originalToken;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function osfPreprintItem(overrides: Record<string, unknown> = {}) {
	return {
		id: "abc12",
		type: "preprints",
		attributes: {
			title: "Preprint on Open Science Replication",
			description: "<p>Empirical replication study with <b>robust</b> results (<i>p</i> &lt; 0.01) across multiple laboratories worldwide.</p>",
			date_published: "2024-03-18T12:00:00Z",
			is_published: true,
			doi: "10.1000/published.version.99",
			reviews_state: "accepted",
			tags: ["replication", "open-science"],
			date_withdrawn: null,
		},
		relationships: {
			provider: { data: { id: "psyarxiv", type: "preprint-providers" } },
			primary_file: { data: { id: "file9988", type: "files" } },
		},
		links: {
			html: "https://osf.io/preprints/psyarxiv/abc12/",
			preprint_doi: "https://doi.org/10.31234/osf.io/abc12",
			self: "https://api.osf.io/v2/preprints/abc12/",
		},
		...overrides,
	};
}

test("osf: source guard, ID parser, and empty query validation", async () => {
	assert.equal(isOsfScienceDatabaseSource("osf"), true);
	assert.equal(isOsfScienceDatabaseSource("zenodo"), false);
	assert.equal(osfPreprintId("10.31234/osf.io/abc12"), "abc12");
	assert.equal(osfPreprintId("https://doi.org/10.31234/osf.io/xyz99"), "xyz99");
	assert.equal(osfPreprintId("osf:k7m2p"), "k7m2p");
	assert.equal(osfPreprintId("psyarxiv: replication crisis"), undefined);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({});
	}) as typeof fetch;

	await assert.rejects(() => searchOsf({ query: "  " }), /boş olmayan/);
	await assert.rejects(() => searchOsf({ query: "psyarxiv:   " }), /konu veya başlık/);
	assert.equal(calls, 0);
});

test("osf: topic search applies provider filter, year filters, pub_date sort, and NEVER sends embed=primary_file", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		return jsonResponse({
			data: [osfPreprintItem()],
			links: { meta: { total: 14 } },
		});
	}) as typeof fetch;

	const res = await searchOsf({
		query: "psyarxiv: replication crisis provider=socarxiv year_from=2022 year_to=2024",
		limit: 8,
		sort: "pub_date",
		abstractChars: 60,
	});

	const url = seenUrls[0]!;
	assert.equal(url.searchParams.get("filter[title,description]"), "replication crisis");
	assert.equal(url.searchParams.get("filter[provider]"), "psyarxiv,socarxiv");
	assert.equal(url.searchParams.get("filter[date_published][gte]"), "2022-01-01T00:00:00Z");
	assert.equal(url.searchParams.get("filter[date_published][lte]"), "2024-12-31T23:59:59Z");
	assert.equal(url.searchParams.get("page[size]"), "8");
	assert.equal(url.searchParams.get("sort"), "-date_published");
	assert.equal(url.searchParams.has("embed"), false);
	assert.equal(url.toString().includes("embed=primary_file"), false);

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "osf");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 14);
	assert.equal(res.returned, 1);

	const row = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.osfId, "abc12");
	assert.equal(row.doi, "10.31234/osf.io/abc12");
	assert.equal(row.doiUrl, "https://doi.org/10.31234/osf.io/abc12");
	assert.equal(row.publishedVersionDoi, "10.1000/published.version.99");
	assert.equal(row.pdfUrl, "https://osf.io/download/file9988/");
	assert.deepEqual(row.pdfUrls, ["https://osf.io/download/file9988/"]);
	assert.equal(row.venue, "PsyArXiv");
	assert.equal(row.year, 2024);
	assert.equal(row.isOpenAccess, true);
	assert.ok(String(row.abstract).length <= 61);
	assert.doesNotMatch(String(row.abstract), /<\/?(p|b|i)>/);
});

test("osf: DOI lookup handles 200, withdrawn preprint, and 404 not_found", async () => {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		assert.equal(url.pathname, "/v2/preprints/abc12/");
		assert.equal(url.searchParams.has("embed"), false);
		return jsonResponse({
			data: osfPreprintItem({
				attributes: {
					title: "Withdrawn Preprint",
					description: "Removed.",
					date_published: "2023-05-01T00:00:00Z",
					date_withdrawn: "2024-01-02T00:00:00Z",
					doi: "10.1000/only.published",
				},
				links: { html: "https://osf.io/abc12/" },
			}),
		});
	}) as typeof fetch;

	const found = await searchOsf({ query: "10.31234/osf.io/abc12" });
	assert.equal(found.mode, "doi");
	assert.equal(found.returned, 1);
	const row = (found.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.doi, "10.1000/only.published");
	assert.equal(row.pdfUrl, undefined);
	assert.equal(row.isOpenAccess, false);
	assert.equal(row.oaStatus, "withdrawn");

	globalThis.fetch = (async () => new Response(JSON.stringify({ errors: [{ detail: "Not found" }] }), { status: 404 })) as typeof fetch;
	const missing = await searchOsf({ query: "osf:missing99" });
	assert.equal(missing.mode, "doi");
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.not_found, ["osf:missing99"]);
});

test("osf: sends OSF_TOKEN Bearer header without leaking it and handles 502 HTML / malformed JSON / 429 retry", async () => {
	process.env.OSF_TOKEN = "secret-osf-pat-123";
	let calls = 0;
	let seenAuth: string | undefined;
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		calls += 1;
		seenAuth = new Headers(init?.headers).get("authorization") ?? undefined;
		if (calls === 1) {
			return new Response("Rate limit", { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "0" } });
		}
		return jsonResponse({ data: [osfPreprintItem()], links: { meta: { total: 1 } } });
	}) as typeof fetch;

	const ok = await searchOsf({ query: "open science" });
	assert.equal(calls, 2);
	assert.equal(seenAuth, "Bearer secret-osf-pat-123");
	assert.equal(JSON.stringify(ok).includes("secret-osf-pat-123"), false);

	// Long Retry-After fails fast in 1 call
	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } });
	}) as typeof fetch;
	await assert.rejects(() => searchOsf({ query: "open science" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		assert.equal(err.message.includes("secret-osf-pat-123"), false);
		return true;
	});
	assert.equal(longCalls, 1);

	// 502 nginx HTML does not leak HTML or throw SyntaxError
	globalThis.fetch = (async () => new Response("<html><title>502 Bad Gateway</title></html>", {
		status: 502,
		statusText: "Bad Gateway",
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(() => searchOsf({ query: "open science" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 502);
		assert.doesNotMatch(err.message, /<html>/);
		return true;
	});

	// 200 HTML response guarded before JSON.parse
	globalThis.fetch = (async () => new Response("<!doctype html><html>Error</html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(() => searchOsf({ query: "open science" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.doesNotMatch(err.message, /doctype/);
		return true;
	});

	// Malformed JSON on 200
	globalThis.fetch = (async () => new Response('{"data":', { status: 200 })) as typeof fetch;
	await assert.rejects(() => searchOsf({ query: "open science" }), /JSON/);
});

test("osf: active pacer spaces requests when KATIP_NO_REQUEST_PACING is unset", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({ data: [], links: { meta: { total: 0 } } });
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchOsf({ query: "alpha" }),
			searchOsf({ query: "beta" }),
		]);
		for (let i = 0; i < 10 && calls < 2; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(OSF_MIN_GAP_MS);
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
		if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
		else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	}
});
