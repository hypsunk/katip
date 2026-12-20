import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	AlignmentType, BorderStyle, Document, HeadingLevel, type ISectionOptions, LineRuleType,
	NumberFormat, Packer, PageOrientation, Paragraph, SectionType, Table, TableOfContents,
	TableRow, TextRun, WidthType, convertMillimetersToTwip,
} from "docx";

import { normalizeCitationStyle, normalizeCslLocale } from "../../../../scripts/lib/research/csl-formatter.mjs";
import { foldTurkish } from "../../../../scripts/lib/research/identity.mjs";
import { postProcessDocxBuffer, validateDocxBuffer } from "../../ooxml.js";
import { createBookmarkedCaptionParagraph, type CrossReferenceTargets } from "../../ooxml-fields.js";
import { runYokTezPreflight } from "../../preflight.js";
import { loadDocxProfile, type DocxProfile } from "../../profiles.js";
import type { DocxIr, DocxPluginExportResult, DocxSection } from "../../types.js";
import {
	buildCalloutBox, buildCslBibliographyParagraphs, buildFigureParagraphs, buildRunningHeader,
	buildSectionFooter, buildStyledTable, collectCaptionsAndTargets, createBodyParagraph,
	createCenteredHeading, createYokTheme, findPrismaImageIfPresent, formatIntegrityCountsLine, getVerdictColors,
	makeSimpleCell, parseInlineRuns, parseProvenanceSummary, parseVerificationSummary, preloadFigureAssets, stripLeadingHeadingNumber,
	type FigureCaptionInfo, type PreloadedFigureAsset, type ProvenanceSummary, type TableCaptionInfo,
	type VerificationSummary, type YokTheme,
} from "./helpers.js";
import { exportKaeuDocx } from "./kaeu.js";

const SKIP_BODY_SECTION_RE = /^(yonetici ozeti|ozet|oz|abstract|kaynakca|program kontrolu)$/u;

export interface ExportYokTezDocxOptions {
	ir: DocxIr;
	outPath: string;
	profile?: DocxProfile;
	explicitProfile?: boolean;
	thesisMode?: boolean;
	citationStyle?: string;
	locale?: string;
	appRoot?: string;
	workspace?: string;
	preflight?: boolean;
	preflightStrict?: boolean;
}

function isThesisDocument(ir: DocxIr, thesisModeOption?: boolean): boolean {
	return Boolean(
		thesisModeOption ||
		ir.thesisMode ||
		ir.thesisMeta ||
		/^(?:tez|thesis)$/iu.test((ir.metadata?.isAkisi ?? "").trim()) ||
		(ir.metadata?.derece && ir.metadata.derece.trim().length > 0),
	);
}

function formatDegreeLabel(raw: string | undefined): string {
	const cleaned = raw?.trim();
	if (!cleaned) return "Lisansüstü Tez Çalışması";
	return /(?:tezi|thesis)$/iu.test(cleaned) ? cleaned : `${cleaned} Tezi`;
}

