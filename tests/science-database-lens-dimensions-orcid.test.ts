import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import {
	clearDimensionsAuthCacheForTests,
	DIMENSIONS_API_KEY_ENV,
	searchDimensions,
	setDimensionsTransportForTests,
} from "../extensions/research-tools/databases/science-database-dimensions.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import {
	LENS_API_KEY_ENV,
	LENS_SUBSCRIPTIONS_URL,
	searchLens,
	setLensTransportForTests,
} from "../extensions/research-tools/databases/science-database-lens.js";
import {
	isValidOrcidChecksum,
	normalizeOrcidId,
	searchOrcid,
	setOrcidTransportForTests,
} from "../extensions/research-tools/databases/science-database-orcid.js";

process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;
const originalLensKey = process.env[LENS_API_KEY_ENV];
const originalDimensionsKey = process.env[DIMENSIONS_API_KEY_ENV];
const originalKatipHome = process.env.KATIP_HOME;
const isolatedHome = mkdtempSync(join(tmpdir(), "katip-lens-dim-orcid-home-"));

beforeEach(() => {
	process.env.KATIP_HOME = isolatedHome;
	delete process.env[LENS_API_KEY_ENV];
	delete process.env[DIMENSIONS_API_KEY_ENV];
	clearDimensionsAuthCacheForTests();
	setLensTransportForTests({ retryDelayMs: 1 });
	setDimensionsTransportForTests({ retryDelayMs: 1 });
	setOrcidTransportForTests({ retryDelayMs: 1 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	clearDimensionsAuthCacheForTests();
	setLensTransportForTests({});
	setDimensionsTransportForTests({});
	setOrcidTransportForTests({});
	if (originalLensKey === undefined) delete process.env[LENS_API_KEY_ENV];
	else process.env[LENS_API_KEY_ENV] = originalLensKey;
	if (originalDimensionsKey === undefined) delete process.env[DIMENSIONS_API_KEY_ENV];
	else process.env[DIMENSIONS_API_KEY_ENV] = originalDimensionsKey;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
});

after(() => {
	rmSync(isolatedHome, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function getHeader(headers: HeadersInit | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	return new Headers(headers).get(name) ?? undefined;
}

// ---------- Lens.org tests ----------

test("searchLens throws clear Turkish error when LENS_API_KEY is missing without calling fetch", async () => {
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		return jsonResponse({});
	};

	await assert.rejects(
		() => searchLens({ query: "10.1038/nature12373" }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, new RegExp(LENS_API_KEY_ENV));
			assert.ok(error.message.includes(LENS_SUBSCRIPTIONS_URL));
			return true;
		},
	);
	assert.equal(fetchCalls, 0);
});

test("searchLens performs DOI lookup via external_ids match query and normalizes scholarly + patent metrics and ORCID", async () => {
	const secretKey = "lens-super-secret-token-987654";
	process.env[LENS_API_KEY_ENV] = secretKey;

	let capturedUrl = "";
	let capturedAuth = "";
	let capturedBody: Record<string, unknown> = {};

	globalThis.fetch = async (input, init) => {
		capturedUrl = String(input);
		assert.equal(init?.method, "POST");
		capturedAuth = getHeader(init?.headers, "authorization") ?? "";
		capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		return jsonResponse({
			total: 1,
			data: [
				{
					lens_id: "012-345-678-901-234",
					title: "Nanometre-scale <i>thermometry</i> in a living cell",
					authors: [
						{
							first_name: "Georg",
							last_name: "Kucsko",
							ids: [{ type: "orcid", value: "https://orcid.org/0000-0002-1825-0097" }],
							affiliations: [{ name: "Harvard University" }],
						},
						{
							display_name: "Peter C. Maurer",
							ids: [{ type: "orcid", value: "0000-0002-1694-233x" }],
						},
						{
							collective_name: "Quantum Sensing Consortium",
						},
					],
					year_published: 2013,
					date_published: "2013-08-01",
					source: {
						title: "Nature",
						issn: [{ type: "print", value: "00280836" }, { type: "electronic", value: "1476-4687" }],
					},
					external_ids: [
						{ type: "doi", value: "10.1038/nature12373" },
						{ type: "pmid", value: "23903748" },
					],
					scholarly_citations_count: 1420,
					patent_citations_count: 37,
					references_count: 42,
					is_open_access: true,
					open_access: { colour: "green", locations: { pdf_urls: ["https://arxiv.org/pdf/1304.1068.pdf"] } },
					source_urls: [
						{ type: "html", url: "https://www.nature.com/articles/nature12373" },
						{ type: "pdf", url: "https://dash.harvard.edu/paper.pdf" },
					],
					abstract: "Sensitive nanoscale thermometry using nitrogen-vacancy centres in diamond.",
				},
			],
		});
	};

	const result = await searchLens({ query: "https://doi.org/10.1038/nature12373" });
	assert.equal(capturedUrl, "https://api.lens.org/scholarly/search");
	assert.equal(capturedAuth, `Bearer ${secretKey}`);
	assert.deepEqual(capturedBody.query, {
		bool: {
			must: [
				{ match: { "external_ids.type": "doi" } },
				{ match: { "external_ids.value": "10.1038/nature12373" } },
			],
		},
	});

	assert.equal(result.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(result.source, "lens");
	assert.equal(result.mode, "doi");
	assert.equal(result.totalCount, 1);
	assert.equal(result.returned, 1);

	const rows = result.results as Array<Record<string, unknown>>;
	assert.equal(rows.length, 1);
	const row = rows[0]!;
	assert.equal(row.id, "lens:012-345-678-901-234");
	assert.equal(row.lensId, "012-345-678-901-234");
	assert.equal(row.doi, "10.1038/nature12373");
	assert.equal(row.doiUrl, "https://doi.org/10.1038/nature12373");
	assert.equal(row.pmid, "23903748");
	assert.equal(row.title, "Nanometre-scale thermometry in a living cell");
	assert.deepEqual(row.authors, ["Georg Kucsko", "Peter C. Maurer", "Quantum Sensing Consortium"]);
	assert.deepEqual(row.authorProfiles, [
		{
			name: "Georg Kucsko",
			orcid: "0000-0002-1825-0097",
			orcidUrl: "https://orcid.org/0000-0002-1825-0097",
			affiliations: ["Harvard University"],
		},
		{
			name: "Peter C. Maurer",
			orcid: "0000-0002-1694-233X",
			orcidUrl: "https://orcid.org/0000-0002-1694-233X",
		},
		{
			name: "Quantum Sensing Consortium",
		},
	]);
	assert.equal(row.year, 2013);
	assert.equal(row.publicationDate, "2013-08-01");
	assert.equal(row.venue, "Nature");
	assert.deepEqual(row.issn, ["0028-0836", "1476-4687"]);
	assert.equal(row.citationCount, 1420);
	assert.equal(row.patentCitationCount, 37);
	assert.equal(row.referencedWorksCount, 42);
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.oaStatus, "green");
	assert.equal(row.url, "https://www.lens.org/lens/scholar/article/012-345-678-901-234/main");
	assert.equal(row.pdfUrl, "https://dash.harvard.edu/paper.pdf");
	assert.ok(!JSON.stringify(result).includes(secretKey));
});

test("searchLens supports topic search with year_from/year_to, pub_date sort, offset, abstractChars, and handles 204 empty", async () => {
	process.env[LENS_API_KEY_ENV] = "lens-key-topic";
	let capturedBody: Record<string, unknown> = {};

	globalThis.fetch = async (_input, init) => {
		capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		return jsonResponse({
			total: 55,
			data: [
				{
					lens_id: "999-111",
					title: "Solid-state battery electrolytes",
					year_published: 2024,
					scholarly_citations_count: 15,
					patent_citations_count: 4,
					references_count: 30,
					abstract: "A very detailed study of ceramic solid-state electrolytes for next-generation lithium metal batteries.",
				},
			],
		});
	};

	const result = await searchLens({
		query: "solid state battery year_from=2021 year_to=2025",
		sort: "pub_date",
		limit: 3,
		offset: 6,
		abstractChars: 36,
	});
	assert.deepEqual(capturedBody.query, {
		bool: {
			must: [{ query_string: { query: "solid state battery" } }],
			filter: [{ range: { year_published: { gte: 2021, lte: 2025 } } }],
		},
	});
	assert.deepEqual(capturedBody.sort, [{ date_published: "desc" }, { year_published: "desc" }]);
	assert.equal(capturedBody.size, 3);
	assert.equal(capturedBody.from, 6);
	assert.equal(result.mode, "search");
	assert.equal(result.totalCount, 55);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.ok(typeof row.abstract === "string" && row.abstract.length <= 37 && row.abstract.endsWith("…"));

	globalThis.fetch = async () => new Response(null, { status: 204 });
	const empty = await searchLens({ query: "10.1000/does-not-exist" });
	assert.equal(empty.returned, 0);
	assert.deepEqual(empty.not_found, ["10.1000/does-not-exist"]);
});

test("searchLens never leaks API key on 401 and retries 429 before surfacing ScienceDatabaseRequestError", async () => {
	const secretKey = "lens-do-not-leak-xyz";
	process.env[LENS_API_KEY_ENV] = secretKey;

	globalThis.fetch = async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" });
	await assert.rejects(
		() => searchLens({ query: "quantum dots" }),
		(error: unknown) => {
			assert.ok(error instanceof ScienceDatabaseRequestError);
			assert.equal(error.status, 401);
			assert.ok(!error.message.includes(secretKey));
			return true;
		},
	);

	let attempts = 0;
	globalThis.fetch = async () => {
		attempts += 1;
		if (attempts === 1) return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse({ total: 1, data: [{ lens_id: "ok-1", title: "Recovered" }] });
	};
	const recovered = await searchLens({ query: "quantum dots" });
	assert.equal(attempts, 2);
	assert.equal(recovered.returned, 1);

	globalThis.fetch = async () => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "120" } });
	await assert.rejects(
		() => searchLens({ query: "quantum dots" }),
		(error: unknown) => {
			assert.ok(error instanceof ScienceDatabaseRequestError);
			assert.equal(error.status, 429);
			assert.equal(error.retryAfterMs, 120_000);
			return true;
		},
	);
});

