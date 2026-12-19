// Envanter kayıtları için künye çıkarma, açık erişim üstverisi ve kayıt
// birleştirme yardımcıları (`inventory.mjs` ile `batch-scrape` arasında ortak).
import { authorsMatch, extractAuthorProfiles, unifyAuthors } from "./author-identity.mjs";
import { foldTurkish } from "./identity.mjs";
import { PREPRINT_DOI_PREFIXES, isPreprintDoi } from "./preprint-linker.mjs";

export { PREPRINT_DOI_PREFIXES, isPreprintDoi };

// Her iki bütünlük sözlüğünü (envanter/kanıt ve DOI/halüsinasyon) tek sıralamada birleştirir.
export const INTEGRITY_RANK = Object.freeze({
	unknown: 0,
	unchecked: 0,
	pending: 0,
	unverified: 1,
	error: 1,
	clean: 2,
	verified: 2,
	reinstated: 3,
	corrected: 4,
	expression_of_concern: 5,
	concern: 5,
	metadata_mismatch: 6,
	not_found: 7,
	retracted: 8,
});

export const INTEGRITY_LABELS_TR = Object.freeze({
	retracted: "geri çekilmiş",
	not_found: "bulunamadı",
	metadata_mismatch: "üstveri uyuşmazlığı",
	expression_of_concern: "yayın içi uyarı",
	concern: "yayın içi uyarı",
	corrected: "düzeltilmiş",
	reinstated: "yeniden geçerli",
	clean: "doğrulandı",
	verified: "doğrulandı",
	error: "doğrulama hatası",
	unverified: "denetlenmedi",
	unchecked: "denetlenmedi",
	pending: "beklemede",
	unknown: "denetlenmedi",
});

export function normalizeIntegrityStatus(value) {
	if (typeof value !== "string") return undefined;
	const normalized = foldTurkish(value.trim()).replace(/[\s-]+/gu, "_");
	return normalized.length > 0 ? normalized : undefined;
}

export function getIntegrityRank(status) {
	const norm = normalizeIntegrityStatus(status);
	if (!norm) return 0;
	return Object.hasOwn(INTEGRITY_RANK, norm) ? INTEGRITY_RANK[norm] : 1;
}

export function resolveIntegrityStatus(current, incoming) {
	const cur = normalizeIntegrityStatus(current);
	const next = normalizeIntegrityStatus(incoming);
	if (!next) return cur;
	if (!cur) return next;
	if (next === "unknown" && cur !== "unknown") return cur;
	if (cur === "unknown" && next !== "unknown") return next;
	return getIntegrityRank(next) > getIntegrityRank(cur) ? next : cur;
}

export function isRetractedIntegrity(value) {
	return normalizeIntegrityStatus(value) === "retracted";
}

export function formatIntegrityLabelTr(status) {
	const norm = normalizeIntegrityStatus(status);
	return norm && Object.hasOwn(INTEGRITY_LABELS_TR, norm) ? INTEGRITY_LABELS_TR[norm] : "denetlenmedi";
}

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

function decodeBasicEntities(text) {
	if (!text.includes("&")) return text;
	return text
		.replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
			const cp = Number.parseInt(hex, 16);
			return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
		})
		.replace(/&#(\d+);/g, (m, dec) => {
			const cp = Number.parseInt(dec, 10);
			return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
		})
		.replace(/&apos;/gi, "'")
		.replace(/&quot;/gi, "\"")
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

export function cleanStr(value) {
	if (typeof value !== "string") return undefined;
	const normalized = decodeBasicEntities(value).replace(/\s+/gu, " ").trim();
	return normalized.length > 0 ? normalized : undefined;
}

