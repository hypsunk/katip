import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	CITED_BY_SOURCE_IDS,
	type CitedByRecord,
	isCitedByScienceDatabaseSource,
	searchCitedBy,
} from "../extensions/research-tools/databases/science-database-cited-by.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { setSemanticScholarRetryForTests } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalOpenAlexKey = process.env.OPENALEX_API_KEY;
const originalS2Key = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalOcToken = process.env.OPENCITATIONS_TOKEN;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	setSemanticScholarRetryForTests({ maxAttempts: 1, baseRetryDelayMs: 0, maxRetryWaitMs: 0 });
	setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 5_000 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setSemanticScholarRetryForTests();
	setEuropePmcTransportForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalOpenAlexKey === undefined) delete process.env.OPENALEX_API_KEY;
	else process.env.OPENALEX_API_KEY = originalOpenAlexKey;
	if (originalS2Key === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalS2Key;
	if (originalOcToken === undefined) delete process.env.OPENCITATIONS_TOKEN;
	else process.env.OPENCITATIONS_TOKEN = originalOcToken;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

test("cited-by: guard and synchronous rejection of invalid/non-DOI/crossref queries with zero fetch calls", async () => {
	assert.equal(isCitedByScienceDatabaseSource("cited_by"), true);
	assert.equal(isCitedByScienceDatabaseSource("opencitations"), false);
	assert.deepEqual(CITED_BY_SOURCE_IDS, ["opencitations", "semanticscholar", "openalex", "europepmc"]);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse([]);
	}) as typeof fetch;

	await assert.rejects(() => searchCitedBy({ query: "" }), /geçerli bir DOI/);
	await assert.rejects(() => searchCitedBy({ query: "   " }), /geçerli bir DOI/);
	await assert.rejects(() => searchCitedBy({ query: "attention is all you need" }), /serbest metin desteklenmez/);
	await assert.rejects(() => searchCitedBy({ query: "10.1038/nature12373 extra text" }), /geçerli DOI/);
	await assert.rejects(() => searchCitedBy({ query: "sources=openalex" }), /geçerli DOI/);
	await assert.rejects(() => searchCitedBy({ query: "sources=crossref 10.1038/nature12373" }), /Crossref cited-by kapsam dışıdır/);
	await assert.rejects(() => searchCitedBy({ query: "sources=scopus 10.1038/nature12373" }), /Geçersiz ileri atıf kaynağı/);
	await assert.rejects(() => searchCitedBy({ query: "sources= 10.1038/nature12373" }), /En az bir geçerli ileri atıf kaynağı/);

	const aborted = new AbortController();
	aborted.abort(new Error("kullanıcı iptali"));
	await assert.rejects(() => searchCitedBy({ query: "10.1038/nature12373", signal: aborted.signal }), /kullanıcı iptali/);

	assert.equal(calls, 0);
});

