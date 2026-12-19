// Referans kütüphanesi: BibTeX / CSL-JSON içe aktarma, tekilleştirme ve `[@citekey]` çözümleme.
import { extname, join } from "node:path";

import { authorsMatch, canonicalizeCorpusAuthors, extractAuthorProfiles, unifyAuthors } from "./author-identity.mjs";
import { formatBibliography, formatCitationCluster, formatSingleReference, normalizeCitationStyle, normalizeCslLocale } from "./csl-formatter.mjs";
import { allocateCitationKey } from "./export-scrape.mjs";
import { areZenodoEquivalent, foldTurkish, isZenodoDoi, normalizeArxivId, normalizeDoi, normalizePmcid, normalizePmid, normalizeTitle } from "./identity.mjs";
import { isRetractedIntegrity, normalizeIntegrityStatus, resolveIntegrityStatus } from "./inventory-biblio.mjs";
import { enrichSourcesFromInventory } from "./inventory.mjs";
import { formatApa7Citation } from "./render-scrape.mjs";
import { ResearchError, readJsonFile, readTextFile, resolveWorkspacePath, resolveWorkspaceRoot, writeFileAtomicSync } from "./workspace.mjs";
import { DEFAULT_REFERENCE_LIBRARY_RELATIVE, readReferenceLibrary, updateReferenceLibraryCache } from "./reference-library-store.mjs";

export { DEFAULT_REFERENCE_LIBRARY_RELATIVE, readReferenceLibrary };

function lastStepFor(state, stage) {
	let found;
	for (const step of state.steps) {
		if (step.stage === stage) found = step;
	}
	return found;
}

