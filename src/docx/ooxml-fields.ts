import {
	AlignmentType, Bookmark, LineRuleType, Paragraph, type ParagraphChild,
	TextRun, XmlAttributeComponent, XmlComponent,
} from "docx";

export interface OoxmlFieldRunStyle {
	font?: string;
	size?: number;
	color?: string;
	bold?: boolean;
	italics?: boolean;
	underline?: Record<string, unknown>;
}

export interface BookmarkedCaptionOptions {
	kind: "Tablo" | "Şekil";
	number: number;
	caption: string;
	bookmarkId: string;
	font?: string;
	size?: number;
	color?: string;
	captionColor?: string;
	alignment?: (typeof AlignmentType)[keyof typeof AlignmentType];
	keepNext?: boolean;
	spacingBefore?: number;
	spacingAfter?: number;
	line?: number;
	separator?: string;
}

export interface CrossReferenceTarget {
	number: number;
	bookmarkId: string;
	key?: string;
}

export interface CrossReferenceTargets {
	tables?: ReadonlyArray<CrossReferenceTarget>;
	figures?: ReadonlyArray<CrossReferenceTarget>;
}

export type CrossReferenceToken =
	| { type: "text"; text: string }
	| { type: "ref"; kind: "Tablo" | "Şekil"; number: number; key?: string; bookmarkId: string; text: string };

class FieldCharAttributes extends XmlAttributeComponent<{ fldCharType: "begin" | "separate" | "end" }> {
	protected readonly xmlKeys = { fldCharType: "w:fldCharType" };
}

class FieldCharComponent extends XmlComponent {
	constructor(type: "begin" | "separate" | "end") {
		super("w:fldChar");
		this.root.push(new FieldCharAttributes({ fldCharType: type }));
	}
}

class InstrTextAttributes extends XmlAttributeComponent<{ space: "preserve" }> {
	protected readonly xmlKeys = { space: "xml:space" };
}

class InstrTextComponent extends XmlComponent {
	constructor(instruction: string) {
		super("w:instrText");
		this.root.push(new InstrTextAttributes({ space: "preserve" }));
		this.root.push(instruction);
	}
}

/** WordprocessingML yer imi kurallarına uygun güvenli yer imi adı üretir (ASCII, max 40 karakter). */
export function sanitizeBookmarkId(raw: string): string {
	const cleaned = raw.trim().replace(/[^A-Za-z0-9_]/gu, "_").replace(/^[^A-Za-z_]/u, "b_$&");
	return (cleaned || "katip_ref").slice(0, 40);
}

function hasAnyStyleKey(style: OoxmlFieldRunStyle): boolean {
	return (
		style.font !== undefined ||
		style.size !== undefined ||
		style.color !== undefined ||
		style.bold !== undefined ||
		style.italics !== undefined ||
		style.underline !== undefined
	);
}

function buildComplexFieldRuns(
	instruction: string,
	fallbackText: string,
	style: OoxmlFieldRunStyle = {},
): TextRun[] {
	const styled = hasAnyStyleKey(style);
	return [
		new TextRun(styled ? { ...style, children: [new FieldCharComponent("begin")] } : { children: [new FieldCharComponent("begin")] }),
		new TextRun({ children: [new InstrTextComponent(` ${instruction.trim()} `)] }),
		new TextRun({ children: [new FieldCharComponent("separate")] }),
		new TextRun(styled ? { text: fallbackText, ...style } : { text: fallbackText }),
		new TextRun({ children: [new FieldCharComponent("end")] }),
	];
}

/** Word/LibreOffice uyumlu gerçek OOXML `SEQ <seqName> \* ARABIC` karmaşık alan dizisi üretir. */
export function createSeqFieldRuns(
	seqName: string,
	fallbackNumber: number | string,
	style: OoxmlFieldRunStyle = {},
): TextRun[] {
	const safeSeq = seqName.trim() || "Tablo";
	return buildComplexFieldRuns(`SEQ ${safeSeq} \\* ARABIC`, String(fallbackNumber), style);
}

/** Word/LibreOffice uyumlu gerçek OOXML `REF <bookmarkName> \h` çapraz referans alan dizisi üretir. */
export function createRefFieldRuns(
	bookmarkName: string,
	fallbackText: string,
	style: OoxmlFieldRunStyle = {},
): TextRun[] {
	return buildComplexFieldRuns(`REF ${sanitizeBookmarkId(bookmarkName)} \\h`, fallbackText, style);
}

