import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

import { readReferenceLibrary, resolveCitekeysInMarkdown } from "../../scripts/lib/research/reference-library.mjs";
import { assignFigureAndTableNumbers, consumeFigureBlock, consumePrecedingTableCaption, isFigureOrCaptionStart } from "./figures.js";
import {
	applyQuickScanMetadata, isQuickScanReport, parseQuickScanSources,
	resolveQuickScanPaths, synthesizeQuickScanVerification,
} from "./quick-scan-adapter.js";

import type {
	DocxBlock,
	DocxCslAuthor,
	DocxCslEntry,
	DocxIr,
	DocxMetadata,
	DocxPrismaCounts,
	DocxSection,
	DocxSource,
	DocxWorkspacePaths,
} from "./types.js";

export interface ParseKatipWorkspaceOptions {
	workspace: string;
	slug?: string;
	reportPath?: string;
}

interface RawInventoryRecord {
	recordId?: unknown;
	title?: unknown;
	authors?: unknown;
	year?: unknown;
	venue?: unknown;
	doi?: unknown;
	arxivId?: unknown;
	pmid?: unknown;
	url?: unknown;
	integrity?: unknown;
	sources?: unknown;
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

function parseBlocks(lines: string[]): DocxBlock[] {
	const blocks: DocxBlock[] = [];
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

		// Paragraph (collect consecutive non-empty, non-block lines)
		const paraLines: string[] = [];
		while (i < lines.length) {
			const cur = lines[i].trim();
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
		sections.push({
			level: currentSection.level,
			title: currentSection.title,
			blocks: parseBlocks(currentSection.rawLines),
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

const BIBLIOGRAPHY_TITLE_RE = /^kaynak(?:ça|ca|lar)$/iu;

function isSpecialBibSegment(segment: string): boolean {
	return /^https?:\/\//iu.test(segment) || /^doi:/iu.test(segment) || /^\d{4}$/u.test(segment) || /^bütünlük:/iu.test(segment);
}

function parseBibliographyFromMarkdown(sections: DocxSection[]): DocxSource[] {
	const bibSec = sections.find((s) => BIBLIOGRAPHY_TITLE_RE.test(s.title.trim()));
	if (!bibSec) return [];
	const listBlock =
		bibSec.blocks.find((b) => b.type === "list" && b.ordered) ?? bibSec.blocks.find((b) => b.type === "list");
	if (!listBlock || listBlock.type !== "list") return [];
	return listBlock.items.map((item, idx) => {
		const segments = item.split(" — ").map((s) => s.trim());
		const single = segments.length === 1;
		const title = segments[0] ?? "";
		const doiSeg = segments.find((s) => /^doi:/iu.test(s));
		const urlSeg = segments.find((s) => /^https?:\/\//iu.test(s));
		const yearSeg = segments.find((s) => /^\d{4}$/u.test(s)) ?? (single ? /\((\d{4})[a-z]?\)/u.exec(item)?.[1] : undefined);
		const integritySeg = segments.find((s) => /^bütünlük:/iu.test(s));
		const otherSegs = segments.slice(1).filter((s) => s.length > 0 && !isSpecialBibSegment(s));
		const inlineDoi = single ? /(?:doi\.org\/|doi:\s*)(10\.\S+?)[.,;]?(?:\s|$)/iu.exec(item)?.[1] : undefined;
		const inlineUrl = single ? /https?:\/\/\S+?(?=[.,;]?(?:\s|$))/iu.exec(item)?.[0] : undefined;
		return {
			index: idx + 1,
			id: `R${idx + 1}`,
			citekey: `ref${idx + 1}`,
			title,
			authors: otherSegs[0] ? [otherSegs[0]] : [],
			year: yearSeg ? Number.parseInt(yearSeg, 10) : null,
			venue: otherSegs[1] ?? null,
			doi: doiSeg ? doiSeg.replace(/^doi:/iu, "").trim() : (inlineDoi ?? null),
			arxivId: null,
			pmid: null,
			url: urlSeg ?? inlineUrl ?? null,
			integrity: integritySeg ? integritySeg.replace(/^bütünlük:/iu, "").trim() : "unknown",
			channel: null,
		};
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
	let type = "article-journal";
	if (venueLower.includes("tez") || venueLower.includes("thesis") || venueLower.includes("dissertation")) {
		type = "thesis";
	} else if (source.arxivId && !source.doi) {
		type = "article";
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
	if (source.venue) entry["container-title"] = source.venue;
	if (source.doi) entry.DOI = source.doi;
	if (source.url) entry.URL = source.url;

	return entry;
}

function mapInventoryRecordToSource(rec: RawInventoryRecord, idx: number): DocxSource {
	const yearNum = typeof rec.year === "number" ? rec.year : null;
	return {
		index: idx + 1,
		id: typeof rec.recordId === "string" && rec.recordId.length > 0 ? rec.recordId : `R${idx + 1}`,
		citekey: `ref${idx + 1}`,
		title: typeof rec.title === "string" ? rec.title : "",
		authors: Array.isArray(rec.authors)
			? rec.authors.filter((a): a is string => typeof a === "string")
			: [],
		year: yearNum,
		venue: typeof rec.venue === "string" ? rec.venue : null,
		doi: typeof rec.doi === "string" ? rec.doi : null,
		arxivId: typeof rec.arxivId === "string" ? rec.arxivId : null,
		pmid: typeof rec.pmid === "string" ? rec.pmid : null,
		url: typeof rec.url === "string" ? rec.url : null,
		integrity: typeof rec.integrity === "string" ? rec.integrity : "unknown",
		channel: Array.isArray(rec.sources)
			? rec.sources.filter((s): s is string => typeof s === "string").join(", ")
			: null,
	};
}

function firstExisting(candidates: string[]): string {
	return candidates.find((p) => existsSync(p)) ?? candidates[0];
}

/** `outputs/<slug>.md` yoksa `-tez.md`, `papers/<slug>.md`, ardından `-hizli.md` aranır. */
function resolveWorkspacePaths(workspaceRoot: string, slug: string, reportPath: string | null): DocxWorkspacePaths {
	let final = reportPath;
	if (!final) {
		const candidates = [`outputs/${slug}.md`, `outputs/${slug}-tez.md`, `papers/${slug}.md`, `outputs/${slug}-hizli.md`];
		final = candidates.map((rel) => join(workspaceRoot, rel)).find((p) => existsSync(p)) ?? null;
		if (!final) {
			throw new Error(
				`KATIP final markdown bulunamadı (slug: ${slug}). Denenen yollar: ${candidates.join(", ")}. Farklı bir dosya için --rapor <yol> kullanın.`,
			);
		}
	}
	const quickPaths = resolveQuickScanPaths(workspaceRoot, slug, final);
	if (quickPaths) return quickPaths;
	const dir = dirname(final);
	const stem = basename(final, extname(final));
	const drafts = join(workspaceRoot, "outputs", ".drafts");
	return {
		final,
		provenance: firstExisting([join(dir, `${stem}.provenance.md`), join(workspaceRoot, `outputs/${slug}.provenance.md`)]),
		verification: firstExisting([join(dir, `${stem}-verification.md`), join(workspaceRoot, `outputs/${slug}-verification.md`)]),
		inventory: firstExisting([`${stem}-inventory.json`, `${slug}-tez-inventory.json`, `${slug}-inventory.json`].map((f) => join(drafts, f))),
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

	const paths = resolveWorkspacePaths(workspaceRoot, slug, resolvedReportPath);

	let markdownRaw = readValidatedMarkdown(paths.final);
	const isQuickScan = isQuickScanReport(paths.final, markdownRaw);
	const provenanceRaw = readOptionalText(paths.provenance);
	const verificationRaw = readOptionalText(paths.verification) ?? (isQuickScan ? synthesizeQuickScanVerification(provenanceRaw) : null);
	const inventory = readOptionalJson(paths.inventory);

	let parsed = parseMarkdownStructure(markdownRaw);
	let sources: DocxSource[] = isQuickScan
		? parseQuickScanSources(parsed.sections, inventory?.records)
		: inventory && Array.isArray(inventory.records) && inventory.records.length > 0
			? inventory.records.map((rec, idx) => mapInventoryRecordToSource((rec ?? {}) as RawInventoryRecord, idx))
			: parseBibliographyFromMarkdown(parsed.sections);
	const library = resolveLibraryCitekeys(workspaceRoot, markdownRaw, sources.length);
	if (library) {
		markdownRaw = library.markdown;
		parsed = parseMarkdownStructure(markdownRaw);
		sources = [...sources, ...library.sources];
	}
	const { title, metadata, sections } = parsed;
	if (sections.length === 0) {
		throw new Error(
			`Markdown raporu hiçbir bölüm başlığı (# veya ##) içermiyor; DOCX üretimi için en az bir bölüm gereklidir: ${paths.final}`,
		);
	}
	for (const sec of sections) if (BIBLIOGRAPHY_TITLE_RE.test(sec.title.trim())) sec.title = "Kaynakça";
	if (isQuickScan) applyQuickScanMetadata(metadata);
	extractDeclarationMetadata(sections, metadata);
	const trKeywordsRe = /^(?:\*\*)?anahtar\s+(?:kelimeler|sözcükler)(?::\*\*|\*\*:|:)\s*(.+)$/iu;
	const enKeywordsRe = /^(?:\*\*)?keywords(?::\*\*|\*\*:|:)\s*(.+)$/iu;
	const trBase = extractAbstractAndKeywords(
		sections,
		/^(yönetici özeti|özet)$/iu,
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

	return {
		slug, title, metadata, abstractTr, keywordsTr, abstractEn, keywordsEn,
		sections, figures, tables, prisma, sources, cslJson,
		markdownRaw, provenanceRaw, verificationRaw, paths,
	};
}
