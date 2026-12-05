// `katip_kesif_yurut` — deterministik çok kanallı konu keşfi.
//
// Tek araç çağrısında konu kanallarını alan yönlendirmesi ve kanal zaman aşımıyla
// paralel yürütür, kayıtları alaka puanına göre sıralayıp kanonik envanterde
// tekilleştirir ve kesin sorgu günlüğünü diske yazar.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	INVENTORY_SCHEMA_VERSION, TOPIC_CHANNELS, YEAR_FLAG_CHANNELS,
	activeResearchRun, dedupeCanonicalRecords, extractCanonicalRow, foldTurkish,
	normalizeResearchSlug, recordChannelReceipt, resolveWorkspacePath, resolveWorkspaceRoot,
	writeFileAtomicSync,
	type CanonicalRecord, type ChannelStat, type QueryLogEntry, type ResearchInventory,
} from "../../../scripts/lib/research/index.mjs";
import { scienceDatabaseSearch, type ScienceDatabaseSearchParams, type ScienceDatabaseSource } from "../databases/science-databases.js";
import { createToolProgressReporter, type ToolProgressChip, type ToolProgressReporter } from "../ui/tool-progress.js";
import { rankDiscoveryRecords } from "./batch-discovery-ranker.js";
import { buildSecondaryRelaxedQuery, relaxLongQuery, shouldRelaxChannel } from "./batch-discovery-relax.js";
import {
	DEFAULT_CHANNEL_TIMEOUT_MS, composeChannelSignal, resolveDiscoveryChannelPlan,
	type DiscoveryDomainHint,
} from "./batch-discovery-routing.js";
import { readDiscoverySeed } from "./discovery-seed.js";
import { getSessionResearchBinding, setSessionResearchBinding } from "./research-session-state.js";

export { buildSecondaryRelaxedQuery, relaxLongQuery, shouldRelaxChannel } from "./batch-discovery-relax.js";

const DEFAULT_DISCOVERY_CHANNELS: readonly ScienceDatabaseSource[] = [
	"semanticscholar", "openalex", "crossref", "pubmed", "europepmc",
	"biorxiv", "medrxiv", "doaj", "core", "trdizin",
	"yoktez", "dergipark", "harman", "openaire", "datacite",
	"osf", "zenodo", "clinicaltrials", "dblp", "eric",
];
const TURKISH_CHANNELS = new Set<string>(["trdizin", "yoktez", "dergipark", "harman"]);
const EXTRA_ENGLISH_CHANNELS = new Set<string>([
	"semanticscholar", "openalex", "crossref", "pubmed", "europepmc",
	"biorxiv", "medrxiv", "doaj", "openaire", "datacite",
	"osf", "zenodo", "clinicaltrials", "eric",
]);
const MULTILINGUAL_GLOBAL_CHANNELS = new Set<string>(["openalex", "crossref", "doaj"]);
const YEAR_FLAG_SET = new Set<string>(YEAR_FLAG_CHANNELS);
const DATE_BOUND_FORMATS: Record<string, { defaultFrom: number; sep: string }> = {
	biorxiv: { defaultFrom: 2000, sep: "-" },
	medrxiv: { defaultFrom: 2000, sep: "-" },
	pubmed: { defaultFrom: 1900, sep: "/" },
};
const DEFAULT_LIMIT_PER_CHANNEL = 8;
const MAX_LIMIT_PER_CHANNEL = 20;
export const DEFAULT_DISCOVERY_CONCURRENCY = 10;
const YEAR_PARAM_DESC_SUFFIX =
	"Yalnızca kullanıcı tarih aralığı istediyse veya güncellik merkeziyse geçin; öncü eski çalışmaları kesmemek için boş bırakın.";

export type DiscoverySearchFn = (params: ScienceDatabaseSearchParams) => Promise<Record<string, unknown>>;

export interface BatchDiscoveryInput {
	workspace: string;
	slug: string;
	seedSlug?: string;
	topic?: string;
	englishQuery: string;
	turkishDirect: string;
	turkishSynonym?: string;
	extraEnglishQueries?: string[];
	channels?: string[];
	domainHint?: DiscoveryDomainHint;
	limitPerChannel?: number;
	yearFrom?: number;
	yearTo?: number;
	runId?: string;
}

export interface BatchDiscoveryResult {
	inventoryPath: string;
	inventory: ResearchInventory;
	summaryText: string;
}

interface PlannedCall {
	channel: ScienceDatabaseSource;
	baseQuery: string;
	query: string;
	reason: string;
	isOpenAlexSemantic?: boolean;
	skippedVariant?: boolean;
}

interface CallOutcome {
	channel: ScienceDatabaseSource;
	status: "ok" | "empty" | "blocked" | "error" | "n/a";
	returned: number;
	totalCount?: number;
	error?: string;
}

interface SettledCall extends CallOutcome {
	call: PlannedCall;
	effectiveSource?: string;
	filterNote?: string;
	rawReturned?: number;
	rows: CanonicalRecord[];
	relaxedLogs?: QueryLogEntry[];
}

interface NormalizedChannelResponse {
	blocked: boolean;
	blockReason?: string;
	rawReturned: number;
	returned: number;
	totalCount?: number;
	effectiveSource: string;
	rows: CanonicalRecord[];
	filterNote?: string;
}

interface DiscoveryRuntimeContext {
	searchFn: DiscoverySearchFn;
	signal?: AbortSignal;
	timeoutMs: number;
	limitPerChannel: number;
	workspaceRoot: string;
	runSlug: string;
	runId: string;
	reservedQueries: Set<string>;
	yearFrom?: number;
	yearTo?: number;
}

const cleanText = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "");

function normalizeSlug(raw: string): string {
	const folded = normalizeResearchSlug(raw, 5);
	if (!folded || !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(folded)) throw new Error(`Geçersiz araştırma slug'ı: "${raw}".`);
	return folded;
}

function clampLimit(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT_PER_CHANNEL;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT_PER_CHANNEL));
}

