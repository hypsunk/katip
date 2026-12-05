import { createStartPacer } from "./request-pacer.js";
import { EUROPE_PMC_DOCS, EUROPE_PMC_REST_BASE, fetchEuropePmcJson, stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { dbFetch, ScienceDatabaseRequestError } from "./science-database-http.js";

const preprintPacer = createStartPacer();
const PREPRINT_MIN_GAP_MS = 200;

type PreprintServer = "biorxiv" | "medrxiv";

type SearchParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
	source: string;
};

const PREPRINT_API_BASE = "https://api.biorxiv.org";
const DEFAULT_LIMIT = 5;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
// Keşif kanalının 22 sn'lik üst zaman aşımının altında tutulur; yavaş bioRxiv/medRxiv
// istekleri dış kanal kesmesine çarpmadan istemci içinde temiz sonlanır.
export const REQUEST_TIMEOUT_MS = 18_000;
export const NATIVE_REQUEST_TIMEOUT_MS = 10_000;
export const EUROPE_PMC_PREPRINT_TIMEOUT_MS = 9_000;
let requestTimeoutMs = REQUEST_TIMEOUT_MS;

export function setPreprintRequestTimeoutForTests(ms?: number): void {
	requestTimeoutMs = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : REQUEST_TIMEOUT_MS;
}
const DEFAULT_WINDOW_DAYS = 14;
const RECENT_COUNT_WINDOW_DAYS = 90;
// Europe PMC tek istekte en fazla 1000 satır verir; üstü sessizce kırpılır.
const EUROPE_PMC_PAGE_LIMIT = 1000;
const TOPIC_DATE_PAIR_MESSAGE = "Ön baskı konu aramasında başlangıç ve bitiş tarihlerini YYYY-MM-DD biçiminde birlikte verin.";
const TOPIC_DATE_ORDER_MESSAGE = "Ön baskı başlangıç tarihi bitiş tarihinden sonra olamaz.";
const TOPIC_ENVELOPE_MESSAGE = "Europe PMC ön baskı arama yanıtı beklenen biçimde değil.";
const TOPIC_INDEX_NOTE = "Konu araması Europe PMC ön baskı indeksinde yürütüldü; indeks kapsamı ve güncelleme gecikmesi geçerlidir, tüm platform arşivinin eksiksiz dökümü değildir.";

const BIORXIV_CATEGORIES = [
	"animal behavior and cognition", "biochemistry", "bioengineering", "bioinformatics", "biophysics",
	"cancer biology", "cell biology", "clinical trials", "developmental biology", "ecology",
	"epidemiology", "evolutionary biology", "genetics", "genomics", "immunology",
	"microbiology", "molecular biology", "neuroscience", "paleontology", "pathology",
	"pharmacology and toxicology", "physiology", "plant biology", "scientific communication and education",
	"synthetic biology", "systems biology", "zoology",
] as const;

type QueryOptions = {
	category?: string;
	cursor: number;
	// Ham tarih metni; `parseDateWindow` eksik/bozuk girdiyi sessizce düşürdüğü
	// için konu yolu doğrulamayı bu alandan yapar.
	dateInput?: { from?: string; to?: string; malformedRange: boolean };
	dateFrom?: string;
	dateTo?: string;
	funderRorId?: string;
	includeAbstract?: boolean;
	interval: "m" | "y";
	publisher?: string;
	recentCount?: number;
	recentDays?: number;
	searchText?: string;
	through?: string;
};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function cleanQuery(query: string): string {
	const clean = query.trim();
	if (!clean) throw new Error("Bilimsel veri tabanı araması için boş olmayan bir sorgu gerekir.");
	return clean;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function doiUrl(doi: string | undefined): string | undefined {
	return doi ? `https://doi.org/${doi}` : undefined;
}

function preprintDocs(): string[] {
	return ["https://api.biorxiv.org/", "https://api.biorxiv.org/pubs/help", "https://api.biorxiv.org/funder/help"];
}

function preprintEndpoint(path: string): URL {
	return new URL(`${PREPRINT_API_BASE}${path}`);
}

function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	if (signal.reason instanceof Error) throw signal.reason;
	throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

function createPreprintTimeoutError(timeoutMs: number, label: string): Error {
	const duration = timeoutMs >= 1000
		? `${(timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1)} sn`
		: `${timeoutMs} ms`;
	return new DOMException(`${label} isteği zaman aşımına uğradı (${duration}).`, "TimeoutError");
}

function isTimeoutError(error: unknown): boolean {
	return !(error instanceof ScienceDatabaseRequestError)
		&& error instanceof Error
		&& (error.name === "TimeoutError" || /zaman aşım|timed?\s*out/i.test(error.message));
}

function shouldFallbackNativeDoi(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return false;
	return isTimeoutError(error) || (error instanceof ScienceDatabaseRequestError && error.status !== undefined && error.status >= 500 && error.status < 600);
}

function fallbackBudgetMs(startedAt: number): number {
	return requestTimeoutMs <= NATIVE_REQUEST_TIMEOUT_MS ? requestTimeoutMs : Math.max(0, requestTimeoutMs - (Date.now() - startedAt));
}

async function withTimeoutSignal<T>(
	parentSignal: AbortSignal | undefined, label: string, run: (signal: AbortSignal) => Promise<T>,
	timeoutMs = requestTimeoutMs, innerTimeoutMs?: number,
): Promise<T> {
	throwIfAborted(parentSignal);
	const controller = new AbortController();
	let timedOut = false;
	const onParentAbort = (): void => {
		controller.abort(parentSignal!.reason ?? new DOMException("This operation was aborted", "AbortError"));
	};
	parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(createPreprintTimeoutError(timeoutMs, label));
	}, timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	try {
		return await run(controller.signal);
	} catch (error) {
		if (parentSignal?.aborted) throw error;
		if (timedOut) throw createPreprintTimeoutError(timeoutMs, label);
		if (innerTimeoutMs !== undefined && isTimeoutError(error)) throw createPreprintTimeoutError(innerTimeoutMs, label);
		throw error;
	} finally {
		clearTimeout(timer);
		parentSignal?.removeEventListener("abort", onParentAbort);
	}
}

