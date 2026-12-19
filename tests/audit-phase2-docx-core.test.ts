import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveBibliographySources } from "../src/docx/bibliography.js";
import {
	assignFigureAndTableNumbers,
	isFigureOrCaptionStart,
	parseCaptionLine,
	parseFigureLine,
} from "../src/docx/figures.js";
import { postProcessDocxBuffer, validateDocxBuffer } from "../src/docx/ooxml.js";
import { tokenizeCrossReferences, type CrossReferenceTargets } from "../src/docx/ooxml-fields.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import {
	isQuickScanReport,
	parseQuickScanSources,
	rewriteQuickScanCitations,
	synthesizeQuickScanVerification,
} from "../src/docx/quick-scan-adapter.js";
import type { DocxSection, DocxSource } from "../src/docx/types.js";
import { TestZip, loadZip } from "./helpers/zip-test.js";

function makeSource(overrides: Partial<DocxSource> = {}): DocxSource {
	return {
		index: 1,
		id: "R1",
		citekey: "ref1",
		title: "Clinical Decision Support in Cardiology",
		authors: ["Yılmaz, A."],
		year: 2025,
		venue: "Anadolu Tıp Dergisi",
		doi: null,
		arxivId: null,
		pmid: null,
		url: null,
		integrity: "clean",
		channel: "openalex",
		...overrides,
	};
}

function makeBibSection(items: string[]): DocxSection[] {
	return [{ level: 2, title: "Kaynakça", blocks: [{ type: "list", ordered: true, items }] }];
}

test("DOCX-01: resolveBibliographySources rejects conflicting DOI/PMID/arXiv across byTitle, explicitRecordId, and substring", () => {
	const pool: DocxSource[] = [
		makeSource({
			id: "R1",
			citekey: "cardio2025",
			title: "Clinical Decision Support in Cardiology",
			doi: "10.1000/real.doi",
			pmid: "11111111",
			arxivId: "2501.00001",
			url: "https://doi.org/10.1000/real.doi",
		}),
		makeSource({
			id: "R2",
			citekey: "dl2024",
			title: "Deep Learning",
			year: 2024,
			doi: "10.1000/dl.2024",
		}),
		makeSource({
			id: "R3",
			citekey: "rad2024",
			title: "Deep Learning in Radiology: A Systematic Review",
			year: 2024,
			doi: "10.1000/rad.2024",
		}),
		makeSource({
			id: "R4",
			citekey: "cardioRisk",
			title: "Cardiovascular",
			year: 2025,
			doi: "10.1000/cv.2025",
		}),
	];

	const resolved = resolveBibliographySources(
		makeBibSection([
			// Exact title match with conflicting DOI -> must NOT enrich from R1
			"Clinical Decision Support in Cardiology — Kaya, B. — 2025 — doi:10.1000/other.doi",
			// Explicit recordId match with conflicting PMID -> must NOT enrich from R1
			"[R1] Clinical Decision Support in Cardiology — Kaya, B. — 2025 — pmid:99999999",
			// Explicit recordId match with conflicting arXiv ID -> must NOT enrich from R1
			"[R1] Unrelated Paper — Kaya, B. — 2025 — arxiv:2501.99999",
			// Substring match with conflicting DOI -> must NOT enrich from R1
			"Clinical Decision Support in Cardiology: Extended Cohort Analysis — Kaya, B. — 2025 — doi:10.1000/other.doi",
			// Matching DOI but conflicting PMID -> must NOT enrich from R1
			"Clinical Decision Support in Cardiology — Kaya, B. — 2025 — doi:10.1000/real.doi — pmid:99999999",
			// Weak/tiny substring overlap (unrelated longer title containing generic 2-word title) -> must NOT match R2
			"A Study of Deep Learning — Kaya, B. — 2024",
			// Non-word-bounded substring -> must NOT match R4
			"Noncardiovascular Mortality Trends in Adults — Kaya, B. — 2025",
			// Legitimate subtitle match with no conflicting IDs -> MUST match R1
			"Clinical Decision Support in Cardiology: A Follow-Up Commentary — 2025",
			// Legitimate truncation match with no conflicting IDs -> MUST match R3
			"Deep Learning in Radiology — 2024",
			// Empty parsed.title matched by DOI -> MUST preserve matched.title
			"— Kaya, B. — 2025 — doi:10.1000/real.doi",
		]),
		pool,
	);

	assert.equal(resolved[0]!.doi, "10.1000/other.doi");
	assert.equal(resolved[0]!.pmid, null);
	assert.equal(resolved[0]!.authors[0], "Kaya, B.");

	assert.equal(resolved[1]!.pmid, "99999999");
	assert.equal(resolved[1]!.doi, null);

	assert.equal(resolved[2]!.arxivId, "2501.99999");
	assert.equal(resolved[2]!.doi, null);

	assert.equal(resolved[3]!.doi, "10.1000/other.doi");
	assert.equal(resolved[3]!.pmid, null);

	assert.equal(resolved[4]!.pmid, "99999999");
	assert.equal(resolved[4]!.url, null);

	assert.equal(resolved[5]!.id, "R6");
	assert.equal(resolved[5]!.doi, null);

	assert.equal(resolved[6]!.id, "R7");
	assert.equal(resolved[6]!.doi, null);

	assert.equal(resolved[7]!.doi, "10.1000/real.doi");
	assert.equal(resolved[7]!.id, "R1");

	assert.equal(resolved[8]!.doi, "10.1000/rad.2024");
	assert.equal(resolved[8]!.id, "R3");

	assert.equal(resolved[9]!.doi, "10.1000/real.doi");
	assert.equal(resolved[9]!.title, "Clinical Decision Support in Cardiology");
});

