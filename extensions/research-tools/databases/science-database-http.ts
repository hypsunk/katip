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
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { lock } from "proper-lockfile";

import { writeFileAtomicSync } from "../../../scripts/lib/research/workspace.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer, pacingDisabled } from "./request-pacer.js";

export const REQUEST_TIMEOUT_MS = 25_000;

export const SEMANTIC_SCHOLAR_BASE = "https://api.semanticscholar.org/graph/v1";
export const SEMANTIC_SCHOLAR_FIELDS = "title,year,authors,venue,citationCount,externalIds,openAccessPdf,abstract,publicationTypes";
export const SEMANTIC_SCHOLAR_KEY_URL = "https://www.semanticscholar.org/product/api#api-key-form";
const SEMANTIC_SCHOLAR_DEFAULT_RETRY_MS = 1_000;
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
const QUOTA_FAIL_FAST_MS = 5_000;
const QUOTA_DIRECTORY = "katip-semantic-scholar";

const semanticScholarPacer = createRequestPacer();

// Durum kodu taşıyan istek hatası: 404 (kayıt yok) ile 429/5xx (servis sorunu)
// ayrımı çağıranın kararıdır.
export class ScienceDatabaseRequestError extends Error {
	constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
		super(message);
	}
}

// `Retry-After` hem saniye sayısı hem HTTP tarihi olabilir. Boş, bozuk veya
// negatif değer "sunucu süre bildirmedi" demektir; sunucunun istediği bekleme
// asla aşağı kırpılmaz.
export function parseRetryAfterMs(value: string | null, nowMs = Date.now()): number | undefined {
	const raw = value?.trim();
	if (!raw) return undefined;
	const seconds = Number(raw);
	if (Number.isFinite(seconds)) return seconds < 0 ? undefined : seconds * 1000;
	const date = Date.parse(raw);
	if (Number.isNaN(date)) return undefined;
	return Math.max(0, date - nowMs);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

// `AbortSignal.any`/`timeout` Node 18'in eski sürümlerinde yok; tip tanımı
// varlığını varsaydığı için çalışma zamanı kontrolü adlandırılmış geçişte durur.
const abortSignalStatics = AbortSignal as unknown as {
	any?: (signals: AbortSignal[]) => AbortSignal;
	timeout?: (ms: number) => AbortSignal;
};

// Çağıranın iptali (kullanıcı Escape) ile istek zaman aşımı aynı sinyalde
// birleşir; böylece iptal, isteğin REQUEST_TIMEOUT_MS kadar beklemesini
// engeller. `AbortSignal.any` olmayan Node sürümlerinde elle köprü kurulur.
export function requestSignal(signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal {
	let timeout: AbortSignal;
	if (typeof abortSignalStatics.timeout === "function") timeout = abortSignalStatics.timeout(timeoutMs);
	else {
		const timerController = new AbortController();
		const timer = setTimeout(() => timerController.abort(new Error("istek zaman aşımı")), timeoutMs);
		// Zamanlayıcı süreci ayakta tutmasın; çağıran iptal ederse hemen temizlensin.
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", () => clearTimeout(timer), { once: true, signal: timerController.signal });
		timeout = timerController.signal;
	}
	if (!signal) return timeout;
	if (typeof abortSignalStatics.any === "function") return abortSignalStatics.any([signal, timeout]);
	const controller = new AbortController();
	// İki kaynak da aynı işleyiciyi kullanır: kazanan sinyalin nedeni korunur.
	const forward = (event: Event) => {
		const source = event.target;
		controller.abort(source instanceof AbortSignal ? source.reason : undefined);
	};
	// Dinleyiciler birleşik sinyal tetiklenince kalkar; uzun ömürlü çağıran sinyalinde birikmez.
	const cleanup = { once: true, signal: controller.signal } as const;
	if (signal.aborted) controller.abort(signal.reason);
	else signal.addEventListener("abort", forward, cleanup);
	if (timeout.aborted) controller.abort(timeout.reason);
	else timeout.addEventListener("abort", forward, cleanup);
	return controller.signal;
}

// Her istek REQUEST_TIMEOUT_MS sonunda iptal edilir; fetch bunu çıplak
// "This operation was aborted" olarak bildirir. Gövde zaman aşımı penceresi
// içinde okunur, yoksa yavaş bir yanıt gövdesi süresiz asılı kalır.
export async function fetchJson(url: URL, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(url, {
		headers: { accept: "application/json", ...headers },
		signal: requestSignal(signal),
	});
	if (!response.ok) {
		throw new ScienceDatabaseRequestError(
			`${url.hostname} isteği başarısız: ${response.status} ${response.statusText}`,
			response.status,
			parseRetryAfterMs(response.headers.get("retry-after")),
		);
	}
	return await response.json();
}

export async function postJson(url: URL, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(url, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal: requestSignal(signal),
	});
	if (!response.ok) {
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

type QuotaGate = { statePath: string; compromised: () => Error | undefined };

function quotaStatePath(apiKey: string | undefined): string {
	const bucket = createHash("sha256").update(apiKey ?? "anonymous").digest("hex");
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
	try {
		mkdirSync(dirname(statePath), { recursive: true });
	} catch (error) {
		throw new Error(`Semantic Scholar kota dizini kullanılamıyor (${dirname(statePath)}): ${errorText(error)}. İstek gönderilmedi.`);
	}
	if (existsSync(statePath)) return;
	writeQuotaState(statePath, { lastStartedAt: 0, cooldownUntil: 0 });
}

function assertNotCompromised(gate: QuotaGate): void {
	const compromised = gate.compromised();
	if (compromised) throw compromised;
}

// Kilit, HTTP denemesi/retry dizisinin tamamı boyunca tutulur: kardeş süreçler
// aynı anda aynı kotayı hesaplayamaz.
async function acquireQuotaLock(statePath: string, onCompromised: (error: Error) => void): Promise<() => Promise<void>> {
	try {
		return await lock(statePath, {
			realpath: false,
			stale: 30_000,
			update: 5_000,
			retries: { retries: 120, factor: 1, minTimeout: 500, maxTimeout: 500, randomize: false },
			onCompromised,
		});
	} catch (error) {
		throw new Error(`Semantic Scholar kota kilidi alınamadı (${statePath}): ${errorText(error)}. İstek gönderilmedi.`);
	}
}

async function withQuotaLock<T>(statePath: string, run: (gate: QuotaGate) => Promise<T>): Promise<T> {
	prepareQuotaState(statePath);
	let compromised: Error | undefined;
	const release = await acquireQuotaLock(statePath, (error) => {
		compromised ??= error;
	});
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

function cooldownMessage(waitMs: number, apiKey: string | undefined): string {
	const seconds = Math.ceil(waitMs / 1000);
	const hint = apiKey
		? "Bekleyip yeniden deneyin veya openalex kaynağında arayın."
		: `SEMANTIC_SCHOLAR_API_KEY ayarlayın (ücretsiz anahtar: ${SEMANTIC_SCHOLAR_KEY_URL}) veya openalex kaynağında arayın.`;
	return `Semantic Scholar hız sınırı uyguladı (HTTP 429); sunucunun istediği bekleme dolmadı. Yaklaşık ${seconds} saniye sonra yeniden deneyin. ${hint}`;
}

function terminalRateLimitMessage(apiKey: string | undefined): string {
	return apiKey
		? "Semantic Scholar, bir yeniden denemeden sonra bu API anahtarına hız sınırı uyguladı (HTTP 429). Bekleyip yeniden deneyin veya openalex kaynağında arayın."
		: `Semantic Scholar ortak anonim havuzuna bir yeniden denemeden sonra hız sınırı uyguladı (HTTP 429). SEMANTIC_SCHOLAR_API_KEY ayarlayın (ücretsiz anahtar: ${SEMANTIC_SCHOLAR_KEY_URL}) veya openalex kaynağında arayın.`;
}

// Bekleme süresi kilit altında, gerçek başlangıç anı yazılmadan önce hesaplanır:
// kuyrukta bekleyen kardeş çağrı eski durumu okuyup cooldown'u atlayamaz.
async function waitForQuotaSlot(gate: QuotaGate, apiKey: string | undefined): Promise<void> {
	assertNotCompromised(gate);
	const state = readQuotaState(gate.statePath);
	const wait = Math.max(state.lastStartedAt + SEMANTIC_SCHOLAR_MIN_GAP_MS, state.cooldownUntil) - Date.now();
	if (wait > QUOTA_FAIL_FAST_MS) throw new ScienceDatabaseRequestError(cooldownMessage(wait, apiKey), 429, wait);
	if (wait > 0) {
		assertNotCompromised(gate);
		await sleep(wait);
		assertNotCompromised(gate);
	}
	writeQuotaState(gate.statePath, { lastStartedAt: Date.now(), cooldownUntil: state.cooldownUntil });
}

function publishCooldown(gate: QuotaGate, waitMs: number): void {
	const state = readQuotaState(gate.statePath);
	writeQuotaState(gate.statePath, {
		lastStartedAt: state.lastStartedAt,
		cooldownUntil: Math.max(state.cooldownUntil, Date.now() + waitMs),
	});
}

async function semanticScholarAttempts(
	runRequest: () => Promise<unknown>,
	apiKey: string | undefined,
	gate: QuotaGate | undefined,
): Promise<unknown> {
	for (let attempt = 0; ; attempt += 1) {
		if (gate) {
			await waitForQuotaSlot(gate, apiKey);
			assertNotCompromised(gate);
		}
		try {
			const payload = await runRequest();
			if (gate) assertNotCompromised(gate);
			return payload;
		} catch (error) {
			if (apiKey && error instanceof ScienceDatabaseRequestError && error.status === 403) {
				throw new ScienceDatabaseRequestError("Semantic Scholar, SEMANTIC_SCHOLAR_API_KEY anahtarını reddetti (HTTP 403). Anahtarı kontrol edin veya ortak havuzu kullanmak için kaldırın; bu sırada openalex kaynağında arayın.", 403);
			}
			if (!(error instanceof ScienceDatabaseRequestError) || error.status !== 429) throw error;
			const retryAfterMs = error.retryAfterMs ?? SEMANTIC_SCHOLAR_DEFAULT_RETRY_MS;
			// Her 429, terminal olsa bile cooldown yayımlar: sonraki çağrılar aynı
			// bekleme süresini bekler.
			if (gate) publishCooldown(gate, retryAfterMs);
			if (attempt >= 1) throw new ScienceDatabaseRequestError(terminalRateLimitMessage(apiKey), 429, retryAfterMs);
			if (gate) continue;
			// Pacing testlerde kapalıyken dosya koordinasyonu yok; uzun sunucu
			// beklemesi yine kırpılmaz, erken denenmez.
			if (retryAfterMs > QUOTA_FAIL_FAST_MS) throw new ScienceDatabaseRequestError(cooldownMessage(retryAfterMs, apiKey), 429, retryAfterMs);
			await sleep(retryAfterMs);
		}
	}
}

// Semantic Scholar kotası tek yerde uygulanır: süreç içi kuyruk (pacer) artı aynı
// yerel kullanıcının bütün süreçlerini birleştiren dosya kilidi. En fazla bir
// yeniden deneme, yalnız 429 için. 403/404/5xx/ağ/timeout terminal kalır.
export async function fetchSemanticScholar(url: URL, signal?: AbortSignal): Promise<unknown> {
	const apiKey = readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY");
	const headers: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};
	// Kuyruk 0 ms aralıkla yalnız süreç içi sırayı korur; gerçek aralık dosya
	// durumundadır. KATIP_NO_REQUEST_PACING=1 ise kuyruk da dosya da devre dışıdır.
	return semanticScholarPacer(0, () => {
		if (pacingDisabled()) return semanticScholarAttempts(() => fetchJson(url, headers, signal), apiKey, undefined);
		return withQuotaLock(quotaStatePath(apiKey), (gate) => semanticScholarAttempts(() => fetchJson(url, headers, signal), apiKey, gate));
	});
}

export async function postSemanticScholar(url: URL, body: unknown, signal?: AbortSignal): Promise<unknown> {
	const apiKey = readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY");
	const headers: Record<string, string> = apiKey ? { "x-api-key": apiKey } : {};
	return semanticScholarPacer(0, () => {
		if (pacingDisabled()) return semanticScholarAttempts(() => postJson(url, body, headers, signal), apiKey, undefined);
		return withQuotaLock(quotaStatePath(apiKey), (gate) => semanticScholarAttempts(() => postJson(url, body, headers, signal), apiKey, gate));
	});
}