const COMBINING = { '"': "\u0308", "'": "\u0301", "`": "\u0300", "^": "\u0302", "~": "\u0303", ".": "\u0307", "=": "\u0304", c: "\u0327", u: "\u0306", v: "\u030C", H: "\u030B", k: "\u0328", r: "\u030A" };
const SPECIAL_LETTERS = { i: "ı", ss: "ß", o: "ø", O: "Ø", l: "ł", L: "Ł", ae: "æ", AE: "Æ", oe: "œ", OE: "Œ", aa: "å", AA: "Å" };
const MERGE_FIELDS = ["venue", "volume", "issue", "pages", "doi", "url", "pmid", "pmcid", "type", "abstract"];
const OPTIONAL_PUB_FIELDS = ["publisher", "publisherPlace", "genre", "edition"];
const SYNTHETIC_KEY_RE = /^ref-\d+$/iu;
const CITEKEY_SEG_RE = /(?:^|\s)-?@([\p{L}\p{N}_](?:[\p{L}\p{N}_:./-]*[\p{L}\p{N}_])?)/u;
const BIB_HEADING_RE = /^##\s+(?:Kaynakça|Kaynaklar)\b.*$/iu;
const WS_COMMENT_RE = /(?:\s|%[^\n]*)*/yu;
const NEED_COLLAPSE_WS_RE = /[^\S ]| {2}/u;
const WS_MULTI_RE = /\s+/gu;
const YEAR_4_RE = /\b(\d{4})\b/u;
const DOI_URL_PREFIX_RE = /^(?:https?:\/\/)?(?:dx\.)?doi\.org\//iu;
const DOI_URL_TRAIL_RE = /[),;>\]]+$/u;
const LATEX_LBRACE_RE = /\\textbraceleft\{\}|\\\{/gu;
const LATEX_RBRACE_RE = /\\textbraceright\{\}|\\\}/gu;
const LATEX_BSLASH_RE = /\\textbackslash\{\}/gu;
const LATEX_TILDE_RE = /\\textasciitilde\{\}/gu;
const LATEX_CARET_RE = /\\textasciicircum\{\}/gu;
const LATEX_ACCENT_1_RE = /\{\\(["'`^~.=])(?:\{(\\i|[A-Za-z])\}|\s*(\\i|[A-Za-z]))\}/gu;
const LATEX_ACCENT_2_RE = /\\(["'`^~.=])(?:\{(\\i|[A-Za-z])\}|(\\i|[A-Za-z]))/gu;
const LATEX_ACCENT_3_RE = /\{\\([cuvHkr])(?:\{([A-Za-z])\}|\s+([A-Za-z]))\}/gu;
const LATEX_ACCENT_4_RE = /\\([cuvHkr])(?:\{([A-Za-z])\}|\s+([A-Za-z]))/gu;
const LATEX_SPECIAL_RE = /\{\\(i|ss|ae|AE|oe|OE|aa|AA|[oOlL])\s*\}|\\(i|ss|ae|AE|oe|OE|aa|AA|[oOlL])(?:\{\}|(?![A-Za-z]))/gu;
const LATEX_ESC_RE = /\\([&%_#$])/gu;
const LATEX_BRACES_RE = /[{}]/gu;
const LATEX_PUA_RE = /[\uE001-\uE003]/gu;
const BIB_AND_RE = /\s+and\s+/iyu;
const BIB_ALPHA_RE = /[A-Za-z]*/yu;
const BIB_IDENT_RE = /[A-Za-z0-9_:-]*/yu;
const BIB_KEY_BRACE_RE = /[^\s,}]*/yu;
const BIB_KEY_PAREN_RE = /[^\s,)]*/yu;
const BIB_BARE_VAL_RE = /[^\s,})#]*/yu;
const UPPER_SHORT_RE = /^[\p{Lu}]{1,3}$/u;
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;
const URL_TRAIL_RE = /[.,;)\]>]+$/u;
const HTTP_PREFIX_RE = /^https?:\/\//iu;
const TRAIL_SLASH_RE = /\/+$/u;
const ANON_KEY_RE = /^anon(?:nd|\d{4})/iu;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/u;
const H12_RE = /^#{1,2}\s+/u;
const AFFIX_PUNCT_RE = /^[,;:.]/u;
const REF_LINK_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s/u;
const SIMPLE_AUTHOR_OBJ_RICH_KEYS = [
	"orcid", "ORCID", "orcidId", "orcid_id", "author", "authorId", "nameIdentifiers",
	"canonicalName", "aliases", "fullName", "display_name", "inPublicationName", "raw_author_name",
	"givenName", "firstName", "familyName", "lastName",
];

function cleanString(value) {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
}
function parseYear(value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1000 && value <= 3000) return value;
	const match = typeof value === "string" ? YEAR_4_RE.exec(value) : null;
	const year = match ? Number.parseInt(match[1], 10) : Number.NaN;
	return year >= 1000 && year <= 3000 ? year : null;
}
function isEscaped(text, index) {
	let n = 0;
	for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) n += 1;
	return (n & 1) === 1;
}
function applyAccent(match, cmd, braced, bare) {
	const mark = COMBINING[cmd], ch = (braced ?? bare) === "\\i" ? "i" : (braced ?? bare);
	return !mark || !ch ? match : cmd === "." && ch === "i" ? "i" : `${ch}${mark}`.normalize("NFC");
}
function decodeLatex(text) {
	if (typeof text !== "string") return "";
	if (!text.includes("\\") && !text.includes("{") && !text.includes("}")) {
		const trimmed = text.trim();
		return trimmed && NEED_COLLAPSE_WS_RE.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
	}
	return text
		.replace(LATEX_LBRACE_RE, "\uE001").replace(LATEX_RBRACE_RE, "\uE002")
		.replace(LATEX_BSLASH_RE, "\uE003").replace(LATEX_TILDE_RE, "~").replace(LATEX_CARET_RE, "^")
		.replace(LATEX_ACCENT_1_RE, applyAccent)
		.replace(LATEX_ACCENT_2_RE, applyAccent)
		.replace(LATEX_ACCENT_3_RE, applyAccent)
		.replace(LATEX_ACCENT_4_RE, applyAccent)
		.replace(LATEX_SPECIAL_RE, (m, a, b) => SPECIAL_LETTERS[a ?? b] ?? m)
		.replace(LATEX_ESC_RE, "$1").replace(LATEX_BRACES_RE, "")
		.replace(LATEX_PUA_RE, (c) => (c === "\uE001" ? "{" : c === "\uE002" ? "}" : "\\"))
		.replace(WS_MULTI_RE, " ").trim();
}
function decodeRawId(value) {
	return typeof value === "string" ? value.replace(/\\([&%_#{}])/gu, "$1").replace(/^\{+|\}+$/gu, "").replace(/\r?\n/gu, "").trim() || null : null;
}

function hasRichAuthorProfiles(profiles, explicit = false) {
	return (
		Array.isArray(profiles) &&
		profiles.length > 0 &&
		(explicit || profiles.some((p) => Boolean(p?.orcid) || (Array.isArray(p?.aliases) && p.aliases.length > 0)))
	);
}

function extractDoiFromUrl(rawUrl) {
	const cleaned = cleanString(rawUrl);
	if (!cleaned || !DOI_URL_PREFIX_RE.test(cleaned)) return null;
	return normalizeDoi(cleaned.replace(DOI_URL_TRAIL_RE, "")) ?? null;
}

function isPlainSimpleAuthor(entry) {
	if (typeof entry === "string") return true;
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
	for (let i = 0; i < SIMPLE_AUTHOR_OBJ_RICH_KEYS.length; i += 1) {
		if (entry[SIMPLE_AUTHOR_OBJ_RICH_KEYS[i]] !== undefined) return false;
	}
	const hasGivenFamily = entry.given !== undefined || entry.family !== undefined;
	const forms = (hasGivenFamily ? 1 : 0) + (entry.literal !== undefined ? 1 : 0) + (entry.name !== undefined ? 1 : 0);
	return forms <= 1;
}

function canSkipAuthorProfileExtraction(raw, authors) {
	if (raw.authorships || raw.creators || raw.authorList || raw.contributors || raw.authorString || raw.firstAuthor || raw.first_author || raw.leadSponsor || raw.organization) {
		return false;
	}
	const rawList = Array.isArray(raw.author) && raw.author.length > 0
		? raw.author
		: Array.isArray(raw.authors) ? raw.authors : null;
	if (!rawList || rawList.length !== authors.length) return false;
	for (let i = 0; i < rawList.length; i += 1) {
		if (!isPlainSimpleAuthor(rawList[i])) return false;
	}
	if (authors.length <= 1) return true;
	const seenLast = new Set();
	for (let i = 0; i < authors.length; i += 1) {
		const a = authors[i];
		if (typeof a !== "string" || a.includes(",") || a.includes("(")) return false;
		const trimmed = a.trim();
		const sp = trimmed.lastIndexOf(" ");
		if (sp <= 0) return false;
		const last = trimmed.slice(sp + 1);
		if (last.length <= 4 && (last.includes(".") || UPPER_SHORT_RE.test(last))) return false;
		const folded = foldTurkish(last).replace(NON_ALNUM_RE, "");
		if (!folded || seenLast.has(folded)) return false;
		seenLast.add(folded);
	}
	return true;
}

function buildEntry(raw) {
	const url = cleanString(raw.url);
	const rawDoi = cleanString(raw.doi) ?? extractDoiFromUrl(url);
	const doi = rawDoi ? normalizeDoi(rawDoi) ?? rawDoi : null;
	const arxivId = extractEntryArxivId({ arxivId: raw.arxivId, arxiv_id: raw.arxiv_id ?? raw.arxiv, doi, url });
	const pmid = cleanString(raw.pmid), pmcid = cleanString(raw.pmcid);
	const integrity = normalizeIntegrityStatus(raw.integrity);
	const publisher = cleanString(raw.publisher);
	const publisherPlace = cleanString(raw.publisherPlace ?? raw["publisher-place"]);
	const genre = cleanString(raw.genre);
	const edition = cleanString(raw.edition);
	const explicitProfiles = Array.isArray(raw.authorProfiles) && raw.authorProfiles.length > 0;
	const hasAuthorsArr = Array.isArray(raw.authors);
	const filteredAuthors = hasAuthorsArr ? raw.authors.filter(Boolean) : null;
	let extractedProfiles = null;
	if (explicitProfiles || !hasAuthorsArr || !canSkipAuthorProfileExtraction(raw, filteredAuthors)) {
		// `author` doluysa aynı listeyi `authors` üzerinden ikinci kez yutma.
		const profileSource = Array.isArray(raw.author) && raw.author.length > 0 && hasAuthorsArr
			? { ...raw, authors: undefined }
			: raw;
		extractedProfiles = extractAuthorProfiles(profileSource);
	}
	const authors = filteredAuthors ?? extractedProfiles.map((p) => p.canonicalName);
	return {
		citekey: cleanString(raw.citekey) ?? "ref",
		title: cleanString(raw.title) ?? "(Başlıksız kayıt)",
		authors,
		...(extractedProfiles && hasRichAuthorProfiles(extractedProfiles, explicitProfiles) ? { authorProfiles: extractedProfiles } : {}),
		year: parseYear(raw.year),
		venue: cleanString(raw.venue), volume: cleanString(raw.volume),
		issue: cleanString(raw.issue), pages: cleanString(raw.pages),
		...(publisher ? { publisher } : {}),
		...(publisherPlace ? { publisherPlace } : {}),
		...(genre ? { genre } : {}),
		...(edition ? { edition } : {}),
		doi, url,
		...(arxivId ? { arxivId } : {}),
		pmid: pmid ? normalizePmid(pmid) ?? pmid : null, pmcid: pmcid ? normalizePmcid(pmcid) ?? pmcid : null,
		type: cleanString(raw.type), abstract: cleanString(raw.abstract), sourceFormat: raw.sourceFormat,
		...(integrity ? { integrity } : {}),
	};
}

function splitBibtexAuthors(raw) {
	if (typeof raw !== "string" || !raw.trim()) return [];
	const parts = [];
	let depth = 0, start = 0;
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code === 123 && !isEscaped(raw, i)) depth += 1;
		else if (code === 125 && !isEscaped(raw, i) && depth > 0) depth -= 1;
		else if (depth === 0 && (code <= 32 || code === 160 || code > 127)) {
			BIB_AND_RE.lastIndex = i;
			const match = BIB_AND_RE.exec(raw);
			if (match) { parts.push(raw.slice(start, i)); i += match[0].length - 1; start = i + 1; }
		}
	}
	parts.push(raw.slice(start));
	return parts.map(decodeLatex).filter(Boolean);
}

const BIBTEX_TO_CSL_TYPE = {
	article: "article-journal",
	inproceedings: "paper-conference",
	conference: "paper-conference",
	proceedings: "paper-conference",
	phdthesis: "thesis",
	mastersthesis: "thesis",
	incollection: "chapter",
	inbook: "chapter",
	techreport: "report",
};

function normalizeBibtexPages(raw) {
	if (!raw) return null;
	return decodeLatex(raw).replace(/--+/gu, "\u2013").replace(/^([^\s\u2013-]+)[\u2013-]\1$/u, "$1");
}
function skipWs(text, pos) {
	WS_COMMENT_RE.lastIndex = pos;
	return pos + (WS_COMMENT_RE.exec(text)?.[0].length ?? 0);
}

function skipBalanced(text, pos, openChar, closeChar) {
	let depth = 1, i = pos + 1;
	while (i < text.length && depth > 0) {
		if (text[i] === openChar && !isEscaped(text, i)) depth += 1;
		else if (text[i] === closeChar && !isEscaped(text, i)) depth -= 1;
		i += 1;
	}
	if (depth !== 0) throw new ResearchError("E_REF_PARSE", "BibTeX kaydı düzgün kapatılmamış.");
	return i;
}

function readBibtexValue(text, pos, macros) {
	const readAtom = (start) => {
		if (text[start] === "{") { const end = skipBalanced(text, start, "{", "}"); return { value: text.slice(start + 1, end - 1), next: end }; }
		if (text[start] === '"') {
			let depth = 0;
			for (let i = start + 1; i < text.length; i += 1) {
				if (text[i] === "{" && !isEscaped(text, i)) depth += 1;
				else if (text[i] === "}" && !isEscaped(text, i) && depth > 0) depth -= 1;
				else if (text[i] === '"' && depth === 0 && !isEscaped(text, i)) return { value: text.slice(start + 1, i), next: i + 1 };
			}
			throw new ResearchError("E_REF_PARSE", "BibTeX alanında kapatılmamış tırnak işareti bulundu.");
		}
		BIB_BARE_VAL_RE.lastIndex = start;
		const end = start + (BIB_BARE_VAL_RE.exec(text)?.[0].length ?? 0);
		const token = text.slice(start, end);
		if (!token) throw new ResearchError("E_REF_PARSE", "BibTeX alan değeri bekleniyordu.");
		return { value: macros.get(token.toLowerCase()) ?? token, next: end };
	};
	let i = skipWs(text, pos);
	const first = readAtom(i);
	let combined = first.value;
	i = skipWs(text, first.next);
	while (i < text.length && text[i] === "#") {
		const part = readAtom(skipWs(text, i + 1));
		combined += part.value;
		i = skipWs(text, part.next);
	}
	return { value: combined, next: i };
}

function scanSticky(text, pos, stickyRe) {
	stickyRe.lastIndex = pos;
	return pos + (stickyRe.exec(text)?.[0].length ?? 0);
}

/** BibTeX metnini ayrıştırıp standart `ReferenceLibraryEntry` dizisi döndürür. */
export function parseBibtex(text) {
	if (typeof text !== "string") throw new ResearchError("E_REF_PARSE", "BibTeX girdisi metin olmalıdır.");
	if (!text.trim()) return [];
	const entries = [], macros = new Map();
	for (let i = 0; i < text.length;) {
		const atIdx = text.indexOf("@", i);
		if (atIdx === -1) break;
		const typeEnd = scanSticky(text, atIdx + 1, BIB_ALPHA_RE);
		const entryType = text.slice(atIdx + 1, typeEnd).toLowerCase();
		let pos = skipWs(text, typeEnd);
		if (!entryType || (text[pos] !== "{" && text[pos] !== "(")) { i = atIdx + 1; continue; }
		const openChar = text[pos], closeChar = openChar === "{" ? "}" : ")";

		if (entryType === "comment" || entryType === "preamble") { i = skipBalanced(text, pos, openChar, closeChar); continue; }
		if (entryType === "string") {
			const ns = skipWs(text, pos + 1), ne = scanSticky(text, ns, BIB_IDENT_RE);
			pos = skipWs(text, ne);
			if (ne > ns && text[pos] === "=") {
				const parsed = readBibtexValue(text, pos + 1, macros);
				macros.set(text.slice(ns, ne).toLowerCase(), parsed.value);
				pos = skipWs(text, parsed.next);
			}
			i = text[pos] === closeChar ? pos + 1 : skipBalanced(text, pos, openChar, closeChar);
			continue;
		}

		const ks = skipWs(text, pos + 1);
		const ke = scanSticky(text, ks, closeChar === "}" ? BIB_KEY_BRACE_RE : BIB_KEY_PAREN_RE);
		const citekey = text.slice(ks, ke).trim();
		if (!citekey) throw new ResearchError("E_REF_PARSE", `@${entryType} kaydında citekey bulunamadı.`);

		const fields = {};
		let closed = false;
		pos = skipWs(text, ke);
		if (text[pos] === ",") pos += 1;
		while (pos < text.length) {
			pos = skipWs(text, pos);
			if (text[pos] === ",") { pos += 1; continue; }
			if (text[pos] === closeChar) { pos += 1; closed = true; break; }
			const fe = scanSticky(text, pos, BIB_IDENT_RE);
			const fieldName = text.slice(pos, fe).toLowerCase();
			pos = skipWs(text, fe);
			if (!fieldName || text[pos] !== "=") throw new ResearchError("E_REF_PARSE", `@${entryType}{${citekey}} içinde geçersiz alan sözdizimi.`);
			const parsed = readBibtexValue(text, pos + 1, macros);
			fields[fieldName] = parsed.value;
			pos = skipWs(text, parsed.next);
			if (text[pos] === ",") pos += 1;
		}
		if (!closed) throw new ResearchError("E_REF_PARSE", `@${entryType}{${citekey}} kaydı kapatılmamış.`);

		const venue = fields.journal ?? fields.journaltitle ?? fields.booktitle ?? fields.howpublished ?? fields.school ?? fields.institution ?? fields.publisher;
		const publisher = fields.publisher ?? fields.school ?? fields.institution;
		const publisherPlace = fields.address ?? fields.location;
		const issue = fields.number ?? fields.issue;
		entries.push(buildEntry({
			citekey, title: decodeLatex(fields.title ?? ""), authors: splitBibtexAuthors(fields.author ?? fields.editor ?? ""),
			year: fields.year ?? fields.date, venue: venue ? decodeLatex(venue) : null,
			...(publisher ? { publisher: decodeLatex(publisher) } : {}),
			...(publisherPlace ? { publisherPlace: decodeLatex(publisherPlace) } : {}),
			...(fields.type ? { genre: decodeLatex(fields.type) } : {}),
			...(fields.edition ? { edition: decodeLatex(fields.edition) } : {}),
			volume: fields.volume ? decodeLatex(fields.volume) : null, issue: issue ? decodeLatex(issue) : null,
			pages: fields.pages ? decodeLatex(fields.pages) : null, doi: decodeRawId(fields.doi), url: decodeRawId(fields.url),
			arxivId: decodeRawId(fields.arxivid ?? fields.arxiv_id ?? fields.arxiv),
			pmid: decodeRawId(fields.pmid ?? fields.pubmed), pmcid: decodeRawId(fields.pmcid ?? fields.pmc),
			type: entryType, abstract: fields.abstract ? decodeLatex(fields.abstract) : null,
			integrity: fields.integrity ? decodeLatex(fields.integrity) : undefined, sourceFormat: "bibtex",
		}));
		i = pos;
	}
	return entries;
}

function formatCslAuthor(author) {
	if (typeof author === "string") return cleanString(author);
	if (!author || typeof author !== "object") return null;
	if (author.literal) return cleanString(author.literal);
	const given = cleanString(author.given), family = cleanString(author.family);
	return given && family ? `${given} ${family}` : family ?? given ?? cleanString(author.name);
}

/** CSL-JSON dizisini, `{ items: [...] }` nesnesini veya JSON metnini ayrıştırır. */
export function parseCslJson(input) {
	let data = input;
	if (typeof input === "string") {
		if (!input.trim()) return [];
		try { data = JSON.parse(input); } catch (error) {
			throw new ResearchError("E_REF_PARSE", "CSL-JSON girdisi geçerli JSON değil.", { cause: error });
		}
	}
	const items = Array.isArray(data) ? data : data && typeof data === "object" && Array.isArray(data.items) ? data.items : null;
	if (!items) throw new ResearchError("E_REF_PARSE", "CSL-JSON girdisi bir dizi veya `{ items: [...] }` nesnesi olmalıdır.");
	return items.map((item, idx) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new ResearchError("E_REF_PARSE", `CSL-JSON öğesi #${idx + 1} geçerli bir nesne değil.`);
		}
		return buildEntry({
			citekey: cleanString(item["citation-key"]) ?? cleanString(item.id) ?? `ref-${idx + 1}`,
			title: item.title, authors: Array.isArray(item.author) ? item.author.map(formatCslAuthor) : [],
			author: Array.isArray(item.author) ? item.author : undefined,
			authorProfiles: Array.isArray(item.authorProfiles) ? item.authorProfiles : undefined,
			year: item.issued?.["date-parts"]?.[0]?.[0] ?? item.issued?.raw ?? item.issued?.literal ?? item.year,
			venue: item["container-title"] ?? item["collection-title"] ?? item.publisher,
			publisher: item.publisher,
			publisherPlace: item["publisher-place"] ?? item.publisherPlace,
			genre: item.genre,
			edition: item.edition,
			volume: item.volume, issue: item.issue, pages: item.page ?? item.pages,
			doi: item.DOI ?? item.doi, url: item.URL ?? item.url, arxivId: item.arxivId ?? item.arxiv_id ?? item.arxiv, pmid: item.PMID ?? item.pmid, pmcid: item.PMCID ?? item.pmcid,
			type: item.type, abstract: item.abstract, integrity: item.integrity, sourceFormat: "csl-json",
		});
	});
}

