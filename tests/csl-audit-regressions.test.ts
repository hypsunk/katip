import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	CSL_STYLES,
	formatBibliography,
	formatCitationCluster,
	formatSingleReference,
	parseCslAuthorName,
	recordToCslItem,
	type CslJsonItem,
	type CslRecordInput,
} from "../scripts/lib/research/csl-formatter.mjs";
import {
	appendPunct,
	formatPageRange,
	getLocale,
	initializeGiven,
	renderApaBibliography,
	sanitizeItem,
} from "../scripts/lib/research/csl-renderers.mjs";
import { resolveCitekeysInMarkdown, type ReferenceLibraryEntry } from "../scripts/lib/research/reference-library.mjs";
import { renderScrapeOutputs, type ScrapeRecord } from "../scripts/lib/research/render-scrape.mjs";

describe("P1-1: appendPunct noktalama çakışmaları (.,” / .”, / .,)", () => {
	it("PubMed nokta sonlu başlıklarda IEEE en-US ve tr-TR için .,” veya .”, üretmez", () => {
		const pubmedRec: CslRecordInput = {
			id: "sonmez2024effect",
			type: "article-journal",
			title: "The Effect of St. John's Wort Oil in Knee Osteoarthritis: A Qualitative Study.",
			authors: ["D. Sönmez", "S. Taşcı"],
			year: 2024,
			venue: "Pain Management Nursing",
			volume: "25",
			issue: "2",
			pages: "e115-e125",
			doi: "10.1016/j.pmn.2023.12.002",
		};
		const ieeeEn = formatSingleReference(pubmedRec, { style: "ieee", locale: "en-US" });
		const ieeeTr = formatSingleReference(pubmedRec, { style: "ieee", locale: "tr-TR" });
		assert.doesNotMatch(ieeeEn, /\.,\u201D|\.\u201D,/u);
		assert.doesNotMatch(ieeeTr, /\.,\u201D|\.\u201D,/u);
		assert.ok(ieeeEn.includes("Qualitative Study.\u201D Pain Management Nursing"));
		assert.ok(ieeeTr.includes("Qualitative Study.\u201D Pain Management Nursing"));
	});

	it("IEEE standard ve yayıncısız İSNAD kayıtlarında ., çakışması üretmez; kısaltmalarda virgülü korur", () => {
		const stdRec: CslRecordInput = {
			id: "iso9001",
			type: "standard",
			title: "ISO 9001 Quality",
			authors: ["ISO"],
			genre: "Standard",
			publisherPlace: "Geneva",
			year: 2015,
		};
		const ieeeStd = formatSingleReference(stdRec, { style: "ieee", locale: "en-US" });
		assert.doesNotMatch(ieeeStd, /Geneva\.,/u);
		assert.ok(ieeeStd.includes("Geneva. 2015."));

		const draftRec: CslRecordInput = {
			id: "draft2025",
			type: "book",
			title: "Unpublished Draft.",
			authors: ["Ali Yılmaz"],
			year: 2025,
		};
		const isnadDraft = formatSingleReference(draftRec, { style: "isnad", locale: "tr-TR" });
		assert.doesNotMatch(isnadDraft, /Draft\.,/u);
		assert.ok(isnadDraft.includes("Unpublished Draft. 2025."));

		// Kısaltmalar (vd., et al., ed., bs.) sonrasındaki virgül korunmalı
		assert.equal(appendPunct("Demir vd.", ",", false), "Demir vd.,");
		assert.equal(appendPunct("Demir et al.", ",", true), "Demir et al.,");
		assert.equal(appendPunct("2nd ed.", ",", true), "2nd ed.,");
		assert.equal(appendPunct("\u201CTitle?\u201D", ",", true), "\u201CTitle?,\u201D");
	});
});

describe("P1-2: İSNAD çevrimiçi ilk yayın (cilt/sayı olmadan) yıl korunumu", () => {
	it("volume ve issue eksik article-journal ve article-magazine kayıtlarında (YYYY) üretir", () => {
		const onlineFirst: CslRecordInput = {
			id: "gregson20252024",
			type: "article-journal",
			title: "The 2024 UK clinical guideline for osteoporosis",
			authors: ["C. Gregson", "D. J. Armstrong", "C. Avgerinou"],
			year: 2025,
			venue: "Archives of Osteoporosis",
			doi: "10.1007/s11657-025-01588-3",
		};
		const isnad = formatSingleReference(onlineFirst, { style: "isnad", locale: "tr-TR" });
		assert.ok(isnad.includes("Archives of Osteoporosis (2025)"), `expected (2025) in: ${isnad}`);

		const mag: CslRecordInput = {
			id: "mag2026",
			type: "article-magazine",
			title: "Science Policy Outlook",
			authors: ["Ayşe Kaya"],
			year: 2026,
			venue: "Bilim ve Teknik",
		};
		assert.ok(formatSingleReference(mag, { style: "isnad", locale: "tr-TR" }).includes("Bilim ve Teknik (2026)"));
	});
});

