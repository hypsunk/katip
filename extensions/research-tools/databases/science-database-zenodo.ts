import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, currentAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import { mapWithConcurrency } from "./database-utils.js";
import { createStartPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { dbFetch, parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

// Zenodo REST API: açık veri kümeleri, araştırma yazılımları, teknik raporlar,
// ön baskılar ve makaleler. Anonim çağrılarda `size` tavanı 25, token ile 100'dür.
export type ZenodoScienceDatabaseSource = "zenodo";

export type ZenodoSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const ZENODO_RECORDS_URL = "https://zenodo.org/api/records";
export const ZENODO_DOCS = "https://developers.zenodo.org/";
export const ZENODO_MIN_GAP_MS = 2_100;

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const MAX_ANON_PAGE_SIZE = 25;
const MAX_AUTH_PAGE_SIZE = 100;
const ABSTRACT_CHARS = 700;
const MAX_AUTHORS = 12;
const DEFAULT_RETRY_MS = 1_500;
const MAX_RETRY_MS = 5_000;

const zenodoPacer = createStartPacer();

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	return Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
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

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function httpUrl(value: unknown): string | undefined {
	const raw = stringValue(value);
	return raw && /^https?:\/\//i.test(raw) ? raw : undefined;
}

function escapeLuceneQuoted(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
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

function safeAbstractChars(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return ABSTRACT_CHARS;
	return Math.max(0, Math.floor(value));
}

function decodeNumericEntities(text: string): string {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : _match;
		})
		.replace(/&#(\d+);/g, (_match, dec: string) => {
			const code = Number(dec);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : _match;
		});
}

function cleanHtml(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = decodeNumericEntities(stripXmlTagsPreservingInequalities(raw)).replace(/\s+/g, " ").trim();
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

function yearFromDate(value: string | undefined): number | undefined {
	const match = value?.match(/^(\d{4})\b/);
	if (!match) return undefined;
	const year = Number.parseInt(match[1]!, 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

export function zenodoRecordId(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const prefixed = trimmed.match(/^zenodo:\s*(\d+)$/i);
	if (prefixed?.[1]) return prefixed[1];
	const urlMatch = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?zenodo\.org\/records?\/(\d+)\/?$/i);
	if (urlMatch?.[1]) return urlMatch[1];
	return undefined;
}

function parseZenodoQuery(raw: string): {
	query: string;
	resourceType?: string;
	yearFrom?: string;
	yearTo?: string;
} {
	let query = raw.trim();
	let resourceType: string | undefined;
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	query = query.replace(/\btype=([a-z_-]+)\b/gi, (_match, value: string) => {
		resourceType = value.toLowerCase();
		return " ";
	});
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		if (kind.toLowerCase() === "from") yearFrom = year;
		else yearTo = year;
		return " ";
	});
	if (yearFrom && yearTo && Number(yearFrom) > Number(yearTo)) {
		throw new Error(`Zenodo geçersiz yıl aralığı: year_from (${yearFrom}) year_to (${yearTo}) değerinden büyük olamaz.`);
	}
	return {
		query: query.replace(/\s+/g, " ").trim(),
		...(resourceType ? { resourceType } : {}),
		...(yearFrom ? { yearFrom } : {}),
		...(yearTo ? { yearTo } : {}),
	};
}

function isPdfFile(key: string | undefined, selfUrl: string): boolean {
	if (key && key.toLowerCase().endsWith(".pdf")) return true;
	try {
		const path = new URL(selfUrl).pathname.toLowerCase();
		return path.endsWith(".pdf") || /\.pdf\/content$/i.test(path);
	} catch {
		return /\.pdf(?:$|\?|\/content)/i.test(selfUrl);
	}
}

