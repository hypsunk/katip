import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	CSL_STYLES,
	assembleThesis,
	checkDocumentConsistency,
	formatBibliography,
	formatCitationCluster,
	formatIntegrityReportTurkish,
	formatReferenceEntry,
	formatSingleReference,
	initThesisWorkspace,
	loadRetractionWatch,
	normalizeCitationStyle,
	readThesisManifest,
	recordToCslItem,
	resolveCitekeysInMarkdown,
	retractionWatchIndexFromCsv,
	thesisWorkspaceDir,
	verifyReferencesIntegrity,
	type ReferenceLibraryEntry,
} from "../scripts/lib/research/index.mjs";

const SAMPLE_LIBRARY: ReferenceLibraryEntry[] = [
	{
		citekey: "yilmaz2024",
		title: "Derin Öğrenme ile Türkçe Klinik Metin Analizi",
		authors: ["Ahmet Yılmaz"],
		year: 2024,
		venue: "Türk Bilişim Dergisi",
		volume: "12",
		issue: "3",
		pages: "45-60",
		doi: "10.1234/tbd.2024.01",
		type: "article-journal",
	},
	{
		citekey: "demir2023",
		title: "Şehir İçi Ulaşımda Öngörücü Modelleme",
		authors: ["Ömer Demir", "Şeyma Çelik", "İbrahim Güneş"],
		year: 2023,
		venue: "Ege Mühendislik Dergisi",
		volume: "15",
		issue: "1",
		pages: "12-29",
		doi: "10.1234/emd.2023.09",
		type: "article-journal",
	},
	{
		citekey: "kaya2022",
		title: "İki Yazarlı Eğitim Değerlendirmesi",
		authors: ["Zeynep Kaya", "Can Arslan"],
		year: 2022,
		venue: "Anadolu Eğitim Dergisi",
		volume: "8",
		issue: "2",
		pages: "101-118",
		type: "article-journal",
	},
];

function createWorkspaceWithLibrary(entries: ReferenceLibraryEntry[] = SAMPLE_LIBRARY): string {
	const root = mkdtempSync(join(tmpdir(), "katip-csl-thesis-"));
	const libDir = join(root, "outputs", ".library");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(
		join(libDir, "references.json"),
		JSON.stringify({ schemaVersion: 1, updatedAt: "2026-11-27T00:00:00Z", entries }, null, 2),
		"utf8",
	);
	return root;
}

describe("index.mjs public dışa aktarımları", () => {
	it("csl-formatter, doi-integrity ve consistency-check dışa aktarımlarını sunar", () => {
		assert.deepEqual([...CSL_STYLES], ["apa", "isnad", "ieee", "numeric", "vancouver"]);
		assert.equal(typeof normalizeCitationStyle, "function");
		assert.equal(typeof recordToCslItem, "function");
		assert.equal(typeof formatCitationCluster, "function");
		assert.equal(typeof formatBibliography, "function");
		assert.equal(typeof formatSingleReference, "function");
		assert.equal(typeof verifyReferencesIntegrity, "function");
		assert.equal(typeof formatIntegrityReportTurkish, "function");
		assert.equal(typeof loadRetractionWatch, "function");
		assert.equal(typeof retractionWatchIndexFromCsv, "function");
		assert.equal(typeof checkDocumentConsistency, "function");
	});
});

