import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";
import { EUROPE_PMC_REST_BASE, setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";

// Mocked fetch handlers make the service quota waits meaningless.
process.env.KATIP_NO_REQUEST_PACING = "1";

type Tool = {
	execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

type TopicDetails = {
	cursor?: number;
	hasMore?: boolean;
	provenance: { docs?: unknown; endpoints?: string[]; note?: string; resolvedVia?: string };
	query: string;
	results: Array<{ abstract?: string; authors?: string; date?: string; doi?: string; id?: string; server?: string; title?: string; url?: string }>;
	returned: number;
	searchMode: string;
	totalCount?: number;
};

const TOPIC_DATE_PAIR = "Ön baskı konu aramasında başlangıç ve bitiş tarihlerini YYYY-MM-DD biçiminde birlikte verin.";
const TOPIC_DATE_ORDER = "Ön baskı başlangıç tarihi bitiş tarihinden sonra olamaz.";
const TOPIC_ENVELOPE = "Europe PMC ön baskı arama yanıtı beklenen biçimde değil.";
const TOPIC_INDEX_NOTE = "Konu araması Europe PMC ön baskı indeksinde yürütüldü; indeks kapsamı ve güncelleme gecikmesi geçerlidir, tüm platform arşivinin eksiksiz dökümü değildir.";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
});

function registerTools(): Map<string, Tool> {
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	return tools;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function fixtureDoi(index: number): string {
	return `10.1101/fixture.${String(index + 1).padStart(3, "0")}`;
}

function epmcRow(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: `PPR${100000 + index}`,
		source: "PPR",
		doi: fixtureDoi(index),
		title: `Fixture preprint ${index + 1}`,
		authorString: "Fixture A, Fixture B",
		firstPublicationDate: "2018-03-01",
		abstractText: "Fixture abstract about the queried topic.",
		bookOrReportDetails: { publisher: "bioRxiv" },
		...overrides,
	};
}

