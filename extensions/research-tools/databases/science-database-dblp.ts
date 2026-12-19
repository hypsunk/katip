import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { dbFetch, parseRetryAfterMs, REQUEST_TIMEOUT_MS, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";

// DBLP bilgisayar bilimleri bibliyografyası: anahtar sözcük aramalarında hızlı
// REST JSON API (dblp.org/search/publ/api) birincil yoldur; DOI ve yapısal
// (`sparql:`) sorgularda SPARQL uç noktası (https://sparql.dblp.org/sparql)
// kullanılır. HTTP 202 Anubis anti-bot doğrulaması asla aşılmaya çalışılmaz,
// temiz bir "blocked" zarfıyla bildirilir.
export type DblpScienceDatabaseSource = "dblp";
export type DblpSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const DBLP_SPARQL_URL = "https://sparql.dblp.org/sparql";
export const DBLP_REST_URL = "https://dblp.org/search/publ/api";
export const DBLP_DOCS = "https://dblp.org/faq/How+to+use+the+dblp+search+API.html";
export const DBLP_MIN_GAP_MS = 1_100;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const MAX_AUTHORS = 12;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);
const SPARQL_FALLBACK_STATUSES = new Set([404, 405, 500, 501, 502, 503, 504]);
const ANUBIS_RE = /anubis|making sure you['’]?re not a bot|proof[- ]of[- ]work|anubis_challenge|within\.website|techaro\.lol/i;

const dblpRestPacer = createRequestPacer();
const dblpSparqlPacer = createRequestPacer();
let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setDblpTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

type ParsedDblpQuery =
	| { doi: string; mode: "doi" }
	| { mode: "search"; preferSparql?: boolean; searchText: string; yearFrom?: number; yearTo?: number };

type DblpFetchResult =
	| { kind: "ok"; payload: Record<string, unknown> }
	| { kind: "blocked"; reason: string };

type RawDblpEntry = {
	authors: string[];
	dblpKey?: string;
	ee: string[];
	fallbackId?: string;
	issue?: string;
	pages?: string;
	rawDoi?: string;
	title?: string;
	type?: string;
	url?: string;
	venue?: string;
	volume?: string;
	year?: number;
};

const recordValue = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const arrayValue = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const stringValue = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
const numberValue = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v)
		? v
		: typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined;
const safeLimit = (v: number | undefined): number =>
	v === undefined || !Number.isFinite(v) ? DEFAULT_LIMIT : Math.max(1, Math.min(Math.floor(v), MAX_LIMIT));
const safeOffset = (v: number | undefined): number =>
	v === undefined || !Number.isFinite(v) ? 0 : Math.max(0, Math.floor(v));
const addUnique = (target: string[], candidate: string | undefined): void => {
	if (candidate && !target.includes(candidate)) target.push(candidate);
};

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = stripXmlTagsPreservingInequalities(raw).replace(/\s+/g, " ").trim();
	return stripped || undefined;
}

function validYear(value: unknown): number | undefined {
	const match = stringValue(value)?.match(/^(\d{4})\b/);
	if (!match?.[1]) return undefined;
	const year = Number.parseInt(match[1], 10);
	return year >= 1500 && year <= new Date().getUTCFullYear() + 2 ? year : undefined;
}

