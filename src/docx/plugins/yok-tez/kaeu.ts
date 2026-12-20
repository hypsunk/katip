import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	AlignmentType, Bookmark, BorderStyle, Document, ExternalHyperlink, Footer, HeadingLevel,
	ImageRun, type ISectionOptions, LeaderType, LineRuleType, NumberFormat, Packer, PageNumber,
	PageOrientation, Paragraph, type ParagraphChild, SectionType, SimpleField, Table, TableCell,
	TableOfContents, TableRow, TabStopType, TextRun, UnderlineType, WidthType,
	convertMillimetersToTwip,
} from "docx";

import { formatBibliography, normalizeCitationStyle, normalizeCslLocale } from "../../../../scripts/lib/research/csl-formatter.mjs";
import { foldTurkish } from "../../../../scripts/lib/research/identity.mjs";
import { postProcessDocxBuffer, validateDocxBuffer } from "../../ooxml.js";
import { createSeqFieldRuns, sanitizeBookmarkId, type CrossReferenceTargets } from "../../ooxml-fields.js";
import { runYokTezPreflight } from "../../preflight.js";
import type { DocxProfile } from "../../profiles.js";
import type { DocxBlock, DocxIr, DocxPluginExportResult, DocxSection, DocxSource } from "../../types.js";
import {
	buildThreeLineTable, compactRunStyle, createBodyParagraph, createYokTheme, detectImageMeta,
	ensureTrailingPeriod, extractSymbolsAndAbbreviations, findPrismaImageIfPresent, formatIntegrityCountsLine, parseInlineRuns,
	parseProvenanceSummary, parseVerificationSummary, preloadFigureAssets, resolveFigurePath, stripLeadingHeadingNumber, toTurkishTitleCase,
	type PreloadedFigureAsset, type ProvenanceSummary, type VerificationSummary, type YokTheme,
} from "./helpers.js";
import type { ExportYokTezDocxOptions } from "./index.js";

const BLACK = "000000";
const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: "auto" } as const;
const NO_BORDERS = { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER } as const;
const ALL_NO_BORDERS = { ...NO_BORDERS, insideHorizontal: NO_BORDER, insideVertical: NO_BORDER } as const;
const MONTHS_TR = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"] as const;
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const SKIP_SECTION_RE = /^(yonetici ozeti|ozet|oz|abstract|kaynakca|kaynaklar|program kontrolu|beyanlar|etik ve beyanlar|etik beyani|etik kurul onayi|cikar catismasi|yazar katki orani|telif formu)$/u;

const CANONICAL_CHAPTERS: ReadonlyArray<{ num: number; title: string; re: RegExp }> = [
	{ num: 1, title: "GİRİŞ", re: /^(?:1\.?\s*)?giris$/u },
	{ num: 2, title: "GENEL BİLGİLER", re: /^(?:2\.?\s*)?genel\s+bilgiler$/u },
	{ num: 3, title: "GEREÇ VE YÖNTEM", re: /^(?:3\.?\s*)?(?:gerec\s+ve\s+yontem|yontem\s+ve\s+gerec)$/u },
	{ num: 4, title: "BULGULAR", re: /^(?:4\.?\s*)?bulgular$/u },
	{ num: 5, title: "TARTIŞMA VE SONUÇ", re: /^(?:5\.?\s*)?tartisma(?:\s+ve\s+sonuc)?$/u },
];

interface KaeuMeta {
	titleTr: string; titleUpper: string; titleEn: string; authorNoTitle: string;
	advisor: string; coAdvisor: string | null; institute: string; instituteCover: string;
	instituteEn: string; department: string; departmentCover: string; departmentEn: string;
	isPhd: boolean; degreeTrUpper: string; degreeTrLower: string; degreeEnUpper: string;
	monthTr: string; monthTrUpper: string; monthEn: string; year: string; bapNote: string | null;
}

interface KaeuCaptionEntry {
	kind: "Tablo" | "Şekil"; chapterNum: number; seq: number; label: string;
	globalNumber: number; caption: string; wide: boolean; bookmarkId: string; imagePath?: string;
}

interface KaeuChapterGroup {
	num: number; title: string; directBlocks: DocxBlock[]; subsections: DocxSection[]; figures: KaeuCaptionEntry[];
}

export interface ExportKaeuDocxOptions extends ExportYokTezDocxOptions {
	profile: DocxProfile;
	citationStyle: string;
	locale: string;
	pluginId?: "kaeu" | "yok-tez";
}

type Align = (typeof AlignmentType)[keyof typeof AlignmentType];
const upperUnlessPlaceholder = (s: string) => (s.startsWith("[") && s.endsWith("]") ? s : s.toLocaleUpperCase("tr-TR"));

function run(
	text: string,
	theme: YokTheme,
	opts: { size?: number; bold?: boolean; italics?: boolean; underline?: boolean; explicitStyle?: boolean } = {},
): TextRun {
	const rawStyle = { font: theme.fontBody, size: opts.size ?? 24, bold: opts.bold, italics: opts.italics, color: BLACK };
	const style = opts.explicitStyle ? rawStyle : compactRunStyle(rawStyle, theme);
	return new TextRun({
		text,
		...style,
		...(opts.underline ? { underline: { type: UnderlineType.SINGLE } } : {}),
	});
}

function para(
	children: ParagraphChild[],
	opts: { align?: Align; before?: number; after?: number; line?: number; pageBreakBefore?: boolean; keepNext?: boolean; keepLines?: boolean } = {},
): Paragraph {
	return new Paragraph({
		alignment: opts.align ?? AlignmentType.JUSTIFIED,
		pageBreakBefore: opts.pageBreakBefore,
		keepNext: opts.keepNext,
		keepLines: opts.keepLines,
		spacing: { before: opts.before ?? 0, after: opts.after ?? 0, line: opts.line ?? 240, lineRule: LineRuleType.AUTO },
		children,
	});
}

function plainCell(width: number, text: string, theme: YokTheme, opts: { bold?: boolean; align?: Align; padY?: number; padX?: number } = {}): TableCell {
	const py = opts.padY ?? 40;
	const px = opts.padX ?? 40;
	return new TableCell({
		width: { size: width, type: WidthType.DXA },
		borders: NO_BORDERS,
		margins: { top: py, bottom: py, left: px, right: px },
		children: [para([run(text, theme, { bold: opts.bold })], { align: opts.align ?? AlignmentType.LEFT })],
	});
}

function coverLine(text: string, theme: YokTheme, opts: { size?: number; bold?: boolean; underline?: boolean; before?: number; after?: number; pageBreakBefore?: boolean } = {}): Paragraph {
	return para([run(text, theme, { size: opts.size ?? 28, bold: opts.bold ?? true, underline: opts.underline })], {
		align: AlignmentType.CENTER, before: opts.before ?? 0, after: opts.after ?? 80, pageBreakBefore: opts.pageBreakBefore,
	});
}

