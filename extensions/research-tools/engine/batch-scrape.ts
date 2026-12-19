// `katip_kaynak_tara` — `/scrape` deterministik çok dilli kaynak ve DOI/erişim
// verisi toplayıcısı. Alaka puanı, sentez veya `citations`/`merge` yoktur.
import { lstatSync, unlinkSync } from "node:fs";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	SCRAPE_DOI_MATRIX_CHANNELS, SCRAPE_EXTENDED_DISCOVERY_CHANNELS,
	allocateScrapePaths, foldTurkish, normalizeDoi, normalizeResearchSlug,
	renderScrapeOutputs, resolveWorkspaceRoot,
	serializeScrapeBibtex, serializeScrapeCslJson, serializeScrapeCsv,
	upsertRecordsToLibrary, verifySourcesGate, writeScrapeBundle,
	type ScrapeProvenanceRow, type ScrapeRecord, type ScrapeScopeRow,
} from "../../../scripts/lib/research/index.mjs";
import { asObj, cleanStr as rawCleanStr, linkPreprintRelation } from "../../../scripts/lib/research/inventory-biblio.mjs";
import { scienceDatabaseSearch, type ScienceDatabaseSearchParams, type ScienceDatabaseSource } from "../databases/science-databases.js";
import { formatSciDbBlockReason, getScidbInfraBlockInfo, isScidbInfraBlocked } from "../databases/science-database-scidb.js";
import { createToolProgressReporter, type ToolProgressReporter } from "../ui/tool-progress.js";
import { isSciDbSkippedByEnv } from "./batch-reconcile-access.js";
import { relaxLongQuery } from "./batch-discovery-relax.js";
import { resolveDiscoveryChannelPlan, type DiscoveryDomainHint } from "./batch-discovery-routing.js";
import type { ScrapeChannelBucket } from "./batch-scrape-discovery.js";
import type { BatchHydrators, DiscoveryVariant } from "./batch-scrape-matrix.js";

export { relaxLongQuery };

const ABORT_MESSAGE = "İşlem kullanıcı tarafından iptal edildi.";
const isAbortError = (e: unknown): boolean => Boolean(e && typeof e === "object" && ((e as { name?: unknown }).name === "AbortError" || (e instanceof Error && e.message === ABORT_MESSAGE)));

const MAX_DOI_MATRIX_QUEUE = 120;
const DOI_MATRIX_CONCURRENCY = 3;
const SCIDB_BREAKER_THRESHOLD = 3;
const NON_BATCHED_DOI_CHANNELS = ["trdizin", "dergipark", "doaj", "core", "biorxiv", "medrxiv", "arxiv", "scidb", "unpaywall", "iascholar"] as const;
const DOI_STRICT_MATCH_CHANNELS = new Set(["crossref", "pubmed", "europepmc", "dergipark", "doaj", "biorxiv", "medrxiv", "trdizin", "scidb", "iascholar"]);
const EXTENDED_DISCOVERY_SET = new Set<string>(SCRAPE_EXTENDED_DISCOVERY_CHANNELS);
const VALID_EXPORT_FORMATS = new Set<ScrapeExportFormat>(["bib", "json", "csv"]);
const STYLE_LABEL_MAP: Record<string, string> = { apa: "APA 7", isnad: "İSNAD 2", ieee: "IEEE", vancouver: "Vancouver", numeric: "Sayısal" };

export type ScrapeSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;
export type ScrapeExportFormat = "bib" | "json" | "csv";
export type ScrapeCitationStyle = "apa" | "isnad" | "ieee" | "vancouver" | "numeric";

export interface BatchScrapeInput {
	workspace: string; slug: string; topic?: string;
	turkishDirect: string; turkishSynonym?: string;
	englishDirect: string; englishSynonym?: string;
	yearFrom?: number; yearTo?: number; skipSciDb?: boolean;
	maxPages?: number; sort?: "relevance" | "pub_date";
	channels?: string[]; domainHint?: DiscoveryDomainHint;
	exportFormats?: ScrapeExportFormat[];
	citationStyle?: ScrapeCitationStyle;
	locale?: "tr-TR" | "en-US";
	/** Varsayılan `true` (opt-out): tekilleştirilen kayıtları `outputs/.library/references.json` içine kaydeder. */
	saveToLibrary?: boolean;
	/** İsteğe bağlı çevrimdışı Retraction Watch / bütünlük taraması (`offlineOnly: true`). */
	verifyIntegrity?: boolean;
}

export interface BatchScrapeResult {
	slug: string; reportPath: string; provenancePath: string; reportUri: string; provenanceUri: string;
	bibPath?: string; jsonPath?: string; csvPath?: string;
	bibUri?: string; jsonUri?: string; csvUri?: string;
	librarySaved?: { libraryPath: string; added: number; updated: number; total: number };
	libraryWarning?: string;
	integritySummary?: { total: number; retracted: number; concern: number; corrected: number; unverified: number; retractionWatchLoaded?: boolean };
	integrityWarnings?: string[];
	unknownChannels?: string[];
	channelStats?: Array<{ channel: string; status: string; returned: number | null; detail?: string }>;
	doiStats?: { resolved: number; unresolved: number };
	records: ScrapeRecord[]; digest: string; summaryText: string;
	/** Tüm keşif kanalları hata/engel döndürdüğünde `true`. */
	isError?: boolean;
}

export interface BatchScrapeDeps {
	searchFn?: ScrapeSearchFn; unpaywallEmail?: string | null; date?: string;
	progress?: ToolProgressReporter; signal?: AbortSignal;
	batchHydrators?: BatchHydrators; useBatchMatrix?: boolean;
	retractionWatchCachePath?: string;
	channelTimeoutMs?: number;
	discoveryConcurrency?: number;
}

const CHANNEL_LABELS: Record<string, string> = {
	semanticscholar: "Semantic Scholar", openalex: "OpenAlex", crossref: "Crossref", pubmed: "PubMed",
	europepmc: "Europe PMC", trdizin: "TR Dizin (TR + EN)", yoktez: "YÖK Tez (TR + EN)",
	dergipark: "DergiPark (TR + EN)", doaj: "DOAJ", core: "CORE", biorxiv: "bioRxiv", medrxiv: "medRxiv",
	openaire: "OpenAIRE (TR + EN)", datacite: "DataCite", harman: "ULAKBİM Harman (TR + EN)",
	osf: "OSF Preprints", zenodo: "Zenodo", clinicaltrials: "ClinicalTrials.gov", dblp: "DBLP", eric: "ERIC",
	chemrxiv: "ChemRxiv", eartharxiv: "EarthArXiv", psyarxiv: "PsyArXiv", socarxiv: "SocArXiv",
	lens: "Lens.org", dimensions: "Dimensions",
};

