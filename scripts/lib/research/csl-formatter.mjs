// Gerçek CSL işlemcisi (@citation-js/core + @citation-js/plugin-csl) tabanlı
// çevrimdışı atıf ve kaynakça biçimlendiricisi (APA 7, İSNAD 2, IEEE, numeric, Vancouver).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { foldTurkish, normalizeDoi } from "./identity.mjs";
import { ResearchError } from "./workspace.mjs";

export const CSL_STYLES = Object.freeze(["apa", "isnad", "ieee", "numeric", "vancouver"]);
export const DEFAULT_CSL_LOCALE = "tr-TR";
export const SUPPORTED_CSL_LOCALES = Object.freeze(["tr-TR", "en-US"]);

const STYLE_ALIASES = new Map([
	["apa", "apa"], ["apa7", "apa"], ["apa-7", "apa"], ["apa-7th", "apa"],
	["isnad", "isnad"], ["isnad2", "isnad"], ["isnad-2", "isnad"],
	["isnad-metinici", "isnad"], ["isnad-metin-ici", "isnad"], ["isnad-author-date", "isnad"],
	["ieee", "ieee"],
	["numeric", "numeric"], ["num", "numeric"], ["number", "numeric"], ["sayisal", "numeric"],
	["vancouver", "vancouver"], ["vancover", "vancouver"], ["kaeu", "vancouver"],
]);

const BUNDLED_STYLE_TEMPLATES = Object.freeze({
	apa: { name: "katip-apa", file: "apa.csl" },
	isnad: { name: "katip-isnad", file: "isnad.csl" },
	ieee: { name: "katip-ieee", file: "ieee.csl" },
	vancouver: { name: "katip-vancouver", file: "vancouver.csl" },
});

const BUNDLED_LOCALE_FILES = Object.freeze({
	"tr-TR": "locales-tr-TR.xml",
	"en-US": "locales-en-US.xml",
});

const VALID_CSL_TYPES = new Set([
	"article", "article-journal", "article-magazine", "article-newspaper", "bill", "book",
	"broadcast", "chapter", "classic", "collection", "dataset", "document", "entry",
	"entry-dictionary", "entry-encyclopedia", "event", "figure", "graphic", "hearing",
	"interview", "legal_case", "legislation", "manuscript", "map", "motion_picture",
	"musical_score", "pamphlet", "paper-conference", "patent", "performance", "periodical",
	"personal_communication", "post", "post-weblog", "regulation", "report", "review",
	"review-book", "software", "song", "speech", "standard", "thesis", "treaty", "webpage",
]);

const CORPORATE_AUTHOR_RE =
	/(?<![\p{L}\p{N}_])(organization|organisation|consortium|collaboration|group|institute|university|ministry|association|committee|society|council|department|center|centre|agency|foundation|network|project|team|board|commission|authority|bank|bureau|academy|kurumu|bakanlığı|üniversitesi|derneği|grubu|enstitüsü|komisyonu|merkezi|vakfı|başkanlığı|müdürlüğü|teşkilatı|örgütü|birliği|meclisi|kurulu|tübitak|yök|tüik|who|unesco|oecd|unicef|ieee|acm)(?![\p{L}\p{N}_])/iu;

const NAME_PARTICLES = new Set([
	"van", "von", "de", "del", "della", "der", "den", "la", "le", "les",
	"da", "das", "do", "dos", "di", "du", "ter", "ten", "te", "al", "el", "bin", "ibn",
]);

const HTML_ENTITY_MAP = {
	"&amp;": "&", "&#38;": "&", "&lt;": "<", "&#60;": "<", "&gt;": ">", "&#62;": ">",
	"&quot;": '"', "&#34;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'",
	"&nbsp;": " ", "&#160;": " ", "&#8211;": "\u2013", "&ndash;": "\u2013",
	"&#8212;": "\u2014", "&mdash;": "\u2014",
};

