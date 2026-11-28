import { normalizeArxivId, normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";

// CORE (core.ac.uk) v3 arama API'si. Anahtarsız anonim erişim vardır; CORE_API_KEY
// verilirse yalnızca Authorization üstbilgisinde kullanılır ve hiçbir çıktıya yazılmaz.

type SearchParams = {
	limit?: number;
	query: string;
};

const CORE_SEARCH_URL = "https://api.core.ac.uk/v3/search/works/";
const CORE_DOCS = "https://core.ac.uk/services/api";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_AUTHORS = 8;

// CORE ücretsiz katmanı 10 saniyede 5 tekil istek kabul eder; bu yüzden istekler
// en az 2.100 ms aralıkla başlar.
export const CORE_MIN_GAP_MS = 2_100;
const corePacer = createRequestPacer();

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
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
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function cleanText(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	return clean || undefined;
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

function coreRequestFailure(status: number, statusText: string, usingApiKey: boolean): Error {
	const base = `CORE isteği başarısız: ${status}${statusText ? ` ${statusText}` : ""}`;
	if (status === 401 || status === 403) {
		if (usingApiKey) {
			return new Error(`${base}. CORE_API_KEY reddedildi; anahtarın geçerli ve etkin olduğunu kontrol edin.`);
		}
		return new Error(`${base}. CORE anonim erişimi reddetti; CORE_API_KEY ayarlayın (https://core.ac.uk/services/api adresinden ücretsiz anahtar alınabilir).`);
	}
	if (status === 429) {
		return new Error(`${base}. CORE hız sınırına takıldı; ${usingApiKey ? "kısa bir süre sonra yeniden deneyin." : "CORE_API_KEY ayarlamak kotayı artırabilir; kısa bir süre sonra yeniden deneyin."}`);
	}
	return new Error(`${base}. CORE servisi yanıt veremedi; daha sonra yeniden deneyin.`);
}

async function fetchCorePayload(url: URL, apiKey: string | undefined): Promise<unknown> {
	return corePacer(CORE_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const headers: Record<string, string> = {
				accept: "application/json",
				"user-agent": "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)",
			};
			if (apiKey) headers.authorization = `Bearer ${apiKey}`;
			const response = await fetch(url, { headers, signal: controller.signal });
			if (!response.ok) throw coreRequestFailure(response.status, response.statusText, Boolean(apiKey));
			const text = await response.text();
			try {
				return JSON.parse(text) as unknown;
			} catch {
				throw new Error(`CORE yanıtı geçerli JSON değil (HTTP ${response.status}); servis geçici bir hata sayfası döndürmüş olabilir.`);
			}
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") {
				throw new Error(`CORE isteği ${REQUEST_TIMEOUT_MS / 1000} saniye içinde yanıt alınamadı; servis yanıt vermiyor olabilir.`);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	});
}

function displayUrl(links: unknown): string | undefined {
	for (const item of arrayValue(links)) {
		const link = recordValue(item);
		if (stringValue(link.type)?.toLowerCase() === "display") {
			const url = httpUrl(link.url);
			if (url) return url;
		}
	}
	return undefined;
}

function pdfUrl(work: Record<string, unknown>): string | undefined {
	const download = httpUrl(work.downloadUrl);
	if (download) return download;
	return httpUrl(arrayValue(work.sourceFulltextUrls)[0]);
}

function normalizeCoreWork(work: Record<string, unknown>): Record<string, unknown> {
	const id = stringValue(work.id);
	const doi = normalizeDoi(work.doi);
	const journal = recordValue(arrayValue(work.journals)[0]);
	const arxivId = normalizeArxivId(work.arxivId);
	const url = displayUrl(work.links)
		?? (id ? `https://core.ac.uk/works/${encodeURIComponent(id)}` : undefined);
	return {
		id,
		title: cleanText(stringValue(work.title)),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		year: numberValue(work.yearPublished),
		authors: arrayValue(work.authors)
			.map((author) => stringValue(recordValue(author).name))
			.filter((name): name is string => Boolean(name))
			.slice(0, MAX_AUTHORS),
		abstract: cleanText(stringValue(work.abstract)),
		journal: stringValue(journal.title),
		...(arxivId ? { arxivId } : {}),
		// CORE `pubmedId` alanını sayı olarak da döndürebilir; PMID kimlik olduğu
		// için sayıyı string'e çevirip koruyoruz (tekilleştirme buna dayanır).
		pmid: stringValue(work.pubmedId) ?? numberValue(work.pubmedId)?.toString(),
		url,
		pdfUrl: pdfUrl(work),
		// fullText alanı anonim kullanıcıya "Not available for public API users." döner;
		// içerik sanılmaması için burada hiç okunmaz.
		// Kaynakta açık bir OA bayrağı olmadığından isOpenAccess/lisans iddiası yazılmaz.
	};
}

export async function searchCore(params: SearchParams): Promise<Record<string, unknown>> {
	const query = params.query.trim();
	if (!query) throw new Error("CORE araması için sorgu boş olamaz.");

	const doi = normalizeDoi(query);
	const url = new URL(CORE_SEARCH_URL);
	url.searchParams.set("q", doi ? `doi:"${doi}"` : query);
	url.searchParams.set("limit", String(safeLimit(params.limit)));
	url.searchParams.set("offset", "0");

	const payload = await fetchCorePayload(url, readDatabaseEnv("CORE_API_KEY"));
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("CORE yanıtı beklenen nesne biçiminde değil; servis geçici bir hata döndürmüş olabilir.");
	}
	const envelope = recordValue(payload);
	const rows = arrayValue(envelope.results).map((item) => recordValue(item));
	const mapped = rows.map(normalizeCoreWork);
	const results = doi ? mapped.filter((row) => row.doi === doi) : mapped;
	const totalCount = numberValue(envelope.totalHits) ?? rows.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "core",
		query: params.query,
		mode: doi ? "doi" : "query",
		...(doi ? { requestedDoi: doi } : {}),
		totalCount,
		returned: results.length,
		results,
		...(doi && !results.length
			? { not_found: [doi], note: "CORE bu DOI ile eşleşen bir çalışma döndürmedi; DOI çözümü sayılmamalıdır." }
			: {}),
		provenance: { docs: CORE_DOCS, endpoints: [url.toString()] },
	};
}
