import { readDatabaseEnv } from "./database-env.js";
import { mapWithConcurrency } from "./database-utils.js";
import { dbFetch, parseRetryAfterMs, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";
import { copyrightOnlyFromPubmedXml, parseFullTextXml, parseJatsPermissionsXml, parsePubmedArticles } from "./science-database-pubmed-parsers.js";
import { withNcbiRateLimit } from "./ncbi-rate-limit.js";
import { EUROPE_PMC_DOCS, EUROPE_PMC_REST_BASE, fetchEuropePmcJson, fetchEuropePmcText } from "./science-database-europepmc-http.js";

export type PubMedSearchParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

const NCBI_EUTILS_BASE = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const PMC_IDCONV_URL = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/";
const NCBI_EUTILS_DOCS = "https://www.ncbi.nlm.nih.gov/books/NBK25499/";
const PMC_IDCONV_DOCS = "https://pmc.ncbi.nlm.nih.gov/tools/id-converter-api/";
const DEFAULT_LIMIT = 5;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 25_000;

let requestTimeoutMs = REQUEST_TIMEOUT_MS;

/** Test seam: shorten the request budget so timeout cases need not wait 25s. */
export function setRequestTimeoutForTests(ms: number): void {
	requestTimeoutMs = ms > 0 ? ms : REQUEST_TIMEOUT_MS;
}

type QueryOptions = Record<string, string>;
type CitationInput = {
	author?: string;
	first_page?: string;
	journal?: string;
	key?: string;
	volume?: string;
	year?: string;
};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function listValue(value: unknown): unknown[] {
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
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function cleanQuery(query: string): string {
	const clean = query.trim();
	if (!clean) throw new Error("PubMed araması için boş olmayan bir sorgu gerekir.");
	return clean;
}

function ncbiIdentityParams(): Record<string, string> {
	const email = readDatabaseEnv("NCBI_EMAIL");
	const apiKey = readDatabaseEnv("NCBI_API_KEY");
	return {
		tool: "katip",
		...(email ? { email } : {}),
		...(apiKey ? { api_key: apiKey } : {}),
	};
}

// The PMC ID Converter is a separate service that documents no api_key support,
// so it gets identity params without the key.
function pmcIdentityParams(): Record<string, string> {
	const email = readDatabaseEnv("NCBI_EMAIL");
	return {
		tool: "katip",
		...(email ? { email } : {}),
	};
}

function scrubEndpoint(endpoint: string): string {
	const url = new URL(endpoint);
	if (url.searchParams.has("api_key")) url.searchParams.set("api_key", "[redacted]");
	return url.toString();
}

function prune<T extends Record<string, unknown>>(record: T): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

// The abort timer stays armed across the body read: fetch resolves on headers,
// so clearing it earlier would leave a stalled body hanging forever.
// Pacing keeps one process under NCBI's limit, but subagents run in their own
// processes and an IP can be shared, so a 429 is retried once after a pause.
const NCBI_MAX_RETRIES = 3;
const NCBI_RETRY_BASE_MS = 1_000;
const NCBI_RETRY_MAX_MS = 10_000;

let ncbiRetryBaseMs = NCBI_RETRY_BASE_MS;

/** Test seam: shorten 429 backoff base delay so retry tests finish quickly. */
export function setRetryBaseDelayForTests(ms?: number): void {
	ncbiRetryBaseMs = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : NCBI_RETRY_BASE_MS;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const onAbort = () => {
		clearTimeout(timer);
		resolve(false);
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve(true);
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

async function send<T>(url: URL, accept: string, read: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> {
	for (let attempt = 0; ; attempt += 1) {
		if (signal?.aborted) break;
		const result = await withNcbiRateLimit(url, async (): Promise<{ retry: true; waitMs: number } | { value: T }> => {
			const response = await dbFetch(url, {
				headers: {
					accept,
					"user-agent": "katip-pubmed-tools/1.0 (https://github.com/hypsunk/katip)",
				},
				signal: requestSignal(signal, requestTimeoutMs),
			});
			if (response.status === 429 && attempt < NCBI_MAX_RETRIES) {
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				void response.body?.cancel?.().catch(() => {});
				const expDelay = ncbiRetryBaseMs * (2 ** attempt);
				const waitMs = Math.min(NCBI_RETRY_MAX_MS, retryAfterMs !== undefined ? retryAfterMs : expDelay);
				return { retry: true, waitMs };
			}
			return { value: await read(response) };
		});
		if ("value" in result) return result.value;
		const completed = await sleepAbortable(result.waitMs, signal);
		if (!completed) break;
	}
	throw new DOMException("PubMed isteği iptal edildi.", "AbortError");
}

function assertOk(response: Response): void {
	if (!response.ok) {
		void response.body?.cancel?.().catch(() => {});
		throw new ScienceDatabaseRequestError(`PubMed isteği başarısız: ${response.status} ${response.statusText}`, response.status);
	}
}

async function fetchJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
	return send(url, "application/json", async (response) => {
		assertOk(response);
		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		const trimmed = (await response.text()).trimStart();
		if (contentType.includes("text/html") || trimmed.startsWith("<")) {
			throw new ScienceDatabaseRequestError("PubMed JSON yerine HTML yanıtı döndürdü.", response.status);
		}
		try {
			return recordValue(JSON.parse(trimmed));
		} catch {
			throw new ScienceDatabaseRequestError("PubMed yanıtı geçerli JSON değil.", response.status);
		}
	}, signal);
}

async function fetchText(url: URL, accept = "application/xml,text/xml,text/plain,*/*", signal?: AbortSignal): Promise<string> {
	return send(url, accept, async (response) => {
		assertOk(response);
		return response.text();
	}, signal);
}

function queryOptions(query: string): QueryOptions {
	const options: QueryOptions = {};
	const pattern = /(?:^|\s)([a-zA-Z_][\w-]*)=(?:"([^"]*)"|'([^']*)'|([^\s;]+))/g;
	for (const match of query.matchAll(pattern)) {
		options[match[1]!.toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
	}
	return options;
}

function removeOptions(query: string): string {
	return query.replace(/(?:^|\s)[a-zA-Z_][\w-]*=(?:"[^"]*"|'[^']*'|[^\s;]+)/g, " ").replace(/\s+/g, " ").trim();
}

function stripMode(query: string, modes: string[]): string {
	const clean = query.trim();
	for (const mode of modes) {
		const pattern = new RegExp(`^${mode}(?::|\\s+)\\s*`, "i");
		if (pattern.test(clean)) return clean.replace(pattern, "").trim();
	}
	return clean;
}

function splitIds(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(/[\s,;]+/)
		.map((id) => id.trim())
		.filter(Boolean);
}

function parseIdList(query: string, modes: string[], optionKeys: string[] = ["ids", "pmids", "pmcids"]): string[] {
	const body = stripMode(query, modes);
	const options = queryOptions(body);
	const ids = optionKeys.flatMap((key) => splitIds(options[key]));
	const rest = splitIds(removeOptions(body));
	const combined = [...ids, ...rest];
	const seen = new Set<string>();
	return combined.filter((id) => {
		const key = id.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function normalizePmcid(value: string): string {
	const clean = value.trim().replace(/^pmcid\s*:/i, "");
	if (/^\d+$/.test(clean)) return `PMC${clean}`;
	if (/^PMC\d+$/i.test(clean)) return clean.toUpperCase();
	return clean.toUpperCase();
}

function parseMode(query: string): string {
	const clean = query.trim();
	if (/^(?:convert|ids?):/i.test(clean) || (/^(?:convert|ids?)\s+/i.test(clean) && /(?:^|\s)(?:ids|id_type|idtype)=|^(?:convert|ids?)\s+(?:\d+|PMC\d+|10\.\d{4,9}\/)/i.test(clean))) return "id-conversion";
	if (/^(?:metadata|article|get|pmid):/i.test(clean) || (/^(?:metadata|article|get|pmid)\s+/i.test(clean) && /(?:^|\s)(?:pmids|ids)=|^(?:metadata|article|get|pmid)\s+(?:pmid:\s*)?\d+/i.test(clean))) return "metadata";
	if (/^\d+(?:[\s,;]+\d+)*$/.test(clean)) return "metadata";
	if (/^(?:related|links?):/i.test(clean) || (/^(?:related|links?)\s+/i.test(clean) && /(?:^|\s)(?:pmids|ids|link_type|linkname)=|^(?:related|links?)\s+\d+/i.test(clean))) return "related";
	if (/^(?:fulltext|full-text|pmc):/i.test(clean) || /^PMC\d+$/i.test(clean) || (/^(?:fulltext|full-text|pmc)\s+/i.test(clean) && /(?:^|\s)(?:pmcids|ids)=|^(?:fulltext|full-text|pmc)\s+(?:pmcid:\s*)?(?:PMC)?\d+/i.test(clean))) return "fulltext";
	if (/^(?:copyright|license):/i.test(clean) || (/^(?:copyright|license)\s+/i.test(clean) && /(?:^|\s)(?:pmids|ids)=|^(?:copyright|license)\s+(?:pmid:\s*)?\d+/i.test(clean))) return "copyright";
	if (/^(?:citation|citmatch):/i.test(clean) || (/^(?:citation|citmatch)\s+/i.test(clean) && /(?:^|\s)(?:journal|year|volume|first_page|page|author|key)=/i.test(clean))) return "citation-lookup";
	return "search";
}

function articleId(doc: Record<string, unknown>, idType: string): string | undefined {
	for (const item of listValue(doc.articleids)) {
		const record = recordValue(item);
		if (stringValue(record.idtype)?.toLowerCase() === idType) return stringValue(record.value);
	}
	return undefined;
}

function authorNames(value: unknown): string[] {
	return listValue(value)
		.map((author) => stringValue(recordValue(author).name))
		.filter((name): name is string => Boolean(name))
		.slice(0, 8);
}

function normalizePubmedDate(value: string | undefined, boundary: "from" | "to"): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (/^\d{4}$/.test(trimmed)) return boundary === "from" ? `${trimmed}/01/01` : `${trimmed}/12/31`;
	if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed.replace(/-/g, "/");
	return trimmed;
}

async function searchArticles(params: PubMedSearchParams, rawQuery?: string): Promise<Record<string, unknown>> {
	const query = cleanQuery(rawQuery ?? params.query);
	const options = queryOptions(query);
	const searchTerm = removeOptions(stripMode(query, ["search"])) || query;
	const limit = safeLimit(params.limit ?? numberValue(options.max_results) ?? numberValue(options.max));
	const retstart = Math.max(0, Math.floor(numberValue(options.retstart) ?? 0));
	const mindate = normalizePubmedDate(options.date_from ?? options.year_from, "from");
	const maxdate = normalizePubmedDate(options.date_to ?? options.year_to, "to");
	const searchUrl = new URL(`${NCBI_EUTILS_BASE}/esearch.fcgi`);
	searchUrl.search = new URLSearchParams({
		db: "pubmed",
		retmode: "json",
		retmax: String(limit),
		retstart: String(retstart),
		sort: options.sort ?? params.sort ?? "relevance",
		term: searchTerm,
		...(mindate || maxdate ? { datetype: options.datetype ?? "pdat" } : {}),
		...(mindate ? { mindate } : {}),
		...(maxdate ? { maxdate } : {}),
		...ncbiIdentityParams(),
	}).toString();
	const search = await fetchJson(searchUrl, params.signal);
	const esearch = recordValue(search.esearchresult);
	const searchError = stringValue(search.error) ?? stringValue(esearch.ERROR);
	if (searchError) {
		throw new ScienceDatabaseRequestError(`PubMed esearch hatası: ${searchError}`, 400);
	}
	const ids = listValue(esearch.idlist)
		.map((id) => stringValue(id))
		.filter((id): id is string => Boolean(id));
	const endpoints = [scrubEndpoint(searchUrl.toString())];
	if (!ids.length) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "pubmed",
			mode: "search",
			query: searchTerm,
			totalCount: numberValue(esearch.count) ?? 0,
			returned: 0,
			queryTranslation: stringValue(esearch.querytranslation),
			hasMore: false,
			results: [],
			provenance: { docs: NCBI_EUTILS_DOCS, endpoints },
		};
	}
	const summaryUrl = new URL(`${NCBI_EUTILS_BASE}/esummary.fcgi`);
	summaryUrl.search = new URLSearchParams({
		db: "pubmed",
		id: ids.join(","),
		retmode: "json",
		...ncbiIdentityParams(),
	}).toString();
	endpoints.push(scrubEndpoint(summaryUrl.toString()));
	const summary = await fetchJson(summaryUrl, params.signal);
	const result = recordValue(summary.result);
	const results = ids.flatMap((id) => {
		const doc = recordValue(result[id]);
		if (!Object.keys(doc).length || stringValue(doc.error)) return [];
		const doi = articleId(doc, "doi");
		return [prune({
			pmid: id,
			title: stringValue(doc.title),
			journal: stringValue(doc.fulljournalname) ?? stringValue(doc.source),
			publicationDate: stringValue(doc.pubdate) ?? stringValue(doc.epubdate),
			authors: authorNames(doc.authors),
			doi,
			publicationTypes: listValue(doc.pubtype).map((item) => stringValue(item)).filter(Boolean),
			url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
			doiUrl: doi ? `https://doi.org/${doi}` : undefined,
		})];
	});
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "search",
		query: searchTerm,
		totalCount: numberValue(esearch.count) ?? results.length,
		returned: results.length,
		retstart,
		queryTranslation: stringValue(esearch.querytranslation),
		hasMore: retstart + results.length < (numberValue(esearch.count) ?? results.length),
		results,
		provenance: { docs: NCBI_EUTILS_DOCS, endpoints },
	};
}

async function fetchArticleMetadata(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const pmids = parseIdList(params.query, ["metadata", "article", "get", "pmid"], ["pmids", "ids"]);
	if (!pmids.length) throw new Error("PubMed üstveri sorgusu için en az bir PMID gerekir.");
	const url = new URL(`${NCBI_EUTILS_BASE}/efetch.fcgi`);
	url.search = new URLSearchParams({
		db: "pubmed",
		id: pmids.slice(0, MAX_LIMIT).join(","),
		retmode: "xml",
		...ncbiIdentityParams(),
	}).toString();
	const xml = await fetchText(url, undefined, params.signal);
	const results = parsePubmedArticles(xml);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "metadata",
		query: params.query,
		requestedPmids: pmids,
		returned: results.length,
		results,
		importantLegalNotice: "Yanıtlarda makale üstverisini kullanırken PubMed ve döndürülen DOI bağlantılarına atıf yapın.",
		provenance: { docs: NCBI_EUTILS_DOCS, endpoints: [scrubEndpoint(url.toString())] },
	};
}

async function convertArticleIds(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const options = queryOptions(params.query);
	const ids = parseIdList(params.query, ["convert", "id", "ids"], ["ids"]);
	if (!ids.length) throw new Error("PubMed kimlik dönüştürmesi için kimlikler gerekir; örneğin convert:35486828 id_type=pmid.");
	const inferredIdType = ids.every((id) => /^PMC\d+$/i.test(id))
		? "pmcid"
		: ids.every((id) => /^10\.\d{4,9}\/\S+$/.test(id))
			? "doi"
			: "pmid";
	const idType = (options.id_type ?? options.idtype ?? inferredIdType).toLowerCase();
	const url = new URL(PMC_IDCONV_URL);
	url.search = new URLSearchParams({
		ids: ids.slice(0, MAX_LIMIT).join(","),
		format: "json",
		idtype: idType,
		...pmcIdentityParams(),
	}).toString();
	const payload = await fetchJson(url, params.signal);
	if (stringValue(payload.status)?.toLowerCase() === "error") {
		throw new ScienceDatabaseRequestError(`PMC ID Converter hatası: ${stringValue(payload.message) ?? "bilinmeyen hata"}`, 400);
	}
	const records = listValue(payload.records).map((item) => {
		const record = recordValue(item);
		return prune({
			requestedId: stringValue(record["requested-id"]) ?? stringValue(record.requested_id),
			pmid: stringValue(record.pmid),
			pmcid: stringValue(record.pmcid),
			doi: stringValue(record.doi),
			status: stringValue(record.status),
			error: stringValue(record.errmsg),
			pubmedUrl: stringValue(record.pmid) ? `https://pubmed.ncbi.nlm.nih.gov/${stringValue(record.pmid)}/` : undefined,
			pmcUrl: stringValue(record.pmcid) ? `https://pmc.ncbi.nlm.nih.gov/articles/${stringValue(record.pmcid)}/` : undefined,
			doiUrl: stringValue(record.doi) ? `https://doi.org/${stringValue(record.doi)}` : undefined,
		});
	});
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "id-conversion",
		query: params.query,
		idType,
		returned: records.length,
		results: records,
		provenance: { docs: PMC_IDCONV_DOCS, endpoints: [scrubEndpoint(url.toString())] },
	};
}

async function relatedArticles(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const options = queryOptions(params.query);
	const pmids = parseIdList(params.query, ["related", "link", "links"], ["pmids", "ids"]);
	if (!pmids.length) throw new Error("PubMed ilgili makale sorgusu için en az bir PMID gerekir.");
	const linkType = options.link_type ?? options.linkname ?? "pubmed_pubmed";
	const db = linkType.split("_")[1] || "pubmed";
	const maxResults = Math.max(1, Math.min(Math.floor(numberValue(options.max_results) ?? numberValue(options.max) ?? params.limit ?? DEFAULT_LIMIT), MAX_LIMIT));
	const url = new URL(`${NCBI_EUTILS_BASE}/elink.fcgi`);
	url.search = new URLSearchParams({
		dbfrom: "pubmed",
		db,
		id: pmids.slice(0, MAX_LIMIT).join(","),
		retmode: "json",
		linkname: linkType,
		...ncbiIdentityParams(),
	}).toString();
	const payload = await fetchJson(url, params.signal);
	const linksets = listValue(payload.linksets).map((item) => {
		const linkset = recordValue(item);
		return {
			dbfrom: stringValue(linkset.dbfrom),
			ids: listValue(linkset.ids).map((id) => stringValue(id)).filter(Boolean),
			linksetdbs: listValue(linkset.linksetdbs).map((dbRecord) => {
				const record = recordValue(dbRecord);
				return {
					dbto: stringValue(record.dbto),
					linkname: stringValue(record.linkname),
					links: listValue(record.links).map((id) => stringValue(id)).filter(Boolean).slice(0, maxResults),
				};
			}),
		};
	});
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "related",
		query: params.query,
		linkType,
		requestedPmids: pmids,
		linksets,
		returned: linksets.reduce((sum, linkset) => sum + linkset.linksetdbs.reduce((inner, dbRecord) => inner + dbRecord.links.length, 0), 0),
		provenance: { docs: NCBI_EUTILS_DOCS, endpoints: [scrubEndpoint(url.toString())] },
	};
}

async function fullTextArticles(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const ids = parseIdList(params.query, ["fulltext", "full-text", "pmc"], ["pmcids", "ids"]);
	if (!ids.length) throw new Error("PubMed tam metin sorgusu için PMCID gerekir; örneğin fulltext:PMC5815332.");
	const targets = ids.slice(0, Math.min(safeLimit(params.limit), 5));
	const fetchedItems = await mapWithConcurrency(targets, 3, async (raw) => {
		const itemEndpoints: string[] = [];
		const pmcid = normalizePmcid(raw);
		const availabilityUrl = new URL(`${EUROPE_PMC_REST_BASE}/search`);
		availabilityUrl.searchParams.set("query", `PMCID:${pmcid}`);
		availabilityUrl.searchParams.set("format", "json");
		availabilityUrl.searchParams.set("resultType", "core");
		availabilityUrl.searchParams.set("pageSize", "1");
		itemEndpoints.push(availabilityUrl.toString());
		const availability = await fetchEuropePmcJson(availabilityUrl, params.signal);
		const hit = recordValue(listValue(recordValue(availability.resultList).result)[0]);
		const hitPmid = stringValue(hit.pmid) ?? (stringValue(hit.source)?.toUpperCase() === "MED" && /^\d+$/.test(stringValue(hit.id) ?? "") ? stringValue(hit.id) : undefined);
		const resolvedPmcid = stringValue(hit.pmcid)?.toUpperCase();
		if (resolvedPmcid !== pmcid) {
			return {
				endpoints: itemEndpoints,
				result: {
					inputId: raw,
					pmcid,
					found: false,
					fullTextAvailable: false,
					fullTextStatus: "not_found",
					detail: "PMCID, Europe PMC üzerinden çözümlenemedi.",
				},
			};
		}
		if (String(hit.isOpenAccess ?? "").toUpperCase() !== "Y") {
			return {
				endpoints: itemEndpoints,
				result: prune({
					inputId: raw,
					pmcid,
					pmid: hitPmid,
					doi: stringValue(hit.doi),
					title: stringValue(hit.title),
					found: true,
					fullTextAvailable: false,
					fullTextStatus: "not_open_access",
					url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
				}),
			};
		}
		const fullTextUrl = new URL(`${EUROPE_PMC_REST_BASE}/${encodeURIComponent(pmcid)}/fullTextXML`);
		itemEndpoints.push(fullTextUrl.toString());
		const fetched = await fetchEuropePmcText(fullTextUrl, params.signal);
		if (!fetched.text) {
			return {
				endpoints: itemEndpoints,
				result: prune({
					inputId: raw,
					pmcid,
					pmid: hitPmid,
					doi: stringValue(hit.doi),
					title: stringValue(hit.title),
					found: true,
					fullTextAvailable: false,
					fullTextStatus: fetched.status === 404 ? "xml_not_available" : "not_retrieved",
					url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
				}),
			};
		}
		return { endpoints: itemEndpoints, result: parseFullTextXml(fetched.text, pmcid, hit) };
	});
	const results = fetchedItems.map((item) => item.result);
	const endpoints = fetchedItems.flatMap((item) => item.endpoints);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "fulltext",
		query: params.query,
		delegatedSource: "Europe PMC açık erişimli fullTextXML",
		returned: results.length,
		results,
		importantLegalNotice: "Döndürülen tam metin bölüm alıntılarını kullanırken PubMed/PMC ve DOI bağlantılarına atıf yapın.",
		provenance: { docs: [NCBI_EUTILS_DOCS, EUROPE_PMC_DOCS], endpoints },
	};
}