const PUBLISHER_PRIMARY_TYPES = new Set(["thesis", "book", "report"]);
const NEED_COLLAPSE_WS_RE = /[^\S ]| {2}/u;
const WS_MULTI_RE = /\s+/gu;
const WS_SPLIT_RE = /\s+/u;
const YEAR_4_RE = /\b(\d{4})\b/u;
const INITIALS_TOKEN_RE = /^(?:[A-ZÇĞİÖŞÜ]\.?){1,3}$/u;
const STYLE_SEP_RE = /[\s_]+/gu;
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/u;
const PAGE_DASH_RE = /--+/gu;
const PAGE_DUP_RE = /^([^\s\u2013-]+)[\u2013-]\1$/u;
const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/giu;
const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash);|&#(?:38|60|62|34|39|160|8211|8212|x27);/giu;
const TYPE_CONF_RE = /(inproceedings|proceedings|conference|symposium|workshop|meeting\s*paper|speech)/u;
const TYPE_THESIS_RE = /(?:(?<![\p{L}\p{N}_])(?:thesis|tezi?)(?![\p{L}\p{N}_])|phdthesis|mastersthesis|dissertation|yuksek lisans|tipta uzmanlik|doktora)/u;
const TYPE_CASE_REVIEW_RE = /(case[\s-]*report|book[\s-]*review|review[\s-]*book)/u;
const TYPE_CHAPTER_RE = /(book-chapter|incollection|inbook|chapter)/u;
const TYPE_BOOK_RE = /(book|monograph)/u;
const TYPE_PREPRINT_RE = /(preprint|posted-content|working[\s-]*paper)/u;
const TYPE_REPORT_RE = /(report|techreport|trial|interventional|observational)/u;
const TYPE_WEB_RE = /(webpage|website|online)/u;
const TYPE_ARTICLE_RE = /(article|journal|review|editorial|letter|makale|derleme)/u;
const VENUE_CONF_RE = /(proceedings|conference|symposium|workshop|kongre|sempozyum|konferans)/u;
const VENUE_YOK_RE = /(yök\s*tez|yoktez)/u;
const VENUE_ZENODO_RE = /(zenodo|datacite)/u;

const CSL_LRU_LIMIT = 2048;
const clusterLru = new Map();
const singleRefLru = new Map();
let cslRuntime = null;

function lruGet(cache, key) {
	const hit = cache.get(key);
	if (hit === undefined) return undefined;
	cache.delete(key);
	cache.set(key, hit);
	return hit;
}

function lruSet(cache, key, value) {
	if (cache.has(key)) {
		cache.delete(key);
	} else if (cache.size >= CSL_LRU_LIMIT) {
		cache.delete(cache.keys().next().value);
	}
	cache.set(key, value);
}

function ensureCslAssetsRegistered(style, locale) {
	if (!cslRuntime) {
		const requireFromHere = createRequire(import.meta.url);
		const { plugins } = requireFromHere("@citation-js/core");
		requireFromHere("@citation-js/plugin-csl");
		const config = plugins.config.get("@csl");
		if (!config?.styles || !config?.locales) {
			throw new ResearchError("E_CSL_INIT", "@citation-js/plugin-csl yapılandırması yüklenemedi.");
		}
		cslRuntime = {
			outputFormat: plugins.output.format.bind(plugins.output),
			config,
			cslDir: join(import.meta.dirname, "csl"),
			loadedStyles: new Set(),
			loadedLocales: new Set(),
		};
	}
	const styleKey = style === "numeric" ? "apa" : style;
	const styleSpec = BUNDLED_STYLE_TEMPLATES[styleKey];
	if (styleSpec && !cslRuntime.loadedStyles.has(styleKey)) {
		if (!cslRuntime.config.styles.has(styleSpec.name)) {
			cslRuntime.config.styles.add(styleSpec.name, readFileSync(join(cslRuntime.cslDir, styleSpec.file), "utf8"));
		}
		cslRuntime.loadedStyles.add(styleKey);
	}
	const localeFile = BUNDLED_LOCALE_FILES[locale];
	if (localeFile && !cslRuntime.loadedLocales.has(locale)) {
		const xml = readFileSync(join(cslRuntime.cslDir, localeFile), "utf8");
		cslRuntime.config.locales.add(locale, xml);
		const shortLang = locale.split("-")[0];
		if (shortLang && !cslRuntime.config.locales.has(shortLang)) cslRuntime.config.locales.add(shortLang, xml);
		cslRuntime.loadedLocales.add(locale);
	}
	return cslRuntime;
}

function cleanString(value) {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

function parseYear(value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 3000) return value;
	if (typeof value !== "string") return null;
	const match = YEAR_4_RE.exec(value);
	if (!match) return null;
	const year = Number.parseInt(match[1], 10);
	return year >= 1000 && year <= 3000 ? year : null;
}

