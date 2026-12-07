// Saf JavaScript (MIT, sıfır dış bağımlılık) CSL 1.0.2 ortak yardımcıları:
// yerel tabloları, Türkçe uyumlu katlama, ad/tarih/sayfa/noktalama ve önbellek anahtarı.

export const NAME_PARTICLES = new Set([
	"van", "von", "de", "del", "della", "der", "den", "la", "le", "les",
	"da", "das", "do", "dos", "di", "du", "ter", "ten", "te", "al", "el", "bin", "ibn",
]);

export const NAME_SUFFIXES = new Set([
	"jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v", "vi", "esq", "esq.",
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

const HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/giu;
const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash);|&#(?:38|60|62|34|39|160|8211|8212|x27);/giu;
const NEED_COLLAPSE_WS_RE = /[^\S ]| {2}/u;
const WS_MULTI_RE = /\s+/gu;
const SINGLE_WS_RE = /\s/u;
export const NUMERIC_ONLY_RE = /^\d+$/u;
export const CONSONANT_INITIALS_RE = /^[BCDFGHJKLMNPQRSTVWXZÇĞŞ]{2,3}$/u;
const TWO_LETTER_UPPER_RE = /^[A-ZÇĞİÖŞÜ]{2}$/u;
const TURKISH_SPECIFIC_RE = /[çğıİöşüÇĞÖŞÜ]/u;
const PAGE_RANGE_RE = /^([A-Za-z]*)(\d+)\s*[\u2013-]\s*([A-Za-z]*)(\d+)$/u;
const PAGE_MULTI_RE = /[\u2013,-]|\band\b|&/iu;
const WS_SPLIT_RE = /\s+/u;
const YEAR_4_RE = /\b(\d{4})\b/u;
const YEAR_EXACT_RE = /^(\d{4})$/u;
const YEAR_RANGE_RE = /^(\d{4})\s*[\u2013-]\s*(\d{4})$/u;
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/u;
const SINGLE_INITIAL_RE = /^[\p{Lu}]\.?$/u;
const DOTTED_INITIALS_RE = /^(?:[\p{Lu}]\.){2,3}$/u;
const CORPORATE_AUTHOR_LOWER_RE =
	/(?<![\p{L}\p{N}_])(organization|organisation|consortium|collaboration|group|institute|university|ministry|association|committee|society|council|department|center|centre|agency|foundation|network|project|team|board|commission|authority|bank|bureau|academy|kurumu|bakanlığı|üniversitesi|derneği|grubu|enstitüsü|komisyonu|merkezi|vakfı|başkanlığı|müdürlüğü|teşkilatı|örgütü|birliği|meclisi|kurulu|tübitak|yök|tüik|who|unesco|oecd|unicef|ieee|acm)(?![\p{L}\p{N}_])/u;
const ABBREV_DOT_RE =
	/(?:^|[\s,(.-])(?:vd|et al|ve ark|ed|eds|bs|c|sy|s|ss|p|pp|vol|no|ch|jr|sr|inc|ltd|co|corp|dept|univ|assoc|inst|rev|dr|prof|st|ts|t\.y|n\.d|trans|çev|[\p{L}])\.$/iu;

const LOCALES = Object.freeze({
	"tr-TR": Object.freeze({
		code: "tr-TR", punctuationInQuote: false, openQuote: "\u201C", closeQuote: "\u201D",
		pageRangeDelimiter: "-", and: "ve", etAl: "vd.", etAlVancouver: "ve ark.",
		noDateShort: "t.y.", noDateIsnad: "ts.", inTerm: "içinde", inVancouver: "İçinde", onTerm: "üzerinde",
		retrieved: "erişim", from: "adresinden", accessed: "erişim", accessedVancouver: "Erişim Tarihi",
		availableAt: "erişim adresi", availableAtVancouver: "Erişim Adresi", online: "çevrimiçi", internet: "Internet",
		editionShort: "bs.", editionIsnad: "Basım", volumeShort: "c.", issueShort: "sy.", issueLong: "sayı",
		numberShort: "No.", patentTerm: "Patent",
		pageSingle: "s.", pageMultiple: "ss.", pageVancouver: "s.",
		editorSingle: "ed.", editorMultiple: "ed.", editorIsnad: "ed.",
		editorVancouverSingle: "ed.", editorVancouverMultiple: "ed.",
		translatorShort: "çev.", translatorIsnad: "çev.",
		bcePrefix: "M.Ö. ", bceSuffix: "",
		seasons: ["İlkbahar", "Yaz", "Sonbahar", "Kış"],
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
		numberShort: "No.", patentTerm: "Patent",
		pageSingle: "p.", pageMultiple: "pp.", pageVancouver: "p.",
		editorSingle: "Ed.", editorMultiple: "Eds.", editorIsnad: "ed.",
		editorVancouverSingle: "editor", editorVancouverMultiple: "editors",
		translatorShort: "Trans.", translatorIsnad: "trans.",
		bcePrefix: "", bceSuffix: " BCE",
		seasons: ["Spring", "Summer", "Fall", "Winter"],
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

export function cleanCslOutput(text) {
	if (typeof text !== "string") return "";
	let out = text;
	if (out.includes("<")) out = out.replace(HTML_TAG_RE, "");
	if (out.includes("&")) out = out.replace(HTML_ENTITY_RE, (m) => HTML_ENTITY_MAP[m.toLowerCase()] ?? m);
	const trimmed = out.trim();
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

export const getLocale = (locale) => LOCALES[locale] ?? LOCALES["tr-TR"];
export const getCollator = (locale) => COLLATORS[locale] ?? COLLATORS["tr-TR"];
export const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
export const quoteText = (text, loc) => (text ? `${loc.openQuote}${text}${loc.closeQuote}` : "");

/** Türkçe uyumlu küçük harf katlama (`IŞIK`/`Işık` → `ışık`, `İbrahim`/`ibrahim` → `ibrahim`). */
export function caseFoldName(text, localeCode = "tr-TR") {
	if (!text) return "";
	const nfc = text.normalize("NFC");
	if (localeCode === "tr-TR" || TURKISH_SPECIFIC_RE.test(nfc)) {
		return nfc.toLocaleLowerCase("tr-TR");
	}
	return nfc.toLowerCase().replace(/\u0307/gu, "");
}

/** Kimlik eşleme ve tekilleştirme anahtarı (`İzmir2024` ↔ `izmir2024`, `IŞIK2024` ↔ `ışık2024`, `ISO2024` ↔ `iso2024`). */
export function foldIdKey(text) {
	if (!text) return "";
	return text.normalize("NFC").replace(/İ/gu, "i").toLowerCase().replace(/\u0307/gu, "").replace(/ı/gu, "i");
}

/** Sözcüğün tamamen büyük harfli (>=2 harf) olup olmadığını denetler. */
export function isAllCapsWord(text) {
	if (typeof text !== "string") return false;
	const letters = text.replace(/[^\p{L}]/gu, "");
	if (letters.length < 2) return false;
	return letters === letters.toLocaleUpperCase("tr-TR") && letters !== letters.toLocaleLowerCase("tr-TR");
}

/** Döngüsel nesne ve BigInt güvenli LRU önbellek anahtarı üretir; serileştirilemezse `null` döner. */
export function safeCacheKey(style, locale, payload, extra = "") {
	try {
		const body = JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
		return extra ? `${style}\0${locale}\0${extra}\0${body}` : `${style}\0${locale}\0${body}`;
	} catch {
		return null;
	}
}

export function sanitizeName(name) {
	if (!name || typeof name !== "object" || Array.isArray(name)) return null;
	if (typeof name.literal === "string") {
		const literal = cleanCslOutput(name.literal);
		if (literal) return { literal };
	}
	const family = typeof name.family === "string" ? cleanCslOutput(name.family) : "";
	const given = typeof name.given === "string" ? cleanCslOutput(name.given) : "";
	const suffix = typeof name.suffix === "string" ? cleanCslOutput(name.suffix) : "";
	const nonDropping = typeof name["non-dropping-particle"] === "string" ? cleanCslOutput(name["non-dropping-particle"]) : "";
	const dropping = typeof name["dropping-particle"] === "string" ? cleanCslOutput(name["dropping-particle"]) : "";
	if (family || nonDropping) {
		const out = {};
		if (family) out.family = family;
		if (given) out.given = given;
		if (suffix) out.suffix = suffix;
		if (nonDropping) out["non-dropping-particle"] = nonDropping;
		if (dropping) out["dropping-particle"] = dropping;
		return out;
	}
	return given ? { literal: given } : null;
}

export function displayFamily(author) {
	if (!author) return "";
	const ndp = author["non-dropping-particle"] ?? "";
	const fam = author.family ?? "";
	return ndp && fam ? `${ndp} ${fam}` : fam || ndp;
}

function parsePartTuple(tuple, fallbackSeason = null) {
	if (!Array.isArray(tuple) || tuple.length === 0 || tuple[0] == null) return null;
	const rawY = tuple[0];
	if (typeof rawY !== "number" && typeof rawY !== "string" && typeof rawY !== "bigint") return null;
	const yStr = String(rawY).trim();
	if (!/^-?\d{1,5}$/u.test(yStr)) return null;
	const year = Number.parseInt(yStr, 10);
	if (!Number.isInteger(year) || year === 0 || year < -9999 || year > 9999) return null;

	let month = null;
	let season = null;
	if (tuple[1] != null) {
		const m = Number.parseInt(String(tuple[1]), 10);
		if (Number.isInteger(m)) {
			if (m >= 1 && m <= 12) month = m;
			else if (m >= 21 && m <= 24) season = m - 20;
		}
	}
	if (season == null && fallbackSeason != null) {
		const s = Number.parseInt(String(fallbackSeason), 10);
		if (Number.isInteger(s) && s >= 1 && s <= 4) season = s;
	}
	let day = null;
	if (month != null && tuple[2] != null) {
		const d = Number.parseInt(String(tuple[2]), 10);
		if (Number.isInteger(d) && d >= 1 && d <= 31) day = d;
	}
	return { year, month, day, season };
}

export function parseDateParts(dateObj) {
	if (!dateObj || typeof dateObj !== "object" || Array.isArray(dateObj)) return null;
	const parts = dateObj["date-parts"];
	if (Array.isArray(parts) && parts.length > 0) {
		const start = parsePartTuple(parts[0], dateObj.season);
		if (start) {
			const end = parts.length > 1 ? parsePartTuple(parts[1]) : null;
			return {
				year: start.year,
				month: start.month,
				day: start.day,
				season: start.season,
				endYear: end?.year ?? null,
				endMonth: end?.month ?? null,
				endDay: end?.day ?? null,
				endSeason: end?.season ?? null,
				raw: null,
			};
		}
	}
	const raw = cleanCslOutput(typeof dateObj.raw === "string" ? dateObj.raw : typeof dateObj.literal === "string" ? dateObj.literal : "");
	return raw
		? { year: null, month: null, day: null, season: null, endYear: null, endMonth: null, endDay: null, endSeason: null, raw }
		: null;
}

export function sanitizeItem(item) {
	const src = item && typeof item === "object" && !Array.isArray(item) ? item : {};
	const parsedIssued = parseDateParts(src.issued);
	const parsedAccessed = parseDateParts(src.accessed);
	return {
		id: src.id ?? "",
		type: typeof src.type === "string" && src.type ? src.type : "document",
		title: cleanCslOutput(src.title),
		author: Array.isArray(src.author) ? src.author.map(sanitizeName).filter(Boolean) : [],
		editor: Array.isArray(src.editor) ? src.editor.map(sanitizeName).filter(Boolean) : [],
		translator: Array.isArray(src.translator) ? src.translator.map(sanitizeName).filter(Boolean) : [],
		issued: parsedIssued ? src.issued : null,
		accessed: parsedAccessed ? src.accessed : null,
		status: cleanCslOutput(src.status),
		containerTitle: cleanCslOutput(src["container-title"]),
		publisher: cleanCslOutput(src.publisher),
		publisherPlace: cleanCslOutput(src["publisher-place"]),
		edition: cleanCslOutput(src.edition),
		genre: cleanCslOutput(src.genre),
		volume: cleanCslOutput(src.volume),
		issue: cleanCslOutput(src.issue),
		number: cleanCslOutput(src.number),
		page: cleanCslOutput(src.page),
		DOI: cleanCslOutput(src.DOI),
		URL: cleanCslOutput(src.URL),
	};
}

export function capitalizeFirst(text, localeCode) {
	if (!text) return "";
	const chars = Array.from(text);
	const upper = chars[0].toLocaleUpperCase(localeCode);
	return upper === chars[0] ? text : upper + chars.slice(1).join("");
}

export function capitalizeAllWords(text, localeCode) {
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

export function formatYearNumber(year, loc) {
	if (year == null) return "";
	if (year < 0) {
		const absY = Math.abs(year);
		const active = loc ?? LOCALES["en-US"];
		return `${active.bcePrefix}${absY}${active.bceSuffix}`;
	}
	return String(year);
}

function formatSingleDate(year, month, day, season, loc, ieeeMode) {
	const yStr = formatYearNumber(year, loc);
	if (month == null) {
		if (season != null) return `${loc.seasons[season - 1]} ${yStr}`;
		return yStr;
	}
	if (ieeeMode && loc.code === "en-US") {
		const mon = loc.monthsIeee[month - 1];
		return day ? `${mon} ${pad2(day)}, ${yStr}` : `${mon} ${yStr}`;
	}
	const mon = loc.monthsLong[month - 1];
	return loc.code === "tr-TR"
		? (day ? `${pad2(day)} ${mon} ${yStr}` : `${mon} ${yStr}`)
		: (day ? `${mon} ${day}, ${yStr}` : `${mon} ${yStr}`);
}

export function formatTextDate(dateObj, loc, ieeeMode = false) {
	const dp = parseDateParts(dateObj);
	if (!dp) return "";
	if (dp.raw) return dp.raw;
	const startStr = formatSingleDate(dp.year, dp.month, dp.day, dp.season, loc, ieeeMode);
	if (dp.endYear == null) return startStr;
	const endStr = formatSingleDate(dp.endYear, dp.endMonth, dp.endDay, dp.endSeason, loc, ieeeMode);
	return endStr && endStr !== startStr ? `${startStr}${loc.pageRangeDelimiter}${endStr}` : startStr;
}

export function formatMonthShortYear(dateObj, loc) {
	const dp = parseDateParts(dateObj);
	if (!dp) return "";
	if (dp.raw) return dp.raw;
	const startY = formatYearNumber(dp.year, loc);
	const startStr = dp.month
		? `${loc.monthsIeee[dp.month - 1]} ${startY}`
		: dp.season
			? `${loc.seasons[dp.season - 1]} ${startY}`
			: startY;
	if (dp.endYear == null) return startStr;
	const endY = formatYearNumber(dp.endYear, loc);
	const endStr = dp.endMonth
		? `${loc.monthsIeee[dp.endMonth - 1]} ${endY}`
		: dp.endSeason
			? `${loc.seasons[dp.endSeason - 1]} ${endY}`
			: endY;
	return endStr && endStr !== startStr ? `${startStr}${loc.pageRangeDelimiter}${endStr}` : startStr;
}

export function formatYearOnly(dateObj, loc) {
	const dp = parseDateParts(dateObj);
	if (!dp) return "";
	if (dp.year == null) return dp.raw ?? "";
	const startY = formatYearNumber(dp.year, loc);
	if (dp.endYear != null && dp.endYear !== dp.year) {
		const delim = loc ? loc.pageRangeDelimiter : "\u2013";
		return `${startY}${delim}${formatYearNumber(dp.endYear, loc)}`;
	}
	return startY;
}

export function dateSortParts(item, fullDate) {
	const dp = parseDateParts(item.issued);
	if (!dp) return item.status ? { group: 2, key: item.status } : { group: 0, key: "" };
	if (dp.year == null) return { group: 1, key: dp.raw ?? "" };
	const y = String(dp.year + 10000).padStart(5, "0");
	if (!fullDate) return { group: 1, key: y };
	const m = dp.month != null ? pad2(dp.month) : dp.season != null ? String(20 + dp.season) : "00";
	return { group: 1, key: `${y}-${m}-${dp.day != null ? pad2(dp.day) : "00"}` };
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

function isWsChar(str, idx) {
	const code = str.charCodeAt(idx);
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	return code > 127 && SINGLE_WS_RE.test(str[idx]);
}

function replaceRangeDashesLinear(str, delimiter) {
	if (!str.includes("-") && !str.includes("\u2013")) return str;
	const parts = [];
	const len = str.length;
	let i = 0;
	while (i < len) {
		const d1 = str.indexOf("-", i);
		const d2 = str.indexOf("\u2013", i);
		const pos = d1 !== -1 && d2 !== -1 ? (d1 < d2 ? d1 : d2) : d1 !== -1 ? d1 : d2;
		if (pos === -1) {
			parts.push(str.slice(i));
			break;
		}
		let leftEnd = pos;
		while (leftEnd > i && isWsChar(str, leftEnd - 1)) leftEnd -= 1;
		parts.push(str.slice(i, leftEnd), delimiter);
		i = pos + 1;
		while (i < len && isWsChar(str, i)) i += 1;
	}
	return parts.join("");
}

export function formatPageRange(page, loc, expand = false) {
	if (!page) return "";
	const m = PAGE_RANGE_RE.exec(page);
	if (m) {
		const [, p1, n1, p2, n2Raw] = m;
		let n2 = n2Raw;
		if (expand && !p1 && !p2 && n2Raw.length < n1.length) {
			const candidate = n1.slice(0, n1.length - n2Raw.length) + n2Raw;
			if (Number.parseInt(candidate, 10) >= Number.parseInt(n1, 10)) n2 = candidate;
		}
		return `${p1}${n1}${loc.pageRangeDelimiter}${p2}${n2}`;
	}
	return replaceRangeDashesLinear(page, loc.pageRangeDelimiter);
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
		if (punct === ",") {
			if (before === "," || before === ".") return text;
			return piq ? `${text.slice(0, -1)},\u201D` : `${text},`;
		}
	}
	const last = text[text.length - 1];
	if (punct === "." && (last === "." || last === "?" || last === "!")) return text;
	if (punct === ",") {
		if (last === ",") return text;
		if (last === "." && !ABBREV_DOT_RE.test(text)) return text;
	}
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

export function splitNonDroppingParticles(family) {
	const parts = family.split(/\s+/u).filter(Boolean);
	let splitIdx = 0;
	while (splitIdx < parts.length - 1 && parts[splitIdx] === parts[splitIdx].toLowerCase() && NAME_PARTICLES.has(parts[splitIdx])) {
		splitIdx += 1;
	}
	return splitIdx === 0
		? { particles: "", main: family }
		: { particles: parts.slice(0, splitIdx).join(" "), main: parts.slice(splitIdx).join(" ") };
}

function shouldExplodeInitialsWord(word, allCapsFamily) {
	if (allCapsFamily) return false;
	return CONSONANT_INITIALS_RE.test(word) || TWO_LETTER_UPPER_RE.test(word);
}

export function initializeGiven(given, withPeriods, allCapsFamily = false) {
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
				const chars = shouldExplodeInitialsWord(sub, allCapsFamily) ? Array.from(sub) : [Array.from(sub)[0]];
				for (const ch of chars) if (ch) out.push(withPeriods ? `${ch}.` : ch);
			}
		} else if (shouldExplodeInitialsWord(word, allCapsFamily)) {
			for (const ch of Array.from(word)) out.push(withPeriods ? `${ch}.` : ch);
		} else {
			const ch = Array.from(word)[0];
			if (ch) out.push(withPeriods ? `${ch}.` : ch);
		}
	}
	return withPeriods ? out.join(" ") : out.join("");
}

export function shortAuthorName(author, withGivenInitials = false) {
	if (author.literal) return author.literal;
	const fam = displayFamily(author);
	if (!fam) return "";
	return withGivenInitials && author.given
		? `${initializeGiven(author.given, true, isAllCapsWord(fam))} ${fam}`
		: fam;
}

export function yearSuffixLabel(idx) {
	let n = idx;
	let out = "";
	do {
		out = String.fromCharCode(97 + (n % 26)) + out;
		n = Math.floor(n / 26) - 1;
	} while (n >= 0);
	return out;
}

export function compareYearSuffix(sa, sb) {
	if (sa.length !== sb.length) return sa.length - sb.length;
	return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function disambiguateEtAlCounts(items, renderSig, fullAuthorKey) {
	const useFirstMap = new Map(items.map((it) => [it.id, 1]));
	let maxPeople = 0;
	for (const it of items) {
		const len = it.author.length > 0 ? it.author.length : it.editor.length;
		if (len > maxPeople) maxPeople = len;
	}
	for (let pass = 0; pass < maxPeople; pass += 1) {
		const bySig = new Map();
		let changed = false;
		for (const item of items) {
			const people = item.author.length > 0 ? item.author : item.editor;
			if (people.length < 3) continue;
			const sig = renderSig(item, useFirstMap.get(item.id));
			const bucket = bySig.get(sig) ?? [];
			bucket.push(item);
			bySig.set(sig, bucket);
		}
		for (const bucket of bySig.values()) {
			if (bucket.length < 2 || new Set(bucket.map(fullAuthorKey)).size < 2) continue;
			for (const it of bucket) {
				const people = it.author.length > 0 ? it.author : it.editor;
				const cur = useFirstMap.get(it.id);
				if (cur < people.length) {
					useFirstMap.set(it.id, cur + 1);
					changed = true;
				}
			}
		}
		if (!changed) break;
	}
	return useFirstMap;
}

export function cleanTextOnly(value) {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}

export function cleanString(value) {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return cleanTextOnly(value);
}

function parseYear(value) {
	if (typeof value === "number" && Number.isInteger(value) && value !== 0 && value >= -9999 && value <= 3000) return value;
	if (typeof value !== "string") return null;
	const match = YEAR_4_RE.exec(value);
	if (!match) return null;
	const year = Number.parseInt(match[1], 10);
	return year >= 1000 && year <= 3000 ? year : null;
}

function isCorporateAuthor(text) {
	const nfc = text.normalize("NFC");
	return (
		CORPORATE_AUTHOR_LOWER_RE.test(nfc.toLocaleLowerCase("tr-TR")) ||
		CORPORATE_AUTHOR_LOWER_RE.test(nfc.toLocaleLowerCase("en-US"))
	);
}

const isNameSuffix = (token) => typeof token === "string" && NAME_SUFFIXES.has(token.trim().toLowerCase());
const isExplicitInitialToken = (token) => SINGLE_INITIAL_RE.test(token) || DOTTED_INITIALS_RE.test(token);

function buildParsedName(family, given, suffix) {
	const out = {};
	if (family) out.family = family;
	if (given) out.given = given;
	if (suffix) out.suffix = suffix;
	return out;
}

function peelTrailingSuffix(field) {
	const parts = field.split(WS_SPLIT_RE).filter(Boolean);
	if (parts.length >= 2 && isNameSuffix(parts[parts.length - 1])) {
		const last = parts[parts.length - 1];
		if (last.length === 1 && isExplicitInitialToken(parts[parts.length - 2])) return { text: field, suffix: null };
		return { text: parts.slice(0, -1).join(" "), suffix: last };
	}
	return { text: field, suffix: null };
}

function parseSpaceSeparatedAuthor(text, explicitSuffix = null) {
	const parts = text.split(WS_SPLIT_RE).filter(Boolean);
	let suffix = explicitSuffix;
	if (!suffix && parts.length >= 3 && isNameSuffix(parts[parts.length - 1])) {
		const candidate = parts[parts.length - 1];
		if (!(candidate.length === 1 && isExplicitInitialToken(parts[parts.length - 2]))) suffix = parts.pop();
	}
	if (parts.length <= 1 || parts.length > 5) return { literal: suffix ? `${text}, ${suffix}` : text };

	let initSplit = parts.length;
	while (initSplit > 1 && parts.length - initSplit < 3 && isExplicitInitialToken(parts[initSplit - 1])) initSplit -= 1;
	if (initSplit < parts.length && parts[initSplit - 1].length >= 2 && !isExplicitInitialToken(parts[initSplit - 1])) {
		return buildParsedName(parts.slice(0, initSplit).join(" "), parts.slice(initSplit).join(" "), suffix);
	}
	if (parts.length === 2 && CONSONANT_INITIALS_RE.test(parts[1]) && !isAllCapsWord(parts[0]) && parts[0].length >= 2) {
		return buildParsedName(parts[0], parts[1], suffix);
	}

	let familyStart = parts.length - 1;
	while (familyStart > 1 && NAME_PARTICLES.has(parts[familyStart - 1].toLowerCase())) familyStart -= 1;
	const given = parts.slice(0, familyStart).join(" ");
	const family = parts.slice(familyStart).join(" ");
	return family && given ? buildParsedName(family, given, suffix) : { literal: text };
}

/** Yazar adını (`Soyad, Ad`, `Ad Soyad`, kurumsal/literal veya CSL nesnesi) CSL-JSON adına çevirir. */
export function parseCslAuthorName(raw) {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const literal = cleanTextOnly(raw.literal);
		if (literal) return { literal };
		const family = cleanTextOnly(raw.family);
		const given = cleanTextOnly(raw.given);
		const suffix = cleanTextOnly(raw.suffix);
		const nonDropping = cleanTextOnly(raw["non-dropping-particle"]);
		const dropping = cleanTextOnly(raw["dropping-particle"]);
		if (family || nonDropping) {
			const out = {};
			if (family) out.family = family;
			if (given) out.given = given;
			if (suffix) out.suffix = suffix;
			if (nonDropping) out["non-dropping-particle"] = nonDropping;
			if (dropping) out["dropping-particle"] = dropping;
			return out;
		}
		if (given) return { literal: given };
		const name = cleanTextOnly(raw.name);
		return name ? parseCslAuthorName(name) : null;
	}
	const text = cleanTextOnly(raw);
	if (!text) return null;
	if (isCorporateAuthor(text)) return { literal: text };
	if (text.includes(",")) {
		const segs = text.split(",").map((s) => s.trim()).filter(Boolean);
		if (segs.length === 0) return null;
		if (segs.length === 1) return { literal: segs[0] };
		if (segs.length >= 3) {
			if (isNameSuffix(segs[2])) return buildParsedName(segs[0], segs[1], segs[2]);
			if (isNameSuffix(segs[1])) return buildParsedName(segs[0], segs[2], segs[1]);
			return buildParsedName(segs[0], segs.slice(1).join(", "), null);
		}
		if (isNameSuffix(segs[1])) return parseSpaceSeparatedAuthor(segs[0], segs[1]);
		const p0 = peelTrailingSuffix(segs[0]);
		const p1 = p0.suffix ? { text: segs[1], suffix: null } : peelTrailingSuffix(segs[1]);
		const suffix = p0.suffix ?? p1.suffix;
		return p0.text && p1.text ? buildParsedName(p0.text, p1.text, suffix) : { literal: p0.text || p1.text || text };
	}
	return parseSpaceSeparatedAuthor(text);
}

function buildDateFromString(text, preferLiteral = false) {
	const rangeMatch = YEAR_RANGE_RE.exec(text);
	if (rangeMatch) {
		const y1 = Number.parseInt(rangeMatch[1], 10);
		const y2 = Number.parseInt(rangeMatch[2], 10);
		if (y1 >= 1000 && y1 <= 3000 && y2 >= 1000 && y2 <= 3000) return { "date-parts": [[y1], [y2]] };
	}
	const isoMatch = ISO_DATE_RE.exec(text);
	if (isoMatch) {
		const y = Number.parseInt(isoMatch[1], 10);
		const m = Number.parseInt(isoMatch[2], 10);
		const d = isoMatch[3] ? Number.parseInt(isoMatch[3], 10) : null;
		if (y >= 1000 && y <= 3000 && m >= 1 && m <= 12) {
			return { "date-parts": [d != null && d >= 1 && d <= 31 ? [y, m, d] : [y, m]] };
		}
	}
	const exactYear = YEAR_EXACT_RE.exec(text);
	if (exactYear) {
		const y = Number.parseInt(exactYear[1], 10);
		if (y >= 1000 && y <= 3000) return { "date-parts": [[y]] };
	}
	return preferLiteral ? { literal: text } : { raw: text };
}

function normalizeDateObject(existing) {
	if (!existing || typeof existing !== "object" || Array.isArray(existing)) return null;
	const dp = parseDateParts(existing);
	if (!dp) return null;
	if (dp.year != null) {
		const startTuple = [dp.year, ...(dp.month != null ? [dp.month, ...(dp.day != null ? [dp.day] : [])] : [])];
		const dateParts = [startTuple];
		if (dp.endYear != null) {
			dateParts.push([dp.endYear, ...(dp.endMonth != null ? [dp.endMonth, ...(dp.endDay != null ? [dp.endDay] : [])] : [])]);
		}
		const out = { "date-parts": dateParts };
		if (dp.season != null) out.season = dp.season;
		return out;
	}
	if (dp.raw) {
		const hasLiteral = typeof existing.literal === "string" && existing.literal.trim().length > 0;
		return buildDateFromString(dp.raw, hasLiteral && !(typeof existing.raw === "string" && existing.raw.trim().length > 0));
	}
	return null;
}

export function extractIssued(record) {
	const fromExisting = normalizeDateObject(record?.issued);
	if (fromExisting) return fromExisting;
	const rawYear = record?.year;
	if (typeof rawYear === "string") {
		const trimmed = cleanTextOnly(rawYear);
		if (trimmed) {
			const rangeMatch = YEAR_RANGE_RE.exec(trimmed);
			if (rangeMatch) {
				const y1 = Number.parseInt(rangeMatch[1], 10);
				const y2 = Number.parseInt(rangeMatch[2], 10);
				if (y1 >= 1000 && y1 <= 3000 && y2 >= 1000 && y2 <= 3000) return { "date-parts": [[y1], [y2]] };
			}
		}
	}
	const year = parseYear(rawYear);
	return year !== null ? { "date-parts": [[year]] } : null;
}

export function extractAccessed(record) {
	const raw = record?.accessed;
	if (!raw) return null;
	if (typeof raw === "object" && !Array.isArray(raw)) return normalizeDateObject(raw);
	const text = cleanTextOnly(raw);
	return text ? buildDateFromString(text, false) : null;
}