test("cited-by: merges & deduplicates across all 4 open sources preserving S2 contexts, OpenAlex/EuropePMC metadata, and Turkish title folding", async () => {
	process.env.OPENALEX_API_KEY = "oa-secret-test-key-999";
	process.env.SEMANTIC_SCHOLAR_API_KEY = "s2-secret-test-key-888";
	process.env.OPENCITATIONS_TOKEN = "oc-secret-test-token-777";

	const seenUrls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		seenUrls.push(url);

		// 1. OpenCitations Index v2
		if (url.startsWith("https://api.opencitations.net/index/v2/citations/doi:10.1038/nature12373")) {
			return jsonResponse([
				{
					oci: "06101-06201",
					citing: "omid:br/1 doi:10.1000/shared.paper openalex:W111",
					cited: "omid:br/0 doi:10.1038/nature12373",
					creation: "2023-06-15",
				},
				{
					oci: "06102-06201",
					citing: "omid:br/2 doi:10.1000/editorial.one",
					cited: "omid:br/0 doi:10.1038/nature12373",
					creation: "2021-02-01",
				},
			]);
		}

		// 2. Semantic Scholar Citations (contexts/intents)
		if (url.startsWith("https://api.semanticscholar.org/graph/v1/paper/DOI:10.1038/nature12373/citations")) {
			return jsonResponse({
				data: [
					{
						isInfluential: true,
						intents: ["methodology", "result"],
						contexts: ["We directly extend the architecture proposed in Smith et al. (2013)."],
						citingPaper: {
							paperId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
							title: "Unified Graph Citations",
							year: 2023,
							venue: "Nature Methods",
							citationCount: 35,
							externalIds: {
								DOI: "10.1000/SHARED.PAPER",
								ArXiv: "2305.01234",
							},
						},
					},
					{
						isInfluential: false,
						intents: ["background"],
						contexts: ["İstanbul'daki çalışmalarda benzer yöntem kullanılmıştır."],
						citingPaper: {
							paperId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
							title: "İstanbul'da Derin Öğrenme Çalışmaları",
							year: 2022,
							venue: "Bilgisayar Dergisi",
							citationCount: 8,
							externalIds: {
								ArXiv: "2201.99999v2",
							},
						},
					},
				],
			});
		}

		// 3. OpenAlex DOI resolve + citations
		if (url.startsWith("https://api.openalex.org/works") && url.includes("filter=doi%3A10.1038%2Fnature12373")) {
			return jsonResponse({
				results: [{ id: "https://openalex.org/W900001", cited_by_count: 500 }],
			});
		}
		if (url.startsWith("https://api.openalex.org/works") && url.includes("filter=cites%3AW900001")) {
			return jsonResponse({
				meta: { count: 3 },
				results: [
					{
						id: "https://openalex.org/W111",
						doi: "https://doi.org/10.1000/shared.paper",
						ids: {
							doi: "https://doi.org/10.1000/shared.paper",
							pmid: "https://pubmed.ncbi.nlm.nih.gov/37123456",
							pmcid: "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC9991111",
						},
						title: "Unified Graph Citations",
						publication_year: 2023,
						publication_date: "2023-06-15",
						cited_by_count: 42,
						authorships: [
							{ author: { id: "https://openalex.org/A1", display_name: "Alice Yılmaz" } },
							{ author: { id: "https://openalex.org/A2", display_name: "Mehmet Kaya" } },
						],
						primary_location: { source: { id: "https://openalex.org/S1", display_name: "Nature Methods" } },
						best_oa_location: { pdf_url: "https://example.org/papers/shared.pdf" },
						open_access: { is_oa: true, oa_status: "gold", oa_url: "https://example.org/papers/shared" },
					},
					{
						id: "https://openalex.org/W222",
						doi: "https://doi.org/10.1000/editorial.two",
						title: "Editorial",
						publication_year: 2024,
						publication_date: "2024-01-10",
						cited_by_count: 5,
						authorships: [{ author: { display_name: "Editor B" } }],
						primary_location: { source: { display_name: "Journal B" } },
					},
					{
						id: "https://openalex.org/W333",
						doi: "https://doi.org/10.1000/editorial.one",
						title: "Editorial",
						publication_year: 2021,
						publication_date: "2021-02-01",
						cited_by_count: 1,
						authorships: [{ author: { display_name: "Editor A" } }],
						primary_location: { source: { display_name: "Journal A" } },
					},
				],
			});
		}

		// 4. Europe PMC search + citations
		if (url.startsWith("https://www.ebi.ac.uk/europepmc/webservices/rest/search")) {
			return jsonResponse({
				hitCount: 1,
				resultList: {
					result: [
						{ id: "23851394", source: "MED", doi: "10.1038/nature12373", pmid: "23851394" },
					],
				},
			});
		}
		if (url.startsWith("https://www.ebi.ac.uk/europepmc/webservices/rest/MED/23851394/citations")) {
			return jsonResponse({
				hitCount: 2,
				citationList: {
					citation: [
						{
							// No DOI here! Must still merge with OpenAlex + S2 + OpenCitations via PMID 37123456.
							id: "37123456",
							source: "MED",
							title: "Unified Graph Citations",
							authorString: "Yilmaz A, Kaya M.",
							journalAbbreviation: "Nat Methods",
							pubYear: 2023,
							citedByCount: 30,
						},
						{
							// Matches S2 paper via Turkish folded title (İ/ı/ş/ğ/ü/ö/ç)!
							id: "36000001",
							source: "MED",
							title: "Istanbul'da Derin Ogrenme Calismalari",
							authorString: "Demir C.",
							journalTitle: "Bilgisayar Dergisi",
							pubYear: 2022,
							citedByCount: 11,
						},
					],
				},
			});
		}

		throw new Error(`Unexpected URL fetched: ${url}`);
	}) as typeof fetch;

	const res = await searchCitedBy({ query: "https://doi.org/10.1038/NATURE12373", limit: 10 });

	// Zero Crossref requests!
	assert.equal(seenUrls.some((u) => u.includes("crossref.org")), false);

	// Zero credential leakage anywhere in output
	const serialized = JSON.stringify(res);
	assert.equal(serialized.includes("oa-secret-test-key-999"), false);
	assert.equal(serialized.includes("s2-secret-test-key-888"), false);
	assert.equal(serialized.includes("oc-secret-test-token-777"), false);

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "cited_by");
	assert.equal(res.mode, "cited_by");
	assert.equal(res.doi, "10.1038/nature12373");
	assert.deepEqual(res.requestedSources, ["opencitations", "semanticscholar", "openalex", "europepmc"]);
	assert.deepEqual(res.effectiveSources, ["opencitations", "semanticscholar", "openalex", "europepmc"]);
	assert.deepEqual(res.bySource, { opencitations: 2, semanticscholar: 2, openalex: 3, europepmc: 2 });
	assert.equal(res.sourceErrors, undefined);

	// 9 raw rows -> 4 unique papers (shared=4->1, turkish=2->1, editorial.one=2->1, editorial.two=1->1) => 5 duplicates
	assert.equal(res.totalCount, 4);
	assert.equal(res.returned, 4);
	assert.equal(res.duplicates, 5);

	const rows = res.results as CitedByRecord[];
	// #1: shared paper seen by all 4 sources, influential, max citationCount=42
	const shared = rows[0]!;
	assert.deepEqual(shared.citedBySources, ["opencitations", "semanticscholar", "openalex", "europepmc"]);
	assert.equal(shared.doi, "10.1000/shared.paper");
	assert.equal(shared.doiUrl, "https://doi.org/10.1000/shared.paper");
	assert.equal(shared.arxivId, "2305.01234");
	assert.equal(shared.pmid, "37123456");
	assert.equal(shared.title, "Unified Graph Citations");
	assert.deepEqual(shared.authors, ["Alice Yılmaz", "Mehmet Kaya"]);
	assert.equal(shared.year, 2023);
	assert.equal(shared.publicationDate, "2023-06-15");
	assert.equal(shared.venue, "Nature Methods");
	assert.equal(shared.citationCount, 42);
	assert.equal(shared.isInfluential, true);
	assert.deepEqual(shared.intents, ["methodology", "result"]);
	assert.deepEqual(shared.contexts, ["We directly extend the architecture proposed in Smith et al. (2013)."]);
	assert.equal(shared.openAccessPdf, "https://example.org/papers/shared.pdf");

	// #2: Turkish title paper merged across S2 + Europe PMC (2 sources, citationCount max 11 > editorial.one citationCount 1)
	const turkish = rows[1]!;
	assert.deepEqual(turkish.citedBySources, ["semanticscholar", "europepmc"]);
	assert.equal(turkish.arxivId, "2201.99999");
	assert.equal(turkish.pmid, "36000001");
	assert.equal(turkish.citationCount, 11);
	assert.deepEqual(turkish.authors, ["Demir C"]);
	assert.deepEqual(turkish.intents, ["background"]);

	// #3 & #4: Editorial one (2 sources) and Editorial two (1 source) MUST NOT falsely merge despite identical title
	assert.equal(rows[2]!.doi, "10.1000/editorial.one");
	assert.deepEqual(rows[2]!.citedBySources, ["opencitations", "openalex"]);
	assert.equal(rows[3]!.doi, "10.1000/editorial.two");
	assert.deepEqual(rows[3]!.citedBySources, ["openalex"]);

	const provenance = res.provenance as { docs: string[]; endpoints: string[]; note: string };
	assert.equal(provenance.docs.length, 4);
	assert.ok(provenance.endpoints.length >= 5);
	assert.match(provenance.note, /Crossref cited-by kullanılmaz/);
});

