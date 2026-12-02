import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";

import {
	EXTENDED_SCIENCE_DATABASE_SOURCE_IDS,
	isExtendedScienceDatabaseSource,
} from "../extensions/research-tools/databases/science-database-dispatch.js";
import {
	registerScienceDatabaseTools,
	scienceDatabaseSearch,
	type ScienceDatabaseSource,
} from "../extensions/research-tools/databases/science-databases.js";
import {
	resolveSite,
	SEARCH_SITES,
	SITE_ALIASES,
	siteListLines,
	sitePickerItems,
} from "../extensions/research-tools/commands/search-sites.js";
import {
	resolveSite as reexportedResolveSite,
	SEARCH_SITES as REEXPORTED_SEARCH_SITES,
} from "../extensions/research-tools/commands/search-command.js";

const originalFetch = globalThis.fetch;
const originalNoPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalCrossrefMailto = process.env.CROSSREF_MAILTO;
const originalNcbiEmail = process.env.NCBI_EMAIL;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalNoPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalNoPacing;
	if (originalCrossrefMailto === undefined) delete process.env.CROSSREF_MAILTO;
	else process.env.CROSSREF_MAILTO = originalCrossrefMailto;
	if (originalNcbiEmail === undefined) delete process.env.NCBI_EMAIL;
	else process.env.NCBI_EMAIL = originalNcbiEmail;
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeMockRouter(requests: URL[]) {
	return async (input: RequestInfo | URL): Promise<Response> => {
		const url = new URL(String(input));
		requests.push(url);

		if (url.hostname === "www.ncbi.nlm.nih.gov" && url.pathname.includes("pmcoa.cgi")) {
			return jsonResponse({
				documents: [{
					id: "PMC7029759",
					infons: { article_id_pmc: "PMC7029759", article_id_pmid: "32089156", doi: "10.1186/s13059-020-01967-y" },
					passages: [
						{ offset: 0, infons: { section_type: "TITLE", type: "front" }, text: "BioC full text article" },
						{ offset: 30, infons: { section_type: "ABSTRACT", type: "abstract" }, text: "Structured abstract passage." },
					],
				}],
			});
		}

		if (url.hostname === "api.openaire.eu") {
			const size = Number(url.searchParams.get("pageSize") ?? "4");
			const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
			const startIdx = (page - 1) * size;
			const results = Array.from({ length: Math.min(size, 6) }, (_, i) => {
				const num = startIdx + i + 1;
				return {
					id: `openaire-id-${num}`,
					mainTitle: `OpenAIRE Study ${num}`,
					publicationDate: `202${5 - (i % 3)}-05-01`,
					type: "publication",
					pids: [{ scheme: "doi", value: `10.1000/oa.${num}` }],
					authors: [{ fullName: `Author ${num}` }],
					descriptions: [`OpenAIRE abstract ${num}`],
				};
			});
			return jsonResponse({ header: { numFound: 25 }, results });
		}

		if (url.hostname === "api.datacite.org") {
			const size = Number(url.searchParams.get("page[size]") ?? "4");
			const page = Math.max(1, Number(url.searchParams.get("page[number]") ?? "1"));
			const startIdx = (page - 1) * size;
			const data = Array.from({ length: Math.min(size, 6) }, (_, i) => {
				const num = startIdx + i + 1;
				return {
					id: `10.5281/dc.${num}`,
					type: "dois",
					attributes: {
						doi: `10.5281/dc.${num}`,
						titles: [{ title: `DataCite Dataset ${num}` }],
						publicationYear: 2025 - (i % 2),
						publisher: "Zenodo",
						types: { resourceTypeGeneral: "Dataset" },
						creators: [{ name: `Creator ${num}` }],
						descriptions: [{ description: `DataCite description ${num}` }],
						url: `https://doi.org/10.5281/dc.${num}`,
					},
				};
			});
			return jsonResponse({ meta: { total: 18 }, data });
		}

		if (url.hostname === "search.harman.ulakbim.gov.tr") {
			const size = Number(url.searchParams.get("limit") ?? "4");
			const hits = Array.from({ length: Math.min(size, 6) }, (_, i) => ({
				_id: `harman-${i + 1}`,
				_source: {
					title: [`Harman Çalışması ${i + 1}`],
					creator: [`Yazar ${i + 1}`],
					date: [String(2020 + i)],
					description: [`Harman özeti ${i + 1}`],
					identifier: [`https://acikarsiv.example.edu.tr/handle/1234/${i + 1}`],
					language: ["tur"],
					rights: ["openAccess"],
				},
			}));
			return jsonResponse({ hits: { total: { value: 20 }, hits } });
		}

		if (url.hostname === "api.osf.io") {
			const size = Number(url.searchParams.get("page[size]") ?? "4");
			const data = Array.from({ length: Math.min(size, 6) }, (_, i) => ({
				id: `osf${i + 1}a`,
				type: "preprints",
				attributes: {
					title: `OSF Preprint ${i + 1}`,
					description: `OSF abstract ${i + 1}`,
					date_published: `2025-0${(i % 9) + 1}-15T00:00:00Z`,
					doi: `10.31234/osf.io/osf${i + 1}a`,
				},
				links: { html: `https://osf.io/preprints/psyarxiv/osf${i + 1}a` },
				relationships: { provider: { data: { id: "psyarxiv", type: "preprint-providers" } } },
			}));
			return jsonResponse({ data, links: { meta: { total: 15 } } });
		}

		if (url.hostname === "zenodo.org") {
			const size = Number(url.searchParams.get("size") ?? "4");
			const hits = Array.from({ length: Math.min(size, 6) }, (_, i) => ({
				id: 10000 + i,
				doi: `10.5281/zenodo.${10000 + i}`,
				links: { self_html: `https://zenodo.org/records/${10000 + i}` },
				metadata: {
					title: `Zenodo Artifact ${i + 1}`,
					publication_date: `2025-01-0${(i % 9) + 1}`,
					creators: [{ name: `Researcher ${i + 1}` }],
					description: `Zenodo description ${i + 1}`,
					resource_type: { type: "dataset" },
					access_right: "open",
				},
			}));
			return jsonResponse({ hits: { total: 30, hits } });
		}

		if (url.hostname === "clinicaltrials.gov") {
			const size = Number(url.searchParams.get("pageSize") ?? "4");
			const studies = Array.from({ length: Math.min(size, 6) }, (_, i) => ({
				protocolSection: {
					identificationModule: {
						nctId: `NCT0428070${i}`,
						briefTitle: `Clinical Trial ${i + 1}`,
					},
					statusModule: {
						overallStatus: "COMPLETED",
						startDateStruct: { date: "2024-06-01" },
					},
					designModule: { studyType: "INTERVENTIONAL", phases: ["PHASE3"] },
					conditionsModule: { conditions: ["Migraine"] },
					descriptionModule: { briefSummary: `Clinical summary ${i + 1}` },
				},
			}));
			return jsonResponse({ totalCount: 12, studies });
		}

		if (url.hostname === "api.opencitations.net") {
			return jsonResponse([
				{ oci: "0601-0602", citing: "doi:10.1000/cite.1", cited: "doi:10.1108/jd-12-2013-0166", creation: "2022-03" },
				{ oci: "0601-0603", citing: "doi:10.1000/cite.2", cited: "doi:10.1108/jd-12-2013-0166", creation: "2025-08" },
				{ oci: "0601-0604", citing: "doi:10.1000/cite.3", cited: "doi:10.1108/jd-12-2013-0166", creation: "2024-01" },
				{ oci: "0601-0605", citing: "doi:10.1000/cite.4", cited: "doi:10.1108/jd-12-2013-0166", creation: "2023-05" },
			]);
		}

		if (url.hostname === "dblp.org" && url.pathname === "/search/publ/api") {
			const off = Number(url.searchParams.get("f") ?? "0");
			const lim = Number(url.searchParams.get("h") ?? "5");
			const hit = Array.from({ length: Math.min(lim, 4) }, (_, i) => ({
				"@id": String(off + i + 1),
				info: {
					title: `DBLP Paper ${off + i + 1}`,
					authors: { author: [{ text: `Author ${off + i + 1}` }] },
					venue: "ICML",
					year: String(2025 - i),
					doi: `10.1000/dblp.${off + i + 1}`,
					key: `conf/icml/Paper${off + i + 1}`,
					url: `https://dblp.org/rec/conf/icml/Paper${off + i + 1}`,
				},
			}));
			return jsonResponse({ result: { hits: { "@total": "40", hit } } });
		}

		if (url.hostname === "sparql.dblp.org") {
			const sparql = url.searchParams.get("query") ?? "";
			const offsetMatch = /\bOFFSET\s+(\d+)/i.exec(sparql);
			const limitMatch = /\bLIMIT\s+(\d+)/i.exec(sparql);
			const off = offsetMatch ? Number(offsetMatch[1]) : 0;
			const lim = limitMatch ? Number(limitMatch[1]) : 5;
			const bindings = Array.from({ length: Math.min(lim, 4) }, (_, i) => ({
				publ: { type: "uri", value: `https://dblp.org/rec/conf/icml/Paper${off + i + 1}` },
				title: { type: "literal", value: `DBLP Paper ${off + i + 1}` },
				year: { type: "literal", value: String(2025 - i) },
				venue: { type: "literal", value: "ICML" },
				doi: { type: "literal", value: `10.1000/dblp.${off + i + 1}` },
				authors: { type: "literal", value: `Author ${off + i + 1}` },
			}));
			return jsonResponse({ head: { vars: ["publ", "title", "year", "venue", "doi", "authors"] }, results: { bindings } });
		}

		if (url.hostname === "api.ies.ed.gov") {
			const start = Number(url.searchParams.get("start") ?? "0");
			const rows = Number(url.searchParams.get("rows") ?? "5");
			const docs = Array.from({ length: Math.min(rows, 4) }, (_, i) => ({
				id: `EJ${600000 + start + i}`,
				title: `ERIC Study ${start + i + 1}`,
				author: [`Educator ${start + i + 1}`],
				publicationdateyear: 2025 - (i % 3),
				source: "Journal of Education",
				description: `ERIC abstract ${start + i + 1}`,
				peerreviewed: "T",
				e_fulltextauth: 1,
			}));
			return jsonResponse({ response: { numFound: 40, start, docs } });
		}

		if (url.hostname === "api.openalex.org") {
			return jsonResponse({
				meta: { count: 1 },
				results: [{
					id: "https://openalex.org/W1001",
					doi: "https://doi.org/10.1000/oa.sort",
					title: "OpenAlex Sorted Work",
					publication_year: 2026,
					publication_date: "2026-01-15",
				}],
			});
		}

		if (url.hostname === "api.crossref.org") {
			return jsonResponse({
				message: {
					"total-results": 1,
					items: [{
						DOI: "10.1000/cr.sort",
						title: ["Crossref Sorted Work"],
						"published-online": { "date-parts": [[2026, 2, 1]] },
						author: [{ given: "Ada", family: "Lovelace" }],
						URL: "https://doi.org/10.1000/cr.sort",
					}],
				},
			});
		}

		if (url.hostname === "scholar.archive.org") {
			if (url.pathname === "/api/fatcat/v2/release/lookup") {
				return jsonResponse({
					id: "df9cbd15-174e-4e0d-84cf-ffa9daed96e7",
					title: "IA Scholar Fatcat Study",
					release_year: 2024,
					contribs: [{ raw_name: "Ada Lovelace", role: "author" }],
					extids: [{ id_type: "doi", id_value: "10.1038/nature12373" }],
				});
			}
			if (url.pathname.endsWith("/files")) {
				return jsonResponse({
					items: [{
						mimetype: "application/pdf",
						urls: [{ rel: "webarchive", url: "https://web.archive.org/web/20240101000000/https://example.org/paper.pdf" }],
					}],
				});
			}
			return jsonResponse({ items: [] });
		}

		throw new Error(`unexpected URL ${url.toString()}`);
	};
}

