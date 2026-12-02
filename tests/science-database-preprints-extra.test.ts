import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	chemRxivDoi,
	chemRxivItemId,
	isChemRxivScienceDatabaseSource,
	searchChemRxiv,
} from "../extensions/research-tools/databases/science-database-chemrxiv.js";
import {
	earthArxivDoi,
	EARTHARXIV_OPENALEX_SOURCE_ID,
	isEarthArxivScienceDatabaseSource,
	searchEarthArxiv,
} from "../extensions/research-tools/databases/science-database-eartharxiv.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import {
	isOsfScienceDatabaseSource,
	searchOsf,
	searchPsyArxiv,
	searchSocArxiv,
} from "../extensions/research-tools/databases/science-database-osf.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalCrossrefMailto = process.env.CROSSREF_MAILTO;
const originalOpenAlexKey = process.env.OPENALEX_API_KEY;
const originalOpenAlexMailto = process.env.OPENALEX_MAILTO;
const originalNcbiEmail = process.env.NCBI_EMAIL;
const originalUnpaywallEmail = process.env.UNPAYWALL_EMAIL;
const originalOsfToken = process.env.OSF_TOKEN;

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	delete process.env.CROSSREF_MAILTO;
	delete process.env.OPENALEX_API_KEY;
	delete process.env.OPENALEX_MAILTO;
	delete process.env.NCBI_EMAIL;
	delete process.env.UNPAYWALL_EMAIL;
	delete process.env.OSF_TOKEN;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	restoreEnv("KATIP_NO_REQUEST_PACING", originalPacing);
	restoreEnv("CROSSREF_MAILTO", originalCrossrefMailto);
	restoreEnv("OPENALEX_API_KEY", originalOpenAlexKey);
	restoreEnv("OPENALEX_MAILTO", originalOpenAlexMailto);
	restoreEnv("NCBI_EMAIL", originalNcbiEmail);
	restoreEnv("UNPAYWALL_EMAIL", originalUnpaywallEmail);
	restoreEnv("OSF_TOKEN", originalOsfToken);
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function chemRxivItemFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "65f0123456789abcdef01234",
		doi: "10.26434/chemrxiv-2024-abc12",
		title: "Electrocatalytic CO<sub>2</sub> Reduction on Copper Single Atoms",
		abstract: "<p>High selectivity toward C2+ products (<i>FE</i> &gt; 80%) under mild potential.</p>",
		authors: [
			{ firstName: "Marie", lastName: "Curie", orcid: "0000-0002-1825-0097" },
			{ firstName: "Linus", lastName: "Pauling", orcid: "https://orcid.org/0000-0001-5109-3700" },
			{ firstName: "Rosalind", lastName: "Franklin" },
		],
		publishedDate: "2024-04-12T10:00:00.000Z",
		version: "2",
		license: { name: "CC BY 4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
		asset: {
			original: {
				url: "https://chemrxiv.org/engage/api-gateway/chemrxiv/assets/orp/resource/item/65f0123456789abcdef01234/original/paper.pdf",
				mimeType: "application/pdf",
			},
		},
		vor: {
			vorDoi: "10.1021/jacs.4c09999",
			url: "https://doi.org/10.1021/jacs.4c09999",
		},
		categories: [{ name: "Catalysis" }],
		keywords: ["CO2 reduction", "electrocatalysis"],
		...overrides,
	};
}

function crossrefEarthArxivWork(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		DOI: "10.31223/X5AB12",
		title: ["Seismic Slip Dynamics Along the North Anatolian Fault"],
		author: [
			{ given: "Ayla", family: "Kaya", ORCID: "http://orcid.org/0000-0002-1825-0097" },
			{ given: "Mehmet", family: "Demir" },
		],
		posted: { "date-parts": [[2024, 6, 15]] },
		abstract: "<jats:p>We invert <b>high-rate</b> GNSS records (<i>M</i> &gt; 6.5) to image slip.</jats:p>",
		URL: "https://eartharxiv.org/repository/view/7001/",
		relation: {
			"is-preprint-of": [
				{ "id-type": "doi", id: "10.1029/2024GL109876", "asserted-by": "subject" },
			],
		},
		link: [
			{ URL: "https://eartharxiv.org/repository/object/7001/download/14002/", "content-type": "application/pdf" },
		],
		license: [{ URL: "https://creativecommons.org/licenses/by/4.0/" }],
		...overrides,
	};
}

