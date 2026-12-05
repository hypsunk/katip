import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import {
	captureReceipts,
	detectFullTextRecordIds,
	handleQuickScanPublish,
	type CapturedReceipt,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerAlphaTools } from "../extensions/research-tools/providers/alpha.js";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	parseBibtex,
	parseCslJson,
	readReferenceLibrary,
	resolveWorkspaceRoot,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-reconcile-ft-"));
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	const doi = overrides.doi ?? null;
	return {
		recordId: overrides.recordId,
		title: overrides.title,
		authors: overrides.authors ?? ["Yazar, A."],
		year: overrides.year ?? 2024,
		venue: overrides.venue ?? "Test Journal",
		abstract: overrides.abstract ?? "Özet metni.",
		citationCount: overrides.citationCount ?? null,
		doi,
		arxivId: overrides.arxivId ?? null,
		pmid: overrides.pmid ?? null,
		pmcid: overrides.pmcid ?? null,
		url: overrides.url ?? (doi ? `https://doi.org/${doi}` : null),
		doiUrl: overrides.doiUrl ?? (doi ? `https://doi.org/${doi}` : null),
		openAccessPdf: overrides.openAccessPdf ?? null,
		scidbPdf: overrides.scidbPdf ?? null,
		scidbStatus: overrides.scidbStatus ?? "n/a",
		arxivDoiStatus: overrides.arxivDoiStatus ?? "n/a",
		unpaywallStatus: overrides.unpaywallStatus ?? "n/a",
		doiResolution: overrides.doiResolution ?? (doi ? "existing" : "unresolved"),
		integrity: overrides.integrity ?? "clean",
		integrityNotices: overrides.integrityNotices ?? [],
		sources: overrides.sources ?? ["pubmed"],
		effectiveIndexes: overrides.effectiveIndexes ?? ["pubmed"],
		preprintOfDoi: overrides.preprintOfDoi ?? null,
		publishedVersionDoi: overrides.publishedVersionDoi ?? null,
	};
}