test("all 11 new sources dispatch through scienceDatabaseSearch with schema, source, and sort forwarding", async () => {
	const requests: URL[] = [];
	globalThis.fetch = makeMockRouter(requests);

	assert.equal(EXTENDED_SCIENCE_DATABASE_SOURCE_IDS.length, 20);
	const cases: Array<{ source: ScienceDatabaseSource; query: string; checkUrl?: (u: URL) => void }> = [
		{ source: "bioc", query: "PMC7029759" },
		{
			source: "openaire",
			query: "federated learning",
			checkUrl: (u) => assert.equal(u.searchParams.get("sortBy"), "publicationDate DESC"),
		},
		{
			source: "datacite",
			query: "climate dataset",
			checkUrl: (u) => assert.equal(u.searchParams.get("sort"), "-published"),
		},
		{ source: "harman", query: "yapay zeka" },
		{
			source: "osf",
			query: "working memory",
			checkUrl: (u) => assert.equal(u.searchParams.get("sort"), "-date_published"),
		},
		{
			source: "zenodo",
			query: "protein folding",
			checkUrl: (u) => assert.equal(u.searchParams.get("sort"), "newest"),
		},
		{
			source: "clinicaltrials",
			query: "migraine",
			checkUrl: (u) => assert.equal(u.searchParams.get("sort"), "LastUpdatePostDate:desc"),
		},
		{ source: "opencitations", query: "10.1108/jd-12-2013-0166" },
		{
			source: "dblp",
			query: "transformer attention",
			checkUrl: (u) => {
				assert.equal(u.hostname, "dblp.org");
				assert.equal(u.pathname, "/search/publ/api");
				assert.equal(u.searchParams.get("q"), "transformer attention");
			},
		},
		{
			source: "eric",
			query: "formative assessment",
			checkUrl: (u) => assert.equal(u.searchParams.get("sort"), "publicationdateyear desc"),
		},
		{
			source: "iascholar",
			query: "10.1038/nature12373",
			checkUrl: (u) => {
				assert.equal(u.hostname, "scholar.archive.org");
				assert.equal(u.pathname, "/api/fatcat/v2/release/lookup");
			},
		},
	];

	for (const entry of cases) {
		assert.equal(isExtendedScienceDatabaseSource(entry.source), true);
		const startIdx = requests.length;
		const res = await scienceDatabaseSearch({
			source: entry.source,
			query: entry.query,
			limit: 2,
			sort: "pub_date",
		});
		assert.equal(res.schema, "katip.scienceDatabaseSearch.v1", `${entry.source} schema mismatch`);
		assert.equal(res.source, entry.source, `${entry.source} source mismatch`);
		const rows = res.results as Array<Record<string, unknown>>;
		assert.ok(rows.length >= 1 && rows.length <= 2, `${entry.source} expected 1..2 rows, got ${rows.length}`);
		if (entry.checkUrl) {
			const reqUrl = requests[startIdx];
			assert.ok(reqUrl, `${entry.source} made no HTTP request`);
			entry.checkUrl(reqUrl);
		}
	}
});

