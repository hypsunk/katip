import { readFileSync, statSync, writeFileSync } from "node:fs";
import JSZip from "jszip";
import { XMLParser, XMLValidator } from "fast-xml-parser";

import type { DocxPostProcessResult, DocxValidationResult } from "./types.js";

export interface PostProcessDocxOptions {
	updateFields?: boolean;
	lang?: string;
}

type XmlRecord = Record<string, unknown>;

const PARSER_OPTIONS = {
	ignoreAttributes: false,
	attributeNamePrefix: "@_",
	removeNSPrefix: false,
	parseTagValue: false,
	trimValues: false,
};

function isXmlRecord(val: unknown): val is XmlRecord {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function toArray(val: unknown): unknown[] {
	if (val === undefined || val === null) return [];
	return Array.isArray(val) ? val : [val];
}

function createParser(): XMLParser {
	return new XMLParser(PARSER_OPTIONS);
}

function injectUpdateFieldsXml(settingsXml: string, enable: boolean): string {
	if (!enable) return settingsXml;
	if (/<w:updateFields\b[^>]*\/?>/u.test(settingsXml)) {
		return settingsXml.replace(
			/<w:updateFields\b([^>]*)\/?>/u,
			'<w:updateFields w:val="true"/>',
		);
	}
	if (/<\/w:settings>/u.test(settingsXml)) {
		return settingsXml.replace(
			/<\/w:settings>/u,
			'  <w:updateFields w:val="true"/>\n</w:settings>',
		);
	}
	return settingsXml;
}

function ensureDocDefaultsLangXml(stylesXml: string, lang: string): string {
	if (!lang) return stylesXml;
	const docDefaultsMatch = /<w:docDefaults\b[^>]*>[\s\S]*?<\/w:docDefaults>/u.exec(stylesXml);
	if (!docDefaultsMatch) {
		if (/<w:styles\b[^>]*>/u.test(stylesXml)) {
			const block = `\n  <w:docDefaults>\n    <w:rPrDefault>\n      <w:rPr>\n        <w:lang w:val="${lang}"/>\n      </w:rPr>\n    </w:rPrDefault>\n  </w:docDefaults>`;
			return stylesXml.replace(/(<w:styles\b[^>]*>)/u, `$1${block}`);
		}
		return stylesXml;
	}

	const block = docDefaultsMatch[0];
	if (/<w:lang\b[^>]*>/u.test(block)) {
		return stylesXml;
	}

	let updatedBlock = block;
	if (/<\/w:rPr>/u.test(block)) {
		updatedBlock = block.replace(/<\/w:rPr>/u, `  <w:lang w:val="${lang}"/>\n      </w:rPr>`);
	} else if (/<\/w:rPrDefault>/u.test(block)) {
		updatedBlock = block.replace(
			/<\/w:rPrDefault>/u,
			`  <w:rPr><w:lang w:val="${lang}"/></w:rPr>\n    </w:rPrDefault>`,
		);
	} else {
		updatedBlock = block.replace(
			/<\/w:docDefaults>/u,
			`  <w:rPrDefault><w:rPr><w:lang w:val="${lang}"/></w:rPr></w:rPrDefault>\n  </w:docDefaults>`,
		);
	}

	return stylesXml.replace(block, updatedBlock);
}

/**
 * Üretilen DOCX dosyası üzerinde OOXML son işlemlerini uygular:
 * - word/settings.xml içine <w:updateFields w:val="true"/> ekler (idempotent)
 * - word/styles.xml docDefaults içine w:lang w:val="tr-TR" ekler (yoksa)
 */
export async function postProcessDocx(
	docxPath: string,
	{ updateFields = true, lang = "tr-TR" }: PostProcessDocxOptions = {},
): Promise<DocxPostProcessResult> {
	const buffer = readFileSync(docxPath);
	const zip = await JSZip.loadAsync(buffer);

	const settingsFile = zip.file("word/settings.xml");
	if (settingsFile && updateFields) {
		const rawSettings = await settingsFile.async("string");
		const nextSettings = injectUpdateFieldsXml(rawSettings, updateFields);
		if (nextSettings !== rawSettings) {
			zip.file("word/settings.xml", nextSettings);
		}
	} else if (!settingsFile && updateFields) {
		const freshSettings = [
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
			'<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
			'  <w:updateFields w:val="true"/>',
			"</w:settings>",
			"",
		].join("\n");
		zip.file("word/settings.xml", freshSettings);
	}

	const stylesFile = zip.file("word/styles.xml");
	if (stylesFile && lang) {
		const rawStyles = await stylesFile.async("string");
		const nextStyles = ensureDocDefaultsLangXml(rawStyles, lang);
		if (nextStyles !== rawStyles) {
			zip.file("word/styles.xml", nextStyles);
		}
	}

	const outBuffer = await zip.generateAsync({
		type: "nodebuffer",
		compression: "DEFLATE",
		compressionOptions: { level: 6 },
	});
	writeFileSync(docxPath, outBuffer);

	return {
		docxPath,
		sizeBytes: outBuffer.length,
		updateFields,
		lang,
	};
}

function collectTextNodes(node: unknown, chunks: string[]): void {
	if (node === null || node === undefined) return;
	if (typeof node === "string") {
		chunks.push(node);
		return;
	}
	if (Array.isArray(node)) {
		for (const item of node) collectTextNodes(item, chunks);
		return;
	}
	if (isXmlRecord(node)) {
		for (const [key, val] of Object.entries(node)) {
			if (key.startsWith("@_")) continue;
			if (key === "w:t" || key === "w:delText" || key === "#text") {
				if (typeof val === "string") chunks.push(val);
				else collectTextNodes(val, chunks);
			} else {
				collectTextNodes(val, chunks);
			}
		}
	}
}

function countElements(node: unknown, tagName: string): number {
	if (!node || typeof node !== "object") return 0;
	if (Array.isArray(node)) {
		return node.reduce<number>((sum, item) => sum + countElements(item, tagName), 0);
	}
	let total = 0;
	for (const [key, val] of Object.entries(node as XmlRecord)) {
		if (key.startsWith("@_")) continue;
		if (key === tagName) {
			total += Array.isArray(val) ? val.length : 1;
		}
		total += countElements(val, tagName);
	}
	return total;
}

function collectHeadingParagraphs(body: XmlRecord): number {
	let count = 0;
	const paras = toArray(body["w:p"]);
	for (const p of paras) {
		if (!isXmlRecord(p)) continue;
		const pPr = p["w:pPr"];
		if (!isXmlRecord(pPr)) continue;
		const pStyleObj = pPr["w:pStyle"];
		if (!isXmlRecord(pStyleObj)) continue;
		const pStyle = pStyleObj["@_w:val"];
		if (
			typeof pStyle === "string" &&
			/^(Heading\d|Başlık\d|Balk\d|TOC\s*Heading|Subtitle|Title)/iu.test(pStyle)
		) {
			count += 1;
		}
	}
	return count;
}

function collectSectionInfo(body: XmlRecord): {
	landscapeSections: number;
	pageNumberFormats: string[];
} {
	const sectPrs: XmlRecord[] = [];
	for (const p of toArray(body["w:p"])) {
		if (!isXmlRecord(p)) continue;
		const pPr = p["w:pPr"];
		if (!isXmlRecord(pPr)) continue;
		const sp = pPr["w:sectPr"];
		if (isXmlRecord(sp)) sectPrs.push(sp);
	}
	if (body["w:sectPr"]) {
		for (const sp of toArray(body["w:sectPr"])) {
			if (isXmlRecord(sp)) sectPrs.push(sp);
		}
	}

	let landscapeSections = 0;
	const pageNumberFormats: string[] = [];
	for (const sp of sectPrs) {
		const pgSz = sp["w:pgSz"];
		if (isXmlRecord(pgSz)) {
			const orient = pgSz["@_w:orient"];
			const w = Number(pgSz["@_w:w"] ?? 0);
			const h = Number(pgSz["@_w:h"] ?? 0);
			if (orient === "landscape" || (w > 0 && h > 0 && w > h)) {
				landscapeSections += 1;
			}
		}
		const pgNumType = sp["w:pgNumType"];
		if (isXmlRecord(pgNumType) && typeof pgNumType["@_w:fmt"] === "string") {
			pageNumberFormats.push(pgNumType["@_w:fmt"]);
		}
	}
	return { landscapeSections, pageNumberFormats };
}

function collectFieldAndBookmarkStats(
	docXml: string,
	body: XmlRecord,
): { seqFieldCount: number; refFieldCount: number; bookmarkCount: number } {
	const instructions: string[] = [];

	// 1) Simple fields: <w:fldSimple w:instr="SEQ Tablo \* ARABIC">
	const simpleFieldRe = /<w:fldSimple\b[^>]*\bw:instr="([^"]+)"/gu;
	for (const match of docXml.matchAll(simpleFieldRe)) {
		instructions.push(match[1]);
	}

	// 2) Complex fields: <w:fldChar w:fldCharType="begin"/> ... <w:instrText>...</w:instrText> ... separate/end
	const complexTokenRe =
		/<w:fldChar\b[^>]*\bw:fldCharType="(begin|separate|end)"[^>]*\/?>|<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>/gu;
	const stack: Array<{ collecting: boolean; buffer: string }> = [];

	for (const match of docXml.matchAll(complexTokenRe)) {
		const charType = match[1];
		const instrChunk = match[2];
		if (charType === "begin") {
			stack.push({ collecting: true, buffer: "" });
		} else if (charType === "separate") {
			const top = stack[stack.length - 1];
			if (top) top.collecting = false;
		} else if (charType === "end") {
			const completed = stack.pop();
			if (completed && completed.buffer.trim().length > 0) {
				instructions.push(completed.buffer);
			}
		} else if (instrChunk !== undefined) {
			const top = stack[stack.length - 1];
			if (top && top.collecting) {
				top.buffer += instrChunk;
			}
		}
	}

	let seqFieldCount = 0;
	let refFieldCount = 0;
	for (const rawInstr of instructions) {
		const instr = rawInstr.trim();
		if (/^SEQ\s+/iu.test(instr)) seqFieldCount += 1;
		else if (/^REF\s+/iu.test(instr)) refFieldCount += 1;
	}

	const bookmarkCount = countElements(body, "w:bookmarkStart");
	return { seqFieldCount, refFieldCount, bookmarkCount };
}

