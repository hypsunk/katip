import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Document, Packer, Paragraph } from "docx";
import { loadZip } from "./helpers/zip-test.js";

import { validateDocx } from "../src/docx/ooxml.js";
import { parseKatipWorkspace, readValidatedMarkdown } from "../src/docx/parser.js";
import { exportDergiparkDocx } from "../src/docx/plugins/dergipark/index.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";

const APP_ROOT = process.cwd();

async function readDocxDocumentXml(docxPath: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	const docFile = zip.file("word/document.xml");
	assert.ok(docFile, `word/document.xml bulunamadı: ${docxPath}`);
	return docFile.async("string");
}

function extractXmlText(xml: string): string {
	return xml
		.replace(/<[^>]+>/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function createWorkspace(): string {
	const ws = mkdtempSync(join(tmpdir(), "katip-docx-p0-"));
	mkdirSync(join(ws, "outputs"), { recursive: true });
	return ws;
}

test("P0-1: multi-H1 document and separatorless pipe rows parse fast (<1s) and preserve H1/H2 hierarchy", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const md = [
		"# Çok Bölümlü Araştırma Tezi",
		"- Profil: kapsamli",
		"- İş akışı: literatur",
		"- **Yazar:** Dr. Ayşe Yılmaz",
		"- **Danışman:** Prof. Dr. Mehmet Kaya",
		"- **Kurum:** Ankara Üniversitesi",
		"",
		"# Birinci Bölüm: Giriş",
		"Giriş paragrafı Türkçe karakterlerle (ğüşıöçĞÜŞİÖÇ) yazılmıştır.",
		"| ayracsiz | satir | bozuk tablo |",
		"#no-space-hash-token",
		"",
		"## Araştırma Problemi",
		"Problem tanımı burada yer alır.",
		"",
		"### Alt Soru",
		"Alt soru detayı burada açıklanır.",
		"",
		"# İkinci Bölüm: Yöntem",
		"Yöntem açıklaması yeni bölümde başlar.",
		"",
		"## Veri Toplama",
		"Veri toplama süreci anlatılır.",
		"",
		"## Kaynakça",
		"1. Örnek Çalışma — Yılmaz, A. — Sağlık Dergisi — 2025 — https://example.org/1 — bütünlük: clean",
	].join("\n");

	const reportPath = join(workspace, "outputs", "multi-h1.md");
	writeFileSync(reportPath, md, "utf8");

	const startMs = Date.now();
	const ir = parseKatipWorkspace({ workspace, slug: "multi-h1" });
	const elapsedMs = Date.now() - startMs;

	assert.ok(elapsedMs < 1000, `Ayrıştırma çok uzun sürdü: ${elapsedMs} ms`);
	assert.equal(ir.title, "Çok Bölümlü Araştırma Tezi");
	assert.equal(ir.metadata.yazar, "Dr. Ayşe Yılmaz");
	assert.equal(ir.metadata.danisman, "Prof. Dr. Mehmet Kaya");
	assert.equal(ir.metadata.kurum, "Ankara Üniversitesi");

	const chapter1 = ir.sections.find((s) => s.title === "Birinci Bölüm: Giriş");
	const sub1 = ir.sections.find((s) => s.title === "Araştırma Problemi");
	const chapter2 = ir.sections.find((s) => s.title === "İkinci Bölüm: Yöntem");
	const sub2 = ir.sections.find((s) => s.title === "Veri Toplama");

	assert.equal(chapter1?.level, 1);
	assert.equal(sub1?.level, 2);
	assert.equal(chapter2?.level, 1);
	assert.equal(sub2?.level, 2);
	assert.ok(
		chapter1?.blocks.some((b) => b.type === "paragraph" && b.text.includes("ayracsiz")),
		"Ayraçsız '|' satırı paragraf olarak korunmalıdır.",
	);

	// YÖK Tez renders H1 chapters (with pageBreakBefore on chapter 2), H2 for level-2, H3 for ### subheadings
	const yokOut = join(workspace, "outputs", "multi-h1-yok-tez.docx");
	const yokRes = await exportYokTezDocx({ ir, outPath: yokOut });
	assert.equal(yokRes.validation.ok, true, yokRes.validation.errors.join("; "));
	const yokXml = await readDocxDocumentXml(yokOut);
	assert.match(yokXml, /w:pStyle w:val="Heading1"[\s\S]*?1\. Birinci Bölüm: Giriş/u);
	assert.match(yokXml, /w:pStyle w:val="Heading2"[\s\S]*?1\.1\. Araştırma Problemi/u);
	assert.match(yokXml, /w:pStyle w:val="Heading3"[\s\S]*?1\.1\.1\. Alt Soru/u);
	assert.match(yokXml, /w:pStyle w:val="Heading1"[\s\S]*?w:pageBreakBefore[\s\S]*?2\. İkinci Bölüm: Yöntem/u);

	// DergiPark also preserves H1/H2 hierarchy cleanly
	const dergiOut = join(workspace, "outputs", "multi-h1-dergipark.docx");
	const prismaPng = join(workspace, "outputs", "multi-h1-prisma.png");
	const dergiRes = await exportDergiparkDocx({
		ir,
		outPath: dergiOut,
		prismaImgPath: prismaPng,
		appRoot: APP_ROOT,
	});
	assert.equal(dergiRes.validation.ok, true, dergiRes.validation.errors.join("; "));
	const dergiXml = await readDocxDocumentXml(dergiOut);
	assert.match(dergiXml, /w:pStyle w:val="Heading1"[\s\S]*?1\. Birinci Bölüm: Giriş/u);
	assert.match(dergiXml, /w:pStyle w:val="Heading2"[\s\S]*?1\.1\. Araştırma Problemi/u);
	assert.match(dergiXml, /w:pStyle w:val="Heading3"[\s\S]*?1\.1\.1\. Alt Soru/u);
});

test("P0-2: readValidatedMarkdown and parseKatipWorkspace reject binary, ZIP-magic, PDF, NUL, empty, and headingless inputs", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	// 1. Unsupported binary extensions (.docx, .pdf, .zip, .png)
	for (const badExt of ["rapor.docx", "rapor.pdf", "arsiv.zip", "sekil.png"]) {
		const p = join(workspace, "outputs", badExt);
		writeFileSync(p, "dummy", "utf8");
		assert.throws(
			() => readValidatedMarkdown(p),
			(err: unknown) =>
				err instanceof Error && err.message.includes(".md") && err.message.includes(badExt.slice(badExt.indexOf("."))),
		);
	}

	// 2. Real ZIP/DOCX magic bytes disguised with .md extension
	const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
	const fakeMdZip = join(workspace, "outputs", "disguised-docx.md");
	writeFileSync(fakeMdZip, zipBytes);
	assert.throws(
		() => parseKatipWorkspace({ workspace, reportPath: fakeMdZip }),
		(err: unknown) => err instanceof Error && /ZIP\/DOCX/u.test(err.message) && err.message.includes(".md"),
	);

	// 3. PDF magic bytes disguised as .md
	const fakeMdPdf = join(workspace, "outputs", "disguised-pdf.md");
	writeFileSync(fakeMdPdf, "%PDF-1.7\n%binary", "utf8");
	assert.throws(
		() => readValidatedMarkdown(fakeMdPdf),
		(err: unknown) => err instanceof Error && /PDF/u.test(err.message),
	);

	// 4. NUL byte in .md file
	const nulMd = join(workspace, "outputs", "has-nul.md");
	writeFileSync(nulMd, Buffer.from("# Başlık\n\nMetin\x00bozuk", "utf8"));
	assert.throws(
		() => readValidatedMarkdown(nulMd),
		(err: unknown) => err instanceof Error && /NUL/u.test(err.message),
	);

	// 5. Empty and whitespace-only .md files
	const emptyMd = join(workspace, "outputs", "empty.md");
	writeFileSync(emptyMd, "", "utf8");
	assert.throws(
		() => readValidatedMarkdown(emptyMd),
		(err: unknown) => err instanceof Error && /boş/iu.test(err.message),
	);
	const wsMd = join(workspace, "outputs", "whitespace.md");
	writeFileSync(wsMd, "   \r\n\t\n  ", "utf8");
	assert.throws(
		() => readValidatedMarkdown(wsMd),
		(err: unknown) => err instanceof Error && /boş/iu.test(err.message),
	);

	// 6. Headingless .md (plain text or title-only without any sections)
	const noHeadings = join(workspace, "outputs", "no-headings.md");
	writeFileSync(noHeadings, "Sadece düz metin, hiçbir bölüm başlığı yok.", "utf8");
	assert.throws(
		() => parseKatipWorkspace({ workspace, reportPath: noHeadings }),
		(err: unknown) => err instanceof Error && /bölüm başlığı/iu.test(err.message),
	);
	const titleOnly = join(workspace, "outputs", "title-only.md");
	writeFileSync(titleOnly, "# Yalnızca Ana Başlık\n\nHiç alt bölüm yok.", "utf8");
	assert.throws(
		() => parseKatipWorkspace({ workspace, reportPath: titleOnly }),
		(err: unknown) => err instanceof Error && /bölüm başlığı/iu.test(err.message),
	);
});

