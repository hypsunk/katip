import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";

// EarthArXiv — yer bilimleri ön baskı sunucusu (California Digital Library / eScholarship).
// DOI öneki `10.31223/` üzerinden Crossref REST API ile sorgulanır; Crossref
// 429 veya 5xx döndürürse OpenAlex yedek yoluna geçilir.
export type EarthArxivScienceDatabaseSource = "eartharxiv";

export type EarthArxivSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

type EarthArxivAuthorProfile = {
	name: string;
	orcid?: string;
};

type ParsedEarthArxivQuery =
	| { doi: string; mode: "doi" }
	| {
		fromDate?: string;
		mode: "search";
		query: string;
		toDate?: string;
	};

export const EARTHARXIV_DOI_PREFIX = "10.31223";
export const EARTHARXIV_CROSSREF_BASE = "https://api.crossref.org";
export const EARTHARXIV_OPENALEX_BASE = "https://api.openalex.org";
export const EARTHARXIV_OPENALEX_SOURCE_ID = "S4306401271";
export const EARTHARXIV_DOCS = "https://eartharxiv.org/";
export const EARTHARXIV_POLITE_GAP_MS = 400;
export const EARTHARXIV_ANON_GAP_MS = 1_200;

const BASE_USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 700;
const MAX_AUTHORS = 25;
const ORCID_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;

const earthArxivPacer = createRequestPacer();

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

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