function normalizeYearBounds(rawFrom: number | undefined, rawTo: number | undefined): { yearFrom?: number; yearTo?: number } {
	const yearFrom = typeof rawFrom === "number" && Number.isFinite(rawFrom) ? Math.trunc(rawFrom) : undefined;
	const yearTo = typeof rawTo === "number" && Number.isFinite(rawTo) ? Math.trunc(rawTo) : undefined;
	if (yearFrom !== undefined && (yearFrom < 1500 || yearFrom > 2100)) {
		throw new Error(`Geçersiz yıl sınırı: yearFrom (${yearFrom}) 1500 ile 2100 arasında olmalıdır.`);
	}
	if (yearTo !== undefined && (yearTo < 1500 || yearTo > 2100)) {
		throw new Error(`Geçersiz yıl sınırı: yearTo (${yearTo}) 1500 ile 2100 arasında olmalıdır.`);
	}
	if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
		throw new Error(`Geçersiz yıl aralığı: yearFrom (${yearFrom}) yearTo (${yearTo}) değerinden büyük olamaz.`);
	}
	return { yearFrom, yearTo };
}

function formatQueryForChannel(
	channel: ScienceDatabaseSource,
	baseQuery: string,
	yearFrom: number | undefined,
	yearTo: number | undefined,
	isOpenAlexSemantic: boolean,
): string {
	let query = baseQuery.trim();
	if (channel === "openalex" && isOpenAlexSemantic && !/^(?:semantic:|openalex_)/iu.test(query)) query = `semantic: ${query}`;
	if ((channel === "openalex" || channel === "europepmc") && !/\babstracts=/iu.test(query)) query = `${query} abstracts=true`;
	if (YEAR_FLAG_SET.has(channel)) {
		const parts = [query];
		if (yearFrom !== undefined && !/\byear_from=/iu.test(query)) parts.push(`year_from=${yearFrom}`);
		if (yearTo !== undefined && !/\byear_to=/iu.test(query)) parts.push(`year_to=${yearTo}`);
		return parts.join(" ");
	}
	const dateCfg = DATE_BOUND_FORMATS[channel];
	if (dateCfg && (yearFrom !== undefined || yearTo !== undefined)) {
		const fromYear = yearFrom ?? Math.min(dateCfg.defaultFrom, yearTo!);
		const toYear = yearTo ?? Math.max(fromYear, new Date().getUTCFullYear() + 1);
		const s = dateCfg.sep;
		const parts = [query];
		if (!/\bdate_from=/iu.test(query)) parts.push(`date_from=${fromYear}${s}01${s}01`);
		if (!/\bdate_to=/iu.test(query)) parts.push(`date_to=${toYear}${s}12${s}31`);
		return parts.join(" ");
	}
	return query;
}

export function filterRowsByYear(_channel: ScienceDatabaseSource, rows: CanonicalRecord[], yearFrom?: number, yearTo?: number): CanonicalRecord[] {
	if (yearFrom === undefined && yearTo === undefined) return rows;
	return rows.filter((row) => {
		if (row.year === null) return true;
		if (yearFrom !== undefined && row.year < yearFrom) return false;
		if (yearTo !== undefined && row.year > yearTo) return false;
		return true;
	});
}

function formatAbortError(channel: ScienceDatabaseSource, parentSignal: AbortSignal | undefined, timeoutMs: number): Error {
	if (parentSignal?.aborted) return new Error("İşlem kullanıcı tarafından iptal edildi.");
	const label = timeoutMs >= 1000 ? `${(timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1)} sn` : `${timeoutMs} ms`;
	return new Error(`${channel} kanalı zaman aşımına uğradı (${label}).`);
}

async function invokeSearchWithTimeout(
	searchFn: DiscoverySearchFn,
	params: ScienceDatabaseSearchParams,
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<Record<string, unknown>> {
	const channelSignal = composeChannelSignal(parentSignal, timeoutMs);
	if (channelSignal.aborted) throw formatAbortError(params.source, parentSignal, timeoutMs);
	return await new Promise<Record<string, unknown>>((resolve, reject) => {
		let settled = false;
		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			channelSignal.removeEventListener("abort", onAbort);
			cb();
		};
		const onAbort = () => finish(() => reject(formatAbortError(params.source, parentSignal, timeoutMs)));
		channelSignal.addEventListener("abort", onAbort, { once: true });
		Promise.resolve()
			.then(() => searchFn({ ...params, signal: channelSignal }))
			.then((res) => finish(() => resolve(res)), (err) => finish(() => reject(err)));
	});
}

function buildDiscoveryCalls(input: {
	channels: ScienceDatabaseSource[];
	englishQuery: string;
	turkishDirect: string;
	turkishSynonym: string | null;
	extraEnglishQueries: string[];
	yearFrom?: number;
	yearTo?: number;
}): PlannedCall[] {
	const calls: PlannedCall[] = [];
	const foldNorm = (text: string) => foldTurkish(text).replace(/\s+/gu, " ").trim();
	const sameTurkish = input.turkishSynonym !== null && foldNorm(input.turkishSynonym) === foldNorm(input.turkishDirect);
	const distinctTurkish = foldNorm(input.turkishDirect) !== foldNorm(input.englishQuery);
	const fmt = (ch: ScienceDatabaseSource, q: string, semantic = false) =>
		formatQueryForChannel(ch, q, input.yearFrom, input.yearTo, semantic);

	for (const channel of input.channels) {
		if (TURKISH_CHANNELS.has(channel)) {
			calls.push({ channel, baseQuery: input.englishQuery, query: fmt(channel, input.englishQuery), reason: "İngilizce kavram sorgusu" });
			calls.push({ channel, baseQuery: input.turkishDirect, query: fmt(channel, input.turkishDirect), reason: "doğrudan Türkçe karşılık" });
			if (input.turkishSynonym) {
				calls.push(
					sameTurkish
						? { channel, baseQuery: input.turkishSynonym, query: input.turkishSynonym, reason: "n/a: varyant doğrudan Türkçe karşılık ile aynı", skippedVariant: true }
						: { channel, baseQuery: input.turkishSynonym, query: fmt(channel, input.turkishSynonym), reason: "yerleşik Türkçe eş anlamlı varyant" },
				);
			}
			continue;
		}
		const isOpenAlexSemantic = channel === "openalex";
		calls.push({ channel, baseQuery: input.englishQuery, query: fmt(channel, input.englishQuery, isOpenAlexSemantic), reason: isOpenAlexSemantic ? "kavramsal anlamsal eşleşme" : "ana konu keşfi", isOpenAlexSemantic });
		if (EXTRA_ENGLISH_CHANNELS.has(channel)) {
			for (const extra of input.extraEnglishQueries) {
				calls.push({ channel, baseQuery: extra, query: fmt(channel, extra), reason: "ek kavram sorgusu" });
			}
		}
		if (distinctTurkish && MULTILINGUAL_GLOBAL_CHANNELS.has(channel)) {
			calls.push({ channel, baseQuery: input.turkishDirect, query: fmt(channel, input.turkishDirect), reason: "çok dilli dizin Türkçe sorgusu" });
		}
	}
	const seen = new Set<string>();
	return calls.map((call) => {
		if (call.skippedVariant) return call;
		const key = `${call.channel}\0${call.query}`;
		if (seen.has(key)) return { ...call, skippedVariant: true, reason: "n/a: aynı kanal ve sorgu zaten planlandı" };
		seen.add(key);
		return call;
	});
}

