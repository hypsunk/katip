// `/arastir` hızlı tarama (`hizli_yayinla`) doğrulama, tam metin makbuz eşleme,
// deterministik rapor/provenance yazımı ve isteğe bağlı kütüphane/dışa aktarım modülü.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
	QUICK_SCAN_RELEVANCE_THRESHOLD,
	ResearchError,
	foldSlugText,
	foldTurkish,
	readChannelReceipts,
	readJsonFile,
	renderQuickScanReport,
	resolveWorkspacePath,
	serializeScrapeBibtex,
	serializeScrapeCslJson,
	validateQuickScanJudgment,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ChannelStat,
	type QuickScanJudgment,
	type ResearchInventory,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import { upsertRecordsToLibrary } from "../../../scripts/lib/research/reference-library.mjs";
import type { Artifact, CapturedReceipt } from "./research-bundle-tool.js";
import { clearPendingPayload, savePendingPayload } from "./research-engine-helpers.js";
import { appendSchemaHint } from "./research-engine-schemas.js";

const MAX_READ_FULL_TEXT_IDS = 100;

export type QuickScanExportFormat = "bib" | "json";
export interface WebCoverageInput { status: "ok" | "empty" | "blocked" | "error" | "n/a"; returned?: number | null; detail?: string; }
export interface QuickScanPublishOutcome { ok: boolean; text: string; details: Record<string, unknown>; }

const MATCH_STOPWORDS = new Set([
	"study", "paper", "article", "articles", "papers", "review", "trial", "trials", "analysis", "research",
	"report", "results", "methods", "abstract", "introduction", "fulltext", "full", "text", "only", "claimed",
	"verified", "local", "parse", "parsed", "downloads", "file", "document", "bioc", "europepmc", "pubmed",
	"scidb", "arxiv", "alphaxiv", "overview", "with", "from", "that", "this", "into", "over", "between",
	"using", "based", "effect", "effects", "open", "access", "free", "online", "journal", "version",
	"preprint", "http", "https", "www", "org", "com", "edu", "gov", "net", "pmc", "ncbi", "nih", "doi",
	"pdf", "xml", "json", "txt", "html", "calisma", "arastirma", "inceleme", "makale", "etkisi", "uzerine",
]);

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const stringField = (rec: Record<string, unknown> | undefined, key: string): string | undefined =>
	typeof rec?.[key] === "string" && (rec[key] as string).length > 0 ? (rec[key] as string) : undefined;