async function fetchJson(url: URL, signal?: AbortSignal, label: PreprintServer | "ön baskı" = "ön baskı"): Promise<unknown> {
	throwIfAborted(signal);
	return preprintPacer(PREPRINT_MIN_GAP_MS, () =>
		withTimeoutSignal(signal, label, async (effectiveSignal) => {
			const response = await dbFetch(url, {
				headers: { accept: "application/json", "user-agent": "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)" },
				signal: effectiveSignal,
			});
			if (!response.ok) {
				void response.body?.cancel?.().catch(() => {});
				throw new ScienceDatabaseRequestError(`Ön baskı veri tabanı isteği başarısız: ${response.status} ${response.statusText}`, response.status);
			}
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const trimmed = (await response.text()).trimStart();
			if (contentType.includes("text/html") || trimmed.startsWith("<")) {
				throw new ScienceDatabaseRequestError("Ön baskı veri tabanı JSON yerine HTML yanıtı döndürdü.", response.status);
			}
			try {
				return JSON.parse(trimmed);
			} catch {
				throw new ScienceDatabaseRequestError("Ön baskı veri tabanı yanıtı geçerli JSON değil.", response.status);
			}
		}, Math.min(requestTimeoutMs, NATIVE_REQUEST_TIMEOUT_MS)),
	);
}

function normalizePreprintDoi(query: string): string | undefined {
	const clean = query.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "");
	return /^10\.\d{4,9}\/\S+$/i.test(clean) ? clean : undefined;
}

