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

const IDENTITY_TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da",
]);
const EXTRA_TITLE_STOPWORDS = new Set(["by", "at", "as"]);
const PREPRINT_ONLY_SOURCES = new Set([
	"biorxiv", "medrxiv", "chemrxiv", "eartharxiv", "osf", "psyarxiv", "socarxiv", "arxiv",
]);
const TYPE_FIELDS = ["type", "type_crossref", "pubType", "publicationType", "publicationTypes", "articleTypes", "studyDesign"];
const PREPRINT_TYPE_RE = /\b(?:preprint|posted[- ]?content)\b/iu;
const URL_SERVER_RULES = [
	[/biorxiv\.org/iu, "bioRxiv"],
	[/medrxiv\.org/iu, "medRxiv"],
	[/chemrxiv\.org/iu, "ChemRxiv"],
	[/eartharxiv\.org/iu, "EarthArXiv"],
	[/psyarxiv/iu, "PsyArXiv"],
	[/socarxiv/iu, "SocArXiv"],
	[/osf\.io\/preprints/iu, "OSF Preprints"],
	[/researchsquare\.com/iu, "Research Square"],
	[/preprints\.org/iu, "Preprints.org"],
];
const ARXIV_URL_RE = /arxiv\.org/iu;
const NON_ALNUM_SPACE_RE = /[^\p{L}\p{N}\s]/gu;
const WS_MULTI_RE = /\s+/gu;
const WS_SPLIT_RE = /\s+/u;
const JACCARD_THRESHOLD = 0.85;