test("cited-by: partial source failure resilience (S2 429 while OpenCitations + OpenAlex + Europe PMC succeed)", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "s2-secret-must-not-leak";

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("api.semanticscholar.org")) {
			return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "60" } });
		}
		if (url.includes("api.opencitations.net")) {
			return jsonResponse([
				{ oci: "061-062", citing: "doi:10.1000/citer.a", cited: "doi:10.1038/s1", creation: "2024-03-01" },
			]);
		}
		if (url.includes("api.openalex.org/works") && url.includes("filter=doi")) {
			return jsonResponse({ results: [{ id: "https://openalex.org/W555", cited_by_count: 10 }] });
		}
		if (url.includes("api.openalex.org/works") && url.includes("filter=cites%3AW555")) {
			return jsonResponse({
				meta: { count: 1 },
				results: [
					{
						id: "https://openalex.org/W556",
						doi: "https://doi.org/10.1000/citer.a",
						title: "Resilient Citation Paper",
						publication_year: 2024,
						publication_date: "2024-03-01",
						cited_by_count: 9,
						authorships: [{ author: { display_name: "Deniz Arslan" } }],
					},
				],
			});
		}
		if (url.includes("europepmc/webservices/rest/search")) {
			return jsonResponse({ hitCount: 0, resultList: { result: [] } });
		}
		throw new Error(`Unexpected URL: ${url}`);
	}) as typeof fetch;

	const res = await searchCitedBy({ query: "doi:10.1038/s1" });
	assert.deepEqual(res.requestedSources, ["opencitations", "semanticscholar", "openalex", "europepmc"]);
	assert.deepEqual(res.effectiveSources, ["opencitations", "openalex", "europepmc"]);
	assert.deepEqual(res.bySource, { opencitations: 1, semanticscholar: 0, openalex: 1, europepmc: 0 });

	const sourceErrors = res.sourceErrors as Record<string, string>;
	assert.ok(sourceErrors.semanticscholar);
	assert.match(sourceErrors.semanticscholar, /429/);
	assert.equal(sourceErrors.semanticscholar.includes("s2-secret-must-not-leak"), false);
	assert.equal(sourceErrors.europepmc, undefined);

	assert.equal(res.totalCount, 1);
	assert.equal(res.duplicates, 1);
	const rows = res.results as CitedByRecord[];
	assert.deepEqual(rows[0]!.citedBySources, ["opencitations", "openalex"]);
	assert.equal(rows[0]!.title, "Resilient Citation Paper");
});

