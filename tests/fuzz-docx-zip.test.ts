import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { foldTurkish, normalizeArxivId, normalizeDoi, normalizePmid } from "../scripts/lib/research/identity.mjs";
import { resolveBibliographySources } from "../src/docx/bibliography.js";
import { assignFigureAndTableNumbers, isFigureOrCaptionStart, parseCaptionLine } from "../src/docx/figures.js";
import { postProcessDocxBuffer, validateDocxBuffer } from "../src/docx/ooxml.js";
import { buildCrossReferenceRuns, tokenizeCrossReferences, type CrossReferenceTargets } from "../src/docx/ooxml-fields.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { computeColumnWidths } from "../src/docx/plugins/yok-tez/helpers.js";
import { exportYokTezDocx } from "../src/docx/plugins/yok-tez/index.js";
import { exportKaeuDocx } from "../src/docx/plugins/yok-tez/kaeu.js";
import { createBlindReviewIr, runDergiparkPreflight } from "../src/docx/preflight.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { isQuickScanReport, parseQuickScanSources, rewriteQuickScanCitations, synthesizeQuickScanVerification } from "../src/docx/quick-scan-adapter.js";
import type { DocxIr, DocxSection, DocxSource } from "../src/docx/types.js";
import { patchZipEntriesFast, readZipEntriesFast } from "../src/docx/zip-fast.js";
import { loadZip } from "./helpers/zip-test.js";

const APP_ROOT = resolve(process.cwd());
const TR_LOWER = "abcçdefgğhıijklmnoöprsştuüvyz";
const TR_MIXED = "iİıIŞşĞğÖöÜüÇç";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)];
const randInt = (rng: () => number, min: number, max: number): number => min + Math.floor(rng() * (max - min + 1));

function createBugCollector() {
	const map = new Map<string, { count: number; sample: string }>();
	return {
		add(kind: string, detail: string): void {
			const prev = map.get(kind);
			if (prev) prev.count += 1;
			else map.set(kind, { count: 1, sample: detail });
		},
		assertEmpty(): void {
			if (map.size === 0) return;
			const lines = [...map.entries()].map(([k, v]) => `[${k} x${v.count}] ${v.sample}`);
			assert.fail(`${map.size} distinct bug class(es):\n${lines.join("\n")}`);
		},
	};
}

function randWord(rng: () => number, len: number): string {
	let out = "";
	for (let i = 0; i < len; i += 1) out += rng() < 0.35 ? pick(rng, [...TR_MIXED]) : pick(rng, [...TR_LOWER]);
	return out;
}

function randTrCase(rng: () => number, s: string, allowNfd = true): string {
	let out = "";
	for (const ch of s) {
		if (ch === "i" || ch === "İ" || ch === "I" || ch === "ı") {
			const r = rng();
			if (ch === "ı" || ch === "I") out += r < 0.5 ? "ı" : "I";
			else if (r < 0.4) out += "i";
			else if (r < 0.8) out += "İ";
			else out += allowNfd ? (r < 0.9 ? "i\u0307" : "I\u0307") : "İ";
		} else {
			out += rng() < 0.5 ? ch.toLocaleUpperCase("tr-TR") : ch.toLocaleLowerCase("tr-TR");
		}
	}
	return out;
}

function makeRawEntry(cdName: Buffer, data: Buffer, opts: { lfhName?: Buffer; flags?: number; method?: 0 | 8 } = {}) {
	const method = opts.method ?? 8;
	const comp = method === 8 ? deflateRawSync(data) : data;
	return { cdName, lfhName: opts.lfhName ?? cdName, comp, flags: opts.flags ?? 0x0800, method, crc: crc32(data) >>> 0, compSize: comp.length, uncompSize: data.length };
}

function buildRawZip(entries: ReturnType<typeof makeRawEntry>[]): Buffer {
	const locals: Buffer[] = [];
	const cds: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const lfh = Buffer.alloc(30 + e.lfhName.length);
		lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(e.flags, 6); lfh.writeUInt16LE(e.method, 8);
		lfh.writeUInt16LE(0, 10); lfh.writeUInt16LE(0x0021, 12); lfh.writeUInt32LE(e.crc, 14);
		lfh.writeUInt32LE(e.compSize, 18); lfh.writeUInt32LE(e.uncompSize, 22); lfh.writeUInt16LE(e.lfhName.length, 26);
		e.lfhName.copy(lfh, 30);
		locals.push(lfh, e.comp);

		const cd = Buffer.alloc(46 + e.cdName.length);
		cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(e.flags, 8);
		cd.writeUInt16LE(e.method, 10); cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0x0021, 14); cd.writeUInt32LE(e.crc, 16);
		cd.writeUInt32LE(e.compSize, 20); cd.writeUInt32LE(e.uncompSize, 24); cd.writeUInt16LE(e.cdName.length, 28); cd.writeUInt32LE(offset, 42);
		e.cdName.copy(cd, 46);
		cds.push(cd);
		offset += lfh.length + e.comp.length;
	}
	const cdSize = cds.reduce((acc, b) => acc + b.length, 0);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, ...cds, eocd]);
}

