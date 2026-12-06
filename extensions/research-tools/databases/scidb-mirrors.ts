import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { getKatipStateDir } from "../../../dist/config/paths.js";
import { writeFileAtomicSync } from "../../../scripts/lib/research/workspace.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { readBoundedUtf8Text, validateUrlHostnameSync } from "./fetch-content-helpers.js";

export const SCIDB_OFFICIAL_MIRRORS = [
	"https://annas-archive.gl",
	"https://annas-archive.pk",
	"https://annas-archive.gd",
] as const;

export const SCIDB_BASE_ENV = "ANNAS_ARCHIVE_MIRROR";
export const SCIDB_MIRRORS_ENV = "ANNAS_ARCHIVE_MIRRORS";
export const SCIDB_PROBE_ENV = "KATIP_SCIDB_PROBE";
export const SCIDB_MIRROR_PROBE_TIMEOUT_MS = 5_000;
export const SCIDB_MIRROR_CACHE_TTL_MS = 30 * 60 * 1000;
export const SCIDB_MIRROR_INFRA_BLOCK_TTL_MS = 10 * 60 * 1000;
export const SCIDB_INFRA_BLOCK_CLOCK_SKEW_MS = 60_000;
export const SCIDB_NEGATIVE_PROBE_TTL_MS = 45_000;
const INFRA_FAILURE_CLASSIFICATIONS = new Set<MirrorProbeClassification>(["network_reset", "timeout", "dns_blocked", "isp_blocked"]);
export const SCIDB_MIRROR_PROBE_ATTEMPTS = 2;
export const SCIDB_MIRROR_PROBE_RETRY_DELAY_MS = 150;

export type MirrorProbeClassification = "ok" | "challenge" | "isp_blocked" | "dns_blocked" | "network_reset" | "timeout" | "http_error";
export type SciDbBlockCategory = "network_reset" | "dns_blocked" | "isp_blocked" | "tls_error" | "timeout" | "bot_challenge" | "http_error" | "unknown";
const SCIDB_BLOCK_CATEGORIES = new Set<string>(["network_reset", "dns_blocked", "isp_blocked", "tls_error", "timeout", "bot_challenge", "http_error", "unknown"]);

export function truncateCleanText(text: string, maxChars: number): string {
	const clean = text.replace(/\s+/gu, " ").trim();
	if (maxChars <= 1 || clean.length <= maxChars) return clean;
	const cut = clean.slice(0, maxChars - 1);
	const boundary = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf(";"), cut.lastIndexOf(","));
	return `${(boundary > maxChars * 0.6 ? cut.slice(0, boundary) : cut).replace(/[\s,;:.(\-]+$/u, "").trimEnd()}…`;
}

export function extractConciseSciDbReason(raw: string): string {
	let text = raw.replace(/\r\n?/gu, "\n").trim();
	for (let i = 0; i < 2 && text; i += 1) {
		text = text
			.replace(/^SciDB altyapı\/ağ engeli soğuma süresinde olduğu için atlandı\s*\([^)]*\):\s*/iu, "")
			.replace(/^Otomatik tarayıcı yedeği de başarısız:\s*kapalı\s*\([^)]*\)\.\s*/iu, "")
			.replace(/^SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı(?:\s*\(ön yoklama başarısız\))?:\s*/iu, "")
			.replace(/\.\s*Ağ (?:hatası|engeli) bir kaydın yokluğu değildir[\s\S]*$/iu, "")
			.replace(/\s*Erişilebilen resmî bir ayna varsa[\s\S]*$/iu, "")
			.replace(/;\s*doğrulama atlanmadı\.[\s\S]*$/iu, "")
			.replace(/\s*SciDB doğrulama \(DDoS-Guard\/Turnstile\)[\s\S]*$/iu, "")
			.split("\n")[0]?.trim() ?? "";
	}
	return text.replace(/\.+$/u, "").trim();
}