function extractKaeuMeta(ir: DocxIr): KaeuMeta {
	const m = ir.metadata ?? {};
	const tm = ir.thesisMeta;
	const now = new Date();
	const dateRaw = tm?.date?.trim() || "";
	const isoDate = /^(\d{4})(?:-(\d{1,2})(?:-\d{1,2})?)?$/u.exec(dateRaw);
	const parsedYear = isoDate?.[1];
	const parsedMonthIdx = isoDate?.[2] ? Number.parseInt(isoDate[2], 10) - 1 : -1;
	const validMonthIdx = parsedMonthIdx >= 0 && parsedMonthIdx < 12 ? parsedMonthIdx : -1;
	const monthTr = m.ay?.trim() || (validMonthIdx >= 0 ? MONTHS_TR[validMonthIdx] : MONTHS_TR[now.getMonth()]);
	const monthEn = m.monthEn?.trim() || (validMonthIdx >= 0 ? MONTHS_EN[validMonthIdx] : MONTHS_EN[now.getMonth()]);
	const year = m.yil?.trim() || m["yıl"]?.trim() || parsedYear || String(now.getFullYear());
	const titleTr = (ir.title || ir.slug || "Tez Çalışması").trim();
	const titleUpper = titleTr.toLocaleUpperCase("tr-TR");
	const titleEn = (m.titleEn ?? m["ingilizce başlık"] ?? titleUpper).trim().toLocaleUpperCase("tr-TR");
	const rawAuthor = m.yazar?.trim() || tm?.author?.trim() || "Adı SOYADI";
	const authorNoTitle = rawAuthor.replace(/^(?:(?:Prof\.|Doç\.|Dr\.|Öğr\.|Üyesi|Arş\.|Gör\.|Uzm\.|Yrd\.)\s+)+/iu, "").trim() || rawAuthor;
	const advisor = m.danisman?.trim() || tm?.advisor?.trim() || "Unvanı Adı SOYADI";
	const coAdvisor = (m.ikinciDanisman ?? m["ii. danışman"] ?? m["ikinci danışman"])?.trim() || null;
	const rawKurum = m.kurum?.trim() || "";
	const kurumParts = rawKurum.split(/\s*\/\s*/u).map((s) => s.trim()).filter(Boolean);
	const isKaeuName = (s: string) => /^(?:t\.?c\.?\s*)?kirsehir\s+ahi\s+evran\s+universitesi$/u.test(foldTurkish(s));
	const usableSingleKurum = kurumParts.length === 1 && !isKaeuName(kurumParts[0]) ? kurumParts[0] : "";
	const institute = m.enstitu?.trim() || m["enstitü"]?.trim() || tm?.institute?.trim() || kurumParts[1] || usableSingleKurum || "[Enstitü Adı]";
	const instituteEn = m.instituteEn?.trim() || m["ingilizce enstitü"]?.trim() || "[Institute Name]";
	const department = (m.anabilimDali ?? m["anabilim dalı"] ?? m.bolum ?? m["bölüm"])?.trim() || tm?.department?.trim() || kurumParts[2] || "[Anabilim Dalı]";
	const departmentEn = (m.departmentEn ?? m["ingilizce anabilim dalı"])?.trim() || "[Department Name]";
	const degreeRaw = m.tezTuru?.trim() || m["tez türü"]?.trim() || tm?.degree?.trim() || m.derece?.trim() || "";
	const isPhd = /doktora|ph\.?\s*d/u.test(foldTurkish(degreeRaw));
	const bapNote = (m.bap ?? m.projeNo ?? m["proje no"] ?? m.fon)?.trim() || null;
	return {
		titleTr, titleUpper, titleEn, authorNoTitle, advisor, coAdvisor,
		institute, instituteCover: upperUnlessPlaceholder(institute), instituteEn,
		department, departmentCover: upperUnlessPlaceholder(department), departmentEn,
		isPhd,
		degreeTrUpper: isPhd ? "DOKTORA TEZİ" : "YÜKSEK LİSANS TEZİ",
		degreeTrLower: isPhd ? "Doktora tezi" : "Yüksek Lisans tezi",
		degreeEnUpper: isPhd ? "Ph.D. THESIS" : "M.Sc. THESIS",
		monthTr, monthTrUpper: monthTr.toLocaleUpperCase("tr-TR"), monthEn, year, bapNote,
	};
}

function buildKaeuFooter(theme: YokTheme): Footer {
	const pn = theme.profile.pageNumbering;
	return new Footer({
		children: [new Paragraph({
			alignment: AlignmentType.CENTER, spacing: { before: 0, after: 0 },
			children: [new TextRun({ children: [PageNumber.CURRENT], font: theme.fontBody, size: Math.round((pn?.fontSizePt ?? 10) * 2), bold: pn?.bold ?? true, color: BLACK })],
		})],
	});
}

function createKaeuH1(text: string, theme: YokTheme, opts: { pageBreakBefore?: boolean; isTocHeading?: boolean } = {}): Paragraph {
	const h = theme.profile.headings;
	const label = (h?.h1Uppercase ?? true) ? text.toLocaleUpperCase("tr-TR") : text;
	return new Paragraph({
		heading: opts.isTocHeading ? undefined : HeadingLevel.HEADING_1,
		style: opts.isTocHeading ? "TOCHeading" : undefined,
		alignment: AlignmentType.LEFT, pageBreakBefore: opts.pageBreakBefore ?? true, keepNext: true, keepLines: true,
		spacing: { before: h?.h1BeforeTwip ?? 1200, after: h?.h1AfterTwip ?? 480, line: 240, lineRule: LineRuleType.AUTO },
		children: [run(label, theme, { size: theme.twips.heading1SizeHalfPt, bold: true, explicitStyle: true })],
	});
}

