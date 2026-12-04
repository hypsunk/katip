// `/scrape` kayıtları için deterministik BibTeX (.bib), CSL-JSON (.json) ve
// RFC 4180 CSV (.csv) dışa aktarıcıları.
import { parseCslAuthorName, recordToCslItem } from "./csl-formatter.mjs";
import { foldTurkish } from "./identity.mjs";

export const SCRAPE_CSV_HEADERS = [
	"index",
	"title",
	"authors",
	"year",
	"venue",
	"volume",
	"issue",
	"pages",
	"type",
	"language",
	"version",
	"doi",
	"arxivId",
	"pmid",
	"pmcid",
	"preprintOfDoi",
	"publishedVersionDoi",
	"doiResolution",
	"integrity",
	"oaStatus",
	"license",
	"url",
	"publisherUrl",
	"pdfUrls",
	"fullTextUrls",
	"repositoryUrls",
	"sources",
	"abstract",
];

const BIBTEX_ESCAPE_MAP = {
	"\\": "\\textbackslash{}",
	"{": "\\{",
	"}": "\\}",
	"%": "\\%",
	"&": "\\&",
	"_": "\\_",
	"#": "\\#",
	"~": "\\textasciitilde{}",
	"^": "\\textasciicircum{}",
	"$": "\\$",
};

const KEY_STOPWORDS = new Set([
	"a",
	"an",
	"the",
	"of",
	"on",
	"in",
	"for",
	"and",
	"or",
	"to",
	"with",
	"from",
	"by",
	"at",
	"as",
	"is",
	"are",
	"bir",
	"ve",
	"ile",
	"icin",
	"uzerine",
	"uzerinde",
	"de",
	"da",
	"bu",
	"veya",
]);

function cleanSingleLine(value) {
	if (value === null || value === undefined) return "";
	return String(value)
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function hasBalancedBraces(text) {
	let depth = 0;
	for (const ch of text) {
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth < 0) return false;
		}
	}
	return depth === 0;
}

function escapeBibtex(value) {
	const clean = cleanSingleLine(value);
	const balanced = hasBalancedBraces(clean);
	return clean.replace(/[\\{}%&_#~^$]/gu, (ch) => {
		if (!balanced && ch === "{") return "\\textbraceleft{}";
		if (!balanced && ch === "}") return "\\textbraceright{}";
		return BIBTEX_ESCAPE_MAP[ch];
	});
}

function escapeBibtexUrl(value) {
	return cleanSingleLine(value)
		.replace(/\\/gu, "%5C")
		.replace(/\{/gu, "%7B")
		.replace(/\}/gu, "%7D");
}

function escapeBibtexDoi(value) {
	const clean = cleanSingleLine(value).replace(/\\/gu, "%5C");
	if (hasBalancedBraces(clean)) {
		return clean.replace(/\{/gu, "\\{").replace(/\}/gu, "\\}");
	}
	return clean.replace(/\{/gu, "%7B").replace(/\}/gu, "%7D");
}

function foldAsciiLower(text) {
	return foldTurkish(String(text ?? ""))
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/gu, "")
		.toLowerCase();
}

function extractAuthorKeyToken(record) {
	const authors = Array.isArray(record?.authors) ? record.authors : [];
	for (const raw of authors) {
		const parsed = parseCslAuthorName(raw);
		if (!parsed) continue;
		const base = parsed.family ?? parsed.literal.split(/\s+/u)[0] ?? parsed.literal;
		const cleaned = foldAsciiLower(base)
			.replace(/[^a-z0-9]/gu, "")
			.slice(0, 20);
		if (cleaned) return /^[0-9]/u.test(cleaned) ? `k${cleaned}` : cleaned;
	}
	return "anon";
}

function extractTitleKeyWord(record) {
	const rawTitle = cleanSingleLine(record?.title);
	if (!rawTitle || rawTitle === "(Başlıksız kayıt)") return "untitled";
	const words = foldAsciiLower(rawTitle)
		.replace(/[^a-z0-9]+/gu, " ")
		.trim()
		.split(/\s+/u)
		.filter(Boolean);
	const meaningful = words.find((word) => word.length >= 2 && !KEY_STOPWORDS.has(word)) ?? words[0];
	return (meaningful ?? "untitled").slice(0, 20);
}

