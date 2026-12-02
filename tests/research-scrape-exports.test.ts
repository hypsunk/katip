import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	EN_ONLY_DISCOVERY_CHANNELS,
	EXTENDED_RESEARCH_CHANNELS,
	MULTILINGUAL_DISCOVERY_CHANNELS,
	RESEARCH_CHANNELS,
	SCRAPE_CSV_HEADERS,
	SCRAPE_DISCOVERY_CHANNELS,
	SCRAPE_DOI_MATRIX_CHANNELS,
	SCRAPE_EXTENDED_DISCOVERY_CHANNELS,
	allocateScrapePaths,
	formatApa7Citation,
	renderScrapeOutputs,
	serializeScrapeBibtex,
	serializeScrapeCslJson,
	serializeScrapeCsv,
	validateChannelCoverage,
	type ScrapeProvenanceRow,
	type ScrapeRecord,
	type ScrapeScopeRow,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-scrape-exports-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

function makeRecord(overrides: Partial<ScrapeRecord> = {}): ScrapeRecord {
	return {
		title: "CGRP Inhibitors in Acute Migraine",
		authors: ["Yılmaz, A.", "Demir, B."],
		year: 2024,
		venue: "Headache Journal",
		volume: "12",
		issue: "3",
		pages: "45-52",
		type: "journal-article",
		doi: "10.1000/mig.pub",
		doiUrl: "https://doi.org/10.1000/mig.pub",
		arxivId: null,
		pmid: "39123456",
		pmcid: "PMC11223344",
		oaStatus: "açık erişim",
		license: "CC-BY-4.0",
		abstract: "A randomized study evaluating CGRP inhibitors in acute migraine treatment.",
		url: "https://journal.example/mig",
		publisherUrl: "https://journal.example/mig",
		pdfUrls: ["https://oa.example/mig.pdf"],
		fullTextUrls: ["https://oa.example/mig.html"],
		sources: ["semanticscholar", "crossref"],
		...overrides,
	};
}

/** Strict RFC 4180 CSV parser for round-trip verification. */
function parseRfc4180Csv(input: string): string[][] {
	const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\r" && text[i + 1] === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
			i += 1;
		} else if (ch === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else {
			field += ch;
		}
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	assert.equal(inQuotes, false, "CSV içinde kapanmamış tırnak var.");
	return rows;
}

