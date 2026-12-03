import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

import { foldTurkish, normalizeArxivId, normalizeDoi, normalizePmid } from "../../scripts/lib/research/identity.mjs";
import { readReferenceLibrary, resolveCitekeysInMarkdown } from "../../scripts/lib/research/reference-library.mjs";
import { assignFigureAndTableNumbers, consumeFigureBlock, consumePrecedingTableCaption, isFigureOrCaptionStart } from "./figures.js";
import {
	applyQuickScanMetadata, isQuickScanReport, parseQuickScanSources,
	synthesizeQuickScanVerification,
} from "./quick-scan-adapter.js";
import { resolveWorkspaceDocxArtifacts } from "./report-paths.js";

import type {
	DocxBlock,
	DocxCslAuthor,
	DocxCslEntry,
	DocxIr,
	DocxMetadata,
	DocxPrismaCounts,
	DocxSection,
	DocxThesisMeta,
	DocxSource,
} from "./types.js";

export interface ParseKatipWorkspaceOptions {
	workspace: string;
	slug?: string;
	reportPath?: string;
	preferThesis?: boolean;
}

interface RawInventoryRecord {
	recordId?: unknown;
	citekey?: unknown;
	title?: unknown;
	authors?: unknown;
	year?: unknown;
	venue?: unknown;
	doi?: unknown;
	doiUrl?: unknown;
	arxivId?: unknown;
	pmid?: unknown;
	url?: unknown;
	integrity?: unknown;
	sources?: unknown;
	type?: unknown;
	genre?: unknown;
	publisher?: unknown;
	publisherPlace?: unknown;
	"publisher-place"?: unknown;
	edition?: unknown;
	volume?: unknown;
	issue?: unknown;
	pages?: unknown;
	page?: unknown;
}

interface RawInventoryFile {
	records?: unknown;
}

const REJECTED_BINARY_EXTENSIONS = new Set([
	".docx", ".zip", ".pdf", ".doc", ".png", ".jpg", ".jpeg", ".xlsx", ".pptx", ".bin", ".exe", ".tar", ".gz",
]);

const METADATA_KEY_MAP = new Map<string, keyof DocxMetadata>([
	["profil", "profil"], ["iş akışı", "isAkisi"], ["is akisi", "isAkisi"], ["konu", "konu"],
	["etik kurul onayı", "etikBeyani"], ["etik kurul onayi", "etikBeyani"], ["etik beyanı", "etikBeyani"], ["etik beyani", "etikBeyani"], ["etik onay", "etikBeyani"],
	["çıkar çatışması", "cikarCatismasi"], ["cikar catismasi", "cikarCatismasi"], ["çıkar çatışması beyanı", "cikarCatismasi"],
	["yazar katkı oranı", "yazarKatkisi"], ["yazar katki orani", "yazarKatkisi"], ["yazar katkısı", "yazarKatkisi"], ["yazar katkisi", "yazarKatkisi"], ["yazar katkıları", "yazarKatkisi"],
	["kurum", "kurum"], ["üniversite", "kurum"], ["universite", "kurum"], ["enstitü", "kurum"],
	["yazar", "yazar"], ["yazarlar", "yazar"], ["danışman", "danisman"], ["danisman", "danisman"],
	["orcid", "orcid"], ["orcıd", "orcid"], ["orcid kimliği", "orcid"], ["orcıd kimliği", "orcid"],
	["telif formu", "telifFormu"], ["telif hakkı", "telifFormu"], ["telif hakki", "telifFormu"], ["telif devir formu", "telifFormu"],
	["e-posta", "eposta"], ["eposta", "eposta"], ["email", "eposta"], ["emaıl", "eposta"],
]);

function splitKeyValue(raw: string): [string, string] | null {
	const s = raw.trim();
	const boldInner = /^\*\*([^:*]+?):\*\*\s*(.+)$/u.exec(s);
	if (boldInner) return [boldInner[1].trim(), boldInner[2].trim()];
	const boldOuter = /^\*\*([^:*]+?)\*\*:\s*(.+)$/u.exec(s);
	if (boldOuter) return [boldOuter[1].trim(), boldOuter[2].trim()];
	const plain = /^([^:]+?):\s*(.+)$/u.exec(s);
	return plain ? [plain[1].trim(), plain[2].trim()] : null;
}

function applyMetadataEntry(metadata: DocxMetadata, rawKey: string, val: string): void {
	const norm = rawKey.trim().toLocaleLowerCase("tr-TR");
	const mapped = METADATA_KEY_MAP.get(norm);
	if (mapped) metadata[mapped] = val;
	else metadata[norm] = val;
}

const RESEARCH_AUDIT_TABLES = new Map<string, readonly string[]>([
	["kapsam tablosu", ["kaynak", "durum", "kayit"]],
	["kimlik ve erisim gunlugu", ["asama", "kaynak", "sorgu / doi", "durum", "donen", "kullanilan", "gerekce"]],
]);

function omitResearchAuditTables(sections: DocxSection[]): DocxSection[] {
	return sections.flatMap((section) => {
		const headers = RESEARCH_AUDIT_TABLES.get(foldTurkish(section.title.trim()));
		if (!headers) return [section];
		const blocks = section.blocks.filter((block) => block.type !== "table"
			|| block.headers.length !== headers.length
			|| !block.headers.every((header, index) => foldTurkish(header.trim()) === headers[index]));
		if (blocks.length === section.blocks.length) return [section];
		return blocks.length ? [{ ...section, blocks }] : [];
	});
}