describe("P1-3: editor aktarımı, 3+ editör birleştirme ve et-al ayrıştırması", () => {
	it("recordToCslItem editor/editors alanlarını korur ve APA 3+ bölüm editöründe çift & üretmez", () => {
		const editedBook: CslRecordInput = {
			id: "edbook2024",
			type: "book",
			title: "Modern Research Methods",
			editors: ["Jane Smith", "Mark Jones"],
			year: 2024,
			publisher: "Academic Press",
		};
		const cslBook = recordToCslItem(editedBook);
		assert.equal(cslBook.editor?.length, 2);

		const apaBook = formatSingleReference(editedBook, { style: "apa", locale: "en-US" });
		assert.match(apaBook, /^Smith, J\., & Jones, M\. \(Eds\.\)\. \(2024\)\. Modern Research Methods\. Academic Press\.$/u);

		const chapter3Eds: CslRecordInput = {
			id: "chap3eds",
			type: "chapter",
			title: "Deep Learning Foundations",
			authors: ["Ahmet Yılmaz"],
			editors: ["Jane Smith", "Mark Jones", "Kim Lee"],
			year: 2024,
			"container-title": "Big Handbook",
			pages: "10-30",
			publisher: "Springer",
		};
		const apaChap = formatSingleReference(chapter3Eds, { style: "apa", locale: "en-US" });
		assert.ok(apaChap.includes("In J. Smith, M. Jones, & K. Lee (Eds.), Big Handbook"), `got: ${apaChap}`);
		assert.doesNotMatch(apaChap, /&.*&/u);

		const directChap = renderApaBibliography([recordToCslItem(chapter3Eds)], "en-US")[0]!.text;
		assert.ok(directChap.includes("In J. Smith, M. Jones, & K. Lee (Eds.), Big Handbook"));

		// IEEE, Vancouver ve İSNAD editör desteği
		const ieeeChap = formatSingleReference(chapter3Eds, { style: "ieee", locale: "en-US" });
		assert.ok(ieeeChap.includes("J. Smith, M. Jones, and K. Lee, Eds."), `ieeeChap: ${ieeeChap}`);
		const ieeeEdBook = formatSingleReference(editedBook, { style: "ieee", locale: "en-US" });
		assert.ok(ieeeEdBook.includes("J. Smith and M. Jones, Eds.,"), `ieeeEdBook: ${ieeeEdBook}`);

		const vanChap = formatSingleReference(chapter3Eds, { style: "vancouver", locale: "en-US" });
		assert.ok(vanChap.includes("In: Smith J, Jones M, Lee K, editors. Big Handbook"), `vanChap: ${vanChap}`);
		const vanEdBook = formatSingleReference(editedBook, { style: "vancouver", locale: "en-US" });
		assert.ok(vanEdBook.includes("Smith J, Jones M, editors."), `vanEdBook: ${vanEdBook}`);

		const isnadChap = formatSingleReference(chapter3Eds, { style: "isnad", locale: "tr-TR" });
		assert.ok(isnadChap.includes("ed. Jane Smith vd."), `isnadChap: ${isnadChap}`);
	});

	it("disambiguateEtAlCounts 3+ editörlü yazar-yok eserleri de doğru ayrıştırır", () => {
		const edTeam1: CslRecordInput = {
			id: "ed1",
			type: "book",
			title: "Vol One",
			editors: ["Ahmet Yılmaz", "Ayşe Kaya", "Can Demir"],
			year: 2024,
			publisher: "Pub A",
		};
		const edTeam2: CslRecordInput = {
			id: "ed2",
			type: "book",
			title: "Vol Two",
			editors: ["Ahmet Yılmaz", "Fatma Çelik", "Ali Şahin"],
			year: 2024,
			publisher: "Pub B",
		};
		const cluster = formatCitationCluster([edTeam1, edTeam2], { style: "apa", locale: "tr-TR" });
		assert.equal(cluster, "(Yılmaz, Çelik, & Şahin, 2024; Yılmaz, Kaya, & Demir, 2024)");
	});

	it("article-journal üzerinde editor olsa bile APA seri biçimini korur", () => {
		const journalWithEd: CslRecordInput = {
			id: "jed2024",
			type: "article-journal",
			title: "Special Issue Study",
			authors: ["Ahmet Yılmaz"],
			editors: ["Zeynep Kaya"],
			year: 2024,
			venue: "Turkish Medical Journal",
			volume: "10",
			issue: "2",
			pages: "15-22",
		};
		const apa = formatSingleReference(journalWithEd, { style: "apa", locale: "tr-TR" });
		assert.ok(apa.includes("Turkish Medical Journal, 10(2), 15-22."), `got: ${apa}`);
		assert.doesNotMatch(apa, /\bİçinde\b/u);
	});
});