async function runWithConcurrencyPool<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const maxWorkers = Math.max(1, Math.min(Math.floor(concurrency), items.length));
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const runners = Array.from({ length: maxWorkers }, async () => {
		while (true) {
			const idx = nextIndex;
			if (idx >= items.length) break;
			nextIndex += 1;
			results[idx] = await worker(items[idx]!, idx);
		}
	});
	await Promise.all(runners);
	return results;
}

function conciseOutcomeReason(rows: readonly CallOutcome[], fallback: string, maxChars = 120): string {
	const counts = new Map<string, number>();
	for (const item of rows) {
		const text = cleanText(item.error).replace(/\.+$/u, "");
		if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
	}
	let primary = "";
	let bestCount = 0;
	for (const [text, count] of counts) {
		if (count > bestCount) {
			primary = text;
			bestCount = count;
		}
	}
	if (!primary) return fallback;
	return primary.length <= maxChars ? primary : `${primary.slice(0, maxChars - 1).trimEnd()}…`;
}

function summarizeChannelStats(
	channels: ScienceDatabaseSource[],
	callOutcomes: CallOutcome[],
	skippedReasons: ReadonlyMap<ScienceDatabaseSource, string>,
): ChannelStat[] {
	return channels.map((channel) => {
		const rows = callOutcomes.filter((item) => item.channel === channel && item.status !== "n/a");
		if (rows.length === 0) return { channel, status: "n/a", returned: null, detail: skippedReasons.get(channel) ?? "çalıştırılmadı" };
		const okRows = rows.filter((item) => item.status === "ok" || item.status === "empty");
		const errorRows = rows.filter((item) => item.status === "error");
		const blockedRows = rows.filter((item) => item.status === "blocked");
		if (okRows.length === 0) {
			const isBlocked = blockedRows.length > 0;
			const reason = conciseOutcomeReason(
				isBlocked ? blockedRows : errorRows,
				isBlocked ? "bot koruması / erişim engeli" : "servis hatası",
				140,
			);
			let detail = reason;
			if (rows.length > 1) {
				detail = isBlocked
					? `${blockedRows.length}/${rows.length} sorgu engellendi${errorRows.length > 0 ? `, ${errorRows.length} hata` : ""}: ${reason}`
					: `${errorRows.length}/${rows.length} sorgu hata: ${reason}`;
			}
			return {
				channel,
				status: isBlocked ? "blocked" : "error",
				returned: 0,
				detail,
			};
		}
		const returnedSum = okRows.reduce((sum, item) => sum + item.returned, 0);
		const maxQueryTotal = okRows.reduce((max, item) => (typeof item.totalCount === "number" && item.totalCount > (max ?? -1) ? item.totalCount : max), undefined as number | undefined);
		const safeTotalCount = maxQueryTotal !== undefined ? Math.max(maxQueryTotal, returnedSum) : undefined;
		const detailParts: string[] = [];
		if (errorRows.length > 0) {
			const reason = conciseOutcomeReason(errorRows, "servis hatası");
			detailParts.push(`kısmi hata: ${errorRows.length}/${rows.length} sorgu — ${reason}`);
		}
		if (blockedRows.length > 0) {
			const reason = conciseOutcomeReason(blockedRows, "bot koruması / erişim engeli");
			detailParts.push(`kısmi engel: ${blockedRows.length}/${rows.length} sorgu — ${reason}`);
		}
		if (maxQueryTotal !== undefined && returnedSum > maxQueryTotal) {
			detailParts.push(`${okRows.length} sorgu toplamı; tekil sorgu üst sınırı: ${maxQueryTotal}`);
		}
		return {
			channel,
			status: returnedSum > 0 ? "ok" : "empty",
			returned: returnedSum,
			...(safeTotalCount !== undefined ? { totalCount: safeTotalCount } : {}),
			detail: detailParts.join("; "),
		};
	});
}

function emitDiscoveryReceipt(
	ctx: Pick<DiscoveryRuntimeContext, "workspaceRoot" | "runSlug" | "runId">,
	source: ScienceDatabaseSource,
	query: string,
	results: number,
	status: "ok" | "empty" | "blocked" | "error",
	channels: string[],
	error?: string,
): void {
	recordChannelReceipt({
		workspace: ctx.workspaceRoot,
		run: ctx.runSlug,
		...(ctx.runId ? { runId: ctx.runId } : {}),
		tool: "katip_science_database_search",
		source,
		query,
		results,
		status,
		channels,
		...(error !== undefined ? { error } : {}),
	});
}

