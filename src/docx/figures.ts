import type { DocxBlock, DocxFigureEntry, DocxSection, DocxTableEntry } from "./types.js";

export interface ParsedFigureLine {
	imagePath: string;
	altText: string;
	caption: string;
	explicitNumber?: number;
}

export interface ParsedCaptionLine {
	kind: "figure" | "table";
	explicitNumber?: number;
	caption: string;
}

const IMAGE_LINE_RE =
	/^!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+(?:"([^"]*)"|'([^']*)'))?\s*\)\s*$/u;
const FIGURE_CAPTION_RE =
	/^(?:[şs]ek(?:i\u0307|[iİıI])l|graf(?:i\u0307|[iİıI])k|f(?:i\u0307|[iİıI])gure|f(?:i\u0307|[iİıI])g\.?)\s*(\d+(?:\.\d+)*)\s*(?:[:\-–—]|\.(?!\d))\s*(.+)$/iu;
const TABLE_CAPTION_RE = /^(?:tablo|table)\s*(\d+(?:\.\d+)*)\s*(?:[:\-–—]|\.(?!\d))\s*(.+)$/iu;
const BOLD_LABEL_RE =
	/^\*\*((?:[şs]ek(?:i\u0307|[iİıI])l|graf(?:i\u0307|[iİıI])k|f(?:i\u0307|[iİıI])gure|f(?:i\u0307|[iİıI])g\.?|tablo|table)\s*\d+(?:\.\d+)*\s*(?:[:\-–—]|\.(?!\d))?)\*\*\s*/iu;
const PRISMA_TITLE_RE = /\bpr(?:i\u0307|[iİıI])sma\b/iu;

function parseCaptionNumber(raw: string): number | undefined {
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

function stripMarkdownWrappers(raw: string): string {
	let s = raw.trim().normalize("NFC");
	for (let pass = 0; pass < 3; pass += 1) {
		const prev = s;
		if (s.startsWith("**") && s.endsWith("**") && s.length > 4) s = s.slice(2, -2).trim();
		else if (s.startsWith("*") && s.endsWith("*") && !s.startsWith("**") && s.length > 2) s = s.slice(1, -1).trim();
		else if (s.startsWith("_") && s.endsWith("_") && s.length > 2) s = s.slice(1, -1).trim();
		if (s === prev) break;
	}
	return s.replace(BOLD_LABEL_RE, "$1 ").replace(/\s+/gu, " ").trim();
}

/** Şekil veya tablo açıklamasındaki yinelenen "Şekil N:" / "Tablo N." önekini temizler. */
export function stripCaptionPrefix(
	raw: string,
	kind: "figure" | "table",
): { explicitNumber?: number; caption: string } {
	const cleaned = stripMarkdownWrappers(raw);
	const match = (kind === "figure" ? FIGURE_CAPTION_RE : TABLE_CAPTION_RE).exec(cleaned);
	if (!match) return { caption: cleaned };
	const explicitNumber = parseCaptionNumber(match[1]);
	return { ...(explicitNumber !== undefined ? { explicitNumber } : {}), caption: match[2].trim() };
}

/** Bağımsız bir `Şekil N: ...`, `*Şekil N. ...*` veya `Tablo N: ...` başlık satırını ayrıştırır. */
export function parseCaptionLine(line: string, kind?: "figure" | "table"): ParsedCaptionLine | null {
	const cleaned = stripMarkdownWrappers(line);
	if (!cleaned) return null;
	if (!kind || kind === "figure") {
		const m = FIGURE_CAPTION_RE.exec(cleaned);
		if (m) {
			const n = parseCaptionNumber(m[1]);
			return { kind: "figure", ...(n !== undefined ? { explicitNumber: n } : {}), caption: m[2].trim() };
		}
	}
	if (!kind || kind === "table") {
		const m = TABLE_CAPTION_RE.exec(cleaned);
		if (m) {
			const n = parseCaptionNumber(m[1]);
			return { kind: "table", ...(n !== undefined ? { explicitNumber: n } : {}), caption: m[2].trim() };
		}
	}
	return null;
}

/** Tek satırlık Markdown görsel sözdizimini (`![alt/açıklama](yol)`) ayrıştırır. */
export function parseFigureLine(line: string): ParsedFigureLine | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("![")) return null;
	const match = IMAGE_LINE_RE.exec(trimmed);
	if (!match) return null;

	const rawAlt = (match[1] ?? "").trim();
	const imagePath = (match[2] ?? match[3] ?? "").trim();
	const titleAttr = (match[4] ?? match[5] ?? "").trim();
	if (!imagePath) return null;

	const strippedAlt = stripCaptionPrefix(rawAlt, "figure");
	const caption = strippedAlt.caption || stripCaptionPrefix(titleAttr, "figure").caption || rawAlt;
	return {
		imagePath,
		altText: rawAlt,
		caption,
		...(strippedAlt.explicitNumber !== undefined ? { explicitNumber: strippedAlt.explicitNumber } : {}),
	};
}