test("DOCX-02: parser handles Turkish İ/ı in workflows, abstract headings, keywords, PRİSMA, and thesis mode", (t) => {
	const ws = mkdtempSync(join(tmpdir(), "katip-docx-core-tr-"));
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	mkdirSync(join(ws, "outputs"), { recursive: true });

	const md = [
		"# Türkçe Büyük Harf Raporu",
		"",
		"## YÖNETİCİ ÖZETİ",
		"Özet içeriği başarıyla yakalanmalıdır.",
		"",
		"ANAHTAR KELİMELER: yapay zekâ, klinik karar",
		"",
		"## Kapsam Tablosu",
		"| Kaynak | Durum | Kayıt |",
		"| --- | --- | --- |",
		"| TEKNIK | ok | 1 |",
		"",
		"## PRİSMA 2020 Akışı",
		"| Aşama | Sayı |",
		"| --- | --- |",
		"| Tanımlanan kayıt | 10 |",
		"| Dahil edilen çalışma | 3 |",
		"",
		"## Bulgular",
		"Asıl bulgu paragrafı.",
	].join("\n");

	writeFileSync(join(ws, "outputs", "turkce.md"), md, "utf8");
	writeFileSync(join(ws, "outputs", "turkce.provenance.md"), "- İŞ AKIŞI: DERİNARAŞTIR (kapsamli)\n", "utf8");

	const ir = parseKatipWorkspace({ workspace: ws, slug: "turkce" });
	assert.equal(ir.abstractTr, "Özet içeriği başarıyla yakalanmalıdır.");
	assert.deepEqual(ir.keywordsTr, ["yapay zekâ", "klinik karar"]);
	assert.equal(ir.prisma?.identified, 10);
	assert.equal(ir.prisma?.included_studies, 3);
	assert.equal(
		ir.sections.some((s) => s.title === "Kapsam Tablosu"),
		false,
		"DERİNARAŞTIR workflow must omit research audit tables",
	);

	// Quick-scan Turkish uppercase fallback heading + thesis mode
	writeFileSync(
		join(ws, "outputs", "qs-hizli.md"),
		[
			"# HIZLI KAYNAK TARAMASI: Deneme",
			"",
			"## SORUYA DOĞRUDAN YANIT VE SENTEZ",
			"Doğrudan yanıt metni.",
			"",
			"**ANAHTAR SÖZCÜKLER:** tıp, veri",
		].join("\n"),
		"utf8",
	);
	const qsIr = parseKatipWorkspace({ workspace: ws, reportPath: "outputs/qs-hizli.md" });
	assert.equal(qsIr.abstractTr, "Doğrudan yanıt metni.");
	assert.deepEqual(qsIr.keywordsTr, ["tıp", "veri"]);

	writeFileSync(
		join(ws, "outputs", "tez-test.md"),
		["# Tez", "- İş akışı: THESİS", "", "## Giriş", "İçerik"].join("\n"),
		"utf8",
	);
	const tezIr = parseKatipWorkspace({ workspace: ws, slug: "tez-test" });
	assert.equal(tezIr.thesisMode, true);
});

