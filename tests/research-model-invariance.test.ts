import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import {
	QUICK_SCAN_REQUIRED_HEADINGS,
	computeInputDigest,
	createRun,
	lintRenderedReport,
	readRun,
	submitStage,
	writeFileAtomicSync,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function extractHeadings(markdown: string): string[] {
	const headings: string[] = [];
	let inFence = false;
	for (const line of markdown.split(/\r?\n/u)) {
		if (/^\s*```/u.test(line) || /^\s*~~~/u.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const match = /^##\s+(.+?)\s*$/u.exec(line);
		if (!match) continue;
		const normalized = match[1]!.replace(/\s*\([^)]*\)\s*$/u, "").replace(/\s+/gu, " ").trim();
		if (normalized) headings.push(normalized);
	}
	return headings;
}

function makeTempWorkspace(prefix: string): string {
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
			const validated = validateToolArguments(tool, {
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

describe("cross-model structural invariance", () => {
	it("3 simulated models on /arastir produce identical headings, canonical bibliography, and structure_ok=true", async () => {
		const seedInventory: ResearchInventory = {
			schemaVersion: 1,
			slug: "uyku-ve-bellek",
			topic: "Uyku ve bellek",
			createdAt: "2026-11-21T10:00:00.000Z",
			updatedAt: "2026-11-21T10:00:00.000Z",
			rawCount: 2,
			duplicates: 0,
			queries: { englishQuery: "sleep memory", turkishDirect: "uyku bellek", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "pubmed", status: "ok", returned: 1, detail: "" }],
			queryLog: [{ stage: "keşif", source: "pubmed", query: "sleep memory", status: "ok", returned: 1, used: 1, reason: "keşif" }],
			records: [
				{
					recordId: "R1",
					title: "Slow-Wave Sleep Consolidation",
					authors: ["Rasch, B.", "Born, J."],
					year: 2024,
					venue: "Nature Reviews Neuroscience",
					abstract: "Memory consolidation during slow-wave sleep.",
					citationCount: 150,
					doi: "10.1000/sleep.1",
					arxivId: null,
					pmid: null,
					pmcid: null,
					url: "https://doi.org/10.1000/sleep.1",
					doiUrl: "https://doi.org/10.1000/sleep.1",
					openAccessPdf: null,
					scidbPdf: null,
					scidbStatus: "not_found",
					arxivDoiStatus: "not_found",
					unpaywallStatus: "closed",
					doiResolution: "existing",
					integrity: "clean",
					integrityNotices: [],
					sources: ["pubmed"],
					effectiveIndexes: ["pubmed"],
					preprintOfDoi: null,
					publishedVersionDoi: null,
				},
			],
		};

		const baseJudgment = {
			schemaVersion: 1,
			title: "Uyku ve Bellek Pekiştirmesi",
			question: "Yavaş dalga uykusu bellek pekiştirmesini nasıl etkiler?",
			scores: [{ recordId: "R1", relevance: 92, reason: "Doğrudan deneysel inceleme" }],
			summaries: [{ recordId: "R1", summary: "Yavaş dalga uykusu deklaratif bellek aktarımını desteklemektedir." }],
			takeaways: [{ text: "Yavaş dalga uykusu bellek pekiştirmesiyle ilişkilidir.", recordIds: ["R1"], singleSource: true }],
			limitations: ["Tek özet kaydı incelendi."],
		};

		const modelInputs: Array<{ model: string; judgment: unknown }> = [
			{ model: "model-a-clean", judgment: baseJudgment },
			{
				model: "model-b-noisy-fenced",
				judgment: `İşte karar JSON çıktısı:\n\`\`\`json\n{\n  "schemaVersion": "1",\n  "title": "Uyku ve Bellek Pekiştirmesi",\n  "question": "Yavaş dalga uykusu bellek pekiştirmesini nasıl etkiler?",\n  "scores": [{ "recordId": "R1", "relevance": "92", "reason": "Doğrudan deneysel inceleme", }],\n  "summaries": [{ "recordId": "R1", "summary": "Yavaş dalga uykusu deklaratif bellek aktarımını desteklemektedir.", }],\n  "takeaways": [{ "text": "Yavaş dalga uykusu bellek pekiştirmesiyle ilişkilidir.", "recordIds": ["R1"], "singleSource": true }],\n  "limitations": ["Tek özet kaydı incelendi."],\n  "webNotes": "null",\n}\n\`\`\`\nTamamlandı.`,
			},
			{
				model: "model-c-overclaim-note",
				judgment: {
					...baseJudgment,
					limitations: ["Bu taramada tüm literatür tarandı; ek çalışma bulunamadı."],
				},
			},
		];

		const headingsByModel: string[][] = [];
		for (const item of modelInputs) {
			const ws = makeTempWorkspace("katip-inv-arastir-");
			try {
				writeFileAtomicSync(join(ws, "outputs/.drafts/uyku-ve-bellek-inventory.json"), `${JSON.stringify(seedInventory, null, 2)}\n`);
				const engine = makeEngineHarness(ws);
				const res = await engine.call({
					islem: "hizli_yayinla",
					slug: "uyku-ve-bellek",
					judgment: item.judgment,
					documentPath: null,
				});
				assert.notEqual(res.isError, true, `${item.model}: ${res.content[0]?.text}`);

				const finalText = readFileSync(join(ws, "outputs/uyku-ve-bellek-hizli.md"), "utf8");
				const provenanceText = readFileSync(join(ws, "outputs/uyku-ve-bellek-hizli.provenance.md"), "utf8");
				assert.match(finalText, /10\.1000\/sleep\.1/);
				assert.match(finalText, /Rasch, B\. ve ark\./);
				assert.equal(provenanceText.trim().length > 0, true);

				const lint = lintRenderedReport(finalText, {
					requiredHeadings: [...QUICK_SCAN_REQUIRED_HEADINGS],
					requireCitations: false,
					language: "tr",
				});
				assert.equal(lint.ok, true, `${item.model} failed structure check: ${JSON.stringify(lint.errors)}`);
				if (item.model === "model-c-overclaim-note") {
					assert.ok(lint.warnings.length > 0);
					assert.match(provenanceText, /Aşırı kesinlik ifadesi/);
				}
				headingsByModel.push(extractHeadings(finalText));
			} finally {
				rmSync(ws, { recursive: true, force: true });
			}
		}

		assert.deepEqual(headingsByModel[1], headingsByModel[0]);
		assert.deepEqual(headingsByModel[2], headingsByModel[0]);
	});

	it("2 models on /derinarastir with clean vs noisy Turkish enums produce byte-identical draft, passages, and review", async () => {
		const marker = "Randomize grupta birincil sonlanım %24 iyileşti.";
		const runStyle = async (noisyTurkish: boolean) => {
			const ws = makeTempWorkspace("katip-inv-derin-");
			try {
				const run = createRun({ workspace: ws, workflow: "derinarastir", mode: null, topic: "Tutarlı Sentez" });
				const slug = run.slug;
				writeChannelReceipts(ws, slug, run.runId);
				const pDig = computeInputDigest(readRun(ws, slug), "plan", 1);
				writeFileAtomicSync(join(ws, `outputs/.drafts/${slug}-plan-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }));
				await submitStage({ workspace: ws, slug, stage: "plan", attempt: 1, proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`, inputDigest: pDig });

				const eDig = computeInputDigest(readRun(ws, slug), "evidence", 1);
				writeFileAtomicSync(join(ws, `outputs/.drafts/${slug}-evidence-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1, channelCoverage: CHANNEL_COVERAGE, markdown: "# E\n" }));
				await submitStage({ workspace: ws, slug, stage: "evidence", attempt: 1, proposalPath: `outputs/.drafts/${slug}-evidence-a1.proposed.json`, inputDigest: eDig });

				const engine = makeEngineHarness(ws);
				await engine.emit({
					type: "tool_result",
					toolCallId: "tc-f1",
					toolName: "fetch_content",
					input: { url: "https://example.org/s1" },
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: { urls: ["https://example.org/s1"] },
					structuredContent: {
						responseId: "r-1",
						urls: [{ url: "https://example.org/s1", title: "Çalışma 1", content: `${"Ön metin. ".repeat(30)}${marker}${" Son metin.".repeat(90)}`, error: null }],
					},
				});

				const cleanSynthesis = {
					schemaVersion: 1,
					title: "Klinik Etkinlik Sentezi",
					executiveSummary: ["Tek merkezli RKÇ bulguları özetlenmektedir."],
					sections: [{ title: "Bulgular", blocks: [{ kind: "claim", text: "Sonlanım iyileşmiştir.", claimIds: ["c1"] }] }],
				};
				const noisySynthesis = `\`\`\`json\n${JSON.stringify({
					title: "Klinik Etkinlik Sentezi",
					executiveSummary: ["Tek merkezli RKÇ bulguları özetlenmektedir."],
					sections: [{ title: "Bulgular", blocks: [{ kind: "İDDİA", text: "Sonlanım iyileşmiştir.", claimIds: ["c1"] }] }],
					openQuestions: "null",
				})}\n\`\`\``;

				const draftRes = await engine.call({
					islem: "rapor_uret",
					slug,
					synthesis: noisyTurkish ? noisySynthesis : cleanSynthesis,
					outputPath: null,
				});
				assert.notEqual(draftRes.isError, true);
				const draftText = readFileSync(join(ws, String(draftRes.details.outputPath)), "utf8");

				const skelRes = await engine.call({ islem: "kaynak_hazirla", documentPath: String(draftRes.details.outputPath) });
				const snapId = (skelRes.details.snapshots as Array<{ id: string }>)[0]!.id;

				const cleanJudgment = {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Sonlanım %24 iyileşti", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: snapId, quotes: [marker], assessment: "assessed", verdict: "supports", rationale: "Tam metin kanıtı." }],
				};
				const noisyJudgment = JSON.stringify({
					claims: [{ id: "c1", text: "Sonlanım %24 iyileşti", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: snapId, quotes: [marker], assessment: "DEĞERLENDİRİLDİ", verdict: "DESTEKLİYOR", rationale: "Tam metin kanıtı." }],
				});

				const bundleRes = await engine.call({
					islem: "kanit_paketi_kur",
					documentPath: String(draftRes.details.outputPath),
					evidenceJudgment: noisyTurkish ? noisyJudgment : cleanJudgment,
				});
				assert.notEqual(bundleRes.isError, true);
				const validated = JSON.parse(readFileSync(join(ws, (bundleRes.details.written as { validatedPath: string }).validatedPath), "utf8")) as {
					bundle: { passages: Array<{ quoteHash: string; locator: unknown }> };
				};

				const dDig = computeInputDigest(readRun(ws, slug), "draft", 1);
				await submitStage({ workspace: ws, slug, stage: "draft", attempt: 1, proposalPath: String(draftRes.details.proposalPath), inputDigest: dDig });

				const cleanReview = {
					schemaVersion: 1,
					summary: "Yöntem tutarlı.",
					strengths: [{ id: "S1", text: "Doğrudan alıntı mevcut." }],
					findings: [{ id: "W1", severity: "MAJOR", reason: "Tek merkezli.", fix: "Ek merkez ekle." }],
					questions: [],
					decision: "MAJOR düzeltme.",
					revisionPlan: ["Ek merkez ara."],
				};
				const noisyReview = JSON.stringify({
					summary: "Yöntem tutarlı.",
					strengths: [{ id: "S1", text: "Doğrudan alıntı mevcut." }],
					findings: [{ id: "W1", severity: "ÖNEMLİ", reason: "Tek merkezli.", fix: "Ek merkez ekle." }],
					questions: [],
					decision: "MAJOR düzeltme.",
					revisionPlan: ["Ek merkez ara."],
				});

				const revRes = await engine.call({
					islem: "inceleme_kaydet",
					slug,
					review: noisyTurkish ? noisyReview : cleanReview,
				});
				assert.notEqual(revRes.isError, true);
				const revText = readFileSync(join(ws, String(revRes.details.verificationPath)), "utf8");

				return {
					draftDigest: draftRes.details.digest,
					draftText,
					passages: validated.bundle.passages,
					revText,
				};
			} finally {
				rmSync(ws, { recursive: true, force: true });
			}
		};

		const clean = await runStyle(false);
		const noisy = await runStyle(true);
		assert.equal(clean.draftDigest, noisy.draftDigest);
		assert.equal(clean.draftText, noisy.draftText);
		assert.deepEqual(clean.passages, noisy.passages);
		assert.equal(
			clean.revText.replace(/`sha256:[0-9a-f]{64}`/, "`sha256:REDACTED`"),
			noisy.revText.replace(/`sha256:[0-9a-f]{64}`/, "`sha256:REDACTED`"),
		);
	});

	it("2 models on /tarif (belge_uret) produce byte-identical recipe and provenance files", async () => {
		const runTarif = async (fenced: boolean) => {
			const ws = makeTempWorkspace("katip-inv-tarif-");
			try {
				const engine = makeEngineHarness(ws);
				const obj = {
					title: "LoRA SFT Tarifi",
					targetTask: "Matematik akıl yürütme",
					recommendation: "LoRA + GSM8K",
					recipes: [
						{
							name: "R1",
							source: "Paper",
							result: "75%",
							dataset: "gsm8k",
							method: "LoRA",
							hyperparameters: "lr=2e-5",
							compute: "1x A100",
							codeOrDocs: "train.py",
							status: fenced ? "VERIFIED" : "verified",
						},
					],
					datasetNotes: ["Doğrulandı."],
					implementationPlan: ["Çalıştır."],
					knownGaps: ["Yok."],
					sources: [{ title: "Paper", url: "https://example.org/p" }],
				};
				const res = await engine.call({
					islem: "belge_uret",
					slug: "lora-gsm8k",
					docKind: "tarif",
					payload: fenced ? `\`\`\`json\n${JSON.stringify(obj)}\n\`\`\`` : obj,
				});
				assert.notEqual(res.isError, true);
				const md = readFileSync(join(ws, "outputs/lora-gsm8k-recipe.md"), "utf8");
				const prov = readFileSync(join(ws, "outputs/lora-gsm8k-recipe.provenance.md"), "utf8");
				return { md, prov };
			} finally {
				rmSync(ws, { recursive: true, force: true });
			}
		};
		const a = await runTarif(false);
		const b = await runTarif(true);
		assert.equal(a.md, b.md);
		assert.equal(a.prov, b.prov);
	});
});