export function inferSciDbBlockCategory(input: unknown): SciDbBlockCategory {
	if (input && typeof input === "object" && "blockCategory" in input && typeof input.blockCategory === "string" && SCIDB_BLOCK_CATEGORIES.has(input.blockCategory)) return input.blockCategory as SciDbBlockCategory;
	const msg = input instanceof Error ? input.message : typeof input === "string" ? input : String(input ?? "");
	if (/DDoS-Guard|Turnstile|\baltcha\b|cf-mitigated|cf-turnstile|doğrulama|challenge|çerez|cookie|yönlendirme döngüsü/iu.test(msg)) return "bot_challenge";
	if (/isp_blocked|ISS\/erişim engeli|HTTP_451|\b451\b|btk\.gov\.tr/iu.test(msg)) return "isp_blocked";
	if (/dns_blocked|ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|DNS_SINKHOLE|\bDNS\b/iu.test(msg)) return "dns_blocked";
	if (/ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_GET_ISSUER_CERT|TLS\/sertifika|\bEPROTO\b/iu.test(msg)) return "tls_error";
	if (/\btimeout\b|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|zaman aşımı/iu.test(msg)) return "timeout";
	if (/network_reset|ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|FETCH_FAILED|ERR_CONNECTION_(?:RESET|REFUSED|CLOSED|ABORTED)|bağlantı (?:sıfırlandı|reddedildi|koptu|iptal)/iu.test(msg)) return "network_reset";
	if (/http_error|HTTP[_\s]5\d\d|sunucu hatası|EMPTY_BODY/iu.test(msg)) return "http_error";
	return "unknown";
}

export function formatSciDbBlockCategoryLabel(category: SciDbBlockCategory, rawReason = ""): string {
	if (category === "network_reset") return /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(rawReason) ? "ağ bağlantı reddi (ECONNREFUSED)" : /ECONNRESET|ERR_CONNECTION_RESET/i.test(rawReason) ? "ağ/TLS sıfırlaması (ECONNRESET)" : "ağ bağlantı sıfırlaması";
	const labels: Record<Exclude<SciDbBlockCategory, "network_reset">, string> = { dns_blocked: "DNS engeli/çözümleme hatası", isp_blocked: "ISS/erişim engeli", tls_error: "TLS/sertifika hatası", timeout: "zaman aşımı", bot_challenge: "DDoS-Guard/Turnstile doğrulaması", http_error: "sunucu hatası", unknown: "altyapı/ağ engeli" };
	return labels[category];
}

export function formatSciDbBlockReason(errorOrReason: unknown, options: { maxChars?: number } = {}): { category: SciDbBlockCategory; label: string; shortReason: string } {
	const raw = errorOrReason && typeof errorOrReason === "object" && "shortReason" in errorOrReason && typeof errorOrReason.shortReason === "string" && errorOrReason.shortReason.trim()
		? errorOrReason.shortReason
		: errorOrReason instanceof Error ? errorOrReason.message : typeof errorOrReason === "string" ? errorOrReason : String(errorOrReason ?? "");
	const concise = extractConciseSciDbReason(raw);
	const category = inferSciDbBlockCategory(errorOrReason && typeof errorOrReason === "object" && "blockCategory" in errorOrReason ? errorOrReason : concise || raw);
	const label = formatSciDbBlockCategoryLabel(category, concise || raw);
	return { category, label, shortReason: truncateCleanText(concise || label, options.maxChars ?? 160) };
}

