import { normalizeArxivId, normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";
import { normalizeOrcidId } from "./science-database-orcid.js";

// Internet Archive Scholar / Fatcat v2 açık REST API'si (`scholar.archive.org/api/fatcat/v2`).
// Anahtar gerektirmez. `scholar.archive.org/search` HTML arayüzü bot doğrulaması arkasında
// olduğu için serbest metin kazımaz; bunun yerine kalıcı kimlik (DOI, PMID, PMCID, arXiv,
// ISBN-13, Wikidata QID, CORE ID, JSTOR, DBLP, DOAJ, HDL, ARK, Fatcat UUID), ORCID yazar
// ve ISSN-L dergi yayınları ile Wayback Machine'de korunmuş tam metin PDF adreslerini çözer.

export type IaScholarScienceDatabaseSource = "iascholar";

export type IaScholarSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
};

export const IASCHOLAR_API_BASE = "https://scholar.archive.org/api/fatcat/v2";
export const IASCHOLAR_DOCS = "https://scholar.archive.org/api/fatcat/v2/docs";
export const IASCHOLAR_MIN_GAP_MS = 350;

const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_ABSTRACT_CHARS = 1_500;
const MAX_AUTHORS = 12;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);

const FATCAT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSN_RE = /^\d{4}-\d{3}[\dX]$/i;
const PMCID_RE = /^PMC\d{4,}$/i;
const WIKIDATA_RE = /^Q\d{2,}$/i;
const ISBN13_RE = /^97[89]\d{10}$/;

const SUPPORTED_RELEASE_ID_TYPES = new Set([
	"doi",
	"pmid",
	"pmcid",
	"wikidata_qid",
	"core_id",
	"ark",
	"arxiv",
	"dblp",
	"doaj",
	"hdl",
	"isbn13",
	"jstor",
	"mag",
	"legacy_ident",
]);

const iaScholarPacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setIaScholarTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export type ParsedIaScholarQuery =
	| { idType: string; idValue: string; mode: "doi" | "id" }
	| { mode: "release"; releaseId: string }
	| { mode: "creator"; orcid: string }
	| { issnl: string; mode: "container" };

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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
	}
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function normalizeIssn(raw: string): string | undefined {
	const cleaned = raw.trim().replace(/^issnl?\s*:\s*/i, "").trim().toUpperCase();
	return ISSN_RE.test(cleaned) ? cleaned : undefined;
}

function normalizeIsbn13(raw: string): string | undefined {
	const digits = raw.replace(/[-\s]/g, "");
	return ISBN13_RE.test(digits) ? digits : undefined;
}