/**
 * `w:bookmarkStart` / `w:bookmarkEnd` ile sarılmış `SEQ` alanlı tablo veya şekil başlığı paragrafı oluşturur.
 * Yer imi yalnızca etiket ve numarayı (`Tablo 1` / `Şekil 1`) sarar; böylece `REF` alanları tam kısa etiketi gösterir.
 */
export function createBookmarkedCaptionParagraph(options: BookmarkedCaptionOptions): Paragraph {
	const {
		kind,
		number,
		caption,
		bookmarkId,
		font = "Times New Roman",
		size = 22,
		color = "1B365D",
		captionColor = "111827",
		alignment = kind === "Şekil" ? AlignmentType.CENTER : AlignmentType.LEFT,
		keepNext = kind === "Tablo",
		spacingBefore = kind === "Tablo" ? 180 : 100,
		spacingAfter = kind === "Tablo" ? 80 : 180,
		line = 276,
		separator = ". ",
	} = options;

	const labelStyle: OoxmlFieldRunStyle = { font, size, color, bold: true };
	const bookmark = new Bookmark({
		id: sanitizeBookmarkId(bookmarkId),
		children: [
			new TextRun({ text: `${kind} `, ...labelStyle }),
			...createSeqFieldRuns(kind, number, labelStyle),
		],
	});

	const cleanCaption = caption.trim();
	const children: ParagraphChild[] = [bookmark];
	if (cleanCaption.length > 0) {
		children.push(new TextRun({ text: `${separator}${cleanCaption}`, font, size, color: captionColor, bold: false }));
	}

	return new Paragraph({
		alignment,
		keepNext,
		spacing: { before: spacingBefore, after: spacingAfter, line, lineRule: LineRuleType.AUTO },
		children,
	});
}