/**
 * DOCX dosyasının ZIP/OOXML bütünlüğünü, Türkçe karakter varlığını,
 * updateFields ayarını, tablo/başlık/görsel, yatay bölüm ve SEQ/REF/yer imi sayılarını doğrular.
 */
export async function validateDocx(docxPath: string): Promise<DocxValidationResult> {
	const errors: string[] = [];
	let sizeBytes = 0;
	let hasUpdateFields = false;
	let turkishCharsPresent = false;
	let tableCount = 0;
	let headingCount = 0;
	let imageCount = 0;
	let landscapeSections = 0;
	let pageNumberFormats: string[] = [];
	let seqFieldCount = 0;
	let refFieldCount = 0;
	let bookmarkCount = 0;

	try {
		const stat = statSync(docxPath);
		sizeBytes = stat.size;
	} catch (err) {
		return {
			ok: false,
			sizeBytes: 0,
			hasUpdateFields: false,
			turkishCharsPresent: false,
			tableCount: 0,
			headingCount: 0,
			imageCount: 0,
			landscapeSections: 0,
			pageNumberFormats: [],
			seqFieldCount: 0,
			refFieldCount: 0,
			bookmarkCount: 0,
			errors: [`Dosya okunamadı: ${err instanceof Error ? err.message : String(err)}`],
		};
	}

	let zip: JSZip;
	try {
		zip = await JSZip.loadAsync(readFileSync(docxPath));
	} catch (err) {
		return {
			ok: false,
			sizeBytes,
			hasUpdateFields: false,
			turkishCharsPresent: false,
			tableCount: 0,
			headingCount: 0,
			imageCount: 0,
			landscapeSections: 0,
			pageNumberFormats: [],
			seqFieldCount: 0,
			refFieldCount: 0,
			bookmarkCount: 0,
			errors: [`Geçersiz ZIP arşivi: ${err instanceof Error ? err.message : String(err)}`],
		};
	}

	const requiredParts = ["[Content_Types].xml", "_rels/.rels", "word/document.xml"];
	for (const part of requiredParts) {
		if (!zip.file(part)) {
			errors.push(`Zorunlu OOXML parçası eksik: ${part}`);
		}
	}

	const parser = createParser();
	const xmlPartsToValidate = [
		"[Content_Types].xml",
		"_rels/.rels",
		"word/document.xml",
		"word/styles.xml",
		"word/settings.xml",
	];
	for (const part of xmlPartsToValidate) {
		const file = zip.file(part);
		if (!file) continue;
		const xmlText = await file.async("string");
		const check = XMLValidator.validate(xmlText);
		if (check !== true) {
			errors.push(`XML sözdizimi hatası (${part}): ${check.err?.msg ?? "bilinmeyen hata"}`);
		}
	}

	const settingsFile = zip.file("word/settings.xml");
	if (settingsFile) {
		const settingsObj: unknown = parser.parse(await settingsFile.async("string"));
		if (isXmlRecord(settingsObj) && isXmlRecord(settingsObj["w:settings"])) {
			const uf = settingsObj["w:settings"]["w:updateFields"];
			if (isXmlRecord(uf)) {
				const val = uf["@_w:val"];
				hasUpdateFields = val === undefined || val === "true" || val === "1";
			}
		}
	}

	const docFile = zip.file("word/document.xml");
	if (docFile) {
		const docXml = await docFile.async("string");
		const docObj: unknown = parser.parse(docXml);
		const body =
			isXmlRecord(docObj) && isXmlRecord(docObj["w:document"])
				? docObj["w:document"]["w:body"]
				: undefined;
		if (!isXmlRecord(body)) {
			errors.push("word/document.xml içinde w:body bulunamadı.");
		} else {
			const textChunks: string[] = [];
			collectTextNodes(body, textChunks);
			const fullText = textChunks.join(" ");
			turkishCharsPresent = /[ğüşıöçĞÜŞİÖÇ]/u.test(fullText);
			tableCount = countElements(body, "w:tbl");
			headingCount = collectHeadingParagraphs(body);
			if (headingCount === 0 && fullText.trim().length < 20) {
				errors.push("Üretilen DOCX belgesi boş veya başlık/içerik içermiyor.");
			}
			const sectInfo = collectSectionInfo(body);
			landscapeSections = sectInfo.landscapeSections;
			pageNumberFormats = sectInfo.pageNumberFormats;
			const fieldStats = collectFieldAndBookmarkStats(docXml, body);
			seqFieldCount = fieldStats.seqFieldCount;
			refFieldCount = fieldStats.refFieldCount;
			bookmarkCount = fieldStats.bookmarkCount;
		}
	}

	const mediaFiles = Object.keys(zip.files).filter(
		(name) => name.startsWith("word/media/") && !zip.files[name].dir,
	);
	imageCount = mediaFiles.length;

	return {
		ok: errors.length === 0,
		sizeBytes,
		hasUpdateFields,
		turkishCharsPresent,
		tableCount,
		headingCount,
		imageCount,
		landscapeSections,
		pageNumberFormats,
		seqFieldCount,
		refFieldCount,
		bookmarkCount,
		errors,
	};
}
