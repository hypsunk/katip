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

export interface CrossReferenceTargets {
	tables?: ReadonlyArray<{ number: number; bookmarkId: string }>;
	figures?: ReadonlyArray<{ number: number; bookmarkId: string }>;
}

export type CrossReferenceToken =
	| { type: "text"; text: string }
	| { type: "ref"; kind: "Tablo" | "Şekil"; number: number; bookmarkId: string; text: string };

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

function buildComplexFieldRuns(
	instruction: string,
	fallbackText: string,
	style: OoxmlFieldRunStyle = {},
): TextRun[] {
	return [
		new TextRun({ ...style, children: [new FieldCharComponent("begin")] }),
		new TextRun({ ...style, children: [new InstrTextComponent(` ${instruction.trim()} `)] }),
		new TextRun({ ...style, children: [new FieldCharComponent("separate")] }),
		new TextRun({ text: fallbackText, ...style }),
		new TextRun({ ...style, children: [new FieldCharComponent("end")] }),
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

const CROSS_REF_RE = /(?<![\p{L}\p{N}_])(Tablo|Şekil)\s+(\d+)(?!\d)/giu;
const SKIP_SPAN_RE = /`[^`]+`|\]\([^)]*\)/gu;

function pushTextToken(tokens: CrossReferenceToken[], chunk: string): void {
	if (!chunk) return;
	const prev = tokens[tokens.length - 1];
	if (prev && prev.type === "text") prev.text += chunk;
	else tokens.push({ type: "text", text: chunk });
}

function scanPlainSegmentForRefs(
	segment: string,
	tableMap: Map<number, string>,
	figureMap: Map<number, string>,
	tokens: CrossReferenceToken[],
): void {
	CROSS_REF_RE.lastIndex = 0;
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = CROSS_REF_RE.exec(segment)) !== null) {
		const isTable = match[1].toLocaleLowerCase("tr-TR") === "tablo";
		const num = Number.parseInt(match[2], 10);
		const bookmarkId = isTable ? tableMap.get(num) : figureMap.get(num);
		if (!bookmarkId) continue;
		if (match.index > lastIndex) pushTextToken(tokens, segment.slice(lastIndex, match.index));
		tokens.push({ type: "ref", kind: isTable ? "Tablo" : "Şekil", number: num, bookmarkId, text: match[0] });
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
	const tableMap = new Map<number, string>();
	for (const t of targets.tables ?? []) if (Number.isFinite(t.number) && t.bookmarkId) tableMap.set(t.number, t.bookmarkId);
	const figureMap = new Map<number, string>();
	for (const f of targets.figures ?? []) if (Number.isFinite(f.number) && f.bookmarkId) figureMap.set(f.number, f.bookmarkId);
	if (tableMap.size === 0 && figureMap.size === 0) return [{ type: "text", text }];

	const tokens: CrossReferenceToken[] = [];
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
	return tokenizeCrossReferences(text, targets).flatMap((token) =>
		token.type === "ref"
			? createRefFieldRuns(token.bookmarkId, token.text, style)
			: [new TextRun({ text: token.text, ...style })],
	);
}