const CROSS_REF_RE = /(?<![\p{L}\p{N}_])(Tablo|(?:Ş|S\u0327)ek(?:i\u0307|[iİıI])l)\s+(\d+(?:\.\d+)?)(?!\d|\.\d)/giu;
const HAS_CROSS_REF_CANDIDATE_RE = /(?:tablo|(?:ş|s\u0327)ek(?:i\u0307|[iİıI])l)\s+\d/iu;
const SKIP_SPAN_RE = /`[^`]+`|\]\([^)]*\)/gu;

interface ResolvedTarget {
	number: number;
	bookmarkId: string;
}

interface CachedTargetMaps {
	tablesRef: CrossReferenceTargets["tables"];
	figuresRef: CrossReferenceTargets["figures"];
	tableNums: number[];
	tableKeys: Array<string | undefined>;
	tableIds: string[];
	figNums: number[];
	figKeys: Array<string | undefined>;
	figIds: string[];
	tableMap: Map<string, ResolvedTarget>;
	figureMap: Map<string, ResolvedTarget>;
}

const targetMapsCache = new WeakMap<CrossReferenceTargets, CachedTargetMaps>();

function targetsUnchanged(
	list: CrossReferenceTargets["tables"],
	nums: number[],
	keys: Array<string | undefined>,
	ids: string[],
): boolean {
	const len = list?.length ?? 0;
	if (len !== nums.length) return false;
	for (let i = 0; i < len; i += 1) {
		const item = list![i];
		if (!Object.is(item.number, nums[i]) || item.key !== keys[i] || item.bookmarkId !== ids[i]) return false;
	}
	return true;
}

function buildTargetMap(
	list: CrossReferenceTargets["tables"],
): { nums: number[]; keys: Array<string | undefined>; ids: string[]; map: Map<string, ResolvedTarget> } {
	const nums: number[] = [];
	const keys: Array<string | undefined> = [];
	const ids: string[] = [];
	const map = new Map<string, ResolvedTarget>();
	if (list) {
		for (const item of list) {
			nums.push(item.number);
			keys.push(item.key);
			ids.push(item.bookmarkId);
			if (!item.bookmarkId) continue;
			const resolved: ResolvedTarget = { number: item.number, bookmarkId: item.bookmarkId };
			if (Number.isFinite(item.number)) map.set(String(item.number), resolved);
			const explicitKey = item.key?.trim();
			if (explicitKey) map.set(explicitKey, resolved);
		}
	}
	return { nums, keys, ids, map };
}

function getTargetMaps(targets: CrossReferenceTargets): {
	tableMap: Map<string, ResolvedTarget>;
	figureMap: Map<string, ResolvedTarget>;
} {
	const tables = targets.tables;
	const figures = targets.figures;
	const cached = targetMapsCache.get(targets);
	if (
		cached &&
		cached.tablesRef === tables &&
		cached.figuresRef === figures &&
		targetsUnchanged(tables, cached.tableNums, cached.tableKeys, cached.tableIds) &&
		targetsUnchanged(figures, cached.figNums, cached.figKeys, cached.figIds)
	) {
		return cached;
	}
	const builtTables = buildTargetMap(tables);
	const builtFigures = buildTargetMap(figures);
	const entry: CachedTargetMaps = {
		tablesRef: tables,
		figuresRef: figures,
		tableNums: builtTables.nums,
		tableKeys: builtTables.keys,
		tableIds: builtTables.ids,
		figNums: builtFigures.nums,
		figKeys: builtFigures.keys,
		figIds: builtFigures.ids,
		tableMap: builtTables.map,
		figureMap: builtFigures.map,
	};
	targetMapsCache.set(targets, entry);
	return entry;
}

function pushTextToken(tokens: CrossReferenceToken[], chunk: string): void {
	if (!chunk) return;
	const prev = tokens[tokens.length - 1];
	if (prev && prev.type === "text") prev.text += chunk;
	else tokens.push({ type: "text", text: chunk });
}

function scanPlainSegmentForRefs(
	segment: string,
	tableMap: Map<string, ResolvedTarget>,
	figureMap: Map<string, ResolvedTarget>,
	tokens: CrossReferenceToken[],
): void {
	CROSS_REF_RE.lastIndex = 0;
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = CROSS_REF_RE.exec(segment)) !== null) {
		const c0 = match[1].charCodeAt(0);
		const isTable = c0 === 84 || c0 === 116; // 'T' | 't'
		const rawKey = match[2];
		const hit = isTable ? tableMap.get(rawKey) : figureMap.get(rawKey);
		if (!hit) continue;
		if (match.index > lastIndex) pushTextToken(tokens, segment.slice(lastIndex, match.index));
		tokens.push({
			type: "ref",
			kind: isTable ? "Tablo" : "Şekil",
			number: hit.number,
			...(rawKey.includes(".") ? { key: rawKey } : {}),
			bookmarkId: hit.bookmarkId,
			text: match[0],
		});
		lastIndex = CROSS_REF_RE.lastIndex;
	}
	if (lastIndex < segment.length) pushTextToken(tokens, segment.slice(lastIndex));
}

/**
 * Metindeki `Tablo N` ve `Şekil N` çapraz referanslarını, hedef `bookmarkId` mevcutsa
 * `REF <bookmarkId> \h` alanına dönüştürülecek parçalara ayırır; tanımlı olmayan numaralara dokunmaz.
 */
export function tokenizeCrossReferences(text: string, targets: CrossReferenceTargets): CrossReferenceToken[] {
	if (!text) return [];
	const { tableMap, figureMap } = getTargetMaps(targets);
	if (tableMap.size === 0 && figureMap.size === 0) return [{ type: "text", text }];
	if (!HAS_CROSS_REF_CANDIDATE_RE.test(text)) return [{ type: "text", text }];

	const tokens: CrossReferenceToken[] = [];
	if (!text.includes("`") && !text.includes("](")) {
		scanPlainSegmentForRefs(text, tableMap, figureMap, tokens);
		return tokens;
	}
	SKIP_SPAN_RE.lastIndex = 0;
	let cursor = 0;
	let skipMatch: RegExpExecArray | null;
	while ((skipMatch = SKIP_SPAN_RE.exec(text)) !== null) {
		if (skipMatch.index > cursor) scanPlainSegmentForRefs(text.slice(cursor, skipMatch.index), tableMap, figureMap, tokens);
		pushTextToken(tokens, skipMatch[0]);
		cursor = SKIP_SPAN_RE.lastIndex;
	}
	if (cursor < text.length) scanPlainSegmentForRefs(text.slice(cursor), tableMap, figureMap, tokens);
	return tokens;
}

/** `tokenizeCrossReferences` çıktısını doğrudan `docx` `TextRun[]` dizisine dönüştürür. */
export function buildCrossReferenceRuns(
	text: string,
	targets: CrossReferenceTargets,
	style: OoxmlFieldRunStyle = {},
): TextRun[] {
	if (!text) return [];
	if (!HAS_CROSS_REF_CANDIDATE_RE.test(text)) {
		return [new TextRun(hasAnyStyleKey(style) ? { text, ...style } : { text })];
	}
	const tokens = tokenizeCrossReferences(text, targets);
	const runs: TextRun[] = [];
	const styled = hasAnyStyleKey(style);
	for (const token of tokens) {
		if (token.type === "ref") {
			runs.push(...createRefFieldRuns(token.bookmarkId, token.text, style));
		} else {
			runs.push(new TextRun(styled ? { text: token.text, ...style } : { text: token.text }));
		}
	}
	return runs;
}