test("pagination slicing works for both window-sliced and native-offset new sources", async () => {
	const requests: URL[] = [];
	globalThis.fetch = makeMockRouter(requests);

	// Window-sliced: OpenAIRE fetches window=4 and dispatcher slices [2, 4)
	const oaPage = await scienceDatabaseSearch({ source: "openaire", query: "ml", limit: 2, offset: 2 });
	const oaRows = oaPage.results as Array<{ title?: string }>;
	assert.equal(oaPage.offset, 2);
	assert.equal(oaPage.returned, 2);
	assert.equal(oaPage.hasMore, true);
	assert.deepEqual(oaRows.map((r) => r.title), ["OpenAIRE Study 3", "OpenAIRE Study 4"]);

	// Window-sliced: DataCite
	const dcPage = await scienceDatabaseSearch({ source: "datacite", query: "climate", limit: 2, offset: 2 });
	const dcRows = dcPage.results as Array<{ title?: string }>;
	assert.equal(dcPage.offset, 2);
	assert.equal(dcPage.returned, 2);
	assert.deepEqual(dcRows.map((r) => r.title), ["DataCite Dataset 3", "DataCite Dataset 4"]);

	// Native-offset: ERIC passes start=4 & rows=2 and does NOT double-slice
	const ericStartIdx = requests.length;
	const ericPage = await scienceDatabaseSearch({ source: "eric", query: "reading", limit: 2, offset: 4 });
	const ericRows = ericPage.results as Array<{ title?: string; id?: string }>;
	assert.equal(requests[ericStartIdx]?.searchParams.get("start"), "4");
	assert.equal(requests[ericStartIdx]?.searchParams.get("rows"), "2");
	assert.equal(ericPage.offset, 4);
	assert.equal(ericPage.returned, 2);
	assert.equal(ericPage.hasMore, true);
	assert.deepEqual(ericRows.map((r) => r.title), ["ERIC Study 5", "ERIC Study 6"]);

	// Native-offset: DBLP REST passes f=4 & h=2 and does NOT double-slice
	const dblpStartIdx = requests.length;
	const dblpPage = await scienceDatabaseSearch({ source: "dblp", query: "transformer", limit: 2, offset: 4 });
	const dblpRows = dblpPage.results as Array<{ title?: string }>;
	assert.equal(requests[dblpStartIdx]?.hostname, "dblp.org");
	assert.equal(requests[dblpStartIdx]?.searchParams.get("f"), "4");
	assert.equal(requests[dblpStartIdx]?.searchParams.get("h"), "2");
	assert.equal(dblpPage.offset, 4);
	assert.equal(dblpPage.returned, 2);
	assert.deepEqual(dblpRows.map((r) => r.title), ["DBLP Paper 5", "DBLP Paper 6"]);
});

