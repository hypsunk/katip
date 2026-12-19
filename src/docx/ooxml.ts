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

const UPDATE_FIELDS_TAG_RE = /<w:updateFields\b[^>]*\/>|<w:updateFields\b[^>]*>(?:\s*<\/w:updateFields>)?/u;
const CLOSE_SETTINGS_RE = /<\/w:settings>/u;
const SELF_CLOSING_SETTINGS_RE = /<w:settings\b((?:[^>"']|"[^"]*"|'[^']*')*)\/>/u;
const DOC_DEFAULTS_BLOCK_RE = /<w:docDefaults\b[^>]*>[\s\S]*?<\/w:docDefaults>/u;
const RPR_DEFAULT_BLOCK_RE = /<w:rPrDefault\b[^>]*>[\s\S]*?<\/w:rPrDefault>/u;
const OPEN_STYLES_RE = /<w:styles\b[^>]*>/u;
const LANG_TAG_RE = /<w:lang\b[^>]*>/u;
const CLOSE_RPR_RE = /<\/w:rPr>/u;
const SELF_CLOSING_RPR_RE = /<w:rPr\b((?:[^>"']|"[^"]*"|'[^']*')*)\/>/u;
const CLOSE_RPR_DEFAULT_RE = /<\/w:rPrDefault>/u;
const SELF_CLOSING_RPR_DEFAULT_RE = /<w:rPrDefault\b((?:[^>"']|"[^"]*"|'[^']*')*)\/>/u;
const CLOSE_DOC_DEFAULTS_RE = /<\/w:docDefaults>/u;

const HEADING_STYLE_RE = /^(Heading\d|Başlık\d|Balk\d|TOC\s*Heading|Subtitle|Title)/iu;
const TURKISH_CHAR_RE = /[ğüşıöçĞÜŞİÖÇ]/u;
const NUMERIC_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|(\d+));/gu;
const PREDEF_ENTITY_RE = /&(?:amp|lt|gt|quot|apos);/gu;
const SEQ_INSTR_RE = /^SEQ\s+/iu;
const REF_INSTR_RE = /^REF\s+/iu;
const DOCUMENT_OPEN_RE = /<w:document(?=[\s/>])/u;
const BODY_OPEN_RE = /<w:body((?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*)>/u;
const BODY_CLOSE_RE = /<\/w:body\s*>/gu;
const INSTR_CLOSE_RE = /<\/w:instrText\s*>/gu;
const ATTR_VAL_RE = /\bw:val=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_ORIENT_RE = /\bw:orient=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_W_RE = /\bw:w=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_H_RE = /\bw:h=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_FMT_RE = /\bw:fmt=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_INSTR_RE = /\bw:instr=(?:"([^"]*)"|'([^']*)')/u;
const ATTR_FLDCHARTYPE_RE = /\bw:fldCharType=(?:"(begin|separate|end)"|'(begin|separate|end)')/u;
const DOC_MASK_RE =
	/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[A-Za-z_][\w:.-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gu;
const HAS_ELEMENT_TAG_RE = /<[A-Za-z_]/u;

const FRESH_SETTINGS_XML = [
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
	'<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
	'  <w:updateFields w:val="true"/>',
	"</w:settings>",
	"",
].join("\n");

// Single-pass token scanner for <w:body> (comments/CDATA/PIs routed to strict scanner; tracked-change containers + quote-aware attributes).
const BODY_TOKEN_RE =
	/<(\/)?(w:(?:tbl|txbxContent|sdtContent|pPrChange|sectPrChange|ins|del|moveFrom|moveTo|customXml|smartTag)|mc:AlternateContent)(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>|<w:bookmarkStart(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>|<w:pStyle(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<w:pgSz(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<w:pgNumType(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<w:fldSimple(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<w:fldChar(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|<w:instrText(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>|>([^<]+)</gu;

// Full tag-aware fallback tokenizer used only when an unmatched tag contains a quoted `>` inside an attribute value.
const STRICT_TOKEN_RE =
	/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/)?([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)/gu;

function readAttr(attrs: string, re: RegExp): string | undefined {
	const m = re.exec(attrs);
	return m ? (m[1] ?? m[2]) : undefined;
}

function isXmlRecord(val: unknown): val is XmlRecord {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function decodeNumericEntities(text: string): string {
	return text.replace(NUMERIC_ENTITY_RE, (full, hex?: string, dec?: string) => {
		const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
		return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
	});
}

function decodeXmlEntities(text: string): string {
	const withNum = text.includes("&#") ? decodeNumericEntities(text) : text;
	return withNum.includes("&") ? withNum.replace(PREDEF_ENTITY_RE, (ent) => {
		if (ent === "&amp;") return "&";
		if (ent === "&lt;") return "<";
		if (ent === "&gt;") return ">";
		return ent === "&quot;" ? '"' : "'";
	}) : withNum;
}

function maskDocCommentsAndPis(docXml: string): string {
	if (!docXml.includes("<!--") && !docXml.includes("<?")) return docXml;
	return docXml.replace(DOC_MASK_RE, (tok) => {
		const c1 = tok.charCodeAt(1);
		if (c1 === 63 || (c1 === 33 && tok.charCodeAt(2) === 45)) return " ".repeat(tok.length);
		return tok;
	});
}

function findLastBodyClose(docScan: string, bodyStart: number): number {
	const fast = docScan.lastIndexOf("</w:body>");
	if (fast >= bodyStart && docScan.indexOf("</w:body", fast + 9) === -1) return fast;
	BODY_CLOSE_RE.lastIndex = bodyStart;
	let last = -1;
	let m: RegExpExecArray | null;
	while ((m = BODY_CLOSE_RE.exec(docScan)) !== null) last = m.index;
	return last;
}

function containsTurkishChar(text: string): boolean {
	if (TURKISH_CHAR_RE.test(text)) return true;
	if (text.includes("&#")) return TURKISH_CHAR_RE.test(decodeNumericEntities(text));
	return false;
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&apos;");
}

function maskXmlComments(xml: string): string {
	if (!xml.includes("<!--")) return xml;
	return xml.replace(DOC_MASK_RE, (tok) => (tok.startsWith("<!--") ? " ".repeat(tok.length) : tok));
}

function spliceAt(source: string, start: number, length: number, replacement: string): string {
	return `${source.slice(0, start)}${replacement}${source.slice(start + length)}`;
}

function injectUpdateFieldsXml(settingsXml: string, enable: boolean): string {
	if (!enable) return settingsXml;
	const scan = maskXmlComments(settingsXml);
	const match = UPDATE_FIELDS_TAG_RE.exec(scan);
	if (match) {
		const replacement = '<w:updateFields w:val="true"/>';
		if (settingsXml.slice(match.index, match.index + match[0].length) === replacement) return settingsXml;
		return spliceAt(settingsXml, match.index, match[0].length, replacement);
	}
	const closeMatch = CLOSE_SETTINGS_RE.exec(scan);
	if (closeMatch) {
		return spliceAt(settingsXml, closeMatch.index, closeMatch[0].length, '  <w:updateFields w:val="true"/>\n</w:settings>');
	}
	const selfCloseMatch = SELF_CLOSING_SETTINGS_RE.exec(scan);
	if (selfCloseMatch) {
		const attrs = selfCloseMatch[1].trimEnd();
		return spliceAt(
			settingsXml,
			selfCloseMatch.index,
			selfCloseMatch[0].length,
			`<w:settings${attrs}>\n  <w:updateFields w:val="true"/>\n</w:settings>`,
		);
	}
	return settingsXml;
}

function ensureDocDefaultsLangXml(stylesXml: string, lang: string): string {
	if (!lang) return stylesXml;
	const safeLang = escapeXmlAttr(lang);
	const scan = maskXmlComments(stylesXml);
	const docDefaultsMatch = DOC_DEFAULTS_BLOCK_RE.exec(scan);
	if (!docDefaultsMatch) {
		const openMatch = OPEN_STYLES_RE.exec(scan);
		if (openMatch) {
			const insertAt = openMatch.index + openMatch[0].length;
			const block = `\n  <w:docDefaults>\n    <w:rPrDefault>\n      <w:rPr>\n        <w:lang w:val="${safeLang}"/>\n      </w:rPr>\n    </w:rPrDefault>\n  </w:docDefaults>`;
			return spliceAt(stylesXml, insertAt, 0, block);
		}
		return stylesXml;
	}

	const blockStart = docDefaultsMatch.index;
	const blockScan = docDefaultsMatch[0];
	if (LANG_TAG_RE.test(blockScan)) {
		return stylesXml;
	}

	const rprDefaultMatch = RPR_DEFAULT_BLOCK_RE.exec(blockScan);
	if (rprDefaultMatch) {
		const rprStart = blockStart + rprDefaultMatch.index;
		const rprScan = rprDefaultMatch[0];
		const closeRpr = CLOSE_RPR_RE.exec(rprScan);
		if (closeRpr) {
			return spliceAt(stylesXml, rprStart + closeRpr.index, closeRpr[0].length, `  <w:lang w:val="${safeLang}"/>\n      </w:rPr>`);
		}
		const selfRpr = SELF_CLOSING_RPR_RE.exec(rprScan);
		if (selfRpr) {
			return spliceAt(
				stylesXml,
				rprStart + selfRpr.index,
				selfRpr[0].length,
				`<w:rPr${selfRpr[1].trimEnd()}><w:lang w:val="${safeLang}"/></w:rPr>`,
			);
		}
		const closeRprDefault = CLOSE_RPR_DEFAULT_RE.exec(rprScan);
		if (closeRprDefault) {
			return spliceAt(
				stylesXml,
				rprStart + closeRprDefault.index,
				closeRprDefault[0].length,
				`  <w:rPr><w:lang w:val="${safeLang}"/></w:rPr>\n    </w:rPrDefault>`,
			);
		}
		return stylesXml;
	}
	const selfRprDefault = SELF_CLOSING_RPR_DEFAULT_RE.exec(blockScan);
	if (selfRprDefault) {
		return spliceAt(
			stylesXml,
			blockStart + selfRprDefault.index,
			selfRprDefault[0].length,
			`<w:rPrDefault${selfRprDefault[1].trimEnd()}><w:rPr><w:lang w:val="${safeLang}"/></w:rPr></w:rPrDefault>`,
		);
	}
	const closeDocDefaults = CLOSE_DOC_DEFAULTS_RE.exec(blockScan);
	if (closeDocDefaults) {
		return spliceAt(
			stylesXml,
			blockStart + closeDocDefaults.index,
			closeDocDefaults[0].length,
			`  <w:rPrDefault><w:rPr><w:lang w:val="${safeLang}"/></w:rPr></w:rPrDefault>\n  </w:docDefaults>`,
		);
	}
	return stylesXml;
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

const NESTED_CONTAINERS = new Set([
	"w:tbl",
	"w:txbxContent",
	"w:sdtContent",
	"w:pPrChange",
	"w:sectPrChange",
	"w:ins",
	"w:del",
	"w:moveFrom",
	"w:moveTo",
	"w:customXml",
	"w:smartTag",
	"mc:AlternateContent",
]);

function scanBodyXmlStrict(bodyXml: string): BodyScanStats {
	let turkishCharsPresent = false;
	let textSample = "";
	let hasMinimumText = false;
	let tableCount = 0;
	let headingCount = 0;
	let landscapeSections = 0;
	const pageNumberFormats: string[] = [];
	let seqFieldCount = 0;
	let refFieldCount = 0;
	let bookmarkCount = 0;
	let nestedDepth = 0;
	let inInstrText = false;
	const fieldStack: Array<{ collecting: boolean; buffer: string }> = [];

	const countInstr = (rawInstr: string): void => {
		const instr = (rawInstr.includes("&#") ? decodeNumericEntities(rawInstr) : rawInstr).trim();
		if (SEQ_INSTR_RE.test(instr)) seqFieldCount += 1;
		else if (REF_INSTR_RE.test(instr)) refFieldCount += 1;
	};
	const recordText = (chunk: string, isCdata = false): void => {
		if (!chunk) return;
		if (inInstrText) {
			const top = fieldStack[fieldStack.length - 1];
			if (top && top.collecting) top.buffer += chunk;
		}
		if (!turkishCharsPresent && (isCdata ? TURKISH_CHAR_RE.test(chunk) : containsTurkishChar(chunk))) {
			turkishCharsPresent = true;
		}
		if (!hasMinimumText && chunk.trim().length > 0) {
			const decoded = !isCdata && chunk.includes("&") ? decodeXmlEntities(chunk) : chunk;
			textSample = textSample.length > 0 ? `${textSample} ${decoded}` : decoded;
			if (textSample.trim().length >= 20) {
				hasMinimumText = true;
				textSample = "";
			}
		}
	};

	STRICT_TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = STRICT_TOKEN_RE.exec(bodyXml)) !== null) {
		if (m[1] !== undefined) {
			recordText(m[1], true);
			continue;
		}
		if (m[5] !== undefined) {
			recordText(m[5]);
			continue;
		}
		const tagName = m[3];
		if (!tagName) continue;
		const isClose = m[2] === "/";
		const tagAttrs = m[4] ?? "";
		const selfClosing = tagAttrs.trimEnd().endsWith("/");
		if (NESTED_CONTAINERS.has(tagName)) {
			if (!isClose) {
				if (tagName === "w:tbl") tableCount += 1;
				if (!selfClosing) nestedDepth += 1;
			} else if (nestedDepth > 0) {
				nestedDepth -= 1;
			}
		} else if (tagName === "w:instrText") {
			if (!isClose && !selfClosing) inInstrText = true;
			else if (isClose) inInstrText = false;
		} else if (!isClose) {
			if (tagName === "w:bookmarkStart") bookmarkCount += 1;
			else if (tagName === "w:pStyle" && nestedDepth === 0) {
				const rawVal = readAttr(tagAttrs, ATTR_VAL_RE);
				if (rawVal) {
					const val = rawVal.includes("&#") ? decodeNumericEntities(rawVal) : rawVal;
					if (HEADING_STYLE_RE.test(val)) headingCount += 1;
				}
			} else if (tagName === "w:pgSz" && nestedDepth === 0) {
				const orient = readAttr(tagAttrs, ATTR_ORIENT_RE);
				const w = Number(readAttr(tagAttrs, ATTR_W_RE) ?? 0);
				const h = Number(readAttr(tagAttrs, ATTR_H_RE) ?? 0);
				if (orient === "landscape" || (w > 0 && h > 0 && w > h)) landscapeSections += 1;
			} else if (tagName === "w:pgNumType" && nestedDepth === 0) {
				const fmt = readAttr(tagAttrs, ATTR_FMT_RE);
				if (fmt !== undefined) pageNumberFormats.push(fmt);
			} else if (tagName === "w:fldSimple") {
				const instr = readAttr(tagAttrs, ATTR_INSTR_RE);
				if (instr) countInstr(instr);
			} else if (tagName === "w:fldChar") {
				const ct = readAttr(tagAttrs, ATTR_FLDCHARTYPE_RE);
				if (ct === "begin") fieldStack.push({ collecting: true, buffer: "" });
				else if (ct === "separate") {
					const top = fieldStack[fieldStack.length - 1];
					if (top) top.collecting = false;
				} else if (ct === "end") {
					const completed = fieldStack.pop();
					if (completed && completed.buffer.trim().length > 0) countInstr(completed.buffer);
				}
			}
		}
	}

	return {
		hasBody: true,
		turkishCharsPresent,
		hasMinimumText,
		tableCount,
		headingCount,
		landscapeSections,
		pageNumberFormats,
		seqFieldCount,
		refFieldCount,
		bookmarkCount,
	};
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
	const docScan = maskDocCommentsAndPis(docXml);
	if (!DOCUMENT_OPEN_RE.test(docScan)) return empty;
	const openMatch = BODY_OPEN_RE.exec(docScan);
	if (!openMatch) return empty;
	const attrs = openMatch[1] ?? "";
	const trimmedAttrs = attrs.trimEnd();
	if (trimmedAttrs.endsWith("/")) {
		const hasBodyAttrs = trimmedAttrs.slice(0, -1).trim().length > 0;
		return hasBodyAttrs ? { ...empty, hasBody: true } : empty;
	}
	const bodyStart = openMatch.index + openMatch[0].length;
	const bodyEnd = findLastBodyClose(docScan, bodyStart);
	if (bodyEnd < bodyStart) return empty;
	const bodyXml = docXml.slice(bodyStart, bodyEnd);
	const probeBody = docScan.slice(bodyStart, bodyEnd);
	if (!HAS_ELEMENT_TAG_RE.test(probeBody) && attrs.trim().length === 0) return empty;
	if (bodyXml.includes("<!--") || bodyXml.includes("<![CDATA[") || bodyXml.includes("<?")) {
		return scanBodyXmlStrict(bodyXml);
	}

	let turkishCharsPresent = false;
	let textSample = "";
	let hasMinimumText = false;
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
		const instr = (rawInstr.includes("&#") ? decodeNumericEntities(rawInstr) : rawInstr).trim();
		if (SEQ_INSTR_RE.test(instr)) seqFieldCount += 1;
		else if (REF_INSTR_RE.test(instr)) refFieldCount += 1;
	};

	const recordText = (chunk: string): void => {
		if (!chunk) return;
		if (!turkishCharsPresent && containsTurkishChar(chunk)) {
			turkishCharsPresent = true;
		}
		if (!hasMinimumText && chunk.trim().length > 0) {
			const decoded = chunk.includes("&") ? decodeXmlEntities(chunk) : chunk;
			textSample = textSample.length > 0 ? `${textSample} ${decoded}` : decoded;
			if (textSample.trim().length >= 20) {
				hasMinimumText = true;
				textSample = "";
			}
		}
	};

	BODY_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = BODY_TOKEN_RE.exec(bodyXml)) !== null) {
		const full = match[0];
		if (match[9] !== undefined) {
			// If an unmatched tag held a quoted `>` inside an attribute value, valid XML 1.0 guarantees
			// its real closing `>` appears before the next `<`, triggering our strict tag-aware scanner.
			if (match[9].includes(">")) return scanBodyXmlStrict(bodyXml);
			BODY_TOKEN_RE.lastIndex -= 1;
			recordText(match[9]);
			continue;
		}
		// Rewind onto trailing `>` so text immediately glued after any matched tag is never skipped.
		const containerTag = match[2];
		if (containerTag !== undefined) {
			const isClose = match[1] === "/";
			const selfClosing = full.charCodeAt(full.length - 2) === 47; // '/'
			if (!isClose) {
				if (containerTag === "w:tbl") tableCount += 1;
				if (!selfClosing) nestedDepth += 1;
			} else if (nestedDepth > 0) {
				nestedDepth -= 1;
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[3] !== undefined) {
			if (nestedDepth === 0) {
				const rawStyle = readAttr(match[3], ATTR_VAL_RE);
				if (rawStyle) {
					const val = rawStyle.includes("&#") ? decodeNumericEntities(rawStyle) : rawStyle;
					if (HEADING_STYLE_RE.test(val)) headingCount += 1;
				}
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[4] !== undefined) {
			if (nestedDepth === 0) {
				const pgAttrs = match[4];
				const orient = readAttr(pgAttrs, ATTR_ORIENT_RE);
				const w = Number(readAttr(pgAttrs, ATTR_W_RE) ?? 0);
				const h = Number(readAttr(pgAttrs, ATTR_H_RE) ?? 0);
				if (orient === "landscape" || (w > 0 && h > 0 && w > h)) {
					landscapeSections += 1;
				}
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[5] !== undefined) {
			if (nestedDepth === 0) {
				const fmt = readAttr(match[5], ATTR_FMT_RE);
				if (fmt !== undefined) pageNumberFormats.push(fmt);
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[6] !== undefined) {
			const instr = readAttr(match[6], ATTR_INSTR_RE);
			if (instr) countInstr(instr);
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[7] !== undefined) {
			const charType = readAttr(match[7], ATTR_FLDCHARTYPE_RE);
			if (charType === "begin") {
				fieldStack.push({ collecting: true, buffer: "" });
			} else if (charType === "separate") {
				const top = fieldStack[fieldStack.length - 1];
				if (top) top.collecting = false;
			} else if (charType === "end") {
				const completed = fieldStack.pop();
				if (completed && completed.buffer.trim().length > 0) {
					countInstr(completed.buffer);
				}
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		if (match[8] !== undefined) {
			if (!match[8].trimEnd().endsWith("/")) {
				const contentStart = BODY_TOKEN_RE.lastIndex;
				const prefixIdx = bodyXml.indexOf("</w:instrText", contentStart);
				let closeIdx = -1;
				let closeEnd = -1;
				if (prefixIdx !== -1) {
					if (bodyXml.charCodeAt(prefixIdx + 13) === 62) {
						closeIdx = prefixIdx;
						closeEnd = prefixIdx + 14;
					} else {
						INSTR_CLOSE_RE.lastIndex = prefixIdx;
						const closeMatch = INSTR_CLOSE_RE.exec(bodyXml);
						if (closeMatch) {
							closeIdx = closeMatch.index;
							closeEnd = closeIdx + closeMatch[0].length;
						}
					}
				}
				if (closeIdx !== -1) {
					const inner = bodyXml.slice(contentStart, closeIdx);
					const top = fieldStack[fieldStack.length - 1];
					if (top && top.collecting) top.buffer += inner;
					recordText(inner);
					BODY_TOKEN_RE.lastIndex = closeEnd - 1;
					continue;
				}
			}
			BODY_TOKEN_RE.lastIndex -= 1;
			continue;
		}
		// Only remaining alternative is <w:bookmarkStart ...>
		bookmarkCount += 1;
		BODY_TOKEN_RE.lastIndex -= 1;
	}

	return {
		hasBody: true,
		turkishCharsPresent,
		hasMinimumText,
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
			if (typeof uf === "string") {
				hasUpdateFields = uf.trim() === "";
			} else if (isXmlRecord(uf)) {
				const val = uf["@_w:val"];
				hasUpdateFields = val === undefined || val === "true" || val === "1" || val === "on";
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
