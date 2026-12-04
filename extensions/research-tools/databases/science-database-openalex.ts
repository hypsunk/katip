import { readDatabaseEnv } from "./database-env.js";
import { parseRetryAfterMs, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";
import { OPENALEX_API_KEY_HINT, openAlexRequestFailure, searchExactOpenAlex } from "./science-database-openalex-exact.js";
import { createRequestPacer } from "./request-pacer.js";

export type OpenAlexScienceDatabaseSource = "openalex";

type SearchParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "relevance" | "pub_date";
	source: OpenAlexScienceDatabaseSource;
};

const DEFAULT_LIMIT = 5;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 25_000;
const OPENALEX_BASE = "https://api.openalex.org";
const OPEN_ABSTRACT_LICENSES = new Set(["cc-by", "cc-by-sa", "cc0", "public-domain"]);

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

function booleanValue(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	if (/^(true|1|yes)$/i.test(value)) return true;
	if (/^(false|0|no)$/i.test(value)) return false;
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function cleanQuery(query: string): string {
	const clean = query.trim();
	if (!clean) throw new Error("Bilimsel veri tabanı araması için boş olmayan bir sorgu gerekir.");
	return clean;
}

function stripModePrefix(query: string, pattern: RegExp): string {
	return query.replace(pattern, "").trim();
}

const OPENALEX_DOCS_URL = "https://developers.openalex.org/";

function endpointPath(path: string): URL {
	return new URL(`${OPENALEX_BASE}${path.startsWith("/") ? path : `/${path}`}`);
}

function openAlexApiKey(): string | undefined {
	return readDatabaseEnv("OPENALEX_API_KEY");
}

function addAuth(url: URL): { credentialStatus: string; usingApiKey: boolean } {
	const key = openAlexApiKey();
	if (key) {
		url.searchParams.set("api_key", key);
		return { credentialStatus: "OPENALEX_API_KEY mevcut", usingApiKey: true };
	}
	return { credentialStatus: `OPENALEX_API_KEY eksik. ${OPENALEX_API_KEY_HINT}`, usingApiKey: false };
}

function scrubOpenAlexEndpoint(url: URL): string {
	const clean = new URL(url.toString());
	if (clean.searchParams.has("api_key")) clean.searchParams.set("api_key", "[redacted]");
	return clean.toString();
}

function scrubOpenAlexText(text: string, url: URL): string {
	const key = url.searchParams.get("api_key");
	if (!key || key.length < 6) return text;
	let scrubbed = text;
	for (const form of [key, encodeURIComponent(key), encodeURIComponent(encodeURIComponent(key))]) {
		scrubbed = scrubbed.split(form).join("[redacted]");
	}
	return scrubbed;
}

type OpenAlexResponse =
	| { ok: true; payload: unknown }
	| { ok: false; status: number; statusText: string; retryAfterMs?: number; body: string };

// Semantic search allows one request per second (429 with Retry-After: 1), so
// semantic requests are paced. A 429 that asks for a short wait, such as one
// caused by a subagent in another process, is retried once.
const semanticPacer = createRequestPacer();
const generalPacer = createRequestPacer();
const SEMANTIC_MIN_GAP_MS = 1100;
const GENERAL_MIN_GAP_MS = 120;
const MAX_RETRY_WAIT_MS = 5000;

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError(signal!));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function requestOnce(url: URL, signal?: AbortSignal): Promise<OpenAlexResponse> {
	if (signal?.aborted) throw abortError(signal);
	const response = await fetch(url, {
		headers: {
			accept: "application/json",
			"user-agent": "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)",
		},
		signal: requestSignal(signal, REQUEST_TIMEOUT_MS),
	});
	if (response.ok) {
		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		const text = await response.text();
		const trimmed = text.trimStart();
		if (contentType.includes("text/html") || trimmed.startsWith("<")) {
			throw new ScienceDatabaseRequestError("OpenAlex JSON yerine HTML yanıtı döndürdü.", response.status);
		}
		try {
			return { ok: true, payload: JSON.parse(trimmed) };
		} catch {
			throw new ScienceDatabaseRequestError("OpenAlex yanıtı geçerli JSON değil.", response.status);
		}
	}
	return {
		ok: false,
		status: response.status,
		statusText: response.statusText,
		retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
		body: (await response.text()).slice(0, 4096),
	};
}

