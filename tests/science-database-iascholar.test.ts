import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
	parseCoreWorkId,
	searchCore,
	setCoreTransportForTests,
} from "../extensions/research-tools/databases/science-database-core.js";
import {
	parseIaScholarQuery,
	searchIaScholar,
	setIaScholarTransportForTests,
} from "../extensions/research-tools/databases/science-database-iascholar.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;
const originalCoreKey = process.env.CORE_API_KEY;

afterEach(() => {
	globalThis.fetch = originalFetch;
	setCoreTransportForTests({});
	setIaScholarTransportForTests({});
	if (originalCoreKey === undefined) delete process.env.CORE_API_KEY;
	else process.env.CORE_API_KEY = originalCoreKey;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

test("parseIaScholarQuery classifies DOI, PMID, PMCID, arXiv, ISBN-13, Wikidata, CORE ID, ORCID, ISSN, UUID and rejects free text", () => {
	assert.deepEqual(parseIaScholarQuery("10.1038/nature12373"), {
		mode: "doi",
		idType: "doi",
		idValue: "10.1038/nature12373",
	});
	assert.deepEqual(parseIaScholarQuery("pmid:23903748"), {
		mode: "id",
		idType: "pmid",
		idValue: "23903748",
	});
	assert.deepEqual(parseIaScholarQuery("PMC4221854"), {
		mode: "id",
		idType: "pmcid",
		idValue: "PMC4221854",
	});
	assert.deepEqual(parseIaScholarQuery("arxiv:2309.08600v2"), {
		mode: "id",
		idType: "arxiv",
		idValue: "2309.08600",
	});
	assert.deepEqual(parseIaScholarQuery("isbn:978-0-262-03561-3"), {
		mode: "id",
		idType: "isbn13",
		idValue: "9780262035613",
	});
	assert.deepEqual(parseIaScholarQuery("Q34460861"), {
		mode: "id",
		idType: "wikidata_qid",
		idValue: "Q34460861",
	});
	assert.deepEqual(parseIaScholarQuery("core_id:24814521"), {
		mode: "id",
		idType: "core_id",
		idValue: "24814521",
	});
	assert.deepEqual(parseIaScholarQuery("orcid:0000-0002-1825-0097"), {
		mode: "creator",
		orcid: "0000-0002-1825-0097",
	});
	assert.deepEqual(parseIaScholarQuery("issn:0028-0836"), {
		mode: "container",
		issnl: "0028-0836",
	});
	assert.deepEqual(parseIaScholarQuery("df9cbd15-174e-4e0d-84cf-ffa9daed96e7"), {
		mode: "release",
		releaseId: "df9cbd15-174e-4e0d-84cf-ffa9daed96e7",
	});
	assert.throws(() => parseIaScholarQuery("federated learning"), /serbest metin araması desteklemez/i);
});

test("iascholar resolves DOI release with container metadata and Wayback Machine preserved PDF", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		seen.push(url.toString());
		if (url.pathname === "/api/fatcat/v2/release/lookup") {
			assert.equal(url.searchParams.get("id_type"), "doi");
			assert.equal(url.searchParams.get("id_value"), "10.1038/nature12373");
			return jsonResponse({
				id: "df9cbd15-174e-4e0d-84cf-ffa9daed96e7",
				work_id: "ce1e9ac2-b011-406c-9b6a-fec12164c087",
				container_id: "1c4a3423-7d8e-4080-a760-62fb43d63dbb",
				title: "Nanometre-scale thermometry in a living cell",
				release_year: 2013,
				release_date: "2013-08-01",
				release_type: "article-journal",
				release_stage: "published",
				publisher: "Springer Nature",
				language: "en",
				license_slug: "cc-by",
				contribs: [{ raw_name: "G. Kucsko", role: "author" }, { raw_name: "P. C. Maurer", role: "author" }],
				extids: [
					{ id_type: "doi", id_value: "10.1038/nature12373" },
					{ id_type: "pmid", id_value: "23903748" },
					{ id_type: "pmcid", id_value: "PMC4221854" },
					{ id_type: "core_id", id_value: "24814521" },
				],
				abstracts: [{ content: "<p>Nanoscale diamond thermometry inside living cells.</p>" }],
			});
		}
		if (url.pathname === "/api/fatcat/v2/release/df9cbd15-174e-4e0d-84cf-ffa9daed96e7/files") {
			return jsonResponse({
				items: [
					{
						id: "file-1",
						mimetype: "application/pdf",
						size_bytes: 1019584,
						sha256: "abc123",
						urls: [
							{ rel: "webarchive", url: "https://web.archive.org/web/20180722064723/https://dash.harvard.edu/paper.pdf" },
							{ rel: "web", url: "https://dash.harvard.edu/paper.pdf" },
						],
					},
				],
			});
		}
		if (url.pathname === "/api/fatcat/v2/release/df9cbd15-174e-4e0d-84cf-ffa9daed96e7/container") {
			return jsonResponse({
				id: "1c4a3423-7d8e-4080-a760-62fb43d63dbb",
				name: "Nature",
				issnl: "0028-0836",
				publisher: "Springer Science and Business Media LLC",
			});
		}
		throw new Error(`unexpected URL ${url.toString()}`);
	};

	const result = await scienceDatabaseSearch({ source: "iascholar", query: "10.1038/nature12373" });
	assert.equal(result.source, "iascholar");
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 1);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.title, "Nanometre-scale thermometry in a living cell");
	assert.equal(row.venue, "Nature");
	assert.equal(row.issnl, "0028-0836");
	assert.equal(row.pmid, "23903748");
	assert.equal(row.pmcid, "PMC4221854");
	assert.equal(row.coreId, "24814521");
	assert.equal(row.waybackPdfUrl, "https://web.archive.org/web/20180722064723/https://dash.harvard.edu/paper.pdf");
	assert.equal(row.pdfUrl, "https://web.archive.org/web/20180722064723/https://dash.harvard.edu/paper.pdf");
	assert.equal(
		row.fulltextRedirectUrl,
		"https://scholar.archive.org/api/fatcat/v2/release/lookup/fulltext?id_type=doi&id_value=10.1038%2Fnature12373",
	);
	assert.equal(row.abstract, "Nanoscale diamond thermometry inside living cells.");
	assert.equal(seen.length, 3);
});

