// Crossref + Retraction Watch + Europe PMC DOI bütünlük ve kaynak doğrulama çekirdeği.
// Hem Pi uzantısı hem derlenen CLI doğrudan kullanabilir; src/ veya extensions/ bağımlılığı yoktur.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

import { getIntegrityRank } from "./inventory-biblio.mjs";
import { validateEntryJournal } from "./journal-validation.mjs";
import { formatIntegrityReportMarkdown, verifyDoiLessReference, verifyDoiMetadataMatch } from "./reference-hallucination.mjs";

export const CROSSREF_BASE = "https://api.crossref.org";
export const DATACITE_BASE = "https://api.datacite.org";
export const OPENALEX_BASE = "https://api.openalex.org";
export const CROSSREF_USER_AGENT = "katip/1.0";
export const EUROPE_PMC_REST_BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest";
export const RETRACTION_WATCH_URL = "https://gitlab.com/crossref/retraction-watch-data/-/raw/main/retraction_watch.csv";
export const RETRACTION_WATCH_ENV = "KATIP_RETRACTION_WATCH";
export const RETRACTION_WATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RETRACTION_WATCH_TIMEOUT_MS = 120_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;
export const EUROPE_PMC_INTEGRITY_TIMEOUT_MS = 8_000;
export const CROSSREF_BATCH_CHUNK_SIZE = 40;
export const CROSSREF_BATCH_CONCURRENCY = 2;
export const DATACITE_CONCURRENCY = 3;
export const OPENALEX_DOI_CHUNK_SIZE = 25;
export const EUROPE_PMC_BATCH_CHUNK_SIZE = 25;
export const NON_CROSSREF_DOI_PREFIXES = Object.freeze([
	"10.48550/arxiv.", "10.5281/zenodo.", "10.6084/", "10.17605/", "10.13140/",
]);
export const BIOMEDICAL_INTEGRITY_SOURCES = new Set([
	"pubmed", "europepmc", "biorxiv", "medrxiv", "bioc", "clinicaltrials",
]);

const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/i;
const STATUS_RANK = { unknown: 0, clean: 0, reinstated: 1, corrected: 2, expression_of_concern: 3, retracted: 4 };
const STATUS_NOTICE_TYPE = {
	unknown: "unknown", clean: "clean", reinstated: "reinstatement",
	corrected: "correction", expression_of_concern: "expression_of_concern", retracted: "retraction",
};
const CROSSREF_RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const CROSSREF_BATCH_MAX_ATTEMPTS = 3;
const CROSSREF_RETRY_BASE_DELAY_MS = 1000;
const CROSSREF_RETRY_MAX_DELAY_MS = 10_000;
const DOI_LESS_CONCURRENCY = 3;
const OPENALEX_BATCH_CONCURRENCY = 2;
const EUROPE_PMC_BATCH_CONCURRENCY = 2;
const JOURNAL_VALIDATION_CONCURRENCY = 4;
const RW_DATE_RE = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/;

export class IntegrityRequestError extends Error {
	constructor(message, status, retryAfterMs) {
		super(message);
		this.name = "IntegrityRequestError";
		this.status = status;
		if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) this.retryAfterMs = retryAfterMs;
	}
}

const recordValue = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const arrayValue = (v) => (Array.isArray(v) ? v : []);
const listValue = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? [v] : []);
const stringValue = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isHttpStatus = (err, status) => Boolean(err && typeof err === "object" && "status" in err && err.status === status);
const errMsg = (err) => (err instanceof Error ? err.message : String(err));
const crossrefHeaders = (mailto) => ({ "user-agent": mailto ? `${CROSSREF_USER_AGENT} (mailto:${mailto})` : CROSSREF_USER_AGENT });
const runPaced = (pacer, minGapMs, fn) => (pacer ? pacer(minGapMs, fn) : fn());
const defaultSleep = (ms) => (ms > 0 ? new Promise((resolveSleep) => setTimeout(resolveSleep, ms)) : Promise.resolve());

/** Crossref polite pool e-posta adresini seçenek ve ortam değişkenlerinden çözer. */
export function resolveCrossrefMailto(explicitMailto) {
	return stringValue(explicitMailto)
		?? stringValue(process.env.CROSSREF_MAILTO)
		?? stringValue(process.env.NCBI_EMAIL)
		?? stringValue(process.env.UNPAYWALL_EMAIL)
		?? stringValue(process.env.OPENALEX_MAILTO);
}

/** DataCite/arXiv gibi Crossref dizininde yer almayan bilinen DOI öneklerini saptar. */
export function isNonCrossrefDoiPrefix(doi) {
	const normalized = stringValue(doi)?.toLowerCase();
	return normalized ? NON_CROSSREF_DOI_PREFIXES.some((prefix) => normalized.startsWith(prefix)) : false;
}

/** Kayıt üstverisinden biyomedikal alan ipucunu çözer; üstveri yoksa undefined döner. */
export function isBiomedicalIntegrityEntry(entry) {
	const rec = recordValue(entry);
	if (rec.biomedical === true) return true;
	const hasPmid = Boolean(stringValue(rec.pmid) || (typeof rec.pmid === "number" && Number.isFinite(rec.pmid)));
	if (hasPmid || Boolean(stringValue(rec.pmcid))) return true;
	const sources = [stringValue(rec.source), stringValue(rec.provider), ...arrayValue(rec.sources).map(stringValue)]
		.filter(Boolean)
		.map((s) => s.toLowerCase());
	if (sources.some((s) => BIOMEDICAL_INTEGRITY_SOURCES.has(s))) return true;
	if (rec.biomedical === false || sources.length > 0) return false;
	return undefined;
}

function chunkArray(items, size) {
	const chunks = [], step = Math.max(1, Math.trunc(size));
	for (let i = 0; i < items.length; i += step) chunks.push(items.slice(i, i + step));
	return chunks;
}

async function runWithConcurrency(items, concurrency, worker) {
	if (!items.length) return;
	const limit = Math.max(1, Math.min(Math.trunc(concurrency), items.length));
	let nextIndex = 0;
	await Promise.all(Array.from({ length: limit }, async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex;
			nextIndex += 1;
			await worker(items[idx], idx);
		}
	}));
}

