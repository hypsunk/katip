import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerBatchDiscoveryTool, runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { registerBatchReconcileTool, runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { handleQuickScanPublish } from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import {
	readChannelReceipts,
	readJsonFile,
	resolveWorkspaceRoot,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-batch-tools-"));
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	const doi = overrides.doi ?? null;
	return {
		recordId: overrides.recordId,
		title: overrides.title,
		authors: overrides.authors ?? [],
		year: overrides.year ?? null,
		venue: overrides.venue ?? null,
		abstract: overrides.abstract ?? null,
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
		integrity: overrides.integrity ?? "unknown",
		integrityNotices: overrides.integrityNotices ?? [],
		sources: overrides.sources ?? ["pubmed"],
		effectiveIndexes: overrides.effectiveIndexes ?? ["pubmed"],
		preprintOfDoi: overrides.preprintOfDoi ?? null,
		publishedVersionDoi: overrides.publishedVersionDoi ?? null,
	};
}

describe("research batch tools", () => {
	it("runBatchDiscovery scans 20 channels with 3-query Turkish rule, handles duplicate synonym, year flags, blocked envelopes and isolated channel errors", async () => {
		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "uyku-ve-hafiza",
					topic: "Uyku ve bellek pekişmesi",
					englishQuery: "sleep memory consolidation",
					turkishDirect: "uyku bellek pekişmesi",
					turkishSynonym: "UYKU BELLEK PEKİŞMESİ",
					extraEnglishQueries: ["slow wave sleep memory"],
					domainHint: "general",
					yearFrom: 2020,
					yearTo: 2025,
				},
				{
					searchFn: async (params) => {
						calls.push(params);
						if (params.source === "core") {
							throw new Error("CORE gateway timeout (504)");
						}
						if (params.source === "dblp") {
							return { blocked: true, results: [], note: "Anubis PoW" };
						}
						if (params.source === "semanticscholar") {
							return {
								totalCount: 42,
								results: [
									{
										title: "Slow-wave sleep and memory consolidation",
										authors: ["Rasch, B.", "Born, J."],
										year: 2021,
										venue: "Nature Reviews Neuroscience",
										doi: "10.1000/sleep.1",
										url: "https://doi.org/10.1000/sleep.1",
										abstract: "Comprehensive review on slow-wave sleep.",
									},
								],
							};
						}
						if (params.source === "trdizin") {
							return {
								totalCount: 1,
								results: [
									{
										title: "Uyku ve Bellek İlişkisi",
										authors: ["Yılmaz, A."],
										year: 2023,
										venue: "Türk Psikoloji Dergisi",
										doi: "10.1000/tr.1",
									},
								],
							};
						}
						return { totalCount: 0, results: [] };
					},
				},
			);

			const expectedChannels = [
				"semanticscholar", "openalex", "crossref", "pubmed", "europepmc",
				"biorxiv", "medrxiv", "doaj", "core", "trdizin", "yoktez", "dergipark",
				"harman", "openaire", "datacite", "osf", "zenodo", "clinicaltrials", "dblp", "eric",
			];
			const queriedChannels = new Set(calls.map((c) => c.source));
			assert.equal(queriedChannels.size, 20);
			for (const channel of expectedChannels) {
				assert.equal(queriedChannels.has(channel as ScienceDatabaseSearchParams["source"]), true, `missing ${channel}`);
			}

			// Turkish channels receive EN + direct TR; duplicate synonym must NOT trigger a 3rd network call
			for (const trChannel of ["trdizin", "yoktez", "dergipark", "harman"] as const) {
				const trCalls = calls.filter((c) => c.source === trChannel);
				assert.equal(trCalls.length, 2, `${trChannel} should only run EN + direct TR when synonym equals direct`);
			}

			const skippedSynonymLogs = result.inventory.queryLog.filter(
				(entry) => entry.stage === "keşif" && entry.status === "n/a",
			);
			assert.equal(skippedSynonymLogs.length, 4);

			// Year flags passed to supporting adapters (including crossref/europepmc/doaj/yoktez) and omitted from clinicaltrials/core
			for (const yearChannel of ["crossref", "europepmc", "doaj", "yoktez", "openaire", "datacite", "harman", "osf", "zenodo", "dblp", "eric"] as const) {
				const chCalls = calls.filter((c) => c.source === yearChannel);
				assert.ok(chCalls.length > 0 && chCalls.every((c) => c.query.includes("year_from=2020") && c.query.includes("year_to=2025")), `${yearChannel} missing year flags`);
			}
			for (const noYearChannel of ["clinicaltrials", "core"] as const) {
				const chCalls = calls.filter((c) => c.source === noYearChannel);
				assert.ok(chCalls.length > 0 && chCalls.every((c) => !c.query.includes("year_from=") && !c.query.includes("year_to=")), `${noYearChannel} should not receive year flags`);
			}

			const coreStat = result.inventory.channelStats.find((s) => s.channel === "core");
			assert.equal(coreStat?.status, "error");
			const dblpStat = result.inventory.channelStats.find((s) => s.channel === "dblp");
			assert.equal(dblpStat?.status, "blocked");
			assert.ok(dblpStat?.detail.includes("Anubis PoW"));
			const dblpLog = result.inventory.queryLog.find((entry) => entry.source === "dblp");
			assert.equal(dblpLog?.status, "blocked");
			assert.ok(dblpLog?.reason.includes("Anubis PoW"));

			const s2Stat = result.inventory.channelStats.find((s) => s.channel === "semanticscholar");
			assert.equal(s2Stat?.status, "ok");
			assert.equal(result.inventory.records.length, 2);

			assert.equal(existsSync(join(workspace, "outputs", ".drafts", "uyku-ve-hafiza-inventory.json")), true);
			const receipts = readChannelReceipts({ workspace, slug: "uyku-ve-hafiza", since: result.inventory.createdAt });
			assert.ok(receipts.length >= 20);
			assert.ok(receipts.some((r) => r.source === "core" && r.status === "error"));
			assert.ok(receipts.some((r) => r.source === "dblp" && r.status === "error" && r.error?.includes("Anubis PoW")));

			// Also verify non-duplicate Turkish synonym executes a 3rd query per Turkish channel
			const callsWithSynonym: ScienceDatabaseSearchParams[] = [];
			await runBatchDiscovery(
				{
					workspace,
					slug: "uyku-es-anlamli",
					englishQuery: "sleep memory",
					turkishDirect: "uyku bellek",
					turkishSynonym: "uyku hafıza",
				},
				{
					searchFn: async (params) => {
						callsWithSynonym.push(params);
						return { totalCount: 0, results: [] };
					},
				},
			);
			for (const trChannel of ["trdizin", "yoktez", "dergipark", "harman"] as const) {
				assert.equal(callsWithSynonym.filter((c) => c.source === trChannel).length, 3);
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("runBatchReconcile resolves UNPAYWALL_EMAIL from global ~/.katip/.env fallback when unpaywallEmail is omitted", async () => {
		const workspace = makeTempWorkspace();
		const fakeHome = makeTempWorkspace();
		const prevKatipHome = process.env.KATIP_HOME;
		const prevUnpaywall = process.env.UNPAYWALL_EMAIL;
		try {
			mkdirSync(join(fakeHome, ".katip"), { recursive: true });
			writeFileSync(join(fakeHome, ".katip", ".env"), "UNPAYWALL_EMAIL=fallback@example.com\n", "utf8");
			process.env.KATIP_HOME = fakeHome;
			delete process.env.UNPAYWALL_EMAIL;

			const slug = "unpaywall-fallback-test";
			const draftsDir = join(workspace, "outputs", ".drafts");
			mkdirSync(draftsDir, { recursive: true });
			writeFileAtomicSync(
				join(draftsDir, `${slug}-inventory.json`),
				`${JSON.stringify({
					schemaVersion: 1,
					slug,
					topic: "Unpaywall fallback",
					createdAt: "2026-11-21T10:00:00.000Z",
					updatedAt: "2026-11-21T10:00:00.000Z",
					queries: { englishQuery: "unpaywall", turkishDirect: "unpaywall", turkishSynonym: null, extraEnglishQueries: [] },
					channelStats: [],
					queryLog: [],
					rawCount: 1,
					duplicates: 0,
					records: [
						makeRecord({
							recordId: "R1",
							title: "Fallback Test Paper",
							authors: ["Ada, L."],
							year: 2024,
							doi: "10.1000/fallback.1",
							sources: ["openalex"],
							effectiveIndexes: ["openalex"],
						}),
					],
				}, null, 2)}\n`,
			);

			const unpaywallQueries: string[] = [];
			const result = await runBatchReconcile(
				{ workspace, slug, skipSciDb: true },
				{
					searchFn: async (params) => {
						if (params.source === "unpaywall") {
							unpaywallQueries.push(params.query);
							return { results: [{ doi: "10.1000/fallback.1", isOpenAccess: true, pdfUrl: "https://example.org/oa.pdf" }] };
						}
						if (params.source === "integrity") {
							return { results: [{ doi: "10.1000/fallback.1", status: "clean" }] };
						}
						return { results: [] };
					},
				},
			);
			assert.equal(unpaywallQueries.length, 1);
			assert.equal(result.inventory.records[0]?.unpaywallStatus, "oa");
		} finally {
			if (prevKatipHome === undefined) delete process.env.KATIP_HOME;
			else process.env.KATIP_HOME = prevKatipHome;
			if (prevUnpaywall === undefined) delete process.env.UNPAYWALL_EMAIL;
			else process.env.UNPAYWALL_EMAIL = prevUnpaywall;
			rmSync(workspace, { recursive: true, force: true });
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("runBatchReconcile resolves DOIs via arXiv/Crossref/OpenAlex, queries >20 DOIs without cap in 20-item integrity batches, and re-dedupes", async () => {
		const workspace = makeTempWorkspace();
		try {
			const records: CanonicalRecord[] = [
				makeRecord({
					recordId: "R1",
					title: "Neural Scaling Laws for Preprints",
					authors: ["Kaplan, J."],
					year: 2020,
					venue: "arXiv",
					arxivId: "2001.08361",
					url: "https://arxiv.org/abs/2001.08361",
					abstract: "Scaling laws study.",
					sources: ["openalex"],
					effectiveIndexes: ["openalex"],
				}),
				makeRecord({
					recordId: "R2",
					title: "Targeted Drug Delivery Using Polymeric Nanoparticles",
					authors: ["Kaya, M."],
					year: 2023,
					venue: "Journal One",
					url: "https://example.org/r2",
					abstract: "Polymeric nanoparticles review.",
					sources: ["trdizin"],
					effectiveIndexes: ["trdizin"],
				}),
			];

			for (let index = 1; index <= 21; index += 1) {
				const num = String(index).padStart(2, "0");
				records.push(
					makeRecord({
						recordId: `R${index + 2}`,
						title: index === 1 ? "Targeted Drug Delivery Using Polymeric Nanoparticles" : `Clinical Trial Cohort ${num}`,
						authors: index === 1 ? ["Kaya, M."] : [`Author${num}, A.`],
						year: 2023,
						venue: index === 1 ? "Journal One" : `Journal ${num}`,
						doi: `10.1000/doi.${num}`,
						abstract: index === 1 ? "Canonical version." : `Abstract for cohort ${num}.`,
					}),
				);
			}

			const seedInventory: ResearchInventory = {
				schemaVersion: 1,
				slug: "ilac-tasima",
				topic: "Nanoparticle drug delivery",
				createdAt: "2026-11-21T10:00:00.000Z",
				updatedAt: "2026-11-21T10:00:00.000Z",
				rawCount: records.length,
				duplicates: 0,
				queries: {
					englishQuery: "nanoparticle drug delivery",
					turkishDirect: "nanoparçacık ilaç taşıma",
					turkishSynonym: null,
					extraEnglishQueries: [],
				},
				channelStats: [{ channel: "pubmed", status: "ok", returned: 21, detail: "" }],
				queryLog: [],
				records,
			};

			writeFileAtomicSync(join(workspace, "outputs", ".drafts", "ilac-tasima-inventory.json"), `${JSON.stringify(seedInventory, null, 2)}\n`);

			const arxivQueries: string[] = [];
			const integrityBatches: string[] = [];
			const scidbQueries: string[] = [];
			const unpaywallQueries: string[] = [];

			const mockSearch = async (params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> => {
				if (params.source === "arxiv") {
					arxivQueries.push(params.query);
					if (params.query === "2001.08361") {
						return { results: [{ doi: "10.1000/arxiv.solved", arxiv_id: "2001.08361" }] };
					}
					if (params.query === "10.1000/doi.02") {
						throw new Error("arXiv HTTP 429 rate limited");
					}
					return { results: [] };
				}
				if (params.source === "crossref") {
					return {
						results: [
							{
								title: "Completely Unrelated Quantum Gravity Paper",
								authors: ["Doe, Z."],
								year: 1995,
								doi: "10.1000/wrong",
							},
						],
					};
				}
				if (params.source === "openalex") {
					return {
						results: [
							{
								title: "Targeted Drug Delivery Using Polymeric Nanoparticles",
								authors: ["Kaya, M."],
								year: 2023,
								doi: "10.1000/doi.01",
							},
						],
					};
				}
				if (params.source === "scidb") {
					scidbQueries.push(params.query);
					if (params.query === "10.1000/doi.01") {
						return { mode: "doi", results: [{ pdfUrl: "https://scidb.example/doi.01.pdf" }], doiNotInSciDb: false };
					}
					return { mode: "doi", results: [], doiNotInSciDb: true };
				}
				if (params.source === "unpaywall") {
					unpaywallQueries.push(params.query);
					if (params.query === "10.1000/doi.01") {
						return { results: [{ isOpenAccess: true, pdfUrl: "https://oa.example/doi.01.pdf" }] };
					}
					return { results: [{ isOpenAccess: false }] };
				}
				if (params.source === "integrity") {
					integrityBatches.push(params.query);
					const dois = params.query.split(",");
					return {
						results: dois.map((doi) => ({
							doi,
							status: doi === "10.1000/doi.03" ? "retracted" : "clean",
							isRetracted: doi === "10.1000/doi.03",
							notices: doi === "10.1000/doi.03" ? [{ type: "retracted", date: "2024-05-01" }] : [],
						})),
					};
				}
				return { results: [] };
			};

			// First run with unpaywallEmail = null (blocked state recorded cleanly once)
			const blockedResult = await runBatchReconcile(
				{ workspace, slug: "ilac-tasima" },
				{ searchFn: mockSearch, unpaywallEmail: null },
			);

			// Known arxivId resolved in step 1 must NOT be queried again by DOI in step 3
			assert.equal(arxivQueries.includes("2001.08361"), true);
			assert.equal(arxivQueries.includes("10.1000/arxiv.solved"), false);

			// All 22 unique DOIs reach integrity, and all 21 non-arXiv DOIs reach SciDB (no 10/15/20 cap; R1 already has arxivId)
			assert.equal(scidbQueries.length, 21);
			assert.equal(unpaywallQueries.length, 0);
			assert.equal(integrityBatches.length, 2);
			assert.equal(integrityBatches[0].split(",").length, 20);
			assert.equal(integrityBatches[1].split(",").length, 2);

			// R2 resolved via OpenAlex to 10.1000/doi.01 and post-enrichment dedupe merged it with R3
			assert.equal(blockedResult.inventory.records.length, 22);
			assert.equal(blockedResult.inventory.duplicates, 1);

			const doi01 = blockedResult.inventory.records.find((r) => r.doi === "10.1000/doi.01");
			assert.ok(doi01);
			assert.equal(doi01.scidbStatus, "found");
			assert.equal(doi01.scidbPdf, "https://scidb.example/doi.01.pdf");
			assert.equal(doi01.unpaywallStatus, "blocked");
			assert.ok(doi01.sources.includes("trdizin") && doi01.sources.includes("pubmed"));

			const doi02 = blockedResult.inventory.records.find((r) => r.doi === "10.1000/doi.02");
			assert.equal(doi02?.arxivDoiStatus, "error");
			assert.equal(doi02?.scidbStatus, "not_found");

			const doi03 = blockedResult.inventory.records.find((r) => r.doi === "10.1000/doi.03");
			assert.equal(doi03?.integrity, "retracted");

			const blockedLog = blockedResult.inventory.queryLog.filter((q) => q.source === "unpaywall" && q.status === "blocked");
			assert.equal(blockedLog.length, 1);

			// Second run with configured unpaywallEmail queries all 22 DOIs via Unpaywall
			const oaResult = await runBatchReconcile(
				{ workspace, slug: "ilac-tasima", skipSciDb: true },
				{ searchFn: mockSearch, unpaywallEmail: "test@example.com" },
			);
			assert.equal(unpaywallQueries.length, 22);
			const refreshed01 = oaResult.inventory.records.find((r) => r.doi === "10.1000/doi.01");
			assert.equal(refreshed01?.unpaywallStatus, "oa");
			assert.equal(refreshed01?.openAccessPdf, "https://oa.example/doi.01.pdf");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("handleQuickScanPublish validates thresholds/retraction, injects canonical bibliography, and writes report + provenance", () => {
		const workspace = makeTempWorkspace();
		try {
			const workspaceRoot = resolveWorkspaceRoot(workspace);
			const inventory: ResearchInventory = {
				schemaVersion: 1,
				slug: "test-hizli",
				topic: "Klinik AI triyaj",
				createdAt: "2026-11-21T10:00:00.000Z",
				updatedAt: "2026-11-21T11:00:00.000Z",
				rawCount: 4,
				duplicates: 1,
				queries: {
					englishQuery: "clinical AI triage",
					turkishDirect: "klinik yapay zeka triyaj",
					turkishSynonym: null,
					extraEnglishQueries: [],
				},
				channelStats: [
					{ channel: "pubmed", status: "ok", returned: 2, detail: "" },
					{ channel: "unpaywall", status: "blocked", returned: 0, detail: "UNPAYWALL_EMAIL yok" },
					{ channel: "integrity", status: "ok", returned: 2, detail: "" },
				],
				queryLog: [{ stage: "keşif", source: "pubmed", query: "clinical AI triage", status: "ok", returned: 2, used: 2, reason: "keşif" }],
				records: [
					makeRecord({
						recordId: "R1",
						title: "Randomized Evaluation of Clinical AI Triage",
						authors: ["Demir, A.", "Yıldız, B."],
						year: 2024,
						venue: "Lancet Digital Health",
						doi: "10.1000/triage.1",
						pmid: "123456",
						abstract: "Randomized clinical trial.",
						sources: ["pubmed", "openalex"],
						effectiveIndexes: ["pubmed", "openalex"],
						arxivDoiStatus: "not_found",
						scidbStatus: "not_found",
						unpaywallStatus: "blocked",
						integrity: "clean",
					}),
					makeRecord({
						recordId: "R2",
						title: "Retracted Triage Claim Study",
						authors: ["Yanlış, C."],
						year: 2022,
						venue: "Old Journal",
						doi: "10.1000/triage.ret",
						abstract: "Retracted paper.",
						arxivDoiStatus: "not_found",
						scidbStatus: "not_found",
						unpaywallStatus: "blocked",
						integrity: "retracted",
						integrityNotices: [{ type: "retracted", date: "2023-08-01" }],
					}),
					makeRecord({
						recordId: "R3",
						title: "Peripheral Administrative Workflow Note",
						authors: ["Kaya, D."],
						year: 2021,
						venue: "Ops Bulletin",
						url: "https://example.org/r3",
						abstract: "Low relevance workflow note.",
						sources: ["doaj"],
						effectiveIndexes: ["doaj"],
						unpaywallStatus: "blocked",
					}),
				],
			};

			writeFileAtomicSync(join(workspace, "outputs", ".drafts", "test-hizli-inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);

			// 1. Unknown recordId -> rejected
			const badUnknown = handleQuickScanPublish({
				workspaceRoot,
				workspace,
				slug: "test-hizli",
				judgment: {
					schemaVersion: 1,
					title: "Klinik AI Triyaj",
					question: "Klinik AI triyaj etkin mi?",
					scores: [
						{ recordId: "R999", relevance: 90, reason: "Uydurma kimlik" },
						{ recordId: "R1", relevance: 92, reason: "RKÇ" },
						{ recordId: "R2", relevance: 90, reason: "Geri çekilmiş" },
						{ recordId: "R3", relevance: 40, reason: "Düşük alaka" },
					],
					summaries: [{ recordId: "R1", summary: "Özet metni." }],
					takeaways: [{ text: "R1 bulgusu", recordIds: ["R1"], singleSource: true }],
					limitations: ["Özetlere dayalıdır."],
				},
			});
			assert.equal(badUnknown.ok, false);
			assert.equal(badUnknown.details.error, "E_QUICK_SCAN_INVALID");

			// 2. Summarizing a <85 or retracted study -> rejected
			const badPolicy = handleQuickScanPublish({
				workspaceRoot,
				workspace,
				slug: "test-hizli",
				judgment: {
					schemaVersion: 1,
					title: "Klinik AI Triyaj",
					question: "Klinik AI triyaj etkin mi?",
					scores: [
						{ recordId: "R1", relevance: 92, reason: "Doğrudan RKÇ" },
						{ recordId: "R2", relevance: 91, reason: "Konuyla ilgili ama geri çekilmiş" },
						{ recordId: "R3", relevance: 60, reason: "Eşik altı" },
					],
					summaries: [
						{ recordId: "R1", summary: "Geçerli özet." },
						{ recordId: "R2", summary: "Geri çekilmiş çalışmayı özetleme hatası." },
						{ recordId: "R3", summary: "Eşik altı çalışmayı özetleme hatası." },
					],
					takeaways: [{ text: "Tek kaynaklı bulgu", recordIds: ["R1"], singleSource: true }],
					limitations: ["Tam metin incelemesi yapılmadı."],
				},
			});
			assert.equal(badPolicy.ok, false);
			assert.match(badPolicy.text, /Geri çekilmiş kayıt|Eşik \(85\) altındaki/);

			// 3. Valid judgment publishes deterministically
			const good = handleQuickScanPublish({
				workspaceRoot,
				workspace,
				slug: "test-hizli",
				date: "2026-11-21",
				webCoverage: { status: "ok", returned: 1, detail: "1 web araması" },
				judgment: {
					schemaVersion: 1,
					title: "Klinik AI Triyaj",
					question: "Klinik yapay zekâ triyaj sistemleri acil serviste ne kadar etkindir?",
					scores: [
						{ recordId: "R1", relevance: 92, reason: "Doğrudan randomize klinik triyaj deneyi" },
						{ recordId: "R2", relevance: 88, reason: "İlgili başlık ancak yayıncı tarafından geri çekilmiş" },
						{ recordId: "R3", relevance: 55, reason: "Yalnızca idari iş akışı notu" },
					],
					summaries: [
						{
							recordId: "R1",
							summary: "Randomize klinik değerlendirmede yapay zekâ destekli triyaj önceliklendirme süresini azalttı (soyut/özet düzeyinde raporlanan bulgu).",
						},
					],
					takeaways: [
						{
							text: "Randomize değerlendirme ön triyaj hızında iyileşme bildirmiştir; ancak tek bir büyük denemeye dayandığından genellenebilirlik sınırlıdır.",
							recordIds: ["R1"],
							singleSource: true,
							weakEvidence: false,
						},
					],
					limitations: ["Türkçe dizinlerde klinik triyaj özelinde doğrudan RKÇ bulunamadı."],
					webNotes: [{ url: "https://who.int/ai-triage", title: "WHO Triyaj Notu", keyFinding: "İnsan gözetimi zorunlu tutuluyor." }],
				},
			});

			assert.equal(good.ok, true, good.text);
			assert.equal(good.details.verificationStatus, "PASS WITH NOTES");
			const lint = good.details.lint as { ok: boolean };
			assert.equal(lint.ok, true);

			const reportText = readFileSync(join(workspace, "outputs", "test-hizli-hizli.md"), "utf8");
			const provenanceText = readFileSync(join(workspace, "outputs", "test-hizli-hizli.provenance.md"), "utf8");

			// Canonical metadata injected from inventory.json (authors, DOI, retracted badge)
			assert.match(reportText, /Demir, A\. ve ark\./);
			assert.doesNotMatch(reportText, /Demir, A\. ve ark\.\./);
			assert.match(reportText, /10\.1000\/triage\.1/);
			assert.match(reportText, /⚠ geri çekilmiş/);
			assert.doesNotMatch(reportText, /Geri çekilmiş çalışmayı özetleme/);
			assert.match(provenanceText, /\*\*Verification:\*\*\s*PASS WITH NOTES/);
			assert.match(provenanceText, /web_search:\s*ok/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("Pi tool schemas & prepareArguments handle optional nulls and stringified judgment cleanly", async () => {
		const workspace = makeTempWorkspace();
		try {
			const registered = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			const fakePi = {
				registerTool(tool: Tool) {
					registered.set(tool.name, tool as never);
				},
				on() {
					// no-op for unit validation test
				},
				events: { on: () => () => undefined, emit: () => undefined },
			};

			registerBatchDiscoveryTool(fakePi as never);
			registerBatchReconcileTool(fakePi as never);
			registerResearchEngine(fakePi as never);

			const discoveryTool = registered.get("katip_kesif_yurut")!;
			const reconcileTool = registered.get("katip_kimlik_uzlastir")!;
			const engineTool = registered.get("katip_arastirma")!;
			assert.ok(discoveryTool && reconcileTool && engineTool);

			// prepareArguments strips null/empty optionals & coerces numeric strings
			const preparedDiscovery = discoveryTool.prepareArguments!({
				slug: "test-slug",
				englishQuery: "sleep memory",
				turkishDirect: "uyku bellek",
				turkishSynonym: null,
				extraEnglishQueries: null,
				channels: null,
				limitPerChannel: "10",
				yearFrom: "",
				yearTo: null,
			}) as ToolCall["arguments"];
			assert.equal("turkishSynonym" in preparedDiscovery, false);
			assert.equal("extraEnglishQueries" in preparedDiscovery, false);
			assert.equal(preparedDiscovery.limitPerChannel, 10);

			const discoveryCall: ToolCall = {
				type: "toolCall",
				id: "tc-1",
				name: "katip_kesif_yurut",
				arguments: preparedDiscovery,
			};
			assert.deepEqual(validateToolArguments(discoveryTool, discoveryCall), preparedDiscovery);

			const preparedReconcile = reconcileTool.prepareArguments!({
				slug: "test-slug",
				extraRecords: null,
				skipSciDb: null,
			}) as ToolCall["arguments"];
			assert.equal("extraRecords" in preparedReconcile, false);
			const reconcileCall: ToolCall = {
				type: "toolCall",
				id: "tc-2",
				name: "katip_kimlik_uzlastir",
				arguments: preparedReconcile,
			};
			assert.deepEqual(validateToolArguments(reconcileTool, reconcileCall), preparedReconcile);

			// baslat without documentPath & null optionals must validate
			const preparedBaslat = engineTool.prepareArguments!({
				islem: "baslat",
				slug: "derin-slug",
				planDigest: "sha256:abc",
				candidateAttempt: 1,
				documentPath: null,
				judgment: null,
			}) as ToolCall["arguments"];
			assert.equal("documentPath" in preparedBaslat, false);
			const baslatCall: ToolCall = {
				type: "toolCall",
				id: "tc-3",
				name: "katip_arastirma",
				arguments: preparedBaslat,
			};
			assert.deepEqual(validateToolArguments(engineTool, baslatCall), preparedBaslat);

			// hizli_yayinla with stringified JSON judgment + fenced markdown is normalized by prepareArguments
			const seedInventory: ResearchInventory = {
				schemaVersion: 1,
				slug: "exec-test",
				topic: "Exec test",
				createdAt: "2026-11-21T10:00:00.000Z",
				updatedAt: "2026-11-21T10:00:00.000Z",
				rawCount: 1,
				duplicates: 0,
				queries: {
					englishQuery: "test",
					turkishDirect: "deneme",
					turkishSynonym: null,
					extraEnglishQueries: [],
				},
				channelStats: [{ channel: "openalex", status: "ok", returned: 1, detail: "" }],
				queryLog: [],
				records: [
					makeRecord({
						recordId: "R1",
						title: "Deterministic Research Report Engineering",
						authors: ["Öztürk, E."],
						year: 2025,
						venue: "Software Research Journal",
						doi: "10.1000/det.1",
						abstract: "Deterministic templates reduce variance.",
						sources: ["openalex"],
						effectiveIndexes: ["openalex"],
						arxivDoiStatus: "not_found",
						scidbStatus: "not_found",
						unpaywallStatus: "closed",
						integrity: "clean",
					}),
				],
			};
			writeFileAtomicSync(join(workspace, "outputs", ".drafts", "exec-test-inventory.json"), `${JSON.stringify(seedInventory, null, 2)}\n`);

			const rawJudgmentStr = [
				"```json",
				JSON.stringify({
					schemaVersion: 1,
					title: "Deterministik Araştırma Mühendisliği",
					question: "Şablon tabanlı yayın tutarlılığı artırır mı?",
					scores: [{ recordId: "R1", relevance: 90, reason: "Doğrudan ilgili" }],
					summaries: [{ recordId: "R1", summary: "Deterministik şablonlar model varyansını azaltır." }],
					takeaways: [{ text: "Şablonlama çıktı yapısını sabitler.", recordIds: ["R1"], singleSource: true }],
					limitations: ["Tek kaynak mevcut."],
				}),
				"```",
			].join("\n");

			const preparedPublish = engineTool.prepareArguments!({
				islem: "hizli_yayinla",
				slug: "exec-test",
				documentPath: null,
				judgment: rawJudgmentStr,
			}) as ToolCall["arguments"];
			assert.equal(typeof preparedPublish.judgment, "object");
			const publishCall: ToolCall = {
				type: "toolCall",
				id: "tc-4",
				name: "katip_arastirma",
				arguments: preparedPublish,
			};
			const validatedPublish = validateToolArguments(engineTool, publishCall);
			const execResult = (await engineTool.execute!(
				"tc-4",
				validatedPublish,
				undefined,
				undefined,
				{ cwd: workspace },
			)) as { isError?: boolean; details?: Record<string, unknown> };
			assert.notEqual(execResult.isError, true);
			assert.equal(existsSync(join(workspace, "outputs", "exec-test-hizli.md")), true);
			const stored = readJsonFile(join(workspace, "outputs", ".drafts", "exec-test-inventory.json")) as { slug: string };
			assert.equal(stored.slug, "exec-test");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("runBatchReconcile preserves discovery crossref stat when crossrefTried is 0 and merges when > 0", async () => {
		const ws = mkdtempSync(join(tmpdir(), "katip-reconcile-crossref-"));
		try { mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
			const invPath = join(ws, "outputs", ".drafts", "cr-keep-inventory.json"), noop = async (): Promise<Record<string, unknown>> => ({ results: [] });
			const r1 = { recordId: "R1", title: "Existing DOI Paper", authors: ["Ali, V."], year: 2024, venue: "J", doi: "10.1000/existing.1", arxivId: null, pmid: null, url: null, abstract: "Abstract", sources: ["crossref"], effectiveIndexes: ["crossref"], access: { oaPdfUrl: null, scidbPdfUrl: null, pdfUrl: null, status: "unknown" }, integrity: { retracted: null, status: "unchecked", notices: [], checkedAt: null } };
			const baseInv = { schemaVersion: 1, slug: "cr-keep", topic: "Crossref", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), queries: { englishQuery: "test", turkishDirect: "test", turkishSynonym: null, extraEnglishQueries: [] }, channelStats: [{ channel: "crossref", status: "ok", returned: 7, totalCount: 1535624, detail: "keşif 7 sonuç" }], queryLog: [], records: [r1] };
			writeFileAtomicSync(invPath, `${JSON.stringify(baseInv)}\n`);
			const cr0 = (await runBatchReconcile({ workspace: ws, slug: "cr-keep", skipSciDb: true }, { searchFn: noop, unpaywallEmail: null })).inventory.channelStats.find((s) => s.channel === "crossref");
			assert.deepEqual([cr0?.status, cr0?.returned, cr0?.totalCount], ["ok", 7, 1535624]); assert.match(cr0?.detail ?? "", /keşif 7 sonuç/);
			writeFileAtomicSync(invPath, `${JSON.stringify({ ...baseInv, records: [r1, { ...r1, recordId: "R2", title: "Paper Without DOI", doi: null, abstract: null, sources: ["pubmed"], effectiveIndexes: ["pubmed"] }] })}\n`);
			const cr1 = (await runBatchReconcile({ workspace: ws, slug: "cr-keep", skipSciDb: true }, { searchFn: noop, unpaywallEmail: null })).inventory.channelStats.find((s) => s.channel === "crossref");
			assert.deepEqual([cr1?.status, cr1?.returned, cr1?.totalCount], ["ok", 7, 1535624]); assert.match(cr1?.detail ?? "", /1 künye sorgusu/);
		} finally { rmSync(ws, { recursive: true, force: true }); } });

	it("runBatchDiscovery passes sort=relevance to semanticscholar and runs single relaxed retry on >=4-word 0/0 empty calls", async () => {
		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "relax-probe",
					englishQuery: "salmon oil cat coat skin omega-3",
					turkishDirect: "kedi deri ve tüy sağlığı",
					channels: ["semanticscholar", "pubmed", "core"],
					yearFrom: 2000,
					yearTo: 2026,
				},
				{
					searchFn: async (params) => {
						calls.push(params);
						if (params.source === "core") throw new Error("CORE timeout");
						if (params.source === "semanticscholar") {
							return { totalCount: 73, results: [{ title: "S2 Cat Omega-3", doi: "10.1000/s2.1", year: 2024 }] };
						}
						if (params.source === "pubmed" && params.query.includes("salmon oil cat date_from=2000/01/01")) {
							return { totalCount: 12, results: [{ title: "PubMed Relaxed Hit", doi: "10.1000/pm.1", year: 2022 }] };
						}
						return { totalCount: 0, results: [] };
					},
				},
			);
			const s2Call = calls.find((c) => c.source === "semanticscholar");
			assert.equal(s2Call?.sort, "relevance");
			const pmCalls = calls.filter((c) => c.source === "pubmed");
			assert.equal(pmCalls.length, 2);
			assert.match(pmCalls[0]!.query, /^salmon oil cat coat skin omega-3 date_from=2000\/01\/01/);
			assert.match(pmCalls[1]!.query, /^salmon oil cat date_from=2000\/01\/01/);
			assert.equal(calls.filter((c) => c.source === "core").length, 1);
			const pmStat = result.inventory.channelStats.find((s) => s.channel === "pubmed");
			assert.equal(pmStat?.status, "ok");
			assert.equal(pmStat?.returned, 1);
			assert.equal(pmStat?.totalCount, 12);
			const pmLogs = result.inventory.queryLog.filter((entry) => entry.source === "pubmed");
			assert.equal(pmLogs.length, 2);
			assert.equal(pmLogs[0]?.status, "empty");
			assert.equal(pmLogs[1]?.status, "ok");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("runBatchDiscovery runs secondary core-pair retry when 3-word relaxation returns 0/0, fans out extraEnglishQueries across strict channels, and normalizes long Turkish slugs", async () => {
		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "Kedi deri ve tüy sağlığı için somon yağı",
					englishQuery: "salmon oil cat coat skin omega-3",
					extraEnglishQueries: ["omega-3 cats skin coat"],
					turkishDirect: "kedi tüyü somon yağı",
					channels: ["pubmed", "crossref", "doaj", "openaire", "clinicaltrials", "eric", "openalex"],
					yearFrom: 2000,
					yearTo: 2026,
				},
				{
					searchFn: async (params) => {
						calls.push(params);
						if (params.source === "pubmed" && params.query.startsWith("salmon omega-3 date_from=2000/01/01")) {
							return { totalCount: 498, results: [{ title: "Salmon omega-3 feline study", doi: "10.1000/pm.sec", year: 2023 }] };
						}
						if (params.source === "crossref" && params.query.startsWith("omega-3 cats skin coat")) {
							return { totalCount: 5, results: [{ title: "Crossref extra variant hit", doi: "10.1000/cr.extra", year: 2024 }] };
						}
						return { totalCount: 0, results: [] };
					},
				},
			);

			assert.equal(result.inventory.slug, "kedi-deri-tuy-sagligi-somon");
			const pmCalls = calls.filter((c) => c.source === "pubmed");
			assert.equal(pmCalls.some((c) => c.query.startsWith("salmon oil cat coat skin omega-3")), true);
			assert.equal(pmCalls.some((c) => c.query.startsWith("salmon oil cat date_from=")), true);
			assert.equal(pmCalls.some((c) => c.query.startsWith("salmon omega-3 date_from=")), true);
			assert.equal(result.inventory.channelStats.find((s) => s.channel === "pubmed")?.status, "ok");

			for (const ch of ["crossref", "doaj", "openaire", "clinicaltrials", "eric", "openalex"] as const) {
				assert.equal(
					calls.some((c) => c.source === ch && c.query.includes("omega-3 cats skin coat")),
					true,
					`${ch} should receive extraEnglishQueries`,
				);
			}
			for (const ch of ["openalex", "crossref", "doaj"] as const) {
				assert.equal(
					calls.some((c) => c.source === ch && c.query.includes("kedi tüyü somon yağı")),
					true,
					`${ch} should receive turkishDirect`,
				);
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
