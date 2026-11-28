import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
	dergiParkOaiIdentifier,
	parseDergiParkArticle,
	parseDergiParkOaiResponse,
	parseOpenAlexWork,
	searchDergiPark,
} from "../extensions/research-tools/databases/science-database-dergipark.js";
import { mergeSourceResults } from "../extensions/research-tools/databases/science-database-merge.js";
import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";
import { normalizeDoi, normalizeTitle, recordFingerprint } from "../scripts/lib/research/identity.mjs";
import { searchTrDizin, TrDizinRequestError, trDizinDoi } from "../extensions/research-tools/databases/science-database-trdizin.js";
import { parseCards, parseDetail, parseTotal, rankYokTezCards, searchYokTez, splitYokTezKeywords } from "../extensions/research-tools/databases/science-database-yoktez.js";

type Tool = {
	execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

// Mocked fetch handlers make the service quota waits meaningless.
process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.KATIP_RETRACTION_WATCH;
});

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function htmlResponse(body: string): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

// ---- TR Dizin -------------------------------------------------------------

// Shape captured from search.trdizin.gov.tr on 2026-10-27.
function trDizinHit(overrides: Record<string, unknown> = {}) {
	return {
		_id: "1377886",
		_source: {
			id: 1377886,
			orderTitle: "MULTITARGET TRACKING WITH FEDERATED EXTENDED KALMAN FILTERS",
			publicationYear: 2025,
			doi: "10.17780/ksujes.1661941",
			journal: { eissn: "1309-1751", id: "1386", issn: "", name: "KSÜ Mühendislik Bilimleri Dergisi" },
			pdf: "c3aa59e9-aca5-4a49-91d2-1dc002db42cb",
			retreat: false,
			docType: "PAPER",
			accessType: "OPEN",
			language: "ENG",
			publicationType: "RESEARCH",
			startPage: "1703",
			endPage: "1711",
			orderCitationCount: 3,
			subjects: [{ fullName: "Fen > Mühendislik > Bilgisayar Bilimleri, Sibernitik", name: "Bilgisayar Bilimleri, Sibernitik" }],
			authors: [{ inPublicationName: "Nurbanu Güzey", institution: { fullTitle: ["SİVAS BİLİM VE TEKNOLOJİ ÜNİVERSİTESİ"] } }],
			abstracts: [{
				abstract: "This paper presents a federated signal processing framework for multi-target tracking.",
				keywords: "federated learning; target tracking",
				language: "ENG",
				title: "MULTITARGET TRACKING WITH FEDERATED EXTENDED KALMAN FILTERS",
			}, {
				abstract: "Bu çalışma dağıtık radar sistemlerinde çoklu hedef izlemeyi ele alır.",
				keywords: "federated learning",
				language: "TUR",
				title: "DAĞITIK KALMAN FİLTRELERİYLE ÇOKLU HEDEF İZLEME",
			}],
			...overrides,
		},
	};
}

test("trdizin: a topic search normalizes the Elasticsearch hit into a paper record", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		return jsonResponse({ hits: { total: { value: 658 }, hits: [trDizinHit()] } });
	}) as typeof fetch;

	const result = await searchTrDizin({ query: "federated learning", limit: 3 });
	const url = new URL(seen[0]!);
	assert.equal(url.searchParams.get("q"), "federated learning");
	assert.equal(url.searchParams.get("order"), "relevance-DESC");
	assert.equal(url.searchParams.get("limit"), "3");
	assert.equal(result.mode, "search");
	assert.equal(result.totalCount, 658);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.title, "MULTITARGET TRACKING WITH FEDERATED EXTENDED KALMAN FILTERS");
	// The Turkish abstract title is kept as a second field, not the main one.
	assert.equal(row.titleTr, "DAĞITIK KALMAN FİLTRELERİYLE ÇOKLU HEDEF İZLEME");
	assert.equal(row.doi, "10.17780/ksujes.1661941");
	assert.equal(row.year, 2025);
	assert.equal(row.pages, "1703-1711");
	assert.equal(row.language, "İngilizce");
	assert.equal(row.isOpenAccess, true);
	assert.deepEqual(row.authors, ["Nurbanu Güzey (SİVAS BİLİM VE TEKNOLOJİ ÜNİVERSİTESİ)"]);
	assert.deepEqual(row.keywords, ["federated learning", "target tracking"]);
	assert.equal(row.url, "https://search.trdizin.gov.tr/tr/yayin/detay/1377886");
});

test("trdizin: the readable title comes from the abstract, not the space-stripped sort key", async () => {
	globalThis.fetch = (async () => jsonResponse({
		hits: {
			total: { value: 1 },
			hits: [trDizinHit({
				orderTitle: "ANOVEL APPROACH TO FEDERATED LEARNING",
				language: "ENG",
				abstracts: [
					{ abstract: "…", language: "ENG", title: "A NOVEL APPROACH TO FEDERATED LEARNING" },
					{ abstract: "…", language: "TUR", title: "FEDERATED ÖĞRENMEYE YENİ BİR YAKLAŞIM" },
				],
			})],
		},
	})) as unknown as typeof fetch;

	const result = await searchTrDizin({ query: "federated", limit: 1 });
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.title, "A NOVEL APPROACH TO FEDERATED LEARNING");
	assert.equal(row.titleTr, "FEDERATED ÖĞRENMEYE YENİ BİR YAKLAŞIM");
});

test("trdizin: a record without abstract titles still falls back to the sort key", async () => {
	globalThis.fetch = (async () => jsonResponse({
		hits: { total: { value: 1 }, hits: [trDizinHit({ orderTitle: "YALNIZCA SIRALAMA ANAHTARI", abstracts: [] })] },
	})) as unknown as typeof fetch;
	const result = await searchTrDizin({ query: "x", limit: 1 });
	assert.equal((result.results as Array<Record<string, unknown>>)[0]!.title, "YALNIZCA SIRALAMA ANAHTARI");
});