function firstString(value: unknown): string | undefined {
	if (typeof value === "string") return stringValue(value);
	if (Array.isArray(value)) {
		for (const item of value) {
			const candidate = firstString(item);
			if (candidate) return candidate;
		}
	}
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
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeOffset(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return 0;
	return Math.max(0, Math.floor(value));
}

function safeAbstractChars(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return ABSTRACT_CHARS;
	return Math.max(0, Math.floor(value));
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

function decodeHtmlEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(nbsp|lt|gt|quot|apos|amp));/gi, (match, hex?: string, dec?: string, named?: string) => {
		if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? match;
		const code = hex ? Number.parseInt(hex, 16) : Number(dec);
		return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
	});
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const untagged = raw
		.replace(/<(\/?)jats:/gi, "<$1")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<\/?(?:h[1-6]|p|div|sec|title|br|li|tr)(?:\s[^<>]*)?\/?>/gi, " ")
		.replace(/<\/?[a-zA-Z!?][a-zA-Z0-9:_-]*(?:\s[^<>]*)?\/?>/g, "");
	const stripped = decodeHtmlEntities(untagged).replace(/\s+/g, " ").trim();
	return stripped || undefined;
}

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (max <= 0) return "";
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function yearFromIso(date: string | undefined): number | undefined {
	const match = date?.match(/^(\d{4})\b/);
	if (!match?.[1]) return undefined;
	const year = Number.parseInt(match[1], 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

function dateParts(value: unknown): string | undefined {
	const parts = arrayValue(recordValue(value)["date-parts"])[0];
	if (!Array.isArray(parts) || !parts.length) return undefined;
	const normalized = parts
		.map((part) => numberValue(part))
		.filter((part): part is number => part !== undefined);
	if (!normalized.length) return undefined;
	const [year, month, day] = normalized;
	if (year === undefined) return undefined;
	const yyyy = String(year).padStart(4, "0");
	if (month === undefined) return yyyy;
	const mm = String(month).padStart(2, "0");
	if (day === undefined) return `${yyyy}-${mm}`;
	return `${yyyy}-${mm}-${String(day).padStart(2, "0")}`;
}

function normalizeOrcid(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const cleaned = raw
		.replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, "")
		.replace(/^orcid\s*:\s*/i, "")
		.trim()
		.toUpperCase();
	return ORCID_RE.test(cleaned) ? cleaned : undefined;
}

function doiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function resolveMailto(): string | undefined {
	return readDatabaseEnv("CROSSREF_MAILTO")
		|| readDatabaseEnv("OPENALEX_MAILTO")
		|| readDatabaseEnv("NCBI_EMAIL")
		|| readDatabaseEnv("UNPAYWALL_EMAIL");
}

function userAgent(mailto: string | undefined): string {
	return mailto
		? `katip-science-database-search/1.0 (https://github.com/hypsunk/katip; mailto:${mailto})`
		: BASE_USER_AGENT;
}

function scrubEndpoint(url: URL): string {
	const clean = new URL(url.toString());
	if (clean.searchParams.has("api_key")) clean.searchParams.set("api_key", "[redacted]");
	clean.searchParams.delete("mailto");
	return clean.toString();
}

function isFallbackStatus(status: number): boolean {
	return status === 429 || (status >= 500 && status < 600);
}

export function earthArxivDoi(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const stripped = trimmed.replace(/^eartharxiv(?:_doi)?\s*:\s*/i, "").trim();
	const doi = normalizeDoi(stripped);
	return doi && doi.startsWith(`${EARTHARXIV_DOI_PREFIX}/`) ? doi : undefined;
}

function parseEarthArxivQuery(raw: string): ParsedEarthArxivQuery {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("EarthArXiv araması için boş olmayan bir sorgu veya DOI gerekir.");
	const doi = earthArxivDoi(trimmed);
	if (doi) return { mode: "doi", doi };

	let fromDate: string | undefined;
	let toDate: string | undefined;
	const query = trimmed
		.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
			if (kind.toLowerCase() === "from") fromDate = `${year}-01-01`;
			else toDate = `${year}-12-31`;
			return " ";
		})
		.replace(/\bdate_(from|to)=(\d{4}-\d{2}-\d{2})\b/gi, (_match, kind: string, isoDate: string) => {
			if (kind.toLowerCase() === "from") fromDate = isoDate;
			else toDate = isoDate;
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (fromDate && toDate && fromDate > toDate) {
		throw new Error("EarthArXiv aramasında başlangıç tarihi bitiş tarihinden sonra olamaz.");
	}
	if (!query) throw new Error("EarthArXiv araması için konu veya başlık sorgusu girin.");
	return {
		mode: "search",
		query,
		...(fromDate ? { fromDate } : {}),
		...(toDate ? { toDate } : {}),
	};
}

function extractCrossrefAuthors(rawAuthors: unknown): { authors: string[]; authorProfiles: EarthArxivAuthorProfile[] } {
	const authors: string[] = [];
	const authorProfiles: EarthArxivAuthorProfile[] = [];
	for (const entry of arrayValue(rawAuthors)) {
		if (authors.length >= MAX_AUTHORS) break;
		const rec = recordValue(entry);
		const name = [stringValue(rec.given), stringValue(rec.family)].filter(Boolean).join(" ")
			|| stringValue(rec.name);
		if (!name) continue;
		const orcid = normalizeOrcid(rec.ORCID ?? rec.orcid);
		const existingIdx = authors.indexOf(name);
		if (existingIdx >= 0) {
			if (orcid && !authorProfiles[existingIdx]?.orcid) {
				authorProfiles[existingIdx] = { name, orcid };
			}
			continue;
		}
		authors.push(name);
		authorProfiles.push({ name, ...(orcid ? { orcid } : {}) });
	}
	return { authors, authorProfiles };
}

function extractPublishedVersionDoi(relation: unknown, preprintDoi: string | undefined): string | undefined {
	const rel = recordValue(relation);
	for (const entry of arrayValue(rel["is-preprint-of"])) {
		const item = recordValue(entry);
		const idType = stringValue(item["id-type"])?.toLowerCase();
		if (idType && idType !== "doi") continue;
		const candidate = normalizeDoi(item.id);
		if (candidate && candidate !== preprintDoi) return candidate;
	}
	return undefined;
}

function extractCrossrefPdfUrl(links: unknown): string | undefined {
	for (const entry of arrayValue(links)) {
		const rec = recordValue(entry);
		const contentType = stringValue(rec["content-type"])?.toLowerCase() ?? "";
		if (!contentType.includes("pdf")) continue;
		const url = httpUrl(rec.URL);
		if (url) return url;
	}
	return undefined;
}

function normalizeCrossrefEarthArxiv(raw: unknown, abstractChars: number): Record<string, unknown> {
	const rec = recordValue(raw);
	const doi = normalizeDoi(rec.DOI);
	const title = cleanText(firstString(rec.title));
	if (!doi && !title) return {};

	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const { authors, authorProfiles } = extractCrossrefAuthors(rec.author);
	const publicationDate = dateParts(rec.posted)
		?? dateParts(rec["published-online"])
		?? dateParts(rec.published)
		?? dateParts(rec["published-print"])
		?? dateParts(rec.issued)
		?? dateParts(rec.created);
	const year = yearFromIso(publicationDate);
	const publishedVersionDoi = extractPublishedVersionDoi(rec.relation, doi);
	const abstract = truncate(cleanText(stringValue(rec.abstract)), abstractChars);
	const url = httpUrl(rec.URL) ?? doiUrl;
	const pdfUrl = extractCrossrefPdfUrl(rec.link);
	const license = stringValue(recordValue(arrayValue(rec.license)[0]).URL);

	return {
		...(doi ? { id: `eartharxiv:${doi}`, doi, doiUrl } : {}),
		...(title ? { title } : {}),
		authors,
		...(authorProfiles.length ? { authorProfiles } : {}),
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		venue: "EarthArXiv",
		type: "preprint",
		isPreprint: true,
		...(publishedVersionDoi ? { publishedVersionDoi } : {}),
		...(url ? { url } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls: [pdfUrl] } : {}),
		...(abstract ? { abstract } : {}),
		isOpenAccess: true,
		oaStatus: "preprint",
		...(license ? { license } : {}),
	};
}