test("chemrxiv: guards, parsers, and input validation make zero network calls", async () => {
	assert.equal(isChemRxivScienceDatabaseSource("chemrxiv"), true);
	assert.equal(isChemRxivScienceDatabaseSource("osf"), false);
	assert.equal(chemRxivDoi("10.26434/chemrxiv-2024-abc12"), "10.26434/chemrxiv-2024-abc12");
	assert.equal(chemRxivDoi("https://doi.org/10.26434/chemrxiv-2024-abc12"), "10.26434/chemrxiv-2024-abc12");
	assert.equal(chemRxivItemId("chemrxiv:65f0123456789abcdef01234"), "65f0123456789abcdef01234");
	assert.equal(
		chemRxivItemId("https://chemrxiv.org/engage/chemrxiv/article-details/65f0123456789abcdef01234"),
		"65f0123456789abcdef01234",
	);

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({});
	}) as typeof fetch;

	await assert.rejects(() => searchChemRxiv({ query: "   " }), /boş olmayan/);
	await assert.rejects(() => searchChemRxiv({ query: "year_from=2023 year_to=2024" }), /konu veya başlık/);
	await assert.rejects(() => searchChemRxiv({ query: "catalysis year_from=2025 year_to=2022" }), /başlangıç tarihi/);
	assert.equal(calls, 0);
});

test("chemrxiv: topic search normalizes authors, ORCIDs, vorDoi, PDF URL, license, and query params", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse({
			totalCount: 23,
			itemHits: [{ item: chemRxivItemFixture() }],
		});
	}) as typeof fetch;

	const res = await searchChemRxiv({
		query: "electrocatalytic CO2 year_from=2023 year_to=2024",
		limit: 10,
		offset: 5,
		sort: "pub_date",
		abstractChars: 60,
	});

	const url = seenUrls[0]!;
	assert.equal(url.pathname, "/engage/chemrxiv/public-api/v1/items");
	assert.equal(url.searchParams.get("term"), "electrocatalytic CO2");
	assert.equal(url.searchParams.get("limit"), "10");
	assert.equal(url.searchParams.get("skip"), "5");
	assert.equal(url.searchParams.get("sort"), "PUBLISHED_DATE_DESC");
	assert.equal(url.searchParams.get("searchDateFrom"), "2023-01-01T00:00:00.000Z");
	assert.equal(url.searchParams.get("searchDateTo"), "2024-12-31T23:59:59.999Z");

	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "chemrxiv");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 23);
	assert.equal(res.returned, 1);

	const row = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.id, "chemrxiv:65f0123456789abcdef01234");
	assert.equal(row.doi, "10.26434/chemrxiv-2024-abc12");
	assert.equal(row.doiUrl, "https://doi.org/10.26434/chemrxiv-2024-abc12");
	assert.equal(row.title, "Electrocatalytic CO2 Reduction on Copper Single Atoms");
	assert.deepEqual(row.authors, ["Marie Curie", "Linus Pauling", "Rosalind Franklin"]);
	assert.deepEqual(row.authorProfiles, [
		{ name: "Marie Curie", orcid: "0000-0002-1825-0097" },
		{ name: "Linus Pauling", orcid: "0000-0001-5109-3700" },
		{ name: "Rosalind Franklin" },
	]);
	assert.equal(row.year, 2024);
	assert.equal(row.publicationDate, "2024-04-12T10:00:00.000Z");
	assert.equal(row.venue, "ChemRxiv");
	assert.equal(row.type, "preprint");
	assert.equal(row.isPreprint, true);
	assert.equal(row.publishedVersionDoi, "10.1021/jacs.4c09999");
	assert.equal(row.url, "https://chemrxiv.org/engage/chemrxiv/article-details/65f0123456789abcdef01234");
	assert.equal(
		row.pdfUrl,
		"https://chemrxiv.org/engage/api-gateway/chemrxiv/assets/orp/resource/item/65f0123456789abcdef01234/original/paper.pdf",
	);
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.oaStatus, "preprint");
	assert.equal(row.license, "CC BY 4.0");
	assert.ok(String(row.abstract).length <= 61);
	assert.doesNotMatch(String(row.abstract), /<\/?(p|i)>/);
});