test("iascholar returns clean not_found envelope on 404 and supports paginated ORCID creator & ISSN container listings", async () => {
	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === "/api/fatcat/v2/release/lookup") {
			return jsonResponse({ detail: "not found" }, 404);
		}
		if (url.pathname === "/api/fatcat/v2/creator/lookup") {
			return jsonResponse({ id: "creator-uuid-1", display_name: "Ada Lovelace" });
		}
		if (url.pathname === "/api/fatcat/v2/creator/creator-uuid-1/releases") {
			assert.equal(url.searchParams.get("limit"), "2");
			assert.equal(url.searchParams.get("offset"), "2");
			return jsonResponse({
				count: 10,
				items: [
					{ id: "rel-3", title: "Analytical Engine Note 3", release_year: 2024, contribs: [{ raw_name: "Ada Lovelace" }], extids: [] },
					{ id: "rel-4", title: "Analytical Engine Note 4", release_year: 2023, contribs: [{ raw_name: "Ada Lovelace" }], extids: [] },
				],
			});
		}
		if (url.pathname === "/api/fatcat/v2/container/lookup") {
			return jsonResponse({ id: "cont-uuid-1", name: "Nature", issnl: "0028-0836", publisher: "Springer" });
		}
		if (url.pathname === "/api/fatcat/v2/container/cont-uuid-1/releases") {
			return jsonResponse({
				count: 1,
				items: [{ id: "rel-n1", title: "Nature Study", release_year: 2025, contribs: [], extids: [] }],
			});
		}
		throw new Error(`unexpected URL ${url.toString()}`);
	};

	const miss = await searchIaScholar({ query: "10.9999/missing-paper" });
	assert.equal(miss.returned, 0);
	assert.deepEqual(miss.not_found, ["10.9999/missing-paper"]);

	const creatorPage = await scienceDatabaseSearch({
		source: "iascholar",
		query: "orcid:0000-0002-1825-0097",
		limit: 2,
		offset: 2,
	});
	assert.equal(creatorPage.mode, "creator");
	assert.equal(creatorPage.returned, 2);
	assert.equal(creatorPage.offset, 2);
	assert.equal(creatorPage.hasMore, true);
	assert.deepEqual((creatorPage.results as Array<Record<string, unknown>>).map((r) => r.id), ["rel-3", "rel-4"]);

	const containerRes = await searchIaScholar({ query: "issn:0028-0836", limit: 5 });
	assert.equal(containerRes.mode, "container");
	assert.equal(containerRes.returned, 1);
	assert.equal((containerRes.results as Array<Record<string, unknown>>)[0]?.venue, "Nature");
});

