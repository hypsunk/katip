import { createHash } from "node:crypto";
import { normalizeDoi, normalizePmid } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import {
	dbFetch,
	parseRetryAfterMs,
	REQUEST_TIMEOUT_MS,
	requestSignal,
	ScienceDatabaseRequestError,
} from "./science-database-http.js";
import { normalizeOrcidId } from "./orcid-id.js";

// Dimensions API çift kipli bağdaştırıcı:
// 1) DOI sorguları anahtarsız Dimensions Metrics API (`metrics-api.dimensions.ai/doi/<doi>`)
//    üzerinden atıf, güncel atıf, RCR ve FCR metriklerini döndürür.
// 2) Konu/DSL sorguları `DIMENSIONS_API_KEY` ile JWT belirteci alıp DSL v2
//    (`app.dimensions.ai/api/dsl/v2`) üzerinden yayın arar.

export type DimensionsScienceDatabaseSource = "dimensions";

export type DimensionsSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const DIMENSIONS_API_KEY_ENV = "DIMENSIONS_API_KEY";
export const DIMENSIONS_METRICS_BASE = "https://metrics-api.dimensions.ai/doi";
export const DIMENSIONS_AUTH_URL = "https://app.dimensions.ai/api/auth.json";
export const DIMENSIONS_DSL_URL = "https://app.dimensions.ai/api/dsl/v2";
export const DIMENSIONS_DOCS = "https://docs.dimensions.ai/dsl/";
export const DIMENSIONS_METRICS_DOCS = "https://metrics-api.dimensions.ai/";
export const DIMENSIONS_MIN_GAP_MS = 400;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MAX_AUTHORS = 25;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);
const JWT_CACHE_TTL_MS = 50 * 60 * 1_000;

const DSL_RETURN_FIELDS = [
	"id",
	"doi",
	"pmid",
	"title",
	"authors",
	"year",
	"date",
	"journal",
	"times_cited",
	"recent_citations",
	"relative_citation_ratio",
	"field_citation_ratio",
	"open_access",
	"linkout",
	"abstract",
].join("+");

type InFlightJwt = {
	controller: AbortController;
	promise: Promise<string>;
	waiters: number;
};

const metricsPacer = createRequestPacer();
const appPacer = createRequestPacer();
const jwtCache = new Map<string, { expiresAt: number; token: string }>();
const jwtInFlight = new Map<string, InFlightJwt>();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setDimensionsTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number } = {}): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export function clearDimensionsAuthCacheForTests(): void {
	jwtCache.clear();
	jwtInFlight.clear();
}

