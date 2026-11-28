import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerBatchReconcileTool, runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import {
	captureReceipts,
	detectFullTextRecordIds,
	handleQuickScanPublish,
	type CapturedReceipt,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import {
	createRun,
	resolveWorkspaceRoot,
	sha256,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(prefix = "katip-ergo-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	const doi = overrides.doi ?? null;
	return {
		recordId: overrides.recordId,
		title: overrides.title,
		authors: overrides.authors ?? ["Demir, A."],
		year: overrides.year ?? 2025,
		venue: overrides.venue ?? "Orthopaedic Journal",
		abstract: overrides.abstract ?? "Klinik sonuçlar ve tedavi karşılaştırması.",
		citationCount: overrides.citationCount ?? 12,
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
		topic: "Omuz rotator manşet yırtığı tedavisi",
		createdAt: "2026-11-28T10:00:00.000Z",
		updatedAt: "2026-11-28T10:00:00.000Z",
		rawCount: records.length,
		duplicates: 0,
		queries: {
			englishQuery: "rotator cuff tear treatment",
			turkishDirect: "rotator manşet yırtığı tedavi",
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

function makeHarness(workspace: string) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | unknown>();
	const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
	const fakePi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | unknown) {
			handlers.set(name, fn);
		},
		registerTool(tool: Tool) {
			tools.set(tool.name, tool as never);
		},
		events: { on: () => () => undefined, emit: () => undefined },
	};
	registerResearchEngine(fakePi as never);
	registerBatchReconcileTool(fakePi as never);
	const engineTool = tools.get("katip_arastirma")!;
	const reconcileTool = tools.get("katip_kimlik_uzlastir")!;
	const ctx = { cwd: workspace, sessionManager: { getSessionId: () => "sess-ergo" } };

	return {
		engineTool,
		reconcileTool,
		emit: (event: unknown) => handlers.get("tool_result")!(event, ctx),
		callEngine: async (rawArgs: Record<string, unknown>) => {
			const prepared = engineTool.prepareArguments!(rawArgs) as ToolCall["arguments"];
			const validated = validateToolArguments(engineTool, {
				type: "toolCall",
				id: `tc-${Math.random().toString(36).slice(2, 8)}`,
				name: "katip_arastirma",
				arguments: prepared,
			});
			return (await engineTool.execute!("tc-call", validated, undefined, undefined, ctx)) as {
				isError?: boolean;
				content: Array<{ text: string }>;
				details: Record<string, unknown>;
			};
		},
	};
}

describe("engine ergonomics, receipt matching precision, pending-draft cache & extraRecords", () => {
	it("1. detectFullTextRecordIds does NOT false-match 120 rotator-cuff papers to 1 PDF receipt and still matches true records by URL/DOI/PMCID/exact title/short slug", () => {
		const distractorTopics = [
			"biomechanical double-row suture anchor healing",
			"ultrasonography diagnostic accuracy elderly cohort",
			"platelet-rich plasma augmentation tendon vascularity",
			"subacromial decompression arthroplasty follow-up",
			"deltoid strengthening kinematic electromyography",
			"magnetic resonance arthrography fatty infiltration",
		];
		const records: CanonicalRecord[] = [];
		for (let i = 1; i <= 120; i += 1) {
			const suffix = distractorTopics[(i - 1) % distractorTopics.length];
			records.push(
				makeRecord({
					recordId: `R${i}`,
					title: `Rotator cuff tear ${suffix} cohort ${i}`,
					doi: `10.1000/rc.${i}`,
					pmcid: `PMC${100000 + i}`,
				}),
			);
		}
		// True targets matched by URL, DOI, PMCID, exact title, and short high-coverage slug
		records.push(
			makeRecord({
				recordId: "R121",
				title: "Arthroscopic Rotator Cuff Tear Rehabilitation Protocol Comparison",
				doi: "10.1000/rc.target-url",
				openAccessPdf: "https://clinic.example/rotator-cuff-tear-rehab-protocol.pdf",
			}),
			makeRecord({
				recordId: "R122",
				title: "Massive Rotator Cuff Tear Superior Capsular Reconstruction Outcomes",
				doi: "10.1000/rc.target-doi",
			}),
			makeRecord({
				recordId: "R123",
				title: "Nonoperative Rotator Cuff Tear Physical Therapy Randomized Evaluation",
				pmcid: "PMC999123",
			}),
			makeRecord({
				recordId: "R124",
				title: "Rotator Cuff Tear Arthroscopic Margin Convergence",
				url: "https://journal.example/article-124",
			}),
			makeRecord({
				recordId: "R125",
				title: "Shoulder Tendon Regeneration",
				url: "https://journal.example/article-125",
			}),
		);

		const inventory: ResearchInventory = {
			schemaVersion: 1,
			slug: "omuz-yirtigi-tedavi",
			topic: "Rotator cuff tear treatment",
			createdAt: "2026-11-28T10:00:00.000Z",
			updatedAt: "2026-11-28T10:00:00.000Z",
			rawCount: records.length,
			duplicates: 0,
			queries: { englishQuery: "rotator cuff tear", turkishDirect: "omuz yırtığı", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [],
			queryLog: [],
			records,
		};

		// Single receipt with "rotator cuff tear" in title and filename must match ONLY R121, NOT R1..R120
		const singlePdfReceipt: CapturedReceipt[] = [
			{
				toolCallId: "fc-1",
				toolName: "fetch_content",
				capturedAt: "2026-11-28T10:05:00.000Z",
				url: "https://clinic.example/rotator-cuff-tear-rehab-protocol.pdf",
				title: "Rotator Cuff Tear Treatment Guidelines and Rehabilitation",
				localLabel: "downloads/rotator-cuff-tear-treatment.pdf",
				scope: "full_text",
				complete: true,
				completenessEvidence: "full text",
				artifact: { kind: "text", text: "Clinical guidance on rotator cuff tear management and rehabilitation." },
				raw: {},
			},
		];
		assert.deepEqual(detectFullTextRecordIds(inventory, singlePdfReceipt), ["R121"]);

		// Multi-receipt check: URL (R121), DOI (R122), PMCID (R123), exact title (R124), short high-coverage slug (R125)
		const multiReceipts: CapturedReceipt[] = [
			...singlePdfReceipt,
			{
				toolCallId: "fc-2",
				toolName: "fetch_content",
				capturedAt: "2026-11-28T10:06:00.000Z",
				url: "https://other.example/paper",
				title: "Unrelated Filename",
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "full text",
				artifact: { kind: "text", text: "Published DOI: 10.1000/rc.target-doi. Outcomes..." },
				raw: {},
			},
			{
				toolCallId: "sc-3",
				toolName: "katip_science_database_search",
				capturedAt: "2026-11-28T10:07:00.000Z",
				url: "https://europepmc.org/articles/PMC999123",
				title: "PMC999123",
				localLabel: "PMC999123",
				scope: "selected_passages",
				complete: false,
				completenessEvidence: "sections",
				artifact: { kind: "sections", sections: [{ section: "Results", text: "Improved Constant score." }] },
				raw: { source: "europepmc", pmcid: "PMC999123" },
			},
			{
				toolCallId: "dp-4",
				toolName: "document_parse",
				capturedAt: "2026-11-28T10:08:00.000Z",
				url: null,
				title: "opaque.pdf",
				localLabel: "downloads/opaque.pdf",
				scope: "full_text",
				complete: true,
				completenessEvidence: "pages",
				artifact: { kind: "pages", pages: [{ page: 1, text: "Rotator Cuff Tear Arthroscopic Margin Convergence\nMethods..." }] },
				raw: {},
			},
			{
				toolCallId: "dp-5",
				toolName: "document_parse",
				capturedAt: "2026-11-28T10:09:00.000Z",
				url: null,
				title: "shoulder-tendon-regeneration.pdf",
				localLabel: "downloads/shoulder-tendon-regeneration.pdf",
				scope: "full_text",
				complete: true,
				completenessEvidence: "text",
				artifact: { kind: "text", text: "Histological findings from tendon repair." },
				raw: {},
			},
		];
		assert.deepEqual(detectFullTextRecordIds(inventory, multiReceipts), ["R121", "R122", "R123", "R124", "R125"]);
	});

	it("2. handleQuickScanPublish caps reconciled readFullTextIds <= 100 (prioritizing summaries/claimed IDs) and prepareArguments coerces string readFullTextIds, missing schemaVersion & null optionals", async () => {
		const ws = makeTempWorkspace("katip-cap-");
		try {
			const slug = "yuz-ustu-makbuz";
			const records = Array.from({ length: 115 }, (_, idx) => {
				const num = idx + 1;
				return makeRecord({
					recordId: `R${num}`,
					title: `Distinct Orthopaedic Trial Number ${num} With Unique Biomarker ${num}`,
					doi: `10.1000/cap.${num}`,
					url: `https://ortho.example/trial-${num}`,
				});
			});
			const workspaceRoot = writeInventory(ws, slug, records);

			// 115 legitimately matched full-text receipts (exceeds QUICK_SCAN_JUDGMENT_SCHEMA maxItems: 100)
			const receipts: CapturedReceipt[] = records.map((rec, idx) => ({
				toolCallId: `fc-${idx + 1}`,
				toolName: "fetch_content",
				capturedAt: "2026-11-28T10:10:00.000Z",
				url: rec.url!,
				title: rec.title,
				localLabel: null,
				scope: "full_text",
				complete: true,
				completenessEvidence: "full text",
				artifact: { kind: "text", text: `Full text body for ${rec.doi}. `.repeat(30) },
				raw: {},
			}));

			// 2a. Direct handleQuickScanPublish when readFullTextIds is omitted must cap <= 100 and prioritize R112/R115 from summaries
			const directOutcome = handleQuickScanPublish({
				workspaceRoot,
				workspace: ws,
				slug,
				receipts,
				saveToLibrary: false,
				judgment: {
					schemaVersion: 1,
					title: "Yüz Üstü Makbuz Sınırı Testi",
					question: "115 tam metin makbuzu 100 sınırını aşmadan yayınlanıyor mu?",
					unscoredPolicy: "exclude_below_threshold",
					scores: [
						{ recordId: "R112", relevance: 95, reason: "Birincil RKÇ" },
						{ recordId: "R115", relevance: 92, reason: "İkincil RKÇ" },
					],
					summaries: [
						{ recordId: "R112", summary: "R112 tam metin bulgusu.", readingDepth: "full_text" },
						{ recordId: "R115", summary: "R115 tam metin bulgusu.", readingDepth: "full_text" },
					],
					takeaways: [{ text: "İki çalışma birincil kanıt sağlar.", recordIds: ["R112", "R115"] }],
					limitations: ["Kısmi puanlama."],
				},
			});
			assert.equal(directOutcome.ok, true, directOutcome.text);
			const verified = directOutcome.details.verifiedFullTextIds as string[];
			assert.equal(verified.length, 100);
			assert.equal(verified.includes("R112"), true);
			assert.equal(verified.includes("R115"), true);

			// 2b. Via katip_arastirma tool: omitted schemaVersion, comma-separated readFullTextIds, single-string arrays, null optionals
			const h = makeHarness(ws);
			const toolRes = await h.callEngine({
				islem: "hizli_yayinla",
				slug,
				saveToLibrary: false,
				judgment: {
					title: "Postel Normalizasyon Testi",
					question: "Virgüllü readFullTextIds ve tek dize diziler geçiyor mu?",
					directAnswer: null,
					webNotes: null,
					unscoredPolicy: "exclude_below_threshold",
					readFullTextIds: "R8, R72",
					scores: [
						{ recordId: "R8", relevance: 93, reason: "Doğrudan RKÇ" },
						{ recordId: "R72", relevance: 89, reason: "Doğrudan kohort" },
					],
					summaries: [
						{ recordId: "R8", summary: "R8 özeti.", caveat: null, keyFindings: "Ağrı skoru düştü." },
						{ recordId: "R72", summary: "R72 özeti.", methodology: null },
					],
					takeaways: [{ text: "R8 ve R72 tutarlı.", recordIds: ["R8", "R72"], evidenceLevel: null }],
					limitations: "Tek cümlelik sınırlama.",
					practicalGuidance: "Önce fizyoterapi değerlendirilmelidir.",
					openQuestions: "Uzun dönem yırtık tekrar oranı nedir?",
				},
			});
			assert.notEqual(toolRes.isError, true, toolRes.content[0]?.text);
			assert.deepEqual(toolRes.details.verifiedFullTextIds, ["R8", "R72"]);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("3. saves pending payload on validation error for hizli_yayinla, rapor_uret & kanit_paketi_kur, supports *Path retry & cleans up on success", async () => {
		const ws = makeTempWorkspace("katip-pending-");
		try {
			const slug = "pending-akisi";
			writeInventory(ws, slug, [
				makeRecord({
					recordId: "R1",
					title: "Rotator Cuff Physical Therapy Versus Surgery Trial",
					doi: "10.1000/rc.1",
					url: "https://example.org/rc-1",
				}),
			]);
			const h = makeHarness(ws);

			// 3a. hizli_yayinla: invalid inline judgment -> saves .pending.json + hint -> edit -> retry via judgmentPath -> succeeds & deletes .pending.json
			const badQuick = await h.callEngine({
				islem: "hizli_yayinla",
				slug,
				saveToLibrary: false,
				judgment: {
					title: "Bekleyen Taslak Testi",
					question: "Soru?",
					scores: [{ recordId: "R999", relevance: 92, reason: "Hatalı kimlik" }],
					summaries: [{ recordId: "R999", summary: "Hatalı özet." }],
					takeaways: [{ text: "Çıkarım.", recordIds: ["R999"] }],
					limitations: ["Sınır."],
				},
			});
			assert.equal(badQuick.isError, true);
			assert.equal(badQuick.details.error, "E_QUICK_SCAN_INVALID");
			const quickPendingRel = `outputs/.drafts/${slug}-hizli_yayinla.pending.json`;
			assert.equal(badQuick.details.pendingPayloadPath, quickPendingRel);
			assert.match(badQuick.content[0]!.text, /Gönderdiğiniz yük kaydedildi: outputs\/\.drafts\/pending-akisi-hizli_yayinla\.pending\.json/);
			assert.match(badQuick.content[0]!.text, /`edit` ile düzeltip `judgmentPath` parametresiyle/);
			const quickPendingAbs = join(ws, quickPendingRel);
			assert.equal(existsSync(quickPendingAbs), true);

			// Simulate 1-line edit replacing R999 -> R1 and retry via judgmentPath
			const editedQuick = readFileSync(quickPendingAbs, "utf8").replaceAll("R999", "R1");
			writeFileSync(quickPendingAbs, editedQuick, "utf8");
			const fixedQuick = await h.callEngine({
				islem: "hizli_yayinla",
				slug,
				saveToLibrary: false,
				judgmentPath: quickPendingRel,
			});
			assert.notEqual(fixedQuick.isError, true, fixedQuick.content[0]?.text);
			assert.equal(existsSync(join(ws, String(fixedQuick.details.finalPath))), true);
			assert.equal(existsSync(quickPendingAbs), false, "pending cache should be cleaned up on success");

			// Path traversal outside workspace must be rejected
			const traversalRes = await h.callEngine({
				islem: "hizli_yayinla",
				slug,
				judgmentPath: "../outside-secret.json",
			});
			assert.equal(traversalRes.isError, true);

			// 3b. rapor_uret: invalid inline synthesis -> saves .pending.json + hint -> edit -> retry via synthesisPath
			const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Pending Sentez" });
			const synSlug = run.slug;
			const badSyn = await h.callEngine({
				islem: "rapor_uret",
				slug: synSlug,
				synthesis: {
					title: "Eksik Bölüm Sentezi",
					sections: [],
				},
			});
			assert.equal(badSyn.isError, true);
			assert.equal(badSyn.details.error, "E_SYNTHESIS_INVALID");
			const synPendingRel = `outputs/.drafts/${synSlug}-rapor_uret.pending.json`;
			assert.equal(badSyn.details.pendingPayloadPath, synPendingRel);
			assert.match(badSyn.content[0]!.text, /`synthesisPath` parametresiyle/);
			const synPendingAbs = join(ws, synPendingRel);
			assert.equal(existsSync(synPendingAbs), true);

			writeFileSync(
				synPendingAbs,
				JSON.stringify(
					{
						title: "Düzeltilmiş Sentez",
						executiveSummary: ["Kısa özet."],
						sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "Bağlam metni." }] }],
					},
					null,
					2,
				),
				"utf8",
			);
			const fixedSyn = await h.callEngine({
				islem: "rapor_uret",
				slug: synSlug,
				synthesisPath: synPendingRel,
			});
			assert.notEqual(fixedSyn.isError, true, fixedSyn.content[0]?.text);
			assert.equal(existsSync(synPendingAbs), false);

			// 3c. kanit_paketi_kur: invalid inline evidenceJudgment -> saves .pending.json + hint -> edit -> retry via evidenceJudgmentPath
			const docPath = `outputs/.drafts/${synSlug}-draft.md`;
			const quote = "Physical therapy achieved equivalent 12-month Constant scores compared with arthroscopic repair.";
			await h.emit({
				toolCallId: "fc-ev-1",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/rc-1",
							title: "Rotator Cuff Trial",
							content: `Background text. ${quote} ${"Additional clinical details. ".repeat(35)}`,
							error: null,
						},
					],
				},
			});
			const receipt = captureReceipts({
				toolCallId: "fc-ev-1",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{
							url: "https://example.org/rc-1",
							title: "Rotator Cuff Trial",
							content: `Background text. ${quote} ${"Additional clinical details. ".repeat(35)}`,
							error: null,
						},
					],
				},
			})[0]!;
			const snapId = `n-${sha256(`${JSON.stringify(receipt.artifact)}\n`).slice(7, 19)}`;

			const badEv = await h.callEngine({
				islem: "kanit_paketi_kur",
				documentPath: docPath,
				slug: synSlug,
				evidenceJudgment: {
					claims: [{ id: "c1", text: "Fizyoterapi 12 ayda eşdeğer sonuç verdi", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: snapId,
							quotes: ["NON_EXISTENT_QUOTE_THAT_FAILS"],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Test.",
						},
					],
				},
			});
			assert.equal(badEv.isError, true);
			const evPendingRel = `outputs/.drafts/${synSlug}-kanit_paketi_kur.pending.json`;
			assert.equal(badEv.details.pendingPayloadPath, evPendingRel);
			assert.match(badEv.content[0]!.text, /`evidenceJudgmentPath` parametresiyle/);
			const evPendingAbs = join(ws, evPendingRel);
			assert.equal(existsSync(evPendingAbs), true);

			const editedEv = readFileSync(evPendingAbs, "utf8").replace("NON_EXISTENT_QUOTE_THAT_FAILS", quote);
			writeFileSync(evPendingAbs, editedEv, "utf8");
			const fixedEv = await h.callEngine({
				islem: "kanit_paketi_kur",
				documentPath: docPath,
				slug: synSlug,
				evidenceJudgmentPath: evPendingRel,
			});
			assert.notEqual(fixedEv.isError, true, fixedEv.content[0]?.text);
			assert.equal(existsSync(evPendingAbs), false);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("4. katip_kimlik_uzlastir accepts extraRecords with pmcid, pmid, arxivId, oaStatus, openAccessPdf & unknown extra metadata and maps them to CanonicalRecord", async () => {
		const ws = makeTempWorkspace("katip-extra-");
		try {
			const h = makeHarness(ws);
			const rawArgs = {
				slug: "ekstra-meta",
				skipSciDb: true,
				extraRecords: [
					{
						title: "Rotator Cuff Arthroscopic Repair Meta-Analysis",
						authors: ["Kaya, E.", "Yılmaz, M."],
						year: 2025,
						venue: "Journal of Shoulder and Elbow Surgery",
						doi: "10.1000/jses.2025.1",
						pmcid: "PMC1234567",
						pmid: "39876543",
						arxivId: "2501.09999",
						url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/",
						abstract: "Meta-analysis comparing conservative and surgical management.",
						oaStatus: "gold",
						openAccessPdf: "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/pdf/main.pdf",
						source: "web_search",
						// Unknown extra metadata must NOT fail AJV validation
						meshTerms: ["Rotator Cuff Injuries", "Arthroscopy"],
						relevanceScore: 0.96,
					},
					{
						title: "Minimal Extra Record With Null Optionals",
						pmcid: null,
						pmid: null,
						venue: null,
						customTag: "guideline",
					},
				],
			};

			const prepared = h.reconcileTool.prepareArguments!(rawArgs) as ToolCall["arguments"];
			const validated = validateToolArguments(h.reconcileTool, {
				type: "toolCall",
				id: "tc-extra-1",
				name: "katip_kimlik_uzlastir",
				arguments: prepared,
			});
			assert.ok(Array.isArray(validated.extraRecords));

			const result = await runBatchReconcile(
				{
					workspace: ws,
					slug: "ekstra-meta",
					skipSciDb: true,
					extraRecords: validated.extraRecords as never,
				},
				{
					unpaywallEmail: null,
					batchArxivLookupFn: async () => new Map(),
					batchOpenAlexLookupFn: async () => [],
					searchFn: async () => ({ results: [] }),
				},
			);
			const mapped = result.inventory.records.find((r) => r.doi === "10.1000/jses.2025.1");
			assert.ok(mapped, "extra record should be present in reconciled inventory");
			assert.equal(mapped.pmcid, "PMC1234567");
			assert.equal(mapped.pmid, "39876543");
			assert.equal(mapped.arxivId, "2501.09999");
			assert.equal(mapped.venue, "Journal of Shoulder and Elbow Surgery");
			assert.equal(mapped.abstract, "Meta-analysis comparing conservative and surgical management.");
			assert.equal(mapped.oaStatus, "gold");
			assert.equal(mapped.openAccessPdf, "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/pdf/main.pdf");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