test("trdizin: every hit keeps its abstract length cap instead of the map index", async () => {
	// Regression: `.map(normalizeTrDizinRecord)` passed the array index as the
	// abstract cap, so hit 0 got 1 character, hit 1 got 2, and so on.
	const long = "A".repeat(1200);
	globalThis.fetch = (async () => jsonResponse({
		hits: {
			total: { value: 3 },
			hits: [0, 1, 2].map(() => trDizinHit({
				abstracts: [{ abstract: long, language: "ENG", title: "A long abstract" }],
			})),
		},
	})) as unknown as typeof fetch;

	const result = await searchTrDizin({ query: "x", limit: 3 });
	const lengths = (result.results as Array<Record<string, unknown>>).map((row) => String(row.abstract ?? "").length);
	assert.equal(lengths.length, 3);
	for (const length of lengths) assert.ok(length > 600, `özet kırpılmış: ${length}`);
	// The search view is capped, so it does not paste a whole paper into the list.
	for (const length of lengths) assert.ok(length <= 701, `özet çok uzun: ${length}`);
});

test("trdizin: a DOI lookup returns the whole abstract rather than the list snippet", async () => {
	const long = "B".repeat(3000);
	globalThis.fetch = (async () => jsonResponse(trDizinHit({ abstracts: [{ abstract: long, language: "ENG", title: "T" }] })._source)) as unknown as typeof fetch;
	const result = await searchTrDizin({ query: "10.17780/ksujes.1661941" });
	assert.equal(String((result.results as Array<Record<string, unknown>>)[0]!.abstract).length, 3000);
});

test("trdizin: year and open-access flags become expanded range facets instead of search text", async () => {
	let requested: URL | undefined;
	globalThis.fetch = (async (input: string | URL) => {
		requested = new URL(String(input));
		return jsonResponse({ hits: { total: { value: 0 }, hits: [] } });
	}) as typeof fetch;

	await searchTrDizin({ query: "makine öğrenmesi year_from=2020 year_to=2024 open_access_only=true", limit: 2 });
	assert.equal(requested!.searchParams.get("q"), "makine öğrenmesi");
	assert.deepEqual(requested!.searchParams.getAll("facet-publication_year"), ["2020", "2021", "2022", "2023", "2024"]);
	assert.equal(requested!.searchParams.get("facet-accessType"), "OPEN");
});

test("trdizin: reversed year range (year_from > year_to) returns empty without network call", async () => {
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return jsonResponse({});
	}) as typeof fetch;

	const result = await searchTrDizin({ query: "kedi tüyü year_from=2025 year_to=2020", limit: 2 });
	assert.equal(calls, 0);
	assert.equal(result.totalCount, 0);
	assert.equal(result.returned, 0);
	assert.deepEqual(result.results, []);
});

test("trdizin: a bare DOI takes the exact-record route", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		const source = trDizinHit()._source;
		return jsonResponse(source);
	}) as typeof fetch;

	assert.equal(trDizinDoi("10.17780/ksujes.1661941"), "10.17780/ksujes.1661941");
	assert.equal(trDizinDoi("https://doi.org/10.17780/ksujes.1661941"), "10.17780/ksujes.1661941");
	assert.equal(trDizinDoi("federated learning"), undefined);

	const result = await searchTrDizin({ query: "doi:10.17780/ksujes.1661941" });
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 1);
	assert.match(seen[0]!, /\/api\/public\/yayin\/doi\/\?doi=10\.17780%2Fksujes\.1661941/);
});

test("trdizin: a retracted record is flagged by the index itself", async () => {
	globalThis.fetch = (async () => jsonResponse({ hits: { total: { value: 1 }, hits: [trDizinHit({ retreat: true })] } })) as unknown as typeof fetch;
	const result = await searchTrDizin({ query: "retracted", limit: 1 });
	assert.equal((result.results as Array<Record<string, unknown>>)[0]!.isRetracted, true);
});

// The DOI endpoint answers 204 with no body for a DOI it does not index; that is a
// record absence, not a broken response. The topic endpoint has no such contract.
function noContentResponse(): Response {
	return new Response(null, { status: 204 });
}

test("trdizin: a 204 DOI lookup is an empty result with the existing note, not a JSON parse crash", async () => {
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return noContentResponse();
	}) as unknown as typeof fetch;

	const result = await searchTrDizin({ query: "trdizin_doi:10.3390/ijerph19052880", limit: 3 });
	assert.equal(calls, 1);
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 0);
	assert.equal(result.totalCount, 0);
	assert.deepEqual(result.results, []);
	assert.deepEqual(result.not_found, ["10.3390/ijerph19052880"]);
	assert.match(String(result.note), /TR Dizin'de kayıtlı değil/);
});

test("trdizin: a 204 on a topic search is a broken service answer, never an empty result", async () => {
	globalThis.fetch = (async () => noContentResponse()) as unknown as typeof fetch;
	await assert.rejects(() => searchTrDizin({ query: "federated learning", limit: 3 }), (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.match(error.message, /JSON/i);
		return true;
	});
});

test("trdizin: a truncated 200 body still fails on both routes instead of becoming not_found", async () => {
	globalThis.fetch = (async () => new Response("{\"hits\":", { status: 200 })) as unknown as typeof fetch;
	await assert.rejects(() => searchTrDizin({ query: "trdizin_doi:10.3390/ijerph19052880", limit: 3 }), /JSON/i);
	await assert.rejects(() => searchTrDizin({ query: "federated learning", limit: 3 }), /JSON/i);
});

test("trdizin: an error status keeps its code and is requested once", async () => {
	for (const status of [404, 403, 429, 503]) {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls += 1;
			return new Response(null, { status });
		}) as unknown as typeof fetch;
		await assert.rejects(
			() => searchTrDizin({ query: "trdizin_doi:10.3390/ijerph19052880", limit: 3 }),
			(error: unknown) => {
				assert.ok(error instanceof TrDizinRequestError);
				assert.equal(error.status, status);
				return true;
			},
		);
		assert.equal(calls, 1, `HTTP ${status} için tek istek beklenir`);
	}
});