function isPdfUrl(url: string): boolean {
	return /\.pdf(?:$|[?#])/i.test(url) || /\/pdf\b/i.test(url);
}

function extractDblpKey(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const m = value.match(/^https?:\/\/dblp\.(?:org|uni-trier\.de|dagstuhl\.de)\/rec\/(.+?)(?:\.(?:html|xml|rdf|bib))?$/i);
	if (m?.[1]) return m[1];
	return /^[a-z0-9_-]+\/[^\s]+$/i.test(value) ? value : undefined;
}

function normalizeDblpType(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const hashIdx = raw.lastIndexOf("#");
	if (hashIdx >= 0 && hashIdx < raw.length - 1) return raw.slice(hashIdx + 1);
	if (/^https?:\/\//i.test(raw)) {
		const slashIdx = raw.lastIndexOf("/");
		if (slashIdx >= 0 && slashIdx < raw.length - 1) return raw.slice(slashIdx + 1);
	}
	return raw;
}

function extractDoi(rawDoi: string | undefined, eeLinks: string[]): string | undefined {
	const direct = normalizeDoi(rawDoi);
	if (direct) return direct;
	for (const link of eeLinks) {
		const found = normalizeDoi(link)
			?? normalizeDoi(link.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)(10\.\d{4,9}\/[^\s"'<>]+)/i)?.[1]);
		if (found) return found;
	}
	return undefined;
}

function escapeSparqlLiteral(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\t]+/g, " ").trim();
}

function tokenizeSearchTerms(searchText: string): string[] {
	const terms: string[] = [];
	for (const match of searchText.matchAll(/"([^"]*)"|(\S+)/g)) {
		const token = (match[1] ?? match[2] ?? "").trim().toLowerCase();
		addUnique(terms, token);
	}
	return terms;
}

function parseDblpQuery(rawQuery: string): ParsedDblpQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) throw new Error("DBLP araması için boş olmayan bir sorgu veya DOI gerekir.");
	const doi = normalizeDoi(trimmed.replace(/^dblp_doi\s*:\s*/i, "").trim());
	if (doi) return { doi, mode: "doi" };

	const preferSparql = /^sparql\s*:/i.test(trimmed);
	const body = preferSparql ? trimmed.replace(/^sparql\s*:\s*/i, "").trim() : trimmed;
	let yearFrom: number | undefined;
	let yearTo: number | undefined;
	const searchText = body
		.replace(/(?:^|\s)year_(from|to)=(\d{4})\b/gi, (_m, kind: string, year: string) => {
			if (kind.toLowerCase() === "from") yearFrom = Number.parseInt(year, 10);
			else yearTo = Number.parseInt(year, 10);
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();
	if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
		throw new Error("DBLP aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!searchText || !tokenizeSearchTerms(searchText).length) {
		throw new Error("DBLP araması için aranacak bir konu, başlık veya yazar adı girin.");
	}
	return {
		mode: "search",
		...(preferSparql ? { preferSparql: true } : {}),
		searchText,
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
	};
}

export function buildDblpSparqlQuery(
	parsed: ParsedDblpQuery,
	options: { limit: number; offset: number; sort: "pub_date" | "relevance" },
): string {
	const lines = [
		"PREFIX dblp: <https://dblp.org/rdf/schema#>",
		"PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>",
		"PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>",
		'SELECT ?publ ?title ?year ?venue ?doi ?type (GROUP_CONCAT(DISTINCT ?authorName; SEPARATOR="||") AS ?authors) (GROUP_CONCAT(DISTINCT STR(?docPage); SEPARATOR="||") AS ?ee)',
		"WHERE {",
	];
	if (parsed.mode === "doi") {
		const escapedDoi = escapeSparqlLiteral(parsed.doi.toLowerCase());
		lines.push(
			"  ?publ dblp:doi ?doi ; dblp:title ?title .",
			`  FILTER(LCASE(STR(?doi)) = "https://doi.org/${escapedDoi}" || LCASE(STR(?doi)) = "${escapedDoi}")`,
		);
	} else {
		const filterExpr = tokenizeSearchTerms(parsed.searchText)
			.map((term) => `CONTAINS(LCASE(STR(?title)), "${escapeSparqlLiteral(term)}")`)
			.join(" && ");
		lines.push("  ?publ dblp:title ?title .", `  FILTER(${filterExpr})`, "  OPTIONAL { ?publ dblp:doi ?doi . }");
	}
	lines.push(
		"  OPTIONAL { ?publ dblp:yearOfPublication ?year . }",
		"  OPTIONAL { ?publ dblp:publishedIn ?venue . }",
		"  OPTIONAL { ?publ dblp:documentPage ?docPage . }",
		"  OPTIONAL { ?publ rdf:type ?type . FILTER(?type != dblp:Publication) }",
		"  OPTIONAL { ?publ dblp:authoredBy/dblp:creatorName ?authorName . }",
	);
	if (parsed.mode === "search") {
		if (parsed.yearFrom !== undefined) lines.push(`  FILTER(BOUND(?year) && xsd:integer(STR(?year)) >= ${parsed.yearFrom})`);
		if (parsed.yearTo !== undefined) lines.push(`  FILTER(BOUND(?year) && xsd:integer(STR(?year)) <= ${parsed.yearTo})`);
	}
	lines.push("}", "GROUP BY ?publ ?title ?year ?venue ?doi ?type");
	if (options.sort === "pub_date") lines.push("ORDER BY DESC(?year)");
	lines.push(`LIMIT ${options.limit}`);
	if (options.offset > 0) lines.push(`OFFSET ${options.offset}`);
	return lines.join("\n");
}

function buildDblpRecord(entry: RawDblpEntry): Record<string, unknown> {
	const doi = extractDoi(entry.rawDoi, entry.ee);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const url = entry.url
		?? (entry.dblpKey ? `https://dblp.org/rec/${entry.dblpKey}` : undefined)
		?? doiUrl
		?? entry.ee[0];
	const id = entry.dblpKey ? `dblp:${entry.dblpKey}` : (doi ? `doi:${doi}` : entry.fallbackId);
	if (!id && !entry.title) return {};
	const pdfUrls = entry.ee.filter(isPdfUrl);
	return {
		...(id ? { id } : {}),
		...(entry.dblpKey ? { dblpKey: entry.dblpKey } : {}),
		...(entry.title ? { title: entry.title } : {}),
		authors: entry.authors.slice(0, MAX_AUTHORS),
		...(entry.year !== undefined ? { year: entry.year } : {}),
		...(entry.venue ? { venue: entry.venue } : {}),
		...(entry.volume ? { volume: entry.volume } : {}),
		...(entry.issue ? { issue: entry.issue } : {}),
		...(entry.pages ? { pages: entry.pages } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(url ? { url } : {}),
		...(entry.type ? { type: entry.type } : {}),
		ee: entry.ee,
		...(pdfUrls.length ? { pdfUrl: pdfUrls[0], pdfUrls } : {}),
	};
}

function normalizeSparqlBindings(bindings: unknown[]): Record<string, unknown>[] {
	const bVal = (row: Record<string, unknown>, key: string): string | undefined => stringValue(recordValue(row[key]).value);
	const grouped = new Map<string, RawDblpEntry>();
	bindings.forEach((rawRow, idx) => {
		const row = recordValue(rawRow);
		const publUri = bVal(row, "publ") ?? bVal(row, "pub");
		const key = publUri ?? `__row_${idx}`;
		const entry = grouped.get(key) ?? { authors: [], ee: [] };
		entry.dblpKey ??= extractDblpKey(publUri);
		entry.fallbackId ??= publUri;
		entry.title ??= cleanText(bVal(row, "title"));
		entry.year ??= validYear(bVal(row, "year"));
		entry.venue ??= cleanText(bVal(row, "venue"));
		entry.rawDoi ??= bVal(row, "doi");
		entry.type ??= normalizeDblpType(bVal(row, "type"));
		entry.url ??= httpUrl(bVal(row, "url")) ?? httpUrl(publUri);
		for (const name of (bVal(row, "authors") ?? "").split("||")) addUnique(entry.authors, cleanText(name));
		addUnique(entry.authors, cleanText(bVal(row, "authorName")));
		addUnique(entry.authors, cleanText(bVal(row, "author")));
		for (const link of (bVal(row, "ee") ?? "").split("||")) addUnique(entry.ee, httpUrl(link));
		addUnique(entry.ee, httpUrl(bVal(row, "docPage")));
		addUnique(entry.ee, httpUrl(bVal(row, "electronicEdition")));
		grouped.set(key, entry);
	});
	return [...grouped.values()].map(buildDblpRecord).filter((r) => Object.keys(r).length > 0);
}

function normalizeRestHit(rawHit: unknown): Record<string, unknown> {
	const hit = recordValue(rawHit);
	const info = recordValue(hit.info);
	const rawList = recordValue(info.authors).author ?? info.authors;
	const authorItems = Array.isArray(rawList) ? rawList : rawList !== undefined ? [rawList] : [];
	const authors: string[] = [];
	for (const item of authorItems) {
		const name = typeof item === "string"
			? cleanText(item)
			: cleanText(stringValue(recordValue(item).text) ?? stringValue(recordValue(item).name));
		addUnique(authors, name);
	}
	const eeItems = Array.isArray(info.ee) ? info.ee : info.ee !== undefined ? [info.ee] : [];
	const ee: string[] = [];
	for (const item of eeItems) {
		addUnique(ee, httpUrl(typeof item === "string" ? item : stringValue(recordValue(item).text)));
	}
	const venue = Array.isArray(info.venue)
		? cleanText(info.venue.map(stringValue).filter((v): v is string => Boolean(v)).join(", "))
		: cleanText(stringValue(info.venue));
	return buildDblpRecord({
		authors,
		dblpKey: extractDblpKey(stringValue(info.key) ?? stringValue(info.url)),
		ee,
		fallbackId: stringValue(hit["@id"]),
		issue: stringValue(info.number),
		pages: stringValue(info.pages),
		rawDoi: stringValue(info.doi),
		title: cleanText(stringValue(info.title)),
		type: stringValue(info.type),
		url: httpUrl(info.url),
		venue,
		volume: stringValue(info.volume),
		year: validYear(info.year),
	});
}

function isAnubisInterstitial(status: number, contentType: string, bodyText: string): boolean {
	const trimmed = bodyText.trimStart();
	const looksHtml = contentType.includes("html") || trimmed.startsWith("<");
	if (status === 202) return looksHtml || ANUBIS_RE.test(bodyText) || !trimmed.startsWith("{");
	return looksHtml && ANUBIS_RE.test(bodyText);
}

function blockedEnvelope(
	query: string, mode: "doi" | "search", sort: "pub_date" | "relevance", endpoints: string[], blockedReason: string,
): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "dblp",
		mode,
		query,
		sort,
		totalCount: 0,
		returned: 0,
		results: [],
		status: "blocked",
		blocked: true,
		blockedReason,
		note: "DBLP Anubis anti-bot doğrulaması (HTTP 202) nedeniyle otomatik erişim engellendi; tarama bu kanal olmadan devam etti.",
		provenance: { docs: DBLP_DOCS, endpoints },
	};
}

