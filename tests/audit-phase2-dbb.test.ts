import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { searchDataCite } from "../extensions/research-tools/databases/science-database-datacite.js";
import { searchDblp, searchDblpRest, setDblpTransportForTests } from "../extensions/research-tools/databases/science-database-dblp.js";
import { searchEric, setEricTransportForTests } from "../extensions/research-tools/databases/science-database-eric.js";
import { parseFullTextXml, parseJatsPermissionsXml } from "../extensions/research-tools/databases/science-database-pubmed-parsers.js";
import { searchZenodo } from "../extensions/research-tools/databases/science-database-zenodo.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalZenodoToken = process.env.ZENODO_TOKEN;
const originalOpenAlexKey = process.env.OPENALEX_API_KEY;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setEricTransportForTests({ retryDelayMs: 0 });
	setDblpTransportForTests({ retryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEricTransportForTests({});
	setDblpTransportForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalZenodoToken === undefined) delete process.env.ZENODO_TOKEN;
	else process.env.ZENODO_TOKEN = originalZenodoToken;
	if (originalOpenAlexKey === undefined) delete process.env.OPENALEX_API_KEY;
	else process.env.OPENALEX_API_KEY = originalOpenAlexKey;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", ...headers },
	});
}

test("DBB-01: DataCite, ERIC, and Zenodo parenthesize implicit-OR and || queries with filters", async () => {
	const seen: Array<{ source: string; q: string | null }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.datacite.org") {
			seen.push({ source: "datacite", q: url.searchParams.get("query") });
			return jsonResponse({ data: [], meta: { total: 0 } });
		}
		if (url.hostname === "api.ies.ed.gov") {
			seen.push({ source: "eric", q: url.searchParams.get("search") });
			return jsonResponse({ response: { numFound: 0, start: 0, docs: [] } });
		}
		seen.push({ source: "zenodo", q: url.searchParams.get("q") });
		return jsonResponse({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;

	delete process.env.ZENODO_TOKEN;
	await searchDataCite({ query: "alpha beta year_from=2022" });
	await searchDataCite({ query: "alpha || beta year_from=2022" });
	await searchDataCite({ query: "(alpha beta) year_from=2022" });
	await searchDataCite({ query: "(alpha) (beta) year_from=2022" });

	await searchEric({ query: "stem literacy year_from=2022" });
	await searchEric({ query: "stem || literacy peer_reviewed=true" });
	await searchEric({ query: "(stem literacy) year_from=2022" });

	await searchZenodo({ query: "climate model year_from=2022 year_to=2024" });
	await searchZenodo({ query: "climate || model year_from=2022" });
	await searchZenodo({ query: "(climate model) year_from=2022" });

	assert.deepEqual(seen, [
		{ source: "datacite", q: "(alpha beta) AND publicationYear:[2022 TO *]" },
		{ source: "datacite", q: "(alpha || beta) AND publicationYear:[2022 TO *]" },
		{ source: "datacite", q: "(alpha beta) AND publicationYear:[2022 TO *]" },
		{ source: "datacite", q: "((alpha) (beta)) AND publicationYear:[2022 TO *]" },
		{ source: "eric", q: "(stem literacy) AND publicationdateyear:[2022 TO *]" },
		{ source: "eric", q: "(stem || literacy) AND peerreviewed:T" },
		{ source: "eric", q: "(stem literacy) AND publicationdateyear:[2022 TO *]" },
		{ source: "zenodo", q: "(climate model) AND publication_date:[2022-01-01 TO 2024-12-31]" },
		{ source: "zenodo", q: "(climate || model) AND publication_date:[2022-01-01 TO 2100-12-31]" },
		{ source: "zenodo", q: "(climate model) AND publication_date:[2022-01-01 TO 2100-12-31]" },
	]);
});

test("DBB-02: openalex_search_works and bioc support offset=50, limit=25 through scienceDatabaseSearch", async () => {
	delete process.env.OPENALEX_API_KEY;
	let openAlexPerPage: string | null = null;
	const biocBatchSizes: number[] = [];

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.openalex.org") {
			openAlexPerPage = url.searchParams.get("per-page");
			const count = Number(openAlexPerPage ?? "0");
			return jsonResponse({
				meta: { count: 120 },
				results: Array.from({ length: count }, (_, idx) => ({
					id: `https://openalex.org/W${idx + 1}`,
					title: `Work ${idx + 1}`,
					publication_year: 2024,
				})),
			});
		}
		const match = url.pathname.match(/\/BioC_json\/([^/]+)\/unicode$/);
		const ids = decodeURIComponent(match?.[1] ?? "").split(",").filter(Boolean);
		biocBatchSizes.push(ids.length);
		return jsonResponse([{
			bioctype: "BioCCollection",
			documents: ids.map((id) => ({
				id,
				infons: { license: "CC BY" },
				passages: [{ offset: 0, infons: { section_type: "TITLE", type: "front", "article-id_pmc": id }, text: `Title ${id}` }],
			})),
		}]);
	}) as typeof fetch;

	const oa = await scienceDatabaseSearch({
		source: "openalex",
		query: "openalex_search_works:crispr",
		offset: 50,
		limit: 25,
	});
	assert.equal(openAlexPerPage, "75");
	assert.equal(oa.offset, 50);
	assert.equal(oa.returned, 25);
	assert.equal(oa.hasMore, true);
	const oaRows = oa.results as Array<Record<string, unknown>>;
	assert.equal(oaRows[0]?.openalex_id, "W51");
	assert.equal(oaRows[24]?.openalex_id, "W75");

	const pmcids = Array.from({ length: 80 }, (_, idx) => `PMC${1000 + idx}`);
	const bioc = await scienceDatabaseSearch({
		source: "bioc",
		query: pmcids.join(","),
		offset: 50,
		limit: 25,
	});
	assert.deepEqual(biocBatchSizes.sort((a, b) => b - a), [20, 20, 20, 15]);
	assert.equal(bioc.offset, 50);
	assert.equal(bioc.returned, 25);
	const biocRows = bioc.results as Array<Record<string, unknown>>;
	assert.equal(biocRows[0]?.pmcid, "PMC1050");
	assert.equal(biocRows[24]?.pmcid, "PMC1074");
});

