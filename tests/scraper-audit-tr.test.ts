import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	dergiParkDoi, dergiParkOaiIdentifier, parseDergiParkArticle,
	parseDergiParkOaiResponse, parseOpenAlexWork, searchDergiPark,
} from "../extensions/research-tools/databases/science-database-dergipark.js";
import { formatScienceDatabaseToolText, MAX_SCIENCE_DATABASE_INLINE_BYTES } from "../extensions/research-tools/databases/science-database-dispatch.js";
import { searchHarman } from "../extensions/research-tools/databases/science-database-harman.js";
import { checkIntegrity } from "../extensions/research-tools/databases/science-database-integrity.js";
import { parseJournalCheckQuery, searchJournalCheck } from "../extensions/research-tools/databases/science-database-journal-check.js";
import { mergeSourceResults } from "../extensions/research-tools/databases/science-database-merge.js";
import { searchTrDizin, trDizinDoi } from "../extensions/research-tools/databases/science-database-trdizin.js";
import {
	parseCards, parseDetail, parseTotal, rankYokTezCards,
	searchYokTez, splitYokTezKeywords, YokTezBlockedError,
} from "../extensions/research-tools/databases/science-database-yoktez.js";
import { testableScienceDatabases } from "../extensions/research-tools/databases/science-databases.js";
import { authorsMatch, parseAuthorName } from "../scripts/lib/research/author-identity.mjs";
import {
	buildDoiIntegrityResult, fetchEuropePmcBatch, normalizeIntegrityDoi,
	noticeStatus, retractionWatchIndexFromCsv,
} from "../scripts/lib/research/doi-integrity.mjs";
import { normalizeTitle } from "../scripts/lib/research/identity.mjs";
import { compareJournalNames, lookupJournalMetadata, validateEntryJournal } from "../scripts/lib/research/journal-validation.mjs";

const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {
	KATIP_NO_REQUEST_PACING: process.env.KATIP_NO_REQUEST_PACING,
	OPENALEX_API_KEY: process.env.OPENALEX_API_KEY,
	KATIP_RETRACTION_WATCH: process.env.KATIP_RETRACTION_WATCH,
	PI_OFFLINE: process.env.PI_OFFLINE,
};

function restoreEnv(): void {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function jsonResp(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
function htmlResp(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.PI_OFFLINE = "1";
	delete process.env.OPENALEX_API_KEY;
	delete process.env.KATIP_RETRACTION_WATCH;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	restoreEnv();
});

// ---- HIGH severity regression tests (TR-H01 .. TR-H15) ---------------------

test("TR-H01: DergiPark metaValues preserves Turkish apostrophes in both attribute orders and ignores data-name=", () => {
	const html = `<html><head>
		<meta data-name="citation_title" content="WRONG">
		<meta name="citation_title" content="Türkiye'de Makine Öğrenmesi">
		<meta content="İstanbul'un Tarihi Dergisi" name="citation_journal_title">
		<meta name="citation_author" content='O"Brien, A.'>
		<meta name="citation_abstract" content="YÖK'ün 2024 verileri incelenmiştir.">
		<meta data-content="BAD" name="citation_publisher" content="Ankara'nın Yayınevi">
	</head></html>`;
	const row = parseDergiParkArticle(html, "https://dergipark.org.tr/tr/pub/j/1", "10.17780/x.1");
	assert.equal(row.title, "Türkiye'de Makine Öğrenmesi");
	assert.equal(row.journal, "İstanbul'un Tarihi Dergisi");
	assert.deepEqual(row.authors, ['O"Brien, A.']);
	assert.equal(row.abstract, "YÖK'ün 2024 verileri incelenmiştir.");
	assert.equal(row.publisher, "Ankara'nın Yayınevi");
});

test("TR-H02: YÖK Tez parseCards does not capture 'Tez No: ...' as titleTr on monolingual theses", () => {
	const html = `<div class="result-card" data-index="0" data-kayitno="k1" data-tezno="t1">
		<div class="card-title">Türkçe Tez Başlığı</div>
		<div class="card-info"><strong>Tez No:</strong> 698962</div>
	</div>`;
	const cards = parseCards(html);
	assert.equal(cards.length, 1);
	assert.equal(cards[0]!.tezNo, "698962");
	assert.equal(cards[0]!.title, "Türkçe Tez Başlığı");
	assert.equal(cards[0]!.titleTr, undefined);
});

test("TR-H03: YÖK Tez throws YokTezBlockedError on follow-up 403/418/500/503 and 200 WAF pages, and skips redundant GET on Kayıt bulunamadı", async () => {
	for (const status of [403, 418, 500, 503]) {
		globalThis.fetch = (async (input: string | URL) => {
			const url = String(input);
			if (url.includes("tezSorguSonucYeni.jsp")) return htmlResp("Blocked", status);
			if (url.includes("SearchTez")) return htmlResp("", 200);
			return htmlResp("<html>form</html>", 200);
		}) as typeof fetch;
		await assert.rejects(
			() => searchYokTez({ query: "makine", withAbstracts: false }),
			YokTezBlockedError,
			`HTTP ${status} on tezSorguSonucYeni.jsp must throw YokTezBlockedError`,
		);
	}

	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("tarama.jsp")) return htmlResp("<html>form</html>", 200);
		return htmlResp('<html><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></html>', 200);
	}) as typeof fetch;
	await assert.rejects(() => searchYokTez({ query: "makine", withAbstracts: false }), YokTezBlockedError);

	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("SearchTez")) return htmlResp("<html><body>Kayıt bulunamadı.</body></html>", 200);
		return htmlResp("<html>form</html>", 200);
	}) as typeof fetch;
	const empty = await searchYokTez({ query: "nadir", withAbstracts: false });
	assert.equal(empty.returned, 0);
	assert.equal(seen.some((u) => u.includes("tezSorguSonucYeni.jsp")), false);
});