describe("P1-4: APA çoklu atıf kümesi birleştirme, 10+ yazar ayrıştırma ve >26 ek sıralama", () => {
	it("farklı 3+ yazarlı ekipleri aynı ilk yazarla yanlış birleştirmez; aynı ekibi birleştirir", () => {
		const teamA2020: CslRecordInput = {
			id: "t1",
			title: "A",
			authors: ["Ahmet Yılmaz", "Ayşe Kaya", "Can Demir"],
			year: 2020,
			venue: "J1",
		};
		const teamB2024: CslRecordInput = {
			id: "t2",
			title: "B",
			authors: ["Ahmet Yılmaz", "Fatma Çelik", "Ali Şahin"],
			year: 2024,
			venue: "J2",
		};
		const teamA2024: CslRecordInput = {
			id: "t3",
			title: "C",
			authors: ["Ahmet Yılmaz", "Ayşe Kaya", "Can Demir"],
			year: 2024,
			venue: "J3",
		};
		assert.equal(
			formatCitationCluster([teamA2020, teamB2024], { style: "apa", locale: "tr-TR" }),
			"(Yılmaz vd., 2020; Yılmaz vd., 2024)",
		);
		assert.equal(
			formatCitationCluster([teamA2020, teamA2024], { style: "apa", locale: "tr-TR" }),
			"(Yılmaz vd., 2020, 2024)",
		);
	});

	it("12 yazarlı ve ilk 10 yazarı ortak iki eseri pass < 8 sınırı olmadan ayrıştırır", () => {
		const shared = Array.from({ length: 10 }, (_, i) => `First${i + 1} Shared${i + 1}`);
		const p1: CslRecordInput = {
			id: "p12a",
			title: "Paper A",
			authors: [...shared, "Alice Alpha", "Bob Gamma"],
			year: 2024,
			venue: "Science",
		};
		const p2: CslRecordInput = {
			id: "p12b",
			title: "Paper B",
			authors: [...shared, "Carol Beta", "Dan Delta"],
			year: 2024,
			venue: "Science",
		};
		const cluster = formatCitationCluster([p1, p2], { style: "apa", locale: "en-US" });
		assert.ok(cluster.includes("Alpha, & Gamma, 2024"), `expected full disambiguation in: ${cluster}`);
		assert.ok(cluster.includes("Beta, & Delta, 2024"), `expected full disambiguation in: ${cluster}`);
		assert.ok(cluster.includes("; "), "distinct 12-author teams must not collapse");
	});

	it(">26 aynı yazar/yıl eserinde aa/ab eklerini z sonrasına sıralar", () => {
		const items: CslRecordInput[] = Array.from({ length: 28 }, (_, i) => ({
			id: `y-${String(i).padStart(2, "0")}`,
			title: `Title ${String(i).padStart(2, "0")}`,
			authors: ["Ahmet Yılmaz"],
			year: 2024,
			venue: "Journal",
		}));
		const cluster = formatCitationCluster(items, { style: "apa", locale: "tr-TR" });
		const idxB = cluster.indexOf("2024b");
		const idxZ = cluster.indexOf("2024z");
		const idxAA = cluster.indexOf("2024aa");
		const idxAB = cluster.indexOf("2024ab");
		assert.ok(idxB > 0 && idxZ > idxB && idxAA > idxZ && idxAB > idxAA, `bad suffix order: ${cluster}`);
	});
});