test("P0-2: validateDocx fails (ok: false) on empty/headingless DOCX", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const emptyDoc = new Document({
		sections: [{ children: [new Paragraph("")] }],
	});
	const emptyDocxPath = join(workspace, "outputs", "empty.docx");
	writeFileSync(emptyDocxPath, await Packer.toBuffer(emptyDoc));

	const val = await validateDocx(emptyDocxPath);
	assert.equal(val.ok, false);
	assert.equal(val.headingCount, 0);
	assert.ok(
		val.errors.some((e) => e.includes("Üretilen DOCX belgesi boş veya başlık/içerik içermiyor.")),
		`Beklenen hata mesajı bulunamadı: ${JSON.stringify(val.errors)}`,
	);
});

test("P0-3: DergiPark without etikBeyani never fabricates approval, emits placeholders + warnings, and skips empty PRISMA PNG", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const md = [
		"# Etik ve PRISMA Olmayan Rapor",
		"- Profil: hizli",
		"",
		"## Yönetici Özeti",
		"Türkçe özet metni burada yer almaktadır.",
		"",
		"## Bulgular",
		"Bulgular detaylı biçimde sunulmuştur.",
		"",
		"## Kaynakça",
		"1. Birinci Çalışma — Kaya, B. — Anadolu Dergisi — 2024 — https://example.org/k1 — bütünlük: clean",
	].join("\n");

	writeFileSync(join(workspace, "outputs", "no-ethics-no-prisma.md"), md, "utf8");
	const ir = parseKatipWorkspace({ workspace, slug: "no-ethics-no-prisma" });
	assert.equal(ir.metadata.etikBeyani, undefined);
	assert.equal(ir.prisma, null);

	const outDocx = join(workspace, "outputs", "no-ethics-no-prisma-dergipark.docx");
	const prismaPng = join(workspace, "outputs", "no-ethics-no-prisma-prisma.png");
	const res = await exportDergiparkDocx({
		ir,
		outPath: outDocx,
		prismaImgPath: prismaPng,
		appRoot: APP_ROOT,
	});

	assert.equal(res.validation.ok, true, res.validation.errors.join("; "));
	assert.equal(existsSync(prismaPng), false, "PRISMA verisi yokken sahte sıfırlı PNG üretilmemelidir.");
	assert.deepEqual(res.auxiliaryFiles, []);
	assert.equal(res.validation.imageCount, 0);

	assert.ok(
		res.warnings?.some((w) => /etik/iu.test(w)),
		`Eksik etik uyarısı bekleniyordu: ${JSON.stringify(res.warnings)}`,
	);
	assert.ok(
		res.warnings?.some((w) => /PRISMA/u.test(w)),
		`Eksik PRISMA uyarısı bekleniyordu: ${JSON.stringify(res.warnings)}`,
	);

	const text = extractXmlText(await readDocxDocumentXml(outDocx));
	assert.equal(text.includes("gerektirmemektedir"), false, "Sabit kodlanmış etik muafiyet metni yer almamalıdır.");
	assert.equal(text.includes("bulunmadığını beyan eder"), false, "Sabit kodlanmış çıkar çatışması metni yer almamalıdır.");
	assert.equal(text.includes("eşit katkı ile yürütülmüştür"), false, "Sabit kodlanmış yazar katkı metni yer almamalıdır.");
	assert.ok(
		text.includes("[YAZAR TARAFINDAN DOLDURULMALIDIR — Etik kurul onay bilgileri veya muafiyet gerekçesi belirtilmedi]"),
		"Dürüst etik yer tutucusu belgede yer almalıdır.",
	);
	assert.ok(
		text.includes("[YAZAR TARAFINDAN DOLDURULMALIDIR — Çıkar çatışması beyanı belirtilmedi]"),
		"Dürüst çıkar çatışması yer tutucusu belgede yer almalıdır.",
	);
	assert.ok(
		text.includes("[YAZAR TARAFINDAN DOLDURULMALIDIR — Yazar katkı oranları belirtilmedi]"),
		"Dürüst yazar katkı yer tutucusu belgede yer almalıdır.",
	);
});