function extractEntryArxivId(entry) {
	if (!entry || typeof entry !== "object") return undefined;
	const direct = normalizeArxivId(entry.arxivId ?? entry.arxiv_id);
	if (direct) return direct;
	const doi = normalizeDoi(entry.doi);
	if (doi?.startsWith("10.48550/arxiv.")) {
		const fromDoi = normalizeArxivId(doi.slice("10.48550/arxiv.".length));
		if (fromDoi) return fromDoi;
	}
	return normalizeArxivId(entry.url);
}

const URL_NORM_CACHE_LIMIT = 4096;
const urlNormCache = new Map();

function normalizeLibraryUrl(raw) {
	if (typeof raw === "string") {
		const hit = urlNormCache.get(raw);
		if (hit !== undefined) return hit;
	}
	const cleaned = cleanString(raw)?.replace(URL_TRAIL_RE, "");
	let result;
	if (!cleaned) {
		result = undefined;
	} else if (HTTP_PREFIX_RE.test(cleaned)) {
		try {
			const u = new URL(cleaned);
			result = `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(TRAIL_SLASH_RE, "")}${u.search}`;
		} catch {
			result = cleaned.toLowerCase().replace(TRAIL_SLASH_RE, "");
		}
	} else {
		result = cleaned.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(TRAIL_SLASH_RE, "").toLowerCase();
	}
	if (typeof raw === "string") {
		if (urlNormCache.size >= URL_NORM_CACHE_LIMIT) urlNormCache.clear();
		urlNormCache.set(raw, result);
	}
	return result;
}