test("DOCX-02: figures handles Turkish İ/ı captions including ŞEKİL, GRAFİK, FİG., and PRİSMA", () => {
	assert.equal(isFigureOrCaptionStart("ŞEKİL 1: Mimarinin Genel Görünümü"), true);
	assert.equal(isFigureOrCaptionStart("GRAFİK 2: Doğruluk Eğrisi"), true);
	assert.equal(isFigureOrCaptionStart("FİG. 3. Karşılaştırma"), true);

	assert.deepEqual(parseCaptionLine("ŞEKİL 1: Mimarinin Genel Görünümü"), {
		kind: "figure",
		explicitNumber: 1,
		caption: "Mimarinin Genel Görünümü",
	});
	assert.deepEqual(parseCaptionLine("**ŞEKİL 2:** Eğitim Kaybı"), {
		kind: "figure",
		explicitNumber: 2,
		caption: "Eğitim Kaybı",
	});
	assert.deepEqual(parseCaptionLine("GRAFİK 1: Yıllara Göre Yayın Sayısı"), {
		kind: "figure",
		explicitNumber: 1,
		caption: "Yıllara Göre Yayın Sayısı",
	});
	assert.deepEqual(parseCaptionLine("S\u0327EKI\u0307L 4: NFD Başlık"), {
		kind: "figure",
		explicitNumber: 4,
		caption: "NFD Başlık",
	});
	assert.deepEqual(parseFigureLine("![GRAFİK 5: Dağılım](figures/dist.png)"), {
		imagePath: "figures/dist.png",
		altText: "GRAFİK 5: Dağılım",
		caption: "Dağılım",
		explicitNumber: 5,
	});

	const { figures } = assignFigureAndTableNumbers(
		[{ level: 2, title: "PRİSMA Akışı", blocks: [] }],
		true,
	);
	assert.equal(figures.length, 1);
	assert.equal(figures[0]!.sectionTitle, "PRİSMA Akışı");
});

test("DOCX-02: quick-scan-adapter folds Turkish İ/ı in integrity labels, headings, headers, and citations", () => {
	assert.equal(isQuickScanReport("outputs/deneme-HİZLİ.md", "# Başlık"), true);
	assert.equal(isQuickScanReport("outputs/plain.md", "# HIZLI KAYNAK TARAMASI: Konu"), true);

	const sources = parseQuickScanSources([
		{
			level: 2,
			title: "SONUÇ LİSTESİ",
			blocks: [
				{
					type: "table",
					headers: ["#", "Başlık", "Yıl", "Dergi", "Kanal", "Kimlik"],
					rows: [["1", "İlk Çalışma", "2025", "Tıp Dergisi", "openalex", "https://doi.org/10.1000/a1"]],
					wide: true,
				},
			],
		},
		{
			level: 2,
			title: "Kaynakça",
			blocks: [
				{
					type: "list",
					ordered: true,
					items: [
						"1. Yazar BİLİNMİYOR. İlk Çalışma. Tıp Dergisi, 2025. https://doi.org/10.1000/a1 (bütünlük: DOĞRULANDI)",
						"2. Kaya, B. İkinci Çalışma. 2024. URL yok (bütünlük: GERİ ÇEKİLMİŞ)",
						"3. Demir, C. Üçüncü Çalışma. 2023. URL yok (bütünlük: YAYIN İÇİ UYARI)",
						"4. Öz, D. Dördüncü Çalışma. 2022. URL yok (bütünlük: DÜZELTİLMİŞ)",
						"5. Ak, E. Beşinci Çalışma. 2021. URL yok (bütünlük: YENİDEN GEÇERLİ)",
						"6. Su, F. Altıncı Çalışma. 2020. URL yok (bütünlük: DENETLENMEDİ)",
						"7. Ay, G. Yedinci Çalışma. 2019. URL yok (bütünlük: BULUNAMADI)",
						"8. Koç, H. Sekizinci Çalışma. 2018. URL yok (bütünlük: ÜSTVERİ UYUŞMAZLIĞI)",
						"9. Şen, İ. Dokuzuncu Çalışma. 2017. URL yok (bütünlük: DOĞRULAMA HATASI)",
						"10. Taş, J. Onuncu Çalışma. 2016. URL yok (bütünlük: BEKLEMEDE)",
						"11. Er, K. Onbirinci Çalışma. 2015. URL yok (bütünlük: UNVERIFIED)",
						"12. Alp, L. Onikinci Çalışma. 2014. URL yok (bütünlük: UNCHECKED)",
						"13. Gün, M. Onüçüncü Çalışma. 2013. URL yok (bütünlük: Kısmen Doğrulandı)",
					],
				},
			],
		},
	]);

	assert.equal(sources[0]!.integrity, "clean");
	assert.deepEqual(sources[0]!.authors, []);
	assert.equal(sources[0]!.channel, "openalex");
	assert.equal(sources[1]!.integrity, "retracted");
	assert.equal(sources[2]!.integrity, "expression_of_concern");
	assert.equal(sources[3]!.integrity, "corrected");
	assert.equal(sources[4]!.integrity, "reinstated");
	assert.equal(sources[5]!.integrity, "unknown");
	assert.equal(sources[6]!.integrity, "not_found");
	assert.equal(sources[7]!.integrity, "metadata_mismatch");
	assert.equal(sources[8]!.integrity, "error");
	assert.equal(sources[9]!.integrity, "pending");
	assert.equal(sources[10]!.integrity, "unknown");
	assert.equal(sources[11]!.integrity, "unknown");
	assert.equal(sources[12]!.integrity, "kismen_dogrulandi");

	const ver = synthesizeQuickScanVerification("- Verification: PASS\n- Bulunan / EŞİĞİ GEÇEN: 6 / 10\n");
	assert.match(ver ?? "", /Kaynak: 6 \/ 10/u);

	assert.equal(rewriteQuickScanCitations("Metin (#1; ÇELİŞKİ: #4) sonu."), "Metin [1; ÇELİŞKİ: 4] sonu.");
});