test("CORE v3 supports year_from/year_to/language/type filters, sort=pub_date, native offset, core:<id> lookup, and 429 retry", async () => {
	assert.equal(parseCoreWorkId("core:5109632"), "5109632");
	assert.equal(parseCoreWorkId("https://core.ac.uk/works/5109632"), "5109632");
	assert.equal(parseCoreWorkId("federated learning"), undefined);

	setCoreTransportForTests({ retryDelayMs: 1 });
	const seen: URL[] = [];
	let searchCalls = 0;

	globalThis.fetch = async (input) => {
		const url = new URL(String(input));
		seen.push(url);
		if (url.pathname === "/v3/works/5109632") {
			return jsonResponse({
				id: 5109632,
				title: "CORE Direct Work",
				doi: "10.1000/core-work",
				yearPublished: 2024,
				citationCount: 17,
				documentType: "research",
				language: { code: "en", name: "English" },
				publisher: "Open Press",
				dataProviders: [{ name: "MIT DSpace" }],
				authors: [{ name: "Jane Doe" }],
				abstract: "Direct CORE v3 work abstract.",
				downloadUrl: "https://core.ac.uk/download/pdf/5109632.pdf",
			});
		}
		if (url.pathname === "/v3/search/works/") {
			searchCalls += 1;
			if (searchCalls === 1) {
				return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "0" });
			}
			return jsonResponse({
				totalHits: 42,
				results: [
					{
						id: 9001,
						title: "Federated Learning in Healthcare",
						yearPublished: 2024,
						citationCount: 8,
						documentType: "research",
						language: { code: "en" },
						authors: [{ name: "Ali Yılmaz" }],
						abstract: "A filtered CORE v3 result.",
						links: [{ type: "display", url: "https://core.ac.uk/works/9001" }],
					},
				],
			});
		}
		throw new Error(`unexpected URL ${url.toString()}`);
	};

	const byId = await searchCore({ query: "core:5109632" });
	assert.equal(byId.mode, "id");
	assert.equal(byId.returned, 1);
	const idRow = (byId.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(idRow.id, "5109632");
	assert.equal(idRow.citationCount, 17);
	assert.equal(idRow.language, "en");
	assert.equal(idRow.publisher, "Open Press");
	assert.deepEqual(idRow.dataProviders, ["MIT DSpace"]);

	const filtered = await scienceDatabaseSearch({
		source: "core",
		query: "federated learning year_from=2022 year_to=2025 language=en type=research",
		limit: 5,
		offset: 5,
		sort: "pub_date",
	});
	assert.equal(filtered.mode, "query");
	assert.equal(filtered.offset, 5);
	assert.equal(filtered.hasMore, true);
	assert.equal(searchCalls, 2);
	const searchUrl = seen.find((u) => u.pathname === "/v3/search/works/")!;
	assert.equal(
		searchUrl.searchParams.get("q"),
		'(federated learning) AND yearPublished>=2022 AND yearPublished<=2025 AND language.code:en AND documentType:"research"',
	);
	assert.equal(searchUrl.searchParams.get("offset"), "5");
	assert.equal(searchUrl.searchParams.get("limit"), "5");
	assert.equal(searchUrl.searchParams.get("sort"), "yearPublished:desc");
});
