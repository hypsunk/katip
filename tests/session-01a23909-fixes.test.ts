import assert from "node:assert/strict";
import test from "node:test";

import {
	extractAcademicIdentifier,
	fetchAcademicApiMetadata,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import { searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { checkIntegrity } from "../extensions/research-tools/databases/science-database-integrity.js";
import { rankDiscoveryRecords } from "../extensions/research-tools/engine/batch-discovery-ranker.js";
import { resolveMissingDoisByCitation } from "../extensions/research-tools/engine/batch-reconcile-citation.js";
import {
	extractCanonicalRow,
	lintRenderedReport,
	renderQuickScanReport,
} from "../scripts/lib/research/index.mjs";
import { isGenericVenue } from "../scripts/lib/research/inventory-biblio.mjs";

test("SESS-01: fetch-content Tier 2 handles ClinicalTrials.gov NCT, ScienceDirect PII via Crossref alternative-id, and Semantic Scholar abstracts", async () => {
	assert.deepEqual(extractAcademicIdentifier("https://clinicaltrials.gov/study/NCT05663996"), {
		kind: "clinicaltrials",
		id: "NCT05663996",
	});

	const fakeFetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.includes("clinicaltrials.gov/api/v2/studies/NCT05663996")) {
			return new Response(
				JSON.stringify({
					protocolSection: {
						identificationModule: { officialTitle: "St. John's Wort Oil in Knee Osteoarthritis" },
						statusModule: { overallStatus: "COMPLETED", startDateStruct: { date: "2022-01" } },
						designModule: { enrollmentInfo: { count: 60, type: "ACTUAL" } },
						descriptionModule: { briefSummary: "Randomized controlled trial evaluating VAS pain reduction." },
						sponsorCollaboratorsModule: { leadSponsor: { name: "Erciyes University" } },
					},
					hasResults: false,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.crossref.org/works?filter=alternative-id:S2212958825000731")) {
			return new Response(
				JSON.stringify({
					message: {
						items: [{ DOI: "10.1016/j.aimed.2025.100504", title: ["Heparin Pain Study"], "container-title": ["Advances in Integrative Medicine"], issued: { "date-parts": [[2025]] } }],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.semanticscholar.org/graph/v1/paper/DOI:10.1016%2Fj.aimed.2025.100504")) {
			return new Response(
				JSON.stringify({
					title: "Heparin Pain Study",
					abstract: "Hypericum perforatum oil reduced injection pain significantly at 48 hours.",
					year: 2025,
					venue: "Advances in Integrative Medicine",
					authors: [{ name: "H. Demirdağ" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;

	const ct = await fetchAcademicApiMetadata({ kind: "clinicaltrials", id: "NCT05663996" }, { fetchApi: fakeFetch, readEnv: () => undefined });
	assert.equal(ct?.title, "St. John's Wort Oil in Knee Osteoarthritis");
	assert.match(ct?.abstract ?? "", /COMPLETED.*60/u);

	const pii = await fetchAcademicApiMetadata({ kind: "pii", id: "S2212958825000731" }, { fetchApi: fakeFetch, readEnv: () => undefined });
	assert.equal(pii?.doi, "10.1016/j.aimed.2025.100504");
	assert.match(pii?.abstract ?? "", /reduced injection pain/u);
});

test("SESS-02: checkIntegrity falls back to OpenAlex on Crossref 429 and detects is_retracted", async () => {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.includes("api.crossref.org")) return new Response("Too Many Requests", { status: 429 });
		if (url.includes("api.openalex.org/works")) {
			return new Response(
				JSON.stringify({
					results: [
						{ doi: "https://doi.org/10.1016/j.aimed.2025.100504", title: "Clean Paper", is_retracted: false },
						{ doi: "https://doi.org/10.1016/j.fake.2020.01", title: "Retracted Paper", is_retracted: true },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(JSON.stringify({ resultList: { result: [] } }), { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	try {
		const res = await checkIntegrity({ query: "10.1016/j.aimed.2025.100504, 10.1016/j.fake.2020.01", biomedicalDois: [] });
		const rows = res.results as Array<{ doi: string; status: string; isRetracted: boolean }>;
		assert.equal(rows.find((r) => r.doi === "10.1016/j.aimed.2025.100504")?.status, "clean");
		assert.equal(rows.find((r) => r.doi === "10.1016/j.fake.2020.01")?.status, "retracted");
		assert.equal(rows.find((r) => r.doi === "10.1016/j.fake.2020.01")?.isRetracted, true);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("SESS-03: Europe PMC JATS fulltext preserves inline <italic> word order", async () => {
	const origFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.includes("/search?")) {
			return new Response(
				JSON.stringify({
					resultList: {
						result: [{ id: "42542865", source: "MED", pmid: "42542865", pmcid: "PMC13428512", isOpenAccess: "Y", inEPMC: "Y", inPMC: "Y", title: "Effect of Hypericum perforatum" }],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("/fullTextXML")) {
			return new Response(
				`<article><front><article-meta><title-group><article-title>Effect of <italic>Hypericum perforatum</italic> on Early Wound Healing</article-title></title-group><abstract><p>Topical <italic>H. perforatum</italic> gel reduced pain.</p></abstract></article-meta></front><body><sec sec-type="results"><title>Results</title><p>Mean VAS with <italic>Hypericum</italic> was 2.1.</p></sec></body></article>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	try {
		const res = await searchEuropePmcFullText({ query: "fulltext:PMC13428512", limit: 1 });
		const rec = (res.results as Array<{ title: string; abstract: string; sections: Array<{ textSnippet: string }> }>)[0]!;
		assert.equal(rec.title, "Effect of Hypericum perforatum on Early Wound Healing");
		assert.equal(rec.abstract, "Topical H. perforatum gel reduced pain.");
		assert.match(rec.sections[0]!.textSnippet, /Mean VAS with Hypericum was 2\.1\./u);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("SESS-04 & SESS-06: quick-scan linter suppresses false-positive orphan/numeric warnings, strips raw R-IDs, decodes &apos;, and cleans trailing / venues", () => {
	const row = extractCanonicalRow(
		{ title: "Effect of St John&apos;s wort", venue: "ERCİYES ÜNİVERSİTESİ /", year: 2024 },
		"yoktez",
	);
	assert.equal(row.title, "Effect of St John's wort");
	assert.equal(row.venue, "ERCİYES ÜNİVERSİTESİ");
	assert.equal(isGenericVenue("PubMed Central"), true);

	const inventory = {
		slug: "kantaron-test",
		rawCount: 3,
		records: [
			{ recordId: "R1", title: "Pain Trial One", authors: ["A. Yazar"], year: 2024, venue: "Pain", doi: "10.1000/1", doiUrl: "https://doi.org/10.1000/1", sources: ["pubmed"], integrity: "clean" },
			{ recordId: "R2", title: "Unrelated Below Threshold", authors: ["B. Yazar"], year: 2020, venue: "Other", doi: "10.1000/2", doiUrl: "https://doi.org/10.1000/2", sources: ["openalex"], integrity: "clean" },
			{ recordId: "R3", title: "Background Thesis", authors: ["C. Yazar"], year: 2021, venue: "Uni", sources: ["yoktez"], integrity: "unknown" },
		],
		channelStats: [],
		queryLog: [],
	};
	const judgment = {
		schemaVersion: 1,
		title: "Kantaron Analizi",
		question: "Kantaron yağı ağrıyı azaltır mı?",
		scores: [{ recordId: "R1", relevance: 92, reason: "Doğrudan klinik çalışma" }],
		unscoredPolicy: "exclude_below_threshold",
		directAnswerBlocks: [{ text: "Ağrı skoru anlamlı düşmüştür (p<0.001). Etki kısa sürelidir.", recordIds: ["R1"] }],
		themes: [{ heading: "Lokal Etki", explanation: "Çalışmada %3 jel kullanıldı (R1).", recordIds: ["R1"], evidenceStrength: "orta" }],
		summaries: [{ recordId: "R1", summary: "Özet metni burada yer alır.", readingDepth: "full_text", methodology: "RCT", sampleOrSetting: "60 hasta", keyFindings: ["p<0.001"], caveat: "Küçük örneklem" }],
		takeaways: [{ text: "Lokal %3 jel ağrıyı düşürdü.", recordIds: ["R1"], evidenceLevel: "orta" }],
		limitations: ["Yazar (2024/R1): küçük örneklem."],
		readFullTextIds: ["R1", "R3"],
	};
	const rendered = renderQuickScanReport({ inventory: inventory as never, judgment: judgment as never, date: "2026-12-03" });
	assert.equal(rendered.lint.warnings.filter((w: { code: string }) => w.code === "W_LINT_UNCITED_NUMERIC").length, 0);
	assert.equal(rendered.lint.warnings.filter((w: { code: string }) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE").length, 0);
	assert.doesNotMatch(rendered.final, /\(2024\/R1\)/u);
	assert.doesNotMatch(rendered.final, /Hızlı tarama:.*R3/u);

	const explicitCiteLint = lintRenderedReport(
		"# R\n\n## Özet\n\nMetin [1].\n\n## Kaynakça\n\n1. A.\n2. B.\n",
		{ requireCitations: false },
	);
	assert.equal(explicitCiteLint.warnings.filter((w: { code: string }) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE").length, 0);
});

test("SESS-05 & SESS-07: OpenAlex match without DOI enriches cleanly and bilingual ranker prefers pain RCT over off-topic fish thesis", async () => {
	const rec = {
		recordId: "R1",
		title: "Farelerde Sarı Kantaron Yağının Deri Yarası İyileşmesi Üzerine Etkisi",
		authors: ["Cansu Kaya"],
		year: 2019,
		venue: null,
		doi: null,
		doiUrl: null,
		doiResolution: "unresolved",
		url: null,
		abstract: null,
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
		integrity: "unknown",
	} as never;
	const queryLog: Array<{ reason?: string }> = [];
	await resolveMissingDoisByCitation({
		records: [rec],
		totalMissing: 1,
		queryLog: queryLog as never,
		logReceipt: () => undefined,
		searchFn: async (p) => {
			if (p.source === "crossref") return { results: [] };
			return { results: [{ title: "Farelerde Sarı Kantaron Yağının Deri Yarası İyileşmesi Üzerine Etkisi", authors: ["Cansu Kaya"], year: 2019, url: "https://openalex.org/W123", venue: "AVESIS" }] };
		},
	});
	assert.match(queryLog[1]?.reason ?? "", /DOI\/PMID\/PMCID bulunmuyor/u);

	const ranked = rankDiscoveryRecords(
		[
			{
				recordId: "R_FISH",
				title: "Sarı Kantaron (Hypericum perforatum) Yağının Sazan Yavrularının Büyüme Performansı Üzerine Etkisi",
				abstract: "Sazan balığı yemlerine sarı kantaron yağı ilave edilmiştir.",
				sources: ["crossref"],
				studyDesign: "article",
			},
			{
				recordId: "R_RCT",
				title: "The Effect of St. John's Wort Oil (Hypericum perforatum L.) in Knee Osteoarthritis Pain",
				abstract: "Randomized controlled trial evaluating topical analgesic and pain relief outcomes.",
				sources: ["pubmed", "semanticscholar"],
				studyDesign: "rct",
			},
		],
		{
			topic: "kantaron yağının ağrı kesici etkisi var mı",
			turkishDirect: "kantaron yağı ağrı kesici etki",
			turkishSynonym: "sarı kantaron yağı analjezik etki",
			englishQuery: "Hypericum perforatum oil analgesic effect",
			extraEnglishQueries: ["St John's wort oil pain relief clinical trial"],
		},
	);
	assert.equal(ranked.ranked[0]?.recordId, "R_RCT");
});