function recentRange(days: number): { from: string; to: string } {
	const end = new Date();
	const start = new Date(end);
	start.setUTCDate(end.getUTCDate() - days);
	return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

// Mock Europe PMC search handler: serves the fixture rows the requested
// pageSize asks for and records every effective index query.
function epmcFetch(options: { hitCount?: number; rows: Array<Record<string, unknown>>; urls: URL[] }): typeof globalThis.fetch {
	return async (input) => {
		const url = new URL(String(input));
		options.urls.push(url);
		const pageSize = Number(url.searchParams.get("pageSize") ?? "0");
		return jsonResponse({
			hitCount: options.hitCount ?? options.rows.length,
			resultList: { result: options.rows.slice(0, pageSize) },
		});
	};
}

function epmcQuery(url: URL): string {
	return url.searchParams.get("query") ?? "";
}

test("science database tool exposes bioRxiv and medRxiv parity modes", async () => {
	const requests: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input);
		requests.push(url);
		if (url.includes("api.biorxiv.org/details/biorxiv/2025-03-21/2025-03-28/0/json")) {
			assert.match(url, /category=cell_biology/);
			return jsonResponse({
				messages: [{ status: "ok", total: "1", cursor: 0 }],
				collection: [{
					doi: "10.1101/2025.03.22.123456",
					title: "Cell biology category preprint",
					authors: "Hopper G",
					date: "2025-03-22",
					version: "1",
					category: "cell biology",
					abstract: "A cell biology interval result.",
					server: "biorxiv",
					funding: [{ name: "Example Funder", id: "00k4n6c32", "id-type": "ROR" }],
				}],
			});
		}
		if (url.includes("api.biorxiv.org/pubs/medrxiv/2020-03-01/2020-03-30/0/json")) {
			return jsonResponse({
				messages: [{ status: "ok", total: "1", cursor: 0 }],
				collection: [{
					biorxiv_doi: "10.1101/2020.03.01.123456",
					published_doi: "10.1001/jama.2020.123",
					published_journal: "JAMA",
					preprint_platform: "medRxiv",
					preprint_title: "Clinical preprint now published",
					preprint_authors: "Johnson K",
					preprint_category: "infectious diseases",
					preprint_date: "2020-03-02",
					published_date: "2020-04-01",
					preprint_abstract: "Publication-link metadata.",
				}],
			});
		}
		if (url.includes("api.biorxiv.org/funder/biorxiv/2025-04-10/2025-07-10/00k4n6c32/0/json")) {
			return jsonResponse({
				messages: [{ status: "ok", total: "1", cursor: 0 }],
				collection: [{
					doi: "10.1101/2025.05.01.000001",
					title: "European Commission funded biology",
					authors: "Curie M",
					date: "2025-05-01",
					version: "1",
					category: "genomics",
					abstract: "Funder metadata result.",
					server: "biorxiv",
					funder: [{ name: "European Commission", id: "00k4n6c32", "id-type": "ROR" }],
				}],
			});
		}
		if (url.includes("api.biorxiv.org/sum/y/json")) {
			return jsonResponse({
				messages: [{ status: "ok" }],
				summary: [
					{ year: "2024", new_papers: "100", new_papers_cumulative: "100" },
					{ year: "2025", new_papers: "150", new_papers_cumulative: "250" },
					{ year: "2026", new_papers: "175", new_papers_cumulative: "425" },
				],
			});
		}
		if (url.includes("api.biorxiv.org/usage/m/medrxiv/json")) {
			return jsonResponse({
				messages: [{ status: "ok" }],
				usage: [
					{ month: "2025-04", abstract_views: "10", pdf_downloads: "4" },
					{ month: "2025-05", abstract_views: "20", pdf_downloads: "8" },
					{ month: "2025-06", abstract_views: "30", pdf_downloads: "12" },
				],
			});
		}
		throw new Error(`unexpected URL ${url}`);
	};

	const tools = registerTools();
	const categories = await tools.get("katip_science_database_search")?.execute("call-categories", {
		source: "biorxiv",
		query: "categories",
	});
	const dateWindow = await tools.get("katip_science_database_search")?.execute("call-date-window", {
		source: "biorxiv",
		query: "cell date_from=2025-03-21 date_to=2025-03-28 category=\"cell biology\"",
		limit: 1,
	});
	const published = await tools.get("katip_science_database_search")?.execute("call-published", {
		source: "medrxiv",
		query: "published 2020-03-01..2020-03-30",
		limit: 1,
	});
	const funder = await tools.get("katip_science_database_search")?.execute("call-funder", {
		source: "biorxiv",
		query: "funder:00k4n6c32 2025-04-10..2025-07-10",
		limit: 1,
	});
	const contentStats = await tools.get("katip_science_database_search")?.execute("call-content-stats", {
		source: "biorxiv",
		query: "content-stats interval=yearly through=2025",
	});
	const usageStats = await tools.get("katip_science_database_search")?.execute("call-usage-stats", {
		source: "medrxiv",
		query: "usage-stats interval=monthly through=2025-05",
	});

	const categoriesDetails = categories?.details as { results: string[]; searchMode: string };
	const dateDetails = dateWindow?.details as {
		provenance: { endpoints: string[]; note?: string };
		results: Array<{ category?: string; funding?: unknown[] }>;
		searchMode: string;
		totalCount?: number;
	};
	const publishedDetails = published?.details as { results: Array<{ preprintDoi?: string; publishedDoi?: string }>; searchMode: string };
	const funderDetails = funder?.details as { results: Array<{ doi?: string }>; rorId: string; searchMode: string };
	const contentStatsDetails = contentStats?.details as { results: Array<{ year?: string }>; searchMode: string };
	const usageStatsDetails = usageStats?.details as { results: Array<{ month?: string }>; searchMode: string };

	assert.equal(categoriesDetails.searchMode, "categories");
	assert.equal(categoriesDetails.results.includes("cell biology"), true);
	// `category=` is a native special mode: the page is locally filtered, so the
	// native total must not be reported as a query match count.
	assert.equal(dateDetails.searchMode, "native-window-filter");
	assert.equal(dateDetails.totalCount, undefined);
	assert.equal(dateDetails.results[0]?.category, "cell biology");
	assert.equal(dateDetails.results[0]?.funding?.length, 1);
	assert.match(dateDetails.provenance.endpoints[0] ?? "", /category=cell_biology/);
	assert.match(dateDetails.provenance.note ?? "", /2025-03-21 – 2025-03-28/);
	assert.match(dateDetails.provenance.note ?? "", /Yalnızca dönen native sayfa yerelde süzüldü/);
	assert.equal(publishedDetails.searchMode, "published-preprints");
	assert.equal(publishedDetails.results[0]?.preprintDoi, "10.1101/2020.03.01.123456");
	assert.equal(publishedDetails.results[0]?.publishedDoi, "10.1001/jama.2020.123");
	assert.equal(funderDetails.searchMode, "funder-ror");
	assert.equal(funderDetails.rorId, "00k4n6c32");
	assert.equal(funderDetails.results[0]?.doi, "10.1101/2025.05.01.000001");
	assert.equal(contentStatsDetails.searchMode, "content-statistics");
	assert.deepEqual(contentStatsDetails.results.map((row) => row.year), ["2024", "2025"]);
	assert.equal(usageStatsDetails.searchMode, "usage-statistics");
	assert.deepEqual(usageStatsDetails.results.map((row) => row.month), ["2025-04", "2025-05"]);
	assert.equal(requests.some((url) => url.includes("/usage/m/medrxiv/json")), true);
});