describe("reference-library: CSL stil desteği", () => {
	it("formatReferenceEntry numeric/varsayılan uyumluluğu korur ve APA/İSNAD/IEEE üretir", () => {
		const compat = formatReferenceEntry(SAMPLE_LIBRARY[0]!);
		assert.match(compat, /^Ahmet Yılmaz\. \(2024\)\./u);

		const apa = formatReferenceEntry(SAMPLE_LIBRARY[0]!, { style: "apa", locale: "tr-TR" });
		assert.match(apa, /^Yılmaz, A\. \(2024\)\. Derin Öğrenme ile Türkçe Klinik Metin Analizi\./u);

		const isnad = formatReferenceEntry(SAMPLE_LIBRARY[0]!, { style: "isnad", locale: "tr-TR" });
		assert.match(isnad, /^Yılmaz, Ahmet\..*Türk Bilişim Dergisi 12\/3 \(2024\), 45-60/u);

		const ieee = formatReferenceEntry(SAMPLE_LIBRARY[0]!, { style: "ieee", locale: "tr-TR" });
		assert.match(ieee, /^\[1\] A\. Yılmaz, .*c\. 12, sy\. 3, ss\. 45-60, 2024/u);

		const vancouver = formatReferenceEntry(SAMPLE_LIBRARY[0]!, { style: "vancouver", locale: "tr-TR" });
		assert.match(vancouver, /^1\. Yılmaz A\. Derin Öğrenme ile Türkçe Klinik Metin Analizi\..*2024;12\(3\):45-60/u);
	});

	it("resolveCitekeysInMarkdown APA 7 (tr-TR) ile yazar-tarih atıf ve alfabetik numarasız kaynakça üretir", () => {
		const md = [
			"# İnceleme",
			"",
			"İlk bulgu [@yilmaz2024] ve karşılaştırma [@yilmaz2024; @demir2023] sunulmuştur.",
			"Ek olarak [@kaya2022] destekleyici kanıt verir.",
			"Kod içi `[@yilmaz2024]` korunur.",
		].join("\n");

		const res = resolveCitekeysInMarkdown(md, SAMPLE_LIBRARY, { style: "apa", locale: "tr-TR" });
		assert.equal(res.style, "apa");
		assert.equal(res.locale, "tr-TR");
		assert.ok(res.markdown.includes("İlk bulgu (Yılmaz, 2024) ve karşılaştırma (Demir vd., 2023; Yılmaz, 2024) sunulmuştur."));
		assert.ok(res.markdown.includes("Ek olarak (Kaya & Arslan, 2022) destekleyici kanıt verir."));
		assert.ok(res.markdown.includes("Kod içi `[@yilmaz2024]` korunur."));

		const bibLines = res.markdown
			.slice(res.markdown.indexOf("## Kaynakça"))
			.split("\n")
			.slice(2)
			.filter(Boolean);
		assert.equal(bibLines.length, 3);
		// Alfabetik sıra: Demir -> Kaya -> Yılmaz, numarasız satırlar
		assert.match(bibLines[0]!, /^Demir, Ö\., Çelik, Ş\., & Güneş, İ\. \(2023\)\./u);
		assert.match(bibLines[1]!, /^Kaya, Z\., & Arslan, C\. \(2022\)\./u);
		assert.match(bibLines[2]!, /^Yılmaz, A\. \(2024\)\./u);
		assert.doesNotMatch(bibLines[0]!, /^\d+\./u);

		const consistency = checkDocumentConsistency(res.markdown);
		assert.equal(consistency.ok, true);
		assert.equal(consistency.warnings.length, 0);
	});

	it("resolveCitekeysInMarkdown İSNAD 2 (tr-TR) ile iki yazar tireli, 3+ yazar vd. ve tam ad kaynakça üretir", () => {
		const md = "Bulgular [@kaya2022] ve [@demir2023; @yilmaz2024] ile uyumludur.\n";
		const res = resolveCitekeysInMarkdown(md, SAMPLE_LIBRARY, { style: "isnad", locale: "tr-TR" });
		assert.equal(res.style, "isnad");
		assert.ok(res.markdown.includes("(Kaya - Arslan, 2022)"));
		assert.ok(res.markdown.includes("(Demir vd., 2023; Yılmaz, 2024)"));

		const bib = res.markdown.slice(res.markdown.indexOf("## Kaynakça"));
		assert.match(bib, /Demir, Ömer vd\./u);
		assert.match(bib, /Kaya, Zeynep - Arslan, Can\./u);
		assert.match(bib, /Yılmaz, Ahmet\..*12\/3 \(2024\)/u);

		const consistency = checkDocumentConsistency(res.markdown);
		assert.equal(consistency.ok, true);
		assert.equal(consistency.warnings.length, 0);
	});

	it("resolveCitekeysInMarkdown IEEE (tr-TR) ile [1] / [1], [2] ve IEEE kaynakça üretir", () => {
		const md = "Önce [@yilmaz2024], ardından [@yilmaz2024; @demir2023] ve [@kaya2022] ele alınır.\n";
		const res = resolveCitekeysInMarkdown(md, SAMPLE_LIBRARY, { style: "ieee", locale: "tr-TR" });
		assert.equal(res.style, "ieee");
		assert.ok(res.markdown.includes("Önce [1], ardından [1], [2] ve [3] ele alınır."));
		const bib = res.markdown.slice(res.markdown.indexOf("## Kaynakça"));
		assert.match(bib, /^\[1\] A\. Yılmaz,/mu);
		assert.match(bib, /^\[2\] Ö\. Demir, Ş\. Çelik, ve İ\. Güneş,/mu);
		assert.match(bib, /^\[3\] Z\. Kaya ve C\. Arslan,/mu);

		const consistency = checkDocumentConsistency(res.markdown);
		assert.equal(consistency.ok, true);
		assert.equal(consistency.warnings.length, 0);
	});

	it("resolveCitekeysInMarkdown numeric varsayılanında geriye uyumlu [1, 2] ve numaralı liste üretir", () => {
		const md = "Deneme [@yilmaz2024; @demir2023].\n";
		const res = resolveCitekeysInMarkdown(md, SAMPLE_LIBRARY);
		assert.equal(res.style, "numeric");
		assert.equal(res.locale, "tr-TR");
		assert.ok(res.markdown.includes("Deneme [1, 2]."));
		assert.match(res.markdown, /## Kaynakça\n\n1\. Ahmet Yılmaz\./u);
	});
});

describe("thesis-assembler: CSL stilleri + manifest + tutarlılık entegrasyonu", () => {
	it("initThesisWorkspace citationStyle/locale/profile alanlarını manifestte saklar ve APA 7 tez birleştirir", () => {
		const workspace = createWorkspaceWithLibrary();
		try {
			const init = initThesisWorkspace({
				workspace,
				slug: "apa-tez",
				title: "APA 7 Klinik Çalışma",
				citationStyle: "apa",
				locale: "tr-TR",
				profile: "odtu",
			});
			const manifest = readThesisManifest(workspace, init.slug);
			assert.equal(manifest.citationStyle, "apa");
			assert.equal(manifest.locale, "tr-TR");
			assert.equal(manifest.profile, "odtu");

			const dir = thesisWorkspaceDir(workspace, init.slug);
			writeFileSync(
				join(dir, "bolum-01-giris.md"),
				"# 1. Giriş\n\nKlinik literatür [@yilmaz2024] ve çok yazarlı inceleme [@demir2023] öne çıkar.\n",
				"utf8",
			);
			writeFileSync(
				join(dir, "bolum-02-literatur.md"),
				"# 2. Literatür Taraması\n\nKarşılaştırmalı bulgular [@yilmaz2024; @kaya2022] ile desteklenir.\n",
				"utf8",
			);

			const res = assembleThesis({ workspace, slug: init.slug });
			assert.equal(res.citationStyle, "apa");
			assert.equal(res.locale, "tr-TR");
			assert.equal(res.dedupedSources, 3);
			assert.equal(res.consistency.ok, true);
			assert.equal(res.consistency.warnings.length, 0);

			const md = readFileSync(join(workspace, res.outputPath), "utf8");
			assert.ok(md.includes("(Yılmaz, 2024)"));
			assert.ok(md.includes("(Demir vd., 2023)"));
			assert.ok(md.includes("(Kaya & Arslan, 2022; Yılmaz, 2024)"));

			const bib = md.slice(md.indexOf("## Kaynakça"));
			const bibLines = bib.split("\n").slice(2).filter(Boolean);
			assert.equal(bibLines.length, 3);
			assert.match(bibLines[0]!, /^Demir, Ö\./u);
			assert.match(bibLines[1]!, /^Kaya, Z\./u);
			assert.match(bibLines[2]!, /^Yılmaz, A\./u);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("assembleThesis İSNAD ve IEEE kiplerinde override destekler ve çözülemeyen anahtarı consistency ile bildirir", () => {
		const workspace = createWorkspaceWithLibrary();
		try {
			const init = initThesisWorkspace({ workspace, slug: "stil-tez", title: "Çok Stilli Tez" });
			const dir = thesisWorkspaceDir(workspace, init.slug);
			writeFileSync(
				join(dir, "bolum-01-giris.md"),
				"# 1. Giriş\n\nİki yazarlı çalışma [@kaya2022] ve üç yazarlı [@demir2023] kaynakları incelendi.\n",
				"utf8",
			);
			writeFileSync(
				join(dir, "bolum-02-literatur.md"),
				"# 2. Literatür\n\nTek yazarlı [@yilmaz2024] ve eksik [@hayali2029] anahtarı ile Tablo 2 değerlendirildi.\n",
				"utf8",
			);

			const isnadRes = assembleThesis({ workspace, slug: init.slug, citationStyle: "isnad", locale: "tr-TR" });
			assert.equal(isnadRes.citationStyle, "isnad");
			assert.deepEqual(isnadRes.unresolvedCitekeys, ["hayali2029"]);
			assert.equal(isnadRes.consistency.ok, false);
			assert.ok(isnadRes.consistency.errors.some((e) => e.code === "E_CONSISTENCY_UNRESOLVED_CITEKEY"));
			assert.ok(isnadRes.consistency.warnings.some((w) => w.code === "W_CONSISTENCY_BROKEN_TABLE_REF"));

			const isnadMd = readFileSync(join(workspace, isnadRes.outputPath), "utf8");
			assert.ok(isnadMd.includes("(Kaya - Arslan, 2022)"));
			assert.ok(isnadMd.includes("(Demir vd., 2023)"));
			assert.ok(isnadMd.includes("Yılmaz, Ahmet."));

			const ieeeRes = assembleThesis({ workspace, slug: init.slug, citationStyle: "ieee", locale: "tr-TR" });
			assert.equal(ieeeRes.citationStyle, "ieee");
			const ieeeMd = readFileSync(join(workspace, ieeeRes.outputPath), "utf8");
			assert.ok(ieeeMd.includes("İki yazarlı çalışma [1] ve üç yazarlı [2]"));
			assert.ok(ieeeMd.includes("Tek yazarlı [3]"));
			assert.match(ieeeMd, /^\[1\] Z\. Kaya ve C\. Arslan,/mu);
			assert.match(ieeeMd, /^\[2\] Ö\. Demir, Ş\. Çelik, ve İ\. Güneş,/mu);
			assert.match(ieeeMd, /^\[3\] A\. Yılmaz,/mu);

			const numericRes = assembleThesis({ workspace, slug: init.slug });
			assert.equal(numericRes.citationStyle, "numeric");
			const numMd = readFileSync(join(workspace, numericRes.outputPath), "utf8");
			assert.match(numMd, /## Kaynakça\n\n1\. Zeynep Kaya, & Can Arslan\./u);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
