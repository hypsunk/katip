import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import { validateDocx } from "../src/docx/ooxml.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { checkDergiparkRuntime, exportDergiparkDocx } from "../src/docx/plugins/dergipark/index.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { runYokTezPreflight } from "../src/docx/preflight.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import {
	exportDocxOnPublish,
	getConfiguredDocxExport,
	resolveActiveDocxExport,
	setConfiguredDocxExport,
} from "../src/docx/settings.js";

const APP_ROOT = process.cwd();

function makeWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs"), { recursive: true });
	return dir;
}

function writeSampleMarkdown(workspace: string, slug: string, extra?: { includeTodo?: boolean; omitSources?: boolean; omitCover?: boolean }) {
	const lines = [
		"# Klinik Yapay Zekâ Karar Destek Değerlendirmesi",
		...(extra?.omitCover
			? []
			: [
					"- **Yazar:** Dr. Ayşe Yılmaz",
					"- **Kurum:** Kırşehir Ahi Evran Üniversitesi",
					"- **Danışman:** Prof. Dr. Mehmet Kaya",
				]),
		"- **Etik Kurul Onayı:** İkincil literatür sentezidir; etik kurul muafiyeti (2026/04) mevcuttur.",
		"- **Çıkar Çatışması:** Bildirilmiş çıkar çatışması yoktur.",
		"- **Yazar Katkı Oranı:** A.Y. (%70), M.K. (%30).",
		"",
		"## Özet",
		extra?.includeTodo
			? "Bu çalışma klinik karar destek modellerini özetler. TODO: kesin oran eklenecek."
			: "Bu çalışma klinik yapay zekâ karar destek modellerini sistematik biçimde değerlendirir.",
		"",
		"**Anahtar Sözcükler:** klinik yapay zekâ, karar destek, sistematik derleme",
		"",
		"## Abstract",
		"This review systematically evaluates clinical AI decision support models across emergency settings.",
		"",
		"**Keywords:** clinical AI, decision support, systematic review",
		"",
		"## Karşılaştırmalı Çalışma Özeti",
		"Geniş karşılaştırma tablosu yatay sayfada sunulmalıdır.",
		"",
		"| Çalışma | Yıl | Tasarım | Örneklem | Ana Bulgu | Sınırlılık |",
		"| --- | --- | --- | --- | --- | --- |",
		"| Yılmaz | 2025 | Kohort | n=420 | Bekleme %18 azaldı | Tek merkez |",
		"| Demir | 2024 | Retrospektif | n=310 | Doğruluk %91 | Kısa izlem |",
		"",
		...(extra?.omitSources
			? []
			: [
					"## Kaynakça",
					"1. Yapay Zekâ Destekli Triyaj — Yılmaz, A. — Anadolu Tıp Dergisi — 2025 — doi:10.1000/tr.2025.1",
				]),
	];
	writeFileSync(join(workspace, "outputs", `${slug}.md`), `${lines.join("\n")}\n`, "utf8");
}