function isInitialsToken(token) {
	return INITIALS_TOKEN_RE.test(token);
}

/** Atıf stili adını kanonik CSL stiline (`apa` | `isnad` | `ieee` | `numeric` | `vancouver`) normalleştirir. */
export function normalizeCitationStyle(raw, fallback = "apa") {
	if (raw === null || raw === undefined || String(raw).trim() === "") {
		return STYLE_ALIASES.get(String(fallback).trim().toLowerCase()) ?? "apa";
	}
	const key = foldTurkish(String(raw)).trim().toLowerCase().replace(STYLE_SEP_RE, "-");
	const matched = STYLE_ALIASES.get(key);
	if (matched) return matched;
	throw new ResearchError(
		"E_CSL_STYLE_UNSUPPORTED",
		`Desteklenmeyen atıf stili: "${String(raw)}". Desteklenen stiller: ${CSL_STYLES.join(", ")}.`,
	);
}

/** CSL yerel kodunu (`tr-TR` | `en-US`) normalleştirir. */
export function normalizeCslLocale(raw) {
	const cleaned = cleanString(raw);
	if (!cleaned) return DEFAULT_CSL_LOCALE;
	const lower = cleaned.toLowerCase().replace(/_/gu, "-");
	if (lower === "en" || lower.startsWith("en-")) return "en-US";
	if (lower === "tr" || lower.startsWith("tr-")) return "tr-TR";
	return DEFAULT_CSL_LOCALE;
}

/** Yazar adını (`Soyad, Ad`, `Ad Soyad`, kurumsal/literal veya CSL nesnesi) CSL-JSON adına çevirir. */
export function parseCslAuthorName(raw) {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const literal = cleanString(raw.literal);
		if (literal) return { literal };
		const family = cleanString(raw.family);
		const given = cleanString(raw.given);
		if (family && given) return { family, given };
		if (family) return { family };
		if (given) return { literal: given };
		const name = cleanString(raw.name);
		return name ? parseCslAuthorName(name) : null;
	}

	const text = cleanString(raw);
	if (!text) return null;
	if (CORPORATE_AUTHOR_RE.test(text)) return { literal: text };

	const commaIdx = text.indexOf(",");
	if (commaIdx !== -1) {
		const family = text.slice(0, commaIdx).trim();
		const given = text.slice(commaIdx + 1).trim();
		return family && given ? { family, given } : { literal: family || given || text };
	}

	const parts = text.split(WS_SPLIT_RE).filter(Boolean);
	if (parts.length <= 1 || parts.length > 5) return { literal: text };

	const [first, last] = [parts[0], parts[parts.length - 1]];
	if (parts.length === 2 && isInitialsToken(last) && !isInitialsToken(first) && first.length >= 2) {
		return { family: first, given: last };
	}

	let familyStart = parts.length - 1;
	while (familyStart > 1 && NAME_PARTICLES.has(parts[familyStart - 1].toLowerCase())) {
		familyStart -= 1;
	}
	const given = parts.slice(0, familyStart).join(" ");
	const family = parts.slice(familyStart).join(" ");
	return family && given ? { family, given } : { literal: text };
}

const PREPRINT_VENUE_RE =
	/(biorxiv|medrxiv|arxiv|chemrxiv|eartharxiv|osf|psyarxiv|socarxiv|research\s*square|ssrn|preprints\.org)/u;

