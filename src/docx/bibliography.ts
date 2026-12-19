import { foldTurkish, normalizeArxivId, normalizeDoi, normalizePmid } from "../../scripts/lib/research/identity.mjs";
import type { DocxBlock, DocxSection, DocxSource } from "./types.js";

export const BIBLIOGRAPHY_TITLE_RE = /^(?:kaynak(?:ça|ca|lar)|references)$/iu;
const EMPTY_BIB_PLACEHOLDER_RE = /^(?:kayıtlı kaynak yok|kaynak bulunmamaktadır|no references)\.?$/iu;
const SPECIAL_BIB_SEGMENT_RE = /^(?:https?:\/\/|doi:|arxiv:|pmid:|\d{4}$|bütünlük:|\(yerel kaynak:)/iu;
const LEADING_INDEX_RE = /^(?:\[\d+\]|\d+\.)\s+/u;
const BRACKET_RECORD_ID_RE = /(?:^|\s)\[(R\d+|s-[a-z0-9-]+)\]/iu;
const PREFIX_RECORD_ID_RE = /^(R\d+|s-[a-z0-9-]+)\s*[:—-]\s*/iu;
const LEADING_DASH_RE = /^—\s*/u;
const DOI_PREFIX_RE = /^doi:/iu;
const ARXIV_PREFIX_RE = /^arxiv:/iu;
const PMID_PREFIX_RE = /^pmid:/iu;
const HTTP_PREFIX_RE = /^https?:\/\//iu;
const YEAR_ONLY_RE = /^\d{4}$/u;
const INTEGRITY_PREFIX_RE = /^bütünlük:/iu;
const PAREN_YEAR_RE = /\((\d{4})[a-z]?\)/u;
const INLINE_URL_RE = /https?:\/\/[^\s<>]+/iu;
const INLINE_DOI_RE = /(?:doi\.org\/|doi:\s*)(10\.\S+?)[.,;)\]]?(?:\s|$)/iu;
const INLINE_ARXIV_RE = /\barXiv:\s*([^\s.,;)\]]+)/iu;
const INLINE_PMID_RE = /\bPMID:\s*(\d{5,9})\b/iu;
const TRAILING_PUNCT_RE = /[.,;)\]]+$/u;
const NON_ALNUM_SPACE_RE = /[^\p{L}\p{N}\s]/gu;
const MULTI_SPACE_RE = /\s+/gu;
const TRAILING_SLASH_RE = /\/+$/u;

const normUrl = (raw: string): string => raw.trim().replace(TRAILING_SLASH_RE, "").toLowerCase();
const normTitleKey = (raw: string): string =>
	foldTurkish(raw).replace(NON_ALNUM_SPACE_RE, " ").replace(MULTI_SPACE_RE, " ").trim();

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
		if (/^\[\d+\]\s+/u.test(text)) {
			paraItems.push(...text.split(/\s+(?=\[\d+\]\s+)/u).map((s) => s.trim()).filter(Boolean));
		} else {
			paraItems.push(text);
		}
	}
	return paraItems;
}

function parseBibItemWithHint(rawItem: string, idx: number): { source: DocxSource; explicitRecordId: string | null } {
	const item = rawItem.trim().replace(LEADING_INDEX_RE, "");
	const explicitRecordId =
		BRACKET_RECORD_ID_RE.exec(item)?.[1] ??
		PREFIX_RECORD_ID_RE.exec(item)?.[1] ?? null;
	const segments = LEADING_DASH_RE.test(item)
		? ["", ...item.replace(LEADING_DASH_RE, "").split(" — ").map((s) => s.trim())]
		: item.split(" — ").map((s) => s.trim());
	const single = segments.length === 1;
	const firstSeg = (segments[0] ?? "").trim();
	const firstIsTitle = firstSeg.length > 0 && !SPECIAL_BIB_SEGMENT_RE.test(firstSeg);
	const doiSeg = segments.find((s) => DOI_PREFIX_RE.test(s));
	const arxivSeg = segments.find((s) => ARXIV_PREFIX_RE.test(s));
	const pmidSeg = segments.find((s) => PMID_PREFIX_RE.test(s));
	const urlSeg = segments.find((s) => HTTP_PREFIX_RE.test(s));
	const yearSeg = segments.find((s) => YEAR_ONLY_RE.test(s)) ?? (single ? PAREN_YEAR_RE.exec(item)?.[1] : undefined);
	const integritySeg = segments.find((s) => INTEGRITY_PREFIX_RE.test(s));
	const otherSegs = (firstIsTitle ? segments.slice(1) : segments).filter((s) => s.length > 0 && !SPECIAL_BIB_SEGMENT_RE.test(s));
	const url = urlSeg ?? (single ? INLINE_URL_RE.exec(item)?.[0]?.replace(TRAILING_PUNCT_RE, "") : undefined) ?? null;
	const doi = doiSeg
		? doiSeg.replace(DOI_PREFIX_RE, "").trim()
		: ((single ? INLINE_DOI_RE.exec(item)?.[1] : undefined) ?? normalizeDoi(url) ?? null);
	const arxivId = arxivSeg
		? arxivSeg.replace(ARXIV_PREFIX_RE, "").trim()
		: ((single ? INLINE_ARXIV_RE.exec(item)?.[1] : undefined) ?? normalizeArxivId(url) ?? null);
	const pmid = pmidSeg
		? pmidSeg.replace(PMID_PREFIX_RE, "").trim()
		: ((single ? INLINE_PMID_RE.exec(item)?.[1] : undefined) ?? normalizePmid(url) ?? null);

	return {
		explicitRecordId,
		source: {
			index: idx + 1,
			id: explicitRecordId ?? `R${idx + 1}`,
			citekey: `ref${idx + 1}`,
			title: firstIsTitle ? firstSeg : "",
			authors: otherSegs[0] ? [otherSegs[0]] : [],
			year: yearSeg ? Number.parseInt(yearSeg, 10) : null,
			venue: otherSegs[1] ?? null,
			doi,
			arxivId,
			pmid,
			url,
			integrity: integritySeg ? integritySeg.replace(INTEGRITY_PREFIX_RE, "").trim() : "unknown",
			channel: null,
		},
	};
}