test("trdizin: the tool call the user made returns an empty result on a 204 DOI miss", async () => {
	globalThis.fetch = (async () => noContentResponse()) as unknown as typeof fetch;
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);

	const result = await tools.get("katip_science_database_search")!.execute("call-trdizin-204", {
		source: "trdizin",
		query: "trdizin_doi:10.3390/ijerph19052880",
		limit: 3,
	});
	const details = result.details as { not_found?: string[]; returned: number; source: string };
	assert.equal(details.source, "trdizin");
	assert.equal(details.returned, 0);
	assert.deepEqual(details.not_found, ["10.3390/ijerph19052880"]);
});

// ---- YÖK Tez --------------------------------------------------------------

const YOK_CARDS = `<div class="result-card" data-index="0"
     data-kayitno="V02hPcpjxKz4xbIXqbwItA"
     data-tezno="AlmrU4CF_GryALDeawNV4g">
  <div class="card-title"> Comparison of the performances of BIST 30 portfolios by using machine learning algorithms </div>
  <div class="card-info" style="font-style: italic"> Makine öğrenmesi algoritmaları ile oluşturulan portföylerin karşılaştırılması </div>
  <div class="card-info"><strong>Tez No:</strong> 698962</div>
</div>`;

// The page embeds its metadata as JSON with quoted keys (captured 2026-10-27).
const YOK_REFERENCE = `<script>
const referenceData = {
  "0": { "meta": { "author": "FATİH ERİK", "year": "2021", "subject": "Ekonomi;İşletme", "type": "Yüksek Lisans", "lang": "İngilizce", "yer": "İSTANBUL BİLGİ ÜNİVERSİTESİ / ", "title": "Comparison of the performances" } }
};
</script>`;

test("yoktez: cards and referenceData are joined into one record per thesis", () => {
	const cards = parseCards(`${YOK_REFERENCE}${YOK_CARDS}`);
	assert.equal(cards.length, 1);
	assert.equal(cards[0]!.tezNo, "698962");
	assert.equal(cards[0]!.author, "FATİH ERİK");
	assert.equal(cards[0]!.year, 2021);
	assert.equal(cards[0]!.type, "Yüksek Lisans");
	assert.equal(cards[0]!.titleTr, "Makine öğrenmesi algoritmaları ile oluşturulan portföylerin karşılaştırılması");
});

test("yoktez: the result count is read from the page text", () => {
	assert.equal(parseTotal('<div>Arama sonucunda 3 kayıt bulundu.</div>'), 3);
	assert.equal(parseTotal('<div>Arama sonucunda 1.234 kayıt bulundu.</div>'), 1234);
	assert.equal(parseTotal("<div>başka bir şey</div>"), undefined);
});

test("yoktez: cards are ranked by relevance, since the site has no relevance order", () => {
	// Shape of a real live run: "makine öğrenmesi" put a breast-cancer thesis first.
	const cards = [
		{ kayitNo: "a", tezNoKey: "a", title: "The role of PTCH1 in taxane resistance in breast cancer" },
		{ kayitNo: "b", tezNoKey: "b", title: "Kanıtlanmış yenidoğan sepsis vakalarında tanıda yapay zekanın yeri" },
		{ kayitNo: "c", tezNoKey: "c", title: "MAKİNE ÖĞRENMESİ TEKNİĞİ İLE FEBRİL KONVÜLZİYONLU ÇOCUKLARIN DEĞERLENDİRİLMESİ" },
		{ kayitNo: "d", tezNoKey: "d", title: "BIST 30 portföylerinin makine öğrenmesi algoritmaları ile karşılaştırılması", titleTr: "Machine learning portfolios" },
	];
	const ranked = rankYokTezCards(cards, "makine öğrenmesi");
	assert.deepEqual(ranked.map((card) => card.kayitNo), ["c", "d", "a", "b"]);
	// An unmatched query keeps the site's own order instead of reshuffling it.
	assert.deepEqual(rankYokTezCards(cards, "jeotermal").map((card) => card.kayitNo), ["a", "b", "c", "d"]);
	// Turkish casing must not fold İ into I, so "i" alone must not match "İLE".
	assert.deepEqual(rankYokTezCards([{ kayitNo: "e", tezNoKey: "e", title: "İLE başlayan" }], "ile").map((c) => c.kayitNo), ["e"]);
	assert.deepEqual(rankYokTezCards([{ kayitNo: "f", tezNoKey: "f", title: "ILIK su" }], "ilik").map((c) => c.kayitNo), ["f"]);
});

// The site keeps its session in one JSESSIONID, so the whole flow runs on fetch
// with a cookie header; the test asserts that the jar actually carries it.
function installYokTezFetch(responses: Record<string, string>): { calls: () => Array<{ url: string; cookie?: string }> } {
	const calls: Array<{ url: string; cookie?: string }> = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const sent = new Headers(init?.headers);
		calls.push({ url, ...(sent.get("cookie") ? { cookie: sent.get("cookie")! } : {}) });
		const key = Object.keys(responses).find((entry) => url.includes(entry));
		const body = key ? responses[key]! : "";
		// The first page of a session is what sets the cookie; later hops echo it back.
		const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
		if (url.includes("tarama.jsp") && calls.length === 1) headers["set-cookie"] = "JSESSIONID=TEST-SESSION; Path=/UlusalTezMerkezi; HttpOnly";
		return new Response(body, { status: 200, headers });
	}) as unknown as typeof fetch;
	return { calls: () => calls };
}

const YOK_RESPONSES = {
	"tarama.jsp": "<html>form</html>",
	"SearchTez": "",
	"tezSorguSonucYeni.jsp": `${YOK_REFERENCE}${YOK_CARDS}<div>Arama sonucunda 3 kayıt bulundu.</div>`,
	"tezBilgiDetay.jsp": '{"danisman":"|Danışman: |DOÇ. DR. SERDA SELİN ÖZTÜRK","trOzet":"|Bu çalışmada makine öğrenmesi kullanılmıştır.","yer":"İSTANBUL BİLGİ ÜNİVERSİTESİ"}',
};

