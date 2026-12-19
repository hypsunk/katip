import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import { registerDergiparkDocxTool } from "../extensions/docx-export/plugins/dergipark.js";
import { registerKaeuDocxTool } from "../extensions/docx-export/plugins/kaeu.js";
import { tokenizeCrossReferences } from "../src/docx/ooxml-fields.js";
import { checkDergiparkRuntime } from "../src/docx/plugins/dergipark/runtime.js";
import { computeColumnWidths } from "../src/docx/plugins/yok-tez/helpers.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { exportKaeuDocx } from "../src/docx/plugins/yok-tez/kaeu.js";
import {
	createBlindReviewIr,
	detectUnfilledCoverOrEthicsPlaceholders,
	runDergiparkPreflight,
	runYokTezPreflight,
} from "../src/docx/preflight.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import type { DocxIr } from "../src/docx/types.js";

const APP_ROOT = resolve(process.cwd());

function makeBaseIr(overrides: Partial<DocxIr> = {}): DocxIr {
	const base: DocxIr = {
		slug: "ornek-calisma",
		title: "Türkçe Akademik Test Başlığı",
		metadata: {
			yazar: "Dr. Ayşe Yılmaz",
			danisman: "Prof. Dr. Mehmet Kaya",
			kurum: "Ankara Üniversitesi",
			orcid: "0000-0002-1825-0097",
			etikBeyani: "İlgili etik kurul onayı mevcuttur.",
			cikarCatismasi: "Çıkar çatışması yoktur.",
			telifFormu: "Telif devir formu imzalanmıştır.",
			yazarKatkisi: "Tek yazar (%100).",
		},
		abstractTr: "Bu çalışma test amaçlı Türkçe özet içerir.",
		keywordsTr: ["test", "derleme"],
		abstractEn: "This study contains a test English abstract.",
		keywordsEn: ["test", "review"],
		sections: [],
		figures: [],
		tables: [],
		prisma: null,
		sources: [
			{
				index: 1,
				id: "S1",
				citekey: "yilmaz2025",
				title: "Örnek Kaynak",
				authors: ["Yılmaz, Ayşe"],
				year: 2025,
				venue: "Test Dergisi",
				doi: "10.1000/test.2025.1",
				arxivId: null,
				pmid: null,
				url: "https://doi.org/10.1000/test.2025.1",
				integrity: "clean",
				channel: "pubmed",
			},
		],
		cslJson: [],
		markdownRaw: "# Test\n",
		provenanceRaw: null,
		verificationRaw: null,
		paths: {
			final: "outputs/ornek-calisma.md",
			provenance: "outputs/ornek-calisma.provenance.md",
			verification: "outputs/ornek-calisma-verification.md",
			inventory: "outputs/ornek-calisma-inventory.json",
		},
	};
	return { ...base, ...overrides, metadata: { ...base.metadata, ...(overrides.metadata ?? {}) } };
}

async function readDocxXml(docxPath: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	return zip.file("word/document.xml")!.async("string");
}

function xmlToText(xml: string): string {
	return xml
		.replace(/<[^>]+>/gu, " ")
		.replace(/&amp;/gu, "&")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/\s+/gu, " ")
		.trim();
}