function reconstructInvertedAbstract(index: unknown): string | undefined {
	const inverted = recordValue(index);
	const positions: Array<{ position: number; word: string }> = [];
	for (const [word, rawPositions] of Object.entries(inverted)) {
		for (const pos of arrayValue(rawPositions)) {
			const numeric = numberValue(pos);
			if (numeric !== undefined) positions.push({ position: numeric, word });
		}
	}
	if (!positions.length) return undefined;
	return positions.sort((a, b) => a.position - b.position).map((p) => p.word).join(" ");
}

function shortOpenAlexId(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	return raw.split("/").pop() || raw;
}

function normalizeOpenAlexEarthArxiv(raw: unknown, abstractChars: number): Record<string, unknown> {
	const work = recordValue(raw);
	const ids = recordValue(work.ids);
	const doi = normalizeDoi(work.doi ?? ids.doi);
	const openAlexId = shortOpenAlexId(work.id);
	const title = cleanText(stringValue(work.title) ?? stringValue(work.display_name));
	if (!doi && !openAlexId && !title) return {};

	const authors: string[] = [];
	const authorProfiles: EarthArxivAuthorProfile[] = [];
	for (const entry of arrayValue(work.authorships)) {
		if (authors.length >= MAX_AUTHORS) break;
		const author = recordValue(recordValue(entry).author);
		const name = stringValue(author.display_name);
		if (!name) continue;
		const orcid = normalizeOrcid(author.orcid);
		if (!authors.includes(name)) {
			authors.push(name);
			authorProfiles.push({ name, ...(orcid ? { orcid } : {}) });
		}
	}

	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const publicationDate = stringValue(work.publication_date);
	const year = numberValue(work.publication_year) ?? yearFromIso(publicationDate);
	const primary = recordValue(work.primary_location);
	const bestOa = recordValue(work.best_oa_location);
	const url = httpUrl(primary.landing_page_url) ?? doiUrl ?? httpUrl(work.id);
	const pdfUrl = httpUrl(bestOa.pdf_url) ?? httpUrl(primary.pdf_url);
	const license = stringValue(primary.license) ?? stringValue(bestOa.license);
	const abstract = truncate(cleanText(reconstructInvertedAbstract(work.abstract_inverted_index)), abstractChars);

	return {
		...(doi ? { id: `eartharxiv:${doi}`, doi, doiUrl } : openAlexId ? { id: `eartharxiv:${openAlexId}` } : {}),
		...(title ? { title } : {}),
		authors,
		...(authorProfiles.length ? { authorProfiles } : {}),
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		venue: "EarthArXiv",
		type: "preprint",
		isPreprint: true,
		...(url ? { url } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls: [pdfUrl] } : {}),
		...(abstract ? { abstract } : {}),
		isOpenAccess: true,
		oaStatus: "preprint",
		...(license ? { license } : {}),
	};
}

