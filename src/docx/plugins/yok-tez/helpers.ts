import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import {
	AlignmentType, BorderStyle, ExternalHyperlink, Footer, Header, HeadingLevel, ImageRun,
	LineRuleType, PageNumber, Paragraph, type ParagraphChild, ShadingType, Table, TableCell,
	TableRow, TextRun, WidthType, convertMillimetersToTwip,
} from "docx";

import { formatBibliography, normalizeCitationStyle, normalizeCslLocale } from "../../../../scripts/lib/research/csl-formatter.mjs";
import { buildCrossReferenceRuns, createBookmarkedCaptionParagraph, type CrossReferenceTargets } from "../../ooxml-fields.js";
import { profileToTwips, type DocxParagraphAlignment, type DocxProfile, type DocxProfileTwips } from "../../profiles.js";
import type { DocxIntegrityReport, DocxIr, DocxSection, DocxSource } from "../../types.js";

export interface YokTheme {
	profile: DocxProfile;
	twips: DocxProfileTwips;
	fontBody: string;
	fontMono: string;
	alignment: (typeof AlignmentType)[keyof typeof AlignmentType];
	defaultRunColor: string;
	colors: {
		navy: string;
		navyLight: string;
		zebra: string;
		border: string;
		text: string;
		muted: string;
		link: string;
		passBg: string;
		passFg: string;
		warnBg: string;
		warnFg: string;
		failBg: string;
		failFg: string;
	};
}

export interface InlineStyle { font?: string; size?: number; color?: string; italics?: boolean; bold?: boolean; }
export interface BodyParagraphOptions extends InlineStyle {
	indent?: boolean;
	alignment?: (typeof AlignmentType)[keyof typeof AlignmentType];
	spacingAfter?: number;
	spacingBefore?: number;
	line?: number;
	keepNext?: boolean;
	pageBreakBefore?: boolean;
}
export interface VerificationSummary { verdict: string; sourceSummary: string | null; claimSummary: string | null; notes: string[]; }
export interface ProvenanceIntegrityCounts {
	clean: number;
	unknown: number;
	other: number;
	details?: Record<string, number>;
}
export interface ProvenanceSummary { commits: string[]; integrityCounts: ProvenanceIntegrityCounts; }

const LEADING_HEADING_NUMBER_RE = /^\d+(?:\.\d+)*\.?\s+/u;

export function stripLeadingHeadingNumber(title: string): string {
	const trimmed = title.trim();
	const stripped = trimmed.replace(LEADING_HEADING_NUMBER_RE, "").trim();
	return stripped.length > 0 ? stripped : trimmed;
}
export interface TableCaptionInfo { number: number; caption: string; wide: boolean; bookmarkId: string; }
export interface FigureCaptionInfo { number: number; caption: string; imagePath: string; bookmarkId: string; sectionTitle?: string; }

const ALIGNMENT_MAP: Record<DocxParagraphAlignment, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
	justified: AlignmentType.JUSTIFIED,
	left: AlignmentType.LEFT,
	center: AlignmentType.CENTER,
	right: AlignmentType.RIGHT,
};

export function createYokTheme(profile: DocxProfile, defaultRunColor?: string): YokTheme {
	return {
		profile,
		twips: profileToTwips(profile),
		fontBody: profile.font.body,
		fontMono: profile.font.mono,
		alignment: ALIGNMENT_MAP[profile.paragraph.alignment] ?? AlignmentType.JUSTIFIED,
		defaultRunColor: defaultRunColor ?? profile.colors.text,
		colors: {
			navy: profile.colors.primary,
			navyLight: profile.colors.accentLight,
			zebra: "F5F7FA",
			border: profile.colors.border,
			text: profile.colors.text,
			muted: profile.colors.muted,
			link: profile.colors.link,
			passBg: "DCFCE7",
			passFg: "166534",
			warnBg: "FEF3C7",
			warnFg: "92400E",
			failBg: "FEE2E2",
			failFg: "991B1B",
		},
	};
}