function inferCslType(record) {
	const rawType = cleanString(record?.type)?.toLowerCase() ?? "";
	const venue = cleanString(record?.venue ?? record?.journal ?? record?.["container-title"])?.toLowerCase() ?? "";
	const hasJournalContext = Boolean(venue || cleanString(record?.volume) || cleanString(record?.issue ?? record?.number) || cleanString(record?.page ?? record?.pages));

	// BibTeX `@article` and OpenAlex `article`/`review` represent journal articles,
	// whereas CSL `article` is a generic/preprint article and CSL `review` is a book review.
	if (rawType === "article") {
		if (record?.isPreprint === true || PREPRINT_VENUE_RE.test(venue)) return "article";
		return hasJournalContext ? "article-journal" : "article";
	}
	if (rawType === "review" && !cleanString(record?.["reviewed-title"])) {
		if (record?.isPreprint === true || PREPRINT_VENUE_RE.test(venue)) return "article";
		return "article-journal";
	}
	if (rawType && VALID_CSL_TYPES.has(rawType)) return rawType;

	if (rawType) {
		const foldedType = foldTurkish(rawType);
		if (TYPE_CONF_RE.test(foldedType)) return "paper-conference";
		if (TYPE_THESIS_RE.test(foldedType)) return "thesis";
		if (foldedType.includes("dataset")) return "dataset";
		if (foldedType.includes("software")) return "software";
		if (TYPE_CASE_REVIEW_RE.test(foldedType)) return "article-journal";
		if (TYPE_CHAPTER_RE.test(foldedType)) return "chapter";
		if (TYPE_BOOK_RE.test(foldedType)) return "book";
		if (TYPE_PREPRINT_RE.test(foldedType)) return "article";
		if (TYPE_REPORT_RE.test(foldedType)) return "report";
		if (TYPE_WEB_RE.test(foldedType)) return "webpage";
		if (TYPE_ARTICLE_RE.test(foldedType)) return "article-journal";
	}
	if (venue) {
		if (VENUE_CONF_RE.test(venue)) return "paper-conference";
		if (PREPRINT_VENUE_RE.test(venue)) return "article";
		if (VENUE_YOK_RE.test(venue)) return "thesis";
		if (venue.includes("clinicaltrials")) return "report";
		if (VENUE_ZENODO_RE.test(venue)) return "document";
		return "article-journal";
	}
	return "document";
}

function extractIssued(record) {
	const existing = record?.issued;
	if (existing && typeof existing === "object" && !Array.isArray(existing)) {
		const parts = existing["date-parts"];
		if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0 && parts[0][0] != null) return existing;
		const fromRaw = parseYear(existing.raw ?? existing.literal);
		if (fromRaw !== null) return { "date-parts": [[fromRaw]] };
	}
	const year = parseYear(record?.year);
	return year !== null ? { "date-parts": [[year]] } : null;
}

function extractAccessed(record) {
	const raw = record?.accessed;
	if (!raw) return null;
	if (typeof raw === "object" && !Array.isArray(raw)) {
		const parts = raw["date-parts"];
		if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0 && parts[0][0] != null) return raw;
		const literal = cleanString(raw.raw ?? raw.literal);
		return literal ? { raw: literal } : null;
	}
	const text = cleanString(raw);
	if (!text) return null;
	const isoMatch = ISO_DATE_RE.exec(text);
	if (isoMatch) {
		const parts = [Number.parseInt(isoMatch[1], 10), Number.parseInt(isoMatch[2], 10)];
		if (isoMatch[3]) parts.push(Number.parseInt(isoMatch[3], 10));
		return { "date-parts": [parts] };
	}
	return { raw: text };
}

