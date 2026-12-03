import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import {
	buildEvidenceBundleProposal,
	computeInputDigest,
	createRun,
	locateQuoteInArtifact,
	readRun,
	renderQuickScanReport,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeFileAtomicSync,
	type EvidenceSnapshot,
	type EvidenceSource,
	type ResearchInventory,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function makeTempWorkspace(prefix = "katip-f3-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeEngineHarness(workspace: string) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
	const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
	registerResearchEngine({
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
			handlers.set(name, fn);
		},
		registerTool(tool: Tool) {
			tools.set(tool.name, tool as never);
		},
		events: { on: () => () => undefined, emit: () => undefined },
	} as never);
	const tool = tools.get("katip_arastirma")!;
	return {
		emit: (event: unknown) => handlers.get("tool_result")!(event, { cwd: workspace }),
		call: async (rawArgs: Record<string, unknown>) => {
			const prepared = tool.prepareArguments!(rawArgs) as ToolCall["arguments"];
			const validated = validateToolArguments(engineToolOr(tool), {
				type: "toolCall",
				id: `tc-${Math.random().toString(36).slice(2, 8)}`,
				name: "katip_arastirma",
				arguments: prepared,
			});
			return (await tool.execute!("tc-call", validated, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				content: Array<{ text: string }>;
				details: Record<string, unknown>;
			};
		},
	};
}

function engineToolOr<T>(x: T): T {
	return x;
}

describe("Faz 3: model-bağımsızlık, kalıcı makbuz, tek adım verify ve kompakt çıktı", () => {
	it("locateQuoteInArtifact(allowNormalizedSnap: true) yumuşak tire, satır sonu ve akıllı tırnakları kanonik dilime oturtur ve validateEvidenceBundleSync geçer", () => {
		const workspace = makeTempWorkspace();
		try {
			const docPath = "outputs/.drafts/norm-doc.md";
			writeFileAtomicSync(join(workspace, docPath), "# Rapor\n\nAna iddia [1].\n");

			const canonical = "Randomize kontrollü\u00AD çalışmada “omega-3” takviyesi tüy parlaklığını\n%28 artırdı.";
			const artText = `${"Bağlam cümlesi. ".repeat(30)}${canonical}${" Ek detay cümlesi.".repeat(90)}`;
			const artPath = `${docPath}.sources/n-snap.json`;
			const artRaw = JSON.stringify({ kind: "text", text: artText });
			writeFileAtomicSync(join(workspace, artPath), artRaw);

			const noisyQuote = 'Randomize kontrollü çalışmada "omega-3" takviyesi tüy parlaklığını %28 artırdı.';
			const strictFail = locateQuoteInArtifact({ kind: "text", text: artText }, noisyQuote);
			assert.equal(strictFail.ok, false);

			const snapped = locateQuoteInArtifact({ kind: "text", text: artText }, noisyQuote, { allowNormalizedSnap: true });
			assert.equal(snapped.ok, true);
			if (snapped.ok) {
				assert.equal(snapped.normalizedMatch, true);
				assert.equal(snapped.canonicalQuote, canonical);
			}

			const sources: EvidenceSource[] = [
				{ id: "s1", url: "https://example.org/o3", title: "Omega-3 Çalışması", integrity: "unknown", integrityEvidenceRef: null },
			];
			const snapshots: EvidenceSnapshot[] = [
				{
					id: "n-111111111111",
					sourceId: "s1",
					origin: "tool_output",
					scope: "full_text",
					capturedAt: "2026-11-21T10:00:00Z",
					artifactPath: artPath,
					contentHash: sha256(artRaw),
					complete: true,
					completenessEvidence: "tam metin",
					toolCallId: "tc-1",
				},
			];
			const built = buildEvidenceBundleProposal({
				workspace,
				documentPath: docPath,
				materialized: { sources, snapshots },
				judgment: {
					claims: [{ id: "c1", text: "Omega-3 tüy parlaklığını artırdı", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: "n-111111111111",
							quotes: [noisyQuote],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Klinik sonuç.",
						},
					],
				},
			});
			assert.equal(built.ok, true, built.ok ? "" : built.feedback);
			if (built.ok) {
				const checked = validateEvidenceBundleSync({ workspace, documentPath: docPath, proposalPath: built.proposalPath });
				assert.equal(checked.diagnostics.length, 0);
				assert.ok(checked.verdict === "PASS" || checked.verdict === "PASS WITH NOTES");
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("45+ makbuz sonrası geç fetch_content düşmez, alpha_get_paper yakalanır ve yeni engine örneği diskten (--devam) makbuzları yükler", async () => {
		const workspace = makeTempWorkspace();
		try {
			const h1 = makeEngineHarness(workspace);
			for (let i = 1; i <= 45; i += 1) {
				await h1.emit({
					toolCallId: `tc-db-${i}`,
					toolName: "katip_science_database_search",
					isError: false,
					details: { source: "pubmed", query: `q${i}`, url: `https://pubmed.ncbi.nlm.nih.gov/${100000 + i}/`, results: [] },
				});
			}
			await h1.emit({
				toolCallId: "tc-late-fetch",
				toolName: "fetch_content",
				isError: false,
				structuredContent: {
					urls: [{ url: "https://example.org/late-paper", title: "Late Paper", content: "Geç gelen tam metin ".repeat(80), error: null }],
				},
			});
			await h1.emit({
				toolCallId: "tc-alpha",
				toolName: "alpha_get_paper",
				isError: false,
				details: { paperId: "2401.00001", title: "Alpha Paper", content: "Alpha tam metin içeriği ".repeat(80) },
			});

			// Yeni engine örneği (--devam oturumu simülasyonu)
			writeFileAtomicSync(join(workspace, "outputs/.drafts/doc.md"), "# Test\n");
			const h2 = makeEngineHarness(workspace);
			const prep = await h2.call({ islem: "kaynak_hazirla", documentPath: "outputs/.drafts/doc.md" });
			assert.notEqual(prep.isError, true);
			const sources = prep.details.sources as Array<{ url: string | null; localLabel: string | null }>;
			assert.equal(sources.some((s) => s.url === "https://example.org/late-paper"), true);
			assert.equal(sources.some((s) => s.localLabel === "alphaXiv:2401.00001"), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("katip_arastirma tek araçtan bash olmadan asama_once -> rapor_uret(autoRevalidate) -> asama_kaydet -> teslim akışını tamamlar", async () => {
		const workspace = makeTempWorkspace();
		try {
			const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Tek Araçlı Sentez" });
			const slug = run.slug;
			writeChannelReceipts(workspace, slug, run.runId);

			const pDig = computeInputDigest(readRun(workspace, slug), "plan", 1);
			writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-plan-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }));
			await submitStage({ workspace, slug, stage: "plan", attempt: 1, proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`, inputDigest: pDig });

			const eDig = computeInputDigest(readRun(workspace, slug), "evidence", 1);
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-evidence-a1.proposed.json`),
				JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1, channelCoverage: CHANNEL_COVERAGE, markdown: "# Evidence\n" }),
			);
			await submitStage({ workspace, slug, stage: "evidence", attempt: 1, proposalPath: `outputs/.drafts/${slug}-evidence-a1.proposed.json`, inputDigest: eDig });

			const h = makeEngineHarness(workspace);
			const markers: string[] = [];
			for (let i = 1; i <= 5; i += 1) {
				const marker = `Çalışma-${i} başarı oranını %${20 + i} artırdı.`;
				markers.push(marker);
				await h.emit({
					toolCallId: `tc-f-${i}`,
					toolName: "fetch_content",
					isError: false,
					structuredContent: {
						urls: [{ url: `https://example.org/p-${i}`, title: `Çalışma ${i}`, content: `${"Ön metin. ".repeat(30)}${marker}${" Arka metin.".repeat(90)}`, error: null }],
					},
				});
			}

			const gateDraft = await h.call({ islem: "asama_once", slug, stage: "draft" });
			assert.equal(gateDraft.details.action, "run");

			const syn: ResearchSynthesis = {
				schemaVersion: 1,
				title: "Tek Araçlı Sentez Raporu",
				executiveSummary: ["Beş kaynakla doğrulandı."],
				sections: [{ title: "Bulgular", blocks: [{ kind: "claim", text: "Başarı oranı arttı.", claimIds: ["c1"] }] }],
			};
			const draftRes = await h.call({ islem: "rapor_uret", slug, synthesis: syn });
			assert.notEqual(draftRes.isError, true);

			const commitDraft = await h.call({ islem: "asama_kaydet", slug, stage: "draft", proposalPath: String(draftRes.details.proposalPath) });
			assert.notEqual(commitDraft.isError, true);

			const prepSkel = await h.call({ islem: "kaynak_hazirla", documentPath: String(draftRes.details.outputPath) });
			const snapId = (prepSkel.details.snapshots as Array<{ id: string }>)[0]!.id;

			const bundleRes = await h.call({
				islem: "kanit_paketi_kur",
				documentPath: String(draftRes.details.outputPath),
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Başarı oranı arttı", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: snapId, quotes: [markers[0]!], assessment: "assessed", verdict: "supports", rationale: "Kanıt." }],
				},
			});
			assert.notEqual(bundleRes.isError, true);
			const validatedPath = (bundleRes.details.written as { validatedPath: string }).validatedPath;

			// Tek adımda cited.md + yeniden doğrulama + verify-a1.proposed.json
			const citedRes = await h.call({
				islem: "rapor_uret",
				slug,
				synthesis: syn,
				validatedBundlePath: validatedPath,
				autoRevalidate: true,
			});
			assert.notEqual(citedRes.isError, true);
			assert.ok(citedRes.details.verifyProposalPath);

			const commitVerify = await h.call({ islem: "asama_kaydet", slug, stage: "verify", proposalPath: String(citedRes.details.verifyProposalPath) });
			assert.notEqual(commitVerify.isError, true);

			const revRes = await h.call({
				islem: "inceleme_kaydet",
				slug,
				review: { schemaVersion: 1, summary: "Tamam.", strengths: [], findings: [], questions: [], decision: "Onay", revisionPlan: [] },
			});
			assert.notEqual(revRes.isError, true);

			const commitRev = await h.call({ islem: "asama_kaydet", slug, stage: "review", proposalPath: String(revRes.details.proposalPath) });
			assert.notEqual(commitRev.isError, true);

			const pubRes = await h.call({ islem: "teslim", slug });
			assert.notEqual(pubRes.isError, true);
			assert.equal(existsSync(join(workspace, `outputs/${slug}.md`)), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("kompakt NDJSON çıktı üretir; readFullTextIds ve unscoredPolicy raporu bozmadan yansıtır", async () => {
		const workspace = makeTempWorkspace();
		try {
			const reconciled = await runBatchReconcile(
				{
					workspace,
					slug: "ndjson-test",
					skipSciDb: true,
					extraRecords: [
						{ title: "Birinci Uzun Akademik Başlık", doi: "10.1000/nd.1", year: 2025, source: "web_search" },
						{ title: "İkinci Uzun Akademik Başlık", doi: "10.1000/nd.2", year: 2024, source: "web_search" },
					],
				},
				{
					unpaywallEmail: "",
					batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
					searchFn: async () => ({ results: [] }),
				},
			);
			assert.match(reconciled.summaryText, /Puanlanacak tekil kayıtlar \(ilk 2\/2, satır içi özet NDJSON\):/);
			assert.equal(reconciled.summaryText.includes('"abstractSnippet": null'), false);

			const rendered = renderQuickScanReport({
				inventory: reconciled.inventory as ResearchInventory,
				judgment: {
					schemaVersion: 1,
					title: "Hızlı Tarama Testi",
					question: "Soru?",
					scores: [{ recordId: "R1", relevance: 90, reason: "Doğrudan ilgili" }],
					summaries: [{ recordId: "R1", summary: "Birinci kayıt tam metinden özetlendi." }],
					takeaways: [{ text: "Tek bulgu.", recordIds: ["R1"], singleSource: true }],
					limitations: ["Kısmi puanlama."],
					readFullTextIds: ["R1"],
					unscoredPolicy: "exclude_below_threshold",
				},
			});
			assert.match(rendered.provenance, /1 kayıt tam metinden/);
			assert.match(rendered.final, /Puanlanmadı \(eleme dışı\)/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