const CHALLENGE_STATUSES = new Set([403, 503, 429, 202]);
const CHALLENGE_MARKERS = [
	/DDoS-Guard/i,
	/Checking your browser before accessing/i,
	/\.well-known\/ddos-guard/i,
	/<title>\s*Just a moment\.{0,3}\s*<\/title>/i,
	/\bcf-turnstile\b/i,
	/\bcf-challenge\b|__cf_chl_|challenges\.cloudflare\.com/i,
	/Attention Required!\s*\|\s*Cloudflare/i,
	/\baltcha\b/i,
	/are you (?:a|are) robot/i,
];
const AUTHENTIC_CONTENT_MARKERS = [
	/id=["']left-side-menu["']/i,
	/js-aarecord-list-outer/i,
];
const AUTHENTIC_MARKERS = [
	/Anna['’`]?s\s+Archive/i,
	/annas-archive\./i,
	/\/scidb\b/i,
	/SciDB/i,
];
const ISP_BLOCK_MARKERS = [
	/btk\.gov\.tr/i,
	/5651\s+sayılı/i,
	/erişim(?:e)?\s+engellenmiştir/i,
	/mahkeme\s+kararı(?:yla)?/i,
	/bilgi\s+teknolojileri\s+ve\s+iletişim\s+kurumu/i,
	/internet\s+sitesine\s+erişim/i,
	/telekomünikasyon\s+iletişim\s+başkanlığı/i,
	/erişim\s+sağlayıcıları\s+birliği/i,
	/sulh\s+ceza\s+h[aâ]kimliği/i,
	/access\s+to\s+this\s+(?:web\s*)?site\s+has\s+been\s+blocked/i,
	/blocked\s+by\s+(?:your\s+)?(?:isp|internet\s+service\s+provider|court\s+order)/i,
	/site\s+is\s+blocked\s+in\s+your\s+country/i,
];

export interface MirrorProbeResult {
	mirror: string;
	ok: boolean;
	classification: MirrorProbeClassification;
	status?: number;
	latencyMs: number;
	attempts?: number;
	reason: string;
}

interface MirrorCacheRecord { mirror: string; checkedAt: number; poolKey: string; verifiedVia?: "http" | "browser"; }
interface DiskMirrorCacheRecord extends Partial<MirrorCacheRecord> { infraBlockedUntil?: number; infraBlockedReason?: string; }
interface NegativeProbeRecord { poolKey: string; checkedAt: number; allResetBlocked: boolean; allInfraFailed: boolean; reason: string; mirrors: string[]; classifications: MirrorProbeClassification[]; }
interface InfraBlockRecord { poolKey: string; checkedAt: number; until: number; reason: string; }

let memoryCache: MirrorCacheRecord | null = null;
let negativeProbeCache: NegativeProbeRecord | null = null;
let infraBlockCache: InfraBlockRecord | null = null;
const inflightProbes = new Map<string, Promise<string | null>>();

function mirrorCachePath(): string {
	return join(getKatipStateDir(), "scidb-mirror.json");
}

function normalizeMirrorUrl(raw: string): string | null {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return null;
	const check = validateUrlHostnameSync(trimmed, { requireHttps: true });
	return check.ok ? check.url.origin : null;
}

export function parseCustomSciDbMirrors(raw?: string): string[] {
	const value = raw ?? readDatabaseEnv(SCIDB_MIRRORS_ENV) ?? "";
	if (!value.trim()) return [];
	const out: string[] = [];
	for (const part of value.split(/[\s,;]+/u)) {
		const norm = normalizeMirrorUrl(part);
		if (norm && !out.includes(norm)) out.push(norm);
	}
	return out;
}

export function getSciDbMirrorPool(): string[] {
	const custom = parseCustomSciDbMirrors();
	const pool: string[] = [];
	for (const item of [...custom, ...SCIDB_OFFICIAL_MIRRORS]) {
		if (!pool.includes(item)) pool.push(item);
	}
	return pool;
}

export function scidbMirrorProbeEnabled(): boolean {
	const flag = readDatabaseEnv(SCIDB_PROBE_ENV)?.trim().toLowerCase();
	if (flag === "0" || flag === "false" || flag === "off") return false;
	if (flag === "1" || flag === "true" || flag === "on") return true;
	return !process.env.NODE_TEST_CONTEXT;
}

export function isIspBlockPage(status: number, body: string): boolean {
	if (status === 451) return true;
	if (!body || body.length > 120_000) return false;
	if (AUTHENTIC_CONTENT_MARKERS.some((re) => re.test(body))) return false;
	return ISP_BLOCK_MARKERS.some((re) => re.test(body));
}

export function isSciDbChallengeResponse(status: number, body: string, headers?: Headers | null): boolean {
	if (isIspBlockPage(status, body)) return false;
	const cfMitigated = headers?.get?.("cf-mitigated")?.trim().toLowerCase() ?? "";
	if (cfMitigated === "challenge") return true;
	const hasMarker = CHALLENGE_MARKERS.some((re) => re.test(body));
	if (!hasMarker) return false;
	if (CHALLENGE_STATUSES.has(status)) return true;
	if (status === 200) {
		return body.length <= 40_000 && !AUTHENTIC_CONTENT_MARKERS.some((re) => re.test(body));
	}
	return false;
}

export function classifySciDbProbeResponse(
	status: number,
	body: string,
	location?: string | null,
	headers?: Headers | null,
): { ok: boolean; classification: MirrorProbeClassification; reason: string } {
	if (isIspBlockPage(status, body)) {
		return { ok: false, classification: "isp_blocked", reason: `ISS/erişim engeli (HTTP ${status})` };
	}
	if (isSciDbChallengeResponse(status, body, headers)) {
		return { ok: true, classification: "challenge", reason: `doğrulama sayfası (HTTP ${status})` };
	}
	if (status >= 500) {
		return { ok: false, classification: "http_error", reason: `sunucu hatası (HTTP ${status})` };
	}
	if (status >= 300 && status < 400) {
		if (!location) {
			return { ok: false, classification: "http_error", reason: `geçersiz yönlendirme (HTTP ${status})` };
		}
		const loc = location.trim();
		if (loc.startsWith("//")) {
			return { ok: false, classification: "http_error", reason: `geçersiz yönlendirme (HTTP ${status})` };
		}
		if (loc.startsWith("/")) {
			const ok = /^\/(?:$|scidb(?:\/|\?|$)|search(?:\/|\?|$)|\?)/i.test(loc);
			return ok
				? { ok: true, classification: "ok", reason: `HTTP ${status}` }
				: { ok: false, classification: "http_error", reason: `geçersiz yönlendirme (HTTP ${status})` };
		}
		try {
			const parsed = new URL(loc);
			const ok =
				parsed.protocol === "https:" &&
				/(?:^|\.)annas-archive\.[a-z]+$|(?:^|\.)ddos-guard\.(?:net|org|com)$/i.test(parsed.hostname);
			return ok
				? { ok: true, classification: "ok", reason: `HTTP ${status}` }
				: { ok: false, classification: "http_error", reason: `geçersiz yönlendirme (HTTP ${status})` };
		} catch {
			return { ok: false, classification: "http_error", reason: `geçersiz yönlendirme (HTTP ${status})` };
		}
	}
	if (status >= 200 && status < 300) {
		if (AUTHENTIC_MARKERS.some((re) => re.test(body))) {
			return { ok: true, classification: "ok", reason: `HTTP ${status}` };
		}
		return { ok: false, classification: "http_error", reason: `geçersiz yanıt (HTTP ${status})` };
	}
	return { ok: false, classification: "http_error", reason: `geçersiz yanıt (HTTP ${status})` };
}

export function isAuthenticSciDbProbeResponse(
	status: number,
	body: string,
	location?: string | null,
	headers?: Headers | null,
): boolean {
	return classifySciDbProbeResponse(status, body, location, headers).ok;
}

function readDiskMirrorCache(
	poolKey: string,
	now: number,
): { mirror: string; checkedAt: number; verifiedVia?: "http" | "browser" } | null {
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorCacheRecord>;
		if (
			typeof parsed.mirror === "string" &&
			typeof parsed.checkedAt === "number" &&
			Number.isFinite(parsed.checkedAt) &&
			parsed.checkedAt <= now &&
			parsed.poolKey === poolKey &&
			now - parsed.checkedAt < SCIDB_MIRROR_CACHE_TTL_MS
		) {
			const verifiedVia = parsed.verifiedVia === "browser" || parsed.verifiedVia === "http" ? parsed.verifiedVia : undefined;
			return { mirror: parsed.mirror, checkedAt: parsed.checkedAt, ...(verifiedVia ? { verifiedVia } : {}) };
		}
	} catch {}
	return null;
}

function writeDiskMirrorCache(record: DiskMirrorCacheRecord): void {
	if (process.env.NODE_TEST_CONTEXT && !process.env.KATIP_HOME) return;
	try {
		const path = mirrorCachePath();
		mkdirSync(dirname(path), { recursive: true });
		writeFileAtomicSync(path, `${JSON.stringify(record, null, 2)}\n`);
	} catch {}
}

function isValidInfraBlockWindow(until: number, checkedAt: unknown, now: number): boolean {
	if (!Number.isFinite(until) || now >= until) return false;
	if (until - now > SCIDB_MIRROR_INFRA_BLOCK_TTL_MS) return false;
	if (checkedAt !== undefined && (typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt > now + SCIDB_INFRA_BLOCK_CLOCK_SKEW_MS)) return false;
	return true;
}

export function savePersistedSciDbInfraBlock(reason: string, until: number, pool?: readonly string[], now = Date.now()): boolean {
	if (!Number.isFinite(until) || until <= 0) return false;
	const poolKey = (pool ?? getSciDbMirrorPool()).join("|");
	const cleanReason = reason.trim() || "SciDB altyapı/ağ engeli";
	const active = getPersistedSciDbInfraBlock(now, pool);
	if (active && active.reason === cleanReason && until <= active.until + 5_000) return false;
	infraBlockCache = { poolKey, checkedAt: now, until, reason: cleanReason };
	memoryCache = null;
	writeDiskMirrorCache({ poolKey, checkedAt: now, infraBlockedUntil: until, infraBlockedReason: cleanReason });
	return true;
}

export function getPersistedSciDbInfraBlock(now = Date.now(), pool?: readonly string[]): { until: number; reason: string } | null {
	const poolKey = (pool ?? getSciDbMirrorPool()).join("|");
	if (infraBlockCache && infraBlockCache.poolKey === poolKey) {
		if (isValidInfraBlockWindow(infraBlockCache.until, infraBlockCache.checkedAt, now)) {
			return { until: infraBlockCache.until, reason: infraBlockCache.reason };
		}
		infraBlockCache = null;
	}
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as DiskMirrorCacheRecord;
		if (typeof parsed.infraBlockedUntil === "number" && (!parsed.poolKey || parsed.poolKey === poolKey)) {
			if (isValidInfraBlockWindow(parsed.infraBlockedUntil, parsed.checkedAt, now)) {
				const reason = typeof parsed.infraBlockedReason === "string" && parsed.infraBlockedReason.trim() ? parsed.infraBlockedReason.trim() : "SciDB altyapı/ağ engeli";
				infraBlockCache = { poolKey, checkedAt: typeof parsed.checkedAt === "number" ? parsed.checkedAt : now, until: parsed.infraBlockedUntil, reason };
				return { until: parsed.infraBlockedUntil, reason };
			}
			clearPersistedSciDbInfraBlock();
		}
	} catch {}
	return null;
}