/** KATIP kaydını veya kısmi CSL nesnesini geçerli CSL-JSON öğesine dönüştürür. */
export function recordToCslItem(record, id) {
	const rec = record && typeof record === "object" ? record : {};
	const resolvedId =
		cleanString(id) ?? cleanString(rec.id) ?? cleanString(rec.citekey) ?? cleanString(rec["citation-key"]) ?? "ref-1";

	const item = {
		id: resolvedId,
		type: inferCslType(rec),
		title: cleanString(rec.title) ?? "(Başlıksız kayıt)",
	};

	const rawAuthors = Array.isArray(rec.author) ? rec.author : Array.isArray(rec.authors) ? rec.authors : [];
	const authors = rawAuthors.map(parseCslAuthorName).filter(Boolean);
	if (authors.length > 0) item.author = authors;

	const issued = extractIssued(rec);
	if (issued) item.issued = issued;

	const accessed = extractAccessed(rec);
	if (accessed) item.accessed = accessed;

	const containerTitle = cleanString(rec["container-title"] ?? rec.venue ?? rec.journal ?? rec["collection-title"]);
	const publisher = cleanString(rec.publisher);
	if (PUBLISHER_PRIMARY_TYPES.has(item.type)) {
		const resolvedPublisher = publisher ?? containerTitle;
		if (resolvedPublisher) item.publisher = resolvedPublisher;
		const explicitContainer = cleanString(rec["container-title"] ?? rec["collection-title"]);
		if (explicitContainer && explicitContainer !== resolvedPublisher) {
			item["container-title"] = explicitContainer;
		}
	} else {
		if (containerTitle) item["container-title"] = containerTitle;
		if (publisher) item.publisher = publisher;
	}

	const publisherPlace = cleanString(rec["publisher-place"] ?? rec.publisherPlace);
	if (publisherPlace) item["publisher-place"] = publisherPlace;

	const edition = cleanString(rec.edition);
	if (edition) item.edition = edition;

	const genre = cleanString(rec.genre);
	if (genre) item.genre = genre;

	const volume = cleanString(rec.volume);
	if (volume) item.volume = volume;

	const issue = cleanString(rec.issue ?? rec.number);
	if (issue) item.issue = issue;

	const rawPage = cleanString(rec.page ?? rec.pages);
	const page = rawPage ? rawPage.replace(PAGE_DASH_RE, "\u2013").replace(PAGE_DUP_RE, "$1") : null;
	if (page) item.page = page;

	const rawDoi = cleanString(rec.DOI ?? rec.doi) ?? (rec.doiUrl ? normalizeDoi(rec.doiUrl) : null);
	const normalizedDoi = rawDoi ? normalizeDoi(rawDoi) ?? rawDoi : null;
	if (normalizedDoi) item.DOI = normalizedDoi;

	const rawUrl = cleanString(rec.URL ?? rec.url ?? rec.publisherUrl);
	if (rawUrl && (!normalizedDoi || normalizeDoi(rawUrl) !== normalizedDoi)) item.URL = rawUrl;

	const pmid = cleanString(rec.PMID ?? rec.pmid);
	if (pmid) item.PMID = pmid;

	const pmcid = cleanString(rec.PMCID ?? rec.pmcid);
	if (pmcid) item.PMCID = pmcid;

	const citekey = cleanString(rec.citekey ?? rec["citation-key"]);
	if (citekey) item["citation-key"] = citekey;

	return item;
}

