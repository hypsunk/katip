import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertMillimetersToTwip } from "docx";
import { loadZip } from "./helpers/zip-test.js";

import { checkDergiparkRuntime } from "../src/docx/plugins/dergipark/index.js";
import { detectDocxEngines, exportLiteraturDocx } from "../src/docx/registry.js";

const APP_ROOT = process.cwd();

// Minimal valid 1x1 PNG buffer
const TINY_PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function readZipEntry(docxPath: string, entryName: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	const file = zip.file(entryName);
	assert.ok(file, `${entryName} bulunamadı: ${docxPath}`);
	return file.async("string");
}

function createRichWorkspace(slug = "faz2-crossref"): string {
	const ws = mkdtempSync(join(tmpdir(), "katip-docx-faz2-"));
	mkdirSync(join(ws, "outputs"), { recursive: true });
	writeFileSync(join(ws, "outputs", "mimari.png"), Buffer.from(TINY_PNG_B64, "base64"));

	const md = [
		"# Klinik Yapay Zekâ ve Doğrulanabilir Literatür Sentezi",
		"- Profil: kapsamli",
		"- İş akışı: literatur",
		"- **Yazar:** Dr. Ayşe Yılmaz",
		"- **Danışman:** Prof. Dr. Mehmet Kaya",
		"- **Kurum:** Ankara Üniversitesi Tıp Fakültesi",
		"- **ORCID:** 0000-0002-1825-0097",
		"- **E-posta:** ayse.yilmaz@ankara.edu.tr",
		"- **Etik Beyanı:** Ankara Üniversitesi Etik Kurulu 2025/42 sayılı kararı ile onaylanmıştır.",
		"- **Çıkar Çatışması:** Yazarlar herhangi bir çıkar çatışması beyan etmemektedir.",
		"- **Yazar Katkısı:** A.Y. çalışma tasarımı ve yazımı üstlenmiştir.",
		"- **Telif Formu:** Onaylandı",
		"",
		"## Özet",
		"Bu çalışma, klinik yapay zekâ modellerinin değerlendirilmesini ele almaktadır. Bulgular Tablo 1 ve Şekil 1 üzerinden özetlenmiştir.",
		"Anahtar Kelimeler: yapay zekâ, sistematik derleme, klinik karar destek",
		"",
		"## Abstract",
		"This study evaluates clinical artificial intelligence systems with verifiable provenance.",
		"Keywords: artificial intelligence, systematic review, clinical decision support",
		"",
		"## Yöntem ve Mimari",
		"Sistematik tarama akışı Şekil 1 içinde gösterilmiş ve karşılaştırmalı sonuçlar Tablo 1 içinde sunulmuştur. Ayrıca Dr. Ayşe Yılmaz tarafından Ankara Üniversitesi Tıp Fakültesi kliniğimizde yürütülen ön değerlendirme not edilmiştir.",
		"",
		"![Şekil 1: Sistem Mimarisi](mimari.png)",
		"",
		"Tablo 1: Seçilen Çalışmaların Karşılaştırması",
		"| Çalışma | Yöntem | Örneklem |",
		"| --- | --- | --- |",
		"| Yılmaz (2025) | Kohort | n=420 |",
		"| Demir (2024) | Retrospektif | n=310 |",
		"",
		"## Kaynakça",
		"1. Yapay Zekâ Destekli Triyaj Değerlendirmesi — Yılmaz, Ayşe; Kaya, Burak — Anadolu Tıp Dergisi — 2025 — https://doi.org/10.1000/tr.2025.1 — bütünlük: clean",
		"2. Acil Serviste Klinik Karar Destek Etkisi — Demir, Can — Sağlık Bilişimi — 2024 — https://doi.org/10.1000/tr.2024.2 — bütünlük: clean",
	].join("\n");

	writeFileSync(join(ws, "outputs", `${slug}.md`), md, "utf8");
	return ws;
}

test("detectDocxEngines exposes clean docx-js/python-docx status without dead pandoc fields", () => {
	const engines = detectDocxEngines(APP_ROOT);
	assert.equal(engines.yokTez.activeEngine, "docx-js");
	assert.equal(engines.yokTez.docxJsAvailable, true);
	assert.equal("pandocAvailable" in engines.yokTez, false);
	assert.equal("pandocPath" in engines.yokTez, false);
	assert.equal("pandocVersion" in engines.yokTez, false);

	assert.equal(engines.dergipark.activeEngine, "python-docx");
	assert.equal("pandocAvailable" in engines.dergipark, false);
	assert.equal("pandocPath" in engines.dergipark, false);
	assert.equal("pandocVersion" in engines.dergipark, false);
});