test("preprint topic search runs on the Europe PMC index without a date bound on both platforms", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const urls: URL[] = [];
	const rows = [
		epmcRow(0, { firstPublicationDate: "2018-06-14", title: "CRISPR screen in primary T cells" }),
		epmcRow(1, { firstPublicationDate: "2020-02-02", title: "CRISPR base editing in organoids" }),
	];
	globalThis.fetch = epmcFetch({ rows, urls });

	const tools = registerTools();
	const biorxiv = await tools.get("katip_science_database_search")?.execute("call-topic-biorxiv", {
		source: "biorxiv",
		query: "CRISPR",
		limit: 5,
	});
	const biorxivDetails = biorxiv?.details as TopicDetails;

	assert.equal(urls[0]?.origin + urls[0]?.pathname, `${EUROPE_PMC_REST_BASE}/search`);
	assert.equal(urls[0]?.searchParams.get("resultType"), "core");
	assert.equal(urls[0]?.searchParams.get("cursorMark"), "*");
	assert.equal(urls[0]?.searchParams.get("format"), "json");
	const indexQuery = epmcQuery(urls[0]!);
	assert.match(indexQuery, /SRC:PPR/);
	assert.match(indexQuery, /PUBLISHER:bioRxiv/);
	assert.match(indexQuery, /\(CRISPR\)/);
	assert.equal(indexQuery.includes("FIRST_PDATE"), false);

	assert.equal(biorxivDetails.searchMode, "europepmc-topic");
	assert.equal(biorxivDetails.cursor, 0);
	assert.equal(biorxivDetails.totalCount, 2);
	assert.equal(biorxivDetails.returned, 2);
	assert.equal(biorxivDetails.hasMore, false);
	assert.deepEqual(biorxivDetails.results.map((row) => row.date), ["2018-06-14", "2020-02-02"]);
	assert.equal(biorxivDetails.results[0]?.server, "biorxiv");
	assert.equal(biorxivDetails.results[0]?.url, "https://www.biorxiv.org/content/10.1101/fixture.001");
	assert.equal(biorxivDetails.results[0]?.authors, "Fixture A, Fixture B");
	assert.equal(biorxivDetails.provenance.resolvedVia, "europepmc");
	assert.equal(biorxivDetails.provenance.endpoints?.[0], urls[0]?.toString());
	assert.match(biorxivDetails.provenance.note ?? "", new RegExp(TOPIC_INDEX_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.match(biorxivDetails.provenance.note ?? "", /Tarih sınırı uygulanmadı\./);

	const medrxivUrls: URL[] = [];
	globalThis.fetch = epmcFetch({
		rows: [epmcRow(0, { bookOrReportDetails: { publisher: "medRxiv" }, firstPublicationDate: "2020-09-10" })],
		urls: medrxivUrls,
	});
	const medrxiv = await tools.get("katip_science_database_search")?.execute("call-topic-medrxiv", {
		source: "medrxiv",
		query: "finasteride",
		limit: 5,
	});
	const medrxivDetails = medrxiv?.details as TopicDetails;
	assert.match(epmcQuery(medrxivUrls[0]!), /PUBLISHER:medRxiv/);
	assert.equal(epmcQuery(medrxivUrls[0]!).includes("FIRST_PDATE"), false);
	assert.equal(medrxivDetails.searchMode, "europepmc-topic");
	assert.equal(medrxivDetails.results[0]?.server, "medrxiv");
	assert.equal(medrxivDetails.results[0]?.url, "https://www.medrxiv.org/content/10.1101/fixture.001");
});

test("preprint topic search keeps multi-word hits whose words are not adjacent", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const urls: URL[] = [];
	globalThis.fetch = epmcFetch({
		rows: [epmcRow(0, { title: "Genome-wide survey of programmable nuclease off-targets" })],
		urls,
	});

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")?.execute("call-topic-multiword", {
		source: "biorxiv",
		query: "genome nuclease",
		limit: 5,
	});
	const details = result?.details as TopicDetails;

	assert.match(epmcQuery(urls[0]!), /\(genome nuclease\)/);
	assert.equal(details.searchMode, "europepmc-topic");
	assert.equal(details.results.length, 1);
	assert.match(details.results[0]?.title ?? "", /programmable nuclease/);
});

