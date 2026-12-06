import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import {
	readBoundedUtf8Text,
	safeDecodeURIComponent,
	safeFromCodePoint,
	validateFallbackUrl,
	validateUrlHostnameSync,
} from "./fetch-content-helpers.js";
import { createRequestPacer } from "./request-pacer.js";
import {
	fetchScidbViaBrowser,
	isScidbBrowserNetworkError,
	scidbBrowserEnabled,
	type ScidbBrowserPage,
} from "./scidb-browser.js";
import {
	clearPersistedSciDbInfraBlock, extractConciseSciDbReason, formatSciDbBlockCategoryLabel, formatSciDbBlockReason,
	getCachedSciDbMirrorInfo, getPersistedSciDbInfraBlock, getSciDbMirrorPool, getSciDbNegativeProbeDetails,
	inferSciDbBlockCategory, invalidateSciDbMirrorCache, isIspBlockPage, isSciDbChallengeResponse,
	isSciDbNegativeProbeCached, probeSciDbMirrors, resetSciDbMirrorProbeForTests, resolvePreferredSciDbMirror,
	saveCachedSciDbMirror, savePersistedSciDbInfraBlock, sleepAbortable, truncateCleanText,
	SCIDB_BASE_ENV, SCIDB_MIRRORS_ENV, SCIDB_OFFICIAL_MIRRORS, SCIDB_PROBE_ENV,
	type MirrorProbeClassification, type SciDbBlockCategory,
} from "./scidb-mirrors.js";

// SciDB (annas-archive.gl/scidb) is Sci-Hub's continuation: a DOI resolves to a
// record page with the paper's PDF viewer. It has no JSON API, and every page is
// behind a DDoS-Guard browser check, so a session cookie is required.
export type SciDbSearchParams = { limit?: number; query: string; signal?: AbortSignal; allowInteractiveBrowser?: boolean };

export const SCIDB_DEFAULT_BASE = "https://annas-archive.gl";
export {
	SCIDB_BASE_ENV, SCIDB_MIRRORS_ENV, SCIDB_OFFICIAL_MIRRORS, probeSciDbMirrors,
	extractConciseSciDbReason, formatSciDbBlockCategoryLabel, formatSciDbBlockReason,
	inferSciDbBlockCategory, truncateCleanText, type SciDbBlockCategory,
};
export const SCIDB_COOKIE_ENV = "ANNAS_ARCHIVE_COOKIE";
export const SCIDB_UA_ENV = "ANNAS_ARCHIVE_USER_AGENT";
export const SCIDB_MIN_GAP_MS = 1500;
export const SCIDB_INFRA_BLOCK_TTL_MS = 10 * 60 * 1000;
export const SCIDB_HTTP_BYPASS_TTL_MS = 5 * 60 * 1000;

export const SCIDB_REQUEST_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = SCIDB_REQUEST_TIMEOUT_MS;
const HTTP_TRANSIENT_MAX_ATTEMPTS = 2;
const HTTP_RETRY_DELAY_MS = 150;
const SCIDB_OFFICIAL_MIRROR_HOSTS = new Set(SCIDB_OFFICIAL_MIRRORS.map((m) => new URL(m).hostname.toLowerCase()));
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const ABSTRACT_CHARS = 600;

// Pacing is scoped per mirror host: repeated calls to a working mirror stay
// polite (`SCIDB_MIN_GAP_MS`), while failing over across dead mirrors or moving
// straight to browser fallback never wastes 1500 ms after a failed mirror.
const scidbHostPacers = new Map<string, ReturnType<typeof createRequestPacer>>();

function scidbPacerForHost(host: string): ReturnType<typeof createRequestPacer> {
	let pacer = scidbHostPacers.get(host);
	if (!pacer) {
		pacer = createRequestPacer();
		scidbHostPacers.set(host, pacer);
	}
	return pacer;
}

function categoryFromProbeClassifications(items: readonly MirrorProbeClassification[], fallback: string): SciDbBlockCategory {
	const unique = [...new Set(items)];
	if (unique.length === 1) {
		const only = unique[0]!;
		if (only === "challenge") return "bot_challenge";
		if (only !== "ok") return only;
	}
	return inferSciDbBlockCategory(fallback);
}

// Process-level SciDB infra-block cooldown keyed by mirror pool / pinned mirror.
let scidbInfraBlockedUntil = 0;
let scidbInfraBlockedReason: string | undefined;
let scidbInfraBlockedScopeKey: string | undefined;

function currentMirrorScopeKey(): string {
	const pinned = readDatabaseEnv(SCIDB_BASE_ENV)?.trim().replace(/\/+$/, "");
	return pinned ? `pin:${pinned.toLowerCase()}` : `pool:${getSciDbMirrorPool().join("|")}`;
}

export function isScidbInfraBlocked(now = Date.now()): boolean {
	const scopeKey = currentMirrorScopeKey();
	if (scidbInfraBlockedUntil > 0) {
		if (scidbInfraBlockedScopeKey !== scopeKey) {
			scidbInfraBlockedUntil = 0; scidbInfraBlockedReason = undefined; scidbInfraBlockedScopeKey = undefined;
		} else if (now >= scidbInfraBlockedUntil || scidbInfraBlockedUntil - now > SCIDB_INFRA_BLOCK_TTL_MS) {
			scidbInfraBlockedUntil = 0; scidbInfraBlockedReason = undefined; scidbInfraBlockedScopeKey = undefined;
			if (!readDatabaseEnv(SCIDB_BASE_ENV)) clearPersistedSciDbInfraBlock();
			return false;
		} else {
			return true;
		}
	}
	if (!readDatabaseEnv(SCIDB_BASE_ENV)) {
		const persisted = getPersistedSciDbInfraBlock(now);
		if (persisted) {
			scidbInfraBlockedUntil = persisted.until;
			scidbInfraBlockedReason = extractConciseSciDbReason(persisted.reason) || persisted.reason;
			scidbInfraBlockedScopeKey = scopeKey;
			return true;
		}
	}
	return false;
}

export function getScidbInfraBlockInfo(now = Date.now()): { until: number; reason: string; category: SciDbBlockCategory; label: string; shortReason: string } | null {
	if (!isScidbInfraBlocked(now)) return null;
	const reason = scidbInfraBlockedReason ?? "SciDB altyapı/ağ engeli";
	return { until: scidbInfraBlockedUntil, reason, ...formatSciDbBlockReason(reason) };
}

export function markScidbInfraBlocked(reason: string, now = Date.now()): void {
	const scopeKey = currentMirrorScopeKey();
	const concise = extractConciseSciDbReason(reason) || "SciDB altyapı/ağ engeli";
	const nextUntil = now + SCIDB_INFRA_BLOCK_TTL_MS;
	if (scidbInfraBlockedScopeKey === scopeKey && now < scidbInfraBlockedUntil && scidbInfraBlockedReason === concise && nextUntil <= scidbInfraBlockedUntil + 5_000) {
		return;
	}
	scidbInfraBlockedUntil = nextUntil;
	scidbInfraBlockedReason = concise;
	scidbInfraBlockedScopeKey = scopeKey;
	if (!readDatabaseEnv(SCIDB_BASE_ENV)) {
		savePersistedSciDbInfraBlock(concise, nextUntil, undefined, now);
	}
}

