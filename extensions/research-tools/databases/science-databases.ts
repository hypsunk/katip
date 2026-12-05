import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runWithAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import { fetchJson, fetchSemanticScholar, postSemanticScholar, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError, SEMANTIC_SCHOLAR_BASE, SEMANTIC_SCHOLAR_FIELDS } from "./science-database-http.js";
import { EUROPE_PMC_DOCS, EUROPE_PMC_REST_BASE, fetchEuropePmcJson, stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import type { SourceResult } from "./science-database-merge.js";
import { createRequestPacer } from "./request-pacer.js";
import {
	dispatchExtendedScienceDatabaseSource,
	EXTENDED_MERGEABLE_SOURCE_IDS,
	EXTENDED_SCIENCE_DATABASE_SOURCE_IDS,
	extendedSourcePhaseLabel,
	formatScienceDatabaseToolText,
	isEvidenceLayerSource,
	isExtendedScienceDatabaseSource,
	isNativeOffsetExtendedSource,
	SCIENCE_DATABASE_TOOL_DOCS,
} from "./science-database-dispatch.js";
export { formatScienceDatabaseToolText };
import { recordChannelReceipt } from "../../../scripts/lib/research/channel-ledger.mjs";
import { getSessionResearchBinding } from "../engine/research-session-state.js";
import { createToolProgressReporter } from "../ui/tool-progress.js";

const CORE_PHASE_LABELS: Partial<Record<ScienceDatabaseSource, string>> = {
	merge: "Çoklu veritabanı birleştiriliyor",
	integrity: "Bütünlük (geri çekme) denetleniyor",
	citations: "Atıf bağlamları sorgulanıyor",
	scidb: "SciDB tam metin erişimi kontrol ediliyor",
	unpaywall: "Unpaywall açık erişim kontrol ediliyor",
};

function sourcePhaseLabel(source: ScienceDatabaseSource): string {
	if (isExtendedScienceDatabaseSource(source)) return extendedSourcePhaseLabel(source);
	return CORE_PHASE_LABELS[source] ?? `${source} veritabanı sorgulanıyor`;
}

function sourceProgressDetail(input: ScienceDatabaseSearchParams): string {
	const q = input.query.replace(/\s+/gu, " ").trim();
	return q.length > 72 ? `${q.slice(0, 71)}…` : q;
}

const CORE_SCIENCE_DATABASE_SOURCE_IDS = [
	"arxiv", "biorxiv", "core", "crossref", "doaj", "europepmc", "medrxiv", "openalex",
	"pubmed", "scidb", "semanticscholar", "trdizin", "unpaywall", "dergipark", "yoktez",
	"citations", "integrity", "merge",
] as const;

const SCIENCE_DATABASE_SOURCE_IDS = [
	...CORE_SCIENCE_DATABASE_SOURCE_IDS,
	...EXTENDED_SCIENCE_DATABASE_SOURCE_IDS,
] as const;

const NON_MERGEABLE_CORE_SOURCES = new Set<string>(["citations", "integrity", "unpaywall", "scidb", "merge"]);

const MERGE_SUPPORTED_SOURCE_IDS: readonly string[] = [
	...CORE_SCIENCE_DATABASE_SOURCE_IDS.filter((id) => !NON_MERGEABLE_CORE_SOURCES.has(id)),
	...EXTENDED_MERGEABLE_SOURCE_IDS,
];

export type ScienceDatabaseSource = (typeof SCIENCE_DATABASE_SOURCE_IDS)[number];

export type ScienceDatabaseSearchParams = {
	// Reading a single hit asks for a longer abstract than the list view needs.
	abstractChars?: number;
	limit?: number;
	// Sayfalama: atlanacak kayıt sayısı. Dispatcher kaynağı `offset + limit`
	// satırla çağırır ve istenen sayfayı kendisi keser.
	offset?: number;
	query: string;
	// Çağıranın iptal sinyali; kaynak yardımcılarına aynen iletilir.
	signal?: AbortSignal;
	/** Toplu `/scrape` sırasında SciDB'nin tarayıcı açmasını engellemek için false verilir. */
	allowInteractiveBrowser?: boolean;
	sort?: "pub_date" | "relevance";
	source: ScienceDatabaseSource;
	// `merge` only: which indexes to fan out to, comma separated.
	sources?: string;
};

const CROSSREF_BASE = "https://api.crossref.org";
const SEMANTIC_SCHOLAR_ABSTRACT_CHARS = 600;
const DEFAULT_LIMIT = 5;
// Sayfalama penceresi: kaynağa `offset + limit` satır sorulur. Semantic Scholar
// istek başına en fazla 100 satır verdiği için pencere 100'de kesilir.
const MAX_WINDOW = 100;
const PAGE_LIMIT_MESSAGE = `Sayfalama sınırı: bir aramada en fazla ${MAX_WINDOW} kayda kadar ilerlenebilir.`;
const SCIENCE_DATABASE_SOURCE_SCHEMA = Type.Unsafe({
	description: "Aranacak veri tabanı.",
	enum: [...SCIENCE_DATABASE_SOURCE_IDS],
	type: "string",
});
const recordValue = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const arrayValue = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const stringValue = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const numberValue = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined;
const safeLimit = (v: number | undefined): number => (!Number.isFinite(v) || v === undefined ? DEFAULT_LIMIT : Math.max(1, Math.min(Math.floor(v), MAX_WINDOW)));
const offsetOf = (v: number | undefined): number => (!Number.isFinite(v) || v === undefined ? 0 : Math.max(0, Math.floor(v)));
const doiUrl = (doi: string | undefined): string | undefined => (doi ? `https://doi.org/${doi}` : undefined);

function cleanQuery(query: string): string {
	const clean = query.trim();
	if (!clean) throw new Error("Bilimsel veri tabanı araması için boş olmayan bir sorgu gerekir.");
	return clean;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal!.reason instanceof Error ? signal!.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function firstString(value: unknown): string | undefined {
	if (typeof value === "string") return stringValue(value);
	if (Array.isArray(value)) for (const item of value) { const t = firstString(item); if (t) return t; }
	return undefined;
}

function dateParts(value: unknown): string | undefined {
	const parts = arrayValue(recordValue(value)["date-parts"])[0];
	if (!Array.isArray(parts) || !parts.length || parts[0] === undefined || parts[0] === null) return undefined;
	const valid = parts.filter((part) => part !== undefined && part !== null && (typeof part === "number" ? Number.isFinite(part) : String(part).trim() !== ""));
	return valid.length ? valid.map((part, idx) => (idx === 0 ? String(part) : String(part).padStart(2, "0"))).join("-") : undefined;
}

function crossrefAuthors(value: unknown): string[] {
	return arrayValue(value)
		.map((a) => { const r = recordValue(a); return [stringValue(r.given), stringValue(r.family)].filter(Boolean).join(" ") || stringValue(r.name); })
		.filter((name): name is string => Boolean(name))
		.slice(0, 8);
}

const crossrefPacer = createRequestPacer();
export function withCrossrefPacing<T>(polite: boolean, run: () => Promise<T>): Promise<T> {
	return crossrefPacer(polite ? 400 : 1200, run);
}

function parseDateYearFlags(raw: string): { query: string; fromDate?: string; toDate?: string; fromYear?: string; toYear?: string; hasFullDate: boolean } {
	let fromDate = "", toDate = "", fromYear = "", toYear = "", hasFullDate = false;
	const stripped = raw
		.replace(/\byear_(from|to)=(\d{4})\b/gi, (_m, kind: string, year: string) => {
			if (kind.toLowerCase() === "from") { fromYear = year; if (!fromDate) fromDate = year; }
			else { toYear = year; if (!toDate) toDate = year; }
			return " ";
		})
		.replace(/\bdate_(from|to)=(\d{4})(?:[-/](\d{2})[-/](\d{2}))?\b/gi, (_m, kind: string, year: string, month?: string, day?: string) => {
			const normalized = month && day ? `${year}-${month}-${day}` : year;
			if (month && day) hasFullDate = true;
			if (kind.toLowerCase() === "from") { fromDate = normalized; if (!fromYear) fromYear = year; }
			else { toDate = normalized; if (!toYear) toYear = year; }
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();
	return { query: stripped, ...(fromDate ? { fromDate } : {}), ...(toDate ? { toDate } : {}), ...(fromYear ? { fromYear } : {}), ...(toYear ? { toYear } : {}), hasFullDate };
}

export function resolveCrossrefMailto(): string | undefined {
	return readDatabaseEnv("CROSSREF_MAILTO") || readDatabaseEnv("NCBI_EMAIL") || readDatabaseEnv("UNPAYWALL_EMAIL") || readDatabaseEnv("OPENALEX_MAILTO");
}

function extractCrossrefDoi(raw: string): string | undefined {
	const trimmed = raw.trim().replace(/^<|>$/g, "").trim();
	const stripped = trimmed
		.replace(/^doi:\s*/i, "")
		.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
		.trim();
	if (!stripped || /\s/.test(stripped)) return undefined;
	return /^10\.\d{4,9}\/[^\s]+$/i.test(stripped) ? stripped.replace(/[.,;]+$/, "") : undefined;
}

function formatCrossrefWork(item: unknown): Record<string, unknown> {
	const record = recordValue(item);
	const doi = stringValue(record.DOI);
	return {
		doi,
		title: firstString(record.title),
		container: firstString(record["container-title"]),
		type: stringValue(record.type),
		publicationDate: dateParts(record["published-print"]) ?? dateParts(record["published-online"]) ?? dateParts(record.issued),
		authors: crossrefAuthors(record.author),
		citationCount: numberValue(record["is-referenced-by-count"]),
		url: stringValue(record.URL) ?? doiUrl(doi),
		...(doiUrl(doi) ? { doiUrl: doiUrl(doi) } : {}),
	};
}

async function fetchCrossrefPayload(url: URL, mailto: string | undefined, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const request = () => withCrossrefPacing(Boolean(mailto), () => fetchJson(url, {}, signal));
	try {
		try {
			return recordValue(await request());
		} catch (error) {
			if (signal?.aborted || !(error instanceof ScienceDatabaseRequestError) || error.status !== 429) throw error;
			await sleepAbortable(Math.min(error.retryAfterMs ?? 1500, 5000), signal);
			return recordValue(await request());
		}
	} catch (error) {
		if (!(error instanceof ScienceDatabaseRequestError) || error.status !== 429) throw error;
		throw new Error(
			mailto
				? "Crossref bu isteğe hız sınırı uyguladı (HTTP 429). Birkaç saniye bekleyip yeniden deneyin veya DOI'yi openalex kaynağında sorgulayın."
				: "Crossref ortak havuzu bu isteğe hız sınırı uyguladı (HTTP 429). Daha hızlı, tanımlı havuz için CROSSREF_MAILTO değerini e-posta adresinize ayarlayın; bekleyip yeniden deneyin veya DOI'yi openalex kaynağında sorgulayın.",
		);
	}
}

async function searchCrossref(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const rawQuery = cleanQuery(params.query);
	const parsed = parseDateYearFlags(rawQuery);
	if (!parsed.query) throw new Error("Crossref araması için tarih/yıl bayrakları dışında boş olmayan bir sorgu veya DOI gerekir.");
	const query = parsed.query;
	const mailto = resolveCrossrefMailto();
	const directDoi = extractCrossrefDoi(query);
	if (directDoi) {
		const url = new URL(`${CROSSREF_BASE}/works/${encodeURIComponent(directDoi)}`);
		if (mailto) url.search = new URLSearchParams({ mailto }).toString();
		try {
			const payload = await fetchCrossrefPayload(url, mailto, params.signal);
			const message = recordValue(payload.message);
			const hasRecord = Object.keys(message).length > 0;
			const results = hasRecord ? [formatCrossrefWork(message)] : [];
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "crossref",
				mode: "doi",
				query: rawQuery,
				totalCount: results.length,
				returned: results.length,
				results,
				...(results.length === 0 ? { not_found: [directDoi], note: `Crossref'te DOI kaydı bulunamadı: ${directDoi}.` } : {}),
				provenance: {
					docs: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
					endpoints: [url.toString()],
				},
			};
		} catch (error) {
			if (error instanceof ScienceDatabaseRequestError && error.status === 404) {
				return {
					schema: "katip.scienceDatabaseSearch.v1",
					source: "crossref",
					mode: "doi",
					query: rawQuery,
					totalCount: 0,
					returned: 0,
					results: [],
					not_found: [directDoi],
					note: `Crossref'te DOI kaydı bulunamadı: ${directDoi}.`,
					provenance: {
						docs: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
						endpoints: [url.toString()],
					},
				};
			}
			throw error;
		}
	}
	const limit = safeLimit(params.limit);
	const url = new URL(`${CROSSREF_BASE}/works`);
	const filters = [
		...(parsed.fromDate ? [`from-pub-date:${parsed.fromDate}`] : []),
		...(parsed.toDate ? [`until-pub-date:${parsed.toDate}`] : []),
	];
	url.search = new URLSearchParams({
		query,
		rows: String(limit),
		select: "DOI,title,published-print,published-online,issued,container-title,author,is-referenced-by-count,URL,type",
		...(filters.length > 0 ? { filter: filters.join(",") } : {}),
		...(params.sort === "pub_date" ? { sort: "published", order: "desc" } : {}),
		...(mailto ? { mailto } : {}),
	}).toString();
	const payload = await fetchCrossrefPayload(url, mailto, params.signal);
	const message = recordValue(payload.message);
	const results = arrayValue(message.items).map(formatCrossrefWork);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "crossref",
		query,
		totalCount: numberValue(message["total-results"]) ?? results.length,
		returned: results.length,
		results,
		provenance: {
			docs: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
			endpoints: [url.toString()],
		},
	};
}

async function searchEuropePmc(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const rawQuery = cleanQuery(params.query);
	const limit = safeLimit(params.limit);
	if (/^(?:(?:fulltext|full-text|jats|sections)(?::|\s+)|PMC\d+$|pmcid\s*:|pmid\s*:)/i.test(rawQuery)) {
		const { isEuropePmcFullTextQuery, searchEuropePmcFullText } = await import("./science-database-europepmc-fulltext.js");
		if (isEuropePmcFullTextQuery(rawQuery)) return searchEuropePmcFullText({ limit, query: rawQuery });
	}
	const abstractsMatch = /(?:^|\s)abstracts=(true|1|yes|false|0|no)(?=\s|$)/i.exec(rawQuery);
	const includeAbstract = abstractsMatch ? /^(true|1|yes)$/i.test(abstractsMatch[1]!) : false;
	const withoutAbstracts = rawQuery.replace(/(?:^|\s)abstracts=(?:true|1|yes|false|0|no)(?=\s|$)/gi, " ").replace(/\s+/g, " ").trim();
	const parsed = parseDateYearFlags(withoutAbstracts);
	if (!parsed.query) throw new Error("Europe PMC araması için bayraklar dışında boş olmayan bir sorgu gerekir.");
	let query = parsed.query;
	if (parsed.fromYear || parsed.toYear) {
		const maxOpenYear = Math.max(new Date().getUTCFullYear() + 1, parsed.fromYear ? Number(parsed.fromYear) : 0);
		if (parsed.hasFullDate) {
			const fromIso = parsed.fromDate ? (/^\d{4}$/.test(parsed.fromDate) ? `${parsed.fromDate}-01-01` : parsed.fromDate) : "1900-01-01";
			const toIso = parsed.toDate ? (/^\d{4}$/.test(parsed.toDate) ? `${parsed.toDate}-12-31` : parsed.toDate) : `${maxOpenYear}-12-31`;
			query = `${query} FIRST_PDATE:[${fromIso} TO ${toIso}]`;
		} else {
			const fromY = parsed.fromYear ?? "1900";
			const toY = parsed.toYear ?? String(maxOpenYear);
			query = `${query} PUB_YEAR:[${fromY} TO ${toY}]`;
		}
	}
	const url = new URL(`${EUROPE_PMC_REST_BASE}/search`);
	url.search = new URLSearchParams({
		query,
		resultType: includeAbstract ? "core" : "lite",
		cursorMark: "*",
		pageSize: String(limit),
		format: "json",
	}).toString();
	const payload = await fetchEuropePmcJson(url, params.signal);
	const results = arrayValue(recordValue(payload.resultList).result).flatMap((item) => {
		const record = recordValue(item);
		const id = stringValue(record.id);
		const source = stringValue(record.source);
		if (!id || !source) return [];
		const doi = stringValue(record.doi);
		const title = stringValue(record.title);
		const authorList = arrayValue(recordValue(record.authorList).author)
			.map((a) => {
				const obj = recordValue(a);
				return stringValue(obj.fullName) ?? ([stringValue(obj.firstName), stringValue(obj.lastName)].filter(Boolean).join(" ") || stringValue(obj.collectiveName));
			})
			.filter((name): name is string => Boolean(name))
			.slice(0, 12);
		const authors = stringValue(record.authorString) ?? (authorList.length ? authorList.join(", ") : undefined);
		const rawAbstract = includeAbstract ? stringValue(record.abstractText) : undefined;
		const abstract = rawAbstract ? stripXmlTagsPreservingInequalities(rawAbstract) || undefined : undefined;
		// Alfabetik dizin / tek-iki karakterlik çöp kayıtları (ör. PMC indeks başlığı "D") atla.
		if ((!title || title.replace(/[^\p{L}\p{N}]/gu, "").length <= 2) && !doi && !authors && !abstract) return [];
		const journalInfo = recordValue(record.journalInfo);
		const journalObj = recordValue(journalInfo.journal);
		const journal = stringValue(record.journalTitle)
			?? stringValue(journalObj.title)
			?? stringValue(journalObj.medlineAbbreviation)
			?? stringValue(recordValue(record.bookOrReportDetails).publisher);
		const pubType = stringValue(record.pubType) ?? firstString(recordValue(record.pubTypeList).pubType);
		return [{
			id,
			source,
			pmid: stringValue(record.pmid),
			pmcid: stringValue(record.pmcid),
			doi,
			title,
			authors,
			journal,
			publicationYear: numberValue(record.pubYear) ?? numberValue(journalInfo.yearOfPublication),
			publicationType: pubType,
			citedByCount: numberValue(record.citedByCount),
			isOpenAccess: record.isOpenAccess === "Y",
			inPmc: record.inPMC === "Y",
			hasReferences: record.hasReferences === "Y",
			hasTextMinedTerms: record.hasTextMinedTerms === "Y",
			...(abstract ? { abstract } : {}),
			url: `https://europepmc.org/article/${encodeURIComponent(source)}/${encodeURIComponent(id)}`,
			...(doiUrl(doi) ? { doiUrl: doiUrl(doi) } : {}),
		}];
	});
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "europepmc",
		query,
		totalCount: numberValue(payload.hitCount) ?? results.length,
		returned: results.length,
		hasMore: Boolean(stringValue(payload.nextCursorMark)),
		results,
		provenance: {
			docs: "https://europepmc.org/RestfulWebService",
			endpoints: [url.toString()],
		},
	};
}

function truncateText(value: string | undefined, maxChars: number): string | undefined {
	if (!value || value.length <= maxChars) return value;
	return `${value.slice(0, maxChars).trimEnd()}…`;
}

// The model reuses the OpenAlex syntax this tool documents (a `semantic:`
// prefix, year_from=/year_to= flags). Sent as text, it returned junk or zero
// results; map it to Semantic Scholar's own year filter instead.
export function parseSemanticScholarQuery(raw: string): { query: string; year?: string } {
	let from = "";
	let to = "";
	const query = raw
		.replace(/^\s*semantic:\s*/i, "")
		.replace(/\babstracts=(?:true|1|yes|false|0|no)\b/gi, " ")
		.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
			if (kind.toLowerCase() === "from") from = year;
			else to = year;
			return " ";
		})
		.replace(/\bdate_(from|to)=(\d{4})(?:[-/]\d{2}){0,2}\b/gi, (_match, kind: string, year: string) => {
			if (kind.toLowerCase() === "from" && !from) from = year;
			else if (kind.toLowerCase() === "to" && !to) to = year;
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();
	return from || to ? { query, year: `${from}-${to}` } : { query };
}

function semanticScholarSearchUrl(query: string, limit: number, sort: string, year?: string): URL {
	const relevance = sort === "relevance";
	const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/search${relevance ? "" : "/bulk"}`);
	url.search = new URLSearchParams({
		query,
		fields: SEMANTIC_SCHOLAR_FIELDS,
		...(year ? { year } : {}),
		...(relevance ? { limit: String(limit) } : { sort }),
	}).toString();
	return url;
}

// Bulk search sorted by citation count surfaces seminal papers that relevance
// ranking misses; it returns up to 1,000 rows, so only the top `limit` are kept.
function semanticScholarRecord(item: unknown): Record<string, unknown>[] {
	const record = recordValue(item);
	const paperId = stringValue(record.paperId);
	if (!paperId) return [];
	const externalIds = recordValue(record.externalIds);
	const doi = stringValue(externalIds.DOI);
	return [{
		paperId,
		title: stringValue(record.title),
		year: numberValue(record.year),
		authors: arrayValue(record.authors).map((author) => stringValue(recordValue(author).name)).filter(Boolean).slice(0, 8),
		venue: stringValue(record.venue),
		citationCount: numberValue(record.citationCount),
		doi,
		arxivId: stringValue(externalIds.ArXiv),
		pmid: stringValue(externalIds.PubMed),
		openAccessPdf: stringValue(recordValue(record.openAccessPdf).url),
		abstract: truncateText(stringValue(record.abstract), SEMANTIC_SCHOLAR_ABSTRACT_CHARS),
		url: `https://www.semanticscholar.org/paper/${paperId}`,
		...(doiUrl(doi) ? { doiUrl: doiUrl(doi) } : {}),
	}];
}

