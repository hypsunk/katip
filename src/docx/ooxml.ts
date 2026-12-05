import { readFileSync, statSync, writeFileSync } from "node:fs";
import { XMLParser, XMLValidator } from "fast-xml-parser";

import type { DocxPostProcessResult, DocxValidationResult } from "./types.js";
import { patchZipEntriesFast, readZipEntriesFast } from "./zip-fast.js";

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

const SETTINGS_PARSER = new XMLParser(PARSER_OPTIONS);

const REQUIRED_PARTS = ["[Content_Types].xml", "_rels/.rels", "word/document.xml"] as const;
const XML_PARTS_TO_VALIDATE = [
	"[Content_Types].xml",
	"_rels/.rels",
	"word/document.xml",
	"word/styles.xml",
	"word/settings.xml",
] as const;

const UPDATE_FIELDS_TAG_RE = /<w:updateFields\b[^>]*\/?>/u;
const CLOSE_SETTINGS_RE = /<\/w:settings>/u;
const DOC_DEFAULTS_BLOCK_RE = /<w:docDefaults\b[^>]*>[\s\S]*?<\/w:docDefaults>/u;
const OPEN_STYLES_RE = /<w:styles\b[^>]*>/u;
const LANG_TAG_RE = /<w:lang\b[^>]*>/u;
const CLOSE_RPR_RE = /<\/w:rPr>/u;
const CLOSE_RPR_DEFAULT_RE = /<\/w:rPrDefault>/u;
const CLOSE_DOC_DEFAULTS_RE = /<\/w:docDefaults>/u;

const HEADING_STYLE_RE = /^(Heading\d|Başlık\d|Balk\d|TOC\s*Heading|Subtitle|Title)/iu;
const TURKISH_CHAR_RE = /[ğüşıöçĞÜŞİÖÇ]/u;
const NUMERIC_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|(\d+));/gu;
const SEQ_INSTR_RE = /^SEQ\s+/iu;
const REF_INSTR_RE = /^REF\s+/iu;
const DOCUMENT_OPEN_RE = /<w:document\b/u;
const BODY_OPEN_RE = /<w:body(\b[^>]*)>/u;
const ATTR_ORIENT_RE = /\bw:orient=["']([^"']+)["']/u;
const ATTR_W_RE = /\bw:w=["']([^"']+)["']/u;
const ATTR_H_RE = /\bw:h=["']([^"']+)["']/u;

const FRESH_SETTINGS_XML = [
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
	'<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
	'  <w:updateFields w:val="true"/>',
	"</w:settings>",
	"",
].join("\n");