const INLINE_TOKEN_RE = /(\[([^\]]+)\]\((https?:\/\/[^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*|_([^_]+)_)/gu;
const HAS_INLINE_SYNTAX_RE = /[*`_[]/u;

/**
 * Strips run properties matching `w:docDefaults` and omits explicit `bold: false` / `italics: false`
 * to cut redundant OOXML `<w:rPr>` bloat (assumes a non-bold, non-italic base paragraph style such as `Normal`/plain `para()`).
 */
export function compactRunStyle(style: InlineStyle, theme: YokTheme): InlineStyle {
	const out: InlineStyle = {};
	if (style.font && style.font !== theme.fontBody) out.font = style.font;
	if (style.size !== undefined && style.size !== theme.twips.bodySizeHalfPt) out.size = style.size;
	if (style.color && style.color !== theme.defaultRunColor) out.color = style.color;
	if (style.bold === true) out.bold = true;
	if (style.italics === true) out.italics = true;
	return out;
}

function pushTextOrCrossRef(nodes: ParagraphChild[], text: string, style: InlineStyle, targets?: CrossReferenceTargets): void {
	if (!text) return;
	if (targets && ((targets.tables?.length ?? 0) > 0 || (targets.figures?.length ?? 0) > 0)) {
		nodes.push(...buildCrossReferenceRuns(text, targets, style));
	} else {
		nodes.push(new TextRun({ text, ...style }));
	}
}

export function parseInlineRuns(
	text: string,
	theme: YokTheme,
	baseStyle: InlineStyle = {},
	targets?: CrossReferenceTargets,
): ParagraphChild[] {
	const raw = String(text ?? "");
	const effectiveSize = baseStyle.size ?? theme.twips.bodySizeHalfPt;
	const effectiveColor = baseStyle.color ?? theme.colors.text;
	const style = compactRunStyle(
		{
			font: baseStyle.font ?? theme.fontBody,
			size: effectiveSize,
			color: effectiveColor,
			bold: baseStyle.bold,
			italics: baseStyle.italics,
		},
		theme,
	);
	if (!raw) return [new TextRun({ text: "", ...style })];
	if (!HAS_INLINE_SYNTAX_RE.test(raw)) {
		const nodes: ParagraphChild[] = [];
		pushTextOrCrossRef(nodes, raw, style, targets);
		return nodes;
	}
	const nodes: ParagraphChild[] = [];
	INLINE_TOKEN_RE.lastIndex = 0;
	let lastIdx = 0;
	let match: RegExpExecArray | null;
	while ((match = INLINE_TOKEN_RE.exec(raw)) !== null) {
		if (match.index > lastIdx) pushTextOrCrossRef(nodes, raw.slice(lastIdx, match.index), style, targets);
		if (match[2] && match[3]) {
			const linkStyle = compactRunStyle({ ...style, color: theme.colors.link }, theme);
			nodes.push(new ExternalHyperlink({ link: match[3], children: [new TextRun({ text: match[2], ...linkStyle, underline: {} })] }));
		} else if (match[4]) {
			pushTextOrCrossRef(nodes, match[4], { ...style, bold: true }, targets);
		} else if (match[5]) {
			const codeStyle = compactRunStyle({ font: theme.fontMono, size: Math.max(18, effectiveSize - 4), color: effectiveColor }, theme);
			nodes.push(new TextRun({ text: match[5], ...codeStyle }));
		} else if (match[6] || match[7]) {
			pushTextOrCrossRef(nodes, match[6] ?? match[7], { ...style, italics: true }, targets);
		}
		lastIdx = INLINE_TOKEN_RE.lastIndex;
	}
	if (lastIdx < raw.length) pushTextOrCrossRef(nodes, raw.slice(lastIdx), style, targets);
	return nodes.length > 0 ? nodes : [new TextRun({ text: raw, ...style })];
}

export function createBodyParagraph(
	text: string,
	theme: YokTheme,
	options: BodyParagraphOptions = {},
	targets?: CrossReferenceTargets,
): Paragraph {
	const {
		indent = true,
		alignment = theme.alignment,
		spacingAfter = theme.profile.paragraph.spacingAfterTwip,
		spacingBefore = theme.profile.paragraph.spacingBeforeTwip,
		line = theme.twips.lineTwip,
		size = theme.twips.bodySizeHalfPt,
		color = theme.colors.text,
		italics = false,
		bold = false,
		keepNext = false,
		pageBreakBefore = false,
	} = options;
	const firstLine = indent && theme.twips.firstLineIndentTwip > 0 ? theme.twips.firstLineIndentTwip : 0;
	return new Paragraph({
		alignment,
		keepNext,
		pageBreakBefore,
		indent: firstLine > 0 ? { firstLine } : undefined,
		spacing: { before: spacingBefore, after: spacingAfter, line, lineRule: LineRuleType.AUTO },
		children: parseInlineRuns(text, theme, { font: theme.fontBody, size, color, italics, bold }, targets),
	});
}

export function createCenteredHeading(
	text: string,
	theme: YokTheme,
	options: { heading?: (typeof HeadingLevel)[keyof typeof HeadingLevel] | null; style?: string; pageBreakBefore?: boolean; size?: number } = {},
): Paragraph {
	const heading = options.heading === null ? undefined : (options.heading ?? HeadingLevel.HEADING_1);
	return new Paragraph({
		heading,
		style: options.style,
		alignment: AlignmentType.CENTER,
		pageBreakBefore: options.pageBreakBefore ?? false,
		keepNext: true,
		spacing: { before: 240, after: 200, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
		children: [new TextRun({ text, font: theme.fontBody, size: options.size ?? theme.twips.heading1SizeHalfPt, bold: true, color: theme.colors.navy })],
	});
}

export function buildSectionFooter(theme: YokTheme): Footer {
	return new Footer({
		children: [new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 0, after: 0 }, children: [new TextRun({ children: [PageNumber.CURRENT], font: theme.fontBody, size: 20, color: theme.colors.muted })] })],
	});
}

export function buildRunningHeader(title: string, theme: YokTheme): Header {
	const shortTitle = title.length > 78 ? `${title.slice(0, 75)}...` : title;
	return new Header({
		children: [
			new Paragraph({
				alignment: AlignmentType.RIGHT,
				spacing: { before: 0, after: 80 },
				border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border, space: 4 } },
				children: [new TextRun({ text: shortTitle, font: theme.fontBody, size: 18, italics: true, color: theme.colors.muted })],
			}),
		],
	});
}

function extractBullets(raw: string, sectionHeader: string): string[] {
	const match = new RegExp(`## ${sectionHeader}\\s*\\n([\\s\\S]*?)(?:\\n## |$)`, "iu").exec(raw);
	if (!match) return [];
	return match[1].split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
}

export function parseVerificationSummary(
	verificationRaw: string | null,
	integrityReport?: DocxIntegrityReport | null,
): VerificationSummary {
	const raw = verificationRaw ?? "";
	const verdictMatch = /Motor hükmü:\s*\*\*([^*]+)\*\*/iu.exec(raw);
	const summaryMatch = /-\s*Kaynak:\s*([^\n]+)/iu.exec(raw);
	const countsMatch = /-\s*Destekliyor:\s*([^\n]+)/iu.exec(raw);
	const notes = extractBullets(raw, "Notlar");
	if (verdictMatch) {
		return {
			verdict: verdictMatch[1].trim(),
			sourceSummary: summaryMatch ? summaryMatch[1].trim() : null,
			claimSummary: countsMatch ? countsMatch[1].trim() : null,
			notes,
		};
	}
	if (integrityReport?.summary) {
		const s = integrityReport.summary;
		const total = Number(s.total ?? integrityReport.results?.length ?? 0);
		const verified = Number(s.verified ?? 0);
		const retracted = Number(s.retracted ?? 0);
		const notFound = Number(s.notFound ?? 0);
		const mismatch = Number(s.metadataMismatch ?? 0);
		const corrected = Number(s.corrected ?? 0);
		const concern = Number(s.concern ?? 0);
		const unverified = Number(s.unverified ?? 0);
		const suspected = (integrityReport.results ?? []).filter((r) => r?.suspectedHallucination === true).length;
		const hasCritical = retracted > 0 || notFound > 0 || mismatch > 0 || suspected > 0;
		const hasNotes = corrected > 0 || concern > 0 || unverified > 0 || Number(s.journalWarnings ?? 0) > 0;
		const verdict = total === 0
			? "DOĞRULANMADI"
			: hasCritical
				? "FAIL"
				: hasNotes
					? "PASS WITH NOTES"
					: "PASS";
		const sourceParts = [`${total} kaynak`, `${verified} doğrulandı`];
		if (corrected > 0) sourceParts.push(`${corrected} düzeltildi`);
		if (unverified > 0) sourceParts.push(`${unverified} doğrulanmadı`);
		if (notFound > 0) sourceParts.push(`${notFound} bulunamadı`);
		if (mismatch > 0) sourceParts.push(`${mismatch} uyuşmazlık`);
		if (retracted > 0) sourceParts.push(`${retracted} geri çekildi`);
		const extraNotes = Array.isArray(integrityReport.notes) ? integrityReport.notes.filter((n) => typeof n === "string" && n.trim()) : [];
		return {
			verdict,
			sourceSummary: summaryMatch ? summaryMatch[1].trim() : sourceParts.join(" · "),
			claimSummary: countsMatch ? countsMatch[1].trim() : null,
			notes: notes.length > 0 ? notes : extraNotes,
		};
	}
	return {
		verdict: "DOĞRULANMADI",
		sourceSummary: summaryMatch ? summaryMatch[1].trim() : null,
		claimSummary: countsMatch ? countsMatch[1].trim() : null,
		notes,
	};
}

export function formatIntegrityCountsLine(counts: ProvenanceIntegrityCounts): string {
	const parts = [`${counts.clean} clean`, `${counts.unknown} unknown`];
	const detailEntries = counts.details
		? Object.entries(counts.details).filter(([, value]) => value > 0)
		: [];
	if (detailEntries.length > 0) {
		for (const [label, value] of detailEntries) parts.push(`${value} ${label}`);
	} else if (counts.other > 0) {
		parts.push(`${counts.other} other`);
	}
	return `Kaynak Bütünlüğü: ${parts.join(", ")}`;
}

export function parseProvenanceSummary(
	provenanceRaw: string | null,
	sources?: readonly DocxSource[],
	integrityReport?: DocxIntegrityReport | null,
): ProvenanceSummary {
	const raw = provenanceRaw ?? "";
	const commits = extractBullets(raw, "Commit zinciri");

	if (integrityReport?.summary) {
		const s = integrityReport.summary;
		const clean = Number(s.verified ?? 0);
		const unknown = Number(s.unverified ?? 0);
		const details: Record<string, number> = {};
		const recordDetail = (key: string, val: unknown) => {
			const n = Number(val ?? 0);
			if (n > 0) details[key] = n;
		};
		recordDetail("corrected", s.corrected);
		recordDetail("concern", s.concern);
		recordDetail("not_found", s.notFound);
		recordDetail("metadata_mismatch", s.metadataMismatch);
		recordDetail("retracted", s.retracted);
		const other = Object.values(details).reduce((acc, n) => acc + n, 0);
		return {
			commits,
			integrityCounts: { clean, unknown, other, ...(other > 0 ? { details } : {}) },
		};
	}

	const integrityCounts: ProvenanceIntegrityCounts = { clean: 0, unknown: 0, other: 0 };
	const details: Record<string, number> = {};
	const bulletLines = extractBullets(raw, "Kaynaklar");
	for (const line of bulletLines) {
		const match = /bütünlük:\s*([a-z0-9_-]+)/iu.exec(line);
		const token = match?.[1]?.toLowerCase();
		if (token === "clean" || token === "verified") integrityCounts.clean += 1;
		else if (token === "unknown" || token === "unverified") integrityCounts.unknown += 1;
		else {
			integrityCounts.other += 1;
			if (token) details[token] = (details[token] ?? 0) + 1;
		}
	}

	if (bulletLines.length === 0 && Array.isArray(sources) && sources.length > 0) {
		for (const src of sources) {
			const token = (src.integrity ?? "unknown").trim().toLowerCase() || "unknown";
			if (token === "clean" || token === "verified" || token === "ok") integrityCounts.clean += 1;
			else if (token === "unknown" || token === "unverified") integrityCounts.unknown += 1;
			else {
				integrityCounts.other += 1;
				details[token] = (details[token] ?? 0) + 1;
			}
		}
	}

	if (Object.keys(details).length > 0) {
		integrityCounts.details = details;
	}
	return { commits, integrityCounts };
}

export function getVerdictColors(verdict: string, theme: YokTheme): { bg: string; fg: string } {
	const upper = verdict.toUpperCase();
	if (upper.includes("PASS WITH NOTES") || upper.includes("WARN")) return { bg: theme.colors.warnBg, fg: theme.colors.warnFg };
	if (upper.includes("PASS")) return { bg: theme.colors.passBg, fg: theme.colors.passFg };
	return { bg: theme.colors.failBg, fg: theme.colors.failFg };
}

export function makeSimpleCell(
	width: number,
	text: string,
	theme: YokTheme,
	options: { fill: string; color: string; bold?: boolean; size?: number; topBottomPad?: number },
): TableCell {
	const pad = options.topBottomPad ?? 80;
	const border = { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border };
	return new TableCell({
		width: { size: width, type: WidthType.DXA },
		shading: { type: ShadingType.CLEAR, fill: options.fill },
		borders: { top: border, bottom: border, left: border, right: border },
		margins: { top: pad, bottom: pad, left: 140, right: 140 },
		children: [new Paragraph({ spacing: { before: 0, after: 0 }, children: [new TextRun({ text, font: theme.fontBody, size: options.size ?? 21, bold: options.bold ?? false, color: options.color })] })],
	});
}

export function computeColumnWidths(headers: string[], rows: string[][], totalWidthTwip: number): number[] {
	const colCount = headers.length;
	if (colCount === 0) return [];
	const total = Math.floor(totalWidthTwip);
	if (!Number.isFinite(total) || total <= 0) return headers.map(() => 0);
	if (total <= colCount) return headers.map((_, idx) => (idx < total ? 1 : 0));
	const maxLens = headers.map((h, colIdx) => {
		let max = String(h ?? "").length;
		for (const row of rows) max = Math.max(max, String(row[colIdx] ?? "").length);
		return Math.min(48, Math.max(8, max));
	});
	const minPerCol = Math.min(900, Math.max(1, Math.floor(total / colCount)));
	const widths = new Array<number>(colCount).fill(0);
	const fixed = new Array<boolean>(colCount).fill(false);
	let remWidth = total;
	let remWeight = maxLens.reduce((a, b) => a + b, 0) || colCount;
	while (true) {
		let newlyFixed = false;
		for (let i = 0; i < colCount; i += 1) {
			if (fixed[i]) continue;
			if ((maxLens[i] / remWeight) * remWidth < minPerCol) {
				fixed[i] = true;
				widths[i] = minPerCol;
				remWidth -= minPerCol;
				remWeight -= maxLens[i];
				newlyFixed = true;
			}
		}
		if (!newlyFixed) break;
	}
	let assigned = 0;
	let lastFree = -1;
	for (let i = 0; i < colCount; i += 1) {
		if (fixed[i]) { assigned += widths[i]; continue; }
		lastFree = i;
		widths[i] = remWeight > 0 ? Math.floor((maxLens[i] / remWeight) * remWidth) : minPerCol;
		assigned += widths[i];
	}
	if (lastFree >= 0) widths[lastFree] += total - assigned;
	else if (assigned !== total) widths[colCount - 1] += total - assigned;
	return widths;
}

export function buildStyledTable(
	headers: string[],
	rows: string[][],
	totalWidthTwip: number,
	theme: YokTheme,
	{ compact = false, targets }: { compact?: boolean; targets?: CrossReferenceTargets } = {},
): Table {
	const colWidths = computeColumnWidths(headers, rows, totalWidthTwip);
	const fontSize = compact ? 18 : 20;
	const cellSpacing = { before: 0, after: 0, line: 240, lineRule: LineRuleType.AUTO } as const;
	const hdrMargins = { top: 100, bottom: 100, left: 110, right: 110 } as const;
	const bodyMargins = { top: 80, bottom: 80, left: 110, right: 110 } as const;
	const hdrShading = { type: ShadingType.CLEAR, fill: theme.colors.navy } as const;
	const zebraShading = { type: ShadingType.CLEAR, fill: theme.colors.zebra } as const;
	const hdrStyle: InlineStyle = { font: theme.fontBody, size: fontSize, bold: true, color: "FFFFFF" };
	const bodyStyle: InlineStyle = { font: theme.fontBody, size: fontSize, color: theme.colors.text };
	const makeCell = (text: string, width: number, shading: typeof hdrShading | typeof zebraShading | undefined, style: InlineStyle, margins: typeof hdrMargins | typeof bodyMargins) =>
		new TableCell({
			width: { size: width, type: WidthType.DXA },
			...(shading ? { shading } : {}),
			margins,
			children: [new Paragraph({ alignment: AlignmentType.LEFT, spacing: cellSpacing, children: parseInlineRuns(text, theme, style, targets) })],
		});

	return new Table({
		width: { size: totalWidthTwip, type: WidthType.DXA },
		columnWidths: colWidths,
		borders: {
			top: { style: BorderStyle.SINGLE, size: 6, color: theme.colors.navy },
			bottom: { style: BorderStyle.SINGLE, size: 6, color: theme.colors.navy },
			left: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border },
			right: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border },
			insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border },
			insideVertical: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border },
		},
		rows: [
			new TableRow({ tableHeader: true, cantSplit: true, children: headers.map((h, idx) => makeCell(h, colWidths[idx], hdrShading, hdrStyle, hdrMargins)) }),
			...rows.map((row, rIdx) => {
				const shd = rIdx % 2 === 1 ? zebraShading : undefined;
				return new TableRow({ cantSplit: true, children: headers.map((_, cIdx) => makeCell(row[cIdx] ?? "", colWidths[cIdx], shd, bodyStyle, bodyMargins)) });
			}),
		],
	});
}