function normalizeUrlForMatch(raw: string): string {
	return raw.trim().toLowerCase().replace(/^https?:\/\/(?:www\.)?/u, "").replace(/#.*$/u, "").replace(/\/+$/u, "");
}

function normalizeMatchText(raw: string): string {
	return foldTurkish(raw).normalize("NFD").replace(/[\u0300-\u036f]/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
}

function meaningfulTokens(normText: string): string[] {
	return [...new Set(normText.split(/\s+/u).filter((tok) => tok.length >= 4 && !MATCH_STOPWORDS.has(tok)))];
}

function extractArtifactHeadText(artifact: Artifact): string {
	if (artifact.kind === "text") return artifact.text.slice(0, 4000);
	if (artifact.kind === "pages") return artifact.pages.slice(0, 3).map((p) => p.text).join("\n").slice(0, 6000);
	return artifact.sections.slice(0, 3).map((s) => `${s.section}\n${s.text}`).join("\n").slice(0, 4000);
}

function extractSlugOrLabel(raw: string): string {
	const cleaned = raw.trim().replace(/[?#].*$/u, "").replace(/\/+$/u, "");
	const last = cleaned.split(/[\\/]/u).pop() ?? "";
	return last.replace(/\.(?:pdf|html?|txt|json|md)$/iu, "");
}

const SIDEBAR_OR_REF_CUTOFF_RE =
	/(?:^|\n)\s*(?:#{1,6}\s*)?(?:similar\s+content\s+being\s+viewed\s+by\s+others|related\s+(?:articles|content|papers|research)|recommended\s+articles|references|bibliography|cited\s+by|kaynakça|benzer\s+içerikler)\b/iu;

function stripSidebarAndReferences(text: string): string {
	if (!text) return "";
	const match = SIDEBAR_OR_REF_CUTOFF_RE.exec(text);
	if (match && match.index > 80) {
		return text.slice(0, match.index);
	}
	return text;
}

function stripPublisherTitleSuffix(raw: string): string {
	return raw.replace(/\s*(?:\||—|–|::)\s*(?:springer\w*|nature|sciencedirect|elsevier|pubmed|pmc|europe\s*pmc|wiley|tandfonline|ieee|acm|arxiv|alphaxiv|mdpi|frontiers|plos|oxford\s+academic|sage|taylor\s*&\s*francis|bmj|lancet|jama)[^|]*$/iu, "").trim();
}

function isOpaqueReceiptTitle(rawTitle: string | null | undefined, localLabel: string | null | undefined): boolean {
	const cleaned = (rawTitle ?? "").trim();
	if (!cleaned) return true;
	if (/^(?:untitled|document|article|paper|pdf|full\s*text|download|r\d+|pmc\d+|pmid\s*\d+)$/iu.test(cleaned)) return true;
	if (/\.(?:pdf|html?|txt|json|md)$/iu.test(cleaned)) return true;
	if (localLabel && extractSlugOrLabel(localLabel).toLowerCase() === extractSlugOrLabel(cleaned).toLowerCase() && meaningfulTokens(normalizeMatchText(cleaned)).length <= 2) {
		return true;
	}
	return false;
}

const isAsciiDigitCode = (c: number): boolean => c >= 48 && c <= 57;
// U+017F (ſ) is the sole Unicode scalar value folding into [a-z] under /iu while staying outside [a-z] after .toLowerCase().
const isAsciiAlnumCode = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c === 0x017f;
const isJsWhitespaceAt = (s: string, i: number): boolean => {
	const c = s.charCodeAt(i);
	return c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(s[i]!));
};
const STD_PMCID_RE = /^pmc\d+$/;
const STD_PMID_RE = /^\d+$/;
const STD_DOI_RE = /^10\.\d+\/[\x21-\x7e]+$/;
const STD_ARXIV_RE = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})$/;
const EXTRACT_PMCID_RE = /(?<![a-z0-9\u017f])pmc\d+(?!\d)/g;
const EXTRACT_PMID_META_RE = /(?<![a-z0-9.\u017f])\d+(?!\d)/g;
const EXTRACT_PMID_HEADER_RE = /(?<![a-z0-9_\u017f])pmid\s*[:#]?\s*(\d+)(?!\d)/g;
const EXTRACT_DOI_SPAN_RE = /(?<![a-z0-9\u017f])10\.\d+\/\S+/g;
const EXTRACT_ARXIV_RE = /(?<![a-z0-9\u017f])(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?(?!\d)/g;

const hasUrlPath = (u: string): boolean => {
	const s = u.indexOf("/");
	return s > 0 && s < u.length - 1;
};

function hasBoundaryToken(hayLower: string, needle: string, forbidDotBefore: boolean, allowVersionSuffix: boolean): boolean {
	if (!needle) return false;
	let pos = hayLower.indexOf(needle);
	while (pos !== -1) {
		const beforeOk = pos === 0 || (!isAsciiAlnumCode(hayLower.charCodeAt(pos - 1)) && (!forbidDotBefore || hayLower.charCodeAt(pos - 1) !== 46));
		if (beforeOk) {
			let end = pos + needle.length;
			if (allowVersionSuffix && end < hayLower.length && hayLower.charCodeAt(end) === 118 /* v */) {
				let vEnd = end + 1;
				while (vEnd < hayLower.length && isAsciiDigitCode(hayLower.charCodeAt(vEnd))) vEnd += 1;
				if (vEnd > end + 1) end = vEnd;
			}
			if (end >= hayLower.length || !isAsciiDigitCode(hayLower.charCodeAt(end))) return true;
		}
		pos = hayLower.indexOf(needle, pos + 1);
	}
	return false;
}

function hasHeaderPmidFallback(headerLower: string, pmid: string): boolean {
	let pos = headerLower.indexOf("pmid");
	while (pos !== -1) {
		const beforeOk = pos === 0 || (!isAsciiAlnumCode(headerLower.charCodeAt(pos - 1)) && headerLower.charCodeAt(pos - 1) !== 95);
		if (beforeOk) {
			let cur = pos + 4;
			while (cur < headerLower.length && isJsWhitespaceAt(headerLower, cur)) cur += 1;
			if (cur < headerLower.length && (headerLower.charCodeAt(cur) === 58 || headerLower.charCodeAt(cur) === 35)) {
				cur += 1;
				while (cur < headerLower.length && isJsWhitespaceAt(headerLower, cur)) cur += 1;
			}
			if (headerLower.startsWith(pmid, cur)) {
				const end = cur + pmid.length;
				if (end >= headerLower.length || !isAsciiDigitCode(headerLower.charCodeAt(end))) return true;
			}
		}
		pos = headerLower.indexOf("pmid", pos + 4);
	}
	return false;
}

function pushMapBucket<K, V>(map: Map<K, V[]>, key: K, val: V): void {
	const arr = map.get(key);
	if (arr) arr.push(val);
	else map.set(key, [val]);
}

function firstSpaceWord(normText: string): string {
	const sp = normText.indexOf(" ");
	return sp === -1 ? normText : normText.slice(0, sp);
}

interface PreparedRecord {
	idx: number;
	recordId: string;
	pmcid?: string;
	pmid?: string;
	doi?: string;
	arxivBase?: string;
	normTitle: string;
	titleTokens: string[];
	longTitle: boolean;
}

interface RecordMatchIndex {
	byExactUrl: Map<string, PreparedRecord[]>;
	byUrlParentPrefix: Map<string, PreparedRecord[]>;
	byPmcid: Map<string, PreparedRecord[]>;
	byPmid: Map<string, PreparedRecord[]>;
	byDoi: Map<string, PreparedRecord[]>;
	byArxivBase: Map<string, PreparedRecord[]>;
	minStdDoiLen: number;
	maxStdDoiLen: number;
	fallbackPmcid: PreparedRecord[];
	fallbackPmid: PreparedRecord[];
	fallbackDoi: PreparedRecord[];
	fallbackArxiv: PreparedRecord[];
	byExactNormTitle: Map<string, PreparedRecord[]>;
	byLongTitleFirstWord: Map<string, PreparedRecord[]>;
	byTitleToken: Map<string, PreparedRecord[]>;
}

function buildRecordMatchIndex(records: CanonicalRecord[]): RecordMatchIndex {
	const idx: RecordMatchIndex = {
		byExactUrl: new Map(),
		byUrlParentPrefix: new Map(),
		byPmcid: new Map(),
		byPmid: new Map(),
		byDoi: new Map(),
		byArxivBase: new Map(),
		minStdDoiLen: Number.POSITIVE_INFINITY,
		maxStdDoiLen: 0,
		fallbackPmcid: [],
		fallbackPmid: [],
		fallbackDoi: [],
		fallbackArxiv: [],
		byExactNormTitle: new Map(),
		byLongTitleFirstWord: new Map(),
		byTitleToken: new Map(),
	};
	for (let i = 0; i < records.length; i += 1) {
		const rec = records[i]!;
		const recExtra = rec as CanonicalRecord & { oaLandingUrl?: string | null; fullTextUrl?: string | null; scidbUrl?: string | null };
		const pmcid = rec.pmcid?.trim().toLowerCase() || undefined;
		const pmid = rec.pmid?.trim().toLowerCase() || undefined;
		const doi = rec.doi?.trim().toLowerCase() || undefined;
		const arxivRaw = rec.arxivId?.trim().toLowerCase() || undefined;
		const arxivBase = arxivRaw ? arxivRaw.replace(/v\d+$/iu, "") : undefined;
		const normTitle = normalizeMatchText(rec.title);
		const titleTokens = normTitle ? meaningfulTokens(normTitle) : [];
		const longTitle = titleTokens.length >= 4 && normTitle.length >= 28;
		const prep: PreparedRecord = { idx: i, recordId: rec.recordId, pmcid, pmid, doi, arxivBase, normTitle, titleTokens, longTitle };

		const seenUrls = new Set<string>();
		const seenParents = new Set<string>();
		const rawUrls = [rec.url, rec.doiUrl, rec.openAccessPdf, rec.scidbPdf, recExtra.oaLandingUrl, recExtra.fullTextUrl, recExtra.scidbUrl];
		for (const u of rawUrls) {
			if (typeof u !== "string" || u.length === 0) continue;
			const nu = normalizeUrlForMatch(u);
			if (!nu || seenUrls.has(nu)) continue;
			seenUrls.add(nu);
			pushMapBucket(idx.byExactUrl, nu, prep);
			const firstSlash = nu.indexOf("/");
			if (firstSlash > 0) {
				for (let k = firstSlash + 1; k < nu.length; k += 1) {
					const ch = nu.charCodeAt(k);
					if (ch === 47 || ch === 63) {
						const parent = nu.slice(0, k);
						if (!seenParents.has(parent) && hasUrlPath(parent)) {
							seenParents.add(parent);
							pushMapBucket(idx.byUrlParentPrefix, parent, prep);
						}
					}
				}
			}
		}

		if (pmcid) {
			pushMapBucket(idx.byPmcid, pmcid, prep);
			if (!STD_PMCID_RE.test(pmcid)) idx.fallbackPmcid.push(prep);
		}
		if (pmid) {
			pushMapBucket(idx.byPmid, pmid, prep);
			if (!STD_PMID_RE.test(pmid)) idx.fallbackPmid.push(prep);
		}
		if (doi) {
			pushMapBucket(idx.byDoi, doi, prep);
			if (STD_DOI_RE.test(doi)) {
				if (doi.length < idx.minStdDoiLen) idx.minStdDoiLen = doi.length;
				if (doi.length > idx.maxStdDoiLen) idx.maxStdDoiLen = doi.length;
			} else {
				idx.fallbackDoi.push(prep);
			}
		}
		if (arxivBase) {
			pushMapBucket(idx.byArxivBase, arxivBase, prep);
			if (!STD_ARXIV_RE.test(arxivBase)) idx.fallbackArxiv.push(prep);
		}
		if (normTitle && titleTokens.length >= 2) {
			pushMapBucket(idx.byExactNormTitle, normTitle, prep);
			if (longTitle) pushMapBucket(idx.byLongTitleFirstWord, firstSpaceWord(normTitle), prep);
			for (const tok of titleTokens) pushMapBucket(idx.byTitleToken, tok, prep);
		}
	}
	return idx;
}

function collectIdMatchesInTexts(
	texts: readonly string[],
	index: RecordMatchIndex,
	isHeader: boolean,
	out: Set<PreparedRecord>,
): void {
	const addAll = (list: PreparedRecord[] | undefined) => {
		if (!list) return;
		for (const item of list) out.add(item);
	};
	for (const lower of texts) {
		if (!lower) continue;
		if (index.byPmcid.size > 0 && lower.includes("pmc")) {
			EXTRACT_PMCID_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = EXTRACT_PMCID_RE.exec(lower)) !== null) addAll(index.byPmcid.get(m[0]));
		}
		if (index.byPmid.size > 0 && (!isHeader || lower.includes("pmid"))) {
			const re = isHeader ? EXTRACT_PMID_HEADER_RE : EXTRACT_PMID_META_RE;
			re.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = re.exec(lower)) !== null) addAll(index.byPmid.get(isHeader ? m[1]! : m[0]));
		}
		if (index.maxStdDoiLen > 0 && lower.includes("10.")) {
			EXTRACT_DOI_SPAN_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = EXTRACT_DOI_SPAN_RE.exec(lower)) !== null) {
				const span = m[0];
				const maxEnd = Math.min(span.length, index.maxStdDoiLen);
				for (let end = Math.max(index.minStdDoiLen, 1); end <= maxEnd; end += 1) {
					if (end === span.length || !isAsciiDigitCode(span.charCodeAt(end))) {
						addAll(index.byDoi.get(span.slice(0, end)));
					}
				}
				const nextOffset = span.indexOf("10.", 3);
				if (nextOffset !== -1) EXTRACT_DOI_SPAN_RE.lastIndex = m.index + nextOffset;
			}
		}
		if (index.byArxivBase.size > 0) {
			EXTRACT_ARXIV_RE.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = EXTRACT_ARXIV_RE.exec(lower)) !== null) {
				const id = m[1]!;
				addAll(index.byArxivBase.get(id));
				const slash = id.indexOf("/");
				if (slash > 0) {
					let dash = id.indexOf("-");
					while (dash !== -1 && dash < slash) {
						addAll(index.byArxivBase.get(id.slice(dash + 1)));
						dash = id.indexOf("-", dash + 1);
					}
					const dot = id.indexOf(".");
					if (dot !== -1 && dot < slash) {
						addAll(index.byArxivBase.get(id.slice(dot + 1)));
					}
				}
			}
		}
		for (const p of index.fallbackPmcid) if (p.pmcid && hasBoundaryToken(lower, p.pmcid, false, false)) out.add(p);
		for (const p of index.fallbackPmid) {
			if (!p.pmid) continue;
			if (isHeader ? hasHeaderPmidFallback(lower, p.pmid) : hasBoundaryToken(lower, p.pmid, true, false)) out.add(p);
		}
		for (const p of index.fallbackDoi) if (p.doi && hasBoundaryToken(lower, p.doi, false, false)) out.add(p);
		for (const p of index.fallbackArxiv) if (p.arxivBase && hasBoundaryToken(lower, p.arxivBase, false, true)) out.add(p);
	}
}

