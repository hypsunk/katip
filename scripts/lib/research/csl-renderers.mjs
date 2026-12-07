// Saf JavaScript (MIT, sıfır dış bağımlılık) CSL 1.0.2 ortak yardımcıları
// ve yazar-tarih biçimlendiricileri (APA 7, İSNAD 2. Baskı — tr-TR ve en-US).

export const NAME_PARTICLES = new Set([
	"van", "von", "de", "del", "della", "der", "den", "la", "le", "les",
	"da", "das", "do", "dos", "di", "du", "ter", "ten", "te", "al", "el", "bin", "ibn",
]);

const EN_TITLE_STOPWORDS = new Set([
	"a", "an", "and", "as", "at", "but", "by", "down", "for", "from", "in", "into",
	"nor", "of", "on", "onto", "or", "over", "so", "the", "till", "to", "up", "via", "with", "yet",
]);

const HTML_ENTITY_MAP = Object.freeze({
	"&amp;": "&", "&#38;": "&", "&lt;": "<", "&#60;": "<", "&gt;": ">", "&#62;": ">",
	"&quot;": '"', "&#34;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'",
	"&nbsp;": " ", "&#160;": " ", "&#8211;": "\u2013", "&ndash;": "\u2013",
	"&#8212;": "\u2014", "&mdash;": "\u2014",
});

const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/giu;
const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash);|&#(?:38|60|62|34|39|160|8211|8212|x27);/giu;
const NEED_COLLAPSE_WS_RE = /[^\S ]| {2}/u;
const WS_MULTI_RE = /\s+/gu;
export const NUMERIC_ONLY_RE = /^\d+$/u;
const UPPER_INITIALS_RE = /^[A-ZÇĞİÖŞÜ]{2,3}$/u;
const PAGE_RANGE_RE = /^([A-Za-z]*)(\d+)\s*[\u2013-]\s*([A-Za-z]*)(\d+)$/u;
const PAGE_MULTI_RE = /[\u2013,-]|\band\b|&/iu;

const LOCALES = Object.freeze({
	"tr-TR": Object.freeze({
		code: "tr-TR", punctuationInQuote: false, openQuote: "\u201C", closeQuote: "\u201D",
		pageRangeDelimiter: "-", and: "ve", etAl: "vd.", etAlVancouver: "ve ark.",
		noDateShort: "t.y.", noDateIsnad: "ts.", inTerm: "içinde", inVancouver: "İçinde", onTerm: "üzerinde",
		retrieved: "erişim", from: "adresinden", accessed: "erişim", accessedVancouver: "Erişim Tarihi",
		availableAt: "erişim adresi", availableAtVancouver: "Erişim Adresi", online: "çevrimiçi", internet: "Internet",
		editionShort: "bs.", editionIsnad: "Basım", volumeShort: "c.", issueShort: "sy.", issueLong: "sayı",
		pageSingle: "s.", pageMultiple: "ss.", pageVancouver: "s.",
		editorSingle: "ed.", editorMultiple: "ed.", editorIsnad: "ed.",
		monthsLong: ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"],
		monthsIeee: ["Oca.", "Şub.", "Mar.", "Nis.", "May.", "Haz.", "Tem.", "Ağu.", "Eyl.", "Eki.", "Kas.", "Ara."],
		genericTypes: {
			broadcast: "yayın", collection: "koleksiyon", dataset: "veri kümesi", figure: "şekil", graphic: "grafik",
			interview: "mülakat", letter: "mektup", manuscript: "el yazması", map: "harita", motion_picture: "video kaydı",
			personal_communication: "kişisel iletişim", post: "gönderi", review: "inceleme", "review-book": "kitap incelemesi",
			software: "yazılım", song: "ses kaydı",
		},
	}),
	"en-US": Object.freeze({
		code: "en-US", punctuationInQuote: true, openQuote: "\u201C", closeQuote: "\u201D",
		pageRangeDelimiter: "\u2013", and: "and", etAl: "et al.", etAlVancouver: "et al.",
		noDateShort: "n.d.", noDateIsnad: "no date", inTerm: "in", inVancouver: "In", onTerm: "on",
		retrieved: "retrieved", from: "from", accessed: "accessed", accessedVancouver: "cited",
		availableAt: "available", availableAtVancouver: "Available from", online: "online", internet: "Internet",
		editionShort: "ed.", editionIsnad: "Ed.", volumeShort: "vol.", issueShort: "no.", issueLong: "issue",
		pageSingle: "p.", pageMultiple: "pp.", pageVancouver: "p.",
		editorSingle: "Ed.", editorMultiple: "Eds.", editorIsnad: "ed.",
		monthsLong: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
		monthsIeee: ["Jan.", "Feb.", "Mar.", "Apr.", "May", "Jun.", "Jul.", "Aug.", "Sep.", "Oct.", "Nov.", "Dec."],
		genericTypes: {
			broadcast: "broadcast", collection: "archival collection", dataset: "data set", figure: "figure", graphic: "graphic",
			interview: "interview", letter: "letter", manuscript: "unpublished manuscript", map: "map", motion_picture: "video recording",
			personal_communication: "personal communication", post: "online post", review: "review", "review-book": "book review",
			software: "computer software", song: "audio recording",
		},
	}),
});

