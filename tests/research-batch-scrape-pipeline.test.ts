import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { extractScrapeRecord, mergeScrapeInto } from "../extensions/research-tools/engine/batch-doi-enrich.js";
import { runBatchScrape, type ScrapeSearchFn } from "../extensions/research-tools/engine/batch-scrape.js";
import {
	SCRAPE_CSV_HEADERS,
	serializeScrapeBibtex,
	serializeScrapeCslJson,
	serializeScrapeCsv,
} from "../scripts/lib/research/export-scrape.mjs";
import {
	renderScrapeOutputs,
	SCRAPE_DOI_MATRIX_CHANNELS,
	SCRAPE_EXTENDED_DISCOVERY_CHANNELS,
	type ScrapeRecord,
} from "../scripts/lib/research/render-scrape.mjs";
import { normalizeResearchSlug } from "../scripts/lib/research/store.mjs";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeRecord(overrides: Partial<ScrapeRecord> = {}): ScrapeRecord {
	return {
		title: "Default Title",
		authors: ["Ada Lovelace"],
		year: 2025,
		venue: "Journal of Testing",
		doi: null,
		doiUrl: null,
		arxivId: null,
		pmid: null,
		pmcid: null,
		abstract: null,
		url: null,
		sources: ["openalex"],
		queryVariants: ["en"],
		...overrides,
	};
}