test("TR-H04: Harman parseHarmanRights handles Turkish 'AÇIK ERİŞİM', 'Open Access', and plain-string rights", async () => {
	globalThis.fetch = (async () =>
		jsonResp({
			hits: {
				total: { value: 3 },
				hits: [
					{ _id: "h1", _source: { metadata: { primary_title: "T1", rights: ["AÇIK ERİŞİM"] } } },
					{ _id: "h2", _source: { metadata: { primary_title: "T2", rights: ["Open Access"] } } },
					{ _id: "h3", _source: { metadata: { primary_title: "T3", rights: "Açık Erişim" } } },
				],
			},
		})) as typeof fetch;
	const res = await searchHarman({ query: "test open_access_only=true", limit: 5 });
	assert.equal(res.returned, 3);
	for (const row of res.results as Array<Record<string, unknown>>) {
		assert.equal(row.isOpenAccess, true);
		assert.equal(row.oaStatus, "open");
	}
});

test("TR-H05: mergeSourceResults deduplicates cross-key records when later source adds a real 4-9 digit prefix DOI", () => {
	const byPmid = mergeSourceResults([
		{ source: "semanticscholar", results: [{ title: "Shared title here", pmid: "12345678" }] },
		{ source: "pubmed", results: [{ doi: "10.1038/nature14539", title: "Shared title here", pmid: "12345678" }] },
	]);
	assert.equal(byPmid.results.length, 1);
	assert.equal(byPmid.results[0]!.doi, "10.1038/nature14539");
	assert.deepEqual(byPmid.results[0]!.sources, ["semanticscholar", "pubmed"]);

	const byTitle = mergeSourceResults([
		{ source: "dergipark", results: [{ title: "Astronomi Alanında Makine Öğrenmesi Uygulamaları", year: 2021 }] },
		{ source: "trdizin", results: [{ doi: "10.17780/ksujes.1661941", title: "Astronomi Alanında Makine Öğrenmesi Uygulamaları", year: 2021 }] },
	]);
	assert.equal(byTitle.results.length, 1);
	assert.equal(byTitle.results[0]!.doi, "10.17780/ksujes.1661941");
	assert.deepEqual(byTitle.results[0]!.sources, ["dergipark", "trdizin"]);
});

test("TR-H06: mergeSourceResults preserves isRetracted, upgrades false/0/null/empty fields, copies adapter keys, and ranks europepmc/crossref", () => {
	const merged = mergeSourceResults([
		{ source: "europepmc", results: [{ doi: "10.1038/a", title: "Paper A", isOpenAccess: false, citationCount: 0, abstract: null, publicationYear: 2025, citedByCount: 99 }] },
		{ source: "trdizin", results: [{ doi: "10.1038/a", title: "Paper A", isOpenAccess: true, isRetracted: true, citationCount: 50, abstract: "Real abstract", pdfViewerUrl: "https://search.trdizin.gov.tr/yayin/pdf/1", openAccessPdf: "https://example.org/a.pdf", journal: { name: "Türk Dergisi" }, year: 2025 }] },
	]);
	const row = merged.results[0]!;
	assert.equal(row.isRetracted, true);
	assert.equal(row.isOpenAccess, true);
	assert.equal(row.citationCount, 50);
	assert.equal(row.abstract, "Real abstract");
	assert.equal(row.pdfViewerUrl, "https://search.trdizin.gov.tr/yayin/pdf/1");
	assert.equal(row.openAccessPdf, "https://example.org/a.pdf");
	assert.deepEqual(row.journal, { name: "Türk Dergisi" });

	const ranked = mergeSourceResults([
		{ source: "europepmc", results: [{ doi: "10.1038/hi", title: "Z High", citedByCount: 500, publicationYear: 2025 }] },
		{ source: "openalex", results: [{ doi: "10.1038/lo", title: "A Low", citationCount: 1, year: 2010 }] },
	]);
	assert.deepEqual(ranked.results.map((r) => r.doi), ["10.1038/hi", "10.1038/lo"]);

	const crRanked = mergeSourceResults([
		{ source: "crossref", results: [{ doi: "10.1038/newcr", title: "Z New", publicationDate: "2025-04-01" }] },
		{ source: "openalex", results: [{ doi: "10.1038/oldoa", title: "A Old", year: 2010 }] },
	]);
	assert.deepEqual(crRanked.results.map((r) => r.doi), ["10.1038/newcr", "10.1038/oldoa"]);
});

test("TR-H07: mergeSourceResults prevents false dedup collisions on generic/short titles and 12-word prefixes", () => {
	const generic = mergeSourceResults([
		{ source: "yoktez", results: [{ tezNo: "1", title: "Editorial", year: 2018 }, { tezNo: "2", title: "Editorial", year: 2025 }] },
	]);
	assert.equal(generic.results.length, 2);

	const crossGeneric = mergeSourceResults([
		{ source: "yoktez", results: [{ title: "Önsöz" }] },
		{ source: "harman", results: [{ title: "Önsöz" }] },
	]);
	assert.equal(crossGeneric.results.length, 2);

	const prefix = "Comprehensive Longitudinal Multi Center Clinical Evaluation Machine Learning Diagnostic Models Cardiovascular Patients";
	const parts = mergeSourceResults([
		{ source: "harman", results: [{ harmanId: "p1", title: `${prefix} Part I`, year: 2024 }] },
		{ source: "dergipark", results: [{ openalexId: "W2", title: `${prefix} Part II`, year: 2024 }] },
	]);
	assert.equal(parts.results.length, 2);
});