function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	return /[^\S ]| {2}/u.test(trimmed) ? trimmed.replace(WS_MULTI_RE, " ") : trimmed;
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
	for (let f = 0; f < TYPE_FIELDS.length; f += 1) {
		const raw = row[TYPE_FIELDS[f]];
		if (raw == null) continue;
		if (Array.isArray(raw)) {
			for (let i = 0; i < raw.length; i += 1) {
				const str = cleanStr(raw[i]);
				if (str) out.push(str);
			}
		} else {
			const str = cleanStr(raw);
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
	if (url) {
		for (let i = 0; i < URL_SERVER_RULES.length; i += 1) {
			if (URL_SERVER_RULES[i][0].test(url)) return URL_SERVER_RULES[i][1];
		}
	}
	if (normalizeArxivId(src.arxivId ?? src.arxiv_id) || (url && ARXIV_URL_RE.test(url))) return "arXiv";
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
	const hasPreprintType = typeStrings.some((t) => PREPRINT_TYPE_RE.test(t));
	const sources = Array.isArray(src.sources) ? src.sources.map((s) => String(s).toLowerCase()) : src.source ? [String(src.source).toLowerCase()] : [];
	const hasPreprintOnlySource = sources.length > 0 && sources.every((s) => PREPRINT_ONLY_SOURCES.has(s));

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

function parseTitleFeatures(value) {
	if (typeof value !== "string") return { normTitle: undefined, tokenSet: new Set() };
	const raw = value.trim();
	if (!raw) return { normTitle: undefined, tokenSet: new Set() };
	const folded = foldTurkish(raw).replace(NON_ALNUM_SPACE_RE, " ").split(WS_SPLIT_RE);
	const normWords = [];
	const tokenSet = new Set();
	for (let i = 0; i < folded.length; i += 1) {
		const word = folded[i];
		if (!word || IDENTITY_TITLE_STOPWORDS.has(word)) continue;
		if (normWords.length < 12) normWords.push(word);
		if (!EXTRA_TITLE_STOPWORDS.has(word)) tokenSet.add(word);
	}
	return {
		normTitle: normWords.length > 0 ? normWords.join(" ") : undefined,
		tokenSet,
	};
}

function titleSimilarityFromFeatures(featA, featB) {
	const { normTitle: normA, tokenSet: setA } = featA;
	const { normTitle: normB, tokenSet: setB } = featB;
	if (!normA || !normB) return { exact: false, jaccard: 0, strong: false };
	if (normA === normB) {
		const strong = setA.size >= 2 || normA.length >= 12;
		return { exact: strong, jaccard: strong ? 1 : 0, strong };
	}
	const sizeA = setA.size;
	const sizeB = setB.size;
	const minTokens = Math.min(sizeA, sizeB);
	if (minTokens < 3) return { exact: false, jaccard: 0, strong: false };
	const maxTokens = Math.max(sizeA, sizeB);
	if (minTokens / maxTokens < JACCARD_THRESHOLD) return { exact: false, jaccard: 0, strong: false };
	const [smaller, larger] = sizeA <= sizeB ? [setA, setB] : [setB, setA];
	let intersection = 0;
	for (const token of smaller) {
		if (larger.has(token)) intersection += 1;
	}
	const union = sizeA + sizeB - intersection;
	const jaccard = union > 0 ? intersection / union : 0;
	return { exact: false, jaccard, strong: jaccard >= JACCARD_THRESHOLD };
}

function titleSimilarity(titleA, titleB) {
	const normA = normalizeTitle(titleA);
	const normB = normalizeTitle(titleB);
	if (!normA || !normB) return { exact: false, jaccard: 0, strong: false };
	return titleSimilarityFromFeatures(parseTitleFeatures(titleA), parseTitleFeatures(titleB));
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

function pushMapIndex(map, key, idx) {
	if (!key) return;
	let list = map.get(key);
	if (!list) {
		list = [];
		map.set(key, list);
	}
	if (!list.includes(idx)) list.push(idx);
}

function jaccardPrefixLen(size) {
	const minOverlap = Math.ceil(JACCARD_THRESHOLD * size - 1e-9);
	return Math.min(size, size - minOverlap + 1);
}

function sortedTokensByFreq(tokenSet, tokenFreq) {
	const arr = [...tokenSet];
	arr.sort((a, b) => {
		const diff = (tokenFreq.get(a) ?? 0) - (tokenFreq.get(b) ?? 0);
		return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
	});
	return arr;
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

	const metas = items.map((rec) => {
		const isObj = Boolean(rec && typeof rec === "object");
		return {
			links: extractPreprintLinks(rec),
			doi: isObj ? normalizeDoi(rec.doi ?? rec.DOI ?? rec.doiUrl) : undefined,
			rawTitle: isObj ? rec.title : undefined,
			titleFeat: null,
			firstAuthor: undefined, // undefined = lazy, null = none
		};
	});

	const ensureTitleFeat = (idx) => {
		const m = metas[idx];
		if (m.titleFeat === null) {
			const rec = items[idx];
			m.rawTitle = rec && typeof rec === "object" ? rec.title : undefined;
			m.titleFeat = parseTitleFeatures(m.rawTitle);
		}
		return m.titleFeat;
	};

	const getFirstAuthor = (idx) => {
		const m = metas[idx];
		if (m.firstAuthor === undefined) {
			const profs = extractAuthorProfiles(items[idx]);
			m.firstAuthor = profs.length > 0 ? profs[0] : null;
		}
		return m.firstAuthor;
	};

	const pubByDoi = new Map();
	const pubByPreprintOfDoi = new Map();
	for (let j = 0; j < items.length; j += 1) {
		const m = metas[j];
		if (m.links.isPreprint) continue;
		pushMapIndex(pubByDoi, m.doi, j);
		pushMapIndex(pubByPreprintOfDoi, m.links.preprintOfDoi, j);
	}

	const applyMerge = (i, j, reason, titleIndexes) => {
		const published = items[j];
		const preprint = items[i];
		const match = { published, preprint, reason };
		defaultMergePreprintIntoPublished(published, preprint);
		if (typeof mergeIntoPublishedFn === "function") {
			mergeIntoPublishedFn(published, preprint, match);
		}
		collapsedIndices.add(i);
		const pubDoiOut = normalizeDoi(published.doi ?? published.DOI);
		const preDoiOut = normalizeDoi(preprint.doi ?? preprint.DOI);
		pairs.push({
			...(pubDoiOut ? { publishedDoi: pubDoiOut } : {}),
			...(preDoiOut ? { preprintDoi: preDoiOut } : {}),
			reason,
		});
		// Yayın kaydı güncellenmiş olabileceğinden dizinleri ve önbelleği tazele.
		const mJ = metas[j];
		mJ.links = extractPreprintLinks(published);
		mJ.doi = normalizeDoi(published.doi ?? published.DOI ?? published.doiUrl);
		mJ.firstAuthor = undefined;
		if (!mJ.links.isPreprint) {
			pushMapIndex(pubByDoi, mJ.doi, j);
			pushMapIndex(pubByPreprintOfDoi, mJ.links.preprintOfDoi, j);
			if (titleIndexes && published.title !== mJ.rawTitle) {
				mJ.titleFeat = null;
				const feat = ensureTitleFeat(j);
				pushMapIndex(titleIndexes.byNormTitle, feat.normTitle, j);
				if (feat.tokenSet.size >= 3) {
					for (const tok of feat.tokenSet) {
						pushMapIndex(titleIndexes.byPrefixToken, tok, j);
					}
				}
			}
		}
	};

	const findBestExplicitPublished = (i) => {
		const mI = metas[i];
		let bestJ = -1;
		let bestReason = null;
		const byPub = mI.links.publishedVersionDoi ? pubByDoi.get(mI.links.publishedVersionDoi) : undefined;
		if (byPub) {
			for (let k = 0; k < byPub.length; k += 1) {
				const j = byPub[k];
				if (j === i || collapsedIndices.has(j) || metas[j].links.isPreprint) continue;
				if (metas[j].doi !== mI.links.publishedVersionDoi) continue;
				if (bestJ === -1 || j < bestJ) {
					bestJ = j;
					bestReason = "explicit_published_doi";
				}
			}
		}
		const byPre = mI.doi ? pubByPreprintOfDoi.get(mI.doi) : undefined;
		if (byPre) {
			for (let k = 0; k < byPre.length; k += 1) {
				const j = byPre[k];
				if (j === i || collapsedIndices.has(j) || metas[j].links.isPreprint) continue;
				if (metas[j].links.preprintOfDoi !== mI.doi) continue;
				if (bestJ === -1 || j < bestJ) {
					bestJ = j;
					bestReason = "explicit_preprint_doi";
				}
			}
		}
		return bestJ === -1 ? null : { j: bestJ, reason: bestReason };
	};

	// Aşama 1: Açık DOI bağlantılı çiftleri eşleştir (O(1) Map lookup, en küçük j öncelikli).
	for (let i = 0; i < items.length; i += 1) {
		if (collapsedIndices.has(i) || !metas[i].links.isPreprint) continue;
		const hit = findBestExplicitPublished(i);
		if (hit) applyMerge(i, hit.j, hit.reason, null);
	}

	// Aşama 2: Tam başlık + exact prefix-filtered Jaccard >= 0.85 + ilk yazar eşleşmesi.
	if (!explicitOnly) {
		let hasRemainingPreprint = false;
		for (let i = 0; i < items.length; i += 1) {
			if (!collapsedIndices.has(i) && metas[i].links.isPreprint) {
				hasRemainingPreprint = true;
				break;
			}
		}
		if (hasRemainingPreprint) {
			const byNormTitle = new Map();
			const tokenFreq = new Map();
			const pubIndices = [];
			for (let j = 0; j < items.length; j += 1) {
				if (collapsedIndices.has(j) || metas[j].links.isPreprint) continue;
				pubIndices.push(j);
				const feat = ensureTitleFeat(j);
				pushMapIndex(byNormTitle, feat.normTitle, j);
				if (feat.tokenSet.size >= 3) {
					for (const tok of feat.tokenSet) {
						tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
					}
				}
			}
			const byPrefixToken = new Map();
			for (let p = 0; p < pubIndices.length; p += 1) {
				const j = pubIndices[p];
				const set = metas[j].titleFeat.tokenSet;
				if (set.size < 3) continue;
				const sorted = sortedTokensByFreq(set, tokenFreq);
				const pLen = jaccardPrefixLen(sorted.length);
				for (let t = 0; t < pLen; t += 1) {
					pushMapIndex(byPrefixToken, sorted[t], j);
				}
			}
			const titleIndexes = { byNormTitle, byPrefixToken };

			for (let i = 0; i < items.length; i += 1) {
				if (collapsedIndices.has(i) || !metas[i].links.isPreprint) continue;
				const mI = metas[i];
				const explicitHit = findBestExplicitPublished(i);
				const featI = ensureTitleFeat(i);
				const candSet = new Set();
				if (explicitHit) candSet.add(explicitHit.j);
				if (featI.normTitle) {
					const exactList = byNormTitle.get(featI.normTitle);
					if (exactList) {
						for (let k = 0; k < exactList.length; k += 1) candSet.add(exactList[k]);
					}
				}
				if (featI.tokenSet.size >= 3) {
					const sorted = sortedTokensByFreq(featI.tokenSet, tokenFreq);
					const pLen = jaccardPrefixLen(sorted.length);
					for (let t = 0; t < pLen; t += 1) {
						const bucket = byPrefixToken.get(sorted[t]);
						if (!bucket) continue;
						for (let k = 0; k < bucket.length; k += 1) candSet.add(bucket[k]);
					}
				}
				if (candSet.size === 0) continue;
				const candidates = [...candSet].sort((a, b) => a - b);
				for (let k = 0; k < candidates.length; k += 1) {
					const j = candidates[k];
					if (j === i || collapsedIndices.has(j)) continue;
					const mJ = metas[j];
					if (mJ.links.isPreprint) continue;
					if (mI.links.publishedVersionDoi && mJ.doi && mI.links.publishedVersionDoi === mJ.doi) {
						applyMerge(i, j, "explicit_published_doi", titleIndexes);
						break;
					}
					if (mJ.links.preprintOfDoi && mI.doi && mJ.links.preprintOfDoi === mI.doi) {
						applyMerge(i, j, "explicit_preprint_doi", titleIndexes);
						break;
					}
					if (mI.links.publishedVersionDoi && mJ.doi && mI.links.publishedVersionDoi !== mJ.doi) {
						continue;
					}
					const sim = titleSimilarityFromFeatures(featI, ensureTitleFeat(j));
					if (!sim.strong) continue;
					const preFirst = getFirstAuthor(i);
					if (!preFirst) continue;
					const pubFirst = getFirstAuthor(j);
					if (!pubFirst) continue;
					if (!authorsMatch(preFirst, pubFirst, { allowSurnameOnly: true })) continue;
					applyMerge(
						i,
						j,
						sim.exact ? "title_exact_and_first_author" : "title_jaccard_and_first_author",
						titleIndexes,
					);
					break;
				}
			}
		}
	}

	const remaining = items.filter((_, idx) => !collapsedIndices.has(idx));
	return {
		records: remaining,
		collapsedCount: collapsedIndices.size,
		pairs,
	};
}
