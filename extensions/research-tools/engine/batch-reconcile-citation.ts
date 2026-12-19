// `katip_kimlik_uzlastir` alt modülü: DOI'si eksik kayıtlar için Crossref → OpenAlex
// künye çözümlemesini sınırlı eşzamanlılıkla (3 işçi) yürütür.
import {
	extractCanonicalRow,
	foldTurkish,
	normalizeArxivId,
	normalizeDoi,
	normalizePmid,
	normalizePmcid,
	parseAuthorName,
	parseCslAuthorName,
	verifyMetadataMatch,
	type CanonicalRecord,
	type QueryLogEntry,
} from "../../../scripts/lib/research/index.mjs";
import type { ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import type { ToolProgressReporter } from "../ui/tool-progress.js";
import type { ReconcileRecord } from "./batch-reconcile-abstracts.js";

const ABORT_MESSAGE = "İşlem kullanıcı tarafından iptal edildi.";
const isAbortError = (error: unknown): boolean =>
	Boolean(error && typeof error === "object" && ((error as { name?: unknown }).name === "AbortError" || (error instanceof Error && error.message === ABORT_MESSAGE)));

export const DEFAULT_CITATION_BUDGET_MS = 20_000;
export const ARXIV_ID_BATCH_SIZE = 50;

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

const AUTHOR_SUFFIX_RE =
	/^(?:jr|sr|ii|iii|iv|vi|vii|viii|phd|ph\.d|md|m\.d|d\.o|dds|dvm|rn|mph|msc|m\.sc|bsc|b\.sc|dr|prof|esq|frs|facp|facc|frcp|mbbs)\.?$/iu;
const LEADING_TITLE_RE = /^(?:(?:prof|doç|doc|dr)\.?\s+)+/iu;
const ET_AL_RE = /\b(?:et\s+al|vd|ve\s+ark)(?:\.|\b)/giu;
const NAME_PARTICLES = new Set([
	"van", "von", "de", "del", "della", "der", "den", "des", "la", "le", "les",
	"da", "das", "do", "dos", "di", "du", "ter", "ten", "te", "al", "el", "bin", "ibn", "st", "st.",
]);

function isAuthorSuffixToken(token: string, afterComma = false): boolean {
	const cleaned = token.replace(/,+$/u, "").trim();
	if (!cleaned) return false;
	if (afterComma && cleaned === "DO") return true;
	return AUTHOR_SUFFIX_RE.test(cleaned);
}

function stripAuthorSuffixes(raw: string): string {
	if (raw.includes(",")) {
		const segments = raw.split(",").map((s) => s.trim()).filter(Boolean);
		const kept = segments.filter((seg, idx) => idx === 0 || !isAuthorSuffixToken(seg, true));
		const rejoined = kept.length > 0 ? kept.join(", ") : raw;
		if (rejoined.includes(",")) return rejoined;
		raw = rejoined;
	}
	const parts = raw.split(/\s+/u).filter(Boolean);
	while (parts.length > 1 && isAuthorSuffixToken(parts[parts.length - 1]!, false)) {
		parts.pop();
	}
	return parts.join(" ");
}

function extractFamilyWithParticles(parts: string[]): string {
	let familyStart = parts.length - 1;
	while (familyStart > 1 && NAME_PARTICLES.has(parts[familyStart - 1]!.toLowerCase())) {
		familyStart -= 1;
	}
	if (familyStart === 1 && parts.length === 2 && NAME_PARTICLES.has(parts[0]!.toLowerCase())) {
		familyStart = 0;
	}
	return parts.slice(familyStart).join(" ");
}

/** İlk yazarın soyadını (aile adını) Crossref/OpenAlex künye sorgusu için çıkarır. */
export function firstAuthorForLookup(authors: string[]): string | undefined {
	if (!Array.isArray(authors) || authors.length === 0) return undefined;
	for (const rawAuthor of authors) {
		if (typeof rawAuthor !== "string") continue;
		const stripped = rawAuthor
			.replace(/\([^)]*\)/gu, " ")
			.replace(ET_AL_RE, " ")
			.replace(/\s+/gu, " ")
			.trim();
		if (!stripped) continue;
		const withoutTitle = stripped.replace(LEADING_TITLE_RE, "").trim() || stripped;
		const normalized = stripAuthorSuffixes(withoutTitle).trim();
		if (!normalized) continue;

		const parsedCsl = parseCslAuthorName(normalized);
		const parsedIdentity = parseAuthorName(normalized);
		if (parsedIdentity?.isOrg) return normalized;

		if (normalized.includes(",")) {
			const rawFamily = (parsedCsl && "family" in parsedCsl ? parsedCsl.family : normalized.split(",")[0])?.replace(/[,;:]+$/u, "").trim();
			const family = rawFamily ? stripAuthorSuffixes(rawFamily) : undefined;
			if (family) return family;
		}

		const parts = normalized.split(/\s+/u).map((p) => p.replace(/[,;:]+$/u, "")).filter((p) => /[\p{L}\p{N}]/u.test(p));
		if (parts.length === 0) continue;
		if (parts.length === 1) return parts[0]!.replace(/\.+$/u, "") || undefined;

		if (parsedCsl && "family" in parsedCsl && parsedCsl.family) {
			// PubMed baş harf biçimi ("Gupta A", "Lugo JP") vs 3 harfli büyük Türkçe soyadı ("Ali CAN").
			if (parts.length === 2 && parsedCsl.family === parts[0]) {
				const lastFolded = foldTurkish(parts[1]!).replace(/[^\p{L}\p{N}]/gu, "");
				if (parsedIdentity && !parsedIdentity.isCommaFormat && lastFolded && parsedIdentity.family === lastFolded) {
					return parts[1]!;
				}
				return parsedCsl.family;
			}
			const withParticles = extractFamilyWithParticles(parts);
			return withParticles.length >= parsedCsl.family.length ? withParticles : parsedCsl.family;
		}

		return extractFamilyWithParticles(parts);
	}
	return undefined;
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
	budgetMs?: number;
}): Promise<{
	crossrefTried: number;
	crossrefSolved: number;
	crossrefErrors: number;
	openalexFallbackSolved: number;
	newlyResolvedRecords: CanonicalRecord[];
	budgetExhausted: boolean;
}> {
	const citationCandidates = input.records.filter(isCitationLookupCandidate);
	const budgetMs =
		typeof input.budgetMs === "number" && Number.isFinite(input.budgetMs) && input.budgetMs > 0
			? input.budgetMs
			: DEFAULT_CITATION_BUDGET_MS;
	const deadline = Date.now() + budgetMs;
	let crossrefTried = 0;
	let crossrefSolved = 0;
	let crossrefErrors = 0;
	let openalexFallbackSolved = 0;
	let cursor = 0;
	let budgetExhausted = false;
	let consecutiveCrossref429 = 0;
	const newlyResolvedRecords: CanonicalRecord[] = [];

	const workerCount = Math.min(2, Math.max(1, citationCandidates.length));
	const runWorker = async () => {
		while (cursor < citationCandidates.length) {
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			if (Date.now() >= deadline) {
				budgetExhausted = true;
				break;
			}
			const record = citationCandidates[cursor++]! as ReconcileRecord;
			const trimmedTitle = record.title.trim();
			if (trimmedTitle.length < 12 || !/\s/u.test(trimmedTitle)) {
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
			if (consecutiveCrossref429 < 2) {
			crossrefTried += 1;
			input.progress?.setStage("citation_doi", { status: "running", completed: crossrefTried, total: input.totalMissing });
			input.progress?.update({
				completed: crossrefTried,
				total: Math.max(1, input.totalMissing),
				detail: `Crossref (${crossrefTried}/${input.totalMissing}) · ${record.title.slice(0, 52)}`,
				stats: [`${crossrefSolved + openalexFallbackSolved} DOI çözüldü`],
			});
			try {
				const crRes = await input.searchFn({ source: "crossref", query: citationQuery, limit: 3, ...(input.signal ? { signal: input.signal } : {}) });
				if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
				consecutiveCrossref429 = 0;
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
					newlyResolvedRecords.push(record);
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
				if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
				crossrefErrors += 1;
				const message = error instanceof Error ? error.message : String(error);
				if (/429|hız sınırı|too many requests/iu.test(message)) consecutiveCrossref429 += 1;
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
			}

			if (solvedByCrossref) continue;
			if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
			if (Date.now() >= deadline) {
				budgetExhausted = true;
				break;
			}

			let aborted = false;
			try {
				const oaRes = await input.searchFn({ source: "openalex", query: citationQuery, limit: 3, ...(input.signal ? { signal: input.signal } : {}) });
				if (input.signal?.aborted) {
					aborted = true;
					throw new Error(ABORT_MESSAGE);
				}
				const oaHits = Array.isArray(oaRes.results) ? oaRes.results : [];
				input.logReceipt({
					source: "openalex",
					query: citationQuery,
					status: oaHits.length > 0 ? "ok" : "empty",
					results: oaHits.length,
				});
				let matchedHit: Record<string, unknown> | undefined;
				let matchedWithoutId: Record<string, unknown> | undefined;
				let matchReason = "künye başlık/yazar/yıl ile uyuşmadı";
				for (const rawHit of oaHits) {
					const candidate = asObj(rawHit);
					const check = verifyMetadataMatch(candidate, record);
					if (check.matched && (normalizeDoi(candidate.doi) || normalizePmid(candidate.pmid) || normalizePmcid(candidate.pmcid))) {
						matchedHit = candidate;
						matchReason = check.reason;
						break;
					}
					if (check.matched && !matchedWithoutId) {
						matchedWithoutId = candidate;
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
						newlyResolvedRecords.push(record);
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
				} else if (matchedWithoutId) {
					fillMissingFromCandidate(record, matchedWithoutId);
					record.doiResolution = "unresolved";
					input.queryLog.push({
						stage: "kimlik",
						source: "openalex",
						query: citationQuery,
						status: "not_found",
						returned: oaHits.length,
						used: 0,
						reason: "eşleşen OpenAlex kaydında DOI/PMID/PMCID bulunmuyor (üstveri güncellendi)",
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
				if (input.signal?.aborted || isAbortError(error)) {
					aborted = true;
					throw new Error(ABORT_MESSAGE);
				}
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
				if (!aborted) record.citationAttempted = true;
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	if (budgetExhausted && cursor < citationCandidates.length) {
		const skipped = citationCandidates.length - cursor;
		input.queryLog.push({
			stage: "kimlik",
			source: "crossref",
			query: `${skipped} kalan künye`,
			status: "n/a",
			returned: 0,
			used: 0,
			reason: `künye→DOI yumuşak zaman bütçesi (${budgetMs} ms) doldu; kalan ${skipped} aday atlandı`,
		});
	}
	return { crossrefTried, crossrefSolved, crossrefErrors, openalexFallbackSolved, newlyResolvedRecords, budgetExhausted };
}

/** Bilinen arXiv kimliği olan ama DOI'si olmayan adayları 50'lik toplu arXiv istekleriyle tamamlar. */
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
	const byNormalizedId = new Map<string, CanonicalRecord[]>();
	const orderedIds: string[] = [];

	for (const record of input.candidates) {
		if (!record.arxivId || record.doi) continue;
		const normalized = normalizeArxivId(record.arxivId) ?? record.arxivId.trim();
		if (!normalized) continue;
		const key = normalized.toLowerCase();
		attemptedArxivIds.add(record.arxivId);
		attemptedArxivIds.add(normalized);
		const bucket = byNormalizedId.get(key);
		if (bucket) {
			bucket.push(record);
		} else {
			byNormalizedId.set(key, [record]);
			orderedIds.push(normalized);
		}
	}

	let done = 0;
	for (let offset = 0; offset < orderedIds.length; offset += ARXIV_ID_BATCH_SIZE) {
		if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
		const chunk = orderedIds.slice(offset, offset + ARXIV_ID_BATCH_SIZE);
		const query = chunk.join(",");
		input.progress?.update({
			phase: "arXiv kimlikleri çözümleniyor",
			detail: chunk.length === 1 ? chunk[0]! : `${chunk.length} arXiv kimliği (toplu)`,
			completed: done,
			total: Math.max(1, input.totalWork),
		});
		input.progress?.setStage("arxiv_id", { status: "running", completed: done, total: input.candidates.length });
		try {
			const res = await input.searchFn({ source: "arxiv", query, limit: chunk.length, ...(input.signal ? { signal: input.signal } : {}) });
			if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
			const hits = Array.isArray(res.results) ? res.results : [];
			input.logReceipt({ source: "arxiv", query, status: hits.length > 0 ? "ok" : "empty", results: hits.length });
			const hitById = new Map<string, Record<string, unknown>>();
			for (const rawHit of hits) {
				const hit = asObj(rawHit);
				const resolvedId = normalizeArxivId(hit.arxiv_id ?? hit.arxivId ?? hit.id_versioned ?? hit.id);
				if (resolvedId) {
					hitById.set(resolvedId.toLowerCase(), hit);
				} else if (chunk.length === 1 && hits.length === 1) {
					hitById.set(chunk[0]!.toLowerCase(), hit);
				}
			}
			let chunkDoisSolved = 0;
			let chunkMatched = 0;
			for (const id of chunk) {
				const hit = hitById.get(id.toLowerCase());
				const targets = byNormalizedId.get(id.toLowerCase()) ?? [];
				const doi = hit ? normalizeDoi(hit.doi) : null;
				for (const record of targets) {
					if (doi) {
						record.doi = doi;
						record.doiUrl = `https://doi.org/${doi}`;
						record.doiResolution = "arxiv";
						chunkDoisSolved += 1;
					}
					if (hit) {
						fillMissingFromCandidate(record, hit);
						record.arxivDoiStatus = "found";
						chunkMatched += 1;
					} else {
						record.arxivDoiStatus = "not_found";
					}
				}
				done += targets.length;
			}
			input.queryLog.push({
				stage: "kimlik",
				source: "arxiv",
				query: chunk.length === 1 ? chunk[0]! : `${chunk.length} arXiv kimliği (toplu)`,
				status: chunkMatched > 0 ? "ok" : "not_found",
				returned: hits.length,
				used: chunkDoisSolved,
				reason:
					chunkDoisSolved > 0
						? `${chunkDoisSolved} arXiv kimliğinden resmî DOI çözüldü`
						: chunkMatched > 0
							? "arXiv kayıtları getirildi; resmî yayıncı DOI'si yok"
							: "arXiv kayıtları bulunamadı",
			});
		} catch (error) {
			if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
			const message = error instanceof Error ? error.message : String(error);
			for (const id of chunk) {
				const targets = byNormalizedId.get(id.toLowerCase()) ?? [];
				for (const record of targets) record.arxivDoiStatus = "error";
				done += targets.length;
			}
			input.logReceipt({ source: "arxiv", query, status: "error", results: 0, error: message });
			input.queryLog.push({
				stage: "kimlik",
				source: "arxiv",
				query: chunk.length === 1 ? chunk[0]! : `${chunk.length} arXiv kimliği (toplu)`,
				status: "error",
				returned: 0,
				used: 0,
				reason: message.slice(0, 140),
			});
		}
	}
	if (input.candidates.length > 0) {
		input.progress?.setStage("arxiv_id", { status: "done", completed: done, total: input.candidates.length }, { force: true });
	}
	return attemptedArxivIds;
}