function parseRetryAfterMs(headerValue) {
	const raw = stringValue(headerValue);
	if (!raw) return undefined;
	if (/^\d+(?:\.\d+)?$/u.test(raw)) {
		const ms = Math.round(Number(raw) * 1000);
		return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
	}
	const dateMs = Date.parse(raw);
	return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

/** Tek bir DOI adayını normalize eder; geçersizse undefined döner. */
export function normalizeIntegrityDoi(value) {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const unwrapped = raw.startsWith("(") && raw.endsWith(")") ? raw.slice(1, -1).trim() : raw;
	const cleaned = unwrapped
		.replace(/^[<"']+/, "").replace(/[>"';.,]+$/, "")
		.replace(/^doi:\s*/i, "").replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").replace(/\/+$/, "").trim();
	return DOI_PATTERN.test(cleaned) ? cleaned.toLowerCase() : undefined;
}

/** Virgül/boşluk/satır sonu ile ayrılmış DOI listesini doğrular, küçük harfe indirger ve tekilleştirir. */
export function parseDois(input) {
	const seen = new Set(), dois = [];
	for (const raw of String(input ?? "").split(/[\s,]+/)) {
		const doi = normalizeIntegrityDoi(raw);
		if (!doi || seen.has(doi)) continue;
		seen.add(doi);
		dois.push(doi);
	}
	if (!dois.length) throw new Error("Bütünlük denetimi için en az bir geçerli DOI gerekir (örn. 10.1016/S0140-6736(97)11096-0).");
	return dois;
}

async function fetchJson(url, options = {}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const controller = new AbortController();
	const externalSignal = options.signal;
	let rejectAbort;
	const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
	abortPromise.catch(() => {});
	const onExternalAbort = () => {
		const reason = externalSignal?.reason ?? new Error("İstek iptal edildi");
		controller.abort(reason);
		rejectAbort(reason instanceof Error ? reason : new Error(String(reason)));
	};
	if (externalSignal) {
		if (externalSignal.aborted) onExternalAbort();
		else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0
		? setTimeout(() => {
			const timeoutErr = new Error(`İstek zaman aşımına uğradı (${timeoutMs} ms)`);
			controller.abort(timeoutErr);
			rejectAbort(timeoutErr);
		}, timeoutMs)
		: undefined;
	try {
		const response = await Promise.race([
			fetchFn(url, {
				method: options.method ?? "GET",
				headers: { accept: "application/json", ...(options.headers ?? {}) },
				...(options.body !== undefined ? { body: options.body } : {}),
				signal: controller.signal,
			}),
			abortPromise,
		]);
		if (!response.ok) {
			const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
			throw new IntegrityRequestError(`${url.hostname} isteği başarısız: ${response.status} ${response.statusText}`, response.status, retryAfterMs);
		}
		return await Promise.race([response.json(), abortPromise]);
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
	}
}

/** Crossref `/works/<doi>` tekil DOI kaydını getirir; 429/502/503/504 için üssel geri çekilme uygular, 404 için undefined döner. */
export async function fetchCrossrefMessage(doi, options = {}) {
	const url = new URL(`${CROSSREF_BASE}/works/${doi.split("/").map(encodeURIComponent).join("/")}`);
	const mailto = stringValue(options.mailto);
	if (mailto) url.searchParams.set("mailto", mailto);
	options.endpoints?.push(url.toString());

	const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? CROSSREF_BATCH_MAX_ATTEMPTS));
	const baseDelayMs = Math.max(0, options.baseDelayMs ?? CROSSREF_RETRY_BASE_DELAY_MS);
	const maxDelayMs = Math.max(0, options.maxDelayMs ?? CROSSREF_RETRY_MAX_DELAY_MS);
	const sleepFn = options.sleepFn ?? defaultSleep;

	let lastError;
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			const payload = await runPaced(options.pacer, mailto ? 400 : 1200, () =>
				fetchJson(url, { fetchFn: options.fetchFn, timeoutMs: options.timeoutMs, signal: options.signal, headers: crossrefHeaders(mailto) }),
			);
			const message = recordValue(payload).message;
			return message ? recordValue(message) : undefined;
		} catch (error) {
			if (isHttpStatus(error, 404)) return undefined;
			lastError = error;
			const retryable = error instanceof IntegrityRequestError && CROSSREF_RETRYABLE_STATUSES.has(error.status);
			if (!retryable || attempt >= maxAttempts) break;
			const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
			const waitMs = typeof error.retryAfterMs === "number" ? Math.min(maxDelayMs, Math.max(0, error.retryAfterMs)) : expDelay;
			await sleepFn(waitMs);
		}
	}
	throw new Error(`Crossref kaydı alınamadı (${doi}). ${errMsg(lastError)}`);
}

/** Crossref `/works?filter=doi:...` toplu DOI sorgusu; 429/502/503/504 için üssel geri çekilme ile yeniden dener, 400'de tekile düşer. */
export async function fetchCrossrefBatch(dois, options = {}) {
	const map = new Map(), batchDois = [];
	for (const d of dois) {
		if (d.includes(",")) { const msg = await fetchCrossrefMessage(d, options); if (msg) map.set(d.toLowerCase(), msg); }
		else batchDois.push(d);
	}
	if (!batchDois.length) return map;
	const mailto = stringValue(options.mailto);
	const url = new URL(`${CROSSREF_BASE}/works`);
	url.search = new URLSearchParams({
		filter: batchDois.map((d) => `doi:${d}`).join(","),
		rows: String(batchDois.length),
		select: "DOI,title,original-title,author,container-title,short-container-title,ISSN,issued,updated-by,update-to",
		...(mailto ? { mailto } : {}),
	}).toString();
	options.endpoints?.push(url.toString());

	const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? CROSSREF_BATCH_MAX_ATTEMPTS));
	const baseDelayMs = Math.max(0, options.baseDelayMs ?? CROSSREF_RETRY_BASE_DELAY_MS);
	const maxDelayMs = Math.max(0, options.maxDelayMs ?? CROSSREF_RETRY_MAX_DELAY_MS);
	const sleepFn = options.sleepFn ?? defaultSleep;

	let payload, lastError;
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			payload = await runPaced(options.pacer, mailto ? 400 : 1200, () =>
				fetchJson(url, { fetchFn: options.fetchFn, timeoutMs: options.timeoutMs, signal: options.signal, headers: crossrefHeaders(mailto) }),
			);
			lastError = undefined;
			break;
		} catch (error) {
			lastError = error;
			const retryable = error instanceof IntegrityRequestError && CROSSREF_RETRYABLE_STATUSES.has(error.status);
			if (!retryable || attempt >= maxAttempts) break;
			const expDelay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
			const waitMs = typeof error.retryAfterMs === "number" ? Math.min(maxDelayMs, Math.max(0, error.retryAfterMs)) : expDelay;
			await sleepFn(waitMs);
		}
	}

	if (lastError) {
		if (isHttpStatus(lastError, 400)) {
			await runWithConcurrency(batchDois, CROSSREF_BATCH_CONCURRENCY, async (d) => {
				if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
				const msg = await fetchCrossrefMessage(d, options);
				if (msg) map.set(d.toLowerCase(), msg);
			});
			return map;
		}
		throw new Error(`Crossref toplu kaydı alınamadı (${batchDois.length} DOI). ${errMsg(lastError)}`);
	}
	for (const item of arrayValue(recordValue(recordValue(payload).message).items)) {
		const record = recordValue(item);
		const key = stringValue(record.DOI)?.toLowerCase();
		if (key) map.set(key, record);
	}
	return map;
}

function convertDataCiteToCrossrefMessage(data, fallbackDoi) {
	const root = recordValue(data);
	const attrs = recordValue(root.attributes);
	const doi = stringValue(attrs.doi) ?? stringValue(root.id) ?? fallbackDoi;
	const titles = arrayValue(attrs.titles).map((t) => stringValue(recordValue(t).title)).filter(Boolean);
	const authors = arrayValue(attrs.creators).map((c) => {
		const cr = recordValue(c);
		const family = stringValue(cr.familyName);
		const given = stringValue(cr.givenName);
		if (family) return { family, ...(given ? { given } : {}) };
		const name = stringValue(cr.name);
		return name ? { name } : undefined;
	}).filter(Boolean);
	const year = typeof attrs.publicationYear === "number" && Number.isFinite(attrs.publicationYear) ? attrs.publicationYear : undefined;
	const containerTitle = stringValue(recordValue(attrs.container).title) ?? stringValue(attrs.publisher);
	return {
		...(doi ? { DOI: doi } : {}),
		...(titles.length ? { title: titles } : {}),
		...(authors.length ? { author: authors } : {}),
		...(year !== undefined ? { issued: { "date-parts": [[year]] } } : {}),
		...(containerTitle ? { "container-title": [containerTitle] } : {}),
	};
}

/** DataCite `/dois/<doi>` tekil DOI kaydını getirir; 404 için undefined döner. */
export async function fetchDataCiteDoiRecord(doi, options = {}) {
	const url = new URL(`${DATACITE_BASE}/dois/${doi.split("/").map(encodeURIComponent).join("/")}`);
	options.endpoints?.push(url.toString());
	try {
		const payload = await fetchJson(url, {
			fetchFn: options.fetchFn,
			timeoutMs: options.timeoutMs,
			signal: options.signal,
			headers: crossrefHeaders(stringValue(options.mailto)),
		});
		const data = recordValue(payload).data;
		return data && typeof data === "object" ? convertDataCiteToCrossrefMessage(data, doi) : undefined;
	} catch (error) {
		if (isHttpStatus(error, 404)) return undefined;
		throw new Error(`DataCite kaydı alınamadı (${doi}). ${errMsg(error)}`);
	}
}