function wrapQueryForFilter(query: string): string {
	const trimmed = query.trim();
	const chars: string[] = [];
	const openStack: number[] = [];
	let inQuote = false;
	let escaped = false;
	for (let i = 0; i < trimmed.length; i += 1) {
		const ch = trimmed[i]!;
		if (escaped) { escaped = false; chars.push(ch); continue; }
		if (ch === "\\") { escaped = true; chars.push(ch); continue; }
		if (ch === '"') { inQuote = !inQuote; chars.push(ch); continue; }
		if (!inQuote) {
			if (ch === "(") { openStack.push(chars.length); chars.push(ch); continue; }
			if (ch === ")") {
				if (openStack.length === 0) continue;
				openStack.pop();
			}
		}
		chars.push(ch);
	}
	if (inQuote) {
		if (escaped) chars.push("\\");
		chars.push('"');
	}
	while (openStack.length > 0) {
		const idx = openStack.pop()!;
		const hasContent = chars.slice(idx + 1).some((c) => !/\s/.test(c));
		if (hasContent) chars.push(")");
		else chars[idx] = "";
	}
	const balanced = chars.join("").trim();
	if (/^[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*$/u.test(balanced) && !/^(?:and|or|not|to)$/i.test(balanced)) {
		return balanced;
	}
	if (balanced.startsWith("(") && balanced.endsWith(")")) {
		let depth = 0;
		let quoted = false;
		let esc = false;
		let outerWrapsAll = true;
		for (let i = 0; i < balanced.length; i += 1) {
			const ch = balanced[i]!;
			if (esc) { esc = false; continue; }
			if (ch === "\\") { esc = true; continue; }
			if (ch === '"') { quoted = !quoted; continue; }
			if (quoted) continue;
			if (ch === "(") depth += 1;
			else if (ch === ")") {
				depth -= 1;
				if ((depth === 0 && i < balanced.length - 1) || depth < 0) { outerWrapsAll = false; break; }
			}
		}
		if (outerWrapsAll && depth === 0 && !quoted) return balanced;
	}
	return `(${balanced})`;
}

function normalizeZenodoRecord(item: unknown, abstractChars: number): Record<string, unknown> {
	const rec = recordValue(item);
	const meta = recordValue(rec.metadata);
	const links = recordValue(rec.links);
	const id = stringValue(rec.id) ?? (typeof rec.id === "number" && Number.isFinite(rec.id) ? String(rec.id) : undefined);
	const title = stringValue(meta.title);
	if (!id && !title) return {};

	const doi = normalizeDoi(rec.doi) ?? normalizeDoi(rec.doi_url) ?? normalizeDoi(meta.doi);
	const conceptDoi = normalizeDoi(rec.conceptdoi);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;

	const authors = arrayValue(meta.creators)
		.map((entry) => stringValue(recordValue(entry).name))
		.filter((name): name is string => name !== undefined)
		.slice(0, MAX_AUTHORS);

	const publicationDate = stringValue(meta.publication_date) ?? stringValue(rec.created);
	const year = yearFromDate(publicationDate);
	const abstract = truncate(cleanHtml(stringValue(meta.description)), abstractChars);
	const url = httpUrl(links.self_html)
		?? httpUrl(links.html)
		?? httpUrl(rec.doi_url)
		?? (id ? `https://zenodo.org/records/${encodeURIComponent(id)}` : undefined);

	const fileUrls: string[] = [];
	const pdfUrls: string[] = [];
	for (const entry of arrayValue(rec.files)) {
		const file = recordValue(entry);
		const fileLinks = recordValue(file.links);
		const selfUrl = stringValue(fileLinks.self) ?? stringValue(fileLinks.download);
		if (!selfUrl || !/^https?:\/\//i.test(selfUrl)) continue;
		if (!fileUrls.includes(selfUrl)) fileUrls.push(selfUrl);
		if (isPdfFile(stringValue(file.key), selfUrl) && !pdfUrls.includes(selfUrl)) {
			pdfUrls.push(selfUrl);
		}
	}
	const pdfUrl = pdfUrls[0];

	const resourceType = recordValue(meta.resource_type);
	const type = stringValue(resourceType.type) ?? stringValue(resourceType.title);
	const venue = stringValue(recordValue(meta.journal).title) ?? "Zenodo";
	const accessRight = stringValue(meta.access_right)?.toLowerCase();
	const licenseId = stringValue(recordValue(meta.license).id);

	return {
		...(id ? { id: `zenodo:${id}`, zenodoId: id } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		venue,
		...(type ? { type } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(url ? { url } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls } : {}),
		...(abstract ? { abstract } : {}),
		...(accessRight ? { oaStatus: accessRight, isOpenAccess: accessRight === "open" } : {}),
		...(licenseId ? { license: licenseId } : {}),
		...(conceptDoi || fileUrls.length || id
			? {
				extra: {
					...(id ? { zenodoId: id } : {}),
					...(conceptDoi ? { conceptdoi: conceptDoi, conceptDoi } : {}),
					...(fileUrls.length ? { fileUrls } : {}),
				},
			}
			: {}),
	};
}

async function fetchZenodoJson(
	url: URL,
	allowNotFound: boolean,
	signal?: AbortSignal,
	prefetchedToken?: string | null,
): Promise<{ status: number; payload?: Record<string, unknown> }> {
	if (signal?.aborted) throw abortError(signal);
	const token = prefetchedToken === undefined ? readDatabaseEnv("ZENODO_TOKEN") : (prefetchedToken ?? undefined);
	const headers: Record<string, string> = {
		accept: "application/json",
		"user-agent": "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)",
	};
	if (token) headers.authorization = `Bearer ${token}`;

	const callerSignal = currentAdapterSignal(signal);
	for (let attempt = 0; ; attempt += 1) {
		if (callerSignal?.aborted) throw abortError(callerSignal);
		let retryMs: number | undefined;
		const outcome = await zenodoPacer(ZENODO_MIN_GAP_MS, async () => {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
			const effectiveSignal = combineAdapterSignal(controller.signal, callerSignal);
			try {
				const response = await dbFetch(url, {
					headers,
					signal: effectiveSignal,
				});
				if (allowNotFound && response.status === 404) {
					await response.body?.cancel();
					return { status: 404 } as { status: number; payload?: Record<string, unknown> };
				}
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
							`Zenodo hız sınırı aşıldı (HTTP 429); yaklaşık ${Math.ceil(wait / 1000)} saniye sonra yeniden deneyin.`,
							429,
							wait,
						);
					}
					throw new ScienceDatabaseRequestError(
						`Zenodo isteği başarısız: ${response.status} ${response.statusText}`,
						response.status,
						retryAfterMs,
					);
				}
				const text = await response.text();
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const trimmed = text.trimStart();
				if (contentType.includes("html") || trimmed.startsWith("<")) {
					throw new ScienceDatabaseRequestError(
						`Zenodo JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
						response.status,
					);
				}
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					throw new ScienceDatabaseRequestError("Zenodo geçerli JSON döndürmedi.", response.status);
				}
				return { status: response.status, payload: recordValue(parsed) };
			} finally {
				clearTimeout(timeout);
			}
		});
		if (outcome !== undefined) return outcome;
		if (retryMs !== undefined) await sleep(retryMs, callerSignal);
	}
}

export function isZenodoScienceDatabaseSource(source: string): source is ZenodoScienceDatabaseSource {
	return source === "zenodo";
}

export async function searchZenodo(params: ZenodoSearchParams): Promise<Record<string, unknown>> {
	const raw = params.query.trim();
	if (!raw) throw new Error("Zenodo araması için boş olmayan bir sorgu, DOI veya kayıt kimliği gerekir.");
	const limit = safeLimit(params.limit);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	const recordId = zenodoRecordId(raw);
	if (recordId) {
		const url = new URL(`${ZENODO_RECORDS_URL}/${encodeURIComponent(recordId)}`);
		const fetched = await fetchZenodoJson(url, true, params.signal);
		if (fetched.status === 404) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "zenodo",
				mode: "record",
				query: raw,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [raw],
				note: "Bu Zenodo kayıt kimliği bulunamadı.",
				provenance: { docs: ZENODO_DOCS, endpoints: [url.toString()] },
			};
		}
		const row = normalizeZenodoRecord(fetched.payload, abstractChars);
		const results = Object.keys(row).length ? [row] : [];
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "zenodo",
			mode: "record",
			query: raw,
			totalCount: results.length,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [raw], note: "Bu Zenodo kaydı çözümlenemedi." }),
			provenance: { docs: ZENODO_DOCS, endpoints: [url.toString()] },
		};
	}

	const doi = normalizeDoi(raw);
	if (doi) {
		const url = new URL(ZENODO_RECORDS_URL);
		url.searchParams.set("q", `doi:"${escapeLuceneQuoted(doi)}"`);
		url.searchParams.set("size", String(Math.min(limit, 10)));
		const fetched = await fetchZenodoJson(url, false, params.signal);
		const hits = recordValue(fetched.payload?.hits);
		const results = arrayValue(hits.hits)
			.map((item) => normalizeZenodoRecord(item, abstractChars))
			.filter((row) => {
				if (!Object.keys(row).length) return false;
				const extra = recordValue(row.extra);
				return row.doi === doi || extra.conceptDoi === doi;
			})
			.slice(0, limit);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "zenodo",
			mode: "doi",
			query: doi,
			doi,
			totalCount: results.length,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [doi], note: "Bu DOI Zenodo kayıtlarında bulunamadı." }),
			provenance: { docs: ZENODO_DOCS, endpoints: [url.toString()] },
		};
	}

	const parsed = parseZenodoQuery(raw);
	if (!parsed.query) throw new Error("Zenodo araması için aranacak bir konu, başlık veya anahtar sözcük girin.");
	const token = readDatabaseEnv("ZENODO_TOKEN") ?? null;
	const hasToken = Boolean(token);
	const pageSize = Math.min(limit, hasToken ? MAX_AUTH_PAGE_SIZE : MAX_ANON_PAGE_SIZE);
	const maxPages = Math.min(4, Math.ceil(limit / pageSize));
	const hasDateFilter = Boolean(parsed.yearFrom || parsed.yearTo);
	const baseQuery = hasDateFilter ? wrapQueryForFilter(parsed.query) : parsed.query;
	const dateFilter = hasDateFilter
		? ` AND publication_date:[${parsed.yearFrom ?? "1900"}-01-01 TO ${parsed.yearTo ?? "2100"}-12-31]`
		: "";
	const upstreamQuery = `${baseQuery}${dateFilter}`;
	const upstreamSort = sort === "pub_date" ? "newest" : "bestmatch";

	const buildPageUrl = (page: number): URL => {
		const url = new URL(ZENODO_RECORDS_URL);
		url.searchParams.set("q", upstreamQuery);
		url.searchParams.set("sort", upstreamSort);
		url.searchParams.set("size", String(pageSize));
		url.searchParams.set("page", String(page));
		if (parsed.resourceType) url.searchParams.set("type", parsed.resourceType);
		return url;
	};

	const endpoints: string[] = [];
	const results: Record<string, unknown>[] = [];
	const firstUrl = buildPageUrl(1);
	const firstFetched = await fetchZenodoJson(firstUrl, false, params.signal, token);
	endpoints.push(firstUrl.toString());
	const firstHits = recordValue(firstFetched.payload?.hits);
	const totalCount = numberValue(firstHits.total) ?? numberValue(recordValue(firstHits.total).value);
	const firstPageHits = arrayValue(firstHits.hits);
	for (const item of firstPageHits) {
		const normalized = normalizeZenodoRecord(item, abstractChars);
		if (Object.keys(normalized).length > 0) results.push(normalized);
		if (results.length >= limit) break;
	}
	if (results.length < limit && firstPageHits.length >= pageSize && maxPages > 1) {
		const maxAvailable = totalCount !== undefined ? Math.min(maxPages, Math.ceil(totalCount / pageSize)) : maxPages;
		const extraPages: number[] = [];
		for (let p = 2; p <= maxAvailable; p += 1) extraPages.push(p);
		const extraFetched = await mapWithConcurrency(extraPages, 3, async (page): Promise<
			| { ok: true; url: string; hits: unknown[] }
			| { ok: false; error: unknown }
		> => {
			const url = buildPageUrl(page);
			try {
				const fetched = await fetchZenodoJson(url, false, params.signal, token);
				return { ok: true, url: url.toString(), hits: arrayValue(recordValue(fetched.payload?.hits).hits) };
			} catch (error) {
				return { ok: false, error };
			}
		});
		for (const pageData of extraFetched) {
			if (!pageData.ok) throw pageData.error;
			endpoints.push(pageData.url);
			for (const item of pageData.hits) {
				const normalized = normalizeZenodoRecord(item, abstractChars);
				if (Object.keys(normalized).length > 0) results.push(normalized);
				if (results.length >= limit) break;
			}
			if (results.length >= limit || pageData.hits.length < pageSize) break;
		}
	}

	const finalResults = results.slice(0, limit);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "zenodo",
		mode: "search",
		query: parsed.query,
		sort,
		totalCount: totalCount ?? finalResults.length,
		returned: finalResults.length,
		results: finalResults,
		...(finalResults.length ? {} : { not_found: [parsed.query], note: "Zenodo bu sorgu için kayıt döndürmedi." }),
		provenance: { docs: ZENODO_DOCS, endpoints },
	};
}
