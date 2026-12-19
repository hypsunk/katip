import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { loadZip, TestZip } from "./helpers/zip-test.js";

import {
	createBlindReviewIr,
	formatPreflightReportTurkish,
	runDergiparkPreflight,
	stripDocxCoreMetadata,
	validateOrcid,
} from "../src/docx/preflight.js";
import type { DocxIr } from "../src/docx/types.js";

function createSampleIr(overrides: Partial<DocxIr> = {}): DocxIr {
	const base: DocxIr = {
		slug: "yapay-zeka-derleme",
		title: "Sağlık Bilimlerinde Yapay Zekâ Destekli Literatür Taraması",
		metadata: {
			profil: "dergipark",
			isAkisi: "literatur",
			yazar: "Dr. Ayşe Yılmaz",
			danisman: "Prof. Dr. Mehmet Kaya",
			kurum: "Ankara Üniversitesi",
			orcid: "0000-0002-1825-0097",
			eposta: "ayse.yilmaz@ankara.edu.tr",
			etikBeyani: "Ankara Üniversitesi Etik Kurulu 2026/42 sayılı kararı ile onaylanmıştır.",
			cikarCatismasi: "Yazarlar çıkar çatışması olmadığını beyan eder.",
			telifFormu: "DergiPark Telif Hakkı Devir Formu tüm yazarlarca imzalanmıştır.",
			yazarKatkisi: "AY: Tasarım ve analiz (%60); MK: Danışmanlık (%40).",
		},
		abstractTr: "Bu çalışma mevcut klinik verilerin sistematik sentezini sunmaktadır.",
		keywordsTr: ["Yapay Zekâ", "Sistematik Derleme"],
		abstractEn: "This study presents a systematic synthesis of current clinical evidence.",
		keywordsEn: ["Artificial Intelligence", "Systematic Review"],
		sections: [
			{
				level: 1,
				title: "Giriş",
				blocks: [
					{
						type: "paragraph",
						text: "Sistematik derlemeler kanıta dayalı tıp uygulamalarının temelini oluşturur.",
					},
				],
			},
			{
				level: 1,
				title: "Yöntem",
				blocks: [
					{
						type: "paragraph",
						text: "PRISMA 2020 kılavuzuna uygun olarak çok kanallı tarama yürütülmüştür.",
					},
				],
			},
		],
		figures: [],
		tables: [],
		prisma: null,
		sources: [],
		cslJson: [],
		markdownRaw: "# Başlık\n",
		provenanceRaw: null,
		verificationRaw: null,
		paths: {
			final: "outputs/yapay-zeka-derleme.md",
			provenance: "outputs/yapay-zeka-derleme.provenance.md",
			verification: "outputs/yapay-zeka-derleme-verification.md",
			inventory: "outputs/yapay-zeka-derleme-inventory.json",
		},
	};
	return {
		...base,
		...overrides,
		metadata: { ...base.metadata, ...(overrides.metadata ?? {}) },
	};
}

async function createTempDocxWithMetadata(dir: string): Promise<string> {
	const zip = new TestZip();
	zip.file(
		"[Content_Types].xml",
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
	);
	zip.file(
		"docProps/core.xml",
		[
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
			'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">',
			"  <dc:title>Kör Hakemlik Test Makalesi</dc:title>",
			"  <dc:creator>Dr. Ayşe Yılmaz</dc:creator>",
			"  <cp:lastModifiedBy>Ayşe Yılmaz</cp:lastModifiedBy>",
			"  <dc:description>Ankara Üniversitesi iç taslağı</dc:description>",
			"  <cp:keywords>gizli, yazar-notu</cp:keywords>",
			"</cp:coreProperties>",
		].join("\n"),
	);
	zip.file(
		"docProps/app.xml",
		[
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
			'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">',
			"  <Application>Microsoft Office Word</Application>",
			"  <Company>Ankara Üniversitesi</Company>",
			"  <Manager>Prof. Dr. Mehmet Kaya</Manager>",
			"</Properties>",
		].join("\n"),
	);

	const docxPath = join(dir, "sample-dergipark.docx");
	const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
	writeFileSync(docxPath, buf);
	return docxPath;
}

test("validateOrcid: accepts valid bare, URL, and X check-digit ORCIDs", () => {
	const r1 = validateOrcid("0000-0002-1825-0097");
	assert.equal(r1.valid, true);
	assert.equal(r1.normalized, "0000-0002-1825-0097");

	const r2 = validateOrcid("https://orcid.org/0000-0001-5109-3700");
	assert.equal(r2.valid, true);
	assert.equal(r2.normalized, "0000-0001-5109-3700");

	const r3 = validateOrcid("0000-0002-1694-233X");
	assert.equal(r3.valid, true);
	assert.equal(r3.normalized, "0000-0002-1694-233X");

	const r4 = validateOrcid("https://orcid.org/0000-0002-1694-233x/");
	assert.equal(r4.valid, true);
	assert.equal(r4.normalized, "0000-0002-1694-233X");
});

