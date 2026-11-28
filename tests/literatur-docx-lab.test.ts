import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { runResearchCommand } from "../src/commands/research.js";
import {
	computeInputDigest,
	createRun,
	readRun,
	submitStage,
	writeFileAtomicSync,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";

describe("literatur docx lab end-to-end", () => {
	it("runs real KATIP /literatur pipeline and generates all 4 validated DOCX approaches", async (t) => {
		const docxNodeModules = resolve("docxdeneme/node_modules");
		if (!existsSync(docxNodeModules)) {
			t.skip("docxdeneme/node_modules kurulu değil; test atlandı.");
			return;
		}

		const workspace = mkdtempSync(join(tmpdir(), "katip-docx-ws-"));
		const outDir = mkdtempSync(join(tmpdir(), "katip-docx-out-"));
		mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });

		try {
			const topic = "Türkçe Bilimsel Metinlerde Dil Modelleri";
			const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic });
			const slug = run.slug;

			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-inventory.json`),
				JSON.stringify({
					schemaVersion: 1,
					slug,
					topic,
					createdAt: "2026-11-22T10:00:00.000Z",
					updatedAt: "2026-11-22T10:00:00.000Z",
					queries: { englishQuery: "Turkish scientific LLM", turkishDirect: "Türkçe bilimsel dil modelleri", turkishSynonym: null, extraEnglishQueries: [] },
					channelStats: [{ channel: "TR Dizin", status: "ok", returned: 2, detail: "" }],
					queryLog: [{ channel: "TR Dizin", query: "Türkçe bilimsel dil modelleri", status: "ok", count: 2 }],
					rawCount: 2,
					duplicates: 0,
					records: [
						{
							recordId: "R1",
							title: "Türkçe Akademik Özetlemede Dil Modelleri",
							authors: ["Yılmaz, Ahmet", "Kaya, Zeynep"],
							year: 2024,
							venue: "Bilişim Teknolojileri Dergisi",
							abstract: "Morfolojik ön işleme Türkçe özetleme başarımını artırmaktadır.",
							citationCount: 15,
							doi: "10.17671/gazibtd.1428910",
							arxivId: null,
							pmid: null,
							pmcid: null,
							url: "https://example.org/tr-1",
							doiUrl: "https://doi.org/10.17671/gazibtd.1428910",
							openAccessPdf: null,
							scidbPdf: null,
							scidbStatus: "n/a",
							arxivDoiStatus: "n/a",
							unpaywallStatus: "oa",
							doiResolution: "existing",
							integrity: "clean",
							integrityNotices: [],
							sources: ["tr_dizin"],
							effectiveIndexes: ["tr_dizin"],
							preprintOfDoi: null,
							publishedVersionDoi: null,
						},
						{
							recordId: "R2",
							title: "Zero-Shot Turkish Scientific Summarization Limits",
							authors: ["Demir, Can", "Smith, Jane"],
							year: 2025,
							venue: "arXiv Preprint",
							abstract: "Sıfır-örnek modeller terim tutarlılığında zorlanmaktadır.",
							citationCount: 3,
							doi: null,
							arxivId: "2501.00012",
							pmid: null,
							pmcid: null,
							url: "https://example.org/tr-2",
							doiUrl: null,
							openAccessPdf: null,
							scidbPdf: null,
							scidbStatus: "n/a",
							arxivDoiStatus: "none",
							unpaywallStatus: "n/a",
							doiResolution: "none",
							integrity: "unknown",
							integrityNotices: [],
							sources: ["arxiv"],
							effectiveIndexes: ["arxiv"],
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

			const toolResultHandler = handlers.get("tool_result")!;
			const markers = [
				"Türkçe akademik metinlerde morfolojik ön işleme özetleme başarımını artırmaktadır.",
				"Sıfır-örnek çok dilli modeller Türkçe terim tutarlılığında zorlanmaktadır.",
			];
			const urls = ["https://example.org/tr-1", "https://example.org/tr-2"];
			for (let i = 0; i < 2; i += 1) {
				await toolResultHandler(
					{
						type: "tool_result",
						toolCallId: `tc-fetch-${i + 1}`,
						toolName: "fetch_content",
						input: { url: urls[i] },
						isError: false,
						content: [{ type: "text", text: "ok" }],
						details: { urls: [urls[i]] },
						structuredContent: {
							responseId: `resp-${i + 1}`,
							urls: [{ url: urls[i], title: `Çalışma ${i + 1}`, content: `${markers[i]} ${"Ek bağlam metni. ".repeat(20)}`, error: null }],
						},
					},
					{ cwd: workspace },
				);
			}

			const engineTool = tools.get("katip_arastirma")!;
			const synthesis: ResearchSynthesis = {
				schemaVersion: 1,
				title: topic,
				profile: "hizli",
				executiveSummary: ["Türkçe akademik metinlerde büyük dil modellerinin başarımı değerlendirilmiştir."],
				sections: [
					{
						title: "Tematik Sentez ve Model Karşılaştırması",
						blocks: [
							{
								kind: "claim",
								text: "Morfolojik ön işleme Türkçe özetleme başarımını desteklemektedir",
								claimIds: ["c1"],
								table: {
									headers: ["Yazar", "Kanal", "Model", "Veri", "Metrik", "Bulgu"],
									rows: [
										["Yılmaz ve ark. (2024)", "TR Dizin", "İnce Ayarlı LLM", "Türkçe özetler", "ROUGE-L", "Başarım artışı"],
										["Demir & Smith (2025)", "arXiv", "Sıfır-örnek LLM", "Ön baskı", "Terim Doğruluğu", "Sınırlı tutarlılık"],
									],
									artifactRefs: [`outputs/.drafts/${slug}-inventory.json`],
								},
							},
						],
					},
				],
			};

			const prepDraft = engineTool.prepareArguments!({ islem: "rapor_uret", slug, synthesis }) as ToolCall["arguments"];
			const draftRes = (await engineTool.execute!("tc-d", prepDraft, undefined, undefined, { cwd: workspace })) as { details: { proposalPath: string; outputPath: string } };
			const afterDraft = await submitStage({ workspace, slug, stage: "draft", attempt: 1, proposalPath: draftRes.details.proposalPath, inputDigest: computeInputDigest(readRun(workspace, slug), "draft", 1) });
			const draftHash = afterDraft.steps.at(-1)!.commitHash;

			const prepSkel = engineTool.prepareArguments!({ islem: "kaynak_hazirla", documentPath: draftRes.details.outputPath }) as ToolCall["arguments"];
			const skelRes = (await engineTool.execute!("tc-s", prepSkel, undefined, undefined, { cwd: workspace })) as { details: { snapshots: Array<{ id: string }> } };

			const evidenceJudgment = {
				schemaVersion: 1,
				claims: [{ id: "c1", text: "Morfolojik ön işleme Türkçe özetleme başarımını artırmaktadır", critical: true }],
				evidence: [
					{ claimId: "c1", snapshotId: skelRes.details.snapshots[0]!.id, quotes: [markers[0]!], assessment: "assessed", verdict: "supports", rationale: "Birincil bulgu." },
					{ claimId: "c1", snapshotId: skelRes.details.snapshots[1]!.id, quotes: [markers[1]!], assessment: "assessed", verdict: "contradicts", rationale: "Sıfır-örnek kısıtı." },
				],
			};

			const prepBundle = engineTool.prepareArguments!({ islem: "kanit_paketi_kur", documentPath: draftRes.details.outputPath, evidenceJudgment }) as ToolCall["arguments"];
			const bundleRes = (await engineTool.execute!("tc-b1", prepBundle, undefined, undefined, { cwd: workspace })) as { details: { written: { validatedPath: string } } };

			const prepCited = engineTool.prepareArguments!({ islem: "rapor_uret", slug, synthesis, validatedBundlePath: bundleRes.details.written.validatedPath }) as ToolCall["arguments"];
			const citedRes = (await engineTool.execute!("tc-c", prepCited, undefined, undefined, { cwd: workspace })) as { details: { outputPath: string } };

			const prepFinalBundle = engineTool.prepareArguments!({ islem: "kanit_paketi_kur", documentPath: citedRes.details.outputPath, evidenceJudgment }) as ToolCall["arguments"];
			const finalBundleRes = (await engineTool.execute!("tc-b2", prepFinalBundle, undefined, undefined, { cwd: workspace })) as { details: { written: { validatedPath: string } } };

			const verifyDigest = computeInputDigest(readRun(workspace, slug), "verify", 1);
			writeFileAtomicSync(
				join(workspace, `outputs/.drafts/${slug}-verify-a1.proposed.json`),
				JSON.stringify({ schemaVersion: 1, stage: "verify", attempt: 1, candidateDigest: draftHash, markdown: readFileSync(join(workspace, citedRes.details.outputPath), "utf8"), synthesis, claimsValidated: finalBundleRes.details.written.validatedPath }),
			);
			await submitStage({ workspace, slug, stage: "verify", attempt: 1, proposalPath: `outputs/.drafts/${slug}-verify-a1.proposed.json`, inputDigest: verifyDigest });

			const prepRev = engineTool.prepareArguments!({
				islem: "inceleme_kaydet",
				slug,
				attempt: 1,
				review: { schemaVersion: 1, summary: "Uygun.", strengths: [], findings: [], questions: [], decision: "Uygun", revisionPlan: [] },
			}) as ToolCall["arguments"];
			const revRes = (await engineTool.execute!("tc-r", prepRev, undefined, undefined, { cwd: workspace })) as { details: { proposalPath: string } };
			await submitStage({ workspace, slug, stage: "review", attempt: 1, proposalPath: revRes.details.proposalPath, inputDigest: computeInputDigest(readRun(workspace, slug), "review", 1) });

			const code = await runResearchCommand({ subcommand: "teslim", args: [slug], cwd: workspace });
			assert.equal(code, 0);
			assert.equal(readRun(workspace, slug).status, "completed");
			assert.ok(existsSync(join(workspace, `outputs/${slug}.md`)));
			assert.ok(existsSync(join(workspace, `outputs/${slug}.provenance.md`)));
			assert.ok(existsSync(join(workspace, `outputs/${slug}-verification.md`)));

			const runner = spawnSync(
				process.execPath,
				[resolve("docxdeneme/run-all.mjs"), "--workspace", workspace, "--slug", slug, "--out", outDir],
				{ encoding: "utf8", windowsHide: true },
			);
			assert.equal(runner.status, 0, `run-all.mjs failed:\n${runner.stderr}\n${runner.stdout}`);

			const summary = JSON.parse(runner.stdout) as { results: Array<{ fileName: string; status: string; validation: { ok: boolean; hasUpdateFields: boolean; turkishCharsPresent: boolean; tableCount: number; imageCount: number; errors: string[] } | null }> };
			for (const expected of ["01-pandoc-apa7-tr.docx", "02-docxjs-yok-tez.docx", "03-python-dergipark.docx", "04-template-clone-ooxml.docx", "04-extracted-style-profile.json", "prisma-flow.png", "KARSILASTIRMA.md"]) {
				assert.ok(existsSync(join(outDir, expected)), `Eksik çıktı: ${expected}`);
			}

			for (const r of summary.results) {
				assert.equal(r.status, "ok", `${r.fileName} başarısız: ${JSON.stringify(r)}`);
				assert.ok(r.validation?.ok, `${r.fileName} validateDocx hatası: ${JSON.stringify(r.validation?.errors)}`);
				assert.equal(r.validation?.hasUpdateFields, true, `${r.fileName} updateFields eksik`);
				assert.equal(r.validation?.turkishCharsPresent, true, `${r.fileName} Türkçe karakter eksik`);
				assert.ok((r.validation?.tableCount ?? 0) >= 1, `${r.fileName} tablo yok`);
			}

			const pyRes = summary.results.find((r) => r.fileName === "03-python-dergipark.docx");
			assert.ok((pyRes?.validation?.imageCount ?? 0) >= 1, "03-python-dergipark.docx içinde PRISMA görseli yok");

			const profile = JSON.parse(readFileSync(join(outDir, "04-extracted-style-profile.json"), "utf8"));
			assert.ok(profile.pageSetup && profile.defaults, "04-extracted-style-profile.json eksik");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
			rmSync(outDir, { recursive: true, force: true });
		}
	});
});
