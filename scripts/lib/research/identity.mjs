// Kayıt kimliği normalizasyonu — tek kaynak.
//
// Bu fonksiyonlar daha önce `extensions/research-tools/science-database-merge.ts`
// içinde yer alıyordu; motorun PRISMA tekilleştirmesi ve dizin birleştirmesi aynı
// davranışı kullanır, bu yüzden tek modüle taşındı.
const TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da",
]);

function stringValue(value) {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function recordValue(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const TURKISH_FOLD_RE = /[\u0307ıİşğüöçâîû]/gu;
const TURKISH_FOLD_MAP = {
	"\u0307": "",
	"ı": "i",
	"İ": "i",
	"ş": "s",
	"ğ": "g",
	"ü": "u",
	"ö": "o",
	"ç": "c",
	"â": "a",
	"î": "i",
	"û": "u",
};
const ASCII_NON_ALNUM_SPACE_RE = /[^a-z0-9\s]/g;
const UNICODE_NON_ALNUM_SPACE_RE = /[^\p{L}\p{N}\s]/gu;
const UNICODE_NON_ALNUM_RE = /[^\p{L}\p{N}]/gu;
const WS_SPLIT_RE = /\s+/;

function isAsciiString(text) {
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) > 127) return false;
	}
	return true;
}

/** Türkçe küçük harf: "İ" → "i", "I" → "ı" (NFC + U+0307 temizliğiyle). */
export function foldTurkish(text) {
	if (isAsciiString(text)) return text.toLowerCase();
	return text
		.normalize("NFC")
		.toLowerCase()
		.replace(TURKISH_FOLD_RE, (ch) => TURKISH_FOLD_MAP[ch]);
}

const ZENODO_DOI_RE = /^10\.5281\/zenodo\.\d+$/i;

export function isZenodoDoi(value) {
	const doi = normalizeDoi(value);
	return Boolean(doi && ZENODO_DOI_RE.test(doi));
}

export function extractZenodoConceptDoi(record) {
	const row = recordValue(record);
	const direct =
		normalizeDoi(row.conceptDoi) ??
		normalizeDoi(row.conceptdoi) ??
		normalizeDoi(row.zenodoConceptDoi) ??
		normalizeDoi(row.concept_doi);
	if (direct && ZENODO_DOI_RE.test(direct)) return direct;
	const rels = Array.isArray(row.relatedIdentifiers)
		? row.relatedIdentifiers
		: Array.isArray(row.related_identifiers)
			? row.related_identifiers
			: [];
	for (const rel of rels) {
		const item = recordValue(rel);
		const relation = String(item.relation ?? item.relationType ?? "").toLowerCase();
		if (relation !== "isversionof") continue;
		const id = normalizeDoi(item.identifier ?? item.relatedIdentifier);
		if (id && ZENODO_DOI_RE.test(id)) return id;
	}
	return undefined;
}

/** İki Zenodo kaydının concept-DOI / version-DOI çifti olup olmadığını sınar. */
export function areZenodoEquivalent(a, b) {
	const rowA = recordValue(a);
	const rowB = recordValue(b);
	const doiA = normalizeDoi(rowA.doi) ?? normalizeDoi(rowA.doiUrl) ?? normalizeDoi(rowA.DOI);
	const doiB = normalizeDoi(rowB.doi) ?? normalizeDoi(rowB.doiUrl) ?? normalizeDoi(rowB.DOI);
	if (!doiA || !doiB || !ZENODO_DOI_RE.test(doiA) || !ZENODO_DOI_RE.test(doiB)) return false;
	if (doiA === doiB) return true;
	const conceptA = extractZenodoConceptDoi(rowA);
	const conceptB = extractZenodoConceptDoi(rowB);
	if (conceptA && (conceptA === doiB || conceptA === conceptB)) return true;
	if (conceptB && conceptB === doiA) return true;
	const titleA = normalizeTitle(rowA.title);
	const titleB = normalizeTitle(rowB.title);
	if (!titleA || titleA !== titleB) return false;
	const yearA = yearOf(rowA);
	const yearB = yearOf(rowB);
	if (yearA !== undefined && yearB !== undefined && yearA !== yearB) return false;
	const authA = firstAuthor(rowA);
	const authB = firstAuthor(rowB);
	return !authA || !authB || authA === authB;
}

export function normalizeDoi(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	let clean = raw
		.replace(/^doi:\s*/i, "")
		.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/[.,;\s]+$/, "")
		.trim();
	while (clean.endsWith(")") && (clean.match(/\(/g)?.length ?? 0) < (clean.match(/\)/g)?.length ?? 0)) {
		clean = clean.slice(0, -1).replace(/[.,;\s]+$/, "");
	}
	return /^10\.\d{4,9}\/\S+$/.test(clean) ? clean.toLowerCase() : undefined;
}