async function fetchJson(url: URL, signal?: AbortSignal): Promise<{ credentialStatus: string; endpoint: string; payload: unknown; usingApiKey: boolean }> {
	if (signal?.aborted) throw abortError(signal);
	const auth = addAuth(url);
	const endpoint = scrubOpenAlexEndpoint(url);
	const request = () =>
		url.searchParams.has("search.semantic")
			? semanticPacer(SEMANTIC_MIN_GAP_MS, () => requestOnce(url, signal))
			: generalPacer(GENERAL_MIN_GAP_MS, () => requestOnce(url, signal));
	let response = await request();
	if (!response.ok && !signal?.aborted && response.status === 429 && response.retryAfterMs !== undefined && response.retryAfterMs <= MAX_RETRY_WAIT_MS) {
		const waitMs = response.retryAfterMs + Math.random() * 500;
		await sleepAbortable(waitMs, signal);
		response = await request();
	}
	if (!response.ok) {
		const snippet = scrubOpenAlexText(response.body, url).slice(0, 240);
		throw openAlexRequestFailure(response.status, response.statusText, snippet, auth.usingApiKey, url);
	}
	return { ...auth, endpoint, payload: response.payload };
}

function shortOpenAlexId(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const trimmed = raw.replace(/\/+$/, "");
	return trimmed.split("/").pop() || trimmed;
}

function doiValue(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	return raw.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
}

function externalId(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) return undefined;
	const trimmed = raw.replace(/\/+$/, "");
	return trimmed.split("/").pop() || trimmed;
}

function reconstructAbstract(index: unknown): string | undefined {
	const inverted = recordValue(index);
	const positions: Array<{ position: number; word: string }> = [];
	for (const [word, rawPositions] of Object.entries(inverted)) {
		if (!word) continue;
		for (const position of arrayValue(rawPositions)) {
			const numeric = numberValue(position);
			if (numeric !== undefined && Number.isInteger(numeric) && numeric >= 0) {
				positions.push({ position: numeric, word });
			}
		}
	}
	if (!positions.length) return undefined;
	return positions.sort((a, b) => a.position - b.position).map((item) => item.word).join(" ");
}

function normalizeLicenseCode(raw: string): string {
	const ccMatch = raw.match(/creativecommons\.org\/(?:licenses|publicdomain)\/([a-z-]+)(?:\/|$)/i);
	if (ccMatch?.[1]) {
		const code = ccMatch[1].toLowerCase();
		if (code === "zero") return "cc0";
		if (code === "mark") return "public-domain";
		return code.startsWith("cc-") ? code : `cc-${code}`;
	}
	const trimmed = raw.replace(/\/+$/, "");
	return (trimmed.split("/").pop() || trimmed).toLowerCase();
}

function workLicense(work: Record<string, unknown>): string | undefined {
	let first: string | undefined;
	for (const locationKey of ["primary_location", "best_oa_location"]) {
		const raw = stringValue(recordValue(work[locationKey]).license);
		if (!raw) continue;
		const code = normalizeLicenseCode(raw);
		if (OPEN_ABSTRACT_LICENSES.has(code)) return code;
		first ??= code;
	}
	return first;
}

function normalizeAuthorship(value: unknown): Record<string, unknown> {
	const authorship = recordValue(value);
	const author = recordValue(authorship.author);
	return {
		authorId: shortOpenAlexId(author.id),
		name: stringValue(author.display_name),
		orcid: stringValue(author.orcid),
		position: stringValue(authorship.author_position),
		isCorresponding: authorship.is_corresponding === true,
		institutions: arrayValue(authorship.institutions).map((item) => stringValue(recordValue(item).display_name)).filter(Boolean).slice(0, 6),
	};
}