function cleanCslOutput(text) {
	if (typeof text !== "string") return "";
	let out = text;
	if (out.includes("<")) out = out.replace(HTML_TAG_RE, "");
	if (out.includes("&")) out = out.replace(HTML_ENTITY_RE, (e) => HTML_ENTITY_MAP[e.toLowerCase()] ?? e);
	const trimmed = out.trim();
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

function lookupIndex(indexMap, item, record) {
	if (!indexMap || typeof indexMap !== "object") return null;
	const isMap = indexMap instanceof Map;
	const c0 = item?.id;
	const c1 = item?.["citation-key"];
	const c2 = cleanString(record?.citekey);
	const c3 = cleanString(record?.id);
	const candidates = [];
	if (c0) candidates.push(c0);
	if (c1 && c1 !== c0) candidates.push(c1);
	if (c2 && c2 !== c0 && c2 !== c1) candidates.push(c2);
	if (c3 && c3 !== c0 && c3 !== c1 && c3 !== c2) candidates.push(c3);
	if (candidates.length === 0) return null;
	for (let i = 0; i < candidates.length; i += 1) {
		const key = candidates[i];
		const exact = isMap ? indexMap.get(key) : Object.hasOwn(indexMap, key) ? indexMap[key] : undefined;
		if (Number.isInteger(exact) && exact >= 1) return exact;
	}
	const lowerSet = new Set();
	for (let i = 0; i < candidates.length; i += 1) lowerSet.add(candidates[i].toLowerCase());
	if (isMap) {
		for (const [k, v] of indexMap) {
			if (typeof k === "string" && lowerSet.has(k.toLowerCase()) && Number.isInteger(v) && v >= 1) return v;
		}
	} else {
		for (const k in indexMap) {
			if (Object.hasOwn(indexMap, k) && lowerSet.has(k.toLowerCase())) {
				const v = indexMap[k];
				if (Number.isInteger(v) && v >= 1) return v;
			}
		}
	}
	return null;
}

function prepareLightweightIds(rawItems) {
	const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
	const seenExplicit = new Set();
	const usedIds = new Set();
	const prepared = [];
	for (let i = 0; i < list.length; i += 1) {
		const raw = list[i];
		if (!raw || typeof raw !== "object") continue;
		const explicitId = cleanString(raw.id ?? raw.citekey ?? raw["citation-key"]);
		if (explicitId) {
			const lower = explicitId.toLowerCase();
			if (seenExplicit.has(lower)) continue;
			seenExplicit.add(lower);
		}
		let assignedId = explicitId ?? `ref-${i + 1}`;
		let suffix = 2;
		while (usedIds.has(assignedId.toLowerCase())) {
			assignedId = `${explicitId ?? "ref"}-${suffix}`;
			suffix += 1;
		}
		usedIds.add(assignedId.toLowerCase());
		const citekey = cleanString(raw.citekey ?? raw["citation-key"]);
		prepared.push({ raw, csl: citekey ? { id: assignedId, "citation-key": citekey } : { id: assignedId } });
	}
	return prepared;
}

function prepareCslItems(rawItems) {
	const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
	const seenExplicit = new Set();
	const usedIds = new Set();
	const prepared = [];

	for (let i = 0; i < list.length; i += 1) {
		const raw = list[i];
		if (!raw || typeof raw !== "object") continue;
		const explicitId = cleanString(raw.id ?? raw.citekey ?? raw["citation-key"]);
		if (explicitId) {
			const lower = explicitId.toLowerCase();
			if (seenExplicit.has(lower)) continue;
			seenExplicit.add(lower);
		}
		let assignedId = explicitId ?? `ref-${i + 1}`;
		let suffix = 2;
		while (usedIds.has(assignedId.toLowerCase())) {
			assignedId = `${explicitId ?? "ref"}-${suffix}`;
			suffix += 1;
		}
		usedIds.add(assignedId.toLowerCase());
		prepared.push({ raw, csl: recordToCslItem(raw, assignedId) });
	}
	return prepared;
}

function formatNumericCluster(prepared, indexMap) {
	const indices = [];
	const seen = new Set();
	let nextFallback = 1;
	for (const { raw, csl } of prepared) {
		const mapped = lookupIndex(indexMap, csl, raw);
		const num = mapped ?? nextFallback;
		if (mapped === null) nextFallback += 1;
		if (!seen.has(num)) {
			seen.add(num);
			indices.push(num);
		}
	}
	return indices.length > 0 ? `[${indices.join(", ")}]` : "";
}

function collapseVancouverRanges(sortedNums) {
	const parts = [];
	for (let i = 0; i < sortedNums.length;) {
		let end = i;
		while (end + 1 < sortedNums.length && sortedNums[end + 1] === sortedNums[end] + 1) {
			end += 1;
		}
		const runLen = end - i + 1;
		if (runLen >= 3) {
			parts.push(`${sortedNums[i]}\u2013${sortedNums[end]}`);
		} else {
			for (let k = i; k <= end; k += 1) parts.push(String(sortedNums[k]));
		}
		i = end + 1;
	}
	return parts.join(", ");
}

function formatNumberedCslCluster(style, prepared, indexMap) {
	let sortedNums;
	if (!indexMap) {
		sortedNums = new Array(prepared.length);
		for (let i = 0; i < prepared.length; i += 1) sortedNums[i] = i + 1;
	} else {
		const numSet = new Set();
		let unmappedCount = 0;
		let maxIndex = 0;
		for (let i = 0; i < prepared.length; i += 1) {
			const { raw, csl } = prepared[i];
			const idx = lookupIndex(indexMap, csl, raw);
			if (idx !== null) {
				numSet.add(idx);
				if (idx > maxIndex) maxIndex = idx;
			} else {
				unmappedCount += 1;
			}
		}
		for (let u = 0; u < unmappedCount; u += 1) {
			maxIndex += 1;
			numSet.add(maxIndex);
		}
		sortedNums = [...numSet].sort((a, b) => a - b);
	}
	// `ieee.csl`: collapse yok, `[n], [m]`. `vancouver.csl`: collapse="citation-number", `(n–m)` (>=3 ardışık).
	return style === "vancouver"
		? `(${collapseVancouverRanges(sortedNums)})`
		: sortedNums.map((n) => `[${n}]`).join(", ");
}

/**
 * Bir veya birden fazla kaynak için seçili CSL stilinde metin içi atıf kümesi üretir.
 * Desteklenen stiller: `apa`, `isnad`, `ieee`, `numeric`, `vancouver`.
 */
export function formatCitationCluster(items, options = {}) {
	const style = normalizeCitationStyle(options?.style, "apa");
	const locale = normalizeCslLocale(options?.locale);
	if (style === "numeric" || style === "ieee" || style === "vancouver") {
		const preparedIds = prepareLightweightIds(items);
		if (preparedIds.length === 0) return "";
		return style === "numeric"
			? formatNumericCluster(preparedIds, options?.indexMap)
			: formatNumberedCslCluster(style, preparedIds, options?.indexMap);
	}
	const prepared = prepareCslItems(items);
	if (prepared.length === 0) return "";

	const cslItems = prepared.map((p) => p.csl);
	const cacheKey = `${style}\0${locale}\0${JSON.stringify(cslItems)}`;
	const cached = lruGet(clusterLru, cacheKey);
	if (cached !== undefined) return cached;

	const { outputFormat } = ensureCslAssetsRegistered(style, locale);
	const formatted = cleanCslOutput(
		outputFormat("citation", cslItems, {
			template: BUNDLED_STYLE_TEMPLATES[style].name,
			lang: locale,
			format: "text",
			entry: cslItems.map((item) => item.id),
		}),
	);
	lruSet(clusterLru, cacheKey, formatted);
	return formatted;
}

function orderByIndexMap(prepared, indexMap) {
	if (!indexMap) return prepared;
	return prepared
		.map((entry, originalPos) => ({ entry, originalPos, mapped: lookupIndex(indexMap, entry.csl, entry.raw) }))
		.sort((a, b) => {
			if (a.mapped !== null && b.mapped !== null) return a.mapped - b.mapped;
			if (a.mapped !== null) return -1;
			if (b.mapped !== null) return 1;
			return a.originalPos - b.originalPos;
		})
		.map((item) => item.entry);
}

/**
 * Kaynak listesi için seçili CSL stilinde sıralı düz metin ve yapılandırılmış
 * `{ id, index, text }` dizisi döndürür.
 */
export function formatBibliography(items, options = {}) {
	const style = normalizeCitationStyle(options?.style, "apa");
	const locale = normalizeCslLocale(options?.locale);
	const prepared = prepareCslItems(items);
	if (prepared.length === 0) return { style, locale, entries: [], text: "" };

	const { outputFormat } = ensureCslAssetsRegistered(style, locale);
	const isAppearanceOrdered = style === "ieee" || style === "numeric" || style === "vancouver";
	const ordered = isAppearanceOrdered ? orderByIndexMap(prepared, options?.indexMap) : prepared;
	const cslItems = ordered.map((p) => p.csl);
	const template = style === "numeric" ? BUNDLED_STYLE_TEMPLATES.apa.name : BUNDLED_STYLE_TEMPLATES[style].name;
	const nosort = isAppearanceOrdered ? true : options?.nosort === true;

	const pairs = outputFormat("bibliography", cslItems, { template, lang: locale, format: "text", asEntryArray: true, nosort });
	const entries = pairs.map(([entryId, rawText], idx) => ({
		id: String(entryId),
		index: idx + 1,
		text: cleanCslOutput(rawText),
	}));
	const text =
		style === "numeric"
			? entries.map((entry) => `[${entry.index}] ${entry.text}`).join("\n")
			: entries.map((entry) => entry.text).join("\n");

	return { style, locale, entries, text };
}

/** Tek bir kayıt için seçili CSL stilinde biçimlendirilmiş kaynakça satırı döndürür. */
export function formatSingleReference(entry, options = {}) {
	if (!entry || typeof entry !== "object") return "";
	const style = normalizeCitationStyle(options?.style, "apa");
	const locale = normalizeCslLocale(options?.locale);
	const prepared = prepareCslItems([entry]);
	if (prepared.length === 0) return "";
	const cslItem = prepared[0].csl;
	const cacheKey = `${style}\0${locale}\0${JSON.stringify(cslItem)}`;
	const cached = lruGet(singleRefLru, cacheKey);
	if (cached !== undefined) return cached;

	const { outputFormat } = ensureCslAssetsRegistered(style, locale);
	const template = style === "numeric" ? BUNDLED_STYLE_TEMPLATES.apa.name : BUNDLED_STYLE_TEMPLATES[style].name;
	const isAppearanceOrdered = style === "ieee" || style === "numeric" || style === "vancouver";
	const nosort = isAppearanceOrdered ? true : options?.nosort === true;
	const pairs = outputFormat("bibliography", [cslItem], { template, lang: locale, format: "text", asEntryArray: true, nosort });
	const formatted = pairs[0] ? cleanCslOutput(pairs[0][1]) : "";
	lruSet(singleRefLru, cacheKey, formatted);
	return formatted;
}
