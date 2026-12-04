// DOI → arXiv kimlik çözümü.
//
// arXiv yalnız kimlikle makale getirir; yayıncı DOI'si arXiv'in kendi kimlik
// uzayında değildir. DOI'yi konu metni gibi arXiv'e göndermek sessiz çöp üretir,
// bu yüzden DOI dalı konu yedeğinden ÖNCE ayrılır ve çözüm açıkça raporlanır.
import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import {
	fetchSemanticScholar,
	postSemanticScholar,
	ScienceDatabaseRequestError,
	SEMANTIC_SCHOLAR_BASE,
	type SemanticScholarRetryOptions,
} from "./science-database-http.js";

// arXiv kimlik biçimi (science-database-arxiv.ts ile aynı); `vN` sürümü korunur.
const ARXIV_ID_PATTERN = /^(\d{4}\.\d{4,5}|[a-z][a-z-]*(\.[A-Za-z-]+)?\/\d{7})(v\d+)?$/i;
const DOI_INPUT_PATTERN = /^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/|10\.)/i;
const ARXIV_DOI_PATTERN = /^10\.48550\/arxiv\.(.+)$/i;
const SEMANTICSCHOLAR_DOCS = "https://api.semanticscholar.org/api-docs/graph";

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
	let payload: Record<string, unknown>;
	try {
		payload = recordValue(await fetchSemanticScholar(url, params.signal));
	} catch (error) {
		if (error instanceof ScienceDatabaseRequestError && error.status === 404) {
			return arxivDoiNotFound(query, doi, url.toString(), "DOI→arXiv eşlemesi bulunamadı; arXiv sürümü yokluğu kanıtlanmadı.");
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
	method: "arxiv-doi" | "semanticscholar-batch";
	error?: string;
}

export interface ArxivBatchLookupOptions extends SemanticScholarRetryOptions {
	signal?: AbortSignal;
}

export const S2_BATCH_SIZE = 400;

/**
 * Birden fazla DOI için `POST /paper/batch` ile tek seferde arXiv kimliği çözer.
 * `10.48550/arXiv.*` DOI'leri ağ çağrısı olmadan yerel çözülür; HTTP hataları
 * yalancı `not_found` yerine dürüstçe `error` olarak döner.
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
	for (let offset = 0; offset < remoteDois.length; offset += S2_BATCH_SIZE) {
		const chunk = remoteDois.slice(offset, offset + S2_BATCH_SIZE);
		if (options.signal?.aborted) {
			const message = options.signal.reason instanceof Error ? options.signal.reason.message : "İşlem iptal edildi.";
			for (const doi of chunk) {
				results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
			}
			continue;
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
			for (const doi of chunk) {
				results.set(doi, { status: "error", method: "semanticscholar-batch", error: message });
			}
		}
	}
	return results;
}
