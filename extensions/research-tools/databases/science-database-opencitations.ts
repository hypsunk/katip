import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, currentAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import { createStartPacer } from "./request-pacer.js";
import { dbFetch, parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

// OpenCitations (Index v2 + Meta v1): DOI tabanlı açık atıf grafiği ve künye
// üstverisi. Serbest metin araması desteklenmez; yalnız geçerli DOI sorguları
// kabul edilir. Metadata uç noktası `/meta/v1/metadata/` altındadır (`/index/v2/metadata` 404 döner).
export type OpenCitationsScienceDatabaseSource = "opencitations";

export type OpenCitationsSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const OPENCITATIONS_INDEX_BASE = "https://api.opencitations.net/index/v2";
export const OPENCITATIONS_META_BASE = "https://api.opencitations.net/meta/v1";
export const OPENCITATIONS_DOCS = "https://api.opencitations.net/index/v2";
export const OPENCITATIONS_MIN_GAP_MS = 350;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_RETRY_MS = 1_500;
const MAX_RETRY_MS = 5_000;
const OC_DOI_REGEX = /\bdoi:([^\s]+)/i;

const openCitationsPacer = createStartPacer();

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(abortError(signal!));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

function doiPath(doi: string): string {
	return doi.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function extractOcDoi(value: unknown): string | undefined {
	const text = stringValue(value);
	if (!text) return undefined;
	const match = text.match(OC_DOI_REGEX);
	if (match?.[1]) {
		const normalized = normalizeDoi(match[1]);
		if (normalized) return normalized;
	}
	return normalizeDoi(text);
}

function yearFromPubDate(value: string | undefined): number | undefined {
	const match = value?.match(/^(\d{4})\b/);
	if (!match) return undefined;
	const year = Number.parseInt(match[1]!, 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

function cleanBracketedIds(text: string): string {
	return text.replace(/\s*\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
}

function parseMetaAuthors(raw: unknown): string[] {
	const text = stringValue(raw);
	if (!text) return [];
	return text
		.split(";")
		.map((entry) => cleanBracketedIds(entry))
		.filter(Boolean);
}

type ParsedOpenCitationsQuery =
	| { mode: "citations" | "references" | "count"; doi: string }
	| { mode: "metadata"; dois: string[] };

function parseOpenCitationsQuery(raw: string): ParsedOpenCitationsQuery {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("OpenCitations araması için geçerli bir DOI gerekir.");
	}
	const prefixMatch = trimmed.match(/^(citations?|references?|counts?|meta(?:data)?)\s*:\s*(.+)$/i);
	const prefix = prefixMatch?.[1]?.toLowerCase();
	const body = (prefixMatch?.[2] ?? trimmed).trim();

	if (prefix === "metadata" || prefix === "meta") {
		const tokens = body.split(/[\s,]+|__(?=(?:doi:|https?:\/\/|10\.\d{4,9}\/))/i).map((token) => token.trim()).filter(Boolean);
		const dois: string[] = [];
		for (const token of tokens) {
			const doi = normalizeDoi(token);
			if (!doi) {
				throw new Error(`OpenCitations metadata araması yalnızca geçerli DOI kimliklerini kabul eder (geçersiz: "${token}").`);
			}
			if (!dois.includes(doi)) dois.push(doi);
		}
		if (!dois.length) {
			throw new Error("OpenCitations metadata araması için en az bir geçerli DOI gerekir.");
		}
		return { mode: "metadata", dois };
	}

	const doi = normalizeDoi(body);
	if (!doi) {
		throw new Error("OpenCitations yalnızca geçerli DOI sorgularını kabul eder; serbest metin araması desteklenmez. Örnek: 10.1108/jd-12-2013-0166");
	}
	if (prefix === "references" || prefix === "reference") return { mode: "references", doi };
	if (prefix === "count" || prefix === "counts") return { mode: "count", doi };
	return { mode: "citations", doi };
}

function normalizeEdgeRow(item: unknown, mode: "citations" | "references"): Record<string, unknown> {
	const row = recordValue(item);
	const oci = stringValue(row.oci);
	const citingDoi = extractOcDoi(row.citing);
	const citedDoi = extractOcDoi(row.cited);
	const peerDoi = mode === "citations" ? citingDoi : citedDoi;
	const creation = stringValue(row.creation);
	const year = yearFromPubDate(creation);
	const timespan = stringValue(row.timespan);
	const journalSc = stringValue(row.journal_sc)?.toLowerCase();
	const authorSc = stringValue(row.author_sc)?.toLowerCase();
	if (!oci && !citingDoi && !citedDoi) return {};

	return {
		...(oci ? { id: oci, oci } : {}),
		authors: [],
		type: mode === "citations" ? "citation" : "reference",
		...(peerDoi ? { doi: peerDoi, doiUrl: `https://doi.org/${peerDoi}`, url: `https://doi.org/${peerDoi}` } : {}),
		...(citingDoi ? { citingDoi } : {}),
		...(citedDoi ? { citedDoi } : {}),
		...(creation ? { creation, publicationDate: creation } : {}),
		...(year !== undefined ? { year } : {}),
		...(timespan ? { timespan } : {}),
		...(journalSc === "yes" || journalSc === "no" ? { journalSelfCitation: journalSc === "yes" } : {}),
		...(authorSc === "yes" || authorSc === "no" ? { authorSelfCitation: authorSc === "yes" } : {}),
	};
}

function normalizeMetaRow(item: unknown): Record<string, unknown> {
	const row = recordValue(item);
	const doi = extractOcDoi(row.id);
	const title = stringValue(row.title);
	const rawVenue = stringValue(row.venue);
	const venue = rawVenue ? cleanBracketedIds(rawVenue) || undefined : undefined;
	const pubDate = stringValue(row.pub_date);
	const year = yearFromPubDate(pubDate);
	const volume = stringValue(row.volume);
	const issue = stringValue(row.issue);
	const pages = stringValue(row.page);
	const type = stringValue(row.type);
	const publisher = stringValue(row.publisher);
	const authors = parseMetaAuthors(row.author);
	if (!doi && !title) return {};

	return {
		...(doi ? { id: `doi:${doi}`, doi, doiUrl: `https://doi.org/${doi}`, url: `https://doi.org/${doi}` } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(pubDate ? { publicationDate: pubDate } : {}),
		...(venue ? { venue } : {}),
		...(volume ? { volume } : {}),
		...(issue ? { issue } : {}),
		...(pages ? { pages } : {}),
		...(type ? { type } : {}),
		...(publisher ? { publisher } : {}),
		...(rawVenue && rawVenue !== venue ? { extra: { rawVenue } } : {}),
	};
}

function isValidEdgeItem(item: unknown): boolean {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const row = item as Record<string, unknown>;
	if (typeof row.oci === "string" && row.oci.trim().length > 0) return true;
	return Boolean(extractOcDoi(row.citing) || extractOcDoi(row.cited));
}

function compareIsoDesc(a: string, b: string): number {
	return a === b ? 0 : b < a ? -1 : 1;
}

function selectEdgeRows(
	rows: unknown[],
	mode: "citations" | "references",
	sort: "pub_date" | "relevance",
	limit: number,
): { totalCount: number; sliced: Record<string, unknown>[] } {
	if (sort !== "pub_date") {
		let totalCount = 0;
		const sliced: Record<string, unknown>[] = [];
		for (let i = 0; i < rows.length; i += 1) {
			const item = rows[i];
			if (sliced.length < limit) {
				const normalized = normalizeEdgeRow(item, mode);
				if (Object.keys(normalized).length > 0) {
					totalCount += 1;
					sliced.push(normalized);
				}
			} else if (isValidEdgeItem(item)) {
				totalCount += 1;
			}
		}
		return { totalCount, sliced };
	}

	// Maintain a small sorted top-`limit` buffer (limit <= 100) comparing ISO
	// `creation` strings descending (stable by original index), avoiding full
	// O(N log N) sorting and normalizing only the `limit` kept rows.
	type EdgeCand = { date: string; year: number; index: number; item: unknown };
	const top: EdgeCand[] = [];
	const beats = (candDate: string, candYear: number, candIndex: number, other: EdgeCand): boolean => {
		if (candDate || other.date) {
			const cmp = compareIsoDesc(candDate, other.date);
			if (cmp !== 0) return cmp < 0;
		} else if (candYear !== other.year) {
			return candYear > other.year;
		}
		return candIndex < other.index;
	};
	let totalCount = 0;
	for (let i = 0; i < rows.length; i += 1) {
		const item = rows[i];
		if (!isValidEdgeItem(item)) continue;
		totalCount += 1;
		const rawCreation = (item as Record<string, unknown>).creation;
		const date = typeof rawCreation === "string" ? rawCreation.trim() : "";
		if (top.length === limit) {
			const worst = top[limit - 1]!;
			if (date && worst.date && date < worst.date) continue;
			if (!date && worst.date) continue;
		}
		const year = date ? (yearFromPubDate(date) ?? -1) : -1;
		if (top.length === limit && !beats(date, year, i, top[limit - 1]!)) continue;
		const cand: EdgeCand = { date, year, index: i, item };
		let pos = top.length;
		while (pos > 0 && beats(date, year, i, top[pos - 1]!)) pos -= 1;
		top.splice(pos, 0, cand);
		if (top.length > limit) top.pop();
	}
	return {
		totalCount,
		sliced: top.map((cand) => normalizeEdgeRow(cand.item, mode)),
	};
}

function sortByPubDateDesc(rows: Record<string, unknown>[]): Record<string, unknown>[] {
	return [...rows].sort((a, b) => {
		const dateA = typeof a.publicationDate === "string" ? a.publicationDate : "";
		const dateB = typeof b.publicationDate === "string" ? b.publicationDate : "";
		if (dateA || dateB) return compareIsoDesc(dateA, dateB);
		const yearA = typeof a.year === "number" ? a.year : -1;
		const yearB = typeof b.year === "number" ? b.year : -1;
		return yearB - yearA;
	});
}

async function fetchOpenCitationsArray(url: URL, signal?: AbortSignal): Promise<unknown[]> {
	const token = readDatabaseEnv("OPENCITATIONS_TOKEN");
	const headers: Record<string, string> = { accept: "application/json" };
	if (token) headers.authorization = token;

	const callerSignal = currentAdapterSignal(signal);
	for (let attempt = 0; ; attempt += 1) {
		if (callerSignal?.aborted) throw abortError(callerSignal);
		let retryMs: number | undefined;
		const result = await openCitationsPacer(OPENCITATIONS_MIN_GAP_MS, async () => {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
			const effectiveSignal = combineAdapterSignal(controller.signal, callerSignal);
			try {
				const response = await dbFetch(url, {
					headers,
					signal: effectiveSignal,
				});
				if (!response.ok) {
					const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel();
					if (response.status === 429 && attempt === 0 && !effectiveSignal.aborted) {
						const wait = retryAfterMs ?? DEFAULT_RETRY_MS;
						if (wait <= MAX_RETRY_MS) {
							retryMs = wait;
							return undefined;
						}
						throw new ScienceDatabaseRequestError(
							`OpenCitations hız sınırı aşıldı (HTTP 429); yaklaşık ${Math.ceil(wait / 1000)} saniye sonra yeniden deneyin.`,
							429,
							wait,
						);
					}
					throw new ScienceDatabaseRequestError(
						`OpenCitations isteği başarısız: ${response.status} ${response.statusText}`,
						response.status,
						retryAfterMs,
					);
				}
				const text = await response.text();
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const trimmed = text.trimStart();
				if (contentType.includes("html") || trimmed.startsWith("<")) {
					throw new ScienceDatabaseRequestError(
						`OpenCitations JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
						response.status,
					);
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					throw new ScienceDatabaseRequestError("OpenCitations geçerli JSON döndürmedi.", response.status);
				}
				if (!Array.isArray(parsed)) {
					throw new ScienceDatabaseRequestError("OpenCitations yanıtı beklenen JSON dizisi değil.", response.status);
				}
				return parsed;
			} finally {
				clearTimeout(timeout);
			}
		});
		if (result !== undefined) return result;
		if (retryMs !== undefined) await sleep(retryMs, callerSignal);
	}
}

export function isOpenCitationsScienceDatabaseSource(source: string): source is OpenCitationsScienceDatabaseSource {
	return source === "opencitations";
}

export async function searchOpenCitations(params: OpenCitationsSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseOpenCitationsQuery(params.query);
	const limit = safeLimit(params.limit);
	const sort = params.sort ?? "relevance";

	if (parsed.mode === "count") {
		const citUrl = new URL(`${OPENCITATIONS_INDEX_BASE}/citation-count/doi:${doiPath(parsed.doi)}`);
		const refUrl = new URL(`${OPENCITATIONS_INDEX_BASE}/reference-count/doi:${doiPath(parsed.doi)}`);
		const [citRows, refRows] = await Promise.all([
			fetchOpenCitationsArray(citUrl, params.signal),
			fetchOpenCitationsArray(refUrl, params.signal),
		]);
		if (!citRows.length && !refRows.length) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "opencitations",
				mode: "count",
				query: parsed.doi,
				doi: parsed.doi,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [parsed.doi],
				note: "OpenCitations bu DOI için atıf veya kaynakça sayısı döndürmedi.",
				provenance: { docs: OPENCITATIONS_DOCS, endpoints: [citUrl.toString(), refUrl.toString()] },
			};
		}
		const citationCount = numberValue(recordValue(citRows[0]).count) ?? 0;
		const referenceCount = numberValue(recordValue(refRows[0]).count) ?? 0;
		const row = {
			id: `doi:${parsed.doi}`,
			doi: parsed.doi,
			doiUrl: `https://doi.org/${parsed.doi}`,
			url: `https://doi.org/${parsed.doi}`,
			authors: [],
			type: "citation-count",
			citationCount,
			referenceCount,
		};
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "opencitations",
			mode: "count",
			query: parsed.doi,
			doi: parsed.doi,
			totalCount: 1,
			returned: 1,
			results: [row],
			provenance: { docs: OPENCITATIONS_DOCS, endpoints: [citUrl.toString(), refUrl.toString()] },
		};
	}

	if (parsed.mode === "metadata") {
		const joinedIds = parsed.dois.map((doi) => `doi:${doiPath(doi)}`).join("__");
		const url = new URL(`${OPENCITATIONS_META_BASE}/metadata/${joinedIds}`);
		const rows = await fetchOpenCitationsArray(url, params.signal);
		let results = rows.map(normalizeMetaRow).filter((row) => Object.keys(row).length > 0);
		if (sort === "pub_date") results = sortByPubDateDesc(results);
		const totalCount = results.length;
		const sliced = results.slice(0, limit);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "opencitations",
			mode: "metadata",
			query: parsed.dois.join(", "),
			sort,
			totalCount,
			returned: sliced.length,
			results: sliced,
			...(sliced.length ? {} : { not_found: parsed.dois, note: "OpenCitations Meta bu DOI için kayıt döndürmedi." }),
			provenance: { docs: OPENCITATIONS_DOCS, endpoints: [url.toString()] },
		};
	}

	const mode: "citations" | "references" = parsed.mode;
	const url = new URL(`${OPENCITATIONS_INDEX_BASE}/${mode}/doi:${doiPath(parsed.doi)}`);
	const rows = await fetchOpenCitationsArray(url, params.signal);
	const { totalCount, sliced } = selectEdgeRows(rows, mode, sort, limit);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "opencitations",
		mode,
		query: parsed.doi,
		doi: parsed.doi,
		sort,
		totalCount,
		returned: sliced.length,
		results: sliced,
		...(sliced.length ? {} : { not_found: [parsed.doi], note: "OpenCitations bu DOI için atıf veya kaynakça kaydı döndürmedi." }),
		provenance: { docs: OPENCITATIONS_DOCS, endpoints: [url.toString()] },
	};
}