interface NormalizedIds {
	doi: string | undefined;
	pmid: string | undefined;
	arxiv: string | undefined;
}

interface PoolIndex {
	byDoi: Map<string, DocxSource>;
	byPmid: Map<string, DocxSource>;
	byArxiv: Map<string, DocxSource>;
	byUrl: Map<string, DocxSource>;
	byId: Map<string, DocxSource>;
	byTitle: Map<string, DocxSource[]>;
	longTitles: Array<{ key: string; source: DocxSource }>;
	idsBySource: Map<DocxSource, NormalizedIds>;
}

function extractSourceIds(source: DocxSource): NormalizedIds {
	return {
		doi: normalizeDoi(source.doi) ?? normalizeDoi(source.url),
		pmid: normalizePmid(source.pmid) ?? normalizePmid(source.url),
		arxiv: normalizeArxivId(source.arxivId) ?? normalizeArxivId(source.url),
	};
}

function hasConflictingIds(a: NormalizedIds, b: NormalizedIds): boolean {
	return Boolean(
		(a.doi && b.doi && a.doi !== b.doi) ||
		(a.pmid && b.pmid && a.pmid !== b.pmid) ||
		(a.arxiv && b.arxiv && a.arxiv !== b.arxiv),
	);
}

function isSubstringTitleMatch(titleKey: string, candidateKey: string): boolean {
	if (titleKey.length < 12 || candidateKey.length < 12) return false;
	if (titleKey.length > candidateKey.length) {
		if (!(` ${titleKey} `).includes(` ${candidateKey} `)) return false;
		const ratio = candidateKey.length / titleKey.length;
		if (ratio >= 0.7) return true;
		const words = candidateKey.split(" ").length;
		if (words >= 4 && candidateKey.length >= 24) return true;
		return titleKey.startsWith(`${candidateKey} `) && ratio >= 0.5;
	}
	if (!candidateKey.startsWith(`${titleKey} `)) return false;
	const ratio = titleKey.length / candidateKey.length;
	return ratio >= 0.5 || (titleKey.split(" ").length >= 4 && titleKey.length >= 24);
}

function buildPoolIndex(pool: DocxSource[]): PoolIndex {
	const byDoi = new Map<string, DocxSource>();
	const byPmid = new Map<string, DocxSource>();
	const byArxiv = new Map<string, DocxSource>();
	const byUrl = new Map<string, DocxSource>();
	const byId = new Map<string, DocxSource>();
	const byTitle = new Map<string, DocxSource[]>();
	const longTitles: Array<{ key: string; source: DocxSource }> = [];
	const idsBySource = new Map<DocxSource, NormalizedIds>();

	for (const r of pool) {
		const ids = extractSourceIds(r);
		idsBySource.set(r, ids);
		if (ids.doi && !byDoi.has(ids.doi)) byDoi.set(ids.doi, r);
		if (ids.pmid && !byPmid.has(ids.pmid)) byPmid.set(ids.pmid, r);
		if (ids.arxiv && !byArxiv.has(ids.arxiv)) byArxiv.set(ids.arxiv, r);
		if (r.url !== null) {
			const u = normUrl(r.url);
			if (u && !byUrl.has(u)) byUrl.set(u, r);
		}
		const idLow = r.id.toLowerCase();
		if (idLow && !byId.has(idLow)) byId.set(idLow, r);
		const ckLow = r.citekey.toLowerCase();
		if (ckLow && !byId.has(ckLow)) byId.set(ckLow, r);
		const tk = normTitleKey(r.title);
		if (tk.length > 0) {
			const bucket = byTitle.get(tk);
			if (bucket) bucket.push(r);
			else byTitle.set(tk, [r]);
			if (tk.length >= 12) longTitles.push({ key: tk, source: r });
		}
	}
	return { byDoi, byPmid, byArxiv, byUrl, byId, byTitle, longTitles, idsBySource };
}

