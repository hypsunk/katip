import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { createRequestPacer } from "./request-pacer.js";

// TR Dizin is TÜBİTAK ULAKBİM's index of Turkish journals. Its search page is an
// Elasticsearch front end that answers the same query as JSON, so a topic search
// needs no scraping and no API key. See development.trdizin.gov.tr.
export type TrDizinScienceDatabaseSource = "trdizin";

type TrDizinSearchParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance" | "citation";
	// A search shows a snippet; reading one record asks for the whole abstract.
	abstractChars?: number;
};

const TRDIZIN_SEARCH_URL = "https://search.trdizin.gov.tr/api/defaultSearch/publication/";
const TRDIZIN_DETAIL_BASE = "https://search.trdizin.gov.tr/tr/yayin/detay";
const TRDIZIN_PDF_BASE = "https://search.trdizin.gov.tr/yayin/pdf";
const TRDIZIN_DOI_URL = "https://search.trdizin.gov.tr/api/public/yayin/doi/";
const REQUEST_TIMEOUT_MS = 25_000;
const DEFAULT_LIMIT = 5;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 700;

// The endpoint is a shared public search service; keep bursts at two per second.
const trDizinPacer = createRequestPacer();
const TRDIZIN_MIN_GAP_MS = 500;

export class TrDizinRequestError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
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

function scalarString(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return stringValue(value);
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

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (!Number.isFinite(max)) return text;
	if (max <= 0) return "";
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

// The DOI endpoint answers HTTP 204 with an empty body when the DOI is not indexed;
// only that route may read the code as "no such record". A topic request with an
// empty body is a broken service answer, so it still fails at `response.json()`.
async function fetchTrDizinJson(url: URL, allowNoContent = false): Promise<unknown> {
	return trDizinPacer(TRDIZIN_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { accept: "application/json" },
				signal: combineAdapterSignal(controller.signal),
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new TrDizinRequestError(
					`TR Dizin isteği başarısız: ${response.status} ${response.statusText}. Sorguyu sadeleştirip yeniden deneyin.`,
					response.status,
				);
			}
			if (allowNoContent && response.status === 204) return undefined;
			return await response.json();
		} finally {
			clearTimeout(timeout);
		}
	});
}

// The model already knows the `year_from=` / `open_access_only=` convention from
// the OpenAlex and Semantic Scholar sources; TR Dizin takes them as facets.
function parseTrDizinQuery(raw: string): {
	query: string;
	yearFrom?: string;
	yearTo?: string;
	openAccessOnly?: boolean;
	documentType?: string;
} {
	let query = raw.trim();
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	let openAccessOnly: boolean | undefined;
	let documentType: string | undefined;
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		if (kind.toLowerCase() === "from") yearFrom = year;
		else yearTo = year;
		return " ";
	});
	query = query.replace(/\bopen_access_only=(true|false)\b/gi, (_match, value: string) => {
		openAccessOnly = value.toLowerCase() === "true";
		return " ";
	});
	query = query.replace(/\bdocument_type=([A-Za-z_]+)\b/gi, (_match, value: string) => {
		documentType = value.toUpperCase();
		return " ";
	});
	return {
		query: query.replace(/\s+/g, " ").trim(),
		...(yearFrom ? { yearFrom } : {}),
		...(yearTo ? { yearTo } : {}),
		...(openAccessOnly === undefined ? {} : { openAccessOnly }),
		...(documentType ? { documentType } : {}),
	};
}

const TRDIZIN_ORDERS: Record<string, string> = {
	relevance: "relevance-DESC",
	citation: "orderCitationCount-DESC",
	pub_date: "publicationYear-DESC",
};

// TR Dizin codes languages as ISO-639-2; a Turkish article and its English
// abstract are separate entries in `abstracts`.
function trDizinLanguageLabel(code: string | undefined): string | undefined {
	const labels: Record<string, string> = { TUR: "Türkçe", ENG: "İngilizce", GER: "Almanca", FRE: "Fransızca", ARA: "Arapça", RUS: "Rusça", ITA: "İtalyanca", SPA: "İspanyolca" };
	return code ? labels[code.toUpperCase()] ?? code : undefined;
}

function trDizinAbstracts(source: Record<string, unknown>): Array<Record<string, unknown>> {
	return arrayValue(source.abstracts).map(recordValue);
}