test("validateOrcid: rejects invalid check digits, malformed strings, and empty input", () => {
	const badCheck = validateOrcid("0000-0002-1825-0098");
	assert.equal(badCheck.valid, false);
	assert.equal(badCheck.normalized, null);
	assert.match(badCheck.reason ?? "", /ISO 7064/u);

	const badCheckX = validateOrcid("0000-0002-1694-2339");
	assert.equal(badCheckX.valid, false);

	const badFormat = validateOrcid("0000-0002-1825");
	assert.equal(badFormat.valid, false);
	assert.match(badFormat.reason ?? "", /biçimi geçersiz/u);

	const empty = validateOrcid("   ");
	assert.equal(empty.valid, false);
});

test("runDergiparkPreflight: passes completely when all statements, ORCID, and text are clean", () => {
	const ir = createSampleIr({
		metadata: {
			orcid: "0000-0002-1825-0097, https://orcid.org/0000-0001-5109-3700",
			etikBeyani: "İlgili üniversitenin etik kurulu 2026/42 sayılı kararı ile onaylanmıştır.",
		},
	});
	const report = runDergiparkPreflight(ir, { blindReview: true });

	assert.equal(report.ok, true);
	assert.equal(report.readyForBlindReview, true);
	assert.equal(report.errors.length, 0);
	assert.equal(report.warnings.length, 0);
	assert.equal(report.checks.length, 6);
	assert.ok(report.checks.every((c) => c.status === "pass"));

	const formatted = formatPreflightReportTurkish(report);
	assert.match(formatted, /UYGUN/u);
	assert.match(formatted, /\[GEÇTİ\] ORCID Doğrulama/u);
});

test("runDergiparkPreflight: flags missing statements as warn and TODO/invalid ORCID as fail", () => {
	const ir = createSampleIr({
		metadata: {
			orcid: "0000-0002-1825-0099",
			etikBeyani: "TODO: etik kurul numarası eklenecek",
			cikarCatismasi: undefined,
			telifFormu: undefined,
			yazarKatkisi: "[YAZAR TARAFINDAN DOLDURULMALIDIR — Yazar katkı oranları belirtilmedi]",
		},
	});
	const report = runDergiparkPreflight(ir);

	assert.equal(report.ok, false);
	const byId = new Map(report.checks.map((c) => [c.id, c]));
	assert.equal(byId.get("orcid")?.status, "fail");
	assert.equal(byId.get("ethics")?.status, "fail");
	assert.equal(byId.get("conflict")?.status, "warn");
	assert.equal(byId.get("copyright")?.status, "warn");
	assert.equal(byId.get("author_contributions")?.status, "warn");
	assert.equal(report.errors.length, 2);
	assert.equal(report.warnings.length, 3);

	const placeholderEthicsIr = createSampleIr({
		metadata: {
			orcid: undefined,
			etikBeyani: "[etik kurul numarası belirtilmelidir]",
		},
	});
	const warnReport = runDergiparkPreflight(placeholderEthicsIr);
	assert.equal(warnReport.ok, true);
	assert.equal(warnReport.checks.find((c) => c.id === "orcid")?.status, "warn");
	assert.equal(warnReport.checks.find((c) => c.id === "ethics")?.status, "warn");
});