test("chemrxiv: DOI lookup handles 200, 404 not_found, 429 retry, and HTTP/HTML/JSON errors", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse(chemRxivItemFixture());
	}) as typeof fetch;

	const found = await searchChemRxiv({ query: "https://doi.org/10.26434/chemrxiv-2024-abc12" });
	assert.equal(seenUrls[0]?.pathname, "/engage/chemrxiv/public-api/v1/items/doi/10.26434/chemrxiv-2024-abc12");
	assert.equal(found.mode, "doi");
	assert.equal(found.returned, 1);

	globalThis.fetch = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;
	const missing = await searchChemRxiv({ query: "10.26434/chemrxiv-missing" });
	assert.equal(missing.mode, "doi");
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.not_found, ["10.26434/chemrxiv-missing"]);

	// 429 with short Retry-After retries once and succeeds
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		if (calls === 1) {
			return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
		}
		return jsonResponse({ totalCount: 1, itemHits: [{ item: chemRxivItemFixture() }] });
	}) as typeof fetch;
	const retried = await searchChemRxiv({ query: "copper catalyst" });
	assert.equal(calls, 2);
	assert.equal(retried.returned, 1);

	// 429 with long Retry-After fails fast in 1 call
	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "45" } });
	}) as typeof fetch;
	await assert.rejects(() => searchChemRxiv({ query: "copper catalyst" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 429);
		return true;
	});
	assert.equal(longCalls, 1);

	// 200 HTML response guarded
	globalThis.fetch = (async () => new Response("<html>Maintenance</html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	})) as typeof fetch;
	await assert.rejects(() => searchChemRxiv({ query: "copper catalyst" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.match(err.message, /HTML/);
		return true;
	});

	// Malformed JSON
	globalThis.fetch = (async () => new Response("{broken", { status: 200 })) as typeof fetch;
	await assert.rejects(() => searchChemRxiv({ query: "copper catalyst" }), /JSON/);

	// Pre-aborted AbortSignal makes zero fetch calls
	const controller = new AbortController();
	controller.abort();
	let abortedCalls = 0;
	globalThis.fetch = (async () => {
		abortedCalls += 1;
		return jsonResponse({});
	}) as typeof fetch;
	await assert.rejects(() => searchChemRxiv({ query: "copper catalyst", signal: controller.signal }), /aborted/i);
	assert.equal(abortedCalls, 0);
});

test("eartharxiv: guards, DOI parser, Crossref topic search, ORCID, relation, and polite mailto scrubbing", async () => {
	assert.equal(isEarthArxivScienceDatabaseSource("eartharxiv"), true);
	assert.equal(isEarthArxivScienceDatabaseSource("chemrxiv"), false);
	assert.equal(earthArxivDoi("10.31223/X5AB12"), "10.31223/x5ab12");
	assert.equal(earthArxivDoi("https://doi.org/10.31223/X5AB12"), "10.31223/x5ab12");
	assert.equal(earthArxivDoi("10.1038/s41586-024-00001-1"), undefined);

	process.env.CROSSREF_MAILTO = "researcher@example.edu";
	const seenUrls: URL[] = [];
	const seenUserAgents: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		seenUrls.push(new URL(String(input)));
		seenUserAgents.push(new Headers(init?.headers).get("user-agent") ?? "");
		return jsonResponse({
			message: {
				"total-results": 17,
				items: [crossrefEarthArxivWork()],
			},
		});
	}) as typeof fetch;

	const res = await searchEarthArxiv({
		query: "North Anatolian fault year_from=2023 year_to=2024",
		limit: 6,
		offset: 2,
		sort: "pub_date",
		abstractChars: 70,
	});

	const url = seenUrls[0]!;
	assert.equal(url.hostname, "api.crossref.org");
	assert.equal(url.pathname, "/works");
	assert.equal(url.searchParams.get("filter"), "prefix:10.31223,from-pub-date:2023-01-01,until-pub-date:2024-12-31");
	assert.equal(url.searchParams.get("query"), "North Anatolian fault");
	assert.equal(url.searchParams.get("rows"), "6");
	assert.equal(url.searchParams.get("offset"), "2");
	assert.equal(url.searchParams.get("sort"), "published");
	assert.equal(url.searchParams.get("order"), "desc");
	assert.equal(url.searchParams.get("mailto"), "researcher@example.edu");
	assert.match(seenUserAgents[0]!, /mailto:researcher@example\.edu/);

	// Mailto scrubbed from provenance
	assert.equal(JSON.stringify(res.provenance).includes("researcher@example.edu"), false);
	assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(res.source, "eartharxiv");
	assert.equal(res.mode, "search");
	assert.equal(res.totalCount, 17);
	assert.equal(res.returned, 1);

	const row = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.doi, "10.31223/x5ab12");
	assert.equal(row.doiUrl, "https://doi.org/10.31223/x5ab12");
	assert.equal(row.venue, "EarthArXiv");
	assert.equal(row.type, "preprint");
	assert.equal(row.isPreprint, true);
	assert.deepEqual(row.authors, ["Ayla Kaya", "Mehmet Demir"]);
	assert.deepEqual(row.authorProfiles, [
		{ name: "Ayla Kaya", orcid: "0000-0002-1825-0097" },
		{ name: "Mehmet Demir" },
	]);
	assert.equal(row.publishedVersionDoi, "10.1029/2024gl109876");
	assert.equal(row.year, 2024);
	assert.equal(row.publicationDate, "2024-06-15");
	assert.equal(row.url, "https://eartharxiv.org/repository/view/7001/");
	assert.equal(row.pdfUrl, "https://eartharxiv.org/repository/object/7001/download/14002/");
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.oaStatus, "preprint");
	assert.doesNotMatch(String(row.abstract), /<jats:/);
	assert.match(String(row.abstract), /M > 6\.5/);
});