test("TR-H08: mergeSearch treats status='blocked' envelopes (e.g. Harman 503) as sourceErrors, not successes", async () => {
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("harman.ulakbim.gov.tr")) return new Response("down", { status: 503 });
		if (url.includes("api.openalex.org")) {
			return jsonResp({ meta: { count: 1 }, results: [{ id: "https://openalex.org/W1", doi: "https://doi.org/10.1000/ok.1", title: "Valid Paper", publication_year: 2024 }] });
		}
		throw new Error(`unexpected ${url}`);
	}) as typeof fetch;

	await assert.rejects(
		() => testableScienceDatabases.scienceDatabaseSearch({ source: "merge", sources: "harman", query: "test" }),
		/hiçbir kaynak yanıt vermedi/i,
	);

	const mixed = await testableScienceDatabases.scienceDatabaseSearch({ source: "merge", sources: "harman,openalex", query: "test" });
	assert.deepEqual(mixed.effectiveSources, ["openalex"]);
	const errs = mixed.sourceErrors as Array<{ source: string; error: string }>;
	assert.equal(errs.length, 1);
	assert.equal(errs[0]!.source, "harman");
});

test("TR-H09: checkIntegrity redacts OPENALEX_API_KEY from provenance.endpoints", async () => {
	process.env.OPENALEX_API_KEY = "SUPER_SECRET_OA_KEY";
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("api.openalex.org")) {
			return jsonResp({ results: [{ doi: "https://doi.org/10.48550/arXiv.2310.06825", display_name: "Paper", is_retracted: false }] });
		}
		return jsonResp({ hitCount: 0, resultList: { result: [] } });
	}) as typeof fetch;

	const res = await checkIntegrity({ query: "10.48550/arXiv.2310.06825" });
	const serialized = JSON.stringify(res.provenance);
	assert.equal(serialized.includes("SUPER_SECRET_OA_KEY"), false);
	assert.ok(serialized.includes("api_key=%5Bredacted%5D") || !serialized.includes("api_key="));
});

test("TR-H10: retractionWatchIndexFromCsv preserves higher-severity Retraction over later Expression of concern/Correction", () => {
	const csv = [
		"OriginalPaperDOI,RetractionNature,Reason",
		"10.1000/x,Retraction,Data Fabrication",
		"10.1000/x,Expression of concern,Earlier Notice",
		"10.1000/x,Correction,Typo",
	].join("\n");
	const idx = retractionWatchIndexFromCsv(csv);
	assert.equal(idx.get("10.1000/x")?.nature, "Retraction");
	assert.equal(idx.get("10.1000/x")?.reason, "Data Fabrication");
	const built = buildDoiIntegrityResult("10.1000/X", undefined, undefined, idx);
	assert.equal(built.found, true);
	assert.equal(built.result.isRetracted, true);
});

test("TR-H11: fetchEuropePmcBatch merges commentCorrectionList and preserves pmid across duplicate DOI hits", async () => {
	const map = await fetchEuropePmcBatch(["10.1000/x"], {
		fetchFn: (async () =>
			jsonResp({
				resultList: {
					result: [
						{ doi: "10.1000/x", source: "PMC", commentCorrectionList: { commentCorrection: [{ type: "Retraction in", reference: "10.1000/ret" }] } },
						{ doi: "10.1000/x", source: "MED", pmid: "12345" },
					],
				},
			})) as typeof fetch,
	});
	const rec = map.get("10.1000/x") as Record<string, unknown>;
	assert.equal(rec.pmid, "12345");
	assert.ok(rec.commentCorrectionList);
	const built = buildDoiIntegrityResult("10.1000/x", undefined, rec, undefined);
	assert.equal(built.result.status, "retracted");
	assert.equal(built.result.isRetracted, true);
});

test("TR-H12: noticeStatus treats Crossref withdrawal / withdrawn / removal / removed as retracted", () => {
	assert.equal(noticeStatus("withdrawal"), "retracted");
	assert.equal(noticeStatus("withdrawn"), "retracted");
	assert.equal(noticeStatus("removal"), "retracted");
	assert.equal(noticeStatus("removed"), "retracted");
});

test("TR-H13: searchJournalCheck surfaces upstream errors and caller AbortSignal instead of returning empty results", async () => {
	globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
	await assert.rejects(() => searchJournalCheck({ query: "0028-0836" }), /503/);

	const ac = new AbortController();
	ac.abort(new Error("user cancel"));
	globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
		if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		return jsonResp({});
	}) as typeof fetch;
	await assert.rejects(() => searchJournalCheck({ query: "0028-0836", signal: ac.signal }), /cancel|abort/i);
});

test("TR-H14: DergiPark & YÖK Tez decodeEntities guards invalid codepoints (>0x10ffff) and avoids double-decoding &#38;lt;", () => {
	const dpBad = parseDergiParkArticle('<meta name="citation_title" content="Bad &#x110000; and &#9999999; entity">', "https://dergipark.org.tr/tr/pub/j/1", "10.17780/x.1");
	assert.equal(dpBad.title, "Bad &#x110000; and &#9999999; entity");
	const dpDouble = parseDergiParkArticle('<meta name="citation_title" content="&#38;lt;script&#38;gt;">', "https://dergipark.org.tr/tr/pub/j/1", "10.17780/x.1");
	assert.equal(dpDouble.title, "&lt;script&gt;");

	const yokCard = parseCards('<div class="result-card" data-index="0" data-kayitno="k" data-tezno="t"><div class="card-title">Bad &#9999999; &#38;lt;b&#38;gt;</div></div>')[0]!;
	assert.equal(yokCard.title, "Bad &#9999999; &lt;b&gt;");

	const yokDetail = parseDetail(JSON.stringify({ danisman: "PROF. ALİ", trOzet: "Temiz özet", enOzet: "Bad &#x110000;" }));
	assert.equal(yokDetail.advisor, "PROF. ALİ");
	assert.equal(yokDetail.abstractTr, "Temiz özet");
	assert.equal(yokDetail.abstractEn, "Bad &#x110000;");
});

test("TR-H15: YÖK Tez cleanFragment & htmlText preserve mathematical inequalities", () => {
	const detail = parseDetail(JSON.stringify({ trOzet: "Anlamlı (<b>p</b> < 0.05, r > 0.80)." }));
	assert.equal(detail.abstractTr, "Anlamlı (p < 0.05, r > 0.80).");
	const card = parseCards('<div class="result-card" data-index="0" data-kayitno="k" data-tezno="t"><div class="card-title">Etki (p < 0.01 ve n > 50)</div></div>')[0]!;
	assert.equal(card.title, "Etki (p < 0.01 ve n > 50)");
});