function convertOpenAlexWorkToCrossrefMessage(work) {
	const rec = recordValue(work);
	const doi = normalizeIntegrityDoi(rec.doi);
	const title = stringValue(rec.title) ?? stringValue(rec.display_name);
	const authors = arrayValue(rec.authorships).map((a) => {
		const name = stringValue(recordValue(recordValue(a).author).display_name);
		if (!name) return undefined;
		const parts = name.split(/\s+/);
		return parts.length > 1 ? { family: parts[parts.length - 1], given: parts.slice(0, -1).join(" ") } : { name };
	}).filter(Boolean);
	const year = typeof rec.publication_year === "number" && Number.isFinite(rec.publication_year) ? rec.publication_year : undefined;
	const venue = stringValue(recordValue(recordValue(rec.primary_location).source).display_name);
	const isRetracted = rec.is_retracted === true;
	return {
		...(doi ? { DOI: doi } : {}),
		...(title ? { title: [title] } : {}),
		...(authors.length ? { author: authors } : {}),
		...(year !== undefined ? { issued: { "date-parts": [[year]] } } : {}),
		...(venue ? { "container-title": [venue] } : {}),
		...(isRetracted ? { "updated-by": [{ type: "retraction", label: "Retracted (OpenAlex)", source: "openalex" }] } : {}),
	};
}

/** OpenAlex `/works?filter=doi:...` toplu yedek DOI sorgusu (Crossref hata/429 durumunda). */
export async function fetchOpenAlexDoiBatch(dois, options = {}) {
	const map = new Map();
	if (!dois.length) return map;
	const mailto = stringValue(options.mailto);
	const apiKey = stringValue(options.openAlexApiKey) ?? stringValue(process.env.OPENALEX_API_KEY);
	const chunks = chunkArray(dois, OPENALEX_DOI_CHUNK_SIZE);
	await runWithConcurrency(chunks, OPENALEX_BATCH_CONCURRENCY, async (chunk) => {
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted");
		const url = new URL(`${OPENALEX_BASE}/works`);
		url.search = new URLSearchParams({
			filter: `doi:${chunk.map((d) => `https://doi.org/${d}`).join("|")}`,
			"per-page": String(Math.max(chunk.length, 25)),
			select: "doi,title,display_name,publication_year,authorships,primary_location,is_retracted",
			...(mailto ? { mailto } : {}),
			...(apiKey ? { api_key: apiKey } : {}),
		}).toString();
		const safeUrl = new URL(url.toString());
		if (safeUrl.searchParams.has("api_key")) safeUrl.searchParams.set("api_key", "[redacted]");
		options.endpoints?.push(safeUrl.toString());
		const payload = await runPaced(options.pacer, 150, () => fetchJson(url, {
			fetchFn: options.fetchFn,
			timeoutMs: options.timeoutMs,
			signal: options.signal,
			headers: crossrefHeaders(mailto),
		}));
		for (const work of arrayValue(recordValue(payload).results)) {
			const msg = convertOpenAlexWorkToCrossrefMessage(work);
			const key = stringValue(msg.DOI)?.toLowerCase();
			if (key) map.set(key, msg);
		}
	});
	return map;
}

function assertNoEuropePmcErrorEnvelope(payload) {
	const code = stringValue(recordValue(payload).errCode);
	if (!code) return;
	const message = stringValue(payload.errMsg) ?? stringValue(payload.errMessage) ?? "ayrıntı verilmedi";
	throw new IntegrityRequestError(`Europe PMC isteği reddedildi (errCode: ${code}): ${message}`, 400);
}

/** Europe PMC `resultType=core` tekil DOI bütünlük kaydı. */
export async function fetchEuropePmcResult(doi, options = {}) {
	const url = new URL(`${EUROPE_PMC_REST_BASE}/search`);
	const synonym = options.synonym ?? "FALSE";
	const timeoutMs = options.timeoutMs ?? EUROPE_PMC_INTEGRITY_TIMEOUT_MS;
	url.search = new URLSearchParams({ query: `DOI:"${doi.replace(/"/g, '\\"')}"`, format: "json", resultType: "core", synonym }).toString();
	options.endpoints?.push(url.toString());
	try {
		const payload = options.fetchJsonFn
			? await options.fetchJsonFn(url)
			: await fetchJson(url, { fetchFn: options.fetchFn, timeoutMs, signal: options.signal, headers: { "user-agent": CROSSREF_USER_AGENT } });
		if (!options.fetchJsonFn) assertNoEuropePmcErrorEnvelope(payload);
		const first = arrayValue(recordValue(recordValue(payload).resultList).result)[0];
		return first && typeof first === "object" ? recordValue(first) : undefined;
	} catch (error) {
		if (isHttpStatus(error, 404)) return undefined;
		throw new Error(`Europe PMC kaydı alınamadı (${doi}). ${errMsg(error)}`);
	}
}