// `orderTitle` is TR Dizin's sorting key and drops the spaces ("ANOVEL", "TheEffect"),
// so the readable title comes from the abstract record; orderTitle is only a fallback.
function trDizinTitle(source: Record<string, unknown>): { title?: string; titleTr?: string } {
	const abstracts = trDizinAbstracts(source);
	const byLanguage = (language: string): string | undefined => {
		const target = language.toUpperCase();
		const hit = abstracts.find((entry) => stringValue(entry.language)?.toUpperCase() === target && stringValue(entry.title));
		return hit ? stringValue(hit.title) : undefined;
	};
	const recordLanguage = stringValue(source.language);
	const titleTr = byLanguage("TUR");
	const anyTitle = abstracts.map((entry) => stringValue(entry.title)).find(Boolean);
	const main = (recordLanguage ? byLanguage(recordLanguage) : undefined) ?? byLanguage("ENG") ?? titleTr ?? anyTitle ?? stringValue(source.orderTitle);
	return { ...(main ? { title: main } : {}), ...(titleTr && titleTr !== main ? { titleTr } : {}) };
}

function trDizinAbstract(source: Record<string, unknown>, maxChars = ABSTRACT_CHARS): string | undefined {
	const language = stringValue(source.language)?.toUpperCase();
	const abstracts = trDizinAbstracts(source);
	const match =
		(language ? abstracts.find((entry) => stringValue(entry.language)?.toUpperCase() === language && stringValue(entry.abstract)) : undefined) ??
		abstracts.find((entry) => stringValue(entry.abstract));
	const truncated = truncate(stringValue(recordValue(match).abstract), maxChars);
	return truncated || undefined;
}

function parseKeywordsField(keywords: unknown): string[] {
	if (Array.isArray(keywords)) return keywords.map((entry) => stringValue(entry) ?? stringValue(recordValue(entry).keyword) ?? "").filter(Boolean);
	const text = stringValue(keywords);
	return text ? text.split(/[;,]/).map((entry) => entry.trim()).filter(Boolean) : [];
}

function trDizinKeywords(source: Record<string, unknown>): string[] {
	const language = stringValue(source.language)?.toUpperCase();
	const abstracts = trDizinAbstracts(source);
	const preferred = language ? abstracts.find((entry) => stringValue(entry.language)?.toUpperCase() === language && parseKeywordsField(entry.keywords).length > 0) : undefined;
	const chosen = preferred ?? abstracts.find((entry) => parseKeywordsField(entry.keywords).length > 0);
	return chosen ? parseKeywordsField(chosen.keywords) : [];
}

function trDizinAuthors(source: Record<string, unknown>): string[] {
	return arrayValue(source.authors)
		.map((author) => stringValue(recordValue(author).inPublicationName))
		.filter((name): name is string => Boolean(name))
		.slice(0, 10);
}

function trDizinAuthorAffiliations(source: Record<string, unknown>): Array<{ author: string; institution: string }> {
	return arrayValue(source.authors)
		.slice(0, 10)
		.map((author) => {
			const record = recordValue(author);
			const name = stringValue(record.inPublicationName);
			if (!name) return undefined;
			const institution = arrayValue(recordValue(record.institution).fullTitle).map((entry) => stringValue(entry)).filter(Boolean)[0];
			return institution ? { author: name, institution } : undefined;
		})
		.filter((entry): entry is { author: string; institution: string } => Boolean(entry));
}

function trDizinSubjects(source: Record<string, unknown>): string[] {
	return arrayValue(source.subjects)
		.map((subject) => stringValue(recordValue(subject).fullName) ?? stringValue(recordValue(subject).name))
		.filter((name): name is string => Boolean(name))
		.slice(0, 6);
}

function trDizinJournal(source: Record<string, unknown>): Record<string, unknown> | undefined {
	const journal = recordValue(source.journal);
	const name = stringValue(journal.name);
	if (!name) return undefined;
	return {
		name,
		...(stringValue(journal.issn) ? { issn: stringValue(journal.issn) } : {}),
		...(stringValue(journal.eissn) ? { eissn: stringValue(journal.eissn) } : {}),
		...(scalarString(journal.id) ? { trDizinJournalId: scalarString(journal.id) } : {}),
	};
}

function trDizinIssue(source: Record<string, unknown>): Record<string, unknown> | undefined {
	const issue = recordValue(source.issue);
	const volume = scalarString(issue.volume);
	const number = scalarString(issue.number);
	if (!volume && !number) return undefined;
	return {
		...(volume ? { volume } : {}),
		...(number ? { number } : {}),
		...(scalarString(issue.year) ? { year: scalarString(issue.year) } : {}),
		...(stringValue(issue.publishDate) ? { publishDate: stringValue(issue.publishDate) } : {}),
	};
}

