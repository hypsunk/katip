// DOI → arXiv kimlik çözümü.
//
// arXiv yalnız kimlikle makale getirir; yayıncı DOI'si arXiv'in kendi kimlik
// uzayında değildir. DOI'yi konu metni gibi arXiv'e göndermek sessiz çöp üretir,
// bu yüzden DOI dalı konu yedeğinden ÖNCE ayrılır ve çözüm açıkça raporlanır.
import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import {
	dbFetch,
	fetchSemanticScholar,
	isSemanticScholarCoolingDown,
	postSemanticScholar,
	requestSignal,
	ScienceDatabaseRequestError,
	SEMANTIC_SCHOLAR_BASE,
	type SemanticScholarRetryOptions,
} from "./science-database-http.js";

// arXiv kimlik biçimi (science-database-arxiv.ts ile aynı); `vN` sürümü korunur.
const ARXIV_ID_PATTERN = /^(\d{4}\.\d{4,5}|[a-z][a-z-]*(\.[A-Za-z-]+)?\/\d{7})(v\d+)?$/i;
const DOI_INPUT_PATTERN = /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.)/i;
const ARXIV_DOI_PATTERN = /^10\.48550\/arxiv\.(.+)$/i;
const ARXIV_URL_PATTERN = /^https?:\/\/(?:export\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+)/i;
const ARXIV_OAI_PATTERN = /oai:arxiv\.org:([^?#\s]+)/i;
const SEMANTICSCHOLAR_DOCS = "https://api.semanticscholar.org/api-docs/graph";
const OPENALEX_WORKS_BASE = "https://api.openalex.org/works";
const CROSSREF_WORKS_BASE = "https://api.crossref.org/works";
export const OPENALEX_ARXIV_SOURCE_ID = "https://openalex.org/S4306400194";
export const OPENALEX_ARXIV_BATCH_SIZE = 50;
const FALLBACK_TIMEOUT_MS = 15_000;

export type ArxivDoiResolutionParams = { query: string; signal?: AbortSignal };

/** arXiv kaydını getirir; arXiv ulaşılamazsa mevcut Semantic Scholar yedeğini kullanır. */
export type ArxivFetcher = (query: string) => Promise<Record<string, unknown>>;

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function cleanArxivCandidate(raw: string): string | undefined {
	let decoded = raw.trim();
	try {
		decoded = decodeURIComponent(decoded);
	} catch {
		/* bozuk yüzde kodlaması ham bırakılır */
	}
	const stripped = decoded
		.replace(/^arxiv:\s*/i, "")
		.replace(/\/+$/, "")
		.replace(/\.(?:pdf|html?)$/i, "")
		.replace(/\/+$/, "")
		.trim();
	return ARXIV_ID_PATTERN.test(stripped) ? stripped.replace(/V(\d+)$/, "v$1") : undefined;
}

/** URL veya `10.48550/arXiv.<id>` DOI dizesinden geçerli arXiv kimliğini çıkarır. */
export function extractArxivIdFromUrl(rawUrl: unknown): string | undefined {
	const value = stringValue(rawUrl);
	if (!value) return undefined;
	const urlMatch = ARXIV_URL_PATTERN.exec(value)?.[1];
	if (urlMatch) {
		const id = cleanArxivCandidate(urlMatch);
		if (id) return id;
	}
	const doi = normalizeDoi(value);
	const doiArxiv = doi ? ARXIV_DOI_PATTERN.exec(doi)?.[1] : undefined;
	if (doiArxiv) return cleanArxivCandidate(doiArxiv);
	return undefined;
}

function extractArxivIdFromOpenAlexLocation(location: unknown, arxivSourceOnly: boolean): string | undefined {
	const loc = recordValue(location);
	const sourceId = stringValue(recordValue(loc.source).id);
	const isArxivSource = sourceId?.toLowerCase() === OPENALEX_ARXIV_SOURCE_ID.toLowerCase();
	if (arxivSourceOnly && !isArxivSource) return undefined;
	const fromUrls = extractArxivIdFromUrl(loc.landing_page_url) ?? extractArxivIdFromUrl(loc.pdf_url);
	if (fromUrls) return fromUrls;
	if (isArxivSource) {
		const locId = stringValue(loc.id);
		const oai = locId ? ARXIV_OAI_PATTERN.exec(locId)?.[1] : undefined;
		if (oai) return cleanArxivCandidate(oai);
		if (locId) return extractArxivIdFromUrl(locId);
	}
	return undefined;
}

/** OpenAlex `work` nesnesinden (`locations`, `best_oa_location`, `primary_location`, `ids`, `doi`) arXiv kimliği çıkarır. */
export function extractArxivIdFromOpenAlexWork(work: unknown): string | undefined {
	const obj = recordValue(work);
	const ids = recordValue(obj.ids);
	const directArxiv = stringValue(ids.arxiv);
	if (directArxiv) {
		const id = extractArxivIdFromUrl(directArxiv) ?? cleanArxivCandidate(directArxiv);
		if (id) return id;
	}
	const locations = [
		...arrayValue(obj.locations),
		...(obj.best_oa_location ? [obj.best_oa_location] : []),
		...(obj.primary_location ? [obj.primary_location] : []),
	];
	for (const loc of locations) {
		const id = extractArxivIdFromOpenAlexLocation(loc, true);
		if (id) return id;
	}
	for (const loc of locations) {
		const id = extractArxivIdFromOpenAlexLocation(loc, false);
		if (id) return id;
	}
	return (
		extractArxivIdFromUrl(obj.doi) ??
		extractArxivIdFromUrl(ids.doi) ??
		extractArxivIdFromUrl(recordValue(obj.open_access).oa_url)
	);
}

/** Kaydın mevcut `openAccessPdf` / `oaLandingUrl` / `url` alanlarından arXiv kimliğini ön-çıkarır. */
export function extractArxivIdFromRecord(record: {
	url?: string | null;
	openAccessPdf?: string | null;
	oaLandingUrl?: string | null;
}): string | undefined {
	return (
		extractArxivIdFromUrl(record.openAccessPdf) ??
		extractArxivIdFromUrl(record.oaLandingUrl) ??
		extractArxivIdFromUrl(record.url)
	);
}

function politeAuthConfig(): { apiKey: string; mailto: string; userAgent: string; scrub: (text: string) => string } {
	const apiKey = readDatabaseEnv("OPENALEX_API_KEY") ?? "";
	const mailto =
		readDatabaseEnv("OPENALEX_MAILTO") ??
		readDatabaseEnv("CROSSREF_MAILTO") ??
		readDatabaseEnv("UNPAYWALL_EMAIL") ??
		readDatabaseEnv("NCBI_EMAIL") ??
		"";
	const userAgent = mailto
		? `katip-science-database-search/1.0 (https://github.com/hypsunk/katip; mailto:${mailto})`
		: "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";
	const secrets = [apiKey, mailto].filter(Boolean);
	const scrub = (text: string): string =>
		secrets.reduce((acc, s) => acc.replaceAll(s, "[redacted]").replaceAll(encodeURIComponent(s), "[redacted]"), text);
	return { apiKey, mailto, userAgent, scrub };
}

function extractArxivIdFromCrossrefMessage(message: unknown): string | undefined {
	const msg = recordValue(message);
	const relation = recordValue(msg.relation);
	for (const entry of arrayValue(relation["has-preprint"])) {
		const rel = recordValue(entry);
		const idType = stringValue(rel["id-type"])?.toLowerCase();
		const idVal = stringValue(rel.id);
		if (!idVal) continue;
		if (idType === "arxiv") {
			const id = cleanArxivCandidate(idVal);
			if (id) return id;
		}
		const fromUrlOrDoi = extractArxivIdFromUrl(idVal);
		if (fromUrlOrDoi) return fromUrlOrDoi;
	}
	return undefined;
}

async function resolveSingleDoiFallback(
	doi: string,
	signal?: AbortSignal,
): Promise<{ arxivId: string; method: "openalex" | "crossref"; endpoint: string } | undefined> {
	if (signal?.aborted) return undefined;
	const { apiKey, mailto, userAgent, scrub } = politeAuthConfig();
	const oaUrl = new URL(`${OPENALEX_WORKS_BASE}/https://doi.org/${encodeURIComponent(doi)}`);
	oaUrl.searchParams.set("select", "doi,ids,locations");
	if (apiKey) oaUrl.searchParams.set("api_key", apiKey);
	if (mailto) oaUrl.searchParams.set("mailto", mailto);
	try {
		const res = await dbFetch(oaUrl, {
			headers: { accept: "application/json", "user-agent": userAgent },
			signal: requestSignal(signal, FALLBACK_TIMEOUT_MS),
		});
		if (res.ok) {
			const work = recordValue(await res.json());
			const workDoi = normalizeDoi(work.doi ?? recordValue(work.ids).doi);
			if (!workDoi || workDoi === doi) {
				const arxivId = extractArxivIdFromOpenAlexWork(work);
				if (arxivId) return { arxivId, method: "openalex", endpoint: scrub(oaUrl.toString()) };
			}
		} else {
			await res.body?.cancel().catch(() => {});
		}
	} catch (error) {
		if (signal?.aborted) throw error;
	}

	if (signal?.aborted) return undefined;
	const crUrl = new URL(`${CROSSREF_WORKS_BASE}/${encodeURIComponent(doi)}`);
	if (mailto) crUrl.searchParams.set("mailto", mailto);
	try {
		const res = await dbFetch(crUrl, {
			headers: { accept: "application/json", "user-agent": userAgent },
			signal: requestSignal(signal, FALLBACK_TIMEOUT_MS),
		});
		if (res.ok) {
			const body = recordValue(await res.json());
			const msg = recordValue(body.message);
			const msgDoi = normalizeDoi(msg.DOI);
			if (!msgDoi || msgDoi === doi) {
				const arxivId = extractArxivIdFromCrossrefMessage(msg);
				if (arxivId) return { arxivId, method: "crossref", endpoint: scrub(crUrl.toString()) };
			}
		} else {
			await res.body?.cancel().catch(() => {});
		}
	} catch (error) {
		if (signal?.aborted) throw error;
	}
	return undefined;
}

const TRANSIENT_NETWORK_CODE_RE = /^(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/i;

function isTransientS2BatchError(error: unknown): boolean {
	if (error instanceof ScienceDatabaseRequestError) {
		return error.status === 429 || error.status === 403 || error.status >= 500;
	}
	if (!(error instanceof Error)) return false;
	if (error.name === "TimeoutError" || error.name === "AbortError") return true;
	if (/istek zaman aşımı/iu.test(error.message)) return true;
	if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) return true;
	const cause = (error as { cause?: unknown }).cause;
	if (cause && typeof cause === "object" && "code" in cause) {
		const code = (cause as { code?: unknown }).code;
		if (typeof code === "string" && TRANSIENT_NETWORK_CODE_RE.test(code)) return true;
	}
	return false;
}

function normalizeCheckedDoiSet(checked?: ReadonlySet<string>): Set<string> | undefined {
	if (!checked || checked.size === 0) return undefined;
	const out = new Set<string>();
	for (const raw of checked) {
		const norm = normalizeDoi(raw) ?? raw.trim().toLowerCase();
		if (norm) out.add(norm);
	}
	return out.size > 0 ? out : undefined;
}

async function resolveDoisViaOpenAlexBatch(
	dois: string[],
	s2ErrorMessage: string,
	results: Map<string, ArxivBatchLookupEntry>,
	signal?: AbortSignal,
	openAlexCheckedDois?: ReadonlySet<string>,
): Promise<void> {
	const checkedSet = normalizeCheckedDoiSet(openAlexCheckedDois);
	const toFetch: string[] = [];
	for (const doi of dois) {
		if (checkedSet?.has(doi)) {
			results.set(doi, { status: "not_found", method: "openalex-batch", fallbackFrom: "semanticscholar-batch" });
		} else {
			toFetch.push(doi);
		}
	}
	if (toFetch.length === 0) return;

	const { apiKey, mailto, userAgent, scrub } = politeAuthConfig();
	for (let offset = 0; offset < toFetch.length; offset += OPENALEX_ARXIV_BATCH_SIZE) {
		const chunk = toFetch.slice(offset, offset + OPENALEX_ARXIV_BATCH_SIZE);
		if (signal?.aborted) {
			const msg = signal.reason instanceof Error ? signal.reason.message : "İşlem iptal edildi.";
			for (const doi of toFetch.slice(offset)) {
				results.set(doi, { status: "error", method: "semanticscholar-batch", error: msg });
			}
			return;
		}
		const oaUrl = new URL(OPENALEX_WORKS_BASE);
		oaUrl.searchParams.set("filter", `doi:${chunk.map((d) => `https://doi.org/${d}`).join("|")}`);
		oaUrl.searchParams.set("per-page", String(Math.min(OPENALEX_ARXIV_BATCH_SIZE, Math.max(chunk.length, 10))));
		oaUrl.searchParams.set("select", "doi,ids,locations");
		if (apiKey) oaUrl.searchParams.set("api_key", apiKey);
		if (mailto) oaUrl.searchParams.set("mailto", mailto);
		const chunkSet = new Set(chunk);
		const returnedDois = new Set<string>();
		let oaErrNote: string | undefined;
		try {
			const res = await dbFetch(oaUrl, {
				headers: { accept: "application/json", "user-agent": userAgent },
				signal: requestSignal(signal, FALLBACK_TIMEOUT_MS),
			});
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				oaErrNote = `OpenAlex HTTP ${res.status}`;
			} else {
				const payload = recordValue(await res.json());
				if (!Array.isArray(payload.results)) {
					oaErrNote = "OpenAlex geçersiz yanıt biçimi";
				} else {
					for (const rawWork of payload.results) {
						const work = recordValue(rawWork);
						const workDoi = normalizeDoi(work.doi ?? recordValue(work.ids).doi);
						if (!workDoi || !chunkSet.has(workDoi)) continue;
						returnedDois.add(workDoi);
						const arxivId = extractArxivIdFromOpenAlexWork(work);
						if (arxivId) {
							results.set(workDoi, { status: "found", arxivId, method: "openalex-batch" });
						}
					}
				}
			}
		} catch (error) {
			if (signal?.aborted) {
				const msg = signal.reason instanceof Error ? signal.reason.message : "İşlem iptal edildi.";
				for (const doi of toFetch.slice(offset)) {
					results.set(doi, { status: "error", method: "semanticscholar-batch", error: msg });
				}
				return;
			}
			oaErrNote = scrub(error instanceof Error ? error.message : String(error)).slice(0, 120);
		}
		const unresolvedError = oaErrNote
			? `${s2ErrorMessage} (OpenAlex yedek hatası: ${oaErrNote})`
			: `${s2ErrorMessage} (OpenAlex yedek sorgusunda kayıt bulunamadı)`;
		for (const doi of chunk) {
			if (results.has(doi)) continue;
			if (!oaErrNote && returnedDois.has(doi)) {
				results.set(doi, { status: "not_found", method: "openalex-batch", fallbackFrom: "semanticscholar-batch" });
			} else {
				results.set(doi, { status: "error", method: "semanticscholar-batch", error: unresolvedError });
			}
		}
	}
}

// DOI niyeti taşıyan girdi bozuk olsa bile konu aramasına düşmemeli: yanlış
// makaleyi "bulamamak" sessiz bir hatadır, doğrulama hatası değildir.
export function doiIntent(query: string): string | undefined {
	const trimmed = query.trim();
	if (/\s/.test(trimmed) || !DOI_INPUT_PATTERN.test(trimmed)) return undefined;
	const doi = normalizeDoi(trimmed);
	if (!doi) {
		throw new Error(`Geçersiz DOI: "${trimmed}". DOI biçimi 10.<kayıt>/<sonek> olmalı; arXiv kaynağı verilen DOI'yi önce arXiv kimliğine çözer.`);
	}
	return doi;
}

// DOI→arXiv eşlemesi bulunamadı. arXiv'de sürüm olmadığı kanıtlanmış değildir:
// yalnız bu servis bir eşleme döndürmedi.
function arxivDoiNotFound(query: string, doi: string, endpoint: string, note: string): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "arxiv",
		mode: "doi",
		query,
		returned: 0,
		results: [],
		not_found: [doi],
		note,
		resolution: { doi, method: "semanticscholar" },
		provenance: { docs: SEMANTICSCHOLAR_DOCS, endpoints: [endpoint] },
	};
}