function matchPoolSourceIndexed(
	entry: DocxSource,
	explicitRecordId: string | null,
	index: PoolIndex,
): DocxSource | undefined {
	const entryIds = extractSourceIds(entry);
	const idsOk = (r: DocxSource) => !hasConflictingIds(entryIds, index.idsBySource.get(r) ?? extractSourceIds(r));
	if (entryIds.doi) {
		const hit = index.byDoi.get(entryIds.doi);
		if (hit && idsOk(hit)) return hit;
	}
	if (entryIds.pmid) {
		const hit = index.byPmid.get(entryIds.pmid);
		if (hit && idsOk(hit)) return hit;
	}
	if (entryIds.arxiv) {
		const hit = index.byArxiv.get(entryIds.arxiv);
		if (hit && idsOk(hit)) return hit;
	}
	if (entry.url) {
		const hit = index.byUrl.get(normUrl(entry.url));
		if (hit && idsOk(hit)) return hit;
	}
	if (explicitRecordId) {
		const hit = index.byId.get(explicitRecordId.toLowerCase());
		if (hit && idsOk(hit)) return hit;
	}
	const titleKey = normTitleKey(entry.title);
	if (!titleKey) return undefined;
	const yearOk = (r: DocxSource) => entry.year === null || r.year === null || r.year === entry.year;
	const exactBucket = index.byTitle.get(titleKey);
	if (exactBucket) {
		for (const r of exactBucket) {
			if (yearOk(r) && idsOk(r)) return r;
		}
	}
	if (titleKey.length >= 12) {
		let best: { source: DocxSource; overlap: number; ratio: number } | undefined;
		for (const item of index.longTitles) {
			if (!yearOk(item.source) || !idsOk(item.source)) continue;
			if (!isSubstringTitleMatch(titleKey, item.key)) continue;
			const overlap = Math.min(titleKey.length, item.key.length);
			const ratio = overlap / Math.max(titleKey.length, item.key.length);
			if (!best || overlap > best.overlap || (overlap === best.overlap && ratio > best.ratio)) {
				best = { source: item.source, overlap, ratio };
			}
		}
		if (best) return best.source;
	}
	return undefined;
}

function optStr(a?: string | null, b?: string | null): string | undefined {
	const va = typeof a === "string" && a.trim() ? a.trim() : undefined;
	const vb = typeof b === "string" && b.trim() ? b.trim() : undefined;
	return va ?? vb;
}

function mergeEnrichedSource(parsed: DocxSource, matched: DocxSource): DocxSource {
	const type = optStr(matched.type, parsed.type);
	const genre = optStr(matched.genre, parsed.genre);
	const publisher = optStr(matched.publisher, parsed.publisher);
	const publisherPlace = optStr(matched.publisherPlace, parsed.publisherPlace);
	const edition = optStr(matched.edition, parsed.edition);
	const volume = optStr(matched.volume, parsed.volume);
	const issue = optStr(matched.issue, parsed.issue);
	const pages = optStr(matched.pages, parsed.pages);
	return {
		index: parsed.index,
		id: matched.id || parsed.id,
		citekey: parsed.citekey,
		title: matched.title.trim() || parsed.title,
		authors: matched.authors.length > 0 ? matched.authors : parsed.authors,
		year: matched.year ?? parsed.year,
		venue: matched.venue?.trim() ? matched.venue : parsed.venue,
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
	const items = extractBibliographyItems(bibSec);
	if (items.length === 0) return [];
	const index = enrichmentPool.length > 0 ? buildPoolIndex(enrichmentPool) : null;
	return items.map((item, idx) => {
		const { source, explicitRecordId } = parseBibItemWithHint(item, idx);
		const matched = index ? matchPoolSourceIndexed(source, explicitRecordId, index) : undefined;
		return matched ? mergeEnrichedSource(source, matched) : source;
	});
}
