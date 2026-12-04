import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { createRequestPacer } from "./request-pacer.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";

// ChemRxiv — Cambridge Open Engage Public API v1.
// Kimya ön baskı sunucusu; anahtar gerektirmez, DOI (`10.26434/...`) ve konu
// araması destekler. Yayınlanmış sürüm DOI'si (`vor.vorDoi`), PDF bağlantısı
// (`asset.original.url`) ve yazar ORCID bilgileri normalize edilir.
export type ChemRxivScienceDatabaseSource = "chemrxiv";

export type ChemRxivSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

type ChemRxivAuthorProfile = {
	name: string;
	orcid?: string;
};

type ParsedChemRxivQuery =
	| { doi: string; mode: "doi" }
	| { itemId: string; mode: "id" }
	| {
		dateFrom?: string;
		dateTo?: string;
		mode: "search";
		query: string;
	};

export const CHEMRXIV_API_BASE = "https://chemrxiv.org/engage/chemrxiv/public-api/v1";
export const CHEMRXIV_ITEMS_URL = `${CHEMRXIV_API_BASE}/items`;
export const CHEMRXIV_DOCS = "https://chemrxiv.org/engage/chemrxiv/public-api/documentation";
export const CHEMRXIV_MIN_GAP_MS = 400;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const ABSTRACT_CHARS = 700;
const MAX_AUTHORS = 25;
const DEFAULT_RETRY_MS = 1_500;
const MAX_RETRY_MS = 5_000;
const ORCID_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;

const chemRxivPacer = createRequestPacer();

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

export function chemRxivDoi(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const stripped = trimmed.replace(/^chemrxiv(?:_doi)?\s*:\s*/i, "").trim();
	return normalizeDoi(stripped);
}