function createKaeuSubHeading(level: 2 | 3, prefix: string, title: string, theme: YokTheme, pageBreakBefore = false): Paragraph {
	const h = theme.profile.headings;
	const isH2 = level === 2;
	const display = prefix ? `${prefix} ${toTurkishTitleCase(title)}` : toTurkishTitleCase(title);
	return new Paragraph({
		heading: isH2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3,
		alignment: AlignmentType.JUSTIFIED, pageBreakBefore, keepNext: true, keepLines: true,
		spacing: { before: isH2 ? (h?.h2BeforeTwip ?? 480) : (h?.h3BeforeTwip ?? 240), after: isH2 ? (h?.h2AfterTwip ?? 120) : (h?.h3AfterTwip ?? 120), line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
		children: [run(display, theme, { size: isH2 ? theme.twips.heading2SizeHalfPt : theme.twips.heading3SizeHalfPt, bold: true, explicitStyle: true })],
	});
}

function createKaeuBody(text: string, theme: YokTheme, targets?: CrossReferenceTargets): Paragraph {
	return createBodyParagraph(text, theme, {
		indent: false, alignment: AlignmentType.JUSTIFIED,
		spacingBefore: theme.profile.paragraph.spacingBeforeTwip, spacingAfter: theme.profile.paragraph.spacingAfterTwip,
		line: theme.twips.lineTwip, size: theme.twips.bodySizeHalfPt, color: BLACK,
	}, targets);
}

function createKaeuCaptionParagraph(entry: KaeuCaptionEntry, theme: YokTheme): Paragraph {
	const isTable = entry.kind === "Tablo";
	const capSize = Math.round((isTable ? (theme.profile.tables?.captionSizePt ?? 11) : (theme.profile.figures?.captionSizePt ?? 11)) * 2);
	const before = isTable ? (theme.profile.tables?.captionBeforeTwip ?? 240) : (theme.profile.figures?.captionBeforeTwip ?? 120);
	const after = isTable ? (theme.profile.tables?.captionAfterTwip ?? 120) : (theme.profile.figures?.captionAfterTwip ?? 240);
	const sep = isTable ? (theme.profile.tables?.captionSeparator ?? ":") : (theme.profile.figures?.captionSeparator ?? ":");
	const desc = ensureTrailingPeriod(entry.caption);
	const labelStyle = { font: theme.fontBody, size: capSize, bold: true, color: BLACK };
	return para([
		new Bookmark({
			id: sanitizeBookmarkId(entry.bookmarkId),
			children: [new TextRun({ text: `${entry.kind} ${entry.chapterNum}.`, ...labelStyle }), ...createSeqFieldRuns(`${isTable ? "Tablo" : "Sekil"}_${entry.chapterNum}`, entry.seq, labelStyle)],
		}),
		new TextRun({ text: sep, ...labelStyle }),
		run(` ${desc}`, theme, { size: capSize, bold: false }),
	], { align: `${entry.label}${sep} ${desc}`.length <= 75 ? AlignmentType.CENTER : AlignmentType.JUSTIFIED, before, after, keepNext: isTable, keepLines: true });
}

function buildUnnumberedFrontSection(ir: DocxIr, meta: KaeuMeta, theme: YokTheme): ISectionOptions {
	const headerBlock = (pb: boolean): Paragraph[] => [
		coverLine("T.C.", theme, { before: 200, after: 40, pageBreakBefore: pb }),
		coverLine("KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ", theme, { after: 40 }),
		coverLine(meta.instituteCover, theme, { after: 40 }),
		coverLine(meta.departmentCover, theme, { after: 1200 }),
	];
	const outerCover = [
		...headerBlock(false),
		coverLine(meta.titleUpper, theme, { size: 36, before: 400, after: 1400 }),
		coverLine(meta.authorNoTitle, theme, { before: 200, after: 1200 }),
		coverLine(meta.degreeTrUpper, theme, { size: 32, before: 200, after: 1800 }),
		coverLine(`KIRŞEHİR - ${meta.monthTrUpper}/${meta.year}`, theme, { size: 24, before: 400, after: 0 }),
	];
	const innerCover = [
		...headerBlock(true),
		coverLine(meta.titleUpper, theme, { size: 36, before: 200, after: 900 }),
		coverLine(meta.authorNoTitle, theme, { before: 100, after: 700 }),
		coverLine(meta.degreeTrUpper, theme, { size: 32, before: 100, after: 700 }),
		coverLine("DANIŞMAN", theme, { underline: true, before: 100, after: 60 }),
		coverLine(meta.advisor, theme, { after: meta.coAdvisor ? 240 : 900 }),
		...(meta.coAdvisor ? [coverLine("II. DANIŞMAN", theme, { underline: true, before: 80, after: 60 }), coverLine(meta.coAdvisor, theme, { after: 600 })] : []),
		coverLine(`KIRŞEHİR - ${meta.monthTrUpper}/${meta.year}`, theme, { size: 24, before: 200, after: 0 }),
	];

	const usable = theme.twips.portraitUsableWidthTwip;
	const leftW = Math.round(usable * 0.34);
	const rightW = usable - leftW;
	const dots = "   ....................................";
	const juryRoles: Array<[string, string]> = [
		["Başkan", `Unvanı, Adı SOYADI (Kurumu)${dots}`],
		["Danışman", `${meta.advisor}${dots}`],
		...(meta.coAdvisor ? ([["II. Danışman", `${meta.coAdvisor}${dots}`]] as Array<[string, string]>) : []),
		["Üye", `Unvanı, Adı SOYADI (Kurumu)${dots}`],
		["Üye", `Unvanı, Adı SOYADI (Kurumu)${dots}`],
	];
	const juryTable = new Table({
		width: { size: usable, type: WidthType.DXA }, columnWidths: [leftW, rightW], borders: ALL_NO_BORDERS,
		rows: juryRoles.map(([role, val]) => new TableRow({ cantSplit: true, children: [plainCell(leftW, role, theme, { bold: true, padY: 140, padX: 60 }), plainCell(rightW, `: ${val}`, theme, { padY: 140, padX: 60 })] })),
	});

	const approvalPage: Array<Paragraph | Table> = [
		coverLine("KABUL VE ONAY", theme, { before: 600, after: 480, pageBreakBefore: true }),
		para([run(`"${meta.titleUpper}" adlı bu çalışma, ..../..../${meta.year} tarihinde aşağıdaki jüri tarafından ${meta.department}, ${meta.degreeTrLower} olarak kabul edilmiştir.`, theme)], { align: AlignmentType.CENTER, before: 200, after: 480, line: 360 }),
		coverLine("Tez Jürisi", theme, { size: 24, before: 240, after: 240 }),
		juryTable,
	];
	const ethicsPage: Paragraph[] = [
		coverLine("ETİK BEYAN VE ARAŞTIRMA FONU DESTEĞİ", theme, { before: 600, after: 480, pageBreakBefore: true }),
		para([run("Bu çalışmadaki tüm bilgilerin, akademik ve etik kurallara uygun bir şekilde elde edildiğini beyan ederim. Aynı zamanda bu kural ve davranışların gerektirdiği gibi, bu çalışmanın özünde olmayan tüm materyal ve sonuçları tam olarak aktardığımı ve referans gösterdiğimi belirtirim.", theme)], { before: 200, after: 200, line: 360 }),
		...(ir.metadata?.etikBeyani ? [para([run("Etik Kurul / Çalışma Beyanı: ", theme, { bold: true }), run(ir.metadata.etikBeyani, theme)], { before: 120, after: 200, line: 360 })] : []),
		para([run(meta.authorNoTitle, theme, { bold: true })], { align: AlignmentType.RIGHT, before: 720, after: 480 }),
		para([run("Araştırma Fonu / BAP Desteği: ", theme, { bold: true }), run(meta.bapNote ?? "Bu çalışma herhangi bir dış fon veya proje kapsamında desteklenmemiştir.", theme)], { before: 240, after: 0, line: 360 }),
	];

	return {
		properties: { type: SectionType.NEXT_PAGE, page: { size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation: PageOrientation.PORTRAIT }, margin: theme.twips.portraitMarginsTwip } },
		children: [...outerCover, ...innerCover, ...approvalPage, ...ethicsPage],
	};
}