function extractEntryMeta(entry) {
	const isObj = Boolean(entry && typeof entry === "object");
	const doi = normalizeDoi(entry?.doi);
	const zenodoDoi = doi ?? (isObj ? (normalizeDoi(entry.doiUrl) ?? normalizeDoi(entry.DOI)) : undefined);
	const isZenodo = Boolean(zenodoDoi && isZenodoDoi(zenodoDoi));
	const directArxiv = isObj ? normalizeArxivId(entry.arxivId ?? entry.arxiv_id) : undefined;
	const doiArxiv = !directArxiv && doi?.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi.slice("10.48550/arxiv.".length)) : undefined;
	const arxiv = directArxiv ?? doiArxiv ?? (isObj ? normalizeArxivId(entry.url) : undefined);
	return {
		doi,
		isZenodo,
		arxiv,
		pmid: isObj ? normalizePmid(entry.pmid ?? entry.PMID) : undefined,
		pmcid: isObj ? normalizePmcid(entry.pmcid ?? entry.PMCID) : undefined,
		key: cleanString(entry?.citekey)?.toLowerCase(),
		url: normalizeLibraryUrl(entry?.url),
		title: normalizeTitle(entry?.title),
		year: entry?.year ?? null,
	};
}

function insertSortedUnique(map, key, idx) {
	if (!key) return;
	let arr = map.get(key);
	if (!arr) {
		map.set(key, [idx]);
		return;
	}
	const last = arr[arr.length - 1];
	if (idx > last) {
		arr.push(idx);
		return;
	}
	if (idx === last) return;
	let lo = 0, hi = arr.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (arr[mid] === idx) return;
		if (arr[mid] < idx) lo = mid + 1;
		else hi = mid - 1;
	}
	arr.splice(lo, 0, idx);
}

function insertSortedUniqueArray(arr, idx) {
	const len = arr.length;
	if (len === 0 || idx > arr[len - 1]) { arr.push(idx); return; }
	if (idx === arr[len - 1]) return;
	let lo = 0, hi = len - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (arr[mid] === idx) return;
		if (arr[mid] < idx) lo = mid + 1;
		else hi = mid - 1;
	}
	arr.splice(lo, 0, idx);
}

function createLibraryIndex(entries) {
	const metas = new Array(entries.length);
	const byDoi = new Map();
	const zenodoIndices = [];
	const byArxiv = new Map();
	const byKey = new Map();
	const byUrl = new Map();
	const byTitleYear = new Map();
	const byTitleNullYear = new Map();
	const byTitleAny = new Map();

	const indexAt = (idx, entry) => {
		const meta = extractEntryMeta(entry);
		metas[idx] = meta;
		if (meta.doi) insertSortedUnique(byDoi, meta.doi, idx);
		if (meta.isZenodo) insertSortedUniqueArray(zenodoIndices, idx);
		if (meta.arxiv) insertSortedUnique(byArxiv, meta.arxiv, idx);
		if (meta.key) insertSortedUnique(byKey, meta.key, idx);
		if (meta.url) insertSortedUnique(byUrl, meta.url, idx);
		if (meta.title) {
			insertSortedUnique(byTitleAny, meta.title, idx);
			if (meta.year != null) insertSortedUnique(byTitleYear, `${meta.title}\0${meta.year}`, idx);
			else insertSortedUnique(byTitleNullYear, meta.title, idx);
		}
	};

	for (let i = 0; i < entries.length; i += 1) indexAt(i, entries[i]);

	const idsCompatibleWithoutDoi = (idx, candMeta) => {
		const m = metas[idx];
		if (m.arxiv && candMeta.arxiv && m.arxiv !== candMeta.arxiv) return false;
		if (m.pmid && candMeta.pmid && m.pmid !== candMeta.pmid) return false;
		if (m.pmcid && candMeta.pmcid && m.pmcid !== candMeta.pmcid) return false;
		return true;
	};

	const compatible = (idx, candidate, candMeta) => {
		if (!idsCompatibleWithoutDoi(idx, candMeta)) return false;
		const m = metas[idx];
		if (!m.doi || !candMeta.doi || m.doi === candMeta.doi) return true;
		if (!m.isZenodo || !candMeta.isZenodo) return false;
		return areZenodoEquivalent(entries[idx], candidate);
	};

	const find = (candidate) => {
		const cand = extractEntryMeta(candidate);
		if (cand.doi) {
			let best = -1;
			const doiHits = byDoi.get(cand.doi);
			if (doiHits) {
				for (let k = 0; k < doiHits.length; k += 1) {
					const idx = doiHits[k];
					if (metas[idx].doi === cand.doi && compatible(idx, candidate, cand)) { best = idx; break; }
				}
			}
			if (cand.isZenodo) {
				for (let k = 0; k < zenodoIndices.length; k += 1) {
					const idx = zenodoIndices[k];
					if (best !== -1 && idx >= best) break;
					if (metas[idx].isZenodo && idsCompatibleWithoutDoi(idx, cand) && areZenodoEquivalent(entries[idx], candidate)) { best = idx; break; }
				}
			}
			if (best !== -1) return best;
		}
		if (cand.arxiv) {
			const hits = byArxiv.get(cand.arxiv);
			if (hits) {
				for (let k = 0; k < hits.length; k += 1) {
					const idx = hits[k];
					if (metas[idx].arxiv === cand.arxiv && compatible(idx, candidate, cand)) return idx;
				}
			}
		}
		if (cand.key && cand.key !== "__pending__" && !SYNTHETIC_KEY_RE.test(cand.key)) {
			const hits = byKey.get(cand.key);
			if (hits) {
				for (let k = 0; k < hits.length; k += 1) {
					const idx = hits[k];
					if (metas[idx].key === cand.key && compatible(idx, candidate, cand)) return idx;
				}
			}
		}
		if (cand.url) {
			const hits = byUrl.get(cand.url);
			if (hits) {
				for (let k = 0; k < hits.length; k += 1) {
					const idx = hits[k];
					if (metas[idx].url === cand.url && compatible(idx, candidate, cand)) return idx;
				}
			}
		}
		if (!cand.title) return -1;
		if (candidate.year != null) {
			const exactHits = byTitleYear.get(`${cand.title}\0${candidate.year}`);
			if (exactHits) {
				for (let k = 0; k < exactHits.length; k += 1) {
					const idx = exactHits[k];
					if (entries[idx].year === candidate.year && metas[idx].title === cand.title && compatible(idx, candidate, cand)) return idx;
				}
			}
			const nullHits = byTitleNullYear.get(cand.title);
			if (nullHits) {
				for (let k = 0; k < nullHits.length; k += 1) {
					const idx = nullHits[k];
					if (entries[idx].year == null && metas[idx].title === cand.title && compatible(idx, candidate, cand)) return idx;
				}
			}
			return -1;
		}
		const anyHits = byTitleAny.get(cand.title);
		if (anyHits) {
			for (let k = 0; k < anyHits.length; k += 1) {
				const idx = anyHits[k];
				if (metas[idx].title === cand.title && compatible(idx, candidate, cand)) return idx;
			}
		}
		return -1;
	};

	return { find, indexAt };
}