async function searchSemanticScholar(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const { query, year } = parseSemanticScholarQuery(cleanQuery(params.query));
	if (!query) throw new Error("Semantic Scholar araması için bayraklar dışında boş olmayan bir sorgu gerekir.");
	const limit = safeLimit(params.limit);
	const sort = params.sort === "relevance" ? "relevance" : params.sort === "pub_date" ? "publicationDate:desc" : "citationCount:desc";
	const endpoints = [semanticScholarSearchUrl(query, limit, sort, year)];
	// 429 burada yutulmaz: kullanıcının ilgililik tercihi sessizce atıf
	// sıralamasına çevrilmez, hata withIndexFallback'e ulaşır.
	const payload = recordValue(await fetchSemanticScholar(endpoints[0]!, params.signal));
	const rawRows = arrayValue(payload.data);
	const results: Record<string, unknown>[] = [];
	for (let i = 0; i < rawRows.length && results.length < limit; i += 1) {
		const mapped = semanticScholarRecord(rawRows[i]);
		for (let j = 0; j < mapped.length && results.length < limit; j += 1) {
			results.push(mapped[j]!);
		}
	}
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "semanticscholar",
		query,
		...(year ? { year } : {}),
		sort,
		totalCount: numberValue(payload.total) ?? results.length,
		returned: results.length,
		results,
		provenance: {
			docs: "https://api.semanticscholar.org/api-docs/graph",
			license: "https://www.semanticscholar.org/product/api/license",
			endpoints: endpoints.map((endpoint) => endpoint.toString()),
		},
	};
}