const COLLATORS = Object.freeze({
	"tr-TR": new Intl.Collator("tr-TR", { sensitivity: "accent" }),
	"en-US": new Intl.Collator("en-US", { sensitivity: "accent" }),
});

const APA_SERIAL_TYPES = new Set(["article-journal", "article-magazine", "article-newspaper", "periodical", "post-weblog", "review", "review-book", "interview", "paper-conference"]);
const APA_FULL_DATE_TYPES = new Set(["article-magazine", "article-newspaper", "broadcast", "collection", "document", "event", "motion_picture", "pamphlet", "performance", "personal_communication", "post", "post-weblog", "song", "speech", "webpage"]);
const APA_NO_MONO_ID_TYPES = new Set(["article-journal", "article-magazine", "article-newspaper", "broadcast", "event", "patent", "performance", "periodical", "post", "post-weblog", "review", "review-book", "speech", "webpage", "interview", "paper-conference"]);
const APA_NO_PUBLISHER_TYPES = new Set(["article-journal", "article-magazine", "article-newspaper", "periodical", "post-weblog", "review", "review-book", "paper-conference"]);
const APA_NO_QUOTE_SHORT_TYPES = new Set(["bill", "legislation", "regulation", "report", "treaty", "legal_case", "post", "hearing", "webpage"]);

const ISNAD_ITALIC_TYPES = new Set(["book", "thesis", "graphic", "manuscript", "report", "map", "personal_communication"]);
const ISNAD_YEAR_ONLY_TYPES = new Set(["book", "chapter", "paper-conference", "song", "thesis"]);
const ISNAD_FULL_INTEXT_DATE_TYPES = new Set(["patent", "personal_communication", "broadcast", "legal_case", "article-newspaper"]);
const ISNAD_ACCESSED_FALLBACK_TYPES = new Set(["book", "webpage", "map", "entry-dictionary", "entry-encyclopedia"]);
const ISNAD_EDITION_TYPES = new Set(["book", "chapter", "graphic", "motion_picture", "paper-conference", "report", "song", "entry-dictionary"]);
const ISNAD_SUPPRESS_ISSUED_TYPES = new Set(["webpage", "bill", "legislation", "interview", "personal_communication", "motion_picture", "broadcast"]);
const ISNAD_NO_NODATE_TYPES = new Set(["broadcast", "motion_picture", "manuscript", "article"]);
const ISNAD_NO_GENRE_DESC_TYPES = new Set(["thesis", "speech", "personal_communication", "motion_picture", "article", "graphic", "patent"]);