export function buildCalloutBox(text: string, theme: YokTheme, targets?: CrossReferenceTargets): Paragraph {
	return new Paragraph({
		alignment: theme.alignment,
		spacing: { before: 120, after: 140, line: 300, lineRule: LineRuleType.AUTO },
		indent: { left: convertMillimetersToTwip(5), right: convertMillimetersToTwip(5) },
		shading: { type: ShadingType.CLEAR, fill: theme.colors.navyLight },
		border: { left: { style: BorderStyle.SINGLE, size: 18, color: theme.colors.navy, space: 8 } },
		children: parseInlineRuns(text, theme, { font: theme.fontBody, size: Math.max(18, theme.twips.bodySizeHalfPt - 2), italics: true, color: theme.colors.text }, targets),
	});
}

export function detectImageMeta(buf: Buffer, filePath: string): { type: "png" | "jpg" | "gif" | "bmp"; width: number; height: number } | null {
	if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return { type: "png", width: buf.readUInt32BE(16) || 480, height: buf.readUInt32BE(20) || 320 };
	}
	if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 < buf.length) {
			if (buf[offset] !== 0xff) { offset += 1; continue; }
			const marker = buf[offset + 1];
			if (marker >= 0xc0 && marker <= 0xc3) {
				return { type: "jpg", height: buf.readUInt16BE(offset + 5) || 320, width: buf.readUInt16BE(offset + 7) || 480 };
			}
			const len = buf.readUInt16BE(offset + 2);
			if (len < 2) break;
			offset += 2 + len;
		}
		return { type: "jpg", width: 480, height: 320 };
	}
	if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
		return { type: "gif", width: buf.readUInt16LE(6) || 480, height: buf.readUInt16LE(8) || 320 };
	}
	const ext = extname(filePath).toLowerCase();
	if (ext === ".bmp" && buf.length >= 26) {
		return { type: "bmp", width: Math.abs(buf.readInt32LE(18)) || 480, height: Math.abs(buf.readInt32LE(22)) || 320 };
	}
	return null;
}