test("DBB-03: DBLP routes year filters to SPARQL primary and REST fallback over-fetches with honest counts", async () => {
	const seenHosts: string[] = [];
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenHosts.push(url.hostname);
		seenUrls.push(url);
		if (url.hostname === "sparql.dblp.org") {
			return jsonResponse({
				head: { vars: ["publ", "title", "year"] },
				results: {
					bindings: [{
						publ: { type: "uri", value: "https://dblp.org/rec/conf/icml/New24" },
						title: { type: "literal", value: "Graph Neural 2024" },
						year: { type: "literal", value: "2024" },
					}],
				},
			});
		}
		throw new Error(`Unexpected host ${url.hostname}`);
	}) as typeof fetch;

	const sparqlPrimary = await searchDblp({ query: "graph neural year_from=2022 year_to=2024", limit: 5 });
	assert.deepEqual(seenHosts, ["sparql.dblp.org"]);
	assert.match(seenUrls[0]!.searchParams.get("query") ?? "", />= 2022/);
	assert.equal(sparqlPrimary.returned, 1);

	const fallbackUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		fallbackUrls.push(url);
		if (url.hostname === "sparql.dblp.org") {
			return new Response("Unavailable", { status: 503 });
		}
		return jsonResponse({
			result: {
				hits: {
					"@total": "500",
					hit: [
						{ "@id": "1", info: { title: "Old 2019", year: "2019", key: "conf/a/19" } },
						{ "@id": "2", info: { title: "Mid 2022", year: "2022", key: "conf/a/22" } },
						{ "@id": "3", info: { title: "New 2024", year: "2024", key: "conf/a/24" } },
						{ "@id": "4", info: { title: "Fit 2023", year: "2023", key: "conf/a/23" } },
					],
				},
			},
		});
	}) as typeof fetch;

	const fallback = await searchDblp({ query: "graph neural year_from=2022", sort: "pub_date", limit: 2, offset: 1 });
	const restUrl = fallbackUrls.find((u) => u.hostname === "dblp.org")!;
	assert.equal(restUrl.searchParams.get("h"), "200");
	assert.equal(restUrl.searchParams.get("f"), null);
	assert.equal(fallback.totalCount, 3);
	assert.equal(fallback.filteredFrom, 500);
	assert.equal(fallback.sampledHits, 4);
	assert.equal(fallback.hasMore, false);
	assert.match(String(fallback.note), /4\/500/);
	assert.deepEqual((fallback.results as Array<Record<string, unknown>>).map((r) => r.year), [2023, 2022]);

	globalThis.fetch = (async () => jsonResponse({
		result: {
			hits: {
				"@total": "3",
				hit: [
					{ "@id": "1", info: { title: "Old 2018", year: "2018", key: "conf/a/18" } },
					{ "@id": "2", info: { title: "New 2024", year: "2024", key: "conf/a/24" } },
					{ "@id": "3", info: { title: "New 2023", year: "2023", key: "conf/a/23" } },
				],
			},
		},
	})) as typeof fetch;
	const exactRest = await searchDblpRest({ query: "graph neural year_from=2022", limit: 5 });
	assert.equal(exactRest.totalCount, 2);
	assert.equal(exactRest.filteredFrom, 3);
	assert.equal(exactRest.sampledHits, undefined);
	assert.equal(exactRest.hasMore, false);
});

