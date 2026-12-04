import { normalizeArxivId, normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

// CORE (core.ac.uk) v3 arama ve çalışma API'si. Anahtarsız anonim erişim vardır;
// CORE_API_KEY verilirse yalnızca Authorization üstbilgisinde kullanılır ve hiçbir
// çıktıya yazılmaz. Konu, DOI, doğrudan CORE çalışma kimliği (`core:<id>`), yerel
// sayfalama (`offset`), tarih sıralaması (`sort=pub_date`) ve yıl/dil/tür süzgeçleri
// (`year_from=`, `year_to=`, `language=`, `type=`) desteklenir.

export type CoreSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const CORE_SEARCH_URL = "https://api.core.ac.uk/v3/search/works/";
export const CORE_WORK_BASE = "https://api.core.ac.uk/v3/works/";
export const CORE_DOCS = "https://core.ac.uk/services/api";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MAX_AUTHORS = 12;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);
const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

// CORE ücretsiz katmanı 10 saniyede 5 tekil istek kabul eder; bu yüzden istekler
// en az 2.100 ms aralıkla başlar.
export const CORE_MIN_GAP_MS = 2_100;
const corePacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setCoreTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

type ParsedCoreQuery =
	| { mode: "id"; workId: string }
	| { doi: string; mode: "doi" }
	| {
		documentType?: string;
		language?: string;
		mode: "query";
		searchText: string;
		yearFrom?: number;
		yearTo?: number;
	};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arrayValue(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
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
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeOffset(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

function safeAbstractChars(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_ABSTRACT_CHARS;
	return Math.max(0, Math.min(Math.floor(value), 20_000));
}

function cleanText(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	return clean || undefined;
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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
	}
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

export function parseCoreWorkId(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const prefixed = trimmed.match(/^(?:core(?:_id)?|work)\s*:\s*(\d{3,15})$/i);
	if (prefixed?.[1]) return prefixed[1];
	const webUrl = trimmed.match(/^https?:\/\/(?:www\.)?core\.ac\.uk\/(?:works|display|reader)\/(\d{3,15})(?:[/?#].*)?$/i);
	if (webUrl?.[1]) return webUrl[1];
	const apiUrl = trimmed.match(/^https?:\/\/api\.core\.ac\.uk\/v3\/works\/(\d{3,15})(?:[/?#].*)?$/i);
	if (apiUrl?.[1]) return apiUrl[1];
	return undefined;
}

function parseCoreQuery(rawQuery: string): ParsedCoreQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) throw new Error("CORE araması için sorgu boş olamaz.");

	const workId = parseCoreWorkId(trimmed);
	if (workId) return { mode: "id", workId };

	const doi = normalizeDoi(trimmed);
	if (doi) return { mode: "doi", doi };

	let yearFrom: number | undefined;
	let yearTo: number | undefined;
	let language: string | undefined;
	let documentType: string | undefined;

	const searchText = trimmed
		.replace(/(?:^|\s)(year_from|year_to|language|lang|type)=([^\s]+)/gi, (_match, rawKey: string, rawVal: string) => {
			const key = rawKey.toLowerCase();
			const val = rawVal.trim();
			if (key === "year_from" && /^\d{4}$/.test(val)) {
				yearFrom = Number.parseInt(val, 10);
			} else if (key === "year_to" && /^\d{4}$/.test(val)) {
				yearTo = Number.parseInt(val, 10);
			} else if ((key === "language" || key === "lang") && /^[a-z]{2,3}$/i.test(val)) {
				language = val.toLowerCase();
			} else if (key === "type" && /^[a-z0-9_-]{2,40}$/i.test(val)) {
				documentType = val.toLowerCase();
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
		throw new Error("CORE aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!searchText) {
		throw new Error("CORE araması için aranacak bir konu, başlık, DOI veya core:<id> kimliği girin.");
	}
	return {
		mode: "query",
		searchText,
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
		...(language ? { language } : {}),
		...(documentType ? { documentType } : {}),
	};
}

function hasOuterParens(text: string): boolean {
	if (!text.startsWith("(") || !text.endsWith(")")) return false;
	let depth = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === "(") depth += 1;
		else if (text[i] === ")") depth -= 1;
		if (depth === 0 && i < text.length - 1) return false;
	}
	return depth === 0;
}

function escapeLuceneQuoted(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildCoreFilterQuery(parsed: Extract<ParsedCoreQuery, { mode: "query" }>): string {
	const filters: string[] = [];
	if (parsed.yearFrom !== undefined) filters.push(`yearPublished>=${parsed.yearFrom}`);
	if (parsed.yearTo !== undefined) filters.push(`yearPublished<=${parsed.yearTo}`);
	if (parsed.language) filters.push(`language.code:${parsed.language}`);
	if (parsed.documentType) filters.push(`documentType:"${parsed.documentType}"`);
	if (!filters.length) return parsed.searchText;
	const base = /\s/.test(parsed.searchText) && !hasOuterParens(parsed.searchText)
		? `(${parsed.searchText})`
		: parsed.searchText;
	return `${base} AND ${filters.join(" AND ")}`;
}

function coreRequestFailure(status: number, statusText: string, usingApiKey: boolean, retryAfterMs?: number): ScienceDatabaseRequestError {
	const base = `CORE isteği başarısız: ${status}${statusText ? ` ${statusText}` : ""}`;
	if (status === 401 || status === 403) {
		if (usingApiKey) {
			return new ScienceDatabaseRequestError(`${base}. CORE_API_KEY reddedildi; anahtarın geçerli ve etkin olduğunu kontrol edin.`, status, retryAfterMs);
		}
		return new ScienceDatabaseRequestError(`${base}. CORE anonim erişimi reddetti; CORE_API_KEY ayarlayın (https://core.ac.uk/services/api adresinden ücretsiz anahtar alınabilir).`, status, retryAfterMs);
	}
	if (status === 429) {
		return new ScienceDatabaseRequestError(`${base}. CORE hız sınırına takıldı; ${usingApiKey ? "kısa bir süre sonra yeniden deneyin." : "CORE_API_KEY ayarlamak kotayı artırabilir; kısa bir süre sonra yeniden deneyin."}`, status, retryAfterMs);
	}
	return new ScienceDatabaseRequestError(`${base}. CORE servisi yanıt veremedi; daha sonra yeniden deneyin.`, status, retryAfterMs);
}

async function fetchCorePayload(
	url: URL,
	apiKey: string | undefined,
	options: { allowNotFound?: boolean; signal?: AbortSignal } = {},
): Promise<{ notFound: boolean; payload: unknown }> {
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
		const outcome = await corePacer(CORE_MIN_GAP_MS, async () => {
			if (options.signal?.aborted) {
				throw options.signal.reason instanceof Error
					? options.signal.reason
					: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
			}
			const controller = new AbortController();
			const onExternalAbort = () => controller.abort(options.signal?.reason);
			options.signal?.addEventListener("abort", onExternalAbort, { once: true });
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const headers: Record<string, string> = {
					accept: "application/json",
					"user-agent": USER_AGENT,
				};
				if (apiKey) headers.authorization = `Bearer ${apiKey}`;
				const response = await fetch(url, { headers, signal: controller.signal });
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel().catch(() => {});
					return { kind: "not_found" as const };
				}
				if (!response.ok) {
					const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel().catch(() => {});
					if (RETRY_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
						const waitMs = retryAfter ?? retryDelayMs * (attempt + 1);
						if (waitMs <= MAX_SERVER_RETRY_MS) {
							return { kind: "retry" as const, waitMs };
						}
					}
					throw coreRequestFailure(response.status, response.statusText, Boolean(apiKey), retryAfter);
				}
				const text = await response.text();
				try {
					return { kind: "ok" as const, payload: JSON.parse(text) as unknown };
				} catch {
					throw new Error(`CORE yanıtı geçerli JSON değil (HTTP ${response.status}); servis geçici bir hata sayfası döndürmüş olabilir.`);
				}
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (isAbortError(error)) {
					throw new Error(`CORE isteği ${Math.round(timeoutMs / 1000)} saniye içinde yanıt alınamadı; servis yanıt vermiyor olabilir.`);
				}
				throw error;
			} finally {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onExternalAbort);
			}
		});

		if (outcome.kind === "not_found") return { notFound: true, payload: undefined };
		if (outcome.kind === "ok") return { notFound: false, payload: outcome.payload };
		await sleepAbortable(outcome.waitMs, options.signal);
	}
	throw new Error("CORE servisi yeniden denemelere rağmen yanıt vermedi.");
}

function displayUrl(links: unknown): string | undefined {
	for (const item of arrayValue(links)) {
		const link = recordValue(item);
		if (stringValue(link.type)?.toLowerCase() === "display") {
			const url = httpUrl(link.url);
			if (url) return url;
		}
	}
	return undefined;
}

function pdfUrl(work: Record<string, unknown>): string | undefined {
	const download = httpUrl(work.downloadUrl);
	if (download) return download;
	for (const candidate of arrayValue(work.sourceFulltextUrls)) {
		const url = httpUrl(candidate);
		if (url) return url;
	}
	return undefined;
}

function extractLanguage(value: unknown): string | undefined {
	const direct = stringValue(value);
	if (direct) return direct;
	const obj = recordValue(value);
	return stringValue(obj.code) ?? stringValue(obj.name);
}

function normalizeCoreWork(work: Record<string, unknown>, abstractChars: number): Record<string, unknown> {
	const id = stringValue(work.id);
	const doi = normalizeDoi(work.doi);
	const journal = recordValue(arrayValue(work.journals)[0]);
	const arxivId = normalizeArxivId(work.arxivId);
	const url = displayUrl(work.links)
		?? (id ? `https://core.ac.uk/works/${encodeURIComponent(id)}` : undefined);
	const pmid = stringValue(work.pubmedId) ?? numberValue(work.pubmedId)?.toString();
	const resolvedPdf = pdfUrl(work);
	const citationCount = numberValue(work.citationCount);
	const documentType = cleanText(stringValue(work.documentType));
	const publisher = cleanText(stringValue(work.publisher));
	const publishedDate = stringValue(work.publishedDate);
	const language = extractLanguage(work.language);
	const dataProviders = arrayValue(work.dataProviders)
		.map((entry) => cleanText(stringValue(recordValue(entry).name)))
		.filter((name): name is string => Boolean(name))
		.slice(0, 4);
	const oaiIds = arrayValue(work.oaiIds)
		.map((entry) => stringValue(entry))
		.filter((entry): entry is string => Boolean(entry))
		.slice(0, 4);

	return {
		id,
		title: cleanText(stringValue(work.title)),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		year: numberValue(work.yearPublished),
		...(publishedDate ? { publishedDate } : {}),
		authors: arrayValue(work.authors)
			.map((author) => stringValue(recordValue(author).name))
			.filter((name): name is string => Boolean(name))
			.slice(0, MAX_AUTHORS),
		abstract: truncateText(cleanText(stringValue(work.abstract)), abstractChars),
		journal: cleanText(stringValue(journal.title)),
		...(publisher ? { publisher } : {}),
		...(documentType ? { documentType } : {}),
		...(language ? { language } : {}),
		...(citationCount !== undefined ? { citationCount } : {}),
		...(arxivId ? { arxivId } : {}),
		// CORE `pubmedId` alanını sayı olarak da döndürebilir; PMID kimlik olduğu
		// için sayıyı string'e çevirip koruyoruz (tekilleştirme buna dayanır).
		...(pmid ? { pmid } : {}),
		...(dataProviders.length ? { dataProviders } : {}),
		...(oaiIds.length ? { oaiIds } : {}),
		url,
		...(resolvedPdf ? { pdfUrl: resolvedPdf } : {}),
		// fullText alanı anonim kullanıcıya "Not available for public API users." döner;
		// içerik sanılmaması için burada hiç okunmaz.
		// Kaynakta açık bir OA bayrağı olmadığından isOpenAccess/lisans iddiası yazılmaz.
	};
}

export async function searchCore(params: CoreSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseCoreQuery(params.query);
	const apiKey = readDatabaseEnv("CORE_API_KEY");
	const abstractChars = safeAbstractChars(params.abstractChars);

	if (parsed.mode === "id") {
		const url = new URL(`${CORE_WORK_BASE}${encodeURIComponent(parsed.workId)}`);
		const { notFound, payload } = await fetchCorePayload(url, apiKey, {
			allowNotFound: true,
			signal: params.signal,
		});
		if (notFound) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "core",
				query: params.query,
				mode: "id",
				requestedWorkId: parsed.workId,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.workId],
				note: `CORE v3 içinde "${parsed.workId}" kimlikli bir çalışma bulunamadı.`,
				provenance: { docs: CORE_DOCS, endpoints: [url.toString()] },
			};
		}
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
			throw new Error("CORE yanıtı beklenen nesne biçiminde değil; servis geçici bir hata döndürmüş olabilir.");
		}
		const row = normalizeCoreWork(recordValue(payload), abstractChars);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "core",
			query: params.query,
			mode: "id",
			requestedWorkId: parsed.workId,
			totalCount: 1,
			returned: 1,
			results: [row],
			provenance: { docs: CORE_DOCS, endpoints: [url.toString()] },
		};
	}

	const limit = safeLimit(params.limit);
	const offset = parsed.mode === "doi" ? 0 : safeOffset(params.offset);
	const url = new URL(CORE_SEARCH_URL);
	url.searchParams.set("q", parsed.mode === "doi" ? `doi:"${escapeLuceneQuoted(parsed.doi)}"` : buildCoreFilterQuery(parsed));
	url.searchParams.set("limit", String(limit));
	url.searchParams.set("offset", String(offset));
	if (parsed.mode === "query" && params.sort === "pub_date") {
		url.searchParams.set("sort", "yearPublished:desc");
	}

	const { payload } = await fetchCorePayload(url, apiKey, { signal: params.signal });
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("CORE yanıtı beklenen nesne biçiminde değil; servis geçici bir hata döndürmüş olabilir.");
	}
	const envelope = recordValue(payload);
	const rows = arrayValue(envelope.results).map((item) => recordValue(item));
	const mapped = rows.map((row) => normalizeCoreWork(row, abstractChars));
	const results = parsed.mode === "doi" ? mapped.filter((row) => row.doi === parsed.doi) : mapped;
	const totalCount = parsed.mode === "doi" ? results.length : (numberValue(envelope.totalHits) ?? rows.length);
	const hasMore = parsed.mode === "doi" ? false : totalCount > offset + results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "core",
		query: params.query,
		mode: parsed.mode,
		...(parsed.mode === "doi" ? { requestedDoi: parsed.doi } : {}),
		...(parsed.mode === "query" && params.sort === "pub_date" ? { sort: "pub_date" } : {}),
		...(parsed.mode === "query" && (parsed.yearFrom !== undefined || parsed.yearTo !== undefined || parsed.language || parsed.documentType)
			? {
				appliedFilters: {
					...(parsed.yearFrom !== undefined ? { yearFrom: parsed.yearFrom } : {}),
					...(parsed.yearTo !== undefined ? { yearTo: parsed.yearTo } : {}),
					...(parsed.language ? { language: parsed.language } : {}),
					...(parsed.documentType ? { documentType: parsed.documentType } : {}),
				},
			}
			: {}),
		totalCount,
		returned: results.length,
		offset,
		hasMore,
		results,
		...(parsed.mode === "doi" && !results.length
			? { not_found: [parsed.doi], note: "CORE bu DOI ile eşleşen bir çalışma döndürmedi; DOI çözümü sayılmamalıdır." }
			: {}),
		provenance: { docs: CORE_DOCS, endpoints: [url.toString()] },
	};
}
