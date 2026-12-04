import { foldTurkish, normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { REQUEST_TIMEOUT_MS } from "./science-database-http.js";

// ULAKBİM Harman, Türkiye'deki üniversite kurumsal açık erişim arşivlerini
// harmanlayan ulusal dizindir. OAI-PMH veri sağlayıcısı değil harmanlayıcıdır;
// kamuya açık Vue SPA arka ucundaki JSON arama uç noktası kullanılır.
export type HarmanScienceDatabaseSource = "harman";

export type HarmanSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
};

export const HARMAN_SEARCH_URL = "https://search.harman.ulakbim.gov.tr/api/defaultSearch/publication/";
export const HARMAN_DOCS = "https://harman.ulakbim.gov.tr/";
export const HARMAN_MIN_GAP_MS = 500;

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 700;
const MAX_AUTHORS = 10;

const harmanPacer = createRequestPacer();

const HARMAN_LANGUAGE_LABELS: Record<string, string> = {
	tur: "Türkçe",
	tr: "Türkçe",
	eng: "İngilizce",
	en: "İngilizce",
	ger: "Almanca",
	deu: "Almanca",
	fre: "Fransızca",
	fra: "Fransızca",
	ara: "Arapça",
	rus: "Rusça",
};

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function arrayValue(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function firstString(value: unknown): string | undefined {
	for (const entry of arrayValue(value)) {
		const text = stringValue(entry);
		if (text) return text;
	}
	return stringValue(value);
}

function numberValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeAbstractChars(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return ABSTRACT_CHARS;
	return Math.max(0, Math.floor(value));
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = stripXmlTagsPreservingInequalities(raw).replace(/\s+/g, " ").trim();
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

function validHarmanYear(rawYear: number | undefined, publicationDate: string | undefined): number | undefined {
	const currentMax = new Date().getUTCFullYear() + 1;
	if (rawYear !== undefined && Number.isInteger(rawYear) && rawYear >= 1500 && rawYear <= currentMax) {
		return rawYear;
	}
	const dateMatch = publicationDate?.match(/^(\d{4})\b/);
	if (dateMatch) {
		const parsed = Number.parseInt(dateMatch[1]!, 10);
		if (parsed >= 1500 && parsed <= currentMax) return parsed;
	}
	return undefined;
}

function parseHarmanQuery(raw: string): {
	query: string;
	yearFrom?: number;
	yearTo?: number;
	openAccessOnly?: boolean;
} {
	let query = raw.trim();
	let yearFrom: number | undefined;
	let yearTo: number | undefined;
	let openAccessOnly: boolean | undefined;
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		const parsed = Number.parseInt(year, 10);
		if (kind.toLowerCase() === "from") yearFrom = parsed;
		else yearTo = parsed;
		return " ";
	});
	query = query.replace(/\bopen_access_only=(true|false)\b/gi, (_match, value: string) => {
		openAccessOnly = value.toLowerCase() === "true";
		return " ";
	});
	return {
		query: query.replace(/\s+/g, " ").trim(),
		...(yearFrom !== undefined ? { yearFrom } : {}),
		...(yearTo !== undefined ? { yearTo } : {}),
		...(openAccessOnly !== undefined ? { openAccessOnly } : {}),
	};
}

