// `katip_kimlik_uzlastir` alt modülü: tekil DOI'ler için aşamalı (Wave A: arXiv+Integrity,
// Wave B: Unpaywall+SciDB) erişim sorguları ve 40'lık eşzamanlı `integrity` denetimi.
import { normalizeArxivId, normalizeDoi, type CanonicalRecord, type QueryLogEntry, type RecordIntegrity } from "../../../scripts/lib/research/index.mjs";
import type { ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import { buildArxivNotFoundLogEntries, extractArxivIdFromRecord, type ArxivBatchLookupEntry } from "../databases/science-database-arxiv-doi.js";
import type { IntegrityParams } from "../databases/science-database-integrity.js";
import { formatSciDbBlockReason, getScidbInfraBlockInfo, isScidbInfraBlocked, markScidbInfraBlocked, SciDbBlockedError, scidbInteractiveClearanceEnabled, scidbInteractiveClearanceTimeoutMs, truncateCleanText } from "../databases/science-database-scidb.js";
import { SCIHUB_TIMEOUT_MS, sciHubFallbackEnabled } from "../databases/science-database-scihub.js";
import { readEnvFallbackValue } from "../../../dist/config/env-file.js";
import { isBiomedicalRecord, isLikelyPdfUrl, type ReconcileRecord } from "./batch-reconcile-abstracts.js";
import { clearSciDbBlockMeta, isAllMirrorsExhaustedInfraBlock, isSciDbInfraBlock, mergeCheckedDoiSets, readReturnedDoisFromResult, readSciDbErrorFlags, resolveSciDbResponseBlockMeta, setArxivFallbackMarker, type SciDbBlockMeta } from "./batch-reconcile-helpers.js";
import { computeSciDbBudgets } from "./batch-reconcile-scidb-budget.js";
export { SCIDB_COLD_FIRST_DOI_TIMEOUT_MS, SCIDB_PER_DOI_TIMEOUT_MS, SCIDB_STAGE_BUDGET_MS } from "./batch-reconcile-scidb-budget.js";

const ABORT_MESSAGE = "İşlem kullanıcı tarafından iptal edildi.";
const isAbortError = (e: unknown): boolean => Boolean(e && typeof e === "object" && ((e as { name?: unknown }).name === "AbortError" || (e instanceof Error && e.message === ABORT_MESSAGE)));

export const INTEGRITY_BATCH_SIZE = 40;
const INTEGRITY_CONCURRENCY = 2;
const UNPAYWALL_CONCURRENCY = 3;
const SCIDB_CIRCUIT_BREAKER_THRESHOLD = 3;
export const isSciDbSkippedByEnv = (): boolean => /^(?:1|true)$/i.test((readEnvFallbackValue("KATIP_SKIP_SCIDB") ?? "").trim());

const NON_ARXIV_REPO_PREFIXES = ["10.5281/zenodo.", "10.6084/", "10.17605/"] as const;
const OA_REPO_PREFIXES = ["10.48550/", "10.5281/", "10.6084/", "10.17605/"] as const;
const SCIDB_EXCLUDED_PREFIXES = ["10.48550/arxiv.", "10.5281/zenodo.", "10.6084/", "10.17605/"] as const;

export const isNonArxivRepoDoi = (doi: string): boolean => NON_ARXIV_REPO_PREFIXES.some((p) => doi.trim().toLowerCase().startsWith(p));
export const isOaRepoDoi = (doi: string): boolean => OA_REPO_PREFIXES.some((p) => doi.trim().toLowerCase().startsWith(p));
export const isScidbExcludedDoi = (doi: string): boolean => SCIDB_EXCLUDED_PREFIXES.some((p) => doi.trim().toLowerCase().startsWith(p));

const isTerminalArxivStatus = (r: CanonicalRecord): boolean => typeof r.arxivDoiStatus === "string" && r.arxivDoiStatus !== "n/a";
const isTerminalScidbStatus = (r: CanonicalRecord): boolean => typeof r.scidbStatus === "string" && r.scidbStatus !== "n/a";
const isTerminalIntegrity = (r: CanonicalRecord): boolean => typeof r.integrity === "string" && r.integrity !== "unknown";

function isTerminalUnpaywallStatus(record: CanonicalRecord, hasEmail: boolean): boolean {
	if (typeof record.unpaywallStatus !== "string" || record.unpaywallStatus === "n/a") return false;
	return !(record.unpaywallStatus === "blocked" && hasEmail);
}

export function hasAlternativeAccess(record: CanonicalRecord): boolean {
	const r = record as ReconcileRecord;
	return Boolean(r.openAccessPdf || r.oaLandingUrl || r.pmcid || r.arxivId);
}

function resolvedOaStatusValue(record: CanonicalRecord): string | null {
	const status = (record as ReconcileRecord).oaStatus;
	if (typeof status !== "string") return null;
	const clean = status.trim().toLowerCase();
	return clean.length > 0 && clean !== "unknown" ? clean : null;
}

async function raceWithBudget<T>(
	ms: number,
	run: (signal: AbortSignal) => Promise<T>,
	parentSignal?: AbortSignal,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
	if (parentSignal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	if (ms <= 0) return { timedOut: true };
	let timer: ReturnType<typeof setTimeout> | undefined;
	let didTimeout = false;
	const controller = new AbortController();
	let rejectParentAbort: ((err: Error) => void) | undefined;
	const onParentAbort = () => {
		const err = new Error("İşlem kullanıcı tarafından iptal edildi.");
		controller.abort(parentSignal?.reason ?? err);
		rejectParentAbort?.(err);
	};
	let task: Promise<T> | undefined;
	try {
		const parentAbortPromise = parentSignal
			? new Promise<never>((_resolve, reject) => {
					rejectParentAbort = reject;
					parentSignal.addEventListener("abort", onParentAbort, { once: true });
				})
			: undefined;
		const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
			timer = setTimeout(() => {
				didTimeout = true;
				resolve({ timedOut: true });
				controller.abort(new Error(`SciDB tekil DOI zaman aşımı (${ms} ms)`));
			}, ms);
		});
		task = run(controller.signal);
		const racers: Array<Promise<{ timedOut: true } | { timedOut: false; value: T }>> = [
			task.then(
				(value) => ({ timedOut: false as const, value }),
				(error) => {
					if (didTimeout) return { timedOut: true as const };
					throw error;
				},
			),
			timeoutPromise,
		];
		if (parentAbortPromise) racers.push(parentAbortPromise);
		const outcome = await Promise.race(racers);
		if (outcome.timedOut) void task.catch(() => undefined);
		return outcome;
	} catch (error) {
		if (task) void task.catch(() => undefined);
		throw error;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
	}
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
	let cursor = 0;
	const count = Math.min(Math.max(1, concurrency), items.length);
	await Promise.all(
		Array.from({ length: count }, async () => {
			while (cursor < items.length) await worker(items[cursor++]!);
		}),
	);
}