export function asObj(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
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
		norm === "pubmed central" ||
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

function mergeAuthorsInto(target, incoming) {
	const targetProfiles = extractAuthorProfiles(target);
	const incomingProfiles = extractAuthorProfiles(incoming);
	if (targetProfiles.length === 0 && incomingProfiles.length > 0) {
		target.authors = incomingProfiles.map((p) => p.canonicalName);
		target.authorProfiles = incomingProfiles;
		return;
	}
	if (targetProfiles.length > 0 && incomingProfiles.length > 0) {
		const merged = targetProfiles.map((tProf) => {
			const match = incomingProfiles.find((iProf) => authorsMatch(tProf, iProf));
			return match ? (unifyAuthors([tProf, match]).authorProfiles[0] ?? tProf) : tProf;
		});
		target.authors = merged.map((p) => p.canonicalName);
		target.authorProfiles = merged;
	}
}

function mergePreprintVersionsInto(target, incoming) {
	if (!Array.isArray(incoming.preprintVersions) || incoming.preprintVersions.length === 0) return;
	const existing = Array.isArray(target.preprintVersions) ? [...target.preprintVersions] : [];
	for (const ver of incoming.preprintVersions) {
		if (!ver || (!ver.doi && !ver.url && !ver.server)) continue;
		const dup = existing.some(
			(ev) => (ver.doi && ev.doi === ver.doi) || (!ver.doi && ver.url && ev.url === ver.url),
		);
		if (!dup) existing.push({ ...ver });
	}
	if (existing.length > 0) target.preprintVersions = existing;
}

/**
 * Ön baskı kaydındaki yararlı üstveriyi (PDF, özet, ORCID, arXiv, kaynaklar, bütünlük)
 * hakemli yayının dergi/yıl/DOI/cilt/sayı/sayfa bilgilerini ezmeden birleştirir.
 */
export function mergePreprintIntoPublishedRecord(published, preprint) {
	for (const source of preprint.sources ?? []) {
		if (!published.sources.includes(source)) published.sources.push(source);
	}
	for (const indexName of preprint.effectiveIndexes ?? []) {
		if (!published.effectiveIndexes.includes(indexName)) published.effectiveIndexes.push(indexName);
	}
	if (!published.arxivId && preprint.arxivId) published.arxivId = preprint.arxivId;
	if (!published.pmid && preprint.pmid) published.pmid = preprint.pmid;
	if (!published.pmcid && preprint.pmcid) published.pmcid = preprint.pmcid;
	if (!published.abstract && preprint.abstract) published.abstract = preprint.abstract;
	if (!published.openAccessPdf && preprint.openAccessPdf) published.openAccessPdf = preprint.openAccessPdf;
	if (!published.scidbPdf && preprint.scidbPdf) published.scidbPdf = preprint.scidbPdf;
	if (!published.scidbUrl && preprint.scidbUrl) published.scidbUrl = preprint.scidbUrl;
	if (published.citationCount === null && preprint.citationCount !== null) {
		published.citationCount = preprint.citationCount;
	}
	const resolvedIntegrity = resolveIntegrityStatus(published.integrity, preprint.integrity);
	if (resolvedIntegrity) published.integrity = resolvedIntegrity;
	for (const notice of preprint.integrityNotices ?? []) {
		if (!published.integrityNotices.some((item) => item.type === notice.type && item.noticeDoi === notice.noticeDoi)) {
			published.integrityNotices.push(notice);
		}
	}
	mergeAuthorsInto(published, preprint);
	mergePreprintVersionsInto(published, preprint);
	if (preprint.doi && !published.preprintOfDoi) published.preprintOfDoi = preprint.doi;
	published.oaStatus = preferOaStatus(published.oaStatus ?? null, preprint.oaStatus ?? null);
	published.oaLandingUrl ||= preprint.oaLandingUrl ?? null;
	published.isPreprint = false;
	if (published.studyDesign === "preprint") published.studyDesign = "article";
}

function mergeScidbStatusInto(target, incoming) {
	const inc = incoming.scidbStatus;
	if (!inc || inc === "n/a") return;
	const cur = target.scidbStatus;
	const isResolved = inc === "found" || inc === "not_found";
	const curUnresolved = cur === "n/a" || cur === "blocked" || cur === "error";
	if (cur === "n/a" || (curUnresolved && isResolved) || (cur === "not_found" && inc === "found")) {
		target.scidbStatus = inc;
		if (isResolved) {
			if (target.scidbSkipReason != null || incoming.scidbSkipReason === null) target.scidbSkipReason = null;
			if (target.scidbBlockCategory != null || incoming.scidbBlockCategory === null) target.scidbBlockCategory = null;
			if (target.scidbBlockReason != null || incoming.scidbBlockReason === null) target.scidbBlockReason = null;
		} else if (inc === "blocked") {
			if (incoming.scidbSkipReason !== undefined) target.scidbSkipReason = incoming.scidbSkipReason;
			if (incoming.scidbBlockCategory !== undefined) target.scidbBlockCategory = incoming.scidbBlockCategory;
			if (incoming.scidbBlockReason !== undefined) target.scidbBlockReason = incoming.scidbBlockReason;
		} else {
			if (target.scidbSkipReason != null || incoming.scidbSkipReason !== undefined) {
				target.scidbSkipReason = incoming.scidbSkipReason ?? null;
			}
			if (incoming.scidbBlockCategory !== undefined) target.scidbBlockCategory = incoming.scidbBlockCategory;
			if (incoming.scidbBlockReason !== undefined) target.scidbBlockReason = incoming.scidbBlockReason;
		}
		return;
	}
	if (cur === inc && (cur === "blocked" || cur === "error")) {
		if (cur === "blocked" && !target.scidbSkipReason && incoming.scidbSkipReason) {
			target.scidbSkipReason = incoming.scidbSkipReason;
		}
		if (!target.scidbBlockCategory && incoming.scidbBlockCategory) target.scidbBlockCategory = incoming.scidbBlockCategory;
		if (!target.scidbBlockReason && incoming.scidbBlockReason) target.scidbBlockReason = incoming.scidbBlockReason;
	}
}

function mergeArxivStatusInto(target, incoming) {
	const inc = incoming.arxivDoiStatus;
	if (!inc || inc === "n/a") return;
	const cur = target.arxivDoiStatus;
	const isResolved = inc === "found" || inc === "not_found";
	if (cur === "n/a" || (cur === "error" && isResolved) || (cur === "not_found" && inc === "found")) {
		target.arxivDoiStatus = inc;
		if (inc === "error") {
			if (incoming.arxivDoiErrorSource !== undefined) target.arxivDoiErrorSource = incoming.arxivDoiErrorSource;
			if (target.arxivDoiFallbackSource != null) target.arxivDoiFallbackSource = null;
		} else {
			if (cur === "error" || target.arxivDoiErrorSource != null || incoming.arxivDoiErrorSource === null) {
				target.arxivDoiErrorSource = null;
			}
			if (incoming.arxivDoiFallbackSource) target.arxivDoiFallbackSource = incoming.arxivDoiFallbackSource;
			else if (target.arxivDoiFallbackSource != null || incoming.arxivDoiFallbackSource === null) {
				target.arxivDoiFallbackSource = null;
			}
		}
		return;
	}
	if (cur === "error" && inc === "error" && !target.arxivDoiErrorSource && incoming.arxivDoiErrorSource) {
		target.arxivDoiErrorSource = incoming.arxivDoiErrorSource;
	} else if (cur === inc && isResolved) {
		if (target.arxivDoiErrorSource != null) target.arxivDoiErrorSource = null;
		if (!target.arxivDoiFallbackSource && incoming.arxivDoiFallbackSource) {
			target.arxivDoiFallbackSource = incoming.arxivDoiFallbackSource;
		}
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
	mergeAuthorsInto(target, incoming);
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
	mergeScidbStatusInto(target, incoming);
	mergeArxivStatusInto(target, incoming);
	if (target.unpaywallStatus === "n/a" && incoming.unpaywallStatus !== "n/a") {
		target.unpaywallStatus = incoming.unpaywallStatus;
	}
	if (incoming.citationCount !== null && (target.citationCount === null || incoming.citationCount > target.citationCount)) {
		target.citationCount = incoming.citationCount;
	}
	const resolvedIntegrity = resolveIntegrityStatus(target.integrity, incoming.integrity);
	if (resolvedIntegrity) target.integrity = resolvedIntegrity;
	for (const notice of incoming.integrityNotices ?? []) {
		if (!target.integrityNotices.some((item) => item.type === notice.type && item.noticeDoi === notice.noticeDoi)) {
			target.integrityNotices.push(notice);
		}
	}
	if (!target.url && incoming.url) target.url = incoming.url;
	if (!target.preprintOfDoi && incoming.preprintOfDoi) target.preprintOfDoi = incoming.preprintOfDoi;
	if (!target.publishedVersionDoi && incoming.publishedVersionDoi) target.publishedVersionDoi = incoming.publishedVersionDoi;
	mergePreprintVersionsInto(target, incoming);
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
		...(Array.isArray(record.authorProfiles)
			? { authorProfiles: record.authorProfiles.map((p) => ({ ...p, aliases: [...(p.aliases ?? [])] })) }
			: {}),
		...(Array.isArray(record.preprintVersions)
			? { preprintVersions: record.preprintVersions.map((v) => ({ ...v })) }
			: {}),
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