function classifySectionToChapter(title: string): number {
	const t = foldTurkish(title.trim());
	if (/^(?:1\.?\s*)?giris|\bamac\b|arastirma sorusu|problem durumu/u.test(t)) return 1;
	if (/kavramsal|kuramsal|genel\s+bilgi|literatur\s+ozeti|arka\s+plan|teorik\s+cerceve|tarihce/u.test(t)) return 2;
	if (/yontem|gerec|tarama\s+yontem|protokol|prisma|kisayol|kapsam\s+tablosu|kimlik\s+ve\s+erisim|kalite\s+degerlendir|veri\s+toplama|dahil\s+etme/u.test(t)) return 3;
	if (/tartisma|\bsonuc\b(?!\s+(?:listesi|tablosu)\b)|sinirlilik|sinirlama|gorus\s+birligi|kanit\s+bosluk|hangi\s+yeni\s+kanit|acik\s+sorular|oneriler/u.test(t)) return 5;
	if (/bulgu|sentez|karsilastir|kanit\s+durumu|celiskili\s+kanit|grade|meta[-\s]?analiz/u.test(t)) return 4;
	return 4;
}

function organizeIntoKaeuChapters(ir: DocxIr, outPath: string, workspace?: string) {
	const bodySections = (ir.sections ?? []).filter((s) => !SKIP_SECTION_RE.test(foldTurkish(s.title.trim())));
	const matchedCanonicals = new Set(bodySections.map((s) => CANONICAL_CHAPTERS.find((c) => c.re.test(foldTurkish(s.title.trim())))?.num).filter((n): n is number => Boolean(n)));
	const chapters: KaeuChapterGroup[] = CANONICAL_CHAPTERS.map((c) => ({ num: c.num, title: c.title, directBlocks: [], subsections: [], figures: [] }));

	if (matchedCanonicals.size >= 3) {
		let cur = 1;
		for (const sec of bodySections) {
			const hit = CANONICAL_CHAPTERS.find((c) => c.re.test(foldTurkish(sec.title.trim())));
			if (hit) { cur = hit.num; chapters[cur - 1].directBlocks.push(...sec.blocks); }
			else if (sec.level === 1) { chapters.push({ num: chapters.length + 1, title: sec.title.trim().toLocaleUpperCase("tr-TR"), directBlocks: [...sec.blocks], subsections: [], figures: [] }); cur = chapters.length; }
			else chapters[cur - 1].subsections.push(sec);
		}
	} else {
		for (const sec of bodySections) chapters[classifySectionToChapter(sec.title) - 1].subsections.push(sec);
	}

	if (chapters[0].directBlocks.length === 0 && chapters[0].subsections.length === 0) {
		const firstTr = (ir.abstractTr ?? "").split(/\n{2,}/u).map((s) => s.trim()).find(Boolean);
		chapters[0].directBlocks.push({ type: "paragraph", text: firstTr ?? `Bu tez çalışması, "${ir.title}" konusundaki güncel bilimsel kanıtları sistematik tarama ve doğrulama ilkeleri doğrultusunda incelemek ve sentezlemek amacıyla yürütülmüştür.` });
	}
	if (chapters[1].directBlocks.length === 0 && chapters[1].subsections.length === 0) {
		chapters[1].directBlocks.push({ type: "paragraph", text: `"${ir.title}" alanındaki kavramsal ve yöntemsel temeller, dahil edilen ${ir.sources.length} temel çalışmanın bulguları ışığında değerlendirilmiştir.` });
	}

	const tableEntries: KaeuCaptionEntry[] = [];
	const figureEntries: KaeuCaptionEntry[] = [];
	const tableEntryByBlock = new WeakMap<object, KaeuCaptionEntry>();
	const figureEntryByBlock = new WeakMap<object, KaeuCaptionEntry>();
	let globalTableSeq = 0;
	let globalFigSeq = 0;

	for (const chap of chapters) {
		let chapTableSeq = 0;
		let chapFigSeq = 0;
		const scan = (blocks: DocxBlock[], fallbackTitle: string) => {
			for (const block of blocks) {
				if (block.type === "table") {
					chapTableSeq += 1; globalTableSeq += 1;
					const firstCol = block.headers[0] ?? "";
					const entry: KaeuCaptionEntry = {
						kind: "Tablo", chapterNum: chap.num, seq: chapTableSeq, label: `Tablo ${chap.num}.${chapTableSeq}`,
						globalNumber: block.number ?? globalTableSeq, caption: block.caption ?? `${fallbackTitle}${firstCol ? ` (${firstCol})` : ""}`,
						wide: Boolean(block.wide) || block.headers.length >= 5, bookmarkId: sanitizeBookmarkId(`katip_tablo_${chap.num}_${chapTableSeq}`),
					};
					tableEntries.push(entry); tableEntryByBlock.set(block, entry);
				} else if (block.type === "figure") {
					chapFigSeq += 1; globalFigSeq += 1;
					const entry: KaeuCaptionEntry = {
						kind: "Şekil", chapterNum: chap.num, seq: chapFigSeq, label: `Şekil ${chap.num}.${chapFigSeq}`,
						globalNumber: block.number || globalFigSeq, caption: block.caption || fallbackTitle,
						wide: false, bookmarkId: sanitizeBookmarkId(`katip_sekil_${chap.num}_${chapFigSeq}`), imagePath: block.imagePath,
					};
					figureEntries.push(entry); figureEntryByBlock.set(block, entry);
				}
			}
		};
		scan(chap.directBlocks, chap.title);
		for (const sub of chap.subsections) scan(sub.blocks, sub.title);
	}

	const seenFigureGlobals = new Set<number>(figureEntries.map((e) => e.globalNumber));
	const figCountByChap = new Map<number, number>();
	for (const e of figureEntries) figCountByChap.set(e.chapterNum, (figCountByChap.get(e.chapterNum) ?? 0) + 1);
	const irFigures = ir.figures ?? [];
	const needsPrismaImg = irFigures.some((fig) => !seenFigureGlobals.has(fig.number) && !fig.imagePath);
	const prismaImg = needsPrismaImg ? findPrismaImageIfPresent(ir, outPath, workspace) : "";
	for (const fig of irFigures) {
		if (seenFigureGlobals.has(fig.number)) continue;
		seenFigureGlobals.add(fig.number);
		const chap = chapters[(fig.sectionTitle ? classifySectionToChapter(fig.sectionTitle) : 3) - 1] ?? chapters[2];
		const seq = (figCountByChap.get(chap.num) ?? 0) + 1;
		figCountByChap.set(chap.num, seq);
		const entry: KaeuCaptionEntry = {
			kind: "Şekil", chapterNum: chap.num, seq, label: `Şekil ${chap.num}.${seq}`,
			globalNumber: fig.number, caption: fig.caption, wide: false,
			bookmarkId: sanitizeBookmarkId(`katip_sekil_${chap.num}_${seq}`), imagePath: fig.imagePath || prismaImg,
		};
		figureEntries.push(entry); chap.figures.push(entry);
	}

	const targets: CrossReferenceTargets = {
		tables: tableEntries.map((t) => ({ number: t.globalNumber, key: `${t.chapterNum}.${t.seq}`, bookmarkId: t.bookmarkId })),
		figures: figureEntries.map((f) => ({ number: f.globalNumber, key: `${f.chapterNum}.${f.seq}`, bookmarkId: f.bookmarkId })),
	};
	return { chapters, tableEntries, figureEntries, tableEntryByBlock, figureEntryByBlock, targets };
}

