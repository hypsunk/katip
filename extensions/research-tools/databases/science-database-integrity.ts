import {
	buildDoiIntegrityResult,
	EUROPE_PMC_BATCH_CHUNK_SIZE,
	fetchCrossrefBatch,
	fetchCrossrefMessage,
	fetchEuropePmcBatch,
	fetchEuropePmcResult,
	fetchOpenAlexDoiBatch,
	loadRetractionWatch,
	normalizeIntegrityDoi,
	parseDois,
	type IntegrityStatus,
} from "../../../scripts/lib/research/doi-integrity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { mapWithConcurrency } from "./database-utils.js";
import { createRequestPacer } from "./request-pacer.js";
import { fetchEuropePmcJson, fetchEuropePmcPostJson } from "./science-database-europepmc-http.js";

// A DOI's own Crossref record carries the later notices about it: `updated-by`
// lists corrections, retractions, expressions of concern, and reinstatements.
// The notice record itself points back with `update-to`, and Europe PMC exposes
// the same events as comment/correction links. Retraction Watch's bulk CSV is
// an optional third source because it is a 67 MB download.
export type IntegrityParams = {
	limit?: number;
	query: string;
	signal?: AbortSignal;
	biomedicalDois?: ReadonlySet<string> | readonly string[];
	europePmcTimeoutMs?: number;
	allowAllUnknown?: boolean;
};
export type { IntegrityStatus };
export { parseDois };

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
export const EUROPE_PMC_SOFT_TIMEOUT_MS = 8_000;

// DataCite / arXiv-only repository prefixes are not indexed by Crossref;
// rely on Retraction Watch and OpenAlex `is_retracted` for these DOIs.
export const DATACITE_OR_ARXIV_PREFIXES = [
	"10.48550/arxiv.",
	"10.5281/zenodo.",
	"10.6084/",
	"10.17605/",
	"10.13140/",
] as const;

export function isDataCiteOrArxivDoi(doi: string): boolean {
	const lower = doi.trim().toLowerCase();
	return DATACITE_OR_ARXIV_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// Crossref's public pool allows one request at a time, the polite pool (mailto
// set) three per second; parallel DOI checks otherwise spend the run on 429s.
const crossrefPacer = createRequestPacer();

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

export function resolveCrossrefMailto(): string | undefined {
	return (
		readDatabaseEnv("CROSSREF_MAILTO") ||
		readDatabaseEnv("NCBI_EMAIL") ||
		readDatabaseEnv("UNPAYWALL_EMAIL") ||
		readDatabaseEnv("OPENALEX_MAILTO")
	);
}

function isSoftTimeoutError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError" || /aborted|timed?\s*out|zaman aşımı/iu.test(error.message);
}