describe("P1-5: Türkçe büyük/küçük harf katlama ve TAMAMI BÜYÜK adlar / kimlikler", () => {
	it("TAMAMI BÜYÜK Türkçe kurumsal yazarları kişi adı olarak parçalamaz", () => {
		assert.deepEqual(parseCslAuthorName("SAĞLIK BAKANLIĞI"), { literal: "SAĞLIK BAKANLIĞI" });
		assert.deepEqual(parseCslAuthorName("ANKARA ÜNİVERSİTESİ"), { literal: "ANKARA ÜNİVERSİTESİ" });
		assert.deepEqual(parseCslAuthorName("TÜBİTAK ULAKBİM"), { literal: "TÜBİTAK ULAKBİM" });
		assert.deepEqual(parseCslAuthorName("WORLD HEALTH ORGANIZATION"), { literal: "WORLD HEALTH ORGANIZATION" });
	});

	it("TAMAMI BÜYÜK Türkçe ön adları harf harf patlatmaz ve 'Ali CAN' biçimini ters çevirmez", () => {
		assert.deepEqual(parseCslAuthorName("ALİ YILMAZ"), { family: "YILMAZ", given: "ALİ" });
		assert.deepEqual(parseCslAuthorName("ECE NUR KAYA"), { family: "KAYA", given: "ECE NUR" });
		assert.deepEqual(parseCslAuthorName("İSA DEMİR"), { family: "DEMİR", given: "İSA" });
		assert.deepEqual(parseCslAuthorName("Ali CAN"), { family: "CAN", given: "Ali" });

		assert.match(
			formatSingleReference({ title: "T", authors: ["ALİ YILMAZ"], year: 2024, venue: "V" }, { style: "apa" }),
			/^YILMAZ, A\. \(2024\)/u,
		);
		assert.match(
			formatSingleReference({ title: "T", authors: ["ECE NUR KAYA"], year: 2024, venue: "V" }, { style: "apa" }),
			/^KAYA, E\. N\. \(2024\)/u,
		);
		assert.match(
			formatSingleReference({ title: "T", authors: ["İSA DEMİR"], year: 2024, venue: "V" }, { style: "apa" }),
			/^DEMİR, İ\. \(2024\)/u,
		);
		assert.match(
			formatSingleReference({ title: "T", authors: ["Ali CAN"], year: 2024, venue: "V" }, { style: "apa" }),
			/^CAN, A\. \(2024\)/u,
		);
		assert.equal(initializeGiven("ALİ", true), "A.");
		assert.equal(initializeGiven("ECE NUR", true), "E. N.");
		assert.equal(initializeGiven("İSA", true), "İ.");
	});

	it("APA baş harf ayrıştırması, indexMap araması ve kimlik tekilleştirmesi Türkçe I/ı ve İ/i uyumludur", () => {
		const isik1: CslRecordInput = { id: "i1", title: "A", authors: ["Ali IŞIK"], year: 2024, venue: "V" };
		const isik2: CslRecordInput = { id: "i2", title: "B", authors: ["Veli Işık"], year: 2024, venue: "V" };
		const isikCluster = formatCitationCluster([isik1, isik2], { style: "apa", locale: "tr-TR" });
		assert.ok(isikCluster.includes("A. IŞIK") && isikCluster.includes("V. Işık"), `got: ${isikCluster}`);

		const ibo1: CslRecordInput = { id: "ib1", title: "A", authors: ["İbrahim Yılmaz"], year: 2024, venue: "V" };
		const ibo2: CslRecordInput = { id: "ib2", title: "B", authors: ["ibrahim Yılmaz"], year: 2025, venue: "V" };
		const iboCluster = formatCitationCluster([ibo1, ibo2], { style: "apa", locale: "tr-TR" });
		assert.equal(iboCluster, "(Yılmaz, 2024, 2025)");

		assert.equal(
			formatCitationCluster([{ id: "İzmir2024" }], { style: "numeric", indexMap: { izmir2024: 7 } }),
			"[7]",
		);
		assert.equal(
			formatCitationCluster([{ id: "IŞIK2024" }], { style: "numeric", indexMap: { ışık2024: 9 } }),
			"[9]",
		);
		assert.equal(
			formatCitationCluster([{ id: "ISO2024" }], { style: "numeric", indexMap: { iso2024: 5 } }),
			"[5]",
		);

		const deduped = formatBibliography(
			[
				{ id: "İzmir1", title: "First", authors: ["Ali Yılmaz"], year: 2024 },
				{ id: "izmir1", title: "Duplicate", authors: ["Ali Yılmaz"], year: 2024 },
			],
			{ style: "apa", locale: "tr-TR" },
		);
		assert.equal(deduped.entries.length, 1);
	});
});