function searchEnvelope(
	parsed: ParsedDblpQuery, sort: "pub_date" | "relevance", results: Record<string, unknown>[], totalCount: number, endpoints: string[],
	hasMore?: boolean,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	const queryLabel = parsed.mode === "doi" ? parsed.doi : parsed.searchText;
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "dblp",
		mode: parsed.mode,
		query: queryLabel,
		...(parsed.mode === "doi" ? { doi: parsed.doi } : {}),
		sort,
		totalCount,
		...(hasMore !== undefined ? { hasMore } : {}),
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [queryLabel], note: "DBLP bu sorgu için kayıt döndürmedi." }),
		...extra,
		provenance: { docs: DBLP_DOCS, endpoints },
	};
}

function sortByYearDesc(rows: Record<string, unknown>[]): Record<string, unknown>[] {
	return [...rows].sort((a, b) => (typeof b.year === "number" ? b.year : -1) - (typeof a.year === "number" ? a.year : -1));
}

async function fetchDblpJson(url: URL, accept: string, maxAttempts = MAX_ATTEMPTS, signal?: AbortSignal): Promise<DblpFetchResult> {
	if (signal?.aborted) throw abortError(signal);
	const pacer = url.hostname === "sparql.dblp.org" ? dblpSparqlPacer : dblpRestPacer;
	let lastError: unknown;
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		const step = await pacer(DBLP_MIN_GAP_MS, async (): Promise<
			| { done: true; value: DblpFetchResult }
			| { done: false; error: unknown; retryable: boolean; waitMs: number }
		> => {
			if (signal?.aborted) throw abortError(signal);
			const response = await dbFetch(url, {
				headers: { accept, "user-agent": USER_AGENT },
				signal: requestSignal(signal, timeoutMs),
			});
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
			if (!response.ok) {
				await response.body?.cancel();
				const error = new ScienceDatabaseRequestError(
					`DBLP isteği başarısız: ${response.status} ${response.statusText}`.trim(),
					response.status,
					retryAfterMs,
				);
				const waitMs = retryAfterMs ?? retryDelayMs;
				const retryable = !signal?.aborted && RETRY_STATUSES.has(response.status) && attempt < maxAttempts && waitMs <= MAX_SERVER_RETRY_MS;
				return { done: false, error, retryable, waitMs };
			}
			const text = await response.text();
			if (isAnubisInterstitial(response.status, contentType, text)) {
				return { done: true, value: { kind: "blocked", reason: `HTTP ${response.status} Anubis proof-of-work anti-bot engeli` } };
			}
			if (response.status === 202) {
				throw new ScienceDatabaseRequestError("DBLP beklenmeyen HTTP 202 yanıtı döndürdü.", 202);
			}
			const trimmed = text.trimStart();
			if (contentType.includes("html") || trimmed.startsWith("<")) {
				throw new ScienceDatabaseRequestError("DBLP JSON yerine HTML yanıtı döndürdü.", response.status);
			}
			if (!trimmed) throw new ScienceDatabaseRequestError("DBLP boş yanıt döndürdü.", response.status);
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				throw new ScienceDatabaseRequestError("DBLP yanıtı geçerli JSON değil.", response.status);
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new ScienceDatabaseRequestError("DBLP beklenmeyen JSON kök yapısı döndürdü.", response.status);
			}
			return { done: true, value: { kind: "ok", payload: parsed as Record<string, unknown> } };
		});
		if (step.done) return step.value;
		lastError = step.error;
		if (!step.retryable) break;
		await sleep(step.waitMs, signal);
	}
	throw lastError;
}

