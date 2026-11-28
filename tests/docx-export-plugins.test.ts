import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import docxExportExtension from "../extensions/docx-export.js";
import { handlePublishRun } from "../extensions/research-tools/engine/research-stage-tool.js";
import { handleDocxCommand } from "../src/commands/docx.js";
import { runResearchCommand } from "../src/commands/research.js";
import { validateDocx } from "../src/docx/ooxml.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { exportDergiparkDocx } from "../src/docx/plugins/dergipark/index.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import { getConfiguredDocxExport, setConfiguredDocxExport } from "../src/docx/settings.js";
import {
	computeInputDigest,
	createRun,
	lastStepFor,
	publishRun,
	readRun,
	renderResearchReport,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
	writeFileAtomicSync,
	type ResearchSynthesis,
} from "../scripts/lib/research/index.mjs";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

const APP_ROOT = process.cwd();

interface LiteraturFixture {
	workspace: string;
	slug: string;
	settingsPath: string;
}

async function createLiteraturFixture(publishNow: boolean): Promise<LiteraturFixture> {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-plugins-"));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	const settingsPath = join(workspace, "settings.json");

	const run = createRun({
		workspace,
		workflow: "literatur",
		mode: "hizli",
		topic: "Klinik Yapay Zekâ Karar Destek Sistemleri",
	});
	const slug = run.slug;

	const sources = [
		{
			id: "R1",
			title: "Yapay Zekâ Destekli Triyaj Değerlendirmesi",
			url: "https://doi.org/10.1000/tr.2025.1",
			authors: ["Yılmaz, A.", "Kaya, B."],
			year: 2025,
			venue: "Anadolu Tıp Dergisi",
			doi: "10.1000/tr.2025.1",
			integrity: "clean",
		},
		{
			id: "R2",
			title: "Acil Serviste Klinik Karar Destek Etkisi",
			url: "https://doi.org/10.1000/tr.2024.2",
			authors: ["Demir, C."],
			year: 2024,
			venue: "Sağlık Bilişimi",
			doi: "10.1000/tr.2024.2",
			integrity: "clean",
		},
	];

	writeFileAtomicSync(
		join(workspace, `outputs/.drafts/${slug}-inventory.json`),
		JSON.stringify({
			schemaVersion: 1,
			slug,
			topic: run.topic,
			createdAt: "2026-11-22T10:00:00.000Z",
			updatedAt: "2026-11-22T10:00:00.000Z",
			queries: {
				englishQuery: "clinical ai decision support",
				turkishDirect: "klinik yapay zeka karar destek",
				turkishSynonym: null,
				extraEnglishQueries: [],
			},
			channelStats: [{ channel: "pubmed", status: "ok", returned: 2, detail: "" }],
			queryLog: [],
			rawCount: 2,
			duplicates: 0,
			records: sources.map((s) => ({
				recordId: s.id,
				title: s.title,
				authors: s.authors,
				year: s.year,
				venue: s.venue,
				abstract: "Örnek özet metni.",
				citationCount: 5,
				doi: s.doi,
				arxivId: null,
				pmid: null,
				pmcid: null,
				url: s.url,
				doiUrl: s.url,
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
			})),
		}),
	);

	const planDigest = computeInputDigest(readRun(workspace, slug), "plan", 1);
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-plan-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }));
	await submitStage({ workspace, slug, stage: "plan", attempt: 1, proposalPath: `outputs/.drafts/${slug}-plan-a1.proposed.json`, inputDigest: planDigest });

	const evDigest = computeInputDigest(readRun(workspace, slug), "evidence", 1);
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-evidence-a1.proposed.json`), JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1 }));
	await submitStage({ workspace, slug, stage: "evidence", attempt: 1, proposalPath: `outputs/.drafts/${slug}-evidence-a1.proposed.json`, inputDigest: evDigest });

	const synthesis: ResearchSynthesis = {
		schemaVersion: 1,
		title: "Klinik Yapay Zekâ Karar Destek Sistemleri",
		profile: "hizli",
		executiveSummary: ["Bu çalışma güncel klinik karar destek bulgularını Türkçe olarak sentezlemektedir."],
		sections: [
			{
				title: "Karşılaştırmalı Çalışma Özeti",
				blocks: [
					{
						kind: "context",
						text: "Seçilen çalışmaların temel özellikleri aşağıda özetlenmiştir:",
						table: {
							headers: ["Çalışma", "Yöntem", "Örneklem", "Ana Bulgu", "Sınırlılık"],
							rows: [
								["Yılmaz (2025)", "Kohort", "n=420", "Bekleme süresi %18 azaldı", "Tek merkez"],
								["Demir (2024)", "Retrospektif", "n=310", "Doğruluk oranı %91", "Kısa izlem"],
							],
							artifactRefs: [`outputs/.drafts/${slug}-inventory.json`],
						},
					},
				],
			},
			{
				title: "PRISMA Akış Sayıları",
				blocks: [
					{
						kind: "context",
						text: "Çok kanallı tarama ve eleme aşamalarına ait PRISMA 2020 sayıları:",
						table: {
							headers: ["Ölçüt", "Sayı"],
							rows: [
								["Tanımlanan kayıt", "18"],
								["Tekrar (duplicate)", "4"],
								["Tarama (screened)", "14"],
								["Başlık/özet dışlanan", "8"],
								["Tam metni aranan rapor", "6"],
								["Elde edilemeyen (E9)", "1"],
								["Tam metin değerlendirilen", "5"],
								["Tam metin dışlanan", "3"],
								["Dahil edilen rapor", "2"],
								["Dahil edilen çalışma", "2"],
								["Bekleyen / çözülmemiş", "0"],
								["Bekleyen erişim", "0"],
							],
							artifactRefs: [`outputs/.drafts/${slug}-inventory.json`],
						},
					},
				],
			},
			{
				title: "Beyanlar",
				blocks: [
					{
						kind: "context",
						text: [
							"- **Etik Kurul Onayı:** İkincil literatür sentezidir; etik kurul muafiyet kaydı (2026/01) mevcuttur.",
							"- **Çıkar Çatışması:** Çalışma kapsamında bildirilmiş çıkar çatışması yoktur.",
							"- **Yazar Katkı Oranı:** A.Y. (%60) tasarım ve sentez, B.K. (%40) doğrulama.",
						].join("\n"),
					},
				],
			},
		],
	};

	const rendered = renderResearchReport({
		slug,
		workflow: "literatur",
		topic: run.topic,
		synthesis,
		sources,
		channelStats: [{ channel: "pubmed", status: "ok", returned: 2, detail: "" }],
		queryLog: [],
	});

	const draftMdRel = `outputs/.drafts/${slug}-draft-a1.md`;
	const draftPropRel = `outputs/.drafts/${slug}-draft-a1.proposed.json`;
	writeFileAtomicSync(join(workspace, draftMdRel), rendered.final);
	writeFileAtomicSync(join(workspace, `outputs/.drafts/${slug}-verification.md`), rendered.verification);
	writeFileAtomicSync(join(workspace, draftPropRel), JSON.stringify({ schemaVersion: 1, stage: "draft", attempt: 1, markdown: rendered.final, synthesis }));
	const afterDraft = await submitStage({ workspace, slug, stage: "draft", attempt: 1, proposalPath: draftPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "draft", 1) });
	const draftHash = afterDraft.steps.at(-1)!.commitHash;

	const verifyPropRel = `outputs/.drafts/${slug}-verify-a1.proposed.json`;
	writeFileAtomicSync(join(workspace, verifyPropRel), JSON.stringify({ schemaVersion: 1, stage: "verify", attempt: 1, candidateDigest: draftHash, markdown: draftMdRel, synthesis }));
	await submitStage({ workspace, slug, stage: "verify", attempt: 1, proposalPath: verifyPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "verify", 1) });

	const reviewPropRel = `outputs/.drafts/${slug}-review-a1.proposed.json`;
	writeFileAtomicSync(
		join(workspace, reviewPropRel),
		JSON.stringify({
			schemaVersion: 1,
			stage: "review",
			attempt: 1,
			candidateDigest: draftHash,
			review: { schemaVersion: 1, summary: "Doğrulama tamamlandı.", strengths: [], findings: [], questions: [], decision: "Yayınlanabilir", revisionPlan: [] },
		}),
	);
	await submitStage({ workspace, slug, stage: "review", attempt: 1, proposalPath: reviewPropRel, inputDigest: computeInputDigest(readRun(workspace, slug), "review", 1) });

	if (publishNow) {
		await publishRun({ workspace, slug, files: { final: rendered.final, provenance: rendered.provenance, verification: rendered.verification } });
	}

	return { workspace, slug, settingsPath };
}

test("exportYokTezDocx and exportDergiparkDocx produce valid, distinct OOXML files from /literatur pipeline", async (t) => {
	const { workspace, slug } = await createLiteraturFixture(true);
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	assert.equal(existsSync(join(workspace, `outputs/${slug}.md`)), true);
	assert.equal(existsSync(join(workspace, `outputs/${slug}.provenance.md`)), true);
	assert.equal(existsSync(join(workspace, `outputs/${slug}-verification.md`)), true);
	assert.equal(existsSync(join(workspace, `outputs/.drafts/${slug}-inventory.json`)), true);

	const ir = parseKatipWorkspace({ workspace, slug });
	assert.equal(ir.slug, slug);
	assert.equal(ir.sources.length, 2);

	const yokOut = join(workspace, "outputs", `${slug}-yok-tez.docx`);
	const yokRes = await exportYokTezDocx({ ir, outPath: yokOut });
	assert.equal(existsSync(yokOut), true);
	assert.equal(yokRes.outputPath, yokOut);
	const yokVal = await validateDocx(yokOut);
	assert.equal(yokVal.ok, true, yokVal.errors.join("; "));
	assert.equal(yokVal.hasUpdateFields, true);
	assert.equal(yokVal.turkishCharsPresent, true);
	assert.equal(yokVal.landscapeSections >= 1, true);
	assert.equal(yokVal.pageNumberFormats.includes("lowerRoman"), true);
	assert.equal(yokVal.pageNumberFormats.includes("decimal"), true);

	const dergiOut = join(workspace, "outputs", `${slug}-dergipark.docx`);
	const prismaPng = join(workspace, "outputs", `${slug}-prisma.png`);
	const dergiRes = await exportDergiparkDocx({
		ir,
		outPath: dergiOut,
		prismaImgPath: prismaPng,
		appRoot: APP_ROOT,
	});
	assert.equal(existsSync(dergiOut), true);
	assert.equal(existsSync(prismaPng), true);
	assert.equal(dergiRes.outputPath, dergiOut);
	const dergiVal = await validateDocx(dergiOut);
	assert.equal(dergiVal.ok, true, dergiVal.errors.join("; "));
	assert.equal(dergiVal.hasUpdateFields, true);
	assert.equal(dergiVal.turkishCharsPresent, true);
	assert.equal(dergiVal.imageCount >= 1, true);
});

test("exportLiteraturDocx with both formats and handleDocxCommand produce side-by-side outputs", async (t) => {
	const { workspace, slug, settingsPath } = await createLiteraturFixture(true);
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const bothRun = await exportLiteraturDocx({
		workspace,
		slug,
		formats: ["yok-tez", "dergipark"],
		outDir: "outputs/side-by-side",
		appRoot: APP_ROOT,
	});
	assert.equal(bothRun.ok, true);
	assert.equal(bothRun.format, "both");
	assert.equal(bothRun.results.length, 2);
	assert.equal(existsSync(join(workspace, "outputs/side-by-side", `${slug}-yok-tez.docx`)), true);
	assert.equal(existsSync(join(workspace, "outputs/side-by-side", `${slug}-dergipark.docx`)), true);
	assert.equal(existsSync(join(workspace, "outputs/side-by-side", `${slug}-prisma.png`)), true);

	assert.equal(
		await handleDocxCommand({ subcommand: "durum", args: [], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		0,
	);
	assert.equal(
		await handleDocxCommand({
			subcommand: "ayarla",
			args: ["both", "--otomatik"],
			cwd: workspace,
			settingsPath,
			appRoot: APP_ROOT,
		}),
		0,
	);
	assert.deepEqual(getConfiguredDocxExport(settingsPath), {
		format: "both",
		autoOnDeliver: true,
		profile: "kaeu",
		preflight: true,
	});

	assert.equal(
		await handleDocxCommand({ subcommand: "uret", args: [slug], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		0,
	);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}-yok-tez.docx`)), true);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}-dergipark.docx`)), true);
});

test("docxExportExtension registers tools and commands that execute cleanly", async (t) => {
	const { workspace, slug } = await createLiteraturFixture(true);
	const agentDir = mkdtempSync(join(tmpdir(), "katip-docx-agent-"));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});

	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	docxExportExtension({
		registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, cmd);
		},
	} as never);

	assert.equal(tools.has("katip_docx_kaeu"), true);
	assert.equal(tools.has("katip_docx_yok_tez"), true);
	assert.equal(tools.has("katip_docx_dergipark"), true);
	assert.equal(commands.has("docx"), true);
	assert.equal(commands.has("docx-ayar"), true);

	const kaeuRes = (await tools.get("katip_docx_kaeu")!.execute(
		"tc-kaeu",
		{ slug, outputPath: `outputs/${slug}-tool-kaeu.docx` },
		undefined,
		undefined,
		{ cwd: workspace },
	)) as { structuredContent: { ok: boolean; plugin: string; pluginId: string; profileId: string; citationStyle: string; validation: { ok: boolean } } };
	assert.equal(kaeuRes.structuredContent.ok, true);
	assert.equal(kaeuRes.structuredContent.plugin, "kaeu");
	assert.equal(kaeuRes.structuredContent.pluginId, "kaeu");
	assert.equal(kaeuRes.structuredContent.profileId, "kaeu");
	assert.equal(kaeuRes.structuredContent.citationStyle, "vancouver");
	assert.equal(kaeuRes.structuredContent.validation.ok, true);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}-tool-kaeu.docx`)), true);

	const yokRes = (await tools.get("katip_docx_yok_tez")!.execute(
		"tc-yok",
		{ slug, outputPath: `outputs/${slug}-tool-yok.docx` },
		undefined,
		undefined,
		{ cwd: workspace },
	)) as { structuredContent: { validation: { ok: boolean } } };
	assert.equal(yokRes.structuredContent.validation.ok, true);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}-tool-yok.docx`)), true);

	const dergiRes = (await tools.get("katip_docx_dergipark")!.execute(
		"tc-dergi",
		{
			slug,
			outputPath: `outputs/${slug}-tool-dergi.docx`,
			prismaImagePath: `outputs/${slug}-tool-prisma.png`,
		},
		undefined,
		undefined,
		{ cwd: workspace },
	)) as { structuredContent: { ok: boolean } };
	assert.equal(dergiRes.structuredContent.ok, true);
	assert.equal(existsSync(join(workspace, "outputs", `${slug}-tool-dergi.docx`)), true);

	const notifications: Array<{ msg: string; level: string }> = [];
	const cmdCtx = {
		cwd: workspace,
		hasUI: false,
		ui: {
			notify(msg: string, level: string) {
				notifications.push({ msg, level });
			},
			select: async () => undefined,
		},
	};

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await commands.get("docx-ayar")!.handler("durum", cmdCtx);
		assert.equal(
			notifications.some((n) => n.msg.includes("KAEÜ Tez (Node docx): hazır (yerleşik)")),
			true,
		);

		await commands.get("docx-ayar")!.handler("kaeu", cmdCtx);
		await commands.get("docx")!.handler(`${slug} kaeu`, cmdCtx);
		assert.equal(existsSync(join(workspace, "outputs", `${slug}-kaeu.docx`)), true);
		assert.equal(
			notifications.some((n) => n.msg.includes(`kaeu:`) && n.msg.includes(`${slug}-kaeu.docx`)),
			true,
		);

		// Interactive /docx-ayar with kaeu puts KAEÜ Tez first and skips redundant YÖK profile picker
		const interactivePrompts: Array<{ title: string; items: string[] }> = [];
		const interactiveCtx = {
			cwd: workspace,
			hasUI: true,
			ui: {
				notify(msg: string, level: string) {
					notifications.push({ msg, level });
				},
				select: async (title: string, items: string[]) => {
					interactivePrompts.push({ title, items });
					return items[0];
				},
			},
		};
		await commands.get("docx-ayar")!.handler("", interactiveCtx);
		assert.equal(interactivePrompts.length, 2);
		assert.match(interactivePrompts[0]!.items[0]!, /KAEÜ Tez \(kaeu\)/u);
		assert.equal(
			interactivePrompts.some((p) => p.title.includes("YÖK / Enstitü")),
			false,
		);

		await commands.get("docx-ayar")!.handler("yok-tez", cmdCtx);
		await commands.get("docx")!.handler(slug, cmdCtx);
		assert.equal(existsSync(join(workspace, "outputs", `${slug}-yok-tez.docx`)), true);
		assert.equal(
			notifications.some((n) => n.msg.includes("yok-tez")),
			true,
		);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});

test("runResearchCommand teslim respects autoOnDeliver false vs true", async (t) => {
	const { workspace, slug, settingsPath } = await createLiteraturFixture(false);
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	setConfiguredDocxExport(settingsPath, { format: "yok-tez", autoOnDeliver: false });
	const code1 = await runResearchCommand({
		subcommand: "teslim",
		args: [slug],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(code1, 0);
	const expectedDocx = join(workspace, "outputs", `${slug}-yok-tez.docx`);
	assert.equal(existsSync(expectedDocx), false);

	setConfiguredDocxExport(settingsPath, { format: "yok-tez", autoOnDeliver: true });
	const code2 = await runResearchCommand({
		subcommand: "teslim",
		args: [slug],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(code2, 0);
	assert.equal(existsSync(expectedDocx), true);
	const validation = await validateDocx(expectedDocx);
	assert.equal(validation.ok, true);
});

async function createDerinArastirFixture(): Promise<{ workspace: string; slug: string; settingsPath: string }> {
	const workspace = mkdtempSync(join(tmpdir(), "katip-docx-derin-"));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	const settingsPath = join(workspace, "settings.json");

	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic: "Derin Araştırma DOCX Testi" });
	const slug = run.slug;
	writeChannelReceipts(workspace, slug, run.runId);

	await submitStage({
		workspace,
		slug,
		stage: "plan",
		attempt: 1,
		proposalPath: (() => {
			const p = `outputs/.drafts/${slug}-plan-a1.proposed.json`;
			writeFileSync(join(workspace, p), JSON.stringify({ schemaVersion: 1, stage: "plan", attempt: 1 }), "utf8");
			return p;
		})(),
		inputDigest: computeInputDigest(readRun(workspace, slug), "plan", 1),
	});

	await submitStage({
		workspace,
		slug,
		stage: "evidence",
		attempt: 1,
		proposalPath: (() => {
			const p = `outputs/.drafts/${slug}-evidence-a1.proposed.json`;
			writeFileSync(join(workspace, p), JSON.stringify({ schemaVersion: 1, stage: "evidence", attempt: 1, channelCoverage: CHANNEL_COVERAGE }), "utf8");
			return p;
		})(),
		inputDigest: computeInputDigest(readRun(workspace, slug), "evidence", 1),
	});

	const cited = `# Rapor\n\n${"Kanıt paragrafı [1].\n".repeat(80)}\n## Kaynaklar\n\n1. Kaynak — https://example.com\n`;
	const draftPath = `outputs/.drafts/${slug}-draft.md`;
	writeFileSync(join(workspace, draftPath), cited, "utf8");
	await submitStage({
		workspace,
		slug,
		stage: "draft",
		attempt: 1,
		proposalPath: (() => {
			const p = `outputs/.drafts/${slug}-draft-a1.proposed.json`;
			writeFileSync(join(workspace, p), JSON.stringify({ schemaVersion: 1, stage: "draft", attempt: 1, markdownPath: draftPath }), "utf8");
			return p;
		})(),
		inputDigest: computeInputDigest(readRun(workspace, slug), "draft", 1),
	});

	const draftDigest = lastStepFor(readRun(workspace, slug), "draft")!.commitHash;
	const docPath = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, docPath), cited, "utf8");
	const sources = [];
	const snapshots = [];
	for (let i = 0; i < 5; i += 1) {
		const artifactPath = `outputs/.drafts/${slug}-snap-${i}.json`;
		const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
		writeFileSync(join(workspace, artifactPath), raw, "utf8");
		sources.push({ id: `s-${i}`, url: null, title: `Kaynak ${i}`, integrity: "unknown", integrityEvidenceRef: null });
		snapshots.push({
			id: `n-${i}`,
			sourceId: `s-${i}`,
			origin: "tool_output",
			scope: "full_text",
			capturedAt: new Date().toISOString(),
			artifactPath,
			contentHash: sha256(raw),
			complete: true,
			completenessEvidence: "test",
			toolCallId: null,
		});
	}
	const claimsProp = `outputs/.drafts/${slug}-check.claims.proposed.json`;
	writeFileSync(join(workspace, claimsProp), JSON.stringify({
		schemaVersion: 1,
		documentDigest: sha256(cited),
		sources,
		snapshots,
		passages: [],
		claims: [{ id: "c1", text: "Test iddiası", critical: false }],
		assessments: [],
	}), "utf8");
	const validated = validateEvidenceBundleSync({ workspace, documentPath: docPath, proposalPath: claimsProp });
	const claimsWritten = writeEvidenceArtifacts({ workspace, documentPath: docPath, result: validated });

	await submitStage({
		workspace,
		slug,
		stage: "verify",
		attempt: 1,
		proposalPath: (() => {
			const p = `outputs/.drafts/${slug}-verify-a1.proposed.json`;
			writeFileSync(join(workspace, p), JSON.stringify({
				schemaVersion: 1,
				stage: "verify",
				attempt: 1,
				candidateDigest: draftDigest,
				markdown: cited,
				claimsValidated: claimsWritten.validatedPath,
			}), "utf8");
			return p;
		})(),
		inputDigest: computeInputDigest(readRun(workspace, slug), "verify", 1),
	});

	await submitStage({
		workspace,
		slug,
		stage: "review",
		attempt: 1,
		proposalPath: (() => {
			const p = `outputs/.drafts/${slug}-review-a1.proposed.json`;
			writeFileSync(join(workspace, p), JSON.stringify({
				schemaVersion: 1,
				stage: "review",
				attempt: 1,
				candidateDigest: draftDigest,
				findings: [],
			}), "utf8");
			return p;
		})(),
		inputDigest: computeInputDigest(readRun(workspace, slug), "review", 1),
	});

	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-cited.md`), cited, "utf8");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");

	return { workspace, slug, settingsPath };
}

test("default /literatur teslim (CLI and handlePublishRun) automatically generates kaeu DOCX and surfaces docxWritten", async (t) => {
	// 1. CLI runResearchCommand with missing settingsPath file (uses default { format: "kaeu", autoOnDeliver: true, profile: "kaeu" })
	const cliFix = await createLiteraturFixture(false);
	t.after(() => rmSync(cliFix.workspace, { recursive: true, force: true }));

	const chunks: string[] = [];
	const origWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: unknown) => {
		chunks.push(typeof chunk === "string" ? chunk : String(chunk));
		return true;
	}) as typeof process.stdout.write;
	let cliCode = -1;
	try {
		cliCode = await runResearchCommand({
			subcommand: "teslim",
			args: [cliFix.slug],
			cwd: cliFix.workspace,
			settingsPath: cliFix.settingsPath,
			appRoot: APP_ROOT,
		});
	} finally {
		process.stdout.write = origWrite;
	}
	assert.equal(cliCode, 0);
	const stdoutText = chunks.join("");
	assert.match(stdoutText, new RegExp(`outputs/${cliFix.slug}-kaeu\\.docx`));
	assert.equal(existsSync(join(cliFix.workspace, `outputs/${cliFix.slug}-kaeu.docx`)), true);

	// 2. In-chat handlePublishRun
	const chatFix = await createLiteraturFixture(false);
	t.after(() => rmSync(chatFix.workspace, { recursive: true, force: true }));

	const outcome = await handlePublishRun({
		workspace: chatFix.workspace,
		slug: chatFix.slug,
		settingsPath: chatFix.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(outcome.ok, true);
	const expectedDocxWritten = [`outputs/${chatFix.slug}-kaeu.docx`];
	assert.deepEqual(outcome.details.docxWritten, expectedDocxWritten);
	const parsedText = JSON.parse(outcome.text) as { docxWritten?: string[] };
	assert.deepEqual(parsedText.docxWritten, expectedDocxWritten);
	for (const rel of expectedDocxWritten) {
		assert.equal(existsSync(join(chatFix.workspace, rel)), true);
	}
});

test("handlePublishRun and CLI teslim disable auto-export when format is off or autoOnDeliver is false", async (t) => {
	const fix = await createLiteraturFixture(false);
	t.after(() => rmSync(fix.workspace, { recursive: true, force: true }));

	setConfiguredDocxExport(fix.settingsPath, { format: "off", autoOnDeliver: true });
	const resOff = await handlePublishRun({
		workspace: fix.workspace,
		slug: fix.slug,
		settingsPath: fix.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(resOff.ok, true);
	assert.equal(resOff.details.docxWritten, undefined);
	assert.equal(existsSync(join(fix.workspace, `outputs/${fix.slug}-kaeu.docx`)), false);
	assert.equal(existsSync(join(fix.workspace, `outputs/${fix.slug}-yok-tez.docx`)), false);
	assert.equal(existsSync(join(fix.workspace, `outputs/${fix.slug}-dergipark.docx`)), false);

	setConfiguredDocxExport(fix.settingsPath, { format: "kaeu", autoOnDeliver: false });
	const resDisabled = await handlePublishRun({
		workspace: fix.workspace,
		slug: fix.slug,
		settingsPath: fix.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(resDisabled.ok, true);
	assert.equal(resDisabled.details.docxWritten, undefined);
	assert.equal(existsSync(join(fix.workspace, `outputs/${fix.slug}-kaeu.docx`)), false);
	assert.equal(existsSync(join(fix.workspace, `outputs/${fix.slug}-yok-tez.docx`)), false);
});

test("/derinarastir teslim auto-exports DOCX when autoOnDeliver is true and skips when disabled or off", async (t) => {
	const fixAuto = await createDerinArastirFixture();
	t.after(() => rmSync(fixAuto.workspace, { recursive: true, force: true }));

	// With default { format: "kaeu", autoOnDeliver: true, profile: "kaeu" }, /derinarastir handlePublishRun auto-exports KAEÜ DOCX
	const autoOutcome = await handlePublishRun({
		workspace: fixAuto.workspace,
		slug: fixAuto.slug,
		settingsPath: fixAuto.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(autoOutcome.ok, true);
	assert.deepEqual(autoOutcome.details.docxWritten, [`outputs/${fixAuto.slug}-kaeu.docx`]);
	assert.equal(existsSync(join(fixAuto.workspace, `outputs/${fixAuto.slug}-kaeu.docx`)), true);

	// With autoOnDeliver: false or format: "off", /derinarastir must not auto-export
	const fixOff = await createDerinArastirFixture();
	t.after(() => rmSync(fixOff.workspace, { recursive: true, force: true }));

	setConfiguredDocxExport(fixOff.settingsPath, { format: "kaeu", autoOnDeliver: false });
	const offAutoOutcome = await handlePublishRun({
		workspace: fixOff.workspace,
		slug: fixOff.slug,
		settingsPath: fixOff.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(offAutoOutcome.ok, true);
	assert.equal(offAutoOutcome.details.docxWritten, undefined);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-kaeu.docx`)), false);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-yok-tez.docx`)), false);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-dergipark.docx`)), false);

	setConfiguredDocxExport(fixOff.settingsPath, { format: "off", autoOnDeliver: true });
	const offFmtOutcome = await handlePublishRun({
		workspace: fixOff.workspace,
		slug: fixOff.slug,
		settingsPath: fixOff.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(offFmtOutcome.ok, true);
	assert.equal(offFmtOutcome.details.docxWritten, undefined);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-kaeu.docx`)), false);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-yok-tez.docx`)), false);

	// Explicit --docx yok-tez works for /derinarastir CLI teslim
	const cliCodeWithFlag = await runResearchCommand({
		subcommand: "teslim",
		args: [fixOff.slug, "--docx", "yok-tez"],
		cwd: fixOff.workspace,
		settingsPath: fixOff.settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(cliCodeWithFlag, 0);
	assert.equal(existsSync(join(fixOff.workspace, `outputs/${fixOff.slug}-yok-tez.docx`)), true);
});
