import assert from "node:assert/strict";
import test from "node:test";

import { SEMANTIC_SCHOLAR_FIELDS } from "../extensions/research-tools/databases/science-database-http.js";
import {
	dedupeCanonicalRecords,
	enrichSourcesFromInventory,
	extractCanonicalRow,
	normalizeTitle,
	renderCoverageTableMarkdown,
	renderQueryLogMarkdown,
	renderQuickScanReport,
	TOPIC_CHANNELS,
	verifyMetadataMatch,
} from "../scripts/lib/research/index.mjs";

test("extractCanonicalRow heterojen adaptör kayıtlarını normalleştirir", () => {
	const oa = extractCanonicalRow(
		{
			title: "Örnek Açık Erişim Çalışma",
			publicationYear: 2025,
			doi: "https://doi.org/10.1038/S41598-025-17505-0",
			source: { displayName: "Scientific Reports" },
			authors: [{ name: "Ada Lovelace" }, { name: "Ali Veli" }],
			bestOaPdfUrl: "https://example.org/oa.pdf",
			isRetracted: false,
			citedByCount: 14,
		},
		"openalex",
	);
	assert.equal(oa.doi, "10.1038/s41598-025-17505-0");
	assert.equal(oa.year, 2025);
	assert.equal(oa.venue, "Scientific Reports");
	assert.deepEqual(oa.authors, ["Ada Lovelace", "Ali Veli"]);
	assert.equal(oa.openAccessPdf, "https://example.org/oa.pdf");
	assert.equal(oa.citationCount, 14);
	assert.equal(oa.doiResolution, "existing");

	const epmc = extractCanonicalRow(
		{
			title: "Klinik Ön Baskı",
			pubYear: 2026,
			pmid: "40253594",
			journalTitle: "Annals of Medicine",
			authorString: "Gupta A, Maffulli N",
			isRetracted: true,
		},
		"europepmc",
	);
	assert.equal(epmc.pmid, "40253594");
	assert.equal(epmc.year, 2026);
	assert.deepEqual(epmc.authors, ["Gupta A", "Maffulli N"]);
	assert.equal(epmc.integrity, "retracted");
	assert.equal(epmc.doiResolution, "unresolved");
});

test("dedupeCanonicalRecords çoklu kimlikleri birleştirir ve eşleşen ön baskıları hakemli yayına indirger", () => {
	const s2 = extractCanonicalRow(
		{
			title: "UC-II Clinical Trial",
			year: 2025,
			doi: "10.1038/s41598-025-17505-0",
			pmid: "40897777",
			authors: ["V. Yuenyongviwat"],
			citationCount: 20,
		},
		"semanticscholar",
	);
	const pubmedOnlyPmid = extractCanonicalRow(
		{
			title: "UC-II Clinical Trial",
			pubYear: 2025,
			pmid: "40897777",
			journalTitle: "Scientific Reports",
			authors: ["Yuenyongviwat V"],
		},
		"pubmed",
	);
	const preprint = extractCanonicalRow(
		{
			title: "UC-II Clinical Trial",
			year: 2024,
			doi: "10.1101/2024.09.01.999999",
			authors: ["V. Yuenyongviwat"],
		},
		"medrxiv",
		"europepmc",
	);
	const publishedSameAuthorYear = extractCanonicalRow(
		{
			title: "UC-II Clinical Trial",
			year: 2025,
			doi: "10.1038/s41598-025-17505-0",
			authors: ["V. Yuenyongviwat"],
		},
		"doaj",
	);
	const preprintDifferentYear = extractCanonicalRow(
		{
			title: "UC-II Clinical Trial",
			year: 2025,
			doi: "10.1101/2025.01.01.888888",
			authors: ["V. Yuenyongviwat"],
		},
		"biorxiv",
		"europepmc",
	);

	const { records, duplicates, preprintsCollapsed } = dedupeCanonicalRecords([
		s2,
		pubmedOnlyPmid,
		preprint,
		publishedSameAuthorYear,
		preprintDifferentYear,
	]);

	// Hakemli kayıt (s2 + pubmed + doaj) birincil kalır; eşleşen iki ön baskı
	// bu hakemli kayda indirgenir ve preprintOfDoi + preprintVersions içinde korunur.
	assert.equal(preprintsCollapsed, 2);
	assert.equal(duplicates, 4);
	assert.equal(records.length, 1);
	assert.equal(records[0]!.recordId, "R1");
	assert.equal(records[0]!.doi, "10.1038/s41598-025-17505-0");
	assert.equal(records[0]!.venue, "Scientific Reports");
	assert.equal(records[0]!.year, 2025);
	assert.equal(records[0]!.isPreprint, false);
	assert.deepEqual(records[0]!.sources, ["semanticscholar", "pubmed", "doaj", "biorxiv", "medrxiv"]);
	assert.equal(records[0]!.preprintOfDoi, "10.1101/2025.01.01.888888");
	assert.equal(records[0]!.preprintVersions?.length, 2);
	assert.deepEqual(
		records[0]!.preprintVersions?.map((v) => v.doi),
		["10.1101/2025.01.01.888888", "10.1101/2024.09.01.999999"],
	);

	// collapsePreprints: false seçeneği ön baskıları ayrı tutup ilişkilendirmeyi korur.
	const uncollapsed = dedupeCanonicalRecords(
		[s2, pubmedOnlyPmid, preprint, publishedSameAuthorYear, preprintDifferentYear],
		{ collapsePreprints: false },
	);
	assert.equal(uncollapsed.preprintsCollapsed, 0);
	assert.equal(uncollapsed.duplicates, 2);
	assert.equal(uncollapsed.records.length, 3);
	const linkedPreprint = uncollapsed.records.find((item) => item.doi === "10.1101/2025.01.01.888888");
	assert.ok(linkedPreprint);
	assert.equal(linkedPreprint.publishedVersionDoi, "10.1038/s41598-025-17505-0");
});