export function clearPersistedSciDbInfraBlock(): void {
	infraBlockCache = null;
	if (process.env.NODE_TEST_CONTEXT && !process.env.KATIP_HOME) return;
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return;
		const parsed = JSON.parse(readFileSync(path, "utf8")) as DiskMirrorCacheRecord;
		if (parsed.infraBlockedUntil === undefined && parsed.infraBlockedReason === undefined) return;
		if (typeof parsed.mirror === "string" && parsed.mirror) {
			delete parsed.infraBlockedUntil;
			delete parsed.infraBlockedReason;
			writeFileAtomicSync(path, `${JSON.stringify(parsed, null, 2)}\n`);
		} else {
			unlinkSync(path);
		}
	} catch {}
}

export function saveCachedSciDbMirror(
	mirror: string,
	options: { verifiedVia?: "http" | "browser"; pool?: readonly string[]; persist?: boolean } = {},
): void {
	const normalized = normalizeMirrorUrl(mirror);
	if (!normalized) return;
	const pool = [...(options.pool ?? getSciDbMirrorPool())];
	if (!pool.includes(normalized)) return;
	const record: MirrorCacheRecord = {
		mirror: normalized,
		checkedAt: Date.now(),
		poolKey: pool.join("|"),
		...(options.verifiedVia ? { verifiedVia: options.verifiedVia } : {}),
	};
	memoryCache = record;
	negativeProbeCache = null;
	infraBlockCache = null;
	if (options.persist !== false) {
		writeDiskMirrorCache(record);
	}
}

