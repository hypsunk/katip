import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

// Matches `docx` v9 `convertMillimetersToTwip` bit-for-bit without eagerly importing `docx`.
const convertMillimetersToTwip = (millimeters: number): number => Math.floor((millimeters / 25.4) * 72 * 20);

export const BUILTIN_DOCX_PROFILE_IDS = ["yok-varsayilan", "kaeu", "itu", "odtu", "hacettepe"] as const;
export type BuiltinDocxProfileId = (typeof BUILTIN_DOCX_PROFILE_IDS)[number];

export const DOCX_CITATION_STYLES = ["apa", "isnad", "ieee", "numeric", "vancouver"] as const;
export type DocxCitationStyle = (typeof DOCX_CITATION_STYLES)[number];

export const DOCX_FRONT_MATTER_ITEMS = [
	"cover",
	"outer_cover",
	"inner_cover",
	"approval",
	"ethics_declaration",
	"preface",
	"abstract_tr",
	"abstract_en",
	"toc",
	"list_of_tables",
	"list_of_figures",
	"abbreviations",
] as const;
export type DocxFrontMatterItem = (typeof DOCX_FRONT_MATTER_ITEMS)[number];

export const DOCX_PARAGRAPH_ALIGNMENTS = ["justified", "left", "center", "right"] as const;
export type DocxParagraphAlignment = (typeof DOCX_PARAGRAPH_ALIGNMENTS)[number];

export const DOCX_TEMPLATE_MODES = ["yok-generic", "kaeu"] as const;
export type DocxTemplateMode = (typeof DOCX_TEMPLATE_MODES)[number];

export const DOCX_TABLE_STYLES = ["corporate", "three-line"] as const;
export type DocxTableStyle = (typeof DOCX_TABLE_STYLES)[number];

export const DOCX_CAPTION_SEPARATORS = [".", ":"] as const;
export type DocxCaptionSeparator = (typeof DOCX_CAPTION_SEPARATORS)[number];

export interface DocxProfileMarginsMm {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

export interface DocxProfileFont {
	body: string;
	mono: string;
	bodySizePt: number;
	heading1SizePt: number;
	heading2SizePt: number;
	heading3SizePt: number;
}

export interface DocxProfileParagraph {
	lineSpacing: number;
	firstLineIndentMm: number;
	spacingBeforeTwip: number;
	spacingAfterTwip: number;
	alignment: DocxParagraphAlignment;
}

export interface DocxProfileColors {
	primary: string;
	text: string;
	muted: string;
	accentLight: string;
	border: string;
	link: string;
}

export interface DocxProfilePageSizeMm {
	widthMm: number;
	heightMm: number;
}

export interface DocxProfileHeadings {
	h1Uppercase: boolean;
	h1Alignment: DocxParagraphAlignment;
	h1PageBreakBefore: boolean;
	h1BeforeTwip: number;
	h1AfterTwip: number;
	h2Alignment: DocxParagraphAlignment;
	h2BeforeTwip: number;
	h2AfterTwip: number;
	h3Alignment: DocxParagraphAlignment;
	h3BeforeTwip: number;
	h3AfterTwip: number;
}

export interface DocxProfilePageNumbering {
	fontSizePt: number;
	bold: boolean;
	frontMatterStart: number;
	frontMatterAlignment: DocxParagraphAlignment;
	bodyAlignment: DocxParagraphAlignment;
}

export interface DocxProfileTables {
	style: DocxTableStyle;
	fontSizePt: number;
	captionSizePt: number;
	captionBeforeTwip: number;
	captionAfterTwip: number;
	footnoteSizePt: number;
	chapterNumbering: boolean;
	captionSeparator: DocxCaptionSeparator;
}

export interface DocxProfileFigures {
	captionSizePt: number;
	captionBeforeTwip: number;
	captionAfterTwip: number;
	chapterNumbering: boolean;
	captionSeparator: DocxCaptionSeparator;
}

export interface DocxProfileBackMatter {
	bibliographyTitle: string;
	includeAppendices: boolean;
	includeCv: boolean;
	appendixPrefix: string;
}

export interface DocxProfile {
	id: string;
	name: string;
	institution: string;
	subtitle: string;
	description: string;
	citationStyle: DocxCitationStyle;
	templateMode?: DocxTemplateMode;
	pageSize: DocxProfilePageSizeMm;
	marginsMm: { portrait: DocxProfileMarginsMm; landscape: DocxProfileMarginsMm };
	font: DocxProfileFont;
	paragraph: DocxProfileParagraph;
	colors: DocxProfileColors;
	headings?: DocxProfileHeadings;
	pageNumbering?: DocxProfilePageNumbering;
	tables?: DocxProfileTables;
	figures?: DocxProfileFigures;
	frontMatterOrder: DocxFrontMatterItem[];
	backMatter?: DocxProfileBackMatter;
	sourcePath: string;
}

export interface DocxProfileSummary {
	id: BuiltinDocxProfileId;
	name: string;
	institution: string;
	citationStyle: DocxCitationStyle;
	path: string;
}

export interface DocxProfileTwips {
	pageWidthTwip: number;
	pageHeightTwip: number;
	portraitMarginsTwip: DocxProfileMarginsMm;
	landscapeMarginsTwip: DocxProfileMarginsMm;
	portraitUsableWidthTwip: number;
	landscapeUsableWidthTwip: number;
	firstLineIndentTwip: number;
	lineTwip: number;
	bodySizeHalfPt: number;
	heading1SizeHalfPt: number;
	heading2SizeHalfPt: number;
	heading3SizeHalfPt: number;
}

export interface LoadDocxProfileOptions {
	profile?: string;
	appRoot: string;
	workspace?: string;
}

type RawRecord = Record<string, unknown>;

const PROFILE_FILE_EXT_RE = /\.(?:ya?ml|json)$/iu;
const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6})$/u;
const BUILTIN_ID_SET = new Set<string>(BUILTIN_DOCX_PROFILE_IDS);
const BUILTIN_ID_ALIASES = new Map<string, BuiltinDocxProfileId>([
	["kaeu-sbe", "kaeu"],
	["ahievran", "kaeu"],
	["ahi-evran", "kaeu"],
	["kirsehir", "kaeu"],
]);
const FRONT_MATTER_SET = new Set<string>(DOCX_FRONT_MATTER_ITEMS);