test("yoktez: the whole flow runs on fetch, and one cookie carries the session", async () => {
	const fake = installYokTezFetch(YOK_RESPONSES);
	const result = await searchYokTez({ query: "makine ogrenmesi", limit: 1, withAbstracts: false });
	assert.equal(result.totalCount, 3);
	assert.equal(result.returned, 1);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.tezNo, "698962");
	assert.equal(row.author, "FATİH ERİK");
	assert.equal(row.year, 2021);
	assert.equal(row.type, "Yüksek Lisans");
	const calls = fake.calls();
	assert.deepEqual(calls.map((call) => new URL(call.url).pathname.split("/").pop()), ["tarama.jsp", "SearchTez", "tezSorguSonucYeni.jsp"]);
	// The form page sets the cookie; every later hop sends it.
	assert.deepEqual(calls.map((call) => call.cookie ?? null), [null, "JSESSIONID=TEST-SESSION", "JSESSIONID=TEST-SESSION"]);
});

test("yoktez: the abstract fragment is cleaned of the table scaffolding", () => {
	const detail = parseDetail('{"danisman":"|Danışman: |DOÇ. DR. SERDA SELİN ÖZTÜRK","trOzet":"|Bu çalışmada <b>makine öğrenmesi</b> kullanılmıştır.","yer":"İSTANBUL BİLGİ ÜNİVERSİTESİ / FİNANSAL EKONOMİ"}');
	assert.equal(detail.advisor, "DOÇ. DR. SERDA SELİN ÖZTÜRK");
	assert.equal(detail.abstractTr, "Bu çalışmada makine öğrenmesi kullanılmıştır.");
	assert.equal(detail.institutionDetail, "İSTANBUL BİLGİ ÜNİVERSİTESİ / FİNANSAL EKONOMİ");
	// A non-JSON body (an error page) yields no fields instead of throwing.
	assert.deepEqual(parseDetail("<html>hata</html>"), {});
});

test("yoktez: the abstract fetch reuses the session and reaches the detail page", async () => {
	const fake = installYokTezFetch(YOK_RESPONSES);
	const result = await searchYokTez({ query: "makine ogrenmesi", limit: 1 });
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.advisor, "DOÇ. DR. SERDA SELİN ÖZTÜRK");
	assert.match(String(row.abstractTr), /makine öğrenmesi/);
	const detail = fake.calls().find((call) => call.url.includes("tezBilgiDetay.jsp"))!;
	const url = new URL(detail.url);
	assert.equal(url.searchParams.get("kayitNo"), "V02hPcpjxKz4xbIXqbwItA");
	assert.equal(url.searchParams.get("tezNo"), "AlmrU4CF_GryALDeawNV4g");
});

test("yoktez: paging skips the detail fetch for rows before the requested page", async () => {
	const fake = installYokTezFetch(YOK_RESPONSES);
	const result = await searchYokTez({ query: "makine ogrenmesi", limit: 2, offset: 1 });
	assert.equal(result.returned, 1);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.advisor, undefined);
	assert.equal(fake.calls().some((call) => call.url.includes("tezBilgiDetay.jsp")), false);
});

test("yoktez: the POST already carries the result page, so the 5 MB page is rendered once", async () => {
	// Live shape: SearchTez follows its own redirect and answers with the same
	// 2000-card page that a second GET used to produce, at ~13 s of server time each.
	const fake = installYokTezFetch({
		"tarama.jsp": "<html>form</html>",
		"SearchTez": `${YOK_REFERENCE}${YOK_CARDS}<div>Arama sonucunda 3 kayıt bulundu.</div>`,
		"tezBilgiDetay.jsp": '{"danisman":"Danışman: X","trOzet":"özet"}',
	});
	const result = await searchYokTez({ query: "makine ogrenmesi", limit: 1 });
	assert.equal(result.totalCount, 3);
	const paths = fake.calls().map((call) => new URL(call.url).pathname.split("/").pop());
	assert.deepEqual(paths, ["tarama.jsp", "SearchTez", "tezBilgiDetay.jsp"]);
});

test("yoktez: an invalid-query result page becomes an actionable Turkish error", async () => {
	installYokTezFetch({ ...YOK_RESPONSES, "tezSorguSonucYeni.jsp": "<html>Geçersiz sorgulama. Lütfen tekrar deneyiniz.</html>" });
	await assert.rejects(() => searchYokTez({ query: "?" }), /geçersiz saydı/);
});

test("yoktez: an HTTP 418 is still reported as bot protection, not a crash", async () => {
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		return new Response("", { status: url.includes("SearchTez") ? 418 : 200 });
	}) as unknown as typeof fetch;
	await assert.rejects(() => searchYokTez({ query: "makine" }), /bot korumasıyla reddetti \(HTTP 418\)/);
});

test("yoktez: 0-result page emits totalCount: 0, strips year flags, and splits multi-word keywords", async () => {
	assert.deepEqual(splitYokTezKeywords("omega-3"), ["omega-3", "", ""]);
	assert.deepEqual(splitYokTezKeywords("somon yağı"), ["somon", "yağı", ""]);
	assert.deepEqual(splitYokTezKeywords("kedi deri ve tüy sağlığı omega-3 yağ asitleri"), ["sağlığı", "omega-3", "asitleri"]);

	const bodies: string[] = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("SearchTez") && init?.body) {
			bodies.push(String(init.body));
			return htmlResponse("<html><body>Kayıt bulunamadı.</body></html>");
		}
		return htmlResponse("<html>form</html>");
	}) as unknown as typeof fetch;

	const empty = await searchYokTez({ query: "somon yağı year_from=2020 year_to=2026", limit: 3, withAbstracts: false });
	assert.equal(empty.totalCount, 0);
	assert.equal(empty.returned, 0);
	assert.equal(empty.query, "somon yağı");
	const sent = new URLSearchParams(bodies[0]!);
	assert.equal(sent.get("keyword"), "somon");
	assert.equal(sent.get("keyword1"), "yağı");
	assert.equal(sent.get("keyword2"), "");

	installYokTezFetch(YOK_RESPONSES);
	const filtered = await searchYokTez({ query: "makine ogrenmesi year_from=2022 year_to=2026", limit: 5, withAbstracts: false });
	assert.equal(filtered.returned, 0);
	assert.equal(filtered.totalCount, 0);
});