test("eartharxiv: DOI lookup (200/404) and OpenAlex fallback on Crossref 429 & 5xx", async () => {
	// DOI 200 via Crossref
	const doiUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		doiUrls.push(new URL(String(input)));
		return jsonResponse({ message: crossrefEarthArxivWork() });
	}) as typeof fetch;

	const found = await searchEarthArxiv({ query: "10.31223/X5AB12" });
	assert.equal(doiUrls[0]?.pathname, "/works/10.31223/x5ab12");
	assert.equal(found.mode, "doi");
	assert.equal(found.returned, 1);

	// DOI 404 returns not_found without falling back to OpenAlex
	let notFoundCalls = 0;
	globalThis.fetch = (async () => {
		notFoundCalls += 1;
		return new Response("Resource not found.", { status: 404 });
	}) as typeof fetch;
	const missing = await searchEarthArxiv({ query: "10.31223/x5missing" });
	assert.equal(notFoundCalls, 1);
	assert.equal(missing.returned, 0);
	assert.deepEqual(missing.not_found, ["10.31223/x5missing"]);

	// Search fallback to OpenAlex on Crossref 429 (redacts OPENALEX_API_KEY in provenance)
	process.env.OPENALEX_API_KEY = "secret-oa-key-9876";
	const fallbackUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		fallbackUrls.push(url);
		if (url.hostname === "api.crossref.org") {
			return new Response("Too Many Requests", { status: 429, statusText: "Too Many Requests" });
		}
		return jsonResponse({
			meta: { count: 9 },
			results: [
				{
					id: "https://openalex.org/W99887766",
					doi: "https://doi.org/10.31223/x5oa99",
					title: "Glacier Mass Balance Trends in the Karakoram",
					publication_year: 2024,
					publication_date: "2024-02-10",
					authorships: [
						{ author: { display_name: "Deniz Yilmaz", orcid: "https://orcid.org/0000-0003-1415-9265" } },
					],
					primary_location: {
						landing_page_url: "https://eartharxiv.org/repository/view/9001/",
						license: "cc-by",
					},
					best_oa_location: {
						pdf_url: "https://eartharxiv.org/repository/object/9001/download/18002/",
					},
					abstract_inverted_index: { Glacier: [0], mass: [1], balance: [2], stabilized: [3] },
				},
			],
		});
	}) as typeof fetch;

	const fallbackSearch = await searchEarthArxiv({
		query: "glacier mass balance year_from=2022",
		sort: "pub_date",
	});
	assert.equal(fallbackUrls.length, 2);
	assert.equal(fallbackUrls[0]?.hostname, "api.crossref.org");
	assert.equal(fallbackUrls[1]?.hostname, "api.openalex.org");
	assert.match(fallbackUrls[1]?.searchParams.get("filter") ?? "", new RegExp(`primary_location\\.source\\.id:${EARTHARXIV_OPENALEX_SOURCE_ID}`));
	assert.match(fallbackUrls[1]?.searchParams.get("filter") ?? "", /from_publication_date:2022-01-01/);
	assert.equal(fallbackUrls[1]?.searchParams.get("sort"), "publication_date:desc");
	assert.equal(fallbackUrls[1]?.searchParams.get("api_key"), "secret-oa-key-9876");

	assert.equal(JSON.stringify(fallbackSearch).includes("secret-oa-key-9876"), false);
	const prov = fallbackSearch.provenance as Record<string, unknown>;
	assert.equal(prov.resolvedVia, "openalex");
	assert.equal(prov.fallbackFrom, "crossref");
	const oaRow = (fallbackSearch.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(oaRow.doi, "10.31223/x5oa99");
	assert.equal(oaRow.venue, "EarthArXiv");
	assert.equal(oaRow.isPreprint, true);
	assert.equal(oaRow.abstract, "Glacier mass balance stabilized");
	assert.deepEqual(oaRow.authorProfiles, [{ name: "Deniz Yilmaz", orcid: "0000-0003-1415-9265" }]);

	// DOI fallback to OpenAlex on Crossref 503
	const doiFallbackUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		doiFallbackUrls.push(url);
		if (url.hostname === "api.crossref.org") {
			return new Response("Service Unavailable", { status: 503, statusText: "Service Unavailable" });
		}
		return jsonResponse({
			id: "https://openalex.org/W11223344",
			doi: "https://doi.org/10.31223/x5ab12",
			title: "Earthquake Early Warning Evaluation",
			publication_year: 2023,
			publication_date: "2023-11-05",
			authorships: [{ author: { display_name: "Can Arslan" } }],
		});
	}) as typeof fetch;

	const fallbackDoi = await searchEarthArxiv({ query: "10.31223/x5ab12" });
	assert.equal(doiFallbackUrls.length, 2);
	assert.equal(doiFallbackUrls[1]?.pathname, "/works/https://doi.org/10.31223/x5ab12");
	assert.equal(fallbackDoi.mode, "doi");
	assert.equal(fallbackDoi.returned, 1);
	assert.equal((fallbackDoi.provenance as Record<string, unknown>).resolvedVia, "openalex");

	// Crossref 400 does NOT fall back to OpenAlex
	let badReqCalls = 0;
	globalThis.fetch = (async () => {
		badReqCalls += 1;
		return new Response("Bad Request", { status: 400, statusText: "Bad Request" });
	}) as typeof fetch;
	await assert.rejects(() => searchEarthArxiv({ query: "fault slip" }), (err: unknown) => {
		assert.ok(err instanceof ScienceDatabaseRequestError);
		assert.equal(err.status, 400);
		return true;
	});
	assert.equal(badReqCalls, 1);
});