export function resolveFigurePath(imagePath: string, ir: DocxIr, outPath: string, workspace?: string): string | null {
	const raw = imagePath.trim();
	if (!raw || /^https?:\/\//iu.test(raw)) return null;
	if (isAbsolute(raw)) return existsSync(raw) ? raw : null;
	const candidates = [
		ir.paths?.final ? resolve(dirname(ir.paths.final), raw) : null,
		workspace ? resolve(workspace, raw) : null,
		workspace ? resolve(workspace, "outputs", raw) : null,
		resolve(dirname(outPath), raw),
	].filter((p): p is string => Boolean(p));
	return candidates.find((p) => existsSync(p)) ?? null;
}

function hasSupportedImageHeader(filePath: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const header = Buffer.alloc(10);
		const bytes = readSync(fd, header, 0, 10, 0);
		if (bytes >= 4 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return true;
		if (bytes >= 2 && header[0] === 0xff && header[1] === 0xd8) return true;
		if (bytes >= 4 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38) return true;
		return extname(filePath).toLowerCase() === ".bmp" && bytes >= 2;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* ignore */ }
		}
	}
}

export interface PreloadedFigureAsset {
	resolvedPath: string;
	data: Buffer;
	meta: { type: "png" | "jpg" | "gif" | "bmp"; width: number; height: number };
}