async function copyrightStatus(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const pmids = parseIdList(params.query, ["copyright", "license"], ["pmids", "ids"]);
	if (!pmids.length) throw new Error("PubMed telif hakkı sorgusu için en az bir PMID gerekir.");
	const boundedPmids = pmids.slice(0, MAX_LIMIT);
	const idParam = boundedPmids.join(",");
	const idconvUrl = new URL(PMC_IDCONV_URL);
	idconvUrl.search = new URLSearchParams({
		ids: idParam,
		format: "json",
		idtype: "pmid",
		...pmcIdentityParams(),
	}).toString();
	const efetchUrl = new URL(`${NCBI_EUTILS_BASE}/efetch.fcgi`);
	efetchUrl.search = new URLSearchParams({
		db: "pubmed",
		id: idParam,
		retmode: "xml",
		...ncbiIdentityParams(),
	}).toString();
	const endpoints: string[] = [scrubEndpoint(idconvUrl.toString()), scrubEndpoint(efetchUrl.toString())];
	const [idconv, pubmedXml] = await Promise.all([
		fetchJson(idconvUrl, params.signal),
		fetchText(efetchUrl, undefined, params.signal),
	]);
	const idMap = new Map<string, Record<string, unknown>>();
	for (const item of listValue(idconv.records)) {
		const record = recordValue(item);
		const pmid = stringValue(record.pmid) ?? stringValue(record["requested-id"]);
		if (pmid) idMap.set(pmid, record);
	}
	const pubmedCopyright = copyrightOnlyFromPubmedXml(pubmedXml);
	const items = await mapWithConcurrency(boundedPmids, 3, async (pmid) => {
		const mapped = idMap.get(pmid) ?? {};
		const pmcid = stringValue(mapped.pmcid);
		const doi = stringValue(mapped.doi);
		const pubmedStatement = stringValue(pubmedCopyright.get(pmid));
		let pmcLicense: Record<string, unknown> | undefined;
		let pmcCopyright: Record<string, unknown> | undefined;
		let endpoint: string | undefined;
		if (pmcid) {
			if (params.signal?.aborted) throw new DOMException("PubMed isteği iptal edildi.", "AbortError");
			const fullTextUrl = new URL(`${EUROPE_PMC_REST_BASE}/${encodeURIComponent(pmcid.toUpperCase())}/fullTextXML`);
			endpoint = fullTextUrl.toString();
			const fetched = await fetchEuropePmcText(fullTextUrl, params.signal);
			if (fetched.text) {
				const rights = parseJatsPermissionsXml(fetched.text);
				pmcLicense = rights.license;
				pmcCopyright = rights.copyright;
			}
		}
		const hasPmcRights = Boolean(stringValue(pmcLicense?.type) || stringValue(pmcLicense?.url) || stringValue(pmcCopyright?.statement));
		const source = hasPmcRights ? "pmc" : pubmedStatement ? "pubmed" : "not_available";
		const isOpenAccess = Boolean(pmcLicense?.isOpenAccess);
		return {
			endpoint,
			source,
			isOpenAccess,
			result: prune({
				pmid,
				pmcid,
				doi,
				copyright: prune({
					statement: stringValue(pmcCopyright?.statement) ?? pubmedStatement,
					year: numberValue(pmcCopyright?.year),
				}),
				license: prune({
					type: stringValue(pmcLicense?.type),
					url: stringValue(pmcLicense?.url),
					isOpenAccess,
				}),
				source,
				checkedSources: ["pubmed", ...(pmcid ? ["pmc"] : [])],
				availableAt: prune({
					pubmedUrl: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
					pmcUrl: pmcid ? `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/` : undefined,
					doiUrl: doi ? `https://doi.org/${doi}` : undefined,
				}),
			}),
		};
	});
	const results = new Array<Record<string, unknown>>(items.length);
	let foundInPubmed = 0;
	let foundInPmc = 0;
	let notFound = 0;
	let openAccessCount = 0;
	for (let i = 0; i < items.length; i += 1) {
		const item = items[i]!;
		results[i] = item.result;
		if (item.endpoint) endpoints.push(item.endpoint);
		if (item.source === "pubmed") foundInPubmed += 1;
		else if (item.source === "pmc") foundInPmc += 1;
		else notFound += 1;
		if (item.isOpenAccess) openAccessCount += 1;
	}
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "copyright",
		query: params.query,
		returned: results.length,
		results,
		summary: {
			totalChecked: results.length,
			foundInPubmed,
			foundInPmc,
			notFound,
			openAccessCount,
		},
		provenance: { docs: [NCBI_EUTILS_DOCS, PMC_IDCONV_DOCS, EUROPE_PMC_DOCS], endpoints },
	};
}