// ---- MEDIUM & selected LOW regression tests --------------------------------

test("TR-M01: Direct AbortSignal is honored across all 4 Turkish adapters, Harman & Crossref fallback rethrow caller abort, and checkIntegrity forwards signal", async () => {
	const ac = new AbortController();
	ac.abort(new Error("user cancel"));
	globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
		if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		return jsonResp({ meta: { count: 0 }, results: [], hits: { total: { value: 0 }, hits: [] } });
	}) as typeof fetch;

	await assert.rejects(() => searchDergiPark({ query: "x", signal: ac.signal }));
	await assert.rejects(() => searchTrDizin({ query: "x", signal: ac.signal }));
	await assert.rejects(() => searchYokTez({ query: "x", signal: ac.signal, withAbstracts: false }));
	await assert.rejects(() => searchHarman({ query: "x", signal: ac.signal }));
	await assert.rejects(() => testableScienceDatabases.scienceDatabaseSearch({ source: "harman", query: "x", signal: ac.signal }));
	await assert.rejects(() => checkIntegrity({ query: "10.1038/nature14539", signal: ac.signal }));

	const ac2 = new AbortController();
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		if (String(input).includes("dergipark.org.tr")) {
			ac2.abort(new Error("user cancel"));
			return new Response("not found", { status: 404 });
		}
		if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
		return jsonResp({});
	}) as typeof fetch;
	await assert.rejects(() => testableScienceDatabases.scienceDatabaseSearch({ source: "dergipark", query: "10.9999/yok.123", signal: ac2.signal }));
});

test("TR-M02 & TR-M03: DergiPark OAI handles repeated/attributeless MODS fields, parseTagValue=false, single-quoted error, deleted records, and avoids retrying idDoesNotExist", async () => {
	const rec = parseDergiParkOaiResponse(`<OAI-PMH><GetRecord><record>
		<header><identifier>oai:dergipark.org.tr:record/1</identifier><setSpec>s1</setSpec><setSpec>s2</setSpec></header>
		<metadata><mods>
			<titleInfo><title>true</title></titleInfo>
			<name type="personal"><namePart>Ahmet Özdemir</namePart></name>
			<language><languageTerm>tr</languageTerm></language>
			<originInfo><dateIssued>2023</dateIssued><dateIssued>2024</dateIssued></originInfo>
			<abstract>Türkçe özet</abstract><abstract>English abstract</abstract>
			<subject><topic>A</topic><topic>B</topic></subject>
			<relatedItem type="host">
				<titleInfo xml:lang="tr"><title>Dergi TR</title></titleInfo>
				<titleInfo xml:lang="en"><title>Journal EN</title></titleInfo>
				<part><detail type="issue"><number>01</number></detail></part>
			</relatedItem>
		</mods></metadata>
	</record></GetRecord></OAI-PMH>`);
	assert.equal(rec.title, "true");
	assert.deepEqual(rec.authors, ["Ahmet Özdemir"]);
	assert.equal(rec.language, "Türkçe");
	assert.equal(rec.year, 2023);
	assert.equal(rec.abstract, "Türkçe özet");
	assert.deepEqual(rec.keywords, ["A", "B"]);
	assert.equal(rec.journal, "Dergi TR");
	assert.equal(rec.issue, "01");
	assert.equal(rec.journalSet, "s1");

	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return new Response('<OAI-PMH><error code="idDoesNotExist"/></OAI-PMH>', { status: 200 });
	}) as typeof fetch;
	const miss = await searchDergiPark({ query: "article:999" });
	assert.equal(calls, 1);
	assert.deepEqual(miss.not_found, ["oai:dergipark.org.tr:article/999"]);

	globalThis.fetch = (async () => new Response("<OAI-PMH><error code='idDoesNotExist'/></OAI-PMH>", { status: 200 })) as typeof fetch;
	const singleQ = await searchDergiPark({ query: "article:998" });
	assert.deepEqual(singleQ.not_found, ["oai:dergipark.org.tr:article/998"]);

	globalThis.fetch = (async () => new Response('<OAI-PMH><GetRecord><record><header status="deleted"><identifier>oai:dergipark.org.tr:record/1</identifier></header></record></GetRecord></OAI-PMH>', { status: 200 })) as typeof fetch;
	const del = await searchDergiPark({ query: "article:1" });
	assert.deepEqual(del.not_found, ["oai:dergipark.org.tr:article/1"]);
});