/** Benzersiz görsel yollarını tekilleştirerek paralel `fs.promises.readFile` ile önceden yükler. */
export async function preloadFigureAssets(
	imagePaths: Iterable<string>,
	ir: DocxIr,
	outPath: string,
	workspace?: string,
): Promise<Map<string, PreloadedFigureAsset | null>> {
	const rawToResolved = new Map<string, string | null>();
	const uniqueResolved = new Set<string>();
	for (const imagePath of imagePaths) {
		const raw = imagePath.trim();
		if (!raw || rawToResolved.has(raw)) continue;
		const resolved = resolveFigurePath(raw, ir, outPath, workspace);
		rawToResolved.set(raw, resolved);
		if (resolved) uniqueResolved.add(resolved);
	}
	const byResolved = new Map<string, PreloadedFigureAsset | null>();
	await Promise.all(
		[...uniqueResolved].map(async (resolvedPath) => {
			try {
				if (!hasSupportedImageHeader(resolvedPath)) {
					byResolved.set(resolvedPath, null);
					return;
				}
				const data = await readFile(resolvedPath);
				const meta = detectImageMeta(data, resolvedPath);
				byResolved.set(resolvedPath, meta ? { resolvedPath, data, meta } : null);
			} catch {
				byResolved.set(resolvedPath, null);
			}
		}),
	);
	const out = new Map<string, PreloadedFigureAsset | null>();
	for (const [raw, resolved] of rawToResolved) {
		out.set(raw, resolved ? (byResolved.get(resolved) ?? null) : null);
	}
	return out;
}

export function buildFigureParagraphs(
	fig: { number: number; caption: string; imagePath: string; bookmarkId: string },
	theme: YokTheme,
	ir: DocxIr,
	outPath: string,
	workspace?: string,
	preloaded?: ReadonlyMap<string, PreloadedFigureAsset | null>,
): Paragraph[] {
	const rawKey = fig.imagePath.trim();
	let visualPara: Paragraph | null = null;
	let asset: PreloadedFigureAsset | null | undefined = rawKey && preloaded?.has(rawKey) ? preloaded.get(rawKey) : undefined;
	if (asset === undefined) {
		const resolved = resolveFigurePath(fig.imagePath, ir, outPath, workspace);
		if (resolved && hasSupportedImageHeader(resolved)) {
			try {
				const data = readFileSync(resolved);
				const meta = detectImageMeta(data, resolved);
				asset = meta ? { resolvedPath: resolved, data, meta } : null;
			} catch {
				asset = null;
			}
		} else {
			asset = null;
		}
	}
	if (asset) {
		const maxW = 490;
		const maxH = 540;
		const scale = Math.min(1, maxW / asset.meta.width, maxH / asset.meta.height);
		visualPara = new Paragraph({
			alignment: AlignmentType.CENTER,
			keepNext: true,
			spacing: { before: 160, after: 80 },
			children: [new ImageRun({ type: asset.meta.type, data: asset.data, transformation: { width: Math.max(80, Math.round(asset.meta.width * scale)), height: Math.max(60, Math.round(asset.meta.height * scale)) } })],
		});
	}
	if (!visualPara) {
		visualPara = new Paragraph({
			alignment: AlignmentType.CENTER,
			keepNext: true,
			spacing: { before: 160, after: 80, line: 280, lineRule: LineRuleType.AUTO },
			shading: { type: ShadingType.CLEAR, fill: theme.colors.navyLight },
			border: {
				top: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border, space: 6 },
				bottom: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border, space: 6 },
				left: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border, space: 6 },
				right: { style: BorderStyle.SINGLE, size: 4, color: theme.colors.border, space: 6 },
			},
			children: [new TextRun({ text: `[Şekil ${fig.number} görsel yer tutucusu${fig.imagePath ? `: ${fig.imagePath}` : ""}]`, font: theme.fontBody, size: 20, italics: true, color: theme.colors.muted })],
		});
	}
	const captionPara = createBookmarkedCaptionParagraph({
		kind: "Şekil",
		number: fig.number,
		caption: fig.caption,
		bookmarkId: fig.bookmarkId,
		font: theme.fontBody,
		size: Math.max(18, theme.twips.bodySizeHalfPt - 2),
		color: theme.colors.navy,
		captionColor: theme.colors.text,
		alignment: AlignmentType.CENTER,
		keepNext: false,
	});
	return [visualPara, captionPara];
}