test("DOCX-02: Turkish İ/ı folding works in KAEÜ chapters, yok-tez skip sections, and preflight regexes", async (t) => {
	const ws = mkdtempSync(join(tmpdir(), "katip-p2-docx02-"));
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	const kaeuIr = makeBaseIr({
		metadata: { kurum: "KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ" },
		sections: [
			{ level: 1, title: "YÖNETİCİ ÖZETİ", blocks: [{ type: "paragraph", text: "ATLANMALIDIR-OZET" }] },
			{ level: 1, title: "GİRİŞ", blocks: [{ type: "paragraph", text: "GirisGovdeMetni" }] },
			{ level: 1, title: "GENEL BİLGİLER", blocks: [{ type: "paragraph", text: "GenelBilgilerGovdeMetni" }] },
			{ level: 1, title: "GEREÇ VE YÖNTEM", blocks: [{ type: "paragraph", text: "YontemGovdeMetni" }] },
			{ level: 1, title: "BULGULAR", blocks: [{ type: "paragraph", text: "BulgularGovdeMetni" }] },
			{ level: 1, title: "TARTIŞMA VE SONUÇ", blocks: [{ type: "paragraph", text: "TartismaGovdeMetni" }] },
		],
	});
	const kaeuOut = join(ws, "kaeu.docx");
	const kaeuRes = await exportKaeuDocx({
		ir: kaeuIr,
		outPath: kaeuOut,
		profile: loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT }),
		citationStyle: "vancouver",
		locale: "tr-TR",
		pluginId: "kaeu",
	});
	assert.equal(kaeuRes.validation.ok, true);
	const kaeuXml = await readDocxXml(kaeuOut);
	const kaeuText = xmlToText(kaeuXml);
	assert.equal(kaeuText.includes("ATLANMALIDIR-OZET"), false);
	assert.equal(kaeuText.includes("6. GİRİŞ"), false, "GİRİŞ must map to canonical chapter 1");
	assert.equal(kaeuText.includes("7. GENEL BİLGİLER"), false, "GENEL BİLGİLER must map to canonical chapter 2");
	assert.equal(kaeuText.includes("8. TARTIŞMA VE SONUÇ"), false, "TARTIŞMA VE SONUÇ must map to canonical chapter 5");
	assert.match(kaeuText, /1\. GİRİŞ[\s\S]*GirisGovdeMetni/u);
	assert.match(kaeuText, /2\. GENEL BİLGİLER[\s\S]*GenelBilgilerGovdeMetni/u);
	assert.match(kaeuText, /5\. TARTIŞMA VE SONUÇ[\s\S]*TartismaGovdeMetni/u);
	assert.match(kaeuText, /\[Enstitü Adı\]/u, "Upper-case KAEÜ university name must not be used as institute");

	const yokOut = join(ws, "yok.docx");
	const yokIr = makeBaseIr({
		sections: [
			{ level: 1, title: "YÖNETİCİ ÖZETİ", blocks: [{ type: "paragraph", text: "YOK-ATLA-OZET" }] },
			{ level: 1, title: "KAYNAKÇA", blocks: [{ type: "paragraph", text: "YOK-ATLA-KAYNAKCA" }] },
			{ level: 1, title: "GİRİŞ", blocks: [{ type: "paragraph", text: "YOK-GIRIS-GOVDE" }] },
		],
	});
	const yokRes = await exportYokTezDocx({ ir: yokIr, outPath: yokOut });
	assert.equal(yokRes.validation.ok, true);
	const yokText = xmlToText(await readDocxXml(yokOut));
	assert.equal(yokText.includes("YOK-ATLA-OZET"), false);
	assert.equal(yokText.includes("YOK-ATLA-KAYNAKCA"), false);
	assert.match(yokText, /YOK-GIRIS-GOVDE/u);

	const phIr = makeBaseIr({
		metadata: {
			enstitu: "[ENSTİTÜ ADI]",
			anabilimDali: "[ANABİLİM DALI]",
			etikBeyani: "[YAZAR TARAFINDAN DOLDURULMALIDIR]",
			yazar: "UNVANI, ADI SOYADI",
		},
	});
	const phHits = detectUnfilledCoverOrEthicsPlaceholders(phIr, { includeStatementMetadata: true });
	assert.ok(phHits.some((h) => h.includes("ENSTİTÜ ADI")));
	assert.ok(phHits.some((h) => h.includes("ANABİLİM DALI")));
	assert.ok(phHits.some((h) => h.includes("YAZAR TARAFINDAN DOLDURULMALIDIR")));
	assert.ok(phHits.some((h) => h.includes("ADI SOYADI")));
	const yokPf = runYokTezPreflight(phIr);
	assert.equal(yokPf.checks.find((c) => c.id === "cover_metadata")?.status, "warn");
});