test("YÖK Tez applies yok-varsayilan, itu, odtu, and custom YAML profiles with OOXML SEQ/REF/bookmarks and Şekiller Dizini", async (t) => {
	const ws = createRichWorkspace("profil-test");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	// 1. Default yok-varsayilan (APA + SEQ/REF/bookmarks + embedded PNG + Şekiller Dizini)
	const defaultRun = await exportLiteraturDocx({
		workspace: ws,
		slug: "profil-test",
		formats: ["yok-tez"],
		outDir: "outputs/default",
		appRoot: APP_ROOT,
	});
	assert.equal(defaultRun.ok, true, defaultRun.errors.map((e) => e.error).join("; "));
	const defRes = defaultRun.results[0];
	assert.equal(defRes.engine, "docx-js");
	assert.equal(defRes.profileId, "yok-varsayilan");
	assert.equal(defRes.citationStyle, "apa");
	assert.ok((defRes.validation.seqFieldCount ?? 0) >= 2, "SEQ Tablo + SEQ Şekil alanları bulunmalı");
	assert.ok((defRes.validation.refFieldCount ?? 0) >= 2, "REF Tablo/Şekil alanları bulunmalı");
	assert.ok((defRes.validation.bookmarkCount ?? 0) >= 2, "Tablo/Şekil yer imleri bulunmalı");
	assert.ok(defRes.validation.imageCount >= 1, "Yerel PNG görseli gömülü olmalı");

	const defXml = await readZipEntry(defRes.outputPath, "word/document.xml");
	assert.match(defXml, /ŞEKİLLER DİZİNİ/u);
	assert.match(defXml, /katip_tablo_1/u);
	assert.match(defXml, /katip_sekil_1/u);
	assert.match(defXml, /REF katip_tablo_1 \\h/u);
	assert.match(defXml, /REF katip_sekil_1 \\h/u);

	// 2. İTÜ profile (IEEE citation + 40mm left margin + 0mm block paragraph indent)
	const ituRun = await exportLiteraturDocx({
		workspace: ws,
		slug: "profil-test",
		formats: ["yok-tez"],
		outDir: "outputs/itu",
		appRoot: APP_ROOT,
		profile: "itu",
	});
	assert.equal(ituRun.ok, true);
	const ituRes = ituRun.results[0];
	assert.equal(ituRes.profileId, "itu");
	assert.equal(ituRes.citationStyle, "ieee");
	const ituXml = await readZipEntry(ituRes.outputPath, "word/document.xml");
	const expected40mm = String(convertMillimetersToTwip(40));
	assert.ok(ituXml.includes(`w:left="${expected40mm}"`), `İTÜ 40mm sol kenar boşluğu (${expected40mm} twip) olmalı`);
	assert.match(ituXml, /\[1\]/u, "IEEE kaynakça numaralandırması [1] içermeli");

	// 3. ODTÜ profile (abstract_en before abstract_tr)
	const odtuRun = await exportLiteraturDocx({
		workspace: ws,
		slug: "profil-test",
		formats: ["yok-tez"],
		outDir: "outputs/odtu",
		appRoot: APP_ROOT,
		profile: "odtu",
	});
	assert.equal(odtuRun.ok, true);
	assert.equal(odtuRun.results[0].profileId, "odtu");
	const odtuXml = await readZipEntry(odtuRun.results[0].outputPath, "word/document.xml");
	const idxEn = odtuXml.indexOf(">ABSTRACT<");
	const idxTr = odtuXml.indexOf(">ÖZET<");
	assert.ok(idxEn > 0 && idxTr > 0 && idxEn < idxTr, "ODTÜ profilinde ABSTRACT, ÖZET'ten önce gelmelidir");

	// 4. Custom YAML profile + İSNAD CSL bibliography
	writeFileSync(
		join(ws, "ozel-uni.yaml"),
		[
			"id: ozel-uni",
			"name: Özel Üniversite Tez Profili",
			"citationStyle: isnad",
			"marginsMm:",
			"  portrait:",
			"    left: 45",
		].join("\n"),
		"utf8",
	);
	const customRun = await exportLiteraturDocx({
		workspace: ws,
		slug: "profil-test",
		formats: ["yok-tez"],
		outDir: "outputs/custom",
		appRoot: APP_ROOT,
		profile: "ozel-uni.yaml",
	});
	assert.equal(customRun.ok, true);
	assert.equal(customRun.results[0].profileId, "ozel-uni");
	assert.equal(customRun.results[0].citationStyle, "isnad");
	const customXml = await readZipEntry(customRun.results[0].outputPath, "word/document.xml");
	const expected45mm = String(convertMillimetersToTwip(45));
	assert.ok(customXml.includes(`w:left="${expected45mm}"`), "Özel YAML 45mm sol boşluk uygulanmalı");
	assert.match(customXml, /Yılmaz, Ayşe/u, "İSNAD kaynakça biçimi tam yazar adını içermeli");
});