function isAllowedRepoUrl(candidate: string): URL | undefined {
	if (!/^https?:\/\//i.test(candidate)) return undefined;
	try {
		const parsed = new URL(candidate);
		const cleanPath = parsed.pathname.replace(/\/+$/, "").toLowerCase();
		if (cleanPath.endsWith("/oai")) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

function extractHarmanDoi(identifiers: string[]): string | undefined {
	for (const entry of identifiers) {
		const direct = normalizeDoi(entry);
		if (direct) return direct;
		const match = entry.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*|\b)(10\.\d{4,9}\/[^\s"'<>]+)/i);
		if (match?.[1]) {
			const normalized = normalizeDoi(match[1]);
			if (normalized) return normalized;
		}
	}
	return undefined;
}

function parseHarmanRights(rightsRaw: unknown): { isOpenAccess?: boolean; oaStatus?: string } {
	const rawList = Array.isArray(rightsRaw) ? rightsRaw : rightsRaw !== undefined && rightsRaw !== null ? [rightsRaw] : [];
	const entries = rawList
		.map((item) => stringValue(item))
		.filter((v): v is string => v !== undefined)
		.map((v) => foldTurkish(v).replace(/\s+/g, " ").trim());
	for (const entry of entries) {
		if (entry.includes("openaccess") || entry === "open" || entry.includes("open access") || entry.includes("acik erisim")) {
			return { isOpenAccess: true, oaStatus: "open" };
		}
	}
	for (const entry of entries) {
		if (entry.includes("embargo") || entry.includes("ambargo")) return { isOpenAccess: false, oaStatus: "embargoed" };
		if (entry.includes("restricted") || entry.includes("kisitli")) return { isOpenAccess: false, oaStatus: "restricted" };
		if (entry.includes("closedaccess") || entry === "closed" || entry.includes("kapali erisim")) return { isOpenAccess: false, oaStatus: "closed" };
	}
	return {};
}

function normalizeHarmanRecord(item: unknown, abstractChars: number): Record<string, unknown> {
	const hit = recordValue(item);
	const source = recordValue(hit._source);
	const meta = recordValue(source.metadata);
	const repo = recordValue(source.repo);
	const harmanId = stringValue(hit._id);
	const title = cleanText(stringValue(meta.primary_title) ?? firstString(meta.title));
	if (!harmanId && !title) return {};

	const rawCreators = arrayValue(meta.creator).map(stringValue).filter((v): v is string => v !== undefined);
	const fallbackContributors = rawCreators.length
		? rawCreators
		: arrayValue(meta.contributorAll).map(stringValue).filter((v): v is string => v !== undefined);
	const authors = fallbackContributors.slice(0, MAX_AUTHORS);

	const publicationDate = stringValue(meta.publication_date);
	const year = validHarmanYear(numberValue(meta.publication_year), publicationDate);
	const venue = stringValue(repo.name) ?? firstString(meta.publisher);
	const abstract = truncate(
		cleanText(stringValue(meta.primary_description) ?? firstString(meta.description)),
		abstractChars,
	);

	const identifiers = arrayValue(meta.identifier).map(stringValue).filter((v): v is string => v !== undefined);
	const doi = extractHarmanDoi(identifiers);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;

	const filteredUrls: string[] = [];
	const pdfUrls: string[] = [];
	const formats = arrayValue(meta.format).map((f) => stringValue(f)?.toLowerCase() ?? "");
	const hasPdfFormat = formats.some((f) => f.includes("pdf"));
	for (const candidate of identifiers) {
		const parsedUrl = isAllowedRepoUrl(candidate);
		if (!parsedUrl) continue;
		const clean = parsedUrl.toString();
		if (!filteredUrls.includes(clean)) filteredUrls.push(clean);
		const isPdfPath = parsedUrl.pathname.toLowerCase().endsWith(".pdf");
		if (isPdfPath || (hasPdfFormat && /\/bitstreams?\//i.test(parsedUrl.pathname))) {
			if (!pdfUrls.includes(clean)) pdfUrls.push(clean);
		}
	}

	const landingUrl = filteredUrls.find((u) => /hdl\.handle\.net/i.test(u))
		?? filteredUrls.find((u) => !pdfUrls.includes(u))
		?? filteredUrls[0]
		?? doiUrl;
	const pdfUrl = pdfUrls[0];

	const rights = parseHarmanRights(meta.rights);
	const rawLang = (firstString(meta.language) ?? firstString(meta.originalLanguage))?.toLowerCase();
	const language = rawLang ? HARMAN_LANGUAGE_LABELS[rawLang] ?? rawLang : undefined;
	const docType = firstString(meta.originalType) ?? firstString(meta.type);
	const subjects = arrayValue(meta.subject).map(stringValue).filter((v): v is string => v !== undefined);
	const repoId = stringValue(repo.id);

	return {
		...(harmanId ? { id: `harman:${harmanId}`, harmanId } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		...(venue ? { venue } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(landingUrl ? { url: landingUrl } : {}),
		...(pdfUrl ? { pdfUrl, pdfUrls } : {}),
		...(abstract ? { abstract } : {}),
		...(docType ? { type: docType } : {}),
		...(language ? { language } : {}),
		...(subjects.length ? { subjects } : {}),
		...rights,
		...(repoId ? { extra: { harmanRepoId: repoId } } : {}),
	};
}

function blockedEnvelope(query: string, sort: string, endpoint: string, blockedReason: string): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "harman",
		mode: "search",
		query,
		sort,
		totalCount: 0,
		returned: 0,
		results: [],
		status: "blocked",
		blocked: true,
		blockedReason,
		note: "ULAKBİM Harman şu anda yanıt vermiyor veya erişim kısıtlı; tarama bu kanal olmadan devam etti.",
		provenance: {
			docs: HARMAN_DOCS,
			endpoints: [endpoint],
		},
	};
}

async function fetchHarmanPayload(url: URL): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; reason: string }> {
	return harmanPacer(HARMAN_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const combined = combineAdapterSignal(controller.signal);
		if (combined.aborted && !controller.signal.aborted) {
			throw combined.reason instanceof Error ? combined.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
		}
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { accept: "application/json" },
				signal: combined,
			});
			if (!response.ok) {
				await response.body?.cancel();
				return { ok: false, reason: `HTTP ${response.status} ${response.statusText}`.trim() };
			}
			const text = await response.text();
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const trimmed = text.trimStart();
			if (contentType.includes("html") || trimmed.startsWith("<")) {
				return { ok: false, reason: "HTML yanıtı döndü (JSON bekleniyordu)" };
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return { ok: false, reason: "Geçersiz veya eksik JSON yanıtı" };
			}
			const payload = recordValue(parsed);
			if (!payload.hits || typeof payload.hits !== "object" || Array.isArray(payload.hits)) {
				return { ok: false, reason: "Beklenen Harman hits yapısı bulunamadı" };
			}
			return { ok: true, payload };
		} catch (error) {
			if (combined.aborted && !controller.signal.aborted) throw error;
			if (error instanceof Error && error.name === "AbortError") {
				return { ok: false, reason: "İstek zaman aşımına uğradı" };
			}
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimeout(timeout);
		}
	});
}