function mergeEntry(existing, incoming, now) {
	const existingProfiles = extractAuthorProfiles(existing);
	const incomingProfiles = extractAuthorProfiles(incoming);
	let mergedAuthors = Array.isArray(existing.authors) && existing.authors.length > 0 ? [...existing.authors] : [...(incoming.authors ?? [])];
	let mergedProfiles = existingProfiles;
	if (existingProfiles.length === 0 && incomingProfiles.length > 0) {
		mergedProfiles = incomingProfiles;
		mergedAuthors = incomingProfiles.map((p) => p.canonicalName);
	} else if (existingProfiles.length > 0 && incomingProfiles.length > 0) {
		mergedProfiles = existingProfiles.map((eProf) => {
			const match = incomingProfiles.find((iProf) => authorsMatch(eProf, iProf));
			return match ? (unifyAuthors([eProf, match]).authorProfiles[0] ?? eProf) : eProf;
		});
		mergedAuthors = mergedProfiles.map((p) => p.canonicalName);
	}
	const explicitProfiles = Boolean(
		(Array.isArray(existing.authorProfiles) && existing.authorProfiles.length > 0) ||
		(Array.isArray(incoming.authorProfiles) && incoming.authorProfiles.length > 0),
	);
	const existingKey = cleanString(existing.citekey);
	const incomingKey = cleanString(incoming.citekey);
	const upgradeAnonKey =
		existingKey && ANON_KEY_RE.test(existingKey)
		&& (!Array.isArray(existing.authors) || existing.authors.length === 0)
		&& incomingKey && incomingKey !== "__pending__" && !ANON_KEY_RE.test(incomingKey);
	const merged = {
		citekey: (upgradeAnonKey ? incomingKey : existingKey) ?? incomingKey ?? "ref",
		title: existing.title && existing.title !== "(Başlıksız kayıt)" ? existing.title : incoming.title,
		authors: mergedAuthors,
		...(hasRichAuthorProfiles(mergedProfiles, explicitProfiles) ? { authorProfiles: mergedProfiles } : {}),
		year: existing.year ?? incoming.year ?? null,
	};
	for (const field of MERGE_FIELDS) merged[field] = existing[field] || incoming[field] || null;
	const mergedArxivId = extractEntryArxivId(existing) ?? extractEntryArxivId(incoming);
	if (mergedArxivId) merged.arxivId = mergedArxivId;
	for (const field of OPTIONAL_PUB_FIELDS) {
		const val = cleanString(existing[field]) ?? cleanString(incoming[field]);
		if (val) merged[field] = val;
	}
	const integrity = resolveIntegrityStatus(existing.integrity, incoming.integrity);
	if (integrity) merged.integrity = integrity;
	merged.sourceFormat = existing.sourceFormat ?? incoming.sourceFormat ?? "manual";
	merged.addedAt = existing.addedAt ?? now;
	return merged;
}

function normalizeLibraryRecord(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const explicitKey = cleanString(raw.citekey);
	const authors = Array.isArray(raw.authors) ? raw.authors.map(formatCslAuthor).filter(Boolean) : [];
	const resolvedUrl = raw.url ?? raw.URL ?? raw.publisherUrl ?? raw.doiUrl ?? raw.openAccessPdf;
	const doiRaw = cleanString(raw.doi ?? raw.DOI) ?? (normalizeDoi(raw.doiUrl) ?? extractDoiFromUrl(resolvedUrl));
	const entry = buildEntry({
		citekey: explicitKey ?? "__pending__",
		title: raw.title,
		authors,
		author: Array.isArray(raw.authors) ? raw.authors : undefined,
		authorProfiles: Array.isArray(raw.authorProfiles) ? raw.authorProfiles : undefined,
		year: raw.year ?? raw.issued?.["date-parts"]?.[0]?.[0],
		venue: raw.venue ?? raw.journal ?? raw["container-title"],
		publisher: raw.publisher,
		publisherPlace: raw["publisher-place"] ?? raw.publisherPlace,
		genre: raw.genre,
		edition: raw.edition,
		volume: raw.volume,
		issue: raw.issue,
		pages: raw.pages ?? raw.page,
		doi: doiRaw,
		url: resolvedUrl,
		arxivId: raw.arxivId ?? raw.arxiv_id ?? raw.arxiv,
		pmid: raw.pmid ?? raw.PMID,
		pmcid: raw.pmcid ?? raw.PMCID,
		type: raw.type,
		abstract: raw.abstract,
		integrity: raw.integrity ?? raw.integrityStatus,
		sourceFormat: raw.sourceFormat === "bibtex" || raw.sourceFormat === "csl-json" ? raw.sourceFormat : "manual",
	});
	if (!explicitKey) entry.citekey = null;
	return { entry, addedAt: cleanString(raw.addedAt) };
}