function isDate(value: string | undefined): value is string {
	if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const [y, m, d] = value.split("-").map(Number);
	const dt = new Date(Date.UTC(y!, m! - 1, d!));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function recentDateRange(days: number): { end: string; start: string } {
	const endDate = new Date();
	const startDate = new Date(endDate);
	startDate.setUTCDate(endDate.getUTCDate() - days);
	return { end: endDate.toISOString().slice(0, 10), start: startDate.toISOString().slice(0, 10) };
}

const OPTION_RE_CACHE = new Map<string, RegExp>();
const DATE_RANGE_RE = /(\d{4}-\d{2}-\d{2})\s*(?:\.\.|\/|:)\s*(\d{4}-\d{2}-\d{2})/;
const DATE_RANGE_GLOBAL_RE = /\d{4}-\d{2}-\d{2}\s*(?:\.\.|\/|:)\s*\d{4}-\d{2}-\d{2}/g;
const LOOKS_LIKE_RANGE_RE = /\d{4}-\d{2}-\d{2}\s*(?:\.\.|\/|:)/;
const OPTION_STRIP_RE = /\b(?:date_from|date_to|year_from|year_to|from|to|category|cursor|recent_days|recent_count|interval|through|publisher|funder|ror|abstracts)=("[^"]+"|'[^']+'|[^\s;]+)/gi;
const MODE_PREFIX_STRIP_RE = /^(?:published|pubs|funder|ror|content-stats|content statistics|stats:content|usage-stats|usage statistics|stats:usage|categories)\s*:?\s*/i;

function optionValue(query: string, key: string): string | undefined {
	let pattern = OPTION_RE_CACHE.get(key);
	if (!pattern) {
		pattern = new RegExp(`(?:^|[\\s;])${key}=("[^"]+"|'[^']+'|[^\\s;]+)`, "i");
		OPTION_RE_CACHE.set(key, pattern);
	}
	const match = pattern.exec(query);
	const raw = match?.[1]?.trim();
	if (!raw) return undefined;
	return raw.replace(/^["']|["']$/g, "");
}

function parseNumberOption(query: string, key: string): number | undefined {
	const raw = optionValue(query, key);
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function normalizeYearBoundary(value: string | undefined, boundary: "from" | "to"): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	return /^\d{4}$/.test(trimmed) ? (boundary === "from" ? `${trimmed}-01-01` : `${trimmed}-12-31`) : trimmed;
}

function parseQueryOptions(query: string): QueryOptions {
	const explicitFrom = optionValue(query, "date_from") ?? optionValue(query, "from") ?? normalizeYearBoundary(optionValue(query, "year_from"), "from");
	const explicitTo = optionValue(query, "date_to") ?? optionValue(query, "to") ?? normalizeYearBoundary(optionValue(query, "year_to"), "to");
	const range = DATE_RANGE_RE.exec(query);
	const looksLikeRange = range !== null || LOOKS_LIKE_RANGE_RE.test(query);
	let dateFrom: string | undefined;
	let dateTo: string | undefined;
	if (isDate(explicitFrom) && isDate(explicitTo)) {
		dateFrom = explicitFrom;
		dateTo = explicitTo;
	} else if (range && isDate(range[1]) && isDate(range[2])) {
		dateFrom = range[1];
		dateTo = range[2];
	}
	const dateInput = {
		from: explicitFrom ?? range?.[1],
		to: explicitTo ?? range?.[2],
		malformedRange: looksLikeRange && !range,
	};
	const intervalRaw = (optionValue(query, "interval") ?? "").toLowerCase();
	const category = optionValue(query, "category");
	const searchText = query
		.replace(OPTION_STRIP_RE, "")
		.replace(DATE_RANGE_GLOBAL_RE, "")
		.replace(MODE_PREFIX_STRIP_RE, "")
		.trim();
	const abstractsRaw = optionValue(query, "abstracts");
	return {
		category,
		cursor: parseNumberOption(query, "cursor") ?? 0,
		dateInput,
		dateFrom,
		dateTo,
		funderRorId: optionValue(query, "funder") ?? optionValue(query, "ror"),
		includeAbstract: abstractsRaw ? /^(?:true|1|yes)$/i.test(abstractsRaw) : false,
		interval: intervalRaw === "yearly" || intervalRaw === "y" ? "y" : "m",
		publisher: optionValue(query, "publisher"),
		recentCount: parseNumberOption(query, "recent_count"),
		recentDays: parseNumberOption(query, "recent_days"),
		searchText,
		through: optionValue(query, "through"),
	};
}

function resolveWindow(options: QueryOptions): { dateFrom: string; dateTo: string; recentCount?: number } {
	const input = options.dateInput;
	if (input && (input.malformedRange || ((input.from !== undefined || input.to !== undefined) && (!options.dateFrom || !options.dateTo)))) {
		throw new Error(TOPIC_DATE_PAIR_MESSAGE);
	}
	if (options.dateFrom && options.dateTo) {
		if (options.dateFrom > options.dateTo) throw new Error(TOPIC_DATE_ORDER_MESSAGE);
		return { dateFrom: options.dateFrom, dateTo: options.dateTo };
	}
	if (options.recentDays !== undefined) {
		const range = recentDateRange(options.recentDays);
		return { dateFrom: range.start, dateTo: range.end };
	}
	if (options.recentCount !== undefined) {
		const range = recentDateRange(RECENT_COUNT_WINDOW_DAYS);
		return { dateFrom: range.start, dateTo: range.end, recentCount: options.recentCount };
	}
	const range = recentDateRange(DEFAULT_WINDOW_DAYS);
	return { dateFrom: range.start, dateTo: range.end };
}

function messageValue(payload: Record<string, unknown>): Record<string, unknown> {
	const messages = payload.messages;
	if (Array.isArray(messages)) return recordValue(messages[0]);
	return recordValue(messages);
}

function totalFromMessage(message: Record<string, unknown>, fallback: number): number {
	return numberValue(message.total) ?? numberValue(message.count) ?? fallback;
}

function categorySuffix(category: string | undefined): string {
	return category ? `?category=${encodeURIComponent(category.trim().toLowerCase().replace(/\s+/g, "_"))}` : "";
}

function preprintUrl(server: PreprintServer, doi: string | undefined, options: QueryOptions): URL {
	if (doi) {
		const encodedDoi = doi.split("/").map(encodeURIComponent).join("/");
		return preprintEndpoint(`/details/${server}/${encodedDoi}/na/json`);
	}
	const range = resolveWindow(options);
	return preprintEndpoint(`/details/${server}/${range.dateFrom}/${range.dateTo}/${options.cursor}/json${categorySuffix(options.category)}`);
}

function preprintHost(server: PreprintServer): string {
	return server === "medrxiv" ? "www.medrxiv.org" : "www.biorxiv.org";
}

// Europe PMC indeksinde platform adı bu yazımla etiketlenir; istek ve satır
// doğrulaması aynı değeri kullanmak zorunda.
const PREPRINT_PUBLISHERS: Record<PreprintServer, string> = { biorxiv: "bioRxiv", medrxiv: "medRxiv" };

// Konu yolunun tarih sözleşmesi: iki açık sınır birlikte verilir, açık sınır
// recent_days'i yener, hiçbiri yoksa FIRST_PDATE eklenmez.
function topicDateBounds(options: QueryOptions): { from: string; to: string } | undefined {
	const input = options.dateInput;
	if (!input) return undefined;
	if (input.malformedRange) throw new Error(TOPIC_DATE_PAIR_MESSAGE);
	if (input.from === undefined && input.to === undefined) {
		if (options.recentDays === undefined) return undefined;
		const range = recentDateRange(options.recentDays);
		return { from: range.start, to: range.end };
	}
	if (!isDate(input.from) || !isDate(input.to)) throw new Error(TOPIC_DATE_PAIR_MESSAGE);
	if (input.from > input.to) throw new Error(TOPIC_DATE_ORDER_MESSAGE);
	return { from: input.from, to: input.to };
}

// `resultType=core` başlık ve özette JATS işaretlemesi döndürür (`<h4>Objective</h4>`,
// `<i>Plasmodium</i>`). Bu metin doğrudan araştırma çıktısına girdiği için etiketler
// ve varlık kaçışları burada düz metne çevrilir.
function plainText(value: string | undefined): string | undefined {
	if (!value) return value;
	const text = stripXmlTagsPreservingInequalities(value);
	return text || undefined;
}

function balanceTopicParens(raw: string): string {
	let depth = 0;
	let out = "";
	for (const ch of raw) {
		if (ch === "(") {
			depth += 1;
			out += ch;
		} else if (ch === ")") {
			if (depth > 0) {
				depth -= 1;
				out += ch;
			} else {
				out += " ";
			}
		} else {
			out += ch;
		}
	}
	if (depth > 0) out += ")".repeat(depth);
	return out.replace(/\s+/g, " ").trim();
}

// İndeks satırı yalnız indekste gerçekten bulunan alanları taşır: sürüm,
// kategori ve yayımlanmış DOI bu yolda uydurulmaz.
function normalizeEuropePmcPreprint(
	item: unknown,
	server: PreprintServer,
	resultType: "lite" | "core",
	strictPublisher = true,
): Record<string, unknown> {
	const record = recordValue(item);
	const source = (stringValue(record.source) ?? "").toUpperCase();
	const publisher = stringValue(recordValue(record.bookOrReportDetails).publisher);
	const id = stringValue(record.id);
	const doi = stringValue(record.doi);
	const title = plainText(stringValue(record.title));
	if (source !== "PPR" || (!id && !doi)) throw new Error(TOPIC_ENVELOPE_MESSAGE);
	if (publisher) {
		if (publisher.toLowerCase() !== PREPRINT_PUBLISHERS[server].toLowerCase()) throw new Error(TOPIC_ENVELOPE_MESSAGE);
	} else if ((strictPublisher && resultType === "core") || (!doi && !title)) {
		throw new Error(TOPIC_ENVELOPE_MESSAGE);
	}
	const license = stringValue(record.license);
	return {
		id,
		doi,
		doiUrl: doiUrl(doi),
		title,
		authors: stringValue(record.authorString),
		date: stringValue(record.firstPublicationDate),
		abstract: plainText(stringValue(record.abstractText)),
		...(license ? { license } : {}),
		server,
		url: doi ? `https://${preprintHost(server)}/content/${doi}` : `https://europepmc.org/article/PPR/${id}`,
	};
}

async function queryEuropePmcPreprints(
	indexQuery: string, server: PreprintServer, resultType: "lite" | "core",
	pageSize: number, signal: AbortSignal | undefined, budgetMs: number,
): Promise<{ hitCount: number; rawResults: unknown[]; url: URL }> {
	const url = new URL(`${EUROPE_PMC_REST_BASE}/search`);
	url.search = new URLSearchParams({ query: indexQuery, resultType, cursorMark: "*", pageSize: String(pageSize), format: "json" }).toString();
	const payload = await withTimeoutSignal(
		signal,
		`${server} (Europe PMC)`,
		(effectiveSignal) => fetchEuropePmcJson(url, effectiveSignal, { timeoutMs: EUROPE_PMC_PREPRINT_TIMEOUT_MS }),
		budgetMs,
		EUROPE_PMC_PREPRINT_TIMEOUT_MS,
	);
	const hitCount = numberValue(payload.hitCount);
	const rawResults = recordValue(payload.resultList).result;
	if (hitCount === undefined || hitCount < 0 || !Array.isArray(rawResults)) throw new Error(TOPIC_ENVELOPE_MESSAGE);
	return { hitCount, rawResults, url };
}

function buildEuropePmcResponse(
	server: PreprintServer, query: string, searchMode: string, cursor: number, totalCount: number,
	results: Array<Record<string, unknown>>, endpoints: string[], note: string, fallback = false,
): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: server,
		query,
		searchMode,
		cursor,
		totalCount,
		returned: results.length,
		results,
		...(searchMode === "doi" ? {} : { hasMore: totalCount > cursor + results.length }),
		provenance: {
			docs: [...preprintDocs(), EUROPE_PMC_DOCS],
			endpoints,
			resolvedVia: "europepmc",
			...(fallback ? { fallbackFrom: "api.biorxiv.org" } : {}),
			note,
		},
	};
}

async function searchEuropePmcTopic(params: SearchParams, server: PreprintServer, query: string, options: QueryOptions): Promise<Record<string, unknown>> {
	const limit = safeLimit(params.limit);
	const bounds = topicDateBounds(options);
	const pageSize = options.cursor + limit;
	if (pageSize > EUROPE_PMC_PAGE_LIMIT) {
		throw new Error(`Europe PMC ön baskı aramasında cursor + limit ${EUROPE_PMC_PAGE_LIMIT} değerini aşamaz.`);
	}
	const resultType = options.includeAbstract ? "core" : "lite";
	const indexQuery = `SRC:PPR AND PUBLISHER:${PREPRINT_PUBLISHERS[server]} AND (${balanceTopicParens(options.searchText ?? "")})${bounds ? ` AND FIRST_PDATE:[${bounds.from} TO ${bounds.to}]` : ""}`;
	const { hitCount, rawResults, url } = await queryEuropePmcPreprints(indexQuery, server, resultType, pageSize, params.signal, requestTimeoutMs);
	// `cursor` bu yolda eşleşme ofsetidir; dağıtıcı `offset` dilimlemesini kendisi yaptığı için burada ikinci kez uygulanmaz.
	const results = rawResults.map((item) => normalizeEuropePmcPreprint(item, server, resultType)).slice(options.cursor, pageSize);
	const note = `${TOPIC_INDEX_NOTE} ${bounds ? `Etkili tarih sınırı: ${bounds.from} – ${bounds.to}.` : "Tarih sınırı uygulanmadı."}`;
	return buildEuropePmcResponse(server, query, "europepmc-topic", options.cursor, hitCount, results, [url.toString()], note);
}

async function fallbackNativeToEuropePmc(
	params: SearchParams, server: PreprintServer, query: string, doi: string | undefined,
	options: QueryOptions, nativeError: unknown, startedAt: number,
): Promise<Record<string, unknown>> {
	const budget = fallbackBudgetMs(startedAt);
	const limit = safeLimit(params.limit);
	const pageSize = doi ? limit : options.cursor + limit;
	if (budget <= 0 || pageSize > EUROPE_PMC_PAGE_LIMIT) throw nativeError;
	const expectedPub = PREPRINT_PUBLISHERS[server];
	const range = doi ? undefined : resolveWindow(options);
	const resultType: "lite" | "core" = doi || options.includeAbstract ? "core" : "lite";
	const indexQuery = doi
		? `SRC:PPR AND DOI:"${doi.replace(/[\\"]/g, "\\$&")}"`
		: `SRC:PPR AND PUBLISHER:${expectedPub} AND FIRST_PDATE:[${range!.dateFrom} TO ${range!.dateTo}]`;
	try {
		const { hitCount, rawResults, url } = await queryEuropePmcPreprints(indexQuery, server, resultType, pageSize, params.signal, budget);
		const filtered = doi
			? rawResults.filter((item) => {
				const pub = stringValue(recordValue(recordValue(item).bookOrReportDetails).publisher);
				return !pub || pub.toLowerCase() === expectedPub.toLowerCase();
			})
			: rawResults;
		const rows = filtered.map((item) => normalizeEuropePmcPreprint(item, server, resultType, !doi));
		const results = doi ? rows.slice(0, limit) : rows.slice(options.cursor, pageSize);
		const totalCount = doi && filtered.length !== rawResults.length ? filtered.length : hitCount;
		const reason = nativeError instanceof Error ? nativeError.message : String(nativeError);
		const note = doi
			? `Native ${expectedPub} DOI sorgusu başarısız oldu (${reason}); resmi Europe PMC ön baskı indeksi üzerinden çözümlendi.`
			: `Native ${expectedPub} tarih aralığı sorgusu zaman aşımına uğradı; resmi Europe PMC ön baskı indeksi üzerinden çözümlendi (${range!.dateFrom} – ${range!.dateTo}).`;
		return buildEuropePmcResponse(server, query, doi ? "doi" : "native-window", options.cursor, totalCount, results, [preprintUrl(server, doi, options).toString(), url.toString()], note, true);
	} catch {
		throwIfAborted(params.signal);
		throw nativeError;
	}
}

function normalizePreprintRecord(item: unknown, server: PreprintServer): Record<string, unknown> | undefined {
	const record = recordValue(item);
	const doi = stringValue(record.doi);
	const version = stringValue(record.version);
	if (!doi) return undefined;
	return {
		doi,
		title: stringValue(record.title),
		authors: stringValue(record.authors),
		correspondingAuthor: stringValue(record.author_corresponding),
		correspondingInstitution: stringValue(record.author_corresponding_institution),
		date: stringValue(record.date),
		version,
		type: stringValue(record.type),
		license: stringValue(record.license),
		category: stringValue(record.category),
		abstract: stringValue(record.abstract),
		funding: arrayValue(record.funding ?? record.funder),
		jatsXmlPath: stringValue(record["jats xml path"]),
		published: stringValue(record.published),
		server: stringValue(record.server) ?? server,
		url: `https://${preprintHost(server)}/content/${doi}${version ? `v${version}` : ""}`,
		doiUrl: doiUrl(doi),
	};
}

function normalizePublishedRecord(item: unknown): Record<string, unknown> {
	const record = recordValue(item);
	const biorxivDoi = stringValue(record.biorxiv_doi);
	const publishedDoi = stringValue(record.published_doi);
	return {
		preprintDoi: biorxivDoi,
		publishedDoi,
		publishedJournal: stringValue(record.published_journal),
		preprintPlatform: stringValue(record.preprint_platform),
		preprintTitle: stringValue(record.preprint_title),
		preprintAuthors: stringValue(record.preprint_authors),
		preprintCategory: stringValue(record.preprint_category),
		preprintDate: stringValue(record.preprint_date),
		publishedDate: stringValue(record.published_date),
		preprintAbstract: stringValue(record.preprint_abstract),
		correspondingAuthor: stringValue(record.preprint_author_corresponding),
		correspondingInstitution: stringValue(record.preprint_author_corresponding_institution),
		preprintDoiUrl: doiUrl(biorxivDoi),
		publishedDoiUrl: doiUrl(publishedDoi),
	};
}

async function fetchPreprintCollection(server: PreprintServer, doi: string | undefined, options: QueryOptions, signal?: AbortSignal): Promise<{ collection: unknown[]; endpoint: string; total: number }> {
	let url = preprintUrl(server, doi, options);
	if (!doi && options.recentCount !== undefined) {
		const range = resolveWindow(options);
		const firstUrl = preprintEndpoint(`/details/${server}/${range.dateFrom}/${range.dateTo}/0/json${categorySuffix(options.category)}`);
		const firstPayload = recordValue(await fetchJson(firstUrl, signal, server));
		const firstCollection = arrayValue(firstPayload.collection);
		const total = totalFromMessage(messageValue(firstPayload), firstCollection.length);
		const cursor = Math.max(total - options.recentCount, 0) + options.cursor;
		if (cursor === 0) return { collection: firstCollection, endpoint: firstUrl.toString(), total };
		url = preprintEndpoint(`/details/${server}/${range.dateFrom}/${range.dateTo}/${cursor}/json${categorySuffix(options.category)}`);
	}
	const payload = recordValue(await fetchJson(url, signal, server));
	const collection = arrayValue(payload.collection);
	return { collection, endpoint: url.toString(), total: totalFromMessage(messageValue(payload), collection.length) };
}

function normalizeRorId(query: string, options: QueryOptions): string {
	const source = (options.funderRorId ?? options.searchText ?? query).trim().replace(/\/+$/, "");
	const raw = (source.split("/").pop() ?? source).toLowerCase();
	const clean = raw.replace(/^funder:\s*/i, "").replace(/^ror:\s*/i, "");
	if (!/^[0-9a-z]{9}$/.test(clean)) {
		throw new Error(`Fon sağlayıcı sorgusu için 9 karakterli ROR kimliği gerekir; alınan değer: ${raw || query}.`);
	}
	return clean;
}

async function searchFunderPreprints(params: SearchParams, server: PreprintServer, query: string, options: QueryOptions): Promise<Record<string, unknown>> {
	const limit = safeLimit(params.limit);
	const range = resolveWindow(options);
	const rorId = normalizeRorId(query, options);
	const url = preprintEndpoint(`/funder/${server}/${range.dateFrom}/${range.dateTo}/${rorId}/${options.cursor}/json${categorySuffix(options.category)}`);
	const payload = recordValue(await fetchJson(url, params.signal, server));
	const collection = arrayValue(payload.collection);
	const results: Array<Record<string, unknown>> = [];
	for (let i = 0; i < collection.length && results.length < limit; i += 1) {
		const normalized = normalizePreprintRecord(collection[i], server);
		if (normalized) results.push(normalized);
	}
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: server,
		query,
		searchMode: "funder-ror",
		rorId,
		cursor: options.cursor,
		totalCount: totalFromMessage(messageValue(payload), collection.length),
		returned: results.length,
		results,
		provenance: { docs: preprintDocs(), endpoints: [url.toString()] },
	};
}