test("TR-M04..M09: DergiPark turnstile FP, citation_doi recovery, abstractChars, resilient hydration, inverted index bounds/null, and /issue/ OAI URL", async () => {
	assert.equal(
		dergiParkOaiIdentifier("https://dergipark.org.tr/tr/pub/tjaa/issue/61275/895983"),
		"oai:dergipark.org.tr:article/895983",
	);
	assert.equal(dergiParkDoi("doi: 10.17780/ksujes.1661941"), "10.17780/ksujes.1661941");
	assert.equal(dergiParkDoi("10.17780/ksujes.1661941."), "10.17780/ksujes.1661941");
	assert.equal(dergiParkDoi("doi:https://doi.org/10.17780/ksujes.1661941"), "10.17780/ksujes.1661941");

	const oa = parseOpenAlexWork({
		id: "https://openalex.org/W1",
		title: "T",
		publication_year: null,
		abstract_inverted_index: { first: [0], second: [1], bogus: [null, "", false], huge: [10_000_000] },
	});
	assert.equal("year" in oa, false);
	assert.equal(oa.abstract, "first second");
	assert.equal(parseOpenAlexWork({ id: "W1", title: "T", abstract_inverted_index: { hello: [0] } }, 0).abstract, undefined);

	// Legitimate article containing word "turnstile" & "just a moment" + abstractChars=4000
	globalThis.fetch = (async () =>
		htmlResp(`<meta name="citation_title" content="Metro Turnstile Flow: Just a Moment Analysis"><meta name="citation_abstract" content="${"X".repeat(1200)}">`)) as typeof fetch;
	const doiRes = await searchDergiPark({ query: "10.17780/turnstile.1", abstractChars: 4000 });
	assert.equal(doiRes.returned, 1);
	assert.equal(String((doiRes.results as Array<Record<string, unknown>>)[0]!.abstract).length, 1200);

	// OAI abstractChars honored
	globalThis.fetch = (async () =>
		new Response(`<OAI-PMH><GetRecord><record><header><identifier>oai:dergipark.org.tr:record/1</identifier></header><metadata><mods><titleInfo><title>T</title></titleInfo><abstract xml:lang="tr">${"Z".repeat(1200)}</abstract></mods></metadata></record></GetRecord></OAI-PMH>`, { status: 200 })) as typeof fetch;
	assert.equal(String(((await searchDergiPark({ query: "article:1", abstractChars: 4000 })).results as Array<Record<string, unknown>>)[0]!.abstract).length, 1200);
	assert.ok(String(((await searchDergiPark({ query: "article:1", abstractChars: 100 })).results as Array<Record<string, unknown>>)[0]!.abstract).length <= 101);

	// Hydration recovers citation_doi and respects abstractChars=4000
	globalThis.fetch = (async (input: string | URL) => {
		if (String(input).includes("api.openalex.org")) {
			return jsonResp({ meta: { count: 1 }, results: [{ id: "https://openalex.org/W1", doi: null, title: "T", primary_location: { landing_page_url: "https://dergipark.org.tr/tr/pub/x/1" } }] });
		}
		return htmlResp(`<meta name="citation_title" content="T"><meta name="citation_doi" content="10.17780/recovered.1"><meta name="citation_abstract" content="${"Y".repeat(1200)}">`);
	}) as typeof fetch;
	const hyd = (await searchDergiPark({ query: "test", abstractChars: 4000 })).results as Array<Record<string, unknown>>;
	assert.equal(hyd[0]!.doi, "10.17780/recovered.1");
	assert.equal(String(hyd[0]!.abstract).length, 1200);

	// Single hydration fetch failure keeps OpenAlex rows
	globalThis.fetch = (async (input: string | URL) => {
		if (String(input).includes("api.openalex.org")) {
			return jsonResp({ meta: { count: 1 }, results: [{ id: "https://openalex.org/W1", title: "OK", primary_location: { landing_page_url: "https://dergipark.org.tr/tr/pub/x/1" } }] });
		}
		throw new TypeError("fetch failed");
	}) as typeof fetch;
	const survived = await searchDergiPark({ query: "test" });
	assert.equal(survived.returned, 1);
});

test("TR-M10..M13 & TR-L08: TR Dizin bilingual fallback, numeric fields, DOI normalization, abstractChars forwarding, & client year totalCount", async () => {
	assert.equal(trDizinDoi("doi: 10.17780/x.1"), "10.17780/x.1");
	assert.equal(trDizinDoi("10.17780/x.1."), "10.17780/x.1");

	globalThis.fetch = (async () => jsonResp({
		hits: {
			total: { value: 10 },
			hits: [1, 2, 3].map((i) => ({
				_id: String(i),
				_source: {
					id: i, language: "tur", publicationYear: 2010, doi: "https://doi.org/10.17780/x.1",
					journal: { id: 1386, name: "Dergi" }, issue: { volume: 12, number: 3, year: 2010 }, startPage: 101, endPage: 115,
					abstracts: [
						{ language: "TUR", title: "  Başlık  ", abstract: "", keywords: "" },
						{ language: "ENG", title: "Title", abstract: "A".repeat(1200), keywords: "kw1; kw2" },
					],
				},
			})),
		},
	})) as typeof fetch;

	const trRes = await searchTrDizin({ query: "test year_from=1900 year_to=2020", limit: 1, abstractChars: 2000 });
	assert.equal(trRes.totalCount, 3);
	assert.equal(trRes.returned, 1);
	const row = (trRes.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.title, "Başlık");
	assert.equal(row.language, "Türkçe");
	assert.equal(String(row.abstract).length, 1200);
	assert.deepEqual(row.keywords, ["kw1", "kw2"]);
	assert.equal((row.journal as Record<string, unknown>).trDizinJournalId, "1386");
	assert.deepEqual(row.issue, { volume: "12", number: "3", year: "2010" });
	assert.equal(row.pages, "101-115");
	assert.equal(row.doi, "10.17780/x.1");
	assert.equal(row.doiUrl, "https://doi.org/10.17780/x.1");

	// Dispatcher forwards abstractChars in DOI mode
	globalThis.fetch = (async () =>
		jsonResp({ id: 1, language: "TUR", abstracts: [{ language: "TUR", title: "T", abstract: "A".repeat(1200) }] })) as typeof fetch;
	const dispDoi = await testableScienceDatabases.scienceDatabaseSearch({ source: "trdizin", query: "10.17780/x.1", abstractChars: 100 });
	assert.ok(String((dispDoi.results as Array<Record<string, unknown>>)[0]!.abstract).length <= 101);
});