export function getCachedSciDbMirrorInfo(
	now = Date.now(),
): { mirror: string; verifiedVia?: "http" | "browser"; checkedAt: number } | null {
	const pool = getSciDbMirrorPool();
	const poolKey = pool.join("|");
	if (
		memoryCache &&
		memoryCache.poolKey === poolKey &&
		memoryCache.checkedAt <= now &&
		now - memoryCache.checkedAt < SCIDB_MIRROR_CACHE_TTL_MS &&
		pool.includes(memoryCache.mirror)
	) {
		return {
			mirror: memoryCache.mirror,
			checkedAt: memoryCache.checkedAt,
			...(memoryCache.verifiedVia ? { verifiedVia: memoryCache.verifiedVia } : {}),
		};
	}
	const fromDisk = readDiskMirrorCache(poolKey, now);
	if (fromDisk && pool.includes(fromDisk.mirror)) {
		memoryCache = {
			mirror: fromDisk.mirror,
			checkedAt: fromDisk.checkedAt,
			poolKey,
			...(fromDisk.verifiedVia ? { verifiedVia: fromDisk.verifiedVia } : {}),
		};
		return fromDisk;
	}
	return null;
}

export function isSciDbNegativeProbeCached(pool?: readonly string[], now = Date.now()): boolean {
	if (!negativeProbeCache) return false;
	const poolKey = (pool ?? getSciDbMirrorPool()).join("|");
	if (negativeProbeCache.poolKey !== poolKey) return false;
	if (negativeProbeCache.checkedAt > now || now - negativeProbeCache.checkedAt >= SCIDB_NEGATIVE_PROBE_TTL_MS) {
		negativeProbeCache = null;
		return false;
	}
	return true;
}

export function getSciDbNegativeProbeDetails(pool?: readonly string[], now = Date.now()): { allInfraFailed: boolean; reason: string; mirrors: string[]; classifications: MirrorProbeClassification[] } | null {
	if (!isSciDbNegativeProbeCached(pool, now) || !negativeProbeCache) return null;
	return { allInfraFailed: negativeProbeCache.allInfraFailed, reason: negativeProbeCache.reason, mirrors: [...negativeProbeCache.mirrors], classifications: [...negativeProbeCache.classifications] };
}

