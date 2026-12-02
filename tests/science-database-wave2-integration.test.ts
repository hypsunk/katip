import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";

import {
	EXTENDED_MERGEABLE_SOURCE_IDS,
	EXTENDED_SCIENCE_DATABASE_SOURCE_IDS,
	isEvidenceLayerSource,
	isExtendedScienceDatabaseSource,
	isNativeOffsetExtendedSource,
} from "../extensions/research-tools/databases/science-database-dispatch.js";
import {
	clearDimensionsAuthCacheForTests,
	setDimensionsTransportForTests,
} from "../extensions/research-tools/databases/science-database-dimensions.js";
import { setLensTransportForTests } from "../extensions/research-tools/databases/science-database-lens.js";
import { setOrcidTransportForTests } from "../extensions/research-tools/databases/science-database-orcid.js";
import {
	registerScienceDatabaseTools,
	scienceDatabaseSearch,
	type ScienceDatabaseSource,
} from "../extensions/research-tools/databases/science-databases.js";
import * as researchLib from "../scripts/lib/research/index.mjs";

const originalFetch = globalThis.fetch;
const originalNoPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalLensKey = process.env.LENS_API_KEY;
const originalDimensionsKey = process.env.DIMENSIONS_API_KEY;
const originalCrossrefMailto = process.env.CROSSREF_MAILTO;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.LENS_API_KEY = "test-lens-token-123";
	process.env.DIMENSIONS_API_KEY = "test-dimensions-key-456";
	process.env.CROSSREF_MAILTO = "test@example.org";
	clearDimensionsAuthCacheForTests();
	setDimensionsTransportForTests({ retryDelayMs: 0 });
	setLensTransportForTests({ retryDelayMs: 0 });
	setOrcidTransportForTests({ retryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalNoPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalNoPacing;
	if (originalLensKey === undefined) delete process.env.LENS_API_KEY;
	else process.env.LENS_API_KEY = originalLensKey;
	if (originalDimensionsKey === undefined) delete process.env.DIMENSIONS_API_KEY;
	else process.env.DIMENSIONS_API_KEY = originalDimensionsKey;
	if (originalCrossrefMailto === undefined) delete process.env.CROSSREF_MAILTO;
	else process.env.CROSSREF_MAILTO = originalCrossrefMailto;
	clearDimensionsAuthCacheForTests();
	setDimensionsTransportForTests();
	setLensTransportForTests();
	setOrcidTransportForTests();
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeWave2MockRouter(requests: Array<{ method: string; url: URL; body?: string }>) {
	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		const body = typeof init?.body === "string" ? init.body : undefined;
		requests.push({ method, url, ...(body ? { body } : {}) });

		// ChemRxiv
		if (url.hostname === "chemrxiv.org") {
			const skip = Number(url.searchParams.get("skip") ?? "0");
			const limit = Number(url.searchParams.get("limit") ?? "5");
			const itemHits = Array.from({ length: Math.min(limit, 3) }, (_, i) => ({
				item: {
					id: `chem${skip + i + 1}abcdef12345678`,
					doi: `10.26434/chemrxiv-2025-v${skip + i + 1}`,
					title: skip === 0 && i === 0
						? "Catalytic Photoredox Coupling in Water"
						: `ChemRxiv Study ${skip + i + 1}`,
					publishedDate: "2025-02-10T00:00:00.000Z",
					abstract: "Preprint abstract for catalytic coupling.",
					authors: [
						{ firstName: "Ada", lastName: "Lovelace", orcid: "0000-0002-1825-0097" },
					],
					vor: skip === 0 && i === 0 ? { vorDoi: "10.1038/s41557-025-0001-x" } : undefined,
					asset: { original: { url: "https://chemrxiv.org/engage/api-gateway/chemrxiv/assets/paper.pdf" } },
				},
			}));
			return jsonResponse({ totalCount: 30, itemHits });
		}

		// Crossref (EarthArXiv + Crossref search + journal_check + DOI lookup)
		if (url.hostname === "api.crossref.org") {
			if (url.pathname.startsWith("/journals/0028-0836")) {
				return jsonResponse({
					message: {
						title: "Nature",
						publisher: "Springer Nature",
						ISSN: ["0028-0836", "1476-4687"],
					},
				});
			}
			if (url.pathname === "/works") {
				const filter = url.searchParams.get("filter") ?? "";
				const offset = Number(url.searchParams.get("offset") ?? "0");
				const rows = Number(url.searchParams.get("rows") ?? "5");
				if (filter.includes("prefix:10.31223")) {
					const items = Array.from({ length: Math.min(rows, 3) }, (_, i) => ({
						DOI: `10.31223/x5earth${offset + i + 1}`,
						title: [`EarthArXiv Study ${offset + i + 1}`],
						posted: { "date-parts": [[2025, 3, 1]] },
						author: [{ given: "Marie", family: "Curie", ORCID: "https://orcid.org/0000-0002-1825-0097" }],
						URL: `https://eartharxiv.org/repository/view/${offset + i + 1}/`,
					}));
					return jsonResponse({ message: { "total-results": 25, items } });
				}
				return jsonResponse({
					message: {
						"total-results": 1,
						items: [{
							DOI: "10.1038/s41557-025-0001-x",
							title: ["Catalytic Photoredox Coupling in Water"],
							"container-title": ["Nature Chemistry"],
							"published-online": { "date-parts": [[2025, 9, 15]] },
							author: [{ given: "A.", family: "Lovelace" }],
							"is-referenced-by-count": 42,
							URL: "https://doi.org/10.1038/s41557-025-0001-x",
						}],
					},
				});
			}
		}

		// OSF / PsyArXiv / SocArXiv
		if (url.hostname === "api.osf.io") {
			const provider = url.searchParams.get("filter[provider]") ?? "osf";
			const size = Number(url.searchParams.get("page[size]") ?? "5");
			const data = Array.from({ length: Math.min(size, 6) }, (_, i) => ({
				id: `${provider}${i + 1}`,
				type: "preprints",
				attributes: {
					title: `${provider.toUpperCase()} Preprint ${i + 1}`,
					description: `Abstract for ${provider} ${i + 1}`,
					date_published: `2025-0${(i % 9) + 1}-01T00:00:00Z`,
					doi: `10.31234/osf.io/${provider}${i + 1}`,
				},
				links: { html: `https://osf.io/preprints/${provider}/${provider}${i + 1}/` },
				relationships: { provider: { data: { id: provider, type: "preprint-providers" } } },
			}));
			return jsonResponse({ data, links: { meta: { total: 20 } } });
		}

		// Lens.org
		if (url.hostname === "api.lens.org") {
			const parsedBody = body ? (JSON.parse(body) as { from?: number; size?: number }) : {};
			const from = parsedBody.from ?? 0;
			const size = parsedBody.size ?? 5;
			const data = Array.from({ length: Math.min(size, 3) }, (_, i) => ({
				lens_id: `000-111-${from + i + 1}`,
				title: `Lens Patent-Cited Study ${from + i + 1}`,
				year_published: 2025,
				date_published: "2025-04-01",
				authors: [{ display_name: "Ada Lovelace", ids: [{ type: "orcid", value: "0000-0002-1825-0097" }] }],
				external_ids: [{ type: "doi", value: `10.1000/lens.${from + i + 1}` }],
				scholarly_citations_count: 15,
				patent_citations_count: 4,
				is_open_access: true,
			}));
			return jsonResponse({ total: 40, data });
		}

		// Dimensions Metrics (keyless DOI) & DSL v2 (auth + query)
		if (url.hostname === "metrics-api.dimensions.ai") {
			return jsonResponse({
				id: "pub.10001",
				doi: "10.1038/nature12373",
				times_cited: 150,
				recent_citations: 22,
				relative_citation_ratio: 3.4,
				field_citation_ratio: 5.2,
			});
		}
		if (url.hostname === "app.dimensions.ai" && url.pathname === "/api/auth.json") {
			return jsonResponse({ token: "mock-jwt-token" });
		}
		if (url.hostname === "app.dimensions.ai" && url.pathname === "/api/dsl/v2") {
			const skipMatch = body?.match(/\bskip\s+(\d+)/i);
			const limitMatch = body?.match(/\blimit\s+(\d+)/i);
			const skip = skipMatch ? Number(skipMatch[1]) : 0;
			const lim = limitMatch ? Number(limitMatch[1]) : 5;
			const publications = Array.from({ length: Math.min(lim, 3) }, (_, i) => ({
				id: `pub.${skip + i + 1}`,
				doi: `10.1000/dim.${skip + i + 1}`,
				title: `Dimensions Study ${skip + i + 1}`,
				year: 2025,
				times_cited: 20 + i,
				relative_citation_ratio: 2.1,
				field_citation_ratio: 3.5,
				authors: [{ first_name: "Alan", last_name: "Turing", orcid: ["0000-0002-1825-0097"] }],
			}));
			return jsonResponse({ _stats: { total_count: 35 }, publications });
		}

		// ORCID Public API v3.0
		if (url.hostname === "pub.orcid.org") {
			if (url.pathname.endsWith("/record")) {
				return jsonResponse({
					person: {
						name: {
							"given-names": { value: "Josiah" },
							"family-name": { value: "Carberry" },
							"credit-name": { value: "Josiah Carberry" },
						},
					},
					"activities-summary": {
						employments: {
							"affiliation-group": [{
								summaries: [{
									"employment-summary": {
										organization: { name: "Brown University" },
										"role-title": { value: "Professor" },
									},
								}],
							}],
						},
						works: {
							group: Array.from({ length: 5 }, (_, i) => ({
								"work-summary": [{
									"put-code": 100 + i,
									title: { title: { value: `ORCID Work ${i + 1}` } },
									"publication-date": { year: { value: String(2025 - i) } },
									"external-ids": {
										"external-id": [{ "external-id-type": "doi", "external-id-value": `10.1000/orcid.${i + 1}` }],
									},
								}],
							})),
						},
					},
				});
			}
			if (url.pathname.includes("/expanded-search")) {
				const start = Number(url.searchParams.get("start") ?? "0");
				const rows = Number(url.searchParams.get("rows") ?? "5");
				const expanded = Array.from({ length: Math.min(rows, 3) }, (_, i) => ({
					"orcid-id": "0000-0002-1825-0097",
					"given-names": `Researcher ${start + i + 1}`,
					"family-names": "Carberry",
					"institution-name": ["Brown University"],
				}));
				return jsonResponse({ "num-found": 15, "expanded-result": expanded });
			}
		}

		// OpenCitations (used by cited_by)
		if (url.hostname === "api.opencitations.net") {
			return jsonResponse([
				{ oci: "060-1", citing: "doi:10.1000/citing.shared", cited: "doi:10.1038/nature12373", creation: "2024-05" },
				{ oci: "060-2", citing: "doi:10.1000/citing.oc", cited: "doi:10.1038/nature12373", creation: "2023-03" },
			]);
		}

		// Semantic Scholar (used by cited_by)
		if (url.hostname === "api.semanticscholar.org") {
			return jsonResponse({
				data: [{
					citingPaper: {
						paperId: "s2-shared",
						title: "Shared Citing Paper",
						year: 2024,
						citationCount: 80,
						authors: [{ name: "Ada Lovelace" }],
						externalIds: { DOI: "10.1000/citing.shared" },
					},
					isInfluential: true,
					intents: ["methodology"],
					contexts: ["We build directly on the seminal method."],
				}],
			});
		}

		// OpenAlex (used by cited_by and journal_check)
		if (url.hostname === "api.openalex.org") {
			if (url.pathname === "/sources/issn:0028-0836") {
				return jsonResponse({
					id: "https://openalex.org/S137773608",
					display_name: "Nature",
					issn_l: "0028-0836",
					issn: ["0028-0836", "1476-4687"],
					host_organization_name: "Springer Nature",
					is_in_doaj: false,
					is_oa: false,
					works_count: 420000,
					cited_by_count: 25000000,
					counts_by_year: [{ year: 2026, works_count: 1500 }],
				});
			}
			if (url.pathname === "/works" && (url.searchParams.get("filter") ?? "").startsWith("doi:")) {
				return jsonResponse({
					meta: { count: 1 },
					results: [{ id: "https://openalex.org/W9001", doi: "https://doi.org/10.1038/nature12373", title: "Target Paper" }],
				});
			}
			if (url.pathname === "/works" && (url.searchParams.get("filter") ?? "").includes("cites:")) {
				return jsonResponse({
					meta: { count: 2 },
					results: [
						{
							id: "https://openalex.org/W9002",
							doi: "https://doi.org/10.1000/citing.shared",
							title: "Shared Citing Paper",
							publication_year: 2024,
							cited_by_count: 85,
						},
						{
							id: "https://openalex.org/W9003",
							doi: "https://doi.org/10.1000/citing.oa",
							title: "OpenAlex-Only Citing Paper",
							publication_year: 2025,
							cited_by_count: 12,
						},
					],
				});
			}
		}

		// Europe PMC (used by cited_by)
		if (url.hostname === "www.ebi.ac.uk") {
			if (url.pathname.endsWith("/search")) {
				return jsonResponse({
					resultList: { result: [{ id: "24000001", source: "MED", doi: "10.1038/nature12373" }] },
				});
			}
			if (url.pathname.endsWith("/citations")) {
				return jsonResponse({
					citationList: {
						citation: [{
							id: "39000001",
							source: "MED",
							doi: "10.1000/citing.epmc",
							title: "Europe PMC Citing Study",
							pubYear: 2025,
							authorString: "Curie M",
						}],
					},
				});
			}
		}

		throw new Error(`unexpected URL ${method} ${url.toString()}`);
	};
}

test("registerScienceDatabaseTools exposes all 38 sources in tool schema and validates all 9 Wave 2 sources", () => {
	const tools = new Map<string, { name: string; parameters: { properties?: { source?: { enum?: string[] } } } }>();
	registerScienceDatabaseTools({
		registerTool(tool: { name: string; parameters: { properties?: { source?: { enum?: string[] } } } }) {
			tools.set(tool.name, tool);
		},
	} as never);
	const tool = tools.get("katip_science_database_search");
	assert.ok(tool, "katip_science_database_search tool must be registered");

	const enumList = tool.parameters.properties?.source?.enum ?? [];
	assert.equal(enumList.length, 38, `expected 38 sources in tool schema, got ${enumList.length}`);
	assert.equal(new Set(enumList).size, 38, "all 38 source IDs must be unique");
	assert.equal(EXTENDED_SCIENCE_DATABASE_SOURCE_IDS.length, 20);

	const wave2Sources = [
		"chemrxiv",
		"eartharxiv",
		"psyarxiv",
		"socarxiv",
		"lens",
		"dimensions",
		"orcid",
		"cited_by",
		"journal_check",
	] as const;

	for (const id of wave2Sources) {
		assert.equal(isExtendedScienceDatabaseSource(id), true, `${id} should be an extended source`);
		const validated = validateToolArguments(tool as never, {
			type: "toolCall",
			id: `tc-w2-${id}`,
			name: tool.name,
			arguments: { source: id, query: "test query" },
		}) as { source: string };
		assert.equal(validated.source, id);
	}
});

test("scienceDatabaseSearch dispatches all 9 new Wave 2 sources with mocked fetch and zero real network calls", async () => {
	const requests: Array<{ method: string; url: URL; body?: string }> = [];
	globalThis.fetch = makeWave2MockRouter(requests);

	const cases: Array<{ source: ScienceDatabaseSource; query: string; limit?: number }> = [
		{ source: "chemrxiv", query: "photoredox coupling", limit: 2 },
		{ source: "eartharxiv", query: "glacial adjustment", limit: 2 },
		{ source: "psyarxiv", query: "working memory", limit: 2 },
		{ source: "socarxiv", query: "urban housing", limit: 2 },
		{ source: "lens", query: "crispr editing", limit: 2 },
		{ source: "dimensions", query: "10.1038/nature12373" },
		{ source: "dimensions", query: "quantum annealing", limit: 2 },
		{ source: "orcid", query: "0000-0002-1825-0097", limit: 2 },
		{ source: "cited_by", query: "10.1038/nature12373", limit: 10 },
		{ source: "journal_check", query: "0028-0836" },
	];

	for (const entry of cases) {
		const res = await scienceDatabaseSearch({
			source: entry.source,
			query: entry.query,
			limit: entry.limit ?? 2,
		});
		assert.equal(res.schema, "katip.scienceDatabaseSearch.v1", `${entry.source} schema mismatch`);
		assert.equal(res.source, entry.source, `${entry.source} source mismatch`);
		const rows = res.results as Array<Record<string, unknown>>;
		assert.ok(rows.length >= 1, `${entry.source} (${entry.query}) returned 0 rows`);
	}

	// Verify cited_by deduplicated shared DOI across OpenCitations, Semantic Scholar, and OpenAlex
	const cited = await scienceDatabaseSearch({ source: "cited_by", query: "10.1038/nature12373", limit: 10 });
	assert.equal(cited.duplicates, 2);
	const citedRows = cited.results as Array<{ doi?: string; citedBySources: string[] }>;
	assert.equal(citedRows.length, 4);
	const sharedRow = citedRows.find((r) => r.doi === "10.1000/citing.shared");
	assert.ok(sharedRow);
	assert.deepEqual([...sharedRow.citedBySources].sort(), ["openalex", "opencitations", "semanticscholar"]);
});

test("native-offset adapters do not double-slice while OSF-backed psyarxiv/socarxiv window-slice cleanly", async () => {
	const requests: Array<{ method: string; url: URL; body?: string }> = [];
	globalThis.fetch = makeWave2MockRouter(requests);

	for (const nativeSrc of ["chemrxiv", "eartharxiv", "lens", "dimensions", "orcid", "cited_by"]) {
		assert.equal(isNativeOffsetExtendedSource(nativeSrc), true, `${nativeSrc} should use native offset`);
	}
	assert.equal(isNativeOffsetExtendedSource("psyarxiv"), false);
	assert.equal(isNativeOffsetExtendedSource("socarxiv"), false);

	// Native offset: ChemRxiv passes skip=3, limit=2 and returns 2 rows (NOT double-sliced!)
	const chemPage = await scienceDatabaseSearch({ source: "chemrxiv", query: "catalysis", limit: 2, offset: 3 });
	assert.equal(chemPage.offset, 3);
	assert.equal(chemPage.returned, 2);
	assert.equal((chemPage.results as Array<{ title?: string }>)[0]?.title, "ChemRxiv Study 4");

	// Native offset: EarthArXiv passes offset=2, rows=2 and returns 2 rows
	const earthPage = await scienceDatabaseSearch({ source: "eartharxiv", query: "tectonics", limit: 2, offset: 2 });
	assert.equal(earthPage.offset, 2);
	assert.equal(earthPage.returned, 2);
	assert.equal((earthPage.results as Array<{ title?: string }>)[0]?.title, "EarthArXiv Study 3");

	// Native offset: Lens passes from=4, size=2 and returns 2 rows
	const lensPage = await scienceDatabaseSearch({ source: "lens", query: "crispr", limit: 2, offset: 4 });
	assert.equal(lensPage.offset, 4);
	assert.equal(lensPage.returned, 2);
	assert.equal((lensPage.results as Array<{ title?: string }>)[0]?.title, "Lens Patent-Cited Study 5");

	// Native offset: Dimensions DSL passes skip 3 limit 2 and returns 2 rows
	const dimPage = await scienceDatabaseSearch({ source: "dimensions", query: "robotics", limit: 2, offset: 3 });
	assert.equal(dimPage.offset, 3);
	assert.equal(dimPage.returned, 2);
	assert.equal((dimPage.results as Array<{ title?: string }>)[0]?.title, "Dimensions Study 4");

	// Native offset: ORCID profile paginates recentWorks without wiping out the profile row
	const orcidProfile = await scienceDatabaseSearch({ source: "orcid", query: "0000-0002-1825-0097", limit: 2, offset: 2 });
	assert.equal(orcidProfile.returned, 1);
	const profileRow = (orcidProfile.results as Array<{ recentWorks?: Array<{ title?: string }> }>)[0];
	assert.equal(profileRow?.recentWorks?.length, 2);
	assert.equal(profileRow?.recentWorks?.[0]?.title, "ORCID Work 3");

	// Native offset: cited_by slices internally once (offset=2, limit=2 -> 2 remaining rows out of 4)
	const citedPage = await scienceDatabaseSearch({ source: "cited_by", query: "10.1038/nature12373", limit: 2, offset: 2 });
	assert.equal(citedPage.offset, 2);
	assert.equal(citedPage.returned, 2);

	// Window-sliced: PsyArXiv fetches window=4 and outer dispatcher slices [2, 4)
	const psyPage = await scienceDatabaseSearch({ source: "psyarxiv", query: "attention", limit: 2, offset: 2 });
	assert.equal(psyPage.offset, 2);
	assert.equal(psyPage.returned, 2);
	assert.deepEqual(
		(psyPage.results as Array<{ title?: string }>).map((r) => r.title),
		["PSYARXIV Preprint 3", "PSYARXIV Preprint 4"],
	);
});

test("merge supports new preprint/metrics sources, collapses preprints into published versions, unifies ORCID authors, and filters non-mergeable sources", async () => {
	const requests: Array<{ method: string; url: URL; body?: string }> = [];
	globalThis.fetch = makeWave2MockRouter(requests);

	for (const id of ["chemrxiv", "eartharxiv", "psyarxiv", "socarxiv", "lens", "dimensions"]) {
		assert.equal(
			(EXTENDED_MERGEABLE_SOURCE_IDS as readonly string[]).includes(id),
			true,
			`${id} should be mergeable`,
		);
	}

	const merged = await scienceDatabaseSearch({
		source: "merge",
		sources: "chemrxiv,crossref,orcid,cited_by,journal_check",
		query: "Catalytic Photoredox Coupling in Water",
		limit: 10,
	});

	assert.equal(merged.source, "merge");
	assert.deepEqual(merged.requestedSources, ["chemrxiv", "crossref"]);
	assert.deepEqual(merged.unsupportedSources, ["orcid", "cited_by", "journal_check"]);
	assert.equal(merged.preprintsCollapsed, 1);

	const rows = merged.results as Array<{
		doi?: string;
		preprintOfDoi?: string | null;
		preprintVersions?: Array<{ doi?: string; server?: string }>;
		authorProfiles?: Array<{ canonicalName: string; orcid?: string }>;
		sources: string[];
	}>;
	const published = rows.find((r) => r.doi === "10.1038/s41557-025-0001-x");
	assert.ok(published, "published Crossref record must be kept as primary");
	assert.equal(published.preprintOfDoi, "10.26434/chemrxiv-2025-v1");
	assert.equal(published.preprintVersions?.[0]?.doi, "10.26434/chemrxiv-2025-v1");
	assert.ok(published.sources.includes("crossref"));
	assert.ok(published.sources.includes("chemrxiv"));
	// Author unified across "A. Lovelace" (Crossref) and "Ada Lovelace" + ORCID (ChemRxiv)
	assert.equal(published.authorProfiles?.[0]?.canonicalName, "Ada Lovelace");
	assert.equal(published.authorProfiles?.[0]?.orcid, "0000-0002-1825-0097");
});

test("isEvidenceLayerSource covers citations, integrity, opencitations, cited_by, and journal_check", () => {
	for (const src of ["citations", "integrity", "opencitations", "cited_by", "journal_check"]) {
		assert.equal(isEvidenceLayerSource(src), true, `${src} must be an evidence layer source`);
	}
	for (const src of ["openalex", "chemrxiv", "lens", "dimensions", "orcid", "merge"]) {
		assert.equal(isEvidenceLayerSource(src), false, `${src} must not be an evidence layer source`);
	}
});

test("scripts/lib/research/index.mjs barrel exports all new Wave 1 research symbols", () => {
	const expectedExports = [
		// author-identity.mjs
		"normalizeOrcid",
		"parseAuthorName",
		"pickBestCanonicalName",
		"authorsMatch",
		"extractAuthorProfiles",
		"unifyAuthors",
		"canonicalizeCorpusAuthors",
		// preprint-linker.mjs
		"PREPRINT_DOI_PREFIXES",
		"isPreprintDoi",
		"detectPreprintServer",
		"extractPreprintLinks",
		"isPreprintPublishedPair",
		"collapsePreprintPairs",
		// inventory.mjs
		"mergePreprintIntoPublishedRecord",
		// journal-validation.mjs
		"normalizeIssn",
		"validateIssnChecksum",
		"compareJournalNames",
		"lookupJournalMetadata",
		"validateEntryJournal",
		// reference-hallucination.mjs
		"computeTitleSimilarity",
		"extractAuthorSurnames",
		"compareAuthorLists",
		"authorsCompatible",
		"evaluateYearCompatibility",
		"verifyDoiMetadataMatch",
		"verifyDoiLessReference",
		"formatIntegrityReportMarkdown",
	];
	for (const sym of expectedExports) {
		assert.ok(sym in researchLib, `missing barrel export in scripts/lib/research/index.mjs: ${sym}`);
	}
});