const cleanStr = (value: unknown): string | null => rawCleanStr(value) ?? null;
const isSciDbBlocked = (error: unknown): boolean =>
	(error instanceof Error && error.name === "SciDbBlockedError") || /DDoS-Guard|çerez|cookie|erişilemedi|ulaşılamadı|blocked/iu.test(error instanceof Error ? error.message : String(error));
const isImmediateSciDbTrip = (value: unknown): boolean => {
	if (value && typeof value === "object") {
		const rec = value as Record<string, unknown>;
		if (rec.infraBlocked === true || rec.allMirrorsExhausted === true || rec.manualCheckRequired === true) return true;
	}
	return value instanceof Error && /hiçbir resmî ayna|all\s+official\s+mirrors|allMirrorsExhausted|infra[-_\s]?block/iu.test(value.message);
};
const formatSciDbTripReason = (value: unknown): string => {
	const formatted = formatSciDbBlockReason(value);
	const manual = Boolean(value) && typeof value === "object" && (value as Record<string, unknown>).manualCheckRequired === true;
	return manual ? formatted.shortReason : formatted.label;
};

function isTurkishLanguage(lang: string | null | undefined): boolean {
	if (!lang) return false;
	const norm = foldTurkish(lang).toLowerCase().trim();
	return norm === "tr" || norm.startsWith("tr-") || norm.startsWith("tr_") || norm === "tur" || norm === "turkish" || norm === "turkce";
}

function buildMatrixQuery(source: string, doi: string): { query: string; limit: number } {
	if (source === "openalex") return { query: `openalex_get_work:${doi}`, limit: 1 };
	if (source === "trdizin") return { query: `trdizin_doi:${doi}`, limit: 1 };
	if (source === "pubmed") return { query: `${doi}[AID]`, limit: 3 };
	if (source === "europepmc") return { query: `DOI:${doi}`, limit: 3 };
	if (source === "crossref") return { query: doi, limit: 3 };
	if (source === "dergipark") return { query: doi, limit: 5 };
	return { query: doi, limit: 1 };
}

function resolveDiscoveryChannels(channels?: string[]): { valid: string[]; unknown: string[]; explicit: boolean } {
	if (!Array.isArray(channels) || channels.length === 0) {
		return { valid: [...SCRAPE_EXTENDED_DISCOVERY_CHANNELS], unknown: [], explicit: false };
	}
	const valid: string[] = [];
	const unknown: string[] = [];
	const seen = new Set<string>();
	for (const raw of channels) {
		const ch = raw.trim().toLowerCase();
		if (!ch || seen.has(ch)) continue;
		seen.add(ch);
		if (EXTENDED_DISCOVERY_SET.has(ch)) valid.push(ch);
		else unknown.push(ch);
	}
	if (valid.length === 0) {
		throw new Error(`katip_kaynak_tara için en az bir geçerli keşif kanalı gerekir.${unknown.length > 0 ? ` Tanınmayan kanallar: ${unknown.join(", ")}` : ""}`);
	}
	return { valid, unknown, explicit: true };
}

function resolveExportFormats(formats?: ScrapeExportFormat[]): ScrapeExportFormat[] {
	if (formats === undefined) return ["bib", "json", "csv"];
	return [...new Set(formats.filter((fmt): fmt is ScrapeExportFormat => VALID_EXPORT_FORMATS.has(fmt)))];
}

function clampMaxPages(value?: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.min(5, Math.floor(value))) : 1;
}

