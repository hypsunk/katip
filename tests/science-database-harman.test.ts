import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	HARMAN_MIN_GAP_MS,
	isHarmanScienceDatabaseSource,
	searchHarman,
} from "../extensions/research-tools/databases/science-database-harman.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function harmanHit(overrides: Record<string, unknown> = {}, id = "harman-1") {
	return {
		_id: id,
		_score: 12.5,
		_source: {
			repo: { id: "repo-itu", name: "İstanbul Teknik Üniversitesi Açık Arşivi" },
			metadata: {
				primary_title: "Türkçe Doğal Dil İşleme ve Büyük Dil Modelleri",
				title: ["Türkçe Doğal Dil İşleme ve Büyük Dil Modelleri"],
				creator: ["Ayşe Yılmaz", "Mehmet Özdemir"],
				primary_description: "<p>Bu çalışmada Türkçe metinler için dönüştürücü tabanlı modeller değerlendirilmiştir (<i>p</i> &lt; 0.05) &#8212; geniş kapsamlı deneysel bulgular sunulmaktadır.</p>",
				publication_date: "2024-06-15",
				publication_year: 2024,
				publisher: ["İTÜ Fen Bilimleri Enstitüsü"],
				identifier: [
					"https://polen.itu.edu.tr/oai",
					"https://hdl.handle.net/11527/24001",
					"https://polen.itu.edu.tr/bitstreams/abc/thesis.pdf",
					"https://doi.org/10.5555/harman.2024.01",
				],
				language: ["tur"],
				originalType: ["Yüksek Lisans Tezi"],
				rights: ["info:eu-repo/semantics/openAccess"],
				format: ["application/pdf"],
				subject: ["Yapay Zeka", "Doğal Dil İşleme"],
				...overrides,
			},
		},
	};
}

test("harman: source guard and empty query validation reject without network call", async () => {
	assert.equal(isHarmanScienceDatabaseSource("harman"), true);
	assert.equal(isHarmanScienceDatabaseSource("trdizin"), false);
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({});
	}) as typeof fetch;

	await assert.rejects(() => searchHarman({ query: "   " }), /boş olmayan/);
	await assert.rejects(() => searchHarman({ query: "year_from=2022 open_access_only=true" }), /konu, başlık/);
	assert.equal(calls, 0);
});

test("harman: UTF-8 Turkish search normalizes identifiers, DOI, OA status, HTML, and abstractChars", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse({
			hits: {
				total: { value: 42 },
				hits: [
					harmanHit(),
					harmanHit({
						primary_title: "Kapalı Erişimli Kurumsal Rapor",
						creator: [],
						contributorAll: ["Canan Demir"],
						publication_date: "2021-01-10",
						publication_year: 2021,
						identifier: ["https://acikarsiv.example.edu.tr/oai/", "https://acikarsiv.example.edu.tr/items/99"],
						rights: ["closedAccess"],
						format: ["text/html"],
						language: ["eng"],
					}, "harman-2"),
				],
			},
		});
	}) as typeof fetch;

	const result = await searchHarman({ query: "Türkçe öğretimi şğüöçıİ", limit: 25, abstractChars: 65 });
	assert.equal(seenUrls[0]!.origin + seenUrls[0]!.pathname, "https://search.harman.ulakbim.gov.tr/api/defaultSearch/publication/");
	assert.equal(seenUrls[0]!.searchParams.get("q"), "Türkçe öğretimi şğüöçıİ");
	assert.equal(seenUrls[0]!.searchParams.get("order"), "relevance-DESC");
	assert.equal(seenUrls[0]!.searchParams.get("limit"), "25");

	assert.equal(result.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(result.source, "harman");
	assert.equal(result.mode, "search");
	assert.equal(result.totalCount, 42);
	assert.equal(result.returned, 2);

	const rows = result.results as Array<Record<string, unknown>>;
	const first = rows[0]!;
	assert.equal(first.harmanId, "harman-1");
	assert.deepEqual(first.authors, ["Ayşe Yılmaz", "Mehmet Özdemir"]);
	assert.equal(first.year, 2024);
	assert.equal(first.doi, "10.5555/harman.2024.01");
	assert.equal(first.doiUrl, "https://doi.org/10.5555/harman.2024.01");
	assert.equal(first.url, "https://hdl.handle.net/11527/24001");
	assert.equal(first.pdfUrl, "https://polen.itu.edu.tr/bitstreams/abc/thesis.pdf");
	assert.deepEqual(first.pdfUrls, ["https://polen.itu.edu.tr/bitstreams/abc/thesis.pdf"]);
	assert.equal(first.isOpenAccess, true);
	assert.equal(first.oaStatus, "open");
	assert.equal(first.language, "Türkçe");
	assert.equal(first.venue, "İstanbul Teknik Üniversitesi Açık Arşivi");
	assert.match(String(first.abstract), /…$/);
	assert.ok(String(first.abstract).length <= 66);
	assert.doesNotMatch(String(first.abstract), /<\/?(p|i)>/);

	const second = rows[1]!;
	assert.deepEqual(second.authors, ["Canan Demir"]);
	assert.equal(second.url, "https://acikarsiv.example.edu.tr/items/99");
	assert.equal(second.pdfUrl, undefined);
	assert.equal(second.isOpenAccess, false);
	assert.equal(second.oaStatus, "closed");
	assert.equal(second.language, "İngilizce");
});