function normalizeOpenAlexWork(work: Record<string, unknown>, includeAbstract: boolean): Record<string, unknown> {
	const id = shortOpenAlexId(work.id);
	const ids = recordValue(work.ids);
	const primary = recordValue(work.primary_location);
	const bestOa = recordValue(work.best_oa_location);
	const source = recordValue(primary.source);
	const openAccess = recordValue(work.open_access);
	const topic = recordValue(work.primary_topic);
	const license = workLicense(work);
	const abstract = includeAbstract && license && OPEN_ABSTRACT_LICENSES.has(license)
		? reconstructAbstract(work.abstract_inverted_index)
		: undefined;
	return {
		openalexId: id,
		url: id ? `https://openalex.org/${id}` : stringValue(work.id),
		doi: doiValue(work.doi ?? ids.doi),
		pmid: externalId(ids.pmid),
		pmcid: externalId(ids.pmcid),
		title: stringValue(work.title) ?? stringValue(work.display_name),
		publicationYear: numberValue(work.publication_year),
		publicationDate: stringValue(work.publication_date),
		type: stringValue(work.type),
		language: stringValue(work.language),
		isRetracted: work.is_retracted === true,
		authors: arrayValue(work.authorships).map(normalizeAuthorship).slice(0, 12),
		source: source.id || source.display_name ? {
			sourceId: shortOpenAlexId(source.id),
			displayName: stringValue(source.display_name),
			issnL: stringValue(source.issn_l),
			type: stringValue(source.type),
		} : undefined,
		biblio: recordValue(work.biblio),
		citedByCount: numberValue(work.cited_by_count),
		fwci: numberValue(work.fwci),
		referencedWorksCount: numberValue(work.referenced_works_count),
		openAccess: {
			isOpenAccess: openAccess.is_oa === true,
			status: stringValue(openAccess.oa_status),
			url: stringValue(openAccess.oa_url),
		},
		bestOaPdfUrl: stringValue(bestOa.pdf_url),
		primaryTopic: stringValue(topic.display_name),
		keywords: arrayValue(work.keywords).map((item) => stringValue(recordValue(item).display_name)).filter(Boolean).slice(0, 8),
		abstract,
		abstractLicense: license,
		abstractPolicy: includeAbstract && !abstract ? "OpenAlex açık bir lisans ve ters dizin sunmadıkça özet dahil edilmez." : undefined,
	};
}

function normalizeAuthor(author: Record<string, unknown>): Record<string, unknown> {
	const id = shortOpenAlexId(author.id);
	const summaryStats = recordValue(author.summary_stats);
	return {
		authorId: id,
		url: id ? `https://openalex.org/${id}` : stringValue(author.id),
		name: stringValue(author.display_name),
		orcid: stringValue(author.orcid),
		worksCount: numberValue(author.works_count),
		citedByCount: numberValue(author.cited_by_count),
		hIndex: numberValue(summaryStats.h_index),
		i10Index: numberValue(summaryStats.i10_index),
		lastKnownInstitutions: arrayValue(author.last_known_institutions).map((item) => stringValue(recordValue(item).display_name)).filter(Boolean).slice(0, 6),
		topics: arrayValue(author.topics).map((item) => stringValue(recordValue(item).display_name)).filter(Boolean).slice(0, 8),
	};
}

function normalizeSource(source: Record<string, unknown>): Record<string, unknown> {
	const id = shortOpenAlexId(source.id);
	const summaryStats = recordValue(source.summary_stats);
	return {
		sourceId: id,
		url: id ? `https://openalex.org/${id}` : stringValue(source.id),
		displayName: stringValue(source.display_name),
		issnL: stringValue(source.issn_l),
		issn: arrayValue(source.issn).map(String).filter(Boolean),
		type: stringValue(source.type),
		worksCount: numberValue(source.works_count),
		citedByCount: numberValue(source.cited_by_count),
		hIndex: numberValue(summaryStats.h_index),
		i10Index: numberValue(summaryStats.i10_index),
		isOa: source.is_oa === true,
		homepageUrl: stringValue(source.homepage_url),
	};
}