test("DOCX-03: extractKaeuMeta reads thesisMeta, m.derece, thesisMeta.date, and splits m.kurum", async (t) => {
	const ws = mkdtempSync(join(tmpdir(), "katip-p2-docx03-"));
	t.after(() => rmSync(ws, { recursive: true, force: true }));

	const ir = makeBaseIr({
		metadata: {
			yazar: "Dr. Zeynep Arslan",
			danisman: "Prof. Dr. Ali Demir",
			kurum: "Kırşehir Ahi Evran Üniversitesi / Fen Bilimleri Enstitüsü / Matematik Anabilim Dalı",
			derece: "Doktora",
		},
		thesisMeta: {
			university: "Kırşehir Ahi Evran Üniversitesi",
			degree: "Doktora",
			date: "2025-05-14",
		},
		sections: [{ level: 1, title: "GİRİŞ", blocks: [{ type: "paragraph", text: "Doktora giriş metni." }] }],
	});
	const out = join(ws, "kaeu-phd.docx");
	const res = await exportKaeuDocx({
		ir,
		outPath: out,
		profile: loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT }),
		citationStyle: "vancouver",
		locale: "tr-TR",
		pluginId: "kaeu",
	});
	assert.equal(res.validation.ok, true);
	const text = xmlToText(await readDocxXml(out));
	assert.match(text, /DOKTORA TEZİ/u);
	assert.equal(text.includes("YÜKSEK LİSANS TEZİ"), false);
	assert.match(text, /FEN BİLİMLERİ ENSTİTÜSÜ/u);
	assert.match(text, /MATEMATİK ANABİLİM DALI/u);
	assert.equal(text.includes("[Enstitü Adı]"), false);
	assert.equal(text.includes("[Anabilim Dalı]"), false);
	assert.match(text, /MAYIS\/2025/u);
	assert.match(text, /Ph\.D\. THESIS/u);
});

test("DOCX-04: preflight scans and redacts etikBeyani, cikarCatismasi, telifFormu, konu, and slug", () => {
	const leakyIr = makeBaseIr({
		slug: "ayse-yilmaz-ankara-2026",
		metadata: {
			etikBeyani: "Ankara Üniversitesi Etik Kurulu 2026/42 sayılı kararı ile onaylanmıştır.",
			cikarCatismasi: "Dr. Ayşe Yılmaz herhangi bir çıkar çatışması olmadığını beyan eder.",
			telifFormu: "ayse.yilmaz@ankara.edu.tr tarafından imzalanmıştır.",
			konu: "Ankara Üniversitesi yoğun bakım protokolü",
			yazarKatkisi: "AY (%100).",
		},
	});
	const pf = runDergiparkPreflight(leakyIr, { blindReview: true });
	assert.equal(pf.ok, false);
	assert.equal(pf.readyForBlindReview, false);
	const details = (pf.checks.find((c) => c.id === "blind_review_leakage")?.details ?? []).join("\n");
	assert.match(details, /\[Slug\]/u);
	assert.match(details, /\[Meta veri: etikBeyani\]/u);
	assert.match(details, /\[Meta veri: cikarCatismasi\]/u);
	assert.match(details, /\[Meta veri: telifFormu\]/u);
	assert.match(details, /\[Meta veri: konu\]/u);

	const { ir: blindIr, redactedFields } = createBlindReviewIr(leakyIr);
	for (const key of ["slug", "metadata.etikBeyani", "metadata.cikarCatismasi", "metadata.telifFormu", "metadata.konu"]) {
		assert.ok(redactedFields.includes(key), `Missing redacted field: ${key}`);
	}
	assert.equal(blindIr.slug, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.etikBeyani, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.cikarCatismasi, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.telifFormu, "[Kör Hakemlik İçin Gizlendi]");
	assert.equal(blindIr.metadata.konu, "[Kör Hakemlik İçin Gizlendi]");
	const blindPf = runDergiparkPreflight(blindIr, { blindReview: true });
	assert.equal(blindPf.readyForBlindReview, true);
	assert.equal(blindPf.ok, true, blindPf.errors.join("; "));

	// Dotted / hyphenated institution names must still match normalized slugs
	const dottedSlugIr = makeBaseIr({
		slug: "calisma-a-b-universitesi-2026",
		metadata: { kurum: "A.B. Üniversitesi" },
	});
	const dottedPf = runDergiparkPreflight(dottedSlugIr, { blindReview: true });
	assert.equal(dottedPf.readyForBlindReview, false);
	assert.match(
		(dottedPf.checks.find((c) => c.id === "blind_review_leakage")?.details ?? []).join("\n"),
		/\[Slug\]/u,
	);
	const hyphenSlugIr = makeBaseIr({
		slug: "calisma-kirsehir-ahi-universitesi-2026",
		metadata: { kurum: "Kırşehir-Ahi Üniversitesi" },
	});
	const hyphenPf = runDergiparkPreflight(hyphenSlugIr, { blindReview: true });
	assert.equal(hyphenPf.readyForBlindReview, false);
	assert.match(
		(hyphenPf.checks.find((c) => c.id === "blind_review_leakage")?.details ?? []).join("\n"),
		/\[Slug\]/u,
	);
});

