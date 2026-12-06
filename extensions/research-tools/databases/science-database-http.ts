// Bilim veri tabanı adaptörlerinin ortak HTTP katmanı: zaman aşımı, taşınabilir
// hata sınıfı, JSON getirme ve Semantic Scholar'ın anahtar/429 davranışı.
//
// Ayrı dosyada durur çünkü dağıtıcı (science-databases.ts), DOI→arXiv çözümü
// (science-database-arxiv-doi.ts) ve atıf bağlamları (citation-contexts) aynı
// istek davranışını kullanır; kopyalar 429/404 eşlemesinin farklı yerlerde
// bozulması demektir.
//
// Semantic Scholar bireysel API anahtarı bütün uç noktalar toplamında saniyede
// bir istek verir. Pi paralel araç çağrılarını aynı süreçte, alt ajanları ayrı
// süreçlerde çalıştırdığı için süreç içi bir kuyruk yetmez: kota, geçici dizinde
// anahtar başına tutulan küçük bir durum dosyası ve proper-lockfile kilidiyle
// aynı yerel kullanıcının bütün süreçleri arasında paylaşılır. Dosyada yalnız iki
// sayı (son başlangıç anı, bekleme bitişi) durur; anahtar, URL, yanıt veya
// araştırma metni asla yazılmaz.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { writeFileAtomicSync } from "../../../scripts/lib/research/workspace.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer, pacingDisabled } from "./request-pacer.js";

export const REQUEST_TIMEOUT_MS = 25_000;

export const SEMANTIC_SCHOLAR_BASE = "https://api.semanticscholar.org/graph/v1";
export const SEMANTIC_SCHOLAR_FIELDS = "title,year,authors,venue,citationCount,externalIds,openAccessPdf,abstract,publicationTypes";
export const SEMANTIC_SCHOLAR_KEY_URL = "https://www.semanticscholar.org/product/api#api-key-form";
const SEMANTIC_SCHOLAR_DEFAULT_RETRY_MS = 1_000;
export const SEMANTIC_SCHOLAR_MAX_ATTEMPTS = 3;
export const SEMANTIC_SCHOLAR_MAX_RETRY_WAIT_MS = 8_000;
export const SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_KEYED_MS = 30_000;
export const SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_ANON_MS = 60_000;
const SEMANTIC_SCHOLAR_BACKOFF_JITTER_MS = 250;
const QUOTA_LOCK_MAX_RETRIES = 120;
const QUOTA_LOCK_RETRY_MS = 500;
// Kişisel anahtar da anonim havuz da bütün uç noktalar toplamında saniyede bir
// istek kaldırır; anahtarlı aralığı kısaltmak kotayı aşmanın en hızlı yoluydu.
// DOI→arXiv çözümü her DOI için bir istek attığı için pacesiz art arda çağrıların
// çoğu 429 alıyordu (ölçüldü: 20 DOI'de 42 istek). Pacing burst'ü engeller,
// sağlayıcının kendi kısıtını kaldıramaz: 429 hata olarak kalır, "eşleme yok"
// sayılmaz.
export const SEMANTIC_SCHOLAR_MIN_GAP_MS = 1_100;
// Sunucunun istediği bekleme bu sınırı aşıyorsa aynı çağrıda beklenmez: kalan
// süre 429 hatasının retryAfterMs alanıyla bildirilir. Kırpıp erken denemek,
// sunucunun kotasını daha da uzatır.
const QUOTA_DIRECTORY = "katip-semantic-scholar";
const MAX_PERSISTED_COOLDOWN_MS = 3_600_000;
const MAX_TIMER_MS = 2_147_483_647;

export interface SemanticScholarRetryOptions {
	maxAttempts?: number;
	baseRetryDelayMs?: number;
	maxRetryWaitMs?: number;
}

let s2DefaultMaxAttempts = SEMANTIC_SCHOLAR_MAX_ATTEMPTS;
let s2DefaultBaseRetryMs = SEMANTIC_SCHOLAR_DEFAULT_RETRY_MS;
let s2DefaultMaxRetryWaitMs = SEMANTIC_SCHOLAR_MAX_RETRY_WAIT_MS;