function upsertEntriesIntoLibrary(workspaceRoot, libraryPath, items) {
	const resolvedLibrary = resolveWorkspacePath({ workspaceRoot, target: libraryPath ?? DEFAULT_REFERENCE_LIBRARY_RELATIVE, label: "kaynak kütüphanesi", mustExist: false, rootAlreadyResolved: true });
	const entries = [...readReferenceLibrary(workspaceRoot, resolvedLibrary.relative).entries];
	const index = createLibraryIndex(entries);
	const usedKeys = new Set(entries.map((e) => cleanString(e?.citekey)?.toLowerCase()).filter(Boolean));
	const now = new Date().toISOString();
	let added = 0, updated = 0;
	for (const item of items) {
		const incoming = item.entry ?? item;
		const idx = index.find(incoming);
		if (idx === -1) {
			const rawCitekey = incoming.citekey;
			const citekey = !rawCitekey || usedKeys.has(rawCitekey.toLowerCase()) ? allocateCitationKey(incoming, usedKeys) : rawCitekey;
			usedKeys.add(citekey.toLowerCase());
			const nextEntry = { ...incoming, citekey, addedAt: item.addedAt ?? incoming.addedAt ?? now };
			const newIdx = entries.length;
			entries.push(nextEntry);
			index.indexAt(newIdx, nextEntry);
			added += 1;
		} else {
			const merged = mergeEntry(entries[idx], incoming, now);
			entries[idx] = merged;
			index.indexAt(idx, merged);
			const mergedKey = cleanString(merged.citekey)?.toLowerCase();
			if (mergedKey) usedKeys.add(mergedKey);
			updated += 1;
		}
	}
	const unifiedEntries = canonicalizeCorpusAuthors(entries).map((entry, idx) => {
		const orig = entries[idx];
		const hadExplicit = Array.isArray(orig?.authorProfiles) && orig.authorProfiles.length > 0;
		if (!hasRichAuthorProfiles(entry.authorProfiles, hadExplicit)) {
			const { authorProfiles: _omitted, ...rest } = entry;
			return rest;
		}
		return entry;
	});
	const serialized = `${JSON.stringify({ schemaVersion: 1, updatedAt: now, entries: unifiedEntries }, null, 2)}\n`;
	writeFileAtomicSync(resolvedLibrary.absolute, serialized);
	updateReferenceLibraryCache(resolvedLibrary.absolute, now, unifiedEntries, serialized);
	return { libraryPath: resolvedLibrary.relative, added, updated, total: unifiedEntries.length, entries: unifiedEntries };
}