// Single-pass token scanner for <w:body> (and fields across document.xml).
const BODY_TOKEN_RE =
	/<(\/)?w:(tbl|txbxContent|sdtContent)(?=[\s/>])[^>]*>|<w:bookmarkStart\b|<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']|<w:pgSz\b([^>]*)\/?>|<w:pgNumType\b[^>]*\bw:fmt=["']([^"']+)["']|<w:fldSimple\b[^>]*\bw:instr=["']([^"']+)["']|<w:fldChar\b[^>]*\bw:fldCharType=["'](begin|separate|end)["'][^>]*\/?>|<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>|>([^<]+)</gu;

function isXmlRecord(val: unknown): val is XmlRecord {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function decodeNumericEntities(text: string): string {
	return text.replace(NUMERIC_ENTITY_RE, (full, hex?: string, dec?: string) => {
		const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
		return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
	});
}

function containsTurkishChar(text: string): boolean {
	if (TURKISH_CHAR_RE.test(text)) return true;
	if (text.includes("&#")) return TURKISH_CHAR_RE.test(decodeNumericEntities(text));
	return false;
}

function injectUpdateFieldsXml(settingsXml: string, enable: boolean): string {
	if (!enable) return settingsXml;
	const match = UPDATE_FIELDS_TAG_RE.exec(settingsXml);
	if (match) {
		const replacement = '<w:updateFields w:val="true"/>';
		if (match[0] === replacement) return settingsXml;
		return `${settingsXml.slice(0, match.index)}${replacement}${settingsXml.slice(match.index + match[0].length)}`;
	}
	const closeMatch = CLOSE_SETTINGS_RE.exec(settingsXml);
	if (closeMatch) {
		return `${settingsXml.slice(0, closeMatch.index)}  <w:updateFields w:val="true"/>\n</w:settings>${settingsXml.slice(closeMatch.index + closeMatch[0].length)}`;
	}
	return settingsXml;
}

function ensureDocDefaultsLangXml(stylesXml: string, lang: string): string {
	if (!lang) return stylesXml;
	const docDefaultsMatch = DOC_DEFAULTS_BLOCK_RE.exec(stylesXml);
	if (!docDefaultsMatch) {
		const openMatch = OPEN_STYLES_RE.exec(stylesXml);
		if (openMatch) {
			const insertAt = openMatch.index + openMatch[0].length;
			const block = `\n  <w:docDefaults>\n    <w:rPrDefault>\n      <w:rPr>\n        <w:lang w:val="${lang}"/>\n      </w:rPr>\n    </w:rPrDefault>\n  </w:docDefaults>`;
			return `${stylesXml.slice(0, insertAt)}${block}${stylesXml.slice(insertAt)}`;
		}
		return stylesXml;
	}

	const block = docDefaultsMatch[0];
	if (LANG_TAG_RE.test(block)) {
		return stylesXml;
	}

	let updatedBlock = block;
	if (CLOSE_RPR_RE.test(block)) {
		updatedBlock = block.replace(CLOSE_RPR_RE, () => `  <w:lang w:val="${lang}"/>\n      </w:rPr>`);
	} else if (CLOSE_RPR_DEFAULT_RE.test(block)) {
		updatedBlock = block.replace(
			CLOSE_RPR_DEFAULT_RE,
			() => `  <w:rPr><w:lang w:val="${lang}"/></w:rPr>\n    </w:rPrDefault>`,
		);
	} else {
		updatedBlock = block.replace(
			CLOSE_DOC_DEFAULTS_RE,
			() => `  <w:rPrDefault><w:rPr><w:lang w:val="${lang}"/></w:rPr></w:rPrDefault>\n  </w:docDefaults>`,
		);
	}

	const start = docDefaultsMatch.index;
	return `${stylesXml.slice(0, start)}${updatedBlock}${stylesXml.slice(start + block.length)}`;
}

/**
 * Bellek içi DOCX tamponuna OOXML son işlemlerini uygular (dokunulmamış ZIP girdilerini
 * yeniden sıkıştırmadan kopyalar; değişiklik yoksa orijinal tamponu döndürür).
 */
export async function postProcessDocxBuffer(
	buffer: Buffer,
	{ updateFields = true, lang = "tr-TR" }: PostProcessDocxOptions = {},
): Promise<{ buffer: Buffer; changed: boolean }> {
	const transforms = new Map<string, (raw: string | null) => string | null>();
	if (updateFields) {
		transforms.set("word/settings.xml", (raw) =>
			raw === null ? FRESH_SETTINGS_XML : injectUpdateFieldsXml(raw, true),
		);
	}
	if (lang) {
		transforms.set("word/styles.xml", (raw) =>
			raw === null ? null : ensureDocDefaultsLangXml(raw, lang),
		);
	}
	if (transforms.size === 0) return { buffer, changed: false };
	return patchZipEntriesFast(buffer, transforms);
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
	const { buffer: outBuffer, changed } = await postProcessDocxBuffer(buffer, { updateFields, lang });
	if (changed) {
		writeFileSync(docxPath, outBuffer);
	}
	return {
		docxPath,
		sizeBytes: outBuffer.length,
		updateFields,
		lang,
	};
}

interface BodyScanStats {
	hasBody: boolean;
	turkishCharsPresent: boolean;
	hasMinimumText: boolean;
	tableCount: number;
	headingCount: number;
	landscapeSections: number;
	pageNumberFormats: string[];
	seqFieldCount: number;
	refFieldCount: number;
	bookmarkCount: number;
}

function scanDocumentXml(docXml: string): BodyScanStats {
	const empty: BodyScanStats = {
		hasBody: false,
		turkishCharsPresent: false,
		hasMinimumText: false,
		tableCount: 0,
		headingCount: 0,
		landscapeSections: 0,
		pageNumberFormats: [],
		seqFieldCount: 0,
		refFieldCount: 0,
		bookmarkCount: 0,
	};
	if (!DOCUMENT_OPEN_RE.test(docXml)) return empty;
	const openMatch = BODY_OPEN_RE.exec(docXml);
	if (!openMatch) return empty;
	const attrs = openMatch[1] ?? "";
	if (attrs.trimEnd().endsWith("/")) return empty;
	const bodyStart = openMatch.index + openMatch[0].length;
	const bodyEnd = docXml.lastIndexOf("</w:body>");
	if (bodyEnd < bodyStart) return empty;
	const bodyXml = docXml.slice(bodyStart, bodyEnd);
	if (!bodyXml.includes("<") && attrs.trim().length === 0) return empty;

	let turkishCharsPresent = false;
	let textLen = 0;
	let hasAnyChunk = false;
	let tableCount = 0;
	let headingCount = 0;
	let landscapeSections = 0;
	const pageNumberFormats: string[] = [];
	let seqFieldCount = 0;
	let refFieldCount = 0;
	let bookmarkCount = 0;
	let nestedDepth = 0;
	const fieldStack: Array<{ collecting: boolean; buffer: string }> = [];

	const countInstr = (rawInstr: string): void => {
		const instr = rawInstr.trim();
		if (SEQ_INSTR_RE.test(instr)) seqFieldCount += 1;
		else if (REF_INSTR_RE.test(instr)) refFieldCount += 1;
	};

	const recordText = (chunk: string): void => {
		if (!chunk) return;
		if (!turkishCharsPresent && containsTurkishChar(chunk)) {
			turkishCharsPresent = true;
		}
		if (textLen < 20) {
			const trimmed = chunk.trim();
			if (trimmed.length > 0) {
				textLen += (hasAnyChunk ? 1 : 0) + trimmed.length;
				hasAnyChunk = true;
			}
		}
	};

	BODY_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = BODY_TOKEN_RE.exec(bodyXml)) !== null) {
		const isClose = match[1] === "/";
		const containerTag = match[2];
		if (containerTag !== undefined) {
			const full = match[0];
			const selfClosing = full.charCodeAt(full.length - 2) === 47; // '/'
			if (!isClose) {
				if (containerTag === "tbl") tableCount += 1;
				if (!selfClosing) nestedDepth += 1;
			} else if (nestedDepth > 0) {
				nestedDepth -= 1;
			}
			continue;
		}
		if (match[3] !== undefined) {
			if (nestedDepth === 0 && HEADING_STYLE_RE.test(match[3])) {
				headingCount += 1;
			}
			continue;
		}
		if (match[4] !== undefined) {
			if (nestedDepth === 0) {
				const pgAttrs = match[4];
				const orient = ATTR_ORIENT_RE.exec(pgAttrs)?.[1];
				const w = Number(ATTR_W_RE.exec(pgAttrs)?.[1] ?? 0);
				const h = Number(ATTR_H_RE.exec(pgAttrs)?.[1] ?? 0);
				if (orient === "landscape" || (w > 0 && h > 0 && w > h)) {
					landscapeSections += 1;
				}
			}
			continue;
		}
		if (match[5] !== undefined) {
			if (nestedDepth === 0) pageNumberFormats.push(match[5]);
			continue;
		}
		if (match[6] !== undefined) {
			countInstr(match[6]);
			continue;
		}
		if (match[7] !== undefined) {
			const charType = match[7];
			if (charType === "begin") {
				fieldStack.push({ collecting: true, buffer: "" });
			} else if (charType === "separate") {
				const top = fieldStack[fieldStack.length - 1];
				if (top) top.collecting = false;
			} else {
				const completed = fieldStack.pop();
				if (completed && completed.buffer.trim().length > 0) {
					countInstr(completed.buffer);
				}
			}
			continue;
		}
		if (match[8] !== undefined) {
			const chunk = match[8];
			const top = fieldStack[fieldStack.length - 1];
			if (top && top.collecting) top.buffer += chunk;
			recordText(chunk);
			continue;
		}
		if (match[9] !== undefined) {
			// Step back 1 char so the trailing '<' can begin the next XML tag match.
			BODY_TOKEN_RE.lastIndex -= 1;
			recordText(match[9]);
			continue;
		}
		// Only remaining alternative is <w:bookmarkStart\b
		bookmarkCount += 1;
	}

	return {
		hasBody: true,
		turkishCharsPresent,
		hasMinimumText: textLen >= 20,
		tableCount,
		headingCount,
		landscapeSections,
		pageNumberFormats,
		seqFieldCount,
		refFieldCount,
		bookmarkCount,
	};
}

function emptyValidation(sizeBytes: number, error: string): DocxValidationResult {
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
		errors: [error],
	};
}

/**
 * Bellek içi DOCX tamponunun ZIP/OOXML bütünlüğünü doğrular (disk tekrar okumasını ve
 * çift XML açılımını önler; `XMLValidator.validate` tüm temel parçalarda korunur).
 */
export async function validateDocxBuffer(buffer: Buffer): Promise<DocxValidationResult> {
	const sizeBytes = buffer.length;
	let entries: Map<string, string>;
	let fileNames: Set<string>;
	try {
		const loaded = await readZipEntriesFast(buffer, XML_PARTS_TO_VALIDATE);
		entries = loaded.entries;
		fileNames = loaded.fileNames;
	} catch (err) {
		return emptyValidation(
			sizeBytes,
			`Geçersiz ZIP arşivi: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	const errors: string[] = [];
	for (const part of REQUIRED_PARTS) {
		if (!fileNames.has(part)) {
			errors.push(`Zorunlu OOXML parçası eksik: ${part}`);
		}
	}

	for (const part of XML_PARTS_TO_VALIDATE) {
		const xmlText = entries.get(part);
		if (xmlText === undefined) continue;
		const check = XMLValidator.validate(xmlText);
		if (check !== true) {
			errors.push(`XML sözdizimi hatası (${part}): ${check.err?.msg ?? "bilinmeyen hata"}`);
		}
	}

	let hasUpdateFields = false;
	const settingsXml = entries.get("word/settings.xml");
	if (settingsXml !== undefined) {
		const settingsObj: unknown = SETTINGS_PARSER.parse(settingsXml);
		if (isXmlRecord(settingsObj) && isXmlRecord(settingsObj["w:settings"])) {
			const uf = settingsObj["w:settings"]["w:updateFields"];
			if (isXmlRecord(uf)) {
				const val = uf["@_w:val"];
				hasUpdateFields = val === undefined || val === "true" || val === "1";
			}
		}
	}

	let turkishCharsPresent = false;
	let tableCount = 0;
	let headingCount = 0;
	let landscapeSections = 0;
	let pageNumberFormats: string[] = [];
	let seqFieldCount = 0;
	let refFieldCount = 0;
	let bookmarkCount = 0;

	const docXml = entries.get("word/document.xml");
	if (docXml !== undefined) {
		const stats = scanDocumentXml(docXml);
		if (!stats.hasBody) {
			errors.push("word/document.xml içinde w:body bulunamadı.");
		} else {
			turkishCharsPresent = stats.turkishCharsPresent;
			tableCount = stats.tableCount;
			headingCount = stats.headingCount;
			if (headingCount === 0 && !stats.hasMinimumText) {
				errors.push("Üretilen DOCX belgesi boş veya başlık/içerik içermiyor.");
			}
			landscapeSections = stats.landscapeSections;
			pageNumberFormats = stats.pageNumberFormats;
			seqFieldCount = stats.seqFieldCount;
			refFieldCount = stats.refFieldCount;
			bookmarkCount = stats.bookmarkCount;
		}
	}

	let imageCount = 0;
	for (const name of fileNames) {
		if (name.startsWith("word/media/")) imageCount += 1;
	}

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

/**
 * DOCX dosyasının ZIP/OOXML bütünlüğünü, Türkçe karakter varlığını,
 * updateFields ayarını, tablo/başlık/görsel, yatay bölüm ve SEQ/REF/yer imi sayılarını doğrular.
 */
export async function validateDocx(docxPath: string): Promise<DocxValidationResult> {
	let sizeBytes = 0;
	let buffer: Buffer;
	try {
		sizeBytes = statSync(docxPath).size;
		buffer = readFileSync(docxPath);
	} catch (err) {
		return emptyValidation(
			sizeBytes,
			`Dosya okunamadı: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	return validateDocxBuffer(buffer);
}