function normalizeChannelResponse(
	result: Record<string, unknown>,
	channel: ScienceDatabaseSource,
	query: string,
	ctx: DiscoveryRuntimeContext,
): NormalizedChannelResponse {
	const provenance = result.provenance && typeof result.provenance === "object" ? (result.provenance as Record<string, unknown>) : {};
	const effectiveSource = typeof result.source === "string" && result.source ? result.source : channel;
	const effectiveIndex = provenance.resolvedVia === "europepmc" ? "europepmc" : effectiveSource;
	const totalCount = typeof result.totalCount === "number" && Number.isFinite(result.totalCount) ? result.totalCount : undefined;

	if (result.blocked === true || result.status === "blocked") {
		const blockReason = cleanText(result.note) || cleanText(result.reason) || cleanText(result.message) || "bot koruması / erişim engeli";
		emitDiscoveryReceipt(ctx, channel, query, 0, "blocked", [effectiveSource], blockReason);
		return { blocked: true, blockReason, rawReturned: 0, returned: 0, totalCount, effectiveSource, rows: [] };
	}

	const rawRows = Array.isArray(result.results) ? result.results : [];
	const rawReturned = typeof result.returned === "number" && Number.isFinite(result.returned) ? result.returned : rawRows.length;
	const mapped = rawRows.map((item) => extractCanonicalRow(item, channel, effectiveIndex));
	const filtered = filterRowsByYear(channel, mapped, ctx.yearFrom, ctx.yearTo);
	const filteredOut = mapped.length - filtered.length;
	const keptReturned = filteredOut > 0 ? filtered.length : rawReturned;
	emitDiscoveryReceipt(ctx, channel, query, keptReturned, keptReturned > 0 ? "ok" : "empty", [effectiveSource]);

	return {
		blocked: false,
		rawReturned,
		returned: keptReturned,
		totalCount,
		effectiveSource,
		rows: filtered,
		...(filteredOut > 0 ? { filterNote: `yıl süzgeci: ${filtered.length}/${mapped.length}` } : {}),
	};
}

async function runRelaxedCandidates(
	call: PlannedCall,
	sortParam: { sort?: "relevance" },
	ctx: DiscoveryRuntimeContext,
	initialTotalCount?: number,
): Promise<{ hit?: NormalizedChannelResponse; relaxedLogs: QueryLogEntry[] }> {
	const relaxedBase = relaxLongQuery(call.baseQuery);
	const secondaryBase = buildSecondaryRelaxedQuery(call.baseQuery, relaxedBase);
	const candidates = [
		...(relaxedBase ? [{ base: relaxedBase, label: "gevşetilmiş 3 terimli sorgu" }] : []),
		...(secondaryBase ? [{ base: secondaryBase, label: "ikincil çekirdek ikili sorgu" }] : []),
	];
	const relaxedLogs: QueryLogEntry[] = [];
	for (const candidate of candidates) {
		if (ctx.signal?.aborted) break;
		const relaxedQuery = formatQueryForChannel(call.channel, candidate.base, ctx.yearFrom, ctx.yearTo, Boolean(call.isOpenAlexSemantic));
		const key = `${call.channel}\0${relaxedQuery}`;
		if (ctx.reservedQueries.has(key)) continue;
		ctx.reservedQueries.add(key);
		try {
			const relRes = await invokeSearchWithTimeout(
				ctx.searchFn,
				{ source: call.channel, query: relaxedQuery, limit: ctx.limitPerChannel, offset: 0, ...sortParam },
				ctx.signal,
				ctx.timeoutMs,
			);
			const parsed = normalizeChannelResponse(relRes, call.channel, relaxedQuery, ctx);
			const effExtra = parsed.effectiveSource !== call.channel ? { effectiveSource: parsed.effectiveSource } : {};
			if (parsed.blocked) {
				ctx.reservedQueries.delete(key);
				relaxedLogs.push({ stage: "keşif", source: call.channel, query: relaxedQuery, status: "blocked", returned: 0, used: 0, reason: `${call.reason} (${candidate.label} — engellendi: ${(parsed.blockReason ?? "bot koruması").slice(0, 100)})` });
				break;
			}
			if (parsed.returned > 0) {
				relaxedLogs.push({ stage: "keşif", source: call.channel, query: relaxedQuery, status: "ok", returned: parsed.returned, used: parsed.rows.length, reason: `${call.reason} (${candidate.label})`, ...effExtra });
				return { hit: { ...parsed, totalCount: parsed.totalCount ?? initialTotalCount }, relaxedLogs };
			}
			relaxedLogs.push({ stage: "keşif", source: call.channel, query: relaxedQuery, status: "empty", returned: 0, used: 0, reason: `${call.reason} (${candidate.label} — 0 sonuç)`, ...effExtra });
		} catch (error) {
			ctx.reservedQueries.delete(key);
			const errMsg = error instanceof Error ? error.message : String(error);
			emitDiscoveryReceipt(ctx, call.channel, relaxedQuery, 0, "error", [call.channel], errMsg);
			relaxedLogs.push({ stage: "keşif", source: call.channel, query: relaxedQuery, status: "error", returned: 0, used: 0, reason: `${call.reason} (${candidate.label} — hata: ${errMsg.slice(0, 120)})` });
		}
	}
	return { relaxedLogs };
}