export function resetScidbInfraBlockForTests(): void {
	scidbInfraBlockedUntil = 0;
	scidbInfraBlockedReason = undefined;
	scidbInfraBlockedScopeKey = undefined;
	clearPersistedSciDbInfraBlock();
}

let testBrowserEnabled: (() => boolean) | undefined;
let testBrowserFetch: ((url: string, options?: { signal?: AbortSignal }) => Promise<ScidbBrowserPage>) | undefined;
let testDnsValidator: ((rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>) | undefined;
let testRequestTimeoutMs: number | undefined;
let testRetryDelayMs: number | undefined;

export function setSciDbBrowserHooksForTests(hooks?: {
	enabled?: () => boolean;
	fetchViaBrowser?: (url: string, options?: { signal?: AbortSignal }) => Promise<ScidbBrowserPage>;
}): void {
	testBrowserEnabled = hooks?.enabled;
	testBrowserFetch = hooks?.fetchViaBrowser;
}

export function setSciDbTransportHooksForTests(hooks?: {
	dnsValidator?: (rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
	requestTimeoutMs?: number;
	retryDelayMs?: number;
}): void {
	testDnsValidator = hooks?.dnsValidator;
	testRequestTimeoutMs = hooks?.requestTimeoutMs;
	testRetryDelayMs = hooks?.retryDelayMs;
}

function browserFallbackEnabled(): boolean {
	return testBrowserEnabled ? testBrowserEnabled() : scidbBrowserEnabled();
}

function fetchViaBrowser(url: string, signal?: AbortSignal): Promise<ScidbBrowserPage> {
	return testBrowserFetch
		? testBrowserFetch(url, signal ? { signal } : undefined)
		: fetchScidbViaBrowser(url, signal ? { signal } : undefined);
}

export interface SciDbBlockedErrorOptions {
	allMirrorsExhausted?: boolean;
	infraBlocked?: boolean;
	browserAttempted?: boolean;
	attemptedMirrors?: string[];
	blockCategory?: SciDbBlockCategory;
	shortReason?: string;
}

export class SciDbBlockedError extends Error {
	readonly allMirrorsExhausted: boolean;
	readonly infraBlocked: boolean;
	readonly browserAttempted: boolean;
	readonly attemptedMirrors: string[];
	readonly blockCategory: SciDbBlockCategory;
	readonly shortReason: string;
	constructor(message: string, options?: SciDbBlockedErrorOptions) {
		super(message);
		this.name = "SciDbBlockedError";
		this.allMirrorsExhausted = options?.allMirrorsExhausted === true;
		this.infraBlocked = options?.infraBlocked === true;
		this.browserAttempted = options?.browserAttempted === true;
		this.attemptedMirrors = options?.attemptedMirrors ? [...options.attemptedMirrors] : [];
		const concise = extractConciseSciDbReason(options?.shortReason ?? message);
		this.blockCategory = options?.blockCategory ?? inferSciDbBlockCategory(concise || message);
		this.shortReason = truncateCleanText(concise || formatSciDbBlockCategoryLabel(this.blockCategory, message), 180);
	}
}

class SciDbMirrorNetworkError extends Error {
	readonly code: string;
	readonly label: string;
	readonly retryable: boolean;
	constructor(code: string, label: string, message?: string, retryable = false) {
		super(message ?? `${code}: ${label}`);
		this.code = code;
		this.label = label;
		this.retryable = retryable;
	}
}

export function isSciDbScienceDatabaseSource(source: string): boolean {
	return source === "scidb";
}

function scidbBase(): string {
	const raw = readDatabaseEnv(SCIDB_BASE_ENV) || SCIDB_DEFAULT_BASE;
	const base = raw.replace(/\/+$/, "");
	const check = validateUrlHostnameSync(base, { requireHttps: true });
	if (!check.ok) {
		throw new Error(`${SCIDB_BASE_ENV} geçerli ve herkese açık bir https adresi olmalı (örneğin ${SCIDB_DEFAULT_BASE}).`);
	}
	return check.url.toString().replace(/\/+$/, "");
}

// The mirror that last answered is tried first, so a working host is not paid for
// with a dead one on every request. Working mirrors are also persisted via
// scidb-mirrors so subsequent DOIs reuse a verified mirror without re-probing.
let preferredMirror: string | undefined;
let preferredMirrorVerifiedVia: "http" | "browser" | undefined;
let preferredSetting: string | undefined;
let httpTransportBlockedUntil = 0;

// Exported for tests: the preference must not leak from one case to the next.
export function resetSciDbTransportForTests(): void {
	preferredMirror = undefined;
	preferredMirrorVerifiedVia = undefined;
	preferredSetting = undefined;
	httpTransportBlockedUntil = 0;
	scidbHostPacers.clear();
	resetScidbInfraBlockForTests();
	resetSciDbMirrorProbeForTests();
	setSciDbBrowserHooksForTests(undefined);
	setSciDbTransportHooksForTests(undefined);
}

// A changed ANNAS_ARCHIVE_MIRROR invalidates the remembered host: the setting is
// the user's decision, the preference is only a shortcut.
function mirrorSetting(): string {
	const setting = readDatabaseEnv(SCIDB_BASE_ENV) ?? "";
	if (preferredSetting !== setting) {
		const hadSetting = preferredSetting !== undefined;
		preferredSetting = setting;
		preferredMirror = undefined;
		preferredMirrorVerifiedVia = undefined;
		httpTransportBlockedUntil = 0;
		scidbInfraBlockedUntil = 0;
		scidbInfraBlockedReason = undefined;
		scidbInfraBlockedScopeKey = undefined;
		if (hadSetting) invalidateSciDbMirrorCache();
	}
	return setting;
}

function mirrorCandidates(): string[] {
	// A pinned mirror is the only host this process may talk to.
	if (mirrorSetting()) return [scidbBase()];
	const pool = getSciDbMirrorPool();
	if (!preferredMirror || !pool.includes(preferredMirror)) return pool;
	return [preferredMirror, ...pool.filter((mirror) => mirror !== preferredMirror)];
}

function rememberMirror(base: string, verifiedVia: "http" | "browser" = "http", persistCache = true): void {
	if (mirrorSetting()) return;
	if (!getSciDbMirrorPool().includes(base)) return;
	preferredMirror = base;
	preferredMirrorVerifiedVia = verifiedVia;
	if (persistCache) {
		saveCachedSciDbMirror(base, {
			verifiedVia,
			persist: !process.env.NODE_TEST_CONTEXT || Boolean(process.env.KATIP_HOME),
		});
	}
}

// Only a failure that happens before any HTTP response says something about the
// host: a reset, a refused connection, a DNS miss or a TLS rejection. A 403, a
// 429, a 5xx or a parse failure is about the request, not about reachability.
const NETWORK_ERROR_LABELS: Record<string, string> = {
	ENOTFOUND: "DNS çözümlenemedi",
	EAI_AGAIN: "DNS geçici hatası",
	ECONNRESET: "bağlantı sıfırlandı",
	ECONNABORTED: "bağlantı iptal edildi",
	EPIPE: "bağlantı koptu",
	UND_ERR_SOCKET: "yuva kapandı",
	ECONNREFUSED: "bağlantı reddedildi",
	ETIMEDOUT: "bağlantı zaman aşımı",
	UND_ERR_CONNECT_TIMEOUT: "bağlantı zaman aşımı",
};

const TLS_ERROR_PATTERN =
	/^(?:ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|EPROTO)/;

const ABORT_CODES: Record<string, true> = { ABORT_ERR: true, UND_ERR_ABORTED: true };

// undici hides the real reason behind `TypeError: fetch failed` and puts the
// socket error in `cause`; a happy-eyeballs failure arrives as an AggregateError.
function errorChain(error: unknown): unknown[] {
	const chain: unknown[] = [];
	const seen = new Set<unknown>();
	const walk = (value: unknown, depth: number): void => {
		if (!value || typeof value !== "object" || seen.has(value) || depth > 5) return;
		seen.add(value);
		chain.push(value);
		if (value instanceof AggregateError) for (const nested of value.errors) walk(nested, depth + 1);
		if ("cause" in value) walk(value.cause, depth + 1);
	};
	walk(error, 0);
	return chain;
}

function errorCode(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || !("code" in value)) return undefined;
	return typeof value.code === "string" && value.code ? value.code : undefined;
}

const TRANSIENT_HTTP_ERROR_CODES = new Set([
	"ECONNRESET",
	"ECONNABORTED",
	"EPIPE",
	"UND_ERR_SOCKET",
	"EAI_AGAIN",
	"FETCH_FAILED",
]);

function preHttpNetworkFailure(error: unknown): { code: string; label: string; retryable: boolean } | undefined {
	if (error instanceof SciDbMirrorNetworkError) {
		return { code: error.code, label: error.label, retryable: error.retryable };
	}
	const chain = errorChain(error);
	// Caller abort must not be turned into a failover.
	const aborted = chain.some((value) => {
		const name = value && typeof value === "object" && "name" in value && typeof value.name === "string" ? value.name : "";
		const code = errorCode(value) ?? "";
		return name === "AbortError" || ABORT_CODES[code] === true;
	});
	if (aborted) return undefined;
	for (const value of chain) {
		const code = errorCode(value);
		if (!code) continue;
		const label = NETWORK_ERROR_LABELS[code];
		if (label) return { code, label, retryable: TRANSIENT_HTTP_ERROR_CODES.has(code) };
		if (TLS_ERROR_PATTERN.test(code)) return { code, label: "TLS/sertifika hatası", retryable: false };
	}
	const failedFetch = chain.some((value) => value instanceof TypeError && /fetch failed/i.test(value.message));
	return failedFetch ? { code: "FETCH_FAILED", label: "bilinmeyen ağ hatası", retryable: true } : undefined;
}

// DDoS-Guard issues cookies bound to the requesting browser fingerprint, so the
// User-Agent that fetched the cookie must be the one that sends it back.
function clearPreferredMirror(mirror: string): void {
	if (preferredMirror === mirror) {
		preferredMirror = undefined;
		preferredMirrorVerifiedVia = undefined;
	}
	invalidateSciDbMirrorCache(mirror);
}

function scidbUserAgent(): string {
	return readDatabaseEnv(SCIDB_UA_ENV) || USER_AGENT;
}

function scidbCookie(): string | undefined {
	const raw = readDatabaseEnv(SCIDB_COOKIE_ENV);
	if (!raw) return undefined;
	const cleaned = raw
		.replace(/[\r\n]+/g, " ")
		.replace(/[\x00-\x1f\x7f]+/g, "")
		.trim()
		.replace(/^cookie:\s*/i, "")
		.trim()
		.replace(/^"(.*)"$/s, "$1")
		.replace(/^'(.*)'$/s, "$1")
		.trim()
		.replace(/^cookie:\s*/i, "")
		.trim();
	return cleaned || undefined;
}

// The error message alone cannot tell "cookie never reached this process" from
// "cookie reached it and was rejected", which are the two opposite fixes.
function cookieDiagnosis(): string {
	const raw = process.env[SCIDB_COOKIE_ENV] ?? readDatabaseEnv(SCIDB_COOKIE_ENV);
	const cookie = scidbCookie();
	if (raw === undefined) {
		return `Teşhis: bu KATIP sürecinde ANNAS_ARCHIVE_COOKIE tanımlı değil. Proje kökündeki .env veya ~/.katip/.env dosyasına ekledikten sonra KATIP'i yeniden başlatın (çalışma dizini .env açılışta okunur, ~/.katip/.env yedek olarak kullanılır).`;
	}
	if (!cookie) {
		return `Teşhis: ANNAS_ARCHIVE_COOKIE tanımlı ama boş. .env dosyasına tek satır yazın (ANNAS_ARCHIVE_COOKIE="...") ve KATIP'i yeniden başlatın.`;
	}
	const names = [...new Set(cookie.split(";").flatMap((entry) => {
		const index = entry.indexOf("=");
		return index > 0 ? [entry.slice(0, index).trim()] : [];
	}))];
	const userAgent = readDatabaseEnv(SCIDB_UA_ENV) ? "ayarlı" : "ayarlı değil (yerleşik Chrome UA)";
	return `Teşhis: çerez okundu (${cookie.length} karakter; çerezler: ${names.join(", ") || "(ad yok)"}); ANNAS_ARCHIVE_USER_AGENT ${userAgent}. DDoS-Guard bu değeri reddetti: çerez bayat olabilir, kabukta tanımlı eski bir ANNAS_ARCHIVE_COOKIE .env dosyasındakini geçersiz kılıyor olabilir veya çerez başka bir tarayıcıdan alınmıştır. Kontrol: node scripts/scidb-cookie.mjs`;
}

function cookieHint(): string {
	return [
		"SciDB doğrulama (DDoS-Guard/Turnstile) sayfaları otomatik atlanmaz ve `KATIP_SCIDB_BROWSER` varsayılan olarak kapalıdır (isteğe bağlı `KATIP_SCIDB_BROWSER=1`). Kendi oturumunuzdan geçerli bir `ANNAS_ARCHIVE_COOKIE` verebilir veya açık erişim kaynaklarını (Unpaywall/PMC/arXiv) kullanabilirsiniz.",
		"El ile çerez gerekiyorsa adım adım anlatım: REHBER-TR.md → \"SciDB çerezi nasıl alınır?\".",
	].join("\n") + `\n${cookieDiagnosis()}`;
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" };

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!;
		if (lower.startsWith("#x")) return safeFromCodePoint(Number.parseInt(lower.slice(2), 16), match);
		if (lower.startsWith("#")) return safeFromCodePoint(Number.parseInt(lower.slice(1), 10), match);
		return match;
	});
}