// OpenAlex lookups by ID, DOI, author, venue, or citation have no Semantic
// Scholar equivalent; only plain topic searches fall back.
const OPENALEX_LOOKUP_QUERY =
	/^(?:openalex_\w+|rate-limit|authors?|author-search|sources?|venues?|citations?|references?|work|detail)(?::|\s|$)|^(?:W\d+|doi:\s*10\.|10\.\S+\/)/i;

function isTimeout(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function isIndexUnavailable(error: unknown): boolean {
	if (isTimeout(error)) return true;
	if (error instanceof ScienceDatabaseRequestError) return error.status === 429 || error.status >= 500;
	return error instanceof Error && /^OpenAlex isteği başarısız: (?:429|5\d\d)\b/.test(error.message);
}

async function withIndexFallback(
	requestedSource: ScienceDatabaseSource,
	run: () => Promise<Record<string, unknown>>,
	fallback: (() => Promise<Record<string, unknown>>) | undefined,
	describe: (reason: string) => string,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	try {
		return await run();
	} catch (error) {
		if (signal?.aborted || !fallback || !isIndexUnavailable(error)) throw error;
		let result: Record<string, unknown>;
		try {
			result = await fallback();
		} catch {
			throw error;
		}
		const effectiveSource = stringValue(result.source) ?? "unknown";
		const out: Record<string, unknown> = {
			fallbackNote: describe(error instanceof Error ? error.message : String(error)),
			fallbackFrom: requestedSource,
			effectiveSource,
			...result,
		};
		if (requestedSource === "semanticscholar" && effectiveSource === "openalex") {
			const fallbackTotal = numberValue(result.totalCount);
			delete out.totalCount;
			if (fallbackTotal !== undefined) {
				out.fallbackTotalCount = fallbackTotal;
				const rowCount = Array.isArray(result.results) ? result.results.length : 0;
				if (fallbackTotal > rowCount) out.hasMore = true;
			}
		}
		return out;
	}
}

async function semanticScholarByArxivIds(ids: string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
	const targets = ids.slice(0, 10);
	const endpoints: string[] = [];
	const results: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	if (targets.length > 1) {
		if (!signal?.aborted) {
			const batchUrl = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/batch`);
			batchUrl.searchParams.set("fields", SEMANTIC_SCHOLAR_FIELDS);
			endpoints.push(batchUrl.toString());
			const batchIds = targets.map((id) => `ARXIV:${id.replace(/v\d+$/, "")}`);
			let fallbackToSingle = false;
			try {
				const payload = await postSemanticScholar(batchUrl, { ids: batchIds }, signal);
				if (!Array.isArray(payload)) {
					throw new ScienceDatabaseRequestError("Semantic Scholar toplu arXiv yanıtı beklenen dizi biçiminde değil.", 502);
				}
				for (let i = 0; i < targets.length; i += 1) {
					const item = payload[i];
					const mapped = item ? semanticScholarRecord(item) : [];
					if (mapped.length) results.push(...mapped);
					else notFound.push(targets[i]!);
				}
			} catch (error) {
				if (error instanceof ScienceDatabaseRequestError && error.status === 404) {
					notFound.push(...targets);
				} else if (error instanceof ScienceDatabaseRequestError && error.status === 400) {
					fallbackToSingle = true;
				} else {
					throw error;
				}
			}
			if (!fallbackToSingle) {
				return { schema: "katip.scienceDatabaseSearch.v1", source: "semanticscholar", query: ids.join(","), not_found: notFound, results, provenance: { endpoints } };
			}
		} else {
			return { schema: "katip.scienceDatabaseSearch.v1", source: "semanticscholar", query: ids.join(","), not_found: notFound, results, provenance: { endpoints } };
		}
	}
	for (const id of targets) {
		if (signal?.aborted) break;
		const bare = id.replace(/v\d+$/, "");
		const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/ARXIV:${bare}`);
		url.searchParams.set("fields", SEMANTIC_SCHOLAR_FIELDS);
		endpoints.push(url.toString());
		try {
			results.push(...semanticScholarRecord(await fetchSemanticScholar(url, signal)));
		} catch (error) {
			if (!(error instanceof ScienceDatabaseRequestError) || error.status !== 404) throw error;
			notFound.push(id);
		}
	}
	return { schema: "katip.scienceDatabaseSearch.v1", source: "semanticscholar", query: ids.join(","), not_found: notFound, results, provenance: { endpoints } };
}

async function searchArxivWithFallback(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const { doiIntent, resolveArxivDoi } = await import("./science-database-arxiv-doi.js");
	const doi = doiIntent(params.query);
	if (doi) return resolveArxivDoi(params, doi, (query) => searchArxivWithFallback({ ...params, query }));
	const { ArxivTopicQueryError, ArxivUnavailableError, searchArxiv } = await import("./science-database-arxiv.js");
	try {
		return await searchArxiv(params);
	} catch (error) {
		if (params.signal?.aborted) throw error;
		if (error instanceof ArxivTopicQueryError) {
			const { searchOpenAlex } = await import("./science-database-openalex.js");
			const result = await searchOpenAlex({ limit: params.limit, query: `semantic: ${error.topic}`, signal: params.signal, source: "openalex" });
			return { fallbackNote: "arxiv kaynağı yalnızca kimliğe göre makale getirir; bu nedenle konu OpenAlex anlamsal aramasıyla arandı.", fallbackFrom: "arxiv", effectiveSource: "openalex", ...result };
		}
		if (error instanceof ArxivUnavailableError) {
			let result: Record<string, unknown>;
			try {
				result = await semanticScholarByArxivIds(error.ids, params.signal);
			} catch {
				throw error;
			}
			return { fallbackNote: `arXiv kullanılamadı (${error.message}); bu kayıtlar Semantic Scholar kaynağından alındı.`, fallbackFrom: "arxiv", effectiveSource: "semanticscholar", ...result };
		}
		throw error;
	}
}

// OpenAlex indexes new arXiv preprints days late; arXiv itself answers for its
// own DOIs (10.48550/arXiv.<id>).
async function withArxivDoiFallback(
	params: ScienceDatabaseSearchParams,
	run: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
	try {
		return await run();
	} catch (error) {
		const arxivId = error instanceof Error ? /^OpenAlex üzerinde doi:10\.48550\/arxiv\.(.+) için çalışma bulunamadı\.$/i.exec(error.message)?.[1] : undefined;
		if (!arxivId) throw error;
		const result = await searchArxivWithFallback({ ...params, source: "arxiv", query: arxivId });
		return { fallbackNote: `OpenAlex üzerinde bu arXiv DOI'sinin kaydı henüz yok; bu nedenle arXiv üzerinde arandı (${arxivId}).`, ...result };
	}
}

// The indexes `merge` fans out to by default. Semantic Scholar and OpenAlex cover
// the general literature; Crossref adds DOIs and publisher metadata.
const MERGE_DEFAULT_SOURCES = ["semanticscholar", "openalex", "crossref"];
const MERGE_MAX_SOURCES = 5;

async function mergeSearch(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const wanted = (params.sources ?? MERGE_DEFAULT_SOURCES.join(","))
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	const unique = [...new Set(wanted)].slice(0, MERGE_MAX_SOURCES);
	if (unique.includes("merge")) throw new Error("Birleştirme kaynağı kendi içinde kullanılamaz.");
	const supported = unique.filter((entry) => MERGE_SUPPORTED_SOURCE_IDS.includes(entry));
	const unsupported = unique.filter((entry) => !supported.includes(entry));
	if (!supported.length) {
		throw new Error(`Birleştirme için en az bir geçerli kaynak gerekir. Geçerli kaynaklar: ${MERGE_SUPPORTED_SOURCE_IDS.join(", ")}.`);
	}

	// Each index answers independently; one failure must not hide the others.
	// Merge ranks the records itself, so a pool sized by the current page would be
	// ranked differently on page 1 and page 2 and the list would repeat or skip rows.
	// Every index is therefore asked for the whole paging window and the pool is
	// ranked once; the outer dispatcher slices the requested page out of it.
	const settled = await Promise.allSettled(supported.map(async (source) => ({
		source,
		result: await scienceDatabaseSearch({ ...params, limit: MAX_WINDOW, offset: 0, source: source as ScienceDatabaseSource, sources: undefined }),
	})));
	const successes: SourceResult[] = [];
	const fallbacks: Array<{ requested: string; effective: string }> = [];
	const failures: Array<{ source: string; error: string }> = [];
	settled.forEach((entry, index) => {
		const source = supported[index]!;
		if (entry.status === "fulfilled") {
			const result = entry.value.result;
			if (result.status === "blocked" || result.blocked === true) {
				failures.push({ source, error: String(result.blockedReason ?? result.note ?? "blocked") });
				return;
			}
			const effective = typeof result.source === "string" && result.source ? result.source : source;
			successes.push({ ...result, source: effective, requestedSource: source });
			if (effective !== source) fallbacks.push({ requested: source, effective });
			return;
		}
		const reason = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
		failures.push({ source, error: reason });
	});
	if (!successes.length) {
		throw new Error(`Birleştirme için hiçbir kaynak yanıt vermedi: ${failures.map((entry) => `${entry.source} (${entry.error})`).join("; ")}`);
	}

	const { mergeSourceResults } = await import("./science-database-merge.js");
	const merged = mergeSourceResults(successes, { limit: MAX_WINDOW });
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "merge",
		mode: "merge",
		query: params.query,
		requestedSources: supported,
		effectiveSources: [...new Set(successes.map((entry) => entry.source))],
		...(fallbacks.length ? { fallbacks } : {}),
		...(unsupported.length ? { unsupportedSources: unsupported } : {}),
		...(failures.length ? { sourceErrors: failures } : {}),
		// Birleşik havuzun gerçek toplamı bilinmiyor: kaynakların kendi sayıları
		// tekrarları ayıklamadan önceki değerler. Toplam uydurmak yerine yalnızca
		// havuzun istenen pencereden sonrasını da taşıyıp taşımadığı bildirilir.
		hasMore: merged.results.length > (params.limit ?? DEFAULT_LIMIT),
		returned: merged.results.length,
		duplicates: merged.duplicates,
		...(merged.preprintsCollapsed > 0 ? { preprintsCollapsed: merged.preprintsCollapsed } : {}),
		bySource: merged.bySource,
		totalCounts: merged.totalCounts,
		results: merged.results,
		provenance: {
			docs: "https://docs.openalex.org/",
			endpoints: successes.flatMap((entry) => {
				const provenance = recordValue(entry.provenance);
				return arrayValue(provenance.endpoints).map(String);
			}),
			note: "Aynı makale birden çok dizinde görünüyorsa tek kayda indirildi; `sources` alanı hangi dizinlerin onu taşıdığını gösterir. Sıra: dizin kapsamı, atıf sayısı, yıl.",
		},
	};
}