function parseCitationInputs(query: string): CitationInput[] {
	const body = stripMode(query, ["citation", "citmatch"]);
	const chunks = body.split(/\s*;\s*/).map((chunk) => chunk.trim()).filter(Boolean);
	const citations = chunks.map((chunk, index) => {
		const options = queryOptions(chunk);
		return prune({
			journal: options.journal,
			year: options.year,
			volume: options.volume,
			first_page: options.first_page ?? options.page,
			author: options.author,
			key: options.key ?? `citation-${index + 1}`,
		}) as CitationInput;
	});
	return citations.filter((citation) => citation.journal || citation.year || citation.first_page || citation.author);
}

function citationLine(citation: CitationInput): string {
	return [
		citation.journal ?? "",
		citation.year ?? "",
		citation.volume ?? "",
		citation.first_page ?? "",
		citation.author ?? "",
		citation.key ?? "",
		"",
	].join("|");
}

async function citationLookup(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const citations = parseCitationInputs(params.query);
	if (!citations.length) {
		throw new Error("PubMed atıf sorgusu için citation journal=Nature year=2020 volume=580 first_page=123 author=Smith gibi alanlar gerekir.");
	}
	const batch = citations.slice(0, MAX_LIMIT);
	const url = new URL(`${NCBI_EUTILS_BASE}/ecitmatch.cgi`);
	url.search = new URLSearchParams({
		db: "pubmed",
		retmode: "text",
		bdata: batch.map(citationLine).join("\n"),
		...ncbiIdentityParams(),
	}).toString();
	const text = await fetchText(url, "text/plain,*/*", params.signal);
	const lines = text.trim().split(/\r?\n/).filter(Boolean);
	const byKey = new Map<string, string[]>();
	for (const line of lines) {
		const parts = line.split("|");
		const key = parts[5]?.trim();
		if (key && !byKey.has(key)) byKey.set(key, parts);
	}
	const results = batch.map((citation, index) => {
		const parts = (citation.key ? byKey.get(citation.key) : undefined) ?? (lines[index] ?? "").split("|");
		const rawToken = parts[6]?.trim() || undefined;
		const pmid = rawToken && /^\d+$/.test(rawToken) ? rawToken : undefined;
		const status = pmid ? "found" : rawToken?.toUpperCase().startsWith("AMBIGUOUS") ? "ambiguous" : "not_found";
		return prune({
			...citation,
			pmid,
			status,
			...(!pmid && rawToken ? { detail: rawToken } : {}),
			pubmedUrl: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : undefined,
		});
	});
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "pubmed",
		mode: "citation-lookup",
		query: params.query,
		returned: results.length,
		results,
		provenance: { docs: NCBI_EUTILS_DOCS, endpoints: [scrubEndpoint(url.toString())] },
	};
}

export async function searchPubMed(params: PubMedSearchParams): Promise<Record<string, unknown>> {
	const mode = parseMode(params.query);
	if (mode === "metadata") return fetchArticleMetadata(params);
	if (mode === "id-conversion") return convertArticleIds(params);
	if (mode === "related") return relatedArticles(params);
	if (mode === "fulltext") return fullTextArticles(params);
	if (mode === "copyright") return copyrightStatus(params);
	if (mode === "citation-lookup") return citationLookup(params);
	return searchArticles(params);
}