const INTEGRITY_RANK: Record<RecordIntegrity, number> = {
	unknown: 0, clean: 1, reinstated: 2, corrected: 3, expression_of_concern: 4, retracted: 5,
};

export type AccessSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;
export type ArxivBatchLookupFn = (dois: string[], options?: { openAlexCheckedDois?: ReadonlySet<string> }) => Promise<Map<string, ArxivBatchLookupEntry>>;
export type IntegrityCheckFn = (params: IntegrityParams) => Promise<Record<string, unknown>>;
export type ReceiptLogger = (entry: {
	source: string; query: string; status: "ok" | "empty" | "blocked" | "error"; results: number; channels?: string[]; error?: string;
}) => void;

export type DoiAccessProgressInfo = {
	arxivDone: number; arxivTotal: number; scidbDone: number; scidbTotal: number;
	unpaywallDone: number; unpaywallTotal: number; integrityDone: number; integrityTotal: number;
	lastDetail?: string; arxivFound: number; scidbFound: number; unpaywallOa: number; errors: number;
};

export interface DoiAccessAndIntegritySummary {
	uniqueDois: string[]; unpaywallEmail: string;
	arxivDoiFound: number; arxivDoiNotFound: number; arxivDoiErrors: number;
	scidbFound: number; scidbNotFound: number; scidbBlocked: number; scidbBudgetSkipped: number; scidbErrors: number;
	unpaywallOa: number; unpaywallClosed: number; unpaywallErrors: number;
	integrityChecked: number; integrityRetracted: number; integrityErrors: number;
}

export interface WaveASummary {
	uniqueDois: string[];
	arxivDoiFound: number; arxivDoiNotFound: number; arxivDoiErrors: number;
	integrityChecked: number; integrityRetracted: number; integrityErrors: number;
	arxivDoiMs: number; integrityMs: number;
}

export interface WaveBSummary {
	uniqueDois: string[]; unpaywallEmail: string;
	scidbFound: number; scidbNotFound: number; scidbBlocked: number; scidbBudgetSkipped: number; scidbErrors: number;
	unpaywallOa: number; unpaywallClosed: number; unpaywallErrors: number;
	unpaywallMs: number; scidbMs: number;
}

const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const cleanStr = (v: unknown): string | undefined => {
	if (typeof v !== "string") return undefined;
	const t = v.replace(/\s+/gu, " ").trim();
	return t.length > 0 ? t : undefined;
};

function groupRecordsByDoi(records: CanonicalRecord[]): Map<string, ReconcileRecord[]> {
	const map = new Map<string, ReconcileRecord[]>();
	for (const record of records) {
		if (!record.doi) continue;
		const bucket = map.get(record.doi) ?? [];
		bucket.push(record as ReconcileRecord);
		map.set(record.doi, bucket);
	}
	return map;
}