function buildCoverSection(
	ir: DocxIr,
	verificationInfo: VerificationSummary,
	theme: YokTheme,
	isThesis: boolean,
): ISectionOptions {
	const badgeColors = getVerdictColors(verificationInfo.verdict, theme);
	const colLeft = Math.round(theme.twips.portraitUsableWidthTwip * 0.34);
	const colRight = theme.twips.portraitUsableWidthTwip - colLeft;
	const kurumParts = (ir.metadata?.kurum ?? "").split(/\s*\/\s*/u).map((s) => s.trim()).filter(Boolean);
	const university = ir.thesisMeta?.university || kurumParts[0] || "";
	const institute = ir.thesisMeta?.institute || kurumParts[1] || "";
	const department = ir.thesisMeta?.department || kurumParts[2] || "";
	const author = ir.metadata?.yazar || ir.thesisMeta?.author;
	const advisor = ir.metadata?.danisman || ir.thesisMeta?.advisor;
	const institutionFull = ir.metadata?.kurum || [university, institute, department].filter(Boolean).join(" / ");
	const degreeLabel = formatDegreeLabel(ir.thesisMeta?.degree || ir.metadata?.derece);
	const dateLabel = ir.thesisMeta?.date || new Date().toISOString().slice(0, 10);

	const metaRows: Array<[string, string]> = isThesis
		? [
				...(author ? ([["Yazar", author]] as Array<[string, string]>) : []),
				...(advisor ? ([["Danışman", advisor]] as Array<[string, string]>) : []),
				...(institutionFull ? ([["Kurum", institutionFull]] as Array<[string, string]>) : []),
				["Belge Türü", degreeLabel],
				["Tez Profili", theme.profile.name],
				["Kaynak Sayısı", `${ir.sources.length} kaynak`],
			]
		: [
				...(author ? ([["Yazar", author]] as Array<[string, string]>) : []),
				...(advisor ? ([["Danışman", advisor]] as Array<[string, string]>) : []),
				...(institutionFull ? ([["Kurum", institutionFull]] as Array<[string, string]>) : []),
				["Çalışma Slug", ir.slug],
				["İş Akışı / Kip", ir.metadata?.isAkisi ?? "literatur"],
				["Tarama Profili", ir.metadata?.profil ?? "Standart"],
				["Kaynak / PRISMA", `${ir.sources.length} dahil edilen çalışma${ir.prisma?.identified ? ` (${ir.prisma.identified} tanımlanan kayıt)` : ""}`],
			];

	const verdictText = `${verificationInfo.verdict}${verificationInfo.claimSummary ? ` (${verificationInfo.claimSummary})` : ""}`;
	const coverTableRows = [
		new TableRow({
			cantSplit: true,
			children: [
				makeSimpleCell(colLeft, "Doğrulama Durumu", theme, { fill: theme.colors.navy, color: "FFFFFF", bold: true, size: 22, topBottomPad: 100 }),
				makeSimpleCell(colRight, verdictText, theme, { fill: badgeColors.bg, color: badgeColors.fg, bold: true, size: 22, topBottomPad: 100 }),
			],
		}),
		...metaRows.map(([label, value], idx) => {
			const fill = idx % 2 === 0 ? theme.colors.zebra : "FFFFFF";
			return new TableRow({
				cantSplit: true,
				children: [
					makeSimpleCell(colLeft, label, theme, { fill, color: theme.colors.navy, bold: true }),
					makeSimpleCell(colRight, String(value), theme, { fill, color: theme.colors.text }),
				],
			});
		}),
	];

	const run = (text: string, size: number, opts: { bold?: boolean; italics?: boolean; color?: string } = {}) =>
		new TextRun({ text, font: theme.fontBody, size, bold: opts.bold, italics: opts.italics, color: opts.color ?? theme.colors.muted });

	const topBanner = isThesis
		? (university ? university.toLocaleUpperCase("tr-TR") : theme.profile.institution.toLocaleUpperCase("tr-TR"))
		: "KATIP AKADEMİK ARAŞTIRMA SENTEZİ";
	const subtitleBanner = isThesis
		? ([institute, department].filter(Boolean).join(" · ") || theme.profile.subtitle)
		: theme.profile.subtitle;
	const underTitle = isThesis
		? degreeLabel
		: (ir.metadata?.isAkisi
			? `İş Akışı: ${ir.metadata.isAkisi}${ir.metadata.profil ? ` · Profil: ${ir.metadata.profil}` : ""}`
			: "Otomatik Literatür Taraması ve Kanıt Sentezi");
	const bottomFooter = isThesis
		? `Tarih: ${dateLabel} · ${university || theme.profile.institution}`
		: `Hazırlanma Tarihi: ${dateLabel} · KATIP Doğrulanabilir Literatür Çıktısı`;

	return {
		properties: {
			type: SectionType.NEXT_PAGE,
			titlePage: true,
			page: {
				size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation: PageOrientation.PORTRAIT },
				margin: theme.twips.portraitMarginsTwip,
			},
		},
		children: [
			new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 400, after: 120 }, border: { bottom: { style: BorderStyle.DOUBLE, size: 8, color: theme.colors.navy, space: 8 } }, children: [run(topBanner, theme.twips.bodySizeHalfPt, { bold: true, color: theme.colors.navy })] }),
			new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 800 }, children: [run(subtitleBanner, 22, { italics: true })] }),
			new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 400, after: 280 }, children: [run(ir.title || (isThesis ? "Tez Çalışması" : "Literatür Taraması Raporu"), 36, { bold: true, color: theme.colors.navy })] }),
			new Paragraph({
				alignment: AlignmentType.CENTER,
				spacing: { before: 0, after: 700 },
				children: [run(underTitle, theme.twips.bodySizeHalfPt, { italics: true })],
			}),
			new Table({ width: { size: theme.twips.portraitUsableWidthTwip, type: WidthType.DXA }, columnWidths: [colLeft, colRight], rows: coverTableRows }),
			new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 1400, after: 0 }, children: [run(bottomFooter, 20)] }),
		],
	};
}

