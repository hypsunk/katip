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

/** Türkçe küçük harf: "İ" → "i", "I" → "ı". */
export function foldTurkish(text) {
	return text
		.replace(/İ/g, "i")
		.replace(/I/g, "ı")
		.toLowerCase()
		.replace(/[ıİ]/g, "i")
		.replace(/[ş]/g, "s")
		.replace(/[ğ]/g, "g")
		.replace(/[ü]/g, "u")
		.replace(/[ö]/g, "o")
		.replace(/[ç]/g, "c");
}

export function normalizeDoi(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const clean = raw
		.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/[.\s]+$/, "")
		.trim();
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
	const words = foldTurkish(raw)
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/)
		.filter((word) => word && !TITLE_STOPWORDS.has(word));
	if (!words.length) return undefined;
	return words.slice(0, 12).join(" ");
}

export function recordFingerprint(record) {
	const row = recordValue(record);
	const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.doiUrl) ?? normalizeDoi(row.DOI);
	if (doi) return `doi:${doi}`;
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
	return foldTurkish(candidate).replace(/[^\p{L}\p{N}]/gu, "");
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
	if (doi) return `doi:${doi}`;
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