test("DOCX-06: tokenizeCrossReferences guards decimal numbers so Tablo 4.1 never mis-links to Tablo 4", () => {
	const integerOnlyTargets: CrossReferenceTargets = {
		tables: [{ number: 4, bookmarkId: "katip_tablo_4" }],
		figures: [{ number: 4, bookmarkId: "katip_sekil_4" }],
	};

	const tokens = tokenizeCrossReferences(
		"Bkz. Tablo 4.1, Şekil 4.1, Tablo 4.1.2 ve Tablo 4. Son olarak Tablo 4 incelendi.",
		integerOnlyTargets,
	);
	const refs = tokens.filter((t) => t.type === "ref");
	assert.deepEqual(refs, [
		{ type: "ref", kind: "Tablo", number: 4, bookmarkId: "katip_tablo_4", text: "Tablo 4" },
		{ type: "ref", kind: "Tablo", number: 4, bookmarkId: "katip_tablo_4", text: "Tablo 4" },
	]);
	assert.equal(
		tokens.map((t) => t.text).join(""),
		"Bkz. Tablo 4.1, Şekil 4.1, Tablo 4.1.2 ve Tablo 4. Son olarak Tablo 4 incelendi.",
	);

	// Chapter.seq targets resolve accurately when explicitly present in the target map
	const chapterTargets: CrossReferenceTargets = {
		tables: [
			{ number: 4, bookmarkId: "katip_tablo_4" },
			{ number: 7, key: "4.1", bookmarkId: "katip_tablo_4_1" },
			{ number: 8, key: "1.10", bookmarkId: "katip_tablo_1_10" },
		],
		figures: [{ number: 4.1, bookmarkId: "katip_sekil_4_1" }],
	};
	const chapterTokens = tokenizeCrossReferences(
		"Karşılaştırma: Tablo 4.1, Tablo 1.10, Şekil 4.1 ve Tablo 4.",
		chapterTargets,
	);
	assert.deepEqual(
		chapterTokens.filter((t) => t.type === "ref"),
		[
			{ type: "ref", kind: "Tablo", number: 7, key: "4.1", bookmarkId: "katip_tablo_4_1", text: "Tablo 4.1" },
			{ type: "ref", kind: "Tablo", number: 8, key: "1.10", bookmarkId: "katip_tablo_1_10", text: "Tablo 1.10" },
			{ type: "ref", kind: "Şekil", number: 4.1, key: "4.1", bookmarkId: "katip_sekil_4_1", text: "Şekil 4.1" },
			{ type: "ref", kind: "Tablo", number: 4, bookmarkId: "katip_tablo_4", text: "Tablo 4" },
		],
	);
});