function parseKeyValueQuery(query: string): { flags: Record<string, string>; text: string } {
	const flags: Record<string, string> = {};
	const textParts: string[] = [];
	for (const part of query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
		const match = part.match(/^([a-z_]+)=(.+)$/i);
		if (match?.[1] && match[2] !== undefined) flags[match[1].toLowerCase()] = match[2].replace(/^"|"$/g, "");
		else textParts.push(part);
	}
	return { flags, text: textParts.join(" ").replace(/^"|"$/g, "").trim() };
}

function sortParam(value: string | undefined, hasSearch: boolean): string | undefined {
	if (value === "cited_by_count") return "cited_by_count:desc";
	if (value === "publication_date" || value === "pub_date") return "publication_date:desc";
	if (value === "relevance" && hasSearch) return "relevance_score:desc";
	return undefined;
}

const STRICT_DOI_RE = /^10\.\d{4,9}\/\S+$/;
const ISSN_RE = /^(?:issn:)?(\d{4}-\d{3}[\dXx])$/i;

function normalizeWorkId(value: string): string {
	const clean = value.trim();
	const openAlexUrl = clean.match(/^https?:\/\/openalex\.org\/(W\d+)\/?$/i);
	if (openAlexUrl?.[1]) return openAlexUrl[1].toUpperCase();
	const doiUrl = clean.match(/^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)$/i);
	if (doiUrl?.[1]) return `doi:${doiUrl[1]}`;
	const doiPref = clean.match(/^doi:\s*(10\.\d{4,9}\/\S+)$/i);
	if (doiPref?.[1]) return `doi:${doiPref[1]}`;
	if (STRICT_DOI_RE.test(clean)) return `doi:${clean}`;
	if (/^W\d+$/i.test(clean)) return clean.toUpperCase();
	return clean;
}

function normalizeEntityId(value: string, prefix: "A" | "S"): string {
	const clean = value.trim();
	const openAlexUrl = clean.match(new RegExp(`^https?://openalex\\.org/(${prefix}\\d+)/?$`, "i"));
	if (openAlexUrl?.[1]) return openAlexUrl[1].toUpperCase();
	if (new RegExp(`^${prefix}\\d+$`, "i").test(clean)) return clean.toUpperCase();
	if (prefix === "S") {
		const issn = clean.match(ISSN_RE);
		if (issn?.[1]) return `issn:${issn[1].toUpperCase()}`;
	}
	return clean;
}

function parseYearFlag(raw: string, name: string): number {
	const clean = raw.trim();
	if (!/^\d{4}$/.test(clean)) {
		throw new Error(`Geçersiz ${name} değeri: "${raw}". 4 haneli yıl (YYYY) beklenir.`);
	}
	return Number.parseInt(clean, 10);
}

function isIsoDate(raw: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
	const [y, m, d] = raw.split("-").map(Number);
	const dt = new Date(Date.UTC(y!, m! - 1, d!));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function looksLikeWorkId(value: string): boolean {
	const norm = normalizeWorkId(value);
	return /^(?:W\d+|doi:10\.\d{4,9}\/\S+)$/i.test(norm);
}

function withMeta(payload: Record<string, unknown>, mode: string, query: string, endpoints: string[], credentialStatus: string): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "openalex",
		query,
		mode,
		credentialStatus,
		provenance: { docs: OPENALEX_DOCS_URL, endpoints },
		...payload,
	};
}

function doiClaimants(results: unknown[]): Array<Record<string, unknown>> {
	return results.map((item) => {
		const work = recordValue(item);
		return {
			openalexId: shortOpenAlexId(work.id),
			title: stringValue(work.title) ?? stringValue(work.display_name),
			publicationYear: numberValue(work.publication_year),
			citedByCount: numberValue(work.cited_by_count),
		};
	});
}

