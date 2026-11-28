// `katip_kaynak_tara` — `/scrape` deterministik çok dilli kaynak ve DOI/erişim
// verisi toplayıcısı. Alaka puanı, sentez veya `citations`/`integrity`/`merge` yoktur.
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	SCRAPE_DOI_MATRIX_CHANNELS, SCRAPE_EXTENDED_DISCOVERY_CHANNELS, YEAR_FLAG_CHANNELS,
	allocateScrapePaths, foldSlugText, foldTurkish, normalizeDoi,
	renderScrapeOutputs, resolveWorkspaceRoot,
	serializeScrapeBibtex, serializeScrapeCslJson, serializeScrapeCsv,
	upsertRecordsToLibrary, verifyReferencesIntegrity, writeScrapeBundle,
	type ScrapeProvenanceRow, type ScrapeRecord, type ScrapeScopeRow,
} from "../../../scripts/lib/research/index.mjs";
import { asObj, cleanStr as rawCleanStr } from "../../../scripts/lib/research/inventory-biblio.mjs";
import { scienceDatabaseSearch, type ScienceDatabaseSearchParams, type ScienceDatabaseSource } from "../databases/science-databases.js";
import { SciDbBlockedError } from "../databases/science-database-scidb.js";
import { createToolProgressReporter, type ToolProgressReporter } from "../ui/tool-progress.js";
import { dedupeScrapeRecords, extractScrapeRecord, mergeScrapeInto, readResearchEnvValue } from "./batch-doi-enrich.js";
import {
	resolveMissingDoisParallel, routeVariantsForChannel, runBatchedDoiHydration,
	type BatchHydrators, type DiscoveryVariant,
} from "./batch-scrape-matrix.js";

const MAX_DOI_MATRIX_QUEUE = 120;
const DOI_MATRIX_CONCURRENCY = 3;
const SCIDB_BREAKER_THRESHOLD = 3;
const DISCOVERY_PAGE_SIZE = 20;
const NON_BATCHED_DOI_CHANNELS = ["trdizin", "dergipark", "doaj", "core", "biorxiv", "medrxiv", "arxiv", "scidb", "unpaywall"] as const;
const YEAR_FLAG_SET = new Set<string>(YEAR_FLAG_CHANNELS);
const EXTENDED_DISCOVERY_SET = new Set<string>(SCRAPE_EXTENDED_DISCOVERY_CHANNELS);
const VALID_EXPORT_FORMATS = new Set<ScrapeExportFormat>(["bib", "json", "csv"]);

export type ScrapeSearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;
export type ScrapeExportFormat = "bib" | "json" | "csv";

export interface BatchScrapeInput {
	workspace: string; slug: string; topic?: string;
	turkishDirect: string; turkishSynonym?: string;
	englishDirect: string; englishSynonym?: string;
	yearFrom?: number; yearTo?: number; skipSciDb?: boolean;
	maxPages?: number; sort?: "relevance" | "pub_date";
	channels?: string[]; exportFormats?: ScrapeExportFormat[];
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
	integritySummary?: { total: number; retracted: number; concern: number; corrected: number; unverified: number };
	records: ScrapeRecord[]; digest: string; summaryText: string;
	/** Tüm keşif kanalları hata/engel döndürdüğünde `true`. */
	isError?: boolean;
}

export interface BatchScrapeDeps {
	searchFn?: ScrapeSearchFn; unpaywallEmail?: string | null; date?: string;
	progress?: ToolProgressReporter; signal?: AbortSignal;
	batchHydrators?: BatchHydrators; useBatchMatrix?: boolean;
	retractionWatchCachePath?: string;
}

const CHANNEL_LABELS: Record<string, string> = {
	semanticscholar: "Semantic Scholar", openalex: "OpenAlex", crossref: "Crossref", pubmed: "PubMed",
	europepmc: "Europe PMC", trdizin: "TR Dizin (TR + EN)", yoktez: "YÖK Tez (TR + EN)",
	dergipark: "DergiPark (TR + EN)", doaj: "DOAJ", core: "CORE", biorxiv: "bioRxiv", medrxiv: "medRxiv",
	openaire: "OpenAIRE (TR + EN)", datacite: "DataCite", harman: "ULAKBİM Harman (TR + EN)",
	osf: "OSF Preprints", zenodo: "Zenodo", clinicaltrials: "ClinicalTrials.gov", dblp: "DBLP", eric: "ERIC",
};

const cleanStr = (value: unknown): string | null => rawCleanStr(value) ?? null;
const isSciDbBlocked = (error: unknown): boolean =>
	error instanceof SciDbBlockedError || /DDoS-Guard|çerez|cookie|erişilemedi|ulaşılamadı|blocked/iu.test(error instanceof Error ? error.message : String(error));