function textOf(html: string | undefined): string | undefined {
	if (html === undefined) return undefined;
	const text = decodeEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
	return text || undefined;
}

// Page text carries search-link glyphs ("Deep learning 🔍") and content-type
// emoji ("📄 Journal article") that are interface chrome, not metadata.
function stripLeadingSymbols(text: string): string {
	return text.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s*[🔍]+\s*$/u, "").trim();
}

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function isBotChallenge(status: number, body: string, headers?: Headers | null): boolean {
	return isSciDbChallengeResponse(status, body, headers);
}

// DDoS-Guard answers every request with a fresh __ddg8_ cookie and a redirect to
// the same URL plus check=1. A static Cookie header therefore redirects forever:
// the jar absorbs each Set-Cookie and resends it on the next hop.
const MAX_REDIRECTS = 6;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SCIDB_HTML_BYTES = 8 * 1024 * 1024;

// DDoS-Guard binds the __ddg8_ value it hands out to one session: replaying the
// value rotated during an earlier call is what turns the next call into a 403.
// So every chain starts from the configured cookie and owns its jar; a concurrent
// chain must never clear or inherit another chain's rotated value.
//
// The jar is keyed by host: a cookie handed out by one mirror must never travel
// to another one, and the configured seed only belongs to the seed host.
type CookieJar = Map<string, Map<string, string>>;