async function dispatchScienceDatabaseSource(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	if (params.source === "arxiv") return searchArxivWithFallback(params);
	if (params.source === "biorxiv") return (await import("./science-database-preprints.js")).searchPreprints(params, "biorxiv");
	if (params.source === "medrxiv") return (await import("./science-database-preprints.js")).searchPreprints(params, "medrxiv");
	if (params.source === "pubmed") return (await import("./science-database-pubmed.js")).searchPubMed(params);
	if (params.source === "crossref") return searchCrossref(params);
	if (params.source === "doaj") return (await import("./science-database-doaj.js")).searchDoaj({ limit: params.limit, query: params.query, signal: params.signal });
	if (params.source === "core") {
		return (await import("./science-database-core.js")).searchCore({
			abstractChars: params.abstractChars,
			limit: params.limit,
			offset: params.offset,
			query: params.query,
			signal: params.signal,
			sort: params.sort,
		});
	}
	if (params.source === "unpaywall") return (await import("./science-database-unpaywall.js")).searchUnpaywall({ limit: params.limit, query: params.query, signal: params.signal });
	if (params.source === "scidb") return (await import("./science-database-scidb.js")).searchSciDb({ limit: params.limit, query: params.query, signal: params.signal, allowInteractiveBrowser: params.allowInteractiveBrowser });
	if (params.source === "trdizin") return (await import("./science-database-trdizin.js")).searchTrDizin({ abstractChars: params.abstractChars, limit: params.limit, query: params.query, sort: params.sort, signal: params.signal });
	if (params.source === "yoktez") return (await import("./science-database-yoktez.js")).searchYokTez({ limit: params.limit, offset: params.offset, query: params.query, signal: params.signal });
	if (params.source === "dergipark") return (await import("./science-database-dergipark.js")).searchDergiPark({ abstractChars: params.abstractChars, limit: params.limit, offset: params.offset, query: params.query, sort: params.sort, signal: params.signal });
	if (params.source === "citations") return (await import("./science-database-citation-contexts.js")).citationContexts({ limit: params.limit, query: params.query });
	if (params.source === "integrity") return (await import("./science-database-integrity.js")).checkIntegrity({ limit: params.limit, query: params.query, signal: params.signal });
	if (params.source === "merge") return mergeSearch(params);
	if (isExtendedScienceDatabaseSource(params.source)) return (await dispatchExtendedScienceDatabaseSource(params))!;
	const openAlex = async () => (await import("./science-database-openalex.js")).searchOpenAlex({ limit: params.limit, query: params.query, signal: params.signal, source: "openalex", sort: params.sort });
	const semanticScholar = () => searchSemanticScholar({ ...params, source: "semanticscholar" });
	if (params.source === "semanticscholar") {
		return withIndexFallback("semanticscholar", semanticScholar, openAlex, (reason) => `Semantic Scholar kullanılamadı (${reason}); bu sonuçlar OpenAlex kaynağından alındı.`, params.signal);
	}
	if (params.source === "openalex") {
		return withArxivDoiFallback(params, () => withIndexFallback(
			"openalex",
			openAlex,
			OPENALEX_LOOKUP_QUERY.test(params.query.trim()) ? undefined : semanticScholar,
			(reason) => `OpenAlex kullanılamadı (${reason}); bu sonuçlar Semantic Scholar kaynağından alındı.`,
			params.signal,
		));
	}
	return searchEuropePmc(params);
	});
}