const RELAX_STOPWORDS = new Set<string>([
	"a", "an", "and", "are", "as", "at", "between", "by", "for", "from", "in", "into", "is", "of", "on", "or", "the", "to", "with",
	"bir", "bu", "da", "de", "icin", "için", "ile", "mi", "mı", "mu", "mü", "ve", "veya",
]);

/** Katı AND uygulayan kanallarda ≥4 içerik terimli 0/0 sorguyu tek kontrollü 3 terimli sorguya gevşetir. */
export function relaxLongQuery(baseQuery: string): string | null {
	const trimmed = baseQuery.trim();
	if (!trimmed) return null;
	if (/["()]|\b(?:OR|AND|NOT)\b|^(?:semantic|openalex_\w+|trdizin_\w+|dergipark_\w+|arxiv\w*|pmid|pmcid|doi|article|fulltext):/iu.test(trimmed)) {
		return null;
	}
	const tokens = trimmed.split(/\s+/u).filter(Boolean);
	const content: string[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const folded = foldTurkish(token).toLowerCase().trim();
		if (!folded || RELAX_STOPWORDS.has(folded) || seen.has(folded)) continue;
		seen.add(folded);
		content.push(token);
	}
	if (content.length < 4) return null;
	const relaxed = content.slice(0, 3).join(" ");
	return relaxed.toLowerCase() === trimmed.toLowerCase() ? null : relaxed;
}

function formatQuery(channel: string, base: string, yearFrom?: number, yearTo?: number): string {
	let query = base.trim();
	if (YEAR_FLAG_SET.has(channel)) {
		const parts = [query];
		if (yearFrom !== undefined && !/\byear_from=/iu.test(query)) parts.push(`year_from=${yearFrom}`);
		if (yearTo !== undefined && !/\byear_to=/iu.test(query)) parts.push(`year_to=${yearTo}`);
		query = parts.join(" ");
	} else if ((channel === "biorxiv" || channel === "medrxiv" || channel === "pubmed") && (yearFrom !== undefined || yearTo !== undefined) && !/\bdate_from=/iu.test(query) && !/\bdate_to=/iu.test(query)) {
		const isPubmed = channel === "pubmed";
		const fromY = yearFrom ?? (isPubmed ? 1900 : 2000);
		const toY = yearTo ?? new Date().getUTCFullYear();
		const sep = isPubmed ? "/" : "-";
		if (fromY <= toY) query = `${query} date_from=${fromY}${sep}01${sep}01 date_to=${toY}${sep}12${sep}31`;
	}
	if ((channel === "openalex" || channel === "europepmc") && !/\babstracts=/iu.test(query)) query = `${query} abstracts=true`;
	return query;
}

function recordDiscoveryOutcome(params: {
	res: Record<string, unknown>; channel: string; lang: string; label: string;
	variantText: string; okReason: string; emptyReason: string;
	bucket: { okCount: number; blockedCount: number; returned: number };
	rawRecords: ScrapeRecord[]; provenanceRows: ScrapeProvenanceRow[];
}): { blocked: boolean; hits: unknown[] } {
	const { res, channel, lang, label, variantText, okReason, emptyReason, bucket, rawRecords, provenanceRows } = params;
	const effectiveSource = typeof res.source === "string" && res.source ? res.source : channel;
	if (res.blocked === true || res.status === "blocked") {
		bucket.blockedCount += 1;
		const reason = cleanStr(res.note ?? res.message ?? res.error) ?? "kaynak anti-bot/erişim engeli döndürdü";
		provenanceRows.push({ stage: "keşif", source: channel, effectiveSource, language: lang, query: label, status: "blocked", returned: null, reason: reason.slice(0, 160) });
		return { blocked: true, hits: [] };
	}
	const hits = Array.isArray(res.results) ? res.results : [];
	bucket.okCount += 1;
	bucket.returned += hits.length;
	for (const hit of hits) rawRecords.push(extractScrapeRecord(hit, channel, `${lang}: ${variantText}`));
	provenanceRows.push({
		stage: "keşif", source: channel, effectiveSource, language: lang, query: label,
		status: hits.length > 0 ? "ok" : "empty", returned: hits.length,
		linked: hits.length > 0 ? `${hits.length} aday` : "0",
		reason: hits.length > 0 ? okReason : emptyReason,
	});
	return { blocked: false, hits };
}

function buildMatrixQuery(source: string, doi: string): { query: string; limit: number } {
	if (source === "openalex") return { query: `openalex_get_work:${doi}`, limit: 1 };
	if (source === "trdizin") return { query: `trdizin_doi:${doi}`, limit: 1 };
	if (source === "pubmed") return { query: `${doi}[AID]`, limit: 3 };
	if (source === "europepmc") return { query: `DOI:${doi}`, limit: 3 };
	if (source === "crossref") return { query: doi, limit: 3 };
	return { query: doi, limit: 1 };
}

function resolveDiscoveryChannels(channels?: string[]): string[] {
	if (!Array.isArray(channels) || channels.length === 0) return [...SCRAPE_EXTENDED_DISCOVERY_CHANNELS];
	const valid = [...new Set(channels.map((ch) => ch.trim().toLowerCase()).filter((ch) => EXTENDED_DISCOVERY_SET.has(ch)))];
	if (valid.length === 0) throw new Error("katip_kaynak_tara için en az bir geçerli keşif kanalı gerekir.");
	return valid;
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
	const searchFn = deps.searchFn ?? scienceDatabaseSearch;
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const baseSlug = foldSlugText(input.slug).split("-").filter(Boolean).slice(0, 8).join("-");
	if (!baseSlug || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(baseSlug)) throw new Error(`Geçersiz scrape slug'ı: "${input.slug}".`);
	const trDirect = cleanStr(input.turkishDirect);
	const enDirect = cleanStr(input.englishDirect);
	if (!trDirect || !enDirect) throw new Error("katip_kaynak_tara için turkishDirect ve englishDirect zorunludur.");
	const trSyn = cleanStr(input.turkishSynonym);
	const enSyn = cleanStr(input.englishSynonym);
	const discoveryChannels = resolveDiscoveryChannels(input.channels);
	const maxPages = clampMaxPages(input.maxPages);
	const exportFormats = resolveExportFormats(input.exportFormats);

	const rawVariants: DiscoveryVariant[] = [
		{ lang: "TR", text: trDirect, label: "doğrudan TR" },
		...(trSyn ? [{ lang: "TR", text: trSyn, label: "eş anlamlı TR" }] : []),
		{ lang: "EN", text: enDirect, label: "doğrudan EN" },
		...(enSyn ? [{ lang: "EN", text: enSyn, label: "eş anlamlı EN" }] : []),
	];
	const seenQueryNorm = new Set<string>();
	const activeVariants: DiscoveryVariant[] = [];
	const provenanceRows: ScrapeProvenanceRow[] = [];
	for (const v of rawVariants) {
		const norm = foldTurkish(v.text).replace(/\s+/gu, " ").trim();
		if (seenQueryNorm.has(norm)) {
			provenanceRows.push({ stage: "keşif", source: "tüm keşif kanalları", language: v.lang, query: v.text, status: "n/a", returned: null, reason: "çağrı yapılmadı: varyant aynı" });
			continue;
		}
		seenQueryNorm.add(norm);
		activeVariants.push(v);
	}

	// Adım 1: Dil-akıllı yönlendirme + sayfalama (`maxPages`) ile keşif.
	const rawRecords: ScrapeRecord[] = [];
	const scopeByChannel = new Map<string, { queries: string[]; okCount: number; blockedCount: number; errReason: string | null; returned: number }>();
	const plannedJobs: Array<{ channel: string; variant: DiscoveryVariant }> = [];
	for (const channel of discoveryChannels) {
		scopeByChannel.set(channel, { queries: [], okCount: 0, blockedCount: 0, errReason: null, returned: 0 });
		const routed = routeVariantsForChannel(channel, activeVariants);
		for (const skipped of routed.skipped) {
			provenanceRows.push({ stage: "keşif", source: channel, language: skipped.lang, query: skipped.text, status: "n/a", returned: null, reason: "çağrı yapılmadı: EN-only kanal" });
		}
		for (const variant of routed.run) plannedJobs.push({ channel, variant });
	}

	const discoveryTotal = plannedJobs.length;
	let discoveryDone = 0;
	deps.progress?.update({
		phase: `${discoveryChannels.length} keşif kanalı taranıyor`,
		detail: `${activeVariants.length} sorgu varyantı · ${discoveryTotal} arama`,
		completed: 0,
		total: discoveryTotal,
		stages: [
			{ id: "discovery", label: `${discoveryChannels.length} Kanal Keşif`, status: "running", completed: 0, total: discoveryTotal },
			{ id: "citation_doi", label: "Künye→DOI", status: "pending" },
			{ id: "doi_matrix", label: "DOI Matrisi", status: "pending" },
			{ id: "render", label: "APA 7 & Dışa Aktarım", status: "pending" },
		],
	}, { force: true });

	await Promise.all(
		plannedJobs.map(async ({ channel, variant }) => {
			let activeQuery = formatQuery(channel, variant.text, input.yearFrom, input.yearTo);
			let activeVariantText = variant.text;
			const bucket = scopeByChannel.get(channel)!;
			bucket.queries.push(activeQuery);
			const sortParam = input.sort ? { sort: input.sort } : channel === "semanticscholar" ? { sort: "relevance" as const } : {};
			for (let page = 0; page < maxPages; page += 1) {
				if (deps.signal?.aborted) break;
				const qLabel = maxPages > 1 ? `${activeQuery} [sayfa ${page + 1}]` : activeQuery;
				try {
					const res = await searchFn({
						source: channel as ScienceDatabaseSource, query: activeQuery, limit: DISCOVERY_PAGE_SIZE, offset: page * DISCOVERY_PAGE_SIZE,
						...sortParam, signal: deps.signal,
					});
					const { blocked, hits } = recordDiscoveryOutcome({
						res, channel, lang: variant.lang, label: qLabel, variantText: activeVariantText,
						okReason: `${variant.label} keşfi`, emptyReason: "kayıt döndürmedi", bucket, rawRecords, provenanceRows,
					});
					if (blocked) break;
					if (page === 0 && hits.length === 0 && !deps.signal?.aborted) {
						const relaxedBase = relaxLongQuery(variant.text);
						if (relaxedBase) {
							const relaxedQuery = formatQuery(channel, relaxedBase, input.yearFrom, input.yearTo);
							const relLabel = maxPages > 1 ? `${relaxedQuery} [sayfa 1]` : relaxedQuery;
							try {
								const relRes = await searchFn({
									source: channel as ScienceDatabaseSource, query: relaxedQuery, limit: DISCOVERY_PAGE_SIZE, offset: 0,
									...sortParam, signal: deps.signal,
								});
								const rel = recordDiscoveryOutcome({
									res: relRes, channel, lang: variant.lang, label: relLabel, variantText: `${relaxedBase} (gevşetilmiş)`,
									okReason: `${variant.label} keşfi (gevşetilmiş sorgu)`, emptyReason: "gevşetilmiş sorgu da kayıt döndürmedi",
									bucket, rawRecords, provenanceRows,
								});
								if (rel.blocked) break;
								if (rel.hits.length >= DISCOVERY_PAGE_SIZE && relRes.hasMore !== false) {
									activeQuery = relaxedQuery;
									activeVariantText = `${relaxedBase} (gevşetilmiş)`;
									continue;
								}
							} catch (relError) {
								const relMsg = relError instanceof Error ? relError.message : String(relError);
								bucket.errReason ??= relMsg.slice(0, 120);
								provenanceRows.push({ stage: "keşif", source: channel, language: variant.lang, query: relLabel, status: "error", returned: null, reason: relMsg.slice(0, 160) });
							}
						}
						break;
					}
					if (hits.length < DISCOVERY_PAGE_SIZE || res.hasMore === false) break;
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					bucket.errReason ??= msg.slice(0, 120);
					provenanceRows.push({ stage: "keşif", source: channel, language: variant.lang, query: qLabel, status: "error", returned: null, reason: msg.slice(0, 160) });
					break;
				}
			}
			discoveryDone += 1;
			deps.progress?.setStage("discovery", { status: "running", completed: discoveryDone, total: discoveryTotal });
			deps.progress?.update({ completed: discoveryDone, total: discoveryTotal, detail: `${channel} (${variant.lang}) · ${rawRecords.length} ham kayıt`, stats: [`${rawRecords.length} ham kayıt`] });
		}),
	);

	if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	deps.progress?.setStage("discovery", { status: "done", completed: discoveryTotal, total: discoveryTotal }, { force: true });

	// Adım 2 & 3a: Tekilleştirme + 3 işçili eksik-DOI çözümü.
	let records = dedupeScrapeRecords(rawRecords);
	const attemptedArxivIds = new Set<string>();
	await resolveMissingDoisParallel({
		records, searchFn, extractRecord: (raw, src) => extractScrapeRecord(raw, src), mergeInto: mergeScrapeInto,
		provenanceRows, attemptedArxivIds, concurrency: 3, progress: deps.progress, signal: deps.signal,
	});

	// Adım 3b: DOI takip matrisi (toplu batch veya eski per-DOI mock yolu).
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
	let scidbInfraFailures = 0;
	let scidbCircuitOpen = false;

	const applyBatchedHydration = async (batchDois: string[]): Promise<void> => {
		if (batchDois.length === 0) return;
		deps.progress?.update({ phase: "Toplu DOI matrisi yürütülüyor", detail: `${batchDois.length} DOI · 6 toplu kaynak`, completed: 0, total: Math.max(1, batchDois.length) });
		const hydrated = await runBatchedDoiHydration({ dois: batchDois, workspaceRoot, batchHydrators: deps.batchHydrators, signal: deps.signal, progress: deps.progress });
		for (const row of hydrated.provenanceRows) provenanceRows.push(row);
		for (const [doiLower, entries] of hydrated.recordsByDoi.entries()) {
			const targets = records.filter((r) => r.doi?.toLowerCase() === doiLower);
			for (const entry of entries) {
				const enriched = extractScrapeRecord(entry.raw, entry.source);
				if (enriched.preprintOfDoi) enqueueDoi(enriched.preprintOfDoi);
				if (enriched.publishedVersionDoi) enqueueDoi(enriched.publishedVersionDoi);
				if (targets.length > 0) for (const t of targets) mergeScrapeInto(t, enriched);
				else extraEnrichedRecords.push(enriched);
			}
		}
		for (const [doiLower, arxivId] of hydrated.arxivIdsByDoi.entries()) {
			for (const t of records.filter((r) => r.doi?.toLowerCase() === doiLower)) t.arxivId ??= arxivId;
		}
	};

	deps.progress?.setStage("doi_matrix", { status: doiQueue.length > 0 ? "running" : "skipped", completed: 0, total: doiQueue.length });
	const initialBatchCount = doiQueue.length;
	if (useBatchedMatrix && doiQueue.length > 0) await applyBatchedHydration([...doiQueue]);

	let doiCursor = 0;
	let doiDone = 0;
	let unpaywallMissingLogged = false;
	let coreRateLimitCount = 0;
	let coreCircuitOpen = false;
	let unpaywallCircuitOpen = false;
	const doiWorker = async (): Promise<void> => {
		while (true) {
			if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
			const qIdx = doiCursor;
			if (qIdx >= doiQueue.length) return;
			doiCursor += 1;
			const doi = doiQueue[qIdx]!;
			const targets = records.filter((r) => r.doi?.toLowerCase() === doi.toLowerCase());
			deps.progress?.setStage("doi_matrix", { status: "running", completed: doiDone, total: doiQueue.length });
			deps.progress?.update({
				phase: useBatchedMatrix ? "DOI matrisi yürütülüyor" : "13 kaynaklı DOI matrisi yürütülüyor",
				detail: `DOI ${doiDone + 1}/${doiQueue.length}: ${doi}`,
				completed: doiDone,
				total: Math.max(1, doiQueue.length),
				stats: [`${records.length} kayıt`, `${doiQueue.length} DOI`],
			});
			const outcomes = await Promise.all(
				perDoiChannels.map(async (source): Promise<{ kind: "skip" } | { kind: "row"; row: ScrapeProvenanceRow } | { kind: "ok"; source: string; row: ScrapeProvenanceRow; validHits: Record<string, unknown>[] }> => {
					if (source === "scidb" && input.skipSciDb) return { kind: "skip" };
					if (source === "scidb" && scidbCircuitOpen) return { kind: "row", row: { stage: "DOI takibi", source: "scidb", language: "—", query: doi, status: "blocked", returned: null, reason: `devre kesici: üst üste ${SCIDB_BREAKER_THRESHOLD} altyapı/çerez engeli sonrası atlandı` } };
					const pairKey = `${source}::${doi.toLowerCase()}`;
					if (seenPair.has(pairKey)) return { kind: "skip" };
					seenPair.add(pairKey);
					if (source === "arxiv" && targets.some((t) => t.arxivId && attemptedArxivIds.has(t.arxivId))) return { kind: "row", row: { stage: "DOI takibi", source: "arxiv", language: "—", query: doi, status: "n/a", returned: null, reason: "bilinen arXiv kimliği zaten getirildi" } };
					if (useBatchedMatrix) {
						if (source === "arxiv" && !targets.some((t) => Boolean(t.arxivId)) && !/^10\.48550\/arxiv\./iu.test(doi)) return { kind: "skip" };
						if ((source === "biorxiv" || source === "medrxiv") && !doi.toLowerCase().startsWith("10.1101/")) return { kind: "skip" };
						if ((source === "dergipark" || source === "trdizin") && !targets.some((t) => t.language?.toLowerCase().startsWith("tr") || t.sources.some((s) => ["trdizin", "dergipark", "yoktez", "harman"].includes(s)))) return { kind: "skip" };
					}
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
						const effectiveSource = typeof res.source === "string" && res.source ? res.source : source;
						if (res.blocked === true || res.status === "blocked") {
							if (source === "scidb") {
								scidbInfraFailures += 1;
								if (scidbInfraFailures >= SCIDB_BREAKER_THRESHOLD) scidbCircuitOpen = true;
							}
							const reason = cleanStr(res.note ?? res.message ?? res.error) ?? "kaynak anti-bot/erişim engeli döndürdü";
							return { kind: "row", row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: "blocked", returned: null, reason: reason.slice(0, 140) } };
						}
						if (source === "scidb") scidbInfraFailures = 0;
						if (source === "core") coreRateLimitCount = 0;
						const hits = Array.isArray(res.results) ? res.results : [];
						if (source === "scidb" && (res.doiNotInSciDb === true || hits.length === 0)) return { kind: "row", row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: "empty", returned: 0, reason: res.doiNotInSciDb === true ? "doiNotInSciDb" : "arşivde yok" } };
						const validHits = hits
							.filter((rawHit) => (["crossref", "pubmed", "europepmc", "dergipark"].includes(source) ? normalizeDoi(asObj(rawHit).doi)?.toLowerCase() === doi.toLowerCase() : true))
							.map(asObj);
						return {
							kind: "ok", source, validHits,
							row: { stage: "DOI takibi", source, effectiveSource, language: "—", query, status: validHits.length > 0 ? "ok" : "empty", returned: validHits.length, linked: validHits.length > 0 ? `${validHits.length} eşleşme` : "0", reason: validHits.length > 0 ? "künye/bağlantı zenginleştirildi" : "eşleşen kayıt yok" },
						};
					} catch (error) {
						if (source === "scidb") {
							scidbInfraFailures = isSciDbBlocked(error) ? scidbInfraFailures + 1 : 0;
							if (scidbInfraFailures >= SCIDB_BREAKER_THRESHOLD) scidbCircuitOpen = true;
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
						if (enriched.doi && enriched.doi.toLowerCase() !== doi.toLowerCase()) {
							extraEnrichedRecords.push(enriched);
							enqueueDoi(enriched.doi);
						} else for (const t of targets) mergeScrapeInto(t, enriched);
					}
				}
				provenanceRows.push(item.row);
			}
			doiDone += 1;
		}
	};
	if (doiQueue.length > 0) {
		await Promise.all(Array.from({ length: Math.min(DOI_MATRIX_CONCURRENCY, doiQueue.length) }, () => doiWorker()));
	}
	if (useBatchedMatrix && doiQueue.length > initialBatchCount) await applyBatchedHydration(doiQueue.slice(initialBatchCount));
	if (doiQueueCapped) {
		provenanceRows.push({ stage: "DOI takibi", source: "doi_matrix", language: "—", query: `limit=${MAX_DOI_MATRIX_QUEUE}`, status: "empty", returned: 0, reason: `DOI kuyruğu güvenlik sınırı (${MAX_DOI_MATRIX_QUEUE}) aşıldığı için ek bağlı DOI'ler atlandı` });
	}

	deps.progress?.setStage("doi_matrix", { status: doiQueue.length > 0 ? "done" : "skipped", completed: doiQueue.length, total: doiQueue.length });
	deps.progress?.setStage("render", { status: "running" });
	deps.progress?.update({ phase: "APA 7 kaynakça ve dışa aktarım dosyaları yazılıyor", detail: `${records.length} kayıt biçimleniyor`, completed: 1, total: 1 }, { force: true });

	records = dedupeScrapeRecords([...records, ...extraEnrichedRecords]);
	const integrityByDoi = new Map<string, string>();
	let integritySummary: BatchScrapeResult["integritySummary"];
	if (input.verifyIntegrity === true && records.length > 0) {
		const report = await verifyReferencesIntegrity(
			records.map((rec) => ({ title: rec.title, doi: rec.doi ?? undefined, doiUrl: rec.doiUrl ?? undefined, url: rec.url ?? undefined })),
			{ offlineOnly: true, cachePath: deps.retractionWatchCachePath },
		);
		for (const row of report.results) {
			if (row.doi && row.status !== "unverified") integrityByDoi.set(row.doi.toLowerCase(), row.status);
		}
		integritySummary = {
			total: report.summary.total,
			retracted: report.summary.retracted,
			concern: report.summary.concern,
			corrected: report.summary.corrected,
			unverified: report.summary.unverified,
		};
	}

	let librarySaved: BatchScrapeResult["librarySaved"];
	if (input.saveToLibrary !== false && records.length > 0) {
		try {
			const saved = upsertRecordsToLibrary({
				workspace: workspaceRoot,
				records: records.map((rec) => ({
					title: rec.title, authors: rec.authors, year: rec.year, venue: rec.venue,
					volume: rec.volume, issue: rec.issue, pages: rec.pages, doi: rec.doi, doiUrl: rec.doiUrl,
					url: rec.url, publisherUrl: rec.publisherUrl, pmid: rec.pmid, pmcid: rec.pmcid,
					type: rec.type, abstract: rec.abstract,
					integrity: rec.doi ? (integrityByDoi.get(rec.doi.toLowerCase()) ?? null) : null,
				})),
			});
			librarySaved = { libraryPath: saved.libraryPath, added: saved.added, updated: saved.updated, total: saved.total };
		} catch {
			// Kütüphane kaydı ana tarama çıktısını bozmaz.
		}
	}

	const scopeRows: ScrapeScopeRow[] = discoveryChannels.map((channel) => {
		const b = scopeByChannel.get(channel)!;
		const status: ScrapeScopeRow["status"] = b.okCount === 0 && b.blockedCount > 0 ? "blocked" : b.okCount === 0 ? "error" : b.returned > 0 ? "ok" : "empty";
		return { label: CHANNEL_LABELS[channel] ?? channel, query: b.queries.slice(0, 2).join(" / "), status, returned: b.okCount === 0 ? null : b.returned };
	});

	const allocated = allocateScrapePaths(workspaceRoot, baseSlug);
	const writeBib = exportFormats.includes("bib");
	const writeJson = exportFormats.includes("json");
	const writeCsv = exportFormats.includes("csv");
	const resolvedDois = records.filter((r) => Boolean(r.doi)).length;
	const windowNotes = maxPages > 1 || input.sort ? `Keşif çağrısı başına limit: ${DISCOVERY_PAGE_SIZE}, en fazla ${maxPages} sayfa${input.sort ? `, sıralama: ${input.sort}` : ""}` : undefined;

	const rendered = renderScrapeOutputs({
		slug: allocated.slug, topic: cleanStr(input.topic) ?? trDirect, date: deps.date,
		queries: { turkishDirect: trDirect, turkishSynonym: trSyn, englishDirect: enDirect, englishSynonym: enSyn },
		scopeRows, windowNotes, records, provenanceRows,
		doiStats: { resolved: resolvedDois, unresolved: records.length - resolvedDois },
		reportRelativePath: allocated.reportPath.relative, provenanceRelativePath: allocated.provenancePath.relative,
		...(writeBib ? { bibRelativePath: allocated.bibPath.relative } : {}),
		...(writeJson ? { jsonRelativePath: allocated.jsonPath.relative } : {}),
		...(writeCsv ? { csvRelativePath: allocated.csvPath.relative } : {}),
	});

	writeScrapeBundle(allocated, {
		report: rendered.report,
		provenance: rendered.provenance,
		...(writeBib ? { bib: serializeScrapeBibtex(records) } : {}),
		...(writeJson ? { json: serializeScrapeCslJson(records) } : {}),
		...(writeCsv ? { csv: serializeScrapeCsv(records) } : {}),
	});

	// Hiçbir keşif kanalı başarılı çağrı yapmadıysa boş rapor "sonuç yok" değil, tarama hatasıdır.
	const allChannelsFailed = discoveryChannels.length > 0 && discoveryChannels.every((ch) => scopeByChannel.get(ch)!.okCount === 0);
	const failureNote = allChannelsFailed
		? `⚠ Uyarı: ${discoveryChannels.length} keşif kanalının hiçbiri başarılı yanıt vermedi (hata/engel); rapor boş olabilir, sonuç yokluğu kanıtı değildir.`
		: null;

	const reportUri = pathToFileURL(allocated.reportPath.absolute).href;
	const provenanceUri = pathToFileURL(allocated.provenancePath.absolute).href;
	const bibUri = writeBib ? pathToFileURL(allocated.bibPath.absolute).href : undefined;
	const jsonUri = writeJson ? pathToFileURL(allocated.jsonPath.absolute).href : undefined;
	const csvUri = writeCsv ? pathToFileURL(allocated.csvPath.absolute).href : undefined;

	return {
		slug: allocated.slug, reportPath: allocated.reportPath.relative, provenancePath: allocated.provenancePath.relative,
		reportUri, provenanceUri,
		...(writeBib ? { bibPath: allocated.bibPath.relative, bibUri } : {}),
		...(writeJson ? { jsonPath: allocated.jsonPath.relative, jsonUri } : {}),
		...(writeCsv ? { csvPath: allocated.csvPath.relative, csvUri } : {}),
		...(librarySaved ? { librarySaved } : {}),
		...(integritySummary ? { integritySummary } : {}),
		records, digest: rendered.digest,
		...(allChannelsFailed ? { isError: true } : {}),
		summaryText: [
			...(failureNote ? [failureNote] : []),
			`Kaynak taraması tamamlandı (${records.length} tekil kayıt):`,
			`- Rapor: ${allocated.reportPath.relative} (${reportUri})`,
			`- Köken günlüğü: ${allocated.provenancePath.relative} (${provenanceUri})`,
			...(writeBib ? [`- BibTeX: ${allocated.bibPath.relative} (${bibUri})`] : []),
			...(writeJson ? [`- CSL-JSON: ${allocated.jsonPath.relative} (${jsonUri})`] : []),
			...(writeCsv ? [`- CSV: ${allocated.csvPath.relative} (${csvUri})`] : []),
			...(librarySaved ? [`- Kütüphane: ${librarySaved.libraryPath} (+${librarySaved.added} yeni, ${librarySaved.updated} güncel, toplam ${librarySaved.total})`] : []),
			...(integritySummary ? [`- Çevrimdışı bütünlük: ${integritySummary.retracted} geri çekilmiş, ${integritySummary.concern} endişe, ${integritySummary.corrected} düzeltme`] : []),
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

export function registerBatchScrapeTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_kaynak_tara",
		label: "KATIP Kaynak ve Erişim Tarayıcısı (/scrape)",
		description: "Dil-akıllı keşif kanallarında TR/EN sorgu varyantlarını (sayfalama/sıralama ile) tarar, eksik DOI'leri 3 işçiyle çözer, toplu DOI matrisini çalıştırır ve APA 7 + BibTeX/CSL-JSON/CSV dosyalarını üretir.",
		promptSnippet: "`/scrape` iş akışı için tek tek arama yapmak yerine `katip_kaynak_tara` çağırın; Türkçe/İngilizce sorgu varyantlarını verin.",
		prepareArguments: (args) => {
			if (!args || typeof args !== "object" || Array.isArray(args)) return args as never;
			const input = { ...(args as Record<string, unknown>) };
			for (const key of ["topic", "turkishSynonym", "englishSynonym", "yearFrom", "yearTo", "skipSciDb", "maxPages", "sort", "channels", "exportFormats", "saveToLibrary", "verifyIntegrity"]) {
				if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
			}
			for (const numKey of ["yearFrom", "yearTo", "maxPages"]) {
				const raw = input[numKey];
				if (typeof raw === "string" && /^\d+$/u.test(raw.trim())) input[numKey] = Number(raw.trim());
			}
			if (typeof input.sort === "string") input.sort = input.sort.trim().toLowerCase();
			if ("channels" in input) { const list = coerceStringArray(input.channels); if (list) input.channels = list; else delete input.channels; }
			if ("exportFormats" in input) {
				if (Array.isArray(input.exportFormats) && input.exportFormats.length === 0) input.exportFormats = [];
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
				yearFrom: Type.Optional(Type.Number({ description: "İsteğe bağlı başlangıç yılı." })),
				yearTo: Type.Optional(Type.Number({ description: "İsteğe bağlı bitiş yılı." })),
				skipSciDb: Type.Optional(Type.Boolean({ description: "Yalnızca testler için SciDB adımını atlar." })),
				maxPages: Type.Optional(Type.Number({ description: "Kanal başına en fazla sayfa sayısı (1-5; varsayılan 1)." })),
				sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("pub_date")], { description: "Keşif sıralaması (relevance veya pub_date)." })),
				channels: Type.Optional(Type.Array(Type.String(), { description: "İsteğe bağlı keşif kanalı alt kümesi (varsayılan: 20 kanalın tamamı)." })),
				exportFormats: Type.Optional(Type.Array(Type.Union([Type.Literal("bib"), Type.Literal("json"), Type.Literal("csv")]), { description: "Üretilecek dışa aktarım biçimleri (varsayılan: bib, json, csv)." })),
				saveToLibrary: Type.Optional(Type.Boolean({ description: "Tekilleştirilen kayıtları outputs/.library/references.json içine kaydeder (varsayılan: true)." })),
				verifyIntegrity: Type.Optional(Type.Boolean({ description: "Yerel Retraction Watch önbelleğiyle çevrimdışı bütünlük denetimi çalıştırır." })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const progress = createToolProgressReporter(onUpdate, { initialPhase: "Kaynak taraması hazırlanıyor", detail: params.turkishDirect });
			try {
				const res = await runBatchScrape({ workspace: ctx.cwd, ...params }, { progress, signal });
				return {
					...(res.isError ? { isError: true } : {}),
					content: [{ type: "text", text: res.summaryText }],
					details: {
						slug: res.slug, reportPath: res.reportPath, provenancePath: res.provenancePath,
						reportUri: res.reportUri, provenanceUri: res.provenanceUri,
						...(res.bibPath ? { bibPath: res.bibPath, bibUri: res.bibUri } : {}),
						...(res.jsonPath ? { jsonPath: res.jsonPath, jsonUri: res.jsonUri } : {}),
						...(res.csvPath ? { csvPath: res.csvPath, csvUri: res.csvUri } : {}),
						...(res.librarySaved ? { librarySaved: res.librarySaved } : {}),
						...(res.integritySummary ? { integritySummary: res.integritySummary } : {}),
						recordCount: res.records.length, digest: res.digest,
					},
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { isError: true, content: [{ type: "text", text: message }], details: { error: message } };
			} finally {
				progress.stop();
			}
		},
	});
}
