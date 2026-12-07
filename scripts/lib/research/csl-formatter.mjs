// Sıfır bağımlılıklı saf JavaScript (MIT) çevrimdışı atıf ve kaynakça biçimlendiricisi
// (APA 7, İSNAD 2, IEEE, numeric, Vancouver — tr-TR ve en-US).
import {
	renderApaBibliography,
	renderApaCitationCluster,
	renderIsnadBibliography,
	renderIsnadCitationCluster,
} from "./csl-renderers.mjs";
import {
	appendPunct,
	capitalizeFirst,
	cleanCslOutput,
	cleanString,
	cleanTextOnly,
	displayFamily,
	extractAccessed,
	extractIssued,
	foldIdKey,
	formatMonthShortYear,
	formatOrdinal,
	formatPageRange,
	formatTextDate,
	formatYearOnly,
	getLocale,
	initializeGiven,
	isAllCapsWord,
	joinWithPunct,
	NUMERIC_ONLY_RE,
	pageLabel,
	parseCslAuthorName,
	quoteText,
	safeCacheKey,
	sanitizeItem,
	titleCaseEn,
} from "./csl-utils.mjs";
import { foldTurkish, normalizeDoi } from "./identity.mjs";
import { ResearchError } from "./workspace.mjs";

export { parseCslAuthorName };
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

const VALID_CSL_TYPES = new Set([
	"article", "article-journal", "article-magazine", "article-newspaper", "bill", "book",
	"broadcast", "chapter", "classic", "collection", "dataset", "document", "entry",
	"entry-dictionary", "entry-encyclopedia", "event", "figure", "graphic", "hearing",
	"interview", "legal_case", "legislation", "manuscript", "map", "motion_picture",
	"musical_score", "pamphlet", "paper-conference", "patent", "performance", "periodical",
	"personal_communication", "post", "post-weblog", "regulation", "report", "review",
	"review-book", "software", "song", "speech", "standard", "thesis", "treaty", "webpage",
]);

const PUBLISHER_PRIMARY_TYPES = new Set(["thesis", "book", "report"]);
const NUMBER_DISTINCT_TYPES = new Set(["report", "patent", "standard", "bill", "legislation", "legal_case", "article"]);
const STYLE_SEP_RE = /[\s_]+/gu;
const PAGE_DASH_RE = /--+/gu;
const PAGE_DUP_RE = /^([^\s\u2013-]+)[\u2013-]\1$/u;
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
const PREPRINT_VENUE_RE =
	/(biorxiv|medrxiv|arxiv|chemrxiv|eartharxiv|osf|psyarxiv|socarxiv|research\s*square|ssrn|preprints\.org)/u;

const CSL_LRU_LIMIT = 2048;
const clusterLru = new Map();
const singleRefLru = new Map();

function lruGet(cache, key) {
	if (key === null) return undefined;
	const hit = cache.get(key);
	if (hit === undefined) return undefined;
	cache.delete(key);
	cache.set(key, hit);
	return hit;
}

