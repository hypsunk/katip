import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	canMergeRecords,
	extractBiblioFields,
	isPreprintDoi,
} from "../scripts/lib/research/inventory-biblio.mjs";
import {
	enrichSourcesFromInventory,
	extractCanonicalRow,
	renderQuickScanReport,
	renderResearchReport,
	renderScrapeOutputs,
	type ReportSource,
	type ResearchInventory,
	type ResearchSynthesis,
	type ScrapeRecord,
} from "../scripts/lib/research/index.mjs";

function makeInventory(): ResearchInventory {
	const r1 = {
		...extractCanonicalRow(
			{
				title: "CGRP Inhibitors in Acute Migraine",
				authors: ["Yılmaz, A.", "Demir, B."],
				year: 2024,
				venue: "Headache Journal",
				doi: "10.1000/mig.1",
				pmcid: "PMC11223344",
				biblio: { volume: "12", issue: "3", first_page: "45", last_page: "52" },
				publicationTypes: ["journal-article"],
			},
			"openalex",
		),
		recordId: "R1",
		integrity: "clean" as const,
	};
	const r2 = {
		...extractCanonicalRow(
			{
				title: "Retracted Migraine Trial",
				authors: ["Kaya, C."],
				year: 2023,
				venue: "Old Med Journal",
				doi: "10.1000/mig.2",
				volume: "5",
				issue: "1",
				pages: "10-18",
			},
			"pubmed",
		),
		recordId: "R2",
		integrity: "retracted" as const,
	};
	return {
		schemaVersion: 1,
		slug: "migren-csl-test",
		topic: "Migren tedavisi",
		createdAt: "2026-11-27T10:00:00Z",
		updatedAt: "2026-11-27T10:00:00Z",
		queries: { englishQuery: "migraine", turkishDirect: "migren", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [{ channel: "openalex", status: "ok", returned: 2, detail: "" }],
		queryLog: [],
		rawCount: 2,
		duplicates: 0,
		records: [r1, r2],
	};
}

const BASE_SYNTHESIS: ResearchSynthesis = {
	schemaVersion: 1,
	title: "Migren CSL Test Raporu",
	executiveSummary: ["Klinik çalışmalar karşılaştırılmıştır."],
	sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "CGRP ajanları incelenmiştir." }] }],
};

describe("wave 1 W1-A: inventory-biblio & enrichSourcesFromInventory", () => {
	it("extractBiblioFields extracts volume/issue/pages from heterogeneous shapes and canMergeRecords guards distinct DOIs", () => {
		assert.deepEqual(extractBiblioFields({ biblio: { volume: "18", issue: "4", first_page: "101", last_page: "112" } }), {
			volume: "18",
			issue: "4",
			pages: "101-112",
		});
		assert.deepEqual(extractBiblioFields({ issue: { volume: "7", number: "2" }, page: "30-42" }), {
			volume: "7",
			issue: "2",
			pages: "30-42",
		});
		assert.deepEqual(extractBiblioFields({ volume: 9, issue: 1, pages: "1-8" }), {
			volume: "9",
			issue: "1",
			pages: "1-8",
		});
		assert.equal(canMergeRecords({ doi: "10.1000/a" }, { doi: "10.1000/a" }), true);
		assert.equal(canMergeRecords({ doi: "10.1000/a" }, { doi: null }), true);
		assert.equal(canMergeRecords({ doi: "10.1101/pre.1" }, { doi: "10.1000/pub.1" }), false);
		assert.equal(isPreprintDoi("10.1101/2025.01.01.123456"), true);
		assert.equal(isPreprintDoi("10.1000/pub.1"), false);
	});

	it("enrichSourcesFromInventory carries volume, issue, pages, pmcid, type, and integrity while preserving existing values", () => {
		const inv = makeInventory();
		const sources: ReportSource[] = [
			{ id: "s1", title: "CGRP Inhibitors in Acute Migraine", url: null, doi: "10.1000/mig.1", integrity: "unknown" },
			{
				id: "s2",
				title: "Retracted Migraine Trial",
				url: "https://doi.org/10.1000/mig.2",
				volume: "99",
				type: "clinical-trial",
				integrity: "clean",
			},
		];
		const enriched = enrichSourcesFromInventory(sources, inv);
		assert.equal(enriched[0]?.volume, "12");
		assert.equal(enriched[0]?.issue, "3");
		assert.equal(enriched[0]?.pages, "45-52");
		assert.equal(enriched[0]?.pmcid, "PMC11223344");
		assert.equal(enriched[0]?.type, "journal-article");
		assert.equal(enriched[0]?.integrity, "clean");

		// Existing volume/type kept; higher-severity integrity ("retracted") promoted from inventory.
		assert.equal(enriched[1]?.volume, "99");
		assert.equal(enriched[1]?.issue, "1");
		assert.equal(enriched[1]?.pages, "10-18");
		assert.equal(enriched[1]?.type, "clinical-trial");
		assert.equal(enriched[1]?.integrity, "retracted");
	});
});