export function isHarmanScienceDatabaseSource(source: string): source is HarmanScienceDatabaseSource {
	return source === "harman";
}

export async function searchHarman(params: HarmanSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const raw = params.query.trim();
	if (!raw) throw new Error("ULAKBİM Harman araması için boş olmayan bir sorgu gerekir.");
	const parsed = parseHarmanQuery(raw);
	if (!parsed.query) throw new Error("ULAKBİM Harman için aranacak bir konu, başlık veya yazar adı girin.");

	const limit = safeLimit(params.limit);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";
	const hasClientFilter = parsed.yearFrom !== undefined || parsed.yearTo !== undefined || parsed.openAccessOnly !== undefined;
	const fetchLimit = sort === "pub_date" ? MAX_LIMIT : hasClientFilter ? Math.min(MAX_LIMIT, Math.max(limit * 3, 25)) : limit;

	const url = new URL(HARMAN_SEARCH_URL);
	url.searchParams.set("q", parsed.query);
	url.searchParams.set("order", "relevance-DESC");
	url.searchParams.set("page", "1");
	url.searchParams.set("limit", String(fetchLimit));

	const outcome = await fetchHarmanPayload(url);
	if (!outcome.ok) {
		return blockedEnvelope(parsed.query, sort, url.toString(), outcome.reason);
	}

	const hits = recordValue(outcome.payload.hits);
	const rawHits = arrayValue(hits.hits);
	let results = rawHits
		.map((item) => normalizeHarmanRecord(item, abstractChars))
		.filter((record) => Object.keys(record).length > 0);

	if (parsed.yearFrom !== undefined) {
		results = results.filter((row) => typeof row.year === "number" && row.year >= parsed.yearFrom!);
	}
	if (parsed.yearTo !== undefined) {
		results = results.filter((row) => typeof row.year === "number" && row.year <= parsed.yearTo!);
	}
	if (parsed.openAccessOnly === true) {
		results = results.filter((row) => row.isOpenAccess === true);
	} else if (parsed.openAccessOnly === false) {
		results = results.filter((row) => row.isOpenAccess === false);
	}

	if (sort === "pub_date") {
		results = [...results].sort((a, b) => {
			const yearDiff = (typeof b.year === "number" ? b.year : -1) - (typeof a.year === "number" ? a.year : -1);
			if (yearDiff !== 0) return yearDiff;
			const dateA = typeof a.publicationDate === "string" ? a.publicationDate : "";
			const dateB = typeof b.publicationDate === "string" ? b.publicationDate : "";
			return dateB.localeCompare(dateA);
		});
	}

	const filteredCount = results.length;
	results = results.slice(0, limit);
	const apiTotal = numberValue(recordValue(hits.total).value);
	const hasMore = filteredCount > limit || (apiTotal !== undefined && apiTotal > fetchLimit && rawHits.length >= fetchLimit);
	const totalCount = hasClientFilter
		? (hasMore ? (apiTotal ?? filteredCount) : filteredCount)
		: (apiTotal ?? filteredCount);

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "harman",
		mode: "search",
		query: parsed.query,
		sort,
		...(parsed.openAccessOnly !== undefined ? { openAccessOnly: parsed.openAccessOnly } : {}),
		totalCount,
		hasMore,
		returned: results.length,
		results,
		...(results.length
			? {}
			: hasMore
				? { note: `İlk ${fetchLimit} Harman kaydında süzgeçle eşleşen sonuç bulunamadı; daha fazla kayıt dizinde mevcut olabilir.` }
				: { not_found: [parsed.query], note: "ULAKBİM Harman bu sorgu için kayıt döndürmedi." }),
		provenance: {
			docs: HARMAN_DOCS,
			endpoints: [url.toString()],
		},
	};
	});
}