test("verifyMetadataMatch başlık, ilk yazar ve yıl uyumunu doğrular", () => {
	const target = {
		title: "Efficacy of undenatured type II collagen in knee osteoarthritis",
		authors: ["Lugo JP"],
		year: 2016,
	};

	const exact = verifyMetadataMatch(
		{
			title: "Efficacy of undenatured type II collagen in knee osteoarthritis",
			authors: ["James P. Lugo", "Zainulabedin M. Saiyed"],
			year: 2016,
		},
		target,
	);
	assert.equal(exact.matched, true);

	const oneYearShift = verifyMetadataMatch(
		{
			title: "Efficacy of undenatured type II collagen in knee osteoarthritis",
			authors: ["Lugo JP"],
			year: 2015,
		},
		target,
	);
	assert.equal(oneYearShift.matched, true);

	const twoYearShift = verifyMetadataMatch(
		{
			title: "Efficacy of undenatured type II collagen in knee osteoarthritis",
			authors: ["Lugo JP"],
			year: 2012,
		},
		target,
	);
	assert.equal(twoYearShift.matched, false);

	const wrongAuthor = verifyMetadataMatch(
		{
			title: "Efficacy of undenatured type II collagen in knee osteoarthritis",
			authors: ["Demir E"],
			year: 2016,
		},
		target,
	);
	assert.equal(wrongAuthor.matched, false);

	const wrongTitle = verifyMetadataMatch(
		{
			title: "Completely unrelated cardiac trial",
			authors: ["Lugo JP"],
			year: 2016,
		},
		target,
	);
	assert.equal(wrongTitle.matched, false);
});

test("renderCoverageTableMarkdown ve renderQueryLogMarkdown tüm kanalları ve kaçışları üretir", () => {
	const coverageMd = renderCoverageTableMarkdown([
		{ channel: "semanticscholar", status: "ok", returned: 8, totalCount: 57, detail: "" },
		{ channel: "unpaywall", status: "blocked", returned: null, detail: "UNPAYWALL_EMAIL ayarlanmamış" },
	]);
	assert.match(coverageMd, /\| Semantic Scholar \| başarılı \| 8 \(toplam 57\) \|/u);
	assert.match(coverageMd, /\| Unpaywall \(DOI\) \| blocked · UNPAYWALL_EMAIL ayarlanmamış \| — \|/u);
	assert.match(coverageMd, /\| alphaXiv \| n\/a/u);

	const queryMd = renderQueryLogMarkdown([
		{
			stage: "keşif",
			source: "biorxiv",
			query: "A | B\nsorgu",
			status: "empty",
			returned: 0,
			used: 0,
			reason: "sonuç yok",
			effectiveSource: "europepmc",
		},
	]);
	assert.match(queryMd, /\| keşif \| biorxiv → europepmc \| A \\\| B sorgu \| empty \| 0 \| 0 \| sonuç yok \|/u);
});