test("OpenAlex and Crossref forward sort=pub_date through scienceDatabaseSearch", async () => {
	const requests: URL[] = [];
	globalThis.fetch = makeMockRouter(requests);

	// OpenAlex pub_date
	const oaPub = await scienceDatabaseSearch({ source: "openalex", query: "sparse autoencoders", sort: "pub_date", limit: 2 });
	assert.equal(requests[0]?.searchParams.get("sort"), "publication_date:desc");
	assert.equal(oaPub.sort, "pub_date");

	// OpenAlex explicit query sort= takes precedence over params.sort
	const oaExplicit = await scienceDatabaseSearch({ source: "openalex", query: "sparse autoencoders sort=cited_by_count", sort: "pub_date", limit: 2 });
	assert.equal(requests[1]?.searchParams.get("sort"), "cited_by_count:desc");
	assert.equal(oaExplicit.sort, "cited_by_count");

	// OpenAlex semantic: never sends sort even when params.sort === "pub_date"
	const oaSemantic = await scienceDatabaseSearch({ source: "openalex", query: "semantic: sparse autoencoders", sort: "pub_date", limit: 2 });
	assert.equal(requests[2]?.searchParams.has("sort"), false);
	assert.equal(oaSemantic.sort, "semantic");

	// Crossref pub_date sends sort=published&order=desc
	await scienceDatabaseSearch({ source: "crossref", query: "crispr metadata", sort: "pub_date", limit: 2 });
	assert.equal(requests[3]?.searchParams.get("sort"), "published");
	assert.equal(requests[3]?.searchParams.get("order"), "desc");

	// Crossref default/relevance omits sort/order
	await scienceDatabaseSearch({ source: "crossref", query: "crispr metadata", limit: 2 });
	assert.equal(requests[4]?.searchParams.has("sort"), false);
	assert.equal(requests[4]?.searchParams.has("order"), false);
});