test("DergiPark preflight, blindReview (-kor-hakem.docx metadata stripping), OOXML SEQ/REF, and CSL bibliography", async (t) => {
	const runtime = checkDergiparkRuntime(APP_ROOT);
	if (!runtime.ok) {
		t.skip(`DergiPark Python çalışma zamanı hazır değil: ${runtime.installHint ?? "eksik paket"}`);
		return;
	}

	const ws = createRichWorkspace("dergi-faz2");
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	const run = await exportLiteraturDocx({
		workspace: ws,
		slug: "dergi-faz2",
		formats: ["dergipark"],
		outDir: "outputs/dergipark",
		appRoot: APP_ROOT,
		citationStyle: "ieee",
		preflight: true,
		blindReview: true,
	});
	assert.equal(run.ok, true, run.errors.map((e) => e.error).join("; "));
	assert.equal(run.results.length, 1);

	const res = run.results[0];
	assert.equal(res.engine, "python-docx");
	assert.equal(res.citationStyle, "ieee");
	assert.ok(res.preflight, "preflight raporu dönmelidir");
	assert.equal(res.preflight.blindReviewRequested, true);
	assert.equal(res.preflight.readyForBlindReview, false, "Metindeki yazar/kurum/kliniğimizde geçişleri sızıntı olarak yakalanmalı");

	assert.ok(res.blindReviewPath, "blindReviewPath dolu olmalı");
	assert.ok(res.blindReviewPath.endsWith("-kor-hakem.docx"));
	assert.ok(existsSync(res.blindReviewPath), "-kor-hakem.docx dosyası oluşturulmuş olmalı");
	assert.ok(res.auxiliaryFiles?.includes(res.blindReviewPath));

	// Main DergiPark DOCX has OOXML SEQ/REF/bookmarks and IEEE CSL bibliography
	assert.ok((res.validation.seqFieldCount ?? 0) >= 2, "DergiPark SEQ Tablo + SEQ Şekil alanları içermeli");
	assert.ok((res.validation.refFieldCount ?? 0) >= 2, "DergiPark REF çapraz referansları içermeli");
	assert.ok((res.validation.bookmarkCount ?? 0) >= 2, "DergiPark yer imleri içermeli");
	assert.ok(res.validation.imageCount >= 1, "DergiPark figure PNG gömülü olmalı");

	const mainXml = await readZipEntry(res.outputPath, "word/document.xml");
	assert.match(mainXml, /\[1\]/u, "DergiPark IEEE CSL kaynakçası kullanmalı");

	// Blind review DOCX has author/institution redacted and docProps/core.xml creator stripped
	const blindXml = await readZipEntry(res.blindReviewPath, "word/document.xml");
	assert.equal(blindXml.includes("ayse.yilmaz@ankara.edu.tr"), false, "E-posta kör hakemlik kopyasında gizlenmeli");
	assert.equal(blindXml.includes("Dr. Ayşe Yılmaz"), false, "Yazar adı kör hakemlik kopyasında gizlenmeli");
	assert.match(blindXml, /GİZLENDİ|Kör Hakemlik İçin Gizlendi/u);

	const coreXml = await readZipEntry(res.blindReviewPath, "docProps/core.xml");
	assert.equal(/<dc:creator>[^<]+<\/dc:creator>/u.test(coreXml), false, "dc:creator temizlenmiş olmalı");
	assert.equal(/<cp:lastModifiedBy>[^<]+<\/cp:lastModifiedBy>/u.test(coreXml), false, "cp:lastModifiedBy temizlenmiş olmalı");
});