// ---------- Dimensions tests ----------

test("searchDimensions DOI query works keyless via Metrics API and handles 404 gracefully", async () => {
	const seenUrls: string[] = [];
	globalThis.fetch = async (input, init) => {
		const url = String(input);
		seenUrls.push(url);
		assert.equal(init?.method, "GET");
		assert.equal(getHeader(init?.headers, "authorization"), undefined);
		if (url.endsWith("/10.1038/nature12373")) {
			return jsonResponse({
				id: "pub.1023456789",
				doi: "10.1038/nature12373",
				times_cited: 980,
				recent_citations: 112,
				relative_citation_ratio: 14.5,
				field_citation_ratio: 22.1,
			});
		}
		return new Response("Not Found", { status: 404 });
	};

	const found = await searchDimensions({ query: "doi:10.1038/nature12373" });
	assert.equal(seenUrls[0], "https://metrics-api.dimensions.ai/doi/10.1038/nature12373");
	assert.equal(found.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(found.source, "dimensions");
	assert.equal(found.mode, "metrics");
	assert.equal(found.totalCount, 1);
	assert.equal(found.returned, 1);
	assert.deepEqual(found.results, [
		{
			id: "dimensions:pub.1023456789",
			dimensionsId: "pub.1023456789",
			doi: "10.1038/nature12373",
			doiUrl: "https://doi.org/10.1038/nature12373",
			url: "https://app.dimensions.ai/details/publication/pub.1023456789",
			citationCount: 980,
			recentCitations: 112,
			rcr: 14.5,
			fcr: 22.1,
		},
	]);

	const missing = await searchDimensions({ query: "10.1038/missing-404" });
	assert.equal(missing.mode, "metrics");
	assert.equal(missing.returned, 0);
	assert.equal(missing.totalCount, 0);
	assert.deepEqual(missing.not_found, ["10.1038/missing-404"]);
});

test("searchDimensions non-DOI topic query without DIMENSIONS_API_KEY explains keyless DOI vs keyed topic search", async () => {
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		return jsonResponse({});
	};

	await assert.rejects(
		() => searchDimensions({ query: "CRISPR base editing" }),
		(error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, new RegExp(DIMENSIONS_API_KEY_ENV));
			assert.match(error.message, /DOI/i);
			assert.match(error.message, /anahtarsız/i);
			return true;
		},
	);
	assert.equal(fetchCalls, 0);
});