export function cleanCslOutput(text) {
	if (typeof text !== "string") return "";
	let out = text;
	if (out.includes("<")) out = out.replace(HTML_TAG_RE, "");
	if (out.includes("&")) out = out.replace(HTML_ENTITY_RE, (m) => HTML_ENTITY_MAP[m.toLowerCase()] ?? m);
	const trimmed = out.trim();
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

export const getLocale = (locale) => LOCALES[locale] ?? LOCALES["tr-TR"];
const getCollator = (locale) => COLLATORS[locale] ?? COLLATORS["tr-TR"];
const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
export const quoteText = (text, loc) => (text ? `${loc.openQuote}${text}${loc.closeQuote}` : "");

function sanitizeName(name) {
	if (!name || typeof name !== "object") return null;
	if (name.literal) {
		const literal = cleanCslOutput(name.literal);
		return literal ? { literal } : null;
	}
	const family = cleanCslOutput(name.family);
	const given = cleanCslOutput(name.given);
	if (family && given) return { family, given };
	if (family) return { family };
	return given ? { literal: given } : null;
}

export function sanitizeItem(item) {
	return {
		id: item.id,
		type: item.type || "document",
		title: cleanCslOutput(item.title),
		author: Array.isArray(item.author) ? item.author.map(sanitizeName).filter(Boolean) : [],
		editor: Array.isArray(item.editor) ? item.editor.map(sanitizeName).filter(Boolean) : [],
		issued: item.issued ?? null,
		accessed: item.accessed ?? null,
		containerTitle: cleanCslOutput(item["container-title"]),
		publisher: cleanCslOutput(item.publisher),
		publisherPlace: cleanCslOutput(item["publisher-place"]),
		edition: cleanCslOutput(item.edition),
		genre: cleanCslOutput(item.genre),
		volume: cleanCslOutput(item.volume),
		issue: cleanCslOutput(item.issue),
		page: cleanCslOutput(item.page),
		DOI: cleanCslOutput(item.DOI),
		URL: cleanCslOutput(item.URL),
	};
}

export function capitalizeFirst(text, localeCode) {
	if (!text) return "";
	const chars = Array.from(text);
	const upper = chars[0].toLocaleUpperCase(localeCode);
	return upper === chars[0] ? text : upper + chars.slice(1).join("");
}

function capitalizeAllWords(text, localeCode) {
	return text ? text.replace(/(^|[\s(/])([^\s(/])/gu, (_, sep, ch) => `${sep}${ch.toLocaleUpperCase(localeCode)}`) : "";
}

export function titleCaseEn(text, localeCode) {
	if (!text || localeCode !== "en-US") return text;
	const tokens = text.split(/(\s+)/u);
	let wordCount = 0;
	for (let i = 0; i < tokens.length; i += 2) if (tokens[i]) wordCount += 1;
	let wordIdx = 0;
	let prevEndedMajor = true;
	for (let i = 0; i < tokens.length; i += 2) {
		const raw = tokens[i];
		if (!raw) continue;
		const m = /^([^A-Za-z0-9\p{L}]*)([\p{L}0-9]+(?:[-'][\p{L}0-9]+)*)([^A-Za-z0-9\p{L}]*)$/u.exec(raw);
		if (m) {
			const [, pre, word, post] = m;
			const rest = Array.from(word).slice(1).join("");
			if (rest === rest.toLocaleLowerCase("en-US")) {
				const lower = word.toLocaleLowerCase("en-US");
				if (wordIdx === 0 || wordIdx === wordCount - 1 || prevEndedMajor || !EN_TITLE_STOPWORDS.has(lower)) {
					tokens[i] = `${pre}${capitalizeFirst(word, "en-US")}${post}`;
				}
			}
		}
		prevEndedMajor = /[:?!.\u2014]$/u.test(raw);
		wordIdx += 1;
	}
	return tokens.join("");
}

function parseDateParts(dateObj) {
	if (!dateObj || typeof dateObj !== "object") return null;
	const parts = dateObj["date-parts"];
	if (Array.isArray(parts) && Array.isArray(parts[0]) && parts[0].length > 0 && parts[0][0] != null) {
		const y = Number.parseInt(String(parts[0][0]), 10);
		const m = parts[0][1] != null ? Number.parseInt(String(parts[0][1]), 10) : null;
		const d = parts[0][2] != null ? Number.parseInt(String(parts[0][2]), 10) : null;
		if (Number.isInteger(y)) {
			return {
				year: y,
				month: Number.isInteger(m) && m >= 1 && m <= 12 ? m : null,
				day: Number.isInteger(d) && d >= 1 && d <= 31 ? d : null,
				raw: null,
			};
		}
	}
	const raw = cleanCslOutput(dateObj.raw ?? dateObj.literal ?? "");
	return raw ? { year: null, month: null, day: null, raw } : null;
}

export function formatTextDate(dateObj, loc, ieeeMode = false) {
	const dp = parseDateParts(dateObj);
	if (!dp) return "";
	if (dp.raw) return dp.raw;
	if (!dp.month) return String(dp.year);
	if (ieeeMode && loc.code === "en-US") {
		const mon = loc.monthsIeee[dp.month - 1];
		return dp.day ? `${mon} ${pad2(dp.day)}, ${dp.year}` : `${mon} ${dp.year}`;
	}
	const mon = loc.monthsLong[dp.month - 1];
	return loc.code === "tr-TR"
		? (dp.day ? `${pad2(dp.day)} ${mon} ${dp.year}` : `${mon} ${dp.year}`)
		: (dp.day ? `${mon} ${dp.day}, ${dp.year}` : `${mon} ${dp.year}`);
}

export function formatMonthShortYear(dateObj, loc) {
	const dp = parseDateParts(dateObj);
	if (!dp) return "";
	if (dp.raw) return dp.raw;
	return dp.month ? `${loc.monthsIeee[dp.month - 1]} ${dp.year}` : String(dp.year);
}

export function formatYearOnly(dateObj) {
	const dp = parseDateParts(dateObj);
	return !dp ? "" : (dp.year != null ? String(dp.year) : dp.raw ?? "");
}

export function formatOrdinal(value, loc) {
	const n = Number.parseInt(value, 10);
	if (!Number.isInteger(n)) return value;
	if (loc.code === "tr-TR") return `${n}.`;
	const mod100 = n % 100;
	if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
	const mod10 = n % 10;
	return `${n}${mod10 === 1 ? "st" : mod10 === 2 ? "nd" : mod10 === 3 ? "rd" : "th"}`;
}

export function formatPageRange(page, loc, expand = false) {
	if (!page) return "";
	const m = PAGE_RANGE_RE.exec(page);
	if (m) {
		const [, p1, n1, p2, n2Raw] = m;
		const n2 = expand && !p1 && !p2 && n2Raw.length < n1.length
			? n1.slice(0, n1.length - n2Raw.length) + n2Raw
			: n2Raw;
		return `${p1}${n1}${loc.pageRangeDelimiter}${p2}${n2}`;
	}
	return page.replace(/\s*[\u2013-]\s*/gu, loc.pageRangeDelimiter);
}

export function pageLabel(page, loc, vancouver = false) {
	if (vancouver) return loc.pageVancouver;
	return PAGE_MULTI_RE.test(page) ? loc.pageMultiple : loc.pageSingle;
}

export function appendPunct(text, punct, piq) {
	if (!text) return "";
	if (text.endsWith("\u201D")) {
		const before = text.length >= 2 ? text[text.length - 2] : "";
		if (punct === ".") {
			if (before === "." || before === "?" || before === "!") return text;
			return piq ? `${text.slice(0, -1)}.\u201D` : `${text}.`;
		}
		if (punct === ",") return before === "," ? text : (piq ? `${text.slice(0, -1)},\u201D` : `${text},`);
	}
	const last = text[text.length - 1];
	if (punct === "." && (last === "." || last === "?" || last === "!")) return text;
	if (punct === "," && last === ",") return text;
	return `${text}${punct}`;
}

export function joinWithPunct(parts, punct, piq) {
	let acc = "";
	for (const part of parts) {
		if (!part) continue;
		acc = acc ? `${appendPunct(acc, punct, piq)} ${part}` : part;
	}
	return acc;
}

function splitNonDroppingParticles(family) {
	const parts = family.split(/\s+/u).filter(Boolean);
	let splitIdx = 0;
	while (splitIdx < parts.length - 1 && parts[splitIdx] === parts[splitIdx].toLowerCase() && NAME_PARTICLES.has(parts[splitIdx])) {
		splitIdx += 1;
	}
	return splitIdx === 0
		? { particles: "", main: family }
		: { particles: parts.slice(0, splitIdx).join(" "), main: parts.slice(splitIdx).join(" ") };
}

export function initializeGiven(given, withPeriods) {
	const out = [];
	for (const word of given.trim().split(/\s+/u).filter(Boolean)) {
		if (word.includes("-")) {
			const hyParts = word.split("-").filter(Boolean).map((sub) => {
				const ch = Array.from(sub.replace(/\.+$/u, ""))[0] ?? "";
				return ch ? (withPeriods ? `${ch}.` : ch) : "";
			}).filter(Boolean);
			if (hyParts.length > 0) out.push(hyParts.join("-"));
		} else if (word.includes(".")) {
			for (const sub of word.split(".").filter(Boolean)) {
				const chars = UPPER_INITIALS_RE.test(sub) ? Array.from(sub) : [Array.from(sub)[0]];
				for (const ch of chars) if (ch) out.push(withPeriods ? `${ch}.` : ch);
			}
		} else if (UPPER_INITIALS_RE.test(word)) {
			for (const ch of Array.from(word)) out.push(withPeriods ? `${ch}.` : ch);
		} else {
			const ch = Array.from(word)[0];
			if (ch) out.push(withPeriods ? `${ch}.` : ch);
		}
	}
	return withPeriods ? out.join(" ") : out.join("");
}

function shortAuthorName(author, withGivenInitials = false) {
	if (author.literal) return author.literal;
	if (!author.family) return "";
	return withGivenInitials && author.given ? `${initializeGiven(author.given, true)} ${author.family}` : author.family;
}

function yearSuffixLabel(idx) {
	let n = idx;
	let out = "";
	do {
		out = String.fromCharCode(97 + (n % 26)) + out;
		n = Math.floor(n / 26) - 1;
	} while (n >= 0);
	return out;
}

function dateSortParts(item, fullDate) {
	const dp = parseDateParts(item.issued);
	if (!dp) return { group: 0, key: "" };
	if (dp.year == null) return { group: 1, key: dp.raw ?? "" };
	const y = String(dp.year).padStart(4, "0");
	if (!fullDate) return { group: 1, key: y };
	return { group: 1, key: `${y}-${dp.month != null ? pad2(dp.month) : "00"}-${dp.day != null ? pad2(dp.day) : "00"}` };
}

function disambiguateEtAlCounts(items, renderSig, fullAuthorKey) {
	const useFirstMap = new Map(items.map((it) => [it.id, 1]));
	for (let pass = 0; pass < 8; pass += 1) {
		const bySig = new Map();
		let changed = false;
		for (const item of items) {
			if (item.author.length < 3) continue;
			const sig = renderSig(item, useFirstMap.get(item.id));
			const bucket = bySig.get(sig) ?? [];
			bucket.push(item);
			bySig.set(sig, bucket);
		}
		for (const bucket of bySig.values()) {
			if (bucket.length < 2 || new Set(bucket.map(fullAuthorKey)).size < 2) continue;
			for (const it of bucket) {
				const cur = useFirstMap.get(it.id);
				if (cur < it.author.length) {
					useFirstMap.set(it.id, cur + 1);
					changed = true;
				}
			}
		}
		if (!changed) break;
	}
	return useFirstMap;
}

// --- APA 7 (ayrıca `numeric` kaynakça gövdesi) ---

function formatApaAuthorSingle(author) {
	if (author.literal) return author.literal;
	if (author.family && author.given) return `${author.family}, ${initializeGiven(author.given, true)}`;
	return author.family || "";
}

function formatApaAuthorList(authors) {
	const formatted = authors.map(formatApaAuthorSingle).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	if (formatted.length <= 20) return `${formatted.slice(0, -1).join(", ")}, & ${formatted[formatted.length - 1]}`;
	return `${formatted.slice(0, 19).join(", ")}, \u2026 ${formatted[formatted.length - 1]}`;
}

const isApaPublishedConf = (item) => Boolean(item.issue || item.page || item.volume || item.editor.length > 0);
const isApaFullDateType = (item) =>
	APA_FULL_DATE_TYPES.has(item.type) ||
	((item.type === "interview" || item.type === "paper-conference") && !isApaPublishedConf(item));

function apaAuthorSortKey(item, capThree = false) {
	const list = item.author.length > 0 ? item.author : item.editor;
	if (list.length > 0) {
		const slice = capThree && list.length >= 3 ? list.slice(0, 1) : list;
		return slice.map((a) => (a.literal ? a.literal : `${a.family ?? ""}, ${a.given ? initializeGiven(a.given, true) : ""}`)).join(" ");
	}
	return (item.type === "software" || item.type === "webpage") && item.publisher ? item.publisher : item.title;
}

function compareApaItems(a, b, collator) {
	const authCmp = collator.compare(apaAuthorSortKey(a), apaAuthorSortKey(b));
	if (authCmp !== 0) return authCmp;
	const da = dateSortParts(a, isApaFullDateType(a));
	const db = dateSortParts(b, isApaFullDateType(b));
	if (da.group !== db.group) return da.group - db.group;
	return collator.compare(da.key, db.key) || collator.compare(a.title, b.title) || collator.compare(a.volume, b.volume);
}

function computeApaYearSuffixes(items, locale) {
	const collator = getCollator(locale);
	const groups = new Map();
	for (const item of items) {
		const authKey = item.author.length > 0
			? formatApaAuthorList(item.author)
			: item.editor.length > 0
				? formatApaAuthorList(item.editor)
				: (item.type === "software" || item.type === "webpage") && item.publisher ? item.publisher : item.title;
		const key = `${authKey}\0${formatYearOnly(item.issued) || "__nd__"}`;
		const list = groups.get(key) ?? [];
		list.push(item);
		groups.set(key, list);
	}
	const suffixes = new Map();
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const sorted = [...group].sort((a, b) => compareApaItems(a, b, collator));
		sorted.forEach((it, i) => suffixes.set(it.id, yearSuffixLabel(i)));
	}
	return suffixes;
}

function formatApaDate(item, loc, yearSuffix) {
	const dp = parseDateParts(item.issued);
	if (!dp) return `(${loc.noDateShort}${yearSuffix ? `-${yearSuffix}` : ""})`;
	const yearStr = `${dp.year != null ? dp.year : dp.raw}${yearSuffix}`;
	if (dp.year != null && dp.month != null && isApaFullDateType(item)) {
		const mon = loc.monthsLong[dp.month - 1];
		return `(${yearStr}, ${dp.day != null ? `${mon} ${dp.day}` : mon})`;
	}
	return `(${yearStr})`;
}

function formatApaIdentifierMono(item, loc) {
	const parts = [];
	if (item.edition) {
		parts.push(NUMERIC_ONLY_RE.test(item.edition) ? `${formatOrdinal(item.edition, loc)} ${loc.editionShort}` : item.edition);
	}
	if (item.volume && NUMERIC_ONLY_RE.test(item.volume)) parts.push(`${capitalizeFirst(loc.volumeShort, loc.code)} ${item.volume}`);
	if (item.issue) parts.push(`${capitalizeFirst(loc.issueLong, loc.code)} ${item.issue}`);
	if (item.page) parts.push(`${pageLabel(item.page, loc)} ${formatPageRange(item.page, loc, true)}`);
	return parts.length > 0 ? `(${parts.join(", ")})` : "";
}

function formatApaDescription(item, loc) {
	if (item.type === "thesis") {
		const inner = [item.genre ? capitalizeFirst(item.genre, loc.code) : "", (item.DOI || item.URL) && item.publisher ? item.publisher : ""].filter(Boolean);
		return inner.length > 0 ? `[${inner.join(", ")}]` : "";
	}
	const deferToSource = Boolean(item.containerTitle) &&
		(item.type === "document" || item.type === "report" || item.type === "software" || item.type === "standard" ||
			(item.type === "paper-conference" && !isApaPublishedConf(item)));
	if (deferToSource) return "";
	if (item.genre) return `[${capitalizeFirst(item.genre, loc.code)}]`;
	const generic = loc.genericTypes[item.type];
	if (generic && (item.type !== "manuscript" || (!item.containerTitle && !item.DOI && !item.publisher && !item.URL))) {
		return `[${capitalizeFirst(generic, loc.code)}]`;
	}
	return "";
}

function formatApaEntry(item, loc, yearSuffix = "") {
	const piq = loc.punctuationInQuote;
	const hasAuthors = item.author.length > 0;
	const hasEditors = item.editor.length > 0;
	const isSerial = APA_SERIAL_TYPES.has(item.type) && !hasEditors;
	const isWebOrPost = item.type === "post" || item.type === "webpage";
	const monoIdAllowed = !APA_NO_MONO_ID_TYPES.has(item.type) || hasEditors;

	let authorPart = "";
	let titleSubstituted = false;
	let publisherSubstituted = false;
	if (hasAuthors) {
		authorPart = formatApaAuthorList(item.author);
	} else if (hasEditors) {
		const edLabel = capitalizeFirst(item.editor.length > 1 ? loc.editorMultiple : loc.editorSingle, loc.code);
		authorPart = `${formatApaAuthorList(item.editor)} (${edLabel})`;
	} else if ((item.type === "software" || item.type === "webpage") && item.publisher) {
		authorPart = item.publisher;
		publisherSubstituted = true;
	} else {
		titleSubstituted = true;
		authorPart = [item.title, !item.containerTitle && monoIdAllowed ? formatApaIdentifierMono(item, loc) : ""].filter(Boolean).join(" ");
	}

	const datePart = formatApaDate(item, loc, yearSuffix);
	const desc = formatApaDescription(item, loc);
	const titleBlock = titleSubstituted
		? desc
		: [item.title, !item.containerTitle && monoIdAllowed ? formatApaIdentifierMono(item, loc) : "", desc].filter(Boolean).join(" ");

	const sourceParts = [];
	if (!isWebOrPost) {
		if (isSerial) {
			const serialBits = [
				item.containerTitle ? titleCaseEn(item.containerTitle, loc.code) : "",
				item.volume || item.issue ? `${item.volume}${item.issue ? `(${item.issue})` : ""}` : "",
				item.page ? formatPageRange(item.page, loc, true) : "",
			].filter(Boolean);
			if (serialBits.length > 0) sourceParts.push(serialBits.join(", "));
		} else if (item.containerTitle) {
			const lead = capitalizeFirst(item.type === "song" ? loc.onTerm : loc.inTerm, loc.code);
			const edPrefix = hasEditors && hasAuthors
				? `${item.editor.map((e) => (e.literal ? e.literal : `${e.given ? `${initializeGiven(e.given, true)} ` : ""}${e.family}`)).join(", & ")} (${capitalizeFirst(item.editor.length > 1 ? loc.editorMultiple : loc.editorSingle, loc.code)}), `
				: "";
			const monoId = monoIdAllowed ? formatApaIdentifierMono(item, loc) : "";
			const monoDesc = (item.type === "document" || item.type === "report" || item.type === "software" || item.type === "standard") && item.genre
				? `[${capitalizeFirst(item.genre, loc.code)}]`
				: "";
			sourceParts.push([`${lead} ${edPrefix}${item.containerTitle}`, monoId, monoDesc].filter(Boolean).join(" "));
		}
	}
	if (item.publisher && !publisherSubstituted) {
		if (item.type === "thesis") {
			if (!item.DOI && !item.URL) sourceParts.push(item.publisher);
		} else if (!APA_NO_PUBLISHER_TYPES.has(item.type) || hasEditors) {
			sourceParts.push(item.publisher);
		}
	}
	if (isWebOrPost && item.containerTitle) sourceParts.push(titleCaseEn(item.containerTitle, loc.code));

	const core = appendPunct(joinWithPunct([authorPart, datePart, titleBlock, joinWithPunct(sourceParts, ".", piq)], ".", piq), ".", piq);
	const accessPart = item.DOI
		? `https://doi.org/${item.DOI}`
		: item.URL
			? (!item.issued && item.accessed
				? `${capitalizeFirst(loc.retrieved, loc.code)} ${formatTextDate(item.accessed, loc)}, ${loc.from} ${item.URL}`
				: item.URL)
			: "";
	return accessPart ? `${core} ${accessPart}` : core;
}

function formatApaCitationAuthor(item, loc, useFirst, needsInitials) {
	const authors = item.author.length > 0 ? item.author : item.editor;
	if (authors.length === 0) {
		if ((item.type === "software" || item.type === "webpage") && item.publisher) return item.publisher;
		const t = titleCaseEn(item.title, loc.code);
		return APA_NO_QUOTE_SHORT_TYPES.has(item.type) || !item.containerTitle ? t : quoteText(t, loc);
	}
	const primary = authors[0];
	const firstStr = shortAuthorName(primary, Boolean(primary.family && primary.given && needsInitials.has(primary.family.toLowerCase())));
	if (authors.length === 1) return firstStr;
	if (authors.length === 2) return `${firstStr} & ${shortAuthorName(authors[1])}`;
	if (useFirst >= authors.length - 1) {
		return `${[firstStr, ...authors.slice(1, -1).map((a) => shortAuthorName(a))].join(", ")}, & ${shortAuthorName(authors[authors.length - 1])}`;
	}
	return useFirst === 1
		? `${firstStr} ${loc.etAl}`
		: `${[firstStr, ...authors.slice(1, useFirst).map((a) => shortAuthorName(a))].join(", ")}, ${loc.etAl}`;
}

export function renderApaCitationCluster(cslItems, locale) {
	const loc = getLocale(locale);
	const collator = getCollator(locale);
	const items = cslItems.map(sanitizeItem);
	const yearSuffixes = computeApaYearSuffixes(items, locale);

	const familyGivens = new Map();
	for (const item of items) {
		const a0 = item.author[0] ?? item.editor[0];
		if (!a0 || a0.literal || !a0.family || !a0.given) continue;
		const fk = a0.family.toLowerCase();
		const set = familyGivens.get(fk) ?? new Set();
		set.add(initializeGiven(a0.given, true).toLowerCase());
		familyGivens.set(fk, set);
	}
	const needsInitials = new Set([...familyGivens].filter(([, s]) => s.size > 1).map(([k]) => k));
	const useFirstMap = disambiguateEtAlCounts(
		items,
		(it, n) => `${formatApaCitationAuthor(it, loc, n, needsInitials)}\0${formatYearOnly(it.issued) || "__nd__"}`,
		(it) => formatApaAuthorList(it.author),
	);

	const sorted = [...items].sort((a, b) => {
		const aCmp = collator.compare(apaAuthorSortKey(a, true), apaAuthorSortKey(b, true));
		if (aCmp !== 0) return aCmp;
		const da = dateSortParts(a, isApaFullDateType(a));
		const db = dateSortParts(b, isApaFullDateType(b));
		if (da.group !== db.group) return da.group - db.group;
		return collator.compare(da.key, db.key) || collator.compare(yearSuffixes.get(a.id) ?? "", yearSuffixes.get(b.id) ?? "");
	});

	const groups = [];
	for (const item of sorted) {
		const authorStr = formatApaCitationAuthor(item, loc, useFirstMap.get(item.id), needsInitials);
		const suffix = yearSuffixes.get(item.id) ?? "";
		const year = formatYearOnly(item.issued);
		const dateStr = year ? `${year}${suffix}` : `${loc.noDateShort}${suffix ? `-${suffix}` : ""}`;
		const prev = groups[groups.length - 1];
		if (prev && prev.authorStr === authorStr) prev.dates.push(dateStr);
		else groups.push({ authorStr, dates: [dateStr] });
	}
	return `(${groups.map((g) => joinWithPunct([g.authorStr, g.dates.join(", ")], ",", loc.punctuationInQuote)).join("; ")})`;
}

export function renderApaBibliography(cslItems, locale, nosort = false) {
	const loc = getLocale(locale);
	const collator = getCollator(locale);
	const sanitized = cslItems.map(sanitizeItem);
	const ordered = !nosort ? [...sanitized].sort((a, b) => compareApaItems(a, b, collator)) : sanitized;
	const suffixes = computeApaYearSuffixes(ordered, locale);
	return ordered.map((item, idx) => ({
		id: String(item.id),
		index: idx + 1,
		text: formatApaEntry(item, loc, suffixes.get(item.id) ?? ""),
	}));
}

// --- İSNAD 2. Baskı (metin içi) ---

function formatIsnadAuthorSingle(author) {
	if (author.literal) return author.literal;
	if (author.family && author.given) {
		const { particles, main } = splitNonDroppingParticles(author.family);
		return particles ? `${main}, ${author.given} ${particles}` : `${author.family}, ${author.given}`;
	}
	return author.family || "";
}

function formatIsnadAuthorList(authors, loc) {
	const formatted = authors.map(formatIsnadAuthorSingle).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	return formatted.length === 2 ? `${formatted[0]} - ${formatted[1]}` : `${formatted[0]} ${loc.etAl}`;
}

function compareIsnadItems(a, b, collator) {
	const keyOf = (it) => {
		const list = it.author.length > 0 ? it.author : it.editor;
		return list.length > 0 ? list.map(formatIsnadAuthorSingle).join(" ") : it.title;
	};
	return (
		collator.compare(keyOf(a), keyOf(b)) ||
		collator.compare(a.title, b.title) ||
		collator.compare(a.genre, b.genre) ||
		collator.compare(dateSortParts(a, true).key, dateSortParts(b, true).key)
	);
}

function formatIsnadEdition(item, loc) {
	if (!item.edition || !ISNAD_EDITION_TYPES.has(item.type)) return "";
	return NUMERIC_ONLY_RE.test(item.edition)
		? `${formatOrdinal(item.edition, loc)} ${loc.editionIsnad}`
		: appendPunct(capitalizeFirst(item.edition, loc.code), ".", false);
}

function formatIsnadIssued(item, loc) {
	if (item.issued) {
		if (ISNAD_SUPPRESS_ISSUED_TYPES.has(item.type)) return "";
		return ISNAD_YEAR_ONLY_TYPES.has(item.type) ? formatYearOnly(item.issued) : formatTextDate(item.issued, loc);
	}
	return (item.accessed && item.URL) || ISNAD_NO_NODATE_TYPES.has(item.type) ? "" : loc.noDateIsnad;
}

function formatIsnadEntry(item, loc) {
	const piq = loc.punctuationInQuote;
	const isJournalLike = item.type === "article-journal" || item.type === "article-magazine" || item.type === "article-newspaper";
	const isChapterLike = item.type === "chapter" || item.type === "paper-conference" || item.type === "entry-dictionary" || item.type === "entry-encyclopedia";

	let contribPart = "";
	let containerSubstituted = false;
	if (item.author.length > 0) {
		contribPart = formatIsnadAuthorList(item.author, loc);
	} else if (item.editor.length > 0 && item.type !== "entry-encyclopedia") {
		contribPart = `${formatIsnadAuthorList(item.editor, loc)} (${loc.editorIsnad})`;
	} else if ((item.type === "webpage" || item.type === "post-weblog" || item.type === "article-newspaper") && item.containerTitle) {
		contribPart = item.type === "article-newspaper" ? titleCaseEn(item.containerTitle, loc.code) : item.containerTitle;
		containerSubstituted = true;
	}

	const titled = titleCaseEn(item.title, loc.code);
	const titlePart = ISNAD_ITALIC_TYPES.has(item.type)
		? titled
		: item.type === "patent" ? `${item.title}. Patent` : quoteText(titled, loc);
	const descPart = item.genre && !ISNAD_NO_GENRE_DESC_TYPES.has(item.type) ? capitalizeAllWords(item.genre, loc.code) : "";

	let containerPart = "";
	if (item.containerTitle && !containerSubstituted && item.type !== "bill" && item.type !== "legislation" && item.type !== "legal_case") {
		containerPart = item.type === "webpage"
			? item.containerTitle
			: item.type === "post-weblog" ? `${titleCaseEn(item.containerTitle, loc.code)} (blog)` : titleCaseEn(item.containerTitle, loc.code);
	}

	const pubPlacePub = [item.publisherPlace, item.publisher].filter(Boolean).join(": ");
	const issuedStr = formatIsnadIssued(item, loc);
	let body = joinWithPunct([contribPart, titlePart, descPart, containerPart], ".", piq);

	if (isJournalLike) {
		const volIssue = item.volume && item.issue ? `${item.volume}/${item.issue}` : (item.volume || item.issue);
		if (volIssue) body = body ? `${body} ${volIssue}` : volIssue;
		if ((item.type === "article-newspaper" || Boolean(volIssue)) && issuedStr) {
			body = body ? `${body} (${issuedStr})` : `(${issuedStr})`;
		}
		if (item.page) body = joinWithPunct([body, formatPageRange(item.page, loc, true)], ",", piq);
	} else {
		if (isChapterLike && item.page) {
			body = joinWithPunct([body, `${item.volume ? `${item.volume}/` : ""}${formatPageRange(item.page, loc, true)}`], ".", piq);
		}
		if (pubPlacePub) {
			const bits = [pubPlacePub, formatIsnadEdition(item, loc), item.type === "thesis" && item.genre ? capitalizeAllWords(item.genre, loc.code) : "", issuedStr].filter(Boolean);
			body = joinWithPunct([body, bits.join(", ")], ".", piq);
		} else if (item.type === "report") {
			if (issuedStr) body = body ? `${body} (${issuedStr})` : `(${issuedStr})`;
		} else if (issuedStr) {
			body = joinWithPunct([body, issuedStr], ",", piq);
		}
	}

	const accessParts = [];
	if (item.type === "webpage" && item.issued) {
		accessParts.push(formatTextDate(item.issued, loc));
		if (item.accessed) accessParts.push(`${capitalizeFirst(loc.accessed, loc.code)} ${formatTextDate(item.accessed, loc)}`);
	} else if ((!item.issued || item.type === "legislation" || item.type === "legal_case" || item.type === "song" || item.type === "article") && item.accessed) {
		accessParts.push(`${capitalizeFirst(loc.accessed, loc.code)} ${formatTextDate(item.accessed, loc)}`);
	}
	if (item.DOI) accessParts.push(`https://doi.org/${item.DOI}`);
	else if (item.URL) accessParts.push(item.URL);

	const core = appendPunct(body, ".", piq);
	return accessParts.length > 0 ? joinWithPunct([core, ...accessParts], ".", piq) : core;
}

function formatIsnadCitationAuthor(item, loc, useFirst) {
	const authors = item.author.length > 0 ? item.author : item.editor;
	if (authors.length === 1) return shortAuthorName(authors[0]);
	if (authors.length === 2) return `${shortAuthorName(authors[0])} - ${shortAuthorName(authors[1])}`;
	if (authors.length >= 3) {
		return useFirst >= authors.length - 1
			? authors.map((a) => shortAuthorName(a)).join(" - ")
			: `${authors.slice(0, useFirst).map((a) => shortAuthorName(a)).join(" - ")} ${loc.etAl}`;
	}
	if ((item.type === "article-newspaper" || item.type === "entry-dictionary") && item.containerTitle) return item.containerTitle;
	const t = titleCaseEn(item.title, loc.code);
	return ISNAD_ITALIC_TYPES.has(item.type) || item.type === "patent" ? t : quoteText(t, loc);
}

export function renderIsnadCitationCluster(cslItems, locale) {
	const loc = getLocale(locale);
	const items = cslItems.map(sanitizeItem);
	const useFirstMap = disambiguateEtAlCounts(
		items,
		(it, n) => `${formatIsnadCitationAuthor(it, loc, n)}\0${formatYearOnly(it.issued) || "__nd__"}`,
		(it) => it.author.map(formatIsnadAuthorSingle).join(" - "),
	);
	const rendered = items.map((item) => {
		const authStr = formatIsnadCitationAuthor(item, loc, useFirstMap.get(item.id));
		const dateStr = item.issued
			? (ISNAD_FULL_INTEXT_DATE_TYPES.has(item.type) ? formatTextDate(item.issued, loc) : formatYearOnly(item.issued))
			: (ISNAD_ACCESSED_FALLBACK_TYPES.has(item.type) && item.accessed ? formatTextDate(item.accessed, loc) : "");
		return joinWithPunct([authStr, dateStr], ",", loc.punctuationInQuote);
	});
	return `(${rendered.join("; ")})`;
}

export function renderIsnadBibliography(cslItems, locale, nosort = false) {
	const loc = getLocale(locale);
	const collator = getCollator(locale);
	const sanitized = cslItems.map(sanitizeItem);
	const ordered = !nosort ? [...sanitized].sort((a, b) => compareIsnadItems(a, b, collator)) : sanitized;
	return ordered.map((item, idx) => ({ id: String(item.id), index: idx + 1, text: formatIsnadEntry(item, loc) }));
}
