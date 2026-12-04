// `/scrape` keşif aşaması: eşzamanlılık havuzu, kanal zaman aşımı, yıl doğrulama/son-süzgeç,
// ortak gevşetme (`batch-discovery-relax.ts`) ve makbuz kaydı.
import {
	YEAR_FLAG_CHANNELS,
	recordChannelReceipt,
	type ScrapeProvenanceRow,
	type ScrapeRecord,
} from "../../../scripts/lib/research/index.mjs";
import { cleanStr as rawCleanStr } from "../../../scripts/lib/research/inventory-biblio.mjs";
import type { ScienceDatabaseSearchParams, ScienceDatabaseSource } from "../databases/science-databases.js";
import type { ToolProgressReporter } from "../ui/tool-progress.js";
import { buildSecondaryRelaxedQuery, relaxLongQuery, shouldRelaxChannel } from "./batch-discovery-relax.js";
import { composeChannelSignal, DEFAULT_CHANNEL_TIMEOUT_MS } from "./batch-discovery-routing.js";
import { extractScrapeRecord } from "./batch-doi-enrich.js";
import type { DiscoveryVariant } from "./batch-scrape-matrix.js";

export const SCRAPE_DISCOVERY_CONCURRENCY = 6;
export const SCRAPE_DISCOVERY_PAGE_SIZE = 20;

const EXTENDED_YEAR_FLAG_CHANNELS = ["chemrxiv", "eartharxiv", "psyarxiv", "socarxiv", "lens", "dimensions"] as const;
const YEAR_FLAG_SET = new Set<string>([...YEAR_FLAG_CHANNELS, ...EXTENDED_YEAR_FLAG_CHANNELS]);
export const PUB_DATE_SORT_SUPPORTED_CHANNELS = new Set<string>([
	"semanticscholar", "openalex", "crossref", "pubmed", "core", "trdizin", "dergipark",
	"openaire", "datacite", "harman", "osf", "zenodo", "clinicaltrials", "dblp", "eric",
	"chemrxiv", "eartharxiv", "psyarxiv", "socarxiv", "lens", "dimensions",
]);

const cleanStr = (v: unknown): string | null => rawCleanStr(v) ?? null;

export interface ScrapeChannelBucket {
	queries: string[];
	okCount: number;
	errorCount: number;
	blockedCount: number;
	errReason: string | null;
	returned: number;
}

export function normalizeScrapeYearBounds(
	rawFrom: number | undefined,
	rawTo: number | undefined,
): { yearFrom?: number; yearTo?: number } {
	const validate = (val: number | undefined, label: string): number | undefined => {
		if (val === undefined) return undefined;
		if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val) || val < 1800 || val > 2100) {
			throw new Error(`Geçersiz ${label} değeri: ${String(val)} (1800–2100 arası tam sayı olmalı).`);
		}
		return val;
	};
	const yearFrom = validate(rawFrom, "yearFrom");
	const yearTo = validate(rawTo, "yearTo");
	if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
		throw new Error(`Geçersiz yıl aralığı: yearFrom (${yearFrom}) yearTo (${yearTo}) değerinden büyük olamaz.`);
	}
	return { yearFrom, yearTo };
}