export function allocateCitationKey(record, usedKeys = new Set()) {
	const authorToken = extractAuthorKeyToken(record);
	const yearToken =
		typeof record?.year === "number" && Number.isInteger(record.year) ? String(record.year) : "nd";
	const titleToken = extractTitleKeyWord(record);
	const base = `${authorToken}${yearToken}${titleToken}`;
	if (!usedKeys.has(base)) {
		usedKeys.add(base);
		return base;
	}
	for (let code = 97; code <= 122; code += 1) {
		const candidate = `${base}${String.fromCharCode(code)}`;
		if (!usedKeys.has(candidate)) {
			usedKeys.add(candidate);
			return candidate;
		}
	}
	for (let n = 2; n < 10000; n += 1) {
		const candidate = `${base}${n}`;
		if (!usedKeys.has(candidate)) {
			usedKeys.add(candidate);
			return candidate;
		}
	}
	throw new Error(`Benzersiz atıf anahtarı üretilemedi: ${base}`);
}

const CORPORATE_AUTHOR_RE = /(?<![\p{L}\p{N}_])(?:organization|organisation|association|institute|university|ministry|consortium|committee|commission|council|foundation|department|society|agency|board|center|centre|group|team|collaboration|world health|network|project|authority|bank|bureau|academy|bakanligi|enstitusu|universitesi|kurulu|kurumu|dernegi|vakfi|grubu|komisyonu|merkezi|baskanligi|mudurlugu|teskilati|orgutu|birligi|meclisi|tubitak|yok|tuik|who|unesco|oecd|unicef|ieee|acm)(?![\p{L}\p{N}_])/iu;

function formatBibtexAuthor(raw) {
	const clean = cleanSingleLine(raw);
	if (!clean) return "";
	const escaped = escapeBibtex(clean);
	if (CORPORATE_AUTHOR_RE.test(foldTurkish(clean)) || /\s+and\s+/iu.test(clean)) return `{${escaped}}`;
	return escaped;
}

function inferBibtexType(record) {
	const type = foldTurkish(cleanSingleLine(record?.type));
	const venue = foldTurkish(cleanSingleLine(record?.venue));

	if (type && /(phd|doktora|doctoral|dissertation)/u.test(type)) return "phdthesis";
	if (type && /(master|yuksek lisans|tipta uzmanlik|mastersthesis)/u.test(type)) return "mastersthesis";
	if (type && /(?<![\p{L}\p{N}_])(?:thesis|tezi?)(?![\p{L}\p{N}_])/u.test(type)) return "phdthesis";
	if (type && /(case[\s-]*report|book[\s-]*review|review[\s-]*book)/u.test(type)) return "article";
	if (type && /(book[\s-]*chapter|chapter|incollection|book-section)/u.test(type)) return "incollection";
	if (type && /(book|monograph|edited-book)/u.test(type)) return "book";
	if (type && /(tech[\s-]*report|technical[\s-]*report|report|working[\s-]*paper)/u.test(type)) return "techreport";
	if (type && /(inproceedings|proceedings|conference|symposium|workshop|meeting\s*paper|speech)/u.test(type)) {
		return "inproceedings";
	}
	if (
		type &&
		/(preprint|posted-content|dataset|software|poster|presentation|trial|interventional|observational|misc|other|informal)/u.test(
			type,
		)
	) {
		return "misc";
	}
	if (type && /(article|journal|review|editorial|letter|makale|derleme)/u.test(type)) {
		return "article";
	}
	if (venue && /(proceedings|conference|symposium|workshop|kongre|sempozyum|konferans)/u.test(venue)) {
		return "inproceedings";
	}
	if (venue && /(yok\s*tez|yoktez)/u.test(venue)) {
		return "phdthesis";
	}
	if (venue && /(biorxiv|medrxiv|arxiv|osf|psyarxiv|socarxiv|chemrxiv|eartharxiv|zenodo|clinicaltrials|datacite)/u.test(venue)) {
		return "misc";
	}
	return venue ? "article" : "misc";
}

function primaryUrlOf(record) {
	return cleanSingleLine(record?.url) || cleanSingleLine(record?.publisherUrl) || cleanSingleLine(record?.doiUrl);
}

/**
 * Scrape kayıtlarını geçerli BibTeX (`.bib`) metnine serileştirir.
 */