export function buildCslBibliographyParagraphs(
	ir: DocxIr,
	theme: YokTheme,
	citationStyle: string,
	locale: string,
): Paragraph[] {
	const style = normalizeCitationStyle(citationStyle);
	const normLocale = normalizeCslLocale(locale);
	const entries = ir.formattedBibliography && ir.formattedBibliography.length > 0
		? ir.formattedBibliography
		: ir.sources.length > 0
			? formatBibliography(ir.sources, { style, locale: normLocale }).entries.map((e) => ({ index: e.index, citekey: e.id, text: e.text }))
			: [];

	const sourceByKey = new Map<string, DocxSource>();
	for (const src of ir.sources) {
		if (src.citekey) sourceByKey.set(src.citekey, src);
		if (src.id) sourceByKey.set(src.id, src);
	}

	const hangTwip = convertMillimetersToTwip(12.5);
	const bibSize = Math.max(18, theme.twips.bodySizeHalfPt - 2);
	return entries.map((entry) => {
		const src = entry.citekey ? sourceByKey.get(entry.citekey) : undefined;
		const runs: ParagraphChild[] = [];
		const urlMatch = /(https?:\/\/[^\s]+)$/u.exec(entry.text.trim());
		if (urlMatch) {
			const before = entry.text.trim().slice(0, urlMatch.index);
			if (before) runs.push(new TextRun({ text: before, font: theme.fontBody, size: bibSize, color: theme.colors.text }));
			runs.push(new ExternalHyperlink({ link: urlMatch[1], children: [new TextRun({ text: urlMatch[1], font: theme.fontBody, size: bibSize, color: theme.colors.link, underline: {} })] }));
		} else {
			runs.push(new TextRun({ text: entry.text, font: theme.fontBody, size: bibSize, color: theme.colors.text }));
		}
		if (src?.integrity && src.integrity !== "clean") {
			runs.push(new TextRun({ text: ` [Bütünlük: ${src.integrity}]`, font: theme.fontBody, size: Math.max(18, bibSize - 2), italics: true, color: theme.colors.warnFg }));
		}
		return new Paragraph({
			alignment: AlignmentType.LEFT,
			indent: { left: hangTwip, hanging: hangTwip },
			spacing: { before: 0, after: 120, line: 240, lineRule: LineRuleType.AUTO },
			children: runs,
		});
	});
}

export function collectCaptionsAndTargets(
	ir: DocxIr,
	bodySections: DocxSection[],
): { tableCaptions: TableCaptionInfo[]; figureCaptions: FigureCaptionInfo[]; targets: CrossReferenceTargets } {
	const tableCaptions: TableCaptionInfo[] = [];
	const figureCaptions: FigureCaptionInfo[] = [];
	const seenTableNums = new Set<number>();
	const seenFigureNums = new Set<number>();
	let tableSeq = 0;
	let figureSeq = 0;

	for (const sec of bodySections) {
		for (const block of sec.blocks) {
			if (block.type === "table") {
				tableSeq += 1;
				const number = block.number ?? tableSeq;
				const firstCol = block.headers?.[0] ?? "";
				const caption = block.caption ?? `${sec.title}${firstCol ? ` (${firstCol})` : ""}`;
				const bookmarkId = block.bookmarkId ?? `katip_tablo_${number}`;
				if (!seenTableNums.has(number)) {
					seenTableNums.add(number);
					tableCaptions.push({ number, caption, wide: Boolean(block.wide), bookmarkId });
				}
			} else if (block.type === "figure") {
				figureSeq += 1;
				const number = block.number || figureSeq;
				const bookmarkId = block.bookmarkId || `katip_sekil_${number}`;
				if (!seenFigureNums.has(number)) {
					seenFigureNums.add(number);
					figureCaptions.push({ number, caption: block.caption || sec.title, imagePath: block.imagePath, bookmarkId, sectionTitle: sec.title });
				}
			}
		}
	}

	for (const fig of ir.figures ?? []) {
		if (!seenFigureNums.has(fig.number)) {
			seenFigureNums.add(fig.number);
			figureCaptions.push({ number: fig.number, caption: fig.caption, imagePath: fig.imagePath, bookmarkId: fig.bookmarkId, sectionTitle: fig.sectionTitle });
		}
	}
	figureCaptions.sort((a, b) => a.number - b.number);
	tableCaptions.sort((a, b) => a.number - b.number);

	return {
		tableCaptions,
		figureCaptions,
		targets: {
			tables: tableCaptions.map((t) => ({ number: t.number, bookmarkId: t.bookmarkId })),
			figures: figureCaptions.map((f) => ({ number: f.number, bookmarkId: f.bookmarkId })),
		},
	};
}

export function findPrismaImageIfPresent(ir: DocxIr, outPath: string, workspace?: string): string {
	const candidates = [
		join(dirname(outPath), `${ir.slug}-prisma.png`),
		workspace ? join(workspace, "outputs", `${ir.slug}-prisma.png`) : null,
	].filter((p): p is string => Boolean(p));
	return candidates.find((p) => existsSync(p)) ?? "";
}