function makeMinimalDocxZip(overrides?: { docXml?: string; stylesXml?: string; settingsXml?: string }): Buffer {
	const files: Array<[string, string]> = [
		["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>'],
		["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
		["word/document.xml", overrides?.docXml ?? '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Merhaba Türkçe araştırma metni örneği</w:t></w:r></w:p></w:body></w:document>'],
		["word/styles.xml", overrides?.stylesXml ?? '<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr/></w:rPrDefault></w:docDefaults></w:styles>'],
		["word/settings.xml", overrides?.settingsXml ?? '<?xml version="1.0" encoding="UTF-8"?><w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:settings>'],
	];
	return buildRawZip(files.map(([name, body]) => makeRawEntry(Buffer.from(name, "utf8"), Buffer.from(body, "utf8"))));
}

function makeBaseIr(overrides: Partial<DocxIr> = {}): DocxIr {
	const base: DocxIr = {
		slug: "temiz-makale-slug",
		title: "Türkçe Akademik Sentez Çalışması",
		metadata: {
			yazar: "Dr. Ayşe Yılmaz", danisman: "Prof. Dr. Mehmet Kaya", kurum: "Örnek Üniversitesi",
			orcid: "0000-0002-1825-0097", etikBeyani: "İlgili etik kurul onayı alınmıştır.",
			cikarCatismasi: "Çıkar çatışması yoktur.", telifFormu: "Telif devir formu onaylanmıştır.", yazarKatkisi: "Tek yazar (%100).",
		},
		abstractTr: "Bu çalışma Türkçe özet metnidir ve akademik kanıt sentezi sunar.",
		keywordsTr: ["sentez", "doğrulama"],
		abstractEn: "This study provides a concise English abstract for evidence synthesis.",
		keywordsEn: ["synthesis", "verification"],
		sections: [{ level: 2, title: "Bulgular", blocks: [{ type: "paragraph", text: "Temel bulgular raporlanmıştır." }] }],
		figures: [], tables: [], prisma: null,
		sources: [{
			index: 1, id: "S1", citekey: "ref1", title: "Örnek Kaynak", authors: ["Yılmaz, A."],
			year: 2025, venue: "Test Dergisi", doi: "10.1000/test.2025.1", arxivId: null,
			pmid: null, url: "https://doi.org/10.1000/test.2025.1", integrity: "clean", channel: "pubmed",
		}],
		cslJson: [], markdownRaw: "# Test\n", provenanceRaw: null, verificationRaw: null,
		paths: { final: "outputs/test.md", provenance: "outputs/test.provenance.md", verification: "outputs/test-verification.md", inventory: "outputs/test-inventory.json" },
	};
	return { ...base, ...overrides, metadata: { ...base.metadata, ...(overrides.metadata ?? {}) } };
}

const xmlToText = (xml: string): string =>
	xml.replace(/<[^>]+>/gu, " ").replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'").replace(/\s+/gu, " ").trim();

test("fuzz 1: computeColumnWidths invariants across 500 seeded trials", () => {
	const SEED = 0x20261201;
	const rng = mulberry32(SEED);
	const totals = [0, 1, 5, 30, 500, 9000, 14000];
	const randText = () => {
		const m = rng();
		if (m < 0.2) return "";
		if (m < 0.35) return randWord(rng, randInt(rng, 1, 6));
		if (m < 0.65) return `${randWord(rng, randInt(rng, 5, 25))} i\u0307ğüşöç`;
		if (m < 0.85) return "Ş".repeat(randInt(rng, 60, 220));
		return "İ".repeat(randInt(rng, 300, 800));
	};

	for (let trial = 0; trial < 500; trial += 1) {
		const colCount = trial < 14 ? 0 : randInt(rng, 0, 30);
		const totalWidth = pick(rng, totals);
		const headers = Array.from({ length: colCount }, randText);
		const rows = Array.from({ length: randInt(rng, 0, 6) }, () => Array.from({ length: colCount }, randText));
		const widths = computeColumnWidths(headers, rows, totalWidth);
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} colCount=${colCount} totalWidth=${totalWidth} widths=${JSON.stringify(widths)}`;

		assert.equal(widths.length, colCount, `length mismatch: ${ctx}`);
		assert.deepEqual(Object.keys(widths), Array.from({ length: colCount }, (_, i) => String(i)), `unexpected keys: ${ctx}`);
		if (colCount === 0) {
			assert.deepEqual(widths, [], ctx);
			continue;
		}
		for (const w of widths) assert.equal(Number.isInteger(w) && Number.isFinite(w) && !Number.isNaN(w), true, `invalid width: ${ctx}`);
		const sum = widths.reduce((a, b) => a + b, 0);
		if (totalWidth <= 0) {
			assert.equal(sum, 0, ctx);
			assert.equal(widths.every((w) => w === 0), true, ctx);
		} else if (totalWidth >= colCount) {
			assert.equal(widths.every((w) => w >= 1), true, `width < 1: ${ctx}`);
			assert.equal(sum, totalWidth, `sum mismatch: ${ctx}`);
		} else {
			assert.equal(widths.every((w) => w >= 0 && w <= 1), true, ctx);
			assert.equal(sum, totalWidth, ctx);
		}
	}
});

test("fuzz 2: bibliography matching invariants across 200 seeded trials", () => {
	const SEED = 0x20261202;
	const rng = mulberry32(SEED);
	const baseTitles = [
		"İstanbul Sağlık Hizmetlerinde Yapay Zekâ Kullanımı ve Etik İlkeler",
		"Türkiye Yükseköğretim Kurumlarında Dijital Dönüşüm Stratejileri",
		"Kırsal Bölgelerde Tele-Tıp Uygulamalarının Klinik Etkinlik Analizi",
		"Büyük Dil Modellerinde Kaynak Doğrulama ve Halüsinasyon Azaltma",
		"İlköğretim Öğrencilerinde Matematik Kaygısı Üzerine Sistematik Derleme",
	];

	for (let trial = 0; trial < 200; trial += 1) {
		const pool: DocxSource[] = Array.from({ length: randInt(rng, 2, 5) }, (_, i) => ({
			index: i + 1, id: `POOL${i + 1}`, citekey: `pool${i + 1}`,
			title: `${pick(rng, baseTitles)}${rng() < 0.5 ? ` ${randWord(rng, 6)}` : ""}`,
			authors: [`Yazar ${i + 1}`], year: 2020 + (i % 6), venue: "Türk Akademi Dergisi",
			doi: rng() < 0.85 ? `10.1000/tr.${trial}.${i}` : null,
			arxivId: rng() < 0.7 ? `240${i}.${String(1000 + trial).padStart(4, "0")}` : null,
			pmid: rng() < 0.75 ? `${31000000 + trial * 10 + i}` : null,
			url: null, integrity: rng() < 0.5 ? "clean" : "retracted", channel: "pubmed",
		}));
		const target = pick(rng, pool);
		const emptyTitle = trial % 4 === 0;
		const queryDoi = rng() < 0.45 && target.doi ? `10.9999/conflict.${trial}` : target.doi;
		const queryPmid = rng() < 0.45 && target.pmid ? `${99000000 + trial}` : target.pmid;
		const queryArxiv = rng() < 0.45 && target.arxivId ? `2599.${String(1000 + trial).padStart(4, "0")}` : target.arxivId;
		const useExplicitId = rng() < 0.5;
		const words = target.title.split(" ");
		const titlePart = emptyTitle ? "" : (rng() < 0.5 ? words.slice(0, Math.max(2, Math.floor(words.length / 2))).join(" ") : randTrCase(rng, target.title, false));

		const segs: string[] = [emptyTitle ? "" : (useExplicitId ? (rng() < 0.5 ? `[${target.id}] ${titlePart}` : `${target.id}: ${titlePart}`) : titlePart)];
		if (emptyTitle && useExplicitId) segs.push(`[${target.id}]`);
		segs.push("Yazar Test", String(target.year ?? 2024));
		if (queryDoi) segs.push(`doi:${queryDoi}`);
		if (queryPmid) segs.push(`pmid:${queryPmid}`);
		if (queryArxiv) segs.push(`arxiv:${queryArxiv}`);
		const item = emptyTitle ? `1. — ${segs.slice(1).join(" — ")}` : `1. ${segs.join(" — ")}`;

		const resolved = resolveBibliographySources([{ level: 2, title: "Kaynakça", blocks: [{ type: "list", ordered: true, items: [item] }] }], pool);
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} item=${JSON.stringify(item)}`;
		assert.equal(resolved.length, 1, ctx);
		const got = resolved[0];
		const matched = pool.find((r) => r.id === got.id);
		if (matched) {
			const eDoi = normalizeDoi(queryDoi), mDoi = normalizeDoi(matched.doi) ?? normalizeDoi(matched.url);
			const ePmid = normalizePmid(queryPmid), mPmid = normalizePmid(matched.pmid) ?? normalizePmid(matched.url);
			const eArxiv = normalizeArxivId(queryArxiv), mArxiv = normalizeArxivId(matched.arxivId) ?? normalizeArxivId(matched.url);
			assert.equal(Boolean(eDoi && mDoi && eDoi !== mDoi), false, `conflicting DOI matched ${matched.id}: ${ctx}`);
			assert.equal(Boolean(ePmid && mPmid && ePmid !== mPmid), false, `conflicting PMID matched ${matched.id}: ${ctx}`);
			assert.equal(Boolean(eArxiv && mArxiv && eArxiv !== mArxiv), false, `conflicting arXiv matched ${matched.id}: ${ctx}`);
			if (emptyTitle && matched.title.trim()) assert.equal(got.title, matched.title.trim(), `empty parsed.title dropped matched.title: ${ctx}`);
		}
	}
});

test("fuzz 3: Turkish parser, figures, and quick-scan-adapter across 200 seeded docs", (t) => {
	const SEED = 0x20261203;
	const rng = mulberry32(SEED);
	const ws = mkdtempSync(join(tmpdir(), "katip-fuzz-tr-"));
	mkdirSync(join(ws, "outputs"), { recursive: true });
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const bugs = createBugCollector();
	const badges: Array<[string, string]> = [
		["DOĞRULANDI", "clean"], ["GERİ ÇEKİLMİŞ", "retracted"], ["YAYIN İÇİ UYARI", "expression_of_concern"],
		["DÜZELTİLMİŞ", "corrected"], ["YENİDEN GEÇERLİ", "reinstated"], ["DENETLENMEDİ", "unknown"],
	];

	for (let trial = 0; trial < 200; trial += 1) {
		const useNfd = trial % 3 === 0;
		const hIntro = randTrCase(rng, "GİRİŞ", useNfd);
		const hSummary = randTrCase(rng, "YÖNETİCİ ÖZETİ", useNfd);
		const hDiscuss = randTrCase(rng, "TARTIŞMA", useNfd);
		const hResults = randTrCase(rng, "SONUÇ LİSTESİ", useNfd);
		const hPrisma = randTrCase(rng, "PRİSMA", useNfd);
		const prismaN = randInt(rng, 10, 999), screenedN = randInt(rng, 5, prismaN), includedN = randInt(rng, 1, screenedN);
		const [badgeRaw, badgeExp] = pick(rng, badges);
		const badge = randTrCase(rng, badgeRaw, useNfd);
		const capFig = `${randTrCase(rng, "ŞEKİL", useNfd)} ${randInt(rng, 1, 9)}.${randInt(rng, 1, 9)}: Dağılım ${randWord(rng, 5)}`;
		const capGraphNum = String(randInt(rng, 1, 9));
		const capGraph = `${randTrCase(rng, "GRAFİK", useNfd)} ${capGraphNum}: Eğilim ${randWord(rng, 5)}`;
		const capTbl = `${randTrCase(rng, "TABLO", useNfd)} ${randInt(rng, 1, 9)}.${randInt(rng, 1, 9)}: Özet ${randWord(rng, 5)}`;
		const slug = `fuzz-tr-${trial}-hizli`;
		const pLabel1 = useNfd ? "Tanımlanan kayıt".normalize("NFD") : "Tanımlanan kayıt";
		const pLabel2 = useNfd ? "Tarama (screened)".normalize("NFD") : "Tarama (screened)";
		const pLabel3 = useNfd ? "Dahil edilen çalışma".normalize("NFD") : "Dahil edilen çalışma";

		const md = [
			`# ${randTrCase(rng, "Hızlı Kaynak Taraması", useNfd)}: ${randWord(rng, 8)}`, "",
			`## ${hSummary}`, `Türkçe özet metni deneme ${trial}.`, "",
			`## ${hIntro}`, `Giriş paragrafı ${capFig} ve ${capTbl}.`, "",
			capGraph, "![Grafik](grafik.png)", "",
			`## ${hResults}`, "| No | Başlık | Yıl | Dergi | Kanal | Kimlik |", "| --- | --- | --- | --- | --- | --- |",
			`| 1 | Türkçe Klinik Çalışma ${trial} | 2024 | Anadolu Tıp | pubmed | https://doi.org/10.1000/qs.${trial} |`, "",
			`## ${hPrisma}`, "| Adım | Sayı |", "| --- | --- |",
			`| ${pLabel1} | ${prismaN} |`, `| ${pLabel2} | ${screenedN} |`, `| ${pLabel3} | ${includedN} |`, "",
			`## ${hDiscuss}`, "Tartışma ve (çelişki: #1) notu.", "",
			"## Kaynakça", `1. Yılmaz, A. Türkçe Klinik Çalışma ${trial}. Anadolu Tıp, 2024. https://doi.org/10.1000/qs.${trial} (bütünlük: ${badge})`, "",
		].join("\n");

		const reportPath = join(ws, "outputs", `${slug}.md`);
		writeFileSync(reportPath, md, "utf8");
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} useNfd=${useNfd}`;
		const ir = parseKatipWorkspace({ workspace: ws, slug, reportPath });
		if (!isQuickScanReport(reportPath, md)) bugs.add("quick-scan-detect", `md header=${JSON.stringify(md.split("\n")[0])} ${ctx}`);
		if (!ir.abstractTr) bugs.add("parser-abstractTr", `heading=${JSON.stringify(hSummary)} ${ctx}`);
		if (ir.prisma?.identified !== prismaN) bugs.add("parser-prisma-identified", `exp=${prismaN} got=${String(ir.prisma?.identified)} label=${JSON.stringify(pLabel1)} ${ctx}`);
		if (ir.prisma?.screened !== screenedN) bugs.add("parser-prisma-screened", `exp=${screenedN} got=${String(ir.prisma?.screened)} label=${JSON.stringify(pLabel2)} ${ctx}`);
		if (ir.prisma?.included_studies !== includedN) bugs.add("parser-prisma-included-nfd", `exp=${includedN} got=${String(ir.prisma?.included_studies)} label=${JSON.stringify(pLabel3)} ${ctx}`);
		if (ir.sources[0]?.integrity !== badgeExp) bugs.add("quick-scan-integrity-badge", `exp=${badgeExp} got=${String(ir.sources[0]?.integrity)} badge=${JSON.stringify(badge)} ${ctx}`);

		const pGraph = parseCaptionLine(capGraph, "figure");
		if (!pGraph || pGraph.explicitNumber !== Number(capGraphNum)) bugs.add("figures-nfd-grafik", `cap=${JSON.stringify(capGraph)} got=${JSON.stringify(pGraph)} ${ctx}`);
		if (!isFigureOrCaptionStart(capGraph)) bugs.add("figures-isFigureStart-nfd-grafik", `cap=${JSON.stringify(capGraph)} ${ctx}`);

		const pFigDec = parseCaptionLine(capFig, "figure");
		if (pFigDec && /^\d+\s*:/u.test(pFigDec.caption)) bugs.add("figures-decimal-sekil-split", `input=${JSON.stringify(capFig)} got=${JSON.stringify(pFigDec)} ${ctx}`);
		const pTblDec = parseCaptionLine(capTbl, "table");
		if (pTblDec && /^\d+\s*:/u.test(pTblDec.caption)) bugs.add("figures-decimal-tablo-split", `input=${JSON.stringify(capTbl)} got=${JSON.stringify(pTblDec)} ${ctx}`);
		if (assignFigureAndTableNumbers(ir.sections, Boolean(ir.prisma)).figures.length === 0) bugs.add("figures-empty", ctx);
		if (!synthesizeQuickScanVerification("- Verification: **PASS**\n- Bulunan / eşiği geçen: 1/1\n")?.includes("PASS")) bugs.add("quick-scan-verify", ctx);
		if (!rewriteQuickScanCitations("(#1)").includes("[1]")) bugs.add("quick-scan-cite-rewrite", ctx);
		assert.equal(Array.isArray(parseQuickScanSources(ir.sections, [])), true, ctx);
	}
	bugs.assertEmpty();
});

test("fuzz 4: ooxml-fields decimal cross-ref guard across 300 seeded sentences", () => {
	const SEED = 0x20261204;
	const rng = mulberry32(SEED);
	const trSuffixes = ["", "'de", "'da", "'te", "’nin", "’nde", "’e", "’a", "’teki", "’deki"];
	const bugs = createBugCollector();

	for (let trial = 0; trial < 300; trial += 1) {
		const isTable = rng() < 0.5;
		const useNfd = trial % 10 === 0 && !isTable;
		const x = randInt(rng, 1, 9), y = randInt(rng, 1, 9), z = randInt(rng, 1, 9);
		const labelRaw = isTable ? pick(rng, ["Tablo", "TABLO", "tablo"]) : (useNfd ? "Şeki\u0307l" : pick(rng, ["Şekil", "ŞEKİL", "Şekİl", "şekil"]));
		const suf = pick(rng, trSuffixes);
		const explicitDecimal = rng() < 0.5;
		const intBm = isTable ? `tbl_${x}` : `fig_${x}`, decBm = isTable ? `tbl_${x}_${y}` : `fig_${x}_${y}`;
		const targets: CrossReferenceTargets = isTable
			? { tables: [{ number: x, bookmarkId: intBm }, ...(explicitDecimal ? [{ number: x * 10 + y, key: `${x}.${y}`, bookmarkId: decBm }] : [])] }
			: { figures: [{ number: x, bookmarkId: intBm }, ...(explicitDecimal ? [{ number: x * 10 + y, key: `${x}.${y}`, bookmarkId: decBm }] : [])] };

		const decRef = `${labelRaw} ${x}.${y}${suf}`, triRef = `${labelRaw} ${x}.${y}.${z}${suf}`, intRef = `${labelRaw} ${x}${suf}`;
		const wrapped = rng() < 0.5
			? `(${decRef}; ${triRef}) ancak ${intRef} ve \`${intRef}\` ile [${intRef}](https://example.org/${x}).`
			: `Önce [${decRef}] ardından ${triRef}, ayrıca ${intRef} incelenmiştir.`;

		const tokens = tokenizeCrossReferences(wrapped, targets);
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} explicitDecimal=${explicitDecimal} useNfd=${useNfd} text=${JSON.stringify(wrapped)}`;
		assert.equal(tokens.map((tok) => tok.text).join(""), wrapped, `lossy tokenization: ${ctx}`);
		assert.equal(buildCrossReferenceRuns(wrapped, targets).length >= 1, true, ctx);

		let pos = 0;
		const refs: Array<{ key?: string; bookmarkId: string; text: string; start: number; end: number }> = [];
		for (const tok of tokens) {
			if (tok.type === "ref") refs.push({ key: tok.key, bookmarkId: tok.bookmarkId, text: tok.text, start: pos, end: pos + tok.text.length });
			pos += tok.text.length;
		}
		for (const r of refs) {
			const after = wrapped.slice(r.end);
			if (/^\.\d/u.test(after)) bugs.add("decimal-truncated-link", `ref=${JSON.stringify(r.text)} followedBy=${JSON.stringify(after.slice(0, 6))} bm=${r.bookmarkId} ${ctx}`);
			if (r.text.includes(`${x}.${y}.${z}`)) bugs.add("multi-dot-linked", `ref=${JSON.stringify(r.text)} bm=${r.bookmarkId} ${ctx}`);
			if (r.key === undefined && r.text.includes(`${x}.${y}`)) bugs.add("decimal-linked-to-int", `ref=${JSON.stringify(r.text)} bm=${r.bookmarkId} ${ctx}`);
		}
		if (explicitDecimal && !useNfd && !refs.some((r) => r.key === `${x}.${y}` && r.bookmarkId === decBm)) {
			bugs.add("explicit-decimal-missed", `refs=${JSON.stringify(refs)} ${ctx}`);
		}
		if (!useNfd && !refs.some((r) => r.key === undefined && r.bookmarkId === intBm)) {
			bugs.add("integer-ref-missed", `refs=${JSON.stringify(refs)} ${ctx}`);
		}
		if (useNfd && !refs.some((r) => r.bookmarkId === intBm)) {
			bugs.add("nfd-sekil-missed", `refs=${JSON.stringify(refs)} ${ctx}`);
		}
	}
	bugs.assertEmpty();
});

test("fuzz 5: KAEÜ & yok-tez exporters across 150 random thesis IRs", async (t) => {
	const SEED = 0x20261205;
	const rng = mulberry32(SEED);
	const tmp = mkdtempSync(join(tmpdir(), "katip-fuzz-kaeu-"));
	t.after(() => rmSync(tmp, { recursive: true, force: true }));
	const kaeuProfile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });
	const yokProfile = loadDocxProfile({ profile: "yok-varsayilan", appRoot: APP_ROOT });
	const monthsTr = ["OCAK", "ŞUBAT", "MART", "NİSAN", "MAYIS", "HAZİRAN", "TEMMUZ", "AĞUSTOS", "EYLÜL", "EKİM", "KASIM", "ARALIK"];
	const phdTokens = ["Doktora", "DOKTORA", "Doktora Tezi", "Ph.D.", "PhD"];
	const mscTokens = ["Yüksek Lisans", "YÜKSEK LİSANS", "M.Sc."];
	const bugs = createBugCollector();

	for (let trial = 0; trial < 150; trial += 1) {
		const isPhd = rng() < 0.5;
		const degTok = pick(rng, isPhd ? phdTokens : mscTokens);
		const useThesisMeta = rng() < 0.6, splitKurum = rng() < 0.55, useCanonical = rng() < 0.65;
		const instName = `Fen${trial} Bilimleri Enstitüsü`, deptName = `Bilişim${trial} Anabilim Dalı`;
		const monthIdx = randInt(rng, 0, 11), year = String(randInt(rng, 2021, 2026));
		const isoDate = `${year}-${String(monthIdx + 1).padStart(2, "0")}-15`;
		const wideCols = randInt(rng, 2, 7);
		const sections: DocxSection[] = useCanonical
			? [
					{ level: 1, title: randTrCase(rng, "GİRİŞ", false), blocks: [{ type: "paragraph", text: `Giriş metni ${trial}.` }] },
					{ level: 1, title: randTrCase(rng, "GENEL BİLGİLER", false), blocks: [{ type: "paragraph", text: "Kavramsal zemin." }] },
					{ level: 1, title: randTrCase(rng, "GEREÇ VE YÖNTEM", false), blocks: [{ type: "figure", number: 1, caption: "Akış", imagePath: "", bookmarkId: "katip_sekil_1" }] },
					{ level: 1, title: randTrCase(rng, "BULGULAR", false), blocks: [{ type: "table", number: 1, caption: "Sonuçlar", headers: Array.from({ length: wideCols }, (_, i) => `Sütun ${i + 1}`), rows: [Array.from({ length: wideCols }, (_, i) => `Değer ${i}`)], wide: wideCols >= 5, bookmarkId: "katip_tablo_1" }] },
					{ level: 1, title: randTrCase(rng, "TARTIŞMA VE SONUÇ", false), blocks: [{ type: "paragraph", text: "Tablo 4.1 ve Şekil 3.1 tartışıldı." }] },
				]
			: [
					{ level: 2, title: randTrCase(rng, "GİRİŞ", false), blocks: [{ type: "paragraph", text: "Kısa giriş." }] },
					{ level: 2, title: randTrCase(rng, "SONUÇ", false), blocks: [{ type: "paragraph", text: "Kısa sonuç." }] },
				];
		const ir = makeBaseIr({
			slug: `tez-fuzz-${trial}`, title: `Türkçe Tez Başlığı ${trial}`, thesisMode: true,
			metadata: {
				yazar: `Öğr. Gör. İrem Şahin ${trial}`, danisman: `Prof. Dr. Ömer Gök ${trial}`,
				kurum: splitKurum ? `Kırşehir Ahi Evran Üniversitesi / ${instName} / ${deptName}` : "Kırşehir Ahi Evran Üniversitesi",
				...(useThesisMeta ? {} : { derece: degTok, yil: year, ay: monthsTr[monthIdx] }),
			},
			...(useThesisMeta ? { thesisMeta: { university: "Kırşehir Ahi Evran Üniversitesi", institute: instName, department: deptName, degree: degTok, date: isoDate } } : {}),
			sections,
		});
		const outPath = join(tmp, `out-${trial}.docx`);
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} isPhd=${isPhd} deg=${JSON.stringify(degTok)} splitKurum=${splitKurum} useThesisMeta=${useThesisMeta} canonical=${useCanonical}`;
		if (trial < 120) {
			const res = await exportKaeuDocx({ ir, outPath, profile: kaeuProfile, citationStyle: "vancouver", locale: "tr-TR", pluginId: "kaeu" });
			assert.equal(res.validation.ok, true, `KAEÜ invalid DOCX: ${res.validation.errors.join("; ")} ${ctx}`);
			const { entries } = await readZipEntriesFast(readFileSync(outPath), ["word/document.xml"]);
			const text = xmlToText(entries.get("word/document.xml") ?? "");
			if (isPhd && text.includes("YÜKSEK LİSANS TEZİ")) bugs.add("kaeu-doktora-wrong-label", ctx);
			if (isPhd && !text.includes("DOKTORA TEZİ")) bugs.add("kaeu-doktora-missing-label", ctx);
			if (!isPhd && !text.includes("YÜKSEK LİSANS TEZİ")) bugs.add("kaeu-msc-missing-label", ctx);
			if ((splitKurum || useThesisMeta) && (text.includes("[Enstitü Adı]") || text.includes("[Anabilim Dalı]"))) bugs.add("kaeu-kurum-placeholder", ctx);
			if (useThesisMeta && !text.includes(`${monthsTr[monthIdx]}/${year}`)) bugs.add("kaeu-date-mismatch", `iso=${isoDate} ${ctx}`);
			if (useCanonical && (!text.includes("1. GİRİŞ") || !text.includes("5. TARTIŞMA VE SONUÇ"))) bugs.add("kaeu-canonical-chapter-miss", ctx);
			if (!useCanonical && /4\.\d+\.\s*Sonuç/iu.test(text)) bugs.add("kaeu-sonuc-misclassified-ch4", ctx);
		} else {
			const res = await exportYokTezDocx({ ir, outPath, profile: yokProfile, thesisMode: true, citationStyle: "apa", locale: "tr-TR" });
			assert.equal(res.validation.ok, true, `yok-tez invalid DOCX: ${res.validation.errors.join("; ")} ${ctx}`);
		}
	}
	bugs.assertEmpty();
});