test("TR-M15 & TR-M11 & TR-M07 & TR-L01..L05: YÖK Tez Turkish uppercase regexes, numeric year, NFD ranking, keywords, quotes, limit=0, resilient detail", async () => {
	assert.equal(parseDetail(JSON.stringify({ danisman: "DANIŞMAN: PROF. DR. ALİ" })).advisor, "PROF. DR. ALİ");
	assert.equal(parseTotal("ARAMA SONUCUNDA 12 KAYIT BULUNDU."), 12);

	const card = parseCards(`<script>const referenceData = {"0":{"meta":{"year":2021}}};</script>
		<div data-index='0' class='result-card' data-kayitno='k1' data-tezno='t1'><div class='card-title'>Başlık</div></div>`)[0];
	assert.equal(card?.year, 2021);

	const ranked = rankYokTezCards(
		[{ kayitNo: "other", tezNoKey: "o", title: "Ankara" }, { kayitNo: "ml", tezNoKey: "m", title: "o\u0308g\u0306renme modeli" }],
		"öğrenme",
	);
	assert.equal(ranked[0]!.kayitNo, "ml");
	assert.deepEqual(splitYokTezKeywords("diyabet üzerine"), ["diyabet", "", ""]);
	assert.deepEqual(splitYokTezKeywords("makine, öğrenmesi"), ["makine", "öğrenmesi", ""]);

	globalThis.fetch = (async () => htmlResp("<html>GEÇERSİZ SORGULAMA</html>", 200)) as typeof fetch;
	await assert.rejects(() => searchYokTez({ query: "makine", withAbstracts: false }), /geçersiz saydı/i);

	const sixCards = Array.from({ length: 6 }, (_, i) => `<div class="result-card" data-index="${i}" data-kayitno="k${i}" data-tezno="t${i}"><div class="card-title">T${i}</div></div>`).join("");
	globalThis.fetch = (async (input: string | URL) => {
		if (String(input).includes("tezBilgiDetay.jsp")) throw new TypeError("detail timeout");
		return htmlResp(sixCards, 200);
	}) as typeof fetch;
	const lim0 = await searchYokTez({ query: "T", limit: 0 });
	assert.equal(lim0.returned, 1);
});

test("TR-M16, TR-M17, TR-M12 & TR-L07: Harman pub_date stable pagination, DSpace 7 /bitstreams/, DOI punct, clean title, & 0-hit filtered envelope", async () => {
	const pool = [
		{ _id: "r1", _source: { metadata: { primary_title: "<i>R1</i> &#304;nceleme", publication_year: 2020, format: ["application/pdf"], identifier: ["https://repo.edu.tr/bitstreams/uuid-1/download", "DOI: 10.5555/harman.2024.01;"] } } },
		{ _id: "r2", _source: { metadata: { primary_title: "R2", publication_year: 2022 } } },
		{ _id: "r3", _source: { metadata: { primary_title: "R3", publication_year: 2025 } } },
		{ _id: "r4", _source: { metadata: { primary_title: "R4", publication_year: 2024 } } },
	];
	globalThis.fetch = (async (input: string | URL) => {
		const lim = Number(new URL(String(input)).searchParams.get("limit"));
		return jsonResp({ hits: { total: { value: 4 }, hits: pool.slice(0, lim) } });
	}) as typeof fetch;

	const p1 = (await testableScienceDatabases.scienceDatabaseSearch({ source: "harman", query: "x", sort: "pub_date", limit: 2, offset: 0 })).results as Array<Record<string, unknown>>;
	const p2 = (await testableScienceDatabases.scienceDatabaseSearch({ source: "harman", query: "x", sort: "pub_date", limit: 2, offset: 2 })).results as Array<Record<string, unknown>>;
	assert.deepEqual(p1.map((r) => r.harmanId), ["r3", "r4"]);
	assert.deepEqual(p2.map((r) => r.harmanId), ["r2", "r1"]);
	assert.equal(p2[1]!.title, "R1 İnceleme");
	assert.equal(p2[1]!.pdfUrl, "https://repo.edu.tr/bitstreams/uuid-1/download");
	assert.equal(p2[1]!.doi, "10.5555/harman.2024.01");

	globalThis.fetch = (async () =>
		jsonResp({
			hits: {
				total: { value: 500 },
				hits: Array.from({ length: 25 }, (_, i) => ({ _id: `old-${i}`, _source: { metadata: { primary_title: "Old", publication_year: 2010 } } })),
			},
		})) as typeof fetch;
	const zero = await searchHarman({ query: "test year_from=2025", limit: 5 });
	assert.equal(zero.returned, 0);
	assert.equal(zero.not_found, undefined);
});

test("TR-M18 & TR-M19 & TR-L01: ALL-CAPS 2-3 letter Turkish surnames match mixed-case, foldTurkish folds â/î/û, and merge limit=0 returns []", () => {
	assert.equal(parseAuthorName("Özlem BAĞ")?.family, "bag");
	assert.equal(authorsMatch("Özlem BAĞ", "Özlem Bağ"), true);
	assert.equal(authorsMatch("Ali AK", "Ali Ak"), true);
	assert.equal(authorsMatch("Wei LI", "Wei Li"), true);
	assert.equal(authorsMatch("Lugo JP", "Jean-Paul Lugo"), true);
	assert.equal(authorsMatch("Yüksel O", "Oğuzhan Yüksel"), true);
	assert.equal(authorsMatch("Ali AK", "Ali AY"), false);
	assert.equal(normalizeTitle("Yapay Zekâ ve Tarihî Süreçler"), normalizeTitle("Yapay Zeka ve Tarihi Surecler"));
	assert.equal(mergeSourceResults([{ source: "a", results: [{ doi: "10.1038/1", title: "A" }] }], { limit: 0 }).results.length, 0);
});