function buildCaptionListParagraph(entry: KaeuCaptionEntry, theme: YokTheme): Paragraph {
	return new Paragraph({
		alignment: AlignmentType.LEFT,
		tabStops: [{ type: TabStopType.RIGHT, position: theme.twips.portraitUsableWidthTwip, leader: LeaderType.DOT }],
		spacing: { before: 40, after: 80, line: 240, lineRule: LineRuleType.AUTO },
		children: [run(`${entry.label}: `, theme, { bold: true }), run(`${ensureTrailingPeriod(entry.caption)}\t`, theme), new SimpleField(`PAGEREF ${sanitizeBookmarkId(entry.bookmarkId)} \\h`, "—")],
	});
}

function buildAbbreviationTable(rows: Array<[string, string]>, theme: YokTheme): Table {
	const usable = theme.twips.portraitUsableWidthTwip;
	const col1 = Math.round(usable * 0.2);
	const col2 = Math.round(usable * 0.05);
	const col3 = usable - col1 - col2;
	return new Table({
		width: { size: usable, type: WidthType.DXA }, columnWidths: [col1, col2, col3], borders: ALL_NO_BORDERS,
		rows: rows.map(([k, v]) => new TableRow({ cantSplit: true, children: [plainCell(col1, k, theme, { bold: true }), plainCell(col2, ":", theme, { bold: true }), plainCell(col3, v, theme)] })),
	});
}

function buildAbstractBlock(lang: "tr" | "en", ir: DocxIr, meta: KaeuMeta, theme: YokTheme, pageBreakBefore: boolean): Paragraph[] {
	const isTr = lang === "tr";
	const center = (text: string, after = 40) => para([run(text, theme, { bold: true })], { align: AlignmentType.CENTER, after });
	const headerParas = isTr
		? [center(meta.degreeTrUpper), center(meta.titleUpper, 80), center(meta.authorNoTitle, 80), center("Kırşehir Ahi Evran Üniversitesi"), center(meta.institute), center(meta.department, 60), center(`Danışman: ${meta.advisor}`, 200)]
		: [center(meta.degreeEnUpper), center(meta.titleEn, 80), center(meta.authorNoTitle, 80), center("Kırşehir Ahi Evran University"), center(meta.instituteEn), center(meta.departmentEn, 60), center(`Supervisor: ${meta.advisor}`, 200)];

	const rawParas = (isTr ? ir.abstractTr : ir.abstractEn)?.split(/\n{2,}/u).map((p) => p.trim()).filter(Boolean) ?? [];
	const bodyTexts = rawParas.length > 0 ? rawParas : isTr
		? [`Bu çalışma, "${meta.titleTr}" konusundaki akademik literatürü sistematik biçimde incelemekte ve ${ir.sources.length} temel çalışmadan elde edilen bulguları kanıt temelli olarak sentezlemektedir.`]
		: [`This thesis systematically reviews "${meta.titleTr}". Multi-database screening identified ${ir.prisma?.identified ?? "multiple"} records and included ${ir.sources.length} core studies in the final evidence synthesis, with provenance and verification records attached.`];

	const rawKw = isTr ? ir.keywordsTr : ir.keywordsEn;
	const fallbackKw = isTr
		? [ir.metadata?.konu && ir.metadata.konu.length <= 45 ? ir.metadata.konu : null, "literatür taraması", "kanıt sentezi", "akademik araştırma"].filter((k): k is string => Boolean(k))
		: ["systematic review", "evidence synthesis", "academic literature", "research methodology"];
	const kwList = (rawKw.length >= 2 ? rawKw : fallbackKw).slice(0, 5).join(", ");

	return [
		createKaeuH1(isTr ? "ÖZET" : "ABSTRACT", theme, { pageBreakBefore }),
		...headerParas,
		...bodyTexts.map((txt) => para([run(txt, theme)], { before: 80, after: 60 })),
		para([run(`${isTr ? meta.monthTr : meta.monthEn} ${meta.year}, `, theme), new TextRun({ children: [PageNumber.TOTAL_PAGES], font: theme.fontBody, size: 24, color: BLACK }), run(isTr ? " Sayfa" : " Pages", theme)], { align: AlignmentType.LEFT, before: 160, after: 60 }),
		para([run(isTr ? "Anahtar Kelimeler: " : "Keywords: ", theme, { bold: true }), run(kwList, theme)], { before: 40, after: 0 }),
	];
}

function buildRomanFrontSection(ir: DocxIr, meta: KaeuMeta, tableEntries: KaeuCaptionEntry[], figureEntries: KaeuCaptionEntry[], theme: YokTheme): ISectionOptions {
	const children: Array<Paragraph | Table | TableOfContents> = [];
	const skip = new Set(["cover", "outer_cover", "inner_cover", "approval", "ethics_declaration"]);
	let first = true;

	for (const item of theme.profile.frontMatterOrder.filter((i) => !skip.has(i))) {
		const pb = !first;
		if (item === "preface") {
			const usable = theme.twips.portraitUsableWidthTwip;
			const half = Math.floor(usable / 2);
			const prefaceText = ir.metadata?.onsoz?.trim()
				|| `Bu tez çalışması, "${meta.titleTr}" konusundaki bilimsel birikimi sistematik, şeffaf ve doğrulanabilir yöntemlerle değerlendirmek amacıyla hazırlanmıştır. Çalışmanın planlanması ve yürütülmesi sürecinde değerli yönlendirmeleri ve katkıları için tez danışmanım ${meta.advisor} ile emeği geçen tüm akademisyenlere teşekkür ederim.`;
			children.push(
				createKaeuH1("ÖNSÖZ", theme, { pageBreakBefore: pb }),
				createKaeuBody(prefaceText, theme),
				new Paragraph({ spacing: { before: 360, after: 0 }, children: [] }),
				new Table({
					width: { size: usable, type: WidthType.DXA }, columnWidths: [half, usable - half], borders: ALL_NO_BORDERS,
					rows: [new TableRow({ cantSplit: true, children: [plainCell(half, `${meta.monthTr} ${meta.year}`, theme), plainCell(usable - half, meta.authorNoTitle, theme, { align: AlignmentType.RIGHT })] })],
				}),
			);
			first = false;
		} else if (item === "toc") {
			children.push(createKaeuH1("İÇİNDEKİLER", theme, { pageBreakBefore: pb, isTocHeading: true }), new TableOfContents("İÇİNDEKİLER", { hyperlink: true, headingStyleRange: "1-3" }));
			first = false;
		} else if (item === "list_of_tables") {
			children.push(createKaeuH1("TABLO LİSTESİ", theme, { pageBreakBefore: pb }), ...(tableEntries.length ? tableEntries.map((e) => buildCaptionListParagraph(e, theme)) : [createKaeuBody("Bu tezde tablo bulunmamaktadır.", theme)]));
			first = false;
		} else if (item === "list_of_figures") {
			children.push(createKaeuH1("ŞEKİL LİSTESİ", theme, { pageBreakBefore: pb }), ...(figureEntries.length ? figureEntries.map((e) => buildCaptionListParagraph(e, theme)) : [createKaeuBody("Bu tezde şekil bulunmamaktadır.", theme)]));
			first = false;
		} else if (item === "abbreviations") {
			const { symbols, abbreviations } = extractSymbolsAndAbbreviations(ir);
			children.push(
				createKaeuH1("SİMGE VE KISALTMA LİSTESİ", theme, { pageBreakBefore: pb }),
				para([run("Simgeler", theme, { bold: true })], { align: AlignmentType.LEFT, before: 120, after: 80 }),
				buildAbbreviationTable(symbols, theme),
				para([run("Kısaltmalar", theme, { bold: true })], { align: AlignmentType.LEFT, before: 240, after: 80 }),
				buildAbbreviationTable(abbreviations, theme),
			);
			first = false;
		} else if (item === "abstract_tr" || item === "abstract_en") {
			children.push(...buildAbstractBlock(item === "abstract_tr" ? "tr" : "en", ir, meta, theme, pb));
			first = false;
		}
	}

	return {
		properties: {
			type: SectionType.NEXT_PAGE,
			page: {
				size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation: PageOrientation.PORTRAIT },
				margin: theme.twips.portraitMarginsTwip,
				pageNumbers: { start: theme.profile.pageNumbering?.frontMatterStart ?? 4, formatType: NumberFormat.LOWER_ROMAN },
			},
		},
		footers: { default: buildKaeuFooter(theme) },
		children,
	};
}

