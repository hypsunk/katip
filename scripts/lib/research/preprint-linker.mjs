// Ön baskı (preprint) ↔ hakemli yayın (published) ilişkilendirme ve tekilleştirme.
import { authorsMatch, extractAuthorProfiles, unifyAuthors } from "./author-identity.mjs";
import { foldTurkish, normalizeArxivId, normalizeDoi, normalizeTitle, publishedVersionKey } from "./identity.mjs";

export const PREPRINT_DOI_PREFIXES = Object.freeze([
	"10.1101/", // bioRxiv / medRxiv
	"10.48550/", // arXiv
	"10.26434/", // ChemRxiv
	"10.31223/", // EarthArXiv
	"10.31219/", // OSF Preprints
	"10.31234/", // PsyArXiv
	"10.31235/", // SocArXiv
	"10.21203/", // Research Square
	"10.20944/", // Preprints.org
]);

const PREFIX_SERVER_MAP = [
	["10.1101/", "bioRxiv/medRxiv"],
	["10.48550/", "arXiv"],
	["10.26434/", "ChemRxiv"],
	["10.31223/", "EarthArXiv"],
	["10.31219/", "OSF Preprints"],
	["10.31234/", "PsyArXiv"],
	["10.31235/", "SocArXiv"],
	["10.21203/", "Research Square"],
	["10.20944/", "Preprints.org"],
];

const PREPRINT_SOURCE_LABELS = new Map([
	["biorxiv", "bioRxiv"],
	["medrxiv", "medRxiv"],
	["chemrxiv", "ChemRxiv"],
	["eartharxiv", "EarthArXiv"],
	["osf", "OSF Preprints"],
	["psyarxiv", "PsyArXiv"],
	["socarxiv", "SocArXiv"],
	["researchsquare", "Research Square"],
	["research square", "Research Square"],
	["preprints.org", "Preprints.org"],
	["arxiv", "arXiv"],
]);

const TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from", "by", "at", "as",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da",
]);

