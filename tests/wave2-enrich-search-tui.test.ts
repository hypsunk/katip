import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	formatSearchResult,
	registerSearchCommand,
	saveSearchRecordsToLibrary,
	splitSearchInvocation,
} from "../extensions/research-tools/commands/search-command.js";
import { citationContexts } from "../extensions/research-tools/databases/science-database-citation-contexts.js";
import {
	attachPmcFullTextLinks,
	buildPmcFullTextLinks,
	resolvePmcFullTextLinks,
} from "../extensions/research-tools/engine/batch-doi-enrich.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import {
	collectResearchRunItems,
	createResearchInspectorComponent,
} from "../extensions/research-tools/ui/research-inspector.js";
import { resolveKatipToolRenderer } from "../extensions/research-tools/ui/tool-renderers.js";
import { INVENTORY_SCHEMA_VERSION, readReferenceLibrary } from "../scripts/lib/research/index.mjs";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

test("batch-doi-enrich builds/attaches PMC full-text links and batch-reconcile exposes pmcLinks", async (t) => {
	const links = buildPmcFullTextLinks("PMC123456");
	assert.match(links.europePmcFullTextXmlUrl, /PMC123456\/fullTextXML/);
	assert.match(links.ncbiBiocJsonUrl, /BioC_json\/PMC123456/);
	assert.deepEqual(resolvePmcFullTextLinks("pmc123456"), links);
	assert.equal(resolvePmcFullTextLinks(null), null);

	const rec: { pmcid?: string | null; fullTextUrls?: string[] } = { pmcid: "pmc123456", fullTextUrls: [] };
	attachPmcFullTextLinks(rec);
	assert.equal(rec.pmcid, "PMC123456");
	assert.equal(rec.fullTextUrls?.length, 2);

	const workspace = mkdtempSync(join(tmpdir(), "katip-w2d-rec-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	writeFileSync(
		join(workspace, "outputs", ".drafts", "pmc-test-inventory.json"),
		JSON.stringify({
			schemaVersion: INVENTORY_SCHEMA_VERSION,
			slug: "pmc-test",
			topic: "PMC Test",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			queries: { englishQuery: "pmc", turkishDirect: "pmc", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [],
			queryLog: [],
			rawCount: 1,
			duplicates: 0,
			records: [{
				recordId: "R1", title: "PMC Paper", authors: ["Ali, V."], year: 2025, venue: "Med J",
				doi: null, doiUrl: null, doiResolution: "unresolved", arxivId: null, pmid: "12345", pmcid: "PMC998877",
				abstract: "Test abstract", openAccessPdf: null, scidbPdf: null, scidbUrl: null,
				scidbStatus: "n/a", arxivDoiStatus: "n/a", unpaywallStatus: "n/a", citationCount: null,
				integrity: "unknown", integrityNotices: [], url: null, sources: ["europepmc"], effectiveIndexes: ["europepmc"],
			}],
		}),
		"utf8",
	);

	const res = await runBatchReconcile(
		{ workspace, slug: "pmc-test", skipSciDb: true },
		{ searchFn: async () => ({ results: [] }) },
	);
	assert.equal(res.compactRecords[0]?.fullTextSource, "pmc");
	assert.equal(res.compactRecords[0]?.pmcLinks?.europePmcFullTextXmlUrl, "https://www.ebi.ac.uk/europepmc/webservices/rest/PMC998877/fullTextXML");
	assert.equal(res.compactRecords[0]?.pmcLinks?.ncbiBiocJsonUrl, "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC998877/unicode");
});

test("batch-scrape saves to library by default, respects saveToLibrary:false, and runs offline verifyIntegrity", async (t) => {
	const wsDefault = mkdtempSync(join(tmpdir(), "katip-w2d-scrape-on-"));
	const wsOptOut = mkdtempSync(join(tmpdir(), "katip-w2d-scrape-off-"));
	const rwDir = mkdtempSync(join(tmpdir(), "katip-w2d-rw-"));
	t.after(() => {
		rmSync(wsDefault, { recursive: true, force: true });
		rmSync(wsOptOut, { recursive: true, force: true });
		rmSync(rwDir, { recursive: true, force: true });
	});

	const retractedDoi = "10.1000/scrape.retracted";
	const csvPath = join(rwDir, "retraction-watch.csv");
	writeFileSync(csvPath, [
		"Record ID,Title,Subject,Institution,RetractionDate,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
		`1,Retracted Paper,Med,Uni,2024/01/01,Fraud,10.1000/notice,${retractedDoi},Retraction,No,`,
	].join("\n"), "utf8");

	const searchFn = async (params: { source: string }) =>
		params.source === "openalex"
			? { results: [{ title: "Retracted Paper", authors: ["Kaya, A."], year: 2024, venue: "J Test", doi: retractedDoi }] }
			: { results: [] };

	const resOn = await runBatchScrape(
		{
			workspace: wsDefault, slug: "tarama-on", turkishDirect: "test", englishDirect: "test",
			channels: ["openalex"], skipSciDb: true, exportFormats: [], verifyIntegrity: true,
		},
		{ searchFn, unpaywallEmail: "", retractionWatchCachePath: csvPath },
	);
	assert.equal(resOn.librarySaved?.added, 1);
	assert.equal(resOn.integritySummary?.retracted, 1);
	const lib = readReferenceLibrary(wsDefault);
	assert.equal(lib.entries.length, 1);
	assert.equal(lib.entries[0]?.integrity, "retracted");

	const resOff = await runBatchScrape(
		{
			workspace: wsOptOut, slug: "tarama-off", turkishDirect: "test", englishDirect: "test",
			channels: ["openalex"], skipSciDb: true, exportFormats: [], saveToLibrary: false,
		},
		{ searchFn, unpaywallEmail: "" },
	);
	assert.equal(resOff.librarySaved, undefined);
	assert.equal(existsSync(join(wsOptOut, "outputs", ".library", "references.json")), false);
});

test("citationContexts attaches summary via summarizeContexts", async (t) => {
	const originalFetch = globalThis.fetch;
	const prevNoPace = process.env.KATIP_NO_REQUEST_PACING;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	t.after(() => {
		globalThis.fetch = originalFetch;
		if (prevNoPace === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
		else process.env.KATIP_NO_REQUEST_PACING = prevNoPace;
	});

	globalThis.fetch = async () =>
		new Response(JSON.stringify({
			data: [
				{
					contexts: ["We apply this baseline directly."],
					intents: ["method"],
					isInfluential: true,
					citingPaper: { paperId: "a".repeat(40), title: "Citing One", year: 2025, externalIds: { DOI: "10.1000/c1" } },
				},
			],
		}), { status: 200, headers: { "content-type": "application/json" } });

	const res = await citationContexts({ query: "DOI:10.1000/target", limit: 5 });
	assert.deepEqual(res.summary, { influential: 1, withContext: 1, distinctCiting: 1 });
});

test("/arama formats citations, integrity, bioc, openalex_* and supports --kaydet / saveSearchRecordsToLibrary", async (t) => {
	const citeText = formatSearchResult({
		source: "semanticscholar", mode: "citations", query: "DOI:10.1000/x",
		summary: { influential: 1, withContext: 1, distinctCiting: 1 },
		results: [{ title: "Takip Çalışması", year: 2025, intents: ["method"], isInfluential: true, contexts: ["Yöntem doğrudan kullanıldı."] }],
	});
	assert.match(citeText, /etkili 1 · bağlamlı 1 · tekil kaynak 1/);
	assert.match(citeText, /★ etkili/);
	assert.match(citeText, /Yöntem doğrudan kullanıldı/);

	const integrityText = formatSearchResult({
		source: "integrity", mode: "integrity", query: "10.1000/bad",
		results: [{ doi: "10.1000/bad", status: "retracted", notices: [{ label: "Retraction" }], retractionWatch: { nature: "Retraction" } }],
	});
	assert.match(integrityText, /GERİ ÇEKİLMİŞ/);
	assert.match(integrityText, /Retraction Watch/);

	const biocText = formatSearchResult({
		source: "bioc", mode: "bioc", query: "PMC12345",
		results: [{ title: "BioC Paper", pmcid: "PMC12345", sections: [{ title: "Introduction", text: "Background text." }, { title: "Methods", text: "Protocol." }] }],
	});
	assert.match(biocText, /bölümler: Introduction, Methods/);

	const oaExactText = formatSearchResult({
		source: "openalex", mode: "openalex_search_works", query: "openalex_search_works:crispr", api_total: 10,
		records: [{ title: "CRISPR Work", publication_year: 2024, cited_by_count: 42, authors: [{ name: "Doudna" }], source: { display_name: "Nature" } }],
	});
	assert.match(oaExactText, /CRISPR Work\*\* \(2024\)/);
	assert.match(oaExactText, /42 atıf/);

	assert.deepEqual(splitSearchInvocation("openalex --kaydet crispr"), { site: "openalex", query: "crispr", save: true });

	const workspace = mkdtempSync(join(tmpdir(), "katip-w2d-arama-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const saved = saveSearchRecordsToLibrary(workspace, [{ title: "Kaydedilen Makale", authors: [{ name: "Yılmaz, A." }], year: 2025, doi: "10.1000/saved" }]);
	assert.equal(saved.added, 1);

	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	registerSearchCommand({
		registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			if (name === "arama") handler = spec.handler;
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	} as any, {
		search: async () => ({
			source: "openalex", mode: "search", query: "crispr", totalCount: 1,
			results: [{ title: "CLI Kayıt", year: 2025, doi: "10.1000/cli-save" }],
		}),
	});
	const notes: string[] = [];
	await handler!("openalex --kaydet crispr", {
		hasUI: false, cwd: workspace,
		ui: { select: async () => undefined, notify: (m: string) => notes.push(m), setEditorText: () => {} },
	});
	assert.ok(notes.some((n) => n.includes("Kütüphaneye kaydedildi")));
	assert.equal(readReferenceLibrary(workspace).entries.length, 2);
});

test("tool-renderers supports 4 new tools + reconcile badges and research-inspector lists outputs/.tez/", (t) => {
	for (const toolName of ["katip_docx_yok_tez", "katip_docx_dergipark", "katip_kaynak", "katip_tez"]) {
		const renderer = resolveKatipToolRenderer(toolName);
		assert.ok(renderer, `${toolName} renderer tanımlı olmalı`);
		const callLines = renderer!.renderCall!({ slug: "ornek", islem: "birlestir" }, mockTheme, {} as any).render(100);
		assert.ok(callLines.join("\n").length > 0);
		const resLines = renderer!.renderResult!(
			{ content: [{ type: "text", text: "Tamamlandı" }], details: { outputPath: "outputs/ornek.docx", profile: "itu", total: 3, chapterCount: 5 } } as any,
			{ expanded: false, isPartial: false },
			mockTheme,
			{ args: { islem: "birlestir" } } as any,
		).render(100);
		assert.match(resLines.join("\n"), /✓/);
	}

	const reconcileRenderer = resolveKatipToolRenderer("katip_kimlik_uzlastir")!;
	const recLines = reconcileRenderer.renderResult!(
		{
			content: [{ type: "text", text: "Uzlaştırıldı" }],
			details: {
				uniqueCount: 2,
				records: [
					{ title: "RCT Çalışması", doi: "10.1000/r1", studyDesign: "rct", fullTextUrl: "https://example.org/1.pdf", integrity: "clean" },
					{ title: "Geri Çekilen", doi: "10.1000/r2", studyDesign: "observational", fullTextUrl: null, integrity: "retracted" },
				],
			},
		} as any,
		{ expanded: false, isPartial: false },
		mockTheme,
		{ args: { slug: "test" } } as any,
	).render(120).join("\n");
	assert.match(recLines, /tam metin 1\/2/);
	assert.match(recLines, /1 geri çekilmiş/);
	assert.match(recLines, /rct\(1\)/);
	assert.match(recLines, /GERİ ÇEKİLMİŞ/);

	const workspace = mkdtempSync(join(tmpdir(), "katip-w2d-insp-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs", ".tez", "migren-tezi"), { recursive: true });
	writeFileSync(
		join(workspace, "outputs", ".tez", "migren-tezi", "tez.json"),
		JSON.stringify({ slug: "migren-tezi", title: "Migren Tezi", profile: "itu", citationStyle: "apa", chapters: [{ file: "b1.md" }, { file: "b2.md" }] }),
		"utf8",
	);
	const items = collectResearchRunItems(workspace);
	assert.equal(items.length, 1);
	assert.equal(items[0]?.kind, "thesis");
	assert.equal(items[0]?.slug, "migren-tezi");
	assert.equal(items[0]?.thesisChapterCount, 2);

	const comp = createResearchInspectorComponent(
		items,
		{ terminal: { rows: 24 }, requestRender: () => {} } as any,
		mockTheme,
		{ matches: () => false } as any,
		() => {},
	);
	const rendered = comp.render(100).join("\n");
	assert.match(rendered, /Migren Tezi/);
	assert.match(rendered, /\/docx migren-tezi yok-tez/);
	assert.match(rendered, /\/tez/);
});