// arXiv getirmesinin kendi kökenini (arXiv ya da Semantic Scholar yedeği) korur;
// makbuz sahte arXiv başarısı yazmaz.
function withArxivResolution(
	fetched: Record<string, unknown>,
	query: string,
	resolution: Record<string, unknown>,
	resolverEndpoint: string | undefined,
): Record<string, unknown> {
	const provenance = recordValue(fetched.provenance);
	const endpoints = arrayValue(provenance.endpoints).map(String);
	return {
		...fetched,
		mode: "doi",
		query,
		resolution,
		provenance: {
			...provenance,
			endpoints: resolverEndpoint ? [resolverEndpoint, ...endpoints] : endpoints,
		},
	};
}

export async function resolveArxivDoi(
	params: ArxivDoiResolutionParams,
	doi: string,
	fetchArxiv: ArxivFetcher,
): Promise<Record<string, unknown>> {
	const query = params.query;
	const ownDoi = ARXIV_DOI_PATTERN.exec(doi)?.[1];
	if (ownDoi) {
		if (!ARXIV_ID_PATTERN.test(ownDoi)) {
			throw new Error(`arXiv DOI'sinden geçerli bir arXiv kimliği çıkmadı: "${doi}". DOI'yi ve sürüm ekini kontrol edin.`);
		}
		// 10.48550/arXiv.<id> kendi kimliğini taşır: ağ çağrısı gerekmez, açıkça
		// verilen sürüm (vN) istekte korunur.
		const fetched = await fetchArxiv(ownDoi);
		return withArxivResolution(fetched, query, { doi, arxivId: ownDoi, method: "arxiv-doi" }, undefined);
	}
	// DOI path bileşenidir: `?` ve `#` DOI'nin parçası olabilir, sorgu ayırıcısı değil.
	const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/DOI:${encodeURIComponent(doi)}`);
	url.searchParams.set("fields", "externalIds");
	if (params.signal?.aborted) {
		throw params.signal.reason instanceof Error
			? params.signal.reason
			: Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
	}
	let payload: Record<string, unknown>;
	if (isSemanticScholarCoolingDown()) {
		const fallback = await resolveSingleDoiFallback(doi, params.signal);
		if (fallback) {
			const fetched = await fetchArxiv(fallback.arxivId);
			return withArxivResolution(
				fetched,
				query,
				{ doi, arxivId: fallback.arxivId, method: fallback.method, fallbackFrom: "semanticscholar" },
				fallback.endpoint,
			);
		}
		throw new ScienceDatabaseRequestError(
			"Semantic Scholar hız sınırı soğuma süresinde (HTTP 429); OpenAlex ve Crossref yedeklerinde arXiv eşlemesi bulunamadı.",
			429,
		);
	}
	try {
		payload = recordValue(await fetchSemanticScholar(url, params.signal));
	} catch (error) {
		if (error instanceof ScienceDatabaseRequestError && error.status === 404) {
			return arxivDoiNotFound(query, doi, url.toString(), "DOI→arXiv eşlemesi bulunamadı; arXiv sürümü yokluğu kanıtlanmadı.");
		}
		if (error instanceof ScienceDatabaseRequestError && error.status === 429 && !params.signal?.aborted) {
			const fallback = await resolveSingleDoiFallback(doi, params.signal);
			if (fallback) {
				const fetched = await fetchArxiv(fallback.arxivId);
				return withArxivResolution(
					fetched,
					query,
					{ doi, arxivId: fallback.arxivId, method: fallback.method, fallbackFrom: "semanticscholar" },
					fallback.endpoint,
				);
			}
		}
		// 403/429/5xx/timeout hata olarak kalır: eşleme yokluğu gibi görünmez.
		throw error;
	}
	const externalIds = recordValue(payload.externalIds);
	const resolvedDoi = normalizeDoi(stringValue(externalIds.DOI));
	if (resolvedDoi && resolvedDoi !== doi) {
		throw new Error(`Semantic Scholar DOI eşlemesi istenen DOI ile çelişiyor (istenen ${doi}, dönen ${resolvedDoi}).`);
	}
	const arxivId = stringValue(externalIds.ArXiv);
	if (!arxivId) {
		return arxivDoiNotFound(query, doi, url.toString(), "DOI→arXiv eşlemesi bulunamadı; arXiv sürümü yokluğu kanıtlanmadı.");
	}
	if (!ARXIV_ID_PATTERN.test(arxivId)) {
		return arxivDoiNotFound(
			query,
			doi,
			url.toString(),
			`Semantic Scholar bu DOI için geçersiz bir arXiv alanı döndürdü ("${arxivId}"); arXiv sürümü yokluğu kanıtlanmadı.`,
		);
	}
	const fetched = await fetchArxiv(arxivId.replace(/V(\d+)$/, "v$1"));
	return withArxivResolution(fetched, query, { doi, arxivId, method: "semanticscholar" }, url.toString());
}

export interface ArxivBatchLookupEntry {
	status: "found" | "not_found" | "error";
	arxivId?: string;
	method: "arxiv-doi" | "semanticscholar-batch" | "openalex-batch";
	fallbackFrom?: "semanticscholar-batch";
	error?: string;
}

export interface ArxivBatchLookupOptions extends SemanticScholarRetryOptions {
	signal?: AbortSignal;
	/** Önceki OpenAlex toplu DOI sorgusundan HTTP 200 ile dönmüş (arXiv kimliği olmayan) DOI kümesi. */
	openAlexCheckedDois?: ReadonlySet<string>;
}

export const S2_BATCH_SIZE = 100;

export interface ArxivChannelDetailInput {
	found: number;
	notFound: number;
	errors: number;
	directCount?: number;
	s2BatchErrors: number;
	openAlexFallbackFound?: number;
	openAlexFallbackNotFound?: number;
	batchErrorSource?: string;
	majorityError: boolean;
}

export interface ArxivNotFoundLogEntry {
	stage: "kimlik";
	source: "arxiv";
	query: string;
	status: "not_found";
	returned: 0;
	used: 0;
	reason: string;
	effectiveSource: "semanticscholar-batch" | "openalex-batch";
}

/** `arxiv` hata sayacı için tutarlı kaynak atfı (`summarizeAccessChannelStats` ve `summaryText` ortak). */
export function formatArxivErrorAttribution(
	errors: number,
	s2BatchErrors: number,
	batchErrorSource?: string,
): string {
	if (errors <= 0) return "";
	if (s2BatchErrors === errors || (s2BatchErrors === 0 && batchErrorSource === "semanticscholar-batch")) {
		return " (semanticscholar-batch)";
	}
	return s2BatchErrors > 0 ? ` (${s2BatchErrors} semanticscholar-batch)` : "";
}

/** `arxiv` kanal özeti detay metnini OpenAlex yedek atfı ve mevcut sözleşmeleri koruyarak biçimlendirir. */
export function formatArxivChannelDetail(input: ArxivChannelDetailInput): string {
	const oaFound = Math.min(input.found, Math.max(0, input.openAlexFallbackFound ?? 0));
	const oaNotFound = Math.min(input.notFound, Math.max(0, input.openAlexFallbackNotFound ?? 0));
	const foundTag = oaFound > 0 ? (oaFound === input.found ? " [OpenAlex yedeği]" : ` [${oaFound} OpenAlex yedeği]`) : "";
	const notFoundTag = oaNotFound > 0 ? (oaNotFound === input.notFound ? " [OpenAlex yedeği]" : ` [${oaNotFound} OpenAlex yedeği]`) : "";
	const errAttr = formatArxivErrorAttribution(input.errors, input.s2BatchErrors, input.batchErrorSource);
	const errPart = input.errors > 0 ? `, ${input.errors} hata${errAttr}` : "";
	const partialNote = input.majorityError && (input.found > 0 || (input.directCount ?? 0) > 0) ? " — kısmi hata" : "";
	return `${input.found + input.notFound + input.errors} DOI sorgulandı (${input.found} eşleşti${foundTag}, ${input.notFound} not_found${notFoundTag}${errPart}${partialNote})`;
}

/** Toplu `not_found` kayıtlarını gerçek çözümleyici kaynağına göre `queryLog` satırlarına ayırır. */
export function buildArxivNotFoundLogEntries(counts: { s2: number; openAlex: number }): ArxivNotFoundLogEntry[] {
	const entries: ArxivNotFoundLogEntry[] = [];
	if (counts.s2 > 0) {
		entries.push({
			stage: "kimlik",
			source: "arxiv",
			query: `${counts.s2} DOI (toplu Semantic Scholar)`,
			status: "not_found",
			returned: 0,
			used: 0,
			reason: "DOI→arXiv toplu eşlemesinde arXiv sürümü bulunamadı",
			effectiveSource: "semanticscholar-batch",
		});
	}
	if (counts.openAlex > 0) {
		entries.push({
			stage: "kimlik",
			source: "arxiv",
			query: `${counts.openAlex} DOI (toplu OpenAlex yedeği)`,
			status: "not_found",
			returned: 0,
			used: 0,
			reason: "DOI→arXiv OpenAlex yedeğinde arXiv sürümü bulunamadı (Semantic Scholar kullanılamadı)",
			effectiveSource: "openalex-batch",
		});
	}
	return entries;
}

/**
 * Birden fazla DOI için `POST /paper/batch` ile tek seferde arXiv kimliği çözer.
 * `10.48550/arXiv.*` DOI'leri ağ çağrısı olmadan yerel çözülür; S2 erişim/hız
 * sınırı durumunda OpenAlex yedeği kullanılır (dönen ve arXiv bağı olmayan
 * çalışmalar `not_found`, OpenAlex'te bulunmayan veya yedek hatası alan DOI'ler
 * dürüstçe `error` olarak döner).
 */
export async function resolveArxivDoisBatch(
	dois: string[],
	options: ArxivBatchLookupOptions = {},
): Promise<Map<string, ArxivBatchLookupEntry>> {
	const results = new Map<string, ArxivBatchLookupEntry>();
	const remoteDois: string[] = [];
	const seenRemote = new Set<string>();
	for (const rawDoi of dois) {
		const doi = normalizeDoi(rawDoi);
		if (!doi || results.has(doi) || seenRemote.has(doi)) continue;
		const ownDoi = ARXIV_DOI_PATTERN.exec(doi)?.[1];
		if (ownDoi && ARXIV_ID_PATTERN.test(ownDoi)) {
			results.set(doi, { status: "found", arxivId: ownDoi, method: "arxiv-doi" });
			continue;
		}
		seenRemote.add(doi);
		remoteDois.push(doi);
	}

	const url = new URL(`${SEMANTIC_SCHOLAR_BASE}/paper/batch`);
	url.searchParams.set("fields", "externalIds");
	const retryOptions: SemanticScholarRetryOptions = {
		...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
		...(options.baseRetryDelayMs !== undefined ? { baseRetryDelayMs: options.baseRetryDelayMs } : {}),
		...(options.maxRetryWaitMs !== undefined ? { maxRetryWaitMs: options.maxRetryWaitMs } : {}),
	};
	let fallbackDois: string[] = [];
	let fallbackErrorMessage = "";
	if (remoteDois.length > 0 && options.signal?.aborted) {
		const message = options.signal.reason instanceof Error ? options.signal.reason.message : "İşlem iptal edildi.";
		for (const doi of remoteDois) {
			results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
		}
		return results;
	}
	if (remoteDois.length > 0 && isSemanticScholarCoolingDown()) {
		fallbackDois = remoteDois;
		fallbackErrorMessage = "Semantic Scholar hız sınırı soğuma süresinde (HTTP 429).";
	} else {
		for (let offset = 0; offset < remoteDois.length; offset += S2_BATCH_SIZE) {
			const chunk = remoteDois.slice(offset, offset + S2_BATCH_SIZE);
			if (options.signal?.aborted) {
				const message = options.signal.reason instanceof Error ? options.signal.reason.message : "İşlem iptal edildi.";
				for (const doi of remoteDois.slice(offset)) {
					results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
				}
				break;
			}
			if (offset > 0 && isSemanticScholarCoolingDown()) {
				fallbackDois = remoteDois.slice(offset);
				fallbackErrorMessage = "Semantic Scholar hız sınırı soğuma süresinde (HTTP 429).";
				break;
			}
			try {
				const payload = await postSemanticScholar(
					url,
					{ ids: chunk.map((doi) => `DOI:${doi}`) },
					options.signal,
					retryOptions,
				);
				if (!Array.isArray(payload) || payload.length !== chunk.length) {
					throw new Error(
						`Semantic Scholar /paper/batch beklenmeyen yanıt biçimi döndürdü (beklenen ${chunk.length} öğeli dizi).`,
					);
				}
				for (let idx = 0; idx < chunk.length; idx += 1) {
					const doi = chunk[idx]!;
					const item = recordValue(payload[idx]);
					const externalIds = recordValue(item.externalIds);
					const resolvedDoi = normalizeDoi(stringValue(externalIds.DOI));
					if (resolvedDoi && resolvedDoi !== doi) {
						results.set(doi, {
							status: "error",
							method: "semanticscholar-batch",
							error: `Semantic Scholar DOI eşlemesi istenen DOI ile çelişiyor (istenen ${doi}, dönen ${resolvedDoi}).`,
						});
						continue;
					}
					const arxivId = stringValue(externalIds.ArXiv);
					if (arxivId && ARXIV_ID_PATTERN.test(arxivId)) {
						results.set(doi, { status: "found", arxivId, method: "semanticscholar-batch" });
					} else {
						results.set(doi, { status: "not_found", method: "semanticscholar-batch" });
					}
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (options.signal?.aborted) {
					for (const doi of remoteDois.slice(offset)) {
						results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
					}
					break;
				}
				if (isTransientS2BatchError(error)) {
					fallbackDois = remoteDois.slice(offset);
					fallbackErrorMessage = message;
					break;
				}
				for (const doi of chunk) {
					results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
				}
			}
		}
	}
	if (fallbackDois.length > 0) {
		await resolveDoisViaOpenAlexBatch(
			fallbackDois,
			fallbackErrorMessage,
			results,
			options.signal,
			options.openAlexCheckedDois,
		);
	}
	return results;
}