function pickBestFromTier(candidates: Set<PreparedRecord>, allowTie: boolean): string | null {
	if (candidates.size === 0) return null;
	if (candidates.size > 1 && !allowTie) return null;
	let best: PreparedRecord | undefined;
	for (const c of candidates) {
		if (!best || c.idx < best.idx) best = c;
	}
	return best?.recordId ?? null;
}

function matchReceiptToRecordId(r: CapturedReceipt, index: RecordMatchIndex): string | null {
	const raw = asRecord(r.raw);
	const rawUrl = stringField(raw, "url") ?? "";
	const rawArxiv = (stringField(raw, "arxivId") ?? stringField(raw, "paperId"))?.toLowerCase();
	const hits = new Set<PreparedRecord>();
	const addAll = (list: PreparedRecord[] | undefined) => {
		if (!list) return;
		for (const item of list) hits.add(item);
	};

	// Tier 100: URL exact or path/query prefix match
	const receiptUrls = [typeof r.url === "string" ? r.url : "", rawUrl].map(normalizeUrlForMatch).filter(Boolean);
	for (const ru of receiptUrls) {
		addAll(index.byExactUrl.get(ru));
		if (hasUrlPath(ru)) addAll(index.byUrlParentPrefix.get(ru));
		const firstSlash = ru.indexOf("/");
		if (firstSlash > 0) {
			for (let k = firstSlash + 1; k < ru.length; k += 1) {
				const ch = ru.charCodeAt(k);
				if (ch === 47 || ch === 63) {
					const parent = ru.slice(0, k);
					if (hasUrlPath(parent)) addAll(index.byExactUrl.get(parent));
				}
			}
		}
	}
	if (hits.size > 0) return pickBestFromTier(hits, true);

	// Tier 95: structured raw IDs
	const rawPmcid = stringField(raw, "pmcid")?.toLowerCase();
	const rawPmid = stringField(raw, "pmid")?.toLowerCase();
	const rawDoi = stringField(raw, "doi")?.toLowerCase();
	const rawArxivBase = rawArxiv ? rawArxiv.replace(/v\d+$/iu, "") : undefined;
	if (rawPmcid) addAll(index.byPmcid.get(rawPmcid));
	if (rawPmid) addAll(index.byPmid.get(rawPmid));
	if (rawDoi) addAll(index.byDoi.get(rawDoi));
	if (rawArxivBase) addAll(index.byArxivBase.get(rawArxivBase));
	if (hits.size > 0) return pickBestFromTier(hits, true);

	// Tier 90: boundary ID inside receipt metadata texts
	const metaLower = [r.url, r.title, r.localLabel, rawUrl, rawArxiv]
		.filter((v): v is string => typeof v === "string" && v.length > 0)
		.map((v) => v.toLowerCase());
	collectIdMatchesInTexts(metaLower, index, false, hits);
	if (hits.size > 0) return pickBestFromTier(hits, true);

	// Tier 85: boundary ID inside stripped artifact header window (≤1200 chars)
	const headerWindow = stripSidebarAndReferences(extractArtifactHeadText(r.artifact)).slice(0, 1200);
	if (headerWindow) {
		collectIdMatchesInTexts([headerWindow.toLowerCase()], index, true, hits);
		if (hits.size > 0) return pickBestFromTier(hits, true);
	}

	// Tier 80 & 78: normalized receipt title exact / prefix match
	const normReceiptTitle = typeof r.title === "string" ? normalizeMatchText(stripPublisherTitleSuffix(r.title)) : "";
	if (normReceiptTitle) {
		addAll(index.byExactNormTitle.get(normReceiptTitle));
		if (hits.size > 0) return pickBestFromTier(hits, false);
		const longBucket = index.byLongTitleFirstWord.get(firstSpaceWord(normReceiptTitle));
		if (longBucket) {
			for (const p of longBucket) {
				if (normReceiptTitle.startsWith(p.normTitle)) hits.add(p);
			}
			if (hits.size > 0) return pickBestFromTier(hits, false);
		}
	}

	// Tier 72 & 70: opening lines of header window (≤600 chars, first 5 non-empty lines)
	if (headerWindow) {
		const openingNormLines = headerWindow
			.slice(0, 600)
			.split(/\r?\n/u)
			.map((line) => line.replace(/^#{1,6}\s+/u, "").trim())
			.filter(Boolean)
			.slice(0, 5)
			.map(normalizeMatchText)
			.filter(Boolean);
		if (openingNormLines.length > 0) {
			const opaqueTitle = isOpaqueReceiptTitle(r.title, r.localLabel);
			const receiptTitleTokens = normReceiptTitle ? new Set(meaningfulTokens(normReceiptTitle)) : new Set<string>();
			const isConsistent = (p: PreparedRecord): boolean => {
				if (opaqueTitle || receiptTitleTokens.size < 3) return true;
				let overlap = 0;
				for (const tok of p.titleTokens) if (receiptTitleTokens.has(tok)) overlap += 1;
				return overlap / p.titleTokens.length >= 0.5;
			};
			const tier72 = new Set<PreparedRecord>();
			const tier70 = new Set<PreparedRecord>();
			for (const normLine of openingNormLines) {
				const exact = index.byExactNormTitle.get(normLine);
				if (exact) {
					for (const p of exact) if (p.longTitle && !tier70.has(p) && isConsistent(p)) tier72.add(p);
				}
				if (opaqueTitle) {
					const bucket = index.byLongTitleFirstWord.get(firstSpaceWord(normLine));
					if (bucket) {
						for (const p of bucket) {
							if (!tier72.has(p) && normLine.startsWith(p.normTitle) && normLine.length <= p.normTitle.length + 24) tier70.add(p);
						}
					}
				}
			}
			if (tier72.size > 0) return pickBestFromTier(tier72, false);
			if (tier70.size > 0) return pickBestFromTier(tier70, false);
		}
	}

	// Tier 60: slug token overlap via inverted index
	const slugParts = [r.title, r.localLabel ? extractSlugOrLabel(r.localLabel) : "", r.url ? extractSlugOrLabel(r.url) : "", rawArxiv ?? ""].filter(Boolean);
	const slugTokens = new Set(meaningfulTokens(normalizeMatchText(slugParts.join(" "))).filter((t) => !/^\d+$/u.test(t)));
	if (slugTokens.size >= 2) {
		const counts = new Map<PreparedRecord, { n: number; hasLong: boolean }>();
		for (const tok of slugTokens) {
			const bucket = index.byTitleToken.get(tok);
			if (!bucket) continue;
			const isLong = tok.length >= 6;
			for (const p of bucket) {
				const prev = counts.get(p);
				if (prev) {
					prev.n += 1;
					if (isLong) prev.hasLong = true;
				} else {
					counts.set(p, { n: 1, hasLong: isLong });
				}
			}
		}
		for (const [p, stat] of counts) {
			if (stat.n < 2) continue;
			const titleCov = stat.n / p.titleTokens.length;
			const slugCov = stat.n / slugTokens.size;
			if (
				(stat.n >= 4 && titleCov >= 0.7 && slugCov >= 0.65) ||
				(p.titleTokens.length >= 2 && p.titleTokens.length <= 4 && stat.hasLong && titleCov >= 0.75 && slugCov >= 0.75)
			) {
				hits.add(p);
			}
		}
		if (hits.size > 0) return pickBestFromTier(hits, false);
	}
	return null;
}

/** Oturum makbuzlarıyla tam metin okunduğu doğrulanan envanter kayıt kimliklerini saptar (makbuz başına en çok 1 en iyi eşleşme). */
export function detectFullTextRecordIds(inventory: ResearchInventory, receipts: CapturedReceipt[] | undefined): string[] {
	if (!Array.isArray(receipts) || receipts.length === 0 || !Array.isArray(inventory.records) || inventory.records.length === 0) return [];
	const relevant = receipts.filter((r) => {
		if (r.scope === "full_text") return true;
		if (r.toolName === "katip_science_database_search" && r.scope === "selected_passages") {
			const raw = asRecord(r.raw);
			if (raw?.source === "bioc") return raw.fullTextAvailable !== false;
			return r.artifact.kind === "sections" && r.artifact.sections.length > 0;
		}
		return false;
	});
	if (relevant.length === 0) return [];
	const index = buildRecordMatchIndex(inventory.records);
	const matchedIds = new Set<string>();
	for (const receipt of relevant) {
		const id = matchReceiptToRecordId(receipt, index);
		if (id) matchedIds.add(id);
	}
	return inventory.records.filter((rec) => matchedIds.has(rec.recordId)).map((rec) => rec.recordId);
}

function toExportRecord(rec: CanonicalRecord): ScrapeRecord {
	const extra = rec as CanonicalRecord & { volume?: string | null; issue?: string | null; pages?: string | null; type?: string | null; oaStatus?: string | null; oaLandingUrl?: string | null };
	const url = rec.url ?? rec.doiUrl ?? extra.oaLandingUrl ??
		(rec.pmid ? `https://pubmed.ncbi.nlm.nih.gov/${rec.pmid}/` : rec.arxivId ? `https://arxiv.org/abs/${rec.arxivId}` : null);
	const doiResolution =
		rec.doiResolution === "existing" || rec.doiResolution === "arxiv" || rec.doiResolution === "crossref" || rec.doiResolution === "openalex" || rec.doiResolution === "unresolved"
			? rec.doiResolution
			: undefined;
	return {
		title: rec.title, authors: rec.authors, year: rec.year, venue: rec.venue,
		volume: extra.volume ?? null, issue: extra.issue ?? null, pages: extra.pages ?? null,
		type: extra.type ?? (rec.preprintOfDoi ? "preprint" : null),
		doi: rec.doi, doiUrl: rec.doiUrl, arxivId: rec.arxivId, pmid: rec.pmid, pmcid: rec.pmcid,
		oaStatus: extra.oaStatus ?? null, abstract: rec.abstract, url, sources: rec.sources,
		preprintOfDoi: rec.preprintOfDoi, publishedVersionDoi: rec.publishedVersionDoi,
		...(doiResolution ? { doiResolution } : {}),
	};
}

function capReadFullTextIds(ids: readonly string[], judgment: QuickScanJudgment): string[] {
	const unique = [...new Set(ids)];
	if (unique.length <= MAX_READ_FULL_TEXT_IDS) return unique;
	const allowed = new Set(unique);
	const seen = new Set<string>();
	const prioritized: string[] = [];
	const pushIfAllowed = (id: string) => {
		if (!seen.has(id) && allowed.has(id) && prioritized.length < MAX_READ_FULL_TEXT_IDS) {
			seen.add(id);
			prioritized.push(id);
		}
	};
	for (const item of judgment.summaries) pushIfAllowed(item.recordId);
	for (const id of judgment.readFullTextIds ?? []) pushIfAllowed(id);
	for (const id of unique) pushIfAllowed(id);
	return prioritized;
}

export function reconcileQuickScanFullTextClaims(
	judgment: QuickScanJudgment,
	inventory: ResearchInventory,
	receipts: CapturedReceipt[] | undefined,
	strictReceipts: boolean,
): { judgment: QuickScanJudgment; verifiedFullTextIds: string[]; downgradedIds: string[]; warning?: string } {
	const byId = new Map((inventory.records ?? []).map((rec) => [rec.recordId, rec]));
	const explicitAbstractOnlyIds = new Set(
		judgment.summaries.filter((s) => s.readingDepth === "abstract_only").map((s) => s.recordId),
	);
	const verifiedIds = detectFullTextRecordIds(inventory, receipts).filter(
		(id) => byId.get(id)?.integrity !== "retracted" && !explicitAbstractOnlyIds.has(id),
	);
	if (!strictReceipts && (!Array.isArray(receipts) || receipts.length === 0)) {
		const merged = capReadFullTextIds(
			[...(judgment.readFullTextIds ?? []), ...verifiedIds].filter((id) => !explicitAbstractOnlyIds.has(id)),
			judgment,
		);
		return { judgment: merged.length > 0 ? { ...judgment, readFullTextIds: merged } : judgment, verifiedFullTextIds: merged, downgradedIds: [] };
	}
	const detectedSet = new Set(verifiedIds);
	const cappedVerifiedIds = capReadFullTextIds(verifiedIds, judgment);
	const claimed = new Set([
		...(judgment.readFullTextIds ?? []).filter((id) => !explicitAbstractOnlyIds.has(id)),
		...judgment.summaries.filter((s) => s.readingDepth === "full_text").map((s) => s.recordId),
	]);
	const downgradedIds = [...claimed].filter((id) => !detectedSet.has(id));
	const summaries = judgment.summaries.map((s) =>
		s.readingDepth === "full_text" && !detectedSet.has(s.recordId) ? { ...s, readingDepth: "abstract_only" as const } : s,
	);
	const warning = downgradedIds.length > 0 ? `Doğrulanamayan tam metin beyanları özet düzeyine (abstract_only) düşürüldü: ${downgradedIds.join(", ")}.` : undefined;
	return { judgment: { ...judgment, summaries, readFullTextIds: cappedVerifiedIds }, verifiedFullTextIds: cappedVerifiedIds, downgradedIds, warning };
}

function allocateQuickScanTargets(workspaceRoot: string, slug: string, overwrite: boolean, wantBib: boolean, wantJson: boolean) {
	const outputsDir = resolveWorkspacePath({ workspaceRoot, target: "outputs", label: "çıktı dizini" });
	const makeTarget = (file: string) => ({
		absolute: join(outputsDir.absolute, file),
		relative: `outputs/${file}`,
	});
	const resolveSet = (suffix: string) => ({
		finalTarget: makeTarget(`${slug}-hizli${suffix}.md`),
		provenanceTarget: makeTarget(`${slug}-hizli${suffix}.provenance.md`),
		bibTarget: wantBib ? makeTarget(`${slug}-hizli${suffix}.bib`) : undefined,
		jsonTarget: wantJson ? makeTarget(`${slug}-hizli${suffix}.json`) : undefined,
	});
	const anyExists = (t: ReturnType<typeof resolveSet>) =>
		existsSync(t.finalTarget.absolute) || existsSync(t.provenanceTarget.absolute) ||
		(t.bibTarget ? existsSync(t.bibTarget.absolute) : false) || (t.jsonTarget ? existsSync(t.jsonTarget.absolute) : false);
	const validateSet = (t: ReturnType<typeof resolveSet>) => ({
		finalTarget: resolveWorkspacePath({ workspaceRoot, target: t.finalTarget.relative, label: "hızlı tarama raporu" }),
		provenanceTarget: resolveWorkspacePath({ workspaceRoot, target: t.provenanceTarget.relative, label: "hızlı tarama kaynak kökeni" }),
		bibTarget: t.bibTarget ? resolveWorkspacePath({ workspaceRoot, target: t.bibTarget.relative, label: "hızlı tarama BibTeX" }) : undefined,
		jsonTarget: t.jsonTarget ? resolveWorkspacePath({ workspaceRoot, target: t.jsonTarget.relative, label: "hızlı tarama CSL-JSON" }) : undefined,
	});
	const base = resolveSet("");
	if (overwrite || !anyExists(base)) return validateSet(base);
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const cand = resolveSet(`-${suffix}`);
		if (!anyExists(cand)) return validateSet(cand);
	}
	return validateSet(base);
}

/** `/arastir` karar paketini doğrular, deterministik rapor/provenance ve isteğe bağlı ek çıktıları yazar. */
export function handleQuickScanPublish(input: {
	workspaceRoot: string; workspace: string; slug: string; judgment: unknown; fromPath?: boolean;
	webCoverage?: WebCoverageInput; overwrite?: boolean; date?: string; receipts?: CapturedReceipt[];
	strictReceipts?: boolean; saveToLibrary?: boolean; exportFormats?: readonly QuickScanExportFormat[];
}): QuickScanPublishOutcome {
	const slug = foldSlugText(input.slug).split("-").filter(Boolean).slice(0, 8).join("-");
	if (!slug || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(slug)) {
		return { ok: false, text: `Geçersiz slug: "${input.slug}".`, details: { error: "E_SLUG_INVALID" } };
	}

	let inventoryPath;
	try {
		inventoryPath = resolveWorkspacePath({ workspaceRoot: input.workspaceRoot, target: join("outputs", ".drafts", `${slug}-inventory.json`), label: "envanter dosyası", mustExist: true });
	} catch (error) {
		const message = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		return { ok: false, text: `${message} Önce \`katip_kesif_yurut\` ve \`katip_kimlik_uzlastir\` çalıştırın.`, details: { error: message } };
	}

	const inventory = readJsonFile(inventoryPath.absolute, { label: "envanter dosyası" }) as ResearchInventory;
	const channelStats: ChannelStat[] = Array.isArray(inventory.channelStats) ? [...inventory.channelStats] : [];
	const updateStat = (next: ChannelStat) => {
		const idx = channelStats.findIndex((item) => item.channel === next.channel);
		if (idx >= 0) channelStats[idx] = next; else channelStats.push(next);
	};

	if (input.webCoverage) {
		updateStat({ channel: "web_search", status: input.webCoverage.status, returned: input.webCoverage.returned ?? null, detail: input.webCoverage.detail ?? "" });
	} else {
		const rawWeb = inventory.runId
			? readChannelReceipts({ workspace: input.workspace, slug, runId: inventory.runId })
			: readChannelReceipts({ workspace: input.workspace, slug, since: inventory.createdAt });
		const webReceipts = rawWeb.filter((e) => (e.tool === "web_search" || e.source === "web_search") && (e.run === slug || e.run === null));
		if (webReceipts.length > 0) {
			const webOk = webReceipts.some((e) => e.status === "ok" || e.status === "empty");
			const webTotal = webReceipts.reduce((sum, e) => sum + (typeof e.results === "number" ? e.results : 0), 0);
			updateStat({ channel: "web_search", status: webOk ? (webTotal > 0 ? "ok" : "empty") : "error", returned: webTotal, detail: `${webReceipts.length} web araması` });
		}
	}

	const enrichedInventory: ResearchInventory = { ...inventory, channelStats };
	const validated = validateQuickScanJudgment(input.judgment, enrichedInventory);
	if (!validated.ok || !validated.value) {
		const saved = input.fromPath
			? null
			: savePendingPayload({
					workspaceRoot: input.workspaceRoot,
					slug,
					islem: "hizli_yayinla",
					payload: input.judgment,
					paramName: "judgmentPath",
				});
		const baseText = appendSchemaHint(validated.feedback, "hizli_yayinla");
		return {
			ok: false,
			text: saved ? `${baseText}\n\n${saved.hint}` : baseText,
			details: {
				error: "E_QUICK_SCAN_INVALID",
				validationErrors: validated.errors,
				...(saved ? { pendingPayloadPath: saved.path } : {}),
			},
		};
	}

	try {
		const strictReceipts = input.strictReceipts === true || Boolean(validated.value.directAnswerBlocks?.length);
		const reconciled = reconcileQuickScanFullTextClaims(validated.value, enrichedInventory, input.receipts, strictReceipts);
		const rendered = renderQuickScanReport({ inventory: enrichedInventory, judgment: reconciled.judgment, date: input.date });
		const formatSet = new Set((input.exportFormats ?? []).map((f) => String(f).trim().toLowerCase()).filter((f): f is QuickScanExportFormat => f === "bib" || f === "json"));
		const targets = allocateQuickScanTargets(input.workspaceRoot, slug, input.overwrite === true, formatSet.has("bib"), formatSet.has("json"));
		writeFileAtomicSync(targets.finalTarget.absolute, rendered.final);
		writeFileAtomicSync(targets.provenanceTarget.absolute, rendered.provenance);

		const scoreById = new Map(reconciled.judgment.scores.map((item) => [item.recordId, item.relevance]));
		const passingInventoryRecords = (enrichedInventory.records ?? [])
			.filter((rec) => (scoreById.get(rec.recordId) ?? 0) >= QUICK_SCAN_RELEVANCE_THRESHOLD && rec.integrity !== "retracted")
			.sort((a, b) => (scoreById.get(b.recordId) ?? 0) - (scoreById.get(a.recordId) ?? 0));
		const exportRecords = passingInventoryRecords.map(toExportRecord);

		let bibPath: string | undefined;
		let jsonPath: string | undefined;
		if (targets.bibTarget) { writeFileAtomicSync(targets.bibTarget.absolute, serializeScrapeBibtex(exportRecords)); bibPath = targets.bibTarget.relative; }
		if (targets.jsonTarget) { writeFileAtomicSync(targets.jsonTarget.absolute, serializeScrapeCslJson(exportRecords)); jsonPath = targets.jsonTarget.relative; }

		let librarySavedCount: number | undefined;
		let libraryPath: string | undefined;
		const extraWarnings: string[] = reconciled.warning ? [reconciled.warning] : [];
		if (input.saveToLibrary !== false) {
			try {
				if (exportRecords.length > 0) {
					const libraryRecords = exportRecords.map((exp, idx) => ({
						...exp,
						integrity: passingInventoryRecords[idx]?.integrity,
					}));
					const libResult = upsertRecordsToLibrary({ workspace: input.workspace, records: libraryRecords });
					librarySavedCount = libResult.added + libResult.updated;
					libraryPath = libResult.libraryPath;
				} else {
					librarySavedCount = 0;
				}
			} catch (error) {
				extraWarnings.push(`Kaynak kütüphanesine kayıt başarısız oldu: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		const finalUri = pathToFileURL(targets.finalTarget.absolute).href;
		const provenanceUri = pathToFileURL(targets.provenanceTarget.absolute).href;
		const verificationNotes = rendered.verificationNotes ?? [];
		const passingIdSet = new Set(passingInventoryRecords.map((rec) => rec.recordId));
		const belowThresholdFullTextIds = reconciled.verifiedFullTextIds.filter((id) => !passingIdSet.has(id));
		const lines = [
			`Hızlı tarama yayınlandı (${rendered.verificationStatus}):`,
			`- Rapor: ${targets.finalTarget.relative} (${finalUri})`,
			`- Kaynak kökeni: ${targets.provenanceTarget.relative} (${provenanceUri})`,
			`- Ham kayıt: ${rendered.stats.rawCount} · Tekil çalışma: ${rendered.stats.uniqueCount} · Eşik üstü (≥85): ${rendered.stats.passingCount} · Listelenen: ${rendered.stats.displayedCount} · Tam metin okunan: ${rendered.stats.fullTextCount ?? reconciled.verifiedFullTextIds.length}`,
		];
		if (verificationNotes.length > 0) lines.push(`- Doğrulama notları: ${verificationNotes.join(" | ")}`);
		if (belowThresholdFullTextIds.length > 0) {
			lines.push(`- Eşik altı tam metin notu: ${belowThresholdFullTextIds.join(", ")} tam metinden okundu ancak eşik (≥${QUICK_SCAN_RELEVANCE_THRESHOLD}) altında/dışlandı; bulgularını eşik üstü kaynaklara atfetmeyin.`);
		}
		if (reconciled.warning) lines.push(`- Tam metin doğrulama uyarısı: ${reconciled.warning}`);
		if (bibPath) lines.push(`- BibTeX: ${bibPath}`);
		if (jsonPath) lines.push(`- CSL-JSON: ${jsonPath}`);
		if (librarySavedCount !== undefined) lines.push(`- Kaynak kütüphanesi: ${librarySavedCount} kayıt güncellendi/eklendi${libraryPath ? ` (${libraryPath})` : ""}`);
		if (rendered.lint.warnings.length > 0) lines.push(`- Linter notları (${rendered.lint.warnings.length}): ${rendered.lint.warnings.map((w) => w.message).join("; ")}`);
		lines.push(
			"",
			`Son yanıtında kullanıcıya yalnızca başlık listesi vermek yerine sorusunu doğrudan, anlaşılır ve akıcı Türkçeyle açıkla; okunan çalışmalardan elde edilen somut bulguları, koşulları ve sınırlılıkları özetle. Sona "/docx ...", "/derinarastir ..." veya "/literatur ..." gibi sonraki adım komut listesi ekleme; KATIP arayüzü bunları otomatik gösterir.`,
		);

		clearPendingPayload({ workspaceRoot: input.workspaceRoot, slug, islem: "hizli_yayinla" });
		return {
			ok: true,
			text: lines.join("\n"),
			details: {
				slug, finalPath: targets.finalTarget.relative, provenancePath: targets.provenanceTarget.relative,
				finalUri, provenanceUri, digest: rendered.digest, verificationStatus: rendered.verificationStatus,
				verificationNotes,
				stats: rendered.stats, lint: rendered.lint, verifiedFullTextIds: reconciled.verifiedFullTextIds,
				...(reconciled.downgradedIds.length > 0 ? { downgradedFullTextIds: reconciled.downgradedIds } : {}),
				...(extraWarnings.length > 0 ? { warnings: extraWarnings } : {}),
				...(bibPath ? { bibPath } : {}), ...(jsonPath ? { jsonPath } : {}),
				...(librarySavedCount !== undefined ? { librarySavedCount, ...(libraryPath ? { libraryPath } : {}) } : {}),
			},
		};
	} catch (error) {
		const rawMessage = error instanceof ResearchError ? `${error.code}: ${error.message}` : String(error);
		const isInternalQuickScan =
			(error instanceof ResearchError && error.code === "E_QUICK_SCAN_INVALID") ||
			rawMessage.includes("E_QUICK_SCAN_INVALID");
		const message = isInternalQuickScan ? `[motor iç adımı: hizli_yayinla] ${rawMessage}` : rawMessage;
		return { ok: false, text: message, details: { error: message } };
	}
}