function normalizeTrDizinRecord(item: unknown, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const hit = recordValue(item);
	const source = recordValue(hit._source);
	// `id` arrives as a number in the DOI endpoint and as `_id` (string) in search hits.
	const id = stringValue(source.id) ?? (numberValue(source.id) === undefined ? undefined : String(numberValue(source.id))) ?? stringValue(hit._id);
	if (!id) return {};
	const rawDoi = stringValue(source.doi);
	const doi = rawDoi ? (trDizinDoi(rawDoi) ?? rawDoi) : undefined;
	const pdfId = stringValue(source.pdf);
	const accessType = stringValue(source.accessType);
	const pageStart = scalarString(source.startPage);
	const pageEnd = scalarString(source.endPage);
	const authorAffiliations = trDizinAuthorAffiliations(source);
	return {
		trDizinId: id,
		...trDizinTitle(source),
		year: numberValue(source.publicationYear),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(trDizinJournal(source) ? { journal: trDizinJournal(source) } : {}),
		...(trDizinIssue(source) ? { issue: trDizinIssue(source) } : {}),
		...(pageStart ? { pages: pageEnd ? `${pageStart}-${pageEnd}` : pageStart } : {}),
		authors: trDizinAuthors(source),
		...(authorAffiliations.length > 0 ? { authorAffiliations } : {}),
		...(trDizinLanguageLabel(stringValue(source.language)) ? { language: trDizinLanguageLabel(stringValue(source.language)) } : {}),
		...(stringValue(source.docType) ? { documentType: stringValue(source.docType) } : {}),
		...(stringValue(source.publicationType) ? { publicationType: stringValue(source.publicationType) } : {}),
		...(accessType ? { accessType, isOpenAccess: accessType === "OPEN" } : {}),
		// TR Dizin flags a retracted record itself; Crossref may not know it yet.
		...(source.retreat === true ? { isRetracted: true } : {}),
		...(trDizinSubjects(source).length ? { subjects: trDizinSubjects(source) } : {}),
		...(trDizinKeywords(source).length ? { keywords: trDizinKeywords(source) } : {}),
		...(trDizinAbstract(source, abstractChars) ? { abstract: trDizinAbstract(source, abstractChars) } : {}),
		...(numberValue(source.orderCitationCount) !== undefined ? { citationCount: numberValue(source.orderCitationCount) } : {}),
		url: `${TRDIZIN_DETAIL_BASE}/${id}`,
		...(pdfId ? { pdfViewerUrl: `${TRDIZIN_PDF_BASE}/${pdfId}` } : {}),
	};
}

export function isTrDizinScienceDatabaseSource(source: string): source is TrDizinScienceDatabaseSource {
	return source === "trdizin";
}

// `trdizin_doi:10.17780/ksujes.1661941` and a bare DOI both take the exact-record
// route; everything else is a topic search.
export function trDizinDoi(input: string): string | undefined {
	const clean = input
		.trim()
		.replace(/^trdizin_doi:\s*/i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/[.,;]+$/, "");
	return /^10\.\d{4,9}\/\S+$/.test(clean) ? clean : undefined;
}

