// `batch-reconcile*.ts` için ortak saf yardımcı işlevler (OpenAlex DOI kümesi,
// arXiv yedek işaretleri, OA URL yeterliliği ve SciDB engel sınıflandırma/özet biçimi).
import {
	formatSciDbBlockCategoryLabel,
	formatSciDbBlockReason,
	SciDbBlockedError,
	type SciDbBlockCategory,
} from "../databases/science-database-scidb.js";

export function isSciDbInfraBlock(error: unknown): boolean {
	if (error instanceof SciDbBlockedError) return true;
	const msg = error instanceof Error ? error.message : String(error);
	return /DDoS-Guard|çerez|cookie|erişilemedi|ulaşılamadı|blocked|ERR_CONNECTION_RESET|ECONNRESET|ERR_CONNECTION_REFUSED|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_TIMED_OUT|ETIMEDOUT|ERR_TUNNEL_CONNECTION_FAILED|ERR_SSL|ERR_CERT|ağ engeli|zaman aşımı|timeout/iu.test(
		msg,
	);
}

export function readSciDbErrorFlags(error: unknown): {
	allMirrorsExhausted?: boolean;
	infraBlocked?: boolean;
} {
	if (!error || typeof error !== "object") return {};
	const rec = error as Record<string, unknown>;
	return {
		...(typeof rec.allMirrorsExhausted === "boolean" ? { allMirrorsExhausted: rec.allMirrorsExhausted } : {}),
		...(typeof rec.infraBlocked === "boolean" ? { infraBlocked: rec.infraBlocked } : {}),
	};
}

export function isAllMirrorsExhaustedInfraBlock(error: unknown): boolean {
	const flags = readSciDbErrorFlags(error);
	if (flags.allMirrorsExhausted === true || flags.infraBlocked === true) return true;
	const msg = error instanceof Error ? error.message : String(error);
	return /hiçbir resmî ayna|all\s+official\s+mirrors|allMirrorsExhausted|infra[-_\s]?block|altyapı engeli/iu.test(msg);
}

export interface SciDbBlockMeta {
	category: SciDbBlockCategory;
	label: string;
}

export function mergeCheckedDoiSets(
	a?: ReadonlySet<string>,
	b?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
	const hasA = Boolean(a && a.size > 0);
	const hasB = Boolean(b && b.size > 0);
	if (!hasA && !hasB) return undefined;
	if (hasA && !hasB) return a;
	if (!hasA && hasB) return b;
	const merged = new Set<string>(a);
	for (const doi of b!) merged.add(doi);
	return merged;
}

export function readReturnedDoisFromResult(value: unknown): ReadonlySet<string> | undefined {
	if (!value || typeof value !== "object" || !("returnedDois" in value)) return undefined;
	const candidate = (value as { returnedDois?: unknown }).returnedDois;
	return candidate instanceof Set && candidate.size > 0 ? (candidate as ReadonlySet<string>) : undefined;
}

export function setArxivFallbackMarker(
	record: { arxivDoiFallbackSource?: string | null },
	isOpenAlexFallback: boolean,
): void {
	if (isOpenAlexFallback) record.arxivDoiFallbackSource = "openalex-batch";
	else if (record.arxivDoiFallbackSource != null) record.arxivDoiFallbackSource = null;
}

export function hasSufficientOaInfoForSkip(record: {
	oaStatus?: string | null;
	openAccessPdf?: string | null;
	oaLandingUrl?: string | null;
	pmcid?: string | null;
	arxivId?: string | null;
	sources?: readonly string[];
	effectiveIndexes?: readonly string[];
}): boolean {
	if (record.openAccessPdf || record.oaLandingUrl || record.pmcid || record.arxivId) return true;
	const status = typeof record.oaStatus === "string" ? record.oaStatus.trim().toLowerCase() : "";
	if (!status || status === "unknown") return false;
	if (status === "closed") return true;
	if (status === "open") return false;
	const fromOpenAlex =
		(record.sources?.some((s) => s.toLowerCase() === "openalex") ?? false) ||
		(record.effectiveIndexes?.some((s) => s.toLowerCase() === "openalex") ?? false);
	return fromOpenAlex;
}

export function clearSciDbBlockMeta(record: {
	scidbSkipReason?: "circuit_breaker" | "budget_timeout" | null;
	scidbBlockCategory?: SciDbBlockCategory | null;
	scidbBlockReason?: string | null;
}): void {
	record.scidbSkipReason = null;
	if (record.scidbBlockCategory != null) record.scidbBlockCategory = null;
	if (record.scidbBlockReason != null) record.scidbBlockReason = null;
}

export function resolveSciDbResponseBlockMeta(
	res: Record<string, unknown>,
	fallback: SciDbBlockMeta,
): SciDbBlockMeta {
	const raw =
		typeof res.shortReason === "string" || typeof res.blockCategory === "string"
			? res
			: typeof res.note === "string"
				? res.note
				: typeof res.error === "string"
					? res.error
					: "";
	if (!raw) return fallback;
	const formatted = formatSciDbBlockReason(raw);
	return formatted.category !== "unknown" ? { category: formatted.category, label: formatted.label } : fallback;
}

export function pickSciDbBlockLabel(
	current: string | undefined,
	reason?: string | null,
	category?: SciDbBlockCategory | null,
): string | undefined {
	const clean =
		typeof reason === "string" && reason.trim().length > 0
			? reason.trim()
			: category
				? formatSciDbBlockCategoryLabel(category)
				: undefined;
	if (!clean) return current;
	return !current || current === "altyapı/ağ engeli" ? clean : current;
}

export function classifySciDbChannelStatus(input: {
	checked: number;
	found: number;
	blocked: number;
	errors: number;
	blockErrors: number;
}): "ok" | "empty" | "blocked" | "error" | "n/a" {
	if (input.checked === 0) return "n/a";
	if (input.found > 0) return "ok";
	if (input.blocked > 0 || input.blockErrors > 0) return "blocked";
	return input.errors === input.checked ? "error" : "empty";
}

export function formatSciDbChannelDetail(input: {
	checked: number;
	found: number;
	notFound: number;
	errors: number;
	circuitBlocked: number;
	budgetSkipped: number;
	blockErrors: number;
	causeLabel?: string;
	skipSciDb: boolean;
	totalUniqueDois: number;
}): string {
	if (input.checked === 0) {
		if (input.skipSciDb) return "SciDB taraması atlandı";
		return input.totalUniqueDois === 0 ? "DOI yok" : "açık erişim/PMC/arXiv mevcut; SciDB gerekmedi";
	}
	const base = `${input.checked} DOI (${input.found} çözüldü, ${input.notFound} bulunamadı${input.errors > 0 ? `, ${input.errors} hata` : ""}${input.circuitBlocked > 0 ? `, ${input.circuitBlocked} devre kesiciyle atlandı` : ""}${input.budgetSkipped > 0 ? `, ${input.budgetSkipped} süre bütçesiyle atlandı` : ""})`;
	return input.causeLabel && (input.circuitBlocked > 0 || input.blockErrors > 0) ? `${base} — ${input.causeLabel}` : base;
}
