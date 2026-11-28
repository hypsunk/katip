import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { parseRetryAfterMs, requestSignal, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

const DATACITE_BASE = "https://api.datacite.org/dois";
const DATACITE_DOCS = "https://support.datacite.org/docs/api";
const BASE_USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const MAX_OFFSET_RESULTS = 10_000;
const DEFAULT_ABSTRACT_CHARS = 4_000;
const MAX_AUTHORS = 12;
const MAX_RELATED_IDENTIFIERS = 20;
const BATCH_MAX_DOIS = 25;
const BATCH_MAX_URL_LENGTH = 1_800;
const MIN_GAP_POLITE_MS = 350;
const MIN_GAP_ANON_MS = 650;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;

const dataCitePacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setDataCiteTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export type DataCiteSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	sort?: "pub_date" | "relevance";
	source?: string;
};

export type DataCiteBatchOptions = {
	abstractChars?: number;
	endpoints?: string[];
	// Toplu zenginleştirmeyi çağıranın iptali istekleri de keser.
	signal?: AbortSignal;
};

export type DataCiteBatchResult = {
	byDoi: Map<string, Record<string, unknown>>;
	endpoints: string[];
	notFound: string[];
};

type ParsedDataCiteQuery =
	| { doi: string; mode: "doi" }
	| {
		mode: "search";
		publisher?: string;
		resourceTypes?: string[];
		searchText: string;
		yearFrom?: string;
		yearTo?: string;
	};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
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
	return Math.max(1, Math.min(Math.floor(value), 20_000));
}

function truncateText(value: string | undefined, maxChars: number): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length > maxChars ? `${clean.slice(0, maxChars).trimEnd()}...` : clean;
}

function sleep(ms: number): Promise<void> {
	const pending = Promise.withResolvers<void>();
	setTimeout(pending.resolve, ms);
	return pending.promise;
}

function politeMailto(): string | undefined {
	return readDatabaseEnv("DATACITE_MAILTO")
		|| readDatabaseEnv("CROSSREF_MAILTO")
		|| readDatabaseEnv("NCBI_EMAIL");
}

function publicEndpoint(url: URL): string {
	const clean = new URL(url.toString());
	clean.searchParams.delete("mailto");
	return clean.toString();
}

function doiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function escapeLuceneQuoted(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function parseDataCiteQuery(rawQuery: string): ParsedDataCiteQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("DataCite araması için boş olmayan bir sorgu veya DOI gerekir.");
	}
	const strippedDoi = trimmed.replace(/^datacite_doi\s*:\s*/i, "").trim();
	const doi = normalizeDoi(strippedDoi);
	if (doi) return { doi, mode: "doi" };

	const resourceTypes: string[] = [];
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	let publisher: string | undefined;

	const cleaned = trimmed
		.replace(/(?:^|\s)(type|resource_type|resource-type-id|year_from|year_to|publisher)=([^\s]+)/gi, (_match, rawKey: string, rawVal: string) => {
			const key = rawKey.toLowerCase();
			const val = rawVal.trim();
			if (key === "type" || key === "resource_type" || key === "resource-type-id") {
				for (const item of val.split(",")) {
					const norm = item.trim().toLowerCase();
					if (norm && !resourceTypes.includes(norm)) resourceTypes.push(norm);
				}
			} else if (key === "year_from" && /^\d{4}$/.test(val)) {
				yearFrom = val;
			} else if (key === "year_to" && /^\d{4}$/.test(val)) {
				yearTo = val;
			} else if (key === "publisher" && val) {
				publisher = val;
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (!cleaned && !resourceTypes.length && !yearFrom && !yearTo && !publisher) {
		throw new Error("DataCite araması için geçerli bir sorgu metni veya tür filtresi gerekir.");
	}
	return {
		mode: "search",
		publisher,
		resourceTypes: resourceTypes.length ? resourceTypes : undefined,
		searchText: cleaned,
		yearFrom,
		yearTo,
	};
}

function isPdfUrl(url: string): boolean {
	return /\.pdf(?:$|[?#])/i.test(url) || /(?:\/pdf\b|\/download\b|\/content$|format=pdf)/i.test(url);
}

function normalizeDataCiteRecord(raw: unknown, abstractChars: number): Record<string, unknown> {
	const item = recordValue(raw);
	const attr = recordValue(item.attributes);
	const doi = normalizeDoi(stringValue(attr.doi) ?? stringValue(item.id));
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;

	const titles = arrayValue(attr.titles).map((t) => recordValue(t));
	const primaryTitle = titles.find((t) => !stringValue(t.titleType) && stringValue(t.title)) ?? titles.find((t) => stringValue(t.title));
	const title = stringValue(primaryTitle?.title);

	const authors = arrayValue(attr.creators)
		.map((rawCreator) => {
			const creator = recordValue(rawCreator);
			return stringValue(creator.name) ?? ([stringValue(creator.givenName), stringValue(creator.familyName)].filter(Boolean).join(" ") || undefined);
		})
		.filter((name): name is string => Boolean(name))
		.slice(0, MAX_AUTHORS);

	const dates = arrayValue(attr.dates).map((d) => recordValue(d));
	const issuedDate = dates.find((d) => /^(?:issued|published|created)$/i.test(stringValue(d.dateType) ?? ""));
	const publicationDate = stringValue(issuedDate?.date);
	const year = numberValue(attr.publicationYear)
		?? (publicationDate?.match(/^(\d{4})/)?.[1] ? Number.parseInt(publicationDate.match(/^(\d{4})/)![1]!, 10) : undefined);

	const publisher = stringValue(attr.publisher);
	const typesObj = recordValue(attr.types);
	const type = stringValue(typesObj.resourceTypeGeneral);
	const resourceType = stringValue(typesObj.resourceType);

	const descriptions = arrayValue(attr.descriptions).map((d) => recordValue(d));
	const abstractEntry = descriptions.find((d) => stringValue(d.descriptionType)?.toLowerCase() === "abstract" && stringValue(d.description))
		?? descriptions.find((d) => stringValue(d.description));
	const rawAbstract = stringValue(abstractEntry?.description);
	const abstract = truncateText(
		rawAbstract ? stripXmlTagsPreservingInequalities(rawAbstract.replace(/<(\/?)jats:/gi, "<$1")) : undefined,
		abstractChars,
	);

	const landingUrl = httpUrl(attr.url) ?? doiUrl;
	const rawContentUrls = Array.isArray(attr.contentUrl)
		? attr.contentUrl
		: attr.contentUrl !== undefined
			? [attr.contentUrl]
			: [];
	const pdfUrls: string[] = [];
	const repositoryUrls: string[] = [];
	const seen = new Set<string>();

	for (const candidate of rawContentUrls) {
		const safe = httpUrl(candidate);
		if (!safe || seen.has(safe)) continue;
		seen.add(safe);
		if (isPdfUrl(safe)) pdfUrls.push(safe);
		else repositoryUrls.push(safe);
	}
	if (landingUrl && !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(landingUrl) && !seen.has(landingUrl)) {
		if (isPdfUrl(landingUrl)) pdfUrls.push(landingUrl);
		else repositoryUrls.push(landingUrl);
	}

	const rights = arrayValue(attr.rightsList).map((r) => recordValue(r));
	const firstRight = rights[0];
	const license = firstRight
		? (stringValue(firstRight.rightsIdentifier) ?? stringValue(firstRight.rights) ?? stringValue(firstRight.rightsUri))
		: undefined;

	const fundersSet = new Set<string>();
	for (const rawFunding of arrayValue(attr.fundingReferences)) {
		const name = stringValue(recordValue(rawFunding).funderName);
		if (name) fundersSet.add(name);
	}
	const funders = [...fundersSet];

	const relatedIdentifiers = arrayValue(attr.relatedIdentifiers)
		.map((rawRel) => {
			const rel = recordValue(rawRel);
			const identifier = stringValue(rel.relatedIdentifier);
			if (!identifier) return undefined;
			return {
				identifier,
				...(stringValue(rel.relatedIdentifierType) ? { identifierType: stringValue(rel.relatedIdentifierType) } : {}),
				...(stringValue(rel.relationType) ? { relationType: stringValue(rel.relationType) } : {}),
			};
		})
		.filter((rel): rel is NonNullable<typeof rel> => Boolean(rel))
		.slice(0, MAX_RELATED_IDENTIFIERS);

	return {
		...(doi ? { id: doi, doi, doiUrl } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		...(publisher ? { publisher, venue: publisher } : {}),
		...(type ? { type } : {}),
		...(resourceType ? { resourceType } : {}),
		...(abstract ? { abstract } : {}),
		...(license ? { license } : {}),
		pdfUrls,
		...(pdfUrls[0] ? { pdfUrl: pdfUrls[0] } : {}),
		repositoryUrls,
		...(funders.length ? { funders } : {}),
		...(relatedIdentifiers.length ? { relatedIdentifiers } : {}),
		...(landingUrl ? { url: landingUrl } : {}),
	};
}

async function fetchDataCiteJson(
	url: URL,
	options: { allowNotFound?: boolean; signal?: AbortSignal } = {},
): Promise<Record<string, unknown> | undefined> {
	const mailto = politeMailto();
	const requestUrl = new URL(url.toString());
	if (mailto && !requestUrl.searchParams.has("mailto")) {
		requestUrl.searchParams.set("mailto", mailto);
	}
	const userAgent = mailto ? `${BASE_USER_AGENT.slice(0, -1)}; mailto:${mailto})` : BASE_USER_AGENT;
	const minGapMs = mailto ? MIN_GAP_POLITE_MS : MIN_GAP_ANON_MS;

	return dataCitePacer(minGapMs, async () => {
		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
			let retryable = false;
			let waitMs = retryDelayMs;
			try {
				const response = await fetch(requestUrl, {
					headers: { accept: "application/vnd.api+json, application/json", "user-agent": userAgent },
					signal: requestSignal(options.signal, timeoutMs),
				});
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel();
					return undefined;
				}
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				if (!response.ok) {
					await response.body?.cancel();
					lastError = new ScienceDatabaseRequestError(
						`DataCite isteği başarısız: ${response.status} ${response.statusText}`,
						response.status,
						retryAfterMs,
					);
					waitMs = retryAfterMs ?? retryDelayMs;
					retryable = response.status === 429 && waitMs <= MAX_SERVER_RETRY_MS;
				} else {
					const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
					const text = await response.text();
					const trimmed = text.trimStart();
					if (contentType.includes("text/html") || trimmed.startsWith("<")) {
						throw new ScienceDatabaseRequestError("DataCite JSON yerine HTML yanıtı döndürdü.", response.status);
					}
					if (!trimmed) {
						throw new ScienceDatabaseRequestError("DataCite boş yanıt döndürdü.", response.status);
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(trimmed);
					} catch {
						throw new ScienceDatabaseRequestError("DataCite yanıtı geçerli JSON değil.", response.status);
					}
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						throw new ScienceDatabaseRequestError("DataCite beklenmeyen JSON kök yapısı döndürdü.", response.status);
					}
					return parsed as Record<string, unknown>;
				}
			} catch (error) {
				if (error instanceof ScienceDatabaseRequestError) {
					lastError = error;
					retryable = false;
				} else {
					lastError = error;
					retryable = true;
				}
			}
			if (options.signal?.aborted || !retryable || attempt === MAX_ATTEMPTS) break;
			await sleep(waitMs);
		}
		throw lastError;
	});
}

function buildBatchQueryUrl(chunk: string[]): URL {
	const url = new URL(DATACITE_BASE);
	const query = chunk.map((doi) => `doi:"${escapeLuceneQuoted(doi)}"`).join(" OR ");
	url.searchParams.set("query", query);
	url.searchParams.set("page[size]", String(chunk.length));
	return url;
}

function chunkDataCiteBatchDois(dois: string[]): string[][] {
	const chunks: string[][] = [];
	let current: string[] = [];
	for (const doi of dois) {
		const candidate = [...current, doi];
		if (current.length > 0 && (candidate.length > BATCH_MAX_DOIS || buildBatchQueryUrl(candidate).toString().length > BATCH_MAX_URL_LENGTH)) {
			chunks.push(current);
			current = [doi];
		} else {
			current = candidate;
		}
	}
	if (current.length) chunks.push(current);
	return chunks;
}

async function fetchSingleDoiRecord(
	doi: string,
	abstractChars: number,
	endpoints: string[],
	signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
	const url = new URL(`${DATACITE_BASE}/${doiPath(doi)}`);
	endpoints.push(publicEndpoint(url));
	const payload = await fetchDataCiteJson(url, { allowNotFound: true, signal });
	if (!payload || !payload.data || Array.isArray(payload.data)) return undefined;
	return normalizeDataCiteRecord(payload.data, abstractChars);
}

export async function fetchDataCiteBatch(
	dois: string[],
	options: DataCiteBatchOptions = {},
): Promise<DataCiteBatchResult> {
	const abstractChars = safeAbstractChars(options.abstractChars);
	const endpoints: string[] = [];
	const normalizedDois: string[] = [];
	const seen = new Set<string>();
	for (const raw of dois) {
		const doi = normalizeDoi(raw);
		if (doi && !seen.has(doi)) {
			seen.add(doi);
			normalizedDois.push(doi);
		}
	}
	const byDoi = new Map<string, Record<string, unknown>>();
	if (!normalizedDois.length) {
		return { byDoi, endpoints, notFound: [] };
	}

	const chunks = chunkDataCiteBatchDois(normalizedDois);
	for (const chunk of chunks) {
		if (options.signal?.aborted) throw new Error("DataCite toplu isteği iptal edildi.");
		if (chunk.length === 1) {
			const record = await fetchSingleDoiRecord(chunk[0]!, abstractChars, endpoints, options.signal);
			const recDoi = stringValue(record?.doi)?.toLowerCase();
			if (record && recDoi) byDoi.set(recDoi, record);
			continue;
		}
		const batchUrl = buildBatchQueryUrl(chunk);
		endpoints.push(publicEndpoint(batchUrl));
		try {
			const payload = await fetchDataCiteJson(batchUrl, { signal: options.signal });
			for (const rawItem of arrayValue(payload?.data)) {
				const record = normalizeDataCiteRecord(rawItem, abstractChars);
				const recDoi = stringValue(record.doi)?.toLowerCase();
				if (recDoi) byDoi.set(recDoi, record);
			}
		} catch (error) {
			if (error instanceof ScienceDatabaseRequestError && (error.status === 400 || error.status === 414)) {
				for (const doi of chunk) {
					const record = await fetchSingleDoiRecord(doi, abstractChars, endpoints, options.signal);
					const recDoi = stringValue(record?.doi)?.toLowerCase();
					if (record && recDoi) byDoi.set(recDoi, record);
				}
			} else {
				throw error;
			}
		}
	}

	if (options.endpoints) options.endpoints.push(...endpoints);
	const notFound = normalizedDois.filter((doi) => !byDoi.has(doi));
	return { byDoi, endpoints, notFound };
}

export async function searchDataCite(params: DataCiteSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseDataCiteQuery(params.query);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	if (parsed.mode === "doi") {
		const endpoints: string[] = [];
		const record = await fetchSingleDoiRecord(parsed.doi, abstractChars, endpoints);
		if (!record) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "datacite",
				mode: "doi",
				query: params.query,
				sort,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.doi],
				provenance: { docs: DATACITE_DOCS, endpoints },
			};
		}
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "datacite",
			mode: "doi",
			query: params.query,
			sort,
			totalCount: 1,
			returned: 1,
			results: [record],
			provenance: { docs: DATACITE_DOCS, endpoints },
		};
	}

	const pageSize = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const pageNumber = Math.floor(offset / pageSize) + 1;
	if (pageNumber * pageSize > MAX_OFFSET_RESULTS) {
		throw new Error(`DataCite sayfalama sınırı: en fazla ${MAX_OFFSET_RESULTS} sonuca kadar ilerlenebilir.`);
	}

	const url = new URL(DATACITE_BASE);
	const queryParts: string[] = [];
	if (parsed.searchText) queryParts.push(parsed.searchText);
	if (parsed.yearFrom || parsed.yearTo) {
		queryParts.push(`publicationYear:[${parsed.yearFrom ?? "*"} TO ${parsed.yearTo ?? "*"}]`);
	}
	if (parsed.publisher) {
		queryParts.push(`publisher:"${escapeLuceneQuoted(parsed.publisher)}"`);
	}
	if (queryParts.length) {
		url.searchParams.set("query", queryParts.join(" AND "));
	}
	if (parsed.resourceTypes?.length) {
		url.searchParams.set("resource-type-id", parsed.resourceTypes.join(","));
	}
	url.searchParams.set("page[size]", String(pageSize));
	url.searchParams.set("page[number]", String(pageNumber));
	url.searchParams.set("sort", sort === "pub_date" ? "-published" : "relevance");

	const payload = await fetchDataCiteJson(url);
	const results = arrayValue(payload?.data).map((item) => normalizeDataCiteRecord(item, abstractChars));
	const totalCount = numberValue(recordValue(payload?.meta).total) ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "datacite",
		mode: "search",
		query: params.query,
		sort,
		totalCount,
		returned: results.length,
		results,
		provenance: {
			docs: DATACITE_DOCS,
			endpoints: [publicEndpoint(url)],
		},
	};
}