export function serializeScrapeBibtex(records) {
	const list = Array.isArray(records) ? records : [];
	if (list.length === 0) return "";

	const usedKeys = new Set();
	const entries = [];

	for (const rec of list) {
		const entryType = inferBibtexType(rec);
		const key = allocateCitationKey(rec, usedKeys);
		const fields = [];

		const title = cleanSingleLine(rec?.title) || "(Başlıksız kayıt)";
		fields.push(`  title = {${escapeBibtex(title)}}`);

		const authors = Array.isArray(rec?.authors)
			? rec.authors.map((a) => formatBibtexAuthor(a)).filter(Boolean)
			: [];
		if (authors.length > 0) {
			fields.push(`  author = {${authors.join(" and ")}}`);
		}

		if (typeof rec?.year === "number" && Number.isInteger(rec.year)) {
			fields.push(`  year = {${rec.year}}`);
		}

		const venue = cleanSingleLine(rec?.venue);
		if (venue) {
			const venueField =
				entryType === "inproceedings" || entryType === "incollection"
					? "booktitle"
					: entryType === "article"
						? "journal"
						: entryType === "phdthesis" || entryType === "mastersthesis"
							? "school"
							: entryType === "book"
								? "publisher"
								: entryType === "techreport"
									? "institution"
									: "howpublished";
			fields.push(`  ${venueField} = {${escapeBibtex(venue)}}`);
		}

		const volume = cleanSingleLine(rec?.volume);
		if (volume) fields.push(`  volume = {${escapeBibtex(volume)}}`);

		const issue = cleanSingleLine(rec?.issue);
		if (issue) fields.push(`  number = {${escapeBibtex(issue)}}`);

		const pages = cleanSingleLine(rec?.pages);
		if (pages) fields.push(`  pages = {${escapeBibtex(pages)}}`);

		const doi = cleanSingleLine(rec?.doi);
		if (doi) fields.push(`  doi = {${escapeBibtexDoi(doi)}}`);

		const arxivId = cleanSingleLine(rec?.arxivId);
		if (arxivId) {
			fields.push(`  eprint = {${escapeBibtex(arxivId)}}`);
			fields.push("  archivePrefix = {arXiv}");
		}

		const pmid = cleanSingleLine(rec?.pmid);
		if (pmid) fields.push(`  pmid = {${escapeBibtex(pmid)}}`);

		const pmcid = cleanSingleLine(rec?.pmcid);
		if (pmcid) fields.push(`  pmcid = {${escapeBibtex(pmcid)}}`);

		const lang = cleanSingleLine(rec?.language);
		if (lang) fields.push(`  language = {${escapeBibtex(lang)}}`);

		const url = primaryUrlOf(rec);
		if (url) fields.push(`  url = {${escapeBibtexUrl(url)}}`);

		const integrity = cleanSingleLine(rec?.integrity);
		if (integrity && integrity !== "verified" && integrity !== "clean" && integrity !== "unverified") {
			fields.push(`  note = {Integrity: ${escapeBibtex(integrity)}}`);
		}

		const abstractText = cleanSingleLine(rec?.abstract);
		if (abstractText) fields.push(`  abstract = {${escapeBibtex(abstractText)}}`);

		entries.push(`@${entryType}{${key},\n${fields.join(",\n")}\n}`);
	}

	return `${entries.join("\n\n")}\n`;
}

/**
 * Scrape kayıtlarını geçerli CSL-JSON dizisine serileştirir (`csl-formatter.mjs` tek kaynağı).
 * Tohum devrinde veri kaybını önlemek için standart CSL-JSON `custom.katip` alanını doldurur.
 */
