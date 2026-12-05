// Europe PMC REST taşıması: konu araması, üstveri ve fullTextXML istekleri aynı
// kuyruğu, aynı zaman aşımını ve aynı retry sözleşmesini kullanır.
//
// Tek dosyada durur çünkü dört çağıran (dağıtıcı, tam metin adaptörü, bütünlük
// denetimi, PubMed köprüsü) aynı servise gidiyor; ayrı kopyalar 503/404
// eşlemesinin birinde bozulması demek. Retry-After ayrıştırması burada
// tekrarlanmaz, ortak HTTP katmanından gelir.

import { combineAdapterSignal } from "./adapter-signal.js";
import { dbFetch, parseRetryAfterMs, ScienceDatabaseRequestError } from "./science-database-http.js";
import { pacingDisabled } from "./request-pacer.js";

const NEVER_ABORTED = new AbortController().signal;

export const EUROPE_PMC_REST_BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest";
export const EUROPE_PMC_DOCS = "https://europepmc.org/RestfulWebService";

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
// Sunucunun istediği bekleme bu sınırı aşarsa erken yeniden denemek kotayı
// yakmak olur; istek hata olarak bırakılır ve bekleme süresi hatada bildirilir.
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const DEFAULT_MIN_GAP_MS = 150;
const DEFAULT_MAX_CONCURRENT = 6;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const NO_EXTRA_STATUSES: ReadonlySet<number> = new Set<number>();

let timeoutMs = DEFAULT_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;
let minGapMs = DEFAULT_MIN_GAP_MS;
let maxConcurrent = DEFAULT_MAX_CONCURRENT;

// Testler gerçek zaman aşımını ve 2 saniyelik beklemeyi beklemesin diye dar bir
// ayar kapısı; üretimde çağrılmaz.
export function setEuropePmcTransportForTests(options: {
	retryDelayMs?: number;
	timeoutMs?: number;
	minGapMs?: number;
	maxConcurrent?: number;
}): void {
	timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	minGapMs = options.minGapMs ?? DEFAULT_MIN_GAP_MS;
	maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
}

export type EuropePmcRequestOptions = { timeoutMs?: number };

function resolveAttemptTimeoutMs(override?: number): number {
	if (typeof override === "number" && Number.isFinite(override) && override > 0) {
		return timeoutMs !== DEFAULT_TIMEOUT_MS ? Math.min(override, timeoutMs) : override;
	}
	return timeoutMs;
}

type Failure = { error: unknown; retryable: boolean; waitMs: number };
type Outcome<T> = { failure: Failure } | { value: T };

let inFlight = 0;
const slotWaiters: Array<(() => void) | undefined> = [];
let slotHead = 0;
let dispatchChain: Promise<void> = Promise.resolve();
let lastDispatchedAt = Number.NEGATIVE_INFINITY;

