import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { XMLValidator } from "fast-xml-parser";
import JSZip from "jszip";

import {
	assignFigureAndTableNumbers,
	parseCaptionLine,
	parseFigureLine,
} from "../src/docx/figures.js";
import { postProcessDocx, validateDocx } from "../src/docx/ooxml.js";
import {
	buildCrossReferenceRuns,
	createBookmarkedCaptionParagraph,
	createRefFieldRuns,
	createSeqFieldRuns,
	tokenizeCrossReferences,
} from "../src/docx/ooxml-fields.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { checkDergiparkRuntime } from "../src/docx/plugins/dergipark/index.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import type { DocxPluginId, DocxSection } from "../src/docx/types.js";

function makeTempDir(prefix = "katip-docx-ir-crossref-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("araştırma DOCX çıktısı teknik tabloları atlar, kanıt ve kaynakçayı taşır", async (t) => {
	const workspace = makeTempDir();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, "outputs"));
	const body = [
		"", "## Yöntem", "", "Bilimsel bulgu için Tablo 1 ve kaynak [1] incelendi.", "",
		"## Kapsam Tablosu", "", "| Kaynak | Durum | Kayıt |", "| --- | --- | --- |", "| TEKNIKKAPSAM | ok | 1 |", "",
		"## Kimlik ve Erişim Günlüğü", "", "| Aşama | Kaynak | Sorgu / DOI | Durum | Dönen | Kullanılan | Gerekçe |",
		"| --- | --- | --- | --- | --- | --- | --- |", "| keşif | OpenAlex | TEKNIKSORGU | ok | 1 | 1 | örnek |", "",
		"## Bulgular", "", "**Tablo 1:** Bilimsel bulgu", "| Çalışma | Sonuç |", "| --- | --- |", "| Örnek | BILIMSELBULGU |", "",
		"## PRISMA 2020 Akışı", "", "| Aşama | Sayı |", "| --- | --- |", "| Tanımlanan kayıt | 2 |", "| Dahil edilen çalışma | 1 |", "",
		"## Kaynakça", "", "1. Yılmaz, A. (2025). Benzersiz kaynak başlığı. https://example.com/yayin", "",
	].join("\n");
	const appRoot = resolve(import.meta.dirname, "..");
	const formats: DocxPluginId[] = ["kaeu", "yok-tez"];
	if (checkDergiparkRuntime(appRoot).ok) formats.push("dergipark");
	for (const [slug, header] of [["literatur", "- İş akışı: literatur (sistemli)\n"], ["derinarastir", ""]] as const) {
		const reportPath = join(workspace, "outputs", `${slug}.md`);
		const markdown = `# Araştırma\n\n${header}${body}`;
		writeFileSync(reportPath, markdown);
		if (!header) writeFileSync(join(workspace, "outputs", `${slug}.provenance.md`), "# Köken\n\n## Motor kaydı\n\n- İş akışı: derinarastir\n");
		const ir = parseKatipWorkspace({ workspace, slug, reportPath });
		assert.ok(ir.prisma);
		assert.equal(ir.tables[0].caption, "Bilimsel bulgu");
		assert.ok(ir.tables.every(({ sectionTitle }) => !["Kapsam Tablosu", "Kimlik ve Erişim Günlüğü"].includes(sectionTitle)));
		const result = await exportLiteraturDocx({ workspace, slug, ...(header ? {} : { reportPath }), formats, appRoot });
		assert.equal(result.ok, true, JSON.stringify(result.errors));
		assert.equal(result.results.length, formats.length);
		for (const output of result.results) {
			const zip = await JSZip.loadAsync(readFileSync(output.outputPath));
			const xml = await zip.file("word/document.xml")!.async("string");
			assert.doesNotMatch(xml, /TEKNIKKAPSAM|TEKNIKSORGU|Kapsam Tablosu|Kimlik ve Erişim Günlüğü/u);
			assert.match(xml, /BILIMSELBULGU/u);
			assert.match(xml, /Benzersiz kaynak başlığı/u);
			assert.ok(/REF katip_tablo_\d+(?:_\d+)?/u.test(xml), `${output.pluginId}: bilimsel çapraz referans eksik`);
		}
		assert.equal(readFileSync(reportPath, "utf8"), markdown);
	}
	const manualPath = join(workspace, "bagimsiz.md");
	writeFileSync(manualPath, `# Bağımsız Rapor\n${body}`);
	const manual = parseKatipWorkspace({ workspace, slug: "derinarastir", reportPath: manualPath });
	assert.ok(manual.tables.some(({ sectionTitle }) => sectionTitle === "Kimlik ve Erişim Günlüğü"));
});