/** Europe PMC `searchPOST` toplu DOI bütünlük sorgusu. */
export async function fetchEuropePmcBatch(dois, options = {}) {
	const map = new Map();
	if (!dois.length) return map;
	const query = dois.map((d) => `DOI:"${d.replace(/"/g, '\\"')}"`).join(" OR ");
	const url = new URL(`${EUROPE_PMC_REST_BASE}/searchPOST`);
	const synonym = options.synonym ?? "FALSE";
	const timeoutMs = options.timeoutMs ?? EUROPE_PMC_INTEGRITY_TIMEOUT_MS;
	options.endpoints?.push(`${EUROPE_PMC_REST_BASE}/searchPOST?query=${encodeURIComponent(query)}&resultType=core&synonym=${encodeURIComponent(synonym)}`);
	const formParams = { query, format: "json", resultType: "core", synonym, pageSize: String(Math.min(1000, Math.max(dois.length * 2, 50))) };
	try {
		let payload;
		if (options.fetchPostJsonFn) {
			const controller = new AbortController(), externalSignal = options.signal;
			const onExternalAbort = () => controller.abort(externalSignal?.reason);
			if (externalSignal) {
				if (externalSignal.aborted) controller.abort(externalSignal.reason);
				else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
			}
			const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
				? setTimeout(() => controller.abort(new Error(`Europe PMC zaman aşımına uğradı (${timeoutMs} ms)`)), timeoutMs)
				: undefined;
			try { payload = await options.fetchPostJsonFn(url, formParams, controller.signal); }
			finally {
				if (timer !== undefined) clearTimeout(timer);
				if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
			}
		} else {
			payload = await fetchJson(url, {
				method: "POST", fetchFn: options.fetchFn, timeoutMs, signal: options.signal,
				headers: { "user-agent": CROSSREF_USER_AGENT, "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(formParams).toString(),
			});
			assertNoEuropePmcErrorEnvelope(payload);
		}
		for (const item of arrayValue(recordValue(recordValue(payload).resultList).result)) {
			const record = recordValue(item), key = stringValue(record.doi)?.toLowerCase();
			if (!key) continue;
			const existing = map.get(key);
			if (!existing) { map.set(key, record); continue; }
			const prevList = listValue(recordValue(existing.commentCorrectionList).commentCorrection);
			const nextList = listValue(recordValue(record.commentCorrectionList).commentCorrection);
			const mergedList = [...prevList, ...nextList];
			map.set(key, {
				...existing,
				...(!existing.pmid && record.pmid ? { pmid: record.pmid } : {}),
				...(mergedList.length ? { commentCorrectionList: { commentCorrection: mergedList } } : {}),
			});
		}
		return map;
	} catch (error) {
		if (isHttpStatus(error, 404)) return map;
		throw new Error(`Europe PMC kaydı alınamadı (toplu ${dois.length} DOI). ${errMsg(error)}`);
	}
}

export function noticeStatus(type) {
	const normalized = String(type ?? "").toLowerCase().replace(/[\s_-]+/g, " ");
	if (normalized.includes("expression of concern") || normalized.includes("concern")) return "expression_of_concern";
	if (normalized.includes("retract")) return normalized.includes("reinstat") ? "reinstated" : "retracted";
	if (normalized.includes("withdraw") || normalized === "removal" || normalized.includes("removed")) return "retracted";
	if (normalized.includes("reinstat")) return "reinstated";
	if (normalized.includes("correct") || normalized.includes("erratum") || normalized.includes("corrigendum")) return "corrected";
	return undefined;
}

export const noticeTypeForStatus = (status) => STATUS_NOTICE_TYPE[status] ?? "unknown";

function crossrefNoticeDate(value) {
	const parts = arrayValue(recordValue(value)["date-parts"])[0];
	if (!Array.isArray(parts) || !parts.length || parts[0] === undefined || parts[0] === null) return undefined;
	return parts.filter((p) => p !== undefined && p !== null).map((p, i) => (i === 0 ? String(p) : String(p).padStart(2, "0"))).join("-");
}

export function crossrefNotices(message) {
	const updatedBy = listValue(message["updated-by"]);
	const entries = updatedBy.length ? updatedBy : listValue(message["update-to"]);
	const notices = [], seen = new Set();
	for (const entry of entries) {
		const record = recordValue(entry), rawType = stringValue(record.type);
		const status = rawType ? noticeStatus(rawType) : undefined;
		if (!status || status === "clean" || status === "unknown") continue;
		const noticeDoi = stringValue(record.DOI), date = crossrefNoticeDate(record.updated);
		const key = `${status}|${noticeDoi ?? ""}|${date ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		notices.push({
			type: noticeTypeForStatus(status), label: stringValue(record.label) ?? rawType,
			...(date ? { date } : {}), ...(noticeDoi ? { noticeDoi } : {}), source: stringValue(record.source) ?? "crossref",
		});
	}
	return notices;
}

export function europePmcNotices(result) {
	const notices = [];
	let comments = 0;
	for (const entry of listValue(recordValue(result.commentCorrectionList).commentCorrection)) {
		const record = recordValue(entry), rawType = stringValue(record.type);
		const status = rawType && /retract|expression of concern/i.test(rawType) ? noticeStatus(rawType) : undefined;
		if (!status) { comments += 1; continue; }
		const reference = stringValue(record.reference);
		const noticeDoi = reference && DOI_PATTERN.test(reference) ? reference.toLowerCase() : undefined;
		notices.push({ type: noticeTypeForStatus(status), label: rawType, ...(noticeDoi ? { noticeDoi } : {}), source: "europepmc" });
	}
	return { comments, notices };
}

export const defaultRetractionWatchCachePath = () => resolve(process.env.KATIP_HOME ?? homedir(), ".katip", "cache", "retraction-watch.csv");

export function retractionWatchCacheFresh(cachePath, ttlMs = RETRACTION_WATCH_TTL_MS) {
	try { return Date.now() - statSync(cachePath).mtimeMs < ttlMs; } catch { return false; }
}

export async function downloadRetractionWatch(cachePath, options = {}) {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? RETRACTION_WATCH_TIMEOUT_MS);
	try {
		const response = await fetchFn(RETRACTION_WATCH_URL, { headers: { accept: "text/csv", "user-agent": CROSSREF_USER_AGENT }, signal: controller.signal });
		if (!response.ok) throw new IntegrityRequestError(`Retraction Watch CSV isteği başarısız: ${response.status} ${response.statusText}`, response.status);
		const text = await response.text();
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, text, "utf8");
		return text;
	} finally { clearTimeout(timeout); }
}

function retractionWatchDate(value) {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const m = RW_DATE_RE.exec(trimmed);
	return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : trimmed;
}

/** Tek geçişte yalnızca istenen sütunları dilimleyerek okuyan akışlı CSV tarayıcısı. */
function scanCsvRow(text, startPos, wantedCols, outCells) {
	const len = text.length;
	let i = startPos;
	let colIdx = 0;
	let hasAny = false;
	while (i < len) {
		const capture = wantedCols === null || wantedCols.has(colIdx);
		let value = "";
		let quoted = false;
		let segStart = i;
		let fieldHasChars = false;
		let endedOnComma = false;
		while (i < len) {
			const code = text.charCodeAt(i);
			if (quoted) {
				if (code === 34) {
					if (text.charCodeAt(i + 1) === 34) {
						if (capture) value += text.slice(segStart, i + 1);
						i += 2;
						segStart = i;
						fieldHasChars = true;
						continue;
					}
					if (capture && i > segStart) value += text.slice(segStart, i);
					quoted = false;
					i += 1;
					segStart = i;
					continue;
				}
				fieldHasChars = true;
				i += 1;
				continue;
			}
			if (code === 34) {
				if (capture && i > segStart) value += text.slice(segStart, i);
				quoted = true;
				i += 1;
				segStart = i;
				continue;
			}
			if (code === 44) {
				if (capture && i > segStart) value += text.slice(segStart, i);
				if (wantedCols === null) outCells.push(value);
				else if (capture) outCells[colIdx] = value;
				hasAny = true;
				endedOnComma = true;
				colIdx += 1;
				i += 1;
				segStart = i;
				break;
			}
			if (code === 10) {
				if (capture && i > segStart) value += text.slice(segStart, i);
				if (wantedCols === null) outCells.push(value);
				else if (capture) outCells[colIdx] = value;
				return { nextPos: i + 1, hasRow: true };
			}
			if (code === 13) {
				if (capture && i > segStart) value += text.slice(segStart, i);
				i += 1;
				segStart = i;
				continue;
			}
			fieldHasChars = true;
			i += 1;
		}
		if (i >= len) {
			if (endedOnComma) {
				if (wantedCols === null) outCells.push("");
				else if (wantedCols.has(colIdx)) outCells[colIdx] = "";
				return { nextPos: i, hasRow: true };
			}
			if (capture && i > segStart) value += text.slice(segStart, i);
			if (fieldHasChars || hasAny) {
				if (wantedCols === null) outCells.push(value);
				else if (capture) outCells[colIdx] = value;
				return { nextPos: i, hasRow: true };
			}
			return { nextPos: i, hasRow: false };
		}
	}
	return { nextPos: len, hasRow: false };
}

export function retractionWatchIndexFromCsv(text) {
	const index = new Map();
	if (typeof text !== "string" || text.length === 0) return index;
	const headerRaw = [];
	const first = scanCsvRow(text, 0, null, headerRaw);
	if (!first.hasRow) return index;
	const header = headerRaw.map((cell) => cell.replace(/^\uFEFF/, "").trim().toLowerCase());
	const col = (...names) => header.findIndex((c) => names.includes(c));
	const doiCol = col("originalpaperdoi");
	if (doiCol === -1) return index;
	const reasonCol = col("reason");
	const natureCol = col("retractionnature");
	const noticeDoiCol = col("retractiondoi");
	const dateCol = col("retractiondate", "date");
	const wantedCols = new Set([doiCol]);
	if (reasonCol >= 0) wantedCols.add(reasonCol);
	if (natureCol >= 0) wantedCols.add(natureCol);
	if (noticeDoiCol >= 0) wantedCols.add(noticeDoiCol);
	if (dateCol >= 0) wantedCols.add(dateCol);
	const cellBuf = {};
	const readCell = (pos) => (pos < 0 ? undefined : stringValue(cellBuf[pos]));
	let pos = first.nextPos;
	while (pos < text.length) {
		cellBuf[doiCol] = undefined;
		if (reasonCol >= 0) cellBuf[reasonCol] = undefined;
		if (natureCol >= 0) cellBuf[natureCol] = undefined;
		if (noticeDoiCol >= 0) cellBuf[noticeDoiCol] = undefined;
		if (dateCol >= 0) cellBuf[dateCol] = undefined;
		const step = scanCsvRow(text, pos, wantedCols, cellBuf);
		pos = step.nextPos;
		if (!step.hasRow) break;
		const rawDoi = readCell(doiCol);
		const doi = rawDoi ? (normalizeIntegrityDoi(rawDoi) ?? rawDoi.toLowerCase()) : undefined;
		if (!doi) continue;
		const reason = readCell(reasonCol), nature = readCell(natureCol);
		const noticeDoi = readCell(noticeDoiCol)?.toLowerCase(), date = retractionWatchDate(readCell(dateCol));
		const nextEntry = { ...(reason ? { reason } : {}), ...(nature ? { nature } : {}), ...(noticeDoi ? { noticeDoi } : {}), ...(date ? { date } : {}) };
		const prevEntry = index.get(doi);
		const prevRank = prevEntry?.nature ? (STATUS_RANK[noticeStatus(prevEntry.nature)] ?? 0) : -1;
		const nextRank = nature ? (STATUS_RANK[noticeStatus(nature)] ?? 0) : 0;
		if (!prevEntry || nextRank > prevRank) index.set(doi, nextEntry);
	}
	return index;
}

const RW_RACY_MTIME_WINDOW_NS = 50_000_000n;
const isRwRacyMtime = (mtimeNs, refNowNs) => mtimeNs > refNowNs || refNowNs - mtimeNs <= RW_RACY_MTIME_WINDOW_NS;
const rwCacheKey = (p) => { const r = resolve(p); return process.platform === "win32" ? r.toLowerCase() : r; };
let retractionWatchMemo;
const rwOutcome = (index, cachePath, fromCache, note) => ({ index: index ? new Map(index) : undefined, loaded: Boolean(index), count: index?.size ?? 0, cachePath, fromCache, ...(note ? { note } : {}) });

function readCachedIndex(cachePath) {
	const cacheKey = rwCacheKey(cachePath);
	const stat = statSync(cachePath, { bigint: true });
	const nowNs = BigInt(Date.now()) * 1_000_000n;
	let prefetched;
	if (retractionWatchMemo && retractionWatchMemo.key === cacheKey && retractionWatchMemo.mtimeNs === stat.mtimeNs && retractionWatchMemo.size === stat.size && retractionWatchMemo.ino === stat.ino) {
		if (!isRwRacyMtime(stat.mtimeNs, retractionWatchMemo.cachedAtNs)) return retractionWatchMemo.index;
		if (retractionWatchMemo.rawText !== null) {
			prefetched = readFileSync(cachePath, "utf8");
			if (prefetched === retractionWatchMemo.rawText) {
				if (!isRwRacyMtime(stat.mtimeNs, nowNs)) { retractionWatchMemo.cachedAtNs = nowNs; retractionWatchMemo.rawText = null; }
				return retractionWatchMemo.index;
			}
		}
	}
	const rawText = prefetched ?? readFileSync(cachePath, "utf8");
	const index = retractionWatchIndexFromCsv(rawText);
	retractionWatchMemo = { index, key: cacheKey, mtimeNs: stat.mtimeNs, size: stat.size, ino: stat.ino, cachedAtNs: nowNs, rawText: isRwRacyMtime(stat.mtimeNs, nowNs) ? rawText : null };
	return index;
}

/** Yerel Retraction Watch CSV dosyasını `(path, mtime, size, ino)` önbelleğiyle senkron okur (mutasyon-güvenli `Map` kopyası döndürür). */
export function readCachedRetractionWatchIndex(cachePath) {
	return new Map(readCachedIndex(cachePath));
}

const WINDOWS_ROOTED_PATH_RE = /^[A-Za-z]:[\\/]/u;

function sanitizeDisplayCachePath(rawPath) {
	const normalized = String(rawPath ?? "").replace(/\\/g, "/");
	const prefixes = [process.env.KATIP_HOME, homedir()]
		.filter((v) => typeof v === "string" && v.trim().length > 0)
		.map((v) => resolve(v).replace(/\\/g, "/").replace(/\/+$/g, ""));
	let out = normalized;
	for (const prefix of prefixes) {
		if (out.toLowerCase() === prefix.toLowerCase()) return "~";
		if (out.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) {
			out = `~${out.slice(prefix.length)}`;
			break;
		}
	}
	out = out.replace(/^(?:[A-Za-z]:)?\/(?:Users|home)\/[^/]+/i, "~");
	return out.replace(/(?<=\/)[A-Za-z]:\/(?:Users|home)\/[^/]+/gi, "~");
}

/** Retraction Watch CSV önbelleğini yükler; seçeneklere göre çevrimdışı okur veya indirir. */
export async function loadRetractionWatch(options = {}) {
	const rawCachePath = typeof options.cachePath === "string" ? options.cachePath : undefined;
	const cachePath = rawCachePath ? resolve(rawCachePath) : defaultRetractionWatchCachePath();
	if (options.requireOptIn && process.env[RETRACTION_WATCH_ENV] !== "1") return rwOutcome(undefined, cachePath, false);
	const hasLocal = existsSync(cachePath);
	if (options.offlineOnly) {
		const isCrossOsRooted = Boolean(
			rawCachePath
			&& ((process.platform !== "win32" && WINDOWS_ROOTED_PATH_RE.test(rawCachePath))
				|| (process.platform === "win32" && rawCachePath.startsWith("/"))),
		);
		const displayPath = sanitizeDisplayCachePath(isCrossOsRooted ? rawCachePath : cachePath);
		return hasLocal ? rwOutcome(readCachedIndex(cachePath), cachePath, true) : rwOutcome(undefined, cachePath, false, `Retraction Watch önbellek dosyası bulunamadı (${displayPath}).`);
	}
	const allowDownload = options.allowDownload ?? (process.env[RETRACTION_WATCH_ENV] === "1");
	if (hasLocal && (!allowDownload || retractionWatchCacheFresh(cachePath))) {
		try { return rwOutcome(readCachedIndex(cachePath), cachePath, true); } catch { /* yeniden indirmeyi dene */ }
	}
	if (!allowDownload) return rwOutcome(undefined, cachePath, false);
	try {
		const text = await downloadRetractionWatch(cachePath, { fetchFn: options.fetchFn, timeoutMs: options.timeoutMs });
		const index = retractionWatchIndexFromCsv(text);
		try {
			const stat = statSync(cachePath, { bigint: true });
			const nowNs = BigInt(Date.now()) * 1_000_000n;
			retractionWatchMemo = { index, key: rwCacheKey(cachePath), mtimeNs: stat.mtimeNs, size: stat.size, ino: stat.ino, cachedAtNs: nowNs, rawText: isRwRacyMtime(stat.mtimeNs, nowNs) ? text : null };
		} catch { retractionWatchMemo = undefined; }
		return rwOutcome(index, cachePath, false);
	} catch (error) {
		const reason = errMsg(error);
		if (existsSync(cachePath)) {
			try { return rwOutcome(readCachedIndex(cachePath), cachePath, true, `Retraction Watch CSV indirilemedi; önbellekteki dosya kullanıldı. ${reason}`); } catch { /* ignore */ }
		}
		return rwOutcome(undefined, cachePath, false, `Retraction Watch CSV indirilemedi; isteğe bağlı denetim atlandı. ${reason}`);
	}
}

export function buildDoiIntegrityResult(doi, message, europePmcResult, retractionWatch) {
	const notices = message ? crossrefNotices(message) : [];
	const europePmc = europePmcResult ? europePmcNotices(europePmcResult) : undefined;
	notices.push(...(europePmc?.notices ?? []));
	const rwEntry = retractionWatch?.get(doi.toLowerCase());
	let status = "clean";
	for (const notice of notices) { const s = noticeStatus(notice.type); if (s && STATUS_RANK[s] > STATUS_RANK[status]) status = s; }
	const watchStatus = rwEntry?.nature ? noticeStatus(rwEntry.nature) : undefined;
	if (watchStatus && STATUS_RANK[watchStatus] > STATUS_RANK[status]) status = watchStatus;
	if (watchStatus && watchStatus !== "unknown" && watchStatus !== "clean" && !notices.some((n) => noticeStatus(n.type) === watchStatus)) {
		notices.push({
			type: noticeTypeForStatus(watchStatus), label: rwEntry?.nature ?? watchStatus,
			...(rwEntry?.date ? { date: rwEntry.date } : {}), ...(rwEntry?.noticeDoi ? { noticeDoi: rwEntry.noticeDoi } : {}), source: "retraction-watch",
		});
	}
	const found = Boolean(message) || Boolean(europePmcResult) || Boolean(rwEntry);
	const pmid = europePmcResult ? stringValue(europePmcResult.pmid) : undefined;
	return {
		found,
		result: {
			doi, status: found ? status : "unknown", isRetracted: found && status === "retracted", notices,
			...(europePmc ? { europePmc: { ...(pmid ? { pmid } : {}), ...(europePmc.comments ? { comments: europePmc.comments } : {}) } } : {}),
			...(rwEntry ? { retractionWatch: { ...(rwEntry.reason ? { reason: rwEntry.reason } : {}), ...(rwEntry.nature ? { nature: rwEntry.nature } : {}) } } : {}),
			url: `https://doi.org/${doi}`,
		},
	};
}