async function fetchJsonEndpoint(
	url: URL,
	serviceLabel: string,
	allowNotFound: boolean,
	gapMs: number,
	mailto: string | undefined,
	signal?: AbortSignal,
): Promise<{ payload?: Record<string, unknown>; status: number }> {
	if (signal?.aborted) throw abortError(signal);
	const response = await earthArxivPacer(gapMs, () => fetch(url, {
		headers: {
			accept: "application/json",
			"user-agent": userAgent(mailto),
		},
		signal: requestSignal(signal, REQUEST_TIMEOUT_MS),
	}));
	if (allowNotFound && response.status === 404) {
		await response.body?.cancel();
		return { status: 404 };
	}
	if (!response.ok) {
		const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
		await response.body?.cancel();
		throw new ScienceDatabaseRequestError(
			`${serviceLabel} isteği başarısız: ${response.status} ${response.statusText}`,
			response.status,
			retryAfterMs,
		);
	}
	const text = await response.text();
	const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
	const trimmed = text.trimStart();
	if (contentType.includes("html") || trimmed.startsWith("<")) {
		throw new ScienceDatabaseRequestError(
			`${serviceLabel} JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
			response.status,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new ScienceDatabaseRequestError(`${serviceLabel} geçerli JSON döndürmedi.`, response.status);
	}
	return { status: response.status, payload: recordValue(parsed) };
}

function appendOpenAlexAuth(url: URL, mailto: string | undefined): void {
	const apiKey = readDatabaseEnv("OPENALEX_API_KEY");
	if (apiKey) url.searchParams.set("api_key", apiKey);
	else if (mailto) url.searchParams.set("mailto", mailto);
}

async function fallbackOpenAlexDoi(
	raw: string,
	doi: string,
	abstractChars: number,
	crossrefEndpoint: string,
	crossrefStatus: number,
	mailto: string | undefined,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const openAlexUrl = new URL(`${EARTHARXIV_OPENALEX_BASE}/works/https://doi.org/${doiPath(doi)}`);
	appendOpenAlexAuth(openAlexUrl, mailto);
	const fetched = await fetchJsonEndpoint(
		openAlexUrl,
		"EarthArXiv (OpenAlex yedeği)",
		true,
		EARTHARXIV_POLITE_GAP_MS,
		mailto,
		signal,
	);
	const provenance = {
		docs: EARTHARXIV_DOCS,
		endpoints: [crossrefEndpoint, scrubEndpoint(openAlexUrl)],
		resolvedVia: "openalex",
		fallbackFrom: "crossref",
		fallbackReason: `Crossref HTTP ${crossrefStatus} nedeniyle OpenAlex yedek yoluna geçildi.`,
	};
	if (fetched.status === 404) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "eartharxiv",
			mode: "doi",
			query: raw,
			totalCount: 0,
			returned: 0,
			results: [],
			not_found: [raw],
			note: "Bu EarthArXiv DOI kaydı bulunamadı.",
			provenance,
		};
	}
	const row = normalizeOpenAlexEarthArxiv(fetched.payload, abstractChars);
	const results = Object.keys(row).length ? [row] : [];
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "eartharxiv",
		mode: "doi",
		query: raw,
		totalCount: results.length,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [raw], note: "Bu EarthArXiv DOI kaydı çözümlenemedi." }),
		provenance,
	};
}