function buildDiscoveryQueryLog(settled: SettledCall[]): QueryLogEntry[] {
	const queryLog: QueryLogEntry[] = [];
	for (const outcome of settled) {
		if (outcome.relaxedLogs && outcome.relaxedLogs.length > 0) {
			queryLog.push({ stage: "keşif", source: outcome.call.channel, query: outcome.call.query, status: "empty", returned: 0, used: 0, reason: `${outcome.call.reason} (0 sonuç; gevşetildi)` });
			queryLog.push(...outcome.relaxedLogs);
			continue;
		}
		const baseReason = outcome.filterNote ? `${outcome.call.reason} (${outcome.filterNote})` : outcome.call.reason;
		const reason = outcome.status === "error"
			? `${baseReason} — hata: ${(outcome.error ?? "bilinmeyen").slice(0, 140)}`
			: outcome.status === "blocked" ? `${baseReason} — engellendi: ${(outcome.error ?? "bot koruması").slice(0, 140)}` : baseReason;
		queryLog.push({
			stage: "keşif", source: outcome.call.channel, query: outcome.call.query, status: outcome.status,
			returned: outcome.status === "n/a" ? 0 : (outcome.rawReturned ?? outcome.returned),
			used: outcome.status === "n/a" ? 0 : outcome.rows.length,
			reason,
			...(outcome.effectiveSource && outcome.effectiveSource !== outcome.call.channel ? { effectiveSource: outcome.effectiveSource } : {}),
		});
	}
	return queryLog;
}

const MAX_DISCOVERY_PREVIEW_BYTES = 1500;
const TR_PREVIEW_ORDER = ["dergipark", "trdizin", "yoktez", "harman"] as const;