test("preprint topic search strips JATS markup from titles and abstracts", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const urls: URL[] = [];
	globalThis.fetch = epmcFetch({
		rows: [epmcRow(0, {
			title: "Ribozyme-mediated editing in <i>Plasmodium yoelii</i>",
			abstractText: "<h4>Objective</h4> To test <b>base editing</b> &amp; repair in vivo.",
		})],
		urls,
	});

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")?.execute("call-topic-jats", {
		source: "biorxiv",
		query: "CRISPR",
		limit: 1,
	});
	const details = result?.details as TopicDetails;

	assert.equal(details.results[0]?.title, "Ribozyme-mediated editing in Plasmodium yoelii");
	assert.equal(details.results[0]?.abstract, "Objective To test base editing & repair in vivo.");
});

test("preprint topic search maps explicit dates and recent_days to FIRST_PDATE", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const urls: URL[] = [];
	globalThis.fetch = epmcFetch({ rows: [epmcRow(0)], urls });

	const tools = registerTools();
	await tools.get("katip_science_database_search")?.execute("call-topic-explicit", {
		source: "biorxiv",
		query: "CRISPR date_from=2015-01-01 date_to=2018-12-31",
		limit: 3,
	});
	const explicitQuery = epmcQuery(urls[0]!);
	assert.match(explicitQuery, /FIRST_PDATE:\[2015-01-01 TO 2018-12-31\]/);
	assert.match(explicitQuery, /\(CRISPR\)/);

	const bareUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ rows: [epmcRow(0)], urls: bareUrls });
	await tools.get("katip_science_database_search")?.execute("call-topic-bare", {
		source: "biorxiv",
		query: "CRISPR 2015-01-01..2018-12-31",
		limit: 3,
	});
	assert.match(epmcQuery(bareUrls[0]!), /FIRST_PDATE:\[2015-01-01 TO 2018-12-31\]/);

	const recentUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ rows: [epmcRow(0)], urls: recentUrls });
	const range = recentRange(30);
	await tools.get("katip_science_database_search")?.execute("call-topic-recent", {
		source: "biorxiv",
		query: "CRISPR recent_days=30",
		limit: 3,
	});
	const recentQuery = epmcQuery(recentUrls[0]!);
	assert.match(recentQuery, new RegExp(`FIRST_PDATE:\\[${range.from} TO ${range.to}\\]`));

	// An explicit pair wins over recent_days; the recent window is not appended.
	const bothUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ rows: [epmcRow(0)], urls: bothUrls });
	await tools.get("katip_science_database_search")?.execute("call-topic-both", {
		source: "biorxiv",
		query: "CRISPR date_from=2015-01-01 date_to=2018-12-31 recent_days=30",
		limit: 3,
	});
	assert.equal((epmcQuery(bothUrls[0]!).match(/FIRST_PDATE/g) ?? []).length, 1);
	assert.match(epmcQuery(bothUrls[0]!), /FIRST_PDATE:\[2015-01-01 TO 2018-12-31\]/);
});