test("runDergiparkPreflight & createBlindReviewIr: detects leakages by section and redacts without mutating original", () => {
	const ir = createSampleIr({
		abstractTr: "Bu çalışma Ankara Üniversitesi bünyesinde Dr. Ayşe Yılmaz tarafından yürütülmüştür.",
		sections: [
			{
				level: 1,
				title: "Yöntem",
				blocks: [
					{
						type: "paragraph",
						text: "Veriler kliniğimizde toplanmış olup iletişim için ayse.yilmaz@ankara.edu.tr ve 0000-0002-1825-0097 kullanılabilir.",
					},
					{
						type: "list",
						ordered: false,
						items: ["Danışman: Prof. Dr. Mehmet Kaya", "Önceki çalışmamızda bildirilen protokol izlendi."],
					},
					{
						type: "figure",
						number: 1,
						caption: "Ankara Üniversitesi örneklem dağılımı",
						imagePath: "fig1.png",
						altText: "Dr. Ayşe Yılmaz verisi",
						bookmarkId: "katip_sekil_1",
					},
				],
			},
		],
	});
	const snapshotBefore = JSON.stringify(ir);

	const warnMode = runDergiparkPreflight(ir, { blindReview: false });
	assert.equal(warnMode.ok, true);
	assert.equal(warnMode.readyForBlindReview, false);
	assert.equal(warnMode.checks.find((c) => c.id === "blind_review_leakage")?.status, "warn");

	const strictMode = runDergiparkPreflight(ir, { blindReview: true });
	assert.equal(strictMode.ok, false);
	assert.equal(strictMode.readyForBlindReview, false);
	const leakCheck = strictMode.checks.find((c) => c.id === "blind_review_leakage");
	assert.equal(leakCheck?.status, "fail");
	assert.match(leakCheck?.message ?? "", /Öz/u);
	assert.match(leakCheck?.message ?? "", /Bölüm: Yöntem/u);
	assert.ok((leakCheck?.details?.length ?? 0) >= 6);

	const formatted = formatPreflightReportTurkish(strictMode);
	assert.match(formatted, /ENGEL VAR/u);
	assert.match(formatted, /\[HATA\] Kör Hakemlik Sızıntı Denetimi/u);

	const { ir: blindIr, redactionCount, redactedFields } = createBlindReviewIr(ir);
	assert.equal(JSON.stringify(ir), snapshotBefore, "Orijinal IR mutasyona uğramamalı");
	assert.ok(redactionCount >= 10, `Beklenen redaksiyon sayısı >= 10, gelen: ${redactionCount}`);
	assert.ok(redactedFields.includes("metadata.yazar"));
	assert.ok(redactedFields.includes("metadata.kurum"));
	assert.ok(redactedFields.includes("metadata.orcid"));
	assert.ok(redactedFields.includes("metadata.eposta"));
	assert.equal(blindIr.metadata.yazar, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.kurum, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.danisman, undefined);
	assert.equal(blindIr.metadata.orcid, undefined);
	assert.equal(blindIr.metadata.eposta, undefined);
	assert.ok(!blindIr.abstractTr?.includes("Ayşe Yılmaz"));
	assert.ok(!blindIr.abstractTr?.includes("Ankara Üniversitesi"));
	assert.ok(blindIr.abstractTr?.includes("[GİZLENDİ]"));

	const yontemBlocks = blindIr.sections[0].blocks;
	assert.equal(yontemBlocks[0].type, "paragraph");
	assert.ok(!yontemBlocks[0].text.includes("ayse.yilmaz@ankara.edu.tr"));
	assert.ok(!yontemBlocks[0].text.includes("0000-0002-1825-0097"));
	assert.equal(yontemBlocks[1].type, "list");
	assert.ok(!yontemBlocks[1].items[0].includes("Mehmet Kaya"));
	assert.equal(yontemBlocks[2].type, "figure");
	assert.ok(!yontemBlocks[2].caption.includes("Ankara Üniversitesi"));
	assert.ok(!yontemBlocks[2].altText?.includes("Ayşe Yılmaz"));
});

test("stripDocxCoreMetadata: strips core.xml and app.xml identity tags atomically and preserves valid XML", async (t) => {
	const workDir = mkdtempSync(join(tmpdir(), "katip-dergipark-preflight-"));
	t.after(() => rmSync(workDir, { recursive: true, force: true }));

	const docxPath = await createTempDocxWithMetadata(workDir);
	const result = await stripDocxCoreMetadata(docxPath);

	assert.deepEqual(
		result.stripped.sort(),
		["Company", "Manager", "cp:keywords", "cp:lastModifiedBy", "dc:creator", "dc:description"].sort(),
	);

	const zip = loadZip(readFileSync(docxPath));
	const coreXml = await zip.file("docProps/core.xml")!.async("string");
	const appXml = await zip.file("docProps/app.xml")!.async("string");

	assert.equal(XMLValidator.validate(coreXml), true);
	assert.equal(XMLValidator.validate(appXml), true);

	assert.ok(!coreXml.includes("Ayşe Yılmaz"));
	assert.ok(!coreXml.includes("Ankara Üniversitesi"));
	assert.ok(!coreXml.includes("gizli"));
	assert.ok(coreXml.includes("Kör Hakemlik Test Makalesi"), "dc:title korunmalıdır");

	assert.ok(!appXml.includes("Ankara Üniversitesi"));
	assert.ok(!appXml.includes("Mehmet Kaya"));
	assert.ok(appXml.includes("Microsoft Office Word"), "Application etiketi korunmalıdır");

	const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: false });
	const coreParsed = parser.parse(coreXml) as Record<string, Record<string, unknown>>;
	const appParsed = parser.parse(appXml) as Record<string, Record<string, unknown>>;
	assert.equal(coreParsed["cp:coreProperties"]["dc:creator"], "");
	assert.equal(coreParsed["cp:coreProperties"]["cp:lastModifiedBy"], "");
	assert.equal(appParsed["Properties"]["Company"], "");
	assert.equal(appParsed["Properties"]["Manager"], "");

	// Idempotent second run strips nothing
	const secondRun = await stripDocxCoreMetadata(docxPath);
	assert.deepEqual(secondRun.stripped, []);
});
