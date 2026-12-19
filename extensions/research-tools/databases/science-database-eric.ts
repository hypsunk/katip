import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, currentAdapterSignal } from "./adapter-signal.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

// ERIC (Education Resources Information Center, IES / U.S. Dept. of Education):
// eğitim bilimleri için açık API. Doğrudan ED/EJ kimlik sorgusu, konu araması,
// hakem durumu (peerreviewed) ve tam metin PDF türetimi (e_fulltextauth) desteklenir.
export type EricScienceDatabaseSource = "eric";

export type EricSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const ERIC_API_URL = "https://api.ies.ed.gov/eric/";
export const ERIC_WEB_BASE = "https://eric.ed.gov/?id=";
export const ERIC_PDF_BASE = "https://files.eric.ed.gov/fulltext/";
export const ERIC_DOCS = "https://eric.ed.gov/?api";
export const ERIC_MIN_GAP_MS = 400;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MAX_AUTHORS = 12;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);

const ericPacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setEricTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

type ParsedEricQuery =
	| { ericId: string; mode: "id" }
	| {
		fulltextOnly?: boolean;
		mode: "search";
		peerReviewed?: boolean;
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

function stringList(value: unknown): string[] {
	const rawItems = Array.isArray(value) ? value : value !== undefined ? [value] : [];
	const result: string[] = [];
	for (const entry of rawItems) {
		const text = stringValue(entry);
		if (text && !result.includes(text)) result.push(text);
	}
	return result;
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
	return Math.max(0, Math.min(Math.floor(value), 20_000));
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = decodeNumericEntities(stripXmlTagsPreservingInequalities(raw)).replace(/\s+/g, " ").trim();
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

function validYear(value: unknown): number | undefined {
	const num = numberValue(value);
	const maxYear = new Date().getUTCFullYear() + 2;
	if (num !== undefined && Number.isInteger(num) && num >= 1500 && num <= maxYear) return num;
	const match = stringValue(value)?.match(/^(\d{4})\b/);
	if (!match?.[1]) return undefined;
	const parsed = Number.parseInt(match[1], 10);
	return parsed >= 1500 && parsed <= maxYear ? parsed : undefined;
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

function parsePeerReviewed(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	const raw = stringValue(value)?.toUpperCase();
	if (raw === "T" || raw === "TRUE" || raw === "1") return true;
	if (raw === "F" || raw === "FALSE" || raw === "0") return false;
	return undefined;
}

function parseFulltextAuth(value: unknown): boolean | undefined {
	if (value === 1 || value === "1" || value === true) return true;
	if (value === 0 || value === "0" || value === false) return false;
	return undefined;
}

function extractEricDoi(doc: Record<string, unknown>): string | undefined {
	const direct = normalizeDoi(doc.doi);
	if (direct) return direct;
	const rawUrl = stringValue(doc.url);
	if (!rawUrl) return undefined;
	const fromUrl = normalizeDoi(rawUrl);
	if (fromUrl) return fromUrl;
	const match = rawUrl.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)(10\.\d{4,9}\/[^\s"'<>]+)/i);
	return match?.[1] ? normalizeDoi(match[1]) : undefined;
}

export function parseEricId(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const direct = trimmed.match(/^(?:(?:eric(?:_id)?|id)\s*:\s*)?((?:ED|EJ)\d{6,8})$/i);
	if (direct?.[1]) return direct[1].toUpperCase();
	const webUrl = trimmed.match(/^https?:\/\/(?:www\.)?eric\.ed\.gov\/?\?(?:[^#]*&)?id=((?:ED|EJ)\d{6,8})(?:[&#].*)?$/i);
	if (webUrl?.[1]) return webUrl[1].toUpperCase();
	const pdfUrl = trimmed.match(/^https?:\/\/files\.eric\.ed\.gov\/fulltext\/((?:ED|EJ)\d{6,8})\.pdf(?:[?#].*)?$/i);
	if (pdfUrl?.[1]) return pdfUrl[1].toUpperCase();
	return undefined;
}

function parseEricQuery(rawQuery: string): ParsedEricQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("ERIC araması için boş olmayan bir sorgu veya ERIC kimliği (ED/EJ) gerekir.");
	}
	const ericId = parseEricId(trimmed);
	if (ericId) return { ericId, mode: "id" };

	let peerReviewed: boolean | undefined;
	let fulltextOnly: boolean | undefined;
	let yearFrom: string | undefined;
	let yearTo: string | undefined;

	const searchText = trimmed
		.replace(/(?:^|\s)(peer_reviewed|fulltext|year_from|year_to)=([^\s]+)/gi, (_match, rawKey: string, rawVal: string) => {
			const key = rawKey.toLowerCase();
			const val = rawVal.trim().toLowerCase();
			if (key === "peer_reviewed" && (val === "true" || val === "false")) {
				peerReviewed = val === "true";
			} else if (key === "fulltext" && (val === "true" || val === "false")) {
				fulltextOnly = val === "true";
			} else if (key === "year_from" && /^\d{4}$/.test(val)) {
				yearFrom = val;
			} else if (key === "year_to" && /^\d{4}$/.test(val)) {
				yearTo = val;
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (yearFrom && yearTo && Number(yearFrom) > Number(yearTo)) {
		throw new Error("ERIC aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!searchText) {
		throw new Error("ERIC araması için aranacak bir konu, başlık veya anahtar sözcük girin.");
	}
	return {
		mode: "search",
		searchText,
		...(peerReviewed !== undefined ? { peerReviewed } : {}),
		...(fulltextOnly !== undefined ? { fulltextOnly } : {}),
		...(yearFrom ? { yearFrom } : {}),
		...(yearTo ? { yearTo } : {}),
	};
}

function normalizeEricDoc(rawDoc: unknown, abstractChars: number): Record<string, unknown> {
	const doc = recordValue(rawDoc);
	const rawId = stringValue(doc.id);
	const ericId = rawId ? (parseEricId(rawId) ?? rawId.toUpperCase()) : undefined;
	const title = cleanText(stringValue(doc.title));
	if (!ericId && !title) return {};

	const authors = stringList(doc.author).slice(0, MAX_AUTHORS);
	const year = validYear(doc.publicationdateyear);
	const venue = cleanText(stringValue(doc.source) ?? stringList(doc.source)[0]);
	const publisher = cleanText(stringValue(doc.publisher));
	const abstract = truncateText(cleanText(stringValue(doc.description)), abstractChars);
	const subjects = stringList(doc.subject);
	const publicationType = stringList(doc.publicationtype);
	const peerReviewed = parsePeerReviewed(doc.peerreviewed);
	const fulltextAuth = parseFulltextAuth(doc.e_fulltextauth);
	const doi = extractEricDoi(doc);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const externalUrl = httpUrl(doc.url);
	const url = ericId ? `${ERIC_WEB_BASE}${encodeURIComponent(ericId)}` : (externalUrl ?? doiUrl);
	const pdfUrl = fulltextAuth === true && ericId ? `${ERIC_PDF_BASE}${encodeURIComponent(ericId)}.pdf` : undefined;
	const language = stringList(doc.language)[0];
	const issn = stringList(doc.issn)[0];

	return {
		...(ericId ? { id: ericId, ericId } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(venue ? { venue } : {}),
		...(publisher ? { publisher } : {}),
		...(abstract ? { abstract } : {}),
		...(url ? { url } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls: [pdfUrl], isOpenAccess: true, oaStatus: "open" } : {}),
		...(fulltextAuth === false ? { isOpenAccess: false } : {}),
		...(peerReviewed !== undefined ? { peerReviewed } : {}),
		...(subjects.length ? { subjects } : {}),
		...(publicationType.length ? { publicationType, type: publicationType[0] } : {}),
		...(language ? { language } : {}),
		...(issn ? { issn } : {}),
		...(externalUrl && externalUrl !== url ? { extra: { externalUrl } } : {}),
	};
}

async function fetchEricJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const callerSignal = currentAdapterSignal(signal);
	let lastError: unknown;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		let retryable = false;
		let waitMs = retryDelayMs;
		const parsed = await ericPacer(ERIC_MIN_GAP_MS, async () => {
			const controller = new AbortController();
			const effectiveSignal = combineAdapterSignal(controller.signal, callerSignal);
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(url, {
					headers: { accept: "application/json", "user-agent": USER_AGENT },
					signal: effectiveSignal,
				});
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				if (!response.ok) {
					await response.body?.cancel().catch(() => {});
					lastError = new ScienceDatabaseRequestError(
						`ERIC isteği başarısız: ${response.status} ${response.statusText}`.trim(),
						response.status,
						retryAfterMs,
					);
					waitMs = retryAfterMs ?? retryDelayMs;
					retryable = !effectiveSignal.aborted && RETRY_STATUSES.has(response.status) && attempt < MAX_ATTEMPTS && waitMs <= MAX_SERVER_RETRY_MS;
					return undefined;
				}
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const text = await response.text();
				const trimmed = text.trimStart();
				if (contentType.includes("html") || trimmed.startsWith("<")) {
					throw new ScienceDatabaseRequestError("ERIC JSON yerine HTML yanıtı döndürdü.", response.status);
				}
				if (!trimmed) {
					throw new ScienceDatabaseRequestError("ERIC boş yanıt döndürdü.", response.status);
				}
				let body: unknown;
				try {
					body = JSON.parse(trimmed);
				} catch {
					throw new ScienceDatabaseRequestError("ERIC yanıtı geçerli JSON değil.", response.status);
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					throw new ScienceDatabaseRequestError("ERIC beklenmeyen JSON kök yapısı döndürdü.", response.status);
				}
				return body as Record<string, unknown>;
			} finally {
				clearTimeout(timer);
			}
		});
		if (parsed !== undefined) return parsed;
		if (!retryable || callerSignal?.aborted) break;
		await sleep(waitMs, callerSignal);
	}
	throw lastError;
}

export function isEricScienceDatabaseSource(source: string): source is EricScienceDatabaseSource {
	return source === "eric";
}

export async function searchEric(params: EricSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseEricQuery(params.query);
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	const url = new URL(ERIC_API_URL);
	url.searchParams.set("format", "json");

	if (parsed.mode === "id") {
		url.searchParams.set("search", `id:${parsed.ericId}`);
		url.searchParams.set("rows", "1");
		url.searchParams.set("start", "0");
	} else {
		const filters: string[] = [];
		if (parsed.peerReviewed !== undefined) {
			filters.push(`peerreviewed:${parsed.peerReviewed ? "T" : "F"}`);
		}
		if (parsed.fulltextOnly !== undefined) {
			filters.push(`e_fulltextauth:${parsed.fulltextOnly ? "1" : "0"}`);
		}
		if (parsed.yearFrom || parsed.yearTo) {
			filters.push(`publicationdateyear:[${parsed.yearFrom ?? "*"} TO ${parsed.yearTo ?? "*"}]`);
		}
		const base = filters.length ? wrapQueryForFilter(parsed.searchText) : parsed.searchText;
		url.searchParams.set("search", [base, ...filters].join(" AND "));
		url.searchParams.set("rows", String(limit));
		url.searchParams.set("start", String(offset));
		if (sort === "pub_date") {
			url.searchParams.set("sort", "publicationdateyear desc");
		}
	}

	const payload = await fetchEricJson(url, params.signal);
	const responseObj = recordValue(payload.response);
	if (!Array.isArray(responseObj.docs)) {
		throw new ScienceDatabaseRequestError("ERIC yanıtı beklenen response.docs yapısını içermiyor.", 200);
	}

	const results = arrayValue(responseObj.docs)
		.map((doc) => normalizeEricDoc(doc, abstractChars))
		.filter((row) => Object.keys(row).length > 0)
		.slice(0, parsed.mode === "id" ? 1 : limit);

	const numFound = numberValue(responseObj.numFound);
	const totalCount = parsed.mode === "id" ? results.length : (numFound ?? results.length);
	const queryLabel = parsed.mode === "id" ? parsed.ericId : parsed.searchText;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "eric",
		mode: parsed.mode,
		query: queryLabel,
		...(parsed.mode === "id" ? { ericId: parsed.ericId } : {}),
		sort,
		totalCount,
		returned: results.length,
		results,
		...(results.length
			? {}
			: {
				not_found: [queryLabel],
				note: parsed.mode === "id" ? "Bu ERIC kimliği bulunamadı." : "ERIC bu sorgu için kayıt döndürmedi.",
			}),
		provenance: {
			docs: ERIC_DOCS,
			endpoints: [url.toString()],
		},
	};
}