export function normalizeArxivId(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const clean = raw
		.replace(/^(?:https?:\/\/)?(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\//i, "")
		.replace(/^arxiv:\s*/i, "")
		.replace(/\.pdf$/i, "")
		.trim();
	return /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i.test(clean)
		? clean.replace(/v\d+$/i, "").toLowerCase()
		: undefined;
}

export function normalizePmid(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const clean = raw
		.replace(/^(?:https?:\/\/)?pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)\/?$/i, "$1")
		.replace(/^pmid:\s*/i, "")
		.trim();
	return /^\d{5,9}$/.test(clean) ? clean : undefined;
}

export function normalizePmcid(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const clean = raw
		.replace(/^(?:https?:\/\/)?(?:www\.ncbi\.nlm\.nih\.gov\/pmc|pmc\.ncbi\.nlm\.nih\.gov)\/articles\/(PMC\d+)\/?$/i, "$1")
		.replace(/^pmcid:\s*/i, "")
		.trim();
	return /^PMC\d+$/i.test(clean) ? clean.toUpperCase() : undefined;
}

/**
 * Eski parmak izi: başlığın ilk 12 sözcüğü. Keşif birleştirmesi için korunur;
 * güçlü kimlik sanılmaz.
 */
export function normalizeTitle(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const ascii = isAsciiString(raw);
	const folded = ascii ? raw.toLowerCase() : foldTurkish(raw);
	const parts = folded
		.replace(ascii ? ASCII_NON_ALNUM_SPACE_RE : UNICODE_NON_ALNUM_SPACE_RE, " ")
		.split(WS_SPLIT_RE);
	const words = [];
	for (let i = 0; i < parts.length; i += 1) {
		const word = parts[i];
		if (!word || TITLE_STOPWORDS.has(word)) continue;
		words.push(word);
		if (words.length === 12) break;
	}
	if (!words.length) return undefined;
	return words.join(" ");
}

export function recordFingerprint(record) {
	const row = recordValue(record);
	const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.doiUrl) ?? normalizeDoi(row.DOI);
	if (doi) {
		const concept = ZENODO_DOI_RE.test(doi) ? extractZenodoConceptDoi(row) : undefined;
		return `doi:${concept ?? doi}`;
	}
	const arxivId = normalizeArxivId(row.arxivId) ?? normalizeArxivId(row.arxiv_id);
	if (arxivId) return `arxiv:${arxivId}`;
	const pmid = normalizePmid(row.pmid);
	if (pmid) return `pmid:${pmid}`;
	const title = normalizeTitle(row.title ?? row.orderTitle);
	return title ? `title:${title}` : undefined;
}

function firstAuthor(row) {
	const authors = Array.isArray(row.authors) ? row.authors : undefined;
	const candidate =
		stringValue(row.firstAuthor) ??
		stringValue(row.first_author) ??
		(typeof authors?.[0] === "string" ? stringValue(authors[0]) : undefined) ??
		stringValue(recordValue(authors?.[0]).name);
	if (!candidate) return undefined;
	return foldTurkish(candidate).replace(UNICODE_NON_ALNUM_RE, "");
}

function yearOf(row) {
	const raw = row.year ?? row.publicationYear ?? row.pubYear;
	const numeric = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{4}$/.test(raw.trim()) ? Number.parseInt(raw, 10) : undefined;
	return typeof numeric === "number" && numeric >= 1500 && numeric <= 3000 ? numeric : undefined;
}

/**
 * Güçlü tekil kimlik: DOI > arXiv > PMID/PMCID > tam başlık + ilk yazar + yıl.
 * Yazar veya yıl yoksa başlık tek başına birleştirme gerekçesi olmaz.
 */
export function strongIdentityKey(record) {
	const row = recordValue(record);
	const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.doiUrl) ?? normalizeDoi(row.DOI);
	if (doi) {
		const concept = ZENODO_DOI_RE.test(doi) ? extractZenodoConceptDoi(row) : undefined;
		return `doi:${concept ?? doi}`;
	}
	const arxivId = normalizeArxivId(row.arxivId) ?? normalizeArxivId(row.arxiv_id);
	if (arxivId) return `arxiv:${arxivId}`;
	const pmid = normalizePmid(row.pmid);
	if (pmid) return `pmid:${pmid}`;
	const pmcid = normalizePmcid(row.pmcid);
	if (pmcid) return `pmcid:${pmcid}`;
	const title = normalizeTitle(row.title);
	const author = firstAuthor(row);
	const year = yearOf(row);
	if (!title || !author || !year) return undefined;
	return `title-author-year:${title}|${author}|${year}`;
}

/** Ön baskı ve yayın ayrı kayıt kimlikleri kalır; bağ ayrı alanda taşınır. */
export function publishedVersionKey(record) {
	const row = recordValue(record);
	return normalizeDoi(row.publishedDoi) ?? normalizeDoi(row.journalDoi) ?? undefined;
}