function buildKaeuFigure(
	entry: KaeuCaptionEntry,
	theme: YokTheme,
	ir: DocxIr,
	outPath: string,
	workspace?: string,
	preloaded?: ReadonlyMap<string, PreloadedFigureAsset | null>,
): Paragraph[] {
	const rawKey = entry.imagePath?.trim() ?? "";
	let asset: PreloadedFigureAsset | null | undefined = rawKey && preloaded?.has(rawKey) ? preloaded.get(rawKey) : undefined;
	if (asset === undefined) {
		const resolved = rawKey ? resolveFigurePath(rawKey, ir, outPath, workspace) : null;
		if (resolved) {
			try {
				const data = readFileSync(resolved);
				const img = detectImageMeta(data, resolved);
				asset = img ? { resolvedPath: resolved, data, meta: img } : null;
			} catch { asset = null; }
		} else {
			asset = null;
		}
	}
	let visual: Paragraph | null = null;
	if (asset) {
		const scale = Math.min(1, 470 / asset.meta.width, 520 / asset.meta.height);
		visual = para([new ImageRun({ type: asset.meta.type, data: asset.data, transformation: { width: Math.max(80, Math.round(asset.meta.width * scale)), height: Math.max(60, Math.round(asset.meta.height * scale)) } })], { align: AlignmentType.CENTER, before: 160, after: 80, keepNext: true });
	}
	if (!visual) {
		const b = { style: BorderStyle.SINGLE, size: 4, color: BLACK, space: 6 };
		visual = new Paragraph({
			alignment: AlignmentType.CENTER, keepNext: true, spacing: { before: 160, after: 80, line: 240, lineRule: LineRuleType.AUTO },
			border: { top: b, bottom: b, left: b, right: b },
			children: [run(`[${entry.label} görsel alanı${entry.imagePath ? `: ${entry.imagePath}` : ""}]`, theme, { size: 20, italics: true })],
		});
	}
	return [visual, createKaeuCaptionParagraph(entry, theme)];
}

function buildVancouverBibliography(ir: DocxIr, theme: YokTheme, citationStyle: string, locale: string): Paragraph[] {
	const style = normalizeCitationStyle(citationStyle);
	const usePre = Boolean(ir.formattedBibliography?.length) && (!ir.citationStyle || normalizeCitationStyle(ir.citationStyle) === style);
	const entries = usePre && ir.formattedBibliography ? ir.formattedBibliography
		: ir.sources.length > 0 ? formatBibliography(ir.sources, { style, locale: normalizeCslLocale(locale) }).entries.map((e) => ({ index: e.index, citekey: e.id, text: e.text })) : [];
	if (entries.length === 0) return [createKaeuBody("Kaynak bulunmamaktadır.", theme)];

	const sourceByKey = new Map<string, DocxSource>();
	for (const src of ir.sources) { if (src.citekey) sourceByKey.set(src.citekey, src); if (src.id) sourceByKey.set(src.id, src); }
	const hangTwip = convertMillimetersToTwip(7.5);
	return entries.map((entry, idx) => {
		const rawText = /^\d+\.\s/u.test(entry.text.trim()) ? entry.text.trim() : `${entry.index ?? idx + 1}. ${entry.text.trim()}`;
		const src = entry.citekey ? sourceByKey.get(entry.citekey) : undefined;
		const runs: ParagraphChild[] = [];
		const urlMatch = /(https?:\/\/[^\s]+)$/u.exec(rawText);
		if (urlMatch) {
			if (urlMatch.index > 0) runs.push(run(rawText.slice(0, urlMatch.index), theme));
			runs.push(new ExternalHyperlink({ link: urlMatch[1], children: [run(urlMatch[1], theme)] }));
		} else runs.push(run(rawText, theme));
		if (src?.integrity && src.integrity !== "clean") runs.push(run(` [Bütünlük: ${src.integrity}]`, theme, { size: 22, italics: true }));
		return new Paragraph({ alignment: AlignmentType.JUSTIFIED, indent: { left: hangTwip, hanging: hangTwip }, spacing: { before: 0, after: 80, line: 240, lineRule: LineRuleType.AUTO }, children: runs });
	});
}

function buildAppendices(verificationInfo: VerificationSummary, provenanceInfo: ProvenanceSummary, theme: YokTheme): Paragraph[] {
	const ek1Title = `${theme.profile.backMatter?.appendixPrefix ?? "EK-"}1: Kaynak Kökeni ve Doğrulama Özeti`;
	const bullet = (text: string, inline = false) => new Paragraph({
		bullet: { level: 0 }, alignment: AlignmentType.JUSTIFIED, spacing: { before: 40, after: 60, line: 240, lineRule: LineRuleType.AUTO },
		children: inline ? parseInlineRuns(text, theme, { font: theme.fontBody, size: 22, color: BLACK }) : [run(text, theme, { size: 22 })],
	});
	const summaryLines = [
		`Motor Hükmü: ${verificationInfo.verdict}`,
		verificationInfo.sourceSummary ? `Kapsam: ${verificationInfo.sourceSummary}` : null,
		verificationInfo.claimSummary ? `İddia Dağılımı: ${verificationInfo.claimSummary}` : null,
		formatIntegrityCountsLine(provenanceInfo.integrityCounts),
	].filter((l): l is string => Boolean(l));

	return [
		createKaeuH1("EKLER", theme, { pageBreakBefore: true }),
		createKaeuBody(ek1Title, theme),
		createKaeuSubHeading(2, "", ek1Title, theme, true),
		createKaeuSubHeading(3, "", "Doğrulama Motoru Özeti", theme),
		...summaryLines.map((line) => bullet(line)),
		...(verificationInfo.notes.length ? [createKaeuSubHeading(3, "", "Doğrulama Notları ve Uyarılar", theme), ...verificationInfo.notes.slice(0, 10).map((n) => bullet(n, true))] : []),
		...(provenanceInfo.commits.length ? [createKaeuSubHeading(3, "", "Kaynak Kökeni (Provenance) Commit Zinciri", theme), ...provenanceInfo.commits.map((c) => bullet(c, true))] : []),
	];
}

