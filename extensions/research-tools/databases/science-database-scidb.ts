import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import {
	readBoundedUtf8Text,
	validateFallbackUrl,
	validateUrlHostnameSync,
} from "./fetch-content-helpers.js";
import { createRequestPacer } from "./request-pacer.js";
import {
	ScidbBrowserError,
	clearSciDbCapturedCookie,
	fetchScidbViaBrowser,
	getSciDbCapturedCookieHeader,
	isScidbBrowserNetworkError,
	isScidbManualCheckPage,
	openSciDbInteractiveClearance,
	resetSciDbInteractiveClearanceForTests,
	scidbBrowserEnabled,
	scidbInteractiveClearanceEnabled,
	scidbInteractiveClearanceTimeoutMs,
	type SciDbInteractiveClearanceResult,
	type ScidbBrowserPage,
} from "./scidb-browser.js";
import {
	pageOrigin, parseSciDbRecordHtml, parseSciDbSearchHtml, SCIDB_DEFAULT_BASE, scidbBase, scidbDoi, scidbDoiPath,
} from "./science-database-scidb-page.js";
import {
	getLastSciHubFailure, resetSciHubForTests, resolveSciHubDoi, sciHubFallbackEnabled, sciHubSearchResult,
} from "./science-database-scihub.js";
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
// behind a DDoS-Guard browser check: plain HTTP is often reset or challenged, so
// the headless-browser fallback is on by default and waits out the automatic JS
// check. A manual CAPTCHA is never solved automatically: the tool opens a
// visible Chrome window and waits for the human (`npm run scidb:clearance`
// remains the headless/offline fallback).
export type SciDbSearchParams = { limit?: number; query: string; signal?: AbortSignal; allowInteractiveBrowser?: boolean };

export { parseSciDbRecordHtml, parseSciDbSearchHtml, SCIDB_DEFAULT_BASE, scidbDoi } from "./science-database-scidb-page.js";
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
// The batch orchestrator must widen its stage budget to leave room for the
// human check, so the interactive-clearance knobs are re-exported here.
export { scidbInteractiveClearanceEnabled, scidbInteractiveClearanceTimeoutMs };