test("S20: BibTeX escapes $, preserves corporate authors with braces, and picks accurate entry types", () => {
	const records: ScrapeRecord[] = [
		makeRecord({
			title: "Cost Analysis ($500 Budget) & Outcomes",
			authors: ["World Health Organization", "Ayşe Yılmaz"],
			year: 2025,
			venue: "Lancet Digital Health",
			doi: "10.1000/cost.2025",
			doiUrl: "https://doi.org/10.1000/cost.2025",
			url: "https://doi.org/10.1000/cost.2025",
			sources: ["crossref"],
			type: "journal-article",
		}),
		makeRecord({
			title: "Clinical Trial Protocol for mRNA Therapy",
			authors: ["Ahmet Kaya"],
			year: 2024,
			venue: "YÖK Tez Merkezi",
			url: "https://tez.yok.gov.tr/123",
			sources: ["yoktez"],
			queryVariants: ["tr"],
			type: "phdthesis",
		}),
	];
	const bib = serializeScrapeBibtex(records);
	assert.ok(bib.includes("\\$500"), "BibTeX should escape $ signs");
	assert.ok(bib.includes("{World Health Organization}"), "Corporate author should be braced");
	assert.match(bib, /@article\{/);
	assert.match(bib, /@phdthesis\{|@mastersthesis\{|@misc\{/);
});

test("S20: CSV includes UTF-8 BOM, 28 columns, and guards formula-injection cells", () => {
	assert.equal(SCRAPE_CSV_HEADERS.length, 28);
	const records: ScrapeRecord[] = [
		makeRecord({
			title: "=CMD|' /C calc'!A0 Dangerous Title",
			authors: ["+Author One"],
			year: 2025,
			venue: "@Journal",
			doi: "10.1000/formula.1",
			doiUrl: "https://doi.org/10.1000/formula.1",
			url: "https://doi.org/10.1000/formula.1",
			integrity: "clean",
		}),
	];
	const csv = serializeScrapeCsv(records, { bom: true });
	assert.equal(csv.charCodeAt(0), 0xfeff, "CSV with bom:true should start with UTF-8 BOM");
	assert.ok(csv.includes("'=CMD"), "Formula prefix '=' should be neutralized");
	assert.ok(csv.includes("'+Author One"), "Formula prefix '+' should be neutralized");
	assert.ok(csv.includes("'@Journal"), "Formula prefix '@' should be neutralized");
});

test("S20: CSL-JSON preserves standard PMCID and enrichment metadata under custom.katip", () => {
	const records: ScrapeRecord[] = [
		makeRecord({
			title: "Enriched Trial Paper",
			authors: ["Jane Doe"],
			year: 2025,
			venue: "Nature Medicine",
			doi: "10.1000/enriched.1",
			doiUrl: "https://doi.org/10.1000/enriched.1",
			pmid: "12345678",
			pmcid: "PMC999999",
			pdfUrls: ["https://example.org/enriched.pdf"],
			integrity: "clean",
			sources: ["pubmed", "openalex"],
			publishedVersionDoi: "10.1000/published.1",
		}),
	];
	const parsed = JSON.parse(serializeScrapeCslJson(records)) as Array<Record<string, unknown>>;
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0]?.PMCID, "PMC999999");
	const custom = parsed[0]?.custom as { katip?: Record<string, unknown> } | undefined;
	assert.ok(custom?.katip, "CSL-JSON should include custom.katip");
	assert.deepEqual(custom.katip.pdfUrls, ["https://example.org/enriched.pdf"]);
	assert.equal(custom.katip.integrity, "clean");
	assert.equal(custom.katip.publishedVersionDoi, "10.1000/published.1");
});

test("S20: extractScrapeRecord handles Crossref/PubMed shapes and mergeScrapeInto records metadata conflicts", () => {
	const crossref = extractScrapeRecord(
		{
			title: "Deep Learning in Oncology",
			authors: [{ given: "Ada", family: "Lovelace" }, { name: "National Cancer Institute" }],
			year: 2024,
			journal: "JCO Clinical Cancer Informatics",
			doi: "10.1200/cci.24.0001",
			pdfUrl: "https://example.org/paper.pdf",
		},
		"crossref",
		"en",
	);
	assert.equal(crossref.doi, "10.1200/cci.24.0001");
	assert.ok(crossref.authors.some((a) => a.includes("Lovelace")));
	assert.ok(crossref.authors.includes("National Cancer Institute"));
	assert.ok(crossref.pdfUrls?.includes("https://example.org/paper.pdf"));

	const incoming = extractScrapeRecord(
		{
			title: "Deep Learning in Oncology",
			authors: ["Ada Lovelace"],
			year: 2025,
			venue: "Different Journal Name",
			doi: "10.1200/cci.24.0001",
			pmcid: "PMC123456",
		},
		"pubmed",
		"en",
	);
	mergeScrapeInto(crossref, incoming);
	assert.equal(crossref.pmcid, "PMC123456");
	assert.ok(Array.isArray(crossref.conflicts) && crossref.conflicts.length >= 1, "Year/venue mismatch should be recorded in conflicts");
});

test("S20: renderScrapeOutputs handles abstracts containing [42] and TBD without E_SCRAPE_LINT crash", () => {
	const records: ScrapeRecord[] = [
		makeRecord({
			title: "Benchmarking Transformers on Clinical Notes",
			authors: ["Ali Demir"],
			year: 2025,
			venue: "JAMIA",
			doi: "10.1093/jamia/test.1",
			doiUrl: "https://doi.org/10.1093/jamia/test.1",
			abstract: "Prior work [42] left hyperparameters TBD; we evaluate full protocols across cohorts.",
			sources: ["pubmed"],
			integrity: "retracted",
			isRetracted: true,
			preprintOfDoi: "10.1101/2024.01.01.123456",
		}),
	];
	const rendered = renderScrapeOutputs({
		slug: "clinical-transformers",
		topic: "Clinical transformers",
		queries: {
			turkishDirect: "klinik dönüştürücüler",
			turkishSynonym: null,
			englishDirect: "clinical transformers",
			englishSynonym: null,
		},
		records,
		scopeRows: [{ label: "PubMed", query: "clinical transformers", status: "ok", returned: 1 }],
		provenanceRows: [{ stage: "discovery", source: "pubmed", language: "en", query: "clinical transformers", status: "ok", returned: 1, reason: "" }],
		citationStyle: "vancouver",
		locale: "tr-TR",
		integritySummary: {
			total: 1,
			retracted: 1,
			concern: 0,
			corrected: 0,
			unverified: 0,
			retractionWatchLoaded: false,
		},
	});
	assert.ok(rendered.report.includes("Benchmarking Transformers"));
	assert.ok(rendered.report.includes("retracted") || rendered.report.includes("Geri çekilmiş") || rendered.report.includes("GERİ ÇEKİLMİŞ"));
	assert.ok(rendered.report.includes("10.1101/2024.01.01.123456"));
	assert.ok(rendered.provenance.length > 20);
});

test("S20: runBatchScrape supports 26 channels, 14 DOI matrix channels, unknown channel warnings, saveToLibrary:false, and 5-word slug", async (t) => {
	assert.equal(SCRAPE_EXTENDED_DISCOVERY_CHANNELS.length, 26);
	assert.equal(SCRAPE_DOI_MATRIX_CHANNELS.length, 14);
	assert.ok(SCRAPE_DOI_MATRIX_CHANNELS.includes("iascholar"));
	assert.ok(normalizeResearchSlug("yapay zeka ve derin ogrenme ile klinik karar destek sistemleri", 5).split("-").length <= 5);

	const workspace = makeTempDir("katip-scrape-s20-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const searchFn: ScrapeSearchFn = async (params) => {
		if (params.source === "openalex") {
			return {
				results: [
					{
						title: "Structured Clinical AI Synthesis",
						authors: ["Zeynep Kaya"],
						year: 2025,
						venue: "NPJ Digital Medicine",
						doi: "10.1038/s41746-025-0001",
						abstract: "Validated benchmark [12] with TBD follow-up cohort.",
					},
				],
				hasMore: false,
			};
		}
		return { results: [], hasMore: false };
	};

	const result = await runBatchScrape(
		{
			workspace,
			slug: "yapay zeka ve derin ogrenme ile klinik karar destek sistemleri",
			topic: "Klinik karar destek",
			turkishDirect: "klinik karar destek",
			turkishSynonym: "tıbbi karar sistemleri",
			englishDirect: "clinical decision support",
			englishSynonym: "medical ai triage",
			channels: ["openalex", "nonexistent_channel_xyz"],
			exportFormats: ["bib", "json", "csv"],
			citationStyle: "isnad",
			locale: "tr-TR",
			saveToLibrary: false,
		},
		{ searchFn, useBatchMatrix: false },
	);

	assert.ok(result.slug.split("-").length <= 5);
	assert.ok(result.records.length >= 1);
	const absReport = join(workspace, result.reportPath);
	assert.ok(existsSync(absReport));
	assert.ok(readFileSync(absReport, "utf8").length > 50);
	assert.ok(result.unknownChannels?.includes("nonexistent_channel_xyz"));
	assert.equal(existsSync(join(workspace, "outputs", ".library", "references.json")), false);
});