// ---- DergiPark ------------------------------------------------------------

const DERGIPARK_PAGE = `<html><head>
<meta name="citation_title" content="Deep learning for Turkish morphology">
<meta name="citation_author" content="Sibel Tuna">
<meta name="citation_journal_title" content="KSÜ Mühendislik Bilimleri Dergisi">
<meta name="citation_publication_date" content="2025-09-03">
<meta name="citation_volume" content="28">
<meta name="citation_issue" content="3">
<meta name="citation_firstpage" content="1198">
<meta name="citation_lastpage" content="1209">
<meta name="citation_issn" content="1309-1751">
<meta name="citation_pdf_url" content="https://dergipark.org.tr/en/download/article-file/4523692">
<meta name="citation_keywords" content="morphology; Turkish; deep learning">
<meta name="description" content="A study of Turkish morphological analysis with neural models.">
</head><body></body></html>`;

test("dergipark: an article page yields metadata and the free PDF link", () => {
	const record = parseDergiParkArticle(DERGIPARK_PAGE, "https://dergipark.org.tr/en/pub/x/1", "10.17780/ksujes.1661941");
	assert.equal(record.title, "Deep learning for Turkish morphology");
	assert.deepEqual(record.authors, ["Sibel Tuna"]);
	assert.equal(record.year, 2025);
	assert.equal(record.pages, "1198-1209");
	assert.equal(record.pdfUrl, "https://dergipark.org.tr/en/download/article-file/4523692");
	assert.equal(record.isOpenAccess, true);
	assert.deepEqual(record.keywords, ["morphology", "Turkish", "deep learning"]);
});

test("dergipark: a DOI resolves through the article page", async () => {
	globalThis.fetch = (async () => htmlResponse(DERGIPARK_PAGE)) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "10.17780/ksujes.1661941" });
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 1);
});

test("dergipark: a challenge page is reported as a challenge, not as a missing DOI", async () => {
	globalThis.fetch = (async () => htmlResponse(`<html><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></html>`)) as unknown as typeof fetch;
	await assert.rejects(() => searchDergiPark({ query: "10.17780/ksujes.1661941" }), /Turnstile.*crossref.*trdizin/s);
});

test("dergipark: a missing DOI falls back to Crossref before being called not found", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("dergipark.org.tr")) return new Response("yok", { status: 404 });
		return jsonResponse({ message: { title: ["Kayıp makale"], "container-title": ["Bir Dergi"], issued: { "date-parts": [[2019, 4]] } } });
	}) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "10.9999/yok.123" });
	assert.equal(result.returned, 1);
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.viaCrossref, true);
	assert.equal(row.year, 2019);
	assert.ok(seen.some((url) => url.includes("api.crossref.org")));
});

test("dergipark: a DOI unknown to both DergiPark and Crossref is reported, not thrown", async () => {
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		return new Response(url.includes("crossref") ? "{}" : "yok", { status: 404 });
	}) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "10.9999/yok.123" });
	assert.equal(result.returned, 0);
	assert.deepEqual(result.not_found, ["10.9999/yok.123"]);
});

// Shape captured from api.openalex.org on 2026-10-30: the abstract arrives as an
// inverted index, the DergiPark landing page is the article page.
const OPENALEX_WORK = {
	id: "https://openalex.org/W7123456789",
	doi: null,
	title: "Astronomi Alanında Makine Öğrenmesi Uygulamaları",
	language: "tr",
	publication_year: 2021,
	publication_date: "2021-06-30",
	cited_by_count: 7,
	abstract_inverted_index: { "Astronomi": [0], "verisi": [1], "makine": [2], "öğrenmesi": [3], "ile": [4], "işlenir.": [5] },
	authorships: [{ author: { display_name: "Mustafa Özkan" } }, { author: { display_name: "Cenk Kayhan" } }],
	primary_location: {
		landing_page_url: "https://dergipark.org.tr/tr/pub/tjaa/issue/61275/895983",
		pdf_url: null,
		source: { display_name: "DergiPark (Istanbul University)", issn_l: null },
	},
	best_oa_location: { landing_page_url: "https://dergipark.org.tr/tr/pub/tjaa/issue/61275/895983", pdf_url: null },
	open_access: { is_oa: false, oa_status: "closed" },
	biblio: { volume: "2", issue: "1", first_page: "13", last_page: "20" },
};

test("dergipark: an OpenAlex work becomes a readable record with its Turkish abstract", () => {
	const record = parseOpenAlexWork(OPENALEX_WORK);
	assert.equal(record.title, "Astronomi Alanında Makine Öğrenmesi Uygulamaları");
	assert.equal(record.abstract, "Astronomi verisi makine öğrenmesi ile işlenir.");
	assert.deepEqual(record.authors, ["Mustafa Özkan", "Cenk Kayhan"]);
	assert.equal(record.year, 2021);
	assert.equal(record.pages, "13-20");
	assert.equal(record.volume, "2");
	// The reading view is Turkish, so the ISO code is labelled like TR Dizin does.
	assert.equal(record.language, "Türkçe");
	assert.equal(record.openalexId, "W7123456789");
	// The landing page is the article page, so it is the record's own URL.
	assert.equal(record.url, "https://dergipark.org.tr/tr/pub/tjaa/issue/61275/895983");
	// primary_location.source is the DergiPark platform, not the journal; printing
	// it would put the same wrong venue on every record.
	assert.equal(record.journal, undefined);
});

