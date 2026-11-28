import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerChannelLedger } from "../extensions/research-tools/engine/channel-ledger.js";
import { registerBatchReconcileTool, runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { clearSessionResearchBinding, setSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import {
	readChannelReceipts,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(prefix = "katip-reconcile-idem-"): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	const doi = overrides.doi ?? null;
	return {
		authors: ["Yazar, A."],
		year: 2024,
		venue: "Test Journal",
		abstract: "Örnek özet metni.",
		citationCount: 5,
		doi,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: doi ? `https://doi.org/${doi}` : null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf: null,
		scidbPdf: null,
		scidbUrl: null,
		scidbStatus: "n/a",
		arxivDoiStatus: "n/a",
		unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity: "unknown",
		integrityNotices: [],
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
		preprintOfDoi: null,
		publishedVersionDoi: null,
		...overrides,
	};
}

function writeInventory(workspace: string, slug: string, records: CanonicalRecord[], overrides: Partial<ResearchInventory> = {}): void {
	const inventory: ResearchInventory = {
		schemaVersion: 1,
		slug,
		topic: overrides.topic ?? "Cat omega-3 coat health",
		createdAt: "2026-11-24T10:00:00.000Z",
		updatedAt: "2026-11-24T10:00:00.000Z",
		rawCount: records.length,
		duplicates: 0,
		queries: overrides.queries ?? {
			englishQuery: "cat omega-3 coat health",
			turkishDirect: "kedi omega-3 tüy sağlığı",
			turkishSynonym: null,
			extraEnglishQueries: [],
		},
		channelStats: overrides.channelStats ?? [{ channel: "openalex", status: "ok", returned: records.length, detail: "keşif" }],
		queryLog: overrides.queryLog ?? [],
		records,
		...overrides,
	};
	writeFileAtomicSync(join(workspace, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inventory, null, 2)}\n`);
}

describe("batch-reconcile idempotency, OA/SciDB separation, alpha_search ledger & top-N triage", () => {
	it("ikinci runBatchReconcile çağrısı terminal durumları, citationAttempted/abstractEnriched ve yoktez/clinicaltrials kayıtlarını atlar; yeni extraRecords için tam akışı işletir ve channelStats toplamını korur", async () => {
		const workspace = makeTempWorkspace();
		try {
			const slug = "idem-skip";
			writeInventory(workspace, slug, [
				makeRecord({
					recordId: "R1",
					title: "Omega-3 fatty acids improve feline haircoat",
					doi: "10.1000/cat.oa1",
					abstract: null,
					venue: "PMC",
					authors: [],
				}),
				makeRecord({
					recordId: "R2",
					title: "Unresolved feline dermatology conference paper",
					doi: null,
					authors: ["Smith, J."],
					year: 2023,
				}),
				makeRecord({
					recordId: "R3",
					title: "Kedilerde tüy sağlığı yüksek lisans tezi",
					doi: null,
					sources: ["yoktez"],
					effectiveIndexes: ["yoktez"],
				}),
				makeRecord({
					recordId: "R4",
					title: "Feline skin supplement randomized clinical trial",
					doi: null,
					sources: ["clinicaltrials"],
					effectiveIndexes: ["clinicaltrials"],
				}),
				makeRecord({
					recordId: "R5",
					title: "Feline nutrition preprint without official publisher DOI",
					doi: null,
					arxivId: "2401.99999",
					sources: ["arxiv"],
					effectiveIndexes: ["arxiv"],
				}),
			]);

			const calls1: string[] = [];
			const oaCalls1: string[][] = [];
			const res1 = await runBatchReconcile(
				{ workspace, slug },
				{
					unpaywallEmail: "test@example.com",
					batchArxivLookupFn: async (dois) => {
						calls1.push(`arxivBatch:${dois.join(",")}`);
						return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
					},
					batchOpenAlexLookupFn: async (dois) => {
						oaCalls1.push(dois);
						return [
							{
								doi: "https://doi.org/10.1000/cat.oa1",
								ids: { pmid: "https://pubmed.ncbi.nlm.nih.gov/38625527" },
								type: "article",
								referenced_works_count: 24,
								biblio: { volume: "12", issue: "3", first_page: "101", last_page: "110" },
								primary_location: { source: { display_name: "Veterinary Dermatology" } },
								open_access: { is_oa: true, oa_status: "hybrid", oa_url: "https://vetderm.example/article/1" },
								best_oa_location: { pdf_url: "https://vetderm.example/article/1.pdf" },
								authorships: [{ author: { display_name: "Jane Doe" } }],
							},
						];
					},
					searchFn: async (params) => {
						calls1.push(`${params.source}:${params.query}`);
						if (params.source === "pubmed" && params.query.startsWith("metadata:")) {
							return {
								results: [{ pmid: "38625527", abstract: "Omega-3 improved haircoat gloss.", articleTypes: ["Randomized Controlled Trial"] }],
							};
						}
						if (params.source === "unpaywall") {
							return { results: [{ isOpenAccess: true, oaStatus: "hybrid", url_for_pdf: "https://vetderm.example/article/1.pdf", url: "https://vetderm.example/article/1" }] };
						}
						if (params.source === "scidb") {
							return { mode: "doi", results: [], doiNotInSciDb: true };
						}
						if (params.source === "integrity") {
							return { results: [{ doi: "10.1000/cat.oa1", status: "clean" }] };
						}
						return { results: [] };
					},
				},
			);

			// yoktez (R3) & clinicaltrials (R4) must NOT trigger Crossref/OpenAlex citation lookups
			assert.equal(calls1.some((c) => c.includes("tezi")), false);
			assert.equal(calls1.some((c) => c.includes("clinical trial")), false);
			assert.equal(calls1.some((c) => c.startsWith("crossref:Unresolved feline dermatology")), true);
			assert.equal(calls1.some((c) => c.startsWith("arxiv:2401.99999")), true);
			assert.equal(oaCalls1.length, 1);

			const r1After1 = res1.inventory.records.find((r) => r.doi === "10.1000/cat.oa1")!;
			assert.equal(r1After1.abstractEnriched, true);
			assert.equal(r1After1.abstract, "Omega-3 improved haircoat gloss.");
			assert.equal(r1After1.studyDesign, "rct");
			assert.equal(r1After1.oaStatus, "hybrid");
			assert.equal(r1After1.oaLandingUrl, "https://vetderm.example/article/1");
			assert.equal(r1After1.openAccessPdf, "https://vetderm.example/article/1.pdf");
			assert.equal(r1After1.referencedWorksCount, 24);
			assert.equal(r1After1.volume, "12");
			assert.equal(r1After1.issue, "3");
			assert.equal(r1After1.pages, "101-110");

			const r2After1 = res1.inventory.records.find((r) => r.title.includes("Unresolved feline dermatology"))!;
			assert.equal(r2After1.citationAttempted, true);

			// 2. çağrı: yeni 1 extraRecord ekle -> önceki tüm kayıtlar atlanmalı, yalnız yeni DOI işlenmeli, channelStats kümülatif olmalı!
			const calls2: string[] = [];
			const oaCalls2: string[][] = [];
			const arxivBatchCalls2: string[][] = [];
			const res2 = await runBatchReconcile(
				{
					workspace,
					slug,
					extraRecords: [
						{
							title: "Novel Web Study on Cat Omega-3 Coat",
							doi: "10.1000/cat.new2",
							year: 2025,
							source: "alpha_search",
						},
					],
				},
				{
					unpaywallEmail: "test@example.com",
					batchArxivLookupFn: async (dois) => {
						arxivBatchCalls2.push(dois);
						return new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }]));
					},
					batchOpenAlexLookupFn: async (dois) => {
						oaCalls2.push(dois);
						return [];
					},
					searchFn: async (params) => {
						calls2.push(`${params.source}:${params.query}`);
						if (params.source === "unpaywall") {
							return { results: [{ isOpenAccess: false, oaStatus: "closed" }] };
						}
						if (params.source === "scidb") {
							return { mode: "doi", results: [], doiNotInSciDb: true };
						}
						if (params.source === "integrity") {
							return { results: [{ doi: "10.1000/cat.new2", status: "clean" }] };
						}
						return { results: [] };
					},
				},
			);

			assert.equal(calls2.some((c) => c.startsWith("crossref:")), false, "2. çağrıda Crossref tekrar çalışmamalı");
			assert.equal(calls2.some((c) => c.startsWith("arxiv:2401.99999")), false, "arXiv ID döngüsü tekrar çalışmamalı");
			assert.equal(calls2.some((c) => c.startsWith("pubmed:metadata:")), false, "PubMed efetch tekrar çalışmamalı");
			assert.deepEqual(arxivBatchCalls2, [["10.1000/cat.new2"]]);
			assert.deepEqual(oaCalls2, [["10.1000/cat.new2"]]);
			assert.deepEqual(
				calls2.filter((c) => c.startsWith("unpaywall:")),
				["unpaywall:10.1000/cat.new2"],
			);
			assert.deepEqual(
				calls2.filter((c) => c.startsWith("scidb:")),
				["scidb:10.1000/cat.new2"],
			);
			assert.deepEqual(
				calls2.filter((c) => c.startsWith("integrity:")),
				["integrity:10.1000/cat.new2"],
			);

			// channelStats 2. çağrıda yalnız 1 yeni DOI'ye düşmemeli, tüm 2 DOI'yi toplamalı!
			const uwStat = res2.inventory.channelStats.find((s) => s.channel === "unpaywall")!;
			assert.equal(uwStat.status, "ok");
			assert.equal(uwStat.returned, 1);
			assert.match(uwStat.detail, /2 DOI \(1 açık erişim, 1 kapalı\)/);

			const intStat = res2.inventory.channelStats.find((s) => s.channel === "integrity")!;
			assert.equal(intStat.returned, 2);
			assert.match(intStat.detail, /2 DOI denetlendi/);

			const alphaStat = res2.inventory.channelStats.find((s) => s.channel === "alpha_search")!;
			assert.equal(alphaStat.status, "ok");
			assert.equal(alphaStat.returned, 1);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("SciDB openAccessPdf/pmcid/arxivId mevcut DOI'leri atlar; Unpaywall, OpenAlex ve SciDB HTML iniş sayfalarını oaLandingUrl/scidbUrl'e ayırır", async () => {
		const workspace = makeTempWorkspace();
		try {
			const slug = "oa-scidb-sep";
			writeInventory(workspace, slug, [
				makeRecord({ recordId: "R1", title: "Already OA PDF", doi: "10.1000/has.oa", openAccessPdf: "https://oa.org/1.pdf" }),
				makeRecord({ recordId: "R2", title: "Already PMCID", doi: "10.1000/has.pmc", pmcid: "PMC123456" }),
				makeRecord({ recordId: "R3", title: "Already arXiv", doi: "10.1000/has.arxiv", arxivId: "2402.00001" }),
				makeRecord({ recordId: "R4", title: "Closed DOI with Unpaywall landing page", doi: "10.1000/need.uw" }),
				makeRecord({ recordId: "R5", title: "SciDB HTML fallback only", doi: "10.1000/need.scidb" }),
				makeRecord({ recordId: "R6", title: "OpenAlex HTML oa_url only", doi: "10.1000/oa.html", abstract: null }),
			]);

			const scidbQueries: string[] = [];
			const res = await runBatchReconcile(
				{ workspace, slug },
				{
					unpaywallEmail: "test@example.com",
					batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
					batchOpenAlexLookupFn: async () => [
						{
							doi: "https://doi.org/10.1000/oa.html",
							type: "review",
							open_access: { is_oa: true, oa_status: "gold", oa_url: "https://journal.example/articles/oa-html" },
						},
					],
					searchFn: async (params) => {
						if (params.source === "unpaywall") {
							if (params.query === "10.1000/need.uw") {
								return {
									results: [
										{
											isOpenAccess: true,
											oa_status: "green",
											url_for_pdf: "https://repo.example/4.pdf",
											url: "https://repo.example/handle/4",
										},
									],
								};
							}
							if (params.query === "10.1000/oa.html") {
								return {
									results: [
										{
											isOpenAccess: true,
											oaStatus: "gold",
											url: "https://journal.example/articles/oa-html",
										},
									],
								};
							}
							return { results: [{ isOpenAccess: false }] };
						}
						if (params.source === "scidb") {
							scidbQueries.push(params.query);
							if (params.query === "10.1000/need.scidb") {
								return {
									mode: "doi",
									results: [
										{
											recordUrl: "https://annas-archive.gl/scidb/10.1000/need.scidb/",
											sciDbUrl: "https://annas-archive.gl/scidb/10.1000/need.scidb/",
										},
									],
								};
							}
							return { mode: "doi", results: [], doiNotInSciDb: true };
						}
						return { results: [] };
					},
				},
			);

			assert.equal(scidbQueries.includes("10.1000/has.oa"), false);
			assert.equal(scidbQueries.includes("10.1000/has.pmc"), false);
			assert.equal(scidbQueries.includes("10.1000/has.arxiv"), false);

			const r4 = res.inventory.records.find((r) => r.doi === "10.1000/need.uw")!;
			assert.equal(r4.openAccessPdf, "https://repo.example/4.pdf");
			assert.equal(r4.oaLandingUrl, "https://repo.example/handle/4");

			const r5 = res.inventory.records.find((r) => r.doi === "10.1000/need.scidb")!;
			assert.equal(r5.scidbStatus, "found");
			assert.equal(r5.scidbPdf, null);
			assert.equal(r5.scidbUrl, "https://annas-archive.gl/scidb/10.1000/need.scidb/");
			assert.equal(r5.oaLandingUrl, "https://annas-archive.gl/scidb/10.1000/need.scidb/");

			const r6 = res.inventory.records.find((r) => r.doi === "10.1000/oa.html")!;
			assert.equal(r6.openAccessPdf, null);
			assert.equal(r6.oaLandingUrl, "https://journal.example/articles/oa-html");
			assert.equal(r6.studyDesign, "review");

			const ndjsonLines = res.summaryText
				.split("\n")
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const r6Ndjson = ndjsonLines.find((line) => line.doi === "10.1000/oa.html")!;
			assert.equal(r6Ndjson.oaLandingUrl, "https://journal.example/articles/oa-html");
			assert.equal("openAccessPdf" in r6Ndjson, false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("channel-ledger alpha_search makbuzlarını (semantic/all/error) kaydeder ve runBatchReconcile alpha_search statını gerçek makbuzdan doldurur", async () => {
		const workspace = makeTempWorkspace();
		try {
			const slug = "transformer-interp";
			const runId = "run-alpha-1";
			setSessionResearchBinding(workspace, { slug, runId, workflow: "arastir" });
			const handlers = new Map<string, (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown>();
			registerChannelLedger({
				on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown) {
					handlers.set(name, fn);
				},
			} as never);

			const toolResult = handlers.get("tool_result")!;
			toolResult(
				{
					toolCallId: "tc-alpha-1",
					toolName: "alpha_search",
					input: { query: "sparse autoencoders", mode: "all" },
					isError: false,
					details: {
						query: "sparse autoencoders",
						mode: "all",
						semantic: { results: [{ arxivId: "2309.08600" }, { arxivId: "2401.00001" }] },
						keyword: { results: [{ arxivId: "2402.00002" }] },
					},
				},
				{ cwd: workspace },
			);
			toolResult(
				{
					toolCallId: "tc-alpha-2",
					toolName: "alpha_search",
					input: { query: "empty query" },
					isError: false,
					details: { query: "empty query", mode: "semantic", results: [] },
				},
				{ cwd: workspace },
			);

			const receipts = readChannelReceipts({ workspace, slug, runId });
			const alphaReceipts = receipts.filter((r) => r.tool === "alpha_search");
			assert.equal(alphaReceipts.length, 2);
			assert.equal(alphaReceipts[0]?.source, "alpha_search");
			assert.deepEqual(alphaReceipts[0]?.channels, ["alpha_search"]);
			assert.equal(alphaReceipts[0]?.results, 3);
			assert.equal(alphaReceipts[0]?.status, "ok");
			assert.equal(alphaReceipts[1]?.results, 0);
			assert.equal(alphaReceipts[1]?.status, "empty");

			writeInventory(
				workspace,
				slug,
				[makeRecord({ recordId: "R1", title: "Sparse Autoencoders", doi: "10.1000/sae.1" })],
				{ runId, topic: "Sparse autoencoders" },
			);

			const reconciled = await runBatchReconcile(
				{ workspace, slug, skipSciDb: true, runId },
				{ unpaywallEmail: null, batchArxivLookupFn: async () => new Map(), batchOpenAlexLookupFn: async () => [], searchFn: async () => ({ results: [] }) },
			);
			const alphaStat = reconciled.inventory.channelStats.find((s) => s.channel === "alpha_search");
			assert.equal(alphaStat?.status, "ok");
			assert.equal(alphaStat?.returned, 3);
			assert.match(alphaStat?.detail ?? "", /2 alphaXiv araması/);

			// Error-only alpha_search run propagates status: "error" to channelStats
			const errSlug = "alpha-err-slug";
			const errRunId = "run-alpha-err";
			setSessionResearchBinding(workspace, { slug: errSlug, runId: errRunId, workflow: "arastir" });
			toolResult(
				{
					toolCallId: "tc-alpha-err",
					toolName: "alpha_search",
					input: { query: "broken query" },
					isError: true,
					content: [{ type: "text", text: "alphaXiv connection error" }],
				},
				{ cwd: workspace },
			);
			writeInventory(workspace, errSlug, [makeRecord({ recordId: "R1", title: "Broken", doi: "10.1000/err.1" })], { runId: errRunId });
			const errReconciled = await runBatchReconcile(
				{ workspace, slug: errSlug, skipSciDb: true, runId: errRunId },
				{ unpaywallEmail: null, batchArxivLookupFn: async () => new Map(), batchOpenAlexLookupFn: async () => [], searchFn: async () => ({ results: [] }) },
			);
			assert.equal(errReconciled.inventory.channelStats.find((s) => s.channel === "alpha_search")?.status, "error");
		} finally {
			clearSessionResearchBinding(workspace);
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("top-N triyaj maxSequentialCandidates ile sıralı aramaları ve NDJSON'ı en alakalı adaylarla sınırlar, integrity/OpenAlex tüm envanteri tarar, recordIds tekil hedefi seçer", async () => {
		const workspace = makeTempWorkspace();
		try {
			const slug = "topn-triage";
			const records: CanonicalRecord[] = [
				...Array.from({ length: 12 }, (_, idx) =>
					makeRecord({
						recordId: `R${idx + 1}`,
						title: `Unrelated Aquaculture Salmon Diet ${idx + 1}`,
						doi: `10.1000/noise.${idx + 1}`,
						citationCount: 200 + idx,
						abstract: null,
					}),
				),
				...Array.from({ length: 4 }, (_, idx) =>
					makeRecord({
						recordId: `R${idx + 13}`,
						title: `Cat Omega-3 Haircoat Trial ${idx + 1}`,
						doi: `10.1000/cat.${idx + 1}`,
						citationCount: 5,
						abstract: null,
					}),
				),
			];
			writeInventory(workspace, slug, records, {
				topic: "kedi tüyü omega-3",
				queries: {
					englishQuery: "cat omega-3 haircoat",
					turkishDirect: "kedi tüyü omega-3",
					turkishSynonym: null,
					extraEnglishQueries: [],
				},
			});

			const unpaywallDois: string[] = [];
			const integrityDois: string[] = [];
			const oaDois: string[] = [];
			const res = await runBatchReconcile(
				{ workspace, slug, skipSciDb: true, maxSequentialCandidates: 5 },
				{
					unpaywallEmail: "test@example.com",
					batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
					batchOpenAlexLookupFn: async (dois) => {
						oaDois.push(...dois);
						return [];
					},
					searchFn: async (params) => {
						if (params.source === "unpaywall") unpaywallDois.push(params.query);
						if (params.source === "integrity") {
							integrityDois.push(...params.query.split(","));
							return { results: params.query.split(",").map((doi) => ({ doi, status: "clean" })) };
						}
						return { results: [] };
					},
				},
			);

			// Envanterin tamamı korunur ve integrity + OpenAlex tüm 16 DOI'yi denetler
			assert.equal(res.inventory.records.length, 16);
			assert.equal(integrityDois.length, 16);
			assert.equal(oaDois.length, 16);

			// Sıralı Unpaywall ve NDJSON çıktısı yalnız en iyi 5 adaya indirgenir (tüm 4 kedi kaydı dahil)
			assert.equal(unpaywallDois.length, 5);
			assert.equal(res.compactRecords.length, 5);
			assert.equal(res.compactRecords.slice(0, 4).every((r) => r.title.includes("Cat Omega-3")), true);
			assert.equal(unpaywallDois.filter((d) => d.startsWith("10.1000/cat.")).length, 4);

			// Açık `recordIds` yalnızca hedeflenen kaydı uzlaştırır ve döndürür
			const targetId = res.inventory.records.find((r) => r.doi === "10.1000/noise.1")!.recordId;
			const targetedCalls: string[] = [];
			const targeted = await runBatchReconcile(
				{ workspace, slug, skipSciDb: true, recordIds: [targetId] },
				{
					unpaywallEmail: "test@example.com",
					batchArxivLookupFn: async () => new Map(),
					batchOpenAlexLookupFn: async () => [],
					searchFn: async (params) => {
						targetedCalls.push(`${params.source}:${params.query}`);
						return { results: [] };
					},
				},
			);
			assert.equal(targeted.compactRecords.length, 1);
			assert.equal(targeted.compactRecords[0]?.doi, "10.1000/noise.1");
			assert.deepEqual(
				targetedCalls.filter((c) => c.startsWith("unpaywall:")),
				["unpaywall:10.1000/noise.1"],
			);

			// Araç şeması ve prepareArguments yeni parametreleri doğrular
			const registered = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown }>();
			registerBatchReconcileTool({
				registerTool(tool: Tool) {
					registered.set(tool.name, tool as never);
				},
			} as never);
			const tool = registered.get("katip_kimlik_uzlastir")!;
			const prepared = tool.prepareArguments!({
				slug,
				recordIds: JSON.stringify(["R1", "R2"]),
				maxSequentialCandidates: "25",
				extraRecords: [{ title: "Alpha Paper", source: "alpha_search" }],
			}) as ToolCall["arguments"];
			assert.deepEqual(
				validateToolArguments(tool, { type: "toolCall", id: "tc-1", name: "katip_kimlik_uzlastir", arguments: prepared }),
				prepared,
			);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