function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.replace(/\s+/gu, " ").trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function asObj(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function isPreprintDoi(doi) {
	const normalized = normalizeDoi(doi);
	if (!normalized) return false;
	return PREPRINT_DOI_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function extractRelationDoi(relationObj, key) {
	const entries = relationObj?.[key];
	if (!Array.isArray(entries)) return undefined;
	for (const entry of entries) {
		const item = asObj(entry);
		const idType = String(item["id-type"] ?? item.idType ?? "").toLowerCase();
		if (idType && idType !== "doi") continue;
		const doi = normalizeDoi(item.id ?? item.doi ?? item.value);
		if (doi) return doi;
	}
	return undefined;
}

function collectTypeStrings(row) {
	const out = [];
	for (const field of ["type", "type_crossref", "pubType", "publicationType", "publicationTypes", "articleTypes", "studyDesign"]) {
		const raw = row[field];
		const items = Array.isArray(raw) ? raw : [raw];
		for (const item of items) {
			const str = cleanStr(item);
			if (str) out.push(str);
		}
	}
	return out;
}

export function detectPreprintServer(row) {
	const src = asObj(row);
	const venue = cleanStr(src.venue) ?? cleanStr(asObj(src.journal).name) ?? cleanStr(src.server);
	if (venue) {
		const lower = venue.toLowerCase();
		for (const [key, label] of PREPRINT_SOURCE_LABELS) {
			if (lower === key || lower.includes(key)) return label;
		}
	}
	const sources = Array.isArray(src.sources) ? src.sources : src.source ? [src.source] : [];
	for (const s of sources) {
		const label = PREPRINT_SOURCE_LABELS.get(String(s ?? "").toLowerCase());
		if (label) return label;
	}
	const doi = normalizeDoi(src.doi ?? src.DOI ?? src.doiUrl);
	if (doi) {
		for (const [prefix, label] of PREFIX_SERVER_MAP) {
			if (doi.startsWith(prefix)) return label;
		}
	}
	const url = cleanStr(src.url) ?? cleanStr(src.doiUrl) ?? "";
	if (/biorxiv\.org/iu.test(url)) return "bioRxiv";
	if (/medrxiv\.org/iu.test(url)) return "medRxiv";
	if (/chemrxiv\.org/iu.test(url)) return "ChemRxiv";
	if (/eartharxiv\.org/iu.test(url)) return "EarthArXiv";
	if (/psyarxiv/iu.test(url)) return "PsyArXiv";
	if (/socarxiv/iu.test(url)) return "SocArXiv";
	if (/osf\.io\/preprints/iu.test(url)) return "OSF Preprints";
	if (/researchsquare\.com/iu.test(url)) return "Research Square";
	if (/preprints\.org/iu.test(url)) return "Preprints.org";
	if (normalizeArxivId(src.arxivId ?? src.arxiv_id) || /arxiv\.org/iu.test(url)) return "arXiv";
	return undefined;
}

/**
 * Ham veya kanonik kayıttan ön baskı durumunu ve açık DOI bağlantılarını
 * (`publishedVersionDoi`, `preprintOfDoi`) çıkarır.
 */
export function extractPreprintLinks(row) {
	const src = asObj(row);
	const doi = normalizeDoi(src.doi ?? src.DOI ?? src.doiUrl ?? src.doi_url);
	const relation = asObj(src.relation);
	const vor = asObj(src.vor);

	const rawPublishedDoi =
		normalizeDoi(src.publishedVersionDoi) ??
		publishedVersionKey(src) ??
		normalizeDoi(src.published) ??
		normalizeDoi(vor.vorDoi ?? vor.doi) ??
		normalizeDoi(src.vorDoi) ??
		extractRelationDoi(relation, "is-preprint-of");

	const rawPreprintOfDoi =
		normalizeDoi(src.preprintOfDoi) ??
		normalizeDoi(src.preprintDoi) ??
		extractRelationDoi(relation, "has-preprint");

	const publishedVersionDoi = rawPublishedDoi && rawPublishedDoi !== doi ? rawPublishedDoi : undefined;
	const preprintOfDoi = rawPreprintOfDoi && rawPreprintOfDoi !== doi ? rawPreprintOfDoi : undefined;

	const ownDoiIsPreprint = isPreprintDoi(doi);
	const hasPublishedOwnDoi = Boolean(doi && !ownDoiIsPreprint);

	const typeStrings = collectTypeStrings(src);
	const hasPreprintType = typeStrings.some((t) => /\b(?:preprint|posted[- ]?content)\b/iu.test(t));
	const sources = Array.isArray(src.sources) ? src.sources.map((s) => String(s).toLowerCase()) : src.source ? [String(src.source).toLowerCase()] : [];
	const hasPreprintOnlySource =
		sources.length > 0 &&
		sources.every((s) => ["biorxiv", "medrxiv", "chemrxiv", "eartharxiv", "osf", "psyarxiv", "socarxiv", "arxiv"].includes(s));

	let isPreprint = false;
	if (ownDoiIsPreprint) {
		isPreprint = true;
	} else if (hasPublishedOwnDoi && !publishedVersionDoi && src.isPreprint !== true) {
		// Hakemli yayıncı DOI'si taşıyan kayıt ön baskı değildir.
		isPreprint = false;
	} else if (
		src.isPreprint === true ||
		Boolean(publishedVersionDoi) ||
		hasPreprintType ||
		hasPreprintOnlySource ||
		(!doi && Boolean(normalizeArxivId(src.arxivId ?? src.arxiv_id)))
	) {
		isPreprint = true;
	}

	const server = isPreprint ? detectPreprintServer(src) : undefined;
	return {
		isPreprint,
		...(publishedVersionDoi ? { publishedVersionDoi } : {}),
		...(preprintOfDoi ? { preprintOfDoi } : {}),
		...(server ? { server } : {}),
	};
}

function titleTokenSet(value) {
	const raw = cleanStr(value);
	if (!raw) return new Set();
	const tokens = foldTurkish(raw)
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/u)
		.filter((token) => token.length > 0 && !TITLE_STOPWORDS.has(token));
	return new Set(tokens);
}

function titleSimilarity(titleA, titleB) {
	const normA = normalizeTitle(titleA);
	const normB = normalizeTitle(titleB);
	if (!normA || !normB) return { exact: false, jaccard: 0, strong: false };
	const setA = titleTokenSet(titleA);
	const setB = titleTokenSet(titleB);
	if (normA === normB) {
		const strong = setA.size >= 2 || normA.length >= 12;
		return { exact: strong, jaccard: strong ? 1 : 0, strong };
	}
	const minTokens = Math.min(setA.size, setB.size);
	if (minTokens < 3) return { exact: false, jaccard: 0, strong: false };
	let intersection = 0;
	for (const token of setA) {
		if (setB.has(token)) intersection += 1;
	}
	const union = setA.size + setB.size - intersection;
	const jaccard = union > 0 ? intersection / union : 0;
	return { exact: false, jaccard, strong: jaccard >= 0.85 };
}

/**
 * İki kaydın (ön baskı ↔ hakemli yayın) çifti olup olmadığını belirler.
 * Eşleşme koşulları:
 *  (a) Açık DOI bağlantısı (`preprint.publishedVersionDoi === published.doi` veya `published.preprintOfDoi === preprint.doi`)
 *  (b) Güçlü başlık eşleşmesi (tam `normalizeTitle` veya token Jaccard >= 0.85) VE ilk yazar eşleşmesi (`authorsMatch`).
 */
export function isPreprintPublishedPair(a, b) {
	if (!a || !b || a === b) return null;
	const linksA = extractPreprintLinks(a);
	const linksB = extractPreprintLinks(b);

	let preprint;
	let published;
	let preLinks;
	let pubLinks;

	if (linksA.isPreprint && !linksB.isPreprint) {
		preprint = a;
		published = b;
		preLinks = linksA;
		pubLinks = linksB;
	} else if (linksB.isPreprint && !linksA.isPreprint) {
		preprint = b;
		published = a;
		preLinks = linksB;
		pubLinks = linksA;
	} else {
		return null;
	}

	const preDoi = normalizeDoi(preprint.doi ?? preprint.DOI ?? preprint.doiUrl);
	const pubDoi = normalizeDoi(published.doi ?? published.DOI ?? published.doiUrl);

	if (preLinks.publishedVersionDoi && pubDoi && preLinks.publishedVersionDoi === pubDoi) {
		return { published, preprint, reason: "explicit_published_doi" };
	}
	if (pubLinks.preprintOfDoi && preDoi && pubLinks.preprintOfDoi === preDoi) {
		return { published, preprint, reason: "explicit_preprint_doi" };
	}

	// Ön baskı açıkça BAŞKA bir yayın DOI'sine işaret ediyorsa başlıkla yanlış eşleştirme yapma.
	if (preLinks.publishedVersionDoi && pubDoi && preLinks.publishedVersionDoi !== pubDoi) {
		return null;
	}

	const sim = titleSimilarity(preprint.title, published.title);
	if (!sim.strong) return null;

	const preAuthors = extractAuthorProfiles(preprint);
	const pubAuthors = extractAuthorProfiles(published);
	if (preAuthors.length === 0 || pubAuthors.length === 0) return null;
	if (!authorsMatch(preAuthors[0], pubAuthors[0], { allowSurnameOnly: true })) return null;

	return {
		published,
		preprint,
		reason: sim.exact ? "title_exact_and_first_author" : "title_jaccard_and_first_author",
	};
}

function buildPreprintVersionEntry(preprint) {
	const src = asObj(preprint);
	const doi = normalizeDoi(src.doi ?? src.DOI ?? src.doiUrl);
	const server = detectPreprintServer(src);
	const url = cleanStr(src.url) ?? (doi ? `https://doi.org/${doi}` : undefined);
	const date =
		cleanStr(src.publicationDate) ??
		cleanStr(src.date) ??
		(typeof src.year === "number" ? String(src.year) : cleanStr(src.year));
	return {
		...(doi ? { doi } : {}),
		...(server ? { server } : {}),
		...(url ? { url } : {}),
		...(date ? { date } : {}),
	};
}

function defaultMergePreprintIntoPublished(published, preprint) {
	const preDoi = normalizeDoi(preprint.doi ?? preprint.DOI ?? preprint.doiUrl);
	if (preDoi && !published.preprintOfDoi) {
		published.preprintOfDoi = preDoi;
	}

	const existingVersions = Array.isArray(published.preprintVersions) ? [...published.preprintVersions] : [];
	const incomingVersions = [
		...(Array.isArray(preprint.preprintVersions) ? preprint.preprintVersions : []),
		buildPreprintVersionEntry(preprint),
	];
	for (const ver of incomingVersions) {
		if (!ver || (!ver.doi && !ver.url && !ver.server)) continue;
		const dup = existingVersions.some(
			(ev) => (ver.doi && ev.doi === ver.doi) || (!ver.doi && ver.url && ev.url === ver.url),
		);
		if (!dup) existingVersions.push(ver);
	}
	if (existingVersions.length > 0) {
		published.preprintVersions = existingVersions;
	}

	// Kaynakları birleştir
	if (Array.isArray(published.sources)) {
		const incomingSources = Array.isArray(preprint.sources)
			? preprint.sources
			: preprint.source
				? [String(preprint.source)]
				: [];
		for (const s of incomingSources) {
			if (s && !published.sources.includes(s)) published.sources.push(s);
		}
	}
	if (Array.isArray(published.effectiveIndexes) && Array.isArray(preprint.effectiveIndexes)) {
		for (const idx of preprint.effectiveIndexes) {
			if (idx && !published.effectiveIndexes.includes(idx)) published.effectiveIndexes.push(idx);
		}
	}

	// Eksik PDF, arXiv kimliği, özet ve ORCID bilgilerini hakemli yayının dergi/yıl/DOI'sini ezmeden aktar.
	if (!published.openAccessPdf && (preprint.openAccessPdf || preprint.pdfUrl)) {
		published.openAccessPdf = preprint.openAccessPdf ?? preprint.pdfUrl;
	}
	if (!published.pdfUrl && (preprint.pdfUrl || preprint.openAccessPdf)) {
		if ("pdfUrl" in published || "pdfUrl" in preprint) {
			published.pdfUrl = preprint.pdfUrl ?? preprint.openAccessPdf;
		}
	}
	if (!published.arxivId && preprint.arxivId) {
		published.arxivId = preprint.arxivId;
	}
	if (!published.abstract && preprint.abstract) {
		published.abstract = preprint.abstract;
	}
	const pubProfiles = extractAuthorProfiles(published);
	const preProfiles = extractAuthorProfiles(preprint);
	if (preProfiles.length > 0) {
		if (pubProfiles.length === 0) {
			published.authors = preProfiles.map((p) => p.canonicalName);
			published.authorProfiles = preProfiles;
		} else {
			// Hakemli yayının yazar sırasını koruyarak ön baskıdaki ORCID/tam ad bilgilerini ekle.
			const enriched = pubProfiles.map((pubAuth) => {
				const match = preProfiles.find((preAuth) => authorsMatch(pubAuth, preAuth));
				if (!match) return pubAuth;
				return unifyAuthors([pubAuth, match]).authorProfiles[0] ?? pubAuth;
			});
			published.authors = enriched.map((p) => p.canonicalName);
			published.authorProfiles = enriched;
		}
	}
	published.isPreprint = false;
}

/**
 * Eşleşen ön baskı + hakemli yayın çiftlerini birleştirir; hakemli yayın birincil kayıt
 * olarak kalır, ön baskı sürümleri `preprintOfDoi` ve `preprintVersions` içinde korunur.
 */
export function collapsePreprintPairs(records, mergeIntoPublishedFn, options = {}) {
	if (!Array.isArray(records) || records.length === 0) {
		return { records: [], collapsedCount: 0, pairs: [] };
	}
	const explicitOnly = Boolean(options.explicitOnly);
	const items = records.map((rec) => (rec && typeof rec === "object" ? { ...rec } : rec));
	const collapsedIndices = new Set();
	const pairs = [];

	// Aşama 1: Önce açık DOI bağlantılı çiftleri eşleştir (explicit_published_doi / explicit_preprint_doi).
	const runPass = (requireExplicit) => {
		for (let i = 0; i < items.length; i += 1) {
			if (collapsedIndices.has(i)) continue;
			const linksI = extractPreprintLinks(items[i]);
			if (!linksI.isPreprint) continue;

			for (let j = 0; j < items.length; j += 1) {
				if (i === j || collapsedIndices.has(j)) continue;
				const match = isPreprintPublishedPair(items[i], items[j]);
				if (!match || match.preprint !== items[i]) continue;
				const isExplicit = match.reason === "explicit_published_doi" || match.reason === "explicit_preprint_doi";
				if (requireExplicit && !isExplicit) continue;

				defaultMergePreprintIntoPublished(match.published, match.preprint);
				if (typeof mergeIntoPublishedFn === "function") {
					mergeIntoPublishedFn(match.published, match.preprint, match);
				}
				collapsedIndices.add(i);
				pairs.push({
					...(normalizeDoi(match.published.doi ?? match.published.DOI) ? { publishedDoi: normalizeDoi(match.published.doi ?? match.published.DOI) } : {}),
					...(normalizeDoi(match.preprint.doi ?? match.preprint.DOI) ? { preprintDoi: normalizeDoi(match.preprint.doi ?? match.preprint.DOI) } : {}),
					reason: match.reason,
				});
				break;
			}
		}
	};

	runPass(true);
	if (!explicitOnly) {
		runPass(false);
	}

	const remaining = items.filter((_, idx) => !collapsedIndices.has(idx));
	return {
		records: remaining,
		collapsedCount: collapsedIndices.size,
		pairs,
	};
}