test("searchDimensions DSL v2 authenticates once, caches JWT per key, executes DSL query, and refreshes on 401 without leaking secrets", async () => {
	const secretKey = "dim-secret-key-alpha";
	const jwtToken1 = "eyJhbGciOiJIUzI1NiJ9.token-one.sig";
	const jwtToken2 = "eyJhbGciOiJIUzI1NiJ9.token-two.sig";
	process.env[DIMENSIONS_API_KEY_ENV] = secretKey;

	let authCalls = 0;
	let dslCalls = 0;
	const seenDslBodies: string[] = [];

	globalThis.fetch = async (input, init) => {
		const url = String(input);
		if (url === "https://app.dimensions.ai/api/auth.json") {
			authCalls += 1;
			assert.deepEqual(JSON.parse(String(init?.body ?? "{}")), { key: secretKey });
			return jsonResponse({ token: authCalls === 1 ? jwtToken1 : jwtToken2 });
		}
		if (url === "https://app.dimensions.ai/api/dsl/v2") {
			dslCalls += 1;
			const authHeader = getHeader(init?.headers, "authorization");
			const dslBody = String(init?.body ?? "");
			seenDslBodies.push(dslBody);
			if (dslCalls === 3 && authHeader === `JWT ${jwtToken1}`) {
				return new Response("Expired JWT", { status: 401 });
			}
			assert.equal(authHeader, dslCalls <= 2 ? `JWT ${jwtToken1}` : `JWT ${jwtToken2}`);
			return jsonResponse({
				_stats: { total_count: 18 },
				publications: [
					{
						id: "pub.11557799",
						doi: "10.1016/j.cell.2023.01.001",
						pmid: "36681077",
						title: "Prime editing advances in vivo",
						authors: [
							{ first_name: "Ada", last_name: "Lovelace", orcid: ["0000-0001-5109-3700"] },
						],
						year: 2023,
						date: "2023-02-15",
						journal: { title: "Cell" },
						times_cited: 74,
						recent_citations: 50,
						relative_citation_ratio: 6.2,
						field_citation_ratio: 9.8,
						open_access: ["oa_all", "gold"],
						abstract: "In vivo prime editing enables precise genomic edits.",
					},
				],
			});
		}
		throw new Error(`Unexpected URL: ${url}`);
	};

	const first = await searchDimensions({
		query: "prime editing year_from=2022 year_to=2024",
		sort: "pub_date",
		limit: 5,
		offset: 2,
	});
	assert.equal(authCalls, 1);
	assert.equal(dslCalls, 1);
	assert.match(seenDslBodies[0]!, /where year >= 2022 and year <= 2024/);
	assert.match(seenDslBodies[0]!, /sort by date desc/);
	assert.match(seenDslBodies[0]!, /limit 5 skip 2/);
	assert.equal(first.mode, "dsl");
	assert.equal(first.totalCount, 18);
	assert.equal(first.returned, 1);

	const row = (first.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.id, "dimensions:pub.11557799");
	assert.equal(row.doi, "10.1016/j.cell.2023.01.001");
	assert.equal(row.pmid, "36681077");
	assert.deepEqual(row.authors, ["Ada Lovelace"]);
	assert.deepEqual(row.authorProfiles, [
		{ name: "Ada Lovelace", orcid: "0000-0001-5109-3700", orcidUrl: "https://orcid.org/0000-0001-5109-3700" },
	]);
	assert.equal(row.citationCount, 74);
	assert.equal(row.recentCitations, 50);
	assert.equal(row.rcr, 6.2);
	assert.equal(row.fcr, 9.8);
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.oaStatus, "gold");

	const serialized = JSON.stringify(first);
	assert.ok(!serialized.includes(secretKey));
	assert.ok(!serialized.includes(jwtToken1));

	// Second call reuses cached JWT without calling /api/auth.json again.
	await searchDimensions({ query: "base editing" });
	assert.equal(authCalls, 1);
	assert.equal(dslCalls, 2);

	// Third call gets 401 on stale JWT, automatically refreshes once, and succeeds.
	const refreshed = await searchDimensions({ query: "genome editing" });
	assert.equal(authCalls, 2);
	assert.equal(dslCalls, 4);
	assert.equal(refreshed.returned, 1);
	assert.ok(!JSON.stringify(refreshed).includes(jwtToken2));
});