test("normalizeTitle Türkçe stopwordleri eler, mergeRecordInto daha uzun başlığı yükseltir ve enrichSourcesFromInventory yazar/DOI ekler", () => {
	assert.equal(normalizeTitle("Kediler için tüy sağlığı üzerine çalışma"), normalizeTitle("Kediler tüy sağlığı çalışma"));

	const shortTitle = extractCanonicalRow({ title: "Kısa başlık", doi: "10.1000/x1" }, "pubmed");
	const fullTitle = extractCanonicalRow({ title: "Kısa başlık: tam ve genişletilmiş başlık", doi: "10.1000/x1" }, "openalex");
	const merged = dedupeCanonicalRecords([shortTitle, fullTitle]);
	assert.equal(merged.records.length, 1);
	assert.equal(merged.records[0]?.title, "Kısa başlık: tam ve genişletilmiş başlık");

	const sources: Array<{
		id: string;
		title: string;
		url: string;
		integrity: string;
		authors?: string[];
		year?: number | null;
	}> = [
		{ id: "s1", title: "Kısa başlık: tam ve genişletilmiş başlık", url: "https://doi.org/10.1000/x1", integrity: "unknown" },
	];
	const enriched = enrichSourcesFromInventory(
		sources,
		{
			schemaVersion: 1,
			slug: "x",
			topic: "x",
			createdAt: "2026-11-21T10:00:00Z",
			updatedAt: "2026-11-21T10:00:00Z",
			queries: { englishQuery: "x", turkishDirect: "x", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [],
			queryLog: [],
			rawCount: 1,
			duplicates: 0,
			records: [
				{
					...fullTitle,
					authors: ["Yılmaz, A."],
					year: 2025,
					venue: "Vet Dergi",
					integrity: "clean",
				},
			],
		},
	);
	assert.deepEqual(enriched[0]?.authors, ["Yılmaz, A."]);
	assert.equal(enriched[0]?.year, 2025);
	assert.equal(enriched[0]?.integrity, "clean");
});

test("renderCoverageTableMarkdown 20 konu kanalını Türkçe etiket ve blocked durumuyla üretir, eski 18 kanallı girdide çalışmayan genişletilmiş kanalları gizler", () => {
	const legacyMd = renderCoverageTableMarkdown([
		{ channel: "semanticscholar", status: "ok", returned: 5, totalCount: 10, detail: "" },
	]);
	assert.match(legacyMd, /\| Crossref \| n\/a/u);
	assert.doesNotMatch(legacyMd, /ULAKBİM Harman/u);
	assert.doesNotMatch(legacyMd, /ClinicalTrials\.gov/u);
	assert.doesNotMatch(legacyMd, /DBLP/u);

	const full20Stats = TOPIC_CHANNELS.map((channel) => {
		if (channel === "dblp") {
			return { channel, status: "blocked" as const, returned: 0, detail: "Anubis 202" };
		}
		if (channel === "harman") {
			return { channel, status: "ok" as const, returned: 3, totalCount: 12, detail: "" };
		}
		return { channel, status: "ok" as const, returned: 2, detail: "" };
	});
	const fullMd = renderCoverageTableMarkdown(full20Stats);
	const expectedLabels = [
		"Crossref",
		"ULAKBİM Harman (EN + TR)",
		"OpenAIRE",
		"DataCite",
		"OSF Preprints",
		"Zenodo",
		"ClinicalTrials.gov",
		"DBLP",
		"ERIC",
	];
	for (const label of expectedLabels) {
		assert.ok(fullMd.includes(`| ${label} |`), `Eksik etiket: ${label}`);
	}
	assert.match(fullMd, /\| DBLP \| blocked · Anubis 202 \| 0 \|/u);
	assert.match(fullMd, /\| ULAKBİM Harman \(EN \+ TR\) \| başarılı \| 3 \(toplam 12\) \|/u);
});

test("renderQuickScanReport .provenance.md içinde tüm genişletilmiş konu kanallarını ve blocked durumunu raporlar", () => {
	const extendedTopic = ["harman", "openaire", "datacite", "osf", "zenodo", "clinicaltrials", "dblp", "eric"];
	const channelStats = [
		{ channel: "semanticscholar", status: "ok" as const, returned: 1, detail: "" },
		...extendedTopic.map((channel) =>
			channel === "dblp"
				? { channel, status: "blocked" as const, returned: 0, detail: "Anubis 202" }
				: { channel, status: "ok" as const, returned: 1, detail: "" },
		),
		{ channel: "web_search", status: "ok" as const, returned: 1, detail: "" },
	];
	const record = extractCanonicalRow(
		{
			title: "Genişletilmiş Kanal Örnek Çalışma",
			authors: ["Demir A"],
			year: 2025,
			doi: "10.1000/ext-1",
			venue: "OpenAIRE Test",
			abstract: "Test özeti.",
		},
		"openaire",
	);
	record.recordId = "R1";

	const rendered = renderQuickScanReport({
		date: "2026-11-22",
		inventory: {
			schemaVersion: 1,
			slug: "genisletilmis-kanallar",
			topic: "genişletilmiş kanallar",
			createdAt: "2026-11-22T10:00:00Z",
			updatedAt: "2026-11-22T10:00:00Z",
			queries: { englishQuery: "test", turkishDirect: "test", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats,
			queryLog: [],
			rawCount: 1,
			duplicates: 0,
			records: [record],
		},
		judgment: {
			schemaVersion: 1,
			title: "Genişletilmiş Kanallar Taraması",
			question: "Yeni kanallar raporlanıyor mu?",
			scores: [{ recordId: "R1", relevance: 90, reason: "Doğrudan ilgili" }],
			summaries: [{ recordId: "R1", summary: "Örnek özet." }],
			takeaways: [{ text: "Tüm kanallar izlendi.", recordIds: ["R1"] }],
			limitations: [],
		},
	});

	assert.equal(rendered.verificationStatus, "PASS WITH NOTES");
	const sourceLine = rendered.provenance.split("\n").find((line) => line.startsWith("- **Taranan kaynaklar:**"));
	assert.ok(sourceLine, "Taranan kaynaklar satırı bulunamadı");
	for (const channel of extendedTopic) {
		assert.ok(sourceLine.includes(`${channel}:`), `Provenance satırında eksik kanal: ${channel}`);
	}
	assert.ok(sourceLine.includes("dblp: blocked (Anubis 202)"));
});

test("extractCanonicalRow yeni 8 adaptör satır şekillerinden üstveri, PDF, yıl ve URL çıkarır", () => {
	const harman = extractCanonicalRow(
		{
			title: "Türkiye Açık Arşiv Çalışması",
			authors: ["Kaya M"],
			publicationDate: "2024-05-10",
			repository: "Ankara Üniversitesi Açık Arşivi",
			pdfUrls: ["https://acikarsiv.example.edu.tr/bitstream/1.pdf"],
			repositoryUrls: ["https://hdl.handle.net/20.500/1234"],
		},
		"harman",
	);
	assert.equal(harman.year, 2024);
	assert.equal(harman.venue, "Ankara Üniversitesi Açık Arşivi");
	assert.equal(harman.openAccessPdf, "https://acikarsiv.example.edu.tr/bitstream/1.pdf");
	assert.equal(harman.url, "https://hdl.handle.net/20.500/1234");

	const datacite = extractCanonicalRow(
		{
			title: "DataCite Veri Seti",
			authors: ["Yıldız E"],
			year: 2023,
			publisher: "Dryad Digital Repository",
			doi: "10.5061/dryad.12345",
			pdfUrls: ["https://datadryad.org/file.pdf"],
		},
		"datacite",
	);
	assert.equal(datacite.venue, "Dryad Digital Repository");
	assert.equal(datacite.openAccessPdf, "https://datadryad.org/file.pdf");
	assert.equal(datacite.url, "https://doi.org/10.5061/dryad.12345");

	const zenodo = extractCanonicalRow(
		{
			title: "Zenodo Kaydı",
			authors: ["Öztürk B"],
			publicationDate: "2025-01-15",
			journal: { title: "Journal of Open Data" },
			pdfUrl: "https://zenodo.org/records/1/files/paper.pdf",
			url: "https://zenodo.org/records/1",
		},
		"zenodo",
	);
	assert.equal(zenodo.year, 2025);
	assert.equal(zenodo.venue, "Journal of Open Data");
	assert.equal(zenodo.openAccessPdf, "https://zenodo.org/records/1/files/paper.pdf");
	assert.equal(zenodo.url, "https://zenodo.org/records/1");

	const ct = extractCanonicalRow(
		{
			nctId: "NCT05551234",
			briefTitle: "Faz II Klinik Araştırma",
			leadSponsor: { name: "Hacettepe Üniversitesi" },
			lastUpdatePostDate: "2025-08-01",
			briefSummary: "Kısa klinik özet.",
		},
		"clinicaltrials",
	);
	assert.equal(ct.title, "Faz II Klinik Araştırma");
	assert.deepEqual(ct.authors, ["Hacettepe Üniversitesi"]);
	assert.equal(ct.year, 2025);
	assert.equal(ct.venue, "ClinicalTrials.gov");
	assert.equal(ct.abstract, "Kısa klinik özet.");
	assert.equal(ct.url, "https://clinicaltrials.gov/study/NCT05551234");

	const dblp = extractCanonicalRow(
		{
			title: "Graph Neural Networks at Scale",
			authors: ["Alice Smith"],
			year: 2024,
			container: "NeurIPS",
			pdfUrls: ["https://proceedings.neurips.cc/paper.pdf"],
			url: "https://dblp.org/rec/conf/nips/Smith24",
		},
		"dblp",
	);
	assert.equal(dblp.venue, "NeurIPS");
	assert.equal(dblp.openAccessPdf, "https://proceedings.neurips.cc/paper.pdf");

	const eric = extractCanonicalRow(
		{
			title: "STEM Education Outcomes",
			authors: ["John Doe"],
			year: 2022,
			venue: "Journal of Research in Science Teaching",
			pdfUrl: "https://files.eric.ed.gov/fulltext/EJ123456.pdf",
			url: "https://eric.ed.gov/?id=EJ123456",
		},
		"eric",
	);
	assert.equal(eric.venue, "Journal of Research in Science Teaching");
	assert.equal(eric.openAccessPdf, "https://files.eric.ed.gov/fulltext/EJ123456.pdf");
});

test("SEMANTIC_SCHOLAR_FIELDS publicationTypes içerir ve extractCanonicalRow/dedupeCanonicalRecords yeni üstveri alanlarını korur", () => {
	assert.ok(SEMANTIC_SCHOLAR_FIELDS.split(",").includes("publicationTypes"));

	const s2 = extractCanonicalRow(
		{
			title: "Randomized Controlled Trial of Omega-3 in Cats",
			year: 2025,
			doi: "10.1000/vet.rct.1",
			publicationTypes: ["JournalArticle", "Randomized Controlled Trial"],
			openAccess: { isOpenAccess: true, status: "gold", url: "https://publisher.example.org/article/rct1" },
			referencedWorksCount: 42,
			biblio: { volume: "18", issue: "3", first_page: "101", last_page: "112" },
		},
		"semanticscholar",
	);
	assert.deepEqual(s2.publicationTypes, ["JournalArticle", "Randomized Controlled Trial"]);
	assert.equal(s2.studyDesign, "rct");
	assert.equal(s2.isPreprint, false);
	assert.equal(s2.oaStatus, "gold");
	assert.equal(s2.oaLandingUrl, "https://publisher.example.org/article/rct1");
	assert.equal(s2.openAccessPdf, null);
	assert.equal(s2.referencedWorksCount, 42);
	assert.equal(s2.citationAttempted, false);
	assert.equal(s2.abstractEnriched, false);
	assert.equal(s2.volume, "18");
	assert.equal(s2.issue, "3");
	assert.equal(s2.pages, "101-112");

	const genericDup = extractCanonicalRow(
		{
			title: "Randomized Controlled Trial of Omega-3 in Cats",
			year: 2025,
			doi: "10.1000/vet.rct.1",
			type: "article",
			oaStatus: "open",
			referencedWorksCount: 10,
			citationAttempted: true,
			abstractEnriched: true,
		},
		"openalex",
	);
	const merged = dedupeCanonicalRecords([genericDup, s2]);
	assert.equal(merged.records.length, 1);
	const rec = merged.records[0]!;
	assert.equal(rec.studyDesign, "rct");
	assert.equal(rec.oaStatus, "gold");
	assert.equal(rec.oaLandingUrl, "https://publisher.example.org/article/rct1");
	assert.equal(rec.referencedWorksCount, 42);
	assert.equal(rec.citationAttempted, true);
	assert.equal(rec.abstractEnriched, true);
	assert.equal(rec.volume, "18");
	assert.equal(rec.issue, "3");
	assert.equal(rec.pages, "101-112");
	assert.ok(rec.publicationTypes?.includes("Randomized Controlled Trial"));

	const trPreprint = extractCanonicalRow(
		{
			title: "A Systematic Review of Feline Lipid Preprints",
			doi: "10.1101/2025.02.01.123456",
			publishedVersionDoi: "10.1000/vet.rct.1",
			issue: { volume: "4", number: "2" },
			pages: "15-24",
		},
		"biorxiv",
	);
	assert.equal(trPreprint.isPreprint, true);
	assert.equal(trPreprint.studyDesign, "systematic_review");
	assert.equal(trPreprint.publishedVersionDoi, "10.1000/vet.rct.1");
	assert.equal(trPreprint.volume, "4");
	assert.equal(trPreprint.issue, "2");
	assert.equal(trPreprint.pages, "15-24");
});