export function setSemanticScholarRetryForTests(options: SemanticScholarRetryOptions = {}): void {
	s2DefaultMaxAttempts = options.maxAttempts ?? SEMANTIC_SCHOLAR_MAX_ATTEMPTS;
	s2DefaultBaseRetryMs = options.baseRetryDelayMs ?? SEMANTIC_SCHOLAR_DEFAULT_RETRY_MS;
	s2DefaultMaxRetryWaitMs = options.maxRetryWaitMs ?? SEMANTIC_SCHOLAR_MAX_RETRY_WAIT_MS;
}

const semanticScholarPacer = createRequestPacer();

const S2_APPLY_FOR_KEY_RE = /\bapply\s+for\s+a\s+key\b/i;

// Durum kodu taşıyan istek hatası: 404 (kayıt yok) ile 429/5xx (servis sorunu)
// ayrımı çağıranın kararıdır.
export class ScienceDatabaseRequestError extends Error {
	constructor(message: string, readonly status: number, readonly retryAfterMs?: number, readonly sharedPoolHint?: boolean) {
		super(message);
	}
}

// `Retry-After` hem saniye sayısı hem HTTP tarihi olabilir. Boş, bozuk veya
// negatif değer "sunucu süre bildirmedi" demektir; sunucunun istediği bekleme
// asla aşağı kırpılmaz.
export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | undefined {
	const raw = value?.trim();
	if (!raw) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(raw)) {
		const ms = Number(raw) * 1000;
		return Number.isFinite(ms) ? ms : undefined;
	}
	if (/^[+-]?\d/.test(raw) && !/[a-z]/i.test(raw)) return undefined;
	const date = Date.parse(raw);
	if (!Number.isFinite(date)) return undefined;
	return Math.max(0, date - nowMs);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(abortError(signal!));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, Math.min(ms, MAX_TIMER_MS));
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

const abortSignalStatics = AbortSignal as unknown as {
	any?: (signals: AbortSignal[]) => AbortSignal;
	timeout?: (ms: number) => AbortSignal;
};

// Native AbortSignal.timeout / AbortSignal.any on Node >=22.22; keeps timer
// fallback for fake-timer test suites that stub `AbortSignal.timeout`.
export function requestSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
	let timeout: AbortSignal;
	if (typeof abortSignalStatics.timeout === "function") {
		timeout = abortSignalStatics.timeout(timeoutMs);
	} else {
		const timerController = new AbortController();
		const timer = setTimeout(() => timerController.abort(new Error("istek zaman aşımı")), timeoutMs);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", () => clearTimeout(timer), { once: true, signal: timerController.signal });
		timeout = timerController.signal;
	}
	if (!signal) return timeout;
	if (typeof abortSignalStatics.any === "function") return abortSignalStatics.any([signal, timeout]);
	const controller = new AbortController();
	const forward = (event: Event) => {
		const source = event.target;
		controller.abort(source instanceof AbortSignal ? source.reason : undefined);
	};
	const cleanup = { once: true, signal: controller.signal } as const;
	if (signal.aborted) controller.abort(signal.reason);
	else signal.addEventListener("abort", forward, cleanup);
	if (timeout.aborted) controller.abort(timeout.reason);
	else timeout.addEventListener("abort", forward, cleanup);
	return controller.signal;
}