test("cited-by: throws clear Turkish error when ALL selected sources fail, but succeeds cleanly when all are empty", async () => {
	globalThis.fetch = (async () => new Response("Service Unavailable", { status: 503 })) as typeof fetch;
	await assert.rejects(
		() => searchCitedBy({ query: "sources=opencitations,openalex 10.1038/fail-all" }),
		/seçilen tüm kaynaklarda başarısız oldu \(opencitations, openalex\)/,
	);

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("api.opencitations.net")) return jsonResponse([]);
		if (url.includes("europepmc/webservices/rest/search")) return jsonResponse({ hitCount: 0, resultList: { result: [] } });
		throw new Error(`Unexpected URL: ${url}`);
	}) as typeof fetch;

	const emptyRes = await searchCitedBy({ query: "sources=opencitations,europepmc 10.1038/empty-ok" });
	assert.equal(emptyRes.totalCount, 0);
	assert.equal(emptyRes.returned, 0);
	assert.equal(emptyRes.sourceErrors, undefined);
	assert.deepEqual(emptyRes.effectiveSources, ["opencitations", "europepmc"]);
	assert.match(String(emptyRes.note), /atıf kaydı bulunamadı/);
});

test("cited-by: sources= subset filtering, sort=pub_date, and offset/limit pagination", async () => {
	const seenUrls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		seenUrls.push(url);
		if (url.includes("api.opencitations.net")) {
			return jsonResponse([
				{ oci: "1-2", citing: "doi:10.1000/older", cited: "doi:10.1038/target", creation: "2020-05-10" },
				{ oci: "1-3", citing: "doi:10.1000/newest", cited: "doi:10.1038/target", creation: "2025-01-20" },
			]);
		}
		if (url.includes("api.openalex.org/works") && url.includes("filter=doi")) {
			return jsonResponse({ results: [{ id: "https://openalex.org/W700", cited_by_count: 50 }] });
		}
		if (url.includes("api.openalex.org/works") && url.includes("filter=cites%3AW700")) {
			return jsonResponse({
				meta: { count: 2 },
				results: [
					{
						id: "https://openalex.org/W701",
						doi: "https://doi.org/10.1000/middle",
						title: "Middle Date Paper",
						publication_year: 2023,
						publication_date: "2023-11-05",
						cited_by_count: 100,
						authorships: [{ author: { display_name: "Author Mid" } }],
					},
					{
						id: "https://openalex.org/W702",
						doi: "https://doi.org/10.1000/older",
						title: "Older High Citation Paper",
						publication_year: 2020,
						publication_date: "2020-05-10",
						cited_by_count: 999,
						authorships: [{ author: { display_name: "Author Old" } }],
					},
				],
			});
		}
		throw new Error(`Unexpected URL: ${url}`);
	}) as typeof fetch;

	const res = await searchCitedBy({
		query: "sources=opencitations,openalex 10.1038/target",
		sort: "pub_date",
		limit: 2,
		offset: 1,
	});

	assert.equal(seenUrls.some((u) => u.includes("semanticscholar.org")), false);
	assert.equal(seenUrls.some((u) => u.includes("europepmc")), false);
	assert.equal(seenUrls.some((u) => u.includes("sort=publication_date%3Adesc")), true);
	assert.deepEqual(res.requestedSources, ["opencitations", "openalex"]);
	assert.deepEqual(res.effectiveSources, ["opencitations", "openalex"]);
	assert.equal(res.totalCount, 3);
	assert.equal(res.returned, 2);
	assert.equal(res.offset, 1);

	// Full pub_date desc order: 2025-01-20 (newest), 2023-11-05 (middle), 2020-05-10 (older).
	// With offset=1, limit=2 -> [middle, older]
	const rows = res.results as CitedByRecord[];
	assert.equal(rows[0]!.doi, "10.1000/middle");
	assert.equal(rows[1]!.doi, "10.1000/older");
	assert.deepEqual(rows[1]!.citedBySources, ["opencitations", "openalex"]);
});