function buildFallbackEnglishAbstract(ir: DocxIr): string[] {
	const totalIdentified = ir.prisma?.identified ?? "multiple";
	const totalScreened = ir.prisma?.screened ?? "screened";
	return [
		`This automated literature review examines "${ir.title}". Following a multi-database search across national and international academic indexes, ${totalIdentified} records were identified, ${totalScreened} records were screened, and ${ir.sources.length} core studies were included in the final synthesis.`,
		"The evidence highlights domain-specific trade-offs, methodological constraints, and retrieval-augmented verification mechanisms for mitigating bibliographic hallucinations. All claims are linked to provenance and passage-level verification records.",
	];
}

function buildKeywordParagraph(label: string, value: string, theme: YokTheme): Paragraph {
	return new Paragraph({
		alignment: theme.alignment,
		spacing: { before: 180, after: 120, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
		children: [
			new TextRun({ text: label, font: theme.fontBody, size: theme.twips.bodySizeHalfPt, bold: true, color: theme.colors.navy }),
			new TextRun({ text: value, font: theme.fontBody, size: theme.twips.bodySizeHalfPt, italics: true, color: theme.colors.text }),
		],
	});
}

function buildFrontMatterSection(
	ir: DocxIr,
	tableCaptions: TableCaptionInfo[],
	figureCaptions: FigureCaptionInfo[],
	theme: YokTheme,
): ISectionOptions | null {
	const children: Array<Paragraph | TableOfContents> = [];
	const order = theme.profile.frontMatterOrder.filter((item) => item !== "cover");
	let isFirstItem = true;

	for (const item of order) {
		const pageBreakBefore = !isFirstItem;
		if (item === "abstract_tr") {
			children.push(createCenteredHeading("ÖZET", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore }));
			const trParas = (ir.abstractTr ?? "").split(/\n{2,}/u).map((p) => p.trim()).filter(Boolean);
			for (const para of trParas.length > 0 ? trParas : ["Bu çalışma, belirlenen araştırma sorusu kapsamında literatür bulgularını sistematik biçimde sentezlemektedir."]) {
				children.push(createBodyParagraph(para, theme));
			}
			const trKeywords = ir.keywordsTr.length > 0 ? ir.keywordsTr.join(", ") : [ir.metadata?.konu, "literatür taraması", "kanıt sentezi"].filter(Boolean).join(", ");
			children.push(buildKeywordParagraph("Anahtar Kelimeler: ", trKeywords, theme));
			isFirstItem = false;
		} else if (item === "abstract_en") {
			children.push(createCenteredHeading("ABSTRACT", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore }));
			const enParas = ir.abstractEn ? ir.abstractEn.split(/\n{2,}/u).map((p) => p.trim()).filter(Boolean) : buildFallbackEnglishAbstract(ir);
			for (const para of enParas) children.push(createBodyParagraph(para, theme));
			const enKeywords = ir.keywordsEn.length > 0
				? ir.keywordsEn.join(", ")
				: (isThesisDocument(ir)
					? "graduate thesis, academic research, evidence synthesis"
					: "literature review, evidence synthesis, academic research");
			children.push(buildKeywordParagraph("Keywords: ", enKeywords, theme));
			isFirstItem = false;
		} else if (item === "toc") {
			children.push(createCenteredHeading("İÇİNDEKİLER", theme, { heading: null, style: "TOCHeading", pageBreakBefore }));
			children.push(new TableOfContents("İÇİNDEKİLER", { hyperlink: true, headingStyleRange: "1-3" }));
			isFirstItem = false;
		} else if (item === "list_of_tables") {
			children.push(createCenteredHeading("TABLOLAR LİSTESİ", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore }));
			if (tableCaptions.length === 0) {
				children.push(createBodyParagraph("Bu belgede tablo bulunmamaktadır.", theme, { indent: false }));
			} else {
				for (const entry of tableCaptions) {
					children.push(new Paragraph({
						alignment: AlignmentType.LEFT,
						spacing: { before: 60, after: 100, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
						children: [new TextRun({ text: `Tablo ${entry.number}. ${entry.caption}${entry.wide ? " [Yatay Sayfa]" : ""}`, font: theme.fontBody, size: theme.twips.bodySizeHalfPt, color: theme.colors.text })],
					}));
				}
			}
			isFirstItem = false;
		} else if (item === "list_of_figures" && figureCaptions.length > 0) {
			children.push(createCenteredHeading("ŞEKİLLER DİZİNİ", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore }));
			for (const entry of figureCaptions) {
				children.push(new Paragraph({
					alignment: AlignmentType.LEFT,
					spacing: { before: 60, after: 100, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
					children: [new TextRun({ text: `Şekil ${entry.number}. ${entry.caption}`, font: theme.fontBody, size: theme.twips.bodySizeHalfPt, color: theme.colors.text })],
				}));
			}
			isFirstItem = false;
		}
	}

	if (children.length === 0) return null;
	return {
		properties: {
			type: SectionType.NEXT_PAGE,
			page: {
				size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation: PageOrientation.PORTRAIT },
				margin: theme.twips.portraitMarginsTwip,
				pageNumbers: { start: 1, formatType: NumberFormat.LOWER_ROMAN },
			},
		},
		footers: { default: buildSectionFooter(theme) },
		children,
	};
}