const JS_COMMENT_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const NATIVE_FETCH_BODY_PATTERNS: readonly RegExp[] = [
	/^function fetch\([^)]*\) \{ \[native code\] \}$/,
	/^function fetch\(input, init = undefined\) \{ if \(!fetchImpl\) \{ const undiciModule = require\(['"]internal\/deps\/undici\/undici['"]\); fetchImpl = undiciModule\.fetch; \} return fetchImpl\(input, init\); \}$/,
	/^(?:async )?function fetch\(input(?:, init(?: = undefined)?)?\) \{ return lazyUndici\(\)\.fetch\(input, init\); \}$/,
	/^(?:async )?function fetch\(input(?:, init(?: = undefined)?)?\) \{ return require\(['"]internal\/deps\/undici\/undici['"]\)\.fetch\(input, init\); \}$/,
];

function isNodeNativeFetch(fn: unknown): boolean {
	if (typeof fn !== "function" || fn.name !== "fetch" || "mock" in fn) return false;
	try {
		const normalized = Function.prototype.toString.call(fn)
			.replace(JS_COMMENT_RE, "")
			.replace(/\s+/g, " ")
			.trim();
		return NATIVE_FETCH_BODY_PATTERNS.some((pattern) => pattern.test(normalized));
	} catch {
		return false;
	}
}

let lastCheckedFetch: unknown = globalThis.fetch;
let lastCheckedFetchNative = isNodeNativeFetch(lastCheckedFetch);
const AGENT_POOL_OPTIONS = {
	connections: 16,
	keepAliveTimeout: 30_000,
	pipelining: 1,
	allowH2: false,
	maxOrigins: 256,
	connectTimeout: 10_000,
} as const;

type UndiciRuntime = {
	Agent: new (opts: Record<string, unknown>) => unknown;
	EnvHttpProxyAgent: new (opts: Record<string, unknown>) => unknown;
	fetch: (input: unknown, init?: Record<string, unknown>) => Promise<unknown>;
};

let undiciRuntimePromise: Promise<UndiciRuntime | undefined> | undefined;
let cachedDirectAgent: unknown;
let cachedProxyKey = "";
let cachedProxyAgent: unknown;

function currentProxyEnvKey(): string {
	const e = process.env;
	const lhp = e.http_proxy;
	const uhp = e.HTTP_PROXY;
	const lhsp = e.https_proxy;
	const uhsp = e.HTTPS_PROXY;
	if (!lhp && !uhp && !lhsp && !uhsp) return "";
	const tag = (v: string | undefined): string => (v === undefined ? "\x01" : v);
	return `${tag(lhp)}\0${tag(uhp)}\0${tag(lhsp)}\0${tag(uhsp)}\0${tag(e.no_proxy)}\0${tag(e.NO_PROXY)}`;
}

function loadUndiciRuntime(): Promise<UndiciRuntime | undefined> {
	if (!undiciRuntimePromise) {
		undiciRuntimePromise = import("undici")
			.then((mod) => ({
				Agent: mod.Agent as unknown as UndiciRuntime["Agent"],
				EnvHttpProxyAgent: mod.EnvHttpProxyAgent as unknown as UndiciRuntime["EnvHttpProxyAgent"],
				fetch: mod.fetch as unknown as UndiciRuntime["fetch"],
			}))
			.catch(() => undefined);
	}
	return undiciRuntimePromise;
}

/**
 * Pooled HTTP fetch backed by a lazy undici v8 Agent (30s keep-alive,
 * `pipelining: 1`, `allowH2: false`, proxy-aware) whenever `globalThis.fetch`
 * is Node's unmodified built-in fetch. Falls straight through to `globalThis.fetch`
 * if a caller or test has stubbed/mocked it (including prior to module import),
 * or if `input` is a `globalThis.Request` (which undici v8 rejects as cross-realm).
 */
export async function dbFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const activeFetch = globalThis.fetch;
	if (activeFetch !== lastCheckedFetch) {
		lastCheckedFetch = activeFetch;
		lastCheckedFetchNative = isNodeNativeFetch(activeFetch);
	}
	if (!lastCheckedFetchNative || (typeof Request === "function" && input instanceof Request)) {
		return activeFetch(input, init);
	}
	const runtime = await loadUndiciRuntime();
	if (!runtime) return activeFetch(input, init);
	const proxyKey = currentProxyEnvKey();
	let dispatcher: unknown;
	if (proxyKey) {
		if (cachedProxyKey !== proxyKey || !cachedProxyAgent) {
			const nextAgent = new runtime.EnvHttpProxyAgent({ ...AGENT_POOL_OPTIONS });
			const previous = cachedProxyAgent as { close?: () => Promise<void> } | undefined;
			cachedProxyKey = proxyKey;
			cachedProxyAgent = nextAgent;
			previous?.close?.().catch(() => {});
		}
		dispatcher = cachedProxyAgent;
	} else {
		cachedDirectAgent ??= new runtime.Agent({ ...AGENT_POOL_OPTIONS });
		dispatcher = cachedDirectAgent;
	}
	const target = input instanceof URL ? input.href : input;
	const requestInit = init ? { ...(init as Record<string, unknown>), dispatcher } : { dispatcher };
	return (await runtime.fetch(target, requestInit)) as Response;
}

// Her istek REQUEST_TIMEOUT_MS sonunda iptal edilir; fetch bunu çıplak
// "This operation was aborted" olarak bildirir. Gövde zaman aşımı penceresi
// içinde okunur, yoksa yavaş bir yanıt gövdesi süresiz asılı kalır.
export async function fetchJson(url: URL, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
	const response = await dbFetch(url, {
		headers: { accept: "application/json", ...headers },
		signal: requestSignal(signal),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new ScienceDatabaseRequestError(
			`${url.hostname} isteği başarısız: ${response.status} ${response.statusText}`,
			response.status,
			parseRetryAfterMs(response.headers.get("retry-after")),
		);
	}
	return await response.json();
}

export async function postJson(url: URL, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
	const response = await dbFetch(url, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal: requestSignal(signal),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new ScienceDatabaseRequestError(
			`${url.hostname} isteği başarısız: ${response.status} ${response.statusText}`,
			response.status,
			parseRetryAfterMs(response.headers.get("retry-after")),
		);
	}
	return await response.json();
}

// Kota durumu: anahtar başına tek dosya, yalnız iki sayı. Anahtarın kendisi
// dosya adına da içeriğe de yazılmaz; ad, anahtarın SHA-256 özetidir.
type QuotaState = { lastStartedAt: number; cooldownUntil: number };

type QuotaGate = {
	statePath: string;
	state?: QuotaState;
	compromised: () => Error | undefined;
};

const quotaBucketCache = new Map<string, string>();
const ensuredQuotaDirs = new Set<string>();
let cachedLockFn: ((file: string, options: Record<string, unknown>) => Promise<() => Promise<void>>) | undefined;

function quotaStatePath(apiKey: string | undefined): string {
	const key = apiKey ?? "anonymous";
	let bucket = quotaBucketCache.get(key);
	if (!bucket) {
		bucket = createHash("sha256").update(key).digest("hex");
		if (quotaBucketCache.size < 32) quotaBucketCache.set(key, bucket);
	}
	return join(tmpdir(), QUOTA_DIRECTORY, `${bucket}.json`);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readQuotaState(statePath: string): QuotaState {
	let text: string;
	try {
		text = readFileSync(statePath, "utf8");
	} catch (error) {
		throw new Error(`Semantic Scholar kota durumu okunamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`Semantic Scholar kota durumu geçerli JSON değil (${statePath}): ${errorText(error)}. Dosyayı silin; istek gönderilmedi.`);
	}
	const record: Record<string, unknown> = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
	const lastStartedAt = finiteNumber(record.lastStartedAt);
	const cooldownUntil = finiteNumber(record.cooldownUntil);
	if (lastStartedAt === undefined || cooldownUntil === undefined) {
		throw new Error(`Semantic Scholar kota durumu beklenen alanları taşımıyor (${statePath}). Dosyayı silin; istek gönderilmedi.`);
	}
	return { lastStartedAt, cooldownUntil };
}

function writeQuotaState(statePath: string, state: QuotaState): void {
	try {
		writeFileAtomicSync(statePath, JSON.stringify(state));
	} catch (error) {
		throw new Error(`Semantic Scholar kota durumu yazılamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
	}
}

// Durum dosyası yoksa sıfır durumla oluşturulur; kilit dosyanın kendisini
// kilitlediği için dosya önceden var olmalıdır.
function prepareQuotaState(statePath: string): void {
	const dir = dirname(statePath);
	if (!ensuredQuotaDirs.has(dir) || !existsSync(dir)) {
		try {
			mkdirSync(dir, { recursive: true });
			if (ensuredQuotaDirs.size < 16) ensuredQuotaDirs.add(dir);
		} catch (error) {
			ensuredQuotaDirs.delete(dir);
			throw new Error(`Semantic Scholar kota dizini kullanılamıyor (${dir}): ${errorText(error)}. İstek gönderilmedi.`);
		}
	}
	if (existsSync(statePath)) return;
	try {
		writeFileSync(statePath, JSON.stringify({ lastStartedAt: 0, cooldownUntil: 0 }), { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
		throw new Error(`Semantic Scholar kota durumu yazılamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
	}
}

function assertNotCompromised(gate: QuotaGate): void {
	const compromised = gate.compromised();
	if (compromised) throw compromised;
}

// Kilit, HTTP denemesi/retry dizisinin tamamı boyunca tutulur: kardeş süreçler
// aynı anda aynı kotayı hesaplayamaz. Retry döngüsü AbortSignal'ı her adımda denetler.
async function acquireQuotaLock(
	statePath: string,
	onCompromised: (error: Error) => void,
	signal?: AbortSignal,
): Promise<() => Promise<void>> {
	if (signal?.aborted) throw abortError(signal);
	try {
		if (!cachedLockFn) {
			const mod = await import("proper-lockfile");
			cachedLockFn = mod.lock as unknown as typeof cachedLockFn;
		}
	} catch (error) {
		throw new Error(`Semantic Scholar kota kilidi alınamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
	}
	for (let attempt = 0; attempt <= QUOTA_LOCK_MAX_RETRIES; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		try {
			const release = await cachedLockFn!(statePath, {
				realpath: false,
				stale: 30_000,
				update: 5_000,
				retries: 0,
				onCompromised,
			});
			if (signal?.aborted) {
				await release().catch(() => {});
				throw abortError(signal);
			}
			return release;
		} catch (error) {
			if (signal?.aborted) throw abortError(signal);
			const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
			if (code === "ELOCKED" && attempt < QUOTA_LOCK_MAX_RETRIES) {
				await sleep(QUOTA_LOCK_RETRY_MS, signal);
				continue;
			}
			throw new Error(`Semantic Scholar kota kilidi alınamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
		}
	}
	throw new Error(`Semantic Scholar kota kilidi alınamadı (${statePath}): bekleme sınırı aşıldı. İstek gönderilmedi.`);
}

async function withQuotaLock<T>(statePath: string, run: (gate: QuotaGate) => Promise<T>, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) throw abortError(signal);
	prepareQuotaState(statePath);
	let compromised: Error | undefined;
	const release = await acquireQuotaLock(
		statePath,
		(error) => {
			compromised ??= error;
		},
		signal,
	);
	const gate: QuotaGate = { statePath, compromised: () => compromised };
	let failure: unknown;
	try {
		return await run(gate);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		try {
			await release();
		} catch (error) {
			// Kilit bırakma hatası var olan sağlayıcı hatasını maskelemez.
			if (failure === undefined) throw new Error(`Semantic Scholar kota kilidi bırakılamadı (${statePath}): ${errorText(error)}.`);
		}
	}
}

export function isSemanticScholarCoolingDown(
	nowMs = Date.now(),
	apiKey = readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY"),
): boolean {
	if (pacingDisabled()) return false;
	const statePath = quotaStatePath(apiKey);
	if (!existsSync(statePath)) return false;
	try {
		return readQuotaState(statePath).cooldownUntil > nowMs;
	} catch {
		return false;
	}
}

async function requestS2Json(
	url: URL,
	method: "GET" | "POST",
	headers: Record<string, string>,
	body: unknown,
	checkSharedPoolHint: boolean,
	signal?: AbortSignal,
): Promise<unknown> {
	const init: RequestInit =
		method === "POST"
			? { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: requestSignal(signal) }
			: { headers: { accept: "application/json", ...headers }, signal: requestSignal(signal) };
	const response = await dbFetch(url, init);
	if (!response.ok) {
		let sharedPoolHint = false;
		if (checkSharedPoolHint && response.status === 429 && typeof response.text === "function") {
			const sample = (await response.text().catch(() => "")).slice(0, 512);
			sharedPoolHint = S2_APPLY_FOR_KEY_RE.test(sample);
		} else {
			await response.body?.cancel().catch(() => {});
		}
		throw new ScienceDatabaseRequestError(
			`${url.hostname} isteği başarısız: ${response.status} ${response.statusText}`,
			response.status,
			parseRetryAfterMs(response.headers.get("retry-after")),
			sharedPoolHint || undefined,
		);
	}
	return await response.json();
}

function cooldownMessage(waitMs: number, apiKey: string | undefined, sharedPoolHint = false): string {
	const seconds = Math.ceil(waitMs / 1000);
	const keyNote = apiKey && sharedPoolHint
		? ' (sunucu "apply for a key" yanıtı verdi — SEMANTIC_SCHOLAR_API_KEY biçimini/etkinliğini doğrulayın)'
		: "";
	const hint = apiKey
		? "Bekleyip yeniden deneyin veya openalex kaynağında arayın."
		: `SEMANTIC_SCHOLAR_API_KEY ayarlayın (ücretsiz anahtar: ${SEMANTIC_SCHOLAR_KEY_URL}) veya openalex kaynağında arayın.`;
	return `Semantic Scholar hız sınırı uyguladı (HTTP 429)${keyNote}; sunucunun istediği bekleme dolmadı. Yaklaşık ${seconds} saniye sonra yeniden deneyin. ${hint}`;
}

function terminalRateLimitMessage(apiKey: string | undefined, attempts: number, sharedPoolHint = false): string {
	const retries = Math.max(1, attempts - 1);
	if (!apiKey) {
		return `Semantic Scholar ortak anonim havuzuna ${retries} yeniden denemeden sonra hız sınırı uyguladı (HTTP 429). SEMANTIC_SCHOLAR_API_KEY ayarlayın (ücretsiz anahtar: ${SEMANTIC_SCHOLAR_KEY_URL}) veya openalex kaynağında arayın.`;
	}
	const keyNote = sharedPoolHint
		? ' (sunucu "apply for a key" yanıtı verdi — SEMANTIC_SCHOLAR_API_KEY biçimini/etkinliğini doğrulayın)'
		: "";
	return `Semantic Scholar, ${retries} yeniden denemeden sonra bu API anahtarına hız sınırı uyguladı (HTTP 429)${keyNote}. Bekleyip yeniden deneyin veya openalex kaynağında arayın.`;
}

function resolveRetryConfig(options?: SemanticScholarRetryOptions): { maxAttempts: number; baseRetryDelayMs: number; maxRetryWaitMs: number } {
	const rawAttempts = options?.maxAttempts;
	const rawBase = options?.baseRetryDelayMs;
	const rawMaxWait = options?.maxRetryWaitMs;
	const maxAttempts = Math.max(1, Math.floor(typeof rawAttempts === "number" && Number.isFinite(rawAttempts) ? rawAttempts : s2DefaultMaxAttempts));
	const baseRetryDelayMs = Math.max(0, typeof rawBase === "number" && Number.isFinite(rawBase) ? rawBase : s2DefaultBaseRetryMs);
	const maxRetryWaitMs = Math.max(0, typeof rawMaxWait === "number" && Number.isFinite(rawMaxWait) ? rawMaxWait : s2DefaultMaxRetryWaitMs);
	return { maxAttempts, baseRetryDelayMs, maxRetryWaitMs };
}

function loadGateState(gate: QuotaGate): QuotaState {
	if (!gate.state) gate.state = readQuotaState(gate.statePath);
	return gate.state;
}

function persistGateState(gate: QuotaGate, next: QuotaState): void {
	let merged = next;
	try {
		const disk = readQuotaState(gate.statePath);
		const lastStartedAt = Math.max(disk.lastStartedAt, next.lastStartedAt);
		const cooldownUntil = Math.max(disk.cooldownUntil, next.cooldownUntil);
		if (lastStartedAt !== next.lastStartedAt || cooldownUntil !== next.cooldownUntil) {
			merged = { lastStartedAt, cooldownUntil };
		}
	} catch {
		/* dosya henüz yok veya geçici okuma hatası; eldeki değer yazılır */
	}
	writeQuotaState(gate.statePath, merged);
	gate.state = merged;
}

// Bekleme süresi kilit altında, gerçek başlangıç anı yazılmadan önce hesaplanır:
// kuyrukta bekleyen kardeş çağrı eski durumu okuyup cooldown'u atlayamaz.
// Kilit tekil olduğu için durum kilit boyunca bellekte tutulur ve ön-istek
// atomik yazımı gerçek `runRequest()` çağrısıyla tek yazımda birleştirilir.
async function waitForQuotaSlot(
	gate: QuotaGate,
	apiKey: string | undefined,
	maxRetryWaitMs: number,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) throw abortError(signal);
	assertNotCompromised(gate);
	const state = loadGateState(gate);
	const targetAt = Math.max(state.lastStartedAt + SEMANTIC_SCHOLAR_MIN_GAP_MS, state.cooldownUntil);
	const initialWait = targetAt - Date.now();
	if (initialWait > maxRetryWaitMs) throw new ScienceDatabaseRequestError(cooldownMessage(initialWait, apiKey), 429, initialWait);
	while (true) {
		const remaining = targetAt - Date.now();
		if (remaining <= 0) break;
		assertNotCompromised(gate);
		await sleep(remaining, signal);
		assertNotCompromised(gate);
	}
}

function refreshQuotaStartedAt(gate: QuotaGate, startedAt: number): void {
	const state = loadGateState(gate);
	if (startedAt <= state.lastStartedAt) return;
	persistGateState(gate, {
		lastStartedAt: startedAt,
		cooldownUntil: state.cooldownUntil,
	});
}

function publishCooldown(gate: QuotaGate, waitMs: number): void {
	if (!Number.isFinite(waitMs) || waitMs <= 0) return;
	const boundedWait = Math.min(waitMs, MAX_PERSISTED_COOLDOWN_MS);
	const state = loadGateState(gate);
	const nextCooldown = Math.max(state.cooldownUntil, Date.now() + boundedWait);
	if (nextCooldown === state.cooldownUntil) return;
	persistGateState(gate, {
		lastStartedAt: state.lastStartedAt,
		cooldownUntil: nextCooldown,
	});
}

async function semanticScholarAttempts(
	runRequest: () => Promise<unknown>,
	apiKey: string | undefined,
	gate: QuotaGate | undefined,
	signal?: AbortSignal,
	options?: SemanticScholarRetryOptions,
): Promise<unknown> {
	const { maxAttempts, baseRetryDelayMs, maxRetryWaitMs } = resolveRetryConfig(options);
	let sawSharedPoolHint = false;
	for (let attempt = 0; ; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		if (gate) {
			await waitForQuotaSlot(gate, apiKey, maxRetryWaitMs, signal);
			assertNotCompromised(gate);
		}
		try {
			const startedAt = Date.now();
			// Tek ön-istek atomik yazımı: `waitForQuotaSlot` içindeki çift yazım kalkar,
			// hata durumunda ağ isteği ateşlenmeden durur.
			if (gate) refreshQuotaStartedAt(gate, startedAt);
			const requestPromise = runRequest();
			let payload: unknown;
			let requestFailed = false;
			try {
				payload = await requestPromise;
			} catch (error) {
				requestFailed = true;
				throw error;
			} finally {
				// Çok parçalı/yavaş istekler (>1 sn) tamamlandığında sonraki çağrı bitişten
				// 0 ms sonra ateşlenip S2'nin kayan pencere 429 sınırına çarpmasın:
				// tamamlanma zamanı da kota damgasını ileri taşır.
				if (gate && !gate.compromised()) {
					try {
						refreshQuotaStartedAt(gate, Math.max(startedAt, Date.now()));
					} catch (refreshError) {
						if (!requestFailed) throw refreshError;
					}
				}
			}
			if (gate) assertNotCompromised(gate);
			return payload;
		} catch (error) {
			if (signal?.aborted) throw error;
			if (apiKey && error instanceof ScienceDatabaseRequestError && error.status === 403) {
				throw new ScienceDatabaseRequestError("Semantic Scholar, SEMANTIC_SCHOLAR_API_KEY anahtarını reddetti (HTTP 403). Anahtarı kontrol edin veya ortak havuzu kullanmak için kaldırın; bu sırada openalex kaynağında arayın.", 403);
			}
			if (!(error instanceof ScienceDatabaseRequestError) || error.status !== 429) throw error;
			if (error.sharedPoolHint) sawSharedPoolHint = true;
			const jitterMs = baseRetryDelayMs > 0 ? Math.floor(Math.random() * (SEMANTIC_SCHOLAR_BACKOFF_JITTER_MS + 1)) : 0;
			const backoffMs = Math.min(baseRetryDelayMs * (2 ** attempt) + jitterMs, maxRetryWaitMs);
			const isTerminal = attempt >= maxAttempts - 1;
			const terminalCooldownMs = apiKey
				? SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_KEYED_MS
				: SEMANTIC_SCHOLAR_TERMINAL_COOLDOWN_ANON_MS;
			const retryAfterMs = error.retryAfterMs ?? (isTerminal ? terminalCooldownMs : backoffMs);
			// Her 429, terminal olsa bile cooldown yayımlar: Retry-After yoksa terminal
			// 429 uzun soğuma (30s anahtarlı / 60s anonim) yayımlayarak takip çağrılarını hızla durdurur.
			if (gate && !gate.compromised()) publishCooldown(gate, retryAfterMs);
			if (isTerminal) throw new ScienceDatabaseRequestError(terminalRateLimitMessage(apiKey, maxAttempts, sawSharedPoolHint), 429, retryAfterMs, sawSharedPoolHint || undefined);
			if (retryAfterMs > maxRetryWaitMs) throw new ScienceDatabaseRequestError(cooldownMessage(retryAfterMs, apiKey, sawSharedPoolHint), 429, retryAfterMs, sawSharedPoolHint || undefined);
			if (gate) continue;
			await sleep(retryAfterMs, signal);
		}
	}
}

// Semantic Scholar kotası tek yerde uygulanır: süreç içi kuyruk (pacer) artı aynı
// yerel kullanıcının bütün süreçlerini birleştiren dosya kilidi. En fazla
// SEMANTIC_SCHOLAR_MAX_ATTEMPTS deneme, yalnız 429 için. 403/404/5xx/ağ/timeout terminal kalır.
export async function fetchSemanticScholar(url: URL, signal?: AbortSignal, options?: SemanticScholarRetryOptions): Promise<unknown> {
	if (signal?.aborted) throw abortError(signal);
	const apiKey = readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY");
	const headers: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};
	const run = () => requestS2Json(url, "GET", headers, undefined, Boolean(apiKey), signal);
	// KATIP_NO_REQUEST_PACING=1 ise tek env okumasıyla kuyruk ve dosya kilidi atlanır.
	if (pacingDisabled()) return semanticScholarAttempts(run, apiKey, undefined, signal, options);
	return semanticScholarPacer(0, () => {
		if (signal?.aborted) throw abortError(signal);
		if (pacingDisabled()) return semanticScholarAttempts(run, apiKey, undefined, signal, options);
		return withQuotaLock(quotaStatePath(apiKey), (gate) => semanticScholarAttempts(run, apiKey, gate, signal, options), signal);
	});
}

export async function postSemanticScholar(url: URL, body: unknown, signal?: AbortSignal, options?: SemanticScholarRetryOptions): Promise<unknown> {
	if (signal?.aborted) throw abortError(signal);
	const apiKey = readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY");
	const headers: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};
	const run = () => requestS2Json(url, "POST", headers, body, Boolean(apiKey), signal);
	if (pacingDisabled()) return semanticScholarAttempts(run, apiKey, undefined, signal, options);
	return semanticScholarPacer(0, () => {
		if (signal?.aborted) throw abortError(signal);
		if (pacingDisabled()) return semanticScholarAttempts(run, apiKey, undefined, signal, options);
		return withQuotaLock(quotaStatePath(apiKey), (gate) => semanticScholarAttempts(run, apiKey, gate, signal, options), signal);
	});
}
