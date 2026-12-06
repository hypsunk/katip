// `katip_kimlik_uzlastir` — tüm tekil kayıtlar için deterministik kimlik,
// DOI çözümleme, arXiv/SciDB/Unpaywall erişim ve integrity (bütünlük) uzlaştırması.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { isLoggedIn as isAlphaLoggedIn } from "@companion-ai/alpha-hub/lib/auth";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	INVENTORY_SCHEMA_VERSION, activeResearchRun, dedupeCanonicalRecords, extractCanonicalRow,
	normalizeResearchSlug, normalizeTitle, parseTolerantJson, readChannelReceipts, readJsonFile,
	recordChannelReceipt, resolveWorkspacePath, resolveWorkspaceRoot, writeFileAtomicSync,
	type CanonicalRecord, type CanonicalStudyDesign, type ChannelStat, type QueryLogEntry,
	type RecordIntegrity, type ResearchInventory,
} from "../../../scripts/lib/research/index.mjs";
import { rankDiscoveryRecords } from "./batch-discovery-ranker.js";
import type { PmcFullTextLinks } from "./batch-doi-enrich.js";
import type { ArxivBatchLookupFn, DoiAccessProgressInfo, IntegrityCheckFn } from "./batch-reconcile-access.js";
import type { OpenAlexBatchLookupFn } from "./batch-reconcile-abstracts.js";
import { isCitationLookupCandidate, resolveArxivIdsFromRecords, resolveMissingDoisByCitation } from "./batch-reconcile-citation.js";
import { hydratePreprintAndAuthorMetadata, reconcilePreprintsAndAuthors } from "./batch-reconcile-preprints.js";
import { scienceDatabaseSearch, type ScienceDatabaseSearchParams } from "../databases/science-databases.js";
import { getSessionResearchBinding, setSessionResearchBinding } from "./research-session-state.js";
import { createToolProgressReporter, type ToolProgressReporter } from "../ui/tool-progress.js";

const DEFAULT_MAX_SEQUENTIAL_CANDIDATES = 60;
export const INLINE_NDJSON_MAX_RECORDS = 25;
export const INLINE_ABSTRACT_MAX_CHARS = 220;
export const INLINE_SUMMARY_MAX_BYTES = 14 * 1024;

export type ReconcileSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;

export interface ExtraAcademicRecord {
	title: string;
	authors?: string[];
	year?: number;
	venue?: string;
	doi?: string;
	arxivId?: string;
	pmid?: string;
	pmcid?: string;
	url?: string;
	abstract?: string;
	oaStatus?: string;
	openAccessPdf?: string;
	source?: "web_search" | "alpha_search";
	[key: string]: unknown;
}

export interface BatchReconcileInput {
	workspace: string;
	slug: string;
	extraRecords?: ExtraAcademicRecord[];
	recordIds?: string[];
	maxSequentialCandidates?: number;
	runId?: string;
	skipSciDb?: boolean;
}

export type FullTextSource = "open_access_pdf" | "pmc" | "arxiv_html" | "scidb";

export interface BatchReconcileResult {
	inventoryPath: string;
	ndjsonPath: string;
	inventory: ResearchInventory;
	summaryText: string;
	stageTimingsMs: Record<string, number>;
	compactRecords: Array<{
		recordId: string;
		title: string;
		authors: string[];
		year: number | null;
		venue: string | null;
		doi: string | null;
		arxivId: string | null;
		pmid: string | null;
		pmcid: string | null;
		url: string | null;
		openAccessPdf: string | null;
		oaLandingUrl: string | null;
		scidbPdf: string | null;
		citationCount: number | null;
		referencedWorksCount: number | null;
		studyDesign: CanonicalStudyDesign | null;
		isPreprint: boolean;
		oaStatus: string | null;
		fullTextUrl: string | null;
		fullTextSource: FullTextSource | null;
		pmcLinks: PmcFullTextLinks | null;
		sources: string[];
		integrity: RecordIntegrity;
		abstractSnippet: string | null;
	}>;
}

function normalizeSlug(raw: string): string {
	const folded = normalizeResearchSlug(raw, 5);
	if (!folded || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(folded)) {
		throw new Error(`Geçersiz araştırma slug'ı: "${raw}".`);
	}
	return folded;
}

function shortAbstract(text: string | null, maxChars = 900): string | null {
	if (!text) return null;
	return text.length <= maxChars ? text : `${text.slice(0, maxChars).trimEnd()}…`;
}

function recordIdentityKeys(record: CanonicalRecord): string[] {
	const keys: string[] = [];
	if (record.doi) keys.push(`doi:${record.doi.toLowerCase()}`);
	if (record.arxivId) keys.push(`arxiv:${record.arxivId.toLowerCase()}`);
	if (record.pmid) keys.push(`pmid:${record.pmid}`);
	if (record.pmcid) keys.push(`pmcid:${record.pmcid.toUpperCase()}`);
	const normTitle = normalizeTitle(record.title);
	if (normTitle) keys.push(`title:${normTitle}`);
	return keys;
}

const isAlphaAvailable = (): boolean => { try { return isAlphaLoggedIn(); } catch { return false; } };