export function isDblpScienceDatabaseSource(source: string): source is DblpScienceDatabaseSource {
	return source === "dblp";
}

export async function searchDblpRest(
	params: DblpSearchParams, extraEndpoints: string[] = [], maxAttempts = MAX_ATTEMPTS,
): Promise<Record<string, unknown>> {
	const parsed = parseDblpQuery(params.query);
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const sort = params.sort ?? "relevance";
	const queryLabel = parsed.mode === "doi" ? parsed.doi : parsed.searchText;

	const hasYearFilter = parsed.mode === "search" && (parsed.yearFrom !== undefined || parsed.yearTo !== undefined);
	const fetchLimit = hasYearFilter ? Math.min(1_000, Math.max((offset + limit) * 10, 200)) : limit;
	const fetchOffset = hasYearFilter ? 0 : offset;

	const url = new URL(DBLP_REST_URL);
	url.searchParams.set("q", queryLabel);
	url.searchParams.set("format", "json");
	url.searchParams.set("h", String(fetchLimit));
	if (fetchOffset > 0) url.searchParams.set("f", String(fetchOffset));

	const endpoints = [...extraEndpoints, url.toString()];
	const fetched = await fetchDblpJson(url, "application/json", maxAttempts, params.signal);
	if (fetched.kind === "blocked") return blockedEnvelope(queryLabel, parsed.mode, sort, endpoints, fetched.reason);

	const resultObj = recordValue(fetched.payload.result);
	if (!resultObj.hits || typeof resultObj.hits !== "object" || Array.isArray(resultObj.hits)) {
		throw new ScienceDatabaseRequestError("DBLP REST yanıtı beklenen result.hits yapısını içermiyor.", 200);
	}
	const hitsObj = recordValue(resultObj.hits);
	const hitList = Array.isArray(hitsObj.hit) ? hitsObj.hit : hitsObj.hit ? [hitsObj.hit] : [];
	const rawTotal = numberValue(hitsObj["@total"]);
	let results = hitList.map(normalizeRestHit).filter((row) => Object.keys(row).length > 0);
	if (parsed.mode === "doi") {
		results = results.filter((row) => row.doi === parsed.doi);
	} else {
		if (parsed.yearFrom !== undefined) results = results.filter((r) => typeof r.year === "number" && r.year >= parsed.yearFrom!);
		if (parsed.yearTo !== undefined) results = results.filter((r) => typeof r.year === "number" && r.year <= parsed.yearTo!);
	}
	const filteredTotal = results.length;
	if (sort === "pub_date") results = sortByYearDesc(results);
	results = hasYearFilter ? results.slice(offset, offset + limit) : results.slice(0, limit);
	const sampled = hasYearFilter && rawTotal !== undefined && rawTotal > hitList.length;
	const totalCount = parsed.mode === "doi" ? results.length : hasYearFilter ? filteredTotal : (rawTotal ?? results.length);
	const hasMore = parsed.mode === "search"
		? hasYearFilter
			? filteredTotal > offset + results.length
			: hitList.length > 0 && totalCount > offset + hitList.length
		: undefined;
	const extra = hasYearFilter
		? {
			...(rawTotal !== undefined ? { filteredFrom: rawTotal } : {}),
			...(sampled ? {
				sampledHits: hitList.length,
				note: results.length
					? `DBLP REST yıl süzgeci istemci tarafında ilk ${hitList.length}/${rawTotal} ilgi düzeyi kaydına uygulandı.`
					: `DBLP REST yıl süzgeci istemci tarafında ilk ${hitList.length}/${rawTotal} ilgi düzeyi kaydına uygulandı; eşleşen kayıt bulunamadı.`,
			} : {}),
		}
		: undefined;
	return searchEnvelope(parsed, sort, results, totalCount, endpoints, hasMore, extra);
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function searchDblpSparql(
	parsed: ParsedDblpQuery,
	params: DblpSearchParams,
	extraEndpoints: string[] = [],
	maxAttempts = MAX_ATTEMPTS,
): Promise<Record<string, unknown>> {
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const sort = params.sort ?? "relevance";
	const queryLabel = parsed.mode === "doi" ? parsed.doi : parsed.searchText;
	const url = new URL(DBLP_SPARQL_URL);
	url.searchParams.set("query", buildDblpSparqlQuery(parsed, { limit, offset, sort }));
	const endpoints = [...extraEndpoints, url.toString()];

	const fetched = await fetchDblpJson(url, "application/sparql-results+json, application/json", maxAttempts, params.signal);
	if (fetched.kind === "blocked") return blockedEnvelope(queryLabel, parsed.mode, sort, endpoints, fetched.reason);

	const resultsObj = recordValue(fetched.payload.results);
	if (!Array.isArray(resultsObj.bindings)) {
		throw new ScienceDatabaseRequestError("DBLP SPARQL yanıtı beklenen results.bindings yapısını içermiyor.", 200);
	}
	let results = normalizeSparqlBindings(arrayValue(resultsObj.bindings));
	if (sort === "pub_date") results = sortByYearDesc(results);
	const hasMore = parsed.mode === "search" && resultsObj.bindings.length >= limit;
	results = results.slice(0, limit);
	return searchEnvelope(parsed, sort, results, results.length, endpoints, hasMore);
}

export async function searchDblp(params: DblpSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseDblpQuery(params.query);
	const hasYearFilter = parsed.mode === "search" && (parsed.yearFrom !== undefined || parsed.yearTo !== undefined);
	const useSparqlPrimary = parsed.mode === "doi" || parsed.preferSparql === true || hasYearFilter;
	if (!useSparqlPrimary) {
		try {
			return await searchDblpRest(params);
		} catch (error) {
			if (params.signal?.aborted) throw error;
			if ((error instanceof ScienceDatabaseRequestError && SPARQL_FALLBACK_STATUSES.has(error.status)) || isAbortError(error)) {
				const restUrl = new URL(DBLP_REST_URL);
				restUrl.searchParams.set("q", parsed.searchText);
				restUrl.searchParams.set("format", "json");
				restUrl.searchParams.set("h", String(safeLimit(params.limit)));
				if (safeOffset(params.offset) > 0) restUrl.searchParams.set("f", String(safeOffset(params.offset)));
				return searchDblpSparql(parsed, params, [restUrl.toString()], 1);
			}
			throw error;
		}
	}
	try {
		return await searchDblpSparql(parsed, params);
	} catch (error) {
		if (params.signal?.aborted) throw error;
		if ((error instanceof ScienceDatabaseRequestError && SPARQL_FALLBACK_STATUSES.has(error.status)) || isAbortError(error)) {
			const sparqlUrl = new URL(DBLP_SPARQL_URL);
			sparqlUrl.searchParams.set("query", buildDblpSparqlQuery(parsed, {
				limit: safeLimit(params.limit),
				offset: safeOffset(params.offset),
				sort: params.sort ?? "relevance",
			}));
			return searchDblpRest(params, [sparqlUrl.toString()], 1);
		}
		throw error;
	}
}