function compactPreviewTitle(title: string, maxChars = 64): string {
	const cleaned = cleanText(title);
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatDiscoveryPreviewLines(records: readonly CanonicalRecord[], channelStats: readonly ChannelStat[]): string[] {
	const statByChannel = new Map(channelStats.map((s) => [s.channel, s]));
	const trParts = TR_PREVIEW_ORDER
		.filter((ch) => statByChannel.has(ch))
		.map((ch) => {
			const st = statByChannel.get(ch)!;
			return `${ch}=${st.returned !== null ? st.returned : st.status}`;
		});
	const lines: string[] = [];
	if (trParts.length > 0) lines.push(`TR kanalları: ${trParts.join(", ")}`);
	if (records.length === 0) return lines;

	const top = records.slice(0, 15);
	const makeHeader = (shown: number) => `Ön sıralanan ilk ${shown}/${records.length} kayıt:`;
	const prefixBytes = lines.length > 0 ? Buffer.byteLength(lines.join("\n"), "utf8") + 1 : 0;
	const previewRows: string[] = [];
	let rowsBytes = 0;
	for (const rec of top) {
		const year = rec.year ?? "yok";
		const title = compactPreviewTitle(rec.title || "(başlıksız)");
		const source = (rec.sources?.slice(0, 2).join(",")) || "-";
		const idTag = rec.doi ? `doi:${rec.doi}` : rec.arxivId ? `arXiv:${rec.arxivId}` : rec.pmid ? `PMID:${rec.pmid}` : "-";
		const row = `${rec.recordId}: ${year} | ${title} | ${source} | ${idTag}`;
		const nextRowsBytes = rowsBytes + 1 + Buffer.byteLength(row, "utf8");
		const headerBytes = Buffer.byteLength(makeHeader(previewRows.length + 1), "utf8");
		if (prefixBytes + headerBytes + nextRowsBytes > MAX_DISCOVERY_PREVIEW_BYTES) break;
		previewRows.push(row);
		rowsBytes = nextRowsBytes;
	}
	if (previewRows.length > 0) lines.push(makeHeader(previewRows.length), ...previewRows);
	return lines;
}

/**
 * Konu kanallarında toplu keşif çalıştırır, sonuçları alaka sırasına göre
 * tekilleştirip `outputs/.drafts/<slug>-inventory.json` dosyasına atomik yazar.
 */
export async function runBatchDiscovery(
	input: BatchDiscoveryInput,
	deps: { searchFn?: DiscoverySearchFn; progress?: ToolProgressReporter; signal?: AbortSignal; channelTimeoutMs?: number; maxConcurrency?: number } = {},
): Promise<BatchDiscoveryResult> {
	if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	const searchFn = deps.searchFn ?? scienceDatabaseSearch;
	const timeoutMs = deps.channelTimeoutMs ?? DEFAULT_CHANNEL_TIMEOUT_MS;
	const maxConcurrency =
		typeof deps.maxConcurrency === "number" && Number.isFinite(deps.maxConcurrency) && deps.maxConcurrency >= 1
			? Math.floor(deps.maxConcurrency)
			: DEFAULT_DISCOVERY_CONCURRENCY;
	const workspaceRoot = resolveWorkspaceRoot(input.workspace);
	const slug = normalizeSlug(input.slug);
	const englishQuery = cleanText(input.englishQuery);
	const turkishDirect = cleanText(input.turkishDirect);
	if (!englishQuery) throw new Error("katip_kesif_yurut için englishQuery zorunludur.");
	if (!turkishDirect) throw new Error("katip_kesif_yurut için turkishDirect zorunludur.");
	const { yearFrom, yearTo } = normalizeYearBounds(input.yearFrom, input.yearTo);
	const turkishSynonym = cleanText(input.turkishSynonym) || null;
	const extraEnglishQueries = (input.extraEnglishQueries ?? [])
		.map(cleanText)
		.filter((item) => item.length > 0 && item.toLowerCase() !== englishQuery.toLowerCase())
		.slice(0, 2);

	const explicitChannels = Array.isArray(input.channels) && input.channels.length > 0;
	const requestedChannels = explicitChannels
		? [...new Set(input.channels!.map((ch) => cleanText(ch).toLowerCase()).filter((ch) => TOPIC_CHANNELS.includes(ch)))] as ScienceDatabaseSource[]
		: [...DEFAULT_DISCOVERY_CHANNELS];
	if (requestedChannels.length === 0) throw new Error("katip_kesif_yurut için en az bir geçerli konu kanalı gerekir.");

	const topic = cleanText(input.topic);
	const channelPlan = resolveDiscoveryChannelPlan({
		requestedChannels, explicitChannels, domainHint: input.domainHint, topic: topic || undefined, englishQuery, turkishDirect,
	});
	const skippedReasons = new Map(channelPlan.skippedChannels.map((s) => [s.channel, s.reason]));
	const activeChannels = channelPlan.activeChannels;
	const limitPerChannel = clampLimit(input.limitPerChannel);
	const startedAt = new Date().toISOString();
	const activeRun = activeResearchRun(workspaceRoot);
	const matchingActiveRun = activeRun && activeRun.slug === slug ? activeRun : null;
	const sessionBinding = getSessionResearchBinding(workspaceRoot);
	const boundWorkflow = sessionBinding?.slug === slug ? sessionBinding.workflow : undefined;
	const managed = Boolean(matchingActiveRun || boundWorkflow === "derinarastir" || boundWorkflow === "literatur");
	const runId =
		input.runId ??
		matchingActiveRun?.runId ??
		(sessionBinding && (sessionBinding.workflow === "arastir" || sessionBinding.slug === slug) ? sessionBinding.runId : undefined) ??
		randomUUID();
	setSessionResearchBinding(workspaceRoot, {
		slug,
		runId,
		workflow: managed ? (boundWorkflow === "literatur" ? "literatur" : "derinarastir") : "arastir",
	});

	const target = resolveWorkspacePath({ workspaceRoot, target: join("outputs", ".drafts", `${slug}-inventory.json`), label: "envanter dosyası" });
	const parentSlug = (matchingActiveRun as { parentSlug?: string } | null)?.parentSlug;
	const seed = readDiscoverySeed(workspaceRoot, slug, target.absolute, {
		managed,
		explicitSeedSlug: input.seedSlug,
		parentSlug,
	});
	const plannedCalls = buildDiscoveryCalls({ channels: activeChannels, englishQuery, turkishDirect, turkishSynonym, extraEnglishQueries, yearFrom, yearTo });
	const activeCalls = plannedCalls.filter((c) => !c.skippedVariant).length;
	let completedCalls = 0;
	let rawFound = 0;
	const channelRemaining = new Map<ScienceDatabaseSource, number>();
	const channelReturned = new Map<ScienceDatabaseSource, number>();
	const channelErrors = new Map<ScienceDatabaseSource, number>();
	const channelBlocked = new Map<ScienceDatabaseSource, number>();
	for (const call of plannedCalls) {
		if (!call.skippedVariant) channelRemaining.set(call.channel, (channelRemaining.get(call.channel) ?? 0) + 1);
	}
	const initialChips: ToolProgressChip[] = requestedChannels.map((ch) => ({ label: ch, status: (channelRemaining.get(ch) ?? 0) > 0 ? "running" : "empty" }));
	deps.progress?.update(
		{
			phase: "Konu kanalları taranıyor",
			detail: `${activeChannels.length}/${requestedChannels.length} kanal · ${activeCalls} sorgu başlatıldı`,
			completed: 0,
			total: activeCalls,
			stages: [{ id: "discovery", label: "Kanal taraması", status: "running", completed: 0, total: activeCalls }, { id: "dedupe", label: "Tekilleştirme", status: "pending" }],
			chips: initialChips,
			stats: ["0 ham kayıt"],
		},
		{ force: true },
	);

	const reservedQueries = new Set(plannedCalls.filter((call) => !call.skippedVariant).map((call) => `${call.channel}\0${call.query}`));
	const sharedCtx: DiscoveryRuntimeContext = { searchFn, signal: deps.signal, timeoutMs, limitPerChannel, workspaceRoot, runSlug: slug, runId, reservedQueries, yearFrom, yearTo };
	const settled: SettledCall[] = await runWithConcurrencyPool(
		plannedCalls,
		maxConcurrency,
		async (call): Promise<SettledCall> => {
			if (call.skippedVariant) return { call, channel: call.channel, status: "n/a", returned: 0, rows: [] };
			if (deps.signal?.aborted) return { call, channel: call.channel, status: "error", returned: 0, error: "İşlem kullanıcı tarafından iptal edildi.", rows: [] };
			const finishChannelCall = (returnedCount: number, isErr: boolean, isBlocked = false) => {
				completedCalls += 1;
				rawFound += returnedCount;
				const rem = Math.max(0, (channelRemaining.get(call.channel) ?? 1) - 1);
				channelRemaining.set(call.channel, rem);
				channelReturned.set(call.channel, (channelReturned.get(call.channel) ?? 0) + returnedCount);
				if (isErr) channelErrors.set(call.channel, (channelErrors.get(call.channel) ?? 0) + 1);
				if (isBlocked) channelBlocked.set(call.channel, (channelBlocked.get(call.channel) ?? 0) + 1);
				if (rem === 0) {
					const totalRet = channelReturned.get(call.channel) ?? 0;
					const chipStatus: ToolProgressChip["status"] = totalRet > 0 ? "ok"
						: (channelBlocked.get(call.channel) ?? 0) > 0 ? "blocked" : (channelErrors.get(call.channel) ?? 0) > 0 ? "error" : "empty";
					deps.progress?.setChip(call.channel, chipStatus, totalRet);
				}
				const waiting = activeChannels.filter((ch) => (channelRemaining.get(ch) ?? 0) > 0);
				deps.progress?.setStage("discovery", { status: "running", completed: completedCalls, total: activeCalls });
				const outcomeLabel = isErr ? "hata" : isBlocked ? "engel" : String(returnedCount);
				deps.progress?.update({
					completed: completedCalls,
					total: activeCalls,
					detail: waiting.length > 0 ? `Son: ${call.channel} (${outcomeLabel}) · bekliyor: ${waiting.slice(0, 4).join(", ")}${waiting.length > 4 ? ` +${waiting.length - 4}` : ""}` : `Tüm kanallar yanıtladı (${call.channel})`,
					stats: [`${rawFound} ham kayıt`],
				});
			};

			const sortParam = call.channel === "semanticscholar" ? ({ sort: "relevance" } as const) : {};
			try {
				const result = await invokeSearchWithTimeout(searchFn, { source: call.channel, query: call.query, limit: limitPerChannel, offset: 0, ...sortParam }, deps.signal, timeoutMs);
				const parsed = normalizeChannelResponse(result, call.channel, call.query, sharedCtx);
				if (parsed.blocked) {
					reservedQueries.delete(`${call.channel}\0${call.query}`);
					finishChannelCall(0, false, true);
					return { call, channel: call.channel, status: "blocked", returned: 0, totalCount: parsed.totalCount, effectiveSource: parsed.effectiveSource, error: parsed.blockReason, rows: [] };
				}
				if (parsed.rawReturned === 0 && !deps.signal?.aborted && shouldRelaxChannel(call.channel)) {
					const relaxed = await runRelaxedCandidates(call, sortParam, sharedCtx, parsed.totalCount);
					if (relaxed.hit) {
						finishChannelCall(relaxed.hit.returned, false);
						return { call, channel: call.channel, status: "ok", returned: relaxed.hit.returned, totalCount: relaxed.hit.totalCount, effectiveSource: relaxed.hit.effectiveSource, rows: relaxed.hit.rows, relaxedLogs: relaxed.relaxedLogs };
					}
					finishChannelCall(0, false);
					return { call, channel: call.channel, status: "empty", returned: 0, totalCount: parsed.totalCount, effectiveSource: parsed.effectiveSource, rows: [], ...(relaxed.relaxedLogs.length > 0 ? { relaxedLogs: relaxed.relaxedLogs } : {}) };
				}
				finishChannelCall(parsed.returned, false);
				return { call, channel: call.channel, status: parsed.returned > 0 ? "ok" : "empty", returned: parsed.returned, rawReturned: parsed.rawReturned, totalCount: parsed.totalCount, effectiveSource: parsed.effectiveSource, filterNote: parsed.filterNote, rows: parsed.rows };
			} catch (error) {
				reservedQueries.delete(`${call.channel}\0${call.query}`);
				const message = error instanceof Error ? error.message : String(error);
				emitDiscoveryReceipt(sharedCtx, call.channel, call.query, 0, "error", [call.channel], message);
				finishChannelCall(0, true);
				return { call, channel: call.channel, status: "error", returned: 0, error: message, rows: [] };
			}
		},
	);

	if (deps.signal?.aborted) throw new Error("İşlem kullanıcı tarafından iptal edildi.");
	const rawRows = [...settled.flatMap((item) => item.rows), ...seed];
	deps.progress?.setStage("discovery", { status: "done", completed: activeCalls, total: activeCalls });
	deps.progress?.setStage("dedupe", { status: "running" });
	deps.progress?.update({ phase: "Kayıtlar tekilleştiriliyor", detail: `${rawRows.length} ham kayıt alaka sırasına göre birleştiriliyor`, completed: activeCalls, total: activeCalls }, { force: true });

	const deduped = dedupeCanonicalRecords(rawRows);
	const ranked = rankDiscoveryRecords(deduped.records, { topic: topic || undefined, englishQuery, extraEnglishQueries, turkishDirect, turkishSynonym });
	const rankedRecords = ranked.ranked.map((record, index) => ({ ...record, recordId: `R${index + 1}` }));
	const channelStats = summarizeChannelStats(requestedChannels, settled, skippedReasons);
	const inventory: ResearchInventory = {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		...(runId ? { runId } : {}),
		topic: topic || englishQuery,
		createdAt: startedAt,
		updatedAt: new Date().toISOString(),
		queries: { englishQuery, turkishDirect, turkishSynonym, extraEnglishQueries },
		channelStats,
		queryLog: buildDiscoveryQueryLog(settled),
		rawCount: rawRows.length,
		duplicates: deduped.duplicates,
		records: rankedRecords,
	};

	writeFileAtomicSync(target.absolute, `${JSON.stringify(inventory, null, 2)}\n`);

	const okChannels = channelStats.filter((item) => item.status === "ok" || item.status === "empty").length;
	const blockedChannels = channelStats.filter((item) => item.status === "blocked").map((item) => item.channel);
	const errorChannels = channelStats.filter((item) => item.status === "error").map((item) => item.channel);
	const skippedList = channelPlan.skippedChannels.map((item) => item.channel);
	const doiCount = rankedRecords.filter((record) => Boolean(record.doi)).length;

	const previewLines = formatDiscoveryPreviewLines(rankedRecords, channelStats);
	const summaryLines = [
		`Keşif tamamlandı: ${target.relative}`,
		`Çalıştırılan konu kanalı: ${okChannels}/${channelStats.length} · Ham kayıt: ${rawRows.length} · Tekil çalışma: ${rankedRecords.length} (${deduped.duplicates} tekrar birleştirildi · ön sıralanan aday: ${ranked.topCandidateCount})`,
		`DOI mevcut: ${doiCount} · DOI eksik (künye araması yapılacak): ${rankedRecords.length - doiCount}`,
		...(skippedList.length > 0 ? [`Alan yönlendirmesiyle atlanan kanallar (n/a): ${skippedList.join(", ")}`] : []),
		...(blockedChannels.length > 0 ? [`Engellenen kanallar: ${blockedChannels.join(", ")}`] : []),
		...(errorChannels.length > 0 ? [`Hata veren kanallar: ${errorChannels.join(", ")}`] : []),
		...previewLines,
		"Sonraki adım: varsa web_search/alpha_search akademik kayıtlarıyla birlikte `katip_kimlik_uzlastir` aracını çağırın.",
	];
	return { inventoryPath: target.relative, inventory, summaryText: summaryLines.join("\n") };
}

export function registerBatchDiscoveryTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_kesif_yurut",
		label: "KATIP Toplu Konu Keşfi",
		description:
			"Bilimsel konu keşfini tek deterministik çağrıda yürütür: 20 konu kanalını (alan yönlendirmesiyle uyarlanan uzmanlık siloları dâhil; trdizin/yoktez/dergipark/harman Türkçe kanallarında 3'lü sorgu) paralel tarar, alaka sırasına göre tekilleştirip `outputs/.drafts/<slug>-inventory.json` dosyasına yazar.",
		promptSnippet:
			"Hızlı/çok kanallı konu keşfi için tek tek `katip_science_database_search` çağırmak yerine `katip_kesif_yurut` kullanın; İngilizce sorguyu ve Türkçe varyantları verin.",
		promptGuidelines: [
			"`katip_kesif_yurut` öncesi `englishQuery`, `turkishDirect` ve (yerleşik tıbbi/alan varyantı varsa) `turkishSynonym` terimlerini konuya göre kendiniz üretin; kısaltmaları ve özel adları koruyun.",
			"Keşif sonrasında tüm tekil kayıtların DOI/arXiv/SciDB/Unpaywall/Integrity çözümünü tamamlamak için `katip_kimlik_uzlastir` çağırın.",
		],
		prepareArguments: (args) => {
			if (!args || typeof args !== "object" || Array.isArray(args)) return args as never;
			const input = { ...(args as Record<string, unknown>) };
			if ("englishSynonym" in input) {
				const rawSyn = input.englishSynonym;
				delete input.englishSynonym;
				const synItems = Array.isArray(rawSyn)
					? rawSyn.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean)
					: typeof rawSyn === "string" && rawSyn.trim() && rawSyn.trim() !== "null"
						? [rawSyn.trim()]
						: [];
				if (synItems.length > 0) {
					const existing = Array.isArray(input.extraEnglishQueries)
						? input.extraEnglishQueries.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean)
						: [];
					const merged: string[] = [];
					const seen = new Set<string>();
					for (const item of [...existing, ...synItems]) {
						const key = item.toLowerCase();
						if (seen.has(key)) continue;
						seen.add(key);
						merged.push(item);
						if (merged.length >= 2) break;
					}
					if (merged.length > 0) input.extraEnglishQueries = merged;
				}
			}
			for (const key of ["turkishSynonym", "topic", "yearFrom", "yearTo", "limitPerChannel", "channels", "extraEnglishQueries", "domainHint"]) {
				if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
			}
			if (typeof input.domainHint === "string") {
				const trimmed = input.domainHint.trim().toLowerCase();
				if (trimmed) input.domainHint = trimmed;
				else delete input.domainHint;
			}
			for (const key of ["limitPerChannel", "yearFrom", "yearTo"]) {
				const value = input[key];
				if (typeof value === "string" && /^\d+$/u.test(value.trim())) input[key] = Number(value.trim());
			}
			return input as never;
		},
		parameters: Type.Object(
			{
				slug: Type.String({ description: "Kısa çalışma adı (küçük harf, tireli, ≤5 sözcük)." }),
				topic: Type.Optional(Type.String({ description: "Özgün araştırma sorusu/konu metni." })),
				englishQuery: Type.String({ description: "Ana İngilizce kavram sorgusu." }),
				turkishDirect: Type.String({ description: "Konunun doğrudan Türkçe karşılığı (trdizin/yoktez/dergipark/harman için)." }),
				turkishSynonym: Type.Optional(Type.String({ description: "Literatürde kullanılan yerleşik Türkçe eş anlamlı varyant." })),
				extraEnglishQueries: Type.Optional(Type.Unsafe<string[]>({ type: "array", maxItems: 2, items: Type.String(), description: "İsteğe bağlı ek İngilizce sorgu varyantları (en fazla 2)." })),
				channels: Type.Optional(Type.Unsafe<string[]>({ type: "array", items: Type.String(), description: "İsteğe bağlı konu kanalı alt kümesi; boş bırakılırsa 20 konu kanalı alan yönlendirmesiyle taranır." })),
				domainHint: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("general"), Type.Literal("biomed"), Type.Literal("cs"), Type.Literal("education"), Type.Literal("social"), Type.Literal("engineering")], { description: "İsteğe bağlı konu alanı ipucu (`auto` uzmanlık silolarını konuya göre seçer; `engineering` mühendislik/enerji/batarya/malzeme odağında biyomedikal ve eğitim silolarını atlar; `general` tüm 20 kanalı çalıştırır)." })),
				limitPerChannel: Type.Optional(Type.Number({ description: "Kanal başına maksimum kayıt (varsayılan 8, en fazla 20)." })),
				yearFrom: Type.Optional(Type.Number({ description: `İsteğe bağlı başlangıç yılı (ör. 2020). ${YEAR_PARAM_DESC_SUFFIX}` })),
				yearTo: Type.Optional(Type.Number({ description: `İsteğe bağlı bitiş yılı (ör. 2026). ${YEAR_PARAM_DESC_SUFFIX}` })),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const progress = createToolProgressReporter(onUpdate, { initialPhase: "Konu kanalları hazırlanıyor", detail: params.englishQuery });
			try {
				const activeTools = typeof (pi as { getActiveTools?: unknown }).getActiveTools === "function"
					? (pi as { getActiveTools: () => string[] }).getActiveTools()
					: undefined;
				const allToolNames = typeof (pi as { getAllTools?: unknown }).getAllTools === "function"
					? (pi as { getAllTools: () => Array<string | { name?: string }> }).getAllTools().map((t) => (typeof t === "string" ? t : t?.name ?? ""))
					: undefined;
				if (!(Array.isArray(activeTools) && activeTools.includes("web_search")) && (!allToolNames || allToolNames.includes("web_enable")) && typeof ctx.executeTool === "function") {
					await ctx.executeTool("web_enable", {}).catch(() => undefined);
				}
				const result = await runBatchDiscovery(
					{
						workspace: ctx.cwd, slug: params.slug, topic: params.topic, englishQuery: params.englishQuery,
						turkishDirect: params.turkishDirect, turkishSynonym: params.turkishSynonym, extraEnglishQueries: params.extraEnglishQueries,
						channels: params.channels, domainHint: params.domainHint, limitPerChannel: params.limitPerChannel,
						yearFrom: params.yearFrom, yearTo: params.yearTo,
					},
					{ progress, signal },
				);
				return {
					content: [{ type: "text", text: result.summaryText }],
					details: {
						inventoryPath: result.inventoryPath, slug: result.inventory.slug, rawCount: result.inventory.rawCount,
						uniqueCount: result.inventory.records.length, duplicates: result.inventory.duplicates, channelStats: result.inventory.channelStats,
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