test("dergipark: a topic search goes through OpenAlex and the list row is enriched from the article page", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("api.openalex.org")) return jsonResponse({ meta: { count: 1071 }, results: [OPENALEX_WORK] });
		return htmlResponse(`<html><head>
<meta name="citation_title" content="Astronomi Alanında Makine Öğrenmesi Uygulamaları">
<meta name="citation_journal_title" content="Turkish Journal of Astronomy and Astrophysics">
<meta name="citation_issn" content="2757-7295">
<meta name="citation_publisher" content="Türk Astronomi Derneği">
<meta name="citation_pdf_url" content="https://dergipark.org.tr/tr/download/article-file/1887966">
<meta name="citation_keywords" content="makine öğrenmesi; astronomi">
<meta name="citation_reference" content="Ak, T. 2019, Astronomi, 1, 1">
</head></html>`);
	}) as unknown as typeof fetch;

	const result = await searchDergiPark({ query: "makine öğrenmesi year_from=2020", limit: 3 });
	const openalexUrl = new URL(seen[0]!);
	assert.match(openalexUrl.searchParams.get("filter")!, /primary_location\.source\.id:S4306401840/);
	// year_from is a publication_year filter, the convention OpenAlex and TR Dizin share.
	assert.match(openalexUrl.searchParams.get("filter")!, /publication_year:>2019/);
	assert.equal(openalexUrl.searchParams.get("search"), "makine öğrenmesi");
	assert.equal(result.mode, "search");
	assert.equal(result.via, "openalex");
	assert.equal(result.totalCount, 1071);

	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.pdfUrl, "https://dergipark.org.tr/tr/download/article-file/1887966");
	assert.equal(row.isOpenAccess, true);
	assert.deepEqual(row.keywords, ["makine öğrenmesi", "astronomi"]);
	assert.equal(row.referenceCount, 1);
	// The venue comes from the publisher's page, never from the platform source.
	assert.equal(row.journal, "Turkish Journal of Astronomy and Astrophysics");
	assert.equal(row.issn, "2757-7295");
	assert.equal(row.publisher, "Türk Astronomi Derneği");
	// The abstract OpenAlex supplied is kept, not replaced by the article page's.
	assert.equal(row.abstract, "Astronomi verisi makine öğrenmesi ile işlenir.");
});

test("dergipark: only the rows the list shows are hydrated", async () => {
	let pageFetches = 0;
	const works = Array.from({ length: 20 }, (_unused, index) => ({
		...OPENALEX_WORK,
		id: `https://openalex.org/W70000000${index}`,
		title: `Tez ${index}`,
	}));
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("api.openalex.org")) return jsonResponse({ meta: { count: 20 }, results: works });
		pageFetches += 1;
		return htmlResponse(DERGIPARK_PAGE);
	}) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "tez", limit: 20 });
	assert.equal(result.returned, 20);
	assert.equal(pageFetches, 5);
});

test("dergipark: paging hydrates the requested page, not the head of the window", async () => {
	const pageFetches: string[] = [];
	const works = Array.from({ length: 20 }, (_unused, index) => ({
		...OPENALEX_WORK,
		id: `https://openalex.org/W70000000${index}`,
		title: `Tez ${index}`,
	}));
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("api.openalex.org")) return jsonResponse({ meta: { count: 20 }, results: works });
		pageFetches.push(url);
		return htmlResponse(DERGIPARK_PAGE);
	}) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "tez", limit: 20, offset: 10 });
	assert.equal(result.returned, 20);
	assert.equal(pageFetches.length, 5);
	const rows = result.results as Array<Record<string, unknown>>;
	// Detail fetches land on the five rows the reader of page two actually sees.
	for (const index of [9, 10, 11, 12, 13, 14, 15]) {
		const hydrated = rows[index]!.pdfUrl !== undefined;
		assert.equal(hydrated, index >= 10 && index < 15, `row ${index}`);
	}
});

// ---- DergiPark OAI-PMH -----------------------------------------------------

// Captured from https://dergipark.org.tr/api/public/oai/ on 2026-10-31
// (verb=GetRecord, metadataPrefix=oai_mods, article/1341157). This record has no
// `type="doi"` identifier, and every repeated element appears once — the shape
// that fast-xml-parser collapses into plain objects rather than arrays.
const OAI_MODS_ARTICLE = `<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/">
  <responseDate>2026-10-31T01:20:00Z</responseDate>
  <GetRecord>
    <record>
      <header>
        <identifier>oai:dergipark.org.tr:record/1341157</identifier>
        <datestamp>2026-05-14</datestamp>
        <setSpec>erciyesfen</setSpec>
      </header>
      <metadata>
        <mods xmlns="http://www.loc.gov/mods/v3" version="3.0">
          <typeOfResource>text</typeOfResource>
          <genre authority="marcgt">article</genre>
          <titleInfo xml:lang="tr-TR">
            <title><![CDATA[Makine Öğrenmesi Algoritmaları ile Aritmilerin Sınıflandırılması]]></title>
          </titleInfo>
          <name type="personal">
            <namePart type="given">Ahmet</namePart>
            <namePart type="family">Özdemir</namePart>
            <role><roleTerm type="text">author</roleTerm></role>
          </name>
          <originInfo>
            <dateIssued encoding="w3cdtf" keyDate="yes">2023-12-31</dateIssued>
            <publisher><![CDATA[Erciyes Üniversitesi]]></publisher>
          </originInfo>
          <language><languageTerm type="code" authority="rfc3066">tr</languageTerm></language>
          <abstract xml:lang="tr-TR"><![CDATA[EKG kayıtlarından aritmi sınıflandırması.]]></abstract>
          <subject><topic><![CDATA[Machine Vision]]></topic></subject>
          <subject><topic><![CDATA[Makine Öğrenmesi,Bagging Decision Tree,Random Forest]]></topic></subject>
          <identifier type="uri">https://dergipark.org.tr/en/pub/erciyesfen/article/1341157</identifier>
          <identifier type="uri">https://izlik.org/JA22KT58XF</identifier>
          <relatedItem type="host">
            <titleInfo><title><![CDATA[Erciyes Üniversitesi Fen Bilimleri Enstitüsü Fen Bilimleri Dergisi]]></title></titleInfo>
            <part>
              <detail type="volume" level="1"><number>39</number></detail>
              <detail type="issue" level="2"><number>3</number></detail>
              <extent unit="pages"><start>394</start><end>402</end></extent>
            </part>
          </relatedItem>
        </mods>
      </metadata>
    </record>
  </GetRecord>
</OAI-PMH>`;