test("preprint topic search rejects incomplete or malformed dates before any fetch", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	let fetches = 0;
	globalThis.fetch = async () => {
		fetches += 1;
		return jsonResponse({ hitCount: 0, resultList: { result: [] } });
	};

	const tools = registerTools();
	const tool = tools.get("katip_science_database_search");
	const rejectsWith = async (query: string, message: string) => {
		await assert.rejects(
			tool!.execute(`call-${query}`, { source: "biorxiv", query, limit: 3 }),
			(error: Error) => error.message === message,
		);
	};

	await rejectsWith("CRISPR date_from=2018-01-01", TOPIC_DATE_PAIR);
	await rejectsWith("CRISPR date_to=2018-12-31", TOPIC_DATE_PAIR);
	await rejectsWith("CRISPR date_from=bad date_to=2018-12-31", TOPIC_DATE_PAIR);
	await rejectsWith("CRISPR 2018-01-01..bad", TOPIC_DATE_PAIR);
	await rejectsWith("CRISPR date_from=2019-01-01 date_to=2018-01-01", TOPIC_DATE_ORDER);
	assert.equal(fetches, 0);
});

test("preprint topic search propagates transport failures and rejects malformed envelopes", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	let fetches = 0;
	globalThis.fetch = async () => {
		fetches += 1;
		return jsonResponse({ error: "unavailable" }, 503);
	};

	const tools = registerTools();
	await assert.rejects(
		tools.get("katip_science_database_search")!.execute("call-topic-503", { source: "biorxiv", query: "CRISPR", limit: 3 }),
		(error: Error) => /503/.test(error.message),
	);
	assert.equal(fetches, 2);

	globalThis.fetch = async () => jsonResponse({ hitCount: 0, resultList: { result: [] } });
	const empty = await tools.get("katip_science_database_search")!.execute("call-topic-empty", { source: "biorxiv", query: "CRISPR", limit: 3 });
	const emptyDetails = empty.details as TopicDetails;
	assert.equal(emptyDetails.searchMode, "europepmc-topic");
	assert.equal(emptyDetails.totalCount, 0);
	assert.equal(emptyDetails.returned, 0);
	assert.deepEqual(emptyDetails.results, []);
	assert.equal(emptyDetails.hasMore, false);

	globalThis.fetch = async () => jsonResponse({ resultList: { result: [] } });
	await assert.rejects(
		tools.get("katip_science_database_search")!.execute("call-topic-no-hitcount", { source: "biorxiv", query: "CRISPR", limit: 3 }),
		(error: Error) => error.message === TOPIC_ENVELOPE,
	);

	globalThis.fetch = async () => jsonResponse({ hitCount: 1, resultList: { result: [{ id: "PPR1", source: "PPR" }] } });
	await assert.rejects(
		tools.get("katip_science_database_search")!.execute("call-topic-wrong-platform", { source: "biorxiv", query: "CRISPR", limit: 3 }),
		(error: Error) => error.message === TOPIC_ENVELOPE,
	);

	globalThis.fetch = async () => jsonResponse({
		hitCount: 1,
		resultList: { result: [epmcRow(0, { bookOrReportDetails: { publisher: "medRxiv" } })] },
	});
	await assert.rejects(
		tools.get("katip_science_database_search")!.execute("call-topic-mismatch", { source: "biorxiv", query: "CRISPR", limit: 3 }),
		(error: Error) => error.message === TOPIC_ENVELOPE,
	);
});

