import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ZIP_EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const XML_ENTITY_RE = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi;
const XML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};
const DOCX_RUN_TOKEN_RE = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g;
const DOCX_EXT_RE = /\.doc[xm]$/i;

const ZIP_MAX_COMMENT = 0xffff;

function findZipEocdOffset(zip: Buffer): number {
	if (zip.length < 22) return -1;
	const minOffset = Math.max(0, zip.length - 22 - ZIP_MAX_COMMENT);
	let pos = zip.length - 22;
	while (pos >= minOffset) {
		const hit = zip.lastIndexOf(ZIP_EOCD_SIG, pos);
		if (hit < minOffset) return -1;
		if (hit + 22 <= zip.length && hit + 22 + zip.readUInt16LE(hit + 20) === zip.length) {
			return hit;
		}
		pos = hit - 1;
	}
	return -1;
}

// Reads one stored or deflated entry through the zip central directory.
function readZipEntry(zip: Buffer, name: string): Buffer | undefined {
	const end = findZipEocdOffset(zip);
	if (end < 0) return undefined;
	let offset = zip.readUInt32LE(end + 16);
	for (let index = zip.readUInt16LE(end + 10); index > 0; index -= 1) {
		if (offset + 46 > end) return undefined;
		if (zip.readUInt32LE(offset) !== 0x02014b50) return undefined;
		const method = zip.readUInt16LE(offset + 10);
		const size = zip.readUInt32LE(offset + 20);
		const nameLength = zip.readUInt16LE(offset + 28);
		const extraLength = zip.readUInt16LE(offset + 30);
		const commentLength = zip.readUInt16LE(offset + 32);
		const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
		if (nextOffset > end) return undefined;
		const local = zip.readUInt32LE(offset + 42);
		if (zip.toString("utf8", offset + 46, offset + 46 + nameLength) === name) {
			if (local + 30 > end || zip.readUInt32LE(local) !== 0x04034b50) return undefined;
			const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
			if (start + size > end) return undefined;
			const data = zip.subarray(start, start + size);
			return method === 0 ? data : method === 8 ? inflateRawSync(data) : undefined;
		}
		offset = nextOffset;
	}
	return undefined;
}

function decodeNumericCodePoint(cp: number, fallback: string): string {
	return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback;
}

function decodeXml(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(XML_ENTITY_RE, (match, hex: string, dec: string, named: string) => {
		if (hex) return decodeNumericCodePoint(Number.parseInt(hex, 16), match);
		if (dec) return decodeNumericCodePoint(Number.parseInt(dec, 10), match);
		return XML_NAMED_ENTITIES[named.toLowerCase()] ?? "";
	});
}

// Paragraph text of a .docx body: runs, tabs, and line breaks; no tables'
// layout, headers, footnotes, or images.
export function docxText(file: Buffer): string | undefined {
	const xml = readZipEntry(file, "word/document.xml")?.toString("utf8");
	if (!xml) return undefined;
	const rawParagraphs = xml.split("</w:p>");
	const out = new Array<string>(rawParagraphs.length);
	for (let i = 0; i < rawParagraphs.length; i += 1) {
		const paragraph = rawParagraphs[i]!;
		if (!paragraph.includes("<w:")) {
			out[i] = "";
			continue;
		}
		DOCX_RUN_TOKEN_RE.lastIndex = 0;
		let line = "";
		let match: RegExpExecArray | null;
		while ((match = DOCX_RUN_TOKEN_RE.exec(paragraph)) !== null) {
			const full = match[0];
			line += full === "<w:tab/>" ? "\t" : full === "<w:br/>" ? "\n" : decodeXml(match[1] ?? "");
		}
		out[i] = line;
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// document_parse needs LibreOffice for Word files, which most machines lack.
// Answer a .docx from its own XML instead of failing the read.
export function registerDocxFallback(pi: ExtensionAPI): void {
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "document_parse" || !event.isError) return undefined;
		const path = typeof event.input.path === "string" ? event.input.path.replace(/^@/, "") : "";
		if (!DOCX_EXT_RE.test(path)) return undefined;
		const hasLibreOfficeError = event.content.some(
			(part) => part.type === "text" && part.text.includes("LibreOffice is not installed"),
		);
		if (!hasLibreOfficeError) return undefined;
		let text: string | undefined;
		try {
			text = docxText(readFileSync(resolve(ctx.cwd, path)));
		} catch {
			return undefined;
		}
		if (!text) return undefined;
		return {
			isError: false,
			content: [{
				type: "text",
				text: `LibreOffice yüklü olmadığı için bu metin doğrudan .docx içindeki paragraflardan okundu (sayfa düzeni, tablo yapısı, üstbilgiler, dipnotlar ve görseller dahil değildir). Tam çözümleme için LibreOffice yükleyin.\n\n${text}`,
			}],
		};
	});
}
