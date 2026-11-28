// Kanonik araştırma envanteri, çoklu kimlik tekilleştirme ve deterministik
// kapsam/sorgu günlüğü Markdown tablo üretimi.
import { RESEARCH_CHANNELS } from "./coverage.mjs";
import {
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmid,
	normalizePmcid,
	normalizeTitle,
	publishedVersionKey,
} from "./identity.mjs";
import {
	INTEGRITY_RANK,
	STUDY_DESIGN_RANK,
	asObj,
	canMergeRecords,
	cleanStr,
	cloneRecord,
	extractBiblioFields,
	extractOaMetadata,
	isGenericVenue,
	isPreprintDoi,
	linkPreprintRelation,
	mergeRecordInto,
	preferOaStatus,
} from "./inventory-biblio.mjs";

export {
	canMergeRecords,
	cloneRecord,
	extractBiblioFields,
	extractOaMetadata,
	isGenericVenue,
	isPreprintDoi,
	linkPreprintRelation,
	mergeRecordInto,
	preferOaStatus,
};

export const INVENTORY_SCHEMA_VERSION = 1;

const TITLE_STOPWORDS = new Set([
	"a", "an", "the", "of", "on", "in", "for", "and", "or", "to", "with", "from", "by", "at", "as",
	"bir", "ve", "ile", "icin", "uzerine", "uzerinde", "de", "da",
]);

const CHANNEL_LABELS = {
	semanticscholar: "Semantic Scholar",
	openalex: "OpenAlex (anlamsal)",
	crossref: "Crossref",
	pubmed: "PubMed",
	europepmc: "Europe PMC",
	biorxiv: "bioRxiv",
	medrxiv: "medRxiv",
	doaj: "DOAJ",
	core: "CORE",
	trdizin: "TR Dizin (EN + TR)",
	yoktez: "YÖK Tez (EN + TR)",
	dergipark: "DergiPark (EN + TR)",
	harman: "ULAKBİM Harman (EN + TR)",
	openaire: "OpenAIRE",
	datacite: "DataCite",
	osf: "OSF Preprints",
	zenodo: "Zenodo",
	clinicaltrials: "ClinicalTrials.gov",
	dblp: "DBLP",
	eric: "ERIC",
	bioc: "NCBI PMC BioC",
	iascholar: "Internet Archive Scholar (Fatcat v2)",
	opencitations: "OpenCitations (COCI)",
	arxiv: "arXiv (DOI→kimlik)",
	scidb: "SciDB (DOI)",
	unpaywall: "Unpaywall (DOI)",
	integrity: "integrity (bütünlük)",
	citations: "citations (atıf bağlamı)",
	merge: "merge (tekilleştirme)",
	web_search: "Web araması",
	alpha_search: "alphaXiv",
};

const COVERAGE_DISPLAY_ORDER = [
	"semanticscholar",
	"openalex",
	"crossref",
	"trdizin",
	"yoktez",
	"dergipark",
	"harman",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"doaj",
	"core",
	"openaire",
	"datacite",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
	"web_search",
	"arxiv",
	"scidb",
	"unpaywall",
	"iascholar",
	"bioc",
	"opencitations",
	"integrity",
	"citations",
	"merge",
	"alpha_search",
];

function numOrNull(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim())) return Number(value.trim());
	return null;
}

function parseYear(value) {
	const num = numOrNull(value);
	if (num !== null && Number.isInteger(num) && num >= 1500 && num <= 3000) return num;
	const str = cleanStr(value);
	if (!str) return null;
	const match = str.match(/\b(1[5-9]\d{2}|2\d{3})\b/u);
	return match ? Number.parseInt(match[1], 10) : null;
}

function extractAuthors(row) {
	if (Array.isArray(row.authors)) {
		const mapped = row.authors
			.map((entry) => {
				if (typeof entry === "string") return cleanStr(entry);
				const obj = asObj(entry);
				return cleanStr(obj.name) ?? cleanStr(obj.display_name) ?? cleanStr(obj.inPublicationName);
			})
			.filter(Boolean)
			.slice(0, 12);
		if (mapped.length > 0) return mapped;
	}
	const single =
		(typeof row.authors === "string" ? cleanStr(row.authors) : undefined) ??
		cleanStr(row.authorString) ??
		cleanStr(row.author) ??
		cleanStr(row.firstAuthor) ??
		cleanStr(row.first_author);
	if (single) {
		return single
			.split(/[,;]/u)
			.map((part) => cleanStr(part))
			.filter(Boolean)
			.slice(0, 12);
	}
	const sponsor = cleanStr(asObj(row.leadSponsor).name) ?? cleanStr(asObj(row.organization).fullName);
	return sponsor ? [sponsor] : [];
}

