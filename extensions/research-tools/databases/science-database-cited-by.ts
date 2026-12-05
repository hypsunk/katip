import {
	normalizeArxivId,
	normalizeDoi,
	normalizePmcid,
	normalizePmid,
	normalizeTitle,
} from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import {
	EUROPE_PMC_DOCS,
	EUROPE_PMC_REST_BASE,
	fetchEuropePmcJson,
} from "./science-database-europepmc-http.js";

const OPENCITATIONS_DOCS_URL = "https://api.opencitations.net/index/v2";
const TR_COLLATOR = new Intl.Collator("tr");
const OPTIONAL_CITED_BY_KEYS = [
	"doi", "doiUrl", "arxivId", "pmid", "pmcid", "title", "year", "publicationDate",
	"venue", "citationCount", "isInfluential", "intents", "contexts", "url", "openAccessPdf",
] as const;

// Birleşik ileri atıf ("bu makaleye kim atıf yaptı?") adaptörü.
// Yalnızca dört açık atıf kaynağını (OpenCitations, Semantic Scholar, OpenAlex,
// Europe PMC) paralel sorgular ve sonuçları DOI > arXiv > PMID > başlık sırasıyla
// tekilleştirir. Crossref cited-by kullanıcı kararı gereği kasıtlı olarak dışlanmıştır.
export const CITED_BY_SOURCE_IDS = [
	"opencitations",
	"semanticscholar",
	"openalex",
	"europepmc",
] as const;

export type CitedBySourceId = (typeof CITED_BY_SOURCE_IDS)[number];
export type CitedByScienceDatabaseSource = "cited_by";
export type CitedBySort = "pub_date" | "relevance";

export type CitedBySourceAdapterOptions = {
	limit: number;
	signal?: AbortSignal;
	sort: CitedBySort;
};

export type CitedBySourceAdapter = (
	doi: string,
	options: CitedBySourceAdapterOptions,
) => Promise<Record<string, unknown>>;

export type CitedBySourceAdapters = Partial<Record<CitedBySourceId, CitedBySourceAdapter>>;

export type CitedBySearchParams = {
	adapters?: CitedBySourceAdapters;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: CitedBySort;
	sources?: string | readonly string[];
};

export type CitedByRecord = {
	arxivId?: string;
	authors: string[];
	citationCount?: number;
	citedBySources: CitedBySourceId[];
	contexts?: string[];
	doi?: string;
	doiUrl?: string;
	intents?: string[];
	isInfluential?: boolean;
	openAccessPdf?: string;
	pmcid?: string;
	pmid?: string;
	publicationDate?: string;
	title?: string;
	url?: string;
	venue?: string;
	year?: number;
};

type NormalizedCitingRow = Omit<CitedByRecord, "citedBySources"> & {
	fallbackKey?: string;
	source: CitedBySourceId;
};

type SourceFetchOutput = {
	endpoints: string[];
	rows: NormalizedCitingRow[];
};

const SOURCE_DOCS: Record<CitedBySourceId, string> = {
	opencitations: OPENCITATIONS_DOCS_URL,
	semanticscholar: "https://api.semanticscholar.org/api-docs/graph",
	openalex: "https://developers.openalex.org/api-reference/works",
	europepmc: EUROPE_PMC_DOCS,
};

const SOURCE_SET = new Set<string>(CITED_BY_SOURCE_IDS);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const SENSITIVE_QUERY_KEYS = new Set(["api_key", "apikey", "key", "token", "mailto", "authorization"]);

export function isCitedByScienceDatabaseSource(source: string): source is CitedByScienceDatabaseSource {
	return source === "cited_by";
}

const recordValue = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const arrayValue = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const stringValue = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const numberValue = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined;
const safeLimit = (v: number | undefined): number => (v === undefined || !Number.isFinite(v) ? DEFAULT_LIMIT : Math.max(1, Math.min(Math.floor(v), MAX_LIMIT)));
const safeOffset = (v: number | undefined): number => (v === undefined || !Number.isFinite(v) ? 0 : Math.max(0, Math.floor(v)));
const doiUrlOf = (doi: string | undefined): string | undefined => (doi ? `https://doi.org/${doi}` : undefined);