test("dergipark OAI: an article identifier resolves from article, record, URL and prefix forms", () => {
	assert.equal(dergiParkOaiIdentifier("oai:dergipark.org.tr:article/1319487"), "oai:dergipark.org.tr:article/1319487");
	// The header identifier uses `record/` while requests use `article/`; both work.
	assert.equal(dergiParkOaiIdentifier("oai:dergipark.org.tr:record/1319487"), "oai:dergipark.org.tr:article/1319487");
	assert.equal(dergiParkOaiIdentifier("https://dergipark.org.tr/tr/pub/mulkiye/article/1319487"), "oai:dergipark.org.tr:article/1319487");
	assert.equal(dergiParkOaiIdentifier("https://dergipark.org.tr/en/pub/erciyesfen/article/1341157"), "oai:dergipark.org.tr:article/1341157");
	assert.equal(dergiParkOaiIdentifier("article:895983"), "oai:dergipark.org.tr:article/895983");
	assert.equal(dergiParkOaiIdentifier("dergipark_oai:oai:dergipark.org.tr:article/1341157"), "oai:dergipark.org.tr:article/1341157");
	// A DOI and a topic are not identifiers and must keep their existing routes.
	assert.equal(dergiParkOaiIdentifier("10.18182/tjf.1282768"), undefined);
	assert.equal(dergiParkOaiIdentifier("makine öğrenmesi"), undefined);
});

test("dergipark OAI: a single-occurrence MODS record keeps its title, journal and pages", () => {
	const record = parseDergiParkOaiResponse(OAI_MODS_ARTICLE);
	assert.equal(record.title, "Makine Öğrenmesi Algoritmaları ile Aritmilerin Sınıflandırılması");
	assert.deepEqual(record.authors, ["Ahmet Özdemir"]);
	// The whole point of this channel: OpenAlex files this article under the
	// platform and the article page has no DOI, but MODS names the real journal.
	assert.equal(record.journal, "Erciyes Üniversitesi Fen Bilimleri Enstitüsü Fen Bilimleri Dergisi");
	assert.equal(record.volume, "39");
	assert.equal(record.issue, "3");
	assert.equal(record.pages, "394-402");
	assert.equal(record.publisher, "Erciyes Üniversitesi");
	assert.equal(record.year, 2023);
	assert.equal(record.publicationDate, "2023-12-31");
	assert.equal(record.language, "Türkçe");
	assert.equal(record.articleType, "article");
	assert.equal(record.recordUpdatedAt, "2026-05-14");
	assert.equal(record.journalSet, "erciyesfen");
	assert.equal(record.oaiIdentifier, "oai:dergipark.org.tr:record/1341157");
	// The dergipark.org.tr URI is the article page; the izlik short link is not.
	assert.equal(record.url, "https://dergipark.org.tr/en/pub/erciyesfen/article/1341157");
	// A one-line keyword subject is split, the separate topics stay as they are.
	assert.deepEqual(record.keywords, ["Machine Vision", "Makine Öğrenmesi", "Bagging Decision Tree", "Random Forest"]);
	assert.equal(record.abstract, "EKG kayıtlarından aritmi sınıflandırması.");
	assert.equal(record.doi, undefined);
});

test("dergipark OAI: repeated elements still parse when the parser yields arrays", () => {
	// Two names and two titleInfos make fast-xml-parser emit arrays; the mapping
	// must handle both shapes or half the catalogue loses its authors.
	const xml = OAI_MODS_ARTICLE
		.replace("<name type=\"personal\">", "<name type=\"personal\"><namePart type=\"given\">Ayşe</namePart><namePart type=\"family\">Yılmaz</namePart></name><name type=\"personal\">")
		.replace("<titleInfo xml:lang=\"tr-TR\">", "<titleInfo xml:lang=\"en\"><title>Machine Learning for Arrhythmia</title></titleInfo><titleInfo xml:lang=\"tr-TR\">");
	const record = parseDergiParkOaiResponse(xml);
	assert.equal(record.title, "Machine Learning for Arrhythmia");
	assert.deepEqual(record.authors, ["Ayşe Yılmaz", "Ahmet Özdemir"]);
});

test("dergipark OAI: the search route returns mode=oai and normalizes the identifier", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		return new Response(OAI_MODS_ARTICLE, { status: 200, headers: { "content-type": "application/xml" } });
	}) as unknown as typeof fetch;

	const result = await searchDergiPark({ query: "https://dergipark.org.tr/tr/pub/erciyesfen/article/1341157", limit: 1 });
	assert.equal(result.mode, "oai");
	assert.equal(result.returned, 1);
	const requested = new URL(seen[0]!);
	assert.equal(requested.searchParams.get("verb"), "GetRecord");
	assert.equal(requested.searchParams.get("metadataPrefix"), "oai_mods");
	assert.equal(requested.searchParams.get("identifier"), "oai:dergipark.org.tr:article/1341157");
	const row = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.journal, "Erciyes Üniversitesi Fen Bilimleri Enstitüsü Fen Bilimleri Dergisi");
});

test("dergipark OAI: idDoesNotExist is reported as not_found instead of thrown", async () => {
	globalThis.fetch = (async () => new Response(
		`<OAI-PMH><error code="idDoesNotExist">unknown</error></OAI-PMH>`,
		{ status: 200, headers: { "content-type": "application/xml" } },
	)) as unknown as typeof fetch;
	const result = await searchDergiPark({ query: "article:999999999", limit: 1 });
	assert.equal(result.returned, 0);
	assert.deepEqual(result.not_found, ["oai:dergipark.org.tr:article/999999999"]);
});

test("dergipark OAI: an empty 200 is reported as a degraded channel, never as a missing article", async () => {
	// Measured behaviour: asking the endpoint too often yields an empty 200 rather
	// than an error, so the source must not translate that into "no such record".
	globalThis.fetch = (async () => new Response("<OAI-PMH><GetRecord></GetRecord></OAI-PMH>", { status: 200 })) as unknown as typeof fetch;
	await assert.rejects(() => searchDergiPark({ query: "article:1341157", limit: 1 }), /boş yanıt.*birkaç dakika/s);
});

// ---- Merge ----------------------------------------------------------------