export function invalidateSciDbMirrorCache(mirror?: string): void {
	if (!mirror || memoryCache?.mirror === mirror) memoryCache = null;
	if (!mirror) {
		negativeProbeCache = null;
		infraBlockCache = null;
	}
	try {
		const path = mirrorCachePath();
		if (!existsSync(path)) return;
		if (!mirror) {
			unlinkSync(path);
			return;
		}
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MirrorCacheRecord>;
		if (parsed.mirror === mirror) unlinkSync(path);
	} catch {}
}

export function resetSciDbMirrorProbeForTests(): void {
	memoryCache = null;
	negativeProbeCache = null;
	infraBlockCache = null;
	inflightProbes.clear();
	if (process.env.KATIP_HOME) {
		invalidateSciDbMirrorCache();
	}
}

function probeErrorCodes(error: unknown): string[] {
	const codes: string[] = [];
	const seen = new Set<unknown>();
	const walk = (value: unknown, depth: number): void => {
		if (!value || typeof value !== "object" || seen.has(value) || depth > 5) return;
		seen.add(value);
		if ("code" in value && typeof value.code === "string" && value.code) codes.push(value.code);
		if (value instanceof AggregateError) for (const nested of value.errors) walk(nested, depth + 1);
		if ("cause" in value) walk(value.cause, depth + 1);
	};
	walk(error, 0);
	return codes;
}

