// `katip_kimlik_uzlastir` alt modülü: tüm tekil DOI'ler için arXiv, SciDB,
// Unpaywall erişim sorguları ve 20'lik paketlerle `integrity` denetimi.
import {
	normalizeArxivId,
	normalizeDoi,
	type CanonicalRecord,
	type QueryLogEntry,
	type RecordIntegrity,
} from "../../../scripts/lib/research/index.mjs";
import type { ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import type { ArxivBatchLookupEntry } from "../databases/science-database-arxiv-doi.js";
import { SciDbBlockedError } from "../databases/science-database-scidb.js";
import { readEnvFallbackValue } from "../../../dist/config/env-file.js";
import { isLikelyPdfUrl, type ReconcileRecord } from "./batch-reconcile-abstracts.js";

const INTEGRITY_BATCH_SIZE = 20;
const SCIDB_CIRCUIT_BREAKER_THRESHOLD = 3;

function isTerminalArxivStatus(record: CanonicalRecord): boolean {
	return typeof record.arxivDoiStatus === "string" && record.arxivDoiStatus !== "n/a";
}

function isTerminalScidbStatus(record: CanonicalRecord): boolean {
	return typeof record.scidbStatus === "string" && record.scidbStatus !== "n/a";
}

function isTerminalUnpaywallStatus(record: CanonicalRecord, hasEmail: boolean): boolean {
	if (typeof record.unpaywallStatus !== "string" || record.unpaywallStatus === "n/a") return false;
	if (record.unpaywallStatus === "blocked" && hasEmail) return false;
	return true;
}

function isTerminalIntegrity(record: CanonicalRecord): boolean {
	return typeof record.integrity === "string" && record.integrity !== "unknown";
}

function hasAlternativeAccess(record: CanonicalRecord): boolean {
	return Boolean(record.openAccessPdf || record.pmcid || record.arxivId);
}

function isSciDbInfraBlock(error: unknown): boolean {
	if (error instanceof SciDbBlockedError) return true;
	const msg = error instanceof Error ? error.message : String(error);
	return /DDoS-Guard|çerez|cookie|erişilemedi|ulaşılamadı|blocked/iu.test(msg);
}
const INTEGRITY_RANK: Record<RecordIntegrity, number> = {
	unknown: 0,
	clean: 1,
	reinstated: 2,
	corrected: 3,
	expression_of_concern: 4,
	retracted: 5,
};

export type AccessSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;

export type ReceiptLogger = (entry: {
	source: string;
	query: string;
	status: "ok" | "empty" | "error";
	results: number;
	channels?: string[];
	error?: string;
}) => void;

export type DoiAccessProgressInfo = {
	arxivDone: number;
	arxivTotal: number;
	scidbDone: number;
	scidbTotal: number;
	unpaywallDone: number;
	unpaywallTotal: number;
	integrityDone: number;
	integrityTotal: number;
	lastDetail?: string;
	arxivFound: number;
	scidbFound: number;
	unpaywallOa: number;
	errors: number;
};

export interface DoiAccessAndIntegritySummary {
	uniqueDois: string[];
	unpaywallEmail: string;
	arxivDoiFound: number;
	arxivDoiNotFound: number;
	arxivDoiErrors: number;
	scidbFound: number;
	scidbNotFound: number;
	scidbBlocked: number;
	scidbErrors: number;
	unpaywallOa: number;
	unpaywallClosed: number;
	unpaywallErrors: number;
	integrityChecked: number;
	integrityRetracted: number;
	integrityErrors: number;
}

function asObj(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cleanStr(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.replace(/\s+/gu, " ").trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Envanterdeki bütün tekil DOI'ler için arXiv, SciDB, Unpaywall ve integrity
 * denetimlerini bağımsız servis hatlarında eşzamanlı olarak yürütür.
 */
export async function reconcileDoiAccessAndIntegrity(input: {
	records: CanonicalRecord[];
	sequentialRecords?: CanonicalRecord[];
	attemptedArxivIds: Set<string>;
	skipSciDb?: boolean;
	unpaywallEmail?: string | null;
	queryLog: QueryLogEntry[];
	searchFn: AccessSearchFn;
	batchArxivLookupFn?: (dois: string[]) => Promise<Map<string, ArxivBatchLookupEntry>>;
	logReceipt: ReceiptLogger;
	signal?: AbortSignal;
	onProgressTick?: (info: DoiAccessProgressInfo) => void;
}): Promise<DoiAccessAndIntegritySummary> {
	if (input.signal?.aborted) {
		throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	}
	const recordsByDoi = new Map<string, ReconcileRecord[]>();
	for (const record of input.records) {
		if (!record.doi) continue;
		const bucket = recordsByDoi.get(record.doi) ?? [];
		bucket.push(record as ReconcileRecord);
		recordsByDoi.set(record.doi, bucket);
	}
	const uniqueDois = [...recordsByDoi.keys()];
	const sequentialSet = input.sequentialRecords ? new Set(input.sequentialRecords) : null;
	const sequentialDois = sequentialSet
		? uniqueDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => sequentialSet.has(item)))
		: uniqueDois;

	let arxivDoiFound = 0;
	let arxivDoiNotFound = 0;
	let arxivDoiErrors = 0;
	let scidbFound = 0;
	let scidbNotFound = 0;
	let scidbBlocked = 0;
	let scidbErrors = 0;
	let unpaywallOa = 0;
	let unpaywallClosed = 0;
	let unpaywallErrors = 0;
	let integrityChecked = 0;
	let integrityRetracted = 0;
	let integrityErrors = 0;

	const unpaywallEmail =
		input.unpaywallEmail !== undefined ? (input.unpaywallEmail ?? "").trim() : (readEnvFallbackValue("UNPAYWALL_EMAIL") ?? "").trim();

	const arxivScopeDois = input.batchArxivLookupFn ? uniqueDois : sequentialDois;
	const arxivDois = arxivScopeDois.filter((doi) => {
		const targets = recordsByDoi.get(doi) ?? [];
		if (targets.some((item) => item.arxivId && input.attemptedArxivIds.has(item.arxivId))) return false;
		return targets.some((item) => !isTerminalArxivStatus(item));
	});
	const scidbDois = input.skipSciDb
		? []
		: sequentialDois.filter((doi) => {
				const targets = recordsByDoi.get(doi) ?? [];
				return targets.some((item) => !isTerminalScidbStatus(item)) && !targets.some(hasAlternativeAccess);
			});
	const unpaywallDois = unpaywallEmail
		? sequentialDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => !isTerminalUnpaywallStatus(item, true)))
		: [];
	const integrityDois = uniqueDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => !isTerminalIntegrity(item)));

	const arxivTotal = arxivDois.length;
	const scidbTotal = scidbDois.length;
	const unpaywallTotal = unpaywallDois.length;
	const integrityTotal = integrityDois.length;

	let arxivDone = 0;
	let scidbDone = 0;
	let unpaywallDone = 0;
	let integrityDone = 0;

	const emitTick = (lastDetail?: string) => {
		input.onProgressTick?.({
			arxivDone,
			arxivTotal,
			scidbDone,
			scidbTotal,
			unpaywallDone,
			unpaywallTotal,
			integrityDone,
			integrityTotal,
			lastDetail,
			arxivFound: arxivDoiFound,
			scidbFound,
			unpaywallOa,
			errors: arxivDoiErrors + scidbErrors + unpaywallErrors + integrityErrors,
		});
	};

	const arxivLogs: QueryLogEntry[] = [];
	const scidbLogs: QueryLogEntry[] = [];
	const unpaywallLogs: QueryLogEntry[] = [];
	const integrityLogs: QueryLogEntry[] = [];

	emitTick(uniqueDois.length > 0 ? `${uniqueDois.length} tekil DOI için erişim ve bütünlük hatları başlatıldı` : undefined);

	const runArxivPipeline = async () => {
		if (arxivDois.length > 0 && input.batchArxivLookupFn) {
			let batchResults: Map<string, ArxivBatchLookupEntry>;
			try {
				batchResults = await input.batchArxivLookupFn(arxivDois);
			} catch (error) {
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const msg = error instanceof Error ? error.message : String(error);
				batchResults = new Map(
					arxivDois.map((doi) => [doi, { status: "error" as const, method: "semanticscholar-batch" as const, error: msg }]),
				);
			}
			let firstBatchError: string | undefined;
			let batchErrorSource = "semanticscholar-batch";
			for (const doi of arxivDois) {
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const targets = recordsByDoi.get(doi) ?? [];
				const entry = batchResults.get(doi);
				if (entry?.status === "found" && entry.arxivId) {
					arxivDoiFound += 1;
					const resolvedArxivId = normalizeArxivId(entry.arxivId);
					for (const item of targets) {
						item.arxivDoiStatus = "found";
						if (!item.arxivId && resolvedArxivId) item.arxivId = resolvedArxivId;
					}
					arxivLogs.push({
						stage: "kimlik",
						source: "arxiv",
						query: doi,
						status: "ok",
						returned: 1,
						used: 1,
						reason: `DOI→arXiv toplu eşleşti (${resolvedArxivId ?? entry.arxivId})`,
						effectiveSource: entry.method,
					});
				} else if (entry?.status === "error") {
					arxivDoiErrors += 1;
					const msg = entry.error ?? "Semantic Scholar toplu arXiv çözümleme hatası";
					const errSource = entry.method === "arxiv-doi" ? "arxiv" : (entry.method ?? "semanticscholar-batch");
					if (!firstBatchError) {
						firstBatchError = msg;
						batchErrorSource = errSource;
					}
					for (const item of targets) item.arxivDoiStatus = "error";
					arxivLogs.push({
						stage: "kimlik",
						source: errSource,
						query: doi,
						status: "error",
						returned: 0,
						used: 0,
						reason: msg.slice(0, 140),
						effectiveSource: errSource,
					});
				} else {
					arxivDoiNotFound += 1;
					for (const item of targets) item.arxivDoiStatus = "not_found";
				}
				arxivDone += 1;
			}
			if (arxivDoiNotFound > 0) {
				arxivLogs.push({
					stage: "kimlik",
					source: "arxiv",
					query: `${arxivDoiNotFound} DOI (toplu Semantic Scholar)`,
					status: "not_found",
					returned: 0,
					used: 0,
					reason: "DOI→arXiv toplu eşlemesinde arXiv sürümü bulunamadı",
					effectiveSource: "semanticscholar-batch",
				});
			}
			const allBatchErrors = arxivDoiErrors > 0 && arxivDoiErrors === arxivDois.length;
			input.logReceipt({
				source: allBatchErrors ? batchErrorSource : "arxiv",
				query: `${arxivDois.length} DOI (toplu)`,
				status: arxivDoiFound > 0 ? "ok" : allBatchErrors ? "error" : "empty",
				results: arxivDoiFound,
				channels: allBatchErrors ? [batchErrorSource] : ["arxiv"],
				...(allBatchErrors && firstBatchError ? { error: firstBatchError } : {}),
			});
			emitTick(`arXiv toplu (${arxivDois.length} DOI)`);
			return;
		}
		for (const doi of arxivDois) {
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const targets = recordsByDoi.get(doi) ?? [];
			try {
				const res = await input.searchFn({ source: "arxiv", query: doi, limit: 1 });
				const hits = Array.isArray(res.results) ? res.results : [];
				const effectiveSource = typeof res.source === "string" && res.source ? res.source : "arxiv";
				input.logReceipt({
					source: "arxiv",
					query: doi,
					status: hits.length > 0 ? "ok" : "empty",
					results: hits.length,
					channels: [effectiveSource],
				});
				if (hits.length > 0) {
					arxivDoiFound += 1;
					const hit = asObj(hits[0]);
					const resolvedArxivId = normalizeArxivId(hit.arxiv_id ?? hit.arxivId ?? hit.id_versioned);
					for (const item of targets) {
						item.arxivDoiStatus = "found";
						if (!item.arxivId && resolvedArxivId) item.arxivId = resolvedArxivId;
					}
					arxivLogs.push({
						stage: "kimlik",
						source: "arxiv",
						query: doi,
						status: "ok",
						returned: hits.length,
						used: 1,
						reason: resolvedArxivId ? `DOI→arXiv eşleşti (${resolvedArxivId})` : "arXiv kaydı bulundu",
						...(effectiveSource !== "arxiv" ? { effectiveSource } : {}),
					});
				} else {
					arxivDoiNotFound += 1;
					for (const item of targets) item.arxivDoiStatus = "not_found";
					arxivLogs.push({
						stage: "kimlik",
						source: "arxiv",
						query: doi,
						status: "not_found",
						returned: 0,
						used: 0,
						reason: "DOI→arXiv eşlemesi bulunamadı",
						...(effectiveSource !== "arxiv" ? { effectiveSource } : {}),
					});
				}
			} catch (error) {
				arxivDoiErrors += 1;
				const message = error instanceof Error ? error.message : String(error);
				for (const item of targets) item.arxivDoiStatus = "error";
				input.logReceipt({ source: "arxiv", query: doi, status: "error", results: 0, error: message });
				arxivLogs.push({
					stage: "kimlik",
					source: "arxiv",
					query: doi,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 140),
				});
			}
			arxivDone += 1;
			emitTick(`arXiv · ${doi}`);
		}
	};

	const runScidbPipeline = async () => {
		if (input.skipSciDb || scidbDois.length === 0) return;
		let consecutiveInfraBlocks = 0;
		for (let idx = 0; idx < scidbDois.length; idx += 1) {
			const doi = scidbDois[idx]!;
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const targets = recordsByDoi.get(doi) ?? [];
			if (targets.some(hasAlternativeAccess)) {
				scidbDone += 1;
				continue;
			}
			if (consecutiveInfraBlocks >= SCIDB_CIRCUIT_BREAKER_THRESHOLD) {
				const remaining = scidbDois.length - idx;
				for (let restIdx = idx; restIdx < scidbDois.length; restIdx += 1) {
					const restDoi = scidbDois[restIdx]!;
					scidbBlocked += 1;
					scidbDone += 1;
					for (const item of recordsByDoi.get(restDoi) ?? []) item.scidbStatus = "blocked";
				}
				scidbLogs.push({
					stage: "erişim",
					source: "scidb",
					query: `${remaining} kalan DOI`,
					status: "blocked",
					returned: 0,
					used: 0,
					reason: `devre kesici: üst üste ${SCIDB_CIRCUIT_BREAKER_THRESHOLD} altyapı/çerez engeli sonrası kalan ${remaining} DOI atlandı`,
				});
				emitTick(`SciDB devre kesici (${remaining} DOI atlandı)`);
				break;
			}
			try {
				const res = await input.searchFn({ source: "scidb", query: doi, limit: 1 });
				consecutiveInfraBlocks = 0;
				const hits = Array.isArray(res.results) ? res.results : [];
				const isDirectHit = res.mode === "doi" && hits.length > 0 && res.doiNotInSciDb !== true;
				input.logReceipt({
					source: "scidb",
					query: doi,
					status: isDirectHit ? "ok" : "empty",
					results: isDirectHit ? hits.length : 0,
				});
				if (isDirectHit) {
					scidbFound += 1;
					const hit = asObj(hits[0]);
					const downloadUrl = cleanStr(hit.downloadUrl);
					const recordUrl = cleanStr(hit.recordUrl);
					const rawUrl = cleanStr(hit.url);
					const verifiedPdf =
						cleanStr(hit.pdfUrl) ??
						(downloadUrl && isLikelyPdfUrl(downloadUrl) ? downloadUrl : undefined) ??
						(recordUrl && isLikelyPdfUrl(recordUrl) ? recordUrl : undefined) ??
						(rawUrl && isLikelyPdfUrl(rawUrl) ? rawUrl : undefined) ??
						null;
					const landingUrl = cleanStr(hit.sciDbUrl) ?? cleanStr(hit.scidbUrl) ?? recordUrl ?? rawUrl ?? downloadUrl ?? null;
					for (const item of targets) {
						item.scidbStatus = "found";
						if (!item.scidbPdf && verifiedPdf) item.scidbPdf = verifiedPdf;
						if (landingUrl && landingUrl !== verifiedPdf) {
							if (!item.scidbUrl) item.scidbUrl = landingUrl;
							if (!verifiedPdf && !item.oaLandingUrl) item.oaLandingUrl = landingUrl;
						}
					}
					scidbLogs.push({
						stage: "erişim",
						source: "scidb",
						query: doi,
						status: "ok",
						returned: hits.length,
						used: 1,
						reason: verifiedPdf ? "PDF konumu çözüldü" : "SciDB iniş sayfası kaydedildi (doğrulanmış PDF yok)",
					});
				} else {
					scidbNotFound += 1;
					for (const item of targets) item.scidbStatus = "not_found";
					scidbLogs.push({
						stage: "erişim",
						source: "scidb",
						query: doi,
						status: "not_found",
						returned: 0,
						used: 0,
						reason: res.doiNotInSciDb === true ? "doiNotInSciDb (SciDB arşivinde yok)" : "arşivde bulunamadı",
					});
				}
			} catch (error) {
				scidbErrors += 1;
				if (isSciDbInfraBlock(error)) consecutiveInfraBlocks += 1;
				else consecutiveInfraBlocks = 0;
				const message = error instanceof Error ? error.message : String(error);
				for (const item of targets) item.scidbStatus = "error";
				input.logReceipt({ source: "scidb", query: doi, status: "error", results: 0, error: message });
				scidbLogs.push({
					stage: "erişim",
					source: "scidb",
					query: doi,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 280),
				});
			}
			scidbDone += 1;
			emitTick(`SciDB · ${doi}`);
		}
	};

	const runUnpaywallPipeline = async () => {
		if (!unpaywallEmail) {
			let newlyBlockedCount = 0;
			for (const doi of sequentialDois) {
				for (const item of recordsByDoi.get(doi) ?? []) {
					if (!item.unpaywallStatus || item.unpaywallStatus === "n/a") {
						item.unpaywallStatus = "blocked";
						newlyBlockedCount += 1;
					}
				}
			}
			if (newlyBlockedCount > 0) {
				unpaywallLogs.push({
					stage: "erişim",
					source: "unpaywall",
					query: `${newlyBlockedCount} tekil DOI`,
					status: "blocked",
					returned: 0,
					used: 0,
					reason: "UNPAYWALL_EMAIL ayarlanmamış",
				});
			}
			return;
		}
		for (const doi of unpaywallDois) {
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const targets = recordsByDoi.get(doi) ?? [];
			try {
				const res = await input.searchFn({ source: "unpaywall", query: doi, limit: 1 });
				const hits = Array.isArray(res.results) ? res.results : [];
				input.logReceipt({
					source: "unpaywall",
					query: doi,
					status: hits.length > 0 ? "ok" : "empty",
					results: hits.length,
				});
				const hit = asObj(hits[0]);
				const bestOa = asObj(hit.best_oa_location);
				const isOa = hit.isOpenAccess === true || hit.is_oa === true;
				const oaStatus = cleanStr(hit.oaStatus) ?? cleanStr(hit.oa_status);
				const directPdf = cleanStr(hit.url_for_pdf) ?? cleanStr(bestOa.url_for_pdf) ?? cleanStr(hit.pdfUrl);
				const rawLanding = cleanStr(hit.url_for_landing_page) ?? cleanStr(bestOa.url_for_landing_page) ?? cleanStr(hit.url);
				const pdfUrl = directPdf ?? (rawLanding && isLikelyPdfUrl(rawLanding) ? rawLanding : undefined) ?? null;
				const landingUrl = rawLanding && rawLanding !== pdfUrl && !isLikelyPdfUrl(rawLanding) ? rawLanding : null;
				if (hits.length > 0 && isOa) {
					unpaywallOa += 1;
					for (const item of targets) {
						item.unpaywallStatus = "oa";
						if (!item.openAccessPdf && pdfUrl) item.openAccessPdf = pdfUrl;
						if (!item.oaLandingUrl && landingUrl) item.oaLandingUrl = landingUrl;
						if (!item.oaStatus && oaStatus) item.oaStatus = oaStatus;
					}
					unpaywallLogs.push({
						stage: "erişim",
						source: "unpaywall",
						query: doi,
						status: "ok",
						returned: 1,
						used: 1,
						reason: pdfUrl ? "açık erişim PDF mevcut" : "açık erişim iniş sayfası",
					});
				} else {
					unpaywallClosed += 1;
					for (const item of targets) {
						item.unpaywallStatus = "closed";
						if (!item.oaStatus && oaStatus) item.oaStatus = oaStatus;
					}
					unpaywallLogs.push({
						stage: "erişim",
						source: "unpaywall",
						query: doi,
						status: hits.length > 0 ? "ok" : "not_found",
						returned: hits.length,
						used: hits.length,
						reason: hits.length > 0 ? "kapalı erişim (OA konumu yok)" : "Unpaywall kaydı yok",
					});
				}
			} catch (error) {
				unpaywallErrors += 1;
				const message = error instanceof Error ? error.message : String(error);
				for (const item of targets) item.unpaywallStatus = "error";
				input.logReceipt({ source: "unpaywall", query: doi, status: "error", results: 0, error: message });
				unpaywallLogs.push({
					stage: "erişim",
					source: "unpaywall",
					query: doi,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 140),
				});
			}
			unpaywallDone += 1;
			emitTick(`Unpaywall · ${doi}`);
		}
	};

	const runIntegrityPipeline = async () => {
		for (let offset = 0; offset < integrityDois.length; offset += INTEGRITY_BATCH_SIZE) {
			if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const chunk = integrityDois.slice(offset, offset + INTEGRITY_BATCH_SIZE);
			const query = chunk.join(",");
			try {
				const res = await input.searchFn({ source: "integrity", query, limit: chunk.length });
				const hits = Array.isArray(res.results) ? res.results : [];
				input.logReceipt({
					source: "integrity",
					query,
					status: hits.length > 0 ? "ok" : "empty",
					results: hits.length,
				});
				for (const rawHit of hits) {
					const hit = asObj(rawHit);
					const doi = normalizeDoi(hit.doi);
					if (!doi) continue;
					const status = cleanStr(hit.status) as RecordIntegrity | undefined;
					const resolvedStatus: RecordIntegrity =
						status && status in INTEGRITY_RANK ? status : hit.isRetracted === true ? "retracted" : "unknown";
					const notices = Array.isArray(hit.notices)
						? hit.notices.map((n) => {
								const item = asObj(n);
								return {
									type: cleanStr(item.type) ?? resolvedStatus,
									...(cleanStr(item.date) ? { date: cleanStr(item.date) } : {}),
									...(cleanStr(item.noticeDoi) ? { noticeDoi: cleanStr(item.noticeDoi) } : {}),
									...(cleanStr(item.source) ? { source: cleanStr(item.source) } : {}),
								};
							})
						: [];
					for (const record of recordsByDoi.get(doi) ?? []) {
						const curRank = typeof record.integrity === "string" ? (INTEGRITY_RANK[record.integrity] ?? 0) : 0;
						if ((INTEGRITY_RANK[resolvedStatus] ?? 0) >= curRank) {
							record.integrity = resolvedStatus;
						}
						if (!Array.isArray(record.integrityNotices)) record.integrityNotices = [];
						for (const notice of notices) {
							if (!record.integrityNotices.some((item) => item.type === notice.type && item.noticeDoi === notice.noticeDoi)) {
								record.integrityNotices.push(notice);
							}
						}
					}
					integrityChecked += 1;
					if (resolvedStatus === "retracted") integrityRetracted += 1;
				}
				integrityLogs.push({
					stage: "doğrulama",
					source: "integrity",
					query: `${chunk.length} DOI (${chunk[0]}…)`,
					status: "ok",
					returned: hits.length,
					used: hits.length,
					reason: `${hits.length} DOI bütünlük durumu denetlendi`,
				});
			} catch (error) {
				integrityErrors += 1;
				const message = error instanceof Error ? error.message : String(error);
				input.logReceipt({ source: "integrity", query, status: "error", results: 0, error: message });
				integrityLogs.push({
					stage: "doğrulama",
					source: "integrity",
					query: `${chunk.length} DOI`,
					status: "error",
					returned: 0,
					used: 0,
					reason: message.slice(0, 140),
				});
			}
			integrityDone += chunk.length;
			emitTick(`Bütünlük denetimi (${integrityDone}/${integrityDois.length})`);
		}
	};

	await Promise.all([
		runArxivPipeline(),
		runScidbPipeline(),
		runUnpaywallPipeline(),
		runIntegrityPipeline(),
	]);

	input.queryLog.push(...arxivLogs, ...scidbLogs, ...unpaywallLogs, ...integrityLogs);

	return {
		uniqueDois,
		unpaywallEmail,
		arxivDoiFound,
		arxivDoiNotFound,
		arxivDoiErrors,
		scidbFound,
		scidbNotFound,
		scidbBlocked,
		scidbErrors,
		unpaywallOa,
		unpaywallClosed,
		unpaywallErrors,
		integrityChecked,
		integrityRetracted,
		integrityErrors,
	};
}