test("cited-by: supports params.sources and dependency-injected adapters with zero fetch calls", async () => {
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return jsonResponse([]);
	}) as typeof fetch;

	const res = await searchCitedBy({
		query: "10.1038/di-test",
		sources: ["openalex", "semanticscholar"],
		adapters: {
			openalex: async () => ({
				results: [{
					doi: "10.1000/di.paper",
					title: "DI Test Paper",
					publication_year: 2024,
					cited_by_count: 15,
					authors: [{ name: "Ece Yıldız" }],
					source: { display_name: "Open Science" },
					best_oa_pdf_url: "https://example.org/di.pdf",
				}],
				provenance: { endpoints: ["https://api.openalex.org/works?filter=cites:W1&api_key=secret123"] },
			}),
			semanticscholar: async () => ({
				results: [{
					citingDoi: "10.1000/di.paper",
					title: "DI Test Paper",
					year: 2024,
					isInfluential: true,
					intents: ["result"],
					contexts: ["Our replication confirms their findings."],
				}],
				provenance: { endpoints: ["https://api.semanticscholar.org/graph/v1/paper/DOI:10.1038/di-test/citations"] },
			}),
		},
	});

	assert.equal(fetchCalls, 0);
	assert.equal(res.totalCount, 1);
	assert.equal(res.duplicates, 1);
	const rows = res.results as CitedByRecord[];
	assert.deepEqual(rows[0]!.citedBySources, ["openalex", "semanticscholar"]);
	assert.equal(rows[0]!.isInfluential, true);
	assert.deepEqual(rows[0]!.contexts, ["Our replication confirms their findings."]);
	assert.equal(rows[0]!.openAccessPdf, "https://example.org/di.pdf");
	const endpoints = (res.provenance as { endpoints: string[] }).endpoints;
	assert.equal(endpoints.some((e) => e.includes("secret123")), false);
	assert.equal(endpoints.some((e) => e.includes("api_key=%5Bredacted%5D")), true);
});