/**
 * Markdown rapor dosyasını ikili dosya uzantıları, ZIP/PDF sihirli baytları,
 * NUL baytları ve boş içerik açısından doğrulayarak UTF-8 metin olarak okur.
 */
export function readValidatedMarkdown(filePath: string): string {
	const ext = extname(filePath).toLowerCase();
	if (REJECTED_BINARY_EXTENSIONS.has(ext)) {
		throw new Error(
			`Desteklenmeyen ikili dosya uzantısı (${ext}): DOCX üretimi için Markdown (.md) dosyası beklenir: ${filePath}`,
		);
	}
	if (!existsSync(filePath)) {
		throw new Error(`KATIP final markdown bulunamadı: ${filePath}`);
	}
	const buf = readFileSync(filePath);
	if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
		throw new Error(
			`Geçersiz giriş dosyası: "${filePath}" ZIP/DOCX ikili verisi içeriyor; Markdown (.md) metin dosyası beklenir.`,
		);
	}
	if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
		throw new Error(
			`Geçersiz giriş dosyası: "${filePath}" PDF ikili verisi içeriyor; Markdown (.md) metin dosyası beklenir.`,
		);
	}
	if (buf.subarray(0, 4096).includes(0x00)) {
		throw new Error(
			`Geçersiz giriş dosyası: "${filePath}" ikili veri (NUL baytı) içeriyor; UTF-8 Markdown (.md) metin dosyası beklenir.`,
		);
	}
	const text = buf.toString("utf8").replace(/^\uFEFF/u, "");
	if (text.trim().length === 0) {
		throw new Error(
			`Geçersiz giriş dosyası: "${filePath}" boş veya yalnızca boşluk içeriyor; geçerli bir Markdown (.md) raporu beklenir.`,
		);
	}
	return text;
}

function readOptionalText(filePath: string): string | null {
	return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
}

function readOptionalJson(filePath: string): RawInventoryFile | null {
	if (!existsSync(filePath)) return null;
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as RawInventoryFile;
		}
		return null;
	} catch {
		return null;
	}
}