export function chemRxivItemId(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const prefixed = trimmed.match(/^chemrxiv(?:_id)?:\s*([a-f0-9]{16,32})$/i);
	if (prefixed?.[1]) return prefixed[1].toLowerCase();
	const urlMatch = trimmed.match(/^https?:\/\/chemrxiv\.org\/engage\/chemrxiv\/article-details\/([a-f0-9]{16,32})(?:[/?#].*)?$/i);
	if (urlMatch?.[1]) return urlMatch[1].toLowerCase();
	return undefined;
}

function parseChemRxivQuery(raw: string): ParsedChemRxivQuery {
	const trimmed = raw.trim();
	if (!trimmed) throw new Error("ChemRxiv araması için boş olmayan bir sorgu veya DOI gerekir.");
	const doi = chemRxivDoi(trimmed);
	if (doi) return { mode: "doi", doi };
	const itemId = chemRxivItemId(trimmed);
	if (itemId) return { mode: "id", itemId };

	let dateFrom: string | undefined;
	let dateTo: string | undefined;
	let query = trimmed
		.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
			if (kind.toLowerCase() === "from") dateFrom = `${year}-01-01T00:00:00.000Z`;
			else dateTo = `${year}-12-31T23:59:59.999Z`;
			return " ";
		})
		.replace(/\bdate_(from|to)=(\d{4}-\d{2}-\d{2})\b/gi, (_match, kind: string, isoDate: string) => {
			if (kind.toLowerCase() === "from") dateFrom = `${isoDate}T00:00:00.000Z`;
			else dateTo = `${isoDate}T23:59:59.999Z`;
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (dateFrom && dateTo && dateFrom > dateTo) {
		throw new Error("ChemRxiv aramasında başlangıç tarihi bitiş tarihinden sonra olamaz.");
	}
	if (!query) throw new Error("ChemRxiv araması için konu veya başlık sorgusu girin.");
	return {
		mode: "search",
		query,
		...(dateFrom ? { dateFrom } : {}),
		...(dateTo ? { dateTo } : {}),
	};
}

function extractChemRxivAuthors(rawAuthors: unknown): { authors: string[]; authorProfiles: ChemRxivAuthorProfile[] } {
	const authors: string[] = [];
	const authorProfiles: ChemRxivAuthorProfile[] = [];
	for (const entry of arrayValue(rawAuthors)) {
		if (authors.length >= MAX_AUTHORS) break;
		const rec = recordValue(entry);
		const name = [stringValue(rec.firstName), stringValue(rec.lastName)].filter(Boolean).join(" ")
			|| stringValue(rec.fullName)
			|| stringValue(rec.name);
		if (!name) continue;
		const orcid = normalizeOrcid(rec.orcid);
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

function normalizeChemRxivItem(raw: unknown, abstractChars: number): Record<string, unknown> {
	const wrapper = recordValue(raw);
	const item = Object.keys(recordValue(wrapper.item)).length ? recordValue(wrapper.item) : wrapper;
	const rawId = stringValue(item.id);
	const doi = normalizeDoi(item.doi);
	const title = cleanText(stringValue(item.title));
	if (!rawId && !doi && !title) return {};

	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const { authors, authorProfiles } = extractChemRxivAuthors(item.authors);
	const publicationDate = stringValue(item.publishedDate) ?? stringValue(item.statusDate) ?? stringValue(item.submittedDate);
	const year = yearFromIso(publicationDate);
	const vor = recordValue(item.vor);
	const vorDoi = normalizeDoi(vor.vorDoi);
	const publishedVersionDoi = vorDoi && vorDoi !== doi ? vorDoi : undefined;
	const asset = recordValue(item.asset);
	const originalAsset = recordValue(asset.original);
	const pdfUrl = httpUrl(originalAsset.url);
	const url = httpUrl(item.url)
		?? (rawId ? `https://chemrxiv.org/engage/chemrxiv/article-details/${encodeURIComponent(rawId)}` : undefined)
		?? doiUrl;
	const abstract = truncate(cleanText(stringValue(item.abstract)), abstractChars);
	const licenseObj = recordValue(item.license);
	const license = stringValue(item.license) ?? stringValue(licenseObj.name) ?? stringValue(licenseObj.url);
	const version = stringValue(item.version);
	const categories = arrayValue(item.categories)
		.map((cat) => stringValue(recordValue(cat).name) ?? stringValue(cat))
		.filter((v): v is string => v !== undefined);
	const keywords = arrayValue(item.keywords).map(stringValue).filter((v): v is string => v !== undefined);
	const extra: Record<string, unknown> = {
		...(version ? { version } : {}),
		...(categories.length ? { categories } : {}),
		...(keywords.length ? { keywords } : {}),
	};

	return {
		...(rawId ? { id: `chemrxiv:${rawId}`, chemrxivId: rawId } : doi ? { id: `chemrxiv:${doi}` } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(title ? { title } : {}),
		authors,
		...(authorProfiles.length ? { authorProfiles } : {}),
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		venue: "ChemRxiv",
		type: "preprint",
		isPreprint: true,
		...(publishedVersionDoi ? { publishedVersionDoi } : {}),
		...(url ? { url } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls: [pdfUrl] } : {}),
		...(abstract ? { abstract } : {}),
		isOpenAccess: true,
		oaStatus: "preprint",
		...(license ? { license } : {}),
		...(Object.keys(extra).length ? { extra } : {}),
	};
}

function isCloudflareChallenge(status: number, headers: Headers, body: string): boolean {
	if (headers.get("cf-mitigated")?.toLowerCase() === "challenge") return true;
	if (status !== 403 && status !== 503) return false;
	const lower = body.toLowerCase();
	return (
		lower.includes("just a moment...") ||
		lower.includes("cf-chl") ||
		lower.includes("/cdn-cgi/challenge-platform") ||
		lower.includes("cloudflare")
	);
}

function chemRxivBlockedEnvelope(query: string, mode: string, endpoint: string, reason: string): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "chemrxiv",
		mode,
		query,
		blocked: true,
		status: "blocked",
		totalCount: 0,
		returned: 0,
		results: [],
		note: `ChemRxiv otomatik erişimi engelledi (${reason}); tarayıcı dışı API erişimi geçici olarak kapalı.`,
		provenance: { docs: CHEMRXIV_DOCS, endpoints: [endpoint] },
	};
}

async function fetchChemRxivJson(
	url: URL,
	allowNotFound: boolean,
	signal?: AbortSignal,
): Promise<{ payload?: Record<string, unknown>; status: number; blocked?: true; blockedReason?: string }> {
	if (signal?.aborted) throw abortError(signal);
	const headers: Record<string, string> = {
		accept: "application/json",
		"user-agent": USER_AGENT,
	};

	for (let attempt = 0; ; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		let retryMs: number | undefined;
		const response = await chemRxivPacer(CHEMRXIV_MIN_GAP_MS, () => fetch(url, {
			headers,
			signal: requestSignal(signal, REQUEST_TIMEOUT_MS),
		}));
		if (allowNotFound && response.status === 404) {
			await response.body?.cancel();
			return { status: 404 };
		}
		if (!response.ok) {
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
			const shouldReadBody = response.status === 403 || response.status === 503;
			const errText = shouldReadBody ? await response.text().catch(() => "") : "";
			if (!shouldReadBody) await response.body?.cancel().catch(() => {});
			if (isCloudflareChallenge(response.status, response.headers, errText)) {
				return { status: response.status, blocked: true, blockedReason: `HTTP ${response.status} Cloudflare bot doğrulaması` };
			}
			if (response.status === 429 && attempt === 0) {
				const wait = retryAfterMs ?? DEFAULT_RETRY_MS;
				if (wait <= MAX_RETRY_MS) {
					retryMs = wait;
				} else {
					throw new ScienceDatabaseRequestError(
						`ChemRxiv hız sınırı aşıldı (HTTP 429); yaklaşık ${Math.ceil(wait / 1000)} saniye sonra yeniden deneyin.`,
						429,
						wait,
					);
				}
			} else {
				throw new ScienceDatabaseRequestError(
					`ChemRxiv isteği başarısız: ${response.status} ${response.statusText}`,
					response.status,
					retryAfterMs,
				);
			}
		} else {
			const text = await response.text();
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const trimmed = text.trimStart();
			if (contentType.includes("html") || trimmed.startsWith("<")) {
				if (isCloudflareChallenge(403, response.headers, text)) {
					return { status: response.status, blocked: true, blockedReason: `HTTP ${response.status} Cloudflare bot doğrulaması` };
				}
				throw new ScienceDatabaseRequestError(
					`ChemRxiv JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
					response.status,
				);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new ScienceDatabaseRequestError("ChemRxiv geçerli JSON döndürmedi.", response.status);
			}
			return { status: response.status, payload: recordValue(parsed) };
		}
		if (retryMs !== undefined) await sleep(retryMs, signal);
	}
}

export function isChemRxivScienceDatabaseSource(source: string): source is ChemRxivScienceDatabaseSource {
	return source === "chemrxiv";
}

export async function searchChemRxiv(params: ChemRxivSearchParams): Promise<Record<string, unknown>> {
	const raw = params.query.trim();
	const parsed = parseChemRxivQuery(raw);
	const limit = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	if (parsed.mode === "doi" || parsed.mode === "id") {
		const url = parsed.mode === "doi"
			? new URL(`${CHEMRXIV_ITEMS_URL}/doi/${doiPath(parsed.doi)}`)
			: new URL(`${CHEMRXIV_ITEMS_URL}/${encodeURIComponent(parsed.itemId)}`);
		const fetched = await fetchChemRxivJson(url, true, params.signal);
		if (fetched.blocked) return chemRxivBlockedEnvelope(raw, parsed.mode, url.toString(), fetched.blockedReason ?? "HTTP 403");
		if (fetched.status === 404) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "chemrxiv",
				mode: parsed.mode,
				query: raw,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [raw],
				note: "Bu ChemRxiv DOI veya ön baskı kaydı bulunamadı.",
				provenance: { docs: CHEMRXIV_DOCS, endpoints: [url.toString()] },
			};
		}
		const row = normalizeChemRxivItem(fetched.payload, abstractChars);
		const results = Object.keys(row).length ? [row] : [];
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "chemrxiv",
			mode: parsed.mode,
			query: raw,
			totalCount: results.length,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [raw], note: "Bu ChemRxiv ön baskı kaydı çözümlenemedi." }),
			provenance: { docs: CHEMRXIV_DOCS, endpoints: [url.toString()] },
		};
	}

	const url = new URL(CHEMRXIV_ITEMS_URL);
	url.searchParams.set("term", parsed.query);
	url.searchParams.set("limit", String(limit));
	url.searchParams.set("skip", String(offset));
	url.searchParams.set("sort", sort === "pub_date" ? "PUBLISHED_DATE_DESC" : "RELEVANT_DESC");
	if (parsed.dateFrom) url.searchParams.set("searchDateFrom", parsed.dateFrom);
	if (parsed.dateTo) url.searchParams.set("searchDateTo", parsed.dateTo);

	const fetched = await fetchChemRxivJson(url, false, params.signal);
	if (fetched.blocked) return chemRxivBlockedEnvelope(parsed.query, "search", url.toString(), fetched.blockedReason ?? "HTTP 403");
	const payload = fetched.payload ?? {};
	const hits = arrayValue(payload.itemHits);
	const results = hits
		.map((hit) => normalizeChemRxivItem(hit, abstractChars))
		.filter((row) => Object.keys(row).length > 0)
		.slice(0, limit);
	const totalCount = numberValue(payload.totalCount) ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "chemrxiv",
		mode: "search",
		query: parsed.query,
		sort,
		offset,
		totalCount,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [parsed.query], note: "ChemRxiv bu sorgu için kayıt döndürmedi." }),
		provenance: { docs: CHEMRXIV_DOCS, endpoints: [url.toString()] },
	};
}
