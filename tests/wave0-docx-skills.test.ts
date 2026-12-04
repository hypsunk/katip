import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import * as docxParser from "../src/docx/parser.js";
import { expandFormatToPlugins } from "../src/docx/settings.js";
import { EXTENDED_RESEARCH_CHANNELS, RESEARCH_CHANNELS } from "../scripts/lib/research/coverage.mjs";

const ROOT = join(import.meta.dirname, "..");

function makeWorkspace(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs"), { recursive: true });
	return dir;
}

test("W0-D: expandFormatToPlugins('both') runs dergipark before yok-tez so PRISMA PNG is ready", () => {
	assert.deepEqual(expandFormatToPlugins("both"), ["dergipark", "yok-tez"]);
	assert.deepEqual(expandFormatToPlugins("dergipark"), ["dergipark"]);
	assert.deepEqual(expandFormatToPlugins("yok-tez"), ["yok-tez"]);
	assert.deepEqual(expandFormatToPlugins("off"), []);
});

test("W0-D: parseKatipWorkspace parses Anahtar Sözcükler / Anahtar Kelimeler / Keywords cleanly", (t) => {
	const workspace = makeWorkspace("katip-w0-keywords-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const mdPath = join(workspace, "outputs", "tez-ornek.md");
	writeFileSync(
		mdPath,
		[
			"# Örnek Tez Derlemesi",
			"",
			"## Özet",
			"Bu çalışma sistematik sentez bulgularını sunar.",
			"",
			"**Anahtar Sözcükler:** yapay zeka, sistematik derleme, PRISMA 2020",
			"",
			"## Abstract",
			"This study synthesizes systematic evidence.",
			"",
			"**Keywords:** artificial intelligence, systematic review",
			"",
			"## Kaynakça",
			"1. Örnek Çalışma — https://example.org/paper",
		].join("\n"),
		"utf8",
	);

	const ir = docxParser.parseKatipWorkspace({ workspace, slug: "tez-ornek" });
	assert.deepEqual(ir.keywordsTr, ["yapay zeka", "sistematik derleme", "PRISMA 2020"]);
	assert.deepEqual(ir.keywordsEn, ["artificial intelligence", "systematic review"]);

	const plainPath = join(workspace, "outputs", "plain-kw.md");
	writeFileSync(
		plainPath,
		[
			"# Düz Anahtar Sözcük Testi",
			"",
			"## Özet",
			"Özet paragrafı.",
			"",
			"Anahtar Sözcükler: klinik karar destek; sağlık bilişimi",
		].join("\n"),
		"utf8",
	);
	const plainIr = docxParser.parseKatipWorkspace({ workspace, slug: "plain-kw" });
	assert.deepEqual(plainIr.keywordsTr, ["klinik karar destek", "sağlık bilişimi"]);
});

test("W0-D: parseKatipWorkspace puts URL into url (not authors/venue) for 'Başlık — URL' bibliography items", (t) => {
	const workspace = makeWorkspace("katip-w0-bib-url-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const mdPath = join(workspace, "outputs", "oneri-ornek.md");
	writeFileSync(
		mdPath,
		[
			"# Araştırma Önerisi",
			"",
			"## Problem Durumu",
			"Klinik doğrulama gereksinimi [1].",
			"",
			"## Kaynaklar",
			"1. Yapay Zeka Destekli Triyaj — https://example.org/paper",
			"2. Klinik Sentez — Yılmaz, A. — https://example.org/clinic",
			"3. Çok Alanlı Kayıt — Kaya, B. — Anadolu Tıp Dergisi — 2025 — doi:10.1000/test.1 — https://doi.org/10.1000/test.1 — bütünlük: clean",
			"4. Sadece DOI Kaydı — doi:10.1000/only-doi",
		].join("\n"),
		"utf8",
	);

	const ir = docxParser.parseKatipWorkspace({ workspace, slug: "oneri-ornek" });
	assert.equal(ir.sources.length, 4);

	assert.equal(ir.sources[0]?.title, "Yapay Zeka Destekli Triyaj");
	assert.equal(ir.sources[0]?.url, "https://example.org/paper");
	assert.deepEqual(ir.sources[0]?.authors, []);
	assert.equal(ir.sources[0]?.venue, null);

	assert.equal(ir.sources[1]?.title, "Klinik Sentez");
	assert.deepEqual(ir.sources[1]?.authors, ["Yılmaz, A."]);
	assert.equal(ir.sources[1]?.url, "https://example.org/clinic");
	assert.equal(ir.sources[1]?.venue, null);

	assert.equal(ir.sources[2]?.title, "Çok Alanlı Kayıt");
	assert.deepEqual(ir.sources[2]?.authors, ["Kaya, B."]);
	assert.equal(ir.sources[2]?.venue, "Anadolu Tıp Dergisi");
	assert.equal(ir.sources[2]?.year, 2025);
	assert.equal(ir.sources[2]?.doi, "10.1000/test.1");
	assert.equal(ir.sources[2]?.url, "https://doi.org/10.1000/test.1");
	assert.equal(ir.sources[2]?.integrity, "clean");

	assert.equal(ir.sources[3]?.title, "Sadece DOI Kaydı");
	assert.deepEqual(ir.sources[3]?.authors, []);
	assert.equal(ir.sources[3]?.doi, "10.1000/only-doi");
});

test("W0-D: dead rewriteMarkdownForPandoc helper is removed from parser exports", () => {
	assert.equal("rewriteMarkdownForPandoc" in docxParser, false);
});

test("W0-D: preview and session-search skills are removed; simplified skills and gunluk.md align with canonical paths", () => {
	assert.equal(existsSync(join(ROOT, "skills", "preview")), false);
	assert.equal(existsSync(join(ROOT, "skills", "session-search")), false);

	const totalAcademicSources = RESEARCH_CHANNELS.length + EXTENDED_RESEARCH_CHANNELS.length;
	const sourceCountPattern = new RegExp(`${totalAcademicSources} akademik kayna[kğ]`, "u");
	const simplifiedSkills = [
		{ name: "alpha-research", pattern: new RegExp(`\\/arastir|${totalAcademicSources} akademik kayna[kğ]`, "u") },
		{ name: "pdf-explore", pattern: /belge_parcala/ },
		{ name: "eli5", pattern: sourceCountPattern },
	];
	for (const { name, pattern } of simplifiedSkills) {
		const raw = readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf8");
		const parsed = parseFrontmatter(raw);
		const fm = parsed.frontmatter as Record<string, unknown>;
		assert.equal(fm.name, name);
		assert.equal(typeof fm.description, "string");
		assert.ok((fm.description as string).trim().length > 10);
		assert.match(raw, pattern);
	}

	const gunlukRaw = readFileSync(join(ROOT, "prompts", "gunluk.md"), "utf8");
	assert.equal(gunlukRaw.includes("\r\n"), false, "prompts/gunluk.md must keep LF line endings");
	assert.match(gunlukRaw, /notes\/session-logs\//);
	assert.doesNotThrow(() => parseFrontmatter(gunlukRaw));
});