/** BibTeX veya CSL-JSON dosyasını okuyup tekilleştirerek kütüphaneye atomik yazar. */
export function importReferencesToLibrary({ workspace, inputPath, libraryPath = DEFAULT_REFERENCE_LIBRARY_RELATIVE }) {
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const resolvedInput = resolveWorkspacePath({ workspaceRoot, target: inputPath, label: "kaynak dosyası", mustExist: true });
	const content = readTextFile(resolvedInput.absolute);
	const ext = extname(resolvedInput.absolute).toLowerCase();
	const format = ext === ".bib" || ext === ".bibtex" ? "bibtex" : ext === ".json" || /^[\s]*[[{]/u.test(content) ? "csl-json" : "bibtex";
	const parsedEntries = format === "csl-json" ? parseCslJson(content) : parseBibtex(content);
	if (parsedEntries.length === 0) throw new ResearchError("E_REF_EMPTY", `İçe aktarılacak kaynak kaydı bulunamadı: ${resolvedInput.relative}`);
	const res = upsertEntriesIntoLibrary(workspaceRoot, libraryPath, parsedEntries);
	return { ...res, format, parsed: parsedEntries.length };
}

function readLibraryCandidate(workspace, target) {
	if (!target) return undefined;
	try {
		const path = resolveWorkspacePath({ workspaceRoot: workspace, target, label: "yayın kaynak kaydı", mustExist: true });
		const value = readJsonFile(path.absolute);
		return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function mapInventoryRecordForLibrary(record) {
	return {
		...(cleanString(record.recordId) ? { recordId: cleanString(record.recordId) } : {}),
		title: record.title, authors: record.authors,
		...(Array.isArray(record.authorProfiles) && record.authorProfiles.length > 0 ? { authorProfiles: record.authorProfiles } : {}),
		year: record.year, venue: record.venue,
		...(cleanString(record.publisher) ? { publisher: cleanString(record.publisher) } : {}),
		...(cleanString(record.publisherPlace ?? record["publisher-place"]) ? { publisherPlace: cleanString(record.publisherPlace ?? record["publisher-place"]) } : {}),
		...(cleanString(record.genre) ? { genre: cleanString(record.genre) } : {}),
		...(cleanString(record.edition) ? { edition: cleanString(record.edition) } : {}),
		volume: record.volume ?? null, issue: record.issue ?? null, pages: record.pages ?? null,
		doi: record.doi, doiUrl: record.doiUrl, url: record.url, ...(record.arxivId ? { arxivId: record.arxivId } : {}), pmid: record.pmid, pmcid: record.pmcid,
		type: record.type ?? record.publicationTypes?.[0] ?? record.studyDesign ?? null, abstract: record.abstract, integrity: record.integrity,
	};
}

function dedupePublishedRecords(records) {
	const out = [];
	const seenDoi = new Set(), seenArxiv = new Set(), seenUrl = new Set(), seenTitleYear = new Set(), seenId = new Set();
	for (const rec of records) {
		if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
		const rid = cleanString(rec.recordId)?.toLowerCase();
		const doi = normalizeDoi(rec.doi ?? rec.doiUrl ?? rec.DOI) ?? extractDoiFromUrl(rec.url);
		const arxiv = extractEntryArxivId(rec);
		const url = normalizeLibraryUrl(rec.url);
		const title = normalizeTitle(rec.title);
		const ty = title ? `${title}|${rec.year ?? ""}` : undefined;
		if ((doi && seenDoi.has(doi)) || (arxiv && seenArxiv.has(arxiv)) || (rid && seenId.has(rid)) || (url && seenUrl.has(url) && !doi) || (ty && seenTitleYear.has(ty) && !doi)) {
			continue;
		}
		if (doi) seenDoi.add(doi);
		if (arxiv) seenArxiv.add(arxiv);
		if (rid) seenId.add(rid);
		if (url) seenUrl.add(url);
		if (ty) seenTitleYear.add(ty);
		out.push(rec);
	}
	return out;
}

/** Teslimde veya yayımlanmış literatürden kaynak devrinde kullanılacak kayıtlar. */
export function collectPublishedLibraryRecords(
	workspace,
	state,
	{ publishedOnly = false, scopedSources, synthesis: explicitSynthesis, inventory: explicitInventory } = {},
) {
	const inventory = explicitInventory ?? readLibraryCandidate(workspace, join("outputs", ".drafts", `${state.slug}-inventory.json`));
	const verifyStep = publishedOnly
		? state.steps.find((step) => step.stage === "verify" && step.commitHash === state.published?.verifyDigest)
		: lastStepFor(state, "verify");
	if (publishedOnly && !verifyStep) return [];
	const evidenceStep = publishedOnly
		? state.steps.findLast((step) => step.stage === "evidence" && step.attempt <= state.published.attempt)
		: lastStepFor(state, "evidence");
	const draftStep = publishedOnly
		? (state.steps.find((step) => step.stage === "draft" && step.commitHash === state.published?.draftDigest)
			?? state.steps.findLast((step) => step.stage === "draft" && step.attempt <= state.published.attempt))
		: lastStepFor(state, "draft");
	const verify = readLibraryCandidate(workspace, verifyStep?.commitPath);
	const evidence = readLibraryCandidate(workspace, evidenceStep?.commitPath);
	const draft = readLibraryCandidate(workspace, draftStep?.commitPath);
	const validated = typeof verify?.claimsValidated === "string" ? readLibraryCandidate(workspace, verify.claimsValidated) : undefined;
	const eligible = (record) => typeof record?.title === "string" && record.title.trim().length > 0 && !isRetractedIntegrity(record.integrity);

	const invPool = Array.isArray(inventory?.records) && inventory.records.length > 0
		? inventory.records
		: Array.isArray(inventory?.sources)
			? inventory.sources
			: [];
	const syn = explicitSynthesis ?? verify?.synthesis ?? draft?.synthesis;
	const referencedIds = new Set();
	for (const id of [
		...(Array.isArray(syn?.includedRecordIds) ? syn.includedRecordIds : []),
		...(Array.isArray(syn?.citedRecordIds) ? syn.citedRecordIds : []),
		...(Array.isArray(state?.published?.includedRecordIds) ? state.published.includedRecordIds : []),
		...(Array.isArray(state?.published?.citedRecordIds) ? state.published.citedRecordIds : []),
	]) {
		const norm = cleanString(id)?.toUpperCase();
		if (norm) referencedIds.add(norm);
	}
	const synInventoryRecords = referencedIds.size > 0 && invPool.length > 0
		? invPool
			.filter((record) => {
				const rid = cleanString(record?.recordId ?? record?.id)?.toUpperCase();
				return Boolean(rid && referencedIds.has(rid));
			})
			.filter(eligible)
			.map(mapInventoryRecordForLibrary)
		: [];

	const scopedValid = Array.isArray(scopedSources) && scopedSources.length > 0
		? enrichSourcesFromInventory(scopedSources.filter((record) => record && typeof record === "object" && !Array.isArray(record)), inventory).filter(eligible)
		: [];

	const sourceLists = publishedOnly
		? [validated?.bundle?.sources, evidence?.sources, evidence?.bundle?.sources]
		: [evidence?.sources, validated?.bundle?.sources];
	const sources = sourceLists.find((list) => Array.isArray(list) && list.length > 0);
	const baseRecords = sources
		? enrichSourcesFromInventory(sources.filter((record) => record && typeof record === "object" && !Array.isArray(record)), inventory).filter(eligible)
		: [];

	if (scopedValid.length > 0 || baseRecords.length > 0 || synInventoryRecords.length > 0) {
		return dedupePublishedRecords([...scopedValid, ...synInventoryRecords, ...baseRecords]);
	}
	if (publishedOnly || !Array.isArray(inventory?.records)) return [];
	return inventory.records.filter(eligible).map(mapInventoryRecordForLibrary);
}

/** Kanonik veya hızlı-tarama kayıtlarını tekilleştirerek kalıcı referans kütüphanesine atomik yazar. */
export function upsertRecordsToLibrary({ workspace, records, libraryPath = DEFAULT_REFERENCE_LIBRARY_RELATIVE }) {
	if (!Array.isArray(records)) throw new ResearchError("E_REF_PARSE", "Kütüphaneye eklenecek kayıtlar bir dizi olmalıdır.");
	const workspaceRoot = resolveWorkspaceRoot(workspace);
	const normalized = records.map(normalizeLibraryRecord).filter(Boolean);
	const res = upsertEntriesIntoLibrary(workspaceRoot, libraryPath, normalized);
	return { ...res, processed: normalized.length };
}

/** Tek bir kütüphane kaydını seçili CSL stilinde (varsayılan geriye uyumlu APA 7) kaynakça metnine dönüştürür. */
export function formatReferenceEntry(entry, options = {}) {
	const style = options?.style ? normalizeCitationStyle(options.style, "numeric") : "numeric";
	if (style !== "numeric") {
		const locale = normalizeCslLocale(options?.locale);
		return formatSingleReference(entry, { style, locale });
	}
	const doi = normalizeDoi(entry?.doi);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const url = cleanString(entry?.url) ?? undefined;
	const raw = formatApa7Citation({ ...entry, doiUrl, url }, 1).replace(/^\[1\]\s+/u, "");
	return !doiUrl && !url ? raw.replace(/\s+URL sağlanmadı$/u, "") : raw;
}

function stepFence(line, fence) {
	const match = FENCE_RE.exec(line);
	if (!match) return { fence, toggled: false };
	const m = match[1];
	if (!fence) return { fence: { char: m[0], len: m.length }, toggled: true };
	return m[0] === fence.char && m.length >= fence.len && line.trim() === m ? { fence: null, toggled: true } : { fence, toggled: false };
}

function findBibSectionBounds(lines) {
	let fence = null, start = -1;
	for (let i = 0; i < lines.length; i += 1) {
		const s = stepFence(lines[i], fence);
		fence = s.fence;
		if (s.toggled || fence) continue;
		if (start === -1 && BIB_HEADING_RE.test(lines[i])) start = i;
		else if (start !== -1 && H12_RE.test(lines[i])) return { start, end: i };
	}
	return start === -1 ? null : { start, end: lines.length };
}

function extractCitationAffixes(item) {
	const raw = item.seg ?? "";
	const match = item.match;
	if (!match || typeof match.index !== "number") return { prefix: "", suffix: "" };
	const prefix = raw.slice(0, match.index).trim();
	const suffix = raw.slice(match.index + match[0].length).trim();
	return { prefix, suffix };
}

function attachAffixes(coreText, prefix, suffix) {
	const pre = prefix ? `${prefix} ` : "";
	const suf = suffix ? (AFFIX_PUNCT_RE.test(suffix) ? suffix : ` ${suffix}`) : "";
	return `${pre}${coreText}${suf}`;
}

function formatResolvedBracket(items, resolveKey, formatOpts) {
	const { style, locale, citekeyToIndex } = formatOpts;
	const parts = [], resolvedItems = [], unresolvedSegs = [], seenKeys = new Set();
	let anyResolved = false, allResolved = true, hasAffix = false;
	for (const item of items) {
		const hit = resolveKey(item.match[1]);
		const suppressAuthor = item.match[0].trimStart().startsWith("-");
		const { prefix, suffix } = extractCitationAffixes(item);
		if (prefix || suffix || (suppressAuthor && (style === "apa" || style === "isnad"))) hasAffix = true;
		if (hit !== null) {
			anyResolved = true;
			const dedupeKey = `${hit.index}|${suppressAuthor ? 1 : 0}|${prefix}|${suffix}`;
			if (!seenKeys.has(dedupeKey)) {
				seenKeys.add(dedupeKey);
				parts.push(attachAffixes(String(hit.index), prefix, suffix));
				resolvedItems.push({ index: hit.index, entry: hit.entry, prefix, suffix, suppressAuthor });
			}
		} else {
			allResolved = false;
			parts.push(item.seg);
			unresolvedSegs.push(item.seg);
		}
	}
	if (!anyResolved) return null;
	if (style === "numeric") {
		if (!allResolved || hasAffix) return `[${parts.join("; ")}]`;
		return `[${parts.join(", ")}]`;
	}
	const resolvedEntries = resolvedItems.map((r) => r.entry);
	if (!hasAffix) {
		if (style === "ieee" || style === "vancouver") {
			return allResolved
				? formatCitationCluster(resolvedEntries, { style, locale, indexMap: citekeyToIndex })
				: `[${parts.join("; ")}]`;
		}
		const formatted = formatCitationCluster(resolvedEntries, { style, locale });
		return allResolved ? formatted : `${formatted}; [${unresolvedSegs.join("; ")}]`;
	}
	if (style === "ieee") {
		const rendered = resolvedItems.map(({ index, prefix, suffix }) => `[${attachAffixes(String(index), prefix, suffix)}]`);
		return allResolved ? rendered.join(", ") : `${rendered.join(", ")}; [${unresolvedSegs.join("; ")}]`;
	}
	if (style === "vancouver") {
		const rendered = resolvedItems.map(({ index, prefix, suffix }) => attachAffixes(String(index), prefix, suffix));
		const core = `(${rendered.join("; ")})`;
		return allResolved ? core : `${core}; [${unresolvedSegs.join("; ")}]`;
	}
	const innerParts = resolvedItems.map(({ entry, prefix, suffix, suppressAuthor }) => {
		const single = formatCitationCluster([entry], { style, locale, suppressAuthor });
		const unwrapped = single.startsWith("(") && single.endsWith(")") ? single.slice(1, -1) : single;
		return attachAffixes(unwrapped, prefix, suffix);
	});
	const combined = `(${innerParts.join("; ")})`;
	return allResolved ? combined : `${combined}; [${unresolvedSegs.join("; ")}]`;
}

function scanBackticks(line, pos) {
	let i = pos;
	while (i < line.length && line.charCodeAt(i) === 96) i += 1;
	return i;
}

function replaceCitekeysInLine(line, resolveKey, formatOpts) {
	if (!line.includes("[") || !line.includes("@")) return line;
	if (REF_LINK_DEF_RE.test(line)) return line;
	const probeOnly = formatOpts.probeOnly === true;
	let out = "";
	for (let i = 0; i < line.length;) {
		const ch = line.charCodeAt(i);
		if (ch === 96) {
			const runEnd = scanBackticks(line, i), run = runEnd - i;
			let pos = runEnd, end = runEnd;
			while (pos < line.length) {
				if (line.charCodeAt(pos) !== 96) { pos += 1; continue; }
				const next = scanBackticks(line, pos);
				if (next - pos === run) { end = next; break; }
				pos = next;
			}
			if (!probeOnly) out += line.slice(i, end);
			i = end; continue;
		}
		if (ch === 93 && line.charCodeAt(i + 1) === 40) {
			let depth = 1, end = i + 2;
			while (end < line.length && depth > 0) {
				if (line.charCodeAt(end) === 92 && end + 1 < line.length) { end += 2; continue; }
				const c = line.charCodeAt(end);
				depth += c === 40 ? 1 : c === 41 ? -1 : 0;
				end += 1;
			}
			if (!probeOnly) out += line.slice(i, end);
			i = end; continue;
		}
		const closeIdx = ch === 91 ? line.indexOf("]", i + 1) : -1;
		const nextChar = closeIdx === -1 ? "" : line[closeIdx + 1];
		const inner = closeIdx !== -1 && nextChar !== "(" && nextChar !== ":" ? line.slice(i + 1, closeIdx) : "";
		if (inner && !inner.includes("[") && inner.includes("@")) {
			const items = inner.split(";").map((seg) => {
				const trimmed = seg.trim();
				return { seg: trimmed, match: CITEKEY_SEG_RE.exec(trimmed) };
			});
			if (items.every((item) => item.match)) {
				if (probeOnly) {
					for (let k = 0; k < items.length; k += 1) resolveKey(items[k].match[1]);
				} else {
					const rendered = formatResolvedBracket(items, resolveKey, formatOpts);
					out += rendered ?? line.slice(i, closeIdx + 1);
				}
				i = closeIdx + 1; continue;
			}
		}
		if (!probeOnly) out += line[i];
		i += 1;
	}
	return probeOnly ? line : out;
}

/** Markdown içindeki `[@citekey]` atıflarını seçili CSL stiline (`numeric` | `apa` | `isnad` | `ieee` | `vancouver`) ve kaynakçaya çözer. */
export function resolveCitekeysInMarkdown(markdown, entries, options = {}) {
	const probeOnly = options.probeOnly === true;
	const skipBibSection = options.appendBibliography !== false;
	const appendBibliography = !probeOnly && skipBibSection;
	const skipSourceCitations = probeOnly || (options.skipSourceCitations === true && !appendBibliography);
	const startingIndex = Number.isInteger(options.startingIndex) && options.startingIndex >= 1 ? options.startingIndex : 1;
	const style = normalizeCitationStyle(options.style, "numeric");
	const locale = normalizeCslLocale(options.locale);
	const entryByLower = new Map();
	for (const entry of Array.isArray(entries) ? entries : []) {
		const key = cleanString(entry?.citekey)?.toLowerCase();
		if (key && !entryByLower.has(key)) entryByLower.set(key, entry);
	}
	const citekeyToIndex = {}, lowerToIndex = new Map();
	let nextIndex = startingIndex;
	for (const [key, idx] of Object.entries(options.existingCitekeyToIndex ?? {})) {
		if (Number.isInteger(idx) && idx >= 1) { citekeyToIndex[key] = idx; lowerToIndex.set(key.toLowerCase(), idx); if (idx >= nextIndex) nextIndex = idx + 1; }
	}
	const resolvedByIndex = new Map(), unresolvedSeen = new Set(), unresolvedCitekeys = [];
	const resolveKey = (rawKey) => {
		const lower = rawKey.toLowerCase(), entry = entryByLower.get(lower);
		if (!entry) { if (!unresolvedSeen.has(lower)) { unresolvedSeen.add(lower); unresolvedCitekeys.push(rawKey); } return null; }
		let index = lowerToIndex.get(lower);
		if (index === undefined) { index = nextIndex; nextIndex += 1; lowerToIndex.set(lower, index); citekeyToIndex[entry.citekey] = index; }
		if (!resolvedByIndex.has(index)) {
			resolvedByIndex.set(index, {
				index,
				citekey: entry.citekey,
				entry,
				citation: !skipSourceCitations && style === "numeric" ? formatReferenceEntry(entry) : "",
			});
		}
		return { index, entry };
	};

	const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
	const lines = markdown.split(/\r?\n/u);
	const bibBounds = skipBibSection ? findBibSectionBounds(lines) : null;
	const formatOpts = { style, locale, citekeyToIndex, probeOnly };
	let fence = null;
	const rewritten = probeOnly ? null : new Array(lines.length);
	for (let idx = 0; idx < lines.length; idx += 1) {
		const line = lines[idx];
		if (bibBounds && idx >= bibBounds.start && idx < bibBounds.end) {
			if (rewritten) rewritten[idx] = line;
			continue;
		}
		const s = stepFence(line, fence);
		fence = s.fence;
		const nextLine = s.toggled || fence ? line : replaceCitekeysInLine(line, resolveKey, formatOpts);
		if (rewritten) rewritten[idx] = nextLine;
	}
	const resolvedSources = [...resolvedByIndex.values()].sort((a, b) => a.index - b.index);
	if (probeOnly) {
		return { markdown, resolvedSources, citekeyToIndex, unresolvedCitekeys, style, locale };
	}
	let bibBodyLines = [];
	if (resolvedSources.length > 0 && !skipSourceCitations) {
		if (style === "numeric") {
			bibBodyLines = resolvedSources.map((src) => `${src.index}. ${src.citation}`);
		} else {
			const bib = formatBibliography(
				resolvedSources.map((s) => s.entry),
				{ style, locale, indexMap: style === "ieee" || style === "vancouver" ? citekeyToIndex : undefined },
			);
			const textById = new Map(bib.entries.map((e) => [e.id.toLowerCase(), e.text]));
			for (const src of resolvedSources) {
				src.citation = textById.get(src.citekey.toLowerCase()) ?? formatReferenceEntry(src.entry, { style, locale });
			}
			bibBodyLines = bib.entries.map((e) => e.text);
		}
	}
	let finalMarkdown = rewritten.join(eol);
	if (appendBibliography && resolvedSources.length > 0) {
		const bibLines = ["## Kaynakça", "", ...bibBodyLines];
		if (bibBounds) {
			const trailing = bibBounds.end < rewritten.length ? ["", ...rewritten.slice(bibBounds.end)] : markdown.endsWith("\n") ? [""] : [];
			finalMarkdown = [...rewritten.slice(0, bibBounds.start), ...bibLines, ...trailing].join(eol);
		} else finalMarkdown = `${finalMarkdown.replace(/\s+$/u, "")}${eol}${eol}${bibLines.join(eol)}${eol}`;
	}
	return { markdown: finalMarkdown, resolvedSources, citekeyToIndex, unresolvedCitekeys, style, locale };
}