export function formatScrapeQuery(channel: string, base: string, yearFrom?: number, yearTo?: number): string {
	let query = base.trim();
	if (YEAR_FLAG_SET.has(channel)) {
		const parts = [query];
		if (yearFrom !== undefined && !/\byear_from=/iu.test(query)) parts.push(`year_from=${yearFrom}`);
		if (yearTo !== undefined && !/\byear_to=/iu.test(query)) parts.push(`year_to=${yearTo}`);
		query = parts.join(" ");
	} else if (
		(channel === "biorxiv" || channel === "medrxiv" || channel === "pubmed")
		&& (yearFrom !== undefined || yearTo !== undefined)
		&& !/\bdate_from=/iu.test(query)
		&& !/\bdate_to=/iu.test(query)
	) {
		const isPubmed = channel === "pubmed";
		const defaultFrom = isPubmed ? 1900 : 2000;
		const fromY = yearFrom ?? (yearTo !== undefined ? Math.min(defaultFrom, yearTo) : defaultFrom);
		const toY = yearTo ?? Math.max(fromY, new Date().getUTCFullYear() + 1);
		const sep = isPubmed ? "/" : "-";
		query = `${query} date_from=${fromY}${sep}01${sep}01 date_to=${toY}${sep}12${sep}31`;
	}
	if ((channel === "openalex" || channel === "europepmc") && !/\babstracts=/iu.test(query)) {
		query = `${query} abstracts=true`;
	}
	return query;
}

export function filterScrapeRecordsByYear(
	_channel: string,
	records: ScrapeRecord[],
	yearFrom?: number,
	yearTo?: number,
): ScrapeRecord[] {
	if (yearFrom === undefined && yearTo === undefined) {
		return records;
	}
	return records.filter((rec) => {
		if (rec.year === null) return true;
		if (yearFrom !== undefined && rec.year < yearFrom) return false;
		if (yearTo !== undefined && rec.year > yearTo) return false;
		return true;
	});
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
	if (items.length === 0) return;
	const safeConcurrency = typeof concurrency === "number" && Number.isFinite(concurrency) ? concurrency : SCRAPE_DISCOVERY_CONCURRENCY;
	const limit = Math.max(1, Math.min(Math.floor(safeConcurrency), items.length));
	let cursor = 0;
	await Promise.all(
		Array.from({ length: limit }, async () => {
			while (cursor < items.length) {
				const idx = cursor;
				cursor += 1;
				await worker(items[idx]!);
			}
		}),
	);
}

async function invokeWithTimeout(
	searchFn: (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>,
	params: ScienceDatabaseSearchParams,
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<Record<string, unknown>> {
	if (parentSignal?.aborted) {
		throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	}
	const effectiveTimeoutMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_CHANNEL_TIMEOUT_MS;
	const channelSignal = composeChannelSignal(parentSignal, effectiveTimeoutMs);
	const abortErr = () =>
		parentSignal?.aborted
			? new Error("İşlem kullanıcı tarafından iptal edildi.")
			: new Error(`${params.source} kanalı zaman aşımına uğradı (${Math.round(effectiveTimeoutMs / 1000)} sn).`);
	if (channelSignal.aborted) throw abortErr();
	return await new Promise<Record<string, unknown>>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			channelSignal.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(abortErr()));
		channelSignal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve()
			.then(() => searchFn({ ...params, signal: channelSignal }))
			.then((res) => finish(() => resolve(res)), (err) => finish(() => reject(err)));
	});
}