async function searchPublishedPreprints(params: SearchParams, server: PreprintServer, query: string, options: QueryOptions): Promise<Record<string, unknown>> {
	const limit = safeLimit(params.limit);
	const range = resolveWindow(options);
	let url: URL;
	if (options.publisher) {
		if (server !== "biorxiv") throw new Error("Yayıncı önekiyle yayımlanmış ön baskı sorgusu yalnızca bioRxiv üzerinde desteklenir.");
		if (!/^10\.\d{4,9}$/.test(options.publisher)) throw new Error(`Yayıncı öneki 10.1038 biçiminde olmalıdır; alınan değer: ${options.publisher}.`);
		url = preprintEndpoint(`/publisher/${options.publisher}/${range.dateFrom}/${range.dateTo}/${options.cursor}`);
	} else {
		url = preprintEndpoint(`/pubs/${server}/${range.dateFrom}/${range.dateTo}/${options.cursor}/json`);
	}
	const payload = recordValue(await fetchJson(url, params.signal, server));
	const collection = arrayValue(payload.collection);
	const results = collection.slice(0, limit).map(normalizePublishedRecord);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: server,
		query,
		searchMode: "published-preprints",
		cursor: options.cursor,
		totalCount: totalFromMessage(messageValue(payload), collection.length),
		returned: results.length,
		results,
		provenance: { docs: preprintDocs(), endpoints: [url.toString()] },
	};
}

