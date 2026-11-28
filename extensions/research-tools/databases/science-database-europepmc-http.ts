// Europe PMC REST taşıması: konu araması, üstveri ve fullTextXML istekleri aynı
// kuyruğu, aynı zaman aşımını ve aynı retry sözleşmesini kullanır.
//
// Tek dosyada durur çünkü dört çağıran (dağıtıcı, tam metin adaptörü, bütünlük
// denetimi, PubMed köprüsü) aynı servise gidiyor; ayrı kopyalar 503/404
// eşlemesinin birinde bozulması demek. Retry-After ayrıştırması burada
// tekrarlanmaz, ortak HTTP katmanından gelir.

import { parseRetryAfterMs, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";
import { createRequestPacer } from "./request-pacer.js";

export const EUROPE_PMC_REST_BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest";
export const EUROPE_PMC_DOCS = "https://europepmc.org/RestfulWebService";

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_RETRY_DELAY_MS = 2_000;
// Sunucunun istediği bekleme bu sınırı aşarsa erken yeniden denemek kotayı
// yakmak olur; istek hata olarak bırakılır ve bekleme süresi hatada bildirilir.
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const MIN_GAP_MS = 200;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const NO_EXTRA_STATUSES: ReadonlySet<number> = new Set<number>();

let timeoutMs = DEFAULT_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

// Testler gerçek zaman aşımını ve 2 saniyelik beklemeyi beklemesin diye dar bir
// ayar kapısı; üretimde çağrılmaz.
export function setEuropePmcTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

const europePmcPacer = createRequestPacer();

type Failure = { error: unknown; retryable: boolean; waitMs: number };
type Outcome<T> = { failure: Failure } | { value: T };

function sleep(ms: number): Promise<void> {
	const pending = Promise.withResolvers<void>();
	setTimeout(pending.resolve, ms);
	return pending.promise;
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
	init: { method?: "GET" | "POST"; contentType?: string; body?: string; signal?: AbortSignal } = {},
): Promise<Outcome<T>> {
	// İstek bitince (başarı ya da hata) yerel denetleyici kapatılır; bu, yedek
	// setTimeout yolundaki zaman aşımı timer'ını da temizler.
	const done = new AbortController();
	const caller = init.signal;
	if (caller?.aborted) done.abort(caller.reason);
	// Dinleyici done.signal'a bağlı: istek bitince (finally → done.abort) kendiliğinden kalkar,
	// uzun ömürlü çağıran sinyalinde birikmez.
	else caller?.addEventListener("abort", () => done.abort(caller.reason), { once: true, signal: done.signal });
	try {
		const headers: Record<string, string> = { accept, "user-agent": USER_AGENT };
		if (init.contentType) headers["content-type"] = init.contentType;
		const response = await fetch(url, {
			method: init.method ?? "GET",
			headers,
			...(init.body !== undefined ? { body: init.body } : {}),
			signal: requestSignal(done.signal, timeoutMs),
		});
		if (response.ok || acceptStatuses.has(response.status)) return { value: await read(response) };
		await response.body?.cancel();
		return { failure: httpFailure(response) };
	} catch (error) {
		return { failure: failureFor(error) };
	} finally {
		done.abort();
	}
}

// En fazla iki deneme. Bekleme kuyruğun içinde yapılır: aksi hâlde aynı anda
// bekleyen kardeş çağrılar servise birlikte yüklenir.
async function send<T>(
	url: URL,
	accept: string,
	read: (response: Response) => Promise<T>,
	acceptStatuses: ReadonlySet<number> = NO_EXTRA_STATUSES,
	init: { method?: "GET" | "POST"; contentType?: string; body?: string; signal?: AbortSignal } = {},
): Promise<T> {
	return europePmcPacer(MIN_GAP_MS, async () => {
		let failure: Failure | undefined;
		for (let attemptIndex = 1; attemptIndex <= MAX_ATTEMPTS; attemptIndex += 1) {
			const outcome = await attempt(url, accept, acceptStatuses, read, init);
			if ("value" in outcome) return outcome.value;
			failure = outcome.failure;
			// Çağıran iptal ettiyse kalan denemeyi beklemek boşuna zaman kaybıdır.
			if (init.signal?.aborted) break;
			if (!failure.retryable || attemptIndex === MAX_ATTEMPTS) break;
			await sleep(failure.waitMs);
		}
		throw failure!.error;
	});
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

/**
 * JATS/HTML etiketlerini temizlerken `(<i>p</i> < 0.05)` veya `p<0.01` gibi
 * matematiksel eşitsizlikleri korur.
 */
export function stripXmlTagsPreservingInequalities(raw: string): string {
	return raw
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<\/?(?:h[1-6]|p|div|sec|title|br|li|tr)(?:\s[^<>]*)?\/?>/gi, " ")
		.replace(/<\/?[a-zA-Z!?][a-zA-Z0-9:_-]*(?:\s[^<>]*)?\/?>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export async function fetchEuropePmcJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const payload = await send(url, "application/json", async (response) => recordValue(await response.json()), NO_EXTRA_STATUSES, { signal });
	assertNoErrorEnvelope(payload);
	return payload;
}

export async function fetchEuropePmcPostJson(url: URL, formParams: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const payload = await send(
		url,
		"application/json",
		async (response) => recordValue(await response.json()),
		NO_EXTRA_STATUSES,
		{
			method: "POST",
			contentType: "application/x-www-form-urlencoded",
			body: new URLSearchParams(formParams).toString(),
			signal,
		},
	);
	assertNoErrorEnvelope(payload);
	return payload;
}

// fullTextXML 404'ü kayıt yokluğudur; çağıranlar bunu `xml_not_available`
// durumuna eşler, hata saymaz.
export async function fetchEuropePmcText(url: URL): Promise<{ status: number; text?: string }> {
	return send(
		url,
		"application/xml,text/xml,*/*",
		async (response) => (response.status === 404
			? { status: 404 }
			: { status: response.status, text: await response.text() }),
		NOT_FOUND_STATUSES,
	);
}
