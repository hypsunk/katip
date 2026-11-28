import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import docxExportExtension from "../extensions/docx-export.js";
import { parseDocxArgs } from "../extensions/docx-export/commands/docx-commands.js";
import { initThesisWorkspace } from "../scripts/lib/research/thesis-assembler.mjs";
import { checkDergiparkRuntime } from "../src/docx/plugins/dergipark/index.js";
import { getConfiguredDocxExport } from "../src/docx/settings.js";

const APP_ROOT = process.cwd();

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs"), { recursive: true });
	return dir;
}

function registerExtensionHarness() {
	const tools = new Map<string, { parameters: unknown; execute: (...args: unknown[]) => Promise<Record<string, unknown>> }>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	docxExportExtension({
		registerTool(tool: { name: string; parameters: unknown; execute: (...args: unknown[]) => Promise<Record<string, unknown>> }) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, cmd);
		},
	} as never);
	return { tools, commands };
}

function writeSampleReport(workspace: string, slug: string, doi = "10.1000/valid.2025.1") {
	writeFileSync(
		join(workspace, "outputs", `${slug}.md`),
		[
			"# Klinik Yapay Zekâ Sentezi",
			"- **Yazar:** Dr. Ayşe Yılmaz",
			"- **Kurum:** Ankara Üniversitesi",
			"- **Danışman:** Prof. Dr. Mehmet Kaya",
			"- **ORCID:** 0000-0002-1825-0097",
			"- **Etik Kurul Onayı:** İkincil sentez muafiyeti (2026/01).",
			"- **Çıkar Çatışması:** Çıkar çatışması yoktur.",
			"- **Yazar Katkı Oranı:** A.Y. (%60), M.K. (%40).",
			"- **Telif Hakkı:** İmzalanmıştır.",
			"",
			"## Özet",
			"Bu çalışma klinik karar destek modellerini değerlendirmektedir [1].",
			"",
			"**Anahtar Sözcükler:** yapay zekâ, klinik karar destek",
			"",
			"## Abstract",
			"This study evaluates clinical decision support models [1].",
			"",
			"**Keywords:** artificial intelligence, clinical decision support",
			"",
			"## Bulgular",
			"Model doğruluğu klinik ortamda değerlendirildi [1].",
			"",
			"## Kaynakça",
			`1. Klinik Triyaj Modeli — Yılmaz, A. — Anadolu Tıp Dergisi — 2025 — doi:${doi} — https://doi.org/${doi}`,
			"",
		].join("\n"),
		"utf8",
	);
}

test("W2-B: parseDocxArgs supports all CLI-parity flags and rejects unknown flags", () => {
	const full = parseDocxArgs(
		"klinik-sentez both --profil itu --stil isnad --dil en-US --kor-hakem --on-kontrol --dogrula --cevrimdisi --kati -o outputs/ozel --tez",
	);
	assert.equal(full.error, undefined);
	assert.equal(full.slug, "klinik-sentez");
	assert.equal(full.format, "both");
	assert.equal(full.profile, "itu");
	assert.equal(full.citationStyle, "isnad");
	assert.equal(full.locale, "en-US");
	assert.equal(full.blindReview, true);
	assert.equal(full.preflight, true);
	assert.equal(full.verify, true);
	assert.equal(full.offlineOnly, true);
	assert.equal(full.strict, true);
	assert.equal(full.outDir, "outputs/ozel");
	assert.equal(full.thesisMode, true);

	const eqForm = parseDocxArgs("--rapor=outputs/custom.md --bicim=dergipark --dil=tr");
	assert.equal(eqForm.error, undefined);
	assert.equal(eqForm.reportPath, "outputs/custom.md");
	assert.equal(eqForm.format, "dergipark");
	assert.equal(eqForm.locale, "tr-TR");

	assert.match(parseDocxArgs("slug --bilinmeyen-bayrak").error ?? "", /Bilinmeyen bayrak/);
	assert.match(parseDocxArgs("slug --stil gecersiz").error ?? "", /Geçersiz --stil/);
	assert.match(parseDocxArgs("slug --dil fr-FR").error ?? "", /Geçersiz --dil/);
});