function normalizeThroughMonth(through: string): string {
	const trimmed = through.trim();
	if (/^\d{4}$/.test(trimmed)) return `${trimmed}-12`;
	const ym = trimmed.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/);
	if (ym?.[1] && ym[2]) return `${ym[1]}-${ym[2].padStart(2, "0")}`;
	return trimmed.slice(0, 7);
}

function keepStatsRow(row: Record<string, unknown>, through: string | undefined): boolean {
	if (!through) return true;
	const month = stringValue(row.month);
	if (month) return month.slice(0, 7) <= normalizeThroughMonth(through);
	const year = numberValue(row.year);
	const throughYear = Number(through.slice(0, 4));
	return year === undefined || !Number.isFinite(throughYear) || year <= throughYear;
}

async function preprintStats(
	server: PreprintServer,
	query: string,
	options: QueryOptions,
	mode: "content-statistics" | "usage-statistics",
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	if (mode === "content-statistics" && server !== "biorxiv") {
		throw new Error("bioRxiv içerik özeti istatistikleri source=biorxiv üzerinden alınır; sunucuya özgü bioRxiv/medRxiv kullanım istatistikleri için usage-stats kullanın.");
	}
	const endpointPath = mode === "content-statistics"
		? `/sum/${options.interval}/json`
		: `/usage/${options.interval}/${server}/json`;
	const url = preprintEndpoint(endpointPath);
	const payload = recordValue(await fetchJson(url, signal, server));
	const rowsKey = Object.keys(payload).find((key) => key !== "messages");
	const rows = arrayValue(rowsKey ? payload[rowsKey] : []).map(recordValue).filter((row) => keepStatsRow(row, options.through));
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: server,
		query,
		searchMode: mode,
		interval: options.interval === "y" ? "yearly" : "monthly",
		through: options.through,
		returned: rows.length,
		results: rows,
		provenance: { docs: preprintDocs(), endpoints: [url.toString()] },
	};
}