const TR_LOWER_WORDS = new Set(["ve", "veya", "ile", "de", "da", "için", "gibi", "ya", "ki", "mi", "mı", "mu", "mü"]);

/** Türkçe kurallarına uygun Başlık Düzeni (Title Case); bilinen kısaltmaları korur. */
export function toTurkishTitleCase(text: string): string {
	const clean = text.trim();
	if (!clean) return "";
	return clean
		.split(/\s+/u)
		.map((word, idx) => {
			if (!word) return word;
			// Preserve acronyms / mixed technical terms like LLM, PRISMA, LoRA/QLoRA, TR, BPE, S2, COVID-19
			if (/^[A-ZÇĞİÖŞÜ0-9][A-ZÇĞİÖŞÜ0-9\-/.:+]{1,}$/u.test(word) || /[a-z][A-Z]/u.test(word)) {
				return word;
			}
			const lower = word.toLocaleLowerCase("tr-TR");
			if (idx > 0 && TR_LOWER_WORDS.has(lower)) return lower;
			return lower.charAt(0).toLocaleUpperCase("tr-TR") + lower.slice(1);
		})
		.join(" ");
}

/** Tablo/şekil açıklamalarının nokta ile bitmesini sağlar. */
export function ensureTrailingPeriod(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	return /[.?!…]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

const KNOWN_ABBREVIATIONS: ReadonlyArray<[string, string]> = [
	["AI", "Yapay Zekâ (Artificial Intelligence)"],
	["APA", "Amerikan Psikoloji Derneği (American Psychological Association)"],
	["BAP", "Bilimsel Araştırma Projeleri Koordinasyon Birimi"],
	["BERT", "Çift Yönlü Kodlayıcı Dönüştürücü Temsilleri (Bidirectional Encoder Representations from Transformers)"],
	["BPE", "Bayt Çifti Kodlaması (Byte Pair Encoding)"],
	["CI", "Güven Aralığı (Confidence Interval)"],
	["CSL", "Atıf Biçimi Dili (Citation Style Language)"],
	["DOI", "Sayısal Nesne Tanımlayıcı (Digital Object Identifier)"],
	["GRADE", "Önerilerin Değerlendirilmesi, Geliştirilmesi ve Derecelendirilmesi (Grading of Recommendations Assessment, Development and Evaluation)"],
	["JBI", "Joanna Briggs Enstitüsü (Joanna Briggs Institute)"],
	["KAEÜ", "Kırşehir Ahi Evran Üniversitesi"],
	["LLM", "Büyük Dil Modeli (Large Language Model)"],
	["LoRA", "Düşük Sıralı Uyarlama (Low-Rank Adaptation)"],
	["NLP", "Doğal Dil İşleme (Natural Language Processing)"],
	["OR", "Olasılık Oranı (Odds Ratio)"],
	["ORCID", "Açık Araştırmacı ve Katkı Sağlayıcı Kimliği (Open Researcher and Contributor ID)"],
	["PDF", "Taşınabilir Belge Biçimi (Portable Document Format)"],
	["PICO", "Popülasyon, Müdahale, Karşılaştırma, Sonuç (Population, Intervention, Comparison, Outcome)"],
	["PMID", "PubMed Tanımlayıcı Numarası (PubMed Identifier)"],
	["PRISMA", "Sistematik Derlemeler ve Meta-Analizler İçin Tercih Edilen Raporlama Öğeleri"],
	["QLoRA", "Nicemlenmiş Düşük Sıralı Uyarlama (Quantized Low-Rank Adaptation)"],
	["RAG", "Erişim Destekli Üretim / Doğrulama (Retrieval-Augmented Generation)"],
	["RCT", "Randomize Kontrollü Çalışma (Randomized Controlled Trial)"],
	["ROUGE-L", "En Uzun Ortak Alt Dizi Tabanlı Özetleme Değerlendirme Ölçütü"],
	["S2", "Semantic Scholar Akademik Dizini"],
	["SBE", "Sağlık Bilimleri Enstitüsü"],
	["SD", "Standart Sapma (Standard Deviation)"],
	["TR Dizin", "TÜBİTAK ULAKBİM Türkiye Bilimsel ve Teknik Makaleler Dizini"],
	["TÜBİTAK", "Türkiye Bilimsel ve Teknolojik Araştırma Kurumu"],
	["WHO", "Dünya Sağlık Örgütü (World Health Organization)"],
	["YÖK", "Yükseköğretim Kurulu"],
];

const KNOWN_SYMBOLS: ReadonlyArray<[string, string, RegExp]> = [
	["%", "Yüzde", /%/u],
	["n", "Örneklem veya Çalışma Sayısı", /\bn\s*=\s*\d+/iu],
	["p", "İstatistiksel Anlamlılık Düzeyi", /\bp\s*[<>=]\s*0[.,]\d+/iu],
	["±", "Artı veya Eksi (Standart Sapma Aralığı)", /±/u],
	["≤", "Küçük veya Eşit", /≤/u],
	["≥", "Büyük veya Eşit", /≥/u],
];

const KNOWN_ABBR_LOOKUP = new Map<string, string>(KNOWN_ABBREVIATIONS);
const KNOWN_ABBR_RE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${[...KNOWN_ABBREVIATIONS]
		.map(([abbr]) => abbr)
		.sort((a, b) => b.length - a.length)
		.map((abbr) => abbr.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
		.join("|")})(?![\\p{L}\\p{N}])`,
	"gu",
);

/** Rapor metninden kullanılan simgeleri ve alfabetik kısaltma listesini otomatik çıkarır. */
export function extractSymbolsAndAbbreviations(
	ir: DocxIr,
): { symbols: Array<[string, string]>; abbreviations: Array<[string, string]> } {
	const foundSymbols = new Array<boolean>(KNOWN_SYMBOLS.length).fill(false);
	let remainingSymbols = KNOWN_SYMBOLS.length;
	const abbrMap = new Map<string, string>();
	abbrMap.set("KAEÜ", "Kırşehir Ahi Evran Üniversitesi");
	const totalAbbrs = KNOWN_ABBR_LOOKUP.size;

	const scanChunk = (text: string | null | undefined): void => {
		if (!text || (remainingSymbols === 0 && abbrMap.size >= totalAbbrs)) return;
		if (remainingSymbols > 0) {
			for (let i = 0; i < KNOWN_SYMBOLS.length; i += 1) {
				if (!foundSymbols[i] && KNOWN_SYMBOLS[i][2].test(text)) {
					foundSymbols[i] = true;
					remainingSymbols -= 1;
				}
			}
		}
		if (abbrMap.size < totalAbbrs) {
			KNOWN_ABBR_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = KNOWN_ABBR_RE.exec(text)) !== null) {
				const token = m[0];
				if (!abbrMap.has(token)) {
					const desc = KNOWN_ABBR_LOOKUP.get(token);
					if (desc) abbrMap.set(token, desc);
					if (abbrMap.size >= totalAbbrs) break;
				}
			}
		}
	};

	scanChunk(ir.title);
	scanChunk(ir.abstractTr);
	scanChunk(ir.abstractEn);
	scanChunk(ir.markdownRaw);
	for (const s of ir.sections) {
		scanChunk(s.title);
		for (const b of s.blocks) {
			if (b.type === "paragraph" || b.type === "callout" || b.type === "subheading") {
				scanChunk(b.text);
			} else if (b.type === "list") {
				for (const item of b.items) scanChunk(item);
			} else if (b.type === "table") {
				for (const h of b.headers) scanChunk(h);
				for (const row of b.rows) for (const cell of row) scanChunk(cell);
			}
		}
	}

	const symbols: Array<[string, string]> = [];
	for (let i = 0; i < KNOWN_SYMBOLS.length; i += 1) {
		if (foundSymbols[i]) symbols.push([KNOWN_SYMBOLS[i][0], KNOWN_SYMBOLS[i][1]]);
	}
	if (symbols.length === 0) {
		symbols.push(["%", "Yüzde"], ["n", "Örneklem Sayısı"]);
	}

	const abbreviations = [...abbrMap.entries()].sort((a, b) => a[0].localeCompare(b[0], "tr-TR"));
	return { symbols, abbreviations };
}

/** KAEÜ kurallarına uygun üç çizgili (dikey çizgisiz, beyaz başlıklı, ≤10 pt) akademik tablo üretir. */
export function buildThreeLineTable(
	headers: string[],
	rows: string[][],
	totalWidthTwip: number,
	theme: YokTheme,
	options: { fontSizeHalfPt?: number; footnote?: string; targets?: CrossReferenceTargets } = {},
): Array<Table | Paragraph> {
	const colWidths = computeColumnWidths(headers, rows, totalWidthTwip);
	const cellSize = options.fontSizeHalfPt ?? 19; // 9.5 pt (≤ 10 pt kuralı)
	const noneBorder = { style: BorderStyle.NONE, size: 0, color: "auto" } as const;
	const topRule = { style: BorderStyle.SINGLE, size: 8, color: "000000" } as const;
	const headerBottomRule = { style: BorderStyle.SINGLE, size: 6, color: "000000" } as const;
	const hdrBorders = { top: topRule, bottom: headerBottomRule, left: noneBorder, right: noneBorder } as const;
	const hdrMargins = { top: 80, bottom: 80, left: 100, right: 100 } as const;
	const bodyMargins = { top: 60, bottom: 60, left: 100, right: 100 } as const;
	const cellSpacing = { before: 0, after: 0, line: 240, lineRule: LineRuleType.AUTO } as const;
	const hdrStyle: InlineStyle = { font: theme.fontBody, size: cellSize, bold: true, color: "000000" };
	const bodyStyle: InlineStyle = { font: theme.fontBody, size: cellSize, color: "000000" };

	const makeHeaderCell = (text: string, width: number) =>
		new TableCell({
			width: { size: width, type: WidthType.DXA },
			borders: hdrBorders,
			margins: hdrMargins,
			children: [
				new Paragraph({
					alignment: AlignmentType.LEFT,
					spacing: cellSpacing,
					children: parseInlineRuns(text, theme, hdrStyle, options.targets),
				}),
			],
		});

	const makeBodyCell = (text: string, width: number) =>
		new TableCell({
			width: { size: width, type: WidthType.DXA },
			margins: bodyMargins,
			children: [
				new Paragraph({
					alignment: AlignmentType.LEFT,
					spacing: cellSpacing,
					children: parseInlineRuns(text, theme, bodyStyle, options.targets),
				}),
			],
		});

	const table = new Table({
		alignment: AlignmentType.CENTER,
		width: { size: totalWidthTwip, type: WidthType.DXA },
		columnWidths: colWidths,
		borders: {
			top: topRule,
			bottom: topRule,
			left: noneBorder,
			right: noneBorder,
			insideHorizontal: noneBorder,
			insideVertical: noneBorder,
		},
		rows: [
			new TableRow({ tableHeader: true, cantSplit: true, children: headers.map((h, idx) => makeHeaderCell(h, colWidths[idx])) }),
			...rows.map((row) => new TableRow({ cantSplit: true, children: headers.map((_, cIdx) => makeBodyCell(row[cIdx] ?? "", colWidths[cIdx])) })),
		],
	});

	const out: Array<Table | Paragraph> = [table];
	if (options.footnote?.trim()) {
		out.push(
			new Paragraph({
				alignment: AlignmentType.LEFT,
				spacing: { before: 60, after: 120, line: 240, lineRule: LineRuleType.AUTO },
				children: parseInlineRuns(options.footnote.trim(), theme, { font: theme.fontBody, size: 16, italics: true, color: "000000" }, options.targets),
			}),
		);
	}
	return out;
}