test("TR-M20 & TR-L09: formatScienceDatabaseToolText enforces UTF-8 byte budget, outputs valid JSON, and trims abstractTr/references", () => {
	const bigTr = formatScienceDatabaseToolText({ schema: "v1", source: "trdizin", query: "ş".repeat(12000), results: [] });
	assert.ok(Buffer.byteLength(bigTr, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES);
	assert.doesNotThrow(() => JSON.parse(bigTr));

	const huge = formatScienceDatabaseToolText({ schema: "v1", source: "trdizin", query: "a".repeat(20000), results: [] });
	assert.ok(Buffer.byteLength(huge, "utf8") <= MAX_SCIENCE_DATABASE_INLINE_BYTES);
	assert.doesNotThrow(() => JSON.parse(huge));

	const verbose = formatScienceDatabaseToolText({
		schema: "v1",
		source: "dergipark",
		query: "q",
		results: Array.from({ length: 4 }, (_, i) => ({
			title: `Paper ${i}`,
			abstractTr: "Ö".repeat(900),
			references: Array.from({ length: 30 }, (__, j) => `Ref ${j} ${"x".repeat(80)}`),
		})),
	});
	const parsed = JSON.parse(verbose) as { results: Array<{ abstractTr?: string; references?: string[] }> };
	assert.ok(parsed.results.length >= 2);
	assert.ok((parsed.results[0]!.abstractTr ?? "").length <= 245);
	assert.ok((parsed.results[0]!.references ?? []).length <= 8);
});

test("TR-M21: Crossref dateParts [[null]] falls back, merge excludes integrity/citations/scidb/unpaywall, flag-only queries reject, EPMC year_from=2027 not reversed", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		if (url.includes("api.crossref.org")) {
			return jsonResp({
				message: {
					"total-results": 1,
					items: [{ DOI: "10.1000/1", title: ["T"], "published-print": { "date-parts": [[null]] }, issued: { "date-parts": [[2024, 5]] } }],
				},
			});
		}
		if (url.includes("ebi.ac.uk")) return jsonResp({ hitCount: 0, resultList: { result: [] } });
		return jsonResp({ meta: { count: 1 }, results: [{ id: "W1", doi: "https://doi.org/10.1038/nature14539", title: "Deep learning" }] });
	}) as typeof fetch;

	const cr = await testableScienceDatabases.scienceDatabaseSearch({ source: "crossref", query: "deep learning" });
	assert.equal((cr.results as Array<Record<string, unknown>>)[0]!.publicationDate, "2024-05");

	await assert.rejects(() => testableScienceDatabases.scienceDatabaseSearch({ source: "crossref", query: "year_from=2024" }));
	await assert.rejects(() => testableScienceDatabases.scienceDatabaseSearch({ source: "europepmc", query: "year_from=2024" }));
	await assert.rejects(() => testableScienceDatabases.scienceDatabaseSearch({ source: "semanticscholar", query: "year_from=2024" }));

	await testableScienceDatabases.scienceDatabaseSearch({ source: "europepmc", query: "crispr year_from=2027" });
	const epmcQ = new URL(seen.find((u) => u.includes("ebi.ac.uk"))!).searchParams.get("query") ?? "";
	assert.match(epmcQ, /PUB_YEAR:\[2027 TO 2027\]/);

	const m = await testableScienceDatabases.scienceDatabaseSearch({ source: "merge", sources: "openalex,integrity", query: "10.1038/nature14539" });
	assert.deepEqual(m.requestedSources, ["openalex"]);
	assert.deepEqual(m.unsupportedSources, ["integrity"]);
});

test("TR-M22 & TR-M12: checkIntegrity normalizes URL biomedicalDois, chunks >25 DOIs for Europe PMC, preserves EPMC hits on Crossref+OpenAlex fail, strips trailing dot", async () => {
	assert.equal(normalizeIntegrityDoi("10.1038/nature14539."), "10.1038/nature14539");

	let epmcCalled = false;
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("api.crossref.org")) return jsonResp({ message: { DOI: "10.1136/bmj.1" } });
		if (url.includes("ebi.ac.uk")) {
			epmcCalled = true;
			return jsonResp({ hitCount: 0, resultList: { result: [] } });
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;
	await checkIntegrity({ query: "10.1136/bmj.1", biomedicalDois: ["https://doi.org/10.1136/bmj.1"] });
	assert.equal(epmcCalled, true);

	// Crossref 429 + OpenAlex empty must still surface Europe PMC retraction instead of throwing
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("api.crossref.org")) return new Response("rate limit", { status: 429, headers: { "retry-after": "0" } });
		if (url.includes("api.openalex.org")) return jsonResp({ results: [] });
		if (url.includes("ebi.ac.uk")) return jsonResp({ hitCount: 1, resultList: { result: [{ doi: "10.1000/ret.1", pmid: "11", commentCorrectionList: { commentCorrection: [{ type: "Retraction in" }] } }] } });
		return new Response("", { status: 404 });
	}) as typeof fetch;
	const retRes = await checkIntegrity({ query: "10.1000/ret.1" });
	assert.equal((retRes.results as Array<Record<string, unknown>>)[0]!.status, "retracted");

	// 30 DOIs chunked into 2 Europe PMC searchPOST calls (25 + 5)
	const epmcPosts: number[] = [];
	const thirty = Array.from({ length: 30 }, (_, i) => `10.1000/d.${i + 1}`);
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("api.crossref.org")) {
			return jsonResp({ message: { items: thirty.map((d) => ({ DOI: d })) } });
		}
		if (url.includes("searchPOST")) {
			const q = new URLSearchParams(String(init?.body ?? "")).get("query") ?? "";
			epmcPosts.push((q.match(/DOI:"/g) ?? []).length);
			return jsonResp({ hitCount: 0, resultList: { result: [] } });
		}
		return new Response("", { status: 404 });
	}) as typeof fetch;
	await checkIntegrity({ query: thirty.join(", "), limit: 30 });
	assert.deepEqual(epmcPosts, [25, 5]);
});