function buildAppendixChildren(verificationInfo: VerificationSummary, provenanceInfo: ProvenanceSummary, theme: YokTheme): Paragraph[] {
	const heading2 = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_2, keepNext: true, spacing: { before: 160, after: 100, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO }, children: [new TextRun({ text, font: theme.fontBody, size: theme.twips.heading2SizeHalfPt, bold: true, color: theme.colors.navy })] });
	const bullet = (text: string, size: number, inline = false) => new Paragraph({ bullet: { level: 0 }, spacing: { before: 20, after: 60, line: 280, lineRule: LineRuleType.AUTO }, children: inline ? parseInlineRuns(text, theme, { font: theme.fontBody, size, color: theme.colors.text }) : [new TextRun({ text, font: theme.fontBody, size, color: theme.colors.text })] });

	const children: Paragraph[] = [createCenteredHeading("EK: KAYNAK KÖKENİ VE DOĞRULAMA ÖZETİ", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore: true }), heading2("Doğrulama Motoru Özeti")];
	const summaryLines = [
		`Motor Hükmü: ${verificationInfo.verdict}`,
		verificationInfo.sourceSummary ? `Kapsam: ${verificationInfo.sourceSummary}` : null,
		verificationInfo.claimSummary ? `İddia Dağılımı: ${verificationInfo.claimSummary}` : null,
		formatIntegrityCountsLine(provenanceInfo.integrityCounts),
	].filter((line): line is string => Boolean(line));

	for (const line of summaryLines) children.push(bullet(line, 22));
	if (verificationInfo.notes.length > 0) {
		children.push(heading2("Doğrulama Notları ve Uyarılar"));
		for (const note of verificationInfo.notes.slice(0, 10)) children.push(bullet(note, 21, true));
	}
	if (provenanceInfo.commits.length > 0) {
		children.push(heading2("Kaynak Kökeni (Provenance) Commit Zinciri"));
		for (const commit of provenanceInfo.commits) children.push(bullet(commit, 20, true));
	}
	return children;
}