test("searchDimensions handles 429 rate limits on Metrics API", async () => {
	globalThis.fetch = async () => new Response("Rate limit", { status: 429, headers: { "retry-after": "60" } });
	await assert.rejects(
		() => searchDimensions({ query: "10.1038/nature12373" }),
		(error: unknown) => {
			assert.ok(error instanceof ScienceDatabaseRequestError);
			assert.equal(error.status, 429);
			assert.equal(error.retryAfterMs, 60_000);
			return true;
		},
	);
});

// ---------- ORCID tests ----------

test("normalizeOrcidId and isValidOrcidChecksum validate ISO 7064 MOD 11-2 checksums", () => {
	assert.equal(isValidOrcidChecksum("0000-0002-1825-0097"), true);
	assert.equal(isValidOrcidChecksum("0000-0001-5109-3700"), true);
	assert.equal(isValidOrcidChecksum("0000-0002-1694-233X"), true);
	assert.equal(isValidOrcidChecksum("0000-0002-1825-0098"), false);
	assert.equal(isValidOrcidChecksum("0000-0002-1694-2339"), false);

	assert.equal(normalizeOrcidId("0000-0002-1825-0097"), "0000-0002-1825-0097");
	assert.equal(normalizeOrcidId("0000000218250097"), "0000-0002-1825-0097");
	assert.equal(normalizeOrcidId("orcid:0000-0002-1825-0097"), "0000-0002-1825-0097");
	assert.equal(normalizeOrcidId("https://orcid.org/0000-0002-1694-233x/"), "0000-0002-1694-233X");
	assert.equal(normalizeOrcidId("0000-0002-1825-0098"), undefined);
	assert.equal(normalizeOrcidId("not-an-orcid"), undefined);
});