test("parseFigureLine ve parseCaptionLine Markdown görsel ve başlık biçimlerini ayrıştırır", () => {
	const basic = parseFigureLine("![Model Mimarisi](figures/arch.png)");
	assert.deepEqual(basic, {
		imagePath: "figures/arch.png",
		altText: "Model Mimarisi",
		caption: "Model Mimarisi",
	});

	const withPrefix = parseFigureLine('![Şekil 2: Eğitim Kaybı](<figures/loss curve.png> "Kayıp Grafiği")');
	assert.deepEqual(withPrefix, {
		imagePath: "figures/loss curve.png",
		altText: "Şekil 2: Eğitim Kaybı",
		caption: "Eğitim Kaybı",
		explicitNumber: 2,
	});

	assert.equal(parseFigureLine("Normal paragraf metni"), null);
	assert.deepEqual(parseCaptionLine("*Şekil 1. Önerilen mimari diyagramı*", "figure"), {
		kind: "figure",
		explicitNumber: 1,
		caption: "Önerilen mimari diyagramı",
	});
	assert.deepEqual(parseCaptionLine("**Tablo 3:** Karşılaştırmalı doğruluk sonuçları", "table"), {
		kind: "table",
		explicitNumber: 3,
		caption: "Karşılaştırmalı doğruluk sonuçları",
	});
	// Normal cümle başlık olarak yanlış eşleşmemeli
	assert.equal(parseCaptionLine("Tablo 1 bu çalışmanın ana özetini sunar.", "table"), null);
});