test("merge accepts searchable new sources when explicitly requested and rejects non-mergeable ID-only tools", async () => {
	const requests: URL[] = [];
	globalThis.fetch = makeMockRouter(requests);

	const merged = await scienceDatabaseSearch({
		source: "merge",
		sources: "openaire,datacite,dblp,eric",
		query: "transformer learning",
		limit: 5,
	});
	assert.equal(merged.source, "merge");
	assert.deepEqual(merged.requestedSources, ["openaire", "datacite", "dblp", "eric"]);
	assert.ok((merged.results as unknown[]).length >= 4);

	const partial = await scienceDatabaseSearch({
		source: "merge",
		sources: "openaire,bioc,opencitations",
		query: "transformer learning",
		limit: 3,
	});
	assert.deepEqual(partial.requestedSources, ["openaire"]);
	assert.deepEqual(partial.unsupportedSources, ["bioc", "opencitations"]);
});

test("tool schema accepts all 10 new sources and /arama search-sites resolves all 10 new sites + aliases", () => {
	const tools = new Map<string, { name: string; parameters: unknown; prepareArguments?: (a: unknown) => unknown }>();
	registerScienceDatabaseTools({
		registerTool(tool: { name: string; parameters: unknown; prepareArguments?: (a: unknown) => unknown }) {
			tools.set(tool.name, tool);
		},
	} as never);
	const tool = tools.get("katip_science_database_search")!;
	for (const id of EXTENDED_SCIENCE_DATABASE_SOURCE_IDS) {
		const validated = validateToolArguments(tool as never, {
			type: "toolCall",
			id: `tc-${id}`,
			name: tool.name,
			arguments: { source: id, query: "test query" },
		}) as { source: string };
		assert.equal(validated.source, id);
	}

	// Verify search-sites.ts + re-exports from search-command.ts
	assert.equal(SEARCH_SITES.length, 38);
	assert.strictEqual(REEXPORTED_SEARCH_SITES, SEARCH_SITES);
	assert.strictEqual(reexportedResolveSite, resolveSite);
	assert.equal(siteListLines().length, 38);
	assert.equal(sitePickerItems().length, 38);

	const expectedAliases: Array<[string, string]> = [
		["bioc", "bioc"],
		["pmc bioc", "bioc"],
		["ncbi bioc", "bioc"],
		["openaire", "openaire"],
		["open aire", "openaire"],
		["openaire graph", "openaire"],
		["datacite", "datacite"],
		["data cite", "datacite"],
		["harman", "harman"],
		["ulakbim harman", "harman"],
		["ULAKBİM Harman", "harman"],
		["osf", "osf"],
		["psyarxiv", "psyarxiv"],
		["socarxiv", "socarxiv"],
		["chemrxiv", "chemrxiv"],
		["eartharxiv", "eartharxiv"],
		["lens", "lens"],
		["dimensions", "dimensions"],
		["orcid", "orcid"],
		["cited_by", "cited_by"],
		["journal_check", "journal_check"],
		["edarxiv", "osf"],
		["zenodo", "zenodo"],
		["clinicaltrials", "clinicaltrials"],
		["clinical trials", "clinicaltrials"],
		["nct", "clinicaltrials"],
		["opencitations", "opencitations"],
		["open citations", "opencitations"],
		["coci", "opencitations"],
		["dblp", "dblp"],
		["eric", "eric"],
		["iascholar", "iascholar"],
		["ia scholar", "iascholar"],
		["scholar.archive.org", "iascholar"],
		["fatcat", "iascholar"],
	];
	for (const [input, expectedId] of expectedAliases) {
		assert.equal(resolveSite(input)?.id, expectedId, `alias "${input}" should resolve to "${expectedId}"`);
	}
	assert.equal(SITE_ALIASES.coci, "opencitations");
});