export async function runScrapeDiscoveryJobs(input: {
	workspaceRoot: string;
	slug: string;
	plannedJobs: Array<{ channel: string; variant: DiscoveryVariant }>;
	scopeByChannel: Map<string, ScrapeChannelBucket>;
	rawRecords: ScrapeRecord[];
	provenanceRows: ScrapeProvenanceRow[];
	searchFn: (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;
	yearFrom?: number;
	yearTo?: number;
	maxPages: number;
	sort?: "relevance" | "pub_date";
	signal?: AbortSignal;
	progress?: ToolProgressReporter;
	timeoutMs?: number;
	concurrency?: number;
}): Promise<void> {
	const {
		workspaceRoot, slug, plannedJobs, scopeByChannel, rawRecords, provenanceRows,
		searchFn, yearFrom, yearTo, maxPages, sort, signal, progress,
	} = input;
	const timeoutMs = input.timeoutMs ?? DEFAULT_CHANNEL_TIMEOUT_MS;
	const concurrency = input.concurrency ?? SCRAPE_DISCOVERY_CONCURRENCY;
	const reservedQueries = new Set<string>(
		plannedJobs.map(({ channel, variant }) => JSON.stringify([channel, formatScrapeQuery(channel, variant.text, yearFrom, yearTo)])),
	);
	const discoveryTotal = plannedJobs.length;
	let discoveryDone = 0;

	const emitReceipt = (channel: string, query: string, count: number, status: "ok" | "empty" | "error" | "blocked", error?: string) => {
		try {
			recordChannelReceipt({
				workspace: workspaceRoot,
				run: slug,
				tool: "katip_kaynak_tara",
				source: channel,
				query,
				results: count,
				status,
				channels: [channel],
				...(error ? { error } : {}),
			});
		} catch {
			// Makbuz yazma hatası taramayı durdurmaz.
		}
	};

	const recordOutcome = (params: {
		res: Record<string, unknown>;
		channel: string;
		lang: string;
		label: string;
		variantText: string;
		okReason: string;
		emptyReason: string;
		bucket: ScrapeChannelBucket;
	}): { blocked: boolean; hitsCount: number; rawHitsCount: number; hasMore: boolean } => {
		const { res, channel, lang, label, variantText, okReason, emptyReason, bucket } = params;
		const effectiveSource = typeof res.source === "string" && res.source ? res.source : channel;
		if (res.blocked === true || res.status === "blocked") {
			bucket.blockedCount += 1;
			const reason = cleanStr(res.note ?? res.message ?? res.error) ?? "kaynak anti-bot/erişim engeli döndürdü";
			bucket.errReason ??= reason.slice(0, 120);
			provenanceRows.push({
				stage: "keşif", source: channel, effectiveSource, language: lang, query: label,
				status: "blocked", returned: null, reason: reason.slice(0, 160),
			});
			emitReceipt(channel, label, 0, "blocked", reason.slice(0, 140));
			return { blocked: true, hitsCount: 0, rawHitsCount: 0, hasMore: false };
		}
		const hits = Array.isArray(res.results) ? res.results : [];
		const extracted = hits.map((hit) => extractScrapeRecord(hit, channel, `${lang}: ${variantText}`));
		const filtered = filterScrapeRecordsByYear(channel, extracted, yearFrom, yearTo);
		bucket.okCount += 1;
		bucket.returned += filtered.length;
		for (const rec of filtered) rawRecords.push(rec);
		provenanceRows.push({
			stage: "keşif", source: channel, effectiveSource, language: lang, query: label,
			status: filtered.length > 0 ? "ok" : "empty", returned: filtered.length,
			linked: filtered.length > 0 ? `${filtered.length} aday` : "0",
			reason: filtered.length > 0 ? okReason : emptyReason,
		});
		emitReceipt(channel, label, filtered.length, filtered.length > 0 ? "ok" : "empty");
		const hasMore = res.hasMore === true || (res.hasMore !== false && hits.length >= SCRAPE_DISCOVERY_PAGE_SIZE);
		return { blocked: false, hitsCount: filtered.length, rawHitsCount: hits.length, hasMore };
	};

	await runPool(plannedJobs, concurrency, async ({ channel, variant }) => {
		let activeQuery = formatScrapeQuery(channel, variant.text, yearFrom, yearTo);
		let activeVariantText = variant.text;
		const bucket = scopeByChannel.get(channel)!;
		if (!bucket.queries.includes(activeQuery)) bucket.queries.push(activeQuery);
		reservedQueries.add(JSON.stringify([channel, activeQuery]));
		const sortParam = sort ? { sort } : channel === "semanticscholar" ? { sort: "relevance" as const } : {};

		for (let page = 0; page < maxPages; page += 1) {
			if (signal?.aborted) break;
			const qLabel = maxPages > 1 ? `${activeQuery} [sayfa ${page + 1}]` : activeQuery;
			try {
				const res = await invokeWithTimeout(
					searchFn,
					{
						source: channel as ScienceDatabaseSource,
						query: activeQuery,
						limit: SCRAPE_DISCOVERY_PAGE_SIZE,
						offset: page * SCRAPE_DISCOVERY_PAGE_SIZE,
						...sortParam,
					},
					signal,
					timeoutMs,
				);
				const out = recordOutcome({
					res, channel, lang: variant.lang, label: qLabel, variantText: activeVariantText,
					okReason: `${variant.label} keşfi`, emptyReason: "kayıt döndürmedi", bucket,
				});
				if (out.blocked) break;
				if (page === 0 && out.rawHitsCount === 0 && !signal?.aborted) {
					const firstRelaxed = relaxLongQuery(variant.text);
					const relaxCandidates = [
						{ base: firstRelaxed, label: "gevşetilmiş sorgu" },
						{ base: buildSecondaryRelaxedQuery(variant.text, firstRelaxed), label: "ikincil gevşetilmiş sorgu" },
					].filter((c): c is { base: string; label: string } => Boolean(c.base));
					let relaxedHit = false;
					let shouldContinuePagination = false;
					for (const cand of relaxCandidates) {
						if (signal?.aborted) break;
						const relaxedQuery = formatScrapeQuery(channel, cand.base, yearFrom, yearTo);
						const rKey = JSON.stringify([channel, relaxedQuery]);
						if (reservedQueries.has(rKey)) continue;
						reservedQueries.add(rKey);
						if (!bucket.queries.includes(relaxedQuery)) bucket.queries.push(relaxedQuery);
						const relLabel = maxPages > 1 ? `${relaxedQuery} [sayfa 1]` : relaxedQuery;
						try {
							const relRes = await invokeWithTimeout(
								searchFn,
								{ source: channel as ScienceDatabaseSource, query: relaxedQuery, limit: SCRAPE_DISCOVERY_PAGE_SIZE, offset: 0, ...sortParam },
								signal,
								timeoutMs,
							);
							const rel = recordOutcome({
								res: relRes, channel, lang: variant.lang, label: relLabel,
								variantText: `${cand.base} (${cand.label})`,
								okReason: `${variant.label} keşfi (${cand.label})`,
								emptyReason: `${cand.label} da kayıt döndürmedi`,
								bucket,
							});
							if (rel.blocked) break;
							if (rel.hitsCount > 0) {
								relaxedHit = true;
								if (rel.hasMore) {
									activeQuery = relaxedQuery;
									activeVariantText = `${cand.base} (${cand.label})`;
									shouldContinuePagination = true;
								}
								break;
							}
						} catch (relError) {
							const relMsg = relError instanceof Error ? relError.message : String(relError);
							bucket.errorCount += 1;
							bucket.errReason ??= relMsg.slice(0, 120);
							provenanceRows.push({
								stage: "keşif", source: channel, language: variant.lang, query: relLabel,
								status: "error", returned: null, reason: relMsg.slice(0, 160),
							});
							emitReceipt(channel, relLabel, 0, "error", relMsg.slice(0, 140));
						}
					}
					if (relaxedHit && shouldContinuePagination) continue;
					break;
				}
				if (!out.hasMore || out.rawHitsCount === 0) break;
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				bucket.errorCount += 1;
				bucket.errReason ??= msg.slice(0, 120);
				provenanceRows.push({
					stage: "keşif", source: channel, language: variant.lang, query: qLabel,
					status: "error", returned: null, reason: msg.slice(0, 160),
				});
				emitReceipt(channel, qLabel, 0, "error", msg.slice(0, 140));
				break;
			}
		}

		discoveryDone += 1;
		progress?.setStage("discovery", { status: "running", completed: discoveryDone, total: discoveryTotal });
		progress?.update({
			completed: discoveryDone,
			total: discoveryTotal,
			detail: `${channel} (${variant.lang}) · ${rawRecords.length} ham kayıt`,
			stats: [`${rawRecords.length} ham kayıt`],
		});
	});
}