test("preprint topic search pages through the index without double slicing", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const tools = registerTools();

	const wideUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ rows: Array.from({ length: 45 }, (_value, index) => epmcRow(index)), urls: wideUrls });
	const wide = await tools.get("katip_science_database_search")!.execute("call-topic-45", {
		source: "biorxiv",
		query: "CRISPR",
		limit: 45,
	});
	const wideDetails = wide.details as TopicDetails;
	assert.equal(wideUrls[0]?.searchParams.get("pageSize"), "45");
	assert.equal(wideDetails.returned, 45);
	assert.equal(wideDetails.results[0]?.doi, fixtureDoi(0));
	assert.equal(wideDetails.results[44]?.doi, fixtureDoi(44));

	const offsetUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ hitCount: 40, rows: Array.from({ length: 30 }, (_value, index) => epmcRow(index)), urls: offsetUrls });
	const offsetPage = await tools.get("katip_science_database_search")!.execute("call-topic-offset", {
		source: "biorxiv",
		query: "CRISPR",
		limit: 10,
		offset: 20,
	});
	const offsetDetails = offsetPage.details as TopicDetails;
	assert.equal(offsetUrls[0]?.searchParams.get("pageSize"), "30");
	assert.equal(offsetDetails.returned, 10);
	assert.deepEqual(offsetDetails.results.map((row) => row.doi), Array.from({ length: 10 }, (_value, index) => fixtureDoi(index + 20)));
	assert.equal(offsetDetails.hasMore, true);

	const cursorUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ hitCount: 10, rows: Array.from({ length: 10 }, (_value, index) => epmcRow(index)), urls: cursorUrls });
	const cursorPage = await tools.get("katip_science_database_search")!.execute("call-topic-cursor", {
		source: "biorxiv",
		query: "CRISPR cursor=5",
		limit: 3,
	});
	const cursorDetails = cursorPage.details as TopicDetails;
	assert.equal(cursorUrls[0]?.searchParams.get("pageSize"), "8");
	assert.deepEqual(cursorDetails.results.map((row) => row.doi), [fixtureDoi(5), fixtureDoi(6), fixtureDoi(7)]);
	assert.equal(cursorDetails.cursor, 5);
	assert.equal(cursorDetails.hasMore, true);

	let cappedFetches = 0;
	globalThis.fetch = async () => {
		cappedFetches += 1;
		return jsonResponse({ hitCount: 0, resultList: { result: [] } });
	};
	await assert.rejects(
		tools.get("katip_science_database_search")!.execute("call-topic-capped", { source: "biorxiv", query: "CRISPR cursor=1000", limit: 5 }),
		(error: Error) => error.message === "Europe PMC ön baskı aramasında cursor + limit 1000 değerini aşamaz.",
	);
	assert.equal(cappedFetches, 0);
});