test("W2-B: katip_docx_dergipark supports citationStyle, blindReview, preflight, and strict verify blocking", async (t) => {
	const workspace = makeTempDir("katip-w2-dergi-");
	const agentDir = mkdtempSync(join(tmpdir(), "katip-w2-agent-"));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});

	const slug = "dergi-parite";
	const retractedDoi = "10.1000/retracted.2025.99";
	writeSampleReport(workspace, slug, retractedDoi);

	// Local Retraction Watch CSV cache under KATIP_HOME for offline strict verification test
	const katipHome = mkdtempSync(join(tmpdir(), "katip-w2-home-"));
	t.after(() => rmSync(katipHome, { recursive: true, force: true }));
	const rwDir = join(katipHome, ".katip", "cache");
	mkdirSync(rwDir, { recursive: true });
	writeFileSync(
		join(rwDir, "retraction-watch.csv"),
		`Record ID,OriginalPaperDOI,Reason,RetractionNature,RetractionDate\n1,${retractedDoi},Data fabrication,Retraction,2025-05-01\n`,
		"utf8",
	);

	const { tools } = registerExtensionHarness();
	const dergiTool = tools.get("katip_docx_dergipark")!;
	const schemaProps = (dergiTool.parameters as { properties: Record<string, unknown> }).properties;
	for (const key of ["profile", "citationStyle", "locale", "blindReview", "preflight", "verify", "offlineOnly", "strict"]) {
		assert.ok(key in schemaProps, `katip_docx_dergipark should expose parameter '${key}'`);
	}

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevKatipHome = process.env.KATIP_HOME;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.KATIP_HOME = katipHome;

		const runtime = checkDergiparkRuntime(APP_ROOT);
		if (!runtime.ok) return;

		// Strict verify blocks retracted source before generating DOCX
		const blockedRes = await dergiTool.execute(
			"tc-strict",
			{ slug, verify: true, offlineOnly: true, strict: true },
			undefined,
			undefined,
			{ cwd: workspace },
		);
		assert.equal(blockedRes.isError, true);
		const blockedSc = blockedRes.structuredContent as { blockedByIntegrity?: boolean; integrity?: { summary: { retracted: number } } };
		assert.equal(blockedSc.blockedByIntegrity, true);
		assert.equal(blockedSc.integrity?.summary.retracted, 1);

		// Normal run with citationStyle, blindReview, preflight succeeds and returns structured details
		const okRes = await dergiTool.execute(
			"tc-ok",
			{ slug, citationStyle: "isnad", locale: "tr-TR", blindReview: true, preflight: true },
			undefined,
			undefined,
			{ cwd: workspace },
		);
		assert.notEqual(okRes.isError, true);
		const sc = okRes.structuredContent as {
			ok: boolean;
			citationStyle?: string;
			blindReviewPath?: string;
			preflight?: { checks: unknown[] };
		};
		assert.equal(sc.ok, true);
		assert.equal(sc.citationStyle, "isnad");
		assert.ok(sc.blindReviewPath && existsSync(sc.blindReviewPath));
		assert.ok(sc.preflight && sc.preflight.checks.length > 0);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevKatipHome === undefined) delete process.env.KATIP_HOME;
		else process.env.KATIP_HOME = prevKatipHome;
	}
});

test("W2-B: katip_docx_yok_tez supports preflight and thesisMode inheriting manifest profile/style/locale", async (t) => {
	const workspace = makeTempDir("katip-w2-yok-");
	const agentDir = mkdtempSync(join(tmpdir(), "katip-w2-yok-agent-"));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});

	const slug = "ornek-tez";
	initThesisWorkspace({
		workspace,
		slug,
		title: "Yapay Zekâ Destekli Literatür Sentezi",
		author: "Ayşe Yılmaz",
		advisor: "Prof. Dr. Mehmet Kaya",
		university: "İstanbul Teknik Üniversitesi",
		abstractTr: "Türkçe tez özeti metni.",
		keywordsTr: ["yapay zekâ", "literatür"],
		abstractEn: "English thesis abstract text.",
		keywordsEn: ["artificial intelligence", "literature"],
		profile: "itu",
		citationStyle: "ieee",
		locale: "en-US",
	});
	writeFileSync(
		join(workspace, "outputs", ".tez", slug, "bolum-01-giris.md"),
		"Giriş bölümünde temel araştırma problemi tanımlanmıştır.\n",
		"utf8",
	);

	const { tools } = registerExtensionHarness();
	const yokTool = tools.get("katip_docx_yok_tez")!;
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const res = await yokTool.execute(
			"tc-yok-thesis",
			{ slug, thesisMode: true, preflight: true },
			undefined,
			undefined,
			{ cwd: workspace },
		);
		assert.notEqual(res.isError, true);
		const sc = res.structuredContent as {
			ok: boolean;
			profileId?: string;
			citationStyle?: string;
			thesisMode?: boolean;
			preflight?: { checks: Array<{ id: string }> };
			outputPath: string;
		};
		assert.equal(sc.ok, true);
		assert.equal(sc.thesisMode, true);
		assert.equal(sc.profileId, "itu");
		assert.equal(sc.citationStyle, "ieee");
		assert.ok(sc.preflight && sc.preflight.checks.some((c) => c.id === "cover_metadata"));
		assert.equal(existsSync(sc.outputPath), true);
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});

test("W2-B: /docx-ayar supports durum, profiller, stil, dil, and rejects invalid profiles", async (t) => {
	const workspace = makeTempDir("katip-w2-cmd-");
	const agentDir = mkdtempSync(join(tmpdir(), "katip-w2-cmd-agent-"));
	t.after(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});

	const { commands } = registerExtensionHarness();
	const docxAyar = commands.get("docx-ayar")!;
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

		await docxAyar.handler("durum", cmdCtx);
		assert.match(notifications.at(-1)?.msg ?? "", /YÖK Tez \(Node docx\)/);

		await docxAyar.handler("profiller", cmdCtx);
		assert.match(notifications.at(-1)?.msg ?? "", /kaeu/);
		assert.match(notifications.at(-1)?.msg ?? "", /itu/);

		await docxAyar.handler("stil isnad", cmdCtx);
		assert.equal(notifications.at(-1)?.level, "info");

		await docxAyar.handler("dil en-US", cmdCtx);
		assert.equal(notifications.at(-1)?.level, "info");

		await docxAyar.handler("profil olmayan-profil-xyz", cmdCtx);
		assert.equal(notifications.at(-1)?.level, "error");
		assert.match(notifications.at(-1)?.msg ?? "", /Geçersiz DOCX profili/);

		const saved = getConfiguredDocxExport(join(agentDir, "settings.json"));
		assert.equal(saved.citationStyle, "isnad");
		assert.equal(saved.locale, "en-US");
		assert.equal(saved.profile, "kaeu");
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});