test("DOCX-05: kaeu and dergipark plugin source pass integrityReport and kaeu wraps assembleThesis with snapshot/restore", () => {
	const kaeuSrc = readFileSync(join(APP_ROOT, "extensions/docx-export/plugins/kaeu.ts"), "utf8");
	const dergiSrc = readFileSync(join(APP_ROOT, "extensions/docx-export/plugins/dergipark.ts"), "utf8");
	assert.equal(typeof registerKaeuDocxTool, "function");
	assert.equal(typeof registerDergiparkDocxTool, "function");
	assert.match(kaeuSrc, /snapshotThesisInventoryIntegrity\(/u);
	assert.match(kaeuSrc, /restoreThesisInventoryIntegrity\(/u);
	assert.match(kaeuSrc, /integrityReport\s*\?\s*\{\s*integrityReport\s*\}/u);
	assert.match(dergiSrc, /integrityReport\s*\?\s*\{\s*integrityReport\s*\}/u);
});

test("DOCX-06: cross-ref tokens in KAEÜ and Python guard Tablo 4.1 against mis-linking to Tablo 4", async (t) => {
	const tokens = tokenizeCrossReferences("Bakınız Tablo 4.1 ve Tablo 4.", {
		tables: [{ number: 4, key: "2.1", bookmarkId: "katip_tablo_2_1" }],
		figures: [],
	});
	const refs = tokens.filter((tok) => tok.type === "ref");
	assert.equal(refs.length, 1);
	assert.equal(refs[0].text, "Tablo 4");

	const ws = mkdtempSync(join(tmpdir(), "katip-p2-docx06-"));
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const kaeuIr = makeBaseIr({
		sections: [
			{ level: 1, title: "GİRİŞ", blocks: [{ type: "paragraph", text: "Bakınız Tablo 4.1 ve Şekil 4.1." }] },
			{ level: 1, title: "GENEL BİLGİLER", blocks: [{ type: "table", headers: ["A", "B"], rows: [["1", "2"]], wide: false, number: 1, caption: "İlk tablo" }] },
			{ level: 1, title: "GEREÇ VE YÖNTEM", blocks: [{ type: "table", headers: ["A", "B"], rows: [["1", "2"]], wide: false, number: 2, caption: "İkinci tablo" }] },
			{
				level: 1,
				title: "BULGULAR",
				blocks: [
					{ type: "table", headers: ["A", "B"], rows: [["1", "2"]], wide: false, number: 3, caption: "Üçüncü tablo" },
					{ type: "table", headers: ["A", "B"], rows: [["1", "2"]], wide: false, number: 4, caption: "Dördüncü tablo" },
				],
			},
		],
	});
	const out = join(ws, "kaeu-xref.docx");
	await exportKaeuDocx({
		ir: kaeuIr,
		outPath: out,
		profile: loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT }),
		citationStyle: "vancouver",
		locale: "tr-TR",
		pluginId: "kaeu",
	});
	const xml = await readDocxXml(out);
	assert.equal(/REF\s+katip_tablo_4_2\s+\\h[\s\S]{0,120}Tablo 4\.1/u.test(xml), false);
	assert.match(xml, /REF\s+katip_tablo_4_1\s+\\h[\s\S]{0,200}Tablo 4\.1/u);

	const rt = checkDergiparkRuntime(APP_ROOT);
	if (rt.ok && rt.pythonCommand) {
		const pyCheck = execFileSync(rt.pythonCommand, [
			"-c",
			[
				"import importlib.util, json, pathlib",
				"spec = importlib.util.spec_from_file_location('rd', r'extensions/docx-export/plugins/dergipark/render_dergipark.py')",
				"m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
				"matches_dec = [x.group(0) for x in m._CROSS_REF_RE.finditer('Tablo 4.1 ve ŞEKİL 2.3 ve Tablo 4 ve ŞEKİL 2')]",
				"kw = m._TR_KW_LINE_RE.match('ANAHTAR KELİMELER: alfa, beta')",
				"print(json.dumps({'matches': matches_dec, 'kw': kw.group(1) if kw else None, 'folded': m._fold_tr('GİRİŞ')}))",
			].join("\n"),
		], { encoding: "utf8", cwd: APP_ROOT });
		const parsed = JSON.parse(pyCheck) as { matches: string[]; kw: string | null; folded: string };
		assert.deepEqual(parsed.matches, ["Tablo 4", "ŞEKİL 2"]);
		assert.equal(parsed.kw, "alfa, beta");
		assert.equal(parsed.folded, "giriş");

		const blindDocx = join(ws, "blind.docx");
		const blindIrPath = join(ws, "blind-ir.json");
		const outMain = join(ws, "main.docx");
		const prismaPng = join(ws, "prisma.png");
		writeFileSync(blindIrPath, JSON.stringify({
			...makeBaseIr({
				slug: "gizli-yazar-slug",
				metadata: {
					etikBeyani: "Ankara Üniversitesi Etik Kurulu 2026/99",
					cikarCatismasi: "Dr. Ayşe Yılmaz beyanı",
					yazarKatkisi: "AY %100",
				},
			}),
			locale: "tr-TR",
		}), "utf8");
		execFileSync(rt.pythonCommand, [
			"extensions/docx-export/plugins/dergipark/render_dergipark.py",
			"--ir", blindIrPath,
			"--out", outMain,
			"--prisma-img", prismaPng,
			"--blind-ir", blindIrPath,
			"--blind-out", blindDocx,
		], { cwd: APP_ROOT });
		const blindText = xmlToText(await readDocxXml(blindDocx));
		assert.equal(blindText.includes("gizli-yazar-slug"), false);
		assert.equal(blindText.includes("2026/99"), false);
		assert.equal(blindText.includes("Dr. Ayşe Yılmaz"), false);
		assert.match(blindText, /\[Kör Hakemlik İçin Gizlendi\]/u);
	}
});

test("DOCX-09: computeColumnWidths returns [] for 0 cols and strictly positive exact-sum widths for wide tables", () => {
	assert.deepEqual(computeColumnWidths([], [], 8788), []);
	assert.equal(Object.prototype.hasOwnProperty.call(computeColumnWidths([], [], 8788), "-1"), false);

	for (const [count, total] of [[10, 8788], [16, 13600], [25, 8788], [9, 8788]] as const) {
		const headers = Array.from({ length: count }, (_, i) => (i === 0 ? "A".repeat(48) : `C${i}`));
		const rows = [headers.map((h) => h)];
		const widths = computeColumnWidths(headers, rows, total);
		assert.equal(widths.length, count);
		assert.equal(widths.reduce((a, b) => a + b, 0), total);
		for (const w of widths) {
			assert.equal(Number.isInteger(w), true);
			assert.ok(w > 0, `Expected positive width for count=${count}, total=${total}, got ${w}`);
		}
	}
});
