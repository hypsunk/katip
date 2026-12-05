// DOAJ (Directory of Open Access Journals) kamuya açık makale araması sunar.
// API anahtarı istemez; hız sınırı 2 istek/sn olduğu için istekler pacer ile
// en az 550 ms aralıkla gönderilir. Doküman: https://doaj.org/api/docs
//
// DOI ile arama DOAJ sözdiziminde `doi:"<doi>"` alan sorgusudur; konu sorgusu
// olduğu gibi gönderilir, böylece modelin yazdığı alan/boolean sözdizimi bozulmaz.
import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { createRequestPacer } from "./request-pacer.js";

export type DoajScienceDatabaseSource = "doaj";

const DOAJ_SEARCH_URL = "https://doaj.org/api/search/articles/";
const DOAJ_ARTICLE_BASE = "https://doaj.org/article/";
const REQUEST_TIMEOUT_MS = 25_000;
const DEFAULT_LIMIT = 10;
// Dağıtıcı sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const MAX_AUTHORS = 8;
const ABSTRACT_CHARS = 4_000;

// DOAJ 2 istek/sn sınırı koyar; 550 ms iki isteği güvenle ayırır.
const doajPacer = createRequestPacer();
const DOAJ_MIN_GAP_MS = 550;

export class DoajRequestError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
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

function escapeLuceneQuoted(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

async function fetchDoajJson(url: URL): Promise<Record<string, unknown>> {
	return doajPacer(DOAJ_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { accept: "application/json" },
				signal: combineAdapterSignal(controller.signal),
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new DoajRequestError(
					`DOAJ isteği başarısız: ${response.status} ${response.statusText}. Sorguyu sadeleştirip yeniden deneyin.`,
					response.status,
				);
			}
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const text = await response.text();
			const trimmed = text.trimStart();
			if (contentType.includes("html") || trimmed.startsWith("<")) {
				throw new DoajRequestError("DOAJ JSON yerine HTML yanıtı döndürdü.", response.status);
			}
			let payload: unknown;
			try {
				payload = JSON.parse(trimmed);
			} catch {
				throw new DoajRequestError("DOAJ geçerli JSON döndürmedi.", response.status);
			}
			if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
				throw new DoajRequestError("DOAJ beklenen JSON nesnesini döndürmedi.", response.status);
			}
			return recordValue(payload);
		} catch (error) {
			if (controller.signal.aborted) {
				throw new DoajRequestError("DOAJ isteği 25 saniyede yanıt vermedi; hizmet yavaş veya ağ kesintili olabilir.", 0);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	});
}