function abortErrorFor(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) return Promise.reject(abortErrorFor(signal));
	return new Promise((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(abortErrorFor(signal!));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function acquireSlot(signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw abortErrorFor(signal);
	if (inFlight < maxConcurrent) {
		inFlight += 1;
		return;
	}
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const wake = (): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			inFlight += 1;
			resolve();
		};
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			const idx = slotWaiters.indexOf(wake, slotHead);
			if (idx >= slotHead) slotWaiters[idx] = undefined;
			reject(abortErrorFor(signal!));
		};
		slotWaiters.push(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function releaseSlot(): void {
	inFlight = Math.max(0, inFlight - 1);
	while (inFlight < maxConcurrent && slotHead < slotWaiters.length) {
		const next = slotWaiters[slotHead];
		slotWaiters[slotHead] = undefined;
		slotHead += 1;
		next?.();
	}
	if (slotHead > 0 && (slotHead === slotWaiters.length || slotHead >= 64)) {
		if (slotHead === slotWaiters.length) slotWaiters.length = 0;
		else slotWaiters.splice(0, slotHead);
		slotHead = 0;
	}
}

// Yalnızca ardışık istek başlangıçları arasına kısa bir aralık koyar; HTTP
// gövde okumasını ve retry beklemesini kilitlemez (head-of-line bloklamasını önler).
async function paceDispatch(signal?: AbortSignal): Promise<void> {
	if (pacingDisabled() || minGapMs <= 0) return;
	if (signal?.aborted) throw abortErrorFor(signal);
	const ticket = dispatchChain.then(async () => {
		if (pacingDisabled() || minGapMs <= 0) return;
		const wait = lastDispatchedAt + minGapMs - Date.now();
		if (wait > 0) await sleep(wait, signal);
		lastDispatchedAt = Date.now();
	});
	dispatchChain = ticket.catch(() => {});
	await ticket;
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

// Zaman aşımı fetch tarafından çıplak "This operation was aborted" olarak
// bildirilir; çağıranlar bu adı koruyarak ayırt ediyor.
function failureFor(error: unknown): Failure {
	if (error instanceof ScienceDatabaseRequestError) {
		return { error, retryable: false, waitMs: retryDelayMs };
	}
	return { error, retryable: true, waitMs: retryDelayMs };
}

function httpFailure(response: Response): Failure {
	const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
	const error = new ScienceDatabaseRequestError(
		`Europe PMC isteği başarısız: ${response.status} ${response.statusText}`,
		response.status,
		retryAfterMs,
	);
	// Sunucunun istediği bekleme sınırı aşıyorsa aynı çağrıda yeniden denenmez.
	const retryable = RETRY_STATUSES.has(response.status) && (retryAfterMs ?? 0) <= MAX_SERVER_RETRY_MS;
	return { error, retryable, waitMs: retryAfterMs ?? retryDelayMs };
}

// Tek HTTP denemesi: zaman aşımı gövde tamamen okunana kadar açık kalır, çünkü
// fetch yalnız başlıklarda çözülür ve erken temizlenen timer askıda gövdeyi
// sonsuza kadar bekletir. Çağıranın sinyali zaman aşımıyla birleşir.
async function attempt<T>(
	url: URL,
	accept: string,
	acceptStatuses: ReadonlySet<number>,
	read: (response: Response) => Promise<T>,
	init: { method?: "GET" | "POST"; contentType?: string; body?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Outcome<T>> {
	const caller = init.signal;
	if (caller?.aborted) {
		return { failure: { error: abortErrorFor(caller), retryable: false, waitMs: 0 } };
	}
	const attemptTimeoutMs = resolveAttemptTimeoutMs(init.timeoutMs);
	const controller = new AbortController();
	const onCallerAbort = (): void => {
		controller.abort(abortErrorFor(caller!));
	};
	caller?.addEventListener("abort", onCallerAbort, { once: true });
	const timer = setTimeout(() => {
		controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
	}, attemptTimeoutMs);
	(timer as { unref?: () => void }).unref?.();
	try {
		const headers: Record<string, string> = { accept, "user-agent": USER_AGENT };
		if (init.contentType) headers["content-type"] = init.contentType;
		const response = await dbFetch(url, {
			method: init.method ?? "GET",
			headers,
			...(init.body !== undefined ? { body: init.body } : {}),
			signal: controller.signal,
		});
		if (response.ok || acceptStatuses.has(response.status)) return { value: await read(response) };
		await response.body?.cancel();
		return { failure: httpFailure(response) };
	} catch (error) {
		return { failure: failureFor(error) };
	} finally {
		clearTimeout(timer);
		caller?.removeEventListener("abort", onCallerAbort);
	}
}

// En fazla iki deneme. Eşzamanlılık havuzu (varsayılan en fazla 6 istek) ve başlangıç
// aralığı korunur; retry beklemesi sırasında slot serbest bırakılır ki kardeş
// kanallar (europepmc/biorxiv/medrxiv) tek yavaş çağrı yüzünden bloklanmasın.
async function send<T>(
	url: URL,
	accept: string,
	read: (response: Response) => Promise<T>,
	acceptStatuses: ReadonlySet<number> = NO_EXTRA_STATUSES,
	init: { method?: "GET" | "POST"; contentType?: string; body?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
	const combinedCaller = combineAdapterSignal(NEVER_ABORTED, init.signal);
	const effectiveSignal = combinedCaller === NEVER_ABORTED ? undefined : combinedCaller;
	const effectiveInit = effectiveSignal ? { ...init, signal: effectiveSignal } : init;
	let failure: Failure | undefined;
	for (let attemptIndex = 1; attemptIndex <= MAX_ATTEMPTS; attemptIndex += 1) {
		if (effectiveSignal?.aborted) throw abortErrorFor(effectiveSignal);
		await acquireSlot(effectiveSignal);
		let outcome: Outcome<T>;
		try {
			await paceDispatch(effectiveSignal);
			outcome = await attempt(url, accept, acceptStatuses, read, effectiveInit);
		} finally {
			releaseSlot();
		}
		if ("value" in outcome) return outcome.value;
		failure = outcome.failure;
		if (effectiveSignal?.aborted) break;
		if (!failure.retryable || attemptIndex === MAX_ATTEMPTS) break;
		await sleep(failure.waitMs, effectiveSignal);
	}
	throw failure!.error;
}

const NOT_FOUND_STATUSES: ReadonlySet<number> = new Set([404]);

// HTTP 200 gelse bile gövdedeki errCode/errMsg zarfı istek reddidir; boş kayıt
// listesi diye okunmaz. Durum kodu olarak 400 verilir ki çağıranlar bunu servis
// arızasından ayırabilsin.
function assertNoErrorEnvelope(payload: Record<string, unknown>): void {
	const code = stringValue(payload.errCode);
	if (!code) return;
	const message = stringValue(payload.errMsg) ?? stringValue(payload.errMessage) ?? "ayrıntı verilmedi";
	throw new ScienceDatabaseRequestError(`Europe PMC isteği reddedildi (errCode: ${code}): ${message}`, 400);
}

const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const XML_BLOCK_TAG_RE = /<\/?(?:h[1-6]|p|div|sec|title|br|break|li|list-item|tr|td|th)(?:\s[^<>]*)?\/?>/gi;
const XML_INLINE_TAG_RE = /<\/?[a-zA-Z!?][a-zA-Z0-9:_-]*(?:\s[^<>]*)?\/?>/g;
const SAFE_ENTITY_RE = /&#x([0-9a-f]+);|&#(\d+);|&(lt|gt|amp|quot|apos|nbsp);/gi;
const WHITESPACE_RE = /\s+/g;

function decodeSafeEntity(match: string, hex?: string, dec?: string, named?: string): string {
	if (hex) {
		const cp = Number.parseInt(hex, 16);
		return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : match;
	}
	if (dec) {
		const cp = Number.parseInt(dec, 10);
		return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : match;
	}
	switch (named?.toLowerCase()) {
		case "lt": return "<";
		case "gt": return ">";
		case "amp": return "&";
		case "quot": return '"';
		case "apos": return "'";
		case "nbsp": return " ";
		default: return match;
	}
}

/**
 * JATS/HTML etiketlerini temizlerken `(<i>p</i> < 0.05)` veya `p<0.01` gibi
 * matematiksel eşitsizlikleri korur.
 */
export function stripXmlTagsPreservingInequalities(raw: string): string {
	let text = raw;
	if (text.includes("<")) {
		if (text.includes("<!--")) text = text.replace(XML_COMMENT_RE, " ");
		text = text.replace(XML_BLOCK_TAG_RE, " ").replace(XML_INLINE_TAG_RE, "");
	}
	if (text.includes("&")) {
		text = text.replace(SAFE_ENTITY_RE, decodeSafeEntity);
	}
	return text.replace(WHITESPACE_RE, " ").trim();
}

async function readEuropePmcJson(response: Response): Promise<Record<string, unknown>> {
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	const text = await response.text();
	const trimmed = text.trimStart();
	if (contentType.includes("text/html") || trimmed.startsWith("<")) {
		throw new ScienceDatabaseRequestError("Europe PMC JSON yerine HTML yanıtı döndürdü.", response.status);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new ScienceDatabaseRequestError("Europe PMC yanıtı geçerli JSON değil.", response.status);
	}
	return recordValue(parsed);
}

export async function fetchEuropePmcJson(
	url: URL,
	signal?: AbortSignal,
	options?: EuropePmcRequestOptions,
): Promise<Record<string, unknown>> {
	const payload = await send(url, "application/json", readEuropePmcJson, NO_EXTRA_STATUSES, { signal, timeoutMs: options?.timeoutMs });
	assertNoErrorEnvelope(payload);
	return payload;
}

export async function fetchEuropePmcPostJson(
	url: URL,
	formParams: Record<string, string>,
	signal?: AbortSignal,
	options?: EuropePmcRequestOptions,
): Promise<Record<string, unknown>> {
	const payload = await send(
		url,
		"application/json",
		readEuropePmcJson,
		NO_EXTRA_STATUSES,
		{
			method: "POST",
			contentType: "application/x-www-form-urlencoded",
			body: new URLSearchParams(formParams).toString(),
			signal,
			timeoutMs: options?.timeoutMs,
		},
	);
	assertNoErrorEnvelope(payload);
	return payload;
}

// fullTextXML 404'ü kayıt yokluğudur; çağıranlar bunu `xml_not_available`
// durumuna eşler, hata saymaz.
export async function fetchEuropePmcText(
	url: URL,
	signal?: AbortSignal,
	options?: EuropePmcRequestOptions,
): Promise<{ status: number; text?: string }> {
	return send(
		url,
		"application/xml,text/xml,*/*",
		async (response) => {
			if (response.status === 404) {
				await response.body?.cancel?.().catch(() => {});
				return { status: 404 };
			}
			return { status: response.status, text: await response.text() };
		},
		NOT_FOUND_STATUSES,
		{ signal, timeoutMs: options?.timeoutMs },
	);
}