/** `/scrape` çok dilli keşif, 3 işçili eksik-DOI çözümü, toplu DOI matrisi ve 5 dosya teslimini yürütür. */
export async function runBatchScrape(input: BatchScrapeInput, deps: BatchScrapeDeps = {}): Promise<BatchScrapeResult> {
	if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	const [
		{ dedupeScrapeRecords, extractScrapeRecord, mergeScrapeInto, readResearchEnvValue },
		{ PUB_DATE_SORT_SUPPORTED_CHANNELS, SCRAPE_DISCOVERY_PAGE_SIZE, normalizeScrapeYearBounds, runScrapeDiscoveryJobs },
		{ resolveMissingDoisParallel, routeVariantsForChannel, runBatchedDoiHydration },
	] = await Promise.all([
		import("./batch-doi-enrich.js"),
		import("./batch-scrape-discovery.js"),
		import("./batch-scrape-matrix.js"),
	]);
	const searchFn = deps.searchFn ?? scienceDatabaseSearch;
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const baseSlug = normalizeResearchSlug(input.slug, 5);
	if (!baseSlug || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(baseSlug)) throw new Error(`Geçersiz scrape slug'ı: "${input.slug}".`);
	const trDirect = cleanStr(input.turkishDirect);
	const enDirect = cleanStr(input.englishDirect);
	if (!trDirect || !enDirect) throw new Error("katip_kaynak_tara için turkishDirect ve englishDirect zorunludur.");
	const { yearFrom, yearTo } = normalizeScrapeYearBounds(input.yearFrom, input.yearTo);
	const trSyn = cleanStr(input.turkishSynonym);
	const enSyn = cleanStr(input.englishSynonym);
	const resolvedChannels = resolveDiscoveryChannels(input.channels);
	const effectiveDomainHint = input.domainHint ?? "auto";
	const channelPlan = !resolvedChannels.explicit
		? resolveDiscoveryChannelPlan({
			requestedChannels: resolvedChannels.valid as ScienceDatabaseSource[],
			explicitChannels: false,
			domainHint: effectiveDomainHint,
			topic: cleanStr(input.topic) ?? undefined,
			englishQuery: enDirect,
			turkishDirect: trDirect,
		})
		: null;
	const skippedByEnv: Array<{ channel: string; reason: string }> = [];
	const discoveryChannels: string[] = (channelPlan ? [...channelPlan.activeChannels] : resolvedChannels.valid).filter((ch) => {
		if (resolvedChannels.explicit) return true;
		if (ch === "lens" && !readResearchEnvValue("LENS_API_KEY", workspaceRoot)?.trim()) {
			skippedByEnv.push({ channel: ch, reason: "çağrı yapılmadı: LENS_API_KEY tanımlı değil" });
			return false;
		}
		if (ch === "dimensions" && !readResearchEnvValue("DIMENSIONS_API_KEY", workspaceRoot)?.trim()) {
			skippedByEnv.push({ channel: ch, reason: "çağrı yapılmadı: DIMENSIONS_API_KEY tanımlı değil" });
			return false;
		}
		return true;
	});
	const maxPages = clampMaxPages(input.maxPages);
	const exportFormats = resolveExportFormats(input.exportFormats);
	const styleLabel = input.citationStyle ? (STYLE_LABEL_MAP[input.citationStyle] ?? input.citationStyle.toUpperCase()) : "APA 7";

	const rawVariants: DiscoveryVariant[] = [
		{ lang: "TR", text: trDirect, label: "doğrudan TR" },
		...(trSyn ? [{ lang: "TR", text: trSyn, label: "eş anlamlı TR" }] : []),
		{ lang: "EN", text: enDirect, label: "doğrudan EN" },
		...(enSyn ? [{ lang: "EN", text: enSyn, label: "eş anlamlı EN" }] : []),
	];
	const seenByLang = new Map<string, Set<string>>();
	const trByExact = new Map<string, DiscoveryVariant>();
	const activeVariants: DiscoveryVariant[] = [];
	const provenanceRows: ScrapeProvenanceRow[] = [];
	if (resolvedChannels.unknown.length > 0) {
		provenanceRows.push({
			stage: "keşif", source: "channels", language: "—", query: resolvedChannels.unknown.join(", "),
			status: "n/a", returned: null, reason: `Tanınmayan keşif kanalları atlandı: ${resolvedChannels.unknown.join(", ")}`,
		});
	}
	for (const skipped of channelPlan?.skippedChannels ?? []) {
		provenanceRows.push({
			stage: "keşif", source: skipped.channel, language: "—", query: enDirect,
			status: "n/a", returned: null, reason: `çağrı yapılmadı: ${skipped.reason}`,
		});
	}
	for (const skipped of skippedByEnv) {
		provenanceRows.push({
			stage: "keşif", source: skipped.channel, language: "—", query: enDirect,
			status: "n/a", returned: null, reason: skipped.reason,
		});
	}
	for (const v of rawVariants) {
		const folded = foldTurkish(v.text).replace(/\s+/gu, " ").trim();
		const exact = v.text.normalize("NFC").replace(/İ/gu, "i").toLowerCase().replace(/\u0307/gu, "").replace(/\s+/gu, " ").trim();
		const langSeen = seenByLang.get(v.lang) ?? new Set<string>();
		seenByLang.set(v.lang, langSeen);
		if (langSeen.has(folded)) {
			provenanceRows.push({ stage: "keşif", source: "tüm keşif kanalları", language: v.lang, query: v.text, status: "n/a", returned: null, reason: "çağrı yapılmadı: varyant aynı" });
			continue;
		}
		langSeen.add(folded);
		const matchingTr = v.lang === "EN" ? trByExact.get(exact) : undefined;
		if (matchingTr) {
			matchingTr.enText ??= v.text;
			provenanceRows.push({ stage: "keşif", source: "tüm keşif kanalları", language: v.lang, query: v.text, status: "n/a", returned: null, reason: "çağrı yapılmadı: varyant aynı" });
			continue;
		}
		const entry: DiscoveryVariant = { ...v };
		if (v.lang === "TR" && !trByExact.has(exact)) trByExact.set(exact, entry);
		activeVariants.push(entry);
	}

	// Adım 1: Dil-akıllı yönlendirme + eşzamanlılık havuzu + sayfalama ile keşif.
	const rawRecords: ScrapeRecord[] = [];
	const scopeByChannel = new Map<string, ScrapeChannelBucket>();
	const plannedJobs: Array<{ channel: string; variant: DiscoveryVariant }> = [];
	for (const channel of discoveryChannels) {
		scopeByChannel.set(channel, { queries: [], okCount: 0, errorCount: 0, blockedCount: 0, errReason: null, returned: 0 });
		const routed = routeVariantsForChannel(channel, activeVariants);
		for (const skipped of routed.skipped) {
			provenanceRows.push({ stage: "keşif", source: channel, language: skipped.lang, query: skipped.text, status: "n/a", returned: null, reason: "çağrı yapılmadı: EN-only kanal" });
		}
		for (const variant of routed.run) plannedJobs.push({ channel, variant });
	}

	const discoveryTotal = plannedJobs.length;
	deps.progress?.update({
		phase: `${discoveryChannels.length} keşif kanalı taranıyor`,
		detail: `${activeVariants.length} sorgu varyantı · ${discoveryTotal} arama`,
		completed: 0,
		total: discoveryTotal,
		stages: [
			{ id: "discovery", label: `${discoveryChannels.length} Kanal Keşif`, status: "running", completed: 0, total: discoveryTotal },
			{ id: "citation_doi", label: "Künye→DOI", status: "pending" },
			{ id: "doi_matrix", label: "DOI Matrisi", status: "pending" },
			{ id: "render", label: `${styleLabel} & Dışa Aktarım`, status: "pending" },
		],
	}, { force: true });

	await runScrapeDiscoveryJobs({
		workspaceRoot, slug: baseSlug, plannedJobs, scopeByChannel, rawRecords, provenanceRows,
		searchFn, yearFrom, yearTo, maxPages, sort: input.sort, signal: deps.signal,
		progress: deps.progress, timeoutMs: deps.channelTimeoutMs, concurrency: deps.discoveryConcurrency,
	});

	if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	deps.progress?.setStage("discovery", { status: "done", completed: discoveryTotal, total: discoveryTotal }, { force: true });

	// Adım 2 & 3a: Tekilleştirme + 3 işçili eksik-DOI çözümü.
	let records = dedupeScrapeRecords(rawRecords);
	const attemptedArxivIds = new Set<string>();
	await resolveMissingDoisParallel({
		records, searchFn, extractRecord: (raw, src) => extractScrapeRecord(raw, src), mergeInto: mergeScrapeInto,
		provenanceRows, attemptedArxivIds, concurrency: 3, progress: deps.progress, signal: deps.signal,
	});

	// Adım 3b: DOI takip matrisi (bağlı DOI'ler dahil çok turlu).
	const unpaywallEmail =
		deps.unpaywallEmail !== undefined ? (deps.unpaywallEmail ?? "").trim() : (readResearchEnvValue("UNPAYWALL_EMAIL", workspaceRoot) ?? "").trim();
	const doiQueue: string[] = [];
	const queuedDois = new Set<string>();
	let doiQueueCapped = false;
	const enqueueDoi = (doi: string | null | undefined) => {
		const norm = normalizeDoi(doi);
		if (!norm || queuedDois.has(norm.toLowerCase())) return;
		if (doiQueue.length >= MAX_DOI_MATRIX_QUEUE) { doiQueueCapped = true; return; }
		queuedDois.add(norm.toLowerCase());
		doiQueue.push(norm);
	};
	for (const rec of records) enqueueDoi(rec.doi);

	const useBatchedMatrix = !deps.searchFn || Boolean(deps.batchHydrators) || deps.useBatchMatrix === true;
	const perDoiChannels: readonly string[] = useBatchedMatrix ? NON_BATCHED_DOI_CHANNELS : SCRAPE_DOI_MATRIX_CHANNELS;
	const seenPair = new Set<string>();
	const extraEnrichedRecords: ScrapeRecord[] = [];
	const recordsByDoiIndex = new Map<string, ScrapeRecord[]>();
	const indexRecordByDoi = (rec: ScrapeRecord): void => {
		const key = rec.doi?.toLowerCase();
		if (!key) return;
		const bucket = recordsByDoiIndex.get(key);
		if (bucket) bucket.push(rec);
		else recordsByDoiIndex.set(key, [rec]);
	};
	for (const rec of records) indexRecordByDoi(rec);
	const pushExtraEnriched = (rec: ScrapeRecord): void => {
		extraEnrichedRecords.push(rec);
		indexRecordByDoi(rec);
	};
	const lookupDoiTargets = (doiLower: string): ScrapeRecord[] => recordsByDoiIndex.get(doiLower)?.slice() ?? [];
	const skipSciDb = Boolean(input.skipSciDb) || isSciDbSkippedByEnv();
	let scidbInfraFailures = 0;
	let scidbCircuitOpen = false;
	let scidbCircuitReason: string | undefined;
	let unpaywallMissingLogged = false;
	let coreRateLimitCount = 0;
	let coreCircuitOpen = false;
	let unpaywallCircuitOpen = false;

	const applyBatchedHydration = async (batchDois: string[]): Promise<void> => {
		if (batchDois.length === 0) return;
		deps.progress?.update({ phase: "Toplu DOI matrisi yürütülüyor", detail: `${batchDois.length} DOI · 6 toplu kaynak`, completed: 0, total: Math.max(1, batchDois.length) });
		const hydrated = await runBatchedDoiHydration({ dois: batchDois, workspaceRoot, batchHydrators: deps.batchHydrators, signal: deps.signal, progress: deps.progress });
		for (const row of hydrated.provenanceRows) provenanceRows.push(row);
		for (const [doiLower, entries] of hydrated.recordsByDoi.entries()) {
			const targets = lookupDoiTargets(doiLower);
			for (const entry of entries) {
				const enriched = extractScrapeRecord(entry.raw, entry.source);
				if (enriched.preprintOfDoi) enqueueDoi(enriched.preprintOfDoi);
				if (enriched.publishedVersionDoi) enqueueDoi(enriched.publishedVersionDoi);
				if (enriched.doi && enriched.doi.toLowerCase() !== doiLower) {
					for (const t of targets) linkPreprintRelation(t, enriched);
					pushExtraEnriched(enriched);
					enqueueDoi(enriched.doi);
				} else if (targets.length > 0) {
					for (const t of targets) mergeScrapeInto(t, enriched);
				} else {
					pushExtraEnriched(enriched);
				}
			}
		}
		for (const [doiLower, arxivId] of hydrated.arxivIdsByDoi.entries()) {
			const bucket = recordsByDoiIndex.get(doiLower);
			if (bucket) for (const t of bucket) t.arxivId ??= arxivId;
		}
	};

	deps.progress?.setStage("doi_matrix", { status: doiQueue.length > 0 ? "running" : "skipped", completed: 0, total: doiQueue.length });
	let batchedUpTo = 0;
	let doiCursor = 0;
	let doiDone = 0;

	const runDoiWorkers = async (maxQueueIdx = Number.POSITIVE_INFINITY): Promise<void> => {
		const worker = async (): Promise<void> => {
			while (true) {
				if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
				const qIdx = doiCursor;
				if (qIdx >= Math.min(maxQueueIdx, doiQueue.length)) return;
				doiCursor += 1;
				const doi = doiQueue[qIdx]!;
				const targets = lookupDoiTargets(doi.toLowerCase());
				deps.progress?.setStage("doi_matrix", { status: "running", completed: doiDone, total: doiQueue.length });
				deps.progress?.update({
					phase: useBatchedMatrix ? "DOI matrisi yürütülüyor" : "DOI matrisi yürütülüyor",
					detail: `DOI ${doiDone + 1}/${doiQueue.length}: ${doi}`,
					completed: doiDone,
					total: Math.max(1, doiQueue.length),
					stats: [`${records.length} kayıt`, `${doiQueue.length} DOI`],
				});
				const outcomes = await Promise.all(
					perDoiChannels.map(async (source): Promise<{ kind: "skip" } | { kind: "row"; row: ScrapeProvenanceRow } | { kind: "ok"; source: string; row: ScrapeProvenanceRow; validHits: Record<string, unknown>[] }> => {
						if (source === "scidb" && skipSciDb) return { kind: "skip" };
						if (source === "scidb" && (scidbCircuitOpen || isScidbInfraBlocked())) {
							scidbCircuitOpen = true;
							const cause = scidbCircuitReason ?? getScidbInfraBlockInfo()?.label ?? "altyapı/ağ engeli";
							return { kind: "row", row: { stage: "DOI takibi", source: "scidb", language: "—", query: doi, status: "blocked", returned: null, reason: `devre kesici: ${cause} sonrası atlandı` } };
						}
						const pairKey = `${source}::${doi.toLowerCase()}`;
						if (seenPair.has(pairKey)) return { kind: "skip" };
						if (source === "arxiv" && targets.some((t) => t.arxivId && attemptedArxivIds.has(t.arxivId))) { seenPair.add(pairKey); return { kind: "row", row: { stage: "DOI takibi", source: "arxiv", language: "—", query: doi, status: "n/a", returned: null, reason: "bilinen arXiv kimliği zaten getirildi" } }; }
						if (useBatchedMatrix) {
							if (source === "arxiv" && !targets.some((t) => Boolean(t.arxivId)) && !/^10\.48550\/arxiv\./iu.test(doi)) return { kind: "skip" };
							if ((source === "biorxiv" || source === "medrxiv") && !doi.toLowerCase().startsWith("10.1101/")) return { kind: "skip" };
							if ((source === "dergipark" || source === "trdizin") && targets.length > 0 && !targets.some((t) => isTurkishLanguage(t.language) || t.sources.some((s) => ["trdizin", "dergipark", "yoktez", "harman"].includes(s)))) return { kind: "skip" };
						}
						seenPair.add(pairKey);
						if (source === "unpaywall" && (!unpaywallEmail || unpaywallCircuitOpen)) {
							if (unpaywallMissingLogged) return { kind: "skip" };
							unpaywallMissingLogged = true;
							return { kind: "row", row: { stage: "DOI takibi", source: "unpaywall", language: "—", query: doi, status: "error", returned: null, reason: "yapılandırma eksik: UNPAYWALL_EMAIL tanımlı değil" } };
						}
						if (source === "core" && coreCircuitOpen) return { kind: "row", row: { stage: "DOI takibi", source: "core", language: "—", query: doi, status: "blocked", returned: null, reason: "devre kesici: CORE hız sınırı (429) sonrası atlandı" } };
						const arxivTargetId = source === "arxiv" ? targets.find((t) => Boolean(t.arxivId))?.arxivId ?? undefined : undefined;
						const { query, limit } = buildMatrixQuery(source, arxivTargetId ?? doi);
						try {
							const res = await searchFn({ source: source as ScienceDatabaseSource, query, limit, signal: deps.signal });
							if (deps.signal?.aborted) throw new Error(ABORT_MESSAGE);
							const effectiveSource = typeof res.source === "string" && res.source ? res.source : source;
							if (res.blocked === true || res.status === "blocked") {
								if (source === "scidb") {
									const tripNow = isImmediateSciDbTrip(res) || isScidbInfraBlocked();
									scidbInfraFailures = tripNow ? SCIDB_BREAKER_THRESHOLD : scidbInfraFailures + 1;
									if (scidbInfraFailures >= SCIDB_BREAKER_THRESHOLD) {
										scidbCircuitOpen = true;
										scidbCircuitReason = formatSciDbTripReason(res.manualCheckRequired === true ? res : res.shortReason ?? res.blockedReason ?? res.note ?? res.error);
									}
								}
								const reason = cleanStr(res.note ?? res.message ?? res.error) ?? "kaynak anti-bot/erişim engeli döndürdü";
								return { kind: "row", row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: "blocked", returned: null, reason: reason.slice(0, 140) } };
							}
							if (source === "scidb") scidbInfraFailures = 0;
							if (source === "core") coreRateLimitCount = 0;
							const hits = Array.isArray(res.results) ? res.results : [];
							if (source === "scidb" && (res.doiNotInSciDb === true || hits.length === 0)) return { kind: "row", row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: "empty", returned: 0, reason: res.doiNotInSciDb === true ? "doiNotInSciDb" : "arşivde yok" } };
							const validHits = hits
								.filter((rawHit) => {
									if (!DOI_STRICT_MATCH_CHANNELS.has(source)) return true;
									const hitDoi = normalizeDoi(asObj(rawHit).doi);
									return hitDoi ? hitDoi.toLowerCase() === doi.toLowerCase() : source === "scidb";
								})
								.map(asObj);
							return {
								kind: "ok", source, validHits,
								row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: validHits.length > 0 ? "ok" : "empty", returned: validHits.length, linked: validHits.length > 0 ? `${validHits.length} eşleşme` : "0", reason: validHits.length > 0 ? "künye/bağlantı zenginleştirildi" : "eşleşen kayıt yok" },
							};
						} catch (error) {
							if (deps.signal?.aborted || isAbortError(error)) throw new Error(ABORT_MESSAGE);
							if (source === "scidb") {
								const tripNow = isImmediateSciDbTrip(error) || isScidbInfraBlocked();
								scidbInfraFailures = tripNow ? SCIDB_BREAKER_THRESHOLD : isSciDbBlocked(error) ? scidbInfraFailures + 1 : 0;
								if (scidbInfraFailures >= SCIDB_BREAKER_THRESHOLD) {
									scidbCircuitOpen = true;
									scidbCircuitReason = formatSciDbTripReason(error);
								}
							}
							const msg = error instanceof Error ? error.message : String(error);
							if (source === "core" && /429|hız sınır|rate limit/iu.test(msg)) {
								coreRateLimitCount += 1;
								if (coreRateLimitCount >= 2) coreCircuitOpen = true;
							}
							if (source === "unpaywall" && /UNPAYWALL_EMAIL/u.test(msg)) {
								unpaywallCircuitOpen = true;
								unpaywallMissingLogged = true;
							}
							return { kind: "row", row: { stage: "DOI takibi", source, language: "—", query, status: "error", returned: null, reason: msg.slice(0, 140) } };
						}
					}),
				);
				for (const item of outcomes) {
					if (item.kind === "skip") continue;
					if (item.kind === "ok") {
						for (const rawHit of item.validHits) {
							const enriched = extractScrapeRecord(rawHit, item.source);
							if (enriched.preprintOfDoi) enqueueDoi(enriched.preprintOfDoi);
							if (enriched.publishedVersionDoi) enqueueDoi(enriched.publishedVersionDoi);
							if (targets.length === 0 || (enriched.doi && enriched.doi.toLowerCase() !== doi.toLowerCase())) {
								pushExtraEnriched(enriched);
								if (enriched.doi) enqueueDoi(enriched.doi);
							} else {
								for (const t of targets) mergeScrapeInto(t, enriched);
							}
						}
					}
					provenanceRows.push(item.row);
				}
				doiDone += 1;
			}
		};
		const initialUpper = Math.min(maxQueueIdx, doiQueue.length);
		if (doiCursor < initialUpper) {
			await Promise.all(Array.from({ length: Math.min(DOI_MATRIX_CONCURRENCY, initialUpper - doiCursor) }, () => worker()));
		}
	};

	// Bağlı DOI'ler ikinci turda keşfedildiyse en fazla 2 turda tamamlanır.
	for (let pass = 0; pass < 2; pass += 1) {
		if (useBatchedMatrix && batchedUpTo < doiQueue.length) {
			const nextBatch = doiQueue.slice(batchedUpTo);
			batchedUpTo = doiQueue.length;
			await applyBatchedHydration(nextBatch);
		}
		const workerLimit = useBatchedMatrix && pass === 0 ? batchedUpTo : Number.POSITIVE_INFINITY;
		if (doiCursor < Math.min(workerLimit, doiQueue.length)) {
			await runDoiWorkers(workerLimit);
		}
		if (batchedUpTo >= doiQueue.length && doiCursor >= doiQueue.length) break;
	}

	if (doiQueueCapped) {
		provenanceRows.push({ stage: "DOI takibi", source: "doi_matrix", language: "—", query: `limit=${MAX_DOI_MATRIX_QUEUE}`, status: "empty", returned: 0, reason: `DOI kuyruğu güvenlik sınırı (${MAX_DOI_MATRIX_QUEUE}) aşıldığı için ek bağlı DOI'ler atlandı` });
	}

	deps.progress?.setStage("doi_matrix", { status: doiQueue.length > 0 ? "done" : "skipped", completed: doiQueue.length, total: doiQueue.length });
	deps.progress?.setStage("render", { status: "running" });
	deps.progress?.update({ phase: `${styleLabel} kaynakça ve dışa aktarım dosyaları yazılıyor`, detail: `${records.length} kayıt biçimleniyor`, completed: 1, total: 1 }, { force: true });

	if (deps.signal?.aborted) throw new Error(ABORT_MESSAGE);
	records = dedupeScrapeRecords([...records, ...extraEnrichedRecords]);

	const integrityByDoi = new Map<string, string>();
	let integritySummary: BatchScrapeResult["integritySummary"];
	let integrityWarnings: string[] = [];
	if (input.verifyIntegrity === true && records.length > 0) {
		const gate = await verifySourcesGate(records, {
			offlineOnly: true,
			strict: false,
			cachePath: deps.retractionWatchCachePath,
			signal: deps.signal,
		});
		for (const row of gate.report.results) {
			if (row.doi && row.status !== "unverified") integrityByDoi.set(row.doi.toLowerCase(), row.status);
		}
		for (const rec of records) {
			const status = rec.doi ? integrityByDoi.get(rec.doi.toLowerCase()) : undefined;
			if (status) rec.integrity = status;
			else if (rec.isRetracted) rec.integrity = "retracted";
		}
		integritySummary = {
			total: gate.report.summary.total, retracted: gate.report.summary.retracted,
			concern: gate.report.summary.concern, corrected: gate.report.summary.corrected,
			unverified: gate.report.summary.unverified, retractionWatchLoaded: gate.report.retractionWatchLoaded,
		};
		integrityWarnings = gate.warnings;
	}

	const resolveChannelStatus = (b: ScrapeChannelBucket, partialAsError: boolean): ScrapeScopeRow["status"] =>
		b.okCount === 0 && b.blockedCount > 0 ? "blocked"
		: b.okCount === 0 ? "error"
		: b.returned > 0 ? "ok"
		: b.blockedCount > 0 ? "blocked"
		: b.errorCount > 0 ? (partialAsError ? "error" : "partial_error")
		: "empty";

	const scopeRows: ScrapeScopeRow[] = discoveryChannels.map((channel) => {
		const b = scopeByChannel.get(channel)!;
		return { label: CHANNEL_LABELS[channel] ?? channel, query: b.queries.join(" / "), status: resolveChannelStatus(b, false), returned: b.okCount === 0 ? null : b.returned };
	});

	const channelStats = discoveryChannels.map((channel) => {
		const b = scopeByChannel.get(channel)!;
		return { channel, status: resolveChannelStatus(b, true), returned: b.okCount === 0 ? null : b.returned, ...(b.errReason ? { detail: b.errReason } : {}) };
	});

	const writeBib = exportFormats.includes("bib");
	const writeJson = exportFormats.includes("json");
	const writeCsv = exportFormats.includes("csv");
	const resolvedDois = records.filter((r) => Boolean(r.doi)).length;
	const doiStats = { resolved: resolvedDois, unresolved: records.length - resolvedDois };
	const sortNote = input.sort === "pub_date"
		? (() => {
			const unsupported = discoveryChannels.filter((ch) => !PUB_DATE_SORT_SUPPORTED_CHANNELS.has(ch));
			return unsupported.length > 0
				? `, sıralama: pub_date (desteklemeyen kanallar varsayılan sırada: ${unsupported.join(", ")})`
				: ", sıralama: pub_date";
		})()
		: input.sort ? `, sıralama: ${input.sort}` : "";
	const windowNotes = maxPages > 1 || input.sort ? `Keşif çağrısı başına limit: ${SCRAPE_DISCOVERY_PAGE_SIZE}, en fazla ${maxPages} sayfa${sortNote}` : undefined;

	if (deps.signal?.aborted) throw new Error(ABORT_MESSAGE);
	const allocated = allocateScrapePaths(workspaceRoot, baseSlug);
	let rendered: ReturnType<typeof renderScrapeOutputs>;
	try {
		rendered = renderScrapeOutputs({
			slug: allocated.slug, topic: cleanStr(input.topic) ?? trDirect, date: deps.date,
			queries: { turkishDirect: trDirect, turkishSynonym: trSyn, englishDirect: enDirect, englishSynonym: enSyn },
			scopeRows, windowNotes, records, provenanceRows,
			doiStats,
			reportRelativePath: allocated.reportPath.relative, provenanceRelativePath: allocated.provenancePath.relative,
			...(writeBib ? { bibRelativePath: allocated.bibPath.relative } : {}),
			...(writeJson ? { jsonRelativePath: allocated.jsonPath.relative } : {}),
			...(writeCsv ? { csvRelativePath: allocated.csvPath.relative } : {}),
			...(input.citationStyle ? { citationStyle: input.citationStyle } : {}),
			...(input.locale ? { locale: input.locale } : {}),
			...(integritySummary ? { integritySummary } : {}),
			...(integrityWarnings.length > 0 ? { integrityWarnings } : {}),
		});

		if (deps.signal?.aborted) throw new Error(ABORT_MESSAGE);
		writeScrapeBundle(allocated, {
			report: rendered.report,
			provenance: rendered.provenance,
			...(writeBib ? { bib: serializeScrapeBibtex(records) } : {}),
			...(writeJson ? { json: serializeScrapeCslJson(records) } : {}),
			...(writeCsv ? { csv: serializeScrapeCsv(records, { bom: true }) } : {}),
		});
	} catch (error) {
		try {
			const st = lstatSync(allocated.reportPath.absolute);
			if (st.isFile() && st.size === 0) unlinkSync(allocated.reportPath.absolute);
		} catch {}
		throw error;
	}

	// Kütüphane kaydı yalnızca rapor ve bundle başarıyla yazıldıktan sonra yapılır.
	let librarySaved: BatchScrapeResult["librarySaved"];
	let libraryWarning: string | undefined;
	if (deps.signal?.aborted) throw new Error(ABORT_MESSAGE);
	if (input.saveToLibrary !== false && records.length > 0) {
		try {
			const saved = upsertRecordsToLibrary({
				workspace: workspaceRoot,
				records: records.map((rec) => ({
					title: rec.title, authors: rec.authors, year: rec.year, venue: rec.venue,
					volume: rec.volume, issue: rec.issue, pages: rec.pages, doi: rec.doi, doiUrl: rec.doiUrl,
					url: rec.url, publisherUrl: rec.publisherUrl, pmid: rec.pmid, pmcid: rec.pmcid,
					type: rec.type, abstract: rec.abstract,
					integrity: rec.integrity ?? (rec.doi ? (integrityByDoi.get(rec.doi.toLowerCase()) ?? null) : null),
				})),
			});
			librarySaved = { libraryPath: saved.libraryPath, added: saved.added, updated: saved.updated, total: saved.total };
		} catch (error) {
			libraryWarning = `Kütüphane kaydı başarısız: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	deps.progress?.setStage("render", { status: "done", completed: 1, total: 1 }, { force: true });

	const allChannelsFailed = discoveryChannels.length > 0 && discoveryChannels.every((ch) => scopeByChannel.get(ch)!.okCount === 0);
	const failureNote = allChannelsFailed
		? `⚠ Uyarı: ${discoveryChannels.length} keşif kanalının hiçbiri başarılı yanıt vermedi (hata/engel); rapor boş olabilir, sonuç yokluğu kanıtı değildir.`
		: null;

	const reportUri = pathToFileURL(allocated.reportPath.absolute).href;
	const provenanceUri = pathToFileURL(allocated.provenancePath.absolute).href;
	const bibUri = writeBib ? pathToFileURL(allocated.bibPath.absolute).href : undefined;
	const jsonUri = writeJson ? pathToFileURL(allocated.jsonPath.absolute).href : undefined;
	const csvUri = writeCsv ? pathToFileURL(allocated.csvPath.absolute).href : undefined;

	const hasIntegrityHits = Boolean(integritySummary && (integritySummary.retracted > 0 || integritySummary.concern > 0 || integritySummary.corrected > 0));
	const integrityLine = integritySummary
		? (integritySummary.retractionWatchLoaded === false
			? (hasIntegrityHits
				? `- Çevrimdışı bütünlük: ${integritySummary.retracted} geri çekilmiş, ${integritySummary.concern} endişe, ${integritySummary.corrected} düzeltme (yerel Retraction Watch önbelleği yok; yalnız üstveri tarandı)`
				: `- Çevrimdışı bütünlük: taranamadı (yerel Retraction Watch önbelleği yok; ${integritySummary.total} kaynak doğrulanmadı)`)
			: `- Çevrimdışı bütünlük: ${integritySummary.retracted} geri çekilmiş, ${integritySummary.concern} endişe, ${integritySummary.corrected} düzeltme`)
		: null;

	return {
		slug: allocated.slug, reportPath: allocated.reportPath.relative, provenancePath: allocated.provenancePath.relative,
		reportUri, provenanceUri,
		...(writeBib ? { bibPath: allocated.bibPath.relative, bibUri } : {}),
		...(writeJson ? { jsonPath: allocated.jsonPath.relative, jsonUri } : {}),
		...(writeCsv ? { csvPath: allocated.csvPath.relative, csvUri } : {}),
		...(librarySaved ? { librarySaved } : {}),
		...(libraryWarning ? { libraryWarning } : {}),
		...(integritySummary ? { integritySummary } : {}),
		...(integrityWarnings.length > 0 ? { integrityWarnings } : {}),
		...(resolvedChannels.unknown.length > 0 ? { unknownChannels: resolvedChannels.unknown } : {}),
		channelStats,
		doiStats,
		records, digest: rendered.digest,
		...(allChannelsFailed ? { isError: true } : {}),
		summaryText: [
			...(failureNote ? [failureNote] : []),
			...(resolvedChannels.unknown.length > 0 ? [`⚠ Tanınmayan kanallar atlandı: ${resolvedChannels.unknown.join(", ")}`] : []),
			`Kaynak taraması tamamlandı (${records.length} tekil kayıt):`,
			`- Rapor: ${allocated.reportPath.relative} (${reportUri})`,
			`- Köken günlüğü: ${allocated.provenancePath.relative} (${provenanceUri})`,
			...(writeBib ? [`- BibTeX: ${allocated.bibPath.relative} (${bibUri})`] : []),
			...(writeJson ? [`- CSL-JSON: ${allocated.jsonPath.relative} (${jsonUri})`] : []),
			...(writeCsv ? [`- CSV: ${allocated.csvPath.relative} (${csvUri})`] : []),
			...(librarySaved ? [`- Kütüphane: ${librarySaved.libraryPath} (+${librarySaved.added} yeni, ${librarySaved.updated} güncel, toplam ${librarySaved.total})`] : []),
			...(libraryWarning ? [`- ⚠ ${libraryWarning}`] : []),
			...(integrityLine ? [integrityLine] : []),
		].join("\n"),
	};
}

function coerceStringArray(raw: unknown): string[] | undefined {
	if (Array.isArray(raw)) { const list = raw.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean); return list.length > 0 ? list : undefined; }
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) { try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) return coerceStringArray(parsed); } catch {} }
	const split = trimmed.split(/[,;]/u).map((s) => s.trim()).filter(Boolean);
	return split.length > 0 ? split : undefined;
}

function coerceBoolean(raw: unknown): boolean | undefined {
	if (typeof raw === "boolean") return raw;
	if (typeof raw === "string") {
		const norm = raw.trim().toLowerCase();
		if (norm === "true" || norm === "1" || norm === "evet") return true;
		if (norm === "false" || norm === "0" || norm === "hayir" || norm === "hayır") return false;
	}
	return undefined;
}

export function registerBatchScrapeTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_kaynak_tara",
		label: "KATIP Kaynak ve Erişim Tarayıcısı (/scrape)",
		description: "Dil-akıllı keşif kanallarında TR/EN sorgu varyantlarını (sayfalama/sıralama ile) tarar, eksik DOI'leri 3 işçiyle çözer, toplu DOI matrisini çalıştırır ve APA 7/İSNAD/IEEE/Vancouver + BibTeX/CSL-JSON/CSV dosyalarını üretir.",
		promptSnippet: "`/scrape` iş akışı için tek tek arama yapmak yerine `katip_kaynak_tara` çağırın; Türkçe/İngilizce sorgu varyantlarını verin.",
		prepareArguments: (args) => {
			if (!args || typeof args !== "object" || Array.isArray(args)) return args as never;
			const input = { ...(args as Record<string, unknown>) };
			for (const key of ["topic", "turkishSynonym", "englishSynonym", "yearFrom", "yearTo", "skipSciDb", "maxPages", "sort", "channels", "domainHint", "exportFormats", "citationStyle", "locale", "saveToLibrary", "verifyIntegrity"]) {
				if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
			}
			for (const numKey of ["yearFrom", "yearTo", "maxPages"]) {
				const raw = input[numKey];
				if (typeof raw === "string" && /^\d+$/u.test(raw.trim())) input[numKey] = Number(raw.trim());
			}
			for (const boolKey of ["saveToLibrary", "verifyIntegrity", "skipSciDb"]) {
				if (boolKey in input) {
					const parsed = coerceBoolean(input[boolKey]);
					if (parsed !== undefined) input[boolKey] = parsed;
				}
			}
			if (typeof input.sort === "string") input.sort = input.sort.trim().toLowerCase();
			if (typeof input.citationStyle === "string") input.citationStyle = input.citationStyle.trim().toLowerCase();
			if ("channels" in input) { const list = coerceStringArray(input.channels); if (list) input.channels = list; else delete input.channels; }
			if ("exportFormats" in input) {
				if ((Array.isArray(input.exportFormats) && input.exportFormats.length === 0) || (typeof input.exportFormats === "string" && input.exportFormats.trim() === "[]")) input.exportFormats = [];
				else { const list = coerceStringArray(input.exportFormats)?.map((s) => s.toLowerCase()); if (list) input.exportFormats = list; else delete input.exportFormats; }
			}
			return input as never;
		},
		parameters: Type.Object(
			{
				slug: Type.String({ description: "Kısa çalışma adı (küçük harf, tireli, ≤5 sözcük)." }),
				topic: Type.Optional(Type.String({ description: "Kullanıcının özgün konusu." })),
				turkishDirect: Type.String({ description: "Konunun doğrudan Türkçe karşılığı." }),
				turkishSynonym: Type.Optional(Type.String({ description: "Yerleşik Türkçe eş anlamlı." })),
				englishDirect: Type.String({ description: "Konunun İngilizce karşılığı." }),
				englishSynonym: Type.Optional(Type.String({ description: "Yerleşik İngilizce eş anlamlı." })),
				yearFrom: Type.Optional(Type.Number({ description: "İsteğe bağlı başlangıç yılı (tam sayı)." })),
				yearTo: Type.Optional(Type.Number({ description: "İsteğe bağlı bitiş yılı (tam sayı)." })),
				skipSciDb: Type.Optional(Type.Boolean({ description: "Yalnızca testler için SciDB adımını atlar." })),
				maxPages: Type.Optional(Type.Number({ description: "Kanal başına en fazla sayfa sayısı (1-5; varsayılan 1)." })),
				sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("pub_date")], { description: "Keşif sıralaması (relevance veya pub_date)." })),
				channels: Type.Optional(Type.Array(Type.String(), { description: "İsteğe bağlı keşif kanalı alt kümesi." })),
				domainHint: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("general"), Type.Literal("biomed"), Type.Literal("cs"), Type.Literal("education"), Type.Literal("social"), Type.Literal("engineering")], { description: "İsteğe bağlı konu alanı yönlendirmesi." })),
				exportFormats: Type.Optional(Type.Array(Type.Union([Type.Literal("bib"), Type.Literal("json"), Type.Literal("csv")]), { description: "Üretilecek dışa aktarım biçimleri (varsayılan: bib, json, csv)." })),
				citationStyle: Type.Optional(Type.Union([Type.Literal("apa"), Type.Literal("isnad"), Type.Literal("ieee"), Type.Literal("vancouver"), Type.Literal("numeric")], { description: "Kaynakça stili: apa, isnad, ieee, vancouver veya numeric." })),
				locale: Type.Optional(Type.Union([Type.Literal("tr-TR"), Type.Literal("en-US")], { description: "Kaynakça dili: tr-TR veya en-US." })),
				saveToLibrary: Type.Optional(Type.Boolean({ description: "Tekilleştirilen kayıtları outputs/.library/references.json içine kaydeder (varsayılan: true)." })),
				verifyIntegrity: Type.Optional(Type.Boolean({ description: "Yerel Retraction Watch önbelleğiyle çevrimdışı bütünlük denetimi çalıştırır." })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const progress = createToolProgressReporter(onUpdate, { initialPhase: "Kaynak taraması hazırlanıyor", detail: params.turkishDirect });
			try {
				const result = await runBatchScrape({ workspace: ctx.cwd, ...params }, { progress, signal });
				return {
					...(result.isError ? { isError: true } : {}),
					content: [{ type: "text", text: result.summaryText }],
					details: {
						slug: result.slug,
						reportPath: result.reportPath,
						provenancePath: result.provenancePath,
						bibPath: result.bibPath,
						jsonPath: result.jsonPath,
						csvPath: result.csvPath,
						recordCount: result.records.length,
						digest: result.digest,
						doiStats: result.doiStats,
						channelStats: result.channelStats,
						librarySaved: result.librarySaved,
						libraryWarning: result.libraryWarning,
						integritySummary: result.integritySummary,
						saveToLibrary: params.saveToLibrary !== false,
					},
				};
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return { isError: true, content: [{ type: "text", text: `katip_kaynak_tara hatası: ${msg}` }], details: { error: msg } };
			}
		},
	});
}