test("psyarxiv & socarxiv: delegate to OSF with provider pre-filtered, preserve DOI/options, and extract author ORCIDs", async () => {
	assert.equal(isOsfScienceDatabaseSource("psyarxiv"), true);
	assert.equal(isOsfScienceDatabaseSource("socarxiv"), true);

	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		seenUrls.push(url);
		const isSoc = url.searchParams.get("filter[provider]")?.includes("socarxiv") || url.pathname.includes("soc99");
		return jsonResponse({
			data: url.pathname.includes("/v2/preprints/") && url.pathname !== "/v2/preprints/"
				? {
					id: isSoc ? "soc99" : "psy42",
					type: "preprints",
					attributes: {
						title: isSoc ? "Urban Housing Inequality" : "Cognitive Load in Dual Tasks",
						description: "Empirical preprint with open data.",
						date_published: "2024-05-01T00:00:00Z",
						date_withdrawn: null,
					},
					relationships: {
						provider: { data: { id: isSoc ? "socarxiv" : "psyarxiv", type: "preprint-providers" } },
						bibliographic_contributors: { data: [{ type: "contributors", id: "c-inc-1" }] },
					},
					links: {
						html: isSoc ? "https://osf.io/preprints/socarxiv/soc99/" : "https://osf.io/preprints/psyarxiv/psy42/",
						preprint_doi: isSoc ? "https://doi.org/10.31235/osf.io/soc99" : "https://doi.org/10.31234/osf.io/psy42",
					},
				}
				: [
					{
						id: isSoc ? "soc99" : "psy42",
						type: "preprints",
						attributes: {
							title: isSoc ? "Urban Housing Inequality" : "Cognitive Load in Dual Tasks",
							description: "Empirical preprint with open data.",
							date_published: "2024-05-01T00:00:00Z",
							date_withdrawn: null,
						},
						embeds: {
							bibliographic_contributors: {
								data: [
									{
										id: "c1",
										type: "contributors",
										embeds: {
											users: {
												data: {
													id: "u1",
													type: "users",
													attributes: {
														full_name: "Elif Yildiz",
														social: { orcid: ["https://orcid.org/0000-0002-1825-0097"] },
													},
												},
											},
										},
									},
									{
										id: "c2",
										type: "contributors",
										attributes: {
											full_name: "Kerem Oz",
											orcid: "0000-0001-5109-370X",
										},
									},
								],
							},
						},
						relationships: {
							provider: { data: { id: isSoc ? "socarxiv" : "psyarxiv", type: "preprint-providers" } },
						},
						links: {
							html: isSoc ? "https://osf.io/preprints/socarxiv/soc99/" : "https://osf.io/preprints/psyarxiv/psy42/",
							preprint_doi: isSoc ? "https://doi.org/10.31235/osf.io/soc99" : "https://doi.org/10.31234/osf.io/psy42",
						},
					},
				],
			included: [
				{
					id: "c-inc-1",
					type: "contributors",
					relationships: { users: { data: { type: "users", id: "u-inc-1" } } },
				},
				{
					id: "u-inc-1",
					type: "users",
					attributes: {
						full_name: "Selin Ak",
						social: { orcid: "0000-0002-9079-593X" },
					},
				},
			],
			links: { meta: { total: 4 } },
		});
	}) as typeof fetch;

	const psySearch = await searchPsyArxiv({
		query: "cognitive load year_from=2022 year_to=2024",
		limit: 5,
		sort: "pub_date",
	});
	assert.equal(psySearch.source, "psyarxiv");
	assert.equal(psySearch.mode, "search");
	assert.deepEqual(psySearch.providers, ["psyarxiv"]);
	assert.equal(seenUrls[0]?.searchParams.get("filter[provider]"), "psyarxiv");
	assert.equal(seenUrls[0]?.searchParams.get("filter[date_published][gte]"), "2022-01-01T00:00:00Z");
	assert.equal(seenUrls[0]?.searchParams.get("filter[date_published][lte]"), "2024-12-31T23:59:59Z");
	assert.equal(seenUrls[0]?.searchParams.get("sort"), "-date_published");
	assert.equal(seenUrls[0]?.searchParams.has("embed"), false);
	const psyRow = (psySearch.results as Array<Record<string, unknown>>)[0]!;
	assert.deepEqual(psyRow.authors, ["Elif Yildiz", "Kerem Oz"]);
	assert.deepEqual(psyRow.authorProfiles, [
		{ name: "Elif Yildiz", orcid: "0000-0002-1825-0097" },
		{ name: "Kerem Oz", orcid: "0000-0001-5109-370X" },
	]);

	// SocArXiv search (also deduplicates redundant socarxiv: prefix)
	const socSearch = await searchSocArxiv({
		query: "socarxiv: urban housing year_from=2023",
		limit: 3,
	});
	assert.equal(socSearch.source, "socarxiv");
	assert.deepEqual(socSearch.providers, ["socarxiv"]);
	assert.equal(seenUrls[1]?.searchParams.get("filter[provider]"), "socarxiv");
	assert.equal(seenUrls[1]?.searchParams.get("filter[title,description]"), "urban housing");

	// PsyArXiv DOI lookup resolves included contributor + user ORCID
	const psyDoi = await searchPsyArxiv({ query: "10.31234/osf.io/psy42" });
	assert.equal(psyDoi.source, "psyarxiv");
	assert.equal(psyDoi.mode, "doi");
	assert.equal(seenUrls[2]?.pathname, "/v2/preprints/psy42/");
	const doiRow = (psyDoi.results as Array<Record<string, unknown>>)[0]!;
	assert.deepEqual(doiRow.authors, ["Selin Ak"]);
	assert.deepEqual(doiRow.authorProfiles, [{ name: "Selin Ak", orcid: "0000-0002-9079-593X" }]);

	// SocArXiv DOI lookup preserves source: "socarxiv"
	const socDoi = await searchSocArxiv({ query: "10.31235/osf.io/soc99" });
	assert.equal(socDoi.source, "socarxiv");
	assert.equal(socDoi.mode, "doi");
	assert.equal(seenUrls[3]?.pathname, "/v2/preprints/soc99/");

	// Direct searchOsf still returns source: "osf"
	const osfDirect = await searchOsf({ query: "open science" });
	assert.equal(osfDirect.source, "osf");
});