export function isDimensionsScienceDatabaseSource(source: string): source is DimensionsScienceDatabaseSource {
	return source === "dimensions";
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

function safeAbstractChars(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_ABSTRACT_CHARS;
	return Math.max(0, Math.min(Math.floor(value), 20_000));
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = stripXmlTagsPreservingInequalities(raw).replace(/\s+/g, " ").trim();
	return stripped || undefined;
}

function truncateText(text: string | undefined, maxChars: number): string | undefined {
	if (!text) return undefined;
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const cut = text.slice(0, maxChars);
	const space = cut.lastIndexOf(" ");
	return `${(space > maxChars * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function httpUrl(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
	} catch {
		return undefined;
	}
}

function doiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function apiKeyCacheId(apiKey: string): string {
	return createHash("sha256").update(apiKey).digest("hex");
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const pending = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		pending.reject(abortError(signal!));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		pending.resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return pending.promise;
}

type ParsedDimensionsQuery =
	| { doi: string; mode: "metrics" }
	| { mode: "dsl"; searchText: string; yearFrom?: number; yearTo?: number };

function parseDimensionsQuery(rawQuery: string): ParsedDimensionsQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("Dimensions araması için boş olmayan bir DOI veya konu sorgusu gerekir.");
	}
	const doi = normalizeDoi(trimmed);
	if (doi) return { mode: "metrics", doi };

	let yearFrom: number | undefined;
	let yearTo: number | undefined;
	const searchText = trimmed
		.replace(/(?:^|\s)(year_from|year_to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
			const parsed = Number.parseInt(year, 10);
			if (kind.toLowerCase() === "year_from") yearFrom = parsed;
			else yearTo = parsed;
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
		throw new Error("Dimensions aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!searchText) {
		throw new Error("Dimensions araması için aranacak bir konu, başlık veya DOI girin.");
	}
	return {
		mode: "dsl",
		searchText,
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
	};
}

function escapeDslQuoted(text: string): string {
	return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildDslQuery(
	parsed: Extract<ParsedDimensionsQuery, { mode: "dsl" }>,
	limit: number,
	offset: number,
	sort: "pub_date" | "relevance",
): string {
	const whereClauses: string[] = [];
	if (parsed.yearFrom !== undefined) whereClauses.push(`year >= ${parsed.yearFrom}`);
	if (parsed.yearTo !== undefined) whereClauses.push(`year <= ${parsed.yearTo}`);
	const wherePart = whereClauses.length ? ` where ${whereClauses.join(" and ")}` : "";
	const sortPart = sort === "pub_date" ? " sort by date desc" : "";
	const skipPart = offset > 0 ? ` skip ${offset}` : "";
	return `search publications for "${escapeDslQuoted(parsed.searchText)}"${wherePart} return publications[${DSL_RETURN_FIELDS}]${sortPart} limit ${limit}${skipPart}`;
}

async function runDimensionsRequest(
	url: URL,
	init: RequestInit,
	options: { allowNotFound?: boolean; label: string; signal?: AbortSignal },
): Promise<{ notFound: boolean; payload: Record<string, unknown> }> {
	const pacer = url.hostname === "metrics-api.dimensions.ai" ? metricsPacer : appPacer;
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
		const outcome = await pacer(DIMENSIONS_MIN_GAP_MS, async () => {
			if (options.signal?.aborted) throw abortError(options.signal);
			try {
				const response = await dbFetch(url, {
					...init,
					signal: requestSignal(options.signal, timeoutMs),
				});
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel();
					return { kind: "not_found" as const };
				}
				if (!response.ok) {
					const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel();
					if (response.status === 401 || response.status === 403) {
						throw new ScienceDatabaseRequestError(
							`Dimensions API yetkilendirme başarısız (HTTP ${response.status}). ${DIMENSIONS_API_KEY_ENV} anahtarının geçerli olduğunu kontrol edin.`,
							response.status,
						);
					}
					if (RETRY_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
						const waitMs = retryAfterMs ?? retryDelayMs * (attempt + 1);
						if (waitMs <= MAX_SERVER_RETRY_MS) {
							return { kind: "retry" as const, waitMs };
						}
						throw new ScienceDatabaseRequestError(
							`${options.label} hız sınırı aşıldı (HTTP ${response.status}); yaklaşık ${Math.ceil(waitMs / 1000)} saniye sonra yeniden deneyin.`,
							response.status,
							waitMs,
						);
					}
					if (response.status === 429) {
						throw new ScienceDatabaseRequestError(
							`${options.label} hız sınırı aşıldı (HTTP 429); kısa bir süre sonra yeniden deneyin.`,
							429,
							retryAfterMs,
						);
					}
					throw new ScienceDatabaseRequestError(
						`${options.label} isteği başarısız: ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
						response.status,
						retryAfterMs,
					);
				}
				const text = await response.text();
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				if (contentType.includes("html") || text.trimStart().startsWith("<")) {
					throw new ScienceDatabaseRequestError(
						`${options.label} JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
						response.status,
					);
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					throw new ScienceDatabaseRequestError(`${options.label} geçerli JSON döndürmedi.`, response.status);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					throw new ScienceDatabaseRequestError(`${options.label} beklenmeyen JSON kök yapısı döndürdü.`, response.status);
				}
				return { kind: "ok" as const, payload: parsed as Record<string, unknown> };
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (error instanceof ScienceDatabaseRequestError) throw error;
				if (isAbortError(error)) {
					throw new ScienceDatabaseRequestError(
						`${options.label} isteği ${Math.round(timeoutMs / 1000)} saniye içinde zaman aşımına uğradı.`,
						408,
					);
				}
				throw error;
			}
		});

		if (outcome.kind === "not_found") return { notFound: true, payload: {} };
		if (outcome.kind === "ok") return { notFound: false, payload: outcome.payload };
		await sleepAbortable(outcome.waitMs, options.signal);
	}
	throw new ScienceDatabaseRequestError(`${options.label} yeniden denemelere rağmen yanıt vermedi.`, 503);
}

async function getDimensionsJwt(apiKey: string, signal?: AbortSignal, forceRefresh = false): Promise<string> {
	if (signal?.aborted) throw abortError(signal);
	const cacheId = apiKeyCacheId(apiKey);
	const cached = !forceRefresh ? jwtCache.get(cacheId) : undefined;
	if (cached && cached.expiresAt > Date.now()) {
		return cached.token;
	}
	let entry = !forceRefresh ? jwtInFlight.get(cacheId) : undefined;
	if (entry?.controller.signal.aborted) entry = undefined;
	if (!entry) {
		const controller = new AbortController();
		const created: InFlightJwt = {
			controller,
			waiters: 0,
			promise: (async () => {
				const fetched = await runDimensionsRequest(
					new URL(DIMENSIONS_AUTH_URL),
					{
						method: "POST",
						headers: {
							accept: "application/json",
							"content-type": "application/json",
							"user-agent": USER_AGENT,
						},
						body: JSON.stringify({ key: apiKey }),
					},
					{ label: "Dimensions Auth", signal: controller.signal },
				);
				const token = stringValue(fetched.payload.token);
				if (!token) {
					throw new ScienceDatabaseRequestError("Dimensions Auth yanıtında JWT belirteci bulunamadı.", 502);
				}
				jwtCache.set(cacheId, { token, expiresAt: Date.now() + JWT_CACHE_TTL_MS });
				return token;
			})().finally(() => {
				if (jwtInFlight.get(cacheId) === created) jwtInFlight.delete(cacheId);
			}),
		};
		// Avoid unhandledRejection if all waiters abort before the shared fetch settles.
		created.promise.catch(() => {});
		jwtInFlight.set(cacheId, created);
		entry = created;
	}
	entry.waiters += 1;
	if (!signal) {
		try {
			return await entry.promise;
		} finally {
			entry.waiters -= 1;
		}
	}
	return await new Promise<string>((resolve, reject) => {
		let settled = false;
		const release = (): void => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			entry!.waiters -= 1;
		};
		const onAbort = (): void => {
			release();
			if (entry!.waiters <= 0) {
				if (jwtInFlight.get(cacheId) === entry) jwtInFlight.delete(cacheId);
				entry!.controller.abort(signal.reason);
			}
			reject(abortError(signal));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		entry!.promise.then(
			(token) => { if (!settled) { release(); resolve(token); } },
			(error) => { if (!settled) { release(); reject(error); } },
		);
	});
}

function normalizeMetricsRow(doi: string, payload: Record<string, unknown>): Record<string, unknown> {
	const normalizedDoi = normalizeDoi(payload.doi) ?? doi;
	const dimensionsId = stringValue(payload.id);
	const citationCount = numberValue(payload.times_cited);
	const recentCitations = numberValue(payload.recent_citations);
	const rcr = numberValue(payload.relative_citation_ratio);
	const fcr = numberValue(payload.field_citation_ratio);
	const doiUrl = `https://doi.org/${normalizedDoi}`;
	const url = dimensionsId
		? `https://app.dimensions.ai/details/publication/${encodeURIComponent(dimensionsId)}`
		: `https://badge.dimensions.ai/details/doi/${doiPath(normalizedDoi)}`;

	return {
		id: dimensionsId ? `dimensions:${dimensionsId}` : `dimensions:doi:${normalizedDoi}`,
		...(dimensionsId ? { dimensionsId } : {}),
		doi: normalizedDoi,
		doiUrl,
		url,
		...(citationCount !== undefined ? { citationCount } : {}),
		...(recentCitations !== undefined ? { recentCitations } : {}),
		...(rcr !== undefined ? { rcr } : {}),
		...(fcr !== undefined ? { fcr } : {}),
	};
}

function extractDimensionsAuthors(rawAuthors: unknown): {
	authorProfiles: Array<{ name: string; orcid?: string; orcidUrl?: string }>;
	authors: string[];
} {
	const authors: string[] = [];
	const authorProfiles: Array<{ name: string; orcid?: string; orcidUrl?: string }> = [];
	for (const entry of arrayValue(rawAuthors)) {
		if (authors.length >= MAX_AUTHORS) break;
		const rec = recordValue(entry);
		const name = cleanText(
			stringValue(rec.name)
			?? ([stringValue(rec.first_name), stringValue(rec.last_name)].filter(Boolean).join(" ").trim() || undefined),
		);
		if (!name) continue;
		const orcidCandidates = Array.isArray(rec.orcid) ? rec.orcid : [rec.orcid];
		let orcid: string | undefined;
		for (const candidate of orcidCandidates) {
			const normalized = normalizeOrcidId(stringValue(candidate));
			if (normalized) {
				orcid = normalized;
				break;
			}
		}
		const existingIdx = authors.indexOf(name);
		if (existingIdx >= 0) {
			if (orcid && !authorProfiles[existingIdx]?.orcid) {
				authorProfiles[existingIdx] = { name, orcid, orcidUrl: `https://orcid.org/${orcid}` };
			}
			continue;
		}
		authors.push(name);
		authorProfiles.push({
			name,
			...(orcid ? { orcid, orcidUrl: `https://orcid.org/${orcid}` } : {}),
		});
	}
	return { authors, authorProfiles };
}

function normalizeDslPublication(item: unknown, abstractChars: number): Record<string, unknown> | undefined {
	const rec = recordValue(item);
	const dimensionsId = stringValue(rec.id);
	const title = cleanText(stringValue(rec.title));
	if (!dimensionsId && !title) return undefined;

	const doi = normalizeDoi(rec.doi);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const pmid = normalizePmid(rec.pmid);
	const { authors, authorProfiles } = extractDimensionsAuthors(rec.authors);
	const year = numberValue(rec.year);
	const publicationDate = stringValue(rec.date);
	const venue = cleanText(stringValue(recordValue(rec.journal).title));
	const citationCount = numberValue(rec.times_cited);
	const recentCitations = numberValue(rec.recent_citations);
	const rcr = numberValue(rec.relative_citation_ratio);
	const fcr = numberValue(rec.field_citation_ratio);

	const oaTags = arrayValue(rec.open_access)
		.map((v) => stringValue(v)?.toLowerCase())
		.filter((v): v is string => v !== undefined);
	const isOpenAccess = oaTags.some((tag) => tag !== "closed");
	const specificOa = oaTags.find((tag) => tag !== "oa_all" && tag !== "closed");
	const oaStatus = specificOa ?? (isOpenAccess ? "open" : oaTags.includes("closed") ? "closed" : undefined);

	const linkout = httpUrl(rec.linkout);
	const url = dimensionsId
		? `https://app.dimensions.ai/details/publication/${encodeURIComponent(dimensionsId)}`
		: (linkout ?? doiUrl);
	const abstract = truncateText(cleanText(stringValue(rec.abstract)), abstractChars);

	return {
		...(dimensionsId ? { id: `dimensions:${dimensionsId}`, dimensionsId } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(pmid ? { pmid } : {}),
		...(title ? { title } : {}),
		authors,
		...(authorProfiles.length ? { authorProfiles } : {}),
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		...(venue ? { venue } : {}),
		...(citationCount !== undefined ? { citationCount } : {}),
		...(recentCitations !== undefined ? { recentCitations } : {}),
		...(rcr !== undefined ? { rcr } : {}),
		...(fcr !== undefined ? { fcr } : {}),
		...(oaTags.length ? { isOpenAccess, ...(oaStatus ? { oaStatus } : {}) } : {}),
		...(url ? { url } : {}),
		...(abstract ? { abstract } : {}),
	};
}

export async function searchDimensions(params: DimensionsSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseDimensionsQuery(params.query);

	if (parsed.mode === "metrics") {
		const url = new URL(`${DIMENSIONS_METRICS_BASE}/${doiPath(parsed.doi)}`);
		const fetched = await runDimensionsRequest(
			url,
			{
				method: "GET",
				headers: {
					accept: "application/json",
					"user-agent": USER_AGENT,
				},
			},
			{ allowNotFound: true, label: "Dimensions Metrics API", signal: params.signal },
		);
		if (fetched.notFound) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "dimensions",
				mode: "metrics",
				query: parsed.doi,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.doi],
				note: "Dimensions Metrics API bu DOI için atıf metriği bulamadı.",
				provenance: { docs: DIMENSIONS_METRICS_DOCS, endpoints: [url.toString()] },
			};
		}
		const row = normalizeMetricsRow(parsed.doi, fetched.payload);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "dimensions",
			mode: "metrics",
			query: parsed.doi,
			totalCount: 1,
			returned: 1,
			results: [row],
			provenance: { docs: DIMENSIONS_METRICS_DOCS, endpoints: [url.toString()] },
		};
	}

	const apiKey = readDatabaseEnv(DIMENSIONS_API_KEY_ENV);
	if (!apiKey) {
		throw new Error(
			`Dimensions konu araması için ${DIMENSIONS_API_KEY_ENV} ortam değişkeni gerekir. DOI etki metrikleri (ör. 10.1038/nature12373) anahtarsız olarak Dimensions Metrics API ile her zaman çalışır.`,
		);
	}

	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";
	const dslQuery = buildDslQuery(parsed, limit, offset, sort);

	let token = await getDimensionsJwt(apiKey, params.signal, false);
	let fetched: { notFound: boolean; payload: Record<string, unknown> };
	try {
		fetched = await runDimensionsRequest(
			new URL(DIMENSIONS_DSL_URL),
			{
				method: "POST",
				headers: {
					accept: "application/json",
					authorization: `JWT ${token}`,
					"content-type": "text/plain; charset=utf-8",
					"user-agent": USER_AGENT,
				},
				body: dslQuery,
			},
			{ label: "Dimensions DSL v2", signal: params.signal },
		);
	} catch (error) {
		if (error instanceof ScienceDatabaseRequestError && (error.status === 401 || error.status === 403)) {
			jwtCache.delete(apiKeyCacheId(apiKey));
			token = await getDimensionsJwt(apiKey, params.signal, true);
			fetched = await runDimensionsRequest(
				new URL(DIMENSIONS_DSL_URL),
				{
					method: "POST",
					headers: {
						accept: "application/json",
						authorization: `JWT ${token}`,
						"content-type": "text/plain; charset=utf-8",
						"user-agent": USER_AGENT,
					},
					body: dslQuery,
				},
				{ label: "Dimensions DSL v2", signal: params.signal },
			);
		} else {
			throw error;
		}
	}

	const results = arrayValue(fetched.payload.publications)
		.map((item) => normalizeDslPublication(item, abstractChars))
		.filter((row): row is Record<string, unknown> => row !== undefined)
		.slice(0, limit);
	const totalCount = numberValue(recordValue(fetched.payload._stats).total_count) ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "dimensions",
		mode: "dsl",
		query: parsed.searchText,
		sort,
		totalCount,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [parsed.searchText], note: "Dimensions DSL bu sorgu için yayın döndürmedi." }),
		provenance: {
			docs: DIMENSIONS_DOCS,
			endpoints: [DIMENSIONS_DSL_URL],
		},
	};
}