const DEFAULT_DOCX_TEMPLATE_MODE: DocxTemplateMode = "yok-generic";

const DEFAULT_DOCX_HEADINGS: DocxProfileHeadings = {
	h1Uppercase: false,
	h1Alignment: "left",
	h1PageBreakBefore: true,
	h1BeforeTwip: 360,
	h1AfterTwip: 200,
	h2Alignment: "left",
	h2BeforeTwip: 240,
	h2AfterTwip: 120,
	h3Alignment: "left",
	h3BeforeTwip: 160,
	h3AfterTwip: 80,
};

const DEFAULT_DOCX_PAGE_NUMBERING: DocxProfilePageNumbering = {
	fontSizePt: 10,
	bold: false,
	frontMatterStart: 1,
	frontMatterAlignment: "center",
	bodyAlignment: "center",
};

const DEFAULT_DOCX_TABLES: DocxProfileTables = {
	style: "corporate",
	fontSizePt: 10,
	captionSizePt: 11,
	captionBeforeTwip: 160,
	captionAfterTwip: 80,
	footnoteSizePt: 9,
	chapterNumbering: false,
	captionSeparator: ".",
};

const DEFAULT_DOCX_FIGURES: DocxProfileFigures = {
	captionSizePt: 11,
	captionBeforeTwip: 80,
	captionAfterTwip: 160,
	chapterNumbering: false,
	captionSeparator: ".",
};

const DEFAULT_DOCX_BACK_MATTER: DocxProfileBackMatter = {
	bibliographyTitle: "KAYNAKLAR",
	includeAppendices: false,
	includeCv: false,
	appendixPrefix: "EK-",
};

function isPlainObject(value: unknown): value is RawRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick<T>(obj: RawRecord, key: string, fallback: T | undefined): unknown {
	return obj[key] !== undefined ? obj[key] : fallback;
}

function normalizeBuiltinId(raw: string): BuiltinDocxProfileId | null {
	const ascii = raw
		.trim()
		.toLocaleLowerCase("tr-TR")
		.normalize("NFD")
		.replace(/\p{Diacritic}/gu, "")
		.replace(/ı/gu, "i")
		.replace(/[\s_]+/gu, "-");
	if (BUILTIN_ID_SET.has(ascii)) return ascii as BuiltinDocxProfileId;
	return BUILTIN_ID_ALIASES.get(ascii) ?? null;
}

function builtinProfilePath(appRoot: string, id: BuiltinDocxProfileId): string {
	return resolve(appRoot, "metadata", "docx-profiles", `${id}.yaml`);
}