export async function searchTrDizin(params: TrDizinSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const raw = params.query.trim();
	if (!raw) throw new Error("TR Dizin araması için boş olmayan bir sorgu veya DOI gerekir.");
	const limit = safeLimit(params.limit);
	const doi = trDizinDoi(raw);
	if (doi) {
		const url = new URL(TRDIZIN_DOI_URL);
		url.searchParams.set("doi", doi);
		const payload = await fetchTrDizinJson(url, true);
		const record = normalizeTrDizinRecord({ _source: recordValue(payload) }, params.abstractChars ?? 4_000);
		const results = record.trDizinId ? [record] : [];
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "trdizin",
			mode: "doi",
			query: doi,
			doi,
			totalCount: results.length,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [doi], note: "Bu DOI TR Dizin'de kayıtlı değil; dergi TR Dizin kapsamı dışında olabilir." }),
			provenance: {
				docs: "https://development.trdizin.gov.tr/",
				endpoints: [url.toString()],
				note: "TR Dizin, ULAKBİM'in Türkçe dergi dizinidir; kayıt künyeleri dergi tarafından bildirilir.",
			},
		};
	}

	const parsed = parseTrDizinQuery(raw);
	if (!parsed.query) throw new Error("TR Dizin için aranacak bir konu, başlık veya yazar adı girin.");
	const fromYear = parsed.yearFrom ? Number(parsed.yearFrom) : undefined;
	const toYear = parsed.yearTo ? Number(parsed.yearTo) : undefined;
	const url = new URL(TRDIZIN_SEARCH_URL);
	url.searchParams.set("q", parsed.query);
	url.searchParams.set("order", TRDIZIN_ORDERS[params.sort ?? "relevance"] ?? TRDIZIN_ORDERS.relevance!);
	url.searchParams.set("page", "1");
	url.searchParams.set("limit", String(limit));
	if (fromYear !== undefined && toYear !== undefined && fromYear > toYear) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "trdizin",
			mode: "search",
			query: parsed.query,
			sort: params.sort ?? "relevance",
			...(parsed.openAccessOnly ? { openAccessOnly: true } : {}),
			totalCount: 0,
			returned: 0,
			results: [],
			not_found: [parsed.query],
			note: "TR Dizin araması için belirtilen yıl aralığı geçersiz (year_from > year_to).",
			provenance: {
				docs: "https://development.trdizin.gov.tr/",
				endpoints: [url.toString()],
				note: "TR Dizin yalnızca Türkiye'de yayımlanan dergileri dizinler; yabancı dizinlerde taranmayan Türkçe literatür için birincil kaynaktır.",
			},
		};
	}
	// TR Dizin's `facet-publication_year` is a discrete multi-value filter, not a
	// range: passing only [yearFrom, yearTo] matches ONLY those two exact years.
	// Expand ranges up to 80 years into individual year facets.
	const currentMaxYear = new Date().getUTCFullYear() + 1;
	const facetStart = fromYear ?? (toYear !== undefined ? Math.max(1950, toYear - 50) : undefined);
	const facetEnd = toYear ?? (fromYear !== undefined ? currentMaxYear : undefined);
	const canExpandFacets = facetStart !== undefined && facetEnd !== undefined && facetEnd >= facetStart && (facetEnd - facetStart) <= 80;
	const needsClientYearFilter = !canExpandFacets && (fromYear !== undefined || toYear !== undefined);
	if (needsClientYearFilter) {
		url.searchParams.set("limit", String(Math.min(MAX_LIMIT, Math.max(limit * 3, 25))));
	}
	if (canExpandFacets) {
		for (let year = facetStart; year <= facetEnd; year += 1) {
			url.searchParams.append("facet-publication_year", String(year));
		}
	}
	if (parsed.openAccessOnly) url.searchParams.append("facet-accessType", "OPEN");
	if (parsed.documentType) url.searchParams.append("facet-documentType", parsed.documentType);

	const payload = recordValue(await fetchTrDizinJson(url));
	const hits = recordValue(payload.hits);
	// Not `map(normalizeTrDizinRecord)`: map passes the index as the second argument,
	// which would become the abstract length cap (0 for the first hit).
	let results = arrayValue(hits.hits)
		.map((item) => normalizeTrDizinRecord(item, params.abstractChars))
		.filter((record) => Object.keys(record).length > 0);
	if (needsClientYearFilter) {
		results = results.filter((record) => {
			const year = typeof record.year === "number" ? record.year : undefined;
			if (year === undefined) return false;
			if (fromYear !== undefined && year < fromYear) return false;
			if (toYear !== undefined && year > toYear) return false;
			return true;
		});
	}
	const filteredCount = results.length;
	results = results.slice(0, limit);
	const total = needsClientYearFilter ? filteredCount : (numberValue(recordValue(hits.total).value) ?? results.length);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "trdizin",
		mode: "search",
		query: parsed.query,
		sort: params.sort ?? "relevance",
		...(parsed.openAccessOnly ? { openAccessOnly: true } : {}),
		totalCount: total,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [parsed.query], note: "TR Dizin bu sorgu için kayıt döndürmedi; Türkçe karşılığıyla veya daha kısa bir sorguyla deneyin." }),
		provenance: {
			docs: "https://development.trdizin.gov.tr/",
			endpoints: [url.toString()],
			note: "TR Dizin yalnızca Türkiye'de yayımlanan dergileri dizinler; yabancı dizinlerde taranmayan Türkçe literatür için birincil kaynaktır.",
		},
	};
	});
}
