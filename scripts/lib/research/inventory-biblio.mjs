// Envanter kayıtları için künye çıkarma, açık erişim üstverisi ve kayıt
// birleştirme yardımcıları (`inventory.mjs` ile `batch-scrape` arasında ortak).
export const INTEGRITY_RANK = {
	unknown: 0,
	clean: 1,
	reinstated: 2,
	corrected: 3,
	expression_of_concern: 4,
	retracted: 5,
};

export const PREPRINT_DOI_PREFIXES = [
	"10.1101/",
	"10.48550/",
	"10.21203/",
	"10.31219/",
	"10.20944/",
];

export const STUDY_DESIGN_RANK = {
	article: 0,
	preprint: 1,
	thesis: 2,
	review: 3,
	observational: 4,
	clinical_trial: 5,
	rct: 6,
	systematic_review: 7,
	meta_analysis: 8,
};

const OA_SPECIFIC_STATUSES = new Set(["gold", "green", "hybrid", "bronze", "diamond"]);

export function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const normalized = value.replace(/\s+/gu, " ").trim();
	return normalized.length > 0 ? normalized : undefined;
}

export function asObj(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function isPreprintDoi(doi) {
	if (!doi) return false;
	return PREPRINT_DOI_PREFIXES.some((prefix) => doi.startsWith(prefix));
}

export function extractOaMetadata(row) {
	const oaObj = asObj(row?.openAccess ?? row?.open_access);
	const statusRaw = cleanStr(row?.oaStatus) ?? cleanStr(oaObj.status) ?? cleanStr(oaObj.oa_status);
	const oaStatus = statusRaw
		? statusRaw.toLowerCase()
		: (oaObj.isOpenAccess === true || oaObj.is_oa === true || row?.isOpenAccess === true ? "open" : null);
	const oaLandingUrl = cleanStr(row?.oaLandingUrl) ?? cleanStr(oaObj.url) ?? cleanStr(oaObj.oa_url) ?? null;
	return { oaStatus, oaLandingUrl };
}

/** Ham adaptör kaydından cilt, sayı ve sayfa künye alanlarını çıkarır. */
export function extractBiblioFields(row) {
	const src = asObj(row);
	const biblio = asObj(src.biblio);
	const cit = asObj(src.citation);
	const issueObj = asObj(src.issue);
	const rawVol = typeof src.volume === "number" ? String(src.volume) : src.volume;
	const rawIssue = typeof src.issue === "number" || typeof src.issue === "string" ? String(src.issue) : undefined;
	const firstPage = cleanStr(biblio.first_page);
	const lastPage = cleanStr(biblio.last_page);
	return {
		volume: cleanStr(rawVol) ?? cleanStr(issueObj.volume) ?? cleanStr(biblio.volume) ?? cleanStr(cit.volume) ?? null,
		issue: cleanStr(rawIssue) ?? cleanStr(issueObj.number) ?? cleanStr(biblio.issue) ?? cleanStr(cit.issue) ?? null,
		pages:
			cleanStr(src.pages) ??
			cleanStr(src.page) ??
			cleanStr(cit.pages) ??
			(firstPage ? (lastPage ? `${firstPage}-${lastPage}` : firstPage) : null) ??
			null,
	};
}

export function preferOaStatus(current, incoming) {
	if (!incoming) return current ?? null;
	if (!current) return incoming;
	if (OA_SPECIFIC_STATUSES.has(incoming) && !OA_SPECIFIC_STATUSES.has(current)) return incoming;
	return current === "closed" && incoming !== "closed" ? incoming : current;
}

export function isGenericVenue(value) {
	if (!value) return true;
	const norm = value.trim().toLowerCase();
	return (
		norm === "pmc" ||
		norm === "pubmed" ||
		norm === "europe pmc" ||
		norm === "europepmc" ||
		norm === "web_search" ||
		norm === "doi" ||
		norm === "crossref" ||
		norm === "openalex"
	);
}

/** Farklı iki DOI taşıyan kayıtların (örn. ön baskı ↔ hakemli sürüm) birleşmesini engeller. */
export function canMergeRecords(existing, incoming) {
	if (existing?.doi && incoming?.doi && existing.doi !== incoming.doi) {
		return false;
	}
	return true;
}

export function linkPreprintRelation(left, right) {
	if (!left?.doi || !right?.doi || left.doi === right.doi) return;
	if (isPreprintDoi(left.doi) && !isPreprintDoi(right.doi)) {
		left.publishedVersionDoi ??= right.doi;
		right.preprintOfDoi ??= left.doi;
	} else if (isPreprintDoi(right.doi) && !isPreprintDoi(left.doi)) {
		right.publishedVersionDoi ??= left.doi;
		left.preprintOfDoi ??= right.doi;
	}
}

export function mergeRecordInto(target, incoming) {
	for (const source of incoming.sources) if (!target.sources.includes(source)) target.sources.push(source);
	for (const indexName of incoming.effectiveIndexes) {
		if (!target.effectiveIndexes.includes(indexName)) target.effectiveIndexes.push(indexName);
	}
	if (!target.doi && incoming.doi) {
		target.doi = incoming.doi;
		target.doiUrl = `https://doi.org/${incoming.doi}`;
		target.doiResolution = incoming.doiResolution !== "unresolved" ? incoming.doiResolution : target.doiResolution;
	}
	if (!target.arxivId && incoming.arxivId) target.arxivId = incoming.arxivId;
	if (!target.pmid && incoming.pmid) target.pmid = incoming.pmid;
	if (!target.pmcid && incoming.pmcid) target.pmcid = incoming.pmcid;
	if (
		(target.title === "(Başlıksız kayıt)" || incoming.title.length > target.title.length) &&
		incoming.title !== "(Başlıksız kayıt)"
	) {
		// Türkçe ya da daha tam başlık varsa boş/kesik olanı tamamla.
		target.title = incoming.title;
	}
	if (target.authors.length === 0 && incoming.authors.length > 0) target.authors = incoming.authors;
	if (target.year === null && incoming.year !== null) target.year = incoming.year;
	if ((!target.venue || isGenericVenue(target.venue)) && incoming.venue && !isGenericVenue(incoming.venue)) {
		target.venue = incoming.venue;
	}
	if ((!target.abstract || (incoming.abstract && incoming.abstract.length > target.abstract.length)) && incoming.abstract) {
		target.abstract = incoming.abstract;
	}
	if (!target.openAccessPdf && incoming.openAccessPdf) target.openAccessPdf = incoming.openAccessPdf;
	if (!target.scidbPdf && incoming.scidbPdf) target.scidbPdf = incoming.scidbPdf;
	if (!target.scidbUrl && incoming.scidbUrl) target.scidbUrl = incoming.scidbUrl;
	if (target.scidbStatus === "n/a" && incoming.scidbStatus !== "n/a") target.scidbStatus = incoming.scidbStatus;
	if (target.arxivDoiStatus === "n/a" && incoming.arxivDoiStatus !== "n/a") target.arxivDoiStatus = incoming.arxivDoiStatus;
	if (target.unpaywallStatus === "n/a" && incoming.unpaywallStatus !== "n/a") {
		target.unpaywallStatus = incoming.unpaywallStatus;
	}
	if (incoming.citationCount !== null && (target.citationCount === null || incoming.citationCount > target.citationCount)) {
		target.citationCount = incoming.citationCount;
	}
	if ((INTEGRITY_RANK[incoming.integrity] ?? 0) > (INTEGRITY_RANK[target.integrity] ?? 0)) {
		target.integrity = incoming.integrity;
	}
	for (const notice of incoming.integrityNotices ?? []) {
		if (!target.integrityNotices.some((item) => item.type === notice.type && item.noticeDoi === notice.noticeDoi)) {
			target.integrityNotices.push(notice);
		}
	}
	if (!target.url && incoming.url) target.url = incoming.url;
	if (!target.preprintOfDoi && incoming.preprintOfDoi) target.preprintOfDoi = incoming.preprintOfDoi;
	if (!target.publishedVersionDoi && incoming.publishedVersionDoi) target.publishedVersionDoi = incoming.publishedVersionDoi;
	const pubSeen = new Set((target.publicationTypes ??= []).map((item) => item.toLowerCase()));
	for (const item of incoming.publicationTypes ?? []) {
		if (!pubSeen.has(item.toLowerCase())) {
			pubSeen.add(item.toLowerCase());
			target.publicationTypes.push(item);
		}
	}
	if (
		incoming.studyDesign &&
		(!target.studyDesign || (STUDY_DESIGN_RANK[incoming.studyDesign] ?? -1) > (STUDY_DESIGN_RANK[target.studyDesign] ?? -1))
	) {
		target.studyDesign = incoming.studyDesign;
	}
	target.isPreprint = Boolean(target.isPreprint || incoming.isPreprint);
	target.oaStatus = preferOaStatus(target.oaStatus ?? null, incoming.oaStatus ?? null);
	target.oaLandingUrl ||= incoming.oaLandingUrl ?? null;
	if (
		incoming.referencedWorksCount != null &&
		(target.referencedWorksCount == null || incoming.referencedWorksCount > target.referencedWorksCount)
	) {
		target.referencedWorksCount = incoming.referencedWorksCount;
	}
	target.citationAttempted = Boolean(target.citationAttempted || incoming.citationAttempted);
	target.abstractEnriched = Boolean(target.abstractEnriched || incoming.abstractEnriched);
	target.volume ||= incoming.volume ?? null;
	target.issue ||= incoming.issue ?? null;
	target.pages ||= incoming.pages ?? null;
}

export function cloneRecord(record) {
	return {
		...record,
		authors: [...record.authors],
		integrityNotices: [...(record.integrityNotices ?? [])],
		sources: [...record.sources],
		effectiveIndexes: [...record.effectiveIndexes],
		publicationTypes: [...(record.publicationTypes ?? [])],
		studyDesign: record.studyDesign ?? null,
		isPreprint: Boolean(record.isPreprint),
		oaStatus: record.oaStatus ?? null,
		oaLandingUrl: record.oaLandingUrl ?? null,
		referencedWorksCount: record.referencedWorksCount ?? null,
		citationAttempted: Boolean(record.citationAttempted),
		abstractEnriched: Boolean(record.abstractEnriched),
		volume: record.volume ?? null,
		issue: record.issue ?? null,
		pages: record.pages ?? null,
	};
}