// DOI, DOI URL'si ve `doi:` öneki normalizeDoi ile çözülür; çözülemeyen metin konu sorgusudur.
// Çapraz kanal yıl/tarih bayrakları (`year_from=`, `year_to=`, `date_from=`, `date_to=`,
// `abstracts=`) DOAJ sorgu dizgesine düz metin olarak sızdırılmaz; geçerli yıl
// sınırları DOAJ'ın `bibjson.year:[from TO to]` alan filtresine çevrilir.
function buildDoajQuery(raw: string): { query: string; doi?: string } {
	const doi = normalizeDoi(raw);
	if (doi) return { query: `doi:"${escapeLuceneQuoted(doi)}"`, doi };
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	const stripped = raw
		.replace(/(?:^|\s)(year_from|year_to|date_from|date_to|abstracts)=(?:"([^"]*)"|'([^']*)'|([^\s;]+))/gi, (_match, rawKey: string, q1?: string, q2?: string, unq?: string) => {
			const key = rawKey.toLowerCase();
			const val = (q1 ?? q2 ?? unq ?? "").trim();
			const yearMatch = val.match(/^(\d{4})/);
			if (yearMatch?.[1]) {
				if (key === "year_from" || key === "date_from") yearFrom = yearMatch[1];
				else if (key === "year_to" || key === "date_to") yearTo = yearMatch[1];
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();
	if (yearFrom && yearTo && Number(yearFrom) > Number(yearTo)) {
		throw new Error("DOAJ aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!stripped && !yearFrom && !yearTo) {
		throw new Error("DOAJ araması için boş olmayan bir sorgu veya yıl filtresi gerekir.");
	}
	if (!yearFrom && !yearTo) return { query: stripped };
	const yearFilter = `bibjson.year:[${yearFrom ?? "*"} TO ${yearTo ?? "*"}]`;
	return { query: stripped ? `(${stripped}) AND ${yearFilter}` : yearFilter };
}

function recordDoi(bibjson: Record<string, unknown>): string | undefined {
	for (const entry of arrayValue(bibjson.identifier)) {
		const identifier = recordValue(entry);
		// DOAJ türü küçük harf yazar; yine de karşılaştırma büyük/küçük harfe duyarsız.
		if (stringValue(identifier.type)?.toLowerCase() !== "doi") continue;
		const doi = normalizeDoi(identifier.id);
		if (doi) return doi;
	}
	return undefined;
}

// `type` alanı "fulltext" gibi bir erişim türü, `content_type` ise gerçek medya türüdür.
// PDF yalnızca gerçekten PDF olan bağlantıda işaretlenir; aksi hâlde okunmuş tam metin
// yanılsaması doğar.
function isPdfLink(link: Record<string, unknown>): boolean {
	const type = stringValue(link.type)?.toLowerCase();
	const contentType = stringValue(link.content_type)?.toLowerCase();
	return type === "pdf" || type === "application/pdf" || contentType === "application/pdf";
}

function recordLinks(bibjson: Record<string, unknown>): { url?: string; pdfUrl?: string } {
	let url: string | undefined;
	let fallbackUrl: string | undefined;
	let pdfUrl: string | undefined;
	for (const entry of arrayValue(bibjson.link)) {
		const link = recordValue(entry);
		const linkUrl = httpUrl(link.url);
		if (!linkUrl) continue;
		if (isPdfLink(link)) {
			pdfUrl ??= linkUrl;
			continue;
		}
		const type = stringValue(link.type)?.toLowerCase();
		if (!url && (type === "fulltext" || type === "article")) url = linkUrl;
		fallbackUrl ??= linkUrl;
	}
	const chosenUrl = url ?? fallbackUrl;
	return { ...(chosenUrl ? { url: chosenUrl } : {}), ...(pdfUrl ? { pdfUrl } : {}) };
}

function recordAuthors(bibjson: Record<string, unknown>): string[] {
	return arrayValue(bibjson.author)
		.map((author) => stringValue(recordValue(author).name))
		.filter((name): name is string => Boolean(name))
		.slice(0, MAX_AUTHORS);
}

function recordJournal(bibjson: Record<string, unknown>): string | undefined {
	return stringValue(recordValue(bibjson.journal).title);
}

function normalizeDoajRecord(item: unknown, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const result = recordValue(item);
	const bibjson = recordValue(result.bibjson);
	const id = stringValue(result.id);
	const title = stringValue(bibjson.title);
	const doi = recordDoi(bibjson);
	const links = recordLinks(bibjson);
	const journal = recordJournal(bibjson);
	const publisher = stringValue(recordValue(bibjson.journal).publisher);
	const authors = recordAuthors(bibjson);
	const year = numberValue(bibjson.year);
	const abstract = truncate(stringValue(bibjson.abstract), abstractChars);
	// Kaydın kendi kimliği yoksa DOI'si ya da başlığı yeterlidir; bunların hiçbiri
	// olmayan satır kullanılamaz.
	if (!title && !doi && !id) return {};
	return {
		...(id ? { id } : {}),
		...(title ? { title } : {}),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(year !== undefined ? { year } : {}),
		...(journal ? { journal } : {}),
		...(publisher ? { publisher } : {}),
		authors,
		...(abstract ? { abstract } : {}),
		// DOAJ'ın tamamı açık erişimdir, ama kayıt düzeyinde açık bir bayrak yoksa
		// uydurulmaz; bu yüzden `isOpenAccess` yazılmıyor.
		...(links.url ? { url: links.url } : id ? { url: `${DOAJ_ARTICLE_BASE}${encodeURIComponent(id)}` } : {}),
		...(links.pdfUrl ? { pdfUrl: links.pdfUrl } : {}),
	};
}

export async function searchDoaj(params: { query: string; limit?: number; signal?: AbortSignal }): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const raw = params.query.trim();
	if (!raw) throw new Error("DOAJ araması için boş olmayan bir sorgu veya DOI gerekir.");
	const limit = safeLimit(params.limit);
	const { query, doi } = buildDoajQuery(raw);
	if (query === "." || query === "..") {
		throw new Error("DOAJ araması için geçerli bir sorgu gerekir.");
	}
	const url = new URL(`${DOAJ_SEARCH_URL}${encodeURIComponent(query)}`);
	url.searchParams.set("page", "1");
	url.searchParams.set("pageSize", String(limit));

	const payload = await fetchDoajJson(url);
	const total = numberValue(payload.total);
	// DOI modunda API alan sorgusu gevşek eşleşme döndürebilir; yalnız normalleştirilmiş
	// DOI eşitliği kimlik çözümü sayılır. Konu aramasında süzme yapılmaz.
	const results = arrayValue(payload.results)
		.map((item) => normalizeDoajRecord(item))
		.filter((record) => Object.keys(record).length > 0)
		.filter((record) => !doi || record.doi === doi)
		.slice(0, limit);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "doaj",
		mode: doi ? "doi" : "search",
		query: raw,
		...(doi ? { doi } : {}),
		...(doi ? { totalCount: results.length } : total !== undefined ? { totalCount: total } : {}),
		returned: results.length,
		results,
		...(doi && !results.length
			? { not_found: [doi], note: "Bu DOI DOAJ'da kayıtlı değil; dergi DOAJ kapsamında olmayabilir veya DOI eşleşmesi bulunamadı." }
			: {}),
		provenance: {
			docs: "https://doaj.org/api/docs",
			endpoints: [url.toString()],
			note: "DOAJ yalnızca açık erişim dergilerini dizinler; buradaki bir kayıt makalenin tam metninin okunduğu anlamına gelmez.",
		},
	};
	});
}
