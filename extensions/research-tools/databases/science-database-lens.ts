import { normalizeDoi, normalizePmid } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import {
	parseRetryAfterMs,
	REQUEST_TIMEOUT_MS,
	requestSignal,
	ScienceDatabaseRequestError,
} from "./science-database-http.js";
import { normalizeOrcidId } from "./science-database-orcid.js";

// Lens.org Scholarly API (`POST https://api.lens.org/scholarly/search`):
// akademik yayınlar, patent atıf sayıları (`patent_citations_count`) ve
// yazar ORCID profilleri için Bearer anahtarlı bağdaştırıcı.

export type LensScienceDatabaseSource = "lens";

export type LensSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const LENS_API_KEY_ENV = "LENS_API_KEY";
export const LENS_SEARCH_URL = "https://api.lens.org/scholarly/search";
export const LENS_DOCS = "https://docs.api.lens.org/request-scholar.html";
export const LENS_SUBSCRIPTIONS_URL = "https://www.lens.org/lens/user/subscriptions";
export const LENS_MIN_GAP_MS = 1_250;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MAX_AUTHORS = 25;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);

const LENS_INCLUDE_FIELDS = [
	"lens_id",
	"title",
	"authors",
	"year_published",
	"date_published",
	"source",
	"external_ids",
	"scholarly_citations_count",
	"patent_citations_count",
	"references_count",
	"open_access",
	"is_open_access",
	"source_urls",
	"abstract",
	"publication_type",
];

const lensPacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setLensTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number } = {}): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export function isLensScienceDatabaseSource(source: string): source is LensScienceDatabaseSource {
	return source === "lens";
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

function yearFromDate(value: string | undefined): number | undefined {
	const match = value?.match(/^(\d{4})\b/);
	if (!match?.[1]) return undefined;
	const year = Number.parseInt(match[1], 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

function formatIssn(value: unknown): string | undefined {
	const raw = stringValue(value)?.replace(/[^0-9xX]/g, "").toUpperCase();
	if (!raw || !/^\d{7}[\dX]$/.test(raw)) return undefined;
	return `${raw.slice(0, 4)}-${raw.slice(4)}`;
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

type ParsedLensQuery =
	| { doi: string; mode: "doi" }
	| { mode: "search"; searchText: string; yearFrom?: number; yearTo?: number };

function parseLensQuery(rawQuery: string): ParsedLensQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("Lens.org araması için boş olmayan bir sorgu veya DOI gerekir.");
	}
	const doi = normalizeDoi(trimmed);
	if (doi) return { mode: "doi", doi };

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
		throw new Error("Lens.org aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!searchText) {
		throw new Error("Lens.org araması için aranacak bir konu, başlık veya DOI girin.");
	}
	return {
		mode: "search",
		searchText,
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
	};
}

function buildLensRequestBody(
	parsed: ParsedLensQuery,
	limit: number,
	offset: number,
	sort: "pub_date" | "relevance",
): Record<string, unknown> {
	if (parsed.mode === "doi") {
		return {
			query: {
				bool: {
					must: [
						{ match: { "external_ids.type": "doi" } },
						{ match: { "external_ids.value": parsed.doi } },
					],
				},
			},
			size: 1,
			from: 0,
			include: LENS_INCLUDE_FIELDS,
		};
	}

	const baseQuery = { query_string: { query: parsed.searchText } };
	const hasYearFilter = parsed.yearFrom !== undefined || parsed.yearTo !== undefined;
	const query = hasYearFilter
		? {
			bool: {
				must: [baseQuery],
				filter: [
					{
						range: {
							year_published: {
								...(parsed.yearFrom !== undefined ? { gte: parsed.yearFrom } : {}),
								...(parsed.yearTo !== undefined ? { lte: parsed.yearTo } : {}),
							},
						},
					},
				],
			},
		}
		: baseQuery;

	return {
		query,
		size: limit,
		from: offset,
		...(sort === "pub_date" ? { sort: [{ date_published: "desc" }, { year_published: "desc" }] } : {}),
		include: LENS_INCLUDE_FIELDS,
	};
}

type LensAuthorProfile = {
	affiliations?: string[];
	name: string;
	orcid?: string;
	orcidUrl?: string;
};

function extractLensAuthors(rawAuthors: unknown): { authorProfiles: LensAuthorProfile[]; authors: string[] } {
	const authors: string[] = [];
	const authorProfiles: LensAuthorProfile[] = [];
	for (const entry of arrayValue(rawAuthors)) {
		if (authors.length >= MAX_AUTHORS) break;
		const rec = recordValue(entry);
		const displayName = stringValue(rec.display_name)
			?? ([stringValue(rec.first_name), stringValue(rec.last_name)].filter(Boolean).join(" ").trim() || undefined)
			?? stringValue(rec.collective_name)
			?? stringValue(rec.last_name);
		const name = cleanText(displayName);
		if (!name) continue;

		let orcid: string | undefined;
		for (const idEntry of arrayValue(rec.ids)) {
			const idRec = recordValue(idEntry);
			const idType = stringValue(idRec.type)?.toLowerCase();
			const idVal = stringValue(idRec.value);
			if (idType === "orcid" || (!idType && idVal)) {
				const candidate = normalizeOrcidId(idVal);
				if (candidate) {
					orcid = candidate;
					break;
				}
			}
		}
		if (!orcid) orcid = normalizeOrcidId(stringValue(rec.orcid));

		const affiliations: string[] = [];
		for (const aff of arrayValue(rec.affiliations)) {
			const affName = cleanText(stringValue(recordValue(aff).name) ?? stringValue(aff));
			if (affName && !affiliations.includes(affName)) affiliations.push(affName);
		}

		const existingIdx = authors.indexOf(name);
		if (existingIdx >= 0) {
			const prev = authorProfiles[existingIdx]!;
			if (orcid && !prev.orcid) {
				prev.orcid = orcid;
				prev.orcidUrl = `https://orcid.org/${orcid}`;
			}
			if (affiliations.length && !prev.affiliations?.length) prev.affiliations = affiliations;
			continue;
		}
		authors.push(name);
		authorProfiles.push({
			name,
			...(orcid ? { orcid, orcidUrl: `https://orcid.org/${orcid}` } : {}),
			...(affiliations.length ? { affiliations } : {}),
		});
	}
	return { authors, authorProfiles };
}

function extractLensExternalIds(rec: Record<string, unknown>): { doi?: string; pmid?: string } {
	let doi = normalizeDoi(rec.doi);
	let pmid = normalizePmid(rec.pmid);
	for (const entry of arrayValue(rec.external_ids)) {
		const item = recordValue(entry);
		const type = stringValue(item.type)?.toLowerCase();
		const value = stringValue(item.value);
		if (!value) continue;
		if (!doi && type === "doi") doi = normalizeDoi(value);
		else if (!pmid && type === "pmid") pmid = normalizePmid(value);
	}
	return { ...(doi ? { doi } : {}), ...(pmid ? { pmid } : {}) };
}

function extractLensUrls(rec: Record<string, unknown>, lensId: string | undefined, doiUrl: string | undefined): { pdfUrl?: string; url?: string } {
	let pdfUrl: string | undefined;
	let htmlUrl: string | undefined;

	for (const entry of arrayValue(rec.source_urls)) {
		const item = recordValue(entry);
		const candidate = httpUrl(item.url);
		if (!candidate) continue;
		const type = stringValue(item.type)?.toLowerCase();
		if (!pdfUrl && (type === "pdf" || /\.pdf(?:$|[?#])/i.test(candidate))) {
			pdfUrl = candidate;
		} else if (!htmlUrl && type !== "pdf") {
			htmlUrl = candidate;
		}
	}

	if (!pdfUrl) {
		const oaLocations = recordValue(recordValue(rec.open_access).locations);
		for (const candidate of arrayValue(oaLocations.pdf_urls)) {
			const valid = httpUrl(candidate);
			if (valid) {
				pdfUrl = valid;
				break;
			}
		}
	}

	const url = lensId
		? `https://www.lens.org/lens/scholar/article/${encodeURIComponent(lensId)}/main`
		: (htmlUrl ?? doiUrl);
	return { ...(url ? { url } : {}), ...(pdfUrl ? { pdfUrl } : {}) };
}

function normalizeLensWork(item: unknown, abstractChars: number): Record<string, unknown> | undefined {
	const rec = recordValue(item);
	const lensId = stringValue(rec.lens_id);
	const title = cleanText(stringValue(rec.title));
	if (!lensId && !title) return undefined;

	const ext = extractLensExternalIds(rec);
	const doiUrl = ext.doi ? `https://doi.org/${ext.doi}` : undefined;
	const { authors, authorProfiles } = extractLensAuthors(rec.authors);
	const publicationDate = stringValue(rec.date_published);
	const year = numberValue(rec.year_published) ?? yearFromDate(publicationDate);
	const source = recordValue(rec.source);
	const venue = cleanText(
		stringValue(source.title)
		?? stringValue(source.title_full)
		?? stringValue(recordValue(rec.conference).name)
		?? stringValue(source.publisher),
	);

	const issn: string[] = [];
	for (const entry of arrayValue(source.issn)) {
		const formatted = formatIssn(typeof entry === "string" ? entry : recordValue(entry).value);
		if (formatted && !issn.includes(formatted)) issn.push(formatted);
	}

	const citationCount = numberValue(rec.scholarly_citations_count);
	const patentCitationCount = numberValue(rec.patent_citations_count);
	const referencedWorksCount = numberValue(rec.references_count);

	const openAccess = recordValue(rec.open_access);
	const oaColour = stringValue(openAccess.colour)?.toLowerCase() ?? stringValue(openAccess.status)?.toLowerCase();
	const { url, pdfUrl } = extractLensUrls(rec, lensId, doiUrl);
	const isOpenAccess = typeof rec.is_open_access === "boolean"
		? rec.is_open_access
		: Boolean((oaColour !== undefined && oaColour !== "closed") || stringValue(openAccess.license) || pdfUrl);
	const oaStatus = oaColour ?? (isOpenAccess ? "open" : "closed");
	const abstract = truncateText(cleanText(stringValue(rec.abstract)), abstractChars);

	return {
		...(lensId ? { id: `lens:${lensId}`, lensId } : {}),
		...(ext.doi ? { doi: ext.doi, doiUrl } : {}),
		...(ext.pmid ? { pmid: ext.pmid } : {}),
		...(title ? { title } : {}),
		authors,
		authorProfiles,
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		...(venue ? { venue } : {}),
		...(issn.length ? { issn } : {}),
		...(citationCount !== undefined ? { citationCount } : {}),
		...(patentCitationCount !== undefined ? { patentCitationCount } : {}),
		...(referencedWorksCount !== undefined ? { referencedWorksCount } : {}),
		isOpenAccess,
		oaStatus,
		...(url ? { url } : {}),
		...(pdfUrl ? { pdfUrl } : {}),
		...(abstract ? { abstract } : {}),
	};
}

async function postLensSearch(
	body: Record<string, unknown>,
	apiKey: string,
	options: { allowNotFound?: boolean; signal?: AbortSignal } = {},
): Promise<{ empty: boolean; payload: Record<string, unknown> }> {
	const url = new URL(LENS_SEARCH_URL);
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
		const outcome = await lensPacer(LENS_MIN_GAP_MS, async () => {
			if (options.signal?.aborted) throw abortError(options.signal);
			try {
				const response = await fetch(url, {
					method: "POST",
					headers: {
						accept: "application/json",
						authorization: `Bearer ${apiKey}`,
						"content-type": "application/json",
						"user-agent": USER_AGENT,
					},
					body: JSON.stringify(body),
					signal: requestSignal(options.signal, timeoutMs),
				});
				if (response.status === 204 || (options.allowNotFound && response.status === 404)) {
					await response.body?.cancel();
					return { kind: "empty" as const };
				}
				if (!response.ok) {
					const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel();
					if (response.status === 401 || response.status === 403) {
						throw new ScienceDatabaseRequestError(
							`Lens.org, ${LENS_API_KEY_ENV} anahtarını reddetti (HTTP ${response.status}). Anahtarın geçerli ve Scholarly API erişiminin etkin olduğunu kontrol edin (${LENS_SUBSCRIPTIONS_URL}).`,
							response.status,
						);
					}
					if (RETRY_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
						const waitMs = retryAfterMs ?? retryDelayMs * (attempt + 1);
						if (waitMs <= MAX_SERVER_RETRY_MS) {
							return { kind: "retry" as const, waitMs };
						}
						throw new ScienceDatabaseRequestError(
							`Lens.org hız sınırı aşıldı (HTTP ${response.status}); yaklaşık ${Math.ceil(waitMs / 1000)} saniye sonra yeniden deneyin.`,
							response.status,
							waitMs,
						);
					}
					if (response.status === 429) {
						throw new ScienceDatabaseRequestError(
							"Lens.org hız sınırı aşıldı (HTTP 429); kısa bir süre sonra yeniden deneyin.",
							429,
							retryAfterMs,
						);
					}
					throw new ScienceDatabaseRequestError(
						`Lens.org isteği başarısız: ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
						response.status,
						retryAfterMs,
					);
				}
				const text = await response.text();
				if (!text.trim()) return { kind: "empty" as const };
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				if (contentType.includes("html") || text.trimStart().startsWith("<")) {
					throw new ScienceDatabaseRequestError(
						`Lens.org JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
						response.status,
					);
				}
				try {
					return { kind: "ok" as const, payload: recordValue(JSON.parse(text)) };
				} catch {
					throw new ScienceDatabaseRequestError("Lens.org geçerli JSON döndürmedi.", response.status);
				}
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (error instanceof ScienceDatabaseRequestError) throw error;
				if (isAbortError(error)) {
					throw new ScienceDatabaseRequestError(
						`Lens.org isteği ${Math.round(timeoutMs / 1000)} saniye içinde zaman aşımına uğradı.`,
						408,
					);
				}
				throw error;
			}
		});

		if (outcome.kind === "empty") return { empty: true, payload: {} };
		if (outcome.kind === "ok") return { empty: false, payload: outcome.payload };
		await sleepAbortable(outcome.waitMs, options.signal);
	}
	throw new ScienceDatabaseRequestError("Lens.org servisi yeniden denemelere rağmen yanıt vermedi.", 503);
}

export async function searchLens(params: LensSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseLensQuery(params.query);
	const apiKey = readDatabaseEnv(LENS_API_KEY_ENV);
	if (!apiKey) {
		throw new Error(
			`Lens.org Scholarly API için ${LENS_API_KEY_ENV} ortam değişkeni gerekir. Ücretsiz akademik API belirteci için ${LENS_SUBSCRIPTIONS_URL} adresinden abonelik/anahtar oluşturun.`,
		);
	}

	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	const requestBody = buildLensRequestBody(parsed, limit, offset, sort);
	const fetched = await postLensSearch(requestBody, apiKey, {
		allowNotFound: parsed.mode === "doi",
		signal: params.signal,
	});

	const queryLabel = parsed.mode === "doi" ? parsed.doi : parsed.searchText;
	const rawData = fetched.empty ? [] : arrayValue(fetched.payload.data);
	const results = rawData
		.map((item) => normalizeLensWork(item, abstractChars))
		.filter((row): row is Record<string, unknown> => row !== undefined)
		.filter((row) => parsed.mode !== "doi" || row.doi === parsed.doi)
		.slice(0, parsed.mode === "doi" ? 1 : limit);
	const totalCount = fetched.empty
		? 0
		: parsed.mode === "doi"
			? results.length
			: (numberValue(fetched.payload.total) ?? results.length);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "lens",
		mode: parsed.mode,
		query: queryLabel,
		...(parsed.mode === "search" ? { sort } : {}),
		totalCount,
		returned: results.length,
		results,
		...(results.length
			? {}
			: {
				not_found: [queryLabel],
				note: parsed.mode === "doi"
					? "Lens.org bu DOI için akademik kayıt bulamadı."
					: "Lens.org bu sorgu için akademik kayıt döndürmedi.",
			}),
		provenance: {
			docs: LENS_DOCS,
			endpoints: [LENS_SEARCH_URL],
		},
	};
}