export function parseIaScholarQuery(rawQuery: string): ParsedIaScholarQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error(
			"Internet Archive Scholar (`iascholar`) için bir kalıcı kimlik (DOI, PMID, PMCID, arXiv, ISBN-13, Wikidata QID, CORE ID, ORCID veya ISSN) gerekir.",
		);
	}

	const releaseUrl = trimmed.match(/^https?:\/\/(?:scholar\.archive\.org\/api\/fatcat\/v2|fatcat\.wiki)\/release\/([0-9a-f-]{36})(?:[/?#].*)?$/i);
	if (releaseUrl?.[1] && FATCAT_UUID_RE.test(releaseUrl[1])) {
		return { mode: "release", releaseId: releaseUrl[1].toLowerCase() };
	}

	if (FATCAT_UUID_RE.test(trimmed)) {
		return { mode: "release", releaseId: trimmed.toLowerCase() };
	}

	const orcid = normalizeOrcidId(trimmed);
	if (orcid) return { mode: "creator", orcid };

	const issn = normalizeIssn(trimmed);
	if (issn && (/^issnl?\s*:/i.test(trimmed) || ISSN_RE.test(trimmed))) {
		return { mode: "container", issnl: issn };
	}

	const doi = normalizeDoi(trimmed);
	if (doi) return { mode: "doi", idType: "doi", idValue: doi };

	const prefixed = trimmed.match(/^([a-z0-9_]+)\s*:\s*(.+)$/i);
	if (prefixed?.[1] && prefixed[2]) {
		const rawKey = prefixed[1].toLowerCase();
		const val = prefixed[2].trim();
		if (rawKey === "release" || rawKey === "fatcat") {
			if (FATCAT_UUID_RE.test(val)) return { mode: "release", releaseId: val.toLowerCase() };
			return { mode: "id", idType: "legacy_ident", idValue: val };
		}
		const aliasMap: Record<string, string> = {
			wikidata: "wikidata_qid",
			qid: "wikidata_qid",
			core: "core_id",
			isbn: "isbn13",
			pmc: "pmcid",
			pubmed: "pmid",
		};
		const mappedType = aliasMap[rawKey] ?? rawKey;
		if (SUPPORTED_RELEASE_ID_TYPES.has(mappedType) && val) {
			if (mappedType === "pmcid") {
				const norm = val.toUpperCase().startsWith("PMC") ? val.toUpperCase() : `PMC${val}`;
				return { mode: "id", idType: "pmcid", idValue: norm };
			}
			if (mappedType === "doi") {
				const normDoi = normalizeDoi(val);
				if (!normDoi) {
					throw new Error(`Internet Archive Scholar için geçersiz DOI kimliği: "${val}".`);
				}
				return { mode: "doi", idType: "doi", idValue: normDoi };
			}
			if (mappedType === "isbn13") {
				const isbn = normalizeIsbn13(val);
				if (!isbn) {
					throw new Error(`Internet Archive Scholar için geçersiz ISBN-13 kimliği: "${val}".`);
				}
				return { mode: "id", idType: "isbn13", idValue: isbn };
			}
			if (mappedType === "arxiv") {
				const arxiv = normalizeArxivId(val);
				return { mode: "id", idType: "arxiv", idValue: arxiv ?? val };
			}
			return { mode: "id", idType: mappedType, idValue: val };
		}
	}

	if (PMCID_RE.test(trimmed)) {
		return { mode: "id", idType: "pmcid", idValue: trimmed.toUpperCase() };
	}
	if (WIKIDATA_RE.test(trimmed)) {
		return { mode: "id", idType: "wikidata_qid", idValue: trimmed.toUpperCase() };
	}
	const bareArxiv = normalizeArxivId(trimmed);
	if (bareArxiv) {
		return { mode: "id", idType: "arxiv", idValue: bareArxiv };
	}
	const bareIsbn13 = normalizeIsbn13(trimmed);
	if (bareIsbn13) {
		return { mode: "id", idType: "isbn13", idValue: bareIsbn13 };
	}

	throw new Error(
		"Internet Archive Scholar (`iascholar`) serbest metin araması desteklemez (`scholar.archive.org/search` bot doğrulaması arkasındadır). "
		+ "Bunun yerine DOI, `pmid:...`, `PMC...`, `arxiv:...`, `isbn13:...`, `wikidata:Q...`, `core_id:...`, `jstor:...`, `orcid:...` veya `issn:...` girin; "
		+ "konu araması için `core`, `openalex`, `semanticscholar` veya `openaire` kullanın.",
	);
}

async function fetchFatcatJson(
	url: URL,
	options: { allowNotFound?: boolean; signal?: AbortSignal } = {},
): Promise<{ notFound: boolean; payload: unknown }> {
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
		const outcome = await iaScholarPacer(IASCHOLAR_MIN_GAP_MS, async () => {
			if (options.signal?.aborted) {
				throw options.signal.reason instanceof Error
					? options.signal.reason
					: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
			}
			const controller = new AbortController();
			const onExternalAbort = () => controller.abort(options.signal?.reason);
			options.signal?.addEventListener("abort", onExternalAbort, { once: true });
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(url, {
					headers: { accept: "application/json", "user-agent": USER_AGENT },
					signal: controller.signal,
				});
				if (options.allowNotFound && response.status === 404) {
					await response.body?.cancel().catch(() => {});
					return { kind: "not_found" as const };
				}
				if (!response.ok) {
					const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
					await response.body?.cancel().catch(() => {});
					if (RETRY_STATUSES.has(response.status) && attempt + 1 < MAX_ATTEMPTS) {
						const waitMs = retryAfter ?? retryDelayMs * (attempt + 1);
						if (waitMs <= MAX_SERVER_RETRY_MS) {
							return { kind: "retry" as const, waitMs };
						}
					}
					throw new ScienceDatabaseRequestError(
						`Internet Archive Scholar (Fatcat v2) isteği başarısız: HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
						response.status,
						retryAfter,
					);
				}
				const text = await response.text();
				let parsed: unknown;
				try {
					parsed = JSON.parse(text) as unknown;
				} catch {
					throw new ScienceDatabaseRequestError(`Internet Archive Scholar (Fatcat v2) yanıtı geçerli JSON değil (HTTP ${response.status}).`, response.status);
				}
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					throw new ScienceDatabaseRequestError(`Internet Archive Scholar (Fatcat v2) beklenmeyen JSON kök yapısı döndürdü (HTTP ${response.status}).`, response.status);
				}
				return { kind: "ok" as const, payload: parsed };
			} catch (error) {
				if (options.signal?.aborted) throw error;
				if (isAbortError(error)) {
					throw new Error(`Internet Archive Scholar (Fatcat v2) isteği ${Math.round(timeoutMs / 1000)} saniye içinde yanıt vermedi.`);
				}
				throw error;
			} finally {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onExternalAbort);
			}
		});

		if (outcome.kind === "not_found") return { notFound: true, payload: undefined };
		if (outcome.kind === "ok") return { notFound: false, payload: outcome.payload };
		await sleepAbortable(outcome.waitMs, options.signal);
	}
	throw new Error("Internet Archive Scholar (Fatcat v2) yeniden denemelere rağmen yanıt vermedi.");
}

function extractExtIds(extidsRaw: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of arrayValue(extidsRaw)) {
		const row = recordValue(entry);
		const type = stringValue(row.id_type)?.toLowerCase();
		const value = stringValue(row.id_value);
		if (!type || !value || out[type]) continue;
		out[type] = value;
	}
	return out;
}

function extractAuthors(contribsRaw: unknown): string[] {
	const names: string[] = [];
	for (const entry of arrayValue(contribsRaw)) {
		const row = recordValue(entry);
		const role = stringValue(row.role)?.toLowerCase();
		if (role && role !== "author" && role !== "editor") continue;
		const fullName = cleanText(stringValue(row.raw_name))
			?? cleanText([stringValue(row.given_name), stringValue(row.surname)].filter(Boolean).join(" "));
		if (fullName && !names.includes(fullName)) names.push(fullName);
		if (names.length >= MAX_AUTHORS) break;
	}
	return names;
}

function extractAbstract(abstractsRaw: unknown, abstractChars: number): string | undefined {
	for (const entry of arrayValue(abstractsRaw)) {
		const row = recordValue(entry);
		const text = cleanText(stringValue(row.content));
		if (text) return truncateText(text, abstractChars);
	}
	return undefined;
}

type PreservedFileSummary = {
	mimetype?: string;
	sha256?: string;
	sizeBytes?: number;
	url?: string;
	waybackUrl?: string;
};

function extractPreservedFiles(filesPayload: unknown): {
	files: PreservedFileSummary[];
	pdfUrl?: string;
	waybackPdfUrl?: string;
} {
	const envelope = recordValue(filesPayload);
	const items = arrayValue(envelope.items);
	const files: PreservedFileSummary[] = [];
	let bestWaybackPdf: string | undefined;
	let bestDirectPdf: string | undefined;

	for (const item of items) {
		const file = recordValue(item);
		const mimetype = stringValue(file.mimetype);
		const isPdfMime = Boolean(mimetype && mimetype.toLowerCase().includes("pdf"));
		let waybackUrl: string | undefined;
		let directUrl: string | undefined;
		for (const u of arrayValue(file.urls)) {
			const urlObj = recordValue(u);
			const rel = stringValue(urlObj.rel)?.toLowerCase();
			const href = httpUrl(urlObj.url);
			if (!href) continue;
			if (!waybackUrl && (rel === "webarchive" || href.includes("web.archive.org/"))) {
				waybackUrl = href;
			} else if (!directUrl) {
				directUrl = href;
			}
		}
		const looksPdfUrl = (href?: string) => Boolean(href && /\.pdf(?:$|[?#])/i.test(href));
		if (isPdfMime || (!mimetype && looksPdfUrl(waybackUrl))) {
			if (!bestWaybackPdf && waybackUrl) bestWaybackPdf = waybackUrl;
		}
		if (isPdfMime || (!mimetype && looksPdfUrl(directUrl))) {
			if (!bestDirectPdf && directUrl) bestDirectPdf = directUrl;
		}
		if ((waybackUrl || directUrl) && files.length < 6) {
			files.push({
				...(mimetype ? { mimetype } : {}),
				...(stringValue(file.sha256) ? { sha256: stringValue(file.sha256) } : {}),
				...(numberValue(file.size_bytes) !== undefined ? { sizeBytes: numberValue(file.size_bytes) } : {}),
				...(waybackUrl ? { waybackUrl } : {}),
				...(directUrl ? { url: directUrl } : {}),
			});
		}
	}

	return {
		files,
		...(bestWaybackPdf ? { waybackPdfUrl: bestWaybackPdf } : {}),
		...(bestWaybackPdf || bestDirectPdf ? { pdfUrl: bestWaybackPdf ?? bestDirectPdf } : {}),
	};
}

function normalizeFatcatRelease(
	rawRelease: unknown,
	options: {
		abstractChars: number;
		container?: Record<string, unknown>;
		filesPayload?: unknown;
		lookupIdType?: string;
		lookupIdValue?: string;
	},
): Record<string, unknown> {
	const rel = recordValue(rawRelease);
	const id = stringValue(rel.id);
	const workId = stringValue(rel.work_id);
	const extids = extractExtIds(rel.extids);
	const doi = normalizeDoi(extids.doi);
	const arxivId = normalizeArxivId(extids.arxiv);
	const pmid = extids.pmid;
	const pmcid = extids.pmcid;
	const extra = recordValue(rel.extra);
	const container = options.container ? recordValue(options.container) : {};
	const venue = cleanText(stringValue(container.name)) ?? cleanText(stringValue(extra.container_name));
	const issnl = stringValue(container.issnl);
	const publisher = cleanText(stringValue(rel.publisher)) ?? cleanText(stringValue(container.publisher));
	const abstract = extractAbstract(rel.abstracts, options.abstractChars);
	const preserved = options.filesPayload ? extractPreservedFiles(options.filesPayload) : { files: [] };

	const fulltextIdType = options.lookupIdType ?? (doi ? "doi" : pmcid ? "pmcid" : pmid ? "pmid" : arxivId ? "arxiv" : undefined);
	const fulltextIdValue = options.lookupIdValue ?? (doi ?? pmcid ?? pmid ?? arxivId);
	const fulltextRedirectUrl = fulltextIdType && fulltextIdValue
		? `${IASCHOLAR_API_BASE}/release/lookup/fulltext?id_type=${encodeURIComponent(fulltextIdType)}&id_value=${encodeURIComponent(fulltextIdValue)}`
		: undefined;

	const url = doi
		? `https://doi.org/${doi}`
		: id
			? `${IASCHOLAR_API_BASE}/release/${encodeURIComponent(id)}`
			: undefined;

	const withdrawnStatus = stringValue(rel.withdrawn_status);

	return {
		...(id ? { id } : {}),
		...(workId ? { workId } : {}),
		title: cleanText(stringValue(rel.title)),
		...(cleanText(stringValue(rel.subtitle)) ? { subtitle: cleanText(stringValue(rel.subtitle)) } : {}),
		authors: extractAuthors(rel.contribs),
		...(numberValue(rel.release_year) !== undefined ? { year: numberValue(rel.release_year) } : {}),
		...(stringValue(rel.release_date) ? { releaseDate: stringValue(rel.release_date) } : {}),
		...(venue ? { venue } : {}),
		...(issnl ? { issnl } : {}),
		...(publisher ? { publisher } : {}),
		...(stringValue(rel.volume) ? { volume: stringValue(rel.volume) } : {}),
		...(stringValue(rel.issue) ? { issue: stringValue(rel.issue) } : {}),
		...(stringValue(rel.pages) ? { pages: stringValue(rel.pages) } : {}),
		...(stringValue(rel.release_type) ? { releaseType: stringValue(rel.release_type) } : {}),
		...(stringValue(rel.release_stage) ? { releaseStage: stringValue(rel.release_stage) } : {}),
		...(stringValue(rel.language) ? { language: stringValue(rel.language) } : {}),
		...(stringValue(rel.license_slug) ? { license: stringValue(rel.license_slug) } : {}),
		...(withdrawnStatus ? { withdrawnStatus } : {}),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(pmid ? { pmid } : {}),
		...(pmcid ? { pmcid } : {}),
		...(arxivId ? { arxivId } : {}),
		...(extids.wikidata_qid ? { wikidataQid: extids.wikidata_qid } : {}),
		...(extids.core_id ? { coreId: extids.core_id } : {}),
		...(extids.isbn13 ? { isbn13: extids.isbn13 } : {}),
		...(Object.keys(extids).length ? { extids } : {}),
		...(abstract ? { abstract } : {}),
		...(url ? { url } : {}),
		...(preserved.pdfUrl ? { pdfUrl: preserved.pdfUrl } : {}),
		...(preserved.waybackPdfUrl ? { waybackPdfUrl: preserved.waybackPdfUrl } : {}),
		...(fulltextRedirectUrl ? { fulltextRedirectUrl } : {}),
		...(preserved.files.length ? { files: preserved.files } : {}),
	};
}

export async function searchIaScholar(params: IaScholarSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseIaScholarQuery(params.query);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const endpoints: string[] = [];

	if (parsed.mode === "creator") {
		const limit = safeLimit(params.limit);
		const offset = safeOffset(params.offset);
		const lookupUrl = new URL(`${IASCHOLAR_API_BASE}/creator/lookup`);
		lookupUrl.searchParams.set("id_type", "orcid");
		lookupUrl.searchParams.set("id_value", parsed.orcid);
		endpoints.push(lookupUrl.toString());

		const creatorRes = await fetchFatcatJson(lookupUrl, { allowNotFound: true, signal: params.signal });
		if (creatorRes.notFound) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "iascholar",
				query: params.query,
				mode: "creator",
				requestedOrcid: parsed.orcid,
				totalCount: 0,
				returned: 0,
				offset,
				hasMore: false,
				results: [],
				not_found: [parsed.orcid],
				note: `Internet Archive Scholar (Fatcat v2) içinde ORCID "${parsed.orcid}" kaydı bulunamadı.`,
				provenance: { docs: IASCHOLAR_DOCS, endpoints },
			};
		}
		const creator = recordValue(creatorRes.payload);
		const creatorId = stringValue(creator.id);
		if (!creatorId) {
			throw new Error("Internet Archive Scholar yazar yanıtında geçerli bir kimlik bulunamadı.");
		}
		const releasesUrl = new URL(`${IASCHOLAR_API_BASE}/creator/${encodeURIComponent(creatorId)}/releases`);
		releasesUrl.searchParams.set("limit", String(limit));
		releasesUrl.searchParams.set("offset", String(offset));
		endpoints.push(releasesUrl.toString());

		const relRes = await fetchFatcatJson(releasesUrl, { signal: params.signal });
		const envelope = recordValue(relRes.payload);
		const items = arrayValue(envelope.items);
		const results = items.map((item) => normalizeFatcatRelease(item, { abstractChars }));
		const totalCount = numberValue(envelope.count) ?? results.length;
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "iascholar",
			query: params.query,
			mode: "creator",
			requestedOrcid: parsed.orcid,
			creator: {
				id: creatorId,
				displayName: cleanText(stringValue(creator.display_name)),
				orcid: parsed.orcid,
			},
			totalCount,
			returned: results.length,
			offset,
			hasMore: totalCount > offset + results.length,
			results,
			provenance: { docs: IASCHOLAR_DOCS, endpoints },
		};
	}

	if (parsed.mode === "container") {
		const limit = safeLimit(params.limit);
		const offset = safeOffset(params.offset);
		const lookupUrl = new URL(`${IASCHOLAR_API_BASE}/container/lookup`);
		lookupUrl.searchParams.set("id_type", "issnl");
		lookupUrl.searchParams.set("id_value", parsed.issnl);
		endpoints.push(lookupUrl.toString());

		const containerRes = await fetchFatcatJson(lookupUrl, { allowNotFound: true, signal: params.signal });
		if (containerRes.notFound) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source: "iascholar",
				query: params.query,
				mode: "container",
				requestedIssnl: parsed.issnl,
				totalCount: 0,
				returned: 0,
				offset,
				hasMore: false,
				results: [],
				not_found: [parsed.issnl],
				note: `Internet Archive Scholar (Fatcat v2) içinde ISSN-L "${parsed.issnl}" dergi/yayın yeri bulunamadı.`,
				provenance: { docs: IASCHOLAR_DOCS, endpoints },
			};
		}
		const container = recordValue(containerRes.payload);
		const containerId = stringValue(container.id);
		if (!containerId) {
			throw new Error("Internet Archive Scholar yayın yeri yanıtında geçerli bir kimlik bulunamadı.");
		}
		const releasesUrl = new URL(`${IASCHOLAR_API_BASE}/container/${encodeURIComponent(containerId)}/releases`);
		releasesUrl.searchParams.set("limit", String(limit));
		releasesUrl.searchParams.set("offset", String(offset));
		endpoints.push(releasesUrl.toString());

		const relRes = await fetchFatcatJson(releasesUrl, { signal: params.signal });
		const envelope = recordValue(relRes.payload);
		const items = arrayValue(envelope.items);
		const results = items.map((item) => normalizeFatcatRelease(item, { abstractChars, container }));
		const totalCount = numberValue(envelope.count) ?? results.length;
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "iascholar",
			query: params.query,
			mode: "container",
			requestedIssnl: parsed.issnl,
			container: {
				id: containerId,
				name: cleanText(stringValue(container.name)),
				issnl: stringValue(container.issnl) ?? parsed.issnl,
				publisher: cleanText(stringValue(container.publisher)),
			},
			totalCount,
			returned: results.length,
			offset,
			hasMore: totalCount > offset + results.length,
			results,
			provenance: { docs: IASCHOLAR_DOCS, endpoints },
		};
	}

	// Tekil yayın kimlik çözümü (DOI / PMID / PMCID / arXiv / ISBN-13 / Wikidata / Fatcat UUID)
	const lookupUrl = parsed.mode === "release"
		? new URL(`${IASCHOLAR_API_BASE}/release/${encodeURIComponent(parsed.releaseId)}`)
		: new URL(`${IASCHOLAR_API_BASE}/release/lookup`);
	if (parsed.mode !== "release") {
		lookupUrl.searchParams.set("id_type", parsed.idType);
		lookupUrl.searchParams.set("id_value", parsed.idValue);
	}
	endpoints.push(lookupUrl.toString());

	const releaseRes = await fetchFatcatJson(lookupUrl, { allowNotFound: true, signal: params.signal });
	const requestedKey = parsed.mode === "release" ? parsed.releaseId : parsed.idValue;
	if (releaseRes.notFound) {
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "iascholar",
			query: params.query,
			mode: parsed.mode === "doi" ? "doi" : "id",
			...(parsed.mode === "doi" ? { requestedDoi: parsed.idValue } : { requestedId: requestedKey }),
			totalCount: 0,
			returned: 0,
			results: [],
			not_found: [requestedKey],
			note: `Internet Archive Scholar (Fatcat v2) bu kimlik (${requestedKey}) için kayıt döndürmedi.`,
			provenance: { docs: IASCHOLAR_DOCS, endpoints },
		};
	}

	const release = recordValue(releaseRes.payload);
	const releaseId = stringValue(release.id);
	const containerId = stringValue(release.container_id);

	let filesPayload: unknown;
	let containerPayload: Record<string, unknown> | undefined;

	if (releaseId) {
		const filesUrl = new URL(`${IASCHOLAR_API_BASE}/release/${encodeURIComponent(releaseId)}/files`);
		filesUrl.searchParams.set("limit", "10");
		endpoints.push(filesUrl.toString());

		const containerUrl = containerId
			? new URL(`${IASCHOLAR_API_BASE}/release/${encodeURIComponent(releaseId)}/container`)
			: undefined;
		if (containerUrl) endpoints.push(containerUrl.toString());

		const [filesRes, containerRes] = await Promise.allSettled([
			fetchFatcatJson(filesUrl, { allowNotFound: true, signal: params.signal }),
			containerUrl ? fetchFatcatJson(containerUrl, { allowNotFound: true, signal: params.signal }) : Promise.resolve(undefined),
		]);
		if (params.signal?.aborted) {
			throw params.signal.reason instanceof Error
				? params.signal.reason
				: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
		}
		if (filesRes.status === "fulfilled" && !filesRes.value.notFound) {
			filesPayload = filesRes.value.payload;
		}
		if (containerRes.status === "fulfilled" && containerRes.value && !containerRes.value.notFound) {
			containerPayload = recordValue(containerRes.value.payload);
		}
	}

	const normalized = normalizeFatcatRelease(release, {
		abstractChars,
		container: containerPayload,
		filesPayload,
		...(parsed.mode !== "release" ? { lookupIdType: parsed.idType, lookupIdValue: parsed.idValue } : {}),
	});

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "iascholar",
		query: params.query,
		mode: parsed.mode === "doi" ? "doi" : "id",
		...(parsed.mode === "doi" ? { requestedDoi: parsed.idValue } : { requestedId: requestedKey }),
		totalCount: 1,
		returned: 1,
		results: [normalized],
		provenance: { docs: IASCHOLAR_DOCS, endpoints },
	};
}