function extractEntryRawDoi(entry) {
	const rec = recordValue(entry);
	const direct = stringValue(rec.doi) ?? stringValue(rec.doiUrl) ?? stringValue(rec.DOI);
	if (direct) return direct;
	const url = stringValue(rec.url);
	return url && /(?:dx\.)?doi\.org\//i.test(url) ? url : undefined;
}

function mapToLibraryStatus(builtStatus, offlineOnly, crossrefState) {
	if (builtStatus === "retracted") return "retracted";
	if (builtStatus === "expression_of_concern") return "concern";
	if (builtStatus === "corrected") return "corrected";
	if (offlineOnly || crossrefState === "skipped") return "unverified";
	return crossrefState === "found" ? "verified" : crossrefState === "not_found" ? "not_found" : "unverified";
}

function buildReferenceReason(status, offlineOnly, crossrefState, rwLoaded, registry = "crossref") {
	if (status === "not_found") {
		return registry === "datacite"
			? "DOI DataCite kayıtlarında bulunamadı (olası uydurma veya hatalı DOI)."
			: "DOI Crossref kayıtlarında bulunamadı (olası uydurma veya hatalı DOI).";
	}
	if (crossrefState === "skipped" && status === "unverified") {
		return rwLoaded
			? "DataCite/arXiv öneki Crossref taramasından atlandı; yerel Retraction Watch önbelleğinde eşleşme yok."
			: "DataCite/arXiv öneki Crossref taramasından atlandı (Crossref dizininde yer almaz).";
	}
	if (crossrefState === "error") {
		const sourceLabel = registry === "datacite" ? "DataCite" : "Crossref";
		if (status === "retracted" || status === "concern" || status === "corrected") return `${sourceLabel} erişilemedi; yerel Retraction Watch önbelleği ile eşleşti.`;
		return rwLoaded ? `${sourceLabel} erişilemedi; yerel Retraction Watch önbelleğinde eşleşme yok.` : `${sourceLabel} erişilemedi ve Retraction Watch önbelleği yüklü değil.`;
	}
	if (offlineOnly && status === "unverified") {
		return rwLoaded ? "Çevrimdışı kipte Retraction Watch eşleşmesi yok; Crossref doğrulanmadı." : "Çevrimdışı kipte doğrulama yapılamadı (Retraction Watch önbelleği yok).";
	}
	return undefined;
}