function abortErr(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function scrubEndpoint(raw: string): string {
	try {
		const u = new URL(raw);
		if (u.searchParams.has("api_key")) u.searchParams.set("api_key", "[redacted]");
		return u.toString();
	} catch {
		return raw;
	}
}

async function runWithEuropePmcSoftTimeout<T>(
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
	fallback: T,
	onTimeout: () => void,
	externalSignal?: AbortSignal,
): Promise<T> {
	if (externalSignal?.aborted) throw abortErr(externalSignal);
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`Europe PMC bütünlük sorgusu ${timeoutMs} ms sınırını aştı.`));
	}, timeoutMs);
	const combined = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
	try {
		return await run(combined);
	} catch (error) {
		if (externalSignal?.aborted) throw error;
		if (timedOut || isSoftTimeoutError(error)) {
			onTimeout();
			return fallback;
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

function withNoSynonymsUrl(url: URL): URL {
	const next = new URL(url.toString());
	next.searchParams.set("synonym", "FALSE");
	return next;
}

function normalizeBiomedicalSet(input: ReadonlySet<string> | readonly string[] | undefined): Set<string> | undefined {
	if (input === undefined) return undefined;
	const set = new Set<string>();
	for (const doi of input) {
		const clean = normalizeIntegrityDoi(doi) ?? doi.trim().toLowerCase();
		if (clean) set.add(clean);
	}
	return set;
}

export async function checkIntegrity(params: IntegrityParams): Promise<Record<string, unknown>> {
	const extSignal = params.signal;
	if (extSignal?.aborted) throw abortErr(extSignal);
	const query = params.query.trim();
	if (!query) throw new Error("Bütünlük denetimi için boş olmayan bir DOI sorgusu gerekir.");
	const dois = parseDois(query);
	const limit = safeLimit(params.limit);
	const selected = dois.slice(0, limit);
	const notes: string[] = [];
	if (selected.length < dois.length) {
		notes.push(`En fazla ${limit} DOI denetlendi; ${dois.length - selected.length} DOI yok sayıldı.`);
	}
	const rwNoteInsertAt = notes.length;
	const rwPromise = loadRetractionWatch({ requireOptIn: true, allowDownload: true });

	const endpoints: string[] = [];
	const mailto = resolveCrossrefMailto();
	const crossrefDois = selected.filter((doi) => !isDataCiteOrArxivDoi(doi));
	const nonCrossrefDois = selected.filter((doi) => isDataCiteOrArxivDoi(doi));
	const openAlexApiKey = readDatabaseEnv("OPENALEX_API_KEY");
	if (nonCrossrefDois.length > 0) {
		notes.push(`${nonCrossrefDois.length} DataCite/arXiv DOI için Crossref atlandı (OpenAlex/Retraction Watch kullanılır).`);
	}
	const bioSet = normalizeBiomedicalSet(params.biomedicalDois);
	const epmcDois = bioSet === undefined ? selected : selected.filter((doi) => bioSet.has(doi.toLowerCase()));
	const epmcTimeoutMs =
		typeof params.europePmcTimeoutMs === "number" && Number.isFinite(params.europePmcTimeoutMs) && params.europePmcTimeoutMs > 0
			? params.europePmcTimeoutMs
			: EUROPE_PMC_SOFT_TIMEOUT_MS;
	let epmcTimedOut = false;
	let nonCrossrefOpenAlexError: unknown;
	let crossrefDeferredError: Error | undefined;

	const crossrefPromise: Promise<Map<string, Record<string, unknown>>> =
		crossrefDois.length === 0
			? Promise.resolve(new Map())
			: (crossrefDois.length === 1
					? fetchCrossrefMessage(crossrefDois[0]!, { endpoints, mailto, pacer: crossrefPacer, signal: extSignal }).then((msg) => {
							const map = new Map<string, Record<string, unknown>>();
							if (msg) map.set(crossrefDois[0]!.toLowerCase(), msg);
							return map;
						})
					: fetchCrossrefBatch(crossrefDois, { endpoints, mailto, pacer: crossrefPacer, signal: extSignal })
				).catch(async (crError) => {
					if (extSignal?.aborted) throw crError;
					let oaReturnedEmpty = false;
					let oaFailure: unknown;
					try {
						const oaMap = await fetchOpenAlexDoiBatch(crossrefDois, {
							endpoints,
							mailto,
							openAlexApiKey,
							signal: extSignal,
						});
						if (oaMap.size > 0) {
							notes.push(`Crossref erişim hatası nedeniyle ${oaMap.size}/${crossrefDois.length} DOI için OpenAlex bütünlük yedeği kullanıldı.`);
							return oaMap;
						}
						oaReturnedEmpty = true;
					} catch (error) {
						if (extSignal?.aborted) throw error;
						oaFailure = error;
					}
					const crMsg = crError instanceof Error ? crError.message : String(crError);
					if (oaReturnedEmpty) {
						crossrefDeferredError = new Error(
							`Crossref erişim hatası (${crMsg}); OpenAlex yedeğinde de istenen DOI'ler için kayıt bulunamadı (${crossrefDois.join(", ")}). DOI mevcut olmayabilir veya Crossref geçici hız sınırı uyguluyor olabilir.`,
						);
					} else if (oaFailure) {
						const oaMsg = oaFailure instanceof Error ? oaFailure.message : String(oaFailure);
						crossrefDeferredError = new Error(`${crMsg} OpenAlex yedeği de başarısız oldu: ${oaMsg}`);
					} else {
						crossrefDeferredError = crError instanceof Error ? crError : new Error(crMsg);
					}
					return new Map<string, Record<string, unknown>>();
				});

	const nonCrossrefPromise: Promise<Map<string, Record<string, unknown>>> =
		nonCrossrefDois.length === 0
			? Promise.resolve(new Map())
			: fetchOpenAlexDoiBatch(nonCrossrefDois, {
					endpoints,
					mailto,
					openAlexApiKey,
					signal: extSignal,
				})
					.then((oaMap) => {
						if (oaMap.size > 0) {
							notes.push(`${oaMap.size}/${nonCrossrefDois.length} DataCite/arXiv DOI için OpenAlex bütünlük kaydı kullanıldı.`);
						}
						return oaMap;
					})
					.catch((oaError) => {
						if (extSignal?.aborted) throw oaError;
						nonCrossrefOpenAlexError = oaError;
						const oaMsg = oaError instanceof Error ? oaError.message : String(oaError);
						notes.push(`DataCite/arXiv DOI'leri için OpenAlex bütünlük sorgusu başarısız oldu (${oaMsg}).`);
						return new Map<string, Record<string, unknown>>();
					});

	const epmcPromise: Promise<Map<string, Record<string, unknown>>> =
		epmcDois.length === 0
			? Promise.resolve(new Map())
			: epmcDois.length === 1
				? runWithEuropePmcSoftTimeout(
						epmcTimeoutMs,
						async (signal) => {
							const res = await fetchEuropePmcResult(epmcDois[0]!, {
								endpoints,
								fetchJsonFn: (url) => fetchEuropePmcJson(withNoSynonymsUrl(url), signal),
							});
							const map = new Map<string, Record<string, unknown>>();
							if (res) map.set(epmcDois[0]!.toLowerCase(), res);
							return map;
						},
						new Map<string, Record<string, unknown>>(),
						() => {
							epmcTimedOut = true;
						},
						extSignal,
					)
				: runWithEuropePmcSoftTimeout(
						epmcTimeoutMs,
						async (signal) => {
							const chunks: string[][] = [];
							for (let i = 0; i < epmcDois.length; i += EUROPE_PMC_BATCH_CHUNK_SIZE) {
								chunks.push(epmcDois.slice(i, i + EUROPE_PMC_BATCH_CHUNK_SIZE));
							}
							const parts = await mapWithConcurrency(chunks, 3, async (chunk) => {
								const localEndpoints: string[] = [];
								const part = await fetchEuropePmcBatch(chunk, {
									endpoints: localEndpoints,
									fetchPostJsonFn: (url, formParams) => fetchEuropePmcPostJson(url, { ...formParams, synonym: "FALSE" }, signal),
									signal,
									timeoutMs: epmcTimeoutMs,
								});
								return { localEndpoints, part };
							});
							const merged = new Map<string, Record<string, unknown>>();
							for (const { localEndpoints, part } of parts) {
								endpoints.push(...localEndpoints);
								for (const [k, v] of part) merged.set(k, v);
							}
							return merged;
						},
						new Map<string, Record<string, unknown>>(),
						() => {
							epmcTimedOut = true;
						},
						extSignal,
					);

	const [rw, crossrefMap, nonCrossrefMap, europePmcMap] = await Promise.all([rwPromise, crossrefPromise, nonCrossrefPromise, epmcPromise]);
	if (rw.note) notes.splice(rwNoteInsertAt, 0, rw.note);
	if (epmcTimedOut) {
		notes.push("Europe PMC bütünlük sorgusu zaman aşımına uğradı; Crossref/OpenAlex/Retraction Watch sonucu kullanıldı.");
	}
	const primaryMap = new Map<string, Record<string, unknown>>([...nonCrossrefMap, ...crossrefMap]);

	const results: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	for (const doi of selected) {
		const key = doi.toLowerCase();
		const { found, result } = buildDoiIntegrityResult(doi, primaryMap.get(key), europePmcMap.get(key), rw.index);
		results.push(result);
		if (!found) notFound.push(doi);
	}
	if (crossrefDeferredError) {
		const hasAnyCrossrefEvidence = crossrefDois.some((d) => {
			const k = d.toLowerCase();
			return europePmcMap.has(k) || Boolean(rw.index?.has(k));
		});
		if (!hasAnyCrossrefEvidence && nonCrossrefMap.size === 0) throw crossrefDeferredError;
		notes.push(crossrefDeferredError.message);
	}
	if (!params.allowAllUnknown && (crossrefDois.length > 0 || nonCrossrefDois.length > 0 || epmcDois.length > 0) && results.every((result) => result.status === "unknown")) {
		if (crossrefDois.length === 0 && nonCrossrefOpenAlexError) {
			const oaMsg = nonCrossrefOpenAlexError instanceof Error ? nonCrossrefOpenAlexError.message : String(nonCrossrefOpenAlexError);
			throw new Error(`DataCite/arXiv DOI'leri için OpenAlex bütünlük sorgusu başarısız oldu (${selected.join(", ")}): ${oaMsg}`);
		}
		throw new Error(`Verilen DOI'ler için hiçbir kayıt bulunamadı: ${selected.join(", ")}. DOI'lerin doğru yazıldığını kontrol edin.`);
	}

	const note = notes.join(" ");
	const usedOpenAlex = nonCrossrefDois.length > 0 || endpoints.some((ep) => ep.includes("api.openalex.org"));
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "integrity",
		mode: "integrity",
		query,
		totalCount: results.length,
		returned: results.length,
		results,
		provenance: {
			docs: usedOpenAlex
				? "https://www.crossref.org/documentation/retrieve-metadata/rest-api/, https://docs.openalex.org/ ve https://europepmc.org/RestfulWebService"
				: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/ ve https://europepmc.org/RestfulWebService",
			endpoints: endpoints.map(scrubEndpoint),
			...(note ? { note } : {}),
		},
		...(notFound.length ? { not_found: notFound } : {}),
		...(note ? { note } : {}),
	};
}