function extractVenue(row) {
	const journalObj = asObj(row.journal);
	const sourceObj = asObj(row.source);
	const repoObj = asObj(row.repository);
	return (
		cleanStr(row.venue) ??
		cleanStr(row.journalTitle) ??
		(typeof row.journal === "string"
			? cleanStr(row.journal)
			: (cleanStr(journalObj.name) ?? cleanStr(journalObj.title))) ??
		cleanStr(row.container) ??
		cleanStr(sourceObj.displayName) ??
		cleanStr(row.publisher) ??
		cleanStr(row.institution) ??
		(typeof row.repository === "string" ? cleanStr(row.repository) : cleanStr(repoObj.name)) ??
		cleanStr(asObj(row.organization).fullName) ??
		(cleanStr(row.nctId) ? "ClinicalTrials.gov" : null)
	);
}

function extractOpenAccessPdf(row) {
	const openAccess = asObj(row.openAccess ?? row.open_access);
	const pdfFromArray = Array.isArray(row.pdfUrls)
		? row.pdfUrls.map((item) => cleanStr(item)).find(Boolean)
		: undefined;
	const oaUrl = cleanStr(openAccess.url) ?? cleanStr(openAccess.oa_url);
	return (
		cleanStr(row.openAccessPdf) ??
		cleanStr(row.bestOaPdfUrl) ??
		cleanStr(row.best_oa_pdf_url) ??
		cleanStr(row.pdfUrl) ??
		cleanStr(row.pdf_url) ??
		cleanStr(row.pdfViewerUrl) ??
		pdfFromArray ??
		(oaUrl && /\.pdf(?:$|[?#])/iu.test(oaUrl) ? oaUrl : undefined) ??
		null
	);
}

function extractPublicationTypes(row) {
	const out = [], seen = new Set();
	for (const field of ["publicationTypes", "articleTypes", "publicationType", "pubType", "pubtype", "type", "articleType", "studyType"]) {
		const items = Array.isArray(row[field]) ? row[field] : [row[field]];
		for (const entry of items) {
			const text = cleanStr(entry), key = text?.toLowerCase();
			if (text && !seen.has(key)) { seen.add(key); out.push(text); }
		}
	}
	return out;
}

function detectPreprint(row, doi, source, publicationTypes) {
	if (row.isPreprint === true || isPreprintDoi(doi) || Boolean(publishedVersionKey(row) ?? normalizeDoi(row.publishedVersionDoi))) return true;
	if (source === "biorxiv" || source === "medrxiv" || source === "osf") return true;
	if (source === "arxiv" && (!doi || isPreprintDoi(doi))) return true;
	return publicationTypes.some((item) => /\b(?:preprint|posted[- ]?content)\b/iu.test(item));
}

function normalizeStudyDesign(value) {
	const text = cleanStr(value)?.toLowerCase();
	if (!text) return null;
	if (text in STUDY_DESIGN_RANK) return text;
	if (/\bmeta[- _]?analys(?:is|es|iz)\b/iu.test(text)) return "meta_analysis";
	if (/\bsystematic[- _]?review|sistematik\s+derleme/iu.test(text)) return "systematic_review";
	if (/\brandomi[sz]ed\s+controlled\s+trial|\brct\b|randomize\s+kontrollü/iu.test(text)) return "rct";
	if (/\bclinical[- _]?trial(?:\s*,\s*phase\s*[iv0-9]+)?|\binterventional\b/iu.test(text)) return "clinical_trial";
	if (/\bobservational|\bcohort\b|\bcase[- _]?control\b|\bcross[- _]?sectional\b|gözlemsel/iu.test(text)) return "observational";
	if (/\breview\b|\bderleme\b/iu.test(text)) return "review";
	if (/\bthesis\b|\bdissertation\b|yüksek\s+lisans|doktora|\btez\b/iu.test(text)) return "thesis";
	if (/\b(?:preprint|posted[- ]?content)\b/iu.test(text)) return "preprint";
	if (/\b(?:article|journal[- ]?article|makale)\b/iu.test(text)) return "article";
	return null;
}

function deriveStudyDesign(row, publicationTypes, source, isPreprint, title) {
	const explicit = normalizeStudyDesign(row.studyDesign);
	if (explicit) return explicit;
	let best = null;
	for (const rawType of publicationTypes) {
		const cand = normalizeStudyDesign(rawType);
		if (cand && (!best || STUDY_DESIGN_RANK[cand] > STUDY_DESIGN_RANK[best])) best = cand;
	}
	if (source === "clinicaltrials" && (!best || STUDY_DESIGN_RANK.clinical_trial > STUDY_DESIGN_RANK[best])) best = "clinical_trial";
	if (source === "yoktez" && (!best || STUDY_DESIGN_RANK.thesis > STUDY_DESIGN_RANK[best])) best = "thesis";
	if (!best || best === "article" || best === "preprint") {
		const fromTitle =
			(/\bmeta[- ]?analys(?:is|es)\b|\bmeta[- ]?analiz\b/iu.test(title) && "meta_analysis") ||
			(/\bsystematic\s+review\b|\bsistematik\s+derleme\b/iu.test(title) && "systematic_review") ||
			(/\brandomi[sz]ed\s+controlled\s+trial\b|\brandomize\s+kontrollü/iu.test(title) && "rct") ||
			(/\b(?:cohort|case[- ]?control|cross[- ]?sectional|observational)\s+study\b/iu.test(title) && "observational") ||
			(/\bclinical\s+trial\b/iu.test(title) && "clinical_trial") || null;
		if (fromTitle) return fromTitle;
	}
	return best ?? (isPreprint ? "preprint" : null);
}

function extractUrl(row, doi, pmid, arxivId) {
	const nctId = cleanStr(row.nctId);
	const repoUrl = Array.isArray(row.repositoryUrls)
		? row.repositoryUrls.map((item) => cleanStr(item)).find(Boolean)
		: undefined;
	return (
		cleanStr(row.url) ??
		cleanStr(row.abs_url) ??
		cleanStr(row.recordUrl) ??
		repoUrl ??
		(doi ? `https://doi.org/${doi}` : null) ??
		(arxivId ? `https://arxiv.org/abs/${arxivId}` : null) ??
		(pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : null) ??
		(nctId ? `https://clinicaltrials.gov/study/${encodeURIComponent(nctId)}` : null)
	);
}

function titleTokens(value) {
	const raw = cleanStr(value);
	if (!raw) return [];
	return foldTurkish(raw)
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/u)
		.filter((token) => token.length > 0 && !TITLE_STOPWORDS.has(token));
}

function authorTokens(name) {
	const raw = cleanStr(name);
	if (!raw) return [];
	return foldTurkish(raw.replace(/\([^)]*\)/gu, " "))
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.split(/\s+/u)
		.filter((token) => token.length >= 2);
}

function authorsOverlap(leftAuthors, rightAuthors) {
	const a = leftAuthors?.[0];
	const b = rightAuthors?.[0];
	if (!a || !b) return true;
	const tokensA = authorTokens(a);
	const tokensB = new Set(authorTokens(b));
	if (tokensA.length === 0 || tokensB.size === 0) return true;
	return tokensA.some((token) => tokensB.has(token));
}

/**
 * Farklı bilimsel veri tabanı adaptörlerinden dönen heterojen satırları tek
 * kanonik ara kayda dönüştürür.
 */
export function extractCanonicalRow(raw, source, effectiveIndex) {
	const row = asObj(raw);
	const doi = normalizeDoi(row.doi) ?? normalizeDoi(row.DOI) ?? normalizeDoi(row.doiUrl) ?? normalizeDoi(row.doi_url) ?? null;
	const arxivId = normalizeArxivId(row.arxivId) ?? normalizeArxivId(row.arxiv_id) ?? normalizeArxivId(row.id_versioned) ?? null;
	const rawUrlForIds = cleanStr(row.url) ?? cleanStr(row.abs_url) ?? cleanStr(row.recordUrl) ?? "";
	const pmidFromUrl = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/iu.exec(rawUrlForIds)?.[1];
	const pmcidFromUrl = /(?:pmc\.ncbi\.nlm\.nih\.gov\/articles|europepmc\.org\/article\/PMC)\/(PMC\d+)/iu.exec(rawUrlForIds)?.[1];
	const pmid = normalizePmid(row.pmid) ?? (pmidFromUrl ? normalizePmid(pmidFromUrl) : null) ?? null;
	const pmcid = normalizePmcid(row.pmcid) ?? (pmcidFromUrl ? normalizePmcid(pmcidFromUrl) : null) ?? null;
	const title = cleanStr(row.title) ?? cleanStr(row.titleTr) ?? cleanStr(row.orderTitle)
		?? cleanStr(row.briefTitle) ?? cleanStr(row.officialTitle) ?? "(Başlıksız kayıt)";
	const authors = extractAuthors(row);
	const year = parseYear(
		row.year ?? row.publicationYear ?? row.pubYear ?? row.publicationDate ?? row.published
			?? row.date ?? row.lastUpdatePostDate ?? row.completionDate ?? row.startDate,
	);
	const venue = extractVenue(row);
	const abstract = cleanStr(row.abstract) ?? cleanStr(row.abstractTr) ?? cleanStr(row.abstractEn)
		?? cleanStr(row.briefSummary) ?? cleanStr(row.description) ?? null;
	const openAccessPdf = extractOpenAccessPdf(row);
	const url = extractUrl(row, doi, pmid, arxivId);
	const citationCount = numOrNull(row.citationCount ?? row.citedByCount);
	const integrity = row.isRetracted === true ? "retracted" : "unknown";
	const sourceList = Array.isArray(row.sources)
		? [...new Set([source, ...row.sources.map((item) => cleanStr(item)).filter(Boolean)])]
		: [source];
	const effectiveList = effectiveIndex ? [effectiveIndex] : [...sourceList];
	const publicationTypes = extractPublicationTypes(row);
	const isPreprint = detectPreprint(row, doi, source, publicationTypes);
	const studyDesign = deriveStudyDesign(row, publicationTypes, source, isPreprint, title);
	const { oaStatus, oaLandingUrl } = extractOaMetadata(row);
	const { volume, issue, pages } = extractBiblioFields(row);
	const referencedWorksCount = numOrNull(
		row.referencedWorksCount ?? row.referenced_works_count ?? (Array.isArray(row.referencedWorks) ? row.referencedWorks.length : null),
	);

	return {
		recordId: "", title, authors, year, venue, abstract, citationCount,
		doi, arxivId, pmid, pmcid, url,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf, scidbPdf: null, scidbStatus: "n/a", arxivDoiStatus: "n/a", unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity, integrityNotices: [],
		sources: sourceList, effectiveIndexes: [...new Set(effectiveList)],
		preprintOfDoi: normalizeDoi(row.preprintOfDoi) ?? normalizeDoi(row.preprintDoi) ?? null,
		publishedVersionDoi: publishedVersionKey(row) ?? normalizeDoi(row.publishedVersionDoi) ?? null,
		publicationTypes, studyDesign, isPreprint, oaStatus, oaLandingUrl,
		referencedWorksCount, citationAttempted: row.citationAttempted === true, abstractEnriched: row.abstractEnriched === true,
		volume, issue, pages,
	};
}

/**
 * Kayıtları çoklu kimlik haritasıyla (DOI, arXiv, PMID, PMCID, başlık+yazar+yıl)
 * birleştirir; farklı iki DOI taşıyan ön baskı ve hakemli sürümü birleştirmez,
 * ilişkilendirir. Deterministik sıralama sonrası R1..Rn atar.
 */
export function dedupeCanonicalRecords(rows) {
	const records = [];
	const byStrongKey = new Map();
	const byTitleYear = new Map();
	const byBareTitle = new Map();
	let duplicates = 0;

	const registerKeys = (record) => {
		if (record.doi) byStrongKey.set(`doi:${record.doi}`, record);
		if (record.arxivId) byStrongKey.set(`arxiv:${record.arxivId}`, record);
		if (record.pmid) byStrongKey.set(`pmid:${record.pmid}`, record);
		if (record.pmcid) byStrongKey.set(`pmcid:${record.pmcid}`, record);
		const normTitle = normalizeTitle(record.title);
		if (normTitle && record.year !== null) {
			const key = `${normTitle}|${record.year}`;
			const bucket = byTitleYear.get(key) ?? [];
			if (!bucket.includes(record)) bucket.push(record);
			byTitleYear.set(key, bucket);
		} else if (normTitle && !record.doi && !record.arxivId && !record.pmid && !record.pmcid) {
			const bucket = byBareTitle.get(normTitle) ?? [];
			if (!bucket.includes(record)) bucket.push(record);
			byBareTitle.set(normTitle, bucket);
		}
	};

	const findMatch = (incoming) => {
		const strongCandidates = [];
		for (const key of [
			incoming.doi ? `doi:${incoming.doi}` : null,
			incoming.arxivId ? `arxiv:${incoming.arxivId}` : null,
			incoming.pmid ? `pmid:${incoming.pmid}` : null,
			incoming.pmcid ? `pmcid:${incoming.pmcid}` : null,
		]) {
			if (!key) continue;
			const found = byStrongKey.get(key);
			if (found && !strongCandidates.includes(found)) strongCandidates.push(found);
		}
		for (const candidate of strongCandidates) {
			if (canMergeRecords(candidate, incoming)) return { target: candidate, related: [] };
			linkPreprintRelation(candidate, incoming);
		}

		const normTitle = normalizeTitle(incoming.title);
		if (normTitle && incoming.year !== null) {
			const candidates = byTitleYear.get(`${normTitle}|${incoming.year}`) ?? [];
			for (const candidate of candidates) {
				if (!authorsOverlap(candidate.authors, incoming.authors)) continue;
				if (canMergeRecords(candidate, incoming)) return { target: candidate, related: strongCandidates };
				linkPreprintRelation(candidate, incoming);
			}
		}
		if (normTitle) {
			const bareCandidates = byBareTitle.get(normTitle) ?? [];
			for (const candidate of bareCandidates) {
				if (candidate.year !== null && incoming.year !== null && candidate.year !== incoming.year) continue;
				if (!authorsOverlap(candidate.authors, incoming.authors)) continue;
				if (canMergeRecords(candidate, incoming)) return { target: candidate, related: strongCandidates };
			}
		}
		return { target: null, related: strongCandidates };
	};

	for (const rawRow of rows) {
		const incoming = cloneRecord(rawRow);
		const { target } = findMatch(incoming);
		if (target) {
			duplicates += 1;
			mergeRecordInto(target, incoming);
			registerKeys(target);
		} else {
			records.push(incoming);
			registerKeys(incoming);
		}
	}

	records.sort((left, right) => {
		const coverageDiff = right.effectiveIndexes.length - left.effectiveIndexes.length;
		if (coverageDiff !== 0) return coverageDiff;
		const citeDiff = (right.citationCount ?? 0) - (left.citationCount ?? 0);
		if (citeDiff !== 0) return citeDiff;
		const yearDiff = (right.year ?? 0) - (left.year ?? 0);
		if (yearDiff !== 0) return yearDiff;
		return left.title.localeCompare(right.title, "tr");
	});

	records.forEach((record, index) => {
		record.recordId = `R${index + 1}`;
	});

	return { records, duplicates };
}

/**
 * Crossref / OpenAlex künye çözümünde ilk sonucu kör kabul etmek yerine başlık,
 * ilk yazar ve yıl uyumunu doğrular.
 */
export function verifyMetadataMatch(candidate, target) {
	const candTokens = titleTokens(candidate?.title);
	const targetTokens = titleTokens(target?.title);
	if (candTokens.length === 0 || targetTokens.length === 0) {
		return { matched: false, score: 0, reason: "Başlık boş; eşleşme doğrulanamadı." };
	}
	const candSet = new Set(candTokens);
	const targetSet = new Set(targetTokens);
	let intersection = 0;
	for (const token of targetSet) {
		if (candSet.has(token)) intersection += 1;
	}
	const union = new Set([...candSet, ...targetSet]).size;
	const jaccard = union > 0 ? intersection / union : 0;
	if (jaccard < 0.8) {
		return {
			matched: false,
			score: Number(jaccard.toFixed(3)),
			reason: `Başlık örtüşmesi yetersiz (${Math.round(jaccard * 100)}%).`,
		};
	}

	const candYear = parseYear(candidate?.year ?? candidate?.publicationYear ?? candidate?.publicationDate);
	const targetYear = parseYear(target?.year);
	if (candYear !== null && targetYear !== null && Math.abs(candYear - targetYear) > 1) {
		return {
			matched: false,
			score: Number(jaccard.toFixed(3)),
			reason: `Yıl uyuşmuyor (hedef ${targetYear}, aday ${candYear}).`,
		};
	}

	const targetFirst = cleanStr(target?.firstAuthor) ?? extractAuthors(asObj(target))[0];
	const candAuthors = extractAuthors(asObj(candidate));
	if (targetFirst && candAuthors.length > 0) {
		const targetAuthorTokens = authorTokens(targetFirst);
		const candFirstTokens = new Set(authorTokens(candAuthors[0]));
		const allCandAuthorTokens = new Set(candAuthors.flatMap((name) => authorTokens(name)));
		const matchedFirst = targetAuthorTokens.some((token) => candFirstTokens.has(token) || allCandAuthorTokens.has(token));
		if (!matchedFirst) {
			return {
				matched: false,
				score: Number(jaccard.toFixed(3)),
				reason: `İlk yazar uyuşmuyor (${targetFirst} ↔ ${candAuthors[0]}).`,
			};
		}
	}

	return {
		matched: true,
		score: Number(jaccard.toFixed(3)),
		reason: candYear !== null && targetYear !== null && candYear !== targetYear
			? `Başlık (${Math.round(jaccard * 100)}%) ve yazar eşleşti; 1 yıl online/print farkı.`
			: `Başlık (${Math.round(jaccard * 100)}%), yazar ve yıl eşleşti.`,
	};
}

function escapeCell(value) {
	return String(value ?? "")
		.replace(/\r?\n/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/\|/gu, "\\|")
		.trim();
}

function formatCoverageStatus(stat) {
	if (!stat) return "n/a · çalıştırılmadı";
	if (stat.status === "ok") return "başarılı";
	if (stat.status === "empty") return stat.detail ? `başarılı · boş (${stat.detail})` : "başarılı · boş";
	if (stat.status === "blocked") return stat.detail ? `blocked · ${stat.detail}` : "blocked";
	if (stat.status === "error") return stat.detail ? `hatalı · ${stat.detail}` : "hatalı";
	return stat.detail ? `n/a · ${stat.detail}` : "n/a";
}

function formatCoverageCount(stat) {
	if (!stat || stat.returned === null || stat.returned === undefined) return "—";
	if (typeof stat.totalCount === "number" && stat.totalCount > stat.returned) {
		return `${stat.returned} (toplam ${stat.totalCount})`;
	}
	return String(stat.returned);
}

/** 18 bilim kanalı + web_search + alpha_search için standart kapsam tablosu. */
export function renderCoverageTableMarkdown(channelStats) {
	const byChannel = new Map((channelStats ?? []).map((entry) => [entry.channel, entry]));
	const ordered = [
		...COVERAGE_DISPLAY_ORDER,
		...[...byChannel.keys()].filter((name) => !COVERAGE_DISPLAY_ORDER.includes(name)),
	];
	const lines = [
		"| Kaynak | Durum | Kayıt |",
		"| --- | --- | --- |",
	];
	for (const channel of ordered) {
		const stat = byChannel.get(channel);
		if (!stat && !RESEARCH_CHANNELS.includes(channel) && channel !== "web_search" && channel !== "alpha_search") continue;
		const label = CHANNEL_LABELS[channel] ?? channel;
		const statusText = formatCoverageStatus(stat);
		const countText = formatCoverageCount(stat);
		lines.push(`| ${escapeCell(label)} | ${escapeCell(statusText)} | ${escapeCell(countText)} |`);
	}
	return lines.join("\n");
}

/** Aşama · kaynak · sorgu/DOI · durum · dönen · kullanılan · gerekçe tablosu. */
export function renderQueryLogMarkdown(queryLog) {
	const lines = [
		"| Aşama | Kaynak | Sorgu / DOI | Durum | Dönen | Kullanılan | Gerekçe |",
		"| --- | --- | --- | --- | --- | --- | --- |",
	];
	if (!Array.isArray(queryLog) || queryLog.length === 0) {
		lines.push("| — | — | — | n/a | 0 | 0 | Kayıtlı sorgu yok |");
		return lines.join("\n");
	}
	for (const entry of queryLog) {
		const sourceLabel = entry.effectiveSource && entry.effectiveSource !== entry.source
			? `${entry.source} → ${entry.effectiveSource}`
			: entry.source;
		const returned = entry.returned === null || entry.returned === undefined ? "—" : String(entry.returned);
		const used = entry.used === null || entry.used === undefined ? "—" : String(entry.used);
		lines.push(
			`| ${escapeCell(entry.stage)} | ${escapeCell(sourceLabel)} | ${escapeCell(entry.query)} | ${escapeCell(entry.status)} | ${escapeCell(returned)} | ${escapeCell(used)} | ${escapeCell(entry.reason)} |`,
		);
	}
	return lines.join("\n");
}

function resolveEnrichedIntegrity(current, incoming) {
	if (!incoming || incoming === "unknown") return current ?? incoming;
	if (!current || current === "unknown") return incoming;
	return (INTEGRITY_RANK[incoming] ?? 0) > (INTEGRITY_RANK[current] ?? 0) ? incoming : current;
}

/** Rapor kaynak listesini envanterdeki yazar/yıl/dergi/künye/DOI/bütünlük bilgisiyle tamamlar. */
export function enrichSourcesFromInventory(sources, inventory) {
	if (!Array.isArray(sources) || !inventory || !Array.isArray(inventory.records) || inventory.records.length === 0) {
		return Array.isArray(sources) ? sources : [];
	}
	const byDoi = new Map();
	const byArxiv = new Map();
	const byPmid = new Map();
	const byPmcid = new Map();
	const byUrl = new Map();
	const byTitle = new Map();
	for (const rec of inventory.records) {
		if (rec.doi) byDoi.set(rec.doi.toLowerCase(), rec);
		if (rec.arxivId) byArxiv.set(rec.arxivId.toLowerCase(), rec);
		if (rec.pmid) byPmid.set(rec.pmid, rec);
		if (rec.pmcid) byPmcid.set(rec.pmcid.toUpperCase(), rec);
		if (rec.url) byUrl.set(rec.url, rec);
		if (rec.doiUrl) byUrl.set(rec.doiUrl, rec);
		const recNormTitle = rec.title ? normalizeTitle(rec.title) : undefined;
		if (recNormTitle) byTitle.set(recNormTitle, rec);
	}
	return sources.map((src) => {
		const doi = normalizeDoi(src.doi);
		const arxiv = normalizeArxivId(src.arxivId);
		const pmid = normalizePmid(src.pmid);
		const pmcid = normalizePmcid(src.pmcid);
		const srcNormTitle = src.title ? normalizeTitle(src.title) : undefined;
		const matched =
			(doi ? byDoi.get(doi.toLowerCase()) : undefined) ??
			(arxiv ? byArxiv.get(arxiv.toLowerCase()) : undefined) ??
			(pmid ? byPmid.get(pmid) : undefined) ??
			(pmcid ? byPmcid.get(pmcid.toUpperCase()) : undefined) ??
			(src.url ? byUrl.get(src.url) : undefined) ??
			(srcNormTitle ? byTitle.get(srcNormTitle) : undefined);
		if (!matched) return src;
		const matchedType =
			cleanStr(matched.type) ??
			(Array.isArray(matched.publicationTypes) && matched.publicationTypes.length > 0
				? cleanStr(matched.publicationTypes[0])
				: undefined) ??
			cleanStr(matched.studyDesign);
		return {
			...src,
			authors: Array.isArray(src.authors) && src.authors.length > 0 ? src.authors : matched.authors,
			year: src.year ?? matched.year,
			venue: src.venue ?? matched.venue,
			doi: src.doi ?? matched.doi,
			arxivId: src.arxivId ?? matched.arxivId,
			pmid: src.pmid ?? matched.pmid,
			url: src.url ?? matched.doiUrl ?? matched.url,
			...(src.pmcid !== undefined || matched.pmcid != null ? { pmcid: src.pmcid ?? matched.pmcid } : {}),
			...(src.volume !== undefined || matched.volume != null ? { volume: src.volume ?? matched.volume } : {}),
			...(src.issue !== undefined || matched.issue != null ? { issue: src.issue ?? matched.issue } : {}),
			...(src.pages !== undefined || matched.pages != null ? { pages: src.pages ?? matched.pages } : {}),
			...(src.type !== undefined || matchedType != null ? { type: src.type ?? matchedType } : {}),
			integrity: resolveEnrichedIntegrity(src.integrity, matched.integrity),
		};
	});
}