function classifyProbeError(
	error: unknown,
	timedOut: boolean,
	timeoutMs: number,
): { classification: MirrorProbeClassification; retryable: boolean; reason: string } {
	if (timedOut) {
		return {
			classification: "timeout",
			retryable: true,
			reason: `zaman aşımı (${Math.max(1, Math.round(timeoutMs / 1000))} sn)`,
		};
	}
	const codes = probeErrorCodes(error);
	for (const code of codes) {
		if (code === "ENOTFOUND") return { classification: "dns_blocked", retryable: false, reason: `DNS engeli (${code})` };
		if (code === "EAI_AGAIN") return { classification: "dns_blocked", retryable: true, reason: `DNS geçici hatası (${code})` };
		if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
			return { classification: "timeout", retryable: true, reason: `bağlantı zaman aşımı (${code})` };
		}
		if (code === "ECONNRESET" || code === "ECONNABORTED" || code === "EPIPE" || code === "UND_ERR_SOCKET") {
			return { classification: "network_reset", retryable: true, reason: `bağlantı sıfırlandı (${code})` };
		}
		if (code === "ECONNREFUSED") {
			return { classification: "network_reset", retryable: false, reason: `bağlantı reddedildi (${code})` };
		}
	}
	const msg = error instanceof Error ? error.message : String(error);
	if (/ENOTFOUND|ERR_NAME_NOT_RESOLVED/i.test(msg)) {
		return { classification: "dns_blocked", retryable: false, reason: msg.slice(0, 100) };
	}
	if (/ETIMEDOUT|timeout|timed out/i.test(msg)) {
		return { classification: "timeout", retryable: true, reason: msg.slice(0, 100) };
	}
	const retryable = error instanceof TypeError && /fetch failed/i.test(msg);
	return { classification: "network_reset", retryable, reason: msg.slice(0, 100) };
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function probeSciDbMirrors(options: {
	mirrors?: readonly string[];
	timeoutMs?: number;
	signal?: AbortSignal;
	userAgent?: string;
	fetchFn?: typeof fetch;
	persist?: boolean;
	persistInfraBlock?: boolean;
	scanAll?: boolean;
	maxAttempts?: number;
	retryDelayMs?: number;
} = {}): Promise<{ winner: string | null; results: MirrorProbeResult[] }> {
	const mirrors = [...(options.mirrors ?? getSciDbMirrorPool())];
	if (mirrors.length === 0) return { winner: null, results: [] };
	const timeoutMs = options.timeoutMs ?? SCIDB_MIRROR_PROBE_TIMEOUT_MS;
	const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? SCIDB_MIRROR_PROBE_ATTEMPTS));
	const retryDelayMs = Math.max(0, options.retryDelayMs ?? SCIDB_MIRROR_PROBE_RETRY_DELAY_MS);
	const scanAll = options.scanAll === true;
	const fetchImpl = options.fetchFn ?? globalThis.fetch;
	const ua =
		options.userAgent ??
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

	const controllers = mirrors.map(() => new AbortController());
	const onParentAbort = () => {
		for (const c of controllers) c.abort();
	};
	if (options.signal?.aborted) {
		return { winner: null, results: mirrors.map((mirror) => ({ mirror, ok: false, classification: "timeout", latencyMs: 0, attempts: 0, reason: "iptal edildi" })) };
	}
	options.signal?.addEventListener("abort", onParentAbort, { once: true });

	const results: MirrorProbeResult[] = [];
	const orderedResults: Array<MirrorProbeResult | undefined> = Array.from({ length: mirrors.length });
	let winner: string | null = null;
	let winnerClassification: MirrorProbeClassification | null = null;

	const probeOne = async (mirror: string, idx: number): Promise<MirrorProbeResult> => {
		const startedAt = Date.now();
		const deadline = startedAt + timeoutMs;
		const mirrorCtrl = controllers[idx]!;
		let lastResult: MirrorProbeResult | undefined;

		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			if (mirrorCtrl.signal.aborted || options.signal?.aborted) {
				return (
					lastResult ?? {
						mirror,
						ok: false,
						classification: "timeout",
						latencyMs: Date.now() - startedAt,
						attempts: attempt - 1,
						reason: "iptal edildi",
					}
				);
			}
			const remainingMs = deadline - Date.now();
			if (attempt > 1 && remainingMs <= 50) break;
			const attemptTimeoutMs =
				attempt < maxAttempts
					? Math.max(150, Math.min(remainingMs, Math.ceil(timeoutMs / 2)))
					: Math.max(100, remainingMs);
			const attemptCtrl = new AbortController();
			const onMirrorAbort = () => attemptCtrl.abort();
			mirrorCtrl.signal.addEventListener("abort", onMirrorAbort, { once: true });
			let attemptTimedOut = false;
			const timer = setTimeout(() => {
				attemptTimedOut = true;
				attemptCtrl.abort();
			}, attemptTimeoutMs);
			timer.unref?.();
			try {
				const res = await fetchImpl(`${mirror}/scidb`, {
					method: "GET",
					redirect: "manual",
					signal: attemptCtrl.signal,
					headers: {
						accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
						"accept-language": "tr-TR,tr;q=0.9,en-US;q=0.8",
						"user-agent": ua,
					},
				});
				const body = (await readBoundedUtf8Text(res, 16_384, { truncate: true }).catch(() => "")) ?? "";
				const location = res.headers?.get?.("location") ?? null;
				const classified = classifySciDbProbeResponse(res.status, body, location, res.headers);
				lastResult = {
					mirror,
					ok: classified.ok,
					classification: classified.classification,
					status: res.status,
					latencyMs: Date.now() - startedAt,
					attempts: attempt,
					reason: classified.reason,
				};
				if (classified.ok) return lastResult;
				const transientHttp =
					classified.classification === "http_error" &&
					((res.status >= 500 && res.status <= 504) || (res.status >= 200 && res.status < 300 && !body.trim()));
				if (!transientHttp || attempt >= maxAttempts) return lastResult;
			} catch (error) {
				if (options.signal?.aborted) {
					return { mirror, ok: false, classification: "timeout", latencyMs: Date.now() - startedAt, attempts: attempt, reason: "iptal edildi" };
				}
				if (mirrorCtrl.signal.aborted && !attemptTimedOut) {
					return lastResult ?? { mirror, ok: false, classification: "timeout", latencyMs: Date.now() - startedAt, attempts: attempt, reason: "iptal edildi" };
				}
				const errInfo = classifyProbeError(error, attemptTimedOut, timeoutMs);
				lastResult = { mirror, ok: false, classification: errInfo.classification, latencyMs: Date.now() - startedAt, attempts: attempt, reason: errInfo.reason };
				if (!errInfo.retryable || attempt >= maxAttempts) return lastResult;
			} finally {
				clearTimeout(timer);
				mirrorCtrl.signal.removeEventListener("abort", onMirrorAbort);
			}
			const waitMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now() - 80));
			if (waitMs > 0) await sleepAbortable(waitMs, mirrorCtrl.signal);
		}

		return (
			lastResult ?? {
				mirror,
				ok: false,
				classification: "timeout",
				latencyMs: Date.now() - startedAt,
				attempts: maxAttempts,
				reason: `zaman aşımı (${Math.max(1, Math.round(timeoutMs / 1000))} sn)`,
			}
		);
	};

	let done = false;
	try {
		await new Promise<void>((resolveDone) => {
			let remaining = mirrors.length;
			for (let i = 0; i < mirrors.length; i += 1) {
				const mirror = mirrors[i]!;
				void probeOne(mirror, i).then((result) => {
					if (!done) {
						results.push(result);
						orderedResults[i] = result;
					}
					remaining -= 1;
					if (result.ok) {
						if (!winner || (scanAll && winnerClassification === "challenge" && result.classification === "ok")) {
							winner = result.mirror;
							winnerClassification = result.classification;
						}
						if (!scanAll && !done) {
							done = true;
							for (let j = 0; j < controllers.length; j += 1) {
								if (j !== i) controllers[j]!.abort();
							}
							resolveDone();
							return;
						}
					}
					if (remaining === 0 && !done) {
						done = true;
						resolveDone();
					}
				});
			}
		});
	} finally {
		done = true;
		options.signal?.removeEventListener("abort", onParentAbort);
	}

	const finalResults = scanAll
		? orderedResults.filter((item): item is MirrorProbeResult => item !== undefined)
		: [...results];

	if (!options.signal?.aborted && options.persist !== false) {
		const poolKey = mirrors.join("|");
		if (winner) {
			const record: MirrorCacheRecord = {
				mirror: winner,
				checkedAt: Date.now(),
				poolKey,
				verifiedVia: "http",
			};
			memoryCache = record;
			negativeProbeCache = null;
			infraBlockCache = null;
			writeDiskMirrorCache(record);
		} else {
			const nowTs = Date.now();
			const allInfraFailed =
				finalResults.length === mirrors.length &&
				finalResults.length > 0 &&
				finalResults.every((r) => INFRA_FAILURE_CLASSIFICATIONS.has(r.classification));
			const reason = finalResults
				.map((r) => `${new URL(r.mirror).host} (${r.classification}: ${r.reason})`)
				.join("; ");
			negativeProbeCache = {
				poolKey,
				checkedAt: nowTs,
				allResetBlocked:
					finalResults.length > 0 &&
					finalResults.every((r) => r.classification === "network_reset" || r.classification === "timeout"),
				allInfraFailed,
				reason,
				mirrors: [...mirrors],
				classifications: finalResults.map((r) => r.classification),
			};
			if (allInfraFailed && options.persistInfraBlock !== false) {
				savePersistedSciDbInfraBlock(reason, nowTs + SCIDB_MIRROR_INFRA_BLOCK_TTL_MS, mirrors, nowTs);
			}
		}
	}

	return { winner, results: finalResults };
}

