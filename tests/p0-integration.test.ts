import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import {
	importReferencesToLibrary,
	initThesisWorkspace,
} from "../scripts/lib/research/index.mjs";
import { resolveSubcommandPassthroughArgs } from "../src/cli-args.js";
import { handleDocxCommand } from "../src/commands/docx.js";
import { handleReferencesCommand } from "../src/commands/references.js";
import { handleThesisCommand } from "../src/commands/thesis.js";
import { validateDocx } from "../src/docx/ooxml.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";

const APP_ROOT = process.cwd();

async function readDocxXmlText(docxPath: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	const docFile = zip.file("word/document.xml");
	assert.ok(docFile, `word/document.xml bulunamadı: ${docxPath}`);
	const xml = await docFile.async("string");
	return xml.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
}

function makeWorkspace(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("P0 integration (a): .bib import -> 2-chapter thesis -> birlestir -> katip docx uret --tez --bicim both", async (t) => {
	const workspace = makeWorkspace("katip-p0-e2e-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const bibContent = [
		"@article{yilmaz2025,",
		"  author = {Ayşe Yılmaz and Mehmet Kaya},",
		"  title = {Yapay Zeka Tabanli Klinik Karar Destek},",
		"  journal = {Anadolu Tip Bilisimi Dergisi},",
		"  year = {2025},",
		"  doi = {10.1000/e2e.2025.1}",
		"}",
		"@article{demir2024,",
		"  author = {Can Demir},",
		"  title = {Turkce Tip Metinlerinde Dogal Dil Isleme},",
		"  journal = {Saglik Teknolojileri},",
		"  year = {2024},",
		"  url = {https://example.org/demir2024}",
		"}",
	].join("\n");
	writeFileSync(join(workspace, "kaynaklar.bib"), bibContent, "utf8");

	const refCode = await handleReferencesCommand({
		subcommand: "ice-aktar",
		args: ["kaynaklar.bib"],
		cwd: workspace,
	});
	assert.equal(refCode, 0);

	const slug = "klinik-yz-tezi";
	const ethicsStatement = "Ankara Üniversitesi Etik Kurulu (Karar No: 2026/42) onayı ile yürütülmüştür.";
	initThesisWorkspace({
		workspace,
		slug,
		title: "Klinik Yapay Zekâ Karar Destek Sistemleri Tezi",
		author: "Dr. Zeynep Aydın",
		advisor: "Prof. Dr. Ahmet Çelik",
		university: "Ankara Üniversitesi",
		ethicsStatement,
		conflictStatement: "Yazarlar arasında çıkar çatışması bulunmamaktadır.",
		authorContributions: "Z.A. kurgu ve yazım; A.Ç. danışmanlık.",
		abstractTr: "Bu tez klinik yapay zekâ uygulamalarını değerlendirir.",
		keywordsTr: ["yapay zekâ", "klinik karar destek"],
		abstractEn: "This thesis evaluates clinical artificial intelligence systems.",
		keywordsEn: ["artificial intelligence", "clinical decision support"],
		chapters: [
			{ file: "bolum-01-giris.md", title: "Giriş" },
			{ file: "bolum-02-yontem.md", title: "Yöntem ve Bulgular" },
		],
	});

	const tezDir = join(workspace, "outputs", ".tez", slug);
	writeFileSync(
		join(tezDir, "bolum-01-giris.md"),
		[
			"# Giriş",
			"",
			"Birinci bölümde kütüphane atıfı [@yilmaz2025] ile yerel kaynak [1] ele alınır.",
			"",
			"## Kaynakça",
			"1. Bölüm Bir Yerel Çalışma — Arslan, E. — Bilim Dergisi — 2023 — https://example.org/shared-local",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(tezDir, "bolum-02-yontem.md"),
		[
			"# Yöntem ve Bulgular",
			"",
			"İkinci bölümde çakışan yerel numara [1] ve ikinci kütüphane kaynağı [@demir2024] incelenir [@yilmaz2025].",
			"",
			"## Alt Analiz",
			"Tekrarlanan yerel kaynak tekilleştirilmelidir [2].",
			"",
			"## Kaynaklar",
			"1. Bölüm İki Benzersiz Çalışma — Koç, M. — Veri Dergisi — 2022 — https://example.org/ch2-unique",
			"2. Bölüm Bir Yerel Çalışma — Arslan, E. — Bilim Dergisi — 2023 — https://example.org/shared-local",
		].join("\n"),
		"utf8",
	);

	const birlestirCode = await handleThesisCommand({
		subcommand: "birlestir",
		args: [slug],
		cwd: workspace,
	});
	assert.equal(birlestirCode, 0);

	const settingsPath = join(workspace, ".katip-settings.json");
	const docxCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--tez", "--bicim", "both"],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(docxCode, 0);

	const yokPath = join(workspace, "outputs", `${slug}-yok-tez.docx`);
	const dergiPath = join(workspace, "outputs", `${slug}-dergipark.docx`);
	const fakePrismaPng = join(workspace, "outputs", `${slug}-prisma.png`);
	assert.equal(existsSync(yokPath), true, "YÖK Tez DOCX üretilmedi");
	assert.equal(existsSync(dergiPath), true, "DergiPark DOCX üretilmedi");
	assert.equal(existsSync(fakePrismaPng), false, "PRISMA olmadan sahte 0'lı PRISMA PNG oluşturulmamalı");

	const [yokVal, dergiVal] = await Promise.all([validateDocx(yokPath), validateDocx(dergiPath)]);
	assert.equal(yokVal.ok, true, yokVal.errors.join("; "));
	assert.equal(dergiVal.ok, true, dergiVal.errors.join("; "));

	const assembledIr = parseKatipWorkspace({
		workspace,
		slug,
		reportPath: join("outputs", `${slug}-tez.md`),
	});
	assert.equal(assembledIr.sources.length, 4, `Tekilleştirilmiş 4 kaynak bekleniyordu, gelen: ${assembledIr.sources.length}`);

	const dergiText = await readDocxXmlText(dergiPath);
	assert.ok(dergiText.includes("2026/42"), "Açık etik kurul beyanı DergiPark DOCX içinde görünmelidir");
	assert.equal(dergiText.includes("gerektirmemektedir"), false, "Uydurma etik onayı metni yer almamalıdır");
});

test("P0 integration (b): --rapor papers/<slug>.md with ## Kaynaklar and [@citekey] auto-resolves and produces valid DOCX", async (t) => {
	const workspace = makeWorkspace("katip-p0-rapor-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	mkdirSync(join(workspace, "papers"), { recursive: true });
	writeFileSync(
		join(workspace, "refs.bib"),
		[
			"@article{korkmaz2024,",
			"  author = {Elif Korkmaz},",
			"  title = {Otomatik Atif Cozumleme Deneyi},",
			"  journal = {Akademik Bilişim},",
			"  year = {2024},",
			"  doi = {10.1000/korkmaz.2024}",
			"}",
		].join("\n"),
		"utf8",
	);
	importReferencesToLibrary({ workspace, inputPath: "refs.bib" });

	const slug = "makale-taslagi";
	const paperRel = `papers/${slug}.md`;
	writeFileSync(
		join(workspace, paperRel),
		[
			"# Otomatik Atıf ve Kaynaklar Testi",
			"- **Yazar:** Dr. Emre Şahin",
			"",
			"## Giriş",
			"Bu makalede kütüphane kaydı [@korkmaz2024] ve yerleşik kaynak [1] karşılaştırılır.",
			"",
			"## Kaynaklar",
			"1. Öncül Çalışma — Tunç, H. — Bilgisayar Dergisi — 2023 — https://example.org/oncul — bütünlük: clean",
		].join("\n"),
		"utf8",
	);

	const ir = parseKatipWorkspace({ workspace, slug, reportPath: paperRel });
	assert.equal(ir.sources.length, 2);
	assert.ok(ir.sources.some((s) => s.title.includes("Öncül Çalışma")));
	assert.ok(ir.sources.some((s) => s.title.includes("Otomatik Atif Cozumleme Deneyi")));
	assert.equal(ir.sections.some((s) => s.title === "Kaynakça"), true);
	assert.ok(
		ir.sections.find((s) => s.title === "Giriş")?.blocks.some((b) => b.type === "paragraph" && b.text.includes("[2]")),
		"[@korkmaz2024] işaretçisi [2] olarak çözülmeliydi",
	);

	const settingsPath = join(workspace, ".katip-settings.json");
	const exitCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--rapor", paperRel, "--bicim", "yok-tez"],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(exitCode, 0);

	const outDocx = join(workspace, "outputs", `${slug}-yok-tez.docx`);
	assert.equal(existsSync(outDocx), true);
	const validation = await validateDocx(outDocx);
	assert.equal(validation.ok, true, validation.errors.join("; "));

	// --tez ve --rapor birlikte verildiğinde temiz hata döndürmeli
	const conflictCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--tez", "--rapor", paperRel],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(conflictCode, 1);
});

test("P0 integration (c): parseKatipWorkspace fallback lookup checks outputs/<slug>-tez.md then papers/<slug>.md", (t) => {
	const wsTez = makeWorkspace("katip-p0-fb-tez-");
	const wsPaper = makeWorkspace("katip-p0-fb-paper-");
	t.after(() => {
		rmSync(wsTez, { recursive: true, force: true });
		rmSync(wsPaper, { recursive: true, force: true });
	});

	mkdirSync(join(wsTez, "outputs"), { recursive: true });
	mkdirSync(join(wsTez, "papers"), { recursive: true });
	writeFileSync(join(wsTez, "outputs", "deneme-tez.md"), "# Tez Başlığı\n\n## Bölüm 1\nTez içeriği.\n", "utf8");
	writeFileSync(join(wsTez, "papers", "deneme.md"), "# Paper Başlığı\n\n## Bölüm 1\nMakale içeriği.\n", "utf8");

	const irTez = parseKatipWorkspace({ workspace: wsTez, slug: "deneme" });
	assert.equal(irTez.title, "Tez Başlığı");
	assert.ok(irTez.paths.final.endsWith("deneme-tez.md"));

	mkdirSync(join(wsPaper, "outputs"), { recursive: true });
	mkdirSync(join(wsPaper, "papers"), { recursive: true });
	writeFileSync(join(wsPaper, "papers", "makale.md"), "# Makale Başlığı\n\n## Giriş\nMakale metni.\n", "utf8");

	const irPaper = parseKatipWorkspace({ workspace: wsPaper, slug: "makale" });
	assert.equal(irPaper.title, "Makale Başlığı");
	assert.ok(irPaper.paths.final.endsWith("makale.md"));
});

test("P0 integration (d): resolveSubcommandPassthroughArgs handles docx, kaynak, finite tez, and leaves freeform tez for Pi", () => {
	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["docx", "uret", "slug", "--bicim", "yok-tez", "--tez", "--cwd", "/tmp/x"]),
		{
			command: "docx",
			subcommand: "uret",
			args: ["slug", "--bicim", "yok-tez", "--tez"],
			cwd: "/tmp/x",
		},
	);

	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["kaynak", "ice-aktar", "refs.bib", "--kutuphane", "lib.json"]),
		{
			command: "kaynak",
			subcommand: "ice-aktar",
			args: ["refs.bib", "--kutuphane", "lib.json"],
			cwd: undefined,
		},
	);

	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["tez", "baslat", "slug", "--baslik", "Tez"]),
		{
			command: "tez",
			subcommand: "baslat",
			args: ["slug", "--baslik", "Tez"],
			cwd: undefined,
		},
	);

	assert.deepEqual(
		resolveSubcommandPassthroughArgs(["--cwd=/tmp/w", "tez", "--help"]),
		{
			command: "tez",
			subcommand: "yardim",
			args: [],
			cwd: "/tmp/w",
		},
	);

	assert.equal(resolveSubcommandPassthroughArgs(["tez", "yapay zeka"]), null);
});