function stringList(value: unknown): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of arrayValue(value)) {
		const text = stringValue(item);
		if (text && !seen.has(text)) {
			seen.add(text);
			out.push(text);
		}
	}
	return out;
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function scrubEndpoint(raw: string): string {
	try {
		const url = new URL(raw);
		for (const key of [...url.searchParams.keys()]) {
			if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) url.searchParams.set(key, "[redacted]");
		}
		return url.toString();
	} catch {
		return raw;
	}
}

function sanitizeErrorText(error: unknown): string {
	let text = error instanceof Error ? error.message : String(error);
	const secrets = [
		readDatabaseEnv("OPENALEX_API_KEY"),
		readDatabaseEnv("SEMANTIC_SCHOLAR_API_KEY"),
		readDatabaseEnv("OPENCITATIONS_TOKEN"),
	].filter((item): item is string => Boolean(item && item.length >= 6));
	for (const secret of secrets) {
		for (const form of [secret, encodeURIComponent(secret), encodeURIComponent(encodeURIComponent(secret))]) {
			text = text.split(form).join("[redacted]");
		}
	}
	return text.replace(/\s+/g, " ").trim() || "Bilinmeyen hata";
}

function extractEndpoints(payload: Record<string, unknown>): string[] {
	return arrayValue(recordValue(payload.provenance).endpoints)
		.map(stringValue)
		.filter((item): item is string => Boolean(item))
		.map(scrubEndpoint);
}

function parseSourceList(raw: string | readonly string[] | undefined): CitedBySourceId[] {
	if (raw === undefined) return [...CITED_BY_SOURCE_IDS];
	const tokens = Array.isArray(raw) ? raw.flatMap((e) => String(e).split(",")) : String(raw).split(",");
	const parsed: CitedBySourceId[] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		const clean = token.trim().toLowerCase();
		if (!clean) continue;
		if (clean === "crossref") {
			throw new Error(
				`Desteklenmeyen ileri atıf kaynağı: "crossref". Crossref cited-by kapsam dışıdır; desteklenen açık kaynaklar: ${CITED_BY_SOURCE_IDS.join(", ")}.`,
			);
		}
		if (!SOURCE_SET.has(clean)) {
			throw new Error(`Geçersiz ileri atıf kaynağı: "${clean}". Desteklenen açık kaynaklar: ${CITED_BY_SOURCE_IDS.join(", ")}.`);
		}
		if (!seen.has(clean)) {
			seen.add(clean);
			parsed.push(clean as CitedBySourceId);
		}
	}
	if (!parsed.length) {
		throw new Error(`En az bir geçerli ileri atıf kaynağı seçilmelidir: ${CITED_BY_SOURCE_IDS.join(", ")}.`);
	}
	return parsed;
}

function parseCitedByQuery(
	rawQuery: string,
	paramSources?: string | readonly string[],
): { doi: string; query: string; requestedSources: CitedBySourceId[] } {
	const trimmed = typeof rawQuery === "string" ? rawQuery.trim() : "";
	if (!trimmed) {
		throw new Error(
			"İleri atıf (cited_by) araması için geçerli bir DOI gerekir. Örnek: 10.1038/nature12373 veya sources=openalex,opencitations 10.1038/nature12373",
		);
	}
	let inlineSources: string | undefined;
	const remaining: string[] = [];
	for (const token of trimmed.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
		const match = token.match(/^sources=(.*)$/i);
		if (match) inlineSources = (match[1] ?? "").replace(/^"|"$/g, "").trim();
		else remaining.push(token);
	}
	const requestedSources = parseSourceList(inlineSources !== undefined ? inlineSources : paramSources);
	const body = remaining.join(" ").replace(/^"|"$/g, "").trim();
	const doi = normalizeDoi(body);
	if (!doi) {
		throw new Error(
			`İleri atıf (cited_by) araması yalnızca geçerli DOI kimliklerini kabul eder; serbest metin desteklenmez (alınan: "${body || trimmed}"). Örnek: 10.1038/nature12373, doi:10.1038/nature12373 veya https://doi.org/10.1038/nature12373`,
		);
	}
	return { doi, query: trimmed, requestedSources };
}