/** Faz 1 (Wave A): Bilinen DOI'ler için arXiv eşleme ve 40'lık eşzamanlı Integrity denetimi. */
export async function reconcileWaveA(input: {
	records: CanonicalRecord[];
	sequentialRecords?: CanonicalRecord[];
	attemptedArxivIds: Set<string>;
	queryLog: QueryLogEntry[];
	searchFn: AccessSearchFn;
	batchArxivLookupFn?: ArxivBatchLookupFn;
	openAlexCheckedDois?: ReadonlySet<string>;
	integrityCheckFn?: IntegrityCheckFn;
	logReceipt: ReceiptLogger;
	signal?: AbortSignal;
	beforeArxiv?: Promise<unknown>;
	onProgressTick?: (info: DoiAccessProgressInfo) => void;
}): Promise<WaveASummary> {
	if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	const recordsByDoi = groupRecordsByDoi(input.records);
	const uniqueDois = [...recordsByDoi.keys()];
	const sequentialSet = input.sequentialRecords ? new Set(input.sequentialRecords) : null;
	const sequentialDois = sequentialSet
		? uniqueDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => sequentialSet.has(item)))
		: uniqueDois;

	let arxivDoiFound = 0, arxivDoiNotFound = 0, arxivDoiErrors = 0;
	let integrityChecked = 0, integrityRetracted = 0, integrityErrors = 0;
	let arxivDone = 0, integrityDone = 0, arxivDoiMs = 0, integrityMs = 0;

	const arxivScopeDois = input.batchArxivLookupFn ? uniqueDois : sequentialDois;
	let arxivDois: string[] = [];
	const integrityDois = uniqueDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => !isTerminalIntegrity(item)));

	const emitTick = (lastDetail?: string) => {
		input.onProgressTick?.({
			arxivDone, arxivTotal: arxivDois.length, scidbDone: 0, scidbTotal: 0,
			unpaywallDone: 0, unpaywallTotal: 0, integrityDone, integrityTotal: integrityDois.length,
			lastDetail, arxivFound: arxivDoiFound, scidbFound: 0, unpaywallOa: 0, errors: arxivDoiErrors + integrityErrors,
		});
	};
	const arxivLogs: QueryLogEntry[] = [];
	const integrityLogs: QueryLogEntry[] = [];

	const runArxivPipeline = async () => {
		const beforeResult = input.beforeArxiv ? await input.beforeArxiv.catch(() => undefined) : undefined;
		const openAlexCheckedDois = mergeCheckedDoiSets(input.openAlexCheckedDois, readReturnedDoisFromResult(beforeResult));
		if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
		const start = Date.now();
		arxivDois = arxivScopeDois.filter((doi) => {
			if (isNonArxivRepoDoi(doi)) return false;
			const targets = recordsByDoi.get(doi) ?? [];
			if (targets.some((item) => Boolean(item.arxivId))) return false;
			const harvested = normalizeArxivId(targets.map(extractArxivIdFromRecord).find(Boolean));
			if (harvested) {
				for (const item of targets) { item.arxivId = harvested; item.arxivDoiStatus = "found"; item.arxivDoiErrorSource = null; setArxivFallbackMarker(item, false); }
				arxivDoiFound += 1;
				return false;
			}
			return targets.some((item) => !isTerminalArxivStatus(item));
		});
		try {
			if (arxivDois.length > 0 && input.batchArxivLookupFn) {
				let batchResults: Map<string, ArxivBatchLookupEntry>;
				try {
					batchResults = openAlexCheckedDois
						? await input.batchArxivLookupFn(arxivDois, { openAlexCheckedDois })
						: await input.batchArxivLookupFn(arxivDois);
				} catch (error) {
					if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
					const msg = error instanceof Error ? error.message : String(error);
					batchResults = new Map(arxivDois.map((doi) => [doi, { status: "error" as const, method: "semanticscholar-batch" as const, error: msg }]));
				}
				let firstBatchError: string | undefined;
				let batchErrorSource = "semanticscholar-batch";
				let arxivNotFoundS2 = 0, arxivNotFoundOa = 0;
				const batchErrorGroups = new Map<string, { source: string; reason: string; dois: string[] }>();
				for (const doi of arxivDois) {
					if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
					const targets = recordsByDoi.get(doi) ?? [];
					const entry = batchResults.get(doi);
					if (entry?.status === "found" && entry.arxivId) {
						arxivDoiFound += 1;
						const resolvedArxivId = normalizeArxivId(entry.arxivId);
						const isOaFallback = entry.method === "openalex-batch" || entry.fallbackFrom === "semanticscholar-batch";
						for (const item of targets) {
							item.arxivDoiStatus = "found";
							item.arxivDoiErrorSource = null;
							setArxivFallbackMarker(item, isOaFallback);
							if (!item.arxivId && resolvedArxivId) item.arxivId = resolvedArxivId;
						}
						arxivLogs.push({ stage: "kimlik", source: "arxiv", query: doi, status: "ok", returned: 1, used: 1, reason: `DOI→arXiv toplu eşleşti (${resolvedArxivId ?? entry.arxivId})`, effectiveSource: entry.method });
					} else if (entry?.status === "error") {
						arxivDoiErrors += 1;
						const msg = entry.error ?? "Semantic Scholar toplu arXiv çözümleme hatası";
						const errSource = entry.method === "arxiv-doi" ? "arxiv" : (entry.method ?? "semanticscholar-batch");
						const reason = msg.slice(0, 140);
						if (!firstBatchError) { firstBatchError = msg; batchErrorSource = errSource; }
						for (const item of targets) {
							item.arxivDoiStatus = "error";
							item.arxivDoiErrorSource = errSource;
							setArxivFallbackMarker(item, false);
						}
						const groupKey = `${errSource}\0${reason}`;
						const existing = batchErrorGroups.get(groupKey);
						if (existing) existing.dois.push(doi);
						else batchErrorGroups.set(groupKey, { source: errSource, reason, dois: [doi] });
					} else {
						arxivDoiNotFound += 1;
						const isOaFallback = entry?.method === "openalex-batch" || entry?.fallbackFrom === "semanticscholar-batch";
						if (isOaFallback) arxivNotFoundOa += 1;
						else arxivNotFoundS2 += 1;
						for (const item of targets) {
							item.arxivDoiStatus = "not_found";
							item.arxivDoiErrorSource = null;
							setArxivFallbackMarker(item, isOaFallback);
						}
					}
					arxivDone += 1;
				}
				for (const group of batchErrorGroups.values()) {
					const count = group.dois.length;
					const label = group.source === "semanticscholar-batch" ? "Semantic Scholar" : group.source;
					arxivLogs.push({ stage: "kimlik", source: group.source, query: count === 1 ? group.dois[0]! : `${count} DOI (toplu ${label})`, status: "error", returned: 0, used: 0, reason: count === 1 ? group.reason : `${count}× ${group.reason}`.slice(0, 180), effectiveSource: group.source });
				}
				arxivLogs.push(...buildArxivNotFoundLogEntries({ s2: arxivNotFoundS2, openAlex: arxivNotFoundOa }));
				const allBatchErrors = arxivDoiErrors > 0 && arxivDoiErrors === arxivDois.length;
				const majorityBatchErrors = arxivDoiErrors > 0 && arxivDoiErrors > (arxivDoiFound + arxivDoiNotFound);
				const reportBatchError = allBatchErrors || majorityBatchErrors;
				input.logReceipt({
					source: reportBatchError ? batchErrorSource : "arxiv",
					query: `${arxivDois.length} DOI (toplu)`,
					status: reportBatchError ? "error" : arxivDoiFound > 0 ? "ok" : "empty",
					results: arxivDoiFound,
					channels: reportBatchError ? [batchErrorSource] : ["arxiv"],
					...(reportBatchError && firstBatchError ? { error: firstBatchError } : {}),
				});
				emitTick(`arXiv toplu (${arxivDois.length} DOI)`);
				return;
			}
			for (const doi of arxivDois) {
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const targets = recordsByDoi.get(doi) ?? [];
				try {
					const res = await input.searchFn({ source: "arxiv", query: doi, limit: 1, ...(input.signal ? { signal: input.signal } : {}) });
					if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
					const hits = Array.isArray(res.results) ? res.results : [];
					const effectiveSource = typeof res.source === "string" && res.source ? res.source : "arxiv";
					input.logReceipt({ source: "arxiv", query: doi, status: hits.length > 0 ? "ok" : "empty", results: hits.length, channels: [effectiveSource] });
					if (hits.length > 0) {
						arxivDoiFound += 1;
						const hit = asObj(hits[0]);
						const resolvedArxivId = normalizeArxivId(hit.arxiv_id ?? hit.arxivId ?? hit.id_versioned);
						for (const item of targets) {
							item.arxivDoiStatus = "found";
							item.arxivDoiErrorSource = null;
							setArxivFallbackMarker(item, false);
							if (!item.arxivId && resolvedArxivId) item.arxivId = resolvedArxivId;
						}
						arxivLogs.push({ stage: "kimlik", source: "arxiv", query: doi, status: "ok", returned: hits.length, used: 1, reason: resolvedArxivId ? `DOI→arXiv eşleşti (${resolvedArxivId})` : "arXiv kaydı bulundu", ...(effectiveSource !== "arxiv" ? { effectiveSource } : {}) });
					} else {
						arxivDoiNotFound += 1;
						for (const item of targets) { item.arxivDoiStatus = "not_found"; item.arxivDoiErrorSource = null; setArxivFallbackMarker(item, false); }
						arxivLogs.push({ stage: "kimlik", source: "arxiv", query: doi, status: "not_found", returned: 0, used: 0, reason: "DOI→arXiv eşlemesi bulunamadı", ...(effectiveSource !== "arxiv" ? { effectiveSource } : {}) });
					}
				} catch (error) {
					if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
					arxivDoiErrors += 1;
					const message = error instanceof Error ? error.message : String(error);
					for (const item of targets) item.arxivDoiStatus = "error";
					input.logReceipt({ source: "arxiv", query: doi, status: "error", results: 0, error: message });
					arxivLogs.push({ stage: "kimlik", source: "arxiv", query: doi, status: "error", returned: 0, used: 0, reason: message.slice(0, 140) });
				}
				arxivDone += 1;
				emitTick(`arXiv · ${doi}`);
			}
		} finally {
			arxivDoiMs = Date.now() - start;
		}
	};

	const runIntegrityPipeline = async () => {
		const start = Date.now();
		try {
			const chunks: string[][] = [];
			for (let offset = 0; offset < integrityDois.length; offset += INTEGRITY_BATCH_SIZE) {
				chunks.push(integrityDois.slice(offset, offset + INTEGRITY_BATCH_SIZE));
			}
			await runPool(chunks, INTEGRITY_CONCURRENCY, async (chunk) => {
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const query = chunk.join(",");
				const biomedicalDois = new Set<string>();
				for (const doi of chunk) {
					if ((recordsByDoi.get(doi) ?? []).some(isBiomedicalRecord)) biomedicalDois.add(doi.toLowerCase());
				}
				try {
					const res = input.integrityCheckFn
						? await input.integrityCheckFn({ query, limit: chunk.length, biomedicalDois, allowAllUnknown: true, ...(input.signal ? { signal: input.signal } : {}) })
						: await input.searchFn({ source: "integrity", query, limit: chunk.length, ...(input.signal ? { signal: input.signal } : {}) });
					if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
					const hits = Array.isArray(res.results) ? res.results : [];
					input.logReceipt({ source: "integrity", query, status: hits.length > 0 ? "ok" : "empty", results: hits.length });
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
							if ((INTEGRITY_RANK[resolvedStatus] ?? 0) >= curRank) record.integrity = resolvedStatus;
							(record as ReconcileRecord & { integrityChecked?: boolean }).integrityChecked = true;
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
					integrityLogs.push({ stage: "doğrulama", source: "integrity", query: `${chunk.length} DOI (${chunk[0]}…)`, status: "ok", returned: hits.length, used: hits.length, reason: `${hits.length} DOI bütünlük durumu denetlendi` });
				} catch (error) {
					if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
					integrityErrors += 1;
					const message = error instanceof Error ? error.message : String(error);
					input.logReceipt({ source: "integrity", query, status: "error", results: 0, error: message });
					integrityLogs.push({ stage: "doğrulama", source: "integrity", query: `${chunk.length} DOI`, status: "error", returned: 0, used: 0, reason: message.slice(0, 140) });
				}
				integrityDone += chunk.length;
				emitTick(`Bütünlük denetimi (${integrityDone}/${integrityDois.length})`);
			});
		} finally {
			integrityMs = Date.now() - start;
		}
	};

	await Promise.all([runArxivPipeline(), runIntegrityPipeline()]);
	input.queryLog.push(...arxivLogs, ...integrityLogs);
	return { uniqueDois, arxivDoiFound, arxivDoiNotFound, arxivDoiErrors, integrityChecked, integrityRetracted, integrityErrors, arxivDoiMs, integrityMs };
}

