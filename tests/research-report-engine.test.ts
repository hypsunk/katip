import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { runResearchCommand } from "../src/commands/research.js";
import {
	ResearchError,
	computeInputDigest,
	createRun,
	readRun,
	renderResearchReport,
	renderReviewMarkdown,
	sha256,
	submitStage,
	validateResearchSynthesis,
	validateReviewReport,
	writeFileAtomicSync,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-report-engine-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

describe("research report engine", () => {
	it("validateResearchSynthesis and renderResearchReport render rich sections, lint errors/warnings, and preserve determinism", () => {
		const validSyn: ResearchSynthesis = {
			schemaVersion: 1,
			title: "GLP-1 Agonistleri ve Migren",
			profile: "derinarastir",
			executiveSummary: [
				"Bu inceleme 18 bilimsel dizin ve web aramasından elde edilen kanıtları sentezlemektedir.",
				"Klinik veriler sınırlı ancak tutarlı bir baş ağrısı sıklığı azalmasına işaret etmektedir.",
				"Randomize kanıt azlığı nedeniyle kesinlik düzeyi düşüktür.",
			],
			sections: [
				{
					title: "Klinik Etkinlik",
					blocks: [
						{ kind: "claim", text: "Gözlemsel kohortta aylık migren günleri azalmıştır.", claimIds: ["c1"] },
						{
							kind: "context",
							text: "Karşılaştırma özeti:",
							table: {
								headers: ["Sınıf", "Kanıt", "Kaynak"],
								rows: [["GLP-1 RA", "Gözlemsel", "S1"]],
								artifactRefs: ["outputs/.drafts/snap-1.json"],
							},
						},
					],
				},
			],
			consensusAndConflicts: {
				consensus: ["Kilo kaybından bağımsız ek mekanizma olasılığı araştırılmaktadır."],
				conflicts: ["Bazı olgu serilerinde geçici baş ağrısı artışı bildirilmiştir."],
			},
			evidenceGaps: ["Çift kör randomize kontrollü deney eksikliği"],
			whatWouldChangeAnswer: ["Faz 3 RKÇ negatif çıkarsa klinik öneri tersine döner."],
			openQuestions: ["Optimum tedavi süresi nedir?"],
		};

		const checked = validateResearchSynthesis(
			JSON.stringify({
				...validSyn,
				sections: [
					{
						title: "Klinik Etkinlik",
						blocks: [
							{ kind: "İDDİA", text: "Gözlemsel kohortta aylık migren günleri azalmıştır.", claimIds: ["c1"] },
							validSyn.sections[0]!.blocks[1]!,
						],
					},
				],
			}),
			{ claimIds: ["c1"] },
		);
		assert.equal(checked.ok, true, checked.ok ? "" : checked.feedback);

		// Linter blocks placeholder tokens in report output
		const badSyn: ResearchSynthesis = {
			...validSyn,
			sections: [{ title: "Test", blocks: [{ kind: "context", text: "Buraya [baslik] eklenecek." }] }],
		};
		assert.throws(
			() =>
				renderResearchReport({
					slug: "glp1-migren",
					workflow: "derinarastir",
					synthesis: badSyn,
				}),
			(err: unknown) => err instanceof ResearchError && err.code === "E_REPORT_LINT",
		);

		// Overclaim warning goes into provenance + verification notes without breaking determinism
		const warnSyn: ResearchSynthesis = {
			...validSyn,
			evidenceGaps: ["Bu alanda tüm literatür tarandı ancak RKÇ bulunamadı."],
		};
		const renderInput = {
			slug: "glp1-migren",
			workflow: "derinarastir",
			topic: "GLP-1 ve migren",
			synthesis: warnSyn,
			sources: [
				{
					id: "s1",
					title: "Retracted Trial",
					url: "https://doi.org/10.1000/ret",
					authors: ["Yılmaz, A.", "Kaya, B."],
					year: 2023,
					venue: "Old Journal",
					doi: "10.1000/ret",
					integrity: "retracted",
				},
			],
			channelStats: [{ channel: "pubmed", status: "ok" as const, returned: 5, detail: "" }],
			queryLog: [
				{ stage: "keşif" as const, source: "pubmed", query: "glp-1 migraine", status: "ok" as const, returned: 5, used: 2, reason: "keşif" },
			],
		};
		const first = renderResearchReport(renderInput);
		const second = renderResearchReport(renderInput);
		assert.equal(first.digest, second.digest);
		assert.match(first.final, /## Yönetici Özeti/);
		assert.match(first.final, /## Görüş Birliği ve Çelişkiler/);
		assert.match(first.final, /## Kanıt Boşlukları/);
		assert.match(first.final, /## Hangi Yeni Kanıt Yanıtı Değiştirir\?/);
		assert.match(first.final, /## Kapsam Tablosu/);
		assert.match(first.final, /## Kimlik ve Erişim Günlüğü/);
		assert.match(first.final, /⚠ geri çekilmiş \(retracted\)/);
		assert.equal(first.lint.warnings.length > 0, true);
		assert.match(first.provenance, /## Kalite ve Üslup Notları/);
		assert.match(first.verification, /## Kalite ve Üslup Notları/);
	});

	it("validateReviewReport and renderReviewMarkdown normalize severity and render Turkish sections", () => {
		const digest = `sha256:${"a".repeat(64)}`;
		const res = validateReviewReport(
			{
				summary: "Genel yapı tutarlı.",
				strengths: [{ id: "S1", text: "Çok kanallı kapsam tam." }],
				findings: [{ id: "W1", severity: "önemli", section: "Bulgular", quote: "Örnek alıntı", reason: "Tek kaynaklı.", fix: "İkinci kaynak ekle." }],
				questions: [{ id: "Q1", text: "Doz aralığı nedir?" }],
				decision: "MAJOR düzeltme gerekli.",
				revisionPlan: ["İkinci kaynakla destekle."],
			},
			{ expectedCandidateDigest: digest },
		);
		assert.equal(res.ok, true, res.ok ? "" : res.feedback);
		if (res.ok) {
			assert.equal(res.value.candidateDigest, digest);
			assert.equal(res.value.findings[0]?.severity, "MAJOR");
			const md = renderReviewMarkdown(res.value);
			assert.match(md, /## Satır İçi Açıklamalar/);
			assert.match(md, /\*\*\[W1\] MAJOR:\*\*/);
		}
	});

	it("end-to-end /derinarastir flow via katip_arastirma(rapor_uret -> kanit_paketi_kur -> inceleme_kaydet) publishes cleanly with teslim", async () => {
		const workspace = makeTempWorkspace();
		try {
			const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Klinik Yapay Zeka Triyaj" });
			const slug = run.slug;
			writeChannelReceipts(workspace, slug, run.runId);

			// Commit plan & evidence
			const planDigest = computeInputDigest(readRun(workspace, slug), "plan", 1);
			writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-plan-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }));
			await submitStage({ workspace, slug, stage: "plan", attempt: 1, proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`, inputDigest: planDigest });

			const evDigest = computeInputDigest(readRun(workspace, slug), "evidence", 1);
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-evidence-a1.proposed.json`),
				JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1, channelCoverage: CHANNEL_COVERAGE, markdown: "# Evidence\n" }),
			);
			await submitStage({ workspace, slug, stage: "evidence", attempt: 1, proposalPath: `outputs/.drafts/${slug}-evidence-a1.proposed.json`, inputDigest: evDigest });

			// Register katip_arastirma and emit 5 full_text fetch_content receipts (>=1000 chars each required by assertValidatedEvidence)
			const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			const fakePi = {
				on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) {
					handlers.set(name, fn);
				},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			};
			registerResearchEngine(fakePi as never);
			const toolResultHandler = handlers.get("tool_result")!;
			const engineTool = tools.get("katip_arastirma")!;

			const markers: string[] = [];
			for (let i = 1; i <= 5; i += 1) {
				const marker = `Çalışma-${i} acil triyaj bekleme süresini %${10 + i} azalttı.`;
				markers.push(marker);
				await toolResultHandler(
					{
						type: "tool_result",
						toolCallId: `tc-full-${i}`,
						toolName: "fetch_content",
						input: { url: `https://example.org/study-${i}` },
						isError: false,
						content: [{ type: "text", text: "ok" }],
						details: { urls: [`https://example.org/study-${i}`] },
						structuredContent: {
							responseId: `r-${i}`,
							urls: [
								{
									url: `https://example.org/study-${i}`,
									title: `Triyaj Çalışması ${i}`,
									content: `${"Giriş bağlamı. ".repeat(30)}${marker}${" Yöntem detayı.".repeat(90)}`,
									error: null,
								},
							],
						},
					},
					{ cwd: workspace },
				);
			}

			// 1. Draft via rapor_uret (with stringified JSON & null optionals)
			const synthesisObj: ResearchSynthesis = {
				schemaVersion: 1,
				title: "Klinik Yapay Zekâ Triyaj Sistemleri",
				executiveSummary: ["Beş tam metin çalışmadan sentezlenen bulgular sunulmaktadır."],
				sections: [
					{
						title: "Triyaj Süresi Bulguları",
						blocks: [{ kind: "claim", text: "Acil serviste bekleme sürelerinde tutarlı düşüş gözlenmiştir.", claimIds: ["c1"] }],
					},
				],
				evidenceGaps: ["Uzun dönem maliyet etkinliği verisi sınırlıdır."],
			};
			const prepDraft = engineTool.prepareArguments!({
				islem: "rapor_uret",
				slug,
				synthesis: JSON.stringify(synthesisObj),
				outputPath: null,
				validatedBundlePath: null,
			}) as ToolCall["arguments"];
			const draftArgs = validateToolArguments(engineTool, { type: "toolCall", id: "tc-draft", name: "katip_arastirma", arguments: prepDraft });
			const draftRes = (await engineTool.execute!("tc-draft", draftArgs, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { outputPath: string; proposalPath: string };
			};
			assert.notEqual(draftRes.isError, true);
			assert.ok(draftRes.details.proposalPath);

			const draftInputDigest = computeInputDigest(readRun(workspace, slug), "draft", 1);
			const afterDraft = await submitStage({ workspace, slug, stage: "draft", attempt: 1, proposalPath: draftRes.details.proposalPath, inputDigest: draftInputDigest });
			const draftCommitHash = afterDraft.steps.filter((s: { stage: string }) => s.stage === "draft").at(-1)!.commitHash;

			// 2. Materialize snapshots + kanit_paketi_kur on cited output target
			const prepSkel = engineTool.prepareArguments!({ islem: "kaynak_hazirla", documentPath: draftRes.details.outputPath }) as ToolCall["arguments"];
			const skelRes = (await engineTool.execute!("tc-skel", prepSkel, undefined, undefined, { cwd: workspace })) as {
				details: { snapshots: Array<{ id: string }> };
			};
			assert.equal(skelRes.details.snapshots.length, 5);

			// Re-render cited document first so bundle + final documentDigest match what teslim produces
			const prepBundle = engineTool.prepareArguments!({
				islem: "kanit_paketi_kur",
				documentPath: draftRes.details.outputPath,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Triyaj bekleme süresi azaldı", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: skelRes.details.snapshots[0]!.id,
							quotes: [markers[0]!],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Birincil tam metin bulgusu.",
						},
					],
				},
			}) as ToolCall["arguments"];
			const bundleRes = (await engineTool.execute!("tc-bundle", prepBundle, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { written: { validatedPath: string } };
			};
			assert.notEqual(bundleRes.isError, true);

			// Render final cited report using validatedBundlePath and validate evidence against that exact cited document
			const prepCited = engineTool.prepareArguments!({
				islem: "rapor_uret",
				slug,
				synthesis: synthesisObj,
				validatedBundlePath: bundleRes.details.written.validatedPath,
			}) as ToolCall["arguments"];
			const citedRes = (await engineTool.execute!("tc-cited", prepCited, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { outputPath: string };
			};
			assert.notEqual(citedRes.isError, true);

			const prepFinalBundle = engineTool.prepareArguments!({
				islem: "kanit_paketi_kur",
				documentPath: citedRes.details.outputPath,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Triyaj bekleme süresi azaldı", critical: true }],
					evidence: [
						{
							claimId: "c1",
							snapshotId: skelRes.details.snapshots[0]!.id,
							quotes: [markers[0]!],
							assessment: "assessed",
							verdict: "supports",
							rationale: "Birincil tam metin bulgusu.",
						},
					],
				},
			}) as ToolCall["arguments"];
			const finalBundleRes = (await engineTool.execute!("tc-bundle2", prepFinalBundle, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { written: { validatedPath: string } };
			};
			assert.notEqual(finalBundleRes.isError, true);

			const verifyDigest = computeInputDigest(readRun(workspace, slug), "verify", 1);
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-verify-a1.proposed.json`),
				JSON.stringify({
					schemaVersion: 1,
					stage: "verify",
					attempt: 1,
					candidateDigest: draftCommitHash,
					claimsValidated: finalBundleRes.details.written.validatedPath,
					markdown: citedRes.details.outputPath,
					synthesis: synthesisObj,
				}),
			);
			await submitStage({ workspace, slug, stage: "verify", attempt: 1, proposalPath: `outputs/.drafts/${slug}-verify-a1.proposed.json`, inputDigest: verifyDigest });

			// 3. Review via inceleme_kaydet
			const prepReview = engineTool.prepareArguments!({
				islem: "inceleme_kaydet",
				slug,
				attempt: "1",
				review: JSON.stringify({
					schemaVersion: 1,
					summary: "Doğrulama tamamlandı; ölümcül sorun yok.",
					strengths: [{ id: "S1", text: "5 tam metin snapshot mevcut." }],
					findings: [],
					questions: [],
					decision: "Yayınlanabilir.",
					revisionPlan: [],
				}),
			}) as ToolCall["arguments"];
			const reviewArgs = validateToolArguments(engineTool, { type: "toolCall", id: "tc-rev", name: "katip_arastirma", arguments: prepReview });
			const reviewRes = (await engineTool.execute!("tc-rev", reviewArgs, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { proposalPath: string; verificationPath: string };
			};
			assert.notEqual(reviewRes.isError, true);

			const reviewDigest = computeInputDigest(readRun(workspace, slug), "review", 1);
			await submitStage({ workspace, slug, stage: "review", attempt: 1, proposalPath: reviewRes.details.proposalPath, inputDigest: reviewDigest });

			// 4. Publish via CLI handler katip arastirma teslim <slug>
			const exitCode = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });
			assert.equal(exitCode, 0);
			assert.equal(existsSync(join(workspace, `outputs/${slug}.md`)), true);
			assert.equal(existsSync(join(workspace, `outputs/${slug}.provenance.md`)), true);
			assert.equal(existsSync(join(workspace, `outputs/${slug}-verification.md`)), true);

			const finalText = readFileSync(join(workspace, `outputs/${slug}.md`), "utf8");
			assert.match(finalText, /# Klinik Yapay Zekâ Triyaj Sistemleri/);
			assert.match(finalText, /\[1\]/);
			assert.match(finalText, /## Program kontrolü/);
			assert.equal(readRun(workspace, slug).status, "completed");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("end-to-end /literatur flow with inventory enrichment publishes deterministically without E_PUBLISH_INPUT or E_EVIDENCE_DIGEST_MISMATCH", async () => {
		const workspace = makeTempWorkspace();
		try {
			const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "Kedi Omega 3" });
			const slug = run.slug;
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-inventory.json`),
				JSON.stringify({
					schemaVersion: 1,
					slug,
					topic: "Kedi Omega 3",
					createdAt: "2026-11-21T10:00:00.000Z",
					updatedAt: "2026-11-21T10:00:00.000Z",
					queries: { englishQuery: "cat omega 3", turkishDirect: "kedi omega 3", turkishSynonym: null, extraEnglishQueries: [] },
					channelStats: [{ channel: "pubmed", status: "ok", returned: 1, detail: "" }],
					queryLog: [],
					rawCount: 1,
					duplicates: 0,
					records: [
						{
							recordId: "R1",
							title: "Omega 3 Study",
							authors: ["Kaya, B."],
							year: 2025,
							venue: "Vet Sci",
							abstract: "Omega 3 improved coat shine.",
							citationCount: 10,
							doi: "10.1000/vet.1",
							arxivId: null,
							pmid: null,
							pmcid: null,
							url: "https://example.org/vet-1",
							doiUrl: "https://doi.org/10.1000/vet.1",
							openAccessPdf: null,
							scidbPdf: null,
							scidbStatus: "n/a",
							arxivDoiStatus: "n/a",
							unpaywallStatus: "n/a",
							doiResolution: "existing",
							integrity: "clean",
							integrityNotices: [],
							sources: ["pubmed"],
							effectiveIndexes: ["pubmed"],
							preprintOfDoi: null,
							publishedVersionDoi: null,
						},
					],
				}),
			);

			const planDigest = computeInputDigest(readRun(workspace, slug), "plan", 1);
			writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-plan-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }));
			await submitStage({ workspace, slug, stage: "plan", attempt: 1, proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`, inputDigest: planDigest });

			const evDigest = computeInputDigest(readRun(workspace, slug), "evidence", 1);
			writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-evidence-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1 }));
			await submitStage({ workspace, slug, stage: "evidence", attempt: 1, proposalPath: `outputs/.drafts/${slug}-evidence-a1.proposed.json`, inputDigest: evDigest });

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
			const engineTool = tools.get("katip_arastirma")!;

			const syn: ResearchSynthesis = {
				schemaVersion: 1,
				title: "Kedi Omega 3 Literatürü",
				profile: "hizli",
				executiveSummary: ["Tek çalışma sentezlendi."],
				sections: [{ title: "Bulgular", blocks: [{ kind: "context", text: "Omega 3 takviyesi incelendi." }] }],
			};
			const prepDraft = engineTool.prepareArguments!({ islem: "rapor_uret", slug, synthesis: syn }) as ToolCall["arguments"];
			const draftRes = (await engineTool.execute!("tc-d", prepDraft, undefined, undefined, { cwd: workspace })) as { details: { proposalPath: string; outputPath: string } };
			const draftDigest = computeInputDigest(readRun(workspace, slug), "draft", 1);
			const afterDraft = await submitStage({ workspace, slug, stage: "draft", attempt: 1, proposalPath: draftRes.details.proposalPath, inputDigest: draftDigest });
			const draftHash = afterDraft.steps.at(-1)!.commitHash;

			const verifyDigest = computeInputDigest(readRun(workspace, slug), "verify", 1);
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-verify-a1.proposed.json`),
				JSON.stringify({ schemaVersion: 1, stage: "verify", attempt: 1, candidateDigest: draftHash, markdown: draftRes.details.outputPath, synthesis: syn }),
			);
			await submitStage({ workspace, slug, stage: "verify", attempt: 1, proposalPath: `outputs/.drafts/${slug}-verify-a1.proposed.json`, inputDigest: verifyDigest });

			const prepRev = engineTool.prepareArguments!({
				islem: "inceleme_kaydet",
				slug,
				attempt: 1,
				review: { schemaVersion: 1, summary: "Uygun.", strengths: [], findings: [], questions: [], decision: "Uygun", revisionPlan: [] },
			}) as ToolCall["arguments"];
			const revRes = (await engineTool.execute!("tc-r", prepRev, undefined, undefined, { cwd: workspace })) as { details: { proposalPath: string } };
			const revDigest = computeInputDigest(readRun(workspace, slug), "review", 1);
			await submitStage({ workspace, slug, stage: "review", attempt: 1, proposalPath: revRes.details.proposalPath, inputDigest: revDigest });

			const code = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });
			assert.equal(code, 0);
			const published = readFileSync(join(workspace, `outputs/${slug}.md`), "utf8");
			assert.match(published, /Kaya, B\./);
			assert.match(published, /10\.1000\/vet\.1/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
