import {
	buildDoiIntegrityResult,
	fetchCrossrefBatch,
	fetchCrossrefMessage,
	fetchEuropePmcBatch,
	fetchEuropePmcResult,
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
export type IntegrityParams = { limit?: number; query: string };
export type { IntegrityStatus };
export { parseDois };

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 20;

// Crossref's public pool allows one request at a time, the polite pool (mailto
// set) three per second; parallel DOI checks otherwise spend the run on 429s.
const crossrefPacer = createRequestPacer();

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function crossrefMailto(): string | undefined {
	return readDatabaseEnv("CROSSREF_MAILTO") || readDatabaseEnv("NCBI_EMAIL");
}

async function checkDoi(
	doi: string,
	endpoints: string[],
	retractionWatch: Map<string, RetractionWatchEntry> | undefined,
): Promise<{ found: boolean; result: Record<string, unknown> }> {
	const mailto = crossrefMailto();
	const [message, europePmcResult] = await Promise.all([
		fetchCrossrefMessage(doi, { endpoints, mailto, pacer: crossrefPacer }),
		fetchEuropePmcResult(doi, { endpoints, fetchJsonFn: fetchEuropePmcJson }),
	]);
	return buildDoiIntegrityResult(doi, message, europePmcResult, retractionWatch);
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
	const results: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	if (selected.length === 1) {
		const { found, result } = await checkDoi(selected[0]!, endpoints, rw.index);
		results.push(result);
		if (!found) notFound.push(selected[0]!);
	} else {
		const mailto = crossrefMailto();
		const [crossrefMap, europePmcMap] = await Promise.all([
			fetchCrossrefBatch(selected, { endpoints, mailto, pacer: crossrefPacer }),
			fetchEuropePmcBatch(selected, { endpoints, fetchPostJsonFn: fetchEuropePmcPostJson }),
		]);
		for (const doi of selected) {
			const key = doi.toLowerCase();
			const { found, result } = buildDoiIntegrityResult(doi, crossrefMap.get(key), europePmcMap.get(key), rw.index);
			results.push(result);
			if (!found) notFound.push(doi);
		}
	}
	if (results.every((result) => result.status === "unknown")) {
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