/** Faz 2 (Wave B): OpenAlex sonrası eşzamanlı Unpaywall (3 işçi) + zaman bütçeli SciDB. */
export async function reconcileWaveB(input: {
	records: CanonicalRecord[];
	sequentialRecords?: CanonicalRecord[];
	skipSciDb?: boolean;
	unpaywallEmail?: string | null;
	scidbBudgetMs?: number;
	scidbPerDoiTimeoutMs?: number;
	scidbColdFirstDoiTimeoutMs?: number;
	isScidbInfraBlockedFn?: () => boolean;
	queryLog: QueryLogEntry[];
	searchFn: AccessSearchFn;
	logReceipt: ReceiptLogger;
	signal?: AbortSignal;
	onProgressTick?: (info: DoiAccessProgressInfo) => void;
}): Promise<WaveBSummary> {
	if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	const recordsByDoi = groupRecordsByDoi(input.records);
	const uniqueDois = [...recordsByDoi.keys()];
	const sequentialSet = input.sequentialRecords ? new Set(input.sequentialRecords) : null;
	const sequentialDois = sequentialSet
		? uniqueDois.filter((doi) => (recordsByDoi.get(doi) ?? []).some((item) => sequentialSet.has(item)))
		: uniqueDois;

	let scidbFound = 0, scidbNotFound = 0, scidbBlocked = 0, scidbBudgetSkipped = 0, scidbErrors = 0;
	let unpaywallOa = 0, unpaywallClosed = 0, unpaywallErrors = 0;
	let scidbDone = 0, unpaywallDone = 0, unpaywallMs = 0, scidbMs = 0;

	const unpaywallEmail =
		input.unpaywallEmail !== undefined ? (input.unpaywallEmail ?? "").trim() : (readEnvFallbackValue("UNPAYWALL_EMAIL") ?? "").trim();
	const isInfraBlocked = input.isScidbInfraBlockedFn ?? isScidbInfraBlocked;
	// İnteraktif DDoS-Guard çözümü için ek süre payı; insan beklemesi yalnızca manuel kontrol tetiklenince yaşanır.
	const interactiveHeadroomMs = scidbInteractiveClearanceEnabled() ? scidbInteractiveClearanceTimeoutMs() + 90_000 : 0;
	// Sci-Hub 6 sn + SciDB 8 sn, 8 sn'lik sıcak DOI bütçesini aşmasın diye her DOI'ye ek pay.
	const sciHubHeadroomMs = sciHubFallbackEnabled() ? SCIHUB_TIMEOUT_MS + 2_000 : 0;
	const { scidbBudgetMs, warmPerDoiTimeoutMs, coldFirstDoiTimeoutMs, stageHeadroomMs } = computeSciDbBudgets(input, {
		interactiveHeadroomMs,
		sciHubHeadroomMs,
		sciHubEnabled: sciHubFallbackEnabled(),
	});

	const skipSciDb = Boolean(input.skipSciDb) || isSciDbSkippedByEnv();
	let scidbDois: string[] = [];

	const unpaywallDois: string[] = [];
	const preResolvedUnpaywall: Array<{ status: "oa" | "closed"; targets: ReconcileRecord[] }> = [];
	if (unpaywallEmail) {
		for (const doi of sequentialDois) {
			const targets = recordsByDoi.get(doi) ?? [];
			if (!targets.some((item) => !isTerminalUnpaywallStatus(item, true))) continue;
			if (isOaRepoDoi(doi)) {
				preResolvedUnpaywall.push({ status: "oa", targets });
				continue;
			}
			const hasDirectOa = targets.some((item) => Boolean(item.openAccessPdf || item.pmcid));
			const resolvedStatuses = targets.map(resolvedOaStatusValue).filter((s): s is string => s !== null);
			const isOpenStatus = resolvedStatuses.some((s) => s !== "closed");
			if (hasDirectOa || (resolvedStatuses.length > 0 && (!isOpenStatus || targets.some(hasAlternativeAccess)))) {
				preResolvedUnpaywall.push({ status: hasDirectOa || isOpenStatus ? "oa" : "closed", targets });
				continue;
			}
			unpaywallDois.push(doi);
		}
	}

	const emitTick = (lastDetail?: string) => {
		input.onProgressTick?.({
			arxivDone: 0, arxivTotal: 0, scidbDone, scidbTotal: scidbDois.length,
			unpaywallDone, unpaywallTotal: unpaywallDois.length, integrityDone: 0, integrityTotal: 0,
			lastDetail, arxivFound: 0, scidbFound, unpaywallOa, errors: scidbErrors + unpaywallErrors,
		});
	};
	const scidbLogs: QueryLogEntry[] = [];
	const unpaywallLogs: QueryLogEntry[] = [];

	const markRemainingScidbBlocked = (
		startIdx: number,
		reason: string,
		tickLabel: string,
		skipReason: "circuit_breaker" | "budget_timeout" = "circuit_breaker",
		blockInfo?: SciDbBlockMeta | null,
	) => {
		const remaining = scidbDois.length - startIdx;
		if (remaining <= 0) return;
		for (let restIdx = startIdx; restIdx < scidbDois.length; restIdx += 1) {
			scidbBlocked += 1;
			if (skipReason === "budget_timeout") scidbBudgetSkipped += 1;
			scidbDone += 1;
			for (const item of recordsByDoi.get(scidbDois[restIdx]!) ?? []) {
				item.scidbStatus = "blocked";
				item.scidbSkipReason = skipReason;
				if (skipReason === "circuit_breaker" && blockInfo) { item.scidbBlockCategory = blockInfo.category; item.scidbBlockReason = blockInfo.label; }
				else if (skipReason === "budget_timeout") { if (item.scidbBlockCategory != null) item.scidbBlockCategory = null; if (item.scidbBlockReason != null) item.scidbBlockReason = null; }
			}
		}
		input.logReceipt({ source: "scidb", query: `${remaining} kalan DOI`, status: "blocked", results: 0, error: reason });
		scidbLogs.push({ stage: "erişim", source: "scidb", query: `${remaining} kalan DOI`, status: "blocked", returned: 0, used: 0, reason });
		emitTick(tickLabel);
	};

	const runScidbPipeline = async () => {
		const start = Date.now();
		try {
			scidbDois = skipSciDb ? [] : sequentialDois.filter((doi) => {
				if (isScidbExcludedDoi(doi)) return false;
				const targets = recordsByDoi.get(doi) ?? [];
				return targets.some((item) => !isTerminalScidbStatus(item)) && !targets.some(hasAlternativeAccess);
			});
			if (scidbDois.length === 0) return;
			// Her DOI'nin Sci-Hub payı kadar ek süre; çağıran açık bütçe verdiyse dokunulmaz.
			const stageBudgetMs = scidbBudgetMs + scidbDois.length * stageHeadroomMs;
			let lastBlockInfo: SciDbBlockMeta | null = null;
			const resolveBlockMeta = (): SciDbBlockMeta => {
				const active = input.isScidbInfraBlockedFn ? null : getScidbInfraBlockInfo();
				return active && active.category !== "unknown"
					? { category: active.category, label: active.label }
					: (lastBlockInfo ?? (active ? { category: active.category, label: active.label } : { category: "unknown", label: "altyapı/ağ engeli" }));
			};
			if (isInfraBlocked()) {
				const info = resolveBlockMeta();
				markRemainingScidbBlocked(0, `devre kesici: ${info.label} etkin olduğundan ${scidbDois.length} DOI atlandı`, `SciDB devre kesici (${scidbDois.length} DOI atlandı)`, "circuit_breaker", info);
				return;
			}
			const deadline = start + stageBudgetMs;
			let consecutiveInfraBlocks = 0, consecutiveTimeouts = 0, coldAttemptUsed = false, scidbHadSuccess = false;
			for (let idx = 0; idx < scidbDois.length; idx += 1) {
				const doi = scidbDois[idx]!;
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const targets = recordsByDoi.get(doi) ?? [];
				if (targets.some(hasAlternativeAccess)) { scidbDone += 1; continue; }
				if (isInfraBlocked() || consecutiveInfraBlocks >= SCIDB_CIRCUIT_BREAKER_THRESHOLD) {
					const remaining = scidbDois.length - idx;
					const info = resolveBlockMeta();
					markRemainingScidbBlocked(idx, `devre kesici: ${info.label} sonrası kalan ${remaining} DOI atlandı`, `SciDB devre kesici (${remaining} DOI atlandı)`, "circuit_breaker", info);
					break;
				}
				const remainingBudget = deadline - Date.now();
				if (remainingBudget <= 0) {
					const remaining = scidbDois.length - idx;
					markRemainingScidbBlocked(idx, `SciDB aşama zaman bütçesi (${stageBudgetMs} ms) doldu; kalan ${remaining} DOI atlandı`, `SciDB bütçe doldu (${remaining} DOI atlandı)`, "budget_timeout");
					break;
				}
				try {
					const perDoiTimeoutMs = coldAttemptUsed ? warmPerDoiTimeoutMs : coldFirstDoiTimeoutMs;
					coldAttemptUsed = true;
					const callBudget = Math.min(remainingBudget, perDoiTimeoutMs);
					const outcome = await raceWithBudget(
						callBudget,
						(doiSignal) => input.searchFn({ source: "scidb", query: doi, limit: 1, signal: doiSignal }),
						input.signal,
					);
					if (outcome.timedOut) {
						if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
						const stageBudgetExhausted = deadline - Date.now() <= 0 || callBudget === remainingBudget;
						const timeoutLimit = scidbHadSuccess ? 2 : 1;
						const wouldTripBreaker = consecutiveTimeouts + 1 >= timeoutLimit || consecutiveInfraBlocks + 1 >= SCIDB_CIRCUIT_BREAKER_THRESHOLD;
						const hitPerDoiTimeout = callBudget >= perDoiTimeoutMs || (wouldTripBreaker && callBudget >= perDoiTimeoutMs * 0.5);
						if (stageBudgetExhausted && !hitPerDoiTimeout) {
							const remaining = scidbDois.length - idx;
							markRemainingScidbBlocked(idx, `SciDB aşama zaman bütçesi (${stageBudgetMs} ms) doldu; kalan ${remaining} DOI atlandı`, `SciDB bütçe doldu (${remaining} DOI atlandı)`, "budget_timeout");
							break;
						}
						scidbErrors += 1;
						consecutiveTimeouts += 1;
						consecutiveInfraBlocks += 1;
						const timeoutMsg = `SciDB tekil DOI zaman aşımı (${callBudget} ms)`;
						const tripsBreaker = consecutiveTimeouts >= timeoutLimit || consecutiveInfraBlocks >= SCIDB_CIRCUIT_BREAKER_THRESHOLD;
						const timeoutMeta: SciDbBlockMeta = { category: "timeout", label: "zaman aşımı" };
						for (const item of targets) {
							item.scidbStatus = "error";
							clearSciDbBlockMeta(item);
							if (tripsBreaker) { item.scidbBlockCategory = timeoutMeta.category; item.scidbBlockReason = timeoutMeta.label; }
						}
						input.logReceipt({ source: "scidb", query: doi, status: "error", results: 0, error: timeoutMsg });
						scidbLogs.push({ stage: "erişim", source: "scidb", query: doi, status: "error", returned: 0, used: 0, reason: timeoutMsg });
						scidbDone += 1;
						emitTick(`SciDB · ${doi}`);
						if (tripsBreaker) {
							lastBlockInfo = timeoutMeta;
							if (!isInfraBlocked()) markScidbInfraBlocked(`devre kesici: ${scidbHadSuccess ? `art arda ${consecutiveTimeouts}` : "ilk soğuk"} SciDB zaman aşımı (${timeoutMsg})`);
							const remaining = scidbDois.length - (idx + 1);
							if (remaining > 0) markRemainingScidbBlocked(idx + 1, `devre kesici: zaman aşımı sonrası kalan ${remaining} DOI atlandı`, `SciDB devre kesici (${remaining} DOI atlandı)`, "circuit_breaker", timeoutMeta);
							break;
						}
						if (stageBudgetExhausted) {
							const remaining = scidbDois.length - (idx + 1);
							if (remaining > 0) markRemainingScidbBlocked(idx + 1, `SciDB aşama zaman bütçesi (${stageBudgetMs} ms) doldu; kalan ${remaining} DOI atlandı`, `SciDB bütçe doldu (${remaining} DOI atlandı)`, "budget_timeout");
							break;
						}
						continue;
					}
					const res = outcome.value;
					if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
					if (res.infraBlocked === true || res.status === "blocked") {
						const info = resolveSciDbResponseBlockMeta(res, resolveBlockMeta());
						lastBlockInfo = info;
						markRemainingScidbBlocked(idx, `devre kesici: ${info.label} nedeniyle kalan ${scidbDois.length - idx} DOI atlandı`, `SciDB devre kesici (${scidbDois.length - idx} DOI atlandı)`, "circuit_breaker", info);
						break;
					}
					consecutiveInfraBlocks = 0;
					consecutiveTimeouts = 0;
					scidbHadSuccess = true;
					const hits = Array.isArray(res.results) ? res.results : [];
					const isDirectHit = res.mode === "doi" && hits.length > 0 && res.doiNotInSciDb !== true;
					input.logReceipt({ source: "scidb", query: doi, status: isDirectHit ? "ok" : "empty", results: isDirectHit ? hits.length : 0 });
					if (isDirectHit) {
						scidbFound += 1;
						const viaSciHub = asObj(res.provenance).resolvedVia === "sci-hub", hit = asObj(hits[0]);
						const downloadUrl = cleanStr(hit.downloadUrl), recordUrl = cleanStr(hit.recordUrl), rawUrl = cleanStr(hit.url);
						const verifiedPdf =
							cleanStr(hit.pdfUrl) ??
							(downloadUrl && isLikelyPdfUrl(downloadUrl) ? downloadUrl : undefined) ??
							(recordUrl && isLikelyPdfUrl(recordUrl) ? recordUrl : undefined) ??
							(rawUrl && isLikelyPdfUrl(rawUrl) ? rawUrl : undefined) ?? null;
						const landingUrl = cleanStr(hit.sciDbUrl) ?? cleanStr(hit.scidbUrl) ?? recordUrl ?? rawUrl ?? downloadUrl ?? null;
						for (const item of targets) {
							item.scidbStatus = "found";
							clearSciDbBlockMeta(item);
							if (!item.scidbPdf && verifiedPdf) item.scidbPdf = verifiedPdf;
							if (landingUrl && landingUrl !== verifiedPdf) {
								if (!item.scidbUrl) item.scidbUrl = landingUrl;
								if (!verifiedPdf && !item.oaLandingUrl) item.oaLandingUrl = landingUrl;
							}
						}
						scidbLogs.push({ stage: "erişim", source: "scidb", query: doi, status: "ok", returned: hits.length, used: 1, reason: verifiedPdf ? (viaSciHub ? "PDF konumu Sci-Hub/Sci-Net yedeğinden çözüldü" : "PDF konumu çözüldü") : "SciDB iniş sayfası kaydedildi (doğrulanmış PDF yok)" });
					} else {
						scidbNotFound += 1;
						for (const item of targets) { item.scidbStatus = "not_found"; clearSciDbBlockMeta(item); }
						scidbLogs.push({ stage: "erişim", source: "scidb", query: doi, status: "not_found", returned: 0, used: 0, reason: res.doiNotInSciDb === true ? "doiNotInSciDb (SciDB arşivinde yok)" : "arşivde bulunamadı" });
					}
				} catch (error) {
					if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
					scidbErrors += 1;
					const message = error instanceof Error ? error.message : String(error);
					const flags = readSciDbErrorFlags(error);
					const isExhausted = isAllMirrorsExhaustedInfraBlock(error);
					const isExplicitBlock = error instanceof SciDbBlockedError || isExhausted || isInfraBlocked();
					const formatted = isExplicitBlock || isSciDbInfraBlock(error) ? formatSciDbBlockReason(error) : null;
					consecutiveTimeouts = 0;
					if (isExhausted) {
						if (!(flags.allMirrorsExhausted === true && flags.infraBlocked === false) && !isInfraBlocked()) {
							markScidbInfraBlocked(formatted?.shortReason || message);
						}
						consecutiveInfraBlocks = SCIDB_CIRCUIT_BREAKER_THRESHOLD;
					} else if (isInfraBlocked()) {
						consecutiveInfraBlocks = SCIDB_CIRCUIT_BREAKER_THRESHOLD;
					} else if (isSciDbInfraBlock(error)) {
						consecutiveInfraBlocks += 1;
					} else {
						consecutiveInfraBlocks = 0;
					}
					if (formatted) lastBlockInfo = { category: formatted.category, label: formatted.label };
					const recordAsBlock = Boolean(formatted && (isExplicitBlock || consecutiveInfraBlocks >= SCIDB_CIRCUIT_BREAKER_THRESHOLD));
					for (const item of targets) {
						item.scidbStatus = "error";
						clearSciDbBlockMeta(item);
						if (recordAsBlock && formatted) { item.scidbBlockCategory = formatted.category; item.scidbBlockReason = formatted.label; }
					}
					input.logReceipt({ source: "scidb", query: doi, status: "error", results: 0, error: message });
					scidbLogs.push({ stage: "erişim", source: "scidb", query: doi, status: "error", returned: 0, used: 0, reason: truncateCleanText(message, 280) });
				}
				scidbDone += 1;
				emitTick(`SciDB · ${doi}`);
			}
		} finally {
			scidbMs = Date.now() - start;
		}
	};

	const runUnpaywallPipeline = async () => {
		const start = Date.now();
		try {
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
					unpaywallLogs.push({ stage: "erişim", source: "unpaywall", query: `${newlyBlockedCount} tekil DOI`, status: "blocked", returned: 0, used: 0, reason: "UNPAYWALL_EMAIL ayarlanmamış" });
				}
				return;
			}
			for (const entry of preResolvedUnpaywall) {
				if (entry.status === "oa") unpaywallOa += 1;
				else unpaywallClosed += 1;
				for (const item of entry.targets) {
					if (!isTerminalUnpaywallStatus(item, true)) item.unpaywallStatus = entry.status;
				}
			}
			await runPool(unpaywallDois, UNPAYWALL_CONCURRENCY, async (doi) => {
				if (input.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const targets = recordsByDoi.get(doi) ?? [];
				try {
					const res = await input.searchFn({ source: "unpaywall", query: doi, limit: 1, ...(input.signal ? { signal: input.signal } : {}) });
					if (input.signal?.aborted) throw new Error(ABORT_MESSAGE);
					const hits = Array.isArray(res.results) ? res.results : [];
					input.logReceipt({ source: "unpaywall", query: doi, status: hits.length > 0 ? "ok" : "empty", results: hits.length });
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
						unpaywallLogs.push({ stage: "erişim", source: "unpaywall", query: doi, status: "ok", returned: 1, used: 1, reason: pdfUrl ? "açık erişim PDF mevcut" : "açık erişim iniş sayfası" });
					} else {
						unpaywallClosed += 1;
						for (const item of targets) {
							item.unpaywallStatus = "closed";
							if (!item.oaStatus && oaStatus) item.oaStatus = oaStatus;
						}
						unpaywallLogs.push({ stage: "erişim", source: "unpaywall", query: doi, status: hits.length > 0 ? "ok" : "not_found", returned: hits.length, used: hits.length, reason: hits.length > 0 ? "kapalı erişim (OA konumu yok)" : "Unpaywall kaydı yok" });
					}
				} catch (error) {
					if (input.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
					unpaywallErrors += 1;
					const message = error instanceof Error ? error.message : String(error);
					for (const item of targets) item.unpaywallStatus = "error";
					input.logReceipt({ source: "unpaywall", query: doi, status: "error", results: 0, error: message });
					unpaywallLogs.push({ stage: "erişim", source: "unpaywall", query: doi, status: "error", returned: 0, used: 0, reason: message.slice(0, 140) });
				}
				unpaywallDone += 1;
				emitTick(`Unpaywall · ${doi}`);
			});
		} finally {
			unpaywallMs = Date.now() - start;
		}
	};

	await runUnpaywallPipeline();
	await runScidbPipeline();
	input.queryLog.push(...scidbLogs, ...unpaywallLogs);
	return { uniqueDois, unpaywallEmail, scidbFound, scidbNotFound, scidbBlocked, scidbBudgetSkipped, scidbErrors, unpaywallOa, unpaywallClosed, unpaywallErrors, unpaywallMs, scidbMs };
}