async function fallbackOpenAlexSearch(
	parsed: Extract<ParsedEarthArxivQuery, { mode: "search" }>,
	limit: number,
	offset: number,
	sort: "pub_date" | "relevance",
	abstractChars: number,
	crossrefEndpoint: string,
	crossrefStatus: number,
	mailto: string | undefined,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const openAlexUrl = new URL(`${EARTHARXIV_OPENALEX_BASE}/works`);
	const filters = [`primary_location.source.id:${EARTHARXIV_OPENALEX_SOURCE_ID}`];
	if (parsed.fromDate) filters.push(`from_publication_date:${parsed.fromDate}`);
	if (parsed.toDate) filters.push(`to_publication_date:${parsed.toDate}`);
	openAlexUrl.searchParams.set("filter", filters.join(","));
	openAlexUrl.searchParams.set("search", parsed.query);
	const perPage = Math.min(limit, MAX_LIMIT);
	const page = Math.floor(offset / perPage) + 1;
	const sliceStart = offset % perPage;
	openAlexUrl.searchParams.set("per-page", String(perPage));
	openAlexUrl.searchParams.set("page", String(page));
	if (sort === "pub_date") openAlexUrl.searchParams.set("sort", "publication_date:desc");
	appendOpenAlexAuth(openAlexUrl, mailto);

	const endpoints = [crossrefEndpoint, scrubEndpoint(openAlexUrl)];
	const fetched = await fetchJsonEndpoint(
		openAlexUrl,
		"EarthArXiv (OpenAlex yedeği)",
		false,
		EARTHARXIV_POLITE_GAP_MS,
		mailto,
		signal,
	);
	const payload = fetched.payload ?? {};
	const metaCount = numberValue(recordValue(payload.meta).count);
	const firstBatch = arrayValue(payload.results);
	const rawItems = [...firstBatch];
	if (
		sliceStart > 0
		&& firstBatch.length === perPage
		&& (page + 1) * perPage <= 10_000
		&& (metaCount === undefined || page * perPage < metaCount)
	) {
		const nextUrl = new URL(openAlexUrl.toString());
		nextUrl.searchParams.set("page", String(page + 1));
		endpoints.push(scrubEndpoint(nextUrl));
		const nextFetched = await fetchJsonEndpoint(
			nextUrl,
			"EarthArXiv (OpenAlex yedeği)",
			false,
			EARTHARXIV_POLITE_GAP_MS,
			mailto,
			signal,
		);
		rawItems.push(...arrayValue(nextFetched.payload?.results));
	}
	const results = rawItems
		.slice(sliceStart, sliceStart + limit)
		.map((item) => normalizeOpenAlexEarthArxiv(item, abstractChars))
		.filter((row) => Object.keys(row).length > 0);
	const totalCount = metaCount ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "eartharxiv",
		mode: "search",
		query: parsed.query,
		sort,
		offset,
		totalCount,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [parsed.query], note: "EarthArXiv (OpenAlex yedeği) bu sorgu için kayıt döndürmedi." }),
		provenance: {
			docs: EARTHARXIV_DOCS,
			endpoints,
			resolvedVia: "openalex",
			fallbackFrom: "crossref",
			fallbackReason: `Crossref HTTP ${crossrefStatus} nedeniyle OpenAlex yedek yoluna geçildi.`,
		},
	};
}

export function isEarthArxivScienceDatabaseSource(source: string): source is EarthArxivScienceDatabaseSource {
	return source === "eartharxiv";
}