test("merge: DOI, arXiv and title fingerprints collapse the same paper", () => {
	assert.equal(recordFingerprint({ doi: "https://doi.org/10.1038/NATURE14539" }), "doi:10.1038/nature14539");
	assert.equal(recordFingerprint({ arxivId: "arXiv:2309.08600v2" }), "arxiv:2309.08600");
	assert.equal(recordFingerprint({ pmid: "35486828" }), "pmid:35486828");
	// Turkish casing and stopwords fold so TR Dizin and OpenAlex agree on a title.
	assert.equal(normalizeTitle("Makine Öğrenmesi ile BİST 30 Tahmini"), normalizeTitle("makine ogrenmesi ile BIST 30 tahmini"));
	assert.equal(normalizeDoi("10.17780/KSUJES.1661941"), "10.17780/ksujes.1661941");
});

test("merge: one paper carried by three indexes becomes one row with three sources", () => {
	const merged = mergeSourceResults([
		{ source: "semanticscholar", totalCount: 2, results: [{ doi: "10.1/x", title: "Paper A", citationCount: 5 }] },
		{ source: "openalex", totalCount: 1, results: [{ doi: "10.1/X", title: "Paper A", citationCount: 9 }] },
		{ source: "crossref", totalCount: 1, results: [{ doi: "10.1/x", title: "Paper A" }] },
	]);
	assert.equal(merged.results.length, 1);
	assert.equal(merged.duplicates, 2);
	assert.deepEqual(merged.results[0]!.sources, ["semanticscholar", "openalex", "crossref"]);
	assert.deepEqual(merged.results[0]!.alsoIn, ["openalex", "crossref"]);
	assert.deepEqual(merged.bySource, { semanticscholar: 1, openalex: 1, crossref: 1 });
	assert.equal(merged.totalCounts.semanticscholar, 2);
});

test("merge: a later index can supply a DOI the first record lacked", () => {
	const merged = mergeSourceResults([
		{ source: "semanticscholar", results: [{ title: "Shared title here", pmid: "12345678" }] },
		{ source: "pubmed", results: [{ doi: "10.1/new", title: "Shared title here", pmid: "12345678" }] },
	]);
	assert.equal(merged.results.length, 1);
	assert.equal(merged.results[0]!.doi, "10.1/new");
});

test("merge: order is deterministic and prefers broader index coverage", () => {
	const merged = mergeSourceResults([
		{ source: "a", results: [{ doi: "10.1/one", title: "One", citationCount: 100 }] },
		{ source: "b", results: [{ doi: "10.1/two", title: "Two" }, { doi: "10.1/one", title: "One", citationCount: 100 }] },
	]);
	assert.deepEqual(merged.results.map((row) => row.doi), ["10.1/one", "10.1/two"]);
	const again = mergeSourceResults([
		{ source: "a", results: [{ doi: "10.1/one", title: "One", citationCount: 100 }] },
		{ source: "b", results: [{ doi: "10.1/two", title: "Two" }, { doi: "10.1/one", title: "One", citationCount: 100 }] },
	]);
	assert.deepEqual(again.results.map((row) => row.doi), merged.results.map((row) => row.doi));
});

// A preprint topic row now arrives through Europe PMC, so `europepmc` and
// `biorxiv` can be the same index behind two channel labels.
test("merge: europepmc and a biorxiv row resolved via europepmc count as one index", () => {
	const merged = mergeSourceResults([
		{
			source: "europepmc",
			results: [
				{ doi: "10.1101/487884", title: "Paper A", citationCount: 2 },
				{ doi: "10.1101/2025.08.21.25333991", title: "Paper B", citationCount: 40 },
			],
		},
		{
			source: "biorxiv",
			provenance: { resolvedVia: "europepmc" },
			results: [{ doi: "10.1101/487884", title: "Paper A", citationCount: 2 }],
		},
	]);
	// Equal coverage, so the citation tie-breaker decides and PaperB comes first.
	assert.deepEqual(merged.results.map((row) => row.doi), ["10.1101/2025.08.21.25333991", "10.1101/487884"]);
	const paperA = merged.results[1]!;
	assert.deepEqual(paperA.sources, ["europepmc", "biorxiv"]);
	assert.deepEqual(paperA.alsoIn, ["biorxiv"]);
	assert.equal(merged.duplicates, 1);
	assert.deepEqual(merged.bySource, { europepmc: 2, biorxiv: 1 });
});

test("merge: a genuine second index outranks a record labelled twice with Europe PMC", () => {
	const merged = mergeSourceResults([
		{
			source: "europepmc",
			results: [
				{ doi: "10.1101/487884", title: "Paper A", citationCount: 90 },
				{ doi: "10.1234/real", title: "Paper B", citationCount: 1 },
			],
		},
		{
			source: "biorxiv",
			provenance: { resolvedVia: "europepmc" },
			results: [{ doi: "10.1101/487884", title: "Paper A", citationCount: 90 }],
		},
		{ source: "openalex", results: [{ doi: "10.1234/real", title: "Paper B", citationCount: 1 }] },
	]);
	assert.deepEqual(merged.results.map((row) => row.doi), ["10.1234/real", "10.1101/487884"]);
	assert.deepEqual(merged.results[0]!.sources, ["europepmc", "openalex"]);
	assert.deepEqual(merged.results[1]!.sources, ["europepmc", "biorxiv"]);
});

test("merge: only the europepmc resolvedVia collapses; other transports keep their own index", () => {
	const merged = mergeSourceResults([
		{ source: "europepmc", results: [{ doi: "10.1234/aaa", title: "Paper A" }] },
		{ source: "biorxiv", provenance: { resolvedVia: "http" }, results: [{ doi: "10.1234/aaa", title: "Paper A" }] },
		{ source: "openalex", results: [{ doi: "10.1234/bbb", title: "Paper B", citationCount: 500 }] },
	]);
	assert.deepEqual(merged.results.map((row) => row.doi), ["10.1234/aaa", "10.1234/bbb"]);
	assert.deepEqual(merged.results[0]!.sources, ["europepmc", "biorxiv"]);
});
