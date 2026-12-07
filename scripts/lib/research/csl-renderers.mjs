// Saf JavaScript (MIT, sıfır dış bağımlılık) yazar-tarih CSL biçimlendiricileri
// (APA 7 ve İSNAD 2. Baskı — tr-TR ve en-US).
import {
	appendPunct,
	capitalizeAllWords,
	capitalizeFirst,
	caseFoldName,
	cleanCslOutput,
	compareYearSuffix,
	dateSortParts,
	disambiguateEtAlCounts,
	displayFamily,
	formatMonthShortYear,
	formatOrdinal,
	formatPageRange,
	formatTextDate,
	formatYearOnly,
	getCollator,
	getLocale,
	initializeGiven,
	isAllCapsWord,
	joinWithPunct,
	NAME_PARTICLES,
	NUMERIC_ONLY_RE,
	pageLabel,
	parseDateParts,
	quoteText,
	sanitizeItem,
	shortAuthorName,
	splitNonDroppingParticles,
	titleCaseEn,
	yearSuffixLabel,
} from "./csl-utils.mjs";

export {
	appendPunct,
	capitalizeFirst,
	cleanCslOutput,
	formatMonthShortYear,
	formatOrdinal,
	formatPageRange,
	formatTextDate,
	formatYearOnly,
	getLocale,
	initializeGiven,
	joinWithPunct,
	NAME_PARTICLES,
	NUMERIC_ONLY_RE,
	pageLabel,
	quoteText,
	sanitizeItem,
	titleCaseEn,
};

const APA_ALWAYS_SERIAL_TYPES = new Set([
	"article-journal", "article-magazine", "article-newspaper", "periodical", "post-weblog", "review", "review-book",
]);
const APA_FULL_DATE_TYPES = new Set([
	"article-magazine", "article-newspaper", "broadcast", "collection", "document", "event", "motion_picture",
	"pamphlet", "performance", "personal_communication", "post", "post-weblog", "song", "speech", "webpage",
]);
const APA_NO_MONO_ID_TYPES = new Set([
	"article-journal", "article-magazine", "article-newspaper", "broadcast", "event", "patent", "performance",
	"periodical", "post", "post-weblog", "review", "review-book", "speech", "webpage", "interview", "paper-conference",
]);
const APA_NO_QUOTE_SHORT_TYPES = new Set([
	"bill", "legislation", "regulation", "report", "treaty", "legal_case", "post", "hearing", "webpage",
]);

const ISNAD_ITALIC_TYPES = new Set(["book", "thesis", "graphic", "manuscript", "report", "map", "personal_communication"]);
const ISNAD_YEAR_ONLY_TYPES = new Set(["book", "chapter", "paper-conference", "song", "thesis"]);
const ISNAD_FULL_INTEXT_DATE_TYPES = new Set(["patent", "personal_communication", "broadcast", "legal_case", "article-newspaper"]);
const ISNAD_ACCESSED_FALLBACK_TYPES = new Set(["book", "webpage", "map", "entry-dictionary", "entry-encyclopedia"]);
const ISNAD_EDITION_TYPES = new Set(["book", "chapter", "graphic", "motion_picture", "paper-conference", "report", "song", "entry-dictionary"]);
const ISNAD_SUPPRESS_ISSUED_TYPES = new Set(["webpage", "bill", "legislation", "interview", "personal_communication", "motion_picture", "broadcast"]);
const ISNAD_NO_NODATE_TYPES = new Set(["broadcast", "motion_picture", "manuscript", "article"]);
const ISNAD_NO_GENRE_DESC_TYPES = new Set(["thesis", "speech", "personal_communication", "motion_picture", "article", "graphic", "patent"]);

// --- APA 7 (ayrıca `numeric` kaynakça gövdesi) ---