test("DOCX-10: postProcessDocxBuffer ignores XML comments and preserves them verbatim", async () => {
	const wNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
	const makeZip = (settingsXml: string, stylesXml: string): Buffer =>
		new TestZip()
			.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>')
			.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
			.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document ${wNs}><w:body><w:p><w:r><w:t>Türkçe yorum maskeleme test paragrafı.</w:t></w:r></w:p></w:body></w:document>`)
			.file("word/settings.xml", settingsXml)
			.file("word/styles.xml", stylesXml)
			.generateBuffer();

	const commentedFalse = '<!-- <w:updateFields w:val="false"/> -->';
	const commentedLang = '<!-- <w:lang w:val="en-US"/> -->';
	const commentedCloseRpr = "<!-- </w:rPr> -->";
	const r1 = await postProcessDocxBuffer(
		makeZip(
			`<?xml version="1.0" encoding="UTF-8"?><w:settings ${wNs}>${commentedFalse}</w:settings>`,
			`<?xml version="1.0" encoding="UTF-8"?><w:styles ${wNs}><w:docDefaults><w:rPrDefault><w:rPr>${commentedLang}${commentedCloseRpr}</w:rPr></w:rPrDefault></w:docDefaults></w:styles>`,
		),
		{ updateFields: true, lang: "tr-TR" },
	);
	assert.equal(r1.changed, true);
	assert.equal((await validateDocxBuffer(r1.buffer)).ok, true);
	const z1 = loadZip(r1.buffer);
	const s1 = z1.file("word/settings.xml")!.text();
	const st1 = z1.file("word/styles.xml")!.text();
	assert.ok(s1.includes(commentedFalse), "commented updateFields must be preserved verbatim");
	assert.ok(s1.includes('</w:settings>') && s1.replace(commentedFalse, "").includes('<w:updateFields w:val="true"/>'));
	assert.ok(st1.includes(commentedLang), "commented w:lang must be preserved verbatim");
	assert.ok(st1.includes(commentedCloseRpr), "commented </w:rPr> must be preserved verbatim");
	assert.ok(st1.replace(commentedLang, "").replace(commentedCloseRpr, "").includes('<w:lang w:val="tr-TR"/>'));
	assert.match(st1, /<!-- <\/w:rPr> -->\s+<w:lang w:val="tr-TR"\/>\s+<\/w:rPr>/u);

	const commentedTrue = '<!-- <w:updateFields w:val="true"/> -->';
	const commentedCloseSettings = "<!-- </w:settings> -->";
	const commentedDocDefaults = '<!-- <w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="fr-FR"/></w:rPr></w:rPrDefault></w:docDefaults> -->';
	const r2 = await postProcessDocxBuffer(
		makeZip(
			`<?xml version="1.0" encoding="UTF-8"?>${commentedCloseSettings}<w:settings ${wNs}>${commentedTrue}<w:updateFields w:val="false"/></w:settings>`,
			`<?xml version="1.0" encoding="UTF-8"?>${commentedDocDefaults}<w:styles ${wNs}></w:styles>`,
		),
		{ updateFields: true, lang: "tr-TR" },
	);
	assert.equal((await validateDocxBuffer(r2.buffer)).ok, true);
	const z2 = loadZip(r2.buffer);
	const s2 = z2.file("word/settings.xml")!.text();
	const st2 = z2.file("word/styles.xml")!.text();
	assert.ok(s2.includes(commentedCloseSettings));
	assert.ok(s2.includes(commentedTrue));
	assert.equal(s2.replace(commentedTrue, "").includes('<w:updateFields w:val="true"/>'), true);
	assert.equal(s2.includes('w:val="false"'), false);
	assert.ok(st2.includes(commentedDocDefaults));
	assert.equal(st2.replace(commentedDocDefaults, "").includes('<w:lang w:val="tr-TR"/>'), true);

	// Self-closing <w:settings/> after commented </w:settings>
	const r3 = await postProcessDocxBuffer(
		makeZip(
			`<?xml version="1.0" encoding="UTF-8"?>${commentedCloseSettings}<w:settings ${wNs}/>`,
			`<?xml version="1.0" encoding="UTF-8"?><w:styles ${wNs}><w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`,
		),
		{ updateFields: true, lang: "tr-TR" },
	);
	assert.equal((await validateDocxBuffer(r3.buffer)).ok, true);
	const z3 = loadZip(r3.buffer);
	const s3 = z3.file("word/settings.xml")!.text();
	const st3 = z3.file("word/styles.xml")!.text();
	assert.ok(s3.includes(commentedCloseSettings));
	assert.ok(s3.replace(commentedCloseSettings, "").includes('<w:updateFields w:val="true"/>'));
	assert.ok(st3.includes('<w:lang w:val="en-US"/>'), "real w:lang must still prevent duplicate injection");
	assert.equal(st3.includes('<w:lang w:val="tr-TR"/>'), false);
});