function buildCvSection(ir: DocxIr, meta: KaeuMeta, theme: YokTheme): Array<Paragraph | Table> {
	const usable = theme.twips.portraitUsableWidthTwip;
	const m = ir.metadata ?? {};
	const subTitle = (text: string) => para([run(text, theme, { bold: true })], { align: AlignmentType.LEFT, before: 240, after: 80, keepNext: true });
	const instLabel = `Kırşehir Ahi Evran Üniversitesi, ${meta.institute}`;
	const personalRows = [
		["Adı Soyadı", meta.authorNoTitle],
		["Doğum Yeri ve Tarihi", m.dogumYeriTarihi ?? "........................................"],
		["İletişim / E-posta", m.eposta ?? "........................................"],
		["ORCID", m.orcid ?? "........................................"],
		["Yabancı Dil", m.yabanciDil ?? "İngilizce"],
	];
	const educationRows = [
		["Lisans", m.lisansKurum ?? "........................................", m.lisansBolum ?? "........................................", m.lisansYil ?? "........"],
		["Yüksek Lisans", instLabel, meta.department, meta.isPhd ? (m.yuksekLisansYil ?? "........") : meta.year],
		["Doktora", meta.isPhd ? instLabel : "—", meta.isPhd ? meta.department : "—", meta.isPhd ? meta.year : "—"],
	];
	const pubRows = m.yayinlar
		? m.yayinlar.split(/\r?\n|;/u).map((s) => s.trim()).filter(Boolean).map((p, i) => [String(i + 1), p])
		: [["1", `${meta.authorNoTitle}. ${meta.titleTr}. (${meta.year}).`]];

	return [
		createKaeuH1("ÖZGEÇMİŞ", theme, { pageBreakBefore: true }),
		subTitle("Kişisel Bilgiler"), ...buildThreeLineTable(["Alan", "Bilgi"], personalRows, usable, theme, { fontSizeHalfPt: 20 }),
		subTitle("Eğitim Bilgileri"), ...buildThreeLineTable(["Derece", "Kurum / Fakülte / Enstitü", "Bölüm / Anabilim Dalı", "Yıl"], educationRows, usable, theme, { fontSizeHalfPt: 19 }),
		subTitle("Makale ve Bildiriler"), ...buildThreeLineTable(["No", "Yayın / Bildiri Künyesi"], pubRows, usable, theme, { fontSizeHalfPt: 19 }),
	];
}

function buildKaeuBodyAndBackSections(
	ir: DocxIr, meta: KaeuMeta, chapters: KaeuChapterGroup[],
	tableEntryByBlock: WeakMap<object, KaeuCaptionEntry>, figureEntryByBlock: WeakMap<object, KaeuCaptionEntry>,
	targets: CrossReferenceTargets, verificationInfo: VerificationSummary, provenanceInfo: ProvenanceSummary,
	theme: YokTheme, citationStyle: string, locale: string, outPath: string, workspace?: string,
	preloadedFigures?: ReadonlyMap<string, PreloadedFigureAsset | null>,
): ISectionOptions[] {
	const sections: ISectionOptions[] = [];
	const footer = buildKaeuFooter(theme);
	let portraitChildren: Array<Paragraph | Table> = [];
	let isFirstBodySection = true;

	const pushSection = (orientation: (typeof PageOrientation)[keyof typeof PageOrientation], margin: typeof theme.twips.portraitMarginsTwip, children: Array<Paragraph | Table>) => {
		sections.push({
			properties: { type: SectionType.NEXT_PAGE, page: { size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation }, margin, pageNumbers: isFirstBodySection ? { start: 1, formatType: NumberFormat.DECIMAL } : { formatType: NumberFormat.DECIMAL } } },
			footers: { default: footer }, children,
		});
		isFirstBodySection = false;
	};
	const flushPortrait = () => { if (portraitChildren.length) { pushSection(PageOrientation.PORTRAIT, theme.twips.portraitMarginsTwip, portraitChildren); portraitChildren = []; } };

	const renderBlocks = (blocks: DocxBlock[], subPrefix: string, subLevelIsH3: boolean) => {
		let hSubSeq = 0;
		for (let i = 0; i < blocks.length; i += 1) {
			const block = blocks[i];
			if (block.type === "subheading") { hSubSeq += 1; portraitChildren.push(createKaeuSubHeading(subLevelIsH3 ? 3 : 2, `${subPrefix}.${hSubSeq}.`, block.text, theme)); }
			else if (block.type === "paragraph") portraitChildren.push(createKaeuBody(block.text, theme, targets));
			else if (block.type === "callout") {
				portraitChildren.push(new Paragraph({
					alignment: AlignmentType.JUSTIFIED, indent: { left: convertMillimetersToTwip(5), right: convertMillimetersToTwip(5) },
					spacing: { before: 120, after: 120, line: 240, lineRule: LineRuleType.AUTO },
					children: parseInlineRuns(block.text, theme, { font: theme.fontBody, size: 22, italics: true, color: BLACK }, targets),
				}));
			} else if (block.type === "list") {
				for (const item of block.items) {
					portraitChildren.push(new Paragraph({
						bullet: block.ordered ? undefined : { level: 0 }, numbering: block.ordered ? { reference: "kaeu-ordered-list", level: 0 } : undefined,
						alignment: AlignmentType.JUSTIFIED, spacing: { before: 60, after: 40, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
						children: parseInlineRuns(item, theme, { font: theme.fontBody, size: 24, color: BLACK }, targets),
					}));
				}
			} else if (block.type === "figure") {
				const entry = figureEntryByBlock.get(block);
				if (entry) portraitChildren.push(...buildKaeuFigure(entry, theme, ir, outPath, workspace, preloadedFigures));
			} else if (block.type === "table") {
				const entry = tableEntryByBlock.get(block);
				const nextBlock = blocks[i + 1];
				const footnote = nextBlock?.type === "callout" && nextBlock.kind === "info" ? (i += 1, nextBlock.text) : undefined;
				const capPara = entry ? createKaeuCaptionParagraph(entry, theme) : null;
				const isWide = entry ? entry.wide : block.headers.length >= 5;
				if (isWide) {
					flushPortrait();
					pushSection(PageOrientation.LANDSCAPE, theme.twips.landscapeMarginsTwip, [...(capPara ? [capPara] : []), ...buildThreeLineTable(block.headers, block.rows, theme.twips.landscapeUsableWidthTwip, theme, { fontSizeHalfPt: 19, footnote, targets })]);
				} else {
					portraitChildren.push(...(capPara ? [capPara] : []), ...buildThreeLineTable(block.headers, block.rows, theme.twips.portraitUsableWidthTwip, theme, { fontSizeHalfPt: 19, footnote, targets }), new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }));
				}
			}
		}
	};

	for (const chap of chapters) {
		portraitChildren.push(createKaeuH1(`${chap.num}. ${chap.title}`, theme, { pageBreakBefore: portraitChildren.length > 0 }));
		renderBlocks(chap.directBlocks, String(chap.num), false);
		chap.subsections.forEach((sub, idx) => {
			const subPrefix = `${chap.num}.${idx + 1}`;
			portraitChildren.push(createKaeuSubHeading(2, `${subPrefix}.`, stripLeadingHeadingNumber(sub.title), theme));
			renderBlocks(sub.blocks, subPrefix, true);
		});
		for (const fig of chap.figures) portraitChildren.push(...buildKaeuFigure(fig, theme, ir, outPath, workspace, preloadedFigures));
	}

	portraitChildren.push(
		createKaeuH1(theme.profile.backMatter?.bibliographyTitle ?? "KAYNAKLAR", theme, { pageBreakBefore: portraitChildren.length > 0 }),
		...buildVancouverBibliography(ir, theme, citationStyle, locale),
		...((theme.profile.backMatter?.includeAppendices ?? true) ? buildAppendices(verificationInfo, provenanceInfo, theme) : []),
		...((theme.profile.backMatter?.includeCv ?? true) ? buildCvSection(ir, meta, theme) : []),
	);
	flushPortrait();
	return sections;
}