test("P0-3: DergiPark renders author-supplied ethics/declarations faithfully and creates PRISMA PNG when real counts exist", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const md = [
		"# Etik Onaylı Sistematik Derleme",
		"- Profil: kapsamli",
		"- **Yazar:** Doç. Dr. Elif Demir",
		"- **Kurum:** Hacettepe Üniversitesi Tıp Fakültesi",
		"- **Etik Kurul Onayı:** Hacettepe Üniversitesi Girişimsel Olmayan Klinik Araştırmalar Etik Kurulu, Karar No: 2026/14-08.",
		"- **Çıkar Çatışması:** Yazarlar herhangi bir finansal çıkar çatışması olmadığını beyan etmektedir.",
		"- **Yazar Katkı Oranı:** E.D. %100 tasarım, tarama, sentez ve yazım.",
		"",
		"## Yönetici Özeti",
		"Klinik verilerin sistematik sentezi özetlenmektedir.",
		"",
		"## PRISMA Akış Sayıları",
		"| Ölçüt | Sayı |",
		"| --- | --- |",
		"| Tanımlanan kayıt | 42 |",
		"| Tekrar (duplicate) | 10 |",
		"| Tarama (screened) | 32 |",
		"| Başlık/özet dışlanan | 20 |",
		"| Tam metni aranan rapor | 12 |",
		"| Elde edilemeyen (E9) | 2 |",
		"| Tam metin değerlendirilen | 10 |",
		"| Tam metin dışlanan | 6 |",
		"| Dahil edilen rapor | 4 |",
		"| Dahil edilen çalışma | 4 |",
		"",
		"## Kaynakça",
		"1. Klinik Sentez — Demir, E. — Tıp Dergisi — 2025 — https://example.org/d1 — bütünlük: clean",
	].join("\n");

	writeFileSync(join(workspace, "outputs", "with-ethics-prisma.md"), md, "utf8");
	const ir = parseKatipWorkspace({ workspace, slug: "with-ethics-prisma" });
	assert.equal(
		ir.metadata.etikBeyani,
		"Hacettepe Üniversitesi Girişimsel Olmayan Klinik Araştırmalar Etik Kurulu, Karar No: 2026/14-08.",
	);
	assert.equal(ir.prisma?.identified, 42);
	assert.equal(ir.prisma?.included_studies, 4);

	const outDocx = join(workspace, "outputs", "with-ethics-prisma-dergipark.docx");
	const prismaPng = join(workspace, "outputs", "with-ethics-prisma-prisma.png");
	const res = await exportDergiparkDocx({
		ir,
		outPath: outDocx,
		prismaImgPath: prismaPng,
		appRoot: APP_ROOT,
	});

	assert.equal(res.validation.ok, true, res.validation.errors.join("; "));
	assert.equal(existsSync(prismaPng), true);
	assert.deepEqual(res.auxiliaryFiles, [prismaPng]);
	assert.equal(res.validation.imageCount >= 1, true);
	assert.equal(res.warnings, undefined);

	const text = extractXmlText(await readDocxDocumentXml(outDocx));
	assert.ok(text.includes("Karar No: 2026/14-08."));
	assert.ok(text.includes("finansal çıkar çatışması olmadığını beyan etmektedir."));
	assert.ok(text.includes("E.D. %100 tasarım, tarama, sentez ve yazım."));
	assert.ok(text.includes("Doç. Dr. Elif Demir"));
	assert.ok(text.includes("Hacettepe Üniversitesi Tıp Fakültesi"));
	assert.equal(text.includes("YAZAR TARAFINDAN DOLDURULMALIDIR"), false);
});

