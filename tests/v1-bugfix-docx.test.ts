import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import JSZip from "jszip";

import { isFigureOrCaptionStart } from "../src/docx/figures.js";
import { postProcessDocxBuffer, validateDocxBuffer } from "../src/docx/ooxml.js";
import {
	buildCrossReferenceRuns,
	tokenizeCrossReferences,
	type CrossReferenceTargets,
} from "../src/docx/ooxml-fields.js";
import { checkDergiparkRuntime } from "../src/docx/plugins/dergipark/runtime.js";
import { exportKaeuDocx } from "../src/docx/plugins/yok-tez/kaeu.js";
import { createBlindReviewIr } from "../src/docx/preflight.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import type { DocxIr } from "../src/docx/types.js";
import { patchZipEntriesFast, readZipEntriesFast } from "../src/docx/zip-fast.js";

const APP_ROOT = process.cwd();
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

interface RawZipSpec {
	name: string;
	data: string | Buffer;
	method?: 0 | 8;
	hostOs?: number;
	extAttr?: number;
}

function buildRawZip(entries: RawZipSpec[], opts: { suffix?: Buffer; comment?: string } = {}): Buffer {
	const comment = Buffer.from(opts.comment ?? "", "latin1");
	const suffix = opts.suffix ?? Buffer.alloc(0);
	const localParts: Buffer[] = [];
	const cdParts: Buffer[] = [];
	let off = 0;

	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const plain = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, "utf8");
		const method = e.method ?? 8;
		const comp = method === 0 ? plain : deflateRawSync(plain, { level: 6 });
		const crc = crc32(plain) >>> 0;
		const verMadeBy = ((e.hostOs ?? 0) << 8) | 20;

		const lfh = Buffer.alloc(30 + nameBuf.length);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(method === 0 ? 10 : 20, 4);
		lfh.writeUInt16LE(0x0800, 6);
		lfh.writeUInt16LE(method, 8);
		lfh.writeUInt16LE(0, 10);
		lfh.writeUInt16LE(0x0021, 12);
		lfh.writeUInt32LE(crc, 14);
		lfh.writeUInt32LE(comp.length, 18);
		lfh.writeUInt32LE(plain.length, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(lfh, 30);

		const cd = Buffer.alloc(46 + nameBuf.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(verMadeBy, 4);
		cd.writeUInt16LE(method === 0 ? 10 : 20, 6);
		cd.writeUInt16LE(0x0800, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt16LE(0, 12);
		cd.writeUInt16LE(0x0021, 14);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(comp.length, 20);
		cd.writeUInt32LE(plain.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(e.extAttr ?? 0, 38);
		cd.writeUInt32LE(off, 42);
		nameBuf.copy(cd, 46);

		localParts.push(lfh, comp);
		cdParts.push(cd);
		off += lfh.length + comp.length;
	}

	const cdBuf = Buffer.concat(cdParts);
	const eocd = Buffer.alloc(22 + comment.length);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(off, 16);
	eocd.writeUInt16LE(comment.length, 20);
	comment.copy(eocd, 22);
	return Buffer.concat([...localParts, cdBuf, eocd, suffix]);
}

function makeMinimalDocx(
	docXml: string,
	settingsXml = `<w:settings ${W_NS}><w:updateFields w:val="true"/></w:settings>`,
	stylesXml = `<w:styles ${W_NS}/>`,
): Buffer {
	return buildRawZip([
		{ name: "[Content_Types].xml", data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
		{ name: "_rels/.rels", data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' },
		{ name: "word/document.xml", data: docXml },
		{ name: "word/settings.xml", data: settingsXml },
		{ name: "word/styles.xml", data: stylesXml },
	]);
}

function makeSampleIr(overrides: Partial<DocxIr> = {}): DocxIr {
	return {
		slug: "bugfix-sample",
		title: "Türkçe Başlık — Ali Yılmaz",
		metadata: { yazar: "Ali Yılmaz", kurum: "KAEÜ", danisman: "Prof. Dr. Örnek", orcid: "0000-0002-1825-0097" },
		thesisMeta: { university: "KAEÜ", author: "Ali Yılmaz" },
		abstractTr: "Bu özet metni yeterince uzun Türkçe içerik barındırmaktadır.",
		abstractEn: "This abstract contains sample English text.",
		keywordsTr: ["yapay zekâ", "Ali Yılmaz"],
		keywordsEn: ["ai"],
		sections: [
			{
				level: 2,
				title: "1. Giriş",
				blocks: [
					{ type: "subheading", level: 3, text: "1.1 Alt Başlık" },
					{ type: "subheading", level: 4, text: "1.1.1 Üçüncü Düzey Başlık" },
					{ type: "paragraph", text: "Normal metin ve **kalın** ifade." },
				],
			},
		],
		figures: [{ number: 1, caption: "Şekil 1 Ali Yılmaz", imagePath: "", bookmarkId: "katip_sekil_1", sectionTitle: "1. Giriş" }],
		tables: [{ number: 1, caption: "Tablo 1 Ali Yılmaz", wide: false, bookmarkId: "katip_tablo_1", sectionTitle: "1. Giriş" }],
		prisma: null,
		sources: [
			{
				index: 1,
				id: "R1",
				citekey: "ref1",
				title: "Original Source Title",
				authors: ["Yılmaz, A."],
				year: 2024,
				venue: "Test Journal",
				doi: "10.1000/test",
				arxivId: null,
				pmid: null,
				url: null,
				integrity: "clean",
				channel: null,
			},
		],
		cslJson: [{ id: "ref1", type: "article-journal", title: "Original Source Title", author: [{ family: "Yılmaz", given: "Ali" }] }],
		formattedBibliography: [{ index: 1, citekey: "ref1", text: "Yılmaz, A. (2024)." }],
		integrityReport: { summary: { total: 1, verified: 1 }, results: [{ citekey: "ref1", status: "verified" }], notes: ["ok"] },
		markdownRaw: "# Başlık",
		provenanceRaw: null,
		verificationRaw: null,
		paths: {
			final: "/ws/outputs/bugfix-sample.md",
			provenance: "/ws/outputs/provenance.json",
			verification: "/ws/outputs/verification.json",
			inventory: "/ws/outputs/inventory.json",
		},
		...overrides,
	};
}

describe("v1 bugfix regressions: DOCX pipeline (BUG-DOCX-1..12)", () => {
	it("BUG-DOCX-1: KAEÜ Heading1/2/3 styles and runs enforce black color, font, and configured sizes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-docx1-"));
		try {
			const outPath = join(dir, "kaeu.docx");
			const profile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });
			await exportKaeuDocx({
				ir: makeSampleIr(),
				outPath,
				profile,
				citationStyle: "vancouver",
				locale: "tr-TR",
			});
			const { entries } = await readZipEntriesFast(readFileSync(outPath), ["word/styles.xml", "word/document.xml"]);
			const stylesXml = entries.get("word/styles.xml") ?? "";
			const docXml = entries.get("word/document.xml") ?? "";

			const expectedSz: Record<string, string> = {
				Heading1: String(Math.round(profile.font.heading1SizePt * 2)),
				Heading2: String(Math.round(profile.font.heading2SizePt * 2)),
				Heading3: String(Math.round(profile.font.heading3SizePt * 2)),
			};

			for (const [styleId, sz] of Object.entries(expectedSz)) {
				const styleMatches = [...stylesXml.matchAll(new RegExp(`<w:style[^>]*w:styleId="${styleId}"[\\s\\S]*?<\\/w:style>`, "gu"))];
				assert.equal(styleMatches.length, 1, `${styleId} should appear once in styles.xml`);
				const styleDef = styleMatches[0][0];
				assert.doesNotMatch(styleDef, /2E74B5|1F4D78/iu, `${styleId} must not keep default blue color`);
				assert.match(styleDef, /<w:color w:val="000000"\/>/u, `${styleId} style should set black`);
				assert.match(styleDef, new RegExp(`<w:sz w:val="${sz}"\\/>`, "u"), `${styleId} style size mismatch`);

				const paraMatch = new RegExp(`<w:p><w:pPr><w:pStyle w:val="${styleId}"\\/>[\\s\\S]*?<\\/w:p>`, "u").exec(docXml);
				assert.ok(paraMatch, `Expected at least one ${styleId} paragraph in document.xml`);
				const runPr = /<w:r><w:rPr>([\s\S]*?)<\/w:rPr>/u.exec(paraMatch[0])?.[1] ?? "";
				assert.match(runPr, /<w:color w:val="000000"\/>/u, `${styleId} run must explicitly set black`);
				assert.match(runPr, new RegExp(`<w:sz w:val="${sz}"\\/>`, "u"), `${styleId} run must explicitly set sz=${sz}`);
				assert.match(runPr, /<w:rFonts\b/u, `${styleId} run must explicitly set rFonts`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-DOCX-2: exportLiteraturDocx isolates dergipark even when a stale prisma.png already exists", async (t) => {
		const runtime = checkDergiparkRuntime(APP_ROOT);
		if (!runtime.ok) {
			t.skip(`DergiPark runtime unavailable: ${runtime.installHint ?? "missing python deps"}`);
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-docx2-"));
		const prevNoBytecode = process.env.PYTHONDONTWRITEBYTECODE;
		process.env.PYTHONDONTWRITEBYTECODE = "1";
		try {
			mkdirSync(join(dir, "outputs"), { recursive: true });
			const stalePng = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
				"base64",
			);
			const prismaPath = join(dir, "outputs", "prisma-race-prisma.png");
			writeFileSync(prismaPath, stalePng);

			const ir = makeSampleIr({
				slug: "prisma-race",
				prisma: {
					identified: 80,
					duplicates: 10,
					screened: 70,
					excluded_title_abstract: 50,
					reports_sought: 20,
					not_retrieved: 2,
					assessed_fulltext: 18,
					excluded_fulltext: 10,
					included_studies: 8,
					included_reports: 8,
				},
			});
			const run = await exportLiteraturDocx({
				workspace: dir,
				slug: "prisma-race",
				ir,
				formats: ["dergipark", "yok-tez"],
				appRoot: APP_ROOT,
				outDir: "outputs",
			});
			assert.deepEqual(run.errors, []);

			const freshBytes = readFileSync(prismaPath);
			assert.ok(freshBytes.length > stalePng.length, "dergipark should regenerate fresh PRISMA PNG");

			const yokZip = await JSZip.loadAsync(readFileSync(join(dir, "outputs", "prisma-race-yok-tez.docx")));
			const mediaEntry = Object.keys(yokZip.files).find((k) => k.startsWith("word/media/"));
			assert.ok(mediaEntry, "yok-tez DOCX should embed PRISMA media");
			const embedded = await yokZip.file(mediaEntry)!.async("nodebuffer");
			assert.equal(embedded.equals(freshBytes), true, "yok-tez must embed freshly generated PRISMA PNG, not stale sentinel");
		} finally {
			if (prevNoBytecode === undefined) delete process.env.PYTHONDONTWRITEBYTECODE;
			else process.env.PYTHONDONTWRITEBYTECODE = prevNoBytecode;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-DOCX-3: scanDocumentXml does not skip text glued to comment/CDATA/PI/bookmarkStart", async () => {
		const samples = [
			`<w:document ${W_NS}><w:body><w:p><w:r><w:t><!-- c -->Türkçe uzun metin örneği burada yer alır</w:t></w:r></w:p></w:body></w:document>`,
			`<w:document ${W_NS}><w:body><w:p><w:r><w:t><![CDATA[abc]]>Türkçe uzun metin örneği burada yer alır</w:t></w:r></w:p></w:body></w:document>`,
			`<w:document ${W_NS}><w:body><w:p><w:r><w:t><?pi x?>Türkçe uzun metin örneği burada yer alır</w:t></w:r></w:p></w:body></w:document>`,
			`<w:document ${W_NS}><w:body><w:p><w:bookmarkStart w:id="0" w:name="b"/>Türkçe uzun metin örneği burada yer alır</w:p></w:body></w:document>`,
		];
		for (const xml of samples) {
			const res = await validateDocxBuffer(makeMinimalDocx(xml));
			assert.equal(res.ok, true, `Expected valid docx for ${xml}: ${res.errors.join("; ")}`);
			assert.equal(res.turkishCharsPresent, true);
		}
	});

	it("BUG-DOCX-4: scanDocumentXml handles attr <!--, ETag spaces, tracked changes, entity lengths, whitespace, and <w:body attr/>", async () => {
		const attrComment = await validateDocxBuffer(
			makeMinimalDocx(
				`<w:document ${W_NS} w:x="<!--"><w:body><w:p><w:r><w:t>Ali'nin Türkçe uzun metin örneği burada</w:t></w:r></w:p><!-- end --></w:body></w:document>`,
			),
		);
		assert.equal(attrComment.ok, true, attrComment.errors.join("; "));
		assert.equal(attrComment.turkishCharsPresent, true);

		const bodySpace = await validateDocxBuffer(
			makeMinimalDocx(`<w:document ${W_NS}><w:body><w:p><w:r><w:t>Türkçe uzun paragraf metni burada mevcut</w:t></w:r></w:p></w:body ></w:document>`),
		);
		assert.equal(bodySpace.ok, true, bodySpace.errors.join("; "));

		const instrSpace = await validateDocxBuffer(
			makeMinimalDocx(
				`<w:document ${W_NS}><w:body><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> SEQ Tablo </w:instrText ></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1 Türkçe metin</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:body></w:document>`,
			),
		);
		assert.equal(instrSpace.ok, true, instrSpace.errors.join("; "));
		assert.equal(instrSpace.seqFieldCount, 1);

		const instrMixed = await validateDocxBuffer(
			makeMinimalDocx(
				`<w:document ${W_NS}><w:body>` +
					`<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> SEQ Tablo </w:instrText ></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
					`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Türkçe Başlık Metni Burada</w:t></w:r></w:p>` +
					`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>hücre</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
					`<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF Tablo_1 </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Tablo 1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
					`</w:body></w:document>`,
			),
		);
		assert.equal(instrMixed.ok, true, instrMixed.errors.join("; "));
		assert.equal(instrMixed.headingCount, 1);
		assert.equal(instrMixed.tableCount, 1);
		assert.equal(instrMixed.seqFieldCount, 1);
		assert.equal(instrMixed.refFieldCount, 1);

		const tracked = await validateDocxBuffer(
			makeMinimalDocx(
				`<w:document ${W_NS} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>` +
					`<w:ins w:id="1"><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:p></w:ins>` +
					`<w:del w:id="2"><w:p><w:pPr><w:sectPr><w:pgSz w:orient="landscape"/></w:sectPr></w:pPr></w:p></w:del>` +
					`<mc:AlternateContent><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr></w:p></mc:AlternateContent>` +
					`<w:p><w:r><w:t>Türkçe uzun paragraf metni burada yer alır</w:t></w:r></w:p></w:body></w:document>`,
			),
		);
		assert.equal(tracked.headingCount, 0);
		assert.equal(tracked.landscapeSections, 0);

		const entityShort = await validateDocxBuffer(
			makeMinimalDocx(`<w:document ${W_NS}><w:body><w:p><w:r><w:t>&amp;&amp;&amp;&amp;</w:t></w:r></w:p></w:body></w:document>`),
		);
		assert.equal(entityShort.ok, false);
		assert.ok(entityShort.errors.some((e) => e.includes("boş veya başlık/içerik içermiyor")));

		const wsPadded = await validateDocxBuffer(
			makeMinimalDocx(
				`<w:document ${W_NS}><w:body><w:p><w:r><w:t xml:space="preserve">hello     </w:t></w:r><w:r><w:t xml:space="preserve">     world</w:t></w:r></w:p></w:body></w:document>`,
			),
		);
		assert.equal(wsPadded.ok, true, wsPadded.errors.join("; "));

		const selfClosingAttr = await validateDocxBuffer(
			makeMinimalDocx(`<w:document ${W_NS}><w:body w:id="1"/></w:document>`),
		);
		assert.equal(selfClosingAttr.errors.some((e) => e.includes("w:body bulunamadı")), false);
		assert.equal(selfClosingAttr.errors.some((e) => e.includes("boş veya başlık/içerik içermiyor")), true);
	});

	it("BUG-DOCX-5: loadDocxProfile invalidates cache on rapid same-size in-place YAML overwrites", () => {
		const dir = mkdtempSync(join(tmpdir(), "katip-bug-docx5-"));
		try {
			const yamlPath = join(dir, "custom.yaml");
			for (let i = 0; i < 20; i += 1) {
				const tag = String(i).padStart(2, "0");
				const v1 = `id: custom\nname: "ProfA${tag}"\nmarginsMm:\n  portrait:\n    top: 25\n`;
				const v2 = `id: custom\nname: "ProfB${tag}"\nmarginsMm:\n  portrait:\n    top: 30\n`;
				assert.equal(Buffer.byteLength(v1), Buffer.byteLength(v2));
				writeFileSync(yamlPath, v1, "utf8");
				const p1 = loadDocxProfile({ profile: "custom.yaml", appRoot: APP_ROOT, workspace: dir });
				assert.equal(p1.marginsMm.portrait.top, 25);
				writeFileSync(yamlPath, v2, "utf8");
				const p2 = loadDocxProfile({ profile: "custom.yaml", appRoot: APP_ROOT, workspace: dir });
				assert.equal(p2.marginsMm.portrait.top, 30, `Stale cached profile on iteration ${i}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("BUG-DOCX-6: createBlindReviewIr deeply isolates sources, formattedBibliography, prisma, paths, integrityReport, and cslJson", () => {
		const orig = makeSampleIr({ prisma: { identified: 100, screened: 50 } });
		const snapshot = structuredClone(orig);
		const { ir: blind } = createBlindReviewIr(orig);

		blind.sources[0].title = "MUTATED";
		blind.sources[0].authors.push("MUTATED");
		blind.formattedBibliography![0].text = "MUTATED";
		blind.prisma!.identified = 999;
		blind.paths.final = "/mutated.md";
		blind.thesisMeta!.author = "MUTATED";
		blind.integrityReport!.summary!.total = 999;
		blind.integrityReport!.results![0].status = "retracted";
		blind.integrityReport!.notes!.push("mutated");
		blind.cslJson[0].title = "MUTATED";
		blind.cslJson[0].author![0].family = "MUTATED";

		assert.deepEqual(orig, snapshot);
	});

	it("BUG-DOCX-7: checkDergiparkRuntime does not permanently cache negative probes when PATH content changes", () => {
		const fakeBin = mkdtempSync(join(tmpdir(), "katip-bug-docx7-"));
		const origPath = process.env.PATH;
		try {
			process.env.PATH = fakeBin;
			const first = checkDergiparkRuntime(APP_ROOT);
			assert.equal(first.pythonAvailable, false);

			if (process.platform === "win32") {
				const stubExe = join(fakeBin, "python.exe");
				try {
					linkSync(process.execPath, stubExe);
				} catch {
					copyFileSync(process.execPath, stubExe);
				}
			} else {
				const stubSh = join(fakeBin, "python3");
				writeFileSync(stubSh, '#!/bin/sh\necho \'{"v":"3.13.9","m":["matplotlib"]}\'\n', "utf8");
				chmodSync(stubSh, 0o755);
			}

			const second = checkDergiparkRuntime(APP_ROOT);
			assert.equal(second.pythonAvailable, true, "Negative Python probe must not stay cached permanently");
			assert.equal(second.ok, false);
		} finally {
			process.env.PATH = origPath;
			rmSync(fakeBin, { recursive: true, force: true });
		}
	});

	it("BUG-DOCX-8: zip-fast handles trailing bytes via JSZip fallback, filters DOS 0x10 dirs, and guards 32-bit offsets", async () => {
		const withTrailing = buildRawZip([{ name: "a.xml", data: "<ok/>" }], { suffix: Buffer.from("TRAILING") });
		const readTrail = await readZipEntriesFast(withTrailing, ["a.xml"]);
		assert.equal(readTrail.entries.get("a.xml"), "<ok/>");
		const patchedTrail = await patchZipEntriesFast(withTrailing, new Map([["a.xml", () => "<ok2/>"]]));
		assert.equal(patchedTrail.changed, true);
		const jz = await JSZip.loadAsync(patchedTrail.buffer);
		assert.equal(await jz.file("a.xml")!.async("string"), "<ok2/>");

		const withDosDir = buildRawZip([
			{ name: "word/media/", data: "", method: 0, hostOs: 0, extAttr: 0x10 },
			{ name: "word/media/sub", data: "", method: 0, hostOs: 10, extAttr: 0x10 },
			{ name: "word/media/img.png", data: "PNG", method: 0, hostOs: 0, extAttr: 0x20 },
			{ name: "word/media/unix-file", data: "OK", method: 0, hostOs: 3, extAttr: 0x10 },
		]);
		const readDir = await readZipEntriesFast(withDosDir, []);
		assert.equal(readDir.fileNames.has("word/media/"), false);
		assert.equal(readDir.fileNames.has("word/media/sub"), false);
		assert.equal(readDir.fileNames.has("word/media/img.png"), true);
		assert.equal(readDir.fileNames.has("word/media/unix-file"), true);

		await assert.rejects(() => readZipEntriesFast(Buffer.from("definitely not a zip file at all 123456"), ["a.xml"]));

		const zipFastSrc = readFileSync(join(APP_ROOT, "src", "docx", "zip-fast.ts"), "utf8");
		const guardIdx = zipFastSrc.indexOf("if (curOffset >= 0xffffffff)");
		const writeIdx = zipFastSrc.indexOf("cdEntry.writeUInt32LE(curOffset, 42)");
		assert.ok(guardIdx > 0 && writeIdx > guardIdx, "32-bit offset overflow guard must precede writeUInt32LE");
	});

	it("BUG-DOCX-9 & BUG-DOCX-12: targetMapsCache reflects in-place mutations and matches Turkish ŞEKİL", () => {
		const targets: CrossReferenceTargets = {
			tables: [{ number: 1, bookmarkId: "old_tbl" }],
			figures: [{ number: 1, bookmarkId: "fig_1" }],
		};
		const r1 = tokenizeCrossReferences("Bakınız Tablo 1 ve ŞEKİL 1.", targets);
		assert.deepEqual(
			r1.filter((t) => t.type === "ref").map((t) => [t.kind, t.bookmarkId, t.text]),
			[
				["Tablo", "old_tbl", "Tablo 1"],
				["Şekil", "fig_1", "ŞEKİL 1"],
			],
		);

		targets.tables![0].bookmarkId = "new_tbl";
		targets.figures![0].number = 2;
		const r2 = tokenizeCrossReferences("Tablo 1 ve ŞEKİL 2 ve ŞEKIL 2.", targets);
		assert.deepEqual(
			r2.filter((t) => t.type === "ref").map((t) => [t.kind, t.bookmarkId]),
			[
				["Tablo", "new_tbl"],
				["Şekil", "fig_1"],
				["Şekil", "fig_1"],
			],
		);
		assert.ok(buildCrossReferenceRuns("ŞEKİL 2", targets).length > 1);
	});

	it("BUG-DOCX-10: isFigureOrCaptionStart accepts Unicode long-s U+017F matching /iu regex", () => {
		assert.equal(isFigureOrCaptionStart("\u017fekil 1: Uzun s başlığı"), true);
		assert.equal(isFigureOrCaptionStart("Normal paragraf metni"), false);
	});

	it("BUG-DOCX-11: postProcessDocxBuffer replaces non-self-closing <w:updateFields> without leaving orphan closing tag", async () => {
		const docx = makeMinimalDocx(
			`<w:document ${W_NS}><w:body><w:p><w:r><w:t>Türkçe uzun metin örneği burada yer alır</w:t></w:r></w:p></w:body></w:document>`,
			`<w:settings ${W_NS}><w:updateFields w:val="false"></w:updateFields></w:settings>`,
		);
		const patched = await postProcessDocxBuffer(docx, { updateFields: true, lang: "tr-TR" });
		assert.equal(patched.changed, true);
		const validation = await validateDocxBuffer(patched.buffer);
		assert.equal(validation.ok, true, validation.errors.join("; "));
		assert.equal(validation.hasUpdateFields, true);
		const settings = (await readZipEntriesFast(patched.buffer, ["word/settings.xml"])).entries.get("word/settings.xml") ?? "";
		assert.equal(settings.includes("</w:updateFields>"), false);
	});
});