export async function searchEarthArxiv(params: EarthArxivSearchParams): Promise<Record<string, unknown>> {
	const raw = params.query.trim();
	const parsed = parseEarthArxivQuery(raw);
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";
	const mailto = resolveMailto();
	const crossrefGapMs = mailto ? EARTHARXIV_POLITE_GAP_MS : EARTHARXIV_ANON_GAP_MS;

	if (parsed.mode === "doi") {
		const crossrefUrl = new URL(`${EARTHARXIV_CROSSREF_BASE}/works/${doiPath(parsed.doi)}`);
		if (mailto) crossrefUrl.searchParams.set("mailto", mailto);
		const publicCrossrefUrl = scrubEndpoint(crossrefUrl);
		try {
			const fetched = await fetchJsonEndpoint(
				crossrefUrl,
				"EarthArXiv (Crossref)",
				true,
				crossrefGapMs,
				mailto,
				params.signal,
			);
			if (fetched.status === 404) {
				return {
					schema: "katip.scienceDatabaseSearch.v1",
					source: "eartharxiv",
					mode: "doi",
					query: raw,
					totalCount: 0,
					returned: 0,
					results: [],
					not_found: [raw],
					note: "Bu EarthArXiv DOI kaydı bulunamadı.",
					provenance: { docs: EARTHARXIV_DOCS, endpoints: [publicCrossrefUrl] },
				};
			}
			const row = normalizeCrossrefEarthArxiv(fetched.payload?.message, abstractChars);
			const results = Object.keys(row).length ? [row] : [];
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "eartharxiv",
				mode: "doi",
				query: raw,
				totalCount: results.length,
				returned: results.length,
				results,
				...(results.length ? {} : { not_found: [raw], note: "Bu EarthArXiv DOI kaydı çözümlenemedi." }),
				provenance: { docs: EARTHARXIV_DOCS, endpoints: [publicCrossrefUrl] },
			};
		} catch (error) {
			if (!params.signal?.aborted && error instanceof ScienceDatabaseRequestError && isFallbackStatus(error.status)) {
				return fallbackOpenAlexDoi(raw, parsed.doi, abstractChars, publicCrossrefUrl, error.status, mailto, params.signal);
			}
			throw error;
		}
	}

	const crossrefUrl = new URL(`${EARTHARXIV_CROSSREF_BASE}/works`);
	const filters = [`prefix:${EARTHARXIV_DOI_PREFIX}`];
	if (parsed.fromDate) filters.push(`from-pub-date:${parsed.fromDate}`);
	if (parsed.toDate) filters.push(`until-pub-date:${parsed.toDate}`);
	crossrefUrl.searchParams.set("filter", filters.join(","));
	crossrefUrl.searchParams.set("query", parsed.query);
	crossrefUrl.searchParams.set("rows", String(limit));
	if (offset > 0) crossrefUrl.searchParams.set("offset", String(offset));
	if (sort === "pub_date") {
		crossrefUrl.searchParams.set("sort", "published");
		crossrefUrl.searchParams.set("order", "desc");
	}
	if (mailto) crossrefUrl.searchParams.set("mailto", mailto);
	const publicCrossrefUrl = scrubEndpoint(crossrefUrl);

	try {
		const fetched = await fetchJsonEndpoint(
			crossrefUrl,
			"EarthArXiv (Crossref)",
			false,
			crossrefGapMs,
			mailto,
			params.signal,
		);
		const message = recordValue(fetched.payload?.message);
		const results = arrayValue(message.items)
			.map((item) => normalizeCrossrefEarthArxiv(item, abstractChars))
			.filter((row) => Object.keys(row).length > 0)
			.slice(0, limit);
		const totalCount = numberValue(message["total-results"]) ?? results.length;

		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "eartharxiv",
			mode: "search",
			query: parsed.query,
			sort,
			offset,
			totalCount,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [parsed.query], note: "EarthArXiv bu sorgu için kayıt döndürmedi." }),
			provenance: { docs: EARTHARXIV_DOCS, endpoints: [publicCrossrefUrl] },
		};
	} catch (error) {
		if (!params.signal?.aborted && error instanceof ScienceDatabaseRequestError && isFallbackStatus(error.status)) {
			return fallbackOpenAlexSearch(parsed, limit, offset, sort, abstractChars, publicCrossrefUrl, error.status, mailto, params.signal);
		}
		throw error;
	}
}