export function serializeScrapeCslJson(records) {
	const list = Array.isArray(records) ? records : [];
	const usedKeys = new Set();
	const items = [];

	for (const rec of list) {
		const id = allocateCitationKey(rec, usedKeys);
		const item = recordToCslItem(rec, id);
		if (!item.URL) {
			const candidates = [cleanSingleLine(rec?.url), cleanSingleLine(rec?.publisherUrl), cleanSingleLine(rec?.doiUrl)].filter(Boolean);
			const chosen = item.DOI
				? candidates.find((u) => !/^https?:\/\/(?:dx\.)?doi\.org\//iu.test(u))
				: candidates[0];
			if (chosen) item.URL = chosen;
		}
		const language = cleanSingleLine(rec?.language);
		if (language && !item.language) item.language = language;
		const issn = cleanSingleLine(rec?.issn ?? rec?.ISSN);
		if (issn && !item.ISSN) item.ISSN = issn;
		const abstractText = cleanSingleLine(rec?.abstract);
		if (abstractText) item.abstract = abstractText;

		const katipCustom = {
			...(Array.isArray(rec?.pdfUrls) && rec.pdfUrls.length > 0 ? { pdfUrls: rec.pdfUrls } : {}),
			...(Array.isArray(rec?.fullTextUrls) && rec.fullTextUrls.length > 0 ? { fullTextUrls: rec.fullTextUrls } : {}),
			...(Array.isArray(rec?.repositoryUrls) && rec.repositoryUrls.length > 0 ? { repositoryUrls: rec.repositoryUrls } : {}),
			...(cleanSingleLine(rec?.arxivId) ? { arxivId: cleanSingleLine(rec.arxivId) } : {}),
			...(cleanSingleLine(rec?.oaStatus) ? { oaStatus: cleanSingleLine(rec.oaStatus) } : {}),
			...(cleanSingleLine(rec?.license) ? { license: cleanSingleLine(rec.license) } : {}),
			...(cleanSingleLine(rec?.version) ? { version: cleanSingleLine(rec.version) } : {}),
			...(cleanSingleLine(rec?.doiResolution) ? { doiResolution: cleanSingleLine(rec.doiResolution) } : {}),
			...(Array.isArray(rec?.sources) && rec.sources.length > 0 ? { sources: rec.sources } : {}),
			...(cleanSingleLine(rec?.preprintOfDoi) ? { preprintOfDoi: cleanSingleLine(rec.preprintOfDoi) } : {}),
			...(cleanSingleLine(rec?.publishedVersionDoi) ? { publishedVersionDoi: cleanSingleLine(rec.publishedVersionDoi) } : {}),
			...(cleanSingleLine(rec?.integrity) ? { integrity: cleanSingleLine(rec.integrity) } : {}),
		};
		if (Object.keys(katipCustom).length > 0) {
			item.custom = { ...(item.custom && typeof item.custom === "object" ? item.custom : {}), katip: katipCustom };
		}
		items.push(item);
	}

	return `${JSON.stringify(items, null, 2)}\n`;
}

const CSV_FORMULA_PREFIX_RE = /^(?:[\t\r\n]|[ \u00A0]*[=+\-@])/u;

function escapeCsvField(value) {
	if (value === null || value === undefined) return "";
	let str = String(value);
	if (CSV_FORMULA_PREFIX_RE.test(str)) {
		str = `'${str}`;
	}
	if (/[",\r\n]/u.test(str)) {
		return `"${str.replace(/"/gu, '""')}"`;
	}
	return str;
}

function joinList(values) {
	if (!Array.isArray(values) || values.length === 0) return "";
	return values.map((v) => cleanSingleLine(v)).filter(Boolean).join("; ");
}

/**
 * Scrape kayıtlarını RFC 4180 uyumlu CSV (CRLF satır sonlu) biçimine serileştirir.
 */
export function serializeScrapeCsv(records, options = {}) {
	const list = Array.isArray(records) ? records : [];
	const rows = [SCRAPE_CSV_HEADERS.join(",")];

	list.forEach((rec, idx) => {
		const cells = [
			idx + 1,
			rec?.title ?? "",
			joinList(rec?.authors),
			typeof rec?.year === "number" && Number.isInteger(rec.year) ? rec.year : "",
			rec?.venue ?? "",
			rec?.volume ?? "",
			rec?.issue ?? "",
			rec?.pages ?? "",
			rec?.type ?? "",
			rec?.language ?? "",
			rec?.version ?? "",
			rec?.doi ?? "",
			rec?.arxivId ?? "",
			rec?.pmid ?? "",
			rec?.pmcid ?? "",
			rec?.preprintOfDoi ?? "",
			rec?.publishedVersionDoi ?? "",
			rec?.doiResolution ?? "",
			rec?.integrity ?? "",
			rec?.oaStatus ?? "",
			rec?.license ?? "",
			primaryUrlOf(rec),
			rec?.publisherUrl ?? "",
			joinList(rec?.pdfUrls),
			joinList(rec?.fullTextUrls),
			joinList(rec?.repositoryUrls),
			joinList(rec?.sources),
			rec?.abstract ?? "",
		];
		rows.push(cells.map(escapeCsvField).join(","));
	});

	const prefix = options?.bom === true ? "\uFEFF" : "";
	return `${prefix}${rows.join("\r\n")}\r\n`;
}
