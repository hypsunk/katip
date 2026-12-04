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

const MAX_IEEE_PRE_PAD = 500;
let cslCiteCtor = null;

function ensureCslAssetsRegistered() {
	if (cslCiteCtor) return cslCiteCtor;
	const requireFromHere = createRequire(import.meta.url);
	const { Cite, plugins } = requireFromHere("@citation-js/core");
	requireFromHere("@citation-js/plugin-csl");
	const cslDir = join(import.meta.dirname, "csl");
	const config = plugins.config.get("@csl");
	if (!config?.styles || !config?.locales) {
		throw new ResearchError("E_CSL_INIT", "@citation-js/plugin-csl yapılandırması yüklenemedi.");
	}
	for (const { name, file } of Object.values(BUNDLED_STYLE_TEMPLATES)) {
		if (!config.styles.has(name)) {
			config.styles.add(name, readFileSync(join(cslDir, file), "utf8"));
		}
	}
	for (const [locale, file] of Object.entries(BUNDLED_LOCALE_FILES)) {
		const xml = readFileSync(join(cslDir, file), "utf8");
		config.locales.add(locale, xml);
		const shortLang = locale.split("-")[0];
		if (shortLang && !config.locales.has(shortLang)) config.locales.add(shortLang, xml);
	}
	cslCiteCtor = Cite;
	return cslCiteCtor;
}

function cleanString(value) {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return null;
	const cleaned = value.replace(/\r?\n/gu, " ").replace(/\s+/gu, " ").trim();
	return cleaned.length > 0 ? cleaned : null;
}

function parseYear(value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 3000) return value;
	if (typeof value !== "string") return null;
	const match = value.match(/\b(\d{4})\b/u);
	if (!match) return null;
	const year = Number.parseInt(match[1], 10);
	return year >= 1000 && year <= 3000 ? year : null;
}

function isInitialsToken(token) {
	return /^(?:[A-ZÇĞİÖŞÜ]\.?){1,3}$/u.test(token);
}

