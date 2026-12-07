import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import { cliCommandSections, extensionCommandSpecs } from "../metadata/commands.mjs";
import {
	computeInputDigest,
	createRun,
	lastStepFor,
	readRun,
	readThesisManifest,
	renderOneri,
	sha256,
	submitStage,
	validateEvidenceBundleSync,
	writeEvidenceArtifacts,
} from "../scripts/lib/research/index.mjs";
import { handleDocxCommand } from "../src/commands/docx.js";
import { runResearchCommand } from "../src/commands/research.js";
import { handleThesisCommand } from "../src/commands/thesis.js";
import { getConfiguredDocxExport, setConfiguredDocxExport } from "../src/docx/settings.js";
import { collectResearchAssetHealth } from "../src/setup/doctor.js";
import { CHANNEL_COVERAGE } from "./fixtures/research-channel-coverage.js";
import { writeChannelReceipts } from "./fixtures/research-channel-receipts.js";

const APP_ROOT = resolve(import.meta.dirname, "..");

function makeWorkspace(): { workspace: string; cleanup: () => void } {
	const workspace = mkdtempSync(join(tmpdir(), "katip-w3-cli-doctor-"));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	return { workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

async function captureOutput(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk !== "string") return (origOut as (...a: unknown[]) => boolean)(chunk, ...rest);
		stdout += chunk;
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
		if (typeof chunk !== "string") return (origErr as (...a: unknown[]) => boolean)(chunk, ...rest);
		stderr += chunk;
		return true;
	}) as typeof process.stderr.write;
	try {
		const code = await run();
		return { code, stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

async function preparePublishableRun(workspace: string, topic = "Klinik Sentez"): Promise<string> {
	const run = createRun({ workspace, workflow: "derinarastir", mode: null, topic });
	const slug = run.slug;
	writeChannelReceipts(workspace, slug, run.runId);
	const commitStage = async (stage: "plan" | "evidence" | "draft" | "verify" | "review", extra: Record<string, unknown> = {}) => {
		const state = readRun(workspace, slug);
		const inputDigest = computeInputDigest(state, stage, 1);
		const p = `outputs/.drafts/${slug}-${stage}-a1.proposed.json`;
		writeFileSync(join(workspace, p), JSON.stringify({ schemaVersion: 1, stage, attempt: 1, ...extra }), "utf8");
		return submitStage({ workspace, slug, stage, attempt: 1, proposalPath: p, inputDigest });
	};
	await commitStage("plan");
	await commitStage("evidence", { channelCoverage: CHANNEL_COVERAGE });
	const cited = `# Rapor\n\n- İş akışı: derinarastir\n\n## Bulgular\n\n${"Kanıt paragrafı [1].\n".repeat(80)}\n## Kapsam Tablosu\n\n| Kaynak | Durum | Kayıt |\n| --- | --- | --- |\n| TEKNIKKAPSAM | ok | 1 |\n\n## Kaynaklar\n\n1. Yılmaz, A. (2024). Klinik Çalışma. Türk Tıp Dergisi. https://doi.org/10.1000/ok.2024\n`;
	const draftPath = `outputs/.drafts/${slug}-draft.md`;
	writeFileSync(join(workspace, draftPath), cited, "utf8");
	await commitStage("draft", { markdownPath: draftPath });
	const draftDigest = lastStepFor(readRun(workspace, slug), "draft")!.commitHash;
	const checkDoc = `outputs/.drafts/${slug}-check.md`;
	writeFileSync(join(workspace, checkDoc), cited, "utf8");
	const sources = [];
	const snapshots = [];
	for (let i = 0; i < 5; i += 1) {
		const art = `outputs/.drafts/${slug}-snap-${i}.json`;
		const raw = JSON.stringify({ kind: "text", text: "x".repeat(1200) });
		writeFileSync(join(workspace, art), raw, "utf8");
		sources.push({ id: `s-${i}`, url: null, title: `Kaynak ${i}`, integrity: "unknown", integrityEvidenceRef: null });
		snapshots.push({
			id: `n-${i}`, sourceId: `s-${i}`, origin: "tool_output", scope: "full_text",
			capturedAt: new Date().toISOString(), artifactPath: art, contentHash: sha256(raw),
			complete: true, completenessEvidence: "test", toolCallId: null,
		});
	}
	const propPath = `outputs/.drafts/${slug}-check.claims.proposed.json`;
	writeFileSync(join(workspace, propPath), JSON.stringify({
		schemaVersion: 1, documentDigest: sha256(cited), sources, snapshots, passages: [],
		claims: [{ id: "c1", text: "Test", critical: false }], assessments: [],
	}), "utf8");
	const val = validateEvidenceBundleSync({ workspace, documentPath: checkDoc, proposalPath: propPath });
	const written = writeEvidenceArtifacts({ workspace, documentPath: checkDoc, result: val });
	await commitStage("verify", { candidateDigest: draftDigest, markdown: cited, claimsValidated: written.validatedPath });
	await commitStage("review", { candidateDigest: draftDigest, findings: [] });
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-cited.md`), cited, "utf8");
	writeFileSync(join(workspace, "outputs", ".drafts", `${slug}-verification.md`), "# İnceleme\n\nFATAL yok.\n", "utf8");
	return slug;
}

test("katip docx ayarla: geçersiz profili reddeder, --stil/--dil kaydeder ve durum çıktısında gösterir", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const settingsPath = join(workspace, "settings.json");
		const bad = await captureOutput(() =>
			handleDocxCommand({ subcommand: "ayarla", args: ["profil", "olmayan-profil-xyz"], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(bad.code, 1);
		assert.match(bad.stderr, /Geçersiz DOCX profili/u);
		assert.equal(getConfiguredDocxExport(settingsPath).profile, "kaeu");

		const setStyle = await captureOutput(() =>
			handleDocxCommand({ subcommand: "ayarla", args: ["--stil", "isnad", "--dil", "en-US"], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(setStyle.code, 0, setStyle.stderr);
		assert.equal(getConfiguredDocxExport(settingsPath).citationStyle, "isnad");
		assert.equal(getConfiguredDocxExport(settingsPath).locale, "en-US");

		const status = await captureOutput(() =>
			handleDocxCommand({ subcommand: "durum", args: [], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(status.code, 0);
		assert.match(status.stdout, /Atıf stili: isnad/u);
		assert.match(status.stdout, /Dil: en-US/u);
	} finally {
		cleanup();
	}
});

test("katip docx uret --tez: manifest profil ve stilini otomatik miras alır", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const settingsPath = join(workspace, "settings.json");
		setConfiguredDocxExport(settingsPath, { format: "yok-tez", profile: "kaeu" });
		const init = await captureOutput(() =>
			handleThesisCommand({
				subcommand: "baslat",
				args: ["miras-tez", "--baslik", "Miras Tezi", "--profil", "itu", "--stil", "ieee", "--dil", "tr-TR"],
				cwd: workspace,
			}),
		);
		assert.equal(init.code, 0, init.stderr);
		writeFileSync(
			join(workspace, "outputs", ".tez", "miras-tez", "bolum-01-giris.md"),
			"# 1. Giriş\n\nMetin içeriği [1].\n\n## Kaynakça\n\n1. Yılmaz, A. (2024). Test. Dergi.\n",
			"utf8",
		);
		const uret = await captureOutput(() =>
			handleDocxCommand({ subcommand: "uret", args: ["miras-tez", "--tez", "--bicim", "yok-tez"], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(uret.code, 0, uret.stderr);
		assert.match(uret.stdout, /Profil: itu/u);
		assert.match(uret.stdout, /Atıf stili: ieee/u);
	} finally {
		cleanup();
	}
});

test("katip arastirma teslim: --docx --profil --stil ile derinarastir autoOnDeliver çalışır", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const settingsPath = join(workspace, "settings.json");
		setConfiguredDocxExport(settingsPath, { format: "yok-tez", autoOnDeliver: true, profile: "odtu", citationStyle: "apa" });
		const slug1 = await preparePublishableRun(workspace, "Otomatik Teslim");
		const autoRes = await captureOutput(() =>
			runResearchCommand({ subcommand: "teslim", args: [slug1], cwd: workspace, settingsPath, appRoot: APP_ROOT }),
		);
		assert.equal(autoRes.code, 0, autoRes.stderr);
		const autoDocx = loadZip(readFileSync(join(workspace, "outputs", `${slug1}-yok-tez.docx`)));
		const xml = await autoDocx.file("word/document.xml")!.async("string");
		assert.ok(!/TEKNIKKAPSAM|Kapsam Tablosu/u.test(xml));
		assert.ok(/Klinik Çalışma/u.test(xml));

		const slug2 = await preparePublishableRun(workspace, "Bayrakli Teslim");
		const flagRes = await captureOutput(() =>
			runResearchCommand({
				subcommand: "teslim",
				args: [slug2, "--docx", "yok-tez", "--profil", "itu", "--stil", "ieee", "--on-kontrol"],
				cwd: workspace,
				settingsPath,
				appRoot: APP_ROOT,
			}),
		);
		assert.equal(flagRes.code, 0, flagRes.stderr);
		assert.equal(existsSync(join(workspace, "outputs", `${slug2}-yok-tez.docx`)), true);
	} finally {
		cleanup();
	}
});

test("katip tez baslat: --oneri ve --literatur ile tohum aktarımı", async () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const prop = renderOneri(
			{
				schemaVersion: 1, title: "Tohumlu Doktora Tezi", degreeLevel: "doktora",
				problemStatement: "Öneri problem tanımı.", purposeAndSignificance: "Amaç özeti.",
				researchQuestions: ["S1: Test sorusu?"], hypothesesOrAssumptions: ["H1: Test hipotezi."],
				literatureGapSummary: "Boşluk.", methodologyPlan: "Öneri yöntem planı.",
				ethicsAndKvkkChecklist: { ethicsApprovalRequired: false, kvkkScope: "Yok", informedConsentPlan: "Yok", dataRetentionPlan: "Yok" },
				timeline: [{ phase: "A1", period: "Ay 1", deliverable: "D1" }],
				expectedContributions: ["K1"], limitations: ["S1"], sources: [{ title: "S", url: "https://example.org" }],
			},
			"2026-11-28",
		);
		writeFileSync(join(workspace, "outputs", "ornek-oneri-oneri.md"), prop.markdown, "utf8");
		writeFileSync(join(workspace, "outputs", "ornek-lit.md"), "# Literatür\n\nTohum literatür paragrafı.\n", "utf8");

		const res = await captureOutput(() =>
			handleThesisCommand({
				subcommand: "baslat",
				args: ["tohum-tez", "--oneri", "ornek-oneri", "--literatur", "ornek-lit", "--stil", "vancouver"],
				cwd: workspace,
			}),
		);
		assert.equal(res.code, 0, res.stderr);
		const manifest = readThesisManifest(workspace, "tohum-tez");
		assert.equal(manifest.title, "Tohumlu Doktora Tezi");
		assert.equal(manifest.degree, "Doktora");
		assert.equal(manifest.citationStyle, "vancouver");
		assert.match(readFileSync(join(workspace, "outputs", ".tez", "tohum-tez", "bolum-01-giris.md"), "utf8"), /Öneri problem tanımı\./u);
		assert.match(readFileSync(join(workspace, "outputs", ".tez", "tohum-tez", "bolum-02-literatur.md"), "utf8"), /Tohum literatür paragrafı\./u);
	} finally {
		cleanup();
	}
});

test("doctor collectResearchAssetHealth: Retraction Watch önbelleği, YAML profilleri ve CSL XML bütünlüğü", () => {
	const { workspace, cleanup } = makeWorkspace();
	try {
		const missing = collectResearchAssetHealth(APP_ROOT, { retractionWatchCachePath: join(workspace, "yok.csv") });
		assert.equal(missing.retractionWatch.exists, false);
		assert.equal(missing.profiles.errors.length, 0);
		assert.ok(missing.profiles.validIds.includes("kaeu"));
		assert.ok(missing.profiles.validIds.includes("itu"));
		assert.equal(missing.csl.ok, true);
		assert.deepEqual(missing.csl.presentStyles, ["apa", "isnad", "ieee", "vancouver"]);
		assert.deepEqual(missing.csl.presentLocales, ["tr-TR", "en-US"]);

		const rwCsv = join(workspace, "retraction-watch.csv");
		writeFileSync(rwCsv, "Record ID,OriginalPaperDOI\n1,10.1000/test\n", "utf8");
		const present = collectResearchAssetHealth(APP_ROOT, { retractionWatchCachePath: rwCsv });
		assert.equal(present.retractionWatch.exists, true);
		assert.equal(present.retractionWatch.fresh, true);
		assert.ok(present.retractionWatch.sizeBytes > 0);
	} finally {
		cleanup();
	}
});

test("metadata/commands.mjs: tüm yeni bayraklar ve alt komutlar hizalı", () => {
	const usages = cliCommandSections.flatMap((s) => s.commands.map((c) => c.usage));
	assert.ok(usages.some((u) => u.includes("katip arastirma liste")));
	assert.ok(usages.some((u) => u.includes("katip arastirma teslim") && u.includes("--docx") && u.includes("--profil") && u.includes("--dogrula")));
	assert.ok(usages.some((u) => u.includes("katip kaynak coz") && u.includes("vancouver")));
	assert.ok(usages.some((u) => u.includes("katip tez baslat") && u.includes("--oneri") && u.includes("--literatur")));
	assert.ok(usages.some((u) => u.includes("katip docx ayarla") && u.includes("--profil") && u.includes("--stil") && u.includes("--dil")));
	const docxExt = extensionCommandSpecs.find((c) => c.name === "docx");
	const docxAyarExt = extensionCommandSpecs.find((c) => c.name === "docx-ayar");
	assert.ok(docxExt?.args.includes("--profil") && docxExt.args.includes("--kor-hakem") && docxExt.args.includes("--tez"));
	assert.ok(docxAyarExt?.args.includes("profil") && docxAyarExt.args.includes("stil") && docxAyarExt.args.includes("profiller"));
});