export function resolveFullTextAccess(record: CanonicalRecord): {
	fullTextUrl: string | null;
	fullTextSource: FullTextSource | null;
} {
	if (record.pmcid) return { fullTextUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${record.pmcid}/`, fullTextSource: "pmc" };
	if (record.openAccessPdf) return { fullTextUrl: record.openAccessPdf, fullTextSource: "open_access_pdf" };
	if (record.arxivId) return { fullTextUrl: `https://arxiv.org/html/${record.arxivId}`, fullTextSource: "arxiv_html" };
	if (record.scidbPdf) return { fullTextUrl: record.scidbPdf, fullTextSource: "scidb" };
	return { fullTextUrl: null, fullTextSource: null };
}

function matchesKeySet(record: CanonicalRecord, keySet: Set<string>): boolean {
	if (keySet.size === 0) return false;
	const strong: string[] = [];
	if (record.doi) strong.push(`doi:${record.doi.toLowerCase()}`);
	if (record.arxivId) strong.push(`arxiv:${record.arxivId.toLowerCase()}`);
	if (record.pmid) strong.push(`pmid:${record.pmid}`);
	if (record.pmcid) strong.push(`pmcid:${record.pmcid.toUpperCase()}`);
	if (strong.some((key) => keySet.has(key))) return true;
	const normTitle = normalizeTitle(record.title);
	return normTitle ? keySet.has(`title:${normTitle}`) : false;
}

/**
 * Envanterdeki bütün tekil çalışmalar için arXiv, Crossref, OpenAlex, SciDB,
 * Unpaywall ve Integrity kontrollerini deterministik olarak çalıştırır.
 */
export async function runBatchReconcile(
	input: BatchReconcileInput,
	deps: {
		searchFn?: ReconcileSearchFn;
		batchArxivLookupFn?: ArxivBatchLookupFn;
		batchOpenAlexLookupFn?: OpenAlexBatchLookupFn;
		integrityCheckFn?: IntegrityCheckFn;
		unpaywallEmail?: string | null;
		citationBudgetMs?: number;
		scidbBudgetMs?: number;
		isScidbInfraBlockedFn?: () => boolean;
		alphaSignedIn?: boolean;
		progress?: ToolProgressReporter;
		signal?: AbortSignal;
	} = {},
): Promise<BatchReconcileResult> {
	if (deps.signal?.aborted) {
		throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	}
	const [
		{ resolvePmcFullTextLinks },
		{ isSciDbSkippedByEnv, reconcileWaveA, reconcileWaveB },
		{ enrichRecordsByDoiBatch, fillMissingPubmedAbstracts, updateReconcileChannelStats },
		{ formatArxivErrorAttribution, resolveArxivDoisBatch },
		{ checkIntegrity },
	] = await Promise.all([
		import("./batch-doi-enrich.js"),
		import("./batch-reconcile-access.js"),
		import("./batch-reconcile-abstracts.js"),
		import("../databases/science-database-arxiv-doi.js"),
		import("../databases/science-database-integrity.js"),
	]);
	const runStartMs = Date.now();
	const stageTimingsMs: Record<string, number> = {};
	const measureStage = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
		const s = Date.now();
		try {
			return await fn();
		} finally {
			stageTimingsMs[key] = (stageTimingsMs[key] ?? 0) + (Date.now() - s);
		}
	};
	const searchFn = deps.searchFn ?? scienceDatabaseSearch;
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const slug = normalizeSlug(input.slug);
	const hasExtras = Array.isArray(input.extraRecords) && input.extraRecords.length > 0;
	const invPath = resolveWorkspacePath({
		workspaceRoot,
		target: join("outputs", ".drafts", `${slug}-inventory.json`),
		label: "envanter dosyası",
		mustExist: !hasExtras,
	});
	const nowIso = new Date().toISOString();
	const inventory: ResearchInventory = existsSync(invPath.absolute)
		? (readJsonFile(invPath.absolute, { label: "envanter dosyası" }) as ResearchInventory)
		: {
				schemaVersion: INVENTORY_SCHEMA_VERSION,
				slug,
				topic: slug,
				createdAt: nowIso,
				updatedAt: nowIso,
				queries: { englishQuery: "", turkishDirect: "", turkishSynonym: null, extraEnglishQueries: [] },
				channelStats: [],
				queryLog: [],
				rawCount: 0,
				duplicates: 0,
				records: [],
			};
	const activeRun = activeResearchRun(workspaceRoot);
	const matchingActiveRun = activeRun && activeRun.slug === slug ? activeRun : null;
	const sessionBinding = getSessionResearchBinding(workspaceRoot);
	const runSlug = slug;
	const runId =
		input.runId ??
		inventory.runId ??
		matchingActiveRun?.runId ??
		(sessionBinding && (sessionBinding.workflow === "arastir" || sessionBinding.slug === slug) ? sessionBinding.runId : undefined) ??
		randomUUID();
	const activeRunWorkflow =
		matchingActiveRun && "workflow" in matchingActiveRun && typeof matchingActiveRun.workflow === "string"
			? matchingActiveRun.workflow
			: undefined;
	const activeRunMode =
		matchingActiveRun && "mode" in matchingActiveRun && typeof matchingActiveRun.mode === "string"
			? matchingActiveRun.mode
			: undefined;
	const resolvedWorkflow =
		activeRunWorkflow ??
		(matchingActiveRun ? (sessionBinding?.workflow === "literatur" ? "literatur" : "derinarastir") : sessionBinding?.workflow ?? "arastir");
	setSessionResearchBinding(workspaceRoot, {
		slug,
		runId,
		workflow: matchingActiveRun ? (resolvedWorkflow === "literatur" ? "literatur" : "derinarastir") : "arastir",
	});

	const requestedIdSet = new Set((input.recordIds ?? []).map((id) => id.trim()).filter(Boolean));
	const requestedKeys = new Set<string>();
	const baseRecords: CanonicalRecord[] = Array.isArray(inventory.records) ? [...inventory.records] : [];
	if (requestedIdSet.size > 0) {
		for (const rec of baseRecords) {
			if (!requestedIdSet.has(rec.recordId)) continue;
			for (const key of recordIdentityKeys(rec)) requestedKeys.add(key);
		}
	}
	const extraKeys = new Set<string>();
	if (Array.isArray(input.extraRecords) && input.extraRecords.length > 0) {
		for (const item of input.extraRecords) {
			if (!item || typeof item.title !== "string" || !item.title.trim()) continue;
			const extraSource = item.source === "alpha_search" ? "alpha_search" : "web_search";
			const row = extractCanonicalRow(item, extraSource, extraSource);
			baseRecords.push(row);
			for (const key of recordIdentityKeys(row)) extraKeys.add(key);
		}
	}

	const initialDeduped = dedupeCanonicalRecords(hydratePreprintAndAuthorMetadata(baseRecords));
	let records = initialDeduped.records;
	let totalDuplicates = (inventory.duplicates ?? 0) + initialDeduped.duplicates;
	const queryLog: QueryLogEntry[] = Array.isArray(inventory.queryLog) ? [...inventory.queryLog] : [];
	const channelStats: ChannelStat[] = Array.isArray(inventory.channelStats) ? [...inventory.channelStats] : [];

	const newlyAddedRecords = new Set(records.filter((r) => matchesKeySet(r, extraKeys)));
	const maxSeq =
		typeof input.maxSequentialCandidates === "number" && Number.isFinite(input.maxSequentialCandidates) && input.maxSequentialCandidates >= 1
			? Math.floor(input.maxSequentialCandidates)
			: DEFAULT_MAX_SEQUENTIAL_CANDIDATES;
	const queryCtx = { topic: inventory.topic, ...(inventory.queries ?? {}) };
	const batchTargets = requestedIdSet.size > 0
		? records.filter((r) => requestedIdSet.has(r.recordId) || matchesKeySet(r, requestedKeys))
		: records;
	let sequentialTargets = batchTargets;
	if (requestedIdSet.size === 0) {
		const preRanked = rankDiscoveryRecords(records, queryCtx, { maxTopCandidates: maxSeq });
		const limit = records.length <= maxSeq ? records.length : preRanked.topCandidateCount;
		const topSlice = preRanked.ranked.slice(0, limit);
		const topSet = new Set(topSlice);
		const extraOutside = [...newlyAddedRecords].filter((r) => !topSet.has(r));
		sequentialTargets = [...topSlice, ...extraOutside];
	}

	const logReceipt = (entry: {
		source: string;
		query: string;
		status: "ok" | "empty" | "blocked" | "error";
		results: number;
		channels?: string[];
		error?: string;
	}) => {
		recordChannelReceipt({
			workspace: workspaceRoot,
			run: runSlug,
			...(runId ? { runId } : {}),
			tool: "katip_science_database_search",
			source: entry.source,
			query: entry.query,
			results: entry.results,
			status: entry.status,
			channels: entry.channels ?? [entry.source],
			...(entry.error ? { error: entry.error } : {}),
		});
	};

	const arxivCandidates = sequentialTargets.filter(
		(r) => Boolean(r.arxivId && !r.doi && (!r.arxivDoiStatus || r.arxivDoiStatus === "n/a")),
	);
	const missingDoiCountInitial = sequentialTargets.filter(isCitationLookupCandidate).length;

	deps.progress?.update(
		{
			phase: "Kimlik ve erişim uzlaştırması başlatılıyor",
			detail: `${records.length} tekil çalışma (${sequentialTargets.length} öncelikli) · ${missingDoiCountInitial} DOI eksik`,
			completed: 0,
			total: Math.max(1, arxivCandidates.length + missingDoiCountInitial),
			stages: [
				{ id: "arxiv_id", label: "arXiv kimlik", status: arxivCandidates.length > 0 ? "running" : "skipped", completed: 0, total: arxivCandidates.length },
				{ id: "citation_doi", label: "Künye→DOI", status: "pending", total: missingDoiCountInitial },
				{ id: "doi_access", label: "DOI erişim", status: "pending" },
				{ id: "integrity", label: "Bütünlük", status: "pending" },
			],
			stats: [`${records.length} çalışma`],
		},
		{ force: true },
	);

	// Adım 1: Bilinen arXiv kimliği olan ama DOI'si olmayan kayıtları 50'lik toplu arXiv istekleriyle tamamla.
	const attemptedArxivIds = await measureStage("arxivIdResolveMs", () =>
		resolveArxivIdsFromRecords({
			candidates: arxivCandidates, totalWork: arxivCandidates.length + missingDoiCountInitial,
			queryLog, searchFn, logReceipt, progress: deps.progress, signal: deps.signal,
		}),
	);

	const missingDoiRecords = sequentialTargets.filter(isCitationLookupCandidate);
	const knownDoisBeforeWaveA = new Set(batchTargets.map((r) => r.doi?.toLowerCase()).filter((d): d is string => Boolean(d)));
	const useOpenAlexBatch = Boolean(deps.batchOpenAlexLookupFn || !deps.searchFn);
	const batchArxivLookupFn: ArxivBatchLookupFn | undefined =
		deps.batchArxivLookupFn ?? (deps.searchFn ? undefined : (dois, opts) => resolveArxivDoisBatch(dois, { signal: deps.signal, ...(opts?.openAlexCheckedDois ? { openAlexCheckedDois: opts.openAlexCheckedDois } : {}) }));
	const integrityCheckFn = deps.integrityCheckFn ?? (deps.searchFn ? undefined : checkIntegrity);
	const seqScope = requestedIdSet.size > 0 ? undefined : sequentialTargets;

	deps.progress?.setStage("citation_doi", { status: missingDoiRecords.length > 0 ? "running" : "skipped", completed: 0, total: missingDoiRecords.length });
	deps.progress?.setStage("doi_access", { status: knownDoisBeforeWaveA.size > 0 ? "running" : "skipped", completed: 0, total: knownDoisBeforeWaveA.size });
	deps.progress?.setStage("integrity", { status: knownDoisBeforeWaveA.size > 0 ? "running" : "skipped", completed: 0, total: knownDoisBeforeWaveA.size });
	deps.progress?.update(
		{
			phase: "Faz 1: Künye→DOI, OpenAlex, arXiv ve Bütünlük eşzamanlı yürütülüyor",
			detail: `${knownDoisBeforeWaveA.size} bilinen DOI · ${missingDoiRecords.length} künye adayı`,
			completed: 0, total: Math.max(1, knownDoisBeforeWaveA.size + missingDoiRecords.length),
		},
		{ force: true },
	);

	const onAccessProgressTick = (info: DoiAccessProgressInfo) => {
		const accessTotal = info.arxivTotal + info.scidbTotal + info.unpaywallTotal;
		const accessDone = info.arxivDone + info.scidbDone + info.unpaywallDone;
		const grandTotal = Math.max(1, accessTotal + info.integrityTotal);
		const parts = [
			info.arxivTotal > 0 ? `arXiv ${info.arxivDone}/${info.arxivTotal}` : "",
			info.scidbTotal > 0 ? `SciDB ${info.scidbDone}/${info.scidbTotal}` : "",
			info.unpaywallTotal > 0 ? `Unpaywall ${info.unpaywallDone}/${info.unpaywallTotal}` : "",
		].filter(Boolean);
		if (accessTotal > 0) deps.progress?.setStage("doi_access", { status: accessDone >= accessTotal ? "done" : "running", completed: accessDone, total: accessTotal });
		if (info.integrityTotal > 0) deps.progress?.setStage("integrity", { status: info.integrityDone >= info.integrityTotal ? "done" : "running", completed: info.integrityDone, total: info.integrityTotal });
		deps.progress?.update({
			completed: accessDone + info.integrityDone, total: grandTotal,
			detail: parts.length > 0 ? `${parts.join(" · ")}${info.lastDetail ? ` (${info.lastDetail})` : ""}` : info.lastDetail,
			stats: [`SciDB: ${info.scidbFound}`, `OA: ${info.unpaywallOa}`, ...(info.errors > 0 ? [`hata: ${info.errors}`] : [])],
		});
	};

	// Faz 1 (Wave A): Künye→DOI, OpenAlex ve Integrity paralel; arXiv toplu sorgusu OpenAlex sonrası çalışır (bilinen arXiv kimlikleri S2'yi atlar).
	const emptyOa = { requested: 0, enriched: 0, errors: 0, chunks: 0 as number, returnedDois: new Set<string>(), lastError: undefined as string | undefined };
	const [citationRes, waveARes, openAlexWaveARes] = await measureStage("waveAMs", () => {
		const oaPromise = useOpenAlexBatch
			? measureStage("openAlexBatchMs", () => enrichRecordsByDoiBatch({ records: batchTargets, newlyAddedRecords, batchOpenAlexLookupFn: deps.batchOpenAlexLookupFn, logReceipt, queryLog, signal: deps.signal }))
			: Promise.resolve(emptyOa);
		return Promise.all([
			measureStage("citationDoiMs", () => resolveMissingDoisByCitation({
				records: sequentialTargets, totalMissing: missingDoiRecords.length, queryLog, searchFn,
				logReceipt, progress: deps.progress, signal: deps.signal, budgetMs: deps.citationBudgetMs,
			})),
			reconcileWaveA({
				records: batchTargets, sequentialRecords: seqScope, attemptedArxivIds, queryLog, searchFn,
				batchArxivLookupFn, integrityCheckFn, logReceipt, signal: deps.signal, onProgressTick: onAccessProgressTick, beforeArxiv: oaPromise,
			}),
			oaPromise,
		]);
	});
	stageTimingsMs.openAlexBatchMs = stageTimingsMs.openAlexBatchMs ?? 0;
	stageTimingsMs.arxivDoiMs = waveARes.arxivDoiMs;
	stageTimingsMs.integrityMs = waveARes.integrityMs;
	const { crossrefTried, crossrefSolved, crossrefErrors, openalexFallbackSolved } = citationRes;
	if (missingDoiRecords.length > 0) {
		deps.progress?.setStage("citation_doi", { status: "done", completed: missingDoiRecords.length, total: missingDoiRecords.length }, { force: true });
	}

	// Delta geçişi: Künye çözümlemesinden YENİ DOI kazanan kayıtlar için OpenAlex + arXiv + Integrity.
	const deltaRecords = citationRes.newlyResolvedRecords.filter((r) => r.doi && !knownDoisBeforeWaveA.has(r.doi.toLowerCase()));
	let integrityErrors = waveARes.integrityErrors;
	let openAlexDeltaRes: typeof emptyOa = emptyOa;
	if (deltaRecords.length > 0) {
		const [deltaWaveA, oaDelta] = await measureStage("deltaMs", () => {
			const oaDeltaPromise = useOpenAlexBatch
				? measureStage("deltaOpenAlexBatchMs", () => enrichRecordsByDoiBatch({ records: deltaRecords, newlyAddedRecords, batchOpenAlexLookupFn: deps.batchOpenAlexLookupFn, logReceipt, queryLog, signal: deps.signal }))
				: Promise.resolve(emptyOa);
			return Promise.all([
				reconcileWaveA({
					records: deltaRecords, sequentialRecords: deltaRecords, attemptedArxivIds, queryLog, searchFn,
					batchArxivLookupFn, openAlexCheckedDois: openAlexWaveARes.returnedDois, integrityCheckFn, logReceipt, signal: deps.signal, onProgressTick: onAccessProgressTick, beforeArxiv: oaDeltaPromise,
				}),
				oaDeltaPromise,
			]);
		});
		openAlexDeltaRes = { ...oaDelta, lastError: oaDelta.lastError };
		integrityErrors += deltaWaveA.integrityErrors;
		stageTimingsMs.deltaOpenAlexBatchMs = stageTimingsMs.deltaOpenAlexBatchMs ?? 0;
		stageTimingsMs.deltaArxivDoiMs = deltaWaveA.arxivDoiMs;
		stageTimingsMs.deltaIntegrityMs = deltaWaveA.integrityMs;
	} else {
		stageTimingsMs.deltaMs = 0;
	}
	const openAlexBatch = {
		requested: openAlexWaveARes.requested + openAlexDeltaRes.requested,
		enriched: openAlexWaveARes.enriched + openAlexDeltaRes.enriched,
		errors: openAlexWaveARes.errors + openAlexDeltaRes.errors,
		chunks: openAlexWaveARes.chunks + openAlexDeltaRes.chunks,
		...(openAlexDeltaRes.lastError ?? openAlexWaveARes.lastError ? { lastError: openAlexDeltaRes.lastError ?? openAlexWaveARes.lastError } : {}),
	};

	// Faz 2 (Wave B): OpenAlex sonrası PubMed özetleri paralel; Unpaywall önce çalışır, SciDB (30 sn aşama; ilk DOI 10 sn, sonraki 8 sn, 1 soğuk / 2 sıcak zaman aşımında devre kesici) yalnız OA bulunmayan DOI'lere gider.
	deps.progress?.update(
		{
			phase: "Faz 2: DOI erişimi (Unpaywall, PubMed ve SciDB) yürütülüyor",
			detail: `${batchTargets.filter((r) => Boolean(r.doi)).length} DOI için erişim ve özet zenginleştirmesi`,
		},
		{ force: true },
	);
	const [waveBRes] = await measureStage("waveBMs", () =>
		Promise.all([
			reconcileWaveB({
				records: batchTargets, sequentialRecords: seqScope, skipSciDb: input.skipSciDb, unpaywallEmail: deps.unpaywallEmail,
				scidbBudgetMs: deps.scidbBudgetMs, isScidbInfraBlockedFn: deps.isScidbInfraBlockedFn, queryLog, searchFn,
				logReceipt, signal: deps.signal, onProgressTick: onAccessProgressTick,
			}),
			measureStage("pubmedAbstractsMs", () =>
				fillMissingPubmedAbstracts({ records: batchTargets, newlyAddedRecords, searchFn, logReceipt, queryLog, signal: deps.signal }),
			),
		]),
	);
	stageTimingsMs.unpaywallMs = waveBRes.unpaywallMs;
	stageTimingsMs.scidbMs = waveBRes.scidbMs;
	const { uniqueDois, unpaywallEmail } = waveBRes;

	deps.progress?.setStage("doi_access", { status: uniqueDois.length > 0 ? "done" : "skipped" });
	deps.progress?.setStage("integrity", { status: uniqueDois.length > 0 ? "done" : "skipped" });
	deps.progress?.update(
		{ phase: "Envanter yeniden tekilleştirilip kaydediliyor", detail: `${records.length} çalışma birleştiriliyor`, completed: 1, total: 1 },
		{ force: true },
	);
	const tFinalize = Date.now();

	// Adım 5: Zenginleşen envanteri yeniden tekilleştir ve tüm kayıtlar üzerinden kanal özetini güncelle.
	const selectedFinalKeys = new Set<string>();
	if (requestedIdSet.size > 0) {
		for (const rec of batchTargets) {
			for (const key of recordIdentityKeys(rec)) selectedFinalKeys.add(key);
		}
	}
	const extraFinalKeys = new Set<string>();
	for (const rec of newlyAddedRecords) {
		for (const key of recordIdentityKeys(rec)) extraFinalKeys.add(key);
	}

	const preprintReconciled = reconcilePreprintsAndAuthors(records);
	const rededuped = dedupeCanonicalRecords(preprintReconciled.records);
	records = rededuped.records;
	totalDuplicates += preprintReconciled.preprintsCollapsed + rededuped.duplicates;

	const runScopedReceipts = readChannelReceipts({ workspace: workspaceRoot, slug: runSlug, runId });
	const fallbackSinceReceipts =
		runScopedReceipts.length === 0
			? readChannelReceipts({ workspace: workspaceRoot, slug: runSlug, since: inventory.createdAt }).filter(
					(entry) => entry.run === runSlug || entry.run === null,
				)
			: [];
	const receipts = runScopedReceipts.length > 0 ? runScopedReceipts : fallbackSinceReceipts;
	const aggStats = updateReconcileChannelStats({
		channelStats,
		records,
		receipts,
		extraRecords: input.extraRecords,
		crossrefTried,
		crossrefSolved,
		crossrefErrors,
		openalexFallbackSolved,
		unpaywallEmail,
		skipSciDb: Boolean(input.skipSciDb) || isSciDbSkippedByEnv(),
		integrityErrors,
		openAlexBatch,
		...(deps.alphaSignedIn !== undefined ? { alphaSignedIn: deps.alphaSignedIn } : {}),
		workflow: resolvedWorkflow,
		mode: activeRunMode,
	});

	const updatedInventory: ResearchInventory = {
		...inventory,
		runId,
		updatedAt: new Date().toISOString(),
		channelStats,
		queryLog,
		rawCount: (inventory.rawCount ?? 0) + (input.extraRecords?.length ?? 0),
		duplicates: totalDuplicates,
		records,
	};
	writeFileAtomicSync(invPath.absolute, `${JSON.stringify(updatedInventory, null, 2)}\n`);

	let displayRecords: CanonicalRecord[];
	if (requestedIdSet.size > 0) {
		displayRecords = records.filter((r) => matchesKeySet(r, selectedFinalKeys));
	} else {
		const finalRanked = rankDiscoveryRecords(records, queryCtx, { maxTopCandidates: maxSeq });
		const limit = records.length <= maxSeq ? records.length : finalRanked.topCandidateCount;
		const topFinal = finalRanked.ranked.slice(0, limit);
		const topFinalSet = new Set(topFinal);
		const extraFinal = records.filter((r) => !topFinalSet.has(r) && matchesKeySet(r, extraFinalKeys));
		displayRecords = [...topFinal, ...extraFinal];
	}

	const compactRecords = displayRecords.map((record) => {
		const access = resolveFullTextAccess(record);
		return {
			recordId: record.recordId, title: record.title, authors: record.authors.slice(0, 4), year: record.year,
			venue: record.venue, doi: record.doi, arxivId: record.arxivId, pmid: record.pmid, pmcid: record.pmcid,
			url: record.url, openAccessPdf: record.openAccessPdf, oaLandingUrl: record.oaLandingUrl ?? null, scidbPdf: record.scidbPdf,
			citationCount: record.citationCount, referencedWorksCount: record.referencedWorksCount ?? null,
			studyDesign: record.studyDesign ?? null, isPreprint: Boolean(record.isPreprint || record.studyDesign === "preprint" || record.publishedVersionDoi),
			oaStatus: record.oaStatus ?? null, fullTextUrl: access.fullTextUrl, fullTextSource: access.fullTextSource,
			pmcLinks: resolvePmcFullTextLinks(record.pmcid), sources: record.sources, integrity: record.integrity,
			abstractSnippet: shortAbstract(record.abstract),
		};
	});

	const serializeCompact = (record: (typeof compactRecords)[number], inline: boolean, includeAbstract = true) => {
		const pruned: Record<string, unknown> = { recordId: record.recordId, title: record.title };
		if (record.authors.length > 0) pruned.authors = inline ? record.authors.slice(0, 3) : record.authors;
		if (record.year !== null) pruned.year = record.year;
		if (record.venue) pruned.venue = record.venue;
		if (record.doi) pruned.doi = record.doi;
		if (record.arxivId) pruned.arxivId = record.arxivId;
		if (record.pmid) pruned.pmid = record.pmid;
		if (record.pmcid) pruned.pmcid = record.pmcid;
		if (record.url && (!inline || (!record.doi && !record.fullTextUrl))) pruned.url = record.url;
		if (record.openAccessPdf) pruned.openAccessPdf = record.openAccessPdf;
		if (record.oaLandingUrl) pruned.oaLandingUrl = record.oaLandingUrl;
		if (record.scidbPdf) pruned.scidbPdf = record.scidbPdf;
		if (record.citationCount !== null) pruned.citationCount = record.citationCount;
		if (!inline && record.referencedWorksCount !== null) pruned.referencedWorksCount = record.referencedWorksCount;
		if (record.studyDesign) pruned.studyDesign = record.studyDesign;
		if (record.isPreprint) pruned.isPreprint = true;
		if (record.oaStatus) pruned.oaStatus = record.oaStatus;
		if (record.fullTextUrl) pruned.fullTextUrl = record.fullTextUrl;
		if (record.fullTextSource) pruned.fullTextSource = record.fullTextSource;
		if (!inline && record.pmcLinks) pruned.pmcLinks = record.pmcLinks;
		if (record.sources.length > 0) pruned.sources = record.sources;
		pruned.integrity = record.integrity;
		if (includeAbstract && record.abstractSnippet) {
			pruned.abstractSnippet = inline ? shortAbstract(record.abstractSnippet, INLINE_ABSTRACT_MAX_CHARS) : record.abstractSnippet;
		}
		return JSON.stringify(pruned);
	};

	const ndjsonPath = resolveWorkspacePath({ workspaceRoot, target: join("outputs", ".drafts", `${slug}-reconciled.ndjson`), label: "uzlaştırılmış NDJSON dosyası" });
	writeFileAtomicSync(ndjsonPath.absolute, compactRecords.length > 0 ? `${compactRecords.map((r) => serializeCompact(r, false)).join("\n")}\n` : "");
	const toInlineNdjsonLine = (record: (typeof compactRecords)[number], includeAbstract = true) => serializeCompact(record, true, includeAbstract);

	const fullTextReadyCount = compactRecords.filter((r) => r.fullTextUrl !== null).length;
	const scidbLine = aggStats.scidb.blocked > 0 || aggStats.scidb.status === "blocked"
		? `SciDB: ${aggStats.scidb.found} çözüm (${aggStats.scidb.detail})`
		: `SciDB: ${aggStats.scidb.found} çözüm`;

	const hasS2ErrReceipt = receipts.some((r) => r.status === "error" && r.source === "semanticscholar-batch");
	const arxivErrPart = aggStats.arxiv.errors > 0
		? ` / ${aggStats.arxiv.errors} hata${formatArxivErrorAttribution(aggStats.arxiv.errors, aggStats.arxivS2BatchErrors, hasS2ErrReceipt ? "semanticscholar-batch" : undefined)}`
		: "";
	const openAlexErrPart = openAlexBatch.errors > 0 ? ` · OpenAlex toplu: ${openAlexBatch.errors} hata` : "";

	const buildSummary = (inlineLines: string[], omittedNote?: string): string => {
		const header = [
			`Kimlik ve erişim uzlaştırması tamamlandı: ${invPath.relative} (NDJSON: ${ndjsonPath.relative})`,
			`Tekil çalışma: ${records.length} (satır içi: ${inlineLines.length}, öncelikli havuz: ${compactRecords.length}) · DOI mevcut: ${aggStats.totalUniqueDois} · Integrity denetlenen: ${aggStats.integrity.checked} (retracted: ${aggStats.integrity.retracted})`,
			`arXiv: ${aggStats.arxiv.found} eşleşme / ${aggStats.arxiv.notFound} not_found${arxivErrPart} · ${scidbLine} · Unpaywall: ${aggStats.unpaywall.status === "blocked" ? "blocked (UNPAYWALL_EMAIL yok)" : `${aggStats.unpaywall.oa} OA / ${aggStats.unpaywall.closed} kapalı`}${openAlexErrPart}`,
			`Tam metin erişilebilir aday: ${fullTextReadyCount}/${compactRecords.length}`,
			"",
			`Puanlanacak tekil kayıtlar (ilk ${inlineLines.length}/${compactRecords.length}, satır içi özet NDJSON):`,
		];
		return [...header, ...inlineLines, ...(omittedNote ? ["", omittedNote] : [])].join("\n");
	};

	const makeOmittedNote = (shownCount: number): string | undefined => {
		const remainingCompact = compactRecords.length - shownCount;
		const remainingTotal = records.length - shownCount;
		if (remainingCompact <= 0 && remainingTotal <= 0) return undefined;
		return `Not: Bağlam tasarrufu için ilk ${shownCount}/${compactRecords.length} öncelikli kayıt (toplam ${records.length} tekil çalışma) satır içi özetlendi. Kalan kayıtlar ve tam özetler için diskten okuyun: ${ndjsonPath.relative} veya ${invPath.relative}`;
	};

	const inlineLines: string[] = [];
	const inlineCandidates = compactRecords.slice(0, INLINE_NDJSON_MAX_RECORDS);
	for (const record of inlineCandidates) {
		const candidateLine = toInlineNdjsonLine(record, true);
		const nextLines = [...inlineLines, candidateLine];
		const nextSummary = buildSummary(nextLines, makeOmittedNote(nextLines.length));
		if (Buffer.byteLength(nextSummary, "utf8") <= INLINE_SUMMARY_MAX_BYTES) {
			inlineLines.push(candidateLine);
			continue;
		}
		if (inlineLines.length === 0) {
			const minimalLine = toInlineNdjsonLine(record, false);
			const minSummary = buildSummary([minimalLine], makeOmittedNote(1));
			if (Buffer.byteLength(minSummary, "utf8") <= INLINE_SUMMARY_MAX_BYTES) {
				inlineLines.push(minimalLine);
			}
		}
		break;
	}

	let summaryText = buildSummary(inlineLines, makeOmittedNote(inlineLines.length));
	while (inlineLines.length > 0 && Buffer.byteLength(summaryText, "utf8") > INLINE_SUMMARY_MAX_BYTES) {
		inlineLines.pop();
		summaryText = buildSummary(inlineLines, makeOmittedNote(inlineLines.length));
	}

	stageTimingsMs.finalizeMs = Date.now() - tFinalize;
	stageTimingsMs.totalMs = Date.now() - runStartMs;

	return {
		inventoryPath: invPath.relative,
		ndjsonPath: ndjsonPath.relative,
		inventory: updatedInventory,
		summaryText,
		stageTimingsMs,
		compactRecords,
	};
}