test("TR-M23 & TR-M24: journal-check query parsing, empty titles sim guard, unspaced hyphen, ceased title false positive, and bilingual consistency", async () => {
	assert.deepEqual(parseJournalCheckQuery("The Computer Journal: Section A"), { mode: "journal_name", venue: "The Computer Journal: Section A" });
	assert.deepEqual(parseJournalCheckQuery("issn:0028-0836, venue:Nature"), { mode: "issn", rawIssn: "0028-0836", venue: "Nature" });
	assert.equal(parseJournalCheckQuery("https://portal.issn.org/resource/ISSN/1476-4687").mode, "issn");

	// Empty titles candidate must not beat real OpenAlex source match
	const picked = await lookupJournalMetadata("Nature", {
		fetchFn: (async () => jsonResp({ results: [{ id: "https://openalex.org/S_BLANK", display_name: "" }, { id: "https://openalex.org/S_REAL", display_name: "Nature", works_count: 1000, counts_by_year: [{ year: 2026, works_count: 100 }] }] })) as typeof fetch,
	});
	assert.equal(picked.openAlexId, "https://openalex.org/S_REAL");

	// Unspaced hyphenated words must not match unrelated journals at 0.92
	assert.equal(compareJournalNames("Bio-Medicine", ["Bio-Physics"]).matched, false);
	assert.equal(compareJournalNames("Türk-Alman Hukuk Dergisi", ["Türk-İslam Medeniyeti Dergisi"]).matched, false);

	// Bare 'Closed' in active journal title must not trigger 'ceased'
	const active = await lookupJournalMetadata("0028-0836", {
		currentYear: 2026,
		fetchFn: (async (input: string | URL) => String(input).includes("openalex")
			? jsonResp({ display_name: "Journal of Closed-Loop Control", works_count: 200, counts_by_year: [{ year: 2026, works_count: 50 }] })
			: new Response("", { status: 404 })) as typeof fetch,
	});
	assert.equal(active.activityStatus, "active");

	// German ö/ü title must not falsely match English journal as Turkish bilingual pair
	const germanMismatch = await validateEntryJournal({ venue: "Münchener Medizinische Wochenschrift" }, { "container-title": ["Journal of Computer Science"] }, { offlineOnly: true });
	assert.equal(germanMismatch.ok, false);
	assert.ok(germanMismatch.issues.some((i) => i.code === "journal_mismatch"));
});

test("Peer-review #86 regressions: merge strong-ID conflict, preprint backfill omit, single-pass entities, flipped author alt, and meta quoted >", async () => {
	// Conflicting pmid / pmcid / arxivId / rawdoi must NOT collapse via title fallback
	const pmidDiff = mergeSourceResults([
		{ source: "pubmed", results: [{ pmid: "11111111", title: "Case Report", year: 2024 }] },
		{ source: "europepmc", results: [{ pmid: "22222222", title: "Case Report", year: 2024 }] },
	]);
	assert.equal(pmidDiff.results.length, 2);
	const arxivDiff = mergeSourceResults([
		{ source: "arxiv", results: [{ arxivId: "2401.00001", title: "Technical Report", year: 2024 }] },
		{ source: "openalex", results: [{ arxivId: "2401.99999", title: "Technical Report", year: 2024 }] },
	]);
	assert.equal(arxivDiff.results.length, 2);
	assert.equal(mergeSourceResults([{ source: "europepmc", results: [{ pmcid: "PMC111", title: "Case Report", year: 2024 }] }, { source: "pubmed", results: [{ pmcid: "PMC222", title: "Case Report", year: 2024 }] }]).results.length, 2);
	assert.equal(mergeSourceResults([{ source: "crossref", results: [{ doi: "10.1/a", title: "Case Report", year: 2024 }] }, { source: "openalex", results: [{ doi: "10.1/b", title: "Case Report", year: 2024 }] }]).results.length, 2);

	// Preprint collapse must not copy self-referential publishedVersionDoi onto published record
	const collapsed = mergeSourceResults([
		{ source: "crossref", results: [{ doi: "10.1038/pub.1", title: "Unified Analysis Study", year: 2024 }] },
		{ source: "biorxiv", results: [{ doi: "10.1101/2024.01.01", publishedVersionDoi: "10.1038/pub.1", title: "Unified Analysis Study", abstract: "Kept abstract", year: 2024 }] },
	]);
	assert.equal(collapsed.results.length, 1);
	assert.equal(collapsed.results[0]!.publishedVersionDoi, undefined);
	assert.equal(collapsed.results[0]!.preprintOfDoi, "10.1101/2024.01.01");
	assert.equal(collapsed.results[0]!.abstract, "Kept abstract");

	// Single-pass entity decoding in YÖK Tez & Harman: no double-decode of &amp;#60;
	assert.equal(parseDetail('{"trOzet":"&amp;#60;script&amp;#62;"}').abstractTr, "&#60;script&#62;");
	const cardHtml = `<div class="result-card" data-index="0" data-kayitno="k1" data-tezno="t1"><div class="card-title">&amp;#60;b&amp;#62;Başlık&amp;#60;/b&amp;#62;</div></div>`;
	assert.equal(parseCards(cardHtml)[0]?.title, "&#60;b&#62;Başlık&#60;/b&#62;");
	globalThis.fetch = (async () => jsonResp({ hits: { total: { value: 1 }, hits: [{ _id: "h1", _source: { metadata: { primary_title: "&amp;#60;script&amp;#62;" } } }] } })) as typeof fetch;
	const harmanRes = await searchHarman({ query: "test", limit: 1 });
	assert.equal((harmanRes.results as Array<Record<string, unknown>>)[0]?.title, "&#60;script&#62;");

	// Flipped initial-only alt must not falsely match partial given names or Turkish Ğ/Ş/Ç surnames
	assert.equal(authorsMatch("Özlem BAĞ", "Bahar Özlem"), false);
	assert.equal(authorsMatch("Özlem BAĞ", "Bülent Özlem"), false);
	assert.equal(authorsMatch("Özlem BAĞ", "Özlem Bağ"), true);
	assert.equal(authorsMatch("Smith JAN", "John Smith"), false);
	assert.equal(authorsMatch("Smith JAN", "John Alan Nelson Smith"), true);

	// DergiPark <meta> tag with > inside quoted content
	const dp = parseDergiParkArticle(`<meta name="citation_title" content="Test"><meta name="citation_abstract" content="Significant (r > 0.80)">`, "https://dergipark.org.tr/tr/pub/j/issue/1/2", "10.17780/test.1");
	assert.equal(dp.abstract, "Significant (r > 0.80)");
});