describe("P1-6, P1-7, P1-8: Vancouver sayfa kolonu, numeric kısmi indexMap, number vs issue", () => {
	it("Vancouver yıl/cilt/sayı yokken başa kaçak :10-20 koymaz", () => {
		const pageOnly: CslRecordInput = {
			id: "noyear",
			type: "article-journal",
			title: "No Year Journal",
			authors: ["Ahmet Yılmaz"],
			venue: "Med J",
			pages: "10-20",
		};
		const van = formatSingleReference(pageOnly, { style: "vancouver", locale: "tr-TR" });
		assert.doesNotMatch(van, /\s:10-20/u);
		assert.ok(van.includes("10-20"), `expected page range in: ${van}`);
	});

	it("formatNumericCluster kısmi indexMap çakışmasında eşlenmiş öğeyi düşürmez", () => {
		const out = formatCitationCluster([{ id: "u1" }, { id: "m1" }], {
			style: "numeric",
			indexMap: { m1: 1 },
		});
		assert.equal(out, "[2, 1]");
	});

	it("report ve patent türlerinde rec.number alanını item.issue ile karıştırmaz", () => {
		const report: CslRecordInput = {
			id: "rep42",
			type: "report",
			title: "Ulusal Rapor",
			authors: ["Ahmet Yılmaz"],
			number: "TR-42",
			year: 2024,
			publisher: "TÜBİTAK",
		};
		const cslRep = recordToCslItem(report);
		assert.equal(cslRep.number, "TR-42");
		assert.equal(cslRep.issue, undefined);

		const apaRep = formatSingleReference(report, { style: "apa", locale: "tr-TR" });
		assert.doesNotMatch(apaRep, /\b(?:Sayı|Issue)\s+TR-42\b/u);
		assert.ok(apaRep.includes("(TR-42)"), `apaRep: ${apaRep}`);

		const ieeeRep = formatSingleReference(report, { style: "ieee", locale: "en-US" });
		assert.ok(ieeeRep.includes("TR-42"), `ieeeRep: ${ieeeRep}`);

		const patent: CslRecordInput = {
			id: "pat1",
			type: "patent",
			title: "Optical Sensor",
			authors: ["Jane Doe"],
			number: "US123456",
			year: 2024,
		};
		const ieeePat = formatSingleReference(patent, { style: "ieee", locale: "en-US" });
		assert.ok(ieeePat.includes("US123456"), `ieeePat: ${ieeePat}`);
		assert.doesNotMatch(ieeePat, /\bno\.\s+US123456\b/u);

		// BibTeX @article uyumluluğu: article-journal'da number → issue
		const articleWithNumber = recordToCslItem({
			id: "art1",
			type: "article-journal",
			title: "Journal Paper",
			authors: ["Ahmet Yılmaz"],
			venue: "Journal",
			volume: "5",
			number: "3",
			year: 2024,
		});
		assert.equal(articleWithNumber.issue, "3");
	});
});