export function registerBatchReconcileTool(pi: ExtensionAPI, alphaSignedIn = isAlphaAvailable()): void {
	const arxivReadHint = alphaSignedIn ? "arXiv için `alpha_get_paper({ fullText: true })` veya `fetch_content`" : "arXiv HTML/PDF için `fetch_content`";
	pi.registerTool({
		name: "katip_kimlik_uzlastir",
		label: "KATIP Kimlik ve Erişim Uzlaştırıcı",
		description:
			"`katip_kesif_yurut` sonrası envanterdeki çalışmalar için künye çözümlemesini (arXiv → Crossref → OpenAlex), DOI arXiv/SciDB/Unpaywall erişim sorgularını ve 40'lık integrity (geri çekme) denetimini deterministik olarak tamamlar; öncelikli puanlanacak kayıtları döndürür.",
		promptSnippet:
			"Keşif sonrasında kayıtların DOI, arXiv, SciDB, Unpaywall ve integrity durumlarını tamamlamak için `katip_kimlik_uzlastir` çağırın.",
		promptGuidelines: [
			`\`katip_kimlik_uzlastir\` döndürdüğü öncelikli \`R1..Rn\` kayıtlarını 0–100 alaka ölçütleriyle puanlayın. \`hizli_yayinla\` çağırmadan ÖNCE en alakalı, \`retracted\` olmayan ilk 3–6 makalenin tam metnini okuyun: PDF URL'leri için \`fetch_content\` + \`read\` (uzun çıkarılan dosyalar için \`belge_parcala\`), YALNIZCA yerel dosyalar için \`document_parse\`, ${arxivReadHint}, PMC için \`katip_science_database_search\` (\`europepmc\` \`fulltext:\` veya \`bioc\`) kullanın.`,
			"Yalnızca ≥85 (veya yeterli birincil kanıt yoksa 70–84 destekleyici bağlam) ve `retracted` olmayanları `unscoredPolicy: \"exclude_below_threshold\"` ile özetleyip `katip_arastirma` aracının `hizli_yayinla` işlemine verin; motor oturum makbuzlarından doğrulanmış tam metin kimliklerini otomatik türetir (`readFullTextIds` isteğe bağlıdır).",
		],
		prepareArguments: (args) => {
			if (!args || typeof args !== "object" || Array.isArray(args)) return args as never;
			const input = { ...(args as Record<string, unknown>) };
			for (const key of ["extraRecords", "skipSciDb", "recordIds", "maxSequentialCandidates"]) {
				if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
			}
			for (const key of ["extraRecords", "recordIds"]) {
				if (typeof input[key] === "string") {
					const parsed = parseTolerantJson(input[key]);
					if (parsed.ok && Array.isArray(parsed.value)) input[key] = parsed.value;
				}
			}
			if (Array.isArray(input.extraRecords)) {
				input.extraRecords = input.extraRecords.map((item) => {
					if (!item || typeof item !== "object" || Array.isArray(item)) return item;
					const copy = { ...(item as Record<string, unknown>) };
					for (const optKey of ["authors", "year", "venue", "doi", "arxivId", "pmid", "pmcid", "url", "abstract", "oaStatus", "openAccessPdf", "source"]) {
						if (copy[optKey] === null || copy[optKey] === "") delete copy[optKey];
					}
					return copy;
				});
			}
			if (typeof input.maxSequentialCandidates === "string" && /^\d+$/.test(input.maxSequentialCandidates.trim())) {
				input.maxSequentialCandidates = Number.parseInt(input.maxSequentialCandidates.trim(), 10);
			}
			return input as never;
		},
		parameters: Type.Object(
			{
				slug: Type.String({ description: "`katip_kesif_yurut` çağrısında kullanılan slug." }),
				extraRecords: Type.Optional(
					Type.Unsafe<ExtraAcademicRecord[]>({
						type: "array",
						maxItems: 50,
						description: alphaSignedIn
							? "Varsa `web_search` veya `alpha_search` sonuçlarından envantere eklenecek akademik kayıtlar."
							: "Varsa `web_search` sonuçlarından envantere eklenecek akademik kayıtlar.",
						items: Type.Object(
							{
								title: Type.String(),
								authors: Type.Optional(Type.Unsafe<string[]>({ type: "array", items: Type.String() })),
								year: Type.Optional(Type.Number()),
								venue: Type.Optional(Type.String()),
								doi: Type.Optional(Type.String()),
								arxivId: Type.Optional(Type.String()),
								pmid: Type.Optional(Type.String()),
								pmcid: Type.Optional(Type.String()),
								url: Type.Optional(Type.String()),
								abstract: Type.Optional(Type.String()),
								oaStatus: Type.Optional(Type.String()),
								openAccessPdf: Type.Optional(Type.String()),
								source: Type.Optional(
									Type.Unsafe<"web_search" | "alpha_search">({
										type: "string",
										enum: ["web_search", "alpha_search"],
										description: alphaSignedIn
											? "Ek kaydın kaynağı (`web_search` veya `alpha_search`)."
											: "Ek kaydın kaynağı (`web_search`).",
									}),
								),
							},
							{ additionalProperties: true },
						),
					}),
				),
				recordIds: Type.Optional(
					Type.Unsafe<string[]>({
						type: "array",
						items: Type.String(),
						description: "Yalnızca belirtilen `recordId` kayıtlarını hedefler.",
					}),
				),
				maxSequentialCandidates: Type.Optional(
					Type.Number({
						minimum: 1,
						maximum: 200,
						description: "Sıralı Unpaywall/SciDB/künye ve NDJSON çıktısı için öncelikli aday sınırı (varsayılan 60).",
					}),
				),
				skipSciDb: Type.Optional(Type.Boolean({ description: "Yalnızca test/tarayıcısız ortamlar için SciDB adımını atlar." })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const progress = createToolProgressReporter(onUpdate, {
				initialPhase: "Envanter yükleniyor",
				detail: params.slug,
			});
			try {
				const result = await runBatchReconcile(
					{
						workspace: ctx.cwd,
						slug: params.slug,
						extraRecords: params.extraRecords,
						recordIds: params.recordIds,
						maxSequentialCandidates: params.maxSequentialCandidates,
						skipSciDb: params.skipSciDb,
					},
					{ progress, signal, alphaSignedIn },
				);
				const slimRecords = result.compactRecords.map((r) => ({
					recordId: r.recordId, title: r.title.length > 160 ? `${r.title.slice(0, 159)}…` : r.title,
					...(r.year !== null ? { year: r.year } : {}), ...(r.doi ? { doi: r.doi } : {}), ...(r.arxivId ? { arxivId: r.arxivId } : {}),
					...(r.studyDesign ? { studyDesign: r.studyDesign } : {}), ...(r.fullTextUrl ? { fullTextUrl: r.fullTextUrl } : {}),
					...(r.fullTextSource ? { fullTextSource: r.fullTextSource } : {}), integrity: r.integrity,
				}));
				return {
					content: [{ type: "text", text: result.summaryText }],
					details: { inventoryPath: result.inventoryPath, ndjsonPath: result.ndjsonPath, uniqueCount: result.inventory.records.length, channelStats: result.inventory.channelStats, records: slimRecords, stageTimingsMs: result.stageTimingsMs },
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					isError: true,
					content: [{ type: "text", text: message }],
					details: { error: message },
				};
			} finally {
				progress.stop();
			}
		},
	});
}