/** Atıf stili adını kanonik CSL stiline (`apa` | `isnad` | `ieee` | `numeric` | `vancouver`) normalleştirir. */
export function normalizeCitationStyle(raw, fallback = "apa") {
	if (raw === null || raw === undefined || String(raw).trim() === "") {
		return STYLE_ALIASES.get(String(fallback).trim().toLowerCase()) ?? "apa";
	}
	const key = foldTurkish(String(raw)).trim().toLowerCase().replace(/[\s_]+/gu, "-");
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

	const parts = text.split(/\s+/u).filter(Boolean);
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
		if (/(inproceedings|proceedings|conference|symposium|workshop|meeting\s*paper|speech)/u.test(foldedType)) return "paper-conference";
		if (/(?:(?<![\p{L}\p{N}_])(?:thesis|tezi?)(?![\p{L}\p{N}_])|phdthesis|mastersthesis|dissertation|yuksek lisans|tipta uzmanlik|doktora)/u.test(foldedType)) return "thesis";
		if (/(dataset)/u.test(foldedType)) return "dataset";
		if (/(software)/u.test(foldedType)) return "software";
		if (/(case[\s-]*report|book[\s-]*review|review[\s-]*book)/u.test(foldedType)) return "article-journal";
		if (/(book-chapter|incollection|inbook|chapter)/u.test(foldedType)) return "chapter";
		if (/(book|monograph)/u.test(foldedType)) return "book";
		if (/(preprint|posted-content|working[\s-]*paper)/u.test(foldedType)) return "article";
		if (/(report|techreport|trial|interventional|observational)/u.test(foldedType)) return "report";
		if (/(webpage|website|online)/u.test(foldedType)) return "webpage";
		if (/(article|journal|review|editorial|letter|makale|derleme)/u.test(foldedType)) return "article-journal";
	}
	if (venue) {
		if (/(proceedings|conference|symposium|workshop|kongre|sempozyum|konferans)/u.test(venue)) return "paper-conference";
		if (PREPRINT_VENUE_RE.test(venue)) return "article";
		if (/(yök\s*tez|yoktez)/u.test(venue)) return "thesis";
		if (/(clinicaltrials)/u.test(venue)) return "report";
		if (/(zenodo|datacite)/u.test(venue)) return "document";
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
	const isoMatch = text.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/u);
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

	const PUBLISHER_PRIMARY_TYPES = new Set(["thesis", "book", "report"]);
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
	const page = rawPage ? rawPage.replace(/--+/gu, "\u2013").replace(/^([^\s\u2013-]+)[\u2013-]\1$/u, "$1") : null;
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
	return text
		.replace(/<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/giu, "")
		.replace(/&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash);|&#(?:38|60|62|34|39|160|8211|8212|x27);/giu, (e) => HTML_ENTITY_MAP[e.toLowerCase()] ?? e)
		.replace(/\u00A0/gu, " ")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function lookupIndex(indexMap, item, record) {
	if (!indexMap) return null;
	const candidates = [item?.id, item?.["citation-key"], cleanString(record?.citekey), cleanString(record?.id)].filter(Boolean);
	const entries = indexMap instanceof Map ? [...indexMap.entries()] : typeof indexMap === "object" ? Object.entries(indexMap) : [];
	for (const key of candidates) {
		const exact = indexMap instanceof Map ? indexMap.get(key) : indexMap[key];
		if (Number.isInteger(exact) && exact >= 1) return exact;
	}
	const lowerSet = new Set(candidates.map((k) => k.toLowerCase()));
	for (const [k, v] of entries) {
		if (typeof k === "string" && lowerSet.has(k.toLowerCase()) && Number.isInteger(v) && v >= 1) return v;
	}
	return null;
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

function formatNumberedCslCluster(style, prepared, locale, indexMap) {
	const Cite = ensureCslAssetsRegistered();
	const templateName = BUNDLED_STYLE_TEMPLATES[style].name;
	if (!indexMap) {
		const cslItems = prepared.map((p) => p.csl);
		const cite = new Cite(cslItems);
		return cleanCslOutput(
			cite.format("citation", {
				template: templateName,
				lang: locale,
				format: "text",
				entry: cslItems.map((item) => item.id),
			}),
		);
	}

	const slotToItem = new Map();
	const targetIds = [];
	let maxIndex = 0;
	for (const { raw, csl } of prepared) {
		const idx = lookupIndex(indexMap, csl, raw);
		if (idx !== null) {
			slotToItem.set(idx, csl);
			if (idx > maxIndex) maxIndex = idx;
			targetIds.push(csl.id);
		}
	}
	for (const { raw, csl } of prepared) {
		if (lookupIndex(indexMap, csl, raw) === null) {
			maxIndex += 1;
			slotToItem.set(maxIndex, csl);
			targetIds.push(csl.id);
		}
	}
	if (maxIndex > MAX_IEEE_PRE_PAD) {
		const sortedNums = [...slotToItem.keys()].sort((a, b) => a - b);
		return style === "vancouver"
			? `(${sortedNums.join(", ")})`
			: sortedNums.map((n) => `[${n}]`).join(", ");
	}

	const allItems = [];
	const citationsPre = [];
	for (let pos = 1; pos <= maxIndex; pos += 1) {
		const item = slotToItem.get(pos) ?? { id: `__katip_pad_${pos}`, type: "document", title: String(pos) };
		allItems.push(item);
		citationsPre.push({ citationItems: [{ id: item.id }], properties: { noteIndex: 0 } });
	}
	const cite = new Cite(allItems);
	return cleanCslOutput(
		cite.format("citation", {
			template: templateName,
			lang: locale,
			format: "text",
			entry: targetIds,
			citationsPre,
		}),
	);
}

/**
 * Bir veya birden fazla kaynak için seçili CSL stilinde metin içi atıf kümesi üretir.
 * Desteklenen stiller: `apa`, `isnad`, `ieee`, `numeric`, `vancouver`.
 */
export function formatCitationCluster(items, options = {}) {
	const style = normalizeCitationStyle(options?.style, "apa");
	const locale = normalizeCslLocale(options?.locale);
	const prepared = prepareCslItems(items);
	if (prepared.length === 0) return "";

	if (style === "numeric") return formatNumericCluster(prepared, options?.indexMap);
	const Cite = ensureCslAssetsRegistered();
	if (style === "ieee" || style === "vancouver") {
		return formatNumberedCslCluster(style, prepared, locale, options?.indexMap);
	}

	const cslItems = prepared.map((p) => p.csl);
	const cite = new Cite(cslItems);
	return cleanCslOutput(
		cite.format("citation", {
			template: BUNDLED_STYLE_TEMPLATES[style].name,
			lang: locale,
			format: "text",
			entry: cslItems.map((item) => item.id),
		}),
	);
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

	const Cite = ensureCslAssetsRegistered();
	const isAppearanceOrdered = style === "ieee" || style === "numeric" || style === "vancouver";
	const ordered = isAppearanceOrdered ? orderByIndexMap(prepared, options?.indexMap) : prepared;
	const cslItems = ordered.map((p) => p.csl);
	const template = style === "numeric" ? BUNDLED_STYLE_TEMPLATES.apa.name : BUNDLED_STYLE_TEMPLATES[style].name;
	const nosort = isAppearanceOrdered ? true : options?.nosort === true;

	const cite = new Cite(cslItems);
	const pairs = cite.format("bibliography", { template, lang: locale, format: "text", asEntryArray: true, nosort });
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
	return formatBibliography([entry], options).entries[0]?.text ?? "";
}