export const SCIDB_REQUEST_TIMEOUT_MS = 8_000;
const REQUEST_TIMEOUT_MS = SCIDB_REQUEST_TIMEOUT_MS;
const HTTP_TRANSIENT_MAX_ATTEMPTS = 2;
const HTTP_RETRY_DELAY_MS = 150;
const SCIDB_OFFICIAL_MIRROR_HOSTS = new Set(SCIDB_OFFICIAL_MIRRORS.map((m) => new URL(m).hostname.toLowerCase()));
const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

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
	// The browser fallback (on by default) can get through a DDoS-Guard block and
	// the Sci-Hub fallback can resolve the DOI without SciDB at all, so a persisted
	// HTTP cooldown must not suppress either path.
	if (browserFallbackEnabled() || sciHubFallbackEnabled()) return false;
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
	if (browserFallbackEnabled() || sciHubFallbackEnabled()) return null;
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
let testInteractiveClearance:
	| ((url: string, options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<SciDbInteractiveClearanceResult>)
	| undefined;
let testDnsValidator: ((rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>) | undefined;
let testRequestTimeoutMs: number | undefined;
let testRetryDelayMs: number | undefined;

export function setSciDbBrowserHooksForTests(hooks?: {
	enabled?: () => boolean;
	fetchViaBrowser?: (url: string, options?: { signal?: AbortSignal }) => Promise<ScidbBrowserPage>;
	openInteractiveClearance?: (url: string, options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<SciDbInteractiveClearanceResult>;
}): void {
	testBrowserEnabled = hooks?.enabled;
	testBrowserFetch = hooks?.fetchViaBrowser;
	testInteractiveClearance = hooks?.openInteractiveClearance;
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

function requestInteractiveClearance(
	url: string,
	options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<SciDbInteractiveClearanceResult> {
	if (testInteractiveClearance) return testInteractiveClearance(url, options);
	// Unit tests never launch a real Chrome window: they inject the hook above or
	// exercise the manual-check fallback path.
	if (process.env.NODE_TEST_CONTEXT) {
		const skipped: SciDbInteractiveClearanceResult = { cleared: false, reason: "test ortamında etkileşimli doğrulama atlandı" };
		return Promise.resolve(skipped);
	}
	return openSciDbInteractiveClearance(url, options);
}

export interface SciDbBlockedErrorOptions {
	allMirrorsExhausted?: boolean;
	infraBlocked?: boolean;
	browserAttempted?: boolean;
	attemptedMirrors?: string[];
	blockCategory?: SciDbBlockCategory;
	shortReason?: string;
	manualCheckRequired?: boolean;
}

export class SciDbBlockedError extends Error {
	readonly allMirrorsExhausted: boolean;
	readonly infraBlocked: boolean;
	readonly browserAttempted: boolean;
	readonly attemptedMirrors: string[];
	readonly blockCategory: SciDbBlockCategory;
	readonly shortReason: string;
	readonly manualCheckRequired: boolean;
	constructor(message: string, options?: SciDbBlockedErrorOptions) {
		super(message);
		this.name = "SciDbBlockedError";
		this.allMirrorsExhausted = options?.allMirrorsExhausted === true;
		this.infraBlocked = options?.infraBlocked === true;
		this.browserAttempted = options?.browserAttempted === true;
		this.attemptedMirrors = options?.attemptedMirrors ? [...options.attemptedMirrors] : [];
		this.manualCheckRequired = options?.manualCheckRequired === true;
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
	resetSciDbInteractiveClearanceForTests();
	resetSciHubForTests();
	clearSciDbCapturedCookie();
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
	// A header captured from the interactive clearance window is fresher than the
	// .env value and is bound to the same Chrome fingerprint, so it wins.
	const captured = getSciDbCapturedCookieHeader();
	if (captured) return captured;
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
		"SciDB doğrulama (DDoS-Guard/Turnstile) sayfaları otomatik atlanmaz ve CAPTCHA otomatik çözülmez. Otomatik tarayıcı yedeği varsayılan olarak açıktır (`KATIP_SCIDB_BROWSER=0` ile kapatılır). Manuel doğrulama için bir kez `npm run scidb:clearance` çalıştırın veya kendi oturumunuzdan geçerli bir `ANNAS_ARCHIVE_COOKIE` verin; açık erişim kaynaklarını (Unpaywall/PMC/arXiv) da kullanabilirsiniz.",
		"El ile çerez gerekiyorsa adım adım anlatım: REHBER-TR.md → \"SciDB çerezi nasıl alınır?\".",
	].join("\n") + `\n${cookieDiagnosis()}`;
}

function sciHubFailureNote(): string {
	const failure = sciHubFallbackEnabled() ? getLastSciHubFailure() : undefined;
	return failure ? ` Sci-Hub/Sci-Net yedeği de başarısız: ${failure}.` : "";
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

// A reset never reaches DDoS-Guard: it is the ISP/DPI or the edge dropping the
// connection. The visible window is still the right place to ask the human,
// because that is where a VPN/proxy can be enabled and the page reloaded.
const INTERACTIVE_RESET_CODES: Record<string, true> = {
	ECONNRESET: true, ECONNABORTED: true, EPIPE: true, UND_ERR_SOCKET: true, FETCH_FAILED: true,
};

type SciDbPage = { html: string; url: string; viaBrowser: boolean; origin: string; endpoints: string[] };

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
): Promise<{ ok: true; page: SciDbPage } | { ok: false; code: string; reason: string; networkBlocked: boolean; manualCheck?: boolean }> {
	try {
		const page = await fetchViaBrowser(url, signal);
		if (signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
		if (isUsableBrowserPage(page)) {
			const origin = pageOrigin(page.url);
			rememberMirror(origin, "browser");
			return { ok: true, page: { html: page.body, url: page.url, viaBrowser: true, origin, endpoints: pageEndpoints(attempts, page.url) } };
		}
		const safeUrl = validateUrlHostnameSync(page.url, { requireHttps: true });
		if (!safeUrl.ok) {
			clearPreferredMirror(mirror);
			return { ok: false, code: "BROWSER_UNSAFE_URL", reason: `tarayıcı güvenli olmayan adres döndürdü (${safeUrl.reason})`, networkBlocked: false };
		}
		// A manual CAPTCHA is not a dead mirror: keep it preferred so a retry after
		// `npm run scidb:clearance` (same browser profile) reuses it.
		if (isScidbManualCheckPage(page.status, page.body)) {
			return {
				ok: false,
				code: "BROWSER_MANUAL_CHECK",
				reason: `DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor (HTTP ${page.status})`,
				networkBlocked: false,
				manualCheck: true,
			};
		}
		clearPreferredMirror(mirror);
		const ispBlocked = isIspBlockPage(page.status, page.body);
		return {
			ok: false,
			code: `BROWSER_HTTP_${page.status}`,
			reason: ispBlocked ? `tarayıcı ISS/erişim engeli (HTTP ${page.status})` : `tarayıcı HTTP ${page.status} döndürdü`,
			networkBlocked: ispBlocked,
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof ScidbBrowserError && error.manualCheckRequired) {
			return {
				ok: false,
				code: "BROWSER_MANUAL_CHECK",
				reason: error.message || "DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor",
				networkBlocked: false,
				manualCheck: true,
			};
		}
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
						`SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı (ön yoklama başarısız): ${neg.reason}. Ağ hatası bir kaydın yokluğu değildir ve "kayıt yok" diye raporlanmaz. Erişilebilen resmî bir ayna varsa ${SCIDB_BASE_ENV} ile sabitleyin (resmî aynalar: ${SCIDB_OFFICIAL_MIRRORS.join(", ")}).${sciHubFailureNote()}`,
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
		const browserManualCheckMirrors = new Set<string>();
		const browserErrors: string[] = [];
		let lastHttp5xx: { status: number; url: string } | undefined;
		const candidates = mirrorCandidates();
		if (probeInfraFailure) {
			for (const mirror of candidates) attempts.push(`${mirror}${path}`);
		}

		const probeAllNetworkReset =
			probeInfraFailure !== undefined &&
			probeInfraFailure.classifications.length > 0 &&
			probeInfraFailure.classifications.every((classification) => classification === "network_reset");

		let interactiveTried = false;
		let interactiveFailure: string | undefined;
		// One human window per process: a manual CAPTCHA and an ISP/DPI reset are
		// both cleared in the same persistent Chrome profile, and the replay below
		// uses that same session. A closed window still leaves the cookies behind.
		const tryInteractiveOnMirror = async (mirror: string): Promise<SciDbPage | undefined> => {
			if (interactiveTried || !browserAllowed || options.allowInteractiveBrowser === false || !scidbInteractiveClearanceEnabled()) {
				return undefined;
			}
			interactiveTried = true;
			const url = `${mirror}${path}`;
			const clearance = await requestInteractiveClearance(url, { signal: options.signal });
			const retryAfterClearance = clearance.cleared || (clearance.cleared === false && clearance.disconnected === true);
			if (!retryAfterClearance) {
				interactiveFailure = clearance.reason;
				return undefined;
			}
			const retried = await tryBrowserOnMirror(mirror, url, attempts, options.signal);
			if (retried.ok) return retried.page;
			const prefix = clearance.cleared ? "doğrulama sonrası" : "pencere kapandıktan sonra";
			interactiveFailure = `${prefix} sayfa alınamadı: ${retried.reason}`;
			return undefined;
		};

		// The probe already proved every host resets before DDoS-Guard answers.
		// Ask the human before the headless loop spends its network budget.
		if (probeAllNetworkReset && candidates.length > 0) {
			const page = await tryInteractiveOnMirror(candidates[0]!);
			if (page) return page;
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
					throw new Error(`SciDB isteği başarısız: HTTP ${result.status} (${result.url}).${sciHubFailureNote()}`);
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

			// Plain HTTP cannot pass DDoS-Guard; record the challenge and let the
			// browser fallback (on by default) try the same mirror instead of aborting.
			clearPreferredMirror(mirror);
			failures.push({ host: mirrorHost, code: `HTTP_${result.status}`, label: "DDoS-Guard/Turnstile doğrulaması" });
			continue;
		}

		// Preserve standard HTTP 5xx error if every mirror failed solely with 5xx.
		if (lastHttp5xx && failures.length > 0 && failures.every((f) => /^HTTP_5\d\d$/.test(f.code))) {
			throw new Error(`SciDB isteği başarısız: HTTP ${lastHttp5xx.status} (${lastHttp5xx.url}).${sciHubFailureNote()}`);
		}

		// Probe disabled or pinned mirror: the HTTP loop itself proved every host
		// resets. Ask the human now instead of burning the browser network budget.
		const httpAllNetworkReset =
			!probeInfraFailure &&
			candidates.length > 0 &&
			failures.length >= candidates.length &&
			failures.every((failure) => INTERACTIVE_RESET_CODES[failure.code] === true);
		if (httpAllNetworkReset && candidates.length > 0) {
			const page = await tryInteractiveOnMirror(candidates[0]!);
			if (page) return page;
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
				if (browserRes.manualCheck) browserManualCheckMirrors.add(mirror);
			}
		} else {
			browserErrors.push("kapalı (KATIP_SCIDB_BROWSER=0 ile devre dışı bırakıldı)");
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
		const anyBrowserManualChecked = browserAllowed && browserManualCheckMirrors.size > 0;
		const botChallengeOnly = failures.length > 0 && failures.every((failure) => failure.label === "DDoS-Guard/Turnstile doğrulaması");
		const infraBlocked = allBrowserNetworkBlocked || (allHttpInfraBlocked && !browserOptedIn && (explicitProbeOff || !process.env.NODE_TEST_CONTEXT));
		const browserSummary = browserErrors.join("; ");
		const blockCategory = probeInfraFailure
			? categoryFromProbeClassifications(probeInfraFailure.classifications, detail)
			: botChallengeOnly ? "bot_challenge" : inferSciDbBlockCategory(detail);
		const conciseReason = allBrowserNetworkBlocked && browserSummary ? `${browserSummary} (${detail})` : detail;

		// Every mirror was tried in the headless browser and every one reset before
		// any challenge page: this is the same human-in-the-loop case as a CAPTCHA.
		if (allBrowserNetworkBlocked) {
			const page = await tryInteractiveOnMirror(candidates[0]!);
			if (page) return page;
		}

		// A manual CAPTCHA needs a human once; one manual-checked mirror is enough
		// to require clearance, and it is not an infra block, so never persist it.
		if (anyBrowserManualChecked) {
			const manualMirrors = [...browserManualCheckMirrors];
			const manualHosts = manualMirrors.map((mirrorUrl) => new URL(mirrorUrl).host);
			const manualHostSet = new Set(manualHosts);
			const otherFailures: string[] = [];
			const seenOtherHosts = new Set<string>();
			for (const failure of failures) {
				if (manualHostSet.has(failure.host) || seenOtherHosts.has(failure.host)) continue;
				seenOtherHosts.add(failure.host);
				const category = failure.label === "DDoS-Guard/Turnstile doğrulaması"
					? "challenge"
					: inferSciDbBlockCategory(`${failure.code} ${failure.label}`);
				otherFailures.push(`${failure.host} (${category === "bot_challenge" ? "challenge" : category})`);
			}
			for (const mirrorUrl of browserTriedMirrors) {
				const host = new URL(mirrorUrl).host;
				if (manualHostSet.has(host) || seenOtherHosts.has(host)) continue;
				seenOtherHosts.add(host);
				otherFailures.push(`${host} (${browserNetworkBlockedMirrors.has(mirrorUrl) ? "network_reset" : "browser_error"})`);
			}
			const interactiveWanted = scidbInteractiveClearanceEnabled() && options.allowInteractiveBrowser !== false;
			if (interactiveWanted && !interactiveTried) {
				if (options.signal?.aborted) throw new Error("SciDB isteği iptal edildi.");
				// One human check is enough: drive it on the first manual-check mirror,
				// then replay the exact URL in the same (now cleared) browser session.
				const page = await tryInteractiveOnMirror(manualMirrors[0]!);
				if (page) return page;
			}
			const interactiveNote = interactiveFailure ? `; etkileşimli doğrulama: ${interactiveFailure}` : "";
			const manualReason = truncateCleanText(
				`DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor: ${manualHosts.join(", ")}; npm run scidb:clearance${interactiveNote}${otherFailures.length > 0 ? `; diğer aynalar: ${otherFailures.join(", ")}` : ""}`,
				180,
			);
			const manualMessage = interactiveWanted
				? `SciDB için DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor; araç görünür bir Chrome penceresi açarak kontrolü bekledi ama tamamlanamadı${interactiveFailure ? ` (${interactiveFailure})` : ""}. Pencere açıldıysa kontrolü tamamlayıp komutu yeniden çalıştırın; pencere açılmadıysa \`npm run scidb:clearance\` ile bir kez tamamlayın. Doğrulama otomatik çözülmez.`
				: `SciDB için DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor; \`npm run scidb:clearance\` ile bir kez tamamlayın, sonra tekrar deneyin. Etkileşimli doğrulama \`KATIP_SCIDB_INTERACTIVE=0\` ile kapatılmış veya \`allowInteractiveBrowser=false\` ile devre dışı bırakılmış olabilir. Doğrulama otomatik çözülmez; açılan Chrome penceresinde manuel kontrolü tamamlayın.`;
			throw new SciDbBlockedError(
				`${manualMessage}${sciHubFailureNote()}${browserSummary ? ` Tarayıcı: ${browserSummary}.` : ""}`,
				{
					allMirrorsExhausted: false,
					infraBlocked: false,
					browserAttempted: true,
					attemptedMirrors: [...candidates],
					blockCategory: "bot_challenge",
					shortReason: manualReason,
					manualCheckRequired: true,
				},
			);
		}

		const blockedMeta: SciDbBlockedErrorOptions = {
			allMirrorsExhausted, infraBlocked, browserAttempted: browserTriedMirrors.size > 0, attemptedMirrors: [...candidates], blockCategory, shortReason: conciseReason,
		};

		if (infraBlocked && (probeInfraFailure || failures.length > 0)) {
			markScidbInfraBlocked(conciseReason);
		}
		// A pure bot-challenge failure is not a dead mirror: pinning another mirror
		// will not help, so name the cookie/clearance path instead.
		const challengeHint = botChallengeOnly ? `\n${cookieHint()}` : "";
		const interactiveFailureNote = interactiveFailure ? `; etkileşimli doğrulama: ${interactiveFailure}` : "";
		throw new SciDbBlockedError(
			`${browserSummary ? `Otomatik tarayıcı yedeği de başarısız: ${browserSummary}. ` : ""}SciDB'ye hiçbir resmî ayna üzerinden ulaşılamadı: ${detail}. Ağ hatası bir kaydın yokluğu değildir ve "kayıt yok" diye raporlanmaz. Erişilebilen resmî bir ayna varsa ${SCIDB_BASE_ENV} ile sabitleyin (resmî aynalar: ${SCIDB_OFFICIAL_MIRRORS.join(", ")}).${sciHubFailureNote()}${interactiveFailureNote}${challengeHint}`,
			blockedMeta,
		);
	});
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
	// Sci-Hub resolves a DOI directly and is tried before SciDB: the official
	// SciDB mirrors are frequently reset before DDoS-Guard answers. If it fails,
	// the SciDB probe/browser/window path below still runs.
	if (doi && sciHubFallbackEnabled()) {
		const hit = await resolveSciHubDoi(doi, { signal: params.signal });
		if (hit) return sciHubSearchResult(hit, query, doi);
	}
	// A persisted HTTP cooldown must not suppress the browser path (on by
	// default) or the Sci-Hub fallback; only consult it when both are disabled.
	const activeBlock = browserFallbackEnabled() ? null : getScidbInfraBlockInfo();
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