test("fuzz 6: preflight blind-review leakage and redaction across 150 seeded IRs", () => {
	const SEED = 0x20261206;
	const rng = mulberry32(SEED);
	const fields = ["etikBeyani", "cikarCatismasi", "telifFormu", "konu", "slug"] as const;
	const bugs = createBugCollector();

	for (let trial = 0; trial < 150; trial += 1) {
		const secretAuthor = `GizliYazar${trial}${pick(rng, ["İrem", "Şafak", "Çağlar", "Özge"])}`;
		const secretInst = trial % 15 === 0 ? `Sır-Kurum${trial}` : `SırKurum${trial}Lab`;
		const targetField = pick(rng, fields);
		const token = rng() < 0.5 ? secretAuthor : secretInst;
		const injected = targetField === "slug"
			? `calisma-${foldTurkish(token)}-2026`
			: `Bu beyan ${randTrCase(rng, token, false)} tarafından hazırlanmıştır.`;

		const cleanIr = makeBaseIr({
			slug: `anonim-calisma-${trial}`,
			metadata: {
				yazar: `Dr. ${secretAuthor}`, kurum: secretInst, etikBeyani: "İlgili kurul onayı alınmıştır.",
				cikarCatismasi: "Çıkar çatışması yoktur.", telifFormu: "Telif formu onaylanmıştır.",
				yazarKatkisi: "Tek yazar.", konu: "Akademik kanıt sentezi",
			},
		});
		const leakedIr = makeBaseIr({
			...cleanIr,
			slug: targetField === "slug" ? injected : cleanIr.slug,
			metadata: { ...cleanIr.metadata, ...(targetField !== "slug" ? { [targetField]: injected } : {}) },
		});
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} field=${targetField} token=${JSON.stringify(token)} injected=${JSON.stringify(injected)}`;
		if (!runDergiparkPreflight(cleanIr, { blindReview: true }).readyForBlindReview) bugs.add("clean-ir-false-positive", ctx);
		if (runDergiparkPreflight(leakedIr, { blindReview: true }).readyForBlindReview) bugs.add(`leak-missed-${targetField}`, ctx);
		const redacted = createBlindReviewIr(leakedIr);
		if (!runDergiparkPreflight(redacted.ir, { blindReview: true }).readyForBlindReview) bugs.add("redacted-ir-still-fails", ctx);
		if (JSON.stringify({ slug: redacted.ir.slug, meta: redacted.ir.metadata }).includes(token)) bugs.add("redacted-ir-retains-secret", ctx);
	}
	bugs.assertEmpty();
});

test("fuzz 7: zip-fast & ooxml across 200 fuzzed ZIPs and XML/lang payloads", async () => {
	const SEED = 0x20261207;
	const rng = mulberry32(SEED);
	const baseZip = makeMinimalDocxZip();
	const bugs = createBugCollector();

	for (let trial = 0; trial < 200; trial += 1) {
		const mod = trial % 6;
		let kind = "truncate";
		let buf: Buffer;
		if (mod === 0) {
			buf = baseZip.subarray(0, randInt(rng, 0, baseZip.length - 1));
		} else if (mod === 1) {
			kind = "bitflip"; buf = Buffer.from(baseZip);
			for (let f = 0; f < randInt(rng, 1, 5); f += 1) buf[randInt(rng, 0, buf.length - 1)] ^= 1 << randInt(rng, 0, 7);
		} else if (mod === 2) {
			kind = "bad-offset"; buf = Buffer.from(baseZip);
			const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
			if (eocd >= 0) buf.writeUInt32LE(randInt(rng, 0, 0x00ffffff), eocd + (rng() < 0.5 ? 16 : 12));
		} else if (mod === 3) {
			kind = "lfh-cd-mismatch";
			buf = buildRawZip([makeRawEntry(Buffer.from("safe.txt"), Buffer.from("payload"), { lfhName: Buffer.from("../evil.txt") })]);
		} else if (mod === 4) {
			kind = "traversal";
			const evil = pick(rng, ["../evil.xml", "a/../../b.xml", "..\\win.xml", "/etc/passwd", "C:\\evil.txt", "__proto__/x.xml", "a\0b.xml"]);
			buf = buildRawZip([makeRawEntry(Buffer.from(evil, "utf8"), Buffer.from("x"))]);
		} else {
			kind = "cp437";
			buf = buildRawZip([makeRawEntry(Buffer.from([0x61, 0x87, 0x2e, 0x74, 0x78, 0x74]), Buffer.from("merhaba"), { flags: 0 })]);
		}
		const ctx = `seed=0x${SEED.toString(16)} trial=${trial} kind=${kind}`;
		let readErr: unknown = null;
		let readRes: Awaited<ReturnType<typeof readZipEntriesFast>> | null = null;
		try { readRes = await readZipEntriesFast(buf, ["safe.txt", "word/document.xml"]); } catch (err) {
			readErr = err;
			if (err instanceof RangeError || err instanceof TypeError || !(err instanceof Error)) bugs.add("zip-read-uncaught", `${String(err)} ${ctx}`);
		}
		if (kind === "traversal" && !readErr) bugs.add("zip-traversal-accepted", ctx);
		if (kind === "lfh-cd-mismatch" && !readErr) bugs.add("zip-lfh-cd-mismatch-accepted", `CD=safe.txt LFH=../evil.txt ${ctx}`);
		if (kind === "cp437" && readRes && ![...readRes.fileNames].some((n) => n.includes("ç"))) {
			bugs.add("zip-cp437-latin1-misdecode", `0x87 decoded as ${JSON.stringify([...readRes.fileNames])} (expected ç) ${ctx}`);
		}
		try { await patchZipEntriesFast(buf, new Map([["word/settings.xml", (raw) => raw]])); } catch (err) {
			if (err instanceof RangeError || err instanceof TypeError || !(err instanceof Error)) bugs.add("zip-patch-uncaught", `${String(err)} ${ctx}`);
		}
	}

	for (const lang of ['tr-TR" x="<bad>', "en-US<tag/>", "tr-TR&amp;x", 'tr-TR" w:bidi="ar-SA', "tr-TR"]) {
		const processed = await postProcessDocxBuffer(baseZip, { updateFields: true, lang });
		const val = await validateDocxBuffer(processed.buffer);
		const stylesXml = loadZip(processed.buffer).file("word/styles.xml")?.text() ?? "";
		if (lang !== "tr-TR" && val.ok && stylesXml.includes(`w:val="${lang}"`)) bugs.add("ooxml-unescaped-lang-accepted", `lang=${JSON.stringify(lang)}`);
		else if (lang !== "tr-TR" && !val.ok) bugs.add("ooxml-lang-breaks-xml", `lang=${JSON.stringify(lang)} err=${val.errors.join("; ")}`);
	}
	for (const payload of ["<w:t>raw <unclosed & bad</w:t>", "<w:t>&#x11F;&#304;&#x15E; geçerli türkçe metin uzunca</w:t>", "<w:t>&#xD800; surrogate test metni uzun</w:t>"]) {
		const val = await validateDocxBuffer(makeMinimalDocxZip({ docXml: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r>${payload}</w:r></w:p></w:body></w:document>` }));
		if (payload.includes("raw <unclosed") && val.ok) bugs.add("ooxml-malformed-xml-accepted", payload);
	}
	bugs.assertEmpty();
});