function buildMainBodySections(
	ir: DocxIr,
	bodySections: DocxSection[],
	tableCaptions: TableCaptionInfo[],
	figureCaptions: FigureCaptionInfo[],
	targets: CrossReferenceTargets,
	verificationInfo: VerificationSummary,
	provenanceInfo: ProvenanceSummary,
	theme: YokTheme,
	citationStyle: string,
	locale: string,
	outPath: string,
	workspace?: string,
	prismaImgFallback = "",
	preloadedFigures?: ReadonlyMap<string, PreloadedFigureAsset | null>,
): ISectionOptions[] {
	const sections: ISectionOptions[] = [];
	const runningHeader = buildRunningHeader(ir.title || "Literatür Taraması", theme);
	const arabicFooter = buildSectionFooter(theme);
	let currentPortraitChildren: Array<Paragraph | Table> = [];
	let isFirstBodySection = true;
	let tableIdx = 0;
	const renderedFigureBookmarks = new Set<string>();

	const nextPageNumbers = () => (isFirstBodySection ? { start: 1, formatType: NumberFormat.DECIMAL } : { formatType: NumberFormat.DECIMAL });
	const pushSection = (orientation: (typeof PageOrientation)[keyof typeof PageOrientation], margin: typeof theme.twips.portraitMarginsTwip, children: Array<Paragraph | Table>) => {
		sections.push({
			properties: { type: SectionType.NEXT_PAGE, page: { size: { width: theme.twips.pageWidthTwip, height: theme.twips.pageHeightTwip, orientation }, margin, pageNumbers: nextPageNumbers() } },
			headers: { default: runningHeader },
			footers: { default: arabicFooter },
			children,
		});
		isFirstBodySection = false;
	};
	const flushPortraitSection = () => {
		if (currentPortraitChildren.length === 0) return;
		pushSection(PageOrientation.PORTRAIT, theme.twips.portraitMarginsTwip, currentPortraitChildren);
		currentPortraitChildren = [];
	};

	const hasChapters = bodySections.some((s) => s.level === 1);
	let chapterNum = 0;
	let sectionNum = 0;

	bodySections.forEach((sec) => {
		const cleanTitle = stripLeadingHeadingNumber(sec.title);
		let prefix: string;
		let subHeadingLevel: (typeof HeadingLevel)[keyof typeof HeadingLevel];
		if (hasChapters && sec.level === 1) {
			chapterNum += 1;
			sectionNum = 0;
			prefix = `${chapterNum}`;
			subHeadingLevel = HeadingLevel.HEADING_2;
			currentPortraitChildren.push(new Paragraph({
				heading: HeadingLevel.HEADING_1,
				pageBreakBefore: chapterNum > 1,
				keepNext: true,
				spacing: { before: 260, after: 140, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
				children: [new TextRun({ text: `${prefix}. ${cleanTitle}`, font: theme.fontBody, size: theme.twips.heading1SizeHalfPt, bold: true, color: theme.colors.navy })],
			}));
		} else if (hasChapters) {
			sectionNum += 1;
			prefix = chapterNum > 0 ? `${chapterNum}.${sectionNum}` : `${sectionNum}`;
			subHeadingLevel = HeadingLevel.HEADING_3;
			currentPortraitChildren.push(new Paragraph({
				heading: HeadingLevel.HEADING_2,
				keepNext: true,
				spacing: { before: 200, after: 100, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
				children: [new TextRun({ text: `${prefix}. ${cleanTitle}`, font: theme.fontBody, size: theme.twips.heading2SizeHalfPt, bold: true, color: theme.colors.navy })],
			}));
		} else {
			chapterNum += 1;
			prefix = `${chapterNum}`;
			subHeadingLevel = HeadingLevel.HEADING_2;
			currentPortraitChildren.push(new Paragraph({
				heading: HeadingLevel.HEADING_1,
				keepNext: true,
				spacing: { before: 260, after: 140, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
				children: [new TextRun({ text: `${prefix}. ${cleanTitle}`, font: theme.fontBody, size: theme.twips.heading1SizeHalfPt, bold: true, color: theme.colors.navy })],
			}));
		}
		let subCounter = 0;
		for (const block of sec.blocks) {
			if (block.type === "subheading") {
				subCounter += 1;
				const isH3 = subHeadingLevel === HeadingLevel.HEADING_3;
				const cleanSub = stripLeadingHeadingNumber(block.text);
				currentPortraitChildren.push(new Paragraph({
					heading: subHeadingLevel,
					keepNext: true,
					spacing: { before: isH3 ? 160 : 200, after: isH3 ? 80 : 100, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
					children: [new TextRun({ text: `${prefix}.${subCounter}. ${cleanSub}`, font: theme.fontBody, size: isH3 ? theme.twips.heading3SizeHalfPt : theme.twips.heading2SizeHalfPt, bold: true, italics: isH3, color: theme.colors.navy })],
				}));
			} else if (block.type === "paragraph") {
				currentPortraitChildren.push(createBodyParagraph(block.text, theme, {}, targets));
			} else if (block.type === "callout") {
				currentPortraitChildren.push(buildCalloutBox(block.text, theme, targets));
			} else if (block.type === "list") {
				for (const item of block.items) {
					currentPortraitChildren.push(new Paragraph({
						bullet: block.ordered ? undefined : { level: 0 },
						numbering: block.ordered ? { reference: "yok-ordered-list", level: 0 } : undefined,
						alignment: theme.alignment,
						spacing: { before: 40, after: 80, line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO },
						children: parseInlineRuns(item, theme, { font: theme.fontBody, size: theme.twips.bodySizeHalfPt, color: theme.colors.text }, targets),
					}));
				}
			} else if (block.type === "figure") {
				const figInfo = { number: block.number || renderedFigureBookmarks.size + 1, caption: block.caption || sec.title, imagePath: block.imagePath, bookmarkId: block.bookmarkId || `katip_sekil_${block.number || renderedFigureBookmarks.size + 1}` };
				renderedFigureBookmarks.add(figInfo.bookmarkId);
				currentPortraitChildren.push(...buildFigureParagraphs(figInfo, theme, ir, outPath, workspace, preloadedFigures));
			} else if (block.type === "table") {
				const capInfo = tableCaptions[tableIdx] ?? { number: block.number ?? tableIdx + 1, caption: block.caption ?? sec.title, wide: Boolean(block.wide), bookmarkId: block.bookmarkId ?? `katip_tablo_${tableIdx + 1}` };
				tableIdx += 1;
				const captionPara = createBookmarkedCaptionParagraph({
					kind: "Tablo",
					number: capInfo.number,
					caption: capInfo.caption,
					bookmarkId: capInfo.bookmarkId,
					font: theme.fontBody,
					size: Math.max(18, theme.twips.bodySizeHalfPt - 2),
					color: theme.colors.navy,
					captionColor: theme.colors.text,
					alignment: AlignmentType.LEFT,
					keepNext: true,
				});
				if (block.wide) {
					flushPortraitSection();
					pushSection(PageOrientation.LANDSCAPE, theme.twips.landscapeMarginsTwip, [captionPara, buildStyledTable(block.headers, block.rows, theme.twips.landscapeUsableWidthTwip, theme, { compact: true, targets })]);
				} else {
					currentPortraitChildren.push(captionPara, buildStyledTable(block.headers, block.rows, theme.twips.portraitUsableWidthTwip, theme, { compact: false, targets }), new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }));
				}
			}
		}

		// Render any IR figure assigned to this section (e.g., PRISMA flowchart) that wasn't already an explicit figure block
		for (const fig of figureCaptions) {
			if (renderedFigureBookmarks.has(fig.bookmarkId)) continue;
			if (fig.sectionTitle === sec.title) {
				renderedFigureBookmarks.add(fig.bookmarkId);
				const resolvedImg = fig.imagePath || prismaImgFallback;
				currentPortraitChildren.push(...buildFigureParagraphs({ ...fig, imagePath: resolvedImg }, theme, ir, outPath, workspace, preloadedFigures));
			}
		}
	});

	// Render any remaining unassigned IR figures (e.g., PRISMA without matching section title)
	for (const fig of figureCaptions) {
		if (renderedFigureBookmarks.has(fig.bookmarkId)) continue;
		renderedFigureBookmarks.add(fig.bookmarkId);
		const resolvedImg = fig.imagePath || prismaImgFallback;
		currentPortraitChildren.push(...buildFigureParagraphs({ ...fig, imagePath: resolvedImg }, theme, ir, outPath, workspace, preloadedFigures));
	}

	currentPortraitChildren.push(
		createCenteredHeading("KAYNAKÇA", theme, { heading: HeadingLevel.HEADING_1, pageBreakBefore: true }),
		...buildCslBibliographyParagraphs(ir, theme, citationStyle, locale),
		...buildAppendixChildren(verificationInfo, provenanceInfo, theme),
	);
	flushPortraitSection();
	return sections;
}

/**
 * Saf Node.js `docx` ile YAML profil destekli YÖK / Enstitü Tez Yazım Kılavuzu düzeninde DOCX üretir,
 * OOXML `SEQ`/`REF`/yer imi alanları ve CSL kaynakça uygular, `postProcessDocx` ve `validateDocx` çalıştırır.
 */
export async function exportYokTezDocx(options: ExportYokTezDocxOptions): Promise<DocxPluginExportResult> {
	const { ir, outPath } = options;
	if (!ir) throw new Error("exportYokTezDocx: 'ir' parametresi zorunludur.");
	if (!outPath) throw new Error("exportYokTezDocx: 'outPath' parametresi zorunludur.");

	const defaultAppRoot = options.appRoot ?? resolve(import.meta.dirname, "..", "..", "..", "..");
	const requestedProfile = options.profile ?? loadDocxProfile({ appRoot: defaultAppRoot });
	const useKaeuTemplate = requestedProfile.templateMode === "kaeu" && options.explicitProfile === true;
	const activeProfile =
		requestedProfile.templateMode === "kaeu" && !useKaeuTemplate
			? loadDocxProfile({ profile: "yok-varsayilan", appRoot: defaultAppRoot })
			: requestedProfile;
	const activeCitationStyle = normalizeCitationStyle(options.citationStyle ?? ir.citationStyle ?? activeProfile.citationStyle ?? "apa");
	const activeLocale = normalizeCslLocale(options.locale ?? "tr-TR");
	const preflightReport = options.preflight || options.preflightStrict ? runYokTezPreflight(ir, activeProfile) : undefined;
	const attachPreflight = (res: DocxPluginExportResult): DocxPluginExportResult => {
		if (!preflightReport) return res;
		const mergedWarnings = [...new Set([...(res.warnings ?? []), ...preflightReport.errors, ...preflightReport.warnings])];
		return {
			...res,
			preflight: preflightReport,
			...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
		};
	};
	// Block before building, preloading, or writing any DOCX artifact under strict preflight.
	if (options.preflightStrict && preflightReport && !preflightReport.ok) {
		return attachPreflight({
			pluginId: "yok-tez",
			outputPath: resolve(outPath),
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
		});
	}
	if (useKaeuTemplate) {
		return attachPreflight(await exportKaeuDocx({
			...options,
			profile: activeProfile,
			citationStyle: activeCitationStyle,
			locale: activeLocale,
			preflight: false,
			preflightStrict: false,
		}));
	}
	const theme = createYokTheme(activeProfile);
	const isThesis = isThesisDocument(ir, options.thesisMode);

	const bodySections = (ir.sections ?? []).filter((s) => !SKIP_BODY_SECTION_RE.test(foldTurkish(s.title.trim())));
	const { tableCaptions, figureCaptions, targets } = collectCaptionsAndTargets(ir, bodySections);
	const verificationInfo = parseVerificationSummary(ir.verificationRaw, ir.integrityReport);
	const provenanceInfo = parseProvenanceSummary(ir.provenanceRaw, ir.sources, ir.integrityReport);

	const resolvedOut = resolve(outPath);
	const needsPrismaFallback = figureCaptions.some((f) => !f.imagePath);
	const prismaImgFallback = needsPrismaFallback ? findPrismaImageIfPresent(ir, resolvedOut, options.workspace) : "";
	const figPathsToPreload: string[] = [];
	for (const sec of bodySections) {
		for (const blk of sec.blocks) if (blk.type === "figure" && blk.imagePath) figPathsToPreload.push(blk.imagePath);
	}
	for (const f of figureCaptions) {
		const p = f.imagePath || prismaImgFallback;
		if (p) figPathsToPreload.push(p);
	}
	const preloadedFigures = figPathsToPreload.length > 0
		? await preloadFigureAssets(figPathsToPreload, ir, resolvedOut, options.workspace)
		: undefined;

	const sections: ISectionOptions[] = [];
	if (activeProfile.frontMatterOrder.includes("cover")) {
		sections.push(buildCoverSection(ir, verificationInfo, theme, isThesis));
	}
	const frontMatter = buildFrontMatterSection(ir, tableCaptions, figureCaptions, theme);
	if (frontMatter) sections.push(frontMatter);
	sections.push(
		...buildMainBodySections(
			ir, bodySections, tableCaptions, figureCaptions, targets, verificationInfo, provenanceInfo,
			theme, activeCitationStyle, activeLocale, resolvedOut, options.workspace, prismaImgFallback, preloadedFigures,
		),
	);

	const doc = new Document({
		creator: "KATIP — Yapay Zekâ Araştırmacısı",
		title: ir.title || ir.slug,
		description: `${activeProfile.name} formatında literatür taraması raporu`,
		numbering: {
			config: [{
				reference: "yok-ordered-list",
				levels: [{ level: 0, format: NumberFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: convertMillimetersToTwip(12.5), hanging: convertMillimetersToTwip(6) } } } }],
			}],
		},
		styles: {
			default: {
				document: {
					run: { font: theme.fontBody, size: theme.twips.bodySizeHalfPt, color: theme.colors.text, language: { value: activeLocale } },
					paragraph: { spacing: { line: theme.twips.lineTwip, lineRule: LineRuleType.AUTO, after: activeProfile.paragraph.spacingAfterTwip } },
				},
			},
			paragraphStyles: [{ id: "TOCHeading", name: "TOC Heading", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: theme.fontBody, size: theme.twips.heading1SizeHalfPt, bold: true, color: theme.colors.navy }, paragraph: { alignment: AlignmentType.CENTER, spacing: { before: 240, after: 200 } } }],
		},
		sections,
	});

	mkdirSync(dirname(resolvedOut), { recursive: true });
	const packed = await Packer.toBuffer(doc);
	const { buffer: finalBuffer } = await postProcessDocxBuffer(packed, { updateFields: true, lang: activeLocale });
	writeFileSync(resolvedOut, finalBuffer);
	const validation = await validateDocxBuffer(finalBuffer);

	return attachPreflight({
		pluginId: "yok-tez",
		outputPath: resolvedOut,
		engine: "docx-js",
		profileId: activeProfile.id,
		citationStyle: activeCitationStyle,
		validation,
		...(validation.errors.length > 0 ? { warnings: validation.errors } : {}),
	});
}