test("harman: pub_date sort, anomalous year guarding, and query flags work without changing upstream order param", async () => {
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(new URL(String(input)));
		return jsonResponse({
			hits: {
				total: { value: 3 },
				hits: [
					harmanHit({ primary_title: "Eski Makale", publication_year: 2019, publication_date: "2019-03-01", rights: ["openAccess"] }, "h-old"),
					harmanHit({ primary_title: "Bozuk Yıl", publication_year: 2099, publication_date: "2099-01-01", rights: ["closedAccess"] }, "h-bad"),
					harmanHit({ primary_title: "Yeni Makale", publication_year: 2025, publication_date: "2025-02-01", rights: ["openAccess"] }, "h-new"),
				],
			},
		});
	}) as typeof fetch;

	const sorted = await searchHarman({ query: "yapay zeka", sort: "pub_date", limit: 10 });
	assert.equal(seenUrls[0]!.searchParams.get("order"), "relevance-DESC");
	const sortedRows = sorted.results as Array<Record<string, unknown>>;
	assert.deepEqual(sortedRows.map((r) => r.harmanId), ["h-new", "h-old", "h-bad"]);
	assert.equal(sortedRows[2]!.year, undefined);

	const filtered = await searchHarman({ query: "yapay zeka year_from=2022 open_access_only=true", limit: 10 });
	assert.equal(seenUrls[1]!.searchParams.get("q"), "yapay zeka");
	assert.equal(filtered.returned, 1);
	assert.equal((filtered.results as Array<Record<string, unknown>>)[0]!.harmanId, "h-new");
});

test("harman: gracefully degrades to blocked envelope on HTTP error, 429, HTML-200, malformed JSON, timeout, and network failure", async () => {
	const failureCases: Array<() => Promise<Response>> = [
		async () => new Response("Service Unavailable", { status: 503, statusText: "Service Unavailable" }),
		async () => new Response("Too Many Requests", { status: 429, statusText: "Too Many Requests" }),
		async () => new Response("<!doctype html><html><body>Harman SPA</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
		async () => new Response('{"hits":', { status: 200, headers: { "content-type": "application/json" } }),
		async () => {
			const abortErr = new Error("The operation was aborted");
			abortErr.name = "AbortError";
			throw abortErr;
		},
		async () => {
			throw new TypeError("fetch failed");
		},
	];

	for (const handler of failureCases) {
		globalThis.fetch = handler as typeof fetch;
		const res = await searchHarman({ query: "iklim değişikliği" });
		assert.equal(res.schema, "katip.scienceDatabaseSearch.v1");
		assert.equal(res.source, "harman");
		assert.equal(res.status, "blocked");
		assert.equal(res.blocked, true);
		assert.equal(res.totalCount, 0);
		assert.equal(res.returned, 0);
		assert.deepEqual(res.results, []);
		assert.ok(typeof res.blockedReason === "string" && res.blockedReason.length > 0);
		assert.doesNotMatch(String(res.blockedReason), /Harman SPA/);
	}
});

test("harman: empty hits returns not_found and active pacer spaces consecutive requests", async (t) => {
	globalThis.fetch = (async () => jsonResponse({ hits: { total: { value: 0 }, hits: [] } })) as typeof fetch;
	const empty = await searchHarman({ query: "hiçbir sonuç yok" });
	assert.equal(empty.returned, 0);
	assert.deepEqual(empty.not_found, ["hiçbir sonuç yok"]);

	delete process.env.KATIP_NO_REQUEST_PACING;
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({ hits: { total: { value: 0 }, hits: [] } });
	}) as typeof fetch;
	try {
		const pending = Promise.all([
			searchHarman({ query: "sorgu 1" }),
			searchHarman({ query: "sorgu 2" }),
		]);
		for (let i = 0; i < 10 && calls < 2; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(HARMAN_MIN_GAP_MS);
		}
		await pending;
		assert.equal(calls, 2);
	} finally {
		t.mock.timers.reset();
		if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
		else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	}
});

test("harman: client-filtered search preserves hasMore when more filtered hits exist", async () => {
	globalThis.fetch = (async () => jsonResponse({
		hits: {
			total: { value: 120 },
			hits: [1, 2, 3].map((i) => harmanHit({ primary_title: `Yapay Zeka ${i}`, title: [`Yapay Zeka ${i}`] }, `h-${i}`)),
		},
	})) as typeof fetch;
	const res = await searchHarman({ query: "yapay zeka year_from=2020 year_to=2026", limit: 2 });
	assert.equal(res.returned, 2);
	assert.equal(res.hasMore, true);
	assert.equal(res.totalCount, 120);
});