test("parseKatipWorkspace görsel/tablo numaralandırmasını ve ORCID/telifFormu/eposta meta verilerini birleştirir", () => {
	const workspace = makeTempDir();
	try {
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		const mdPath = join(workspace, "outputs", "crossref-test.md");
		writeFileSync(
			mdPath,
			[
				"# Klinik Yapay Zekâ Sentezi",
				"- **Yazar:** Dr. Ayşe Yılmaz",
				"- **Kurum:** Ankara Üniversitesi",
				"- **ORCID:** 0000-0002-1825-0097",
				"- **E-posta:** ayse.yilmaz@ankara.edu.tr",
				"- **Telif Hakkı:** DergiPark telif devir formu imzalanmıştır.",
				"",
				"## Özet",
				"Bu çalışma klinik karar destek modellerini değerlendirir. Bkz. Tablo 1 ve Şekil 1.",
				"",
				"**Anahtar Kelimeler:** Yapay Zekâ, Sistematik Derleme",
				"",
				"## Yöntem",
				"Aşağıdaki mimari akışı özetlemektedir.",
				"![Ön İşleme Hattı](figures/pipeline.png)",
				"*Şekil 1. Veri ön işleme ve doğrulama hattı*",
				"",
				"**Tablo 1:** Dahil Edilen Çalışmaların Özellikleri",
				"| Çalışma | Yıl | Örneklem |",
				"| --- | --- | --- |",
				"| Yılmaz | 2025 | 120 |",
				"",
				"## PRISMA 2020 Akışı",
				"| Aşama | Sayı |",
				"| --- | --- |",
				"| Tanımlanan kayıt | 240 |",
				"| Tarama (screened) | 180 |",
				"| Dahil edilen çalışma | 12 |",
				"",
				"## Bulgular",
				"Şekil 9: Sonuçların dağılımı",
				"![Sonuç Grafiği](figures/results.png)",
				"",
				"Tablo 1 ve Şekil 2 birlikte incelendiğinde belirgin iyileşme görülür.",
				"",
				"## Kaynakça",
				"1. Yılmaz, A. (2025). Klinik Yapay Zekâ. Anadolu Tıp Dergisi.",
			].join("\n"),
			"utf8",
		);

		const ir = parseKatipWorkspace({ workspace, slug: "crossref-test" });

		// Metadata kontrolleri
		assert.equal(ir.metadata.orcid, "0000-0002-1825-0097");
		assert.equal(ir.metadata.eposta, "ayse.yilmaz@ankara.edu.tr");
		assert.equal(ir.metadata.telifFormu, "DergiPark telif devir formu imzalanmıştır.");

		// Tablolar tekil TS numaralandırma
		assert.equal(ir.tables.length, 2);
		assert.deepEqual(ir.tables[0], {
			number: 1,
			caption: "Dahil Edilen Çalışmaların Özellikleri",
			sectionTitle: "Yöntem",
			wide: false,
			bookmarkId: "katip_tablo_1",
		});
		assert.equal(ir.tables[1].number, 2);
		assert.equal(ir.tables[1].bookmarkId, "katip_tablo_2");
		assert.equal(ir.tables[1].sectionTitle, "PRISMA 2020 Akışı");

		// Şekiller: 1) Yöntem görseli, 2) PRISMA akış şeması, 3) Bulgular görseli (sıra 9 değil 3!)
		assert.equal(ir.figures.length, 3);
		assert.deepEqual(ir.figures[0], {
			number: 1,
			caption: "Veri ön işleme ve doğrulama hattı",
			imagePath: "figures/pipeline.png",
			sectionTitle: "Yöntem",
			bookmarkId: "katip_sekil_1",
		});
		assert.equal(ir.figures[1].number, 2);
		assert.equal(ir.figures[1].bookmarkId, "katip_sekil_2");
		assert.match(ir.figures[1].caption, /PRISMA 2020/u);
		assert.deepEqual(ir.figures[2], {
			number: 3,
			caption: "Sonuçların dağılımı",
			imagePath: "figures/results.png",
			sectionTitle: "Bulgular",
			bookmarkId: "katip_sekil_3",
		});

		// Blokların kendisi de bookmarkId ve number ile zenginleştirilmiş olmalı
		const yontem = ir.sections.find((s) => s.title === "Yöntem");
		assert.ok(yontem);
		const figBlock = yontem.blocks.find((b) => b.type === "figure");
		assert.ok(figBlock && figBlock.type === "figure");
		assert.equal(figBlock.number, 1);
		assert.equal(figBlock.bookmarkId, "katip_sekil_1");
		const tblBlock = yontem.blocks.find((b) => b.type === "table");
		assert.ok(tblBlock && tblBlock.type === "table");
		assert.equal(tblBlock.number, 1);
		assert.equal(tblBlock.bookmarkId, "katip_tablo_1");
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("assignFigureAndTableNumbers mevcut PRISMA görseli varken çift PRISMA şekli üretmez", () => {
	const sections: DocxSection[] = [
		{
			level: 2,
			title: "PRISMA",
			blocks: [
				{
					type: "figure",
					number: 0,
					caption: "PRISMA Akış Diyagramı",
					imagePath: "outputs/prisma.png",
					bookmarkId: "",
				},
			],
		},
	];
	const { figures, tables } = assignFigureAndTableNumbers(sections, true);
	assert.equal(tables.length, 0);
	assert.equal(figures.length, 1);
	assert.equal(figures[0].bookmarkId, "katip_sekil_1");
});

test("tokenizeCrossReferences tanımlı Tablo/Şekil hedeflerini eşler, olmayanlara ve kod bloklarına dokunmaz", () => {
	const targets = {
		tables: [{ number: 1, bookmarkId: "katip_tablo_1" }],
		figures: [
			{ number: 1, bookmarkId: "katip_sekil_1" },
			{ number: 2, bookmarkId: "katip_sekil_2" },
		],
	};

	const tokens = tokenizeCrossReferences(
		"Bulgular Tablo 1'de ve Şekil 2'de sunulmuş, ancak Tablo 9 ve Şekil 5 mevcut değildir; `Tablo 1` kodu korunmalıdır.",
		targets,
	);

	const refs = tokens.filter((t) => t.type === "ref");
	assert.deepEqual(refs, [
		{ type: "ref", kind: "Tablo", number: 1, bookmarkId: "katip_tablo_1", text: "Tablo 1" },
		{ type: "ref", kind: "Şekil", number: 2, bookmarkId: "katip_sekil_2", text: "Şekil 2" },
	]);

	// Tam metin yeniden birleştirildiğinde kayıp veya bozulma olmamalı
	const reconstructed = tokens.map((t) => t.text).join("");
	assert.equal(
		reconstructed,
		"Bulgular Tablo 1'de ve Şekil 2'de sunulmuş, ancak Tablo 9 ve Şekil 5 mevcut değildir; `Tablo 1` kodu korunmalıdır.",
	);

	// Hedefler boşken tek bir text token dönmeli
	assert.deepEqual(tokenizeCrossReferences("Tablo 1 incelendi.", {}), [
		{ type: "text", text: "Tablo 1 incelendi." },
	]);
});

test("Packer.toBuffer + validateDocx gerçek DOCX içinde SEQ, REF ve bookmarkStart/bookmarkEnd doğrular", async () => {
	const tmpDir = makeTempDir("katip-ooxml-fields-");
	const docxPath = join(tmpDir, "crossref-fields.docx");
	try {
		const targets = {
			tables: [{ number: 1, bookmarkId: "katip_tablo_1" }],
			figures: [
				{ number: 1, bookmarkId: "katip_sekil_1" },
				{ number: 2, bookmarkId: "katip_sekil_2" },
			],
		};

		const doc = new Document({
			sections: [
				{
					children: [
						new Paragraph({
							heading: HeadingLevel.HEADING_1,
							children: [new TextRun({ text: "Bulgular ve Görseller", bold: true })],
						}),
						createBookmarkedCaptionParagraph({
							kind: "Tablo",
							number: 1,
							caption: "Çalışma Özellikleri Özeti",
							bookmarkId: "katip_tablo_1",
						}),
						createBookmarkedCaptionParagraph({
							kind: "Şekil",
							number: 1,
							caption: "PRISMA 2020 Akış Şeması",
							bookmarkId: "katip_sekil_1",
						}),
						createBookmarkedCaptionParagraph({
							kind: "Şekil",
							number: 2,
							caption: "Alt Grup Performans Karşılaştırması",
							bookmarkId: "katip_sekil_2",
						}),
						new Paragraph({
							children: buildCrossReferenceRuns(
								"Özet veriler Tablo 1 içinde, tarama akışı Şekil 1 üzerinde ve karşılaştırma Şekil 2 altında verilmiştir (Tablo 99 yok).",
								targets,
								{ font: "Times New Roman", size: 24 },
							),
						}),
						new Paragraph({
							children: [
								new TextRun({ text: "Doğrudan alan testi: " }),
								...createSeqFieldRuns("Ek", 1, { bold: true }),
								new TextRun({ text: " / " }),
								...createRefFieldRuns("katip_tablo_1", "Tablo 1", { italics: true }),
							],
						}),
					],
				},
			],
		});

		const buffer = await Packer.toBuffer(doc);
		writeFileSync(docxPath, buffer);
		await postProcessDocx(docxPath, { updateFields: true, lang: "tr-TR" });

		const validation = await validateDocx(docxPath);
		assert.equal(validation.ok, true, `DOCX doğrulama hataları: ${validation.errors.join("; ")}`);
		assert.equal(validation.hasUpdateFields, true);
		assert.equal(validation.turkishCharsPresent, true);
		assert.equal(validation.seqFieldCount, 4); // Tablo 1, Şekil 1, Şekil 2, Ek 1
		assert.equal(validation.refFieldCount, 4); // Tablo 1, Şekil 1, Şekil 2 + doğrudan REF
		assert.equal(validation.bookmarkCount, 3); // katip_tablo_1, katip_sekil_1, katip_sekil_2

		// Ham word/document.xml içeriğini doğrudan doğrula
		const zip = await JSZip.loadAsync(readFileSync(docxPath));
		const docXml = await zip.file("word/document.xml")?.async("string");
		assert.ok(docXml);
		assert.equal(XMLValidator.validate(docXml), true);
		assert.match(docXml, /<w:bookmarkStart[^>]*w:name="katip_tablo_1"/u);
		assert.match(docXml, /<w:bookmarkStart[^>]*w:name="katip_sekil_1"/u);
		assert.match(docXml, /<w:bookmarkStart[^>]*w:name="katip_sekil_2"/u);
		assert.match(docXml, /<w:bookmarkEnd\b/u);
		assert.match(docXml, /SEQ Tablo \\\* ARABIC/u);
		assert.match(docXml, /SEQ Şekil \\\* ARABIC/u);
		assert.match(docXml, /REF katip_tablo_1 \\h/u);
		assert.match(docXml, /REF katip_sekil_1 \\h/u);
		assert.match(docXml, /REF katip_sekil_2 \\h/u);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