describe("wave 1 W1-A: CSL single-source rendering across report, quick-scan, and scrape", () => {
	it("renderResearchReport preserves numeric default and formats apa/isnad/ieee/vancouver with integrity badges", () => {
		const inv = makeInventory();
		const sources = enrichSourcesFromInventory<ReportSource>(
			[
				{ id: "s1", title: "CGRP Inhibitors in Acute Migraine", url: "https://doi.org/10.1000/mig.1", doi: "10.1000/mig.1" },
				{ id: "s2", title: "Retracted Migraine Trial", url: "https://doi.org/10.1000/mig.2", doi: "10.1000/mig.2" },
			],
			inv,
		);

		const defaultNumeric = renderResearchReport({ slug: "mig", workflow: "derinarastir", synthesis: BASE_SYNTHESIS, sources });
		assert.match(defaultNumeric.final, /1\. CGRP Inhibitors in Acute Migraine — Yılmaz, A\. ve ark\. — Headache Journal — 2024/);
		assert.match(defaultNumeric.final, /⚠ geri çekilmiş \(retracted\)/);

		const apa = renderResearchReport({ slug: "mig", workflow: "derinarastir", synthesis: BASE_SYNTHESIS, sources, citationStyle: "apa" });
		assert.match(apa.final, /1\. Yılmaz, A\., & Demir, B\. \(2024\)\. CGRP Inhibitors in Acute Migraine\. Headache Journal, 12\(3\), 45-52\./);
		assert.match(apa.final, /bütünlük: clean/);
		assert.match(apa.final, /bütünlük: ⚠ geri çekilmiş \(retracted\)/);

		const isnad = renderResearchReport({ slug: "mig", workflow: "derinarastir", synthesis: BASE_SYNTHESIS, sources, citationStyle: "isnad" });
		assert.match(isnad.final, /Yılmaz, A\. - Demir, B\. “CGRP Inhibitors in Acute Migraine”\. Headache Journal 12\/3 \(2024\), 45-52\./);
		assert.match(isnad.final, /bütünlük: clean/);

		const ieee = renderResearchReport({ slug: "mig", workflow: "derinarastir", synthesis: BASE_SYNTHESIS, sources, citationStyle: "ieee" });
		assert.match(ieee.final, /\[1\] A\. Yılmaz ve B\. Demir, “CGRP Inhibitors in Acute Migraine”, Headache Journal, c\. 12, sy\. 3, ss\. 45-52, 2024/);
		assert.match(ieee.final, /\[2\] C\. Kaya, “Retracted Migraine Trial”/);

		const vancouver = renderResearchReport({ slug: "mig", workflow: "derinarastir", synthesis: BASE_SYNTHESIS, sources, citationStyle: "vancouver" });
		assert.match(vancouver.final, /1\. Yılmaz A, Demir B\. CGRP Inhibitors in Acute Migraine\. Headache Journal\. 2024;12\(3\):45-52\./);
		assert.match(vancouver.final, /2\. Kaya C\. Retracted Migraine Trial\./);
	});

	it("renderQuickScanReport preserves numeric default and supports apa/isnad/ieee/vancouver with integrity badges", () => {
		const inv = makeInventory();
		const judgment = {
			schemaVersion: 1,
			title: "Migren Hızlı Tarama",
			question: "CGRP etkili midir?",
			scores: [
				{ recordId: "R1", relevance: 92, reason: "Doğrudan ilgili" },
				{ recordId: "R2", relevance: 40, reason: "Geri çekilmiş" },
			],
			summaries: [{ recordId: "R1", summary: "Klinik çalışmada belirgin iyileşme bildirilmiştir." }],
			takeaways: [{ text: "CGRP etkilidir.", recordIds: ["R1"] }],
			limitations: [],
		};

		const numericOut = renderQuickScanReport({ inventory: inv, judgment, date: "2026-11-27" });
		assert.match(numericOut.final, /1\. Yılmaz, A\. ve ark\. CGRP Inhibitors in Acute Migraine\. Headache Journal, 2024\./);
		assert.match(numericOut.final, /\(bütünlük: doğrulandı\)/);

		const apaOut = renderQuickScanReport({ inventory: inv, judgment, date: "2026-11-27", citationStyle: "apa" });
		assert.match(apaOut.final, /1\. Yılmaz, A\., & Demir, B\. \(2024\)\. CGRP Inhibitors in Acute Migraine\. Headache Journal, 12\(3\), 45-52\./);
		assert.match(apaOut.final, /\(bütünlük: doğrulandı\)/);
		assert.match(apaOut.final, /\(bütünlük: geri çekilmiş\)/);

		const isnadOut = renderQuickScanReport({ inventory: inv, judgment, date: "2026-11-27", citationStyle: "isnad" });
		assert.match(isnadOut.final, /Yılmaz, A\. - Demir, B\. “CGRP Inhibitors in Acute Migraine”\. Headache Journal 12\/3 \(2024\), 45-52\./);

		const ieeeOut = renderQuickScanReport({ inventory: inv, judgment, date: "2026-11-27", citationStyle: "ieee" });
		assert.match(ieeeOut.final, /\[1\] A\. Yılmaz ve B\. Demir, “CGRP Inhibitors in Acute Migraine”/);
		assert.match(ieeeOut.final, /\[2\] C\. Kaya, “Retracted Migraine Trial”/);

		const vancOut = renderQuickScanReport({ inventory: inv, judgment, date: "2026-11-27", citationStyle: "vancouver", locale: "en-US" });
		assert.match(vancOut.final, /1\. Yılmaz A, Demir B\. CGRP Inhibitors in Acute Migraine\. Headache Journal\. 2024;12\(3\):45[–-]52\./);
		assert.match(vancOut.final, /2\. Kaya C\. Retracted Migraine Trial\./);
	});

	it("renderScrapeOutputs keeps default APA 7 behavior and supports explicit citationStyle/locale via CSL", () => {
		const recs: ScrapeRecord[] = [
			{
				title: "CGRP Inhibitors in Acute Migraine",
				authors: ["Yılmaz, A.", "Demir, B."],
				year: 2024,
				venue: "Headache Journal",
				volume: "12",
				issue: "3",
				pages: "45-52",
				type: "journal-article",
				doi: "10.1000/mig.1",
				doiUrl: "https://doi.org/10.1000/mig.1",
				arxivId: null,
				pmid: null,
				pmcid: null,
				abstract: "Clinical trial.",
				url: "https://journal.example/mig",
				sources: ["openalex"],
			},
			{
				title: "Second Migraine Study",
				authors: ["Kaya, C."],
				year: 2025,
				venue: "Neurology",
				doi: "10.1000/mig.2",
				doiUrl: "https://doi.org/10.1000/mig.2",
				arxivId: null,
				pmid: null,
				pmcid: null,
				abstract: "Follow-up.",
				url: "https://journal.example/mig2",
				sources: ["pubmed"],
			},
		];
		const baseInput = {
			slug: "migren",
			topic: "Migren",
			date: "2026-11-27",
			queries: { turkishDirect: "migren", turkishSynonym: null, englishDirect: "migraine", englishSynonym: null },
			scopeRows: [{ label: "OpenAlex", query: "migraine", status: "ok" as const, returned: 2 }],
			records: recs,
			provenanceRows: [],
		};

		const defaultOut = renderScrapeOutputs(baseInput);
		assert.equal(defaultOut.lint.ok, true);
		assert.match(defaultOut.report, /## 4\. Kaynakça \(APA 7\)/);

		const isnadOut = renderScrapeOutputs({ ...baseInput, citationStyle: "isnad" });
		assert.equal(isnadOut.lint.ok, true);
		assert.match(isnadOut.report, /## 4\. Kaynakça \(İSNAD 2\)/);
		assert.match(isnadOut.report, /\[1\] Yılmaz, A\. - Demir, B\. “CGRP Inhibitors in Acute Migraine”\. Headache Journal 12\/3 \(2024\), 45-52\./);

		const ieeeOut = renderScrapeOutputs({ ...baseInput, citationStyle: "ieee", locale: "en-US" });
		assert.equal(ieeeOut.lint.ok, true);
		assert.match(ieeeOut.report, /## 4\. Kaynakça \(IEEE\)/);
		assert.match(ieeeOut.report, /\[1\] A\. Yılmaz and B\. Demir, “CGRP Inhibitors in Acute Migraine,” Headache Journal, vol\. 12, no\. 3/);
		assert.match(ieeeOut.report, /\[2\] C\. Kaya, “Second Migraine Study,” Neurology, 2025/);

		const apaOut = renderScrapeOutputs({ ...baseInput, citationStyle: "apa" });
		assert.equal(apaOut.lint.ok, true);
		assert.match(apaOut.report, /## 4\. Kaynakça \(APA 7\)/);
		assert.match(apaOut.report, /\[1\] Yılmaz, A\., & Demir, B\. \(2024\)\. CGRP Inhibitors in Acute Migraine\. Headache Journal, 12\(3\), 45-52\./);

		const vancOut = renderScrapeOutputs({ ...baseInput, citationStyle: "vancouver" });
		assert.equal(vancOut.lint.ok, true);
		assert.match(vancOut.report, /## 4\. Kaynakça \(Vancouver\)/);
		assert.match(vancOut.report, /1\. Yılmaz A, Demir B\. CGRP Inhibitors in Acute Migraine\. Headache Journal\. 2024;12\(3\):45-52\./);
		assert.match(vancOut.report, /2\. Kaya C\. Second Migraine Study\./);
	});
});