function createCookieJar(seed: string | undefined, seedHost: string): CookieJar {
	const jar: CookieJar = new Map();
	if (!seed) return jar;
	const cookies = new Map<string, string>();
	for (const entry of seed.split(";")) {
		const index = entry.indexOf("=");
		if (index <= 0) continue;
		const name = entry.slice(0, index).trim();
		const value = entry.slice(index + 1).trim();
		if (name) cookies.set(name, value);
	}
	if (cookies.size) jar.set(seedHost, cookies);
	return jar;
}

function absorbSetCookies(headers: Headers, jar: CookieJar, host: string): void {
	const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie") ?? ""].filter(Boolean);
	if (!values.length) return;
	let cookies = jar.get(host);
	if (!cookies) {
		cookies = new Map<string, string>();
		jar.set(host, cookies);
	}
	for (const value of values) {
		const pair = value.split(";")[0] ?? "";
		const index = pair.indexOf("=");
		if (index <= 0) continue;
		const name = pair.slice(0, index).trim();
		const cookieValue = pair.slice(index + 1).trim();
		if (name && cookieValue) cookies.set(name, cookieValue);
		else if (name) cookies.delete(name);
	}
}

function cookieHeaderValue(jar: CookieJar, origin: string): string | undefined {
	const cookies = jar.get(origin);
	if (!cookies?.size) return undefined;
	return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function isKnownMirrorHost(hostname: string): boolean {
	if (SCIDB_OFFICIAL_MIRROR_HOSTS.has(hostname)) return true;
	return getSciDbMirrorPool().some((mirror) => {
		try {
			return new URL(mirror).hostname.toLowerCase() === hostname;
		} catch {
			return false;
		}
	});
}

async function assertSafeSciDbUrl(targetUrl: string, options: { isMirrorHop?: boolean } = {}): Promise<URL> {
	const syncCheck = validateUrlHostnameSync(targetUrl, { requireHttps: true });
	if (!syncCheck.ok) {
		throw new SciDbBlockedError(`SciDB güvenli olmayan yönlendirme/adres engellendi (${syncCheck.reason}).`);
	}
	const validator =
		testDnsValidator ?? (!process.env.NODE_TEST_CONTEXT && process.env.PI_OFFLINE !== "1" ? validateFallbackUrl : undefined);
	if (validator) {
		const dnsCheck = await validator(targetUrl);
		if (!dnsCheck.ok) {
			const hostname = syncCheck.hostname;
			if (dnsCheck.reason.startsWith("Failed to resolve ") && (options.isMirrorHop || isKnownMirrorHost(hostname))) {
				const isTransient = /\bEAI_AGAIN\b/i.test(dnsCheck.reason);
				throw new SciDbMirrorNetworkError(
					isTransient ? "EAI_AGAIN" : "ENOTFOUND",
					isTransient ? "DNS geçici hatası" : "DNS çözümlenemedi",
					dnsCheck.reason,
					isTransient,
				);
			}
			if (
				dnsCheck.reason.startsWith("Blocked internal address for ") &&
				!syncCheck.isIp &&
				SCIDB_OFFICIAL_MIRROR_HOSTS.has(hostname)
			) {
				throw new SciDbMirrorNetworkError(
					"DNS_SINKHOLE",
					"DNS yönlendirme/engel (özel IP)",
					dnsCheck.reason,
					false,
				);
			}
			throw new SciDbBlockedError(`SciDB SSRF yönlendirme engeli (${dnsCheck.reason}).`);
		}
	}
	return syncCheck.url;
}

type RequestChainResult = { body: string; status: number; url: string; headers: Headers };

async function requestChain(url: string, jar: CookieJar, signal?: AbortSignal): Promise<RequestChainResult> {
	if (signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
	const controller = new AbortController();
	let timedOut = false;
	const timeoutMs = testRequestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	(timeout as { unref?: () => void }).unref?.();
	try {
		let current = url;
		for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
			const parsed = await assertSafeSciDbUrl(current, { isMirrorHop: hop === 0 });
			const origin = parsed.origin;
			const cookie = cookieHeaderValue(jar, origin);
			const response = await fetch(current, {
				headers: {
					accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
					"accept-language": "tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7",
					...(cookie ? { cookie } : {}),
					referer: `${origin}/`,
					"upgrade-insecure-requests": "1",
					"user-agent": scidbUserAgent(),
				},
				redirect: "manual",
				signal: combineAdapterSignal(controller.signal, signal),
			});
			absorbSetCookies(response.headers, jar, origin);
			const location = response.headers.get("location")?.trim();
			if (REDIRECT_STATUSES.has(response.status) && location) {
				await response.body?.cancel().catch(() => {});
				let nextUrl: string;
				try {
					nextUrl = new URL(location, current).toString();
				} catch {
					throw new SciDbBlockedError("SciDB geçersiz yönlendirme adresi döndürdü.");
				}
				await assertSafeSciDbUrl(nextUrl, { isMirrorHop: false });
				current = nextUrl;
				continue;
			}
			const body = (await readBoundedUtf8Text(response, MAX_SCIDB_HTML_BYTES, { truncate: true })) ?? "";
			return { body, status: response.status, url: current, headers: response.headers };
		}
		throw new SciDbBlockedError(
			`SciDB, DDoS-Guard doğrulamasında yönlendirme döngüsüne girdi (${MAX_REDIRECTS} yönlendirme). ${cookieHint()}`,
		);
	} catch (error) {
		if (timedOut && !signal?.aborted) {
			throw new SciDbMirrorNetworkError("ETIMEDOUT", "istek zaman aşımı", "SciDB isteği zaman aşımına uğradı.", false);
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}

function isTransientHttpStatus(status: number, body: string, headers: Headers): boolean {
	if (isIspBlockPage(status, body) || isBotChallenge(status, body, headers)) return false;
	return (status >= 500 && status <= 504) || (status >= 200 && status < 300 && body.trim().length === 0);
}

function isUsableBrowserPage(page: ScidbBrowserPage): boolean {
	if (!validateUrlHostnameSync(page.url, { requireHttps: true }).ok) return false;
	return page.status < 400 && page.body.trim().length > 0 && !isBotChallenge(page.status, page.body) && !isIspBlockPage(page.status, page.body);
}

const HTTP_BYPASS_ELIGIBLE_CODES = new Set([
	"ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "FETCH_FAILED",
]);

type SciDbPage = { html: string; url: string; viaBrowser: boolean; origin: string; endpoints: string[] };

function pageOrigin(pageUrl: string): string {
	try {
		return new URL(pageUrl).origin;
	} catch {
		return scidbBase();
	}
}

// A redirect can leave the requested URL behind, so the final URL is appended
// unless the last attempt already was it.
function pageEndpoints(attempts: string[], finalUrl: string): string[] {
	return attempts[attempts.length - 1] === finalUrl ? [...attempts] : [...attempts, finalUrl];
}

async function tryBrowserOnMirror(
	mirror: string,
	url: string,
	attempts: string[],
	signal?: AbortSignal,
): Promise<{ ok: true; page: SciDbPage } | { ok: false; code: string; reason: string; networkBlocked: boolean }> {
	try {
		const page = await fetchViaBrowser(url, signal);
		if (signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
		if (isUsableBrowserPage(page)) {
			const origin = pageOrigin(page.url);
			rememberMirror(origin, "browser");
			return { ok: true, page: { html: page.body, url: page.url, viaBrowser: true, origin, endpoints: pageEndpoints(attempts, page.url) } };
		}
		clearPreferredMirror(mirror);
		const safeUrl = validateUrlHostnameSync(page.url, { requireHttps: true });
		if (!safeUrl.ok) {
			return { ok: false, code: "BROWSER_UNSAFE_URL", reason: `tarayıcı güvenli olmayan adres döndürdü (${safeUrl.reason})`, networkBlocked: false };
		}
		const ispBlocked = isIspBlockPage(page.status, page.body);
		return {
			ok: false,
			code: `BROWSER_HTTP_${page.status}`,
			reason: ispBlocked ? `tarayıcı ISS/erişim engeli (HTTP ${page.status})` : `tarayıcı HTTP ${page.status} döndürdü`,
			networkBlocked: ispBlocked,
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		clearPreferredMirror(mirror);
		const msg = error instanceof Error ? error.message : String(error);
		const networkBlocked = isScidbBrowserNetworkError(error);
		return { ok: false, code: networkBlocked ? "BROWSER_NET" : "BROWSER_ERR", reason: msg, networkBlocked };
	}
}

async function fetchSciDbPage(path: string, options: { signal?: AbortSignal; allowInteractiveBrowser?: boolean } = {}): Promise<SciDbPage> {
	return runWithAdapterSignal(options.signal, async () => {
		if (options.signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
		const browserOptedIn = browserFallbackEnabled();
		const browserAllowed = options.allowInteractiveBrowser !== false && browserOptedIn;
		const retryDelayMs = testRetryDelayMs ?? HTTP_RETRY_DELAY_MS;

		if (!mirrorSetting()) {
			const cached = getCachedSciDbMirrorInfo();
			if (cached && !preferredMirror) {
				preferredMirror = cached.mirror;
				preferredMirrorVerifiedVia = cached.verifiedVia;
			}
		}

		// Fast-path: when HTTP transport was recently 0/3 reset-blocked and we have
		// a warm browser-verified mirror, hit Chrome on that mirror directly.
		const pool = getSciDbMirrorPool();
		const fastMirror = mirrorSetting()
			? scidbBase()
			: preferredMirror && pool.includes(preferredMirror)
				? preferredMirror
				: undefined;
		const canFastPathBrowser =
			browserAllowed &&
			Boolean(fastMirror) &&
			(httpTransportBlockedUntil > Date.now() ||
				(preferredMirrorVerifiedVia === "browser" && isSciDbNegativeProbeCached()));
		if (canFastPathBrowser && fastMirror) {
			const fastUrl = `${fastMirror}${path}`;
			const fastRes = await tryBrowserOnMirror(fastMirror, fastUrl, [fastUrl], options.signal);
			if (fastRes.ok) return fastRes.page;
			httpTransportBlockedUntil = 0;
		}

		const probedWinner = await resolvePreferredSciDbMirror({
			signal: options.signal,
			userAgent: scidbUserAgent(),
			persistInfraBlock: !browserOptedIn,
		});
		let probeInfraFailure: { reason: string; mirrors: string[]; classifications: MirrorProbeClassification[] } | undefined;
		if (probedWinner && !preferredMirror) {
			preferredMirror = probedWinner;
			preferredMirrorVerifiedVia = "http";
		} else if (!probedWinner && !mirrorSetting()) {
			const neg = getSciDbNegativeProbeDetails(pool);
			if (neg?.allInfraFailed) {
				if (!browserAllowed) {
					const blockCategory = categoryFromProbeClassifications(neg.classifications, neg.reason);
					if (!browserOptedIn) markScidbInfraBlocked(neg.reason);
					throw new SciDbBlockedError(
						`SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı (ön yoklama başarısız): ${neg.reason}. Ağ hatası bir kaydın yokluğu değildir ve "kayıt yok" diye raporlanmaz. Erişilebilen resmî bir ayna varsa ${SCIDB_BASE_ENV} ile sabitleyin (resmî aynalar: ${SCIDB_OFFICIAL_MIRRORS.join(", ")}).`,
						{ allMirrorsExhausted: true, infraBlocked: !browserOptedIn, browserAttempted: false, attemptedMirrors: [...neg.mirrors], blockCategory, shortReason: neg.reason },
					);
				}
				probeInfraFailure = neg;
			}
		}

		const seed = scidbCookie();
		const seedOrigin = new URL(scidbBase()).origin;
		const attempts: string[] = [];
		const failures: Array<{ host: string; code: string; label: string }> = [];
		const browserTriedMirrors = new Set<string>();
		const browserNetworkBlockedMirrors = new Set<string>();
		const browserErrors: string[] = [];
		let lastHttp5xx: { status: number; url: string } | undefined;
		const candidates = mirrorCandidates();
		if (probeInfraFailure) {
			for (const mirror of candidates) attempts.push(`${mirror}${path}`);
		}

		for (const mirror of probeInfraFailure ? [] : candidates) {
			if (options.signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
			const url = `${mirror}${path}`;
			const mirrorHost = new URL(mirror).host;
			const hostPacer = scidbPacerForHost(mirrorHost);
			attempts.push(url);

			let result: RequestChainResult | undefined;
			let mirrorNetworkFailure: { code: string; label: string; retryable: boolean } | undefined;

			for (let httpAttempt = 1; httpAttempt <= HTTP_TRANSIENT_MAX_ATTEMPTS; httpAttempt += 1) {
				if (options.signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
				try {
					const runRequest = () => requestChain(url, createCookieJar(seed, seedOrigin), options.signal);
					const candidateRes = httpAttempt === 1 ? await hostPacer(SCIDB_MIN_GAP_MS, runRequest) : await runRequest();
					result = candidateRes;
					mirrorNetworkFailure = undefined;
					if (isTransientHttpStatus(candidateRes.status, candidateRes.body, candidateRes.headers) && httpAttempt < HTTP_TRANSIENT_MAX_ATTEMPTS) {
						await sleepAbortable(retryDelayMs, options.signal);
						continue;
					}
					break;
				} catch (error) {
					if (options.signal?.aborted) throw error;
					const failure = preHttpNetworkFailure(error);
					if (!failure) throw error;
					mirrorNetworkFailure = failure;
					if (failure.retryable && httpAttempt < HTTP_TRANSIENT_MAX_ATTEMPTS) {
						await sleepAbortable(retryDelayMs, options.signal);
						continue;
					}
					break;
				}
			}

			if (mirrorNetworkFailure || !result) {
				clearPreferredMirror(mirror);
				failures.push({ host: mirrorHost, code: mirrorNetworkFailure?.code ?? "FETCH_FAILED", label: mirrorNetworkFailure?.label ?? "bilinmeyen ağ hatası" });
				continue;
			}
			if (isIspBlockPage(result.status, result.body)) {
				clearPreferredMirror(mirror);
				failures.push({ host: mirrorHost, code: `HTTP_${result.status}`, label: "ISS/erişim engeli" });
				continue;
			}
			if (seed && isBotChallenge(result.status, result.body, result.headers)) {
				try {
					result = await hostPacer(SCIDB_MIN_GAP_MS, () => requestChain(url, createCookieJar(seed, seedOrigin), options.signal));
				} catch (error) {
					if (options.signal?.aborted) throw error;
					const failure = preHttpNetworkFailure(error);
					if (!failure) throw error;
					clearPreferredMirror(mirror);
					failures.push({ host: mirrorHost, code: failure.code, label: failure.label });
					continue;
				}
				if (isIspBlockPage(result.status, result.body)) {
					clearPreferredMirror(mirror);
					failures.push({ host: mirrorHost, code: `HTTP_${result.status}`, label: "ISS/erişim engeli" });
					continue;
				}
			}

			if (!isBotChallenge(result.status, result.body, result.headers)) {
				if (result.status >= 500 && result.status <= 504) {
					clearPreferredMirror(mirror);
					lastHttp5xx = { status: result.status, url: result.url };
					failures.push({ host: mirrorHost, code: `HTTP_${result.status}`, label: `sunucu hatası (HTTP ${result.status})` });
					continue;
				}
				if (result.status >= 400) {
					throw new Error(`SciDB isteği başarısız: HTTP ${result.status} (${result.url}).`);
				}
				if (result.body.trim().length === 0) {
					clearPreferredMirror(mirror);
					failures.push({ host: mirrorHost, code: "EMPTY_BODY", label: "boş yanıt gövdesi" });
					continue;
				}
				const origin = pageOrigin(result.url);
				rememberMirror(origin, "http");
				httpTransportBlockedUntil = 0;
				return { html: result.body, url: result.url, viaBrowser: false, origin, endpoints: pageEndpoints(attempts, result.url) };
			}

			throw new SciDbBlockedError(
				`SciDB, DDoS-Guard/Turnstile tarayıcı doğrulaması istedi (HTTP ${result.status}); doğrulama atlanmadı. ${cookieHint()}`,
				{ allMirrorsExhausted: false, infraBlocked: false, browserAttempted: false, attemptedMirrors: [mirror], blockCategory: "bot_challenge", shortReason: `DDoS-Guard/Turnstile doğrulaması (HTTP ${result.status})` },
			);
		}

		// Preserve standard HTTP 5xx error if every mirror failed solely with 5xx.
		if (lastHttp5xx && failures.length > 0 && failures.every((f) => /^HTTP_5\d\d$/.test(f.code))) {
			throw new Error(`SciDB isteği başarısız: HTTP ${lastHttp5xx.status} (${lastHttp5xx.url}).`);
		}

		const detail = probeInfraFailure?.reason ?? failures.map((failure) => `${failure.host} (${failure.code}: ${failure.label})`).join("; ");
		if (browserAllowed) {
			for (const mirror of candidates.filter((item) => !browserTriedMirrors.has(item))) {
				if (options.signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
				const mirrorHost = new URL(mirror).host;
				browserTriedMirrors.add(mirror);
				const browserRes = await tryBrowserOnMirror(mirror, `${mirror}${path}`, attempts, options.signal);
				if (browserRes.ok) {
					if (probeInfraFailure || (failures.length > 0 && failures.every((failure) => HTTP_BYPASS_ELIGIBLE_CODES.has(failure.code)))) {
						httpTransportBlockedUntil = Date.now() + SCIDB_HTTP_BYPASS_TTL_MS;
					}
					return browserRes.page;
				}
				browserErrors.push(`${mirrorHost}: ${browserRes.reason}`);
				if (browserRes.networkBlocked) browserNetworkBlockedMirrors.add(mirror);
			}
		} else {
			browserErrors.push("kapalı (KATIP_SCIDB_BROWSER ile açılabilir)");
		}

		const isPreHttpInfraFailure = (f: { code: string; label: string }): boolean =>
			f.label === "ISS/erişim engeli" || f.code === "DNS_SINKHOLE" || f.code === "FETCH_FAILED" || f.code === "HTTP_451" || Object.hasOwn(NETWORK_ERROR_LABELS, f.code) || TLS_ERROR_PATTERN.test(f.code);
		const probeFlag = readDatabaseEnv(SCIDB_PROBE_ENV)?.trim().toLowerCase();
		const explicitProbeOff = probeFlag === "0" || probeFlag === "false" || probeFlag === "off";
		const allHttpInfraBlocked = candidates.length > 0 && failures.length >= candidates.length && failures.every(isPreHttpInfraFailure);
		const allMirrorsExhausted =
			candidates.length > 0 && attempts.length >= candidates.length && (!browserAllowed || browserTriedMirrors.size >= candidates.length);
		const allBrowserNetworkBlocked =
			browserAllowed && candidates.length > 0 && browserTriedMirrors.size >= candidates.length && browserNetworkBlockedMirrors.size >= candidates.length;
		const infraBlocked = allBrowserNetworkBlocked || (allHttpInfraBlocked && !browserOptedIn && (explicitProbeOff || !process.env.NODE_TEST_CONTEXT));
		const browserSummary = browserErrors.join("; ");
		const blockCategory = probeInfraFailure ? categoryFromProbeClassifications(probeInfraFailure.classifications, detail) : inferSciDbBlockCategory(detail);
		const conciseReason = allBrowserNetworkBlocked && browserSummary ? `${browserSummary} (${detail})` : detail;
		const blockedMeta: SciDbBlockedErrorOptions = {
			allMirrorsExhausted, infraBlocked, browserAttempted: browserTriedMirrors.size > 0, attemptedMirrors: [...candidates], blockCategory, shortReason: conciseReason,
		};

		if (infraBlocked && (probeInfraFailure || failures.length > 0)) {
			markScidbInfraBlocked(conciseReason);
		}
		throw new SciDbBlockedError(
			`${browserSummary ? `Otomatik tarayıcı yedeği de başarısız: ${browserSummary}. ` : ""}SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı: ${detail}. Ağ hatası bir kaydın yokluğu değildir ve "kayıt yok" diye raporlanmaz. Erişilebilen resmî bir ayna varsa ${SCIDB_BASE_ENV} ile sabitleyin (resmî aynalar: ${SCIDB_OFFICIAL_MIRRORS.join(", ")}).`,
			blockedMeta,
		);
	});
}

// "https://doi.org/10.1038/nature14539", "/scidb/10.1038/nature14539/", and
// "10.1038/nature14539" all name the same DOI.
export function scidbDoi(input: string): string | undefined {
	let clean = input.trim();
	clean = clean.replace(/^https?:\/\/[^/]+/i, "");
	clean = clean.replace(/^\/+/, "");
	clean = clean.replace(/^scidb\//i, "");
	clean = clean.replace(/^doi:\s*/i, "");
	clean = clean.replace(/[?#].*$/, "").replace(/\/+$/, "");
	clean = safeDecodeURIComponent(clean).replace(/\/+$/, "").trim();
	if (!/^10\.\d{4,9}\/\S+$/.test(clean)) return undefined;
	return clean;
}

function scidbDoiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

type ParsedRecord = Record<string, unknown>;

function recordSection(html: string): string {
	const startMatch = /id=["']left-side-menu["']/i.exec(html);
	if (!startMatch || startMatch.index === undefined) return html;
	const rest = html.slice(startMatch.index);
	const endMatch = /id=["']toggled-menu["']/i.exec(rest);
	return endMatch && endMatch.index !== undefined ? rest.slice(0, endMatch.index) : rest;
}

const META_LABELS: Array<[keyof ParsedRecord, RegExp]> = [
	["recordUrl", /^Record in Anna['’]s Archive$/i],
	["downloadUrl", /^Download$/i],
	["sciHubUrl", /^Sci-Hub$/i],
];

function sciDbLinks(section: string): Record<string, string> {
	const links: Record<string, string> = {};
	for (const match of section.matchAll(/<a\b[^>]*href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi)) {
		const href = decodeEntities(match[1] ?? match[2] ?? "");
		const label = textOf(match[3]);
		if (!href || !label) continue;
		for (const [key, pattern] of META_LABELS) {
			if (pattern.test(label) && !links[key]) links[key] = href;
		}
	}
	return links;
}

// "English [en], .pdf, 🧬/🚀/lgli/scihub, 0.4MB, 📄 Journal article, lgli/z:\..."
function parseRecordMetaLine(line: string | undefined): ParsedRecord {
	if (!line) return {};
	const parts = line.split(/\s*,\s*/);
	const [languagePart, format, collections, size, contentType] = parts;
	const language = languagePart?.match(/^(.*?)\s*\[([a-z-]+)\]$/i);
	const path = parts.length > 5 ? parts.slice(5).join(", ") : undefined;
	return {
		...(language?.[1] ? { language: language[1].trim() } : {}),
		...(language?.[2] ? { languageCode: language[2] } : {}),
		...(format ? { format: format.replace(/^\./, "") } : {}),
		...(collections && /\//.test(collections) ? { collections: collections.split("/").filter(Boolean) } : {}),
		...(size ? { size } : {}),
		...(contentType ? { contentType: stripLeadingSymbols(contentType) } : {}),
		...(path ? { path } : {}),
	};
}

// "Nature Publishing Group, Nature, #7553, 521, pages 436-444, 2015 may 27"
function parseBibliographicLine(line: string | undefined): ParsedRecord {
	if (!line) return {};
	const parts = line.split(/\s*,\s*/);
	const datePart = parts.find((part) => /^(?:[a-z]+ )?\d{4}(?: [a-z]+ ?\d{1,2})?$/i.test(part));
	const year = datePart?.match(/\d{4}/)?.[0];
	const venueParts = parts.filter((part) => part !== datePart);
	return {
		...(venueParts[0] ? { publisher: venueParts[0] } : {}),
		...(venueParts.length > 1 ? { venue: venueParts.slice(1).join(", ") } : {}),
		...(datePart ? { date: datePart } : {}),
		...(year ? { year: Number(year) } : {}),
	};
}

// "Yann Lecun , Yoshua Bengio , Geoffrey Hinton ;1 FAIR - Facebook AI Research ..."
function parseAuthorLine(line: string | undefined): string[] {
	if (!line) return [];
	const names = line.split(";")[0] ?? "";
	return names
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 1)
		.slice(0, 10);
}

function pdfFileUrl(html: string): string | undefined {
	const match = html.match(/<iframe\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')/i);
	const src = match?.[1] ?? match?.[2];
	if (!src) return undefined;
	const file = decodeEntities(src).match(/[?&]file=([^&]+)/)?.[1];
	return file ? safeDecodeURIComponent(file) : undefined;
}

export function parseSciDbRecordHtml(html: string, pageUrl: string): ParsedRecord {
	const origin = pageOrigin(pageUrl);
	const section = recordSection(html);
	const doi = textOf(section.match(/DOI:\s*([^<\s]+)/)?.[1]);
	const metaLine = textOf(
		section.match(/class=["'][^"']*(?:\btext-xs\b[^"']*\btext-gray-500\b|\btext-gray-500\b[^"']*\btext-xs\b)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1],
	);
	const titleMatch = section.match(/<div\b[^>]*class=["'][^"']*\bfont-bold\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
	const titleRaw = titleMatch?.[1] ?? section.match(/class=["'][^"']*\bfont-bold\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1];
	const title = stripLeadingSymbols(textOf(titleRaw) ?? "");
	const afterTitle = titleMatch && titleMatch.index !== undefined ? section.slice(titleMatch.index + titleMatch[0].length) : "";
	const bibliographic = textOf(
		afterTitle.match(/^\s*<div\b(?![^>]*class=["'][^"']*\bitalic\b[^"']*["'])[^>]*>([\s\S]*?)<\/div>/i)?.[1] ??
			section.match(/<\/div>\s*<div>([\s\S]*?)<\/div>/i)?.[1],
	);
	const authorLine = textOf(section.match(/class=["'][^"']*\bitalic\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1]);
	const links = sciDbLinks(section);
	// Relative links belong to the mirror that served this page, not to the
	// configured default: the page may have come from a failover mirror.
	const absolute = (href: string | undefined): string | undefined =>
		href === undefined ? undefined : href.startsWith("//") ? `https:${href}` : href.startsWith("/") ? `${origin}${href}` : href;
	const meta = parseRecordMetaLine(metaLine);
	const pdfUrl = pdfFileUrl(html);
	return {
		...(doi ? { doi } : {}),
		...(title ? { title } : {}),
		...meta,
		...parseBibliographicLine(bibliographic),
		...(authorLine ? { authors: parseAuthorLine(authorLine) } : {}),
		...Object.fromEntries(Object.entries(links).map(([key, href]) => [key, absolute(href)])),
		...(pdfUrl ? { pdfUrl } : {}),
		recordUrl: absolute(links.recordUrl) ?? (doi ? `${origin}/scidb/${scidbDoiPath(doi)}/` : pageUrl),
		sciDbUrl: pageUrl,
	};
}

const SEARCH_ROW_SPLIT = /<div class="flex\s+pt-3 pb-3 border-b[^"]*">/i;

function searchResultRows(html: string): string[] {
	const listStart = html.indexOf("js-aarecord-list-outer");
	const list = listStart < 0 ? html : html.slice(listStart);
	return list.split(SEARCH_ROW_SPLIT).slice(1);
}

function parseSearchRow(row: string, baseUrl: string): ParsedRecord | undefined {
	const md5 = row.match(/\/md5\/([a-f0-9]{32})/i)?.[1];
	const title = textOf(row.match(/js-vim-focus[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1]);
	if (!md5 || !title) return undefined;
	// Anna's Archive files without metadata are titled by their own hash.
	if (/^[a-z0-9]{16,}\.(?:pdf|epub|djvu|zip)$/i.test(title)) return undefined;
	const authors = textOf(row.match(/mdi--user-edit[^>]*><\/span>\s*([\s\S]*?)<\/a>/i)?.[1]);
	const venue = textOf(row.match(/mdi--company[^>]*><\/span>\s*([\s\S]*?)<\/a>/i)?.[1]);
	const description = textOf(row.match(/text-gray-600[^>]*>([\s\S]*?)<\/div>/i)?.[1]);
	const metaLine = textOf(row.match(/font-semibold text-sm leading-\[1\.2\][^>]*>([\s\S]*?)<a\b/i)?.[1]);
	const meta = metaLine?.split(/\s*·\s*/) ?? [];
	const format = meta[1];
	const size = meta[2];
	const year = meta[3]?.match(/^\d{4}$/)?.[0];
	const contentType = meta[4];
	const collections = meta[5];
	return {
		md5,
		title,
		...(authors ? { authors: authors.split(";").map((name) => name.trim()).filter(Boolean) } : {}),
		...(venue ? { publisher: venue.split(/\s*,\s*/)[0], venue: venue.split(/\s*,\s*/).slice(1, -1).join(", ") || undefined } : {}),
		...(year ? { year: Number(year) } : {}),
		...(meta[0]?.includes("[") ? { language: meta[0].replace(/\s*\[[a-z-]+\]$/i, "").trim() } : {}),
		...(format && !format.includes("·") ? { format: format.toLowerCase() } : {}),
		...(size ? { size } : {}),
		...(contentType ? { contentType: stripLeadingSymbols(contentType) } : {}),
		...(collections ? { collections: collections.replace(/^·\s*/, "").split("/").filter(Boolean) } : {}),
		...(description ? { abstract: truncate(description, ABSTRACT_CHARS) } : {}),
		recordUrl: `${baseUrl}/md5/${md5}`,
	};
}

export function parseSciDbSearchHtml(html: string, baseUrl = scidbBase()): {
	notFound: boolean;
	records: ParsedRecord[];
	total?: number;
} {
	const noFiles = /No files found|Hiçbir dosya bulunamadı/i.test(html);
	const span = html.match(/Results\s+\d+\s*-\s*\d+\s*\(([\d,]+)\+?\s*total\)/i);
	const total = noFiles ? 0 : span?.[1] ? Number(span[1].replace(/,/g, "")) : undefined;
	// A page without the "Results 1-N (M total)" header lists no hits; rows found
	// after the container belong to other sections of the page.
	const records = noFiles || !span
		? []
		: searchResultRows(html)
			.map((row) => parseSearchRow(row, baseUrl))
			.filter((record): record is ParsedRecord => record !== undefined);
	const notFound = noFiles || (!records.length && total === 0);
	return { notFound, records, ...(total === undefined ? {} : { total }) };
}

// The path is mirror-relative: the request is built per mirror, so a failover
// host serves the same page instead of the configured one.
function scidbSearchPath(query: string): string {
	const params = new URLSearchParams({ index: "journals", q: query });
	return `/search?${params.toString()}`;
}

function safeScidbDocsUrl(): string {
	try {
		return `${scidbBase()}/scidb`;
	} catch {
		return `${SCIDB_DEFAULT_BASE}/scidb`;
	}
}

export async function searchSciDb(params: SciDbSearchParams): Promise<Record<string, unknown>> {
	const query = params.query.trim();
	if (!query) throw new Error("SciDB araması için boş olmayan bir sorgu veya DOI gerekir.");
	const limit = safeLimit(params.limit);
	const doi = scidbDoi(query);
	const activeBlock = getScidbInfraBlockInfo();
	if (activeBlock) {
		const remainingMinutes = Math.max(1, Math.ceil((activeBlock.until - Date.now()) / 60_000));
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "scidb",
			mode: doi ? "doi" : "search",
			query,
			...(doi ? { doi } : {}),
			status: "blocked",
			skipped: true,
			infraBlocked: true,
			blockCategory: activeBlock.category,
			shortReason: activeBlock.shortReason,
			blockedReason: activeBlock.reason,
			returned: 0,
			results: [],
			note: `SciDB altyapı/ağ engeli soğuma süresinde olduğu için atlandı (~${remainingMinutes} dk kaldı): ${activeBlock.shortReason}. Ağ engeli bir kaydın yokluğu değildir.`,
			provenance: {
				docs: safeScidbDocsUrl(),
				endpoints: [],
				resolvedVia: "infra-block-cache",
			},
		};
	}
	const path = doi ? `/scidb/${scidbDoiPath(doi)}/` : scidbSearchPath(query);
	const page = await fetchSciDbPage(path, { signal: params.signal, allowInteractiveBrowser: params.allowInteractiveBrowser });
	// A DOI SciDB does not hold is redirected to a journal search for that DOI,
	// so the results still answer the question.
	const redirectedToSearch = /^\/search(?:\/|$)/i.test(new URL(page.url).pathname);
	if (doi && !redirectedToSearch) {
		const record = parseSciDbRecordHtml(page.html, page.url);
		if (!record.title) {
			throw new Error(`SciDB ${doi} için bir kayıt sayfası döndürmedi; DOI'yi kontrol edin veya konu araması yapın.`);
		}
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "scidb",
			mode: "doi",
			query,
			doi,
			totalCount: 1,
			returned: 1,
			results: [record],
			provenance: {
				docs: `${page.origin}/scidb`,
				endpoints: page.endpoints,
				resolvedVia: page.viaBrowser ? "browser" : "http",
				note: "SciDB bir DOI'yi tam metin PDF'ine çözer. PDF'ler telif hakkıyla korunuyor olabilir; kaynak künyesini atıf için doğrulayın.",
			},
		};
	}
	const parsed = parseSciDbSearchHtml(page.html, page.origin);
	const results = parsed.records.slice(0, limit);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "scidb",
		mode: "search",
		query,
		...(doi ? { doi, doiNotInSciDb: true } : {}),
		...(parsed.total === undefined ? {} : { totalCount: parsed.total }),
		returned: results.length,
		...(parsed.notFound ? { notFound: true } : {}),
		...(doi
			? { note: "SciDB bu DOI'yi doğrudan tutmuyor; bunlar Anna's Archive dergi dizininin aynı DOI dizesine verdiği yanıtlar, doğrulanmış bir DOI eşleşmesi değil." }
			: {}),
		results,
		provenance: {
			docs: `${page.origin}/scidb`,
			endpoints: page.endpoints,
			note: "SciDB, Sci-Hub arşivini ve yeni makaleleri DOI ile çözer; sonuç künyeleri Anna's Archive kayıtlarından gelir.",
		},
	};
}