function splitTableRow(line: string): string[] | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith("|")) return null;
	const inner = trimmed.replace(/^\|/u, "").replace(/\|$/u, "");
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < inner.length; i += 1) {
		const ch = inner[i];
		if (ch === "\\" && inner[i + 1] === "|") {
			current += "|";
			i += 1;
			continue;
		}
		if (ch === "|") {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

function isTableSeparator(line: string): boolean {
	const cells = splitTableRow(line);
	if (!cells || cells.length === 0) return false;
	return cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function parseBlocks(lines: string[], options: { preserveSingleLineParagraphs?: boolean } = {}): DocxBlock[] {
	const blocks: DocxBlock[] = [];
	const preserveLineItems = options.preserveSingleLineParagraphs === true;
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];
		const trimmed = line.trim();
		if (trimmed.length === 0) {
			i += 1;
			continue;
		}

		// Subheading inside section (# .. ######)
		const subMatch = /^(#{1,6})\s+(.+?)\s*$/u.exec(trimmed);
		if (subMatch) {
			blocks.push({ type: "subheading", level: subMatch[1].length, text: subMatch[2].trim() });
			i += 1;
			continue;
		}

		// Markdown table
		if (trimmed.startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
			const caption = consumePrecedingTableCaption(blocks);
			const headers = splitTableRow(lines[i]) ?? [];
			i += 2; // skip header and separator
			const rows: string[][] = [];
			while (i < lines.length && lines[i].trim().startsWith("|")) {
				const row = splitTableRow(lines[i]);
				if (row) rows.push(row);
				i += 1;
			}
			blocks.push({ type: "table", headers, rows, wide: headers.length >= 5, ...(caption ? { caption } : {}) });
			continue;
		}

		// Markdown figure (![alt](path)) with optional preceding/trailing "Şekil N:" caption
		const nextFigureIdx = consumeFigureBlock(lines, i, blocks);
		if (nextFigureIdx !== null) { i = nextFigureIdx; continue; }

		// Blockquote callout
		if (trimmed.startsWith(">")) {
			const quoteLines: string[] = [];
			while (i < lines.length && lines[i].trim().startsWith(">")) {
				quoteLines.push(lines[i].trim().replace(/^>\s?/u, ""));
				i += 1;
			}
			blocks.push({
				type: "callout",
				kind: "note",
				text: quoteLines.join(" ").trim(),
			});
			continue;
		}

		// Unordered or ordered list
		if (/^[-*+]\s+/u.test(trimmed) || /^\d+\.\s+/u.test(trimmed)) {
			const ordered = /^\d+\.\s+/u.test(trimmed);
			const itemRe = ordered ? /^\d+\.\s+(.+)$/u : /^[-*+]\s+(.+)$/u;
			const items: string[] = [];
			while (i < lines.length) {
				const cur = lines[i].trim();
				const m = itemRe.exec(cur);
				if (!m) break;
				items.push(m[1].trim());
				i += 1;
			}
			if (items.length > 0) {
				blocks.push({ type: "list", ordered, items });
			} else {
				blocks.push({ type: "paragraph", text: trimmed });
				i += 1;
			}
			continue;
		}

		// Italic standalone engine note (e.g. _Tablo artefaktları: ..._ or _Kanıt paketi yok..._)
		if (/^_[^_].*[^_]_$/u.test(trimmed) && !trimmed.includes("](")) {
			blocks.push({
				type: "callout",
				kind: "info",
				text: trimmed.slice(1, -1).trim(),
			});
			i += 1;
			continue;
		}

		// Paragraph (collect consecutive non-empty, non-block lines; bibliography keeps 1 line per entry unless indented)
		const paraLines: string[] = [];
		while (i < lines.length) {
			const rawLine = lines[i];
			const cur = rawLine.trim();
			if (
				cur.length === 0 ||
				cur.startsWith("#") ||
				cur.startsWith("|") ||
				cur.startsWith(">") ||
				/^[-*+]\s+/u.test(cur) ||
				/^\d+\.\s+/u.test(cur) ||
				isFigureOrCaptionStart(cur)
			) {
				break;
			}
			if (preserveLineItems && paraLines.length > 0 && !/^\s{2,}\S/u.test(rawLine)) {
				break;
			}
			paraLines.push(cur);
			i += 1;
		}
		if (paraLines.length > 0) {
			blocks.push({ type: "paragraph", text: paraLines.join(" ") });
		} else {
			blocks.push({ type: "paragraph", text: trimmed });
			i += 1;
		}
	}

	return blocks;
}

function parseMarkdownStructure(markdown: string): {
	title: string;
	metadata: DocxMetadata;
	sections: DocxSection[];
} {
	const lines = markdown.split(/\r?\n/u);
	let title = "";
	const metadata: DocxMetadata = {};
	const sections: DocxSection[] = [];
	let currentSection: { level: number; title: string; rawLines: string[] } | null = null;
	let inHeaderMeta = false;
	let inFence = false;

	const flushSection = () => {
		if (!currentSection) return;
		const isBib = BIBLIOGRAPHY_TITLE_RE.test(currentSection.title.trim());
		sections.push({
			level: currentSection.level,
			title: currentSection.title,
			blocks: parseBlocks(currentSection.rawLines, { preserveSingleLineParagraphs: isBib }),
		});
		currentSection = null;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (/^\s*(?:```|~~~)/u.test(line)) {
			inFence = !inFence;
			if (currentSection) currentSection.rawLines.push(line);
			continue;
		}
		if (!inFence) {
			const h1 = /^#\s+(.+?)\s*$/u.exec(line);
			if (h1) {
				if (!title && !currentSection && sections.length === 0) {
					title = h1[1].trim();
					inHeaderMeta = true;
					continue;
				}
				inHeaderMeta = false;
				flushSection();
				currentSection = { level: 1, title: h1[1].trim(), rawLines: [] };
				continue;
			}
			const h2 = /^##\s+(.+?)\s*$/u.exec(line);
			if (h2) {
				inHeaderMeta = false;
				flushSection();
				currentSection = { level: 2, title: h2[1].trim(), rawLines: [] };
				continue;
			}
		}
		if (inHeaderMeta && !currentSection) {
			const trimmed = line.trim();
			const candidate = /^[-*]\s+/u.test(trimmed)
				? trimmed.replace(/^[-*]\s+/u, "")
				: /^\*\*[^:*]+?:?\*\*/u.test(trimmed)
					? trimmed
					: null;
			if (candidate) {
				const kv = splitKeyValue(candidate);
				if (kv) applyMetadataEntry(metadata, kv[0], kv[1]);
			}
			continue;
		}
		if (currentSection) currentSection.rawLines.push(line);
	}

	flushSection();
	return { title, metadata, sections };
}

function extractDeclarationMetadata(sections: DocxSection[], metadata: DocxMetadata): void {
	for (const sec of sections) {
		const norm = sec.title.trim().toLocaleLowerCase("tr-TR");
		const directKey = METADATA_KEY_MAP.get(norm);
		if (directKey === "etikBeyani" || directKey === "cikarCatismasi" || directKey === "yazarKatkisi" || directKey === "telifFormu") {
			if (!metadata[directKey]) {
				const txt = sec.blocks
					.filter((b): b is Extract<DocxBlock, { type: "paragraph" }> => b.type === "paragraph")
					.map((b) => b.text)
					.join(" ")
					.trim();
				if (txt) metadata[directKey] = txt;
			}
			continue;
		}
		if (norm === "beyanlar" || norm === "etik ve beyanlar") {
			let activeKey: keyof DocxMetadata | null = null;
			for (const block of sec.blocks) {
				if (block.type === "subheading") {
					activeKey = METADATA_KEY_MAP.get(block.text.trim().toLocaleLowerCase("tr-TR")) ?? null;
					continue;
				}
				const entries = block.type === "list" ? block.items : block.type === "paragraph" ? [block.text] : [];
				for (const entry of entries) {
					const kv = splitKeyValue(entry);
					const mapped = kv ? METADATA_KEY_MAP.get(kv[0].toLocaleLowerCase("tr-TR")) : activeKey;
					const val = kv ? kv[1] : entry.trim();
					if (mapped && val && !metadata[mapped]) metadata[mapped] = val;
				}
			}
		}
	}
}

function extractAbstractAndKeywords(
	sections: DocxSection[],
	headingPattern: RegExp,
	keywordPrefixRe: RegExp,
): { abstract: string | null; keywords: string[] } {
	const sec = sections.find((s) => headingPattern.test(s.title));
	if (!sec) return { abstract: null, keywords: [] };
	const paras: string[] = [];
	let keywords: string[] = [];
	for (const block of sec.blocks) {
		if (block.type === "paragraph") {
			const kwMatch = keywordPrefixRe.exec(block.text);
			if (kwMatch) {
				keywords = kwMatch[1]
					.split(/[,;]/u)
					.map((k) => k.trim())
					.filter(Boolean);
			} else {
				paras.push(block.text);
			}
		}
	}
	return {
		abstract: paras.length > 0 ? paras.join("\n\n") : null,
		keywords,
	};
}

const PRISMA_LABEL_MAP = new Map<string, keyof DocxPrismaCounts>([
	["tanımlanan kayıt", "identified"],
	["tekrar (duplicate)", "duplicates"],
	["tarama (screened)", "screened"],
	["başlık/özet dışlanan", "excluded_title_abstract"],
	["tam metni aranan rapor", "reports_sought"],
	["elde edilemeyen (e9)", "not_retrieved"],
	["tam metin değerlendirilen", "assessed_fulltext"],
	["tam metin dışlanan", "excluded_fulltext"],
	["dahil edilen rapor", "included_reports"],
	["dahil edilen çalışma", "included_studies"],
	["bekleyen / çözülmemiş", "awaiting"],
	["bekleyen erişim", "pending_retrieval"],
]);

function extractPrisma(sections: DocxSection[]): DocxPrismaCounts | null {
	const prismaSec = sections.find(
		(s) => /\bprisma\b/iu.test(s.title) && s.blocks.some((b) => b.type === "table"),
	);
	if (!prismaSec) return null;
	const table = prismaSec.blocks.find((b) => b.type === "table");
	if (!table || table.type !== "table") return null;
	const counts: DocxPrismaCounts = {};
	for (const row of table.rows) {
		const key = PRISMA_LABEL_MAP.get((row[0] ?? "").toLocaleLowerCase("tr-TR").trim());
		if (!key) continue;
		const num = Number(row[1]);
		counts[key] = Number.isFinite(num) ? num : row[1];
	}
	return Object.keys(counts).length > 0 ? counts : null;
}

const BIBLIOGRAPHY_TITLE_RE = /^(?:kaynak(?:ça|ca|lar)|references)$/iu;
const EMPTY_BIB_PLACEHOLDER_RE = /^(?:kayıtlı kaynak yok|kaynak bulunmamaktadır|no references)\.?$/iu;
const SPECIAL_BIB_SEGMENT_RE = /^(?:https?:\/\/|doi:|arxiv:|pmid:|\d{4}$|bütünlük:|\(yerel kaynak:)/iu;

const normUrl = (raw: string): string => raw.trim().replace(/\/+$/u, "").toLowerCase();
const normTitleKey = (raw: string): string =>
	foldTurkish(raw).replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim();
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Belgede açık bir `## Kaynakça` / `## Kaynaklar` / `## References` bölümü olup olmadığını döndürür. */
export function hasBibliographySection(sections: DocxSection[]): boolean {
	return sections.some((s) => BIBLIOGRAPHY_TITLE_RE.test(s.title.trim()));
}

function extractBibliographyItems(bibSec: DocxSection): string[] {
	const listItems = bibSec.blocks
		.filter((b): b is Extract<DocxBlock, { type: "list" }> => b.type === "list")
		.flatMap((b) => b.items)
		.map((item) => item.trim())
		.filter((item) => item.length > 0 && !EMPTY_BIB_PLACEHOLDER_RE.test(item));
	if (listItems.length > 0) return listItems;

	const paraItems: string[] = [];
	for (const block of bibSec.blocks) {
		if (block.type !== "paragraph") continue;
		const text = block.text.trim();
		if (!text || EMPTY_BIB_PLACEHOLDER_RE.test(text)) continue;
		if (/^\[\d+\]\s+/u.test(text)) paraItems.push(...text.split(/\s+(?=\[\d+\]\s+)/u).map((s) => s.trim()).filter(Boolean));
		else paraItems.push(text);
	}
	return paraItems;
}

function parseBibItemWithHint(rawItem: string, idx: number): { source: DocxSource; explicitRecordId: string | null } {
	const item = rawItem.trim().replace(/^(?:\[\d+\]|\d+\.)\s+/u, "");
	const explicitRecordId =
		/(?:^|\s)\[(R\d+|s-[a-z0-9-]+)\]/iu.exec(item)?.[1] ??
		/^(R\d+|s-[a-z0-9-]+)\s*[:—-]\s*/iu.exec(item)?.[1] ?? null;
	const segments = /^—\s*/u.test(item)
		? ["", ...item.replace(/^—\s*/u, "").split(" — ").map((s) => s.trim())]
		: item.split(" — ").map((s) => s.trim());
	const single = segments.length === 1;
	const firstSeg = (segments[0] ?? "").trim();
	const firstIsTitle = firstSeg.length > 0 && !SPECIAL_BIB_SEGMENT_RE.test(firstSeg);
	const doiSeg = segments.find((s) => /^doi:/iu.test(s));
	const arxivSeg = segments.find((s) => /^arxiv:/iu.test(s));
	const pmidSeg = segments.find((s) => /^pmid:/iu.test(s));
	const urlSeg = segments.find((s) => /^https?:\/\//iu.test(s));
	const yearSeg = segments.find((s) => /^\d{4}$/u.test(s)) ?? (single ? /\((\d{4})[a-z]?\)/u.exec(item)?.[1] : undefined);
	const integritySeg = segments.find((s) => /^bütünlük:/iu.test(s));
	const otherSegs = (firstIsTitle ? segments.slice(1) : segments).filter((s) => s.length > 0 && !SPECIAL_BIB_SEGMENT_RE.test(s));
	const url = urlSeg ?? (single ? /https?:\/\/[^\s<>]+/iu.exec(item)?.[0]?.replace(/[.,;)\]]+$/u, "") : undefined) ?? null;
	const doi = doiSeg ? doiSeg.replace(/^doi:/iu, "").trim() : ((single ? /(?:doi\.org\/|doi:\s*)(10\.\S+?)[.,;)\]]?(?:\s|$)/iu.exec(item)?.[1] : undefined) ?? normalizeDoi(url) ?? null);
	const arxivId = arxivSeg ? arxivSeg.replace(/^arxiv:/iu, "").trim() : ((single ? /\barXiv:\s*([^\s.,;)\]]+)/iu.exec(item)?.[1] : undefined) ?? normalizeArxivId(url) ?? null);
	const pmid = pmidSeg ? pmidSeg.replace(/^pmid:/iu, "").trim() : ((single ? /\bPMID:\s*(\d{5,9})\b/iu.exec(item)?.[1] : undefined) ?? normalizePmid(url) ?? null);

	return {
		explicitRecordId,
		source: {
			index: idx + 1, id: explicitRecordId ?? `R${idx + 1}`, citekey: `ref${idx + 1}`,
			title: firstIsTitle ? firstSeg : "", authors: otherSegs[0] ? [otherSegs[0]] : [],
			year: yearSeg ? Number.parseInt(yearSeg, 10) : null, venue: otherSegs[1] ?? null,
			doi, arxivId, pmid, url,
			integrity: integritySeg ? integritySeg.replace(/^bütünlük:/iu, "").trim() : "unknown",
			channel: null,
		},
	};
}

function matchPoolSource(entry: DocxSource, explicitRecordId: string | null, pool: DocxSource[]): DocxSource | undefined {
	if (pool.length === 0) return undefined;
	const doi = normalizeDoi(entry.doi) ?? normalizeDoi(entry.url);
	const pmid = normalizePmid(entry.pmid) ?? normalizePmid(entry.url);
	const arxiv = normalizeArxivId(entry.arxivId) ?? normalizeArxivId(entry.url);
	const targetUrl = entry.url ? normUrl(entry.url) : null;
	const targetId = explicitRecordId?.toLowerCase() ?? null;
	const titleKey = normTitleKey(entry.title);
	const yearOk = (r: DocxSource) => entry.year === null || r.year === null || r.year === entry.year;

	return (
		(doi ? pool.find((r) => (normalizeDoi(r.doi) ?? normalizeDoi(r.url)) === doi) : undefined) ??
		(pmid ? pool.find((r) => (normalizePmid(r.pmid) ?? normalizePmid(r.url)) === pmid) : undefined) ??
		(arxiv ? pool.find((r) => (normalizeArxivId(r.arxivId) ?? normalizeArxivId(r.url)) === arxiv) : undefined) ??
		(targetUrl ? pool.find((r) => r.url !== null && normUrl(r.url) === targetUrl) : undefined) ??
		(targetId ? pool.find((r) => r.id.toLowerCase() === targetId || r.citekey.toLowerCase() === targetId) : undefined) ??
		(titleKey ? pool.find((r) => { const k = normTitleKey(r.title); return k.length > 0 && k === titleKey && yearOk(r); }) : undefined) ??
		(titleKey ? pool.find((r) => { const k = normTitleKey(r.title); return k.length >= 12 && titleKey.includes(k) && yearOk(r); }) : undefined)
	);
}

function mergeEnrichedSource(parsed: DocxSource, matched: DocxSource): DocxSource {
	const optStr = (a?: string | null, b?: string | null): string | undefined => {
		const va = typeof a === "string" && a.trim() ? a.trim() : undefined;
		const vb = typeof b === "string" && b.trim() ? b.trim() : undefined;
		return va ?? vb;
	};
	const type = optStr(matched.type, parsed.type);
	const genre = optStr(matched.genre, parsed.genre);
	const publisher = optStr(matched.publisher, parsed.publisher);
	const publisherPlace = optStr(matched.publisherPlace, parsed.publisherPlace);
	const edition = optStr(matched.edition, parsed.edition);
	const volume = optStr(matched.volume, parsed.volume);
	const issue = optStr(matched.issue, parsed.issue);
	const pages = optStr(matched.pages, parsed.pages);
	return {
		index: parsed.index, id: matched.id || parsed.id, citekey: parsed.citekey,
		title: parsed.title.trim() ? (matched.title.trim() || parsed.title) : "",
		authors: matched.authors.length > 0 ? matched.authors : parsed.authors,
		year: matched.year ?? parsed.year, venue: matched.venue?.trim() ? matched.venue : parsed.venue,
		doi: matched.doi?.trim() ? matched.doi : parsed.doi,
		arxivId: matched.arxivId?.trim() ? matched.arxivId : parsed.arxivId,
		pmid: matched.pmid?.trim() ? matched.pmid : parsed.pmid,
		url: matched.url?.trim() ? matched.url : parsed.url,
		integrity: matched.integrity && matched.integrity !== "unknown" ? matched.integrity : parsed.integrity,
		channel: matched.channel ?? parsed.channel,
		...(type ? { type } : {}),
		...(genre ? { genre } : {}),
		...(publisher ? { publisher } : {}),
		...(publisherPlace ? { publisherPlace } : {}),
		...(edition ? { edition } : {}),
		...(volume ? { volume } : {}),
		...(issue ? { issue } : {}),
		...(pages ? { pages } : {}),
	};
}

/**
 * Belgedeki `## Kaynakça` girdilerini ayrıştırır ve varsa eşleşen envanter/kaynak
 * üstverileriyle zenginleştirir; kaynakçada yer almayan ham envanter satırlarını eklemez.
 */
export function resolveBibliographySources(sections: DocxSection[], enrichmentPool: DocxSource[] = []): DocxSource[] {
	const bibSec = sections.find((s) => BIBLIOGRAPHY_TITLE_RE.test(s.title.trim()));
	if (!bibSec) return [];
	return extractBibliographyItems(bibSec).map((item, idx) => {
		const { source, explicitRecordId } = parseBibItemWithHint(item, idx);
		const matched = matchPoolSource(source, explicitRecordId, enrichmentPool);
		return matched ? mergeEnrichedSource(source, matched) : source;
	});
}

function parseAuthorName(raw: string): DocxCslAuthor | null {
	const name = String(raw ?? "").trim();
	if (!name) return null;
	if (name.includes(",")) {
		const [family, ...rest] = name.split(",");
		const given = rest.join(",").trim();
		return given ? { family: family.trim(), given } : { family: family.trim() };
	}
	const parts = name.split(/\s+/u).filter(Boolean);
	if (parts.length === 1) return { literal: parts[0] };
	const family = parts.pop();
	return { family, given: parts.join(" ") };
}

function buildCslEntry(source: DocxSource): DocxCslEntry {
	const venueLower = (source.venue ?? "").toLowerCase();
	const explicitType = typeof source.type === "string" && source.type.trim() ? source.type.trim().toLowerCase() : "";
	let type = explicitType || "article-journal";
	if (!explicitType) {
		if (
			source.genre?.trim() ||
			venueLower.includes("tez") ||
			venueLower.includes("thesis") ||
			venueLower.includes("dissertation")
		) {
			type = "thesis";
		} else if (source.arxivId && !source.doi) {
			type = "article";
		}
	}

	const entry: DocxCslEntry = {
		id: source.citekey,
		type,
		title: source.title,
	};

	const parsedAuthors = (source.authors ?? [])
		.map((author) => parseAuthorName(author))
		.filter((author): author is DocxCslAuthor => author !== null);
	if (parsedAuthors.length > 0) entry.author = parsedAuthors;
	if (source.year) entry.issued = { "date-parts": [[Number(source.year)]] };
	const publisherPrimary = type === "thesis" || type === "book" || type === "report";
	const explicitPublisher = typeof source.publisher === "string" && source.publisher.trim() ? source.publisher.trim() : undefined;
	if (publisherPrimary) {
		const resolvedPub = explicitPublisher ?? (source.venue?.trim() || undefined);
		if (resolvedPub) entry.publisher = resolvedPub;
	} else {
		if (source.venue) entry["container-title"] = source.venue;
		if (explicitPublisher) entry.publisher = explicitPublisher;
	}
	if (source.publisherPlace?.trim()) entry["publisher-place"] = source.publisherPlace.trim();
	if (source.genre?.trim()) entry.genre = source.genre.trim();
	if (source.edition?.trim()) entry.edition = source.edition.trim();
	if (source.volume?.trim()) entry.volume = source.volume.trim();
	if (source.issue?.trim()) entry.issue = source.issue.trim();
	if (source.pages?.trim()) entry.page = source.pages.trim();
	if (source.doi) entry.DOI = source.doi;
	if (source.url) entry.URL = source.url;

	return entry;
}

function mapInventoryRecordToSource(rec: RawInventoryRecord, idx: number): DocxSource {
	const yearNum = typeof rec.year === "number" ? rec.year : null;
	const type = nonEmptyStr(rec.type);
	const genre = nonEmptyStr(rec.genre);
	const publisher = nonEmptyStr(rec.publisher);
	const publisherPlace = nonEmptyStr(rec.publisherPlace) ?? nonEmptyStr(rec["publisher-place"]);
	const edition = nonEmptyStr(rec.edition);
	const volume = nonEmptyStr(rec.volume);
	const issue = nonEmptyStr(rec.issue);
	const pages = nonEmptyStr(rec.pages) ?? nonEmptyStr(rec.page);
	return {
		index: idx + 1,
		id: nonEmptyStr(rec.recordId) ?? `R${idx + 1}`,
		citekey: nonEmptyStr(rec.citekey) ?? `ref${idx + 1}`,
		title: typeof rec.title === "string" ? rec.title : "",
		authors: Array.isArray(rec.authors)
			? rec.authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
			: [],
		year: yearNum,
		venue: nonEmptyStr(rec.venue),
		doi: nonEmptyStr(rec.doi),
		arxivId: nonEmptyStr(rec.arxivId),
		pmid: nonEmptyStr(rec.pmid),
		url: nonEmptyStr(rec.url) ?? nonEmptyStr(rec.doiUrl),
		integrity: nonEmptyStr(rec.integrity) ?? "unknown",
		channel: Array.isArray(rec.sources)
			? rec.sources.filter((s): s is string => typeof s === "string").join(", ") || null
			: null,
		...(type ? { type } : {}),
		...(genre ? { genre } : {}),
		...(publisher ? { publisher } : {}),
		...(publisherPlace ? { publisherPlace } : {}),
		...(edition ? { edition } : {}),
		...(volume ? { volume } : {}),
		...(issue ? { issue } : {}),
		...(pages ? { pages } : {}),
	};
}

/** `[@citekey]` atıflarını `outputs/.library/references.json` ile çözer; kütüphane yok/boşsa veya hiçbir atıf çözülmezse `null`. */
function resolveLibraryCitekeys(workspaceRoot: string, markdown: string, baseCount: number): { markdown: string; sources: DocxSource[] } | null {
	if (!/\[[^\]\n]*@[\p{L}\p{N}_]/u.test(markdown)) return null;
	const { entries } = readReferenceLibrary(workspaceRoot);
	if (entries.length === 0) return null;
	const resolved = resolveCitekeysInMarkdown(markdown, entries, { startingIndex: baseCount + 1, appendBibliography: baseCount === 0 });
	if (resolved.resolvedSources.length === 0) return null;
	const sources = resolved.resolvedSources.map(({ index, entry }): DocxSource => ({
		index, id: entry.citekey, citekey: `ref${index}`, title: entry.title ?? "",
		authors: Array.isArray(entry.authors) ? entry.authors : [],
		year: typeof entry.year === "number" ? entry.year : null,
		venue: entry.venue ?? null, doi: entry.doi ?? null, arxivId: null, pmid: entry.pmid ?? null, url: entry.url ?? null,
		integrity: "unknown", channel: "kaynak-kutuphanesi",
		...(entry.type ? { type: entry.type } : {}),
		...(entry.genre ? { genre: entry.genre } : {}),
		...(entry.publisher ? { publisher: entry.publisher } : {}),
		...(entry.publisherPlace ? { publisherPlace: entry.publisherPlace } : {}),
		...(entry.edition ? { edition: entry.edition } : {}),
		...(entry.volume ? { volume: entry.volume } : {}),
		...(entry.issue ? { issue: entry.issue } : {}),
		...(entry.pages ? { pages: entry.pages } : {}),
	}));
	return { markdown: resolved.markdown, sources };
}

/**
 * KATIP çalışma alanından yayınlanmış literatür taraması çıktılarını ve
 * envanter kaydını okuyup normalize edilmiş Document IR üretir.
 * Yalnızca Markdown rapor yolu (`reportPath`) verildiğinde de (inventory.json olmadan) çalışır.
 * `[@citekey]` atıfları kütüphane varsa bölümler/kaynaklar kurulmadan önce çözülür.
 */
export function parseKatipWorkspace(options: ParseKatipWorkspaceOptions): DocxIr {
	const workspaceRoot = resolve(options.workspace);
	const resolvedReportPath = options.reportPath ? resolve(workspaceRoot, options.reportPath) : null;
	const slug =
		options.slug?.trim() ||
		(resolvedReportPath ? basename(resolvedReportPath, extname(resolvedReportPath)) : "");

	if (!slug) {
		throw new Error("parseKatipWorkspace için slug veya reportPath gereklidir.");
	}

	const paths = resolveWorkspaceDocxArtifacts(workspaceRoot, slug, {
		reportPath: resolvedReportPath,
		preferThesis: options.preferThesis,
	});

	let markdownRaw = readValidatedMarkdown(paths.final);
	const isQuickScan = isQuickScanReport(paths.final, markdownRaw);
	const provenanceRaw = readOptionalText(paths.provenance);
	const verificationRaw = readOptionalText(paths.verification) ?? (isQuickScan ? synthesizeQuickScanVerification(provenanceRaw) : null);
	const inventory = readOptionalJson(paths.inventory);

	let parsed = parseMarkdownStructure(markdownRaw);
	const inventorySources =
		inventory && Array.isArray(inventory.records) && inventory.records.length > 0
			? inventory.records.map((rec, idx) => mapInventoryRecordToSource((rec ?? {}) as RawInventoryRecord, idx))
			: [];
	let sources: DocxSource[] = isQuickScan
		? parseQuickScanSources(parsed.sections, inventory?.records)
		: hasBibliographySection(parsed.sections)
			? resolveBibliographySources(parsed.sections, inventorySources)
			: inventorySources;
	const library = resolveLibraryCitekeys(workspaceRoot, markdownRaw, sources.length);
	if (library) {
		markdownRaw = library.markdown;
		parsed = parseMarkdownStructure(markdownRaw);
		sources = [...sources, ...library.sources];
	}
	const { title, metadata } = parsed;
	if (parsed.sections.length === 0) {
		throw new Error(
			title
				? `Markdown raporu yalnızca ana başlık (#) içeriyor; DOCX üretimi için en az bir alt bölüm başlığı (##) gereklidir: ${paths.final}`
				: `Markdown raporu hiçbir bölüm başlığı (# veya ##) içermiyor; DOCX üretimi için en az bir bölüm gereklidir: ${paths.final}`,
		);
	}
	const siblingProvenance = join(dirname(paths.final), `${basename(paths.final, extname(paths.final))}.provenance.md`);
	const legacyWorkflow = paths.provenance === siblingProvenance
		? /^\s*-\s+(?:İş akışı|Is akisi):\s*([^\r\n]+)/imu.exec(provenanceRaw ?? "")?.[1]
		: undefined;
	const workflow = (metadata.isAkisi ?? legacyWorkflow)?.trim();
	const sections = !isQuickScan && /^(?:literatur|derinarastir)(?:\s*\([^)]*\))?$/iu.test(workflow ?? "")
		? omitResearchAuditTables(parsed.sections)
		: parsed.sections;
	for (const sec of sections) if (BIBLIOGRAPHY_TITLE_RE.test(sec.title.trim())) sec.title = "Kaynakça";
	if (isQuickScan) applyQuickScanMetadata(metadata);
	extractDeclarationMetadata(sections, metadata);
	const trKeywordsRe = /^(?:\*\*)?anahtar\s+(?:kelimeler|sözcükler)(?::\*\*|\*\*:|:)\s*(.+)$/iu;
	const enKeywordsRe = /^(?:\*\*)?keywords(?::\*\*|\*\*:|:)\s*(.+)$/iu;
	const trBase = extractAbstractAndKeywords(
		sections,
		/^(yönetici özeti|özet|öz)$/iu,
		trKeywordsRe,
	);
	const { abstract: abstractTr, keywords: keywordsTr } =
		trBase.abstract || !isQuickScan
			? trBase
			: extractAbstractAndKeywords(sections, /^(?:soruya\s+)?doğrudan yanıt ve sentez$/iu, trKeywordsRe);
	const { abstract: abstractEn, keywords: keywordsEn } = extractAbstractAndKeywords(
		sections,
		/^abstract$/iu,
		enKeywordsRe,
	);
	const prisma = extractPrisma(sections);
	const { figures, tables } = assignFigureAndTableNumbers(sections, Boolean(prisma));
	const cslJson = sources.map(buildCslEntry);

	const finalBase = basename(paths.final);
	const thesisSlugCandidate = /-tez\.md$/iu.test(finalBase)
		? finalBase.replace(/-tez\.md$/iu, "")
		: slug.replace(/-tez$/iu, "");
	const manifestPath = thesisSlugCandidate
		? join(workspaceRoot, "outputs", ".tez", thesisSlugCandidate, "tez.json")
		: "";
	let thesisMeta: DocxThesisMeta | undefined;
	let isThesisDoc = /-tez\.md$/iu.test(finalBase) || /^(?:tez|thesis)$/iu.test(metadata.isAkisi ?? "");
	if (manifestPath && /-tez\.md$/iu.test(finalBase) && existsSync(manifestPath)) {
		try {
			const rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
			const pick = (key: string): string | undefined =>
				typeof rawManifest[key] === "string" && rawManifest[key].trim() ? rawManifest[key].trim() : undefined;
			const meta: DocxThesisMeta = {
				...(pick("university") ? { university: pick("university") } : {}),
				...(pick("institute") ? { institute: pick("institute") } : {}),
				...(pick("department") ? { department: pick("department") } : {}),
				...(pick("degree") ? { degree: pick("degree") } : {}),
				...(pick("author") ? { author: pick("author") } : {}),
				...(pick("advisor") ? { advisor: pick("advisor") } : {}),
				...(pick("date") ? { date: pick("date") } : {}),
			};
			if (Object.keys(meta).length > 0) thesisMeta = meta;
			if (meta.author && !metadata.yazar) metadata.yazar = meta.author;
			if (meta.advisor && !metadata.danisman) metadata.danisman = meta.advisor;
			if (meta.degree && !metadata.derece) metadata.derece = meta.degree;
			if (!metadata.kurum) {
				const combinedInst = [meta.university, meta.institute, meta.department].filter(Boolean).join(" / ");
				if (combinedInst) metadata.kurum = combinedInst;
			}
			isThesisDoc = true;
		} catch {
			// Bozuk tez.json ayrıştırmayı durdurmaz; Markdown üstverisi kullanılır.
		}
	}

	return {
		slug, title, metadata,
		...(isThesisDoc ? { thesisMode: true } : {}),
		...(thesisMeta ? { thesisMeta } : {}),
		abstractTr, keywordsTr, abstractEn, keywordsEn,
		sections, figures, tables, prisma, sources, cslJson,
		markdownRaw, provenanceRaw, verificationRaw, paths,
	};
}