test("W1-D: DocxExportSettings persists citationStyle, locale, blindReview, preflight and applies env overrides", (t) => {
	const root = mkdtempSync(join(tmpdir(), "katip-w1-settings-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const settingsPath = join(root, "settings.json");

	const saved = setConfiguredDocxExport(settingsPath, {
		format: "both",
		profile: "itu",
		citationStyle: "  IEEE ",
		locale: "en-US",
		blindReview: true,
		preflight: true,
	});
	assert.deepEqual(saved, {
		format: "both",
		autoOnDeliver: true,
		profile: "itu",
		citationStyle: "ieee",
		locale: "en-US",
		blindReview: true,
		preflight: true,
	});
	assert.deepEqual(getConfiguredDocxExport(settingsPath), saved);

	const prevStyle = process.env.KATIP_DOCX_STYLE;
	const prevLocale = process.env.KATIP_DOCX_LOCALE;
	try {
		process.env.KATIP_DOCX_STYLE = "vancouver";
		process.env.KATIP_DOCX_LOCALE = "tr";
		const resolved = resolveActiveDocxExport(settingsPath);
		assert.equal(resolved.citationStyle, "vancouver");
		assert.equal(resolved.locale, "tr-TR");
		assert.equal(resolved.blindReview, true);
		assert.equal(resolved.preflight, true);

		process.env.KATIP_DOCX_STYLE = "invalid-style";
		process.env.KATIP_DOCX_LOCALE = "not a locale!";
		const fallback = resolveActiveDocxExport(settingsPath);
		assert.equal(fallback.citationStyle, "ieee");
		assert.equal(fallback.locale, "en-US");
	} finally {
		if (prevStyle === undefined) delete process.env.KATIP_DOCX_STYLE;
		else process.env.KATIP_DOCX_STYLE = prevStyle;
		if (prevLocale === undefined) delete process.env.KATIP_DOCX_LOCALE;
		else process.env.KATIP_DOCX_LOCALE = prevLocale;
	}
});

test("W1-D: runYokTezPreflight detects missing cover metadata, TODO placeholders, and empty bibliography; exportYokTezDocx attaches preflight", async (t) => {
	const workspace = makeWorkspace("katip-w1-yok-preflight-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	writeSampleMarkdown(workspace, "eksik-tez", { includeTodo: true, omitSources: true, omitCover: true });
	const badIr = parseKatipWorkspace({ workspace, slug: "eksik-tez" });
	const profile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });

	const badReport = runYokTezPreflight(badIr, profile);
	assert.equal(badReport.ok, false);
	assert.equal(badReport.checks.find((c) => c.id === "cover_metadata")?.status, "warn");
	assert.equal(badReport.checks.find((c) => c.id === "placeholders")?.status, "fail");
	assert.equal(badReport.checks.find((c) => c.id === "bibliography")?.status, "fail");
	assert.ok(badReport.errors.length >= 2);

	const yokBadRes = await exportYokTezDocx({
		ir: badIr,
		outPath: join(workspace, "outputs", "eksik-tez-yok-tez.docx"),
		profile,
		preflight: true,
	});
	assert.ok(yokBadRes.preflight);
	assert.equal(yokBadRes.preflight.ok, false);
	assert.ok((yokBadRes.warnings ?? []).some((w) => w.includes("TODO/TBD")));

	writeSampleMarkdown(workspace, "tam-tez");
	const goodIr = parseKatipWorkspace({ workspace, slug: "tam-tez" });
	const goodReport = runYokTezPreflight(goodIr, profile);
	assert.equal(goodReport.ok, true);
	assert.equal(goodReport.errors.length, 0);
	assert.equal(goodReport.warnings.length, 0);

	// Registry passes preflight to yok-tez and emits explicit warning when blindReview is requested for yok-tez
	const regRun = await exportLiteraturDocx({
		workspace,
		slug: "tam-tez",
		formats: ["yok-tez"],
		appRoot: APP_ROOT,
		profile: "kaeu",
		preflight: true,
		blindReview: true,
	});
	assert.equal(regRun.ok, true);
	assert.equal(regRun.results[0]?.preflight?.ok, true);
	assert.ok((regRun.results[0]?.warnings ?? []).some((w) => w.includes("kör hakemlik")));
});

test("W1-D: exportDergiparkDocx applies dynamic locale (en-US), wide-table landscape section, and optional profile layout", async (t) => {
	const workspace = makeWorkspace("katip-w1-dergipark-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	writeSampleMarkdown(workspace, "dergi-parite");
	const ir = parseKatipWorkspace({ workspace, slug: "dergi-parite" });
	const ituProfile = loadDocxProfile({ profile: "itu", appRoot: APP_ROOT });
	const runtime = checkDergiparkRuntime(APP_ROOT);

	if (!runtime.ok) {
		// Runtime contract verification when Python is absent
		assert.equal(typeof exportDergiparkDocx, "function");
		assert.equal(typeof exportDocxOnPublish, "function");
		assert.equal(ituProfile.id, "itu");
		return;
	}

	const outPath = join(workspace, "outputs", "dergi-parite-dergipark.docx");
	const prismaImgPath = join(workspace, "outputs", "dergi-parite-prisma.png");
	const res = await exportDergiparkDocx({
		ir,
		outPath,
		prismaImgPath,
		appRoot: APP_ROOT,
		locale: "en-US",
		profile: ituProfile,
	});
	assert.equal(res.validation.ok, true, res.validation.errors.join("; "));
	assert.equal(res.profileId, "itu");
	assert.ok(res.validation.landscapeSections >= 1, `expected >= 1 landscape section for wide table, got ${res.validation.landscapeSections}`);

	const zip = loadZip(readFileSync(outPath));
	const stylesXml = await zip.file("word/styles.xml")!.async("string");
	assert.match(stylesXml, /<w:lang\b[^>]*w:val="en-US"/u);
	assert.match(stylesXml, new RegExp(ituProfile.font.body, "u"));

	// exportDocxOnPublish forwards citationStyle, locale, preflight cleanly
	const pub = await exportDocxOnPublish({
		workspace,
		slug: "dergi-parite",
		format: "yok-tez",
		appRoot: APP_ROOT,
		profile: "kaeu",
		citationStyle: "apa",
		locale: "en-US",
		preflight: true,
	});
	assert.equal(pub.docxWritten.includes("outputs/dergi-parite-yok-tez.docx"), true);
	const pubVal = await validateDocx(join(workspace, "outputs", "dergi-parite-yok-tez.docx"));
	assert.equal(pubVal.ok, true, pubVal.errors.join("; "));
});