describe("scrape exports: BibTeX, CSL-JSON, CSV", () => {
	it("serializeScrapeBibtex generates valid @article/@inproceedings/@misc entries with deterministic unique keys and safe escaping", () => {
		assert.equal(serializeScrapeBibtex([]), "");

		const journalRec = makeRecord();
		const confRec = makeRecord({
			title: "Scaling {Transformers} by 100% in R&D: a_b #1 ~approx ^2 \\path",
			authors: ["Ada Lovelace", "R&D Team_1"],
			year: 2025,
			venue: "Proceedings of the 2025 ML Conference",
			volume: null,
			issue: null,
			pages: "101-112",
			type: "proceedings-article",
			doi: "10.1145/12345_678",
			url: "https://dl.acm.org/doi/10.1145/12345_678?ref=a&b=1",
			abstract: "Tests 50% gain & {nested} x_i #tag ~1 ^n \\end.",
		});
		const miscRec = makeRecord({
			title: "CGRP Open Dataset",
			authors: ["Yılmaz, A."],
			year: 2024,
			venue: "Zenodo",
			type: "dataset",
			volume: null,
			issue: null,
			pages: null,
			doi: "10.5281/zenodo.99999",
			url: "https://zenodo.org/records/99999",
			abstract: null,
		});
		const collisionRec = makeRecord({
			title: "CGRP Follow-up Analysis",
			authors: ["Yılmaz, A."],
			year: 2024,
			venue: "bioRxiv",
			type: "preprint",
			volume: null,
			issue: null,
			pages: null,
		});
		const turkishAnonRec = makeRecord({
			title: "Türkiye'de Uyku Bozuklukları",
			authors: [],
			year: null,
			venue: null,
			volume: null,
			issue: null,
			pages: null,
			type: null,
			doi: null,
			doiUrl: null,
			url: null,
			publisherUrl: null,
			abstract: "Truncated abstract with unmatched { brace",
		});

		const bib = serializeScrapeBibtex([journalRec, confRec, miscRec, collisionRec, turkishAnonRec]);
		assert.equal(bib, serializeScrapeBibtex([journalRec, confRec, miscRec, collisionRec, turkishAnonRec]));

		// Entry types and deterministic unique keys
		assert.match(bib, /^@article\{yilmaz2024cgrp,\n/u);
		assert.match(bib, /@inproceedings\{lovelace2025scaling,\n/u);
		assert.match(bib, /@misc\{yilmaz2024cgrpa,\n/u);
		assert.match(bib, /@misc\{yilmaz2024cgrpb,\n/u);
		assert.match(bib, /@misc\{anonndturkiye,\n/u);
		assert.ok(bib.includes("Truncated abstract with unmatched \\textbraceleft{} brace"));

		// Fields & joining
		assert.match(bib, /  author = \{Yılmaz, A\. and Demir, B\.\},/u);
		assert.match(bib, /  journal = \{Headache Journal\},/u);
		assert.match(bib, /  volume = \{12\},/u);
		assert.match(bib, /  number = \{3\},/u);
		assert.match(bib, /  pages = \{45-52\},/u);
		assert.match(bib, /  booktitle = \{Proceedings of the 2025 ML Conference\},/u);
		assert.match(bib, /  howpublished = \{Zenodo\},/u);

		// Safe BibTeX escaping for {}, %, &, _, #, ~, ^, \ without double-escaping \textbackslash{}
		assert.ok(
			bib.includes(
				"  title = {Scaling \\{Transformers\\} by 100\\% in R\\&D: a\\_b \\#1 \\textasciitilde{}approx \\textasciicircum{}2 \\textbackslash{}path},",
			),
		);
		assert.ok(bib.includes("  author = {Ada Lovelace and R\\&D Team\\_1},"));
		assert.ok(
			bib.includes(
				"  abstract = {Tests 50\\% gain \\& \\{nested\\} x\\_i \\#tag \\textasciitilde{}1 \\textasciicircum{}n \\textbackslash{}end.}",
			),
		);
		// DOI and URL stay machine-readable
		assert.ok(bib.includes("  doi = {10.1145/12345_678},"));
		assert.ok(bib.includes("  url = {https://dl.acm.org/doi/10.1145/12345_678?ref=a&b=1},"));

		// Brace balance check across entire BibTeX output
		let depth = 0;
		for (const ch of bib) {
			if (ch === "{") depth += 1;
			else if (ch === "}") depth -= 1;
			assert.ok(depth >= 0, "BibTeX içinde negatif parantez derinliği.");
		}
		assert.equal(depth, 0, "BibTeX parantezleri dengeli olmalı.");
	});

	it("serializeScrapeCslJson outputs valid CSL-JSON array with parsed authors, issued, identifiers, and types", () => {
		assert.equal(serializeScrapeCslJson([]), "[]\n");

		const records: ScrapeRecord[] = [
			makeRecord({
				authors: [
					"Yılmaz, A.",
					"James P. Lugo",
					"Gupta A",
					"Jan van der Berg",
					"World Health Organization",
					"TÜBİTAK",
				],
			}),
			makeRecord({
				title: "Conference Evaluation of Benchmarks",
				authors: ["Öztürk, E."],
				year: 2025,
				venue: "ACL Proceedings",
				type: "proceedings-article",
				doi: null,
				doiUrl: null,
				pmid: null,
				pmcid: null,
				url: "https://aclanthology.org/2025.acl.1",
				abstract: null,
			}),
			makeRecord({
				title: "No Date Preprint",
				authors: [],
				year: null,
				venue: "medRxiv",
				type: "preprint",
				volume: null,
				issue: null,
				pages: null,
				doi: null,
				doiUrl: null,
				pmid: null,
				pmcid: null,
				url: null,
				publisherUrl: null,
				abstract: null,
			}),
		];

		const jsonText = serializeScrapeCslJson(records);
		assert.ok(jsonText.endsWith("\n"));
		const parsed = JSON.parse(jsonText) as Array<Record<string, unknown>>;
		assert.equal(parsed.length, 3);

		const first = parsed[0]!;
		assert.equal(first.id, "yilmaz2024cgrp");
		assert.equal(first.type, "article-journal");
		assert.equal(first.title, "CGRP Inhibitors in Acute Migraine");
		assert.deepEqual(first.author, [
			{ family: "Yılmaz", given: "A." },
			{ family: "Lugo", given: "James P." },
			{ family: "Gupta", given: "A" },
			{ family: "van der Berg", given: "Jan" },
			{ literal: "World Health Organization" },
			{ literal: "TÜBİTAK" },
		]);
		assert.deepEqual(first.issued, { "date-parts": [[2024]] });
		assert.equal(first["container-title"], "Headache Journal");
		assert.equal(first.volume, "12");
		assert.equal(first.issue, "3");
		assert.equal(first.page, "45-52");
		assert.equal(first.DOI, "10.1000/mig.pub");
		assert.equal(first.PMID, "39123456");
		assert.equal(first.PMCID, "PMC11223344");
		assert.equal(first.URL, "https://journal.example/mig");
		assert.match(String(first.abstract), /randomized study/);

		const second = parsed[1]!;
		assert.equal(second.id, "ozturk2025conference");
		assert.equal(second.type, "paper-conference");
		assert.equal("DOI" in second, false);
		assert.equal("PMID" in second, false);
		assert.equal("PMCID" in second, false);

		const third = parsed[2]!;
		assert.equal(third.id, "anonndno");
		assert.equal(third.type, "article");
		assert.equal("author" in third, false);
		assert.equal("issued" in third, false);
	});

	it("serializeScrapeCsv generates RFC 4180 CSV with proper quote/newline escaping and optional BOM", () => {
		const emptyCsv = serializeScrapeCsv([]);
		assert.equal(emptyCsv, `${SCRAPE_CSV_HEADERS.join(",")}\r\n`);

		const tricky = makeRecord({
			title: 'Quote "Alpha", Beta & Türkçe (ğüşıİöç)',
			abstract: 'Line 1, with "quotes"\nLine 2 with comma, end.',
			arxivId: "2401.12345",
			pdfUrls: ["https://oa.example/a.pdf", "https://oa.example/b.pdf"],
			fullTextUrls: ["https://oa.example/full.html"],
			sources: ["openalex", "openaire", "eric"],
		});

		const csv = serializeScrapeCsv([tricky]);
		assert.equal(csv.startsWith("\uFEFF"), false);
		assert.ok(csv.includes("\r\n"));
		assert.ok(csv.includes('""Alpha""'));

		const rows = parseRfc4180Csv(csv);
		assert.equal(rows.length, 2);
		assert.deepEqual(rows[0], [...SCRAPE_CSV_HEADERS]);
		assert.equal(rows[1]!.length, 28);
		assert.equal(rows[1]![0], "1");
		assert.equal(rows[1]![1], 'Quote "Alpha", Beta & Türkçe (ğüşıİöç)');
		assert.equal(rows[1]![2], "Yılmaz, A.; Demir, B.");
		assert.equal(rows[1]![3], "2024");
		assert.equal(rows[1]![SCRAPE_CSV_HEADERS.indexOf("arxivId")], "2401.12345");
		assert.equal(rows[1]![SCRAPE_CSV_HEADERS.indexOf("pdfUrls")], "https://oa.example/a.pdf; https://oa.example/b.pdf");
		assert.equal(rows[1]![SCRAPE_CSV_HEADERS.indexOf("sources")], "openalex; openaire; eric");
		assert.equal(rows[1]![SCRAPE_CSV_HEADERS.indexOf("abstract")], 'Line 1, with "quotes"\nLine 2 with comma, end.');

		const withBom = serializeScrapeCsv([tricky], { bom: true });
		assert.equal(withBom.startsWith("\uFEFF"), true);
		assert.deepEqual(parseRfc4180Csv(withBom), rows);
	});
});

describe("render-scrape enhancements", () => {
	it("allocateScrapePaths avoids collisions across all 5 output files (.md, .provenance.md, .bib, .json, .csv)", () => {
		const workspace = makeTempWorkspace();
		try {
			const first = allocateScrapePaths(workspace, "migren");
			assert.equal(first.slug, "migren");
			assert.equal(first.reportPath.relative, "outputs/migren-scrape.md");
			assert.equal(first.provenancePath.relative, "outputs/migren-scrape.provenance.md");
			assert.equal(first.bibPath.relative, "outputs/migren-scrape.bib");
			assert.equal(first.jsonPath.relative, "outputs/migren-scrape.json");
			assert.equal(first.csvPath.relative, "outputs/migren-scrape.csv");

			// Only .bib exists -> must advance to -2
			writeFileSync(first.bibPath.absolute, "@misc{a, title={A}}\n");
			const second = allocateScrapePaths(workspace, "migren");
			assert.equal(second.slug, "migren-2");
			assert.equal(second.bibPath.relative, "outputs/migren-2-scrape.bib");

			// Only .json exists at -2 -> must advance to -3
			writeFileSync(second.jsonPath.absolute, "[]\n");
			const third = allocateScrapePaths(workspace, "migren");
			assert.equal(third.slug, "migren-3");

			// Only .csv exists at -3 -> must advance to -4
			writeFileSync(third.csvPath.absolute, "index\r\n");
			const fourth = allocateScrapePaths(workspace, "migren");
			assert.equal(fourth.slug, "migren-4");

			// Only .provenance.md exists at -4 -> must advance to -5
			writeFileSync(fourth.provenancePath.absolute, "# prov\n");
			const fifth = allocateScrapePaths(workspace, "migren");
			assert.equal(fifth.slug, "migren-5");

			// Only .md exists at -5 -> must advance to -6
			writeFileSync(fifth.reportPath.absolute, "# report\n");
			const sixth = allocateScrapePaths(workspace, "migren");
			assert.equal(sixth.slug, "migren-6");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("formatApa7Citation avoids double periods for titles ending with ., ?, or !", () => {
		const withDot = formatApa7Citation(makeRecord({ title: "A Study of Sleep." }), 1);
		assert.equal(withDot.includes("Sleep.."), false);
		assert.ok(withDot.includes("(2024). A Study of Sleep. Headache Journal"));

		const withQuestion = formatApa7Citation(makeRecord({ title: "Why Do Migraines Happen?" }), 2);
		assert.equal(withQuestion.includes("?."), false);
		assert.ok(withQuestion.includes("(2024). Why Do Migraines Happen? Headache Journal"));

		const withBang = formatApa7Citation(makeRecord({ title: "Breakthrough in Gene Editing!" }), 3);
		assert.equal(withBang.includes("!."), false);
		assert.ok(withBang.includes("(2024). Breakthrough in Gene Editing! Headache Journal"));

		const withVenueDot = formatApa7Citation(
			makeRecord({ title: "Plain Title", venue: "Proc. Natl. Acad. Sci.", volume: null, issue: null, pages: null }),
			4,
		);
		assert.equal(withVenueDot.includes("Sci.."), false);
		assert.ok(withVenueDot.includes("Plain Title. Proc. Natl. Acad. Sci. https://"));
	});

	it("renderScrapeOutputs supports blocked status and optional bib/json/csv path metadata", () => {
		const scopeRows: ScrapeScopeRow[] = [
			{ label: "Semantic Scholar", query: "migraine", status: "ok", returned: 1 },
			{ label: "DBLP", query: "migraine", status: "blocked", returned: null },
		];
		const provenanceRows: ScrapeProvenanceRow[] = [
			{
				stage: "keşif",
				source: "dblp",
				language: "EN",
				query: "migraine",
				status: "blocked",
				returned: null,
				reason: "HTTP 202 Anubis anti-bot engeli",
			},
		];

		const withExports = renderScrapeOutputs({
			slug: "migren",
			topic: "Migren tedavisi",
			date: "2026-11-22",
			queries: {
				turkishDirect: "migren tedavisi",
				turkishSynonym: null,
				englishDirect: "migraine treatment",
				englishSynonym: null,
			},
			scopeRows,
			records: [makeRecord()],
			provenanceRows,
			doiStats: { resolved: 1, unresolved: 0 },
			reportRelativePath: "outputs/migren-scrape.md",
			provenanceRelativePath: "outputs/migren-scrape.provenance.md",
			bibRelativePath: "outputs/migren-scrape.bib",
			jsonRelativePath: "outputs/migren-scrape.json",
			csvRelativePath: "outputs/migren-scrape.csv",
		});

		assert.equal(withExports.lint.ok, true);
		assert.match(withExports.report, /\| DBLP \| migraine \| blocked \| — \|/);
		assert.match(withExports.report, /outputs\/migren-scrape\.bib/);
		assert.match(withExports.report, /outputs\/migren-scrape\.json/);
		assert.match(withExports.report, /outputs\/migren-scrape\.csv/);
		assert.match(withExports.provenance, /\| keşif \| dblp \| dblp \| EN \| migraine \| blocked \| — \| — \| HTTP 202 Anubis anti-bot engeli \|/);
		assert.match(withExports.provenance, /- \*\*BibTeX:\*\* outputs\/migren-scrape\.bib/);
		assert.match(withExports.provenance, /- \*\*CSL-JSON:\*\* outputs\/migren-scrape\.json/);
		assert.match(withExports.provenance, /- \*\*CSV:\*\* outputs\/migren-scrape\.csv/);

		const withoutExports = renderScrapeOutputs({
			slug: "migren",
			topic: "Migren tedavisi",
			date: "2026-11-22",
			queries: {
				turkishDirect: "migren tedavisi",
				turkishSynonym: null,
				englishDirect: "migraine treatment",
				englishSynonym: null,
			},
			scopeRows,
			records: [makeRecord()],
			provenanceRows,
		});
		assert.equal(withoutExports.lint.ok, true);
		assert.equal(withoutExports.report.includes("Dışa aktarılan dosyalar"), false);
	});

	it("exports consistent discovery channel sets without breaking the 12-channel baseline", () => {
		assert.equal(SCRAPE_DISCOVERY_CHANNELS.length, 12);
		assert.equal(SCRAPE_DOI_MATRIX_CHANNELS.length, 14);
		assert.deepEqual(EN_ONLY_DISCOVERY_CHANNELS, [
			"semanticscholar",
			"pubmed",
			"europepmc",
			"biorxiv",
			"medrxiv",
			"crossref",
			"datacite",
			"osf",
			"zenodo",
			"clinicaltrials",
			"dblp",
			"eric",
			"chemrxiv",
			"eartharxiv",
			"psyarxiv",
			"socarxiv",
			"lens",
			"dimensions",
		]);
		assert.deepEqual(MULTILINGUAL_DISCOVERY_CHANNELS, [
			"openalex",
			"trdizin",
			"yoktez",
			"dergipark",
			"doaj",
			"core",
			"openaire",
			"harman",
		]);
		const enSet = new Set(EN_ONLY_DISCOVERY_CHANNELS);
		for (const ch of MULTILINGUAL_DISCOVERY_CHANNELS) {
			assert.equal(enSet.has(ch), false, `Kanal hem EN-only hem multilingual olamaz: ${ch}`);
		}
		assert.equal(SCRAPE_EXTENDED_DISCOVERY_CHANNELS.length, 26);
		assert.deepEqual(
			new Set(SCRAPE_EXTENDED_DISCOVERY_CHANNELS),
			new Set([...EN_ONLY_DISCOVERY_CHANNELS, ...MULTILINGUAL_DISCOVERY_CHANNELS]),
		);
	});
});

describe("coverage.mjs extended channels & 18-channel baseline", () => {
	it("keeps RESEARCH_CHANNELS at 18 baseline channels and accepts all 10 extended channels when declared", () => {
		assert.equal(RESEARCH_CHANNELS.length, 18);
		assert.deepEqual(EXTENDED_RESEARCH_CHANNELS, [
			"bioc",
			"openaire",
			"datacite",
			"harman",
			"osf",
			"zenodo",
			"clinicaltrials",
			"opencitations",
			"dblp",
			"eric",
			"iascholar",
			"chemrxiv",
			"eartharxiv",
			"psyarxiv",
			"socarxiv",
			"lens",
			"dimensions",
			"orcid",
			"cited_by",
			"journal_check",
		]);

		// 18-channel baseline still passes without declaring extended channels
		const baseline = validateChannelCoverage(CHANNEL_COVERAGE);
		assert.equal(baseline.ok, true, baseline.problems.join("\n"));
		assert.equal(baseline.summary?.topicAttempted, 6);
		assert.equal(baseline.summary?.attempted, 10);

		// Declaring all 10 extended channels alongside baseline passes cleanly
		const withExtended = validateChannelCoverage([
			...CHANNEL_COVERAGE,
			{ channel: "openaire", status: "ok", query: "test", results: 3, used: 1 },
			{ channel: "datacite", status: "ok", query: "test", results: 2, used: 1 },
			{ channel: "harman", status: "empty", query: "test", results: 0, used: 0 },
			{ channel: "osf", status: "n/a", reason: "Konu dışı" },
			{ channel: "zenodo", status: "n/a", reason: "Konu dışı" },
			{ channel: "clinicaltrials", status: "n/a", reason: "Klinik değil" },
			{ channel: "dblp", status: "error", query: "test" },
			{ channel: "eric", status: "n/a", reason: "Eğitim dışı" },
			{ channel: "bioc", status: "ok", query: "PMC123", results: 1, used: 1 },
			{ channel: "opencitations", status: "ok", query: "10.1000/test", results: 4, used: 2 },
		]);
		assert.equal(withExtended.ok, true, withExtended.problems.join("\n"));
		// 6 baseline topic + openaire + datacite + harman + dblp = 10 topicAttempted (bioc & opencitations are not topic channels)
		assert.equal(withExtended.summary?.topicAttempted, 10);
		// 10 baseline attempted + 4 topic extended + bioc + opencitations = 16 attempted
		assert.equal(withExtended.summary?.attempted, 16);

		// Unknown channel is still rejected
		const unknown = validateChannelCoverage([
			...CHANNEL_COVERAGE,
			{ channel: "unknown_source_xyz", status: "ok", query: "test", results: 1, used: 1 },
		]);
		assert.equal(unknown.ok, false);
		assert.match(unknown.problems.join("\n"), /Bilinmeyen kanal: unknown_source_xyz/);
	});
});