async function resolveDoiWork(doiWorkId: string, signal?: AbortSignal): Promise<{
	claimants: Array<Record<string, unknown>>;
	credentialStatus: string;
	endpoints: string[];
	payload: Record<string, unknown>;
	resolutionNote?: string;
	workId: string;
}> {
	const doi = doiWorkId.replace(/^doi:/i, "");
	if (/[,|]/.test(doi)) {
		const singleUrl = endpointPath(`/works/${encodeURIComponent(`https://doi.org/${doi}`)}`);
		const result = await fetchJson(singleUrl, signal);
		const work = recordValue(result.payload);
		const workId = shortOpenAlexId(work.id) ?? doiWorkId;
		return {
			claimants: doiClaimants([work]),
			credentialStatus: result.credentialStatus,
			endpoints: [result.endpoint],
			payload: work,
			workId,
		};
	}
	const url = endpointPath("/works");
	url.searchParams.set("filter", `doi:${doi}`);
	url.searchParams.set("sort", "cited_by_count:desc");
	url.searchParams.set("per-page", "20");
	const result = await fetchJson(url, signal);
	const rows = arrayValue(recordValue(result.payload).results)
		.map(recordValue)
		.sort((a, b) => (numberValue(b.cited_by_count) ?? 0) - (numberValue(a.cited_by_count) ?? 0));
	if (!rows.length) throw new Error(`OpenAlex üzerinde doi:${doi} için çalışma bulunamadı.`);
	const claimants = doiClaimants(rows);
	const workId = shortOpenAlexId(rows[0]?.id) ?? doiWorkId;
	return {
		claimants,
		credentialStatus: result.credentialStatus,
		endpoints: [result.endpoint],
		payload: rows[0] ?? {},
		resolutionNote: claimants.length > 1
			? `${claimants.length} OpenAlex çalışması doi:${doi} kimliğini kullanıyor; en çok atıf alan ${workId} seçildi.`
			: undefined,
		workId,
	};
}

export async function searchOpenAlex(params: SearchParams): Promise<Record<string, unknown>> {
	const query = cleanQuery(params.query);
	const limit = safeLimit(params.limit);
	const signal = params.signal;
	const exact = await searchExactOpenAlex(query, limit, params.sort, signal);
	if (exact) return exact;
	if (/^rate-limit$/i.test(query)) {
		if (!openAlexApiKey()) {
			return withMeta({
				error: "openalex_key_required",
				message: `OpenAlex hız sınırı ve kullanım durumunu kontrol etmek için OPENALEX_API_KEY ayarlayın. ${OPENALEX_API_KEY_HINT}`,
				totalCount: 0,
				returned: 0,
				results: [],
				anonymousBudgetWarning: "OpenAlex hız sınırı tanılaması için OPENALEX_API_KEY gerekir.",
			}, "rate-limit", query, [], `OPENALEX_API_KEY eksik. ${OPENALEX_API_KEY_HINT}`);
		}
		const url = endpointPath("/rate-limit");
		const result = await fetchJson(url, signal);
		return withMeta({
			totalCount: 1,
			returned: 1,
			results: [recordValue(result.payload)],
		}, "rate-limit", query, [result.endpoint], result.credentialStatus);
	}
	if (/^(?:authors:|author-search(?::|\s+))/i.test(query)) {
		const term = stripModePrefix(query, /^(?:authors|author-search)(?::|\s+)/i);
		const url = endpointPath("/authors");
		url.searchParams.set("search", term);
		url.searchParams.set("per-page", String(limit));
		const result = await fetchJson(url, signal);
		const payload = recordValue(result.payload);
		const rows = arrayValue(payload.results).map((item) => normalizeAuthor(recordValue(item)));
		return withMeta({
			totalCount: numberValue(recordValue(payload.meta).count) ?? rows.length,
			returned: rows.length,
			results: rows,
		}, "author-search", query, [result.endpoint], result.credentialStatus);
	}
	if (/^author:/i.test(query) || (/^author\s+/i.test(query) && /^(?:https?:\/\/openalex\.org\/)?A\d+\/?$|^(?:orcid:|https?:\/\/orcid\.org\/)?\d{4}-\d{4}-\d{4}-\d{3}[\dXx]$/i.test(stripModePrefix(query, /^author\s+/i)))) {
		const rawId = stripModePrefix(query, /^author(?::|\s+)/i);
		const id = normalizeEntityId(rawId, "A");
		const url = endpointPath(`/authors/${encodeURIComponent(id)}`);
		const result = await fetchJson(url, signal);
		return withMeta({
			authorId: id,
			totalCount: 1,
			returned: 1,
			results: [normalizeAuthor(recordValue(result.payload))],
		}, "author-detail", query, [result.endpoint], result.credentialStatus);
	}
	if (/^(?:sources|venues?):/i.test(query)) {
		const term = stripModePrefix(query, /^(?:sources|venues?):/i);
		const url = endpointPath("/sources");
		url.searchParams.set("search", term);
		url.searchParams.set("per-page", String(limit));
		const result = await fetchJson(url, signal);
		const payload = recordValue(result.payload);
		const rows = arrayValue(payload.results).map((item) => normalizeSource(recordValue(item)));
		return withMeta({
			totalCount: numberValue(recordValue(payload.meta).count) ?? rows.length,
			returned: rows.length,
			results: rows,
		}, "source-search", query, [result.endpoint], result.credentialStatus);
	}
	if (/^source:/i.test(query) || (/^source\s+/i.test(query) && /^(?:(?:https?:\/\/openalex\.org\/)?S\d+\/?|(?:issn:)?\d{4}-\d{3}[\dXx])$/i.test(stripModePrefix(query, /^source\s+/i)))) {
		const rawId = stripModePrefix(query, /^source(?::|\s+)/i);
		const id = normalizeEntityId(rawId, "S");
		const url = endpointPath(`/sources/${encodeURIComponent(id)}`);
		const result = await fetchJson(url, signal);
		return withMeta({
			sourceId: id,
			totalCount: 1,
			returned: 1,
			results: [normalizeSource(recordValue(result.payload))],
		}, "source-detail", query, [result.endpoint], result.credentialStatus);
	}
	if (/^citations?:/i.test(query) || (/^citations?\s+/i.test(query) && looksLikeWorkId(stripModePrefix(query, /^citations?\s+/i)))) {
		const inputWorkId = normalizeWorkId(stripModePrefix(query, /^citations?(?::|\s+)/i));
		const resolved = /^doi:10\./i.test(inputWorkId) ? await resolveDoiWork(inputWorkId, signal) : undefined;
		const workId = resolved?.workId ?? inputWorkId;
		const url = endpointPath("/works");
		url.searchParams.set("filter", `cites:${workId}`);
		url.searchParams.set("sort", "cited_by_count:desc");
		url.searchParams.set("per-page", String(limit));
		const result = await fetchJson(url, signal);
		const payload = recordValue(result.payload);
		const rows = arrayValue(payload.results).map((item) => normalizeOpenAlexWork(recordValue(item), false));
		return withMeta({
			workId,
			doiClaimants: resolved && resolved.claimants.length > 1 ? resolved.claimants : undefined,
			doiResolutionNote: resolved?.resolutionNote,
			totalCount: numberValue(recordValue(payload.meta).count) ?? rows.length,
			returned: rows.length,
			recordsTruncated: (numberValue(recordValue(payload.meta).count) ?? rows.length) > rows.length,
			results: rows,
		}, "citations", query, [...(resolved?.endpoints ?? []), result.endpoint], result.credentialStatus);
	}
	if (/^references?:/i.test(query) || (/^references?\s+/i.test(query) && looksLikeWorkId(stripModePrefix(query, /^references?\s+/i)))) {
		const inputWorkId = normalizeWorkId(stripModePrefix(query, /^references?(?::|\s+)/i));
		const resolved = /^doi:10\./i.test(inputWorkId) ? await resolveDoiWork(inputWorkId, signal) : undefined;
		const workId = resolved?.workId ?? inputWorkId;
		let detail: { credentialStatus: string; endpoint: string; payload: unknown } | undefined;
		if (!resolved) {
			const detailUrl = endpointPath(`/works/${encodeURIComponent(workId)}`);
			detailUrl.searchParams.set("select", "id,referenced_works");
			detail = await fetchJson(detailUrl, signal);
		}
		const referenceIds = arrayValue(recordValue(resolved?.payload ?? detail?.payload).referenced_works)
			.map(shortOpenAlexId)
			.filter((id): id is string => Boolean(id));
		const selected = referenceIds.slice(0, limit);
		const endpoints = [...(resolved?.endpoints ?? []), ...(detail ? [detail.endpoint] : [])];
		let rows: Record<string, unknown>[] = [];
		let credentialStatus = resolved?.credentialStatus ?? detail?.credentialStatus ?? "";
		if (selected.length) {
			const hydrateUrl = endpointPath("/works");
			hydrateUrl.searchParams.set("filter", `openalex:${selected.join("|")}`);
			hydrateUrl.searchParams.set("per-page", String(selected.length));
			const hydrated = await fetchJson(hydrateUrl, signal);
			endpoints.push(hydrated.endpoint);
			credentialStatus = hydrated.credentialStatus;
			const order = new Map(selected.map((id, index) => [id, index]));
			rows = arrayValue(recordValue(hydrated.payload).results)
				.map((item) => normalizeOpenAlexWork(recordValue(item), false))
				.sort((a, b) => (order.get(String(a.openalexId)) ?? 999) - (order.get(String(b.openalexId)) ?? 999));
		}
		const got = new Set(rows.map((row) => String(row.openalexId)));
		return withMeta({
			workId,
			doiClaimants: resolved && resolved.claimants.length > 1 ? resolved.claimants : undefined,
			doiResolutionNote: resolved?.resolutionNote,
			referenceIds,
			referencesNotHydrated: selected.filter((id) => !got.has(id)),
			totalCount: referenceIds.length,
			returned: rows.length,
			recordsTruncated: referenceIds.length > selected.length,
			results: rows,
		}, "references", query, endpoints, credentialStatus);
	}
	const detailMatch = /^(?:work|detail)(?::|\s+)(.+)$/i.exec(query);
	const detailCandidate = normalizeWorkId(detailMatch?.[1] ?? query);
	if (/^(?:W\d+|doi:10\.\d{4,9}\/\S+)$/i.test(detailCandidate)) {
		const resolved = /^doi:10\./i.test(detailCandidate) ? await resolveDoiWork(detailCandidate, signal) : undefined;
		const result = resolved ? undefined : await fetchJson(endpointPath(`/works/${encodeURIComponent(detailCandidate)}`), signal);
		const payload = recordValue(resolved?.payload ?? result?.payload);
		return withMeta({
			workId: shortOpenAlexId(payload.id) ?? resolved?.workId ?? detailCandidate,
			doiClaimants: resolved && resolved.claimants.length > 1 ? resolved.claimants : undefined,
			doiResolutionNote: resolved?.resolutionNote,
			totalCount: 1,
			returned: 1,
			results: [{
				...normalizeOpenAlexWork(payload, true),
				referencedWorks: arrayValue(payload.referenced_works).map(shortOpenAlexId).filter(Boolean),
				countsByYear: arrayValue(payload.counts_by_year).slice(0, 12),
			}],
		}, "work-detail", query, resolved?.endpoints ?? (result ? [result.endpoint] : []), resolved?.credentialStatus ?? result?.credentialStatus ?? "");
	}
	// search.semantic is OpenAlex's embedding search: it finds conceptual matches
	// keyword search misses, returns at most 50 rows, and takes no sort.
	const semantic = /^semantic:/i.test(query);
	const parsed = parseKeyValueQuery(stripModePrefix(query, semantic ? /^semantic:/i : /^search:/i));
	const url = endpointPath("/works");
	if (parsed.text) url.searchParams.set(semantic ? "search.semantic" : "search", parsed.text);
	const filters: string[] = [];
	const hasDateFrom = Boolean(parsed.flags.date_from);
	const hasDateTo = Boolean(parsed.flags.date_to);
	if (hasDateFrom) {
		if (isIsoDate(parsed.flags.date_from!)) filters.push(`from_publication_date:${parsed.flags.date_from}`);
		else filters.push(`publication_year:>${parseYearFlag(parsed.flags.date_from!, "date_from") - 1}`);
	}
	if (hasDateTo) {
		if (isIsoDate(parsed.flags.date_to!)) filters.push(`to_publication_date:${parsed.flags.date_to}`);
		else filters.push(`publication_year:<${parseYearFlag(parsed.flags.date_to!, "date_to") + 1}`);
	}
	if (!hasDateFrom && !hasDateTo && parsed.flags.year_from && parsed.flags.year_to) {
		filters.push(`publication_year:${parseYearFlag(parsed.flags.year_from, "year_from")}-${parseYearFlag(parsed.flags.year_to, "year_to")}`);
	} else {
		if (!hasDateFrom && parsed.flags.year_from) filters.push(`publication_year:>${parseYearFlag(parsed.flags.year_from, "year_from") - 1}`);
		if (!hasDateTo && parsed.flags.year_to) filters.push(`publication_year:<${parseYearFlag(parsed.flags.year_to, "year_to") + 1}`);
	}
	if (parsed.flags.type) {
		if (!/^[a-z0-9_-]+(?:\|[a-z0-9_-]+)*$/i.test(parsed.flags.type)) throw new Error(`Geçersiz OpenAlex type süzgeci: "${parsed.flags.type}".`);
		filters.push(`type:${parsed.flags.type}`);
	}
	if (booleanValue(parsed.flags.oa ?? parsed.flags.open_access) === true) filters.push("open_access.is_oa:true");
	if (parsed.flags.source) {
		const issn = parsed.flags.source.trim().match(ISSN_RE);
		filters.push(issn?.[1] ? `primary_location.source.issn:${issn[1].toUpperCase()}` : `primary_location.source.id:${normalizeEntityId(parsed.flags.source, "S")}`);
	}
	if (filters.length) url.searchParams.set("filter", filters.join(","));
	if (semantic && !parsed.text) throw new Error("OpenAlex anlamsal araması için sorgu metni gerekir.");
	const requestedSort = parsed.flags.sort ?? (params.sort === "pub_date" ? "pub_date" : "relevance");
	const sort = semantic ? undefined : sortParam(requestedSort, Boolean(parsed.text));
	if (sort) url.searchParams.set("sort", sort);
	if (!parsed.text && !filters.length) throw new Error("OpenAlex çalışma araması için metin veya süzgeç gerekir.");
	url.searchParams.set("per-page", String(limit));
	const result = await fetchJson(url, signal);
	const payload = recordValue(result.payload);
	const rows = arrayValue(payload.results).map((item) => normalizeOpenAlexWork(recordValue(item), booleanValue(parsed.flags.abstracts) === true));
	return withMeta({
		search: parsed.text,
		filters,
		sort: semantic ? "semantic" : requestedSort,
		totalCount: numberValue(recordValue(payload.meta).count) ?? rows.length,
		returned: rows.length,
		recordsTruncated: (numberValue(recordValue(payload.meta).count) ?? rows.length) > rows.length,
		anonymousBudgetWarning: openAlexApiKey() ? undefined : OPENALEX_API_KEY_HINT,
		results: rows,
	}, semantic ? "work-semantic-search" : "work-search", query, [result.endpoint], result.credentialStatus);
}