test("DBB-04: PubMed and Europe PMC unwrap pmc-articleset and guard empty bodies", async () => {
	const singleSet = `<pmc-articleset><article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><article-id pub-id-type="pmid">12345</article-id><title-group><article-title>Wrapped Title</article-title></title-group><abstract><p>Wrapped abstract.</p></abstract><permissions><license license-type="cc-by" xlink:href="https://creativecommons.org/licenses/by/4.0/"/></permissions></article-meta></front><body><sec><title>Intro</title><p>Wrapped body.</p><fig id="f1"><label>Fig 1</label><caption><p>Cap 1</p></caption></fig></sec></body></article></pmc-articleset>`;
	const multiSet = `<pmc-articleset><article><front><article-meta><title-group><article-title>First Article</article-title></title-group><permissions><license license-type="cc-by"/></permissions></article-meta></front><body><sec><title>Intro</title><p>First body.</p></sec></body></article><article><front><article-meta><title-group><article-title>Second Article</article-title></title-group><permissions><license license-type="closed"/></permissions></article-meta></front><body><sec><title>Other</title><p>Second body.</p><fig id="f2"><label>Fig 2</label><caption><p>Second cap</p></caption></fig></sec></body></article></pmc-articleset>`;
	const noBodySet = `<pmc-articleset><article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta><title-group><article-title>Metadata Only</article-title></title-group><permissions><license license-type="cc-by" xlink:href="https://creativecommons.org/licenses/by/4.0/"/></permissions></article-meta></front></article></pmc-articleset>`;
	const emptySet = `<pmc-articleset></pmc-articleset>`;

	const single = parseFullTextXml(singleSet, "PMC111");
	assert.equal(single.fullTextStatus, "retrieved");
	assert.equal(single.fullTextAvailable, true);
	assert.equal(single.sectionCount, 1);
	assert.equal(single.title, "Wrapped Title");
	assert.deepEqual(single.license, {
		type: "cc-by",
		url: "https://creativecommons.org/licenses/by/4.0/",
		isOpenAccess: true,
	});
	assert.deepEqual(parseJatsPermissionsXml(singleSet).license, single.license);

	const multi = parseFullTextXml(multiSet, "PMC222");
	assert.equal(multi.title, "First Article");
	assert.equal(multi.sectionCount, 1);
	assert.deepEqual(multi.license, { type: "cc-by", isOpenAccess: true });

	const noBody = parseFullTextXml(noBodySet, "PMC333");
	assert.equal(noBody.fullTextStatus, "not_retrieved");
	assert.equal(noBody.fullTextAvailable, false);
	assert.equal(noBody.sectionCount, 0);
	assert.equal((noBody.license as Record<string, unknown>).isOpenAccess, true);
	assert.equal((noBody.license as Record<string, unknown>).type, "cc-by");

	const empty = parseFullTextXml(emptySet, "PMC444");
	assert.equal(empty.fullTextStatus, "not_retrieved");
	assert.equal(empty.fullTextAvailable, false);
	assert.equal(empty.sectionCount, 0);
	assert.deepEqual(empty.license, { isOpenAccess: false });

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/search?")) {
			return jsonResponse({
				resultList: {
					result: [{ id: "1", pmid: "1", pmcid: "PMC222", isOpenAccess: "Y", inEPMC: "Y", inPMC: "Y", title: "Fallback" }],
				},
			});
		}
		return new Response(multiSet, { status: 200, headers: { "content-type": "application/xml" } });
	}) as typeof fetch;

	const epmc = await scienceDatabaseSearch({ source: "europepmc", query: "fulltext:PMC222", limit: 1 });
	const row = (epmc.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.fullTextStatus, "retrieved");
	assert.equal(row.title, "First Article");
	assert.equal(row.sectionCount, 1);
	assert.equal(row.nFigures, 0);
	assert.deepEqual(row.figureCaptions, []);
});