test("searchOrcid rejects explicit invalid-checksum ORCID without calling fetch", async () => {
	let fetchCalls = 0;
	globalThis.fetch = async () => {
		fetchCalls += 1;
		return jsonResponse({});
	};

	await assert.rejects(
		() => searchOrcid({ query: "orcid:0000-0002-1825-0098" }),
		/ISO 7064 MOD 11-2/i,
	);
	await assert.rejects(
		() => searchOrcid({ query: "0000-0002-1825-0098" }),
		/Geçersiz ORCID kimliği/i,
	);
	assert.equal(fetchCalls, 0);
});

test("searchOrcid profile mode fetches /v3.0/<orcid>/record, normalizes name/aliases/affiliations/works, and handles 404", async () => {
	let capturedUrl = "";
	let capturedAccept = "";

	globalThis.fetch = async (input, init) => {
		capturedUrl = String(input);
		capturedAccept = getHeader(init?.headers, "accept") ?? "";
		if (capturedUrl.includes("0000-0001-5109-3700")) {
			return new Response("Not Found", { status: 404 });
		}
		return jsonResponse({
			person: {
				name: {
					"given-names": { value: "Josiah" },
					"family-name": { value: "Carberry" },
					"credit-name": { value: "J. S. Carberry" },
				},
				"other-names": {
					"other-name": [{ content: "Josiah Stinkney Carberry" }],
				},
				biography: { content: "Professor of psychoceramics." },
				keywords: { keyword: [{ content: "psychoceramics" }] },
			},
			"activities-summary": {
				employments: {
					"affiliation-group": [
						{
							summaries: [
								{
									"employment-summary": {
										organization: { name: "Brown University", address: { city: "Providence", country: "US" } },
										"role-title": "Professor",
										"start-date": { year: { value: "1929" } },
										"end-date": null,
									},
								},
							],
						},
						{
							summaries: [
								{
									"employment-summary": {
										organization: { name: "Wesleyan University", address: { city: "Middletown", country: "US" } },
										"role-title": "Visiting Fellow",
										"start-date": { year: { value: "1920" } },
										"end-date": { year: { value: "1928" } },
									},
								},
							],
						},
					],
				},
				works: {
					group: [
						{
							"external-ids": {
								"external-id": [{ "external-id-type": "doi", "external-id-value": "10.1000/older-paper" }],
							},
							"work-summary": [
								{
									"put-code": 101,
									title: { title: { value: "Foundations of Psychoceramics" } },
									type: "journal-article",
									"publication-date": { year: { value: "2019" }, month: { value: "03" } },
									"journal-title": { value: "Journal of Cracked Pots" },
								},
							],
						},
						{
							"external-ids": {
								"external-id": [{ "external-id-type": "doi", "external-id-value": "10.1038/newer-paper" }],
							},
							"work-summary": [
								{
									"put-code": 202,
									title: { title: { value: "Modern Ceramic Fractures" } },
									type: "journal-article",
									"publication-date": { year: { value: "2024" }, month: { value: "11" }, day: { value: "05" } },
									"journal-title": { value: "Nature Materials" },
								},
							],
						},
					],
				},
			},
		});
	};

	const result = await searchOrcid({ query: "https://orcid.org/0000-0002-1825-0097", limit: 5 });
	assert.equal(capturedUrl, "https://pub.orcid.org/v3.0/0000-0002-1825-0097/record");
	assert.equal(capturedAccept, "application/json");
	assert.equal(result.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(result.source, "orcid");
	assert.equal(result.mode, "profile");
	assert.equal(result.returned, 1);

	const profile = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(profile.id, "orcid:0000-0002-1825-0097");
	assert.equal(profile.orcid, "0000-0002-1825-0097");
	assert.equal(profile.url, "https://orcid.org/0000-0002-1825-0097");
	assert.equal(profile.canonicalName, "J. S. Carberry");
	assert.deepEqual(profile.otherNames, ["Josiah Carberry", "Josiah Stinkney Carberry"]);
	assert.deepEqual(profile.institutions, ["Brown University", "Wesleyan University"]);
	const currentAffs = profile.currentAffiliations as Array<Record<string, unknown>>;
	assert.equal(currentAffs.length, 1);
	assert.equal(currentAffs[0]!.organization, "Brown University");
	assert.equal(profile.worksCount, 2);
	const works = profile.recentWorks as Array<Record<string, unknown>>;
	assert.equal(works.length, 2);
	assert.equal(works[0]!.doi, "10.1038/newer-paper");
	assert.equal(works[0]!.year, 2024);
	assert.equal(works[1]!.doi, "10.1000/older-paper");

	const missing = await searchOrcid({ query: "0000-0001-5109-3700" });
	assert.equal(missing.mode, "profile");
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.not_found, ["0000-0001-5109-3700"]);
});