function assertInsideWorkspace(targetPath: string, workspaceDir: string, originalInput: string): void {
	const baseAbs = resolve(workspaceDir);
	const targetAbs = resolve(baseAbs, targetPath);
	const rel = relative(baseAbs, targetAbs);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Özel DOCX profil dosyası çalışma alanı dışına çıkamaz: "${originalInput}"`);
	}
	if (existsSync(baseAbs) && existsSync(targetAbs)) {
		const realRel = relative(realpathSync(baseAbs), realpathSync(targetAbs));
		if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
			throw new Error(`Özel DOCX profil dosyası sembolik bağlantı ile çalışma alanı dışına çıkamaz: "${originalInput}"`);
		}
	}
}

function parseRawProfileText(filePath: string, rawText: string): RawRecord {
	let parsed: unknown;
	try {
		parsed = extname(filePath).toLowerCase() === ".json" ? JSON.parse(rawText) : parseYaml(rawText);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`DOCX profil dosyası ayrıştırılamadı (${filePath}): ${msg}`);
	}
	if (!isPlainObject(parsed)) {
		throw new Error(`DOCX profil dosyası geçerli bir anahtar-değer nesnesi olmalıdır: ${filePath}`);
	}
	return parsed;
}

function expectObject(value: unknown, fieldPath: string, allowUndefined: boolean): RawRecord {
	if (value === undefined && allowUndefined) return {};
	if (!isPlainObject(value)) throw new Error(`DOCX profilinde '${fieldPath}' alanı bir nesne olmalıdır.`);
	return value;
}

function expectNonEmptyString(value: unknown, fieldPath: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`DOCX profilinde '${fieldPath}' alanı boş olmayan bir metin olmalıdır.`);
	}
	return value.trim();
}

function expectRangeNumber(value: unknown, fieldPath: string, min: number, max: number, unit: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`DOCX profilinde '${fieldPath}' alanı geçerli bir sayı olmalıdır.`);
	}
	if (value < min || value > max) {
		throw new Error(`DOCX profilinde '${fieldPath}' değeri ${min} ile ${max} ${unit} aralığında olmalıdır (verilen: ${value}).`);
	}
	return value;
}

function expectHexColor(value: unknown, fieldPath: string): string {
	const match = typeof value === "string" ? HEX_COLOR_RE.exec(value.trim()) : null;
	if (!match) {
		throw new Error(`DOCX profilinde '${fieldPath}' geçersiz 6 haneli hex renk kodu: "${String(value)}" (örn. 1B365D).`);
	}
	return match[1].toUpperCase();
}

function expectEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
	if (typeof value !== "string") {
		throw new Error(`Geçersiz ${label}: metin olmalıdır. Geçerli değerler: ${allowed.join(", ")}.`);
	}
	const normalized = value.trim().toLowerCase();
	if (!(allowed as readonly string[]).includes(normalized)) {
		throw new Error(`Geçersiz ${label}: "${value}". Geçerli değerler: ${allowed.join(", ")}.`);
	}
	return normalized as T;
}

function expectBoolean(value: unknown, fieldPath: string): boolean {
	if (typeof value !== "boolean") {
		throw new Error(`DOCX profilinde '${fieldPath}' alanı mantıksal (true/false) olmalıdır.`);
	}
	return value;
}

function expectRangeInt(value: unknown, fieldPath: string, min: number, max: number, unit: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new Error(`DOCX profilinde '${fieldPath}' alanı geçerli bir tam sayı olmalıdır.`);
	}
	if (value < min || value > max) {
		throw new Error(`DOCX profilinde '${fieldPath}' değeri ${min} ile ${max} ${unit} aralığında olmalıdır (verilen: ${value}).`);
	}
	return value;
}

function parseHeadings(raw: unknown, fallback: DocxProfileHeadings): DocxProfileHeadings {
	const obj = expectObject(raw, "headings", true);
	return {
		h1Uppercase: expectBoolean(pick(obj, "h1Uppercase", fallback.h1Uppercase), "headings.h1Uppercase"),
		h1Alignment: expectEnum(pick(obj, "h1Alignment", fallback.h1Alignment), DOCX_PARAGRAPH_ALIGNMENTS, "başlık 1 hizalaması (headings.h1Alignment)"),
		h1PageBreakBefore: expectBoolean(pick(obj, "h1PageBreakBefore", fallback.h1PageBreakBefore), "headings.h1PageBreakBefore"),
		h1BeforeTwip: expectRangeNumber(pick(obj, "h1BeforeTwip", fallback.h1BeforeTwip), "headings.h1BeforeTwip", 0, 2400, "twip"),
		h1AfterTwip: expectRangeNumber(pick(obj, "h1AfterTwip", fallback.h1AfterTwip), "headings.h1AfterTwip", 0, 2400, "twip"),
		h2Alignment: expectEnum(pick(obj, "h2Alignment", fallback.h2Alignment), DOCX_PARAGRAPH_ALIGNMENTS, "başlık 2 hizalaması (headings.h2Alignment)"),
		h2BeforeTwip: expectRangeNumber(pick(obj, "h2BeforeTwip", fallback.h2BeforeTwip), "headings.h2BeforeTwip", 0, 2400, "twip"),
		h2AfterTwip: expectRangeNumber(pick(obj, "h2AfterTwip", fallback.h2AfterTwip), "headings.h2AfterTwip", 0, 2400, "twip"),
		h3Alignment: expectEnum(pick(obj, "h3Alignment", fallback.h3Alignment), DOCX_PARAGRAPH_ALIGNMENTS, "başlık 3 hizalaması (headings.h3Alignment)"),
		h3BeforeTwip: expectRangeNumber(pick(obj, "h3BeforeTwip", fallback.h3BeforeTwip), "headings.h3BeforeTwip", 0, 2400, "twip"),
		h3AfterTwip: expectRangeNumber(pick(obj, "h3AfterTwip", fallback.h3AfterTwip), "headings.h3AfterTwip", 0, 2400, "twip"),
	};
}

function parsePageNumbering(raw: unknown, fallback: DocxProfilePageNumbering): DocxProfilePageNumbering {
	const obj = expectObject(raw, "pageNumbering", true);
	return {
		fontSizePt: expectRangeNumber(pick(obj, "fontSizePt", fallback.fontSizePt), "pageNumbering.fontSizePt", 6, 24, "pt"),
		bold: expectBoolean(pick(obj, "bold", fallback.bold), "pageNumbering.bold"),
		frontMatterStart: expectRangeInt(pick(obj, "frontMatterStart", fallback.frontMatterStart), "pageNumbering.frontMatterStart", 1, 50, "sayfa"),
		frontMatterAlignment: expectEnum(
			pick(obj, "frontMatterAlignment", fallback.frontMatterAlignment),
			DOCX_PARAGRAPH_ALIGNMENTS,
			"ön bölüm sayfa numarası hizalaması (pageNumbering.frontMatterAlignment)",
		),
		bodyAlignment: expectEnum(
			pick(obj, "bodyAlignment", fallback.bodyAlignment),
			DOCX_PARAGRAPH_ALIGNMENTS,
			"ana metin sayfa numarası hizalaması (pageNumbering.bodyAlignment)",
		),
	};
}

function parseTables(raw: unknown, fallback: DocxProfileTables): DocxProfileTables {
	const obj = expectObject(raw, "tables", true);
	return {
		style: expectEnum(pick(obj, "style", fallback.style), DOCX_TABLE_STYLES, "tablo stili (tables.style)"),
		fontSizePt: expectRangeNumber(pick(obj, "fontSizePt", fallback.fontSizePt), "tables.fontSizePt", 6, 24, "pt"),
		captionSizePt: expectRangeNumber(pick(obj, "captionSizePt", fallback.captionSizePt), "tables.captionSizePt", 6, 24, "pt"),
		captionBeforeTwip: expectRangeNumber(pick(obj, "captionBeforeTwip", fallback.captionBeforeTwip), "tables.captionBeforeTwip", 0, 1440, "twip"),
		captionAfterTwip: expectRangeNumber(pick(obj, "captionAfterTwip", fallback.captionAfterTwip), "tables.captionAfterTwip", 0, 1440, "twip"),
		footnoteSizePt: expectRangeNumber(pick(obj, "footnoteSizePt", fallback.footnoteSizePt), "tables.footnoteSizePt", 6, 24, "pt"),
		chapterNumbering: expectBoolean(pick(obj, "chapterNumbering", fallback.chapterNumbering), "tables.chapterNumbering"),
		captionSeparator: expectEnum(
			pick(obj, "captionSeparator", fallback.captionSeparator),
			DOCX_CAPTION_SEPARATORS,
			"tablo başlık ayırıcısı (tables.captionSeparator)",
		),
	};
}

function parseFigures(raw: unknown, fallback: DocxProfileFigures): DocxProfileFigures {
	const obj = expectObject(raw, "figures", true);
	return {
		captionSizePt: expectRangeNumber(pick(obj, "captionSizePt", fallback.captionSizePt), "figures.captionSizePt", 6, 24, "pt"),
		captionBeforeTwip: expectRangeNumber(pick(obj, "captionBeforeTwip", fallback.captionBeforeTwip), "figures.captionBeforeTwip", 0, 1440, "twip"),
		captionAfterTwip: expectRangeNumber(pick(obj, "captionAfterTwip", fallback.captionAfterTwip), "figures.captionAfterTwip", 0, 1440, "twip"),
		chapterNumbering: expectBoolean(pick(obj, "chapterNumbering", fallback.chapterNumbering), "figures.chapterNumbering"),
		captionSeparator: expectEnum(
			pick(obj, "captionSeparator", fallback.captionSeparator),
			DOCX_CAPTION_SEPARATORS,
			"şekil başlık ayırıcısı (figures.captionSeparator)",
		),
	};
}

function parseBackMatter(raw: unknown, fallback: DocxProfileBackMatter): DocxProfileBackMatter {
	const obj = expectObject(raw, "backMatter", true);
	return {
		bibliographyTitle: expectNonEmptyString(pick(obj, "bibliographyTitle", fallback.bibliographyTitle), "backMatter.bibliographyTitle"),
		includeAppendices: expectBoolean(pick(obj, "includeAppendices", fallback.includeAppendices), "backMatter.includeAppendices"),
		includeCv: expectBoolean(pick(obj, "includeCv", fallback.includeCv), "backMatter.includeCv"),
		appendixPrefix: expectNonEmptyString(pick(obj, "appendixPrefix", fallback.appendixPrefix), "backMatter.appendixPrefix"),
	};
}

function parseMargins(raw: unknown, fallback: DocxProfileMarginsMm | null, fieldPath: string): DocxProfileMarginsMm {
	const obj = expectObject(raw, fieldPath, Boolean(fallback));
	return {
		top: expectRangeNumber(pick(obj, "top", fallback?.top), `${fieldPath}.top`, 5, 80, "mm"),
		bottom: expectRangeNumber(pick(obj, "bottom", fallback?.bottom), `${fieldPath}.bottom`, 5, 80, "mm"),
		left: expectRangeNumber(pick(obj, "left", fallback?.left), `${fieldPath}.left`, 5, 80, "mm"),
		right: expectRangeNumber(pick(obj, "right", fallback?.right), `${fieldPath}.right`, 5, 80, "mm"),
	};
}

function parseFrontMatterOrder(raw: unknown, fallback: DocxFrontMatterItem[] | null): DocxFrontMatterItem[] {
	const value = raw !== undefined ? raw : fallback;
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`DOCX profilinde 'frontMatterOrder' boş olmayan bir liste olmalıdır. Geçerli öğeler: ${DOCX_FRONT_MATTER_ITEMS.join(", ")}.`);
	}
	const seen = new Set<string>();
	return value.map((entry) => {
		if (typeof entry !== "string") {
			throw new Error(`DOCX profilinde 'frontMatterOrder' öğesi metin olmalıdır.`);
		}
		const normalized = entry.trim().toLowerCase();
		if (!FRONT_MATTER_SET.has(normalized)) {
			throw new Error(`Geçersiz ön bölüm öğesi (frontMatterOrder): "${entry}". Geçerli öğeler: ${DOCX_FRONT_MATTER_ITEMS.join(", ")}.`);
		}
		if (seen.has(normalized)) {
			throw new Error(`DOCX profilinde 'frontMatterOrder' içinde yinelenen öğe var: "${normalized}".`);
		}
		seen.add(normalized);
		return normalized as DocxFrontMatterItem;
	});
}

function buildValidatedProfile(raw: RawRecord, base: DocxProfile | null, sourcePath: string, defaultId?: string): DocxProfile {
	const hasBase = Boolean(base);
	const pageSizeRaw = expectObject(raw.pageSize, "pageSize", hasBase);
	const pageSize: DocxProfilePageSizeMm = {
		widthMm: expectRangeNumber(pick(pageSizeRaw, "widthMm", base?.pageSize.widthMm), "pageSize.widthMm", 100, 500, "mm"),
		heightMm: expectRangeNumber(pick(pageSizeRaw, "heightMm", base?.pageSize.heightMm), "pageSize.heightMm", 100, 500, "mm"),
	};

	const marginsRaw = expectObject(raw.marginsMm, "marginsMm", hasBase);
	const portrait = parseMargins(marginsRaw.portrait, base?.marginsMm.portrait ?? null, "marginsMm.portrait");
	const landscape = parseMargins(marginsRaw.landscape, base?.marginsMm.landscape ?? null, "marginsMm.landscape");
	if (pageSize.widthMm - portrait.left - portrait.right < 50) {
		throw new Error("DOCX profilinde dikey sayfa sol+sağ kenar boşlukları kullanılabilir genişliği 50 mm altına düşürüyor.");
	}
	if (pageSize.heightMm - landscape.left - landscape.right < 50) {
		throw new Error("DOCX profilinde yatay sayfa sol+sağ kenar boşlukları kullanılabilir genişliği 50 mm altına düşürüyor.");
	}

	const fontRaw = expectObject(raw.font, "font", hasBase);
	const font: DocxProfileFont = {
		body: expectNonEmptyString(pick(fontRaw, "body", base?.font.body), "font.body"),
		mono: expectNonEmptyString(pick(fontRaw, "mono", base?.font.mono), "font.mono"),
		bodySizePt: expectRangeNumber(pick(fontRaw, "bodySizePt", base?.font.bodySizePt), "font.bodySizePt", 8, 24, "pt"),
		heading1SizePt: expectRangeNumber(pick(fontRaw, "heading1SizePt", base?.font.heading1SizePt), "font.heading1SizePt", 8, 24, "pt"),
		heading2SizePt: expectRangeNumber(pick(fontRaw, "heading2SizePt", base?.font.heading2SizePt), "font.heading2SizePt", 8, 24, "pt"),
		heading3SizePt: expectRangeNumber(pick(fontRaw, "heading3SizePt", base?.font.heading3SizePt), "font.heading3SizePt", 8, 24, "pt"),
	};

	const paraRaw = expectObject(raw.paragraph, "paragraph", hasBase);
	const paragraph: DocxProfileParagraph = {
		lineSpacing: expectRangeNumber(pick(paraRaw, "lineSpacing", base?.paragraph.lineSpacing), "paragraph.lineSpacing", 1, 3, "satır"),
		firstLineIndentMm: expectRangeNumber(pick(paraRaw, "firstLineIndentMm", base?.paragraph.firstLineIndentMm), "paragraph.firstLineIndentMm", 0, 40, "mm"),
		spacingBeforeTwip: expectRangeNumber(pick(paraRaw, "spacingBeforeTwip", base?.paragraph.spacingBeforeTwip), "paragraph.spacingBeforeTwip", 0, 1440, "twip"),
		spacingAfterTwip: expectRangeNumber(pick(paraRaw, "spacingAfterTwip", base?.paragraph.spacingAfterTwip), "paragraph.spacingAfterTwip", 0, 1440, "twip"),
		alignment: expectEnum(pick(paraRaw, "alignment", base?.paragraph.alignment), DOCX_PARAGRAPH_ALIGNMENTS, "paragraf hizalaması (paragraph.alignment)"),
	};

	const colorsRaw = expectObject(raw.colors, "colors", hasBase);
	const colors: DocxProfileColors = {
		primary: expectHexColor(pick(colorsRaw, "primary", base?.colors.primary), "colors.primary"),
		text: expectHexColor(pick(colorsRaw, "text", base?.colors.text), "colors.text"),
		muted: expectHexColor(pick(colorsRaw, "muted", base?.colors.muted), "colors.muted"),
		accentLight: expectHexColor(pick(colorsRaw, "accentLight", base?.colors.accentLight), "colors.accentLight"),
		border: expectHexColor(pick(colorsRaw, "border", base?.colors.border), "colors.border"),
		link: expectHexColor(pick(colorsRaw, "link", base?.colors.link), "colors.link"),
	};

	const templateMode = expectEnum(
		pick(raw, "templateMode", base?.templateMode ?? DEFAULT_DOCX_TEMPLATE_MODE),
		DOCX_TEMPLATE_MODES,
		"şablon kipi (templateMode)",
	);
	const headings = parseHeadings(raw.headings, base?.headings ?? DEFAULT_DOCX_HEADINGS);
	const pageNumbering = parsePageNumbering(raw.pageNumbering, base?.pageNumbering ?? DEFAULT_DOCX_PAGE_NUMBERING);
	const tables = parseTables(raw.tables, base?.tables ?? DEFAULT_DOCX_TABLES);
	const figures = parseFigures(raw.figures, base?.figures ?? DEFAULT_DOCX_FIGURES);
	const backMatter = parseBackMatter(raw.backMatter, base?.backMatter ?? DEFAULT_DOCX_BACK_MATTER);

	return {
		id: expectNonEmptyString(pick(raw, "id", defaultId ?? base?.id), "id"),
		name: expectNonEmptyString(pick(raw, "name", base?.name), "name"),
		institution: expectNonEmptyString(pick(raw, "institution", base?.institution), "institution"),
		subtitle: expectNonEmptyString(pick(raw, "subtitle", base?.subtitle), "subtitle"),
		description: expectNonEmptyString(pick(raw, "description", base?.description), "description"),
		citationStyle: expectEnum(pick(raw, "citationStyle", base?.citationStyle), DOCX_CITATION_STYLES, "atıf stili (citationStyle)"),
		templateMode,
		pageSize,
		marginsMm: { portrait, landscape },
		font,
		paragraph,
		colors,
		headings,
		pageNumbering,
		tables,
		figures,
		frontMatterOrder: parseFrontMatterOrder(raw.frontMatterOrder, base?.frontMatterOrder ?? null),
		backMatter,
		sourcePath,
	};
}

interface CachedProfileEntry {
	mtimeNs: bigint;
	size: bigint;
	ino: bigint;
	baseVersion: number;
	version: number;
	cachedAtNs: bigint;
	rawText: string | null;
	profile: DocxProfile;
}

const MAX_PROFILE_CACHE = 32;
// Windows NTFS coarse mtime (~15.6 ms): verify raw bytes inside a 50 ms racy-mtime window.
const RACY_MTIME_WINDOW_NS = 50_000_000n;
const profileCache = new Map<string, CachedProfileEntry>();
let nextProfileVersion = 1;

const normCachePath = (filePath: string): string =>
	process.platform === "win32" ? filePath.toLowerCase() : filePath;

const isRacyMtime = (mtimeNs: bigint, referenceNowNs: bigint): boolean =>
	mtimeNs > referenceNowNs || referenceNowNs - mtimeNs <= RACY_MTIME_WINDOW_NS;

function cloneProfile(p: DocxProfile): DocxProfile {
	return {
		...p,
		pageSize: { ...p.pageSize },
		marginsMm: {
			portrait: { ...p.marginsMm.portrait },
			landscape: { ...p.marginsMm.landscape },
		},
		font: { ...p.font },
		paragraph: { ...p.paragraph },
		colors: { ...p.colors },
		...(p.headings ? { headings: { ...p.headings } } : {}),
		...(p.pageNumbering ? { pageNumbering: { ...p.pageNumbering } } : {}),
		...(p.tables ? { tables: { ...p.tables } } : {}),
		...(p.figures ? { figures: { ...p.figures } } : {}),
		frontMatterOrder: [...p.frontMatterOrder],
		...(p.backMatter ? { backMatter: { ...p.backMatter } } : {}),
	};
}

function loadCachedProfile(
	targetPath: string,
	appRoot: string,
	base: DocxProfile | null,
	baseVersion: number,
	defaultId?: string,
): { profile: DocxProfile; version: number } {
	const cacheKey = `${normCachePath(appRoot)}\0${normCachePath(targetPath)}\0${defaultId ?? ""}`;
	const st = statSync(targetPath, { bigint: true, throwIfNoEntry: false });
	if (!st) {
		profileCache.delete(cacheKey);
		throw new Error(`DOCX profil dosyası bulunamadı: ${targetPath}`);
	}
	const nowNs = BigInt(Date.now()) * 1_000_000n;
	const cached = profileCache.get(cacheKey);
	let prefetchedText: string | undefined;
	if (
		cached &&
		cached.baseVersion === baseVersion &&
		cached.mtimeNs === st.mtimeNs &&
		cached.size === st.size &&
		cached.ino === st.ino
	) {
		if (!isRacyMtime(st.mtimeNs, cached.cachedAtNs)) {
			return { profile: cached.profile, version: cached.version };
		}
		if (cached.rawText !== null) {
			try {
				prefetchedText = readFileSync(targetPath, "utf8");
			} catch (err) {
				profileCache.delete(cacheKey);
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`DOCX profil dosyası ayrıştırılamadı (${targetPath}): ${msg}`);
			}
			if (prefetchedText === cached.rawText) {
				if (!isRacyMtime(st.mtimeNs, nowNs)) {
					cached.cachedAtNs = nowNs;
					cached.rawText = null;
				}
				return { profile: cached.profile, version: cached.version };
			}
		}
	}
	profileCache.delete(cacheKey);
	let rawText: string;
	try {
		rawText = prefetchedText ?? readFileSync(targetPath, "utf8");
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`DOCX profil dosyası ayrıştırılamadı (${targetPath}): ${msg}`);
	}
	const validated = buildValidatedProfile(parseRawProfileText(targetPath, rawText), base, targetPath, defaultId);
	const version = nextProfileVersion;
	nextProfileVersion += 1;
	if (profileCache.size >= MAX_PROFILE_CACHE) profileCache.clear();
	profileCache.set(cacheKey, {
		mtimeNs: st.mtimeNs,
		size: st.size,
		ino: st.ino,
		baseVersion,
		version,
		cachedAtNs: nowNs,
		rawText: isRacyMtime(st.mtimeNs, nowNs) ? rawText : null,
		profile: validated,
	});
	return { profile: validated, version };
}

function loadDefaultProfileInternal(appRoot: string): { profile: DocxProfile; version: number } {
	const defaultPath = builtinProfilePath(appRoot, "yok-varsayilan");
	return loadCachedProfile(defaultPath, appRoot, null, 0);
}

/** Yerleşik YÖK ve üniversite DOCX biçim profillerinin özet listesini döndürür. */
export function listBuiltinDocxProfiles(appRoot: string): DocxProfileSummary[] {
	if (!appRoot?.trim()) throw new Error("listBuiltinDocxProfiles: 'appRoot' parametresi zorunludur.");
	const resolvedRoot = resolve(appRoot);
	const { profile: defaultProfile, version: defaultVersion } = loadDefaultProfileInternal(resolvedRoot);
	return BUILTIN_DOCX_PROFILE_IDS.map((id) => {
		const loaded =
			id === "yok-varsayilan"
				? defaultProfile
				: loadCachedProfile(builtinProfilePath(resolvedRoot, id), resolvedRoot, defaultProfile, defaultVersion).profile;
		return { id, name: loaded.name, institution: loaded.institution, citationStyle: loaded.citationStyle, path: loaded.sourcePath };
	});
}

/** Yerleşik kimlikten veya çalışma alanı içindeki özel `.yaml`/`.yml`/`.json` dosyasından DOCX profili yükler. */
export function loadDocxProfile(options: LoadDocxProfileOptions): DocxProfile {
	if (!options?.appRoot?.trim()) throw new Error("loadDocxProfile: 'appRoot' parametresi zorunludur.");
	const appRoot = resolve(options.appRoot);
	const rawProfile = options.profile?.trim();
	const { profile: defaultProfile, version: defaultVersion } = loadDefaultProfileInternal(appRoot);
	if (!rawProfile) return cloneProfile(defaultProfile);

	const builtinId = normalizeBuiltinId(rawProfile);
	if (builtinId) {
		if (builtinId === "yok-varsayilan") return cloneProfile(defaultProfile);
		const targetPath = builtinProfilePath(appRoot, builtinId);
		return cloneProfile(loadCachedProfile(targetPath, appRoot, defaultProfile, defaultVersion).profile);
	}

	if (PROFILE_FILE_EXT_RE.test(rawProfile)) {
		const workspaceDir = resolve(options.workspace ?? process.cwd());
		assertInsideWorkspace(rawProfile, workspaceDir, rawProfile);
		const targetPath = resolve(workspaceDir, rawProfile);
		const fallbackId = basename(targetPath, extname(targetPath)).trim() || defaultProfile.id;
		return cloneProfile(loadCachedProfile(targetPath, appRoot, defaultProfile, defaultVersion, fallbackId).profile);
	}

	throw new Error(
		`Bilinmeyen DOCX profili: "${rawProfile}". Yerleşik profiller: ${BUILTIN_DOCX_PROFILE_IDS.join(", ")} veya çalışma alanı içinde .yaml/.yml/.json dosya yolu belirtin.`,
	);
}

function marginsToTwip(m: DocxProfileMarginsMm): DocxProfileMarginsMm {
	return {
		top: convertMillimetersToTwip(m.top),
		bottom: convertMillimetersToTwip(m.bottom),
		left: convertMillimetersToTwip(m.left),
		right: convertMillimetersToTwip(m.right),
	};
}

/** Milimetre/punto cinsinden DOCX profilini `docx` twip ve yarım-punto değerlerine dönüştürür. */
export function profileToTwips(profile: DocxProfile): DocxProfileTwips {
	const { pageSize, marginsMm, paragraph, font } = profile;
	return {
		pageWidthTwip: convertMillimetersToTwip(pageSize.widthMm),
		pageHeightTwip: convertMillimetersToTwip(pageSize.heightMm),
		portraitMarginsTwip: marginsToTwip(marginsMm.portrait),
		landscapeMarginsTwip: marginsToTwip(marginsMm.landscape),
		portraitUsableWidthTwip: convertMillimetersToTwip(pageSize.widthMm - marginsMm.portrait.left - marginsMm.portrait.right),
		landscapeUsableWidthTwip: convertMillimetersToTwip(pageSize.heightMm - marginsMm.landscape.left - marginsMm.landscape.right),
		firstLineIndentTwip: convertMillimetersToTwip(paragraph.firstLineIndentMm),
		lineTwip: Math.round(paragraph.lineSpacing * 240),
		bodySizeHalfPt: Math.round(font.bodySizePt * 2),
		heading1SizeHalfPt: Math.round(font.heading1SizePt * 2),
		heading2SizeHalfPt: Math.round(font.heading2SizePt * 2),
		heading3SizeHalfPt: Math.round(font.heading3SizePt * 2),
	};
}