/** Geriye dönük uyumlu tek çağrı: Wave A ve Wave B'yi paralel yürütür ve özetleri birleştirir. */
export async function reconcileDoiAccessAndIntegrity(input: {
	records: CanonicalRecord[]; sequentialRecords?: CanonicalRecord[]; attemptedArxivIds: Set<string>;
	skipSciDb?: boolean; unpaywallEmail?: string | null;
	scidbBudgetMs?: number; scidbPerDoiTimeoutMs?: number; scidbColdFirstDoiTimeoutMs?: number;
	isScidbInfraBlockedFn?: () => boolean; queryLog: QueryLogEntry[]; searchFn: AccessSearchFn;
	batchArxivLookupFn?: ArxivBatchLookupFn; openAlexCheckedDois?: ReadonlySet<string>;
	integrityCheckFn?: IntegrityCheckFn; logReceipt: ReceiptLogger; signal?: AbortSignal;
	onProgressTick?: (info: DoiAccessProgressInfo) => void;
}): Promise<DoiAccessAndIntegritySummary> {
	const [waveA, waveB] = await Promise.all([reconcileWaveA(input), reconcileWaveB(input)]);
	return {
		uniqueDois: waveA.uniqueDois, unpaywallEmail: waveB.unpaywallEmail,
		arxivDoiFound: waveA.arxivDoiFound, arxivDoiNotFound: waveA.arxivDoiNotFound, arxivDoiErrors: waveA.arxivDoiErrors,
		scidbFound: waveB.scidbFound, scidbNotFound: waveB.scidbNotFound, scidbBlocked: waveB.scidbBlocked, scidbBudgetSkipped: waveB.scidbBudgetSkipped, scidbErrors: waveB.scidbErrors,
		unpaywallOa: waveB.unpaywallOa, unpaywallClosed: waveB.unpaywallClosed, unpaywallErrors: waveB.unpaywallErrors,
		integrityChecked: waveA.integrityChecked, integrityRetracted: waveA.integrityRetracted, integrityErrors: waveA.integrityErrors,
	};
}