function preserveNonEnumerableRecords(
	source: Record<string, unknown>,
	target: Record<string, unknown>,
	rows: unknown[],
): Record<string, unknown> {
	if (Object.prototype.hasOwnProperty.call(source, "records") && !Object.prototype.propertyIsEnumerable.call(source, "records")) {
		Object.defineProperty(target, "records", { value: rows, enumerable: false, configurable: true, writable: true });
	}
	return target;
}

export async function scienceDatabaseSearch(params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> {
	const pageSize = safeLimit(params.limit);
	const offset = offsetOf(params.offset);
	const window = offset + pageSize;
	if (window > MAX_WINDOW) throw new Error(PAGE_LIMIT_MESSAGE);
	const nativeOffset = params.source === "core" || isNativeOffsetExtendedSource(params.source);
	const result = await dispatchScienceDatabaseSource({ ...params, limit: nativeOffset ? pageSize : window, offset });
	const rows = result.results;
	if (!Array.isArray(rows) || !rows.length || typeof rows[0] !== "object" || rows[0] === null) return result;
	const totalCount = numberValue(result.totalCount);
	const page = nativeOffset ? rows.slice(0, pageSize) : offset > 0 ? rows.slice(offset, offset + pageSize) : rows.slice(0, pageSize);
	const topicCursor = result.searchMode === "europepmc-topic" ? (numberValue(result.cursor) ?? 0) : 0;
	const hasMore = result.searchMode === "europepmc-topic"
		? totalCount !== undefined && totalCount > topicCursor + offset + page.length
		: (totalCount !== undefined && totalCount > offset + page.length) || result.hasMore === true;
	if (!page.length && rows.length) {
		const rest: Record<string, unknown> = { ...result, results: [], returned: 0, offset, hasMore: false, note: `Bu sayfada kayıt yok; toplam ${totalCount ?? rows.length} kayıt.` };
		delete rest.not_found;
		return preserveNonEnumerableRecords(result, rest, []);
	}
	return preserveNonEnumerableRecords(result, { ...result, results: page, returned: page.length, offset, hasMore }, page);
}

export function registerScienceDatabaseTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "katip_science_database_search",
		label: "Bilimsel Veri Tabanı Araması",
		...SCIENCE_DATABASE_TOOL_DOCS,
		// Some models fill omitted optional fields with "null", which fails validation.
		prepareArguments: (args) => {
			if (!args || typeof args !== "object" || Array.isArray(args)) return args as never;
			const input = { ...(args as Record<string, unknown>) };
			for (const key of ["sort", "limit", "offset", "sources"]) {
				if (input[key] === null || input[key] === "" || input[key] === "null") delete input[key];
			}
			if (typeof input.sort === "string") input.sort = input.sort.trim().toLowerCase();
			for (const key of ["limit", "offset"]) {
				const value = input[key];
				if (typeof value === "string" && /^\d+$/.test(value.trim())) input[key] = Number(value);
			}
			return input as never;
		},
		parameters: Type.Object({
			source: SCIENCE_DATABASE_SOURCE_SCHEMA,
			query: Type.String({
				description:
					"Arama sorgusu, kesin literatür komutu, kimlik, makale başlığı veya DOI. Örnekler: semantic: test-time compute year_from=2024, openalex_search_works:CRISPR year_from=2024, pmid:35486828, fulltext:PMC9046468, NCT04280705, ED600001, article:1341157, 10.1038/nature14539.",
			}),
			limit: Type.Optional(Type.Number({ description: `Döndürülecek en fazla kayıt sayısı. Varsayılan: ${DEFAULT_LIMIT}; sayfa başına 10 önerilir; üst sınır: ${MAX_WINDOW}.` })),
			offset: Type.Optional(Type.Number({ description: `Sayfalama için atlanacak kayıt sayısı. İlk sayfa 0'dır; bir aramada en fazla ${MAX_WINDOW} kayda kadar ilerlenebilir.` })),
			sources: Type.Optional(Type.String({
				description: "Yalnızca `merge` için: virgülle ayrılmış en fazla 5 kaynak. Varsayılan: semanticscholar,openalex,crossref. Örnek: openalex,openaire,dblp,eric.",
			})),
			sort: Type.Optional(Type.Union([
				Type.Literal("relevance"),
				Type.Literal("pub_date"),
			], { description: "Sıralama düzeni (`relevance` veya en yeni önce için `pub_date`). PubMed, Semantic Scholar, OpenAlex, Crossref, TR Dizin, DergiPark ve genişletilmiş dizinlerde uygulanır; Semantic Scholar'da varsayılan atıf sıralaması korunur." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const input = params as ScienceDatabaseSearchParams;
			const effectiveSignal = input.signal ?? signal;
			const progress = createToolProgressReporter(onUpdate, {
				initialPhase: sourcePhaseLabel(input.source),
				detail: sourceProgressDetail(input),
			});
			const sessionRun = ctx?.cwd ? getSessionResearchBinding(ctx.cwd) : undefined;
			const sessionScope = sessionRun ? { run: sessionRun.slug, runId: sessionRun.runId } : {};
			const logReceipt = (entry: { source: string; results: number; status: "ok" | "empty" | "error"; channels: string[]; effectiveSources?: string[]; error?: string }) => {
				if (!ctx?.cwd) return;
				recordChannelReceipt({ workspace: ctx.cwd, ...sessionScope, tool: "katip_science_database_search", query: input.query, toolCallId: _toolCallId, ...entry });
			};
			let result: Record<string, unknown>;
			try {
				result = await scienceDatabaseSearch({ ...input, ...(effectiveSignal ? { signal: effectiveSignal } : {}) });
			} catch (error) {
				logReceipt({ source: input.source, results: 0, status: "error", channels: [input.source], error: error instanceof Error ? error.message : String(error) });
				if (effectiveSignal?.aborted || !isTimeout(error)) throw error;
				throw new Error(`${input.source}, ${REQUEST_TIMEOUT_MS / 1000} saniye içinde yanıt vermedi. Yeniden deneyin veya başka bir kaynakta arayın.`);
			} finally {
				progress.stop();
			}
			const returned = typeof result.returned === "number" ? result.returned : Array.isArray(result.results) ? result.results.length : 0;
			const effectiveSources = Array.isArray(result.effectiveSources)
				? result.effectiveSources.filter((item): item is string => typeof item === "string")
				: [];
			const effective = typeof result.source === "string" ? result.source : input.source;
			const evidenceLayer = isEvidenceLayerSource(input.source);
			const channels = evidenceLayer ? [input.source] : input.source === "merge" ? ["merge", ...effectiveSources] : [effective];
			const blocked = result.status === "blocked";
			logReceipt({
				source: input.source,
				results: returned,
				status: blocked ? "error" : returned > 0 ? "ok" : "empty",
				channels,
				effectiveSources,
				...(blocked ? { error: String(result.note ?? result.blockedReason ?? "blocked") } : {}),
			});
			if (ctx?.cwd && input.source === "merge") {
				for (const fallback of Array.isArray(result.fallbacks) ? result.fallbacks : []) {
					if (!fallback || typeof fallback !== "object") continue;
					const { requested, effective: eff } = fallback as Record<string, unknown>;
					if (typeof requested === "string") logReceipt({ source: requested, results: 0, status: "error", channels: [requested], error: `fallback: ${typeof eff === "string" ? eff : "bilinmeyen"}` });
				}
				for (const failure of Array.isArray(result.sourceErrors) ? result.sourceErrors : []) {
					if (!failure || typeof failure !== "object") continue;
					const { source: failed, error } = failure as Record<string, unknown>;
					if (typeof failed === "string") logReceipt({ source: failed, results: 0, status: "error", channels: [failed], error: String(error ?? "") });
				}
			}
			return {
				content: [{ type: "text", text: formatScienceDatabaseToolText(result, ctx?.cwd, _toolCallId) }],
				details: result,
			};
		},
	});
}

export const testableScienceDatabases = {
	scienceDatabaseSearch,
};
