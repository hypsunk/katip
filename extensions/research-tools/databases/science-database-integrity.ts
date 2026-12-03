import {
	buildDoiIntegrityResult,
	fetchCrossrefBatch,
	fetchCrossrefMessage,
	fetchEuropePmcBatch,
	fetchEuropePmcResult,
	fetchOpenAlexDoiBatch,
	loadRetractionWatch,
	parseDois,
	type IntegrityStatus,
	type RetractionWatchEntry,
} from "../../../scripts/lib/research/doi-integrity.mjs";
import { readDatabaseEnv } from "./database-env.js";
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

async function runWithEuropePmcSoftTimeout<T>(
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
	fallback: T,
	onTimeout: () => void,
): Promise<T> {
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`Europe PMC bütünlük sorgusu ${timeoutMs} ms sınırını aştı.`));
	}, timeoutMs);
	try {
		return await run(controller.signal);
	} catch (error) {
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
		const clean = doi.trim().toLowerCase();
		if (clean) set.add(clean);
	}
	return set;
}

export async function checkIntegrity(params: IntegrityParams): Promise<Record<string, unknown>> {
	const query = params.query.trim();
	if (!query) throw new Error("Bütünlük denetimi için boş olmayan bir DOI sorgusu gerekir.");
	const dois = parseDois(query);
	const limit = safeLimit(params.limit);
	const selected = dois.slice(0, limit);
	const notes: string[] = [];
	if (selected.length < dois.length) {
		notes.push(`En fazla ${limit} DOI denetlendi; ${dois.length - selected.length} DOI yok sayıldı.`);
	}
	const rw = await loadRetractionWatch({ requireOptIn: true, allowDownload: true });
	if (rw.note) notes.push(rw.note);

	const endpoints: string[] = [];
	const mailto = resolveCrossrefMailto();
	const crossrefDois = selected.filter((doi) => !isDataCiteOrArxivDoi(doi));
	const skippedCrossrefCount = selected.length - crossrefDois.length;
	if (skippedCrossrefCount > 0) {
		notes.push(`${skippedCrossrefCount} DataCite/arXiv DOI için Crossref atlandı (Retraction Watch/OpenAlex kullanılır).`);
	}
	const bioSet = normalizeBiomedicalSet(params.biomedicalDois);
	const epmcDois = bioSet === undefined ? selected : selected.filter((doi) => bioSet.has(doi.toLowerCase()));
	const epmcTimeoutMs =
		typeof params.europePmcTimeoutMs === "number" && Number.isFinite(params.europePmcTimeoutMs) && params.europePmcTimeoutMs > 0
			? params.europePmcTimeoutMs
			: EUROPE_PMC_SOFT_TIMEOUT_MS;
	let epmcTimedOut = false;

	const crossrefPromise: Promise<Map<string, Record<string, unknown>>> =
		crossrefDois.length === 0
			? Promise.resolve(new Map())
			: (crossrefDois.length === 1
					? fetchCrossrefMessage(crossrefDois[0]!, { endpoints, mailto, pacer: crossrefPacer }).then((msg) => {
							const map = new Map<string, Record<string, unknown>>();
							if (msg) map.set(crossrefDois[0]!.toLowerCase(), msg);
							return map;
						})
					: fetchCrossrefBatch(crossrefDois, { endpoints, mailto, pacer: crossrefPacer })
				).catch(async (crError) => {
					try {
						const oaMap = await fetchOpenAlexDoiBatch(crossrefDois, {
							endpoints,
							mailto,
							openAlexApiKey: readDatabaseEnv("OPENALEX_API_KEY"),
						});
						if (oaMap.size > 0) {
							notes.push(`Crossref erişim hatası nedeniyle ${oaMap.size}/${crossrefDois.length} DOI için OpenAlex bütünlük yedeği kullanıldı.`);
							return oaMap;
						}
					} catch {
						// OpenAlex yedeği de başarısızsa özgün Crossref hatasını bildir.
					}
					throw crError;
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
					)
				: runWithEuropePmcSoftTimeout(
						epmcTimeoutMs,
						(signal) =>
							fetchEuropePmcBatch(epmcDois, {
								endpoints,
								fetchPostJsonFn: (url, formParams) => fetchEuropePmcPostJson(url, { ...formParams, synonym: "FALSE" }, signal),
							}),
						new Map<string, Record<string, unknown>>(),
						() => {
							epmcTimedOut = true;
						},
					);

	const [crossrefMap, europePmcMap] = await Promise.all([crossrefPromise, epmcPromise]);
	if (epmcTimedOut) {
		notes.push("Europe PMC bütünlük sorgusu zaman aşımına uğradı; Crossref/Retraction Watch sonucu kullanıldı.");
	}

	const results: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	for (const doi of selected) {
		const key = doi.toLowerCase();
		const { found, result } = buildDoiIntegrityResult(doi, crossrefMap.get(key), europePmcMap.get(key), rw.index);
		results.push(result);
		if (!found) notFound.push(doi);
	}
	if (!params.allowAllUnknown && (crossrefDois.length > 0 || epmcDois.length > 0) && results.every((result) => result.status === "unknown")) {
		throw new Error(`Verilen DOI'ler için hiçbir kayıt bulunamadı: ${selected.join(", ")}. DOI'lerin doğru yazıldığını kontrol edin.`);
	}

	const note = notes.join(" ");
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "integrity",
		mode: "integrity",
		query,
		totalCount: results.length,
		returned: results.length,
		results,
		provenance: {
			docs: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/ ve https://europepmc.org/RestfulWebService",
			endpoints,
			...(note ? { note } : {}),
		},
		...(notFound.length ? { not_found: notFound } : {}),
		...(note ? { note } : {}),
	};
}