function writeInventory(workspace: string, slug: string, records: CanonicalRecord[]): string {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const inventory: ResearchInventory = {
		schemaVersion: 1,
		slug,
		topic: "Tam metin uzlaştırma testi",
		createdAt: "2026-11-22T10:00:00.000Z",
		updatedAt: "2026-11-22T10:00:00.000Z",
		rawCount: records.length,
		duplicates: 0,
		queries: {
			englishQuery: "full text reconciliation test",
			turkishDirect: "tam metin uzlaştırma testi",
			turkishSynonym: null,
			extraEnglishQueries: [],
		},
		channelStats: [{ channel: "pubmed", status: "ok", returned: records.length, detail: "" }],
		queryLog: [],
		records,
	};
	writeFileAtomicSync(join(workspaceRoot, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inventory, null, 2)}\n`);
	return workspaceRoot;
}

describe("research reconcile fulltext access & receipt detection", () => {
	it("runBatchReconcile exposes fullTextUrl/fullTextSource priority (pmc > open_access_pdf > arxiv_html > scidb), metadata fields, and 900-char abstractSnippet", async () => {
		const ws = makeTempWorkspace();
		try {
			const slug = "ft-priority";
			const exact900 = "A".repeat(900);
			const over900 = `${"B".repeat(920)} tail`;
			writeInventory(ws, slug, [
				makeRecord({
					recordId: "R1",
					title: "PMC wins over OA PDF, arXiv, SciDB",
					doi: "10.1000/oa.1",
					pmcid: "PMC111111",
					arxivId: "2401.00001",
					openAccessPdf: "https://example.org/r1.pdf",
					scidbPdf: "https://scidb.example/r1.pdf",
					citationCount: 42,
					abstract: exact900,
				}),
				makeRecord({
					recordId: "R2",
					title: "OA PDF wins over arXiv and SciDB when PMCID absent",
					doi: "10.1000/pmc.2",
					openAccessPdf: "https://example.org/r2.pdf",
					arxivId: "2401.00002",
					scidbPdf: "https://scidb.example/r2.pdf",
					citationCount: 0,
					abstract: over900,
				}),
				makeRecord({
					recordId: "R3",
					title: "arXiv HTML wins over SciDB",
					doi: "10.1000/arxiv.3",
					arxivId: "2401.00003",
					scidbPdf: "https://scidb.example/r3.pdf",
				}),
				makeRecord({
					recordId: "R4",
					title: "SciDB fallback when no OA/PMC/arXiv",
					doi: "10.1000/scidb.4",
				}),
				makeRecord({
					recordId: "R5",
					title: "No full text access available",
					url: "https://example.org/r5",
				}),
			]);

			const result = await runBatchReconcile(
				{ workspace: ws, slug },
				{
					unpaywallEmail: null,
					batchArxivLookupFn: async () => new Map(),
					batchOpenAlexLookupFn: async () => [],
					searchFn: async (params) => {
						if (params.source === "scidb" && params.query === "10.1000/scidb.4") {
							return { source: "scidb", mode: "doi", results: [{ pdfUrl: "https://scidb.example/r4.pdf" }] };
						}
						if (params.source === "scidb") {
							return { source: "scidb", mode: "doi", results: [], doiNotInSciDb: true };
						}
						if (params.source === "crossref" && params.query.includes("retraction")) {
							return { source: "crossref", results: [] };
						}
						return { source: params.source, results: [] };
					},
				},
			);

			const byTitle = new Map(result.compactRecords.map((r) => [r.title, r]));
			const r1 = byTitle.get("PMC wins over OA PDF, arXiv, SciDB")!;
			const r2 = byTitle.get("OA PDF wins over arXiv and SciDB when PMCID absent")!;
			const r3 = byTitle.get("arXiv HTML wins over SciDB")!;
			const r4 = byTitle.get("SciDB fallback when no OA/PMC/arXiv")!;
			const r5 = byTitle.get("No full text access available")!;

			assert.equal(r1.fullTextSource, "pmc");
			assert.equal(r1.fullTextUrl, "https://pmc.ncbi.nlm.nih.gov/articles/PMC111111/");
			assert.equal(r1.openAccessPdf, "https://example.org/r1.pdf");
			assert.equal(r1.pmcid, "PMC111111");
			assert.equal(r1.citationCount, 42);
			assert.equal(r1.abstractSnippet, exact900);

			assert.equal(r2.fullTextSource, "open_access_pdf");
			assert.equal(r2.fullTextUrl, "https://example.org/r2.pdf");
			assert.equal(r2.citationCount, 0);
			assert.ok(r2.abstractSnippet && r2.abstractSnippet.endsWith("…") && r2.abstractSnippet.length === 901);

			assert.equal(r3.fullTextSource, "arxiv_html");
			assert.equal(r3.fullTextUrl, "https://arxiv.org/html/2401.00003");

			assert.equal(r4.fullTextSource, "scidb");
			assert.equal(r4.fullTextUrl, "https://scidb.example/r4.pdf");
			assert.equal(r4.scidbPdf, "https://scidb.example/r4.pdf");

			assert.equal(r5.fullTextSource, null);
			assert.equal(r5.fullTextUrl, null);

			assert.match(result.summaryText, /Tam metin erişilebilir aday: 4\/5/);

			const ndjsonLines = result.summaryText
				.split("\n")
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			assert.equal(ndjsonLines.length, 5);
			const ndjsonR1 = ndjsonLines.find((item) => item.title === r1.title)!;
			assert.equal(ndjsonR1.fullTextSource, "pmc");
			const ndjsonR2 = ndjsonLines.find((item) => item.title === r2.title)!;
			assert.equal(ndjsonR2.citationCount, 0);
			assert.equal(ndjsonR2.fullTextSource, "open_access_pdf");
			const ndjsonR5 = ndjsonLines.find((item) => item.title === r5.title)!;
			assert.equal("fullTextUrl" in ndjsonR5, false);
			assert.equal("pmcid" in ndjsonR5, false);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("handleQuickScanPublish detects full-text reads from fetch_content (scidbPdf + localLabel/title) and katip_science_database_search (europepmc sections & bioc)", () => {
		const ws = makeTempWorkspace();
		try {
			const slug = "ft-receipts";
			const workspaceRoot = writeInventory(ws, slug, [
				makeRecord({
					recordId: "R1",
					title: "SciDB PDF study",
					doi: "10.1000/scidb.10",
					scidbPdf: "https://scidb.example/paper-10.pdf",
				}),
				makeRecord({
					recordId: "R2",
					title: "Europe PMC fulltext sections study",
					pmcid: "PMC998877",
					pmid: "998877",
					doi: "10.1000/epmc.20",
				}),
				makeRecord({
					recordId: "R3",
					title: "BioC fulltext study",
					pmcid: "PMC776655",
					pmid: "776655",
				}),
				makeRecord({
					recordId: "R4",
					title: "Local PDF parse study",
					arxivId: "2405.12345",
				}),
			]);

			const receipts: CapturedReceipt[] = [
				{
					toolCallId: "tc-1",
					toolName: "fetch_content",
					capturedAt: "2026-11-22T10:01:00.000Z",
					url: "https://scidb.example/paper-10.pdf",
					title: "SciDB PDF",
					localLabel: null,
					scope: "full_text",
					complete: true,
					completenessEvidence: "full text",
					artifact: { kind: "text", text: "Methods and results..." },
					raw: {},
				},
				{
					toolCallId: "tc-2",
					toolName: "katip_science_database_search",
					capturedAt: "2026-11-22T10:02:00.000Z",
					url: "https://europepmc.org/article/PMC/PMC998877",
					title: "fulltext:PMC998877",
					localLabel: null,
					scope: "selected_passages",
					complete: false,
					completenessEvidence: "2 bölüm metin parçası",
					artifact: { kind: "sections", sections: [{ section: "Results", text: "Significant improvement." }] },
					raw: { sections: 1 },
				},
				{
					toolCallId: "tc-3",
					toolName: "katip_science_database_search",
					capturedAt: "2026-11-22T10:03:00.000Z",
					url: "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC776655/unicode",
					title: "PMC776655",
					localLabel: null,
					scope: "selected_passages",
					complete: false,
					completenessEvidence: "bioc",
					artifact: { kind: "text", text: "{}" },
					raw: { source: "bioc" },
				},
				{
					toolCallId: "tc-4",
					toolName: "document_parse",
					capturedAt: "2026-11-22T10:04:00.000Z",
					url: null,
					title: "paper-2405.12345.pdf",
					localLabel: "downloads/2405.12345.pdf",
					scope: "full_text",
					complete: true,
					completenessEvidence: "10 pages",
					artifact: { kind: "pages", pages: [{ page: 1, text: "Page 1" }] },
					raw: {},
				},
			];

			const outcome = handleQuickScanPublish({
				workspaceRoot,
				workspace: ws,
				slug,
				receipts,
				judgment: {
					schemaVersion: 1,
					title: "Tam Metin Makbuz Testi",
					question: "Makbuzlar tam metin okumayı algılıyor mu?",
					scores: [
						{ recordId: "R1", relevance: 92, reason: "Doğrudan ilgili" },
						{ recordId: "R2", relevance: 90, reason: "Doğrudan ilgili" },
						{ recordId: "R3", relevance: 88, reason: "Doğrudan ilgili" },
						{ recordId: "R4", relevance: 86, reason: "Doğrudan ilgili" },
					],
					summaries: [
						{ recordId: "R1", summary: "R1 tam metin özeti." },
						{ recordId: "R2", summary: "R2 tam metin özeti." },
						{ recordId: "R3", summary: "R3 tam metin özeti." },
						{ recordId: "R4", summary: "R4 tam metin özeti." },
					],
					takeaways: [{ text: "Dört çalışma da tam metin olarak okundu.", recordIds: ["R1", "R2", "R3", "R4"] }],
					limitations: ["Örnek test sınırlılığı."],
				},
			});

			assert.equal(outcome.ok, true, outcome.text);
			assert.match(outcome.text, /Tam metin okunan: 4/);
			const report = readFileSync(join(workspaceRoot, String(outcome.details.finalPath)), "utf8");
			assert.match(report, /R1|SciDB PDF study/);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("fixes all 5 captureReceipts & detectFullTextRecordIds blind spots (results[], bioc gate, PDF stub/paywall, .txt document_parse, alpha_get_paper, URL/PMID/title/pages)", async (t) => {
		const ws = makeTempWorkspace();
		const home = mkdtempSync(join(tmpdir(), "katip-alpha-ft-"));
		const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, fetch: globalThis.fetch };
		t.after(() => {
			process.env.HOME = saved.HOME;
			process.env.USERPROFILE = saved.USERPROFILE;
			globalThis.fetch = saved.fetch;
			rmSync(ws, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		});

		const inv: ResearchInventory = {
			schemaVersion: 1,
			slug: "blindspots",
			topic: "Kör nokta testi",
			createdAt: "2026-11-24T10:00:00.000Z",
			updatedAt: "2026-11-24T10:00:00.000Z",
			rawCount: 8,
			duplicates: 0,
			queries: { englishQuery: "blind spot test", turkishDirect: "kör nokta", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "europepmc", status: "ok", returned: 8, detail: "" }],
			queryLog: [],
			records: [
				makeRecord({ recordId: "R1", title: "Europe PMC Nested Results Study", pmcid: "PMC111222", pmid: "111222" }),
				makeRecord({ recordId: "R2", title: "BioC Empty Should Not Match", pmcid: "PMC333444", pmid: "333444" }),
				makeRecord({ recordId: "R3", title: "BioC Valid Fulltext Study", pmcid: "PMC555666", pmid: "555666" }),
				makeRecord({ recordId: "R4", title: "Paywalled And Stub Study", url: "https://publisher.example/article/paywall-4", doi: "10.1000/paywall.4" }),
				makeRecord({ recordId: "R5", title: "Local Text Parse Study", doi: "10.1000/txt.5", pmid: "555777" }),
				makeRecord({ recordId: "R6", title: "Hippocampal Consolidation Under Slow Wave Oscillations", url: "http://WWW.Example.ORG/Papers/R6/" }),
				makeRecord({ recordId: "R7", title: "Sparse Autoencoders Interpretability Features", arxivId: "2309.08600" }),
				makeRecord({ recordId: "R8", title: "Custom AlphaSlug Mechanistic Circuits", url: "https://alphaxiv.org/abs/2607.mech-circuits" }),
			],
		};

		// 1. captureScienceDatabase: nested details.results[] + bioc gate
		const epmcReceipts = captureReceipts({
			toolCallId: "sc-epmc",
			toolName: "katip_science_database_search",
			isError: false,
			details: {
				source: "europepmc",
				query: "fulltext:PMC111222",
				results: [{
					pmcid: "PMC111222",
					pmid: "111222",
					title: "Europe PMC Nested Results Study",
					url: "https://europepmc.org/articles/PMC111222",
					fullTextAvailable: true,
					sections: [{ title: "Results", textSnippet: "Primary endpoint improved significantly." }],
				}],
			},
		});
		assert.equal(epmcReceipts.some((r) => r.artifact.kind === "sections"), true);

		const biocEmptyReceipts = captureReceipts({
			toolCallId: "sc-bioc-empty",
			toolName: "katip_science_database_search",
			isError: false,
			details: {
				source: "bioc",
				query: "PMC333444",
				results: [{ pmcid: "PMC333444", fullTextAvailable: false }],
			},
		});
		assert.equal(biocEmptyReceipts.length, 0);

		const biocValidReceipts = captureReceipts({
			toolCallId: "sc-bioc-ok",
			toolName: "katip_science_database_search",
			isError: false,
			details: {
				source: "bioc",
				query: "PMC555666",
				results: [{
					pmcid: "PMC555666",
					title: "BioC Valid Fulltext Study",
					fullTextAvailable: true,
					sections: [{ sectionType: "RESULTS", textSnippet: "BioC passage content." }],
				}],
			},
		});
		assert.equal(biocValidReceipts.length, 1);
		assert.equal(biocValidReceipts[0]!.artifact.kind, "sections");

		// 2. captureFetchContent: PDF stub + short paywall NOT full_text; normalized URL matches R6
		const fetchNonFullReceipts = captureReceipts({
			toolCallId: "fc-nonfull",
			toolName: "fetch_content",
			isError: false,
			details: {},
			structuredContent: {
				urls: [
					{
						url: "https://publisher.example/article/paywall-4",
						title: "PDF Stub",
						content: "PDF extracted and saved to: /tmp/pi-web-pdf/paywall-4.md\n\nPages: 8\nCharacters: 25000",
						error: null,
					},
					{
						url: "https://publisher.example/article/paywall-4?alt=1",
						title: "Paywall",
						status: 403,
						content: "403 Forbidden - Please subscribe or sign in for institutional access to read this article.",
						error: null,
					},
				],
			},
		});
		assert.equal(fetchNonFullReceipts.length, 2);
		assert.ok(fetchNonFullReceipts.every((r) => r.scope === "snippet" && r.complete === false));

		const fetchNormUrlReceipts = captureReceipts({
			toolCallId: "fc-r6",
			toolName: "fetch_content",
			isError: false,
			details: {},
			structuredContent: {
				urls: [{
					url: "https://example.org/papers/r6",
					title: "R6",
					content: "Detailed full text experimental section. ".repeat(40),
					error: null,
				}],
			},
		});
		assert.equal(fetchNormUrlReceipts[0]!.scope, "full_text");

		// 3. captureDocumentParse: .txt support + pages artifact title match
		const parseDir = join(ws, "parsed-tmp");
		mkdirSync(parseDir, { recursive: true });
		const txtPath = join(parseDir, "parsed.txt");
		writeFileSync(txtPath, "PMID: 555777\nTam metin duz metin icerigi burada yer alir.", "utf8");
		const docTxtReceipts = captureReceipts({
			toolCallId: "dp-txt",
			toolName: "document_parse",
			isError: false,
			details: { sourcePath: "downloads/pmid_555777.pdf", outputFormat: "text", outputPath: txtPath, pageCount: 3 },
		});
		assert.equal(docTxtReceipts.length, 1);
		assert.equal(docTxtReceipts[0]!.scope, "full_text");
		assert.equal(docTxtReceipts[0]!.complete, true);
		assert.equal(docTxtReceipts[0]!.artifact.kind, "text");

		const jsonPagesPath = join(parseDir, "parsed.json");
		writeFileSync(
			jsonPagesPath,
			JSON.stringify({ pages: [{ pageNum: 1, text: "Hippocampal Consolidation Under Slow Wave Oscillations\nAuthors..." }] }),
			"utf8",
		);
		const docJsonReceipts = captureReceipts({
			toolCallId: "dp-pages",
			toolName: "document_parse",
			isError: false,
			details: { sourcePath: "downloads/opaque-name.pdf", outputFormat: "json", outputPath: jsonPagesPath, pageCount: 1 },
		});
		assert.equal(docJsonReceipts.length, 1);
		assert.equal(docJsonReceipts[0]!.artifact.kind, "pages");

		// 4. alpha.ts fallback propagation + captureAlphaGetPaper gating
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		globalThis.fetch = (async (req: string | URL | Request) => {
			const url = new URL(String(req));
			if (url.hostname === "export.arxiv.org") {
				return new Response(
					`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2309.08600v1</id><title>Sparse Autoencoders Interpretability Features</title><summary>Abstract only fallback summary.</summary></entry></feed>`,
				);
			}
			throw new Error(`unexpected fetch ${url}`);
		}) as typeof fetch;
		const alphaTools = new Map<string, { execute: (id: string, p: Record<string, unknown>) => Promise<{ content: unknown; details: Record<string, unknown> }> }>();
		registerAlphaTools({ registerTool: (t: { name: string }) => alphaTools.set(t.name, t as never), on: () => () => {} } as unknown as ExtensionAPI, true);
		const fallbackRes = await alphaTools.get("alpha_get_paper")!.execute("ax-fb", { paper: "https://arxiv.org/abs/2309.08600", fullText: true });
		assert.equal(fallbackRes.details.arxivId, "2309.08600");
		assert.equal(fallbackRes.details.isFallback, true);
		assert.equal(fallbackRes.details.fullText, false);

		const alphaFallbackReceipts = captureReceipts({
			toolCallId: "ax-fb",
			toolName: "alpha_get_paper",
			input: { paper: "https://arxiv.org/abs/2309.08600", fullText: true },
			isError: false,
			content: fallbackRes.content,
			details: fallbackRes.details,
		});
		assert.equal(alphaFallbackReceipts[0]!.scope, "abstract");
		assert.equal(alphaFallbackReceipts[0]!.complete, false);

		const alphaAiSummaryReceipts = captureReceipts({
			toolCallId: "ax-ai",
			toolName: "alpha_get_paper",
			input: { paper: "2309.08600", fullText: false },
			isError: false,
			details: { arxivId: "2309.08600", fullText: false, isFallback: false, title: "Sparse Autoencoders Interpretability Features", content: "AI summary ".repeat(150) },
		});
		assert.equal(alphaAiSummaryReceipts[0]!.scope, "selected_passages");
		assert.equal(alphaAiSummaryReceipts[0]!.complete, false);

		const alphaCustomFullReceipts = captureReceipts({
			toolCallId: "ax-full",
			toolName: "alpha_get_paper",
			input: { paper: "https://alphaxiv.org/abs/2607.custom-slug", fullText: true },
			isError: false,
			details: {
				arxivId: "2607.custom-slug",
				fullText: true,
				isFallback: false,
				title: "Custom AlphaSlug Mechanistic Circuits",
				content: "Full text content from alphaXiv.",
			},
		});
		assert.equal(alphaCustomFullReceipts[0]!.scope, "full_text");
		assert.equal(alphaCustomFullReceipts[0]!.complete, true);

		const allReceipts = [
			...epmcReceipts,
			...biocEmptyReceipts,
			...biocValidReceipts,
			...fetchNonFullReceipts,
			...fetchNormUrlReceipts,
			...docTxtReceipts,
			...docJsonReceipts,
			...alphaFallbackReceipts,
			...alphaAiSummaryReceipts,
			...alphaCustomFullReceipts,
		];
		const detected = detectFullTextRecordIds(inv, allReceipts);
		assert.deepEqual(detected, ["R1", "R3", "R5", "R6", "R8"]);
	});

	it("handleQuickScanPublish downgrades unverified full_text claims when receipts exist and supports opt-in saveToLibrary & exportFormats", () => {
		const ws = makeTempWorkspace();
		try {
			const slug = "ground-export";
			const workspaceRoot = writeInventory(ws, slug, [
				makeRecord({
					recordId: "R1",
					title: "Verified Full Text Trial",
					authors: ["Kaya, A.", "Demir, B."],
					year: 2025,
					venue: "Journal of Trials",
					doi: "10.1000/verified.1",
					pmcid: "PMC888111",
				}),
				makeRecord({
					recordId: "R2",
					title: "Abstract Only Claimed Full Text",
					authors: ["Yilmaz, C."],
					year: 2024,
					venue: "Clinical Notes",
					doi: "10.1000/unverified.2",
				}),
				makeRecord({
					recordId: "R3",
					title: "Retracted Paper Must Not Export",
					doi: "10.1000/ret.3",
					integrity: "retracted",
				}),
				makeRecord({
					recordId: "R4",
					title: "Low Relevance Below Threshold",
					doi: "10.1000/low.4",
				}),
			]);

			const receipts: CapturedReceipt[] = [
				{
					toolCallId: "fc-1",
					toolName: "fetch_content",
					capturedAt: "2026-11-24T10:05:00.000Z",
					url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC888111/",
					title: "Verified Full Text Trial",
					localLabel: null,
					scope: "full_text",
					complete: true,
					completenessEvidence: "full text",
					artifact: { kind: "text", text: "Methods and clinical outcomes ".repeat(60) },
					raw: {},
				},
			];

			const judgment = {
				schemaVersion: 1,
				title: "Tam Metin Doğrulama ve Dışa Aktarım",
				question: "Doğrulanmamış tam metin beyanı düşürülüyor mu?",
				scores: [
					{ recordId: "R1", relevance: 94, reason: "Doğrudan ilgili" },
					{ recordId: "R2", relevance: 88, reason: "İlgili" },
					{ recordId: "R3", relevance: 90, reason: "Geri çekilmiş" },
					{ recordId: "R4", relevance: 40, reason: "Alakasız" },
				],
				summaries: [
					{ recordId: "R1", summary: "R1 doğrulandı.", readingDepth: "full_text" },
					{ recordId: "R2", summary: "R2 özetle incelendi ama sahte tam metin iddia edildi.", readingDepth: "full_text" },
				],
				takeaways: [{ text: "R1 ve R2 bulgusu.", recordIds: ["R1", "R2"] }],
				limitations: ["Örnek sınır."],
				readFullTextIds: ["R1", "R2"],
			};

			// 1. Explicit opt-out saveToLibrary: false -> no library, no .bib/.json, unverified R2 downgraded
			const optOutRes = handleQuickScanPublish({ workspaceRoot, workspace: ws, slug, receipts, judgment, saveToLibrary: false });
			assert.equal(optOutRes.ok, true, optOutRes.text);
			assert.deepEqual(optOutRes.details.verifiedFullTextIds, ["R1"]);
			assert.deepEqual(optOutRes.details.downgradedFullTextIds, ["R2"]);
			assert.equal("librarySavedCount" in optOutRes.details, false);
			assert.equal("bibPath" in optOutRes.details, false);
			assert.equal("jsonPath" in optOutRes.details, false);
			assert.equal(existsSync(join(workspaceRoot, DEFAULT_REFERENCE_LIBRARY_RELATIVE)), false);
			assert.match(optOutRes.text, /abstract_only/);
			assert.match(optOutRes.text, /Tam metin okunan: 1/);

			const firstReport = readFileSync(join(workspaceRoot, String(optOutRes.details.finalPath)), "utf8");
			const r2HeadingIdx = firstReport.indexOf("Abstract Only Claimed Full Text");
			assert.ok(r2HeadingIdx > 0);
			assert.match(firstReport.slice(r2HeadingIdx, r2HeadingIdx + 400), /İnceleme düzeyi: Özet ve üstveri/);

			const noReceipts = handleQuickScanPublish({
				workspaceRoot, workspace: ws, slug, overwrite: true, saveToLibrary: false,
				judgment: { ...judgment, directAnswerBlocks: [{ text: "Kaynaklara dayalı yanıt.", recordIds: ["R1", "R2"] }] },
			});
			assert.equal(noReceipts.ok, true, noReceipts.text);
			assert.deepEqual(noReceipts.details.verifiedFullTextIds, []);
			assert.deepEqual(noReceipts.details.downgradedFullTextIds, ["R1", "R2"]);

			// 2. Default saveToLibrary (on) + exportFormats: collision-protected -2 suffix alongside -hizli-2.md
			const defaultSavedOut = handleQuickScanPublish({
				workspaceRoot,
				workspace: ws,
				slug,
				receipts,
				judgment,
				exportFormats: ["bib", "json"],
			});
			assert.equal(defaultSavedOut.ok, true, defaultSavedOut.text);
			assert.equal(defaultSavedOut.details.finalPath, "outputs/ground-export-hizli-2.md");
			assert.equal(defaultSavedOut.details.bibPath, "outputs/ground-export-hizli-2.bib");
			assert.equal(defaultSavedOut.details.jsonPath, "outputs/ground-export-hizli-2.json");
			assert.equal(defaultSavedOut.details.librarySavedCount, 2);

			const lib = readReferenceLibrary(ws);
			assert.equal(lib.entries.length, 2);
			assert.equal(lib.entries.some((e) => e.doi === "10.1000/ret.3"), false);
			assert.equal(lib.entries.some((e) => e.doi === "10.1000/low.4"), false);

			const bibParsed = parseBibtex(readFileSync(join(workspaceRoot, String(defaultSavedOut.details.bibPath)), "utf8"));
			assert.equal(bibParsed.length, 2);
			const cslParsed = parseCslJson(readFileSync(join(workspaceRoot, String(defaultSavedOut.details.jsonPath)), "utf8"));
			assert.equal(cslParsed.length, 2);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