function formatApaAuthorSingle(author) {
	if (author.literal) return author.literal;
	const fam = displayFamily(author);
	if (!fam) return "";
	const init = author.given ? initializeGiven(author.given, true, isAllCapsWord(fam)) : "";
	const givenPart = [init, author["dropping-particle"] ?? ""].filter(Boolean).join(" ");
	const base = givenPart ? `${fam}, ${givenPart}` : fam;
	return author.suffix ? `${base}, ${author.suffix}` : base;
}

function formatApaAuthorList(authors) {
	const formatted = authors.map(formatApaAuthorSingle).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	if (formatted.length <= 20) return `${formatted.slice(0, -1).join(", ")}, & ${formatted[formatted.length - 1]}`;
	return `${formatted.slice(0, 19).join(", ")}, \u2026 ${formatted[formatted.length - 1]}`;
}

function formatApaDirectSingle(person) {
	if (person.literal) return person.literal;
	const fam = displayFamily(person);
	const init = person.given ? initializeGiven(person.given, true, isAllCapsWord(fam)) : "";
	const base = [init, person["dropping-particle"] ?? "", fam].filter(Boolean).join(" ");
	return person.suffix ? `${base}, ${person.suffix}` : base;
}

function formatApaDirectList(people) {
	const formatted = people.map(formatApaDirectSingle).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	if (formatted.length === 2) return `${formatted[0]} & ${formatted[1]}`;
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
		return slice.map((a) => {
			if (a.literal) return a.literal;
			const fam = displayFamily(a);
			return `${fam}, ${a.given ? initializeGiven(a.given, true, isAllCapsWord(fam)) : ""}`;
		}).join(" ");
	}
	return (item.type === "software" || item.type === "webpage") && item.publisher ? item.publisher : item.title;
}