export async function searchPreprints(params: SearchParams, server: PreprintServer): Promise<Record<string, unknown>> {
	const query = cleanQuery(params.query);
	const options = parseQueryOptions(query);
	if (/^categories$/i.test(query)) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: server,
			query,
			searchMode: "categories",
			returned: BIORXIV_CATEGORIES.length,
			results: [...BIORXIV_CATEGORIES],
			provenance: {
				docs: preprintDocs(),
				note: "bioRxiv konu kategorisi listesi KATIP'e ait bağlayıcı üstverisi olarak yansıtılmıştır.",
			},
		};
	}
	if (/^(content-stats|content statistics|stats:content)\b/i.test(query)) {
		return preprintStats(server, query, options, "content-statistics", params.signal);
	}
	if (/^(usage-stats|usage statistics|stats:usage)\b/i.test(query)) {
		return preprintStats(server, query, options, "usage-statistics", params.signal);
	}
	if (/^(?:published|pubs)(?::|$)/i.test(query) || (/^(?:published|pubs)\s+/i.test(query) && !options.searchText) || options.publisher) {
		return searchPublishedPreprints(params, server, query, options);
	}
	if (
		/^(?:funder|ror):/i.test(query)
		|| (/^(?:funder|ror)\s+/i.test(query) && /^(?:https?:\/\/ror\.org\/)?[0-9a-z]{9}\/?$/i.test(options.searchText ?? ""))
		|| options.funderRorId
	) {
		return searchFunderPreprints(params, server, query, options);
	}

	const limit = safeLimit(params.limit);
	const doi = normalizePreprintDoi(query) ?? (options.searchText ? normalizePreprintDoi(options.searchText) : undefined);
	// Normal konu sorgusu artık tarih sınırı olmadan Europe PMC ön baskı
	// indeksinde yürür; kategori/recent_count özel native kipleri yerinde kalır.
	if (!doi && options.searchText && options.category === undefined && options.recentCount === undefined) {
		const rawTopicText = query.replace(OPTION_STRIP_RE, "").replace(DATE_RANGE_GLOBAL_RE, "").replace(/\s+/g, " ").trim();
		return searchEuropePmcTopic(params, server, query, { ...options, searchText: rawTopicText || options.searchText });
	}
	const nativeStartedAt = Date.now();
	let fetched: { collection: unknown[]; endpoint: string; total: number };
	try {
		fetched = await fetchPreprintCollection(server, doi, options, params.signal);
	} catch (error) {
		const isDateOnlyWindow = !doi && !options.searchText && options.category === undefined && options.recentCount === undefined;
		if ((doi && shouldFallbackNativeDoi(error, params.signal)) || (isDateOnlyWindow && !params.signal?.aborted && isTimeoutError(error))) {
			return fallbackNativeToEuropePmc(params, server, query, doi, options, error, nativeStartedAt);
		}
		throw error;
	}
	const locallyFiltered = !doi && Boolean(options.searchText);
	const results: Array<Record<string, unknown>> = [];
	if (locallyFiltered) {
		const queryLower = options.searchText!.toLowerCase();
		for (let i = 0; i < fetched.collection.length && results.length < limit; i += 1) {
			const record = normalizePreprintRecord(fetched.collection[i], server);
			if (!record) continue;
			if ([record.title, record.abstract, record.authors, record.category, record.doi]
				.some((value) => String(value ?? "").toLowerCase().includes(queryLower))) {
				results.push(record);
			}
		}
	} else {
		for (let i = 0; i < fetched.collection.length && results.length < limit; i += 1) {
			const record = normalizePreprintRecord(fetched.collection[i], server);
			if (record) results.push(record);
		}
	}
	const range = resolveWindow(options);
	const nativeNote = `Native ${PREPRINT_PUBLISHERS[server]} aralığı ${range.dateFrom} – ${range.dateTo}; imleç ${options.cursor}; API ${fetched.collection.length} kayıt döndürdü, native toplam ${fetched.total}.`;
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: server,
		query,
		searchMode: doi ? "doi" : locallyFiltered ? "native-window-filter" : "native-window",
		cursor: options.cursor,
		// Yerel süzgeç çalıştığında native toplam sorgu eşleşme sayısı değildir.
		...(locallyFiltered ? {} : { totalCount: fetched.total }),
		returned: results.length,
		results,
		provenance: {
			docs: preprintDocs(),
			endpoints: [fetched.endpoint],
			...(doi ? {} : {
				note: locallyFiltered
					? `${nativeNote} Yalnızca dönen native sayfa yerelde süzüldü; boş sayfa tüm arşivde eşleşme yok demek değildir. Tarih sınırı olmayan konu araması için kategori/recent_count seçeneği olmadan sorgulayın.`
					: nativeNote,
			}),
		},
	};
}