test("P0-3: all-zero PRISMA table does not fabricate a fake-zero PRISMA PNG", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const md = [
		"# Sıfır PRISMA Testi",
		"- **Etik Kurul Onayı:** Test etik beyanı mevcuttur.",
		"",
		"## PRISMA akışı",
		"| Ölçüt | Sayı |",
		"| --- | --- |",
		"| Tanımlanan kayıt | 0 |",
		"| Tarama (screened) | 0 |",
		"| Dahil edilen çalışma | 0 |",
		"",
		"## Bulgular",
		"Türkçe içerik burada yer alır.",
	].join("\n");

	writeFileSync(join(workspace, "outputs", "zero-prisma.md"), md, "utf8");
	const ir = parseKatipWorkspace({ workspace, slug: "zero-prisma" });

	const outDocx = join(workspace, "outputs", "zero-prisma-dergipark.docx");
	const prismaPng = join(workspace, "outputs", "zero-prisma-prisma.png");
	const res = await exportDergiparkDocx({
		ir,
		outPath: outDocx,
		prismaImgPath: prismaPng,
		appRoot: APP_ROOT,
	});

	assert.equal(res.validation.ok, true, res.validation.errors.join("; "));
	assert.equal(existsSync(prismaPng), false, "Tüm sayıları sıfır olan PRISMA tablosundan PNG üretilmemelidir.");
	assert.deepEqual(res.auxiliaryFiles, []);
	assert.equal(res.validation.imageCount, 0);
	assert.ok(res.warnings?.some((w) => /PRISMA/u.test(w)));
});