function apaFullAuthorIdentity(item, localeCode) {
	const list = item.author.length > 0 ? item.author : item.editor;
	const raw = list.length > 0
		? formatApaAuthorList(list)
		: (item.type === "software" || item.type === "webpage") && item.publisher ? item.publisher : item.title;
	return caseFoldName(raw, localeCode);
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
	const loc = getLocale(locale);
	const collator = getCollator(locale);
	const groups = new Map();
	for (const item of items) {
		const authKey = apaFullAuthorIdentity(item, loc.code);
		const yearKey = formatYearOnly(item.issued, loc) || (item.status ? `__status__${caseFoldName(item.status, loc.code)}` : "__nd__");
		const key = `${authKey}\0${yearKey}`;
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
	if (!dp) {
		const label = item.status ? item.status.toLocaleLowerCase(loc.code) : loc.noDateShort;
		return `(${label}${yearSuffix ? `-${yearSuffix}` : ""})`;
	}
	const yearStr = `${formatYearOnly(item.issued, loc)}${yearSuffix}`;
	if (dp.year != null && isApaFullDateType(item)) {
		if (dp.month != null) {
			const mon = loc.monthsLong[dp.month - 1];
			return `(${yearStr}, ${dp.day != null ? `${mon} ${dp.day}` : mon})`;
		}
		if (dp.season != null) {
			return `(${yearStr}, ${loc.seasons[dp.season - 1]})`;
		}
	}
	return `(${yearStr})`;
}

function formatApaNumber(item, loc) {
	if (!item.number) return "";
	if (item.type === "patent") {
		const label = item.genre ? capitalizeFirst(item.genre, loc.code) : loc.patentTerm;
		return `${label} ${loc.numberShort} ${item.number}`;
	}
	if (item.type === "standard") return item.number;
	const numPart = NUMERIC_ONLY_RE.test(item.number) ? `${loc.numberShort} ${item.number}` : item.number;
	return item.genre ? `${titleCaseEn(item.genre, loc.code)} ${numPart}` : numPart;
}

function formatApaIdentifier(item, loc, { monoAllowed, includeNumber, includeContributors }) {
	const segments = [];
	if (includeContributors) {
		if (item.author.length > 0 && !item.containerTitle && item.editor.length > 0 && !APA_ALWAYS_SERIAL_TYPES.has(item.type)) {
			const edLbl = capitalizeFirst(item.editor.length > 1 ? loc.editorMultiple : loc.editorSingle, loc.code);
			segments.push(`${formatApaDirectList(item.editor)}, ${edLbl}`);
		}
		if (item.translator.length > 0) {
			segments.push(`${formatApaDirectList(item.translator)}, ${capitalizeFirst(loc.translatorShort, loc.code)}`);
		}
	}
	if (includeNumber && item.number && !APA_ALWAYS_SERIAL_TYPES.has(item.type)) {
		const numStr = formatApaNumber(item, loc);
		if (numStr) segments.push(numStr);
	}
	if (monoAllowed) {
		const monoParts = [];
		if (item.edition) {
			monoParts.push(NUMERIC_ONLY_RE.test(item.edition) ? `${formatOrdinal(item.edition, loc)} ${loc.editionShort}` : item.edition);
		}
		if (item.volume && NUMERIC_ONLY_RE.test(item.volume)) {
			monoParts.push(`${capitalizeFirst(loc.volumeShort, loc.code)} ${item.volume}`);
		}
		if (item.issue) monoParts.push(`${capitalizeFirst(loc.issueLong, loc.code)} ${item.issue}`);
		if (item.page) monoParts.push(`${pageLabel(item.page, loc)} ${formatPageRange(item.page, loc, true)}`);
		if (monoParts.length > 0) segments.push(monoParts.join(", "));
	}
	return segments.length > 0 ? `(${segments.join("; ")})` : "";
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
	if (item.genre && !item.number) return `[${capitalizeFirst(item.genre, loc.code)}]`;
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
	const alwaysSerial = APA_ALWAYS_SERIAL_TYPES.has(item.type);
	const isSerial = alwaysSerial || ((item.type === "interview" || item.type === "paper-conference") && !hasEditors);
	const isWebOrPost = item.type === "post" || item.type === "webpage";
	const monoIdAllowed = !APA_NO_MONO_ID_TYPES.has(item.type) || (hasEditors && !alwaysSerial);
	const hasNonNumericVol = !isSerial && !isWebOrPost && Boolean(item.volume) && !NUMERIC_ONLY_RE.test(item.volume);

	const baseTitle = !item.containerTitle && hasNonNumericVol ? `${item.title}: ${item.volume}` : item.title;
	const titleIdent = !item.containerTitle
		? formatApaIdentifier(item, loc, { monoAllowed: monoIdAllowed, includeNumber: true, includeContributors: true })
		: formatApaIdentifier(item, loc, { monoAllowed: false, includeNumber: item.type === "patent", includeContributors: item.translator.length > 0 });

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
		authorPart = [baseTitle, titleIdent].filter(Boolean).join(" ");
	}

	const datePart = formatApaDate(item, loc, yearSuffix);
	const desc = formatApaDescription(item, loc);
	const titleBlock = titleSubstituted ? desc : [baseTitle, titleIdent, desc].filter(Boolean).join(" ");

	const sourceParts = [];
	if (!isWebOrPost) {
		if (isSerial) {
			const serialBits = [
				item.containerTitle ? titleCaseEn(item.containerTitle, loc.code) : "",
				item.volume || item.issue ? `${item.volume}${item.issue ? `(${item.issue})` : ""}` : "",
				item.page ? formatPageRange(item.page, loc, true) : item.number || "",
			].filter(Boolean);
			if (serialBits.length > 0) sourceParts.push(serialBits.join(", "));
		} else if (item.containerTitle) {
			const lead = capitalizeFirst(item.type === "song" ? loc.onTerm : loc.inTerm, loc.code);
			const edPrefix = hasEditors && hasAuthors
				? `${formatApaDirectList(item.editor)} (${capitalizeFirst(item.editor.length > 1 ? loc.editorMultiple : loc.editorSingle, loc.code)}), `
				: "";
			const containerWithVol = hasNonNumericVol ? `${item.containerTitle}: ${item.volume}` : item.containerTitle;
			const monoId = formatApaIdentifier(item, loc, { monoAllowed: monoIdAllowed, includeNumber: item.type !== "patent", includeContributors: false });
			const monoDesc = (item.type === "document" || item.type === "report" || item.type === "software" || item.type === "standard") && item.genre && !item.number
				? `[${capitalizeFirst(item.genre, loc.code)}]`
				: "";
			sourceParts.push([`${lead} ${edPrefix}${containerWithVol}`, monoId, monoDesc].filter(Boolean).join(" "));
		}
	}
	if (item.publisher && !publisherSubstituted) {
		if (item.type === "thesis") {
			if (!item.DOI && !item.URL) sourceParts.push(item.publisher);
		} else if (!alwaysSerial && (item.type !== "paper-conference" || hasEditors)) {
			sourceParts.push(item.publisher);
		}
	}
	if (isWebOrPost && item.containerTitle) sourceParts.push(titleCaseEn(item.containerTitle, loc.code));

	const core = appendPunct(joinWithPunct([authorPart, datePart, titleBlock, joinWithPunct(sourceParts, ".", piq)], ".", piq), ".", piq);
	const accessPart = item.DOI
		? `https://doi.org/${item.DOI}`
		: item.URL
			? (!item.issued && !item.status && item.accessed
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
	const famKey = caseFoldName(displayFamily(primary), loc.code);
	const firstStr = shortAuthorName(primary, Boolean(!primary.literal && famKey && primary.given && needsInitials.has(famKey)));
	if (authors.length === 1) return firstStr;
	if (authors.length === 2) return `${firstStr} & ${shortAuthorName(authors[1])}`;
	if (useFirst >= authors.length - 1) {
		return `${[firstStr, ...authors.slice(1, -1).map((a) => shortAuthorName(a))].join(", ")}, & ${shortAuthorName(authors[authors.length - 1])}`;
	}
	return useFirst === 1
		? `${firstStr} ${loc.etAl}`
		: `${[firstStr, ...authors.slice(1, useFirst).map((a) => shortAuthorName(a))].join(", ")}, ${loc.etAl}`;
}

export function renderApaCitationCluster(cslItems, locale, options = {}) {
	const loc = getLocale(locale);
	const collator = getCollator(locale);
	const suppressAuthor = options?.suppressAuthor === true;
	const items = cslItems.map(sanitizeItem);
	const yearSuffixes = computeApaYearSuffixes(items, locale);

	const familyGivens = new Map();
	for (const item of items) {
		const a0 = item.author[0] ?? item.editor[0];
		if (!a0 || a0.literal || !a0.given) continue;
		const fam = displayFamily(a0);
		if (!fam) continue;
		const fk = caseFoldName(fam, loc.code);
		const set = familyGivens.get(fk) ?? new Set();
		set.add(caseFoldName(initializeGiven(a0.given, true, isAllCapsWord(fam)), loc.code));
		familyGivens.set(fk, set);
	}
	const needsInitials = new Set([...familyGivens].filter(([, s]) => s.size > 1).map(([k]) => k));
	const useFirstMap = disambiguateEtAlCounts(
		items,
		(it, n) => `${formatApaCitationAuthor(it, loc, n, needsInitials)}\0${formatYearOnly(it.issued, loc) || it.status || "__nd__"}`,
		(it) => apaFullAuthorIdentity(it, loc.code),
	);

	const sorted = [...items].sort((a, b) => {
		const aCmp = collator.compare(apaAuthorSortKey(a, true), apaAuthorSortKey(b, true));
		if (aCmp !== 0) return aCmp;
		const da = dateSortParts(a, isApaFullDateType(a));
		const db = dateSortParts(b, isApaFullDateType(b));
		if (da.group !== db.group) return da.group - db.group;
		return (
			collator.compare(da.key, db.key) ||
			compareYearSuffix(yearSuffixes.get(a.id) ?? "", yearSuffixes.get(b.id) ?? "") ||
			collator.compare(apaAuthorSortKey(a, false), apaAuthorSortKey(b, false))
		);
	});

	if (suppressAuthor) {
		const dates = sorted.map((item) => {
			const suffix = yearSuffixes.get(item.id) ?? "";
			const year = formatYearOnly(item.issued, loc);
			if (year) return `${year}${suffix}`;
			const fallback = item.status ? item.status.toLocaleLowerCase(loc.code) : loc.noDateShort;
			return `${fallback}${suffix ? `-${suffix}` : ""}`;
		});
		return `(${dates.join(", ")})`;
	}

	const groups = [];
	for (const item of sorted) {
		const authorStr = formatApaCitationAuthor(item, loc, useFirstMap.get(item.id), needsInitials);
		const authorIdentity = apaFullAuthorIdentity(item, loc.code);
		const suffix = yearSuffixes.get(item.id) ?? "";
		const year = formatYearOnly(item.issued, loc);
		const dateStr = year
			? `${year}${suffix}`
			: `${item.status ? item.status.toLocaleLowerCase(loc.code) : loc.noDateShort}${suffix ? `-${suffix}` : ""}`;
		const prev = groups[groups.length - 1];
		if (prev && prev.authorIdentity === authorIdentity && prev.authorStr === authorStr) prev.dates.push(dateStr);
		else groups.push({ authorIdentity, authorStr, dates: [dateStr] });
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
	const rawFam = author.family ?? "";
	const explicitParticles = [author["dropping-particle"], author["non-dropping-particle"]].filter(Boolean).join(" ");
	if (explicitParticles) {
		const givenPart = [author.given, explicitParticles].filter(Boolean).join(" ");
		const base = rawFam && givenPart ? `${rawFam}, ${givenPart}` : rawFam || explicitParticles;
		return author.suffix ? `${base}, ${author.suffix}` : base;
	}
	if (rawFam && author.given) {
		const { particles, main } = splitNonDroppingParticles(rawFam);
		const base = particles ? `${main}, ${author.given} ${particles}` : `${rawFam}, ${author.given}`;
		return author.suffix ? `${base}, ${author.suffix}` : base;
	}
	return author.suffix && rawFam ? `${rawFam}, ${author.suffix}` : rawFam;
}

function formatIsnadAuthorList(authors, loc) {
	const formatted = authors.map(formatIsnadAuthorSingle).filter(Boolean);
	if (formatted.length <= 1) return formatted[0] ?? "";
	return formatted.length === 2 ? `${formatted[0]} - ${formatted[1]}` : `${formatted[0]} ${loc.etAl}`;
}

function formatIsnadDirectList(people, loc) {
	const formatted = people.map((p) => {
		if (p.literal) return p.literal;
		const base = [p.given, p["dropping-particle"], p["non-dropping-particle"], p.family].filter(Boolean).join(" ");
		return p.suffix ? `${base}, ${p.suffix}` : base;
	}).filter(Boolean);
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
		return ISNAD_YEAR_ONLY_TYPES.has(item.type) ? formatYearOnly(item.issued, loc) : formatTextDate(item.issued, loc);
	}
	if (item.status) return item.status;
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
		: item.type === "patent" ? `${item.title}. ${loc.patentTerm}` : quoteText(titled, loc);
	const descPart = item.type === "patent" && item.number
		? `${loc.numberShort} ${item.number}`
		: item.genre && !ISNAD_NO_GENRE_DESC_TYPES.has(item.type) ? capitalizeAllWords(item.genre, loc.code) : "";

	const secondaryParts = [];
	if (!isChapterLike) {
		if (item.author.length > 0 && item.editor.length > 0) {
			secondaryParts.push(`${loc.editorIsnad} ${formatIsnadDirectList(item.editor, loc)}`);
		}
		if (item.translator.length > 0) {
			secondaryParts.push(`${loc.translatorIsnad} ${formatIsnadDirectList(item.translator, loc)}`);
		}
	} else if (item.translator.length > 0) {
		secondaryParts.push(`${loc.translatorIsnad} ${formatIsnadDirectList(item.translator, loc)}`);
	}

	let containerPart = "";
	if (item.containerTitle && !containerSubstituted && item.type !== "bill" && item.type !== "legislation" && item.type !== "legal_case") {
		containerPart = item.type === "webpage"
			? item.containerTitle
			: item.type === "post-weblog" ? `${titleCaseEn(item.containerTitle, loc.code)} (blog)` : titleCaseEn(item.containerTitle, loc.code);
	}
	const containerEditorPart = isChapterLike && item.author.length > 0 && item.editor.length > 0
		? `${loc.editorIsnad} ${formatIsnadDirectList(item.editor, loc)}`
		: "";

	const pubPlacePub = [item.publisherPlace, item.publisher].filter(Boolean).join(": ");
	const issuedStr = formatIsnadIssued(item, loc);
	let body = joinWithPunct([contribPart, titlePart, descPart, ...secondaryParts, containerPart, containerEditorPart], ".", piq);

	if (isJournalLike) {
		const volIssue = item.volume && item.issue ? `${item.volume}/${item.issue}` : (item.volume || item.issue);
		if (volIssue) body = body ? `${body} ${volIssue}` : volIssue;
		if (issuedStr) body = body ? `${body} (${issuedStr})` : `(${issuedStr})`;
		if (item.page) body = joinWithPunct([body, formatPageRange(item.page, loc, true)], ",", piq);
	} else {
		if (isChapterLike && item.page) {
			body = joinWithPunct([body, `${item.volume ? `${item.volume}/` : ""}${formatPageRange(item.page, loc, true)}`], ".", piq);
		}
		const edStr = formatIsnadEdition(item, loc);
		const thesisGenre = item.type === "thesis" && item.genre ? capitalizeAllWords(item.genre, loc.code) : "";
		if (pubPlacePub) {
			const bits = [pubPlacePub, edStr, thesisGenre, item.type === "report" ? item.number : "", issuedStr].filter(Boolean);
			body = joinWithPunct([body, bits.join(", ")], ".", piq);
		} else if (item.type === "report") {
			const repMeta = [edStr, item.number].filter(Boolean).join(", ");
			if (repMeta) body = joinWithPunct([body, repMeta], ".", piq);
			if (issuedStr) body = body ? `${body} (${issuedStr})` : `(${issuedStr})`;
		} else {
			const extraBits = [edStr, thesisGenre, issuedStr].filter(Boolean);
			if (extraBits.length > 0) {
				body = joinWithPunct([body, extraBits.join(", ")], edStr || thesisGenre ? "." : ",", piq);
			}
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

export function renderIsnadCitationCluster(cslItems, locale, options = {}) {
	const loc = getLocale(locale);
	const suppressAuthor = options?.suppressAuthor === true;
	const items = cslItems.map(sanitizeItem);
	const useFirstMap = disambiguateEtAlCounts(
		items,
		(it, n) => `${formatIsnadCitationAuthor(it, loc, n)}\0${formatYearOnly(it.issued, loc) || it.status || "__nd__"}`,
		(it) => (it.author.length > 0 ? it.author : it.editor).map(formatIsnadAuthorSingle).join(" - "),
	);
	const rendered = items.map((item) => {
		const dateStr = item.issued
			? (ISNAD_FULL_INTEXT_DATE_TYPES.has(item.type) ? formatTextDate(item.issued, loc) : formatYearOnly(item.issued, loc))
			: item.status
				? item.status
				: (ISNAD_ACCESSED_FALLBACK_TYPES.has(item.type) && item.accessed ? formatTextDate(item.accessed, loc) : "");
		if (suppressAuthor) return dateStr || loc.noDateIsnad;
		const authStr = formatIsnadCitationAuthor(item, loc, useFirstMap.get(item.id));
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