describe("P1-9: reference-library ve render-scrape çağıran hataları", () => {
	it("reference-library 2+ noktalı virgüllü bölümde lokatör virgülünü korur ve [-@key] yazar gizler", () => {
		const entries: ReferenceLibraryEntry[] = [
			{ citekey: "yilmaz2024", title: "Birinci", authors: ["Ahmet Yılmaz"], year: 2024, venue: "V1", type: "article-journal" },
			{ citekey: "kaya2023", title: "İkinci", authors: ["Zeynep Kaya", "Can Demir"], year: 2023, venue: "V2", type: "article-journal" },
		];
		const multi = resolveCitekeysInMarkdown(
			"Kanıtlar [@yilmaz2024, s. 12; @kaya2023, ss. 22-25] ile uyumludur.",
			entries,
			{ style: "apa", locale: "tr-TR", appendBibliography: false },
		);
		assert.equal(multi.markdown, "Kanıtlar (Yılmaz, 2024, s. 12; Kaya & Demir, 2023, ss. 22-25) ile uyumludur.");

		const suppressApa = resolveCitekeysInMarkdown(
			"Yılmaz [-@yilmaz2024] ve ayrıca [-@yilmaz2024, s. 18] belirtmiştir.",
			entries,
			{ style: "apa", locale: "tr-TR", appendBibliography: false },
		);
		assert.equal(suppressApa.markdown, "Yılmaz (2024) ve ayrıca (2024, s. 18) belirtmiştir.");

		const suppressIsnad = resolveCitekeysInMarkdown(
			"Yılmaz [-@yilmaz2024] vurgular.",
			entries,
			{ style: "isnad", locale: "tr-TR", appendBibliography: false },
		);
		assert.equal(suppressIsnad.markdown, "Yılmaz (2024) vurgular.");
	});

	it("render-scrape mevcut rec.id varken dahi toplu 2024a/2024b yıl eklerini korur", () => {
		const records: (ScrapeRecord & { id: string })[] = [
			{
				id: "W-EXISTING-1",
				title: "Alpha Study",
				authors: ["Ahmet Yılmaz"],
				year: 2024,
				venue: "Test Journal",
				type: "article-journal",
				doi: "10.1000/a1",
				doiUrl: "https://doi.org/10.1000/a1",
				arxivId: null,
				pmid: null,
				pmcid: null,
				abstract: "First.",
				url: "https://example.org/1",
				sources: ["openalex"],
			},
			{
				id: "W-EXISTING-2",
				title: "Beta Study",
				authors: ["Ahmet Yılmaz"],
				year: 2024,
				venue: "Test Journal",
				type: "article-journal",
				doi: "10.1000/a2",
				doiUrl: "https://doi.org/10.1000/a2",
				arxivId: null,
				pmid: null,
				pmcid: null,
				abstract: "Second.",
				url: "https://example.org/2",
				sources: ["openalex"],
			},
		];
		const out = renderScrapeOutputs({
			slug: "scrape-id-test",
			topic: "Test",
			date: "2026-12-08",
			queries: { turkishDirect: "test", turkishSynonym: null, englishDirect: "test", englishSynonym: null },
			scopeRows: [{ label: "OpenAlex", query: "test", status: "ok", returned: 2 }],
			records,
			provenanceRows: [],
			citationStyle: "apa",
			locale: "tr-TR",
		});
		assert.ok(out.report.includes("(2024a)"), "expected 2024a suffix in scrape bibliography");
		assert.ok(out.report.includes("(2024b)"), "expected 2024b suffix in scrape bibliography");
	});
});