test("P0-1 & P0-3: single-report ## sections stay HEADING_1 in YÖK Tez and ## Etik Beyanı section populates etikBeyani", async (t) => {
	const workspace = createWorkspace();
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const md = [
		"# Tek Rapor Başlığı",
		"- Profil: hizli",
		"",
		"## Giriş",
		"Giriş metni Türkçe karakterlerle (ğüşıöç) yazılmıştır.",
		"",
		"### Arka Plan",
		"Arka plan detayları.",
		"",
		"## Etik Beyanı",
		"İstanbul Üniversitesi Etik Kurulu 2026/99 sayılı onay kararı ile yürütülmüştür.",
	].join("\n");

	writeFileSync(join(workspace, "outputs", "single-report.md"), md, "utf8");
	const ir = parseKatipWorkspace({ workspace, slug: "single-report" });
	assert.equal(
		ir.metadata.etikBeyani,
		"İstanbul Üniversitesi Etik Kurulu 2026/99 sayılı onay kararı ile yürütülmüştür.",
	);

	const yokOut = join(workspace, "outputs", "single-report-yok-tez.docx");
	const yokRes = await exportYokTezDocx({ ir, outPath: yokOut });
	assert.equal(yokRes.validation.ok, true, yokRes.validation.errors.join("; "));
	const yokXml = await readDocxDocumentXml(yokOut);
	assert.match(yokXml, /w:pStyle w:val="Heading1"[\s\S]*?1\. Giriş/u);
	assert.match(yokXml, /w:pStyle w:val="Heading2"[\s\S]*?1\.1\. Arka Plan/u);
});