test("fuzz 8: Python render_dergipark.py _tr_lower/_fold_tr/_CROSS_REF_RE/blind check", () => {
	const pyScript = String.raw`
import importlib.util, json, random, tempfile, unicodedata, zipfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("rdp", r"extensions/docx-export/plugins/dergipark/render_dergipark.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
rng = random.Random(0x20261208)
failures = []
pool = "abcçdefgğhıijklmnoöprsştuüvyzİIŞĞÖÜÇ"
for trial in range(200):
    s = "".join(rng.choice(pool) for _ in range(rng.randint(3, 18)))
    nfd, nfc = unicodedata.normalize("NFD", s), unicodedata.normalize("NFC", s)
    if "\u0307" in mod._tr_lower(nfd) or "\u0307" in mod._fold_tr(nfd):
        failures.append(f"combining dot leaked trial={trial} s={s!r}")
    if mod._fold_tr(nfd) != mod._fold_tr(nfc):
        failures.append(f"NFD/NFC fold mismatch trial={trial}")
if mod._tr_lower("İ") != "i" or mod._tr_lower("I") != "ı":
    failures.append("basic _tr_lower İ/I failed")
for trial in range(200):
    lbl = rng.choice(["Tablo", "TABLO", "tablo", "Şekil", "ŞEKİL", "Şekİl", "şekil"])
    x, y, z = rng.randint(1, 9), rng.randint(1, 9), rng.randint(1, 9)
    suf = rng.choice(["", "'de", "'da", "’nin", "’e", "’teki"])
    sent = f"({lbl} {x}.{y}{suf}; {lbl} {x}.{y}.{z}{suf}) ve {lbl} {x}{suf}"
    hits = [m.group(2) for m in mod._CROSS_REF_RE.finditer(sent)]
    if hits != [str(x)]:
        failures.append(f"_CROSS_REF_RE trial={trial} sent={sent!r} hits={hits!r}")
with tempfile.TemporaryDirectory() as td:
    for trial in range(5):
        ta, ti, ts = f"GizliPyYazar{trial}", f"GizliPyKurum{trial}", f"gizlipyslug{trial}"
        ir = {"slug": ts, "title": "Kör Hakemlik Test Başlığı", "metadata": {"yazar": ta, "kurum": ti, "etikBeyani": f"{ta} {ti} etik", "cikarCatismasi": f"{ti} yok", "yazarKatkisi": f"{ta} %100", "telifFormu": f"{ta} telif", "konu": f"{ti} konu"}, "abstractTr": "Türkçe özet.", "abstractEn": "English abstract.", "sections": [{"level": 2, "title": "GİRİŞ", "blocks": [{"type": "paragraph", "text": "Metin."}]}], "sources": []}
        out = Path(td) / f"blind-{trial}.docx"
        mod.build_dergipark_docx(ir, out, Path(td) / "prisma.png", strip_metadata=True)
        with zipfile.ZipFile(out) as zf:
            xml = zf.read("word/document.xml").decode("utf-8", "replace")
            core = zf.read("docProps/core.xml").decode("utf-8", "replace") if "docProps/core.xml" in zf.namelist() else ""
            for secret in (ta, ti, ts):
                if secret in xml or secret in core:
                    failures.append(f"blind DOCX leaked {secret!r} trial={trial}")
print(json.dumps({"failures": failures}, ensure_ascii=False))
`;
	const raw = execFileSync("python", ["-B", "-c", pyScript], { encoding: "utf8", timeout: 10000 });
	const parsed = JSON.parse(raw.trim()) as { failures: string[] };
	assert.equal(parsed.failures.length, 0, parsed.failures.slice(0, 8).join("\n"));
});