function shouldQueryEuropePmcForDoi(doi, entriesForDoi, biomedicalDoiSet) {
	if (biomedicalDoiSet) return biomedicalDoiSet.has(doi);
	let sawExplicitNonBiomed = false;
	for (const entry of entriesForDoi) {
		const hint = isBiomedicalIntegrityEntry(entry);
		if (hint === true) return true;
		if (hint === false) sawExplicitNonBiomed = true;
	}
	return sawExplicitNonBiomed ? false : !isNonCrossrefDoiPrefix(doi);
}

/** Kaynak listesini/kütüphanesini Crossref + OpenAlex + Retraction Watch (+ Europe PMC) ve dergi/üstveri kontrolleriyle doğrular. */
export async function verifyReferencesIntegrity(entries, options = {}) {
	const list = Array.isArray(entries) ? entries : [];
	const offlineOnly = Boolean(options.offlineOnly), checkEuropePmc = Boolean(options.checkEuropePmc);
	const checkDoiLess = options.checkDoiLess !== false;
	const checkMetadataMatch = options.checkMetadataMatch !== false;
	const checkJournals = options.checkJournals !== false;
	const checkJournalStatus = Boolean(options.checkJournalStatus);
	const fetchFn = options.fetchFn ?? options.fetchImpl ?? globalThis.fetch;
	const mailto = resolveCrossrefMailto(options.mailto);
	const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const europePmcTimeoutMs = options.europePmcTimeoutMs ?? Math.min(timeoutMs, EUROPE_PMC_INTEGRITY_TIMEOUT_MS);
	const crossrefBatchSize = Math.max(1, Math.trunc(options.crossrefBatchSize ?? CROSSREF_BATCH_CHUNK_SIZE));
	const crossrefConcurrency = Math.max(1, Math.trunc(options.crossrefConcurrency ?? CROSSREF_BATCH_CONCURRENCY));
	const europePmcBatchSize = Math.max(1, Math.trunc(options.europePmcBatchSize ?? EUROPE_PMC_BATCH_CHUNK_SIZE));
	const doiLessConcurrency = Math.max(1, Math.trunc(options.doiLessConcurrency ?? DOI_LESS_CONCURRENCY));
	const biomedicalDoiSet = options.biomedicalDois
		? new Set([...options.biomedicalDois].map((d) => normalizeIntegrityDoi(d) ?? stringValue(d)?.toLowerCase()).filter(Boolean))
		: undefined;
	const allowDownload = !offlineOnly && (options.allowRetractionWatchDownload ?? (process.env[RETRACTION_WATCH_ENV] === "1"));
	const notes = [];
	const signal = options.signal, onProgress = typeof options.onProgress === "function" ? options.onProgress : undefined;
	const throwIfAborted = () => { if (!signal?.aborted) return; const e = signal.reason instanceof Error ? signal.reason : new Error("Doğrulama iptal edildi."); e.name = "AbortError"; throw e; };
	throwIfAborted();
	const rw = await loadRetractionWatch({ cachePath: options.cachePath, offlineOnly, allowDownload, requireOptIn: false, fetchFn, timeoutMs });
	if (rw.note) notes.push(rw.note);

	const prepared = list.map((entry, idx) => {
		const rec = recordValue(entry), rawDoi = extractEntryRawDoi(rec);
		return {
			idx, citekey: stringValue(rec.citekey), title: stringValue(rec.title), rawDoi,
			doi: rawDoi ? normalizeIntegrityDoi(rawDoi) : undefined, entry: rec,
			metadataRetracted: rec.retracted === true || rec.isRetracted === true,
		};
	});
	const entriesByDoi = new Map(), metadataRetractedDois = new Set();
	for (const item of prepared) {
		if (!item.doi) continue;
		const bucket = entriesByDoi.get(item.doi);
		if (bucket) bucket.push(item.entry); else entriesByDoi.set(item.doi, [item.entry]);
		if (item.metadataRetracted) metadataRetractedDois.add(item.doi);
	}

	const uniqueDois = [...entriesByDoi.keys()];
	const crossrefMap = new Map(), europePmcMap = new Map(), doiLessMap = new Map();
	let crossrefErrors = 0, europePmcErrors = 0;

	if (!offlineOnly) {
		const crossrefDois = [];
		const dataCiteDois = [];
		for (const doi of uniqueDois) {
			if (isNonCrossrefDoiPrefix(doi)) dataCiteDois.push(doi);
			else crossrefDois.push(doi);
		}
		const europePmcDois = checkEuropePmc ? uniqueDois.filter((doi) => shouldQueryEuropePmcForDoi(doi, entriesByDoi.get(doi) ?? [], biomedicalDoiSet)) : [];
		const doiLessItems = checkDoiLess ? prepared.filter((item) => !item.doi && item.title) : [];

		const totalNetworkItems = crossrefDois.length + dataCiteDois.length + doiLessItems.length;
		let completedNetworkItems = 0;
		const tickProgress = (current) => { completedNetworkItems += 1; onProgress?.({ completed: Math.min(completedNetworkItems, totalNetworkItems), total: totalNetworkItems, current }); };

		const tryOpenAlexFallback = async (failedDois, originalError) => {
			let openAlexMap = new Map();
			try {
				openAlexMap = await fetchOpenAlexDoiBatch(failedDois, { fetchFn, mailto, timeoutMs, signal });
			} catch {
				// OpenAlex yedeği başarısız olursa Crossref hatasını koru.
			}
			for (const doi of failedDois) {
				const oaMsg = openAlexMap.get(doi);
				if (oaMsg) {
					crossrefMap.set(doi, { state: "found", message: oaMsg, registry: "openalex" });
				} else {
					crossrefErrors += 1;
					crossrefMap.set(doi, { state: "error", error: originalError, registry: "crossref" });
				}
			}
		};

		const resolveCrossrefNotFoundFallback = async (missingDois) => {
			if (!missingDois.length) return;
			const stillMissing = [];
			await runWithConcurrency(missingDois, DATACITE_CONCURRENCY, async (doi) => {
				throwIfAborted();
				try {
					const dcMsg = await fetchDataCiteDoiRecord(doi, { fetchFn, mailto, timeoutMs, signal });
					if (dcMsg) {
						crossrefMap.set(doi, { state: "found", message: dcMsg, registry: "datacite" });
						return;
					}
				} catch {
					// DataCite yedeği başarısız olursa OpenAlex yedeğini dene.
				}
				stillMissing.push(doi);
			});
			if (!stillMissing.length) return;
			try {
				const oaMap = await fetchOpenAlexDoiBatch(stillMissing, { fetchFn, mailto, timeoutMs, signal });
				for (const doi of stillMissing) {
					const oaMsg = oaMap.get(doi);
					if (oaMsg) crossrefMap.set(doi, { state: "found", message: oaMsg, registry: "openalex" });
				}
			} catch {
				// OpenAlex yedeği başarısız olursa Crossref not_found sonucunu koru.
			}
		};

		const runCrossref = async () => {
			if (!crossrefDois.length) return;
			if (crossrefDois.length === 1) {
				throwIfAborted();
				const doi = crossrefDois[0];
				try {
					const message = await fetchCrossrefMessage(doi, { fetchFn, mailto, timeoutMs, pacer: options.pacer, signal });
					if (message) {
						crossrefMap.set(doi, { state: "found", message, registry: "crossref" });
					} else {
						crossrefMap.set(doi, { state: "not_found", registry: "crossref" });
						await resolveCrossrefNotFoundFallback([doi]);
					}
				} catch (error) {
					await tryOpenAlexFallback([doi], errMsg(error));
				}
				tickProgress(doi);
				return;
			}
			const notFoundDois = [];
			await runWithConcurrency(chunkArray(crossrefDois, crossrefBatchSize), crossrefConcurrency, async (chunk) => {
				throwIfAborted();
				try {
					const batchMap = await fetchCrossrefBatch(chunk, { fetchFn, mailto, timeoutMs, pacer: options.pacer, signal });
					for (const doi of chunk) {
						const message = batchMap.get(doi);
						if (message) {
							crossrefMap.set(doi, { state: "found", message, registry: "crossref" });
						} else {
							crossrefMap.set(doi, { state: "not_found", registry: "crossref" });
							notFoundDois.push(doi);
						}
						tickProgress(doi);
					}
				} catch (error) {
					await tryOpenAlexFallback(chunk, errMsg(error));
					for (const doi of chunk) tickProgress(doi);
				}
			});
			if (notFoundDois.length) await resolveCrossrefNotFoundFallback(notFoundDois);
		};

		const runDataCite = async () => {
			if (!dataCiteDois.length) return;
			await runWithConcurrency(dataCiteDois, DATACITE_CONCURRENCY, async (doi) => {
				throwIfAborted();
				try {
					const message = await fetchDataCiteDoiRecord(doi, { fetchFn, mailto, timeoutMs, signal });
					crossrefMap.set(doi, message ? { state: "found", message, registry: "datacite" } : { state: "not_found", registry: "datacite" });
				} catch (error) {
					crossrefMap.set(doi, { state: "error", error: errMsg(error), registry: "datacite" });
				}
				tickProgress(doi);
			});
		};

		const runEuropePmc = async () => {
			if (!checkEuropePmc || !europePmcDois.length) return;
			const chunks = chunkArray(europePmcDois, europePmcBatchSize);
			await runWithConcurrency(chunks, EUROPE_PMC_BATCH_CONCURRENCY, async (chunk) => {
				throwIfAborted();
				try {
					const batchMap = await runPaced(options.pacer, 150, () => fetchEuropePmcBatch(chunk, { fetchFn, timeoutMs: europePmcTimeoutMs, synonym: "FALSE", signal }));
					for (const doi of chunk) europePmcMap.set(doi, { state: "ok", result: batchMap.get(doi) });
				} catch (error) {
					const msg = errMsg(error);
					for (const doi of chunk) { europePmcErrors += 1; europePmcMap.set(doi, { state: "error", error: msg }); }
				}
			});
		};

		const runDoiLess = async () => {
			if (!doiLessItems.length) return;
			await runWithConcurrency(doiLessItems, doiLessConcurrency, async (item) => {
				throwIfAborted();
				const res = await verifyDoiLessReference(item.entry, { fetchFn, mailto, timeoutMs, pacer: options.pacer, signal });
				doiLessMap.set(item.idx, res);
				tickProgress(item.title ?? item.citekey);
			});
		};

		await Promise.all([runCrossref(), runDataCite(), runEuropePmc(), runDoiLess()]);
		if (crossrefErrors > 0) {
			notes.push(rw.loaded
				? `Crossref erişim hatası nedeniyle ${crossrefErrors} DOI için yerel Retraction Watch önbelleğine düşüldü.`
				: `Crossref erişim hatası nedeniyle ${crossrefErrors} DOI doğrulanamadı.`);
		}
		if (europePmcErrors > 0) {
			notes.push(`Europe PMC erişim/zaman aşımı nedeniyle ${europePmcErrors} DOI için Crossref/Retraction Watch sonuçları korundu.`);
		}
	}

	const summary = {
		total: prepared.length, verified: 0, retracted: 0, concern: 0, corrected: 0,
		notFound: 0, unverified: 0, metadataMismatch: 0, journalWarnings: 0,
	};
	const summaryKey = {
		verified: "verified", retracted: "retracted", concern: "concern", corrected: "corrected",
		not_found: "notFound", unverified: "unverified", metadata_mismatch: "metadataMismatch",
	};
	const results = [];
	const journalLookupCache = new Map();
	const journalOpts = { offlineOnly, checkJournalStatus, fetchFn, mailto, timeoutMs, pacer: options.pacer, signal, lookupCache: journalLookupCache };
	const journalResultsByIdx = new Map();
	if (checkJournals) {
		const journalTasks = [];
		for (const item of prepared) {
			if (!item.doi) {
				if (item.entry.issn || item.entry.ISSN || (checkJournalStatus && !offlineOnly && (item.entry.venue || item.entry.journal))) {
					journalTasks.push({ idx: item.idx, entry: item.entry, message: undefined, opts: journalOpts });
				}
			} else {
				const cr = crossrefMap.get(item.doi);
				if (cr?.message || item.entry.issn || item.entry.ISSN) {
					journalTasks.push({ idx: item.idx, entry: item.entry, message: cr?.message, opts: { ...journalOpts, registry: cr?.registry, doi: item.doi } });
				}
			}
		}
		if (journalTasks.length > 0) {
			const concurrency = !offlineOnly && checkJournalStatus ? JOURNAL_VALIDATION_CONCURRENCY : 1;
			await runWithConcurrency(journalTasks, concurrency, async (task) => {
				throwIfAborted();
				journalResultsByIdx.set(task.idx, await validateEntryJournal(task.entry, task.message, task.opts));
			});
		}
	}

	const addMetaRetractionNotice = (notices) => {
		if (!notices.some((n) => noticeStatus(n.type) === "retracted")) notices.push({ type: "retraction", label: "Retracted (metadata)", source: "metadata" });
	};
	for (const item of prepared) {
		if (!item.doi) {
			const fuzzy = doiLessMap.get(item.idx), notices = [], journalCheck = journalResultsByIdx.get(item.idx);
			if (journalCheck && !journalCheck.ok) {
				summary.journalWarnings += 1;
				for (const issue of journalCheck.issues) notices.push({ type: issue.code, label: issue.message, source: "journal-validation" });
			}
			let status = fuzzy ? fuzzy.status : "unverified";
			let reason = fuzzy ? fuzzy.reason : (item.rawDoi ? "Geçersiz DOI biçimi." : "DOI eksik.");
			const sourcesChecked = fuzzy ? [...fuzzy.sourcesChecked] : [];
			const resolvedDoi = fuzzy?.resolvedDoi ? (normalizeIntegrityDoi(fuzzy.resolvedDoi) ?? fuzzy.resolvedDoi.toLowerCase()) : undefined;
			const preserveMismatch = () => {
				if (status === "metadata_mismatch" && fuzzy?.reason && !notices.some((n) => n.type === "metadata_mismatch")) {
					notices.push({ type: "metadata_mismatch", label: fuzzy.reason, source: fuzzy.matchedSource ?? "fuzzy_metadata" });
				}
			};
			let retractionWatch;
			if (resolvedDoi && rw.loaded) {
				if (!sourcesChecked.includes("retraction-watch")) sourcesChecked.push("retraction-watch");
				const built = buildDoiIntegrityResult(resolvedDoi, undefined, undefined, rw.index);
				retractionWatch = built.result.retractionWatch;
				const mappedWatch = mapToLibraryStatus(built.result.status, false, "found");
				if (mappedWatch === "retracted" || mappedWatch === "concern" || mappedWatch === "corrected") {
					notices.push(...built.result.notices);
					preserveMismatch();
					if (getIntegrityRank(mappedWatch) > getIntegrityRank(status)) status = mappedWatch;
					reason = reason || `Çözümlenen DOI (${resolvedDoi}) yerel Retraction Watch önbelleği ile eşleşti.`;
				}
			}
			if (item.metadataRetracted && status !== "retracted") {
				preserveMismatch();
				status = "retracted";
				addMetaRetractionNotice(notices);
				reason = fuzzy ? (reason || "Kaynak üstverisinde geri çekilmiş (retracted) olarak işaretli.") : `${reason} Kaynak üstverisinde geri çekilmiş (retracted) olarak işaretli.`;
			}
			summary[summaryKey[status]] += 1;
			results.push({
				...(item.citekey ? { citekey: item.citekey } : {}), ...(item.title ? { title: item.title } : {}),
				...(item.rawDoi ? { rawDoi: item.rawDoi } : {}), status, isRetracted: status === "retracted", notices, sourcesChecked,
				...(retractionWatch ? { retractionWatch } : {}), ...(fuzzy?.matchMethod ? { matchMethod: fuzzy.matchMethod } : {}),
				...(fuzzy?.confidence !== undefined ? { confidence: fuzzy.confidence } : {}),
				...(resolvedDoi ? { resolvedDoi, url: `https://doi.org/${resolvedDoi}` } : {}),
				...(fuzzy?.matchedTitle ? { matchedTitle: fuzzy.matchedTitle } : {}),
				...(fuzzy?.matchedAuthors?.length ? { matchedAuthors: fuzzy.matchedAuthors } : {}),
				...(fuzzy?.matchedYear !== undefined ? { matchedYear: fuzzy.matchedYear } : {}),
				...(fuzzy?.suspectedHallucination ? { suspectedHallucination: true } : {}),
				...(journalCheck ? { journalCheck } : {}), ...(reason ? { reason } : {}), ...(fuzzy?.error ? { error: fuzzy.error } : {}),
			});
			continue;
		}

		const cr = crossrefMap.get(item.doi), epmc = europePmcMap.get(item.doi);
		const built = buildDoiIntegrityResult(item.doi, cr?.message, epmc?.result, rw.index);
		const notices = [...built.result.notices];
		let effectiveBuiltStatus = built.result.status;
		if (metadataRetractedDois.has(item.doi) && effectiveBuiltStatus !== "retracted") {
			effectiveBuiltStatus = "retracted";
			addMetaRetractionNotice(notices);
		}
		let status = mapToLibraryStatus(effectiveBuiltStatus, offlineOnly, cr?.state);
		let reason = buildReferenceReason(status, offlineOnly, cr?.state, rw.loaded, cr?.registry);
		let metadataMatch;
		if (checkMetadataMatch && cr?.state === "found" && cr.message) {
			const matchRes = verifyDoiMetadataMatch(item.entry, cr.message, { registry: cr.registry });
			if (!matchRes.skipped) {
				metadataMatch = matchRes;
				if (!matchRes.matched) {
					if (status === "verified") {
						status = "metadata_mismatch";
						reason = matchRes.reason;
					} else {
						notices.push({ type: "metadata_mismatch", label: matchRes.reason, source: cr.registry ?? "crossref" });
					}
				}
			}
		}
		let journalCheck;
		const jRes = journalResultsByIdx.get(item.idx);
		if (jRes && (!jRes.ok || jRes.claimedVenue || jRes.rawIssn || jRes.crossrefJournal)) {
			journalCheck = jRes;
			if (!jRes.ok) {
				summary.journalWarnings += 1;
				for (const issue of jRes.issues) notices.push({ type: issue.code, label: issue.message, source: "journal-validation" });
			}
		}
		summary[summaryKey[status]] += 1;
		const sourcesChecked = [
			...(!offlineOnly && cr && cr.state !== "error" && cr.state !== "skipped" ? [cr.registry ?? "crossref"] : []),
			...(rw.loaded ? ["retraction-watch"] : []),
			...(!offlineOnly && checkEuropePmc && epmc?.state === "ok" ? ["europepmc"] : []),
		];
		const crossrefTitle = stringValue(arrayValue(recordValue(cr?.message).title)[0]);
		results.push({
			...(item.citekey ? { citekey: item.citekey } : {}), ...(item.title ? { title: item.title } : {}),
			doi: item.doi, status, isRetracted: status === "retracted", notices, sourcesChecked, url: built.result.url,
			...(crossrefTitle ? { crossrefTitle } : {}), ...(built.result.retractionWatch ? { retractionWatch: built.result.retractionWatch } : {}),
			...(built.result.europePmc ? { europePmc: built.result.europePmc } : {}),
			...(metadataMatch ? { metadataMatch } : {}), ...(journalCheck ? { journalCheck } : {}),
			...(reason ? { reason } : {}), ...(cr?.error ? { error: cr.error } : {}),
		});
	}
	return { summary, results, notes, retractionWatchLoaded: rw.loaded, retractionWatchCount: rw.count };
}

/** `verifyReferencesIntegrity` çıktısından CLI/rapor için temiz Türkçe özet metni üretir. */
export function formatIntegrityReportTurkish(report) {
	return formatIntegrityReportMarkdown(report);
}