/** Paragraf toplama döngüsünün durması gereken görsel veya şekil/tablo başlığı satırını tanır. */
export function isFigureOrCaptionStart(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length === 0) return false;
	const c0 = trimmed.charCodeAt(0);
	// Fast guard: only !, *, _, T/t, S/s, F/f, G/g, Ş (0x015e), ş (0x015f), ſ (0x017f) can start an image or figure/table caption.
	if (
		c0 !== 33 && c0 !== 42 && c0 !== 95 &&
		c0 !== 84 && c0 !== 116 &&
		c0 !== 83 && c0 !== 115 &&
		c0 !== 70 && c0 !== 102 &&
		c0 !== 71 && c0 !== 103 &&
		c0 !== 0x015e && c0 !== 0x015f &&
		c0 !== 0x017f
	) {
		return false;
	}
	if (c0 === 33) return parseFigureLine(trimmed) !== null;
	return parseCaptionLine(trimmed) !== null;
}

function popPrecedingCaption(blocks: DocxBlock[], kind: "figure" | "table"): string | undefined {
	const last = blocks[blocks.length - 1];
	if (!last || (last.type !== "paragraph" && last.type !== "callout")) return undefined;
	const parsed = parseCaptionLine(last.text, kind);
	if (!parsed) return undefined;
	blocks.pop();
	return parsed.caption;
}

/** Tablonun hemen önündeki `Tablo N: ...` başlık bloğunu tüketir ve temiz açıklamayı döndürür. */
export function consumePrecedingTableCaption(blocks: DocxBlock[]): string | undefined {
	return popPrecedingCaption(blocks, "table");
}

/**
 * `lines[startIndex]` bir Markdown görsel satırıysa, önceki veya hemen sonraki
 * `Şekil N: ...` / `*Şekil N. ...*` satırıyla birleştirerek `figure` bloğu ekler.
 */
export function consumeFigureBlock(lines: string[], startIndex: number, blocks: DocxBlock[]): number | null {
	const parsed = parseFigureLine(lines[startIndex] ?? "");
	if (!parsed) return null;

	let caption = popPrecedingCaption(blocks, "figure");
	let nextIndex = startIndex + 1;
	if (!caption) {
		let probe = startIndex + 1;
		if (probe < lines.length && lines[probe].trim().length === 0) probe += 1;
		const trailing = probe < lines.length ? parseCaptionLine(lines[probe], "figure") : null;
		if (trailing) {
			caption = trailing.caption;
			nextIndex = probe + 1;
		}
	}

	blocks.push({
		type: "figure",
		number: 0,
		caption: caption || parsed.caption || parsed.altText,
		imagePath: parsed.imagePath,
		...(parsed.altText ? { altText: parsed.altText } : {}),
		bookmarkId: "",
	});
	return nextIndex;
}

/**
 * Tüm bölümler üzerinde tek tip TypeScript şekil ve tablo numaralandırması uygular:
 * - Tablolar: 1'den başlayarak `katip_tablo_<n>` yer imi ve temiz başlık
 * - Şekiller (ve varsa PRISMA akış şeması): 1'den başlayarak `katip_sekil_<n>` yer imi ve temiz başlık
 */
export function assignFigureAndTableNumbers(
	sections: DocxSection[],
	hasPrismaFlowchart = false,
): { figures: DocxFigureEntry[]; tables: DocxTableEntry[] } {
	const figures: DocxFigureEntry[] = [];
	const tables: DocxTableEntry[] = [];
	let tableNum = 0;
	let figureNum = 0;

	const hasExplicitPrismaFigure =
		hasPrismaFlowchart &&
		sections.some((sec) =>
			sec.blocks.some(
				(b) => b.type === "figure" && (PRISMA_TITLE_RE.test(b.imagePath) || PRISMA_TITLE_RE.test(b.caption)),
			),
		);
	let prismaAssigned = !hasPrismaFlowchart || hasExplicitPrismaFigure;
	const pushPrismaFigure = (sectionTitle: string): void => {
		figureNum += 1;
		figures.push({
			number: figureNum,
			caption: "PRISMA 2020 Sistematik Derleme Akış Şeması",
			imagePath: "",
			sectionTitle,
			bookmarkId: `katip_sekil_${figureNum}`,
		});
		prismaAssigned = true;
	};

	for (const sec of sections) {
		for (const block of sec.blocks) {
			if (block.type === "table") {
				tableNum += 1;
				const bookmarkId = `katip_tablo_${tableNum}`;
				const firstCol = block.headers[0] ?? "";
				const rawCaption = block.caption ? stripCaptionPrefix(block.caption, "table").caption : "";
				const caption = rawCaption || `${sec.title}${firstCol ? ` (${firstCol})` : ""}`;
				block.number = tableNum;
				block.caption = caption;
				block.bookmarkId = bookmarkId;
				tables.push({ number: tableNum, caption, sectionTitle: sec.title, wide: Boolean(block.wide), bookmarkId });
			} else if (block.type === "figure") {
				figureNum += 1;
				const bookmarkId = `katip_sekil_${figureNum}`;
				const rawCaption = block.caption ? stripCaptionPrefix(block.caption, "figure").caption : "";
				const caption = rawCaption || block.altText || sec.title;
				block.number = figureNum;
				block.caption = caption;
				block.bookmarkId = bookmarkId;
				figures.push({ number: figureNum, caption, imagePath: block.imagePath, sectionTitle: sec.title, bookmarkId });
			}
		}
		if (!prismaAssigned && PRISMA_TITLE_RE.test(sec.title)) pushPrismaFigure(sec.title);
	}

	if (!prismaAssigned) pushPrismaFigure("PRISMA 2020");
	return { figures, tables };
}