test("dispatcher end-of-page paging accounts for the topic cursor", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const tools = registerTools();
	const rows = Array.from({ length: 10 }, (_value, index) => epmcRow(index));

	const lastUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ hitCount: 10, rows, urls: lastUrls });
	const last = await tools.get("katip_science_database_search")!.execute("call-page-last", {
		source: "biorxiv",
		query: "CRISPR cursor=8",
		limit: 2,
	});
	const lastDetails = last.details as TopicDetails;
	assert.equal(lastUrls[0]?.searchParams.get("pageSize"), "10");
	assert.deepEqual(lastDetails.results.map((row) => row.doi), [fixtureDoi(8), fixtureDoi(9)]);
	assert.equal(lastDetails.hasMore, false);

	const middleUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ hitCount: 10, rows, urls: middleUrls });
	const middle = await tools.get("katip_science_database_search")!.execute("call-page-middle", {
		source: "biorxiv",
		query: "CRISPR cursor=5",
		limit: 2,
		offset: 2,
	});
	const middleDetails = middle.details as TopicDetails;
	assert.equal(middleUrls[0]?.searchParams.get("pageSize"), "9");
	assert.deepEqual(middleDetails.results.map((row) => row.doi), [fixtureDoi(7), fixtureDoi(8)]);
	assert.equal(middleDetails.hasMore, true);

	const tailUrls: URL[] = [];
	globalThis.fetch = epmcFetch({ hitCount: 10, rows, urls: tailUrls });
	const tail = await tools.get("katip_science_database_search")!.execute("call-page-tail", {
		source: "biorxiv",
		query: "CRISPR cursor=5",
		limit: 2,
		offset: 3,
	});
	const tailDetails = tail.details as TopicDetails;
	assert.equal(tailUrls[0]?.searchParams.get("pageSize"), "10");
	assert.deepEqual(tailDetails.results.map((row) => row.doi), [fixtureDoi(8), fixtureDoi(9)]);
	assert.equal(tailDetails.hasMore, false);
});

test("preprint DOI lookup stays on the native bioRxiv API", async () => {
	const requests: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input);
		requests.push(url);
		return jsonResponse({
			messages: [{ status: "ok", total: "1", cursor: 0 }],
			collection: [{
				doi: "10.1101/2019.12.10.000001",
				title: "Native DOI preprint",
				authors: "Hopper G",
				date: "2019-12-11",
				version: "2",
				category: "genomics",
				abstract: "Native DOI metadata.",
				server: "biorxiv",
			}],
		});
	};

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")!.execute("call-doi", {
		source: "biorxiv",
		query: "10.1101/2019.12.10.000001",
		limit: 1,
	});
	const details = result.details as TopicDetails;

	assert.equal(requests.length, 1);
	assert.match(requests[0] ?? "", /api\.biorxiv\.org\/details\/biorxiv\/10\.1101\/2019\.12\.10\.000001\/na\/json/);
	assert.equal(requests.some((url) => url.includes("europepmc")), false);
	assert.equal(details.searchMode, "doi");
	assert.equal((details.results[0] as { version?: string } | undefined)?.version, "2");
});

test("native unfiltered preprint listing keeps the API total", async () => {
	const requests: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input);
		requests.push(url);
		return jsonResponse({
			messages: [{ status: "ok", total: "42", cursor: 0 }],
			collection: [{
				doi: "10.1101/2025.01.01.000001",
				title: "Native window listing",
				authors: "Hopper G",
				date: "2025-01-02",
				version: "1",
				category: "genomics",
				abstract: "Native listing.",
				server: "biorxiv",
			}],
		});
	};

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")!.execute("call-native-listing", {
		source: "biorxiv",
		query: "recent_count=5",
		limit: 1,
	});
	const details = result.details as TopicDetails;

	assert.equal(requests.some((url) => url.includes("europepmc")), false);
	assert.equal(details.searchMode, "native-window");
	assert.equal(details.totalCount, 42);
	assert.match(details.provenance.note ?? "", /imleç 0/);
	assert.match(details.provenance.note ?? "", /native toplam 42/);
});

test("preprint topic search maps year_from/year_to to FIRST_PDATE and strips abstracts= without leaking", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const urls: URL[] = [];
	globalThis.fetch = epmcFetch({
		rows: [epmcRow(0, { title: "Omega-3 supplementation in cats" })],
		urls,
	});

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")!.execute("call-topic-year-flags", {
		source: "biorxiv",
		query: "omega-3 cats year_from=2000 year_to=2026 abstracts=true",
		limit: 5,
	});
	const details = result.details as TopicDetails;

	assert.equal(urls.length, 1);
	const query = epmcQuery(urls[0]!);
	assert.match(query, /\(omega-3 cats\)/);
	assert.match(query, /FIRST_PDATE:\[2000-01-01 TO 2026-12-31\]/);
	assert.equal(query.includes("year_from"), false);
	assert.equal(query.includes("abstracts="), false);
	assert.equal(details.results.length, 1);
});