/**
 * Kırşehir Ahi Evran Üniversitesi (KAEÜ) Tez Yazım Kılavuzu'na tam uyumlu DOCX üretir.
 */
export async function exportKaeuDocx(options: ExportKaeuDocxOptions): Promise<DocxPluginExportResult> {
	const { ir, outPath, profile: activeProfile, citationStyle: activeCitationStyle, locale: activeLocale } = options;
	const theme = createYokTheme(activeProfile, BLACK);
	const meta = extractKaeuMeta(ir);
	const resolvedOut = resolve(outPath);
	// Run preflight before building/writing so strict preflight never writes a DOCX to disk.
	const preflightReport = options.preflight || options.preflightStrict ? runYokTezPreflight(ir, activeProfile) : undefined;
	if (options.preflightStrict && preflightReport && !preflightReport.ok) {
		const mergedWarnings = [...new Set([...preflightReport.errors, ...preflightReport.warnings])];
		return {
			pluginId: options.pluginId ?? "yok-tez",
			outputPath: resolvedOut,
			engine: "docx-js",
			profileId: activeProfile.id,
			citationStyle: activeCitationStyle,
			validation: {
				ok: false,
				sizeBytes: 0,
				hasUpdateFields: false,
				turkishCharsPresent: false,
				tableCount: 0,
				headingCount: 0,
				imageCount: 0,
				landscapeSections: 0,
				pageNumberFormats: [],
				errors: [...preflightReport.errors],
			},
			preflight: preflightReport,
			...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
		};
	}
	const { chapters, tableEntries, figureEntries, tableEntryByBlock, figureEntryByBlock, targets } =
		organizeIntoKaeuChapters(ir, resolvedOut, options.workspace);
	const figPathsToPreload = figureEntries.map((f) => f.imagePath).filter((p): p is string => Boolean(p));
	const preloadedFigures = figPathsToPreload.length > 0
		? await preloadFigureAssets(figPathsToPreload, ir, resolvedOut, options.workspace)
		: undefined;

	const doc = new Document({
		creator: meta.authorNoTitle || "KATIP — Yapay Zekâ Araştırmacısı",
		title: meta.titleTr,
		description: `${activeProfile.name} formatında tez belgesi`,
		numbering: {
			config: [{ reference: "kaeu-ordered-list", levels: [{ level: 0, format: NumberFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: convertMillimetersToTwip(10), hanging: convertMillimetersToTwip(5) } } } }] }],
		},
		styles: {
			default: {
				document: {
					run: { font: theme.fontBody, size: theme.twips.bodySizeHalfPt, color: BLACK, language: { value: activeLocale } },
					paragraph: { alignment: AlignmentType.JUSTIFIED, spacing: { before: activeProfile.paragraph.spacingBeforeTwip, after: activeProfile.paragraph.spacingAfterTwip, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO } },
				},
				heading1: { run: { font: theme.fontBody, size: theme.twips.heading1SizeHalfPt, bold: true, color: BLACK } },
				heading2: { run: { font: theme.fontBody, size: theme.twips.heading2SizeHalfPt, bold: true, color: BLACK } },
				heading3: { run: { font: theme.fontBody, size: theme.twips.heading3SizeHalfPt, bold: true, color: BLACK } },
			},
			paragraphStyles: [{
				id: "TOCHeading", name: "TOC Heading", basedOn: "Normal", next: "Normal", quickFormat: true,
				run: { font: theme.fontBody, size: theme.twips.heading1SizeHalfPt, bold: true, color: BLACK },
				paragraph: { alignment: AlignmentType.LEFT, keepNext: true, keepLines: true, spacing: { before: activeProfile.headings?.h1BeforeTwip ?? 1200, after: activeProfile.headings?.h1AfterTwip ?? 480, line: 240, lineRule: LineRuleType.AUTO } },
			}],
		},
		sections: [
			buildUnnumberedFrontSection(ir, meta, theme),
			buildRomanFrontSection(ir, meta, tableEntries, figureEntries, theme),
			...buildKaeuBodyAndBackSections(ir, meta, chapters, tableEntryByBlock, figureEntryByBlock, targets, parseVerificationSummary(ir.verificationRaw, ir.integrityReport), parseProvenanceSummary(ir.provenanceRaw, ir.sources, ir.integrityReport), theme, activeCitationStyle, activeLocale, resolvedOut, options.workspace, preloadedFigures),
		],
	});

	mkdirSync(dirname(resolvedOut), { recursive: true });
	const packed = await Packer.toBuffer(doc);
	const { buffer: finalBuffer } = await postProcessDocxBuffer(packed, { updateFields: true, lang: activeLocale });
	writeFileSync(resolvedOut, finalBuffer);
	const validation = await validateDocxBuffer(finalBuffer);
	const baseWarnings = validation.errors.length > 0 ? validation.errors : [];
	const mergedWarnings = preflightReport
		? [...new Set([...baseWarnings, ...preflightReport.errors, ...preflightReport.warnings])]
		: baseWarnings;

	return {
		pluginId: options.pluginId ?? "yok-tez", outputPath: resolvedOut, engine: "docx-js",
		profileId: activeProfile.id, citationStyle: activeCitationStyle, validation,
		...(preflightReport ? { preflight: preflightReport } : {}),
		...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
	};
}