export async function resolvePreferredSciDbMirror(options: {
	signal?: AbortSignal;
	userAgent?: string;
	forceProbe?: boolean;
	persistInfraBlock?: boolean;
} = {}): Promise<string | null> {
	if (readDatabaseEnv(SCIDB_BASE_ENV)) return null;
	if (!options.forceProbe && !scidbMirrorProbeEnabled()) return null;
	if (options.signal?.aborted) return null;

	const pool = getSciDbMirrorPool();
	const poolKey = pool.join("|");
	const now = Date.now();

	if (!options.forceProbe) {
		const cached = getCachedSciDbMirrorInfo(now);
		if (cached && pool.includes(cached.mirror)) {
			return cached.mirror;
		}
		if (isSciDbNegativeProbeCached(pool, now) || getPersistedSciDbInfraBlock(now, pool)) {
			return null;
		}
	}

	const inflightKey = options.persistInfraBlock === false ? `${poolKey}|nopersist` : poolKey;
	let shared = options.forceProbe ? undefined : inflightProbes.get(inflightKey);
	if (!shared) {
		shared = probeSciDbMirrors({
			mirrors: pool,
			userAgent: options.userAgent,
			persistInfraBlock: options.persistInfraBlock,
		})
			.then((res) => res.winner)
			.finally(() => {
				if (inflightProbes.get(inflightKey) === shared) inflightProbes.delete(inflightKey);
			});
		inflightProbes.set(inflightKey, shared);
	}
	if (!options.signal) return await shared;
	return await new Promise<string | null>((resolvePromise) => {
		if (options.signal!.aborted) {
			resolvePromise(null);
			return;
		}
		const onAbort = () => resolvePromise(null);
		options.signal!.addEventListener("abort", onAbort, { once: true });
		void shared!.then(
			(value) => {
				options.signal!.removeEventListener("abort", onAbort);
				resolvePromise(value);
			},
			() => {
				options.signal!.removeEventListener("abort", onAbort);
				resolvePromise(null);
			},
		);
	});
}