function yearFromDate(value: string | undefined): number | undefined {
	const match = value?.match(/^(\d{4})\b/);
	if (!match?.[1]) return undefined;
	const year = Number.parseInt(match[1], 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

function parseEuropePmcAuthors(record: Record<string, unknown>): string[] {
	const authorString = stringValue(record.authorString);
	if (authorString) {
		return authorString.replace(/\.+\s*$/, "").split(",").map((e) => e.trim()).filter(Boolean);
	}
	return arrayValue(recordValue(record.authorList).author)
		.map((entry) => {
			const obj = recordValue(entry);
			return stringValue(obj.fullName)
				?? ([stringValue(obj.firstName), stringValue(obj.lastName)].filter(Boolean).join(" ") || stringValue(obj.collectiveName));
		})
		.filter((name): name is string => Boolean(name));
}

function extractOpenAlexAuthors(value: unknown): string[] {
	return arrayValue(value)
		.map((entry) => (typeof entry === "string" ? stringValue(entry) : stringValue(recordValue(entry).name)))
		.filter((name): name is string => Boolean(name));
}

function looksLikePdfUrl(url: string | undefined): boolean {
	return Boolean(url && /(?:\.pdf(?:$|[?#])|\/pdf(?:\/|$|[?#]))/i.test(url));
}

function normalizeOpenCitationsRows(payload: Record<string, unknown>): NormalizedCitingRow[] {
	const rows: NormalizedCitingRow[] = [];
	for (const item of arrayValue(payload.results)) {
		const row = recordValue(item);
		const doi = normalizeDoi(row.doi ?? row.citingDoi);
		const oci = stringValue(row.oci ?? row.id);
		if (!doi && !oci) continue;
		const publicationDate = stringValue(row.publicationDate ?? row.creation);
		const doiUrl = doiUrlOf(doi);
		rows.push({
			source: "opencitations",
			authors: [],
			doi,
			doiUrl,
			year: numberValue(row.year) ?? yearFromDate(publicationDate),
			publicationDate,
			url: stringValue(row.url) ?? doiUrl,
			fallbackKey: oci ? `oci:${oci}` : undefined,
		});
	}
	return rows;
}

function normalizeSemanticScholarRows(payload: Record<string, unknown>): NormalizedCitingRow[] {
	const rows: NormalizedCitingRow[] = [];
	for (const item of arrayValue(payload.results)) {
		const row = recordValue(item);
		const doi = normalizeDoi(row.citingDoi ?? row.doi);
		const arxivId = normalizeArxivId(row.citingArxivId ?? row.arxivId);
		const pmid = normalizePmid(row.pmid);
		const title = stringValue(row.title);
		const paperId = stringValue(row.citingPaperId ?? row.paperId);
		if (!doi && !arxivId && !pmid && !title && !paperId) continue;
		const doiUrl = doiUrlOf(doi);
		const fallbackUrl = arxivId
			? `https://arxiv.org/abs/${arxivId}`
			: paperId ? `https://www.semanticscholar.org/paper/${paperId}` : undefined;
		rows.push({
			source: "semanticscholar",
			authors: stringList(row.authors),
			doi,
			doiUrl,
			arxivId,
			pmid,
			title,
			year: numberValue(row.year),
			venue: stringValue(row.venue),
			citationCount: numberValue(row.citationCount),
			isInfluential: row.isInfluential === true,
			intents: stringList(row.intents),
			contexts: stringList(row.contexts),
			openAccessPdf: stringValue(row.openAccessPdf),
			url: stringValue(row.url) ?? doiUrl ?? fallbackUrl,
			fallbackKey: paperId ? `s2:${paperId}` : undefined,
		});
	}
	return rows;
}

function normalizeOpenAlexRows(payload: Record<string, unknown>): NormalizedCitingRow[] {
	const rows: NormalizedCitingRow[] = [];
	for (const item of arrayValue(payload.results)) {
		const row = recordValue(item);
		const doi = normalizeDoi(row.doi);
		const pmid = normalizePmid(row.pmid);
		const pmcid = normalizePmcid(row.pmcid);
		const title = stringValue(row.title);
		const openalexId = stringValue(row.openalex_id ?? row.openalexId);
		if (!doi && !pmid && !title && !openalexId) continue;
		const doiUrl = doiUrlOf(doi);
		const sourceObj = recordValue(row.source);
		const publicationDate = stringValue(row.publication_date ?? row.publicationDate);
		const oaObj = recordValue(row.open_access ?? row.openAccess);
		const oaUrl = stringValue(oaObj.oa_url ?? oaObj.url);
		rows.push({
			source: "openalex",
			authors: extractOpenAlexAuthors(row.authors),
			doi,
			doiUrl,
			pmid,
			pmcid,
			title,
			year: numberValue(row.publication_year ?? row.publicationYear ?? row.year) ?? yearFromDate(publicationDate),
			publicationDate,
			venue: stringValue(sourceObj.display_name ?? sourceObj.displayName ?? row.venue),
			citationCount: numberValue(row.cited_by_count ?? row.citedByCount ?? row.citationCount),
			openAccessPdf: stringValue(row.best_oa_pdf_url ?? row.bestOaPdfUrl ?? row.openAccessPdf) ?? (looksLikePdfUrl(oaUrl) ? oaUrl : undefined),
			url: stringValue(row.url) ?? doiUrl,
			fallbackKey: openalexId ? `openalex:${openalexId}` : undefined,
		});
	}
	return rows;
}

function normalizeEuropePmcRows(payload: Record<string, unknown>): NormalizedCitingRow[] {
	const list = arrayValue(recordValue(payload.citationList).citation);
	const rawRows = list.length ? list : arrayValue(payload.results);
	const rows: NormalizedCitingRow[] = [];
	for (const item of rawRows) {
		const row = recordValue(item);
		const cSource = stringValue(row.source);
		const cId = stringValue(row.id);
		const doi = normalizeDoi(row.doi);
		const pmid = normalizePmid(row.pmid) ?? (cSource?.toUpperCase() === "MED" ? normalizePmid(cId) : undefined);
		const pmcid = normalizePmcid(row.pmcid) ?? (cSource?.toUpperCase() === "PMC" ? normalizePmcid(cId) : undefined);
		const title = stringValue(row.title);
		if (!doi && !pmid && !title && !(cSource && cId)) continue;
		const doiUrl = doiUrlOf(doi);
		const publicationDate = stringValue(row.firstPublicationDate ?? row.pubDate ?? row.publicationDate);
		rows.push({
			source: "europepmc",
			authors: Array.isArray(row.authors) ? stringList(row.authors) : parseEuropePmcAuthors(row),
			doi,
			doiUrl,
			pmid,
			pmcid,
			title,
			year: numberValue(row.pubYear ?? row.year) ?? yearFromDate(publicationDate),
			publicationDate,
			venue: stringValue(row.journalTitle ?? row.journalAbbreviation ?? row.venue),
			citationCount: numberValue(row.citedByCount ?? row.citationCount),
			openAccessPdf: stringValue(row.openAccessPdf),
			url: stringValue(row.url)
				?? (cSource && cId ? `https://europepmc.org/article/${encodeURIComponent(cSource)}/${encodeURIComponent(cId)}` : doiUrl),
			fallbackKey: cSource && cId ? `epmc:${cSource}:${cId}` : undefined,
		});
	}
	return rows;
}

async function fetchEuropePmcCitedBy(
	doi: string,
	options: CitedBySourceAdapterOptions,
): Promise<Record<string, unknown>> {
	const searchUrl = new URL(`${EUROPE_PMC_REST_BASE}/search`);
	searchUrl.search = new URLSearchParams({ query: `DOI:"${doi}"`, format: "json", resultType: "lite" }).toString();
	const searchPayload = await fetchEuropePmcJson(searchUrl, options.signal);
	const validHits = arrayValue(recordValue(searchPayload.resultList).result)
		.map(recordValue)
		.filter((hit) => Boolean(stringValue(hit.source) && stringValue(hit.id)));
	const exactDoiHits = validHits.filter((hit) => normalizeDoi(hit.doi) === doi);
	const candidates = exactDoiHits;
	const chosen = candidates.find((hit) => stringValue(hit.source)?.toUpperCase() === "MED")
		?? candidates.find((hit) => stringValue(hit.source)?.toUpperCase() === "PMC")
		?? candidates[0];
	if (!chosen) {
		return {
			citationList: { citation: [] },
			provenance: { docs: EUROPE_PMC_DOCS, endpoints: [searchUrl.toString()] },
		};
	}
	const citationsUrl = new URL(
		`${EUROPE_PMC_REST_BASE}/${encodeURIComponent(stringValue(chosen.source)!)}/${encodeURIComponent(stringValue(chosen.id)!)}/citations`,
	);
	citationsUrl.search = new URLSearchParams({ format: "json", page: "1", pageSize: String(options.limit) }).toString();
	const citationsPayload = await fetchEuropePmcJson(citationsUrl, options.signal);
	return {
		...citationsPayload,
		provenance: { docs: EUROPE_PMC_DOCS, endpoints: [searchUrl.toString(), citationsUrl.toString()] },
	};
}

async function runSourceAdapter(
	source: CitedBySourceId,
	doi: string,
	options: CitedBySourceAdapterOptions,
	adapters?: CitedBySourceAdapters,
): Promise<SourceFetchOutput> {
	const custom = adapters?.[source];
	let payload: Record<string, unknown>;
	if (custom) {
		payload = recordValue(await custom(doi, options));
	} else if (source === "opencitations") {
		const { searchOpenCitations } = await import("./science-database-opencitations.js");
		payload = recordValue(await searchOpenCitations({ query: `citations:${doi}`, limit: options.limit, signal: options.signal, sort: options.sort }));
	} else if (source === "semanticscholar") {
		try {
			const { citationContexts } = await import("./science-database-citation-contexts.js");
			payload = recordValue(await citationContexts({ query: `DOI:${doi}`, limit: options.limit, signal: options.signal }));
		} catch (error) {
			if (error instanceof Error && /\(HTTP 404\)/.test(error.message)) return { endpoints: [], rows: [] };
			throw error;
		}
	} else if (source === "openalex") {
		const exactQuery = options.sort === "pub_date"
			? `openalex_citations:https://doi.org/${doi} sort=pub_date`
			: `openalex_citations:https://doi.org/${doi}`;
		try {
			const { searchExactOpenAlex } = await import("./science-database-openalex-exact.js");
			const res = await searchExactOpenAlex(exactQuery, options.limit, options.sort, options.signal);
			if (!res) throw new Error("OpenAlex ileri atıf sorgusu çözümlenemedi.");
			payload = recordValue(res);
		} catch (error) {
			if (error instanceof Error && /^OpenAlex üzerinde .* için çalışma bulunamadı\.$/.test(error.message)) {
				return { endpoints: [], rows: [] };
			}
			throw error;
		}
	} else {
		payload = await fetchEuropePmcCitedBy(doi, options);
	}

	const rows = source === "opencitations"
		? normalizeOpenCitationsRows(payload)
		: source === "semanticscholar"
			? normalizeSemanticScholarRows(payload)
			: source === "openalex"
				? normalizeOpenAlexRows(payload)
				: normalizeEuropePmcRows(payload);
	return { endpoints: extractEndpoints(payload), rows };
}

function identityKeysFor(row: Pick<NormalizedCitingRow, "arxivId" | "doi" | "fallbackKey" | "pmid" | "title">): string[] {
	const keys: string[] = [];
	if (row.doi) keys.push(`doi:${row.doi}`);
	if (row.arxivId) keys.push(`arxiv:${row.arxivId}`);
	if (row.pmid) keys.push(`pmid:${row.pmid}`);
	const normTitle = normalizeTitle(row.title);
	if (normTitle) keys.push(`title:${normTitle}`);
	if (!keys.length && row.fallbackKey) keys.push(row.fallbackKey);
	return keys;
}

function identifiersCompatible(
	a: Pick<CitedByRecord, "arxivId" | "doi" | "pmid">,
	b: Pick<CitedByRecord, "arxivId" | "doi" | "pmid">,
): boolean {
	if (a.doi && b.doi && a.doi !== b.doi) return false;
	if (a.arxivId && b.arxivId && a.arxivId !== b.arxivId) return false;
	if (a.pmid && b.pmid && a.pmid !== b.pmid) return false;
	return true;
}

function authorsRichness(authors: string[]): number {
	return authors.reduce((sum, name) => sum + name.length, 0);
}

function mergeUniqueStrings(target: string[] | undefined, incoming: string[] | undefined): string[] | undefined {
	if (target === undefined && incoming === undefined) return undefined;
	return [...new Set([...(target ?? []), ...(incoming ?? [])])];
}

function mergeIntoCluster(target: CitedByRecord, incoming: CitedByRecord): void {
	for (const src of incoming.citedBySources) {
		if (!target.citedBySources.includes(src)) target.citedBySources.push(src);
	}
	if (target.doi === undefined && incoming.doi !== undefined) target.doi = incoming.doi;
	const nextDoiUrl = target.doiUrl ?? incoming.doiUrl ?? doiUrlOf(target.doi);
	if (nextDoiUrl !== undefined) target.doiUrl = nextDoiUrl;
	if (target.arxivId === undefined && incoming.arxivId !== undefined) target.arxivId = incoming.arxivId;
	if (target.pmid === undefined && incoming.pmid !== undefined) target.pmid = incoming.pmid;
	if (target.pmcid === undefined && incoming.pmcid !== undefined) target.pmcid = incoming.pmcid;
	if (target.title === undefined && incoming.title !== undefined) target.title = incoming.title;

	if (incoming.authors.length > 0 && (
		target.authors.length === 0
		|| incoming.authors.length > target.authors.length
		|| (incoming.authors.length === target.authors.length && authorsRichness(incoming.authors) > authorsRichness(target.authors))
	)) {
		target.authors = [...incoming.authors];
	}

	if (target.year === undefined && incoming.year !== undefined) target.year = incoming.year;
	if (incoming.publicationDate && (!target.publicationDate || incoming.publicationDate.length > target.publicationDate.length)) {
		target.publicationDate = incoming.publicationDate;
	}
	if (target.venue === undefined && incoming.venue !== undefined) target.venue = incoming.venue;
	if (incoming.citationCount !== undefined) {
		target.citationCount = target.citationCount === undefined
			? incoming.citationCount
			: Math.max(target.citationCount, incoming.citationCount);
	}
	if (incoming.isInfluential === true) target.isInfluential = true;
	else if (target.isInfluential === undefined && incoming.isInfluential === false) target.isInfluential = false;

	const nextIntents = mergeUniqueStrings(target.intents, incoming.intents);
	if (nextIntents !== undefined) target.intents = nextIntents;
	const nextContexts = mergeUniqueStrings(target.contexts, incoming.contexts);
	if (nextContexts !== undefined) target.contexts = nextContexts;
	if (target.openAccessPdf === undefined && incoming.openAccessPdf !== undefined) target.openAccessPdf = incoming.openAccessPdf;
	const nextUrl = target.url ?? incoming.url ?? target.doiUrl;
	if (nextUrl !== undefined) target.url = nextUrl;
}

function cleanCitedByRecord(record: CitedByRecord): CitedByRecord {
	const out: CitedByRecord = { citedBySources: [...record.citedBySources], authors: [...record.authors] };
	for (let i = 0; i < OPTIONAL_CITED_BY_KEYS.length; i += 1) {
		const key = OPTIONAL_CITED_BY_KEYS[i]!;
		const value = record[key];
		if (value !== undefined) (out as Record<string, unknown>)[key] = Array.isArray(value) ? [...value] : value;
	}
	return out;
}

function rowToCluster(row: NormalizedCitingRow): CitedByRecord {
	const { source, fallbackKey: _fallbackKey, ...rest } = row;
	return cleanCitedByRecord({ ...rest, citedBySources: [source] });
}

function mergeCitingRows(rows: NormalizedCitingRow[]): { duplicates: number; records: CitedByRecord[] } {
	const clusters: Array<CitedByRecord | undefined> = [];
	const clusterKeys: Array<string[] | undefined> = [];
	const keyToCluster = new Map<string, number>();
	const ambiguousTitleKeys = new Set<string>();
	const bindKey = (key: string, idx: number): void => {
		if (key.startsWith("title:") && ambiguousTitleKeys.has(key)) return;
		if (keyToCluster.get(key) === idx) return;
		keyToCluster.set(key, idx);
		clusterKeys[idx]!.push(key);
	};

	for (const row of rows) {
		const keys = identityKeysFor(row);
		if (!keys.length) continue;

		const matchingIndices: number[] = [];
		for (const key of keys) {
			if (key.startsWith("title:") && ambiguousTitleKeys.has(key)) continue;
			const idx = keyToCluster.get(key);
			if (idx === undefined || matchingIndices.includes(idx)) continue;
			const candidate = clusters[idx];
			if (candidate && identifiersCompatible(candidate, row)) matchingIndices.push(idx);
			else if (candidate && key.startsWith("title:")) {
				ambiguousTitleKeys.add(key);
				keyToCluster.delete(key);
			}
		}

		const incoming = rowToCluster(row);
		if (!matchingIndices.length) {
			const newIdx = clusters.length;
			clusters.push(incoming);
			clusterKeys.push([]);
			for (const key of keys) bindKey(key, newIdx);
			continue;
		}

		const primaryIdx = matchingIndices[0]!;
		const primary = clusters[primaryIdx]!;
		mergeIntoCluster(primary, incoming);

		for (let mi = 1; mi < matchingIndices.length; mi += 1) {
			const secondaryIdx = matchingIndices[mi]!;
			const secondary = clusters[secondaryIdx];
			if (!secondary) continue;
			if (!identifiersCompatible(primary, secondary)) {
				for (const key of keys) {
					if (key.startsWith("title:") && keyToCluster.get(key) === secondaryIdx) {
						ambiguousTitleKeys.add(key);
						keyToCluster.delete(key);
					}
				}
				continue;
			}
			mergeIntoCluster(primary, secondary);
			clusters[secondaryIdx] = undefined;
			const secKeys = clusterKeys[secondaryIdx];
			clusterKeys[secondaryIdx] = undefined;
			if (secKeys) {
				for (const key of secKeys) {
					if (keyToCluster.get(key) === secondaryIdx) bindKey(key, primaryIdx);
				}
			}
		}

		for (const key of keys) bindKey(key, primaryIdx);
	}

	const records: CitedByRecord[] = [];
	for (let i = 0; i < clusters.length; i += 1) {
		const cluster = clusters[i];
		if (cluster !== undefined) records.push(cluster);
	}

	return { duplicates: Math.max(0, rows.length - records.length), records };
}

function dateSortKey(row: CitedByRecord): string {
	return row.publicationDate ?? (row.year !== undefined ? String(row.year) : "");
}

function compareDateDesc(a: string, b: string): number {
	return a === b ? 0 : b < a ? -1 : 1;
}

function sortCitedByRecords(records: CitedByRecord[], sort: CitedBySort): CitedByRecord[] {
	return [...records].sort((a, b) => {
		if (sort === "pub_date") {
			const byDate = compareDateDesc(dateSortKey(a), dateSortKey(b));
			if (byDate !== 0) return byDate;
			const byYear = (b.year ?? -1) - (a.year ?? -1);
			if (byYear !== 0) return byYear;
			const bySources = b.citedBySources.length - a.citedBySources.length;
			if (bySources !== 0) return bySources;
			const byInfluential = (b.isInfluential ? 1 : 0) - (a.isInfluential ? 1 : 0);
			if (byInfluential !== 0) return byInfluential;
			const byCitations = (b.citationCount ?? -1) - (a.citationCount ?? -1);
			if (byCitations !== 0) return byCitations;
			return TR_COLLATOR.compare(a.doi ?? a.title ?? "", b.doi ?? b.title ?? "");
		}
		const bySources = b.citedBySources.length - a.citedBySources.length;
		if (bySources !== 0) return bySources;
		const byInfluential = (b.isInfluential ? 1 : 0) - (a.isInfluential ? 1 : 0);
		if (byInfluential !== 0) return byInfluential;
		const byCitations = (b.citationCount ?? -1) - (a.citationCount ?? -1);
		if (byCitations !== 0) return byCitations;
		const byYear = (b.year ?? -1) - (a.year ?? -1);
		if (byYear !== 0) return byYear;
		const byDate = compareDateDesc(dateSortKey(a), dateSortKey(b));
		if (byDate !== 0) return byDate;
		return TR_COLLATOR.compare(a.doi ?? a.title ?? "", b.doi ?? b.title ?? "");
	});
}

export async function searchCitedBy(params: CitedBySearchParams): Promise<Record<string, unknown>> {
	if (params.signal?.aborted) throw abortError(params.signal);

	const { doi, query, requestedSources } = parseCitedByQuery(params.query, params.sources);
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const sort: CitedBySort = params.sort ?? "relevance";
	const fetchLimit = Math.min(MAX_LIMIT, offset + limit);

	const settled = await Promise.allSettled(
		requestedSources.map((source) =>
			runSourceAdapter(source, doi, { limit: fetchLimit, signal: params.signal, sort }, params.adapters),
		),
	);

	if (params.signal?.aborted) throw abortError(params.signal);

	const effectiveSources: CitedBySourceId[] = [];
	const bySource: Record<string, number> = {};
	const sourceErrors: Record<string, string> = {};
	const endpoints: string[] = [];
	const seenEndpoints = new Set<string>();
	const allRows: NormalizedCitingRow[] = [];

	for (let i = 0; i < requestedSources.length; i += 1) {
		const source = requestedSources[i]!;
		const outcome = settled[i]!;
		if (outcome.status === "fulfilled") {
			effectiveSources.push(source);
			bySource[source] = outcome.value.rows.length;
			allRows.push(...outcome.value.rows);
			for (const endpoint of outcome.value.endpoints) {
				if (!seenEndpoints.has(endpoint)) {
					seenEndpoints.add(endpoint);
					endpoints.push(endpoint);
				}
			}
		} else {
			bySource[source] = 0;
			sourceErrors[source] = sanitizeErrorText(outcome.reason);
		}
	}

	if (effectiveSources.length === 0) {
		const summary = Object.entries(sourceErrors).map(([src, msg]) => `${src}: ${msg}`).join(" | ");
		throw new Error(
			`İleri atıf (cited_by) araması seçilen tüm kaynaklarda başarısız oldu (${requestedSources.join(", ")}): ${summary}`,
		);
	}

	const { duplicates, records } = mergeCitingRows(allRows);
	const sorted = sortCitedByRecords(records, sort);
	const paged = sorted.slice(offset, offset + limit);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "cited_by",
		mode: "cited_by",
		query,
		doi,
		sort,
		requestedSources,
		effectiveSources,
		bySource,
		...(Object.keys(sourceErrors).length > 0 ? { sourceErrors } : {}),
		duplicates,
		totalCount: sorted.length,
		returned: paged.length,
		...(offset > 0 ? { offset } : {}),
		...(sorted.length === 0 ? { note: "Seçilen açık atıf kaynaklarında bu DOI için atıf kaydı bulunamadı." } : {}),
		results: paged,
		provenance: {
			docs: requestedSources.map((source) => SOURCE_DOCS[source]),
			endpoints,
			note: "Dört açık atıf kaynağından (OpenCitations, Semantic Scholar, OpenAlex, Europe PMC) paralel derlenip DOI > arXiv > PMID > başlık sırasıyla tekilleştirildi; Crossref cited-by kullanılmaz.",
		},
	};
}