describe("P2: ReDoS, ad son ekleri/parçacıkları, PubMed, tarihler, Roman cilt ve düşmanca girdiler", () => {
	it("formatPageRange doğrusal O(n) sürede çalışır ve 105-4 aralığını geriye doğru 105-104 genişletmez", () => {
		const locEn = getLocale("en-US");
		const start = performance.now();
		const res = formatPageRange(" ".repeat(40_000), locEn, true);
		const elapsed = performance.now() - start;
		assert.equal(res.length, 40_000);
		assert.ok(elapsed < 100, `expected linear formatPageRange (<100ms), took ${elapsed.toFixed(1)}ms`);

		assert.equal(formatPageRange("105-4", locEn, true), "105\u20134");
		assert.equal(formatPageRange("105-8", locEn, true), "105\u2013108");
		assert.equal(formatPageRange("10 - 20, 30 - 40", locEn, false), "10\u201320, 30\u201340");
	});

	it("ad son eklerini (Jr., III), CSL parçacıklarını ve PubMed 'Miller P D' biçimini doğru ayrıştırır ve biçimlendirir", () => {
		assert.deepEqual(parseCslAuthorName("Martin Luther King Jr."), {
			family: "King",
			given: "Martin Luther",
			suffix: "Jr.",
		});
		assert.deepEqual(parseCslAuthorName("King, Martin Luther, Jr."), {
			family: "King",
			given: "Martin Luther",
			suffix: "Jr.",
		});
		assert.deepEqual(parseCslAuthorName("John Smith III"), {
			family: "Smith",
			given: "John",
			suffix: "III",
		});
		assert.deepEqual(parseCslAuthorName("Miller P D"), {
			family: "Miller",
			given: "P D",
		});
		assert.deepEqual(
			parseCslAuthorName({ family: "Waals", given: "Johannes", "non-dropping-particle": "van der", suffix: "Jr." }),
			{ family: "Waals", given: "Johannes", "non-dropping-particle": "van der", suffix: "Jr." },
		);
		assert.deepEqual(
			parseCslAuthorName({ family: "Beethoven", given: "Ludwig", "dropping-particle": "van" }),
			{ family: "Beethoven", given: "Ludwig", "dropping-particle": "van" },
		);

		const kingApa = formatSingleReference(
			{ title: "Stride Toward Freedom", authors: ["Martin Luther King Jr."], year: 1958, type: "book", publisher: "Harper" },
			{ style: "apa", locale: "en-US" },
		);
		assert.match(kingApa, /^King, M\. L\., Jr\. \(1958\)\./u);

		const millerApa = formatSingleReference(
			{ title: "Active Trial", authors: ["Miller P D"], year: 2016, venue: "JAMA" },
			{ style: "apa", locale: "en-US" },
		);
		assert.match(millerApa, /^Miller, P\. D\. \(2016\)\./u);

		const beethovenApa = formatSingleReference(
			{
				title: "Symphony",
				authors: [{ family: "Beethoven", given: "Ludwig", "dropping-particle": "van" }],
				year: 1824,
				type: "book",
				publisher: "Schott",
			},
			{ style: "apa", locale: "en-US" },
		);
		assert.match(beethovenApa, /^Beethoven, L\. van\. \(1824\)\./u);
	});

	it("tarih aralıkları, in press / status, mevsimler, MÖ negatif yıllar ve geçersiz date-parts kenar durumlarını işler", () => {
		const rangeApa = formatSingleReference(
			{ title: "Multi-Year Work", authors: ["Ahmet Yılmaz"], issued: { "date-parts": [[2020], [2022]] }, type: "book", publisher: "Pub" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(rangeApa.includes("(2020\u20132022)"), `rangeApa: ${rangeApa}`);

		const rangeLiteralApa = formatSingleReference(
			{ title: "Literal Range", authors: ["Ahmet Yılmaz"], issued: { literal: "2020-2022" }, type: "book", publisher: "Pub" },
			{ style: "apa", locale: "tr-TR" },
		);
		assert.ok(rangeLiteralApa.includes("(2020-2022)"), `rangeLiteralApa: ${rangeLiteralApa}`);

		const inPressLit = formatSingleReference(
			{ title: "Upcoming Paper", authors: ["Ahmet Yılmaz"], issued: { literal: "in press" }, venue: "J" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(inPressLit.includes("(in press)"), `inPressLit: ${inPressLit}`);

		const inPressStatus = formatSingleReference(
			{ title: "Status Paper", authors: ["Ahmet Yılmaz"], status: "in press", venue: "J" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(inPressStatus.includes("(in press)"), `inPressStatus: ${inPressStatus}`);

		const seasonMag = formatSingleReference(
			{ title: "Seasonal Essay", authors: ["Jane Doe"], issued: { "date-parts": [[2024]], season: 1 }, type: "article-magazine", venue: "Quarterly" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(seasonMag.includes("(2024, Spring)"), `seasonMag: ${seasonMag}`);

		const bceEn = formatSingleReference(
			{ title: "Republic", authors: ["Plato"], issued: { "date-parts": [[-380]] }, type: "book", publisher: "Athens" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(bceEn.includes("(380 BCE)"), `bceEn: ${bceEn}`);
		const bceTr = formatSingleReference(
			{ title: "Devlet", authors: ["Platon"], issued: { "date-parts": [[-380]] }, type: "book", publisher: "Atina" },
			{ style: "apa", locale: "tr-TR" },
		);
		assert.ok(bceTr.includes("(M.Ö. 380)"), `bceTr: ${bceTr}`);

		// Geçersiz date-parts: issued null'a düşmeli → İSNAD ts., APA Retrieved ... from üretmeli
		const invalidDateRec: CslRecordInput = {
			id: "inv1",
			type: "webpage",
			title: "Broken Date Page",
			authors: ["Ahmet Yılmaz"],
			issued: { "date-parts": [["invalid"]] },
			accessed: "2025-03-10",
			url: "https://example.org/broken",
		};
		assert.equal(recordToCslItem(invalidDateRec).issued, undefined);
		const apaInvalid = formatSingleReference(invalidDateRec, { style: "apa", locale: "en-US" });
		assert.ok(apaInvalid.includes("(n.d.)") && apaInvalid.includes("Retrieved March 10, 2025, from https://example.org/broken"), `apaInvalid: ${apaInvalid}`);

		const invalidBook: CslRecordInput = {
			id: "inv2",
			type: "book",
			title: "No Valid Year Book",
			authors: ["Ahmet Yılmaz"],
			issued: { "date-parts": [["invalid"]] },
			publisher: "Pub",
		};
		const isnadInvalid = formatSingleReference(invalidBook, { style: "isnad", locale: "tr-TR" });
		assert.ok(isnadInvalid.includes("ts."), `isnadInvalid: ${isnadInvalid}`);
	});

	it("Roman cilt (IV), yayıncısız İSNAD baskı/tez türü, düşmanca girdiler (döngüsel, BigInt, null, [42]) güvenli işlenir", () => {
		const romanBook = formatSingleReference(
			{ title: "Collected Works", authors: ["Jane Doe"], year: 2020, type: "book", volume: "IV", publisher: "Oxford" },
			{ style: "apa", locale: "en-US" },
		);
		assert.ok(romanBook.includes("Collected Works: IV"), `romanBook: ${romanBook}`);

		const isnadNoPubBook = formatSingleReference(
			{ title: "Baskılı Kitap", authors: ["Ali Yılmaz"], year: 2024, type: "book", edition: "2" },
			{ style: "isnad", locale: "tr-TR" },
		);
		assert.ok(isnadNoPubBook.includes("2. Basım"), `isnadNoPubBook: ${isnadNoPubBook}`);

		const isnadNoPubThesis = formatSingleReference(
			{ title: "Tez Başlığı", authors: ["Ali Yılmaz"], year: 2024, type: "thesis", genre: "Doktora Tezi" },
			{ style: "isnad", locale: "tr-TR" },
		);
		assert.ok(isnadNoPubThesis.includes("Doktora Tezi"), `isnadNoPubThesis: ${isnadNoPubThesis}`);

		// Döngüsel nesne ve BigInt içeren issued
		const circularIssued: Record<string, unknown> = { "date-parts": [[2024]] };
		circularIssued.self = circularIssued;
		const cycRef = formatSingleReference(
			{ title: "Cyclic", authors: ["Ahmet Yılmaz"], issued: circularIssued as CslRecordInput["issued"] },
			{ style: "apa" },
		);
		assert.ok(cycRef.includes("(2024)"));

		const bigIntRef = formatSingleReference(
			{ title: "BigInt Year", authors: ["Ahmet Yılmaz"], issued: { "date-parts": [[2025n as unknown as number]] } },
			{ style: "apa" },
		);
		assert.ok(bigIntRef.includes("(2025)"));

		// sanitizeItem(null)
		const safeNull = sanitizeItem(null as unknown as CslJsonItem);
		assert.equal(safeNull.type, "document");
		assert.deepEqual(safeNull.author, []);

		// Sayısal yazar girdileri ([42]) elenir
		const numAuthorItem = recordToCslItem({
			title: "Numeric Author Test",
			authors: [42 as unknown as string, "Ahmet Yılmaz"],
			year: 2024,
		});
		assert.deepEqual(numAuthorItem.author, [{ family: "Yılmaz", given: "Ahmet" }]);
		assert.equal(parseCslAuthorName(42 as unknown as string), null);
	});
});

describe("Gerçek çıktı JSON dosyaları doğrulaması (salt-okunur)", () => {
	it("C:\\Users\\ozi_t\\outputs\\*.json mevcutsa tüm stillerde noktalama çakışması ve kayıp yıl olmadan biçimlenir", () => {
		const outDir = "C:/Users/ozi_t/outputs";
		if (!existsSync(outDir)) return;
		const jsonFiles = readdirSync(outDir).filter((f) => f.endsWith(".json"));
		if (jsonFiles.length === 0) return;

		for (const file of jsonFiles) {
			const data = JSON.parse(readFileSync(join(outDir, file), "utf8")) as CslJsonItem[];
			if (!Array.isArray(data) || data.length === 0) continue;
			for (const style of CSL_STYLES) {
				for (const locale of ["tr-TR", "en-US"] as const) {
					const bib = formatBibliography(data, { style, locale });
					assert.equal(bib.entries.length, data.length, `${file} ${style} ${locale} entry count`);
					for (const entry of bib.entries) {
						assert.doesNotMatch(entry.text, /\.,\u201D|\.\u201D,/u, `${file} ${style} ${locale} [${entry.id}]`);
						assert.doesNotMatch(entry.text, /\s:\d/u, `${file} ${style} ${locale} [${entry.id}]`);
						const orig = data.find((r) => r.id === entry.id);
						const origYear = orig?.issued?.["date-parts"]?.[0]?.[0];
						if (origYear != null) {
							assert.ok(entry.text.includes(String(origYear)), `${file} ${style} ${locale} [${entry.id}] missing ${origYear}`);
						}
					}
				}
			}
		}
	});
});