test("searchOrcid search mode queries /v3.0/expanded-search/ with field qualifiers and handles 429 retry", async () => {
	let capturedUrl: URL | undefined;
	let calls = 0;

	globalThis.fetch = async (input) => {
		calls += 1;
		capturedUrl = new URL(String(input));
		if (calls === 1) {
			return new Response("Slow down", { status: 429, headers: { "retry-after": "0" } });
		}
		return jsonResponse({
			"num-found": 2,
			"expanded-result": [
				{
					"orcid-id": "0000-0002-1825-0097",
					"given-names": "Josiah",
					"family-names": "Carberry",
					"credit-name": null,
					"other-name": ["J. S. Carberry"],
					"institution-name": ["Brown University"],
				},
			],
		});
	};

	const result = await searchOrcid({
		query: 'family:Carberry given:Josiah affiliation:"Brown University"',
		limit: 5,
		offset: 10,
	});
	assert.equal(calls, 2);
	assert.ok(capturedUrl);
	assert.equal(capturedUrl.pathname, "/v3.0/expanded-search/");
	assert.equal(
		capturedUrl.searchParams.get("q"),
		'family-name:Carberry AND given-names:Josiah AND affiliation-org-name:"Brown University"',
	);
	assert.equal(capturedUrl.searchParams.get("rows"), "5");
	assert.equal(capturedUrl.searchParams.get("start"), "10");

	assert.equal(result.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(result.source, "orcid");
	assert.equal(result.mode, "search");
	assert.equal(result.totalCount, 2);
	assert.equal(result.returned, 1);
	assert.deepEqual(result.results, [
		{
			id: "orcid:0000-0002-1825-0097",
			orcid: "0000-0002-1825-0097",
			canonicalName: "Josiah Carberry",
			givenName: "Josiah",
			familyName: "Carberry",
			otherNames: ["J. S. Carberry"],
			institutions: ["Brown University"],
			url: "https://orcid.org/0000-0002-1825-0097",
		},
	]);
});