function lruSet(cache, key, value) {
	if (key === null) return;
	if (cache.has(key)) cache.delete(key);
	else if (cache.size >= CSL_LRU_LIMIT) cache.delete(cache.keys().next().value);
	cache.set(key, value);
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

function inferCslType(record) {
	const rawType = cleanString(record?.type)?.toLowerCase() ?? "";
	const venue = cleanString(record?.venue ?? record?.journal ?? record?.["container-title"])?.toLowerCase() ?? "";
	const hasJournalContext = Boolean(venue || cleanString(record?.volume) || cleanString(record?.issue ?? record?.number) || cleanString(record?.page ?? record?.pages));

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

	const rawEditors = Array.isArray(rec.editor) ? rec.editor : Array.isArray(rec.editors) ? rec.editors : [];
	const editors = rawEditors.map(parseCslAuthorName).filter(Boolean);
	if (editors.length > 0) item.editor = editors;

	const rawTranslators = Array.isArray(rec.translator) ? rec.translator : Array.isArray(rec.translators) ? rec.translators : [];
	const translators = rawTranslators.map(parseCslAuthorName).filter(Boolean);
	if (translators.length > 0) item.translator = translators;

	const issued = extractIssued(rec);
	if (issued) item.issued = issued;

	const accessed = extractAccessed(rec);
	if (accessed) item.accessed = accessed;

	const status = cleanTextOnly(rec.status);
	if (status) item.status = status;

	const containerTitle = cleanString(rec["container-title"] ?? rec.venue ?? rec.journal ?? rec["collection-title"]);
	const publisher = cleanString(rec.publisher);
	if (PUBLISHER_PRIMARY_TYPES.has(item.type)) {
		const resolvedPublisher = publisher ?? containerTitle;
		if (resolvedPublisher) item.publisher = resolvedPublisher;
		const explicitContainer = cleanString(rec["container-title"] ?? rec["collection-title"]);
		if (explicitContainer && explicitContainer !== resolvedPublisher) item["container-title"] = explicitContainer;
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

	const explicitIssue = cleanString(rec.issue);
	const explicitNumber = cleanString(rec.number);
	if (NUMBER_DISTINCT_TYPES.has(item.type)) {
		if (explicitIssue) item.issue = explicitIssue;
		if (explicitNumber) item.number = explicitNumber;
	} else {
		const resolvedIssue = explicitIssue ?? explicitNumber;
		if (resolvedIssue) item.issue = resolvedIssue;
		if (explicitIssue && explicitNumber && explicitNumber !== explicitIssue) item.number = explicitNumber;
	}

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

function lookupIndex(indexMap, item, record) {
	if (!indexMap || typeof indexMap !== "object") return null;
	const isMap = indexMap instanceof Map;
	const candidates = [];
	for (const c of [item?.id, item?.["citation-key"], cleanString(record?.citekey), cleanString(record?.id)]) {
		if (c && !candidates.includes(c)) candidates.push(c);
	}
	if (candidates.length === 0) return null;
	for (const key of candidates) {
		const exact = isMap ? indexMap.get(key) : Object.hasOwn(indexMap, key) ? indexMap[key] : undefined;
		if (Number.isInteger(exact) && exact >= 1) return exact;
	}
	const foldedSet = new Set(candidates.map(foldIdKey));
	if (isMap) {
		for (const [k, v] of indexMap) {
			if (typeof k === "string" && foldedSet.has(foldIdKey(k)) && Number.isInteger(v) && v >= 1) return v;
		}
	} else {
		for (const k in indexMap) {
			if (Object.hasOwn(indexMap, k) && foldedSet.has(foldIdKey(k))) {
				const v = indexMap[k];
				if (Number.isInteger(v) && v >= 1) return v;
			}
		}
	}
	return null;
}

function prepareItems(rawItems, full) {
	const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
	const seenExplicit = new Set();
	const usedIds = new Set();
	const prepared = [];
	for (let i = 0; i < list.length; i += 1) {
		const raw = list[i];
		if (!raw || typeof raw !== "object") continue;
		const explicitId = cleanString(raw.id ?? raw.citekey ?? raw["citation-key"]);
		if (explicitId) {
			const folded = foldIdKey(explicitId);
			if (seenExplicit.has(folded)) continue;
			seenExplicit.add(folded);
		}
		let assignedId = explicitId ?? `ref-${i + 1}`;
		let suffix = 2;
		while (usedIds.has(foldIdKey(assignedId))) {
			assignedId = `${explicitId ?? "ref"}-${suffix}`;
			suffix += 1;
		}
		usedIds.add(foldIdKey(assignedId));
		if (full) {
			prepared.push({ raw, csl: recordToCslItem(raw, assignedId) });
		} else {
			const citekey = cleanString(raw.citekey ?? raw["citation-key"]);
			prepared.push({ raw, csl: citekey ? { id: assignedId, "citation-key": citekey } : { id: assignedId } });
		}
	}
	return prepared;
}

function formatNumericCluster(prepared, indexMap) {
	const resolved = new Array(prepared.length);
	let maxIndex = 0;
	for (let i = 0; i < prepared.length; i += 1) {
		const { raw, csl } = prepared[i];
		const mapped = lookupIndex(indexMap, csl, raw);
		resolved[i] = mapped;
		if (mapped !== null && mapped > maxIndex) maxIndex = mapped;
	}
	const indices = [];
	const seen = new Set();
	let nextFallback = maxIndex + 1;
	for (let i = 0; i < resolved.length; i += 1) {
		const mapped = resolved[i];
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
		while (end + 1 < sortedNums.length && sortedNums[end + 1] === sortedNums[end] + 1) end += 1;
		if (end - i + 1 >= 3) parts.push(`${sortedNums[i]}\u2013${sortedNums[end]}`);
		else for (let k = i; k <= end; k += 1) parts.push(String(sortedNums[k]));
		i = end + 1;
	}
	return parts.join(", ");
}

function formatNumberedCslCluster(style, prepared, indexMap) {
	let sortedNums;
	if (!indexMap) {
		sortedNums = Array.from({ length: prepared.length }, (_, i) => i + 1);
	} else {
		const numSet = new Set();
		let unmappedCount = 0;
		let maxIndex = 0;
		for (const { raw, csl } of prepared) {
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
	return style === "vancouver"
		? `(${collapseVancouverRanges(sortedNums)})`
		: sortedNums.map((n) => `[${n}]`).join(", ");
}

const IEEE_ITALIC_TYPES = new Set(["bill", "book", "graphic", "legal_case", "legislation", "motion_picture", "song", "standard", "software"]);
const IEEE_EDITION_TYPES = new Set(["bill", "book", "chapter", "graphic", "legal_case", "legislation", "motion_picture", "paper-conference", "report", "song"]);
const IEEE_YEAR_ONLY_TYPES = new Set(["bill", "book", "chapter", "graphic", "legal_case", "legislation", "song", "thesis"]);
const IEEE_BOOK_GROUP_TYPES = new Set(["bill", "book", "graphic", "legal_case", "legislation", "song"]);
const IEEE_MAG_GROUP_TYPES = new Set(["article-magazine", "article-newspaper", "broadcast", "interview", "manuscript", "map", "personal_communication"]);

function formatIeeeAuthorList(authors, loc) {
	const formatted = authors.map((a) => {
		if (a.literal) return a.literal;
		const fam = displayFamily(a);
		if (!fam) return "";
		const init = a.given ? initializeGiven(a.given, true, isAllCapsWord(fam)) : "";
		const base = [init, a["dropping-particle"] ?? "", fam].filter(Boolean).join(" ");
		return a.suffix ? `${base}, ${a.suffix}` : base;
	}).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	if (formatted.length === 2) return `${formatted[0]} ${loc.and} ${formatted[1]}`;
	if (formatted.length <= 6) return `${formatted.slice(0, -1).join(", ")}, ${loc.and} ${formatted[formatted.length - 1]}`;
	return `${formatted[0]} ${loc.etAl}`;
}

function formatIeeeLocators(item, loc) {
	const parts = [];
	if (item.edition && IEEE_EDITION_TYPES.has(item.type)) {
		parts.push(NUMERIC_ONLY_RE.test(item.edition)
			? `${formatOrdinal(item.edition, loc)} ${loc.editionShort}`
			: appendPunct(capitalizeFirst(item.edition, loc.code), ".", false));
	}
	if (item.volume) parts.push(`${loc.volumeShort} ${item.volume}`);
	if (item.issue) parts.push(`${loc.issueShort} ${item.issue}`);
	return parts.join(", ");
}

function formatIeeeIssued(item, loc) {
	if (!item.issued) return item.status ? capitalizeFirst(item.status, loc.code) : "";
	if (item.type === "article-journal" || item.type === "report" || item.type === "paper-conference") return formatMonthShortYear(item.issued, loc);
	if (IEEE_YEAR_ONLY_TYPES.has(item.type)) return formatYearOnly(item.issued, loc);
	if (item.type === "motion_picture") return `(${formatTextDate(item.issued, loc, true)})`;
	return formatTextDate(item.issued, loc, true);
}

function formatIeeeAccess(item, loc) {
	const accLabel = capitalizeFirst(loc.accessed, loc.code);
	const onlLabel = capitalizeFirst(loc.online, loc.code);
	const availLabel = capitalizeFirst(loc.availableAt, loc.code);
	if (item.type === "webpage" || item.type === "post" || item.type === "post-weblog") {
		if (!item.URL) return "";
		const bits = [item.accessed ? `${accLabel}: ${formatTextDate(item.accessed, loc, true)}` : "", `[${onlLabel}]`, `${availLabel}: ${item.URL}`].filter(Boolean);
		return ` ${bits.join(". ")}`;
	}
	if (item.DOI) return ` doi: ${item.DOI}.`;
	if (item.URL) {
		const bits = [item.accessed ? `${accLabel}: ${formatTextDate(item.accessed, loc, true)}` : "", `[${onlLabel}]`].filter(Boolean);
		return ` ${bits.join(". ")}. ${availLabel}: ${item.URL}`;
	}
	return "";
}

function formatIeeeEditorPart(editors, loc) {
	if (!editors || editors.length === 0) return "";
	const edLabel = capitalizeFirst(editors.length > 1 ? loc.editorMultiple : loc.editorSingle, loc.code);
	return `${formatIeeeAuthorList(editors, loc)}, ${edLabel}`;
}

function formatIeeeEntry(item, loc, index) {
	const piq = loc.punctuationInQuote;
	let authStr = "";
	if (item.author.length > 0) authStr = formatIeeeAuthorList(item.author, loc);
	else if (item.editor.length > 0) authStr = formatIeeeEditorPart(item.editor, loc);
	else if (item.translator.length > 0) authStr = `${formatIeeeAuthorList(item.translator, loc)}, ${capitalizeFirst(loc.translatorShort, loc.code)}`;

	const prefix = authStr ? `[${index}] ${authStr}, ` : `[${index}] `;
	const titlePart = IEEE_ITALIC_TYPES.has(item.type) ? item.title : quoteText(item.title, loc);
	const locators = formatIeeeLocators(item, loc);
	const pagePart = item.page ? `${pageLabel(item.page, loc)} ${formatPageRange(item.page, loc)}` : "";
	const issued = formatIeeeIssued(item, loc);
	const publisher = item.type !== "report" && IEEE_EDITION_TYPES.has(item.type)
		? [item.publisherPlace, item.publisher].filter(Boolean).join(": ")
		: [item.publisher, item.publisherPlace].filter(Boolean).join(", ");
	const containerEd = item.author.length > 0 && item.editor.length > 0 ? formatIeeeEditorPart(item.editor, loc) : "";

	let body;
	if (item.type === "article-journal") {
		body = appendPunct(joinWithPunct([titlePart, item.containerTitle, locators, pagePart, issued], ",", piq), item.DOI || item.URL ? "," : ".", piq);
	} else if (item.type === "paper-conference" || item.type === "speech") {
		body = appendPunct(joinWithPunct([titlePart, item.containerTitle ? `${loc.inTerm} ${item.containerTitle}` : "", containerEd, publisher, issued, pagePart], ",", piq), ".", piq);
	} else if (item.type === "chapter") {
		body = appendPunct(joinWithPunct([titlePart, item.containerTitle ? `${loc.inTerm} ${item.containerTitle}` : "", locators, containerEd, publisher, issued, pagePart], ",", piq), ".", piq);
	} else if (item.type === "report") {
		body = appendPunct(joinWithPunct([titlePart, publisher, [item.genre, item.number].filter(Boolean).join(" "), issued], ",", piq), ".", piq);
	} else if (item.type === "patent") {
		body = appendPunct(joinWithPunct([titlePart, item.number, issued], ",", piq), ".", piq);
	} else if (item.type === "thesis") {
		body = appendPunct(joinWithPunct([titlePart, item.genre, publisher, issued], ",", piq), ".", piq);
	} else if (item.type === "software") {
		body = appendPunct(joinWithPunct([titlePart, issued ? `(${issued})` : "", item.genre, publisher], ".", piq), ".", piq);
	} else if (item.type === "article") {
		body = appendPunct(joinWithPunct([titlePart, issued, [publisher, item.number].filter(Boolean).join(": ")], ",", piq), ".", piq);
	} else if (item.type === "webpage" || item.type === "post" || item.type === "post-weblog") {
		body = appendPunct(joinWithPunct([titlePart, item.containerTitle], ",", piq), ".", piq);
	} else if (item.type === "standard") {
		const geo = item.publisherPlace ? appendPunct(titleCaseEn(item.publisherPlace, loc.code), ".", false) : "";
		body = appendPunct(joinWithPunct([titlePart, [item.genre, item.number].filter(Boolean).join(" "), geo, issued], ",", piq), ".", piq);
	} else if (IEEE_BOOK_GROUP_TYPES.has(item.type)) {
		body = appendPunct(joinWithPunct([joinWithPunct([titlePart, locators], ",", piq), joinWithPunct([publisher, issued, pagePart], ",", piq)], ".", piq), ".", piq);
	} else if (IEEE_MAG_GROUP_TYPES.has(item.type)) {
		body = appendPunct(joinWithPunct([titlePart, item.containerTitle, locators, publisher, pagePart, issued], ",", piq), ".", piq);
	} else {
		body = appendPunct(joinWithPunct([joinWithPunct([titlePart, item.containerTitle, locators], ",", piq), joinWithPunct([publisher, pagePart, issued], ",", piq)], ".", piq), ".", piq);
	}
	return `${prefix}${body}${formatIeeeAccess(item, loc)}`;
}

function formatVancouverPeople(people, loc) {
	const formatted = people.map((a) => {
		if (a.literal) return a.literal;
		const fam = displayFamily(a);
		if (!fam) return "";
		const init = a.given ? initializeGiven(a.given, false, isAllCapsWord(fam)) : "";
		const base = init ? `${fam} ${init}` : fam;
		return a.suffix ? `${base} ${a.suffix}` : base;
	}).filter(Boolean);
	return formatted.length <= 6 ? formatted.join(", ") : `${formatted.slice(0, 6).join(", ")}, ${loc.etAlVancouver}`;
}

function formatVancouverEntry(item, loc, index) {
	const piq = loc.punctuationInQuote;
	let authorPart = "";
	if (item.author.length > 0) authorPart = formatVancouverPeople(item.author, loc);
	else if (item.editor.length > 0) {
		authorPart = `${formatVancouverPeople(item.editor, loc)}, ${item.editor.length > 1 ? loc.editorVancouverMultiple : loc.editorVancouverSingle}`;
	} else if (item.translator.length > 0) {
		authorPart = `${formatVancouverPeople(item.translator, loc)}, ${loc.translatorShort}`;
	}
	const yearOrStatus = formatYearOnly(item.issued, loc) || item.status;
	const edition = item.edition ? (NUMERIC_ONLY_RE.test(item.edition) ? `${formatOrdinal(item.edition, loc)} ${loc.editionShort}` : item.edition) : "";
	const publisher = [[item.publisherPlace, item.publisher].filter(Boolean).join(": "), yearOrStatus].filter(Boolean).join("; ");
	const pagePart = item.page ? `${pageLabel(item.page, loc, true)} ${formatPageRange(item.page, loc)}` : "";

	let parts;
	if (item.type === "webpage" || item.type === "post" || item.type === "post-weblog") {
		const acc = item.accessed ? `[${loc.accessedVancouver}: ${formatTextDate(item.accessed, loc)}]` : "";
		parts = [authorPart, `${item.title} [${loc.internet}]`, [yearOrStatus, acc].filter(Boolean).join(" ")];
	} else if (item.type === "article-journal" || item.type === "article-magazine" || item.type === "article-newspaper" || item.type === "article") {
		const volIssue = `${item.volume}${item.issue ? `(${item.issue})` : ""}`;
		const head = yearOrStatus ? (volIssue ? `${yearOrStatus};${volIssue}` : yearOrStatus) : volIssue;
		const pageRange = item.page ? formatPageRange(item.page, loc) : "";
		const locator = pageRange ? (head ? `${head}:${pageRange}` : `${pageLabel(item.page, loc, true)} ${pageRange}`) : head;
		parts = [authorPart, item.title, item.containerTitle, locator];
	} else if (item.type === "chapter") {
		const edPrefix = item.author.length > 0 && item.editor.length > 0
			? `${formatVancouverPeople(item.editor, loc)}, ${item.editor.length > 1 ? loc.editorVancouverMultiple : loc.editorVancouverSingle}`
			: "";
		const inBody = joinWithPunct([edPrefix, item.containerTitle], ".", piq);
		parts = [authorPart, item.title, inBody ? `${loc.inVancouver}: ${inBody}` : "", edition, publisher, pagePart];
	} else if (item.type === "thesis") {
		parts = [authorPart, item.genre ? `${item.title} [${item.genre}]` : item.title, publisher];
	} else if (item.type === "book" || item.type === "report" || item.type === "standard" || item.type === "pamphlet") {
		parts = [authorPart, item.title, edition, item.type === "report" ? item.number : "", publisher];
	} else if (item.type === "paper-conference") {
		parts = [authorPart, item.title, item.containerTitle, publisher, pagePart];
	} else {
		parts = [authorPart, item.title, item.containerTitle, publisher];
	}

	const core = appendPunct(joinWithPunct(parts, ".", piq), ".", piq);
	const isWeb = item.type === "webpage" || item.type === "post" || item.type === "post-weblog";
	const access = isWeb
		? (item.URL ? ` ${loc.availableAtVancouver}: ${item.URL}` : "")
		: item.DOI ? ` doi:${item.DOI}` : (item.URL ? ` ${loc.availableAtVancouver}: ${item.URL}` : "");
	return `${index}. ${core}${access}`;
}

function renderBibliographyByStyle(style, cslItems, locale, nosort) {
	if (style === "apa") return renderApaBibliography(cslItems, locale, nosort);
	if (style === "numeric") return renderApaBibliography(cslItems, locale, true);
	if (style === "isnad") return renderIsnadBibliography(cslItems, locale, nosort);
	const loc = getLocale(locale);
	return cslItems.map((raw, idx) => {
		const item = sanitizeItem(raw);
		const text = style === "ieee" ? formatIeeeEntry(item, loc, idx + 1) : formatVancouverEntry(item, loc, idx + 1);
		return { id: String(item.id), index: idx + 1, text };
	});
}

/**
 * Bir veya birden fazla kaynak için seçili CSL stilinde metin içi atıf kümesi üretir.
 * Desteklenen stiller: `apa`, `isnad`, `ieee`, `numeric`, `vancouver`.
 */
export function formatCitationCluster(items, options = {}) {
	const style = normalizeCitationStyle(options?.style, "apa");
	const locale = normalizeCslLocale(options?.locale);
	const suppressAuthor = options?.suppressAuthor === true;
	if (style === "numeric" || style === "ieee" || style === "vancouver") {
		const preparedIds = prepareItems(items, false);
		if (preparedIds.length === 0) return "";
		return style === "numeric"
			? formatNumericCluster(preparedIds, options?.indexMap)
			: formatNumberedCslCluster(style, preparedIds, options?.indexMap);
	}
	const prepared = prepareItems(items, true);
	if (prepared.length === 0) return "";

	const cslItems = prepared.map((p) => p.csl);
	const cacheKey = safeCacheKey(style, locale, cslItems, suppressAuthor ? "sa" : "");
	const cached = lruGet(clusterLru, cacheKey);
	if (cached !== undefined) return cached;

	const raw = style === "isnad"
		? renderIsnadCitationCluster(cslItems, locale, { suppressAuthor })
		: renderApaCitationCluster(cslItems, locale, { suppressAuthor });
	const formatted = cleanCslOutput(raw);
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
	const prepared = prepareItems(items, true);
	if (prepared.length === 0) return { style, locale, entries: [], text: "" };

	const isAppearanceOrdered = style === "ieee" || style === "numeric" || style === "vancouver";
	const ordered = isAppearanceOrdered ? orderByIndexMap(prepared, options?.indexMap) : prepared;
	const cslItems = ordered.map((p) => p.csl);
	const nosort = isAppearanceOrdered ? true : options?.nosort === true;

	const rawEntries = renderBibliographyByStyle(style, cslItems, locale, nosort);
	const entries = rawEntries.map((entry, idx) => ({
		id: String(entry.id),
		index: idx + 1,
		text: cleanCslOutput(entry.text),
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
	const prepared = prepareItems([entry], true);
	if (prepared.length === 0) return "";
	const cslItem = prepared[0].csl;
	const cacheKey = safeCacheKey(style, locale, cslItem);
	const cached = lruGet(singleRefLru, cacheKey);
	if (cached !== undefined) return cached;

	const entries = renderBibliographyByStyle(style, [cslItem], locale, true);
	const formatted = entries[0] ? cleanCslOutput(entries[0].text) : "";
	lruSet(singleRefLru, cacheKey, formatted);
	return formatted;
}
