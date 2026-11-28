// `katip_kimlik_uzlastir` alt modülü: DOI'si eksik kayıtlar için Crossref → OpenAlex
// künye çözümlemesini sınırlı eşzamanlılıkla (3 işçi) yürütür.
import {
	extractCanonicalRow,
	normalizeDoi,
	normalizePmid,
	normalizePmcid,
	verifyMetadataMatch,
	type CanonicalRecord,
	type QueryLogEntry,
} from "../../../scripts/lib/research/index.mjs";
import type { ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import type { ToolProgressReporter } from "../ui/tool-progress.js";
import type { ReconcileRecord } from "./batch-reconcile-abstracts.js";

export type CitationSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;

export type CitationReceiptLogger = (entry: {
	source: string;
	query: string;
	status: "ok" | "empty" | "error";
	results: number;
	channels?: string[];
	error?: string;
}) => void;

function asObj(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function firstAuthorForLookup(authors: string[]): string | undefined {
	if (!Array.isArray(authors) || authors.length === 0) return undefined;
	const first = authors[0]?.replace(/\([^)]*\)/gu, "").trim();
	if (!first) return undefined;
	const parts = first.split(/\s+/u).filter(Boolean);
	const token = parts[0]?.replace(/,+$/u, "");
	return token || undefined;
}

function buildCitationQuery(record: CanonicalRecord): string {
	const first = firstAuthorForLookup(record.authors);
	return [record.title, first, record.year ? String(record.year) : undefined]
		.filter(Boolean)
		.join(" ")
		.trim();
}

export function fillMissingFromCandidate(target: CanonicalRecord, candidate: Record<string, unknown>): void {
	const extracted = extractCanonicalRow(candidate, target.sources[0] ?? "crossref");
	if (!target.pmid && extracted.pmid) target.pmid = extracted.pmid;
	if (!target.pmcid && extracted.pmcid) target.pmcid = extracted.pmcid;
	if (!target.arxivId && extracted.arxivId) target.arxivId = extracted.arxivId;
	if (!target.venue && extracted.venue) target.venue = extracted.venue;
	if (target.year === null && extracted.year !== null) target.year = extracted.year;
	if (target.authors.length === 0 && extracted.authors.length > 0) target.authors = extracted.authors;
	if (!target.abstract && extracted.abstract) target.abstract = extracted.abstract;
	if (!target.openAccessPdf && extracted.openAccessPdf) target.openAccessPdf = extracted.openAccessPdf;
	if (!target.oaLandingUrl && extracted.oaLandingUrl) target.oaLandingUrl = extracted.oaLandingUrl;
	if (!target.url && extracted.url) target.url = extracted.url;
	if (!target.studyDesign && extracted.studyDesign) target.studyDesign = extracted.studyDesign;
	if (extracted.publicationTypes?.length && (!target.publicationTypes || target.publicationTypes.length === 0)) {
		target.publicationTypes = extracted.publicationTypes;
	}
	if (!target.isPreprint && extracted.isPreprint) target.isPreprint = true;
	if (!target.oaStatus && extracted.oaStatus) target.oaStatus = extracted.oaStatus;
	if (target.referencedWorksCount == null && extracted.referencedWorksCount != null) {
		target.referencedWorksCount = extracted.referencedWorksCount;
	}
	if (!target.volume && extracted.volume) target.volume = extracted.volume;
	if (!target.issue && extracted.issue) target.issue = extracted.issue;
	if (!target.pages && extracted.pages) target.pages = extracted.pages;
}

const NON_DOI_REGISTRY_SOURCES = new Set(["yoktez", "clinicaltrials"]);

export function isCitationLookupCandidate(record: CanonicalRecord): boolean {
	if (record.doi || !record.title || record.title === "(Başlıksız kayıt)") return false;
	const rec = record as ReconcileRecord;
	if (rec.citationAttempted === true) return false;
	const resolution = record.doiResolution as string | undefined;
	if (
		resolution === "resolved" ||
		resolution === "attempted_failed" ||
		resolution === "existing" ||
		resolution === "arxiv" ||
		resolution === "crossref" ||
		resolution === "openalex"
	) {
		return false;
	}
	if (record.sources.length > 0 && record.sources.every((source) => NON_DOI_REGISTRY_SOURCES.has(source))) {
		return false;
	}
	return true;
}

export async function resolveMissingDoisByCitation(input: {
	records: CanonicalRecord[];
	totalMissing: number;
	queryLog: QueryLogEntry[];
	searchFn: CitationSearchFn;
	logReceipt: CitationReceiptLogger;
	progress?: ToolProgressReporter;
	signal?: AbortSignal;
}): Promise<{
	crossrefTried: number;
	crossrefSolved: number;
	crossrefErrors: number;
	openalexFallbackSolved: number;
}> {
	const citationCandidates = input.records.filter(isCitationLookupCandidate);
	let crossrefTried = 0;
	let crossrefSolved = 0;
	let crossrefErrors = 0;
	let openalexFallbackSolved = 0;
	let cursor = 0;

	const workerCount = Math.min(3, Math.max(1, citationCandidates.length));
	const runWorker = async () => {
		while (cursor < citationCandidates.length) {
			const record = citationCandidates[cursor++]! as ReconcileRecord;
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const titleWords = record.title.trim().split(/\s+/u).filter(Boolean);
			if (record.title.trim().length < 12 || titleWords.length < 2) {
				record.doiResolution = "unresolved";
				record.citationAttempted = true;
				input.queryLog.push({
					stage: "kimlik",
					source: "crossref",
					query: record.title,
					status: "n/a",
					returned: 0,
					used: 0,
					reason: "atlandı: başlık künye çözümü için çok kısa",
				});
				continue;
			}
			const citationQuery = buildCitationQuery(record);
			if (!citationQuery) {
				record.citationAttempted = true;
				continue;
			}

			let solvedByCrossref = false;
			crossrefTried += 1;
			input.progress?.setStage("citation_doi", { status: "running", completed: crossrefTried, total: input.totalMissing });
			input.progress?.update({
				completed: crossrefTried,
				total: Math.max(1, input.totalMissing),
				detail: `Crossref (${crossrefTried}/${input.totalMissing}) · ${record.title.slice(0, 52)}`,
				stats: [`${crossrefSolved + openalexFallbackSolved} DOI çözüldü`],
			});
			try {
				const crRes = await input.searchFn({ source: "crossref", query: citationQuery, limit: 3 });
				const crHits = Array.isArray(crRes.results) ? crRes.results : [];
				input.logReceipt({
					source: "crossref",
					query: citationQuery,
					status: crHits.length > 0 ? "ok" : "empty",
					results: crHits.length,
				});
				let matchedHit: Record<string, unknown> | undefined;
				let matchReason = "künye başlık/yazar/yıl ile uyuşmadı";
				for (const rawHit of crHits) {
					const candidate = asObj(rawHit);
					const check = verifyMetadataMatch(candidate, record);
					if (check.matched && normalizeDoi(candidate.doi)) {
						matchedHit = candidate;
						matchReason = check.reason;
						break;
					}
					matchReason = check.reason;
				}
				if (matchedHit) {
					const doi = normalizeDoi(matchedHit.doi)!;
					record.doi = doi;
					record.doiUrl = `https://doi.org/${doi}`;
					record.doiResolution = "crossref";
					record.citationAttempted = true;
					fillMissingFromCandidate(record, matchedHit);
					solvedByCrossref = true;
					crossrefSolved += 1;
					input.queryLog.push({
						stage: "kimlik",
						source: "crossref",
						query: citationQuery,
						status: "ok",
						returned: crHits.length,
						used: 1,
						reason: `DOI çözüldü (${doi}): ${matchReason}`,
					});
				} else {
					input.queryLog.push({
						stage: "kimlik",
						source: "crossref",
						query: citationQuery,
						status: crHits.length > 0 ? "not_found" : "empty",
						returned: crHits.length,
						used: 0,
						reason: crHits.length > 0 ? `Adaylar eşleşmedi: ${matchReason}` : "Crossref sonuç döndürmedi",
					});
				}
			} catch (error) {
				crossrefErrors += 1;
				const message = error instanceof Error ? error.message : String(error);
				input.logReceipt({ source: "crossref", query: citationQuery, status: "error", results: 0, error: message });
				input.queryLog.push({
					stage: "kimlik",
					source: "crossref",
					query: citationQuery,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 140),
				});
			}

			if (solvedByCrossref) continue;

			try {
				const oaRes = await input.searchFn({ source: "openalex", query: citationQuery, limit: 3 });
				const oaHits = Array.isArray(oaRes.results) ? oaRes.results : [];
				input.logReceipt({
					source: "openalex",
					query: citationQuery,
					status: oaHits.length > 0 ? "ok" : "empty",
					results: oaHits.length,
				});
				let matchedHit: Record<string, unknown> | undefined;
				let matchReason = "künye başlık/yazar/yıl ile uyuşmadı";
				for (const rawHit of oaHits) {
					const candidate = asObj(rawHit);
					const check = verifyMetadataMatch(candidate, record);
					if (check.matched && (normalizeDoi(candidate.doi) || normalizePmid(candidate.pmid) || normalizePmcid(candidate.pmcid))) {
						matchedHit = candidate;
						matchReason = check.reason;
						break;
					}
					matchReason = check.reason;
				}
				if (matchedHit) {
					const doi = normalizeDoi(matchedHit.doi);
					if (doi) {
						record.doi = doi;
						record.doiUrl = `https://doi.org/${doi}`;
						record.doiResolution = "openalex";
						openalexFallbackSolved += 1;
					}
					fillMissingFromCandidate(record, matchedHit);
					input.queryLog.push({
						stage: "kimlik",
						source: "openalex",
						query: citationQuery,
						status: "ok",
						returned: oaHits.length,
						used: 1,
						reason: doi ? `DOI çözüldü (${doi}): ${matchReason}` : `Ek kimlik tamamlandı (DOI yok): ${matchReason}`,
					});
				} else {
					record.doiResolution = "unresolved";
					input.queryLog.push({
						stage: "kimlik",
						source: "openalex",
						query: citationQuery,
						status: oaHits.length > 0 ? "not_found" : "empty",
						returned: oaHits.length,
						used: 0,
						reason: `DOI çözülemedi (${matchReason})`,
					});
				}
			} catch (error) {
				record.doiResolution = "unresolved";
				const message = error instanceof Error ? error.message : String(error);
				input.logReceipt({ source: "openalex", query: citationQuery, status: "error", results: 0, error: message });
				input.queryLog.push({
					stage: "kimlik",
					source: "openalex",
					query: citationQuery,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 140),
				});
			} finally {
				record.citationAttempted = true;
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	return { crossrefTried, crossrefSolved, crossrefErrors, openalexFallbackSolved };
}

/** Bilinen arXiv kimliği olan ama DOI'si olmayan adayları arXiv üzerinden tamamlar. */
export async function resolveArxivIdsFromRecords(input: {
	candidates: CanonicalRecord[];
	totalWork: number;
	queryLog: QueryLogEntry[];
	searchFn: CitationSearchFn;
	logReceipt: CitationReceiptLogger;
	progress?: ToolProgressReporter;
	signal?: AbortSignal;
}): Promise<Set<string>> {
	const attemptedArxivIds = new Set<string>();
	let done = 0;
	for (const record of input.candidates) {
		if (!record.arxivId || record.doi || attemptedArxivIds.has(record.arxivId)) continue;
		if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
		attemptedArxivIds.add(record.arxivId);
		done += 1;
		input.progress?.update({
			phase: "arXiv kimlikleri çözümleniyor",
			detail: `${record.arxivId} · ${record.title.slice(0, 56)}`,
			completed: done,
			total: Math.max(1, input.totalWork),
		});
		input.progress?.setStage("arxiv_id", { status: "running", completed: done, total: input.candidates.length });
		try {
			const res = await input.searchFn({ source: "arxiv", query: record.arxivId, limit: 1 });
			const hits = Array.isArray(res.results) ? res.results : [];
			input.logReceipt({ source: "arxiv", query: record.arxivId, status: hits.length > 0 ? "ok" : "empty", results: hits.length });
			const hit = asObj(hits[0]);
			const doi = normalizeDoi(hit.doi);
			if (doi) {
				record.doi = doi;
				record.doiUrl = `https://doi.org/${doi}`;
				record.doiResolution = "arxiv";
			}
			if (hits.length > 0) {
				fillMissingFromCandidate(record, hit);
				record.arxivDoiStatus = "found";
			} else {
				record.arxivDoiStatus = "not_found";
			}
			input.queryLog.push({
				stage: "kimlik",
				source: "arxiv",
				query: record.arxivId,
				status: hits.length > 0 ? "ok" : "not_found",
				returned: hits.length,
				used: doi ? 1 : 0,
				reason: doi ? `arXiv kimliğinden resmî DOI çözüldü (${doi})` : "arXiv kaydı getirildi; resmî yayıncı DOI'si yok",
			});
		} catch (error) {
			record.arxivDoiStatus = "error";
			const message = error instanceof Error ? error.message : String(error);
			input.logReceipt({ source: "arxiv", query: record.arxivId, status: "error", results: 0, error: message });
			input.queryLog.push({ stage: "kimlik", source: "arxiv", query: record.arxivId, status: "error", returned: 0, used: 0, reason: message.slice(0, 140) });
		}
	}
	if (input.candidates.length > 0) {
		input.progress?.setStage("arxiv_id", { status: "done", completed: done, total: input.candidates.length }, { force: true });
	}
	return attemptedArxivIds;
}
