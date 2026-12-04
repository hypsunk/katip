import { normalizeDoi } from "../../../scripts/lib/research/identity.mjs";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, requestSignal, ScienceDatabaseRequestError } from "./science-database-http.js";

// OSF Preprints v2 API: PsyArXiv, SocArXiv, EdArXiv, MetaArXiv, AfricArXiv, engrXiv.
// KRİTİK: Liste uç noktasında asla `embed=primary_file` gönderilmez (502 Bad Gateway
// döndürür). İndirme adresi `relationships.primary_file.data.id` üzerinden kurulur.
export type OsfScienceDatabaseSource = "osf" | "psyarxiv" | "socarxiv";

export type OsfSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	provider?: string;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
	source?: OsfScienceDatabaseSource;
};

type OsfAuthorProfile = {
	name: string;
	orcid?: string;
};

export const OSF_PREPRINTS_URL = "https://api.osf.io/v2/preprints/";
export const OSF_DOCS = "https://developer.osf.io/";
export const OSF_MIN_GAP_MS = 400;

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 700;
const DEFAULT_RETRY_MS = 1_500;
const MAX_RETRY_MS = 5_000;

const KNOWN_PROVIDERS: Record<string, string> = {
	psyarxiv: "PsyArXiv",
	socarxiv: "SocArXiv",
	edarxiv: "EdArXiv",
	metaarxiv: "MetaArXiv",
	africarxiv: "AfricArXiv",
	engrxiv: "engrXiv",
	osf: "OSF Preprints",
};

const ORCID_RE = /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/;
const osfPacer = createRequestPacer();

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

function httpUrl(value: unknown): string | undefined {
	const raw = stringValue(value);
	return raw && /^https?:\/\//i.test(raw) ? raw : undefined;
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

function decodeNumericEntities(text: string): string {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
			const code = Number.parseInt(hex, 16);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _match;
		})
		.replace(/&#(\d+);/g, (_match, dec: string) => {
			const code = Number(dec);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _match;
		});
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const stripped = decodeNumericEntities(stripXmlTagsPreservingInequalities(raw)).replace(/\s+/g, " ").trim();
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
	if (!match) return undefined;
	const year = Number.parseInt(match[1]!, 10);
	return year >= 1500 && year <= 2100 ? year : undefined;
}

export function osfPreprintId(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	const prefixed = trimmed.match(/^osf(?:_id)?:\s*([a-z0-9]{4,16})$/i);
	if (prefixed?.[1]) return prefixed[1].toLowerCase();
	const doiMatch = trimmed.match(/^(?:(?:https?:\/\/)?(?:dx\.)?doi\.org\/|doi:\s*)?10\.\d{4,6}\/osf\.io\/([a-z0-9]{4,16})(?:_v\d+)?\/?$/i);
	if (doiMatch?.[1]) return doiMatch[1].toLowerCase();
	const urlMatch = trimmed.match(/^(?:https?:\/\/)?osf\.io\/(?:preprints\/[a-z0-9-]+\/)?([a-z0-9]{4,16})\/?$/i);
	if (urlMatch?.[1]) {
		const id = urlMatch[1].toLowerCase();
		if (!["preprints", "download", "search"].includes(id)) return id;
	}
	return undefined;
}

function normalizeOrcid(value: unknown): string | undefined {
	const raw = Array.isArray(value) ? stringValue(value[0]) : stringValue(value);
	if (!raw) return undefined;
	const cleaned = raw
		.replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, "")
		.replace(/^orcid\s*:\s*/i, "")
		.trim()
		.toUpperCase();
	return ORCID_RE.test(cleaned) ? cleaned : undefined;
}

function parseOsfQuery(raw: string): {
	query: string;
	providers: string[];
	yearFrom?: string;
	yearTo?: string;
} {
	const providers = new Set<string>();
	let query = raw.trim();
	const prefixMatch = query.match(/^([a-z0-9-]+):\s*(.*)$/i);
	if (prefixMatch?.[1] && prefixMatch[1].toLowerCase() in KNOWN_PROVIDERS) {
		providers.add(prefixMatch[1].toLowerCase());
		query = (prefixMatch[2] ?? "").trim();
	}
	query = query.replace(/\bprovider=([a-z0-9_,-]+)\b/gi, (_match, value: string) => {
		for (const slug of value.split(",")) {
			const clean = slug.trim().toLowerCase();
			if (clean) providers.add(clean);
		}
		return " ";
	});
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		if (kind.toLowerCase() === "from") yearFrom = year;
		else yearTo = year;
		return " ";
	});
	if (yearFrom && yearTo && Number(yearFrom) > Number(yearTo)) {
		throw new Error(`OSF Preprints geçersiz yıl aralığı: year_from (${yearFrom}) year_to (${yearTo}) değerinden büyük olamaz.`);
	}
	return {
		query: query.replace(/\s+/g, " ").trim(),
		providers: [...providers],
		...(yearFrom ? { yearFrom } : {}),
		...(yearTo ? { yearTo } : {}),
	};
}

function extractOsfAuthors(
	record: Record<string, unknown>,
	includedByKey: Map<string, Record<string, unknown>>,
): { authors: string[]; authorProfiles: OsfAuthorProfile[] } {
	const embeds = recordValue(record.embeds);
	const embeddedBlock = recordValue(embeds.bibliographic_contributors);
	const rels = recordValue(record.relationships);
	const relBlock = recordValue(rels.bibliographic_contributors);
	const entries = arrayValue(embeddedBlock.data).length ? arrayValue(embeddedBlock.data) : arrayValue(relBlock.data);
	const authors: string[] = [];
	const authorProfiles: OsfAuthorProfile[] = [];
	for (const entry of entries) {
		const item = recordValue(entry);
		const type = stringValue(item.type);
		const id = stringValue(item.id);
		const resolved = type && id ? includedByKey.get(`${type}:${id}`) ?? item : item;
		const attrs = recordValue(resolved.attributes);
		const usersEmbedData = recordValue(recordValue(recordValue(resolved.embeds).users).data);
		const userRelData = recordValue(recordValue(recordValue(resolved.relationships).users).data);
		const userRelType = stringValue(userRelData.type);
		const userRelId = stringValue(userRelData.id);
		const resolvedUser = userRelType && userRelId ? includedByKey.get(`${userRelType}:${userRelId}`) : undefined;
		const userObj = Object.keys(usersEmbedData).length ? usersEmbedData : recordValue(resolvedUser);
		const userAttrs = recordValue(userObj.attributes);
		const name = stringValue(attrs.full_name)
			?? stringValue(userAttrs.full_name)
			?? stringValue(attrs.unregistered_contributor)
			?? stringValue(attrs.name)
			?? stringValue(userAttrs.name);
		if (!name) continue;
		const orcid = normalizeOrcid(attrs.orcid)
			?? normalizeOrcid(recordValue(attrs.social).orcid)
			?? normalizeOrcid(userAttrs.orcid)
			?? normalizeOrcid(recordValue(userAttrs.social).orcid);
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

function normalizeOsfPreprint(
	item: unknown,
	abstractChars: number,
	includedByKey: Map<string, Record<string, unknown>>,
): Record<string, unknown> {
	const rec = recordValue(item);
	const id = stringValue(rec.id);
	const attrs = recordValue(rec.attributes);
	const links = recordValue(rec.links);
	const rels = recordValue(rec.relationships);
	const title = stringValue(attrs.title);
	if (!id && !title) return {};

	const preprintDoi = normalizeDoi(links.preprint_doi);
	const publishedDoi = normalizeDoi(attrs.doi);
	const doi = preprintDoi ?? publishedDoi;
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;
	const publishedVersionDoi = preprintDoi && publishedDoi && publishedDoi !== preprintDoi ? publishedDoi : undefined;

	const primaryFileId = stringValue(recordValue(recordValue(rels.primary_file).data).id);
	const dateWithdrawn = stringValue(attrs.date_withdrawn);
	const isWithdrawn = Boolean(dateWithdrawn);
	const downloadUrl = primaryFileId && !isWithdrawn ? `https://osf.io/download/${encodeURIComponent(primaryFileId)}/` : undefined;

	const providerId = stringValue(recordValue(recordValue(rels.provider).data).id)?.toLowerCase();
	const venue = (providerId ? KNOWN_PROVIDERS[providerId] ?? providerId : undefined) ?? "OSF Preprints";
	const publicationDate = stringValue(attrs.date_published);
	const year = yearFromIso(publicationDate);
	const abstract = truncate(cleanText(stringValue(attrs.description)), abstractChars);
	const url = httpUrl(links.html) ?? (id ? `https://osf.io/${encodeURIComponent(id)}/` : undefined);
	const { authors, authorProfiles } = extractOsfAuthors(rec, includedByKey);
	const tags = arrayValue(attrs.tags).map(stringValue).filter((v): v is string => v !== undefined);
	const reviewsState = stringValue(attrs.reviews_state);
	const licenseId = stringValue(recordValue(recordValue(rels.license).data).id);

	return {
		...(id ? { id: `osf:${id}`, osfId: id } : {}),
		...(title ? { title } : {}),
		authors,
		...(authorProfiles.length ? { authorProfiles } : {}),
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		venue,
		type: "preprint",
		isPreprint: true,
		...(doi ? { doi, doiUrl } : {}),
		...(publishedVersionDoi ? { publishedVersionDoi } : {}),
		...(url ? { url } : {}),
		...(downloadUrl ? { pdfUrl: downloadUrl, pdfUrls: [downloadUrl] } : {}),
		...(abstract ? { abstract } : {}),
		isOpenAccess: !isWithdrawn,
		oaStatus: isWithdrawn ? "withdrawn" : "preprint",
		...(licenseId ? { license: licenseId } : {}),
		extra: {
			...(providerId ? { provider: providerId } : {}),
			...(reviewsState ? { reviewsState } : {}),
			...(typeof attrs.is_published === "boolean" ? { isPublished: attrs.is_published } : {}),
			...(tags.length ? { tags } : {}),
		},
	};
}

async function fetchOsfJson(
	url: URL,
	allowNotFound: boolean,
	signal?: AbortSignal,
): Promise<{ status: number; payload?: Record<string, unknown> }> {
	if (signal?.aborted) throw abortError(signal);
	const token = readDatabaseEnv("OSF_TOKEN");
	const headers: Record<string, string> = { accept: "application/json" };
	if (token) headers.authorization = `Bearer ${token}`;

	for (let attempt = 0; ; attempt += 1) {
		if (signal?.aborted) throw abortError(signal);
		let retryMs: number | undefined;
		const response = await osfPacer(OSF_MIN_GAP_MS, () => fetch(url, {
			headers,
			signal: requestSignal(signal, REQUEST_TIMEOUT_MS),
		}));
		if (allowNotFound && response.status === 404) {
			await response.body?.cancel();
			return { status: 404 };
		}
		if (!response.ok) {
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
			await response.body?.cancel();
			if (response.status === 429 && attempt === 0) {
				const wait = retryAfterMs ?? DEFAULT_RETRY_MS;
				if (wait <= MAX_RETRY_MS) {
					retryMs = wait;
				} else {
					throw new ScienceDatabaseRequestError(
						`OSF Preprints hız sınırı aşıldı (HTTP 429); yaklaşık ${Math.ceil(wait / 1000)} saniye sonra yeniden deneyin.`,
						429,
						wait,
					);
				}
			} else {
				throw new ScienceDatabaseRequestError(
					`OSF Preprints isteği başarısız: ${response.status} ${response.statusText}`,
					response.status,
					retryAfterMs,
				);
			}
		} else {
			const text = await response.text();
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			const trimmed = text.trimStart();
			if (contentType.includes("html") || trimmed.startsWith("<")) {
				throw new ScienceDatabaseRequestError(
					`OSF Preprints JSON yerine HTML yanıtı döndürdü (HTTP ${response.status}).`,
					response.status,
				);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new ScienceDatabaseRequestError("OSF Preprints geçerli JSON döndürmedi.", response.status);
			}
			return { status: response.status, payload: recordValue(parsed) };
		}
		if (retryMs !== undefined) await sleep(retryMs, signal);
	}
}

export function isOsfScienceDatabaseSource(source: string): source is OsfScienceDatabaseSource {
	return source === "osf" || source === "psyarxiv" || source === "socarxiv";
}

export async function searchOsf(params: OsfSearchParams): Promise<Record<string, unknown>> {
	const source: OsfScienceDatabaseSource = params.source ?? "osf";
	const sourceLabel = source === "psyarxiv" ? "PsyArXiv" : source === "socarxiv" ? "SocArXiv" : "OSF Preprints";
	const forcedProvider = params.provider?.trim().toLowerCase()
		|| (source === "psyarxiv" || source === "socarxiv" ? source : undefined);
	const raw = params.query.trim();
	if (!raw) throw new Error(`${sourceLabel} araması için boş olmayan bir sorgu veya DOI gerekir.`);
	const limit = safeLimit(params.limit);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	const id = osfPreprintId(raw);
	if (id) {
		const url = new URL(`${OSF_PREPRINTS_URL}${encodeURIComponent(id)}/`);
		const fetched = await fetchOsfJson(url, true, params.signal);
		if (fetched.status === 404) {
			return {
				schema: "katip.scienceDatabaseSearch.v1",
				source,
				mode: "doi",
				query: raw,
				totalCount: 0,
				returned: 0,
				results: [],
				not_found: [raw],
				note: `Bu ${sourceLabel} ön baskı kimliği veya DOI bulunamadı.`,
				provenance: { docs: OSF_DOCS, endpoints: [url.toString()] },
			};
		}
		const includedByKey = new Map<string, Record<string, unknown>>();
		for (const inc of arrayValue(fetched.payload?.included)) {
			const rec = recordValue(inc);
			const t = stringValue(rec.type);
			const i = stringValue(rec.id);
			if (t && i) includedByKey.set(`${t}:${i}`, rec);
		}
		const row = normalizeOsfPreprint(fetched.payload?.data, abstractChars, includedByKey);
		const results = Object.keys(row).length ? [row] : [];
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source,
			mode: "doi",
			query: raw,
			totalCount: results.length,
			returned: results.length,
			results,
			...(results.length ? {} : { not_found: [raw], note: `Bu ${sourceLabel} ön baskı kaydı çözümlenemedi.` }),
			provenance: { docs: OSF_DOCS, endpoints: [url.toString()] },
		};
	}

	const parsed = parseOsfQuery(raw);
	if (!parsed.query) throw new Error(`${sourceLabel} araması için konu veya başlık sorgusu girin.`);
	const providers = forcedProvider
		? [...new Set([forcedProvider, ...parsed.providers])]
		: parsed.providers;
	const url = new URL(OSF_PREPRINTS_URL);
	url.searchParams.set("filter[title,description]", parsed.query);
	if (providers.length) url.searchParams.set("filter[provider]", providers.join(","));
	if (parsed.yearFrom) url.searchParams.set("filter[date_published][gte]", `${parsed.yearFrom}-01-01T00:00:00Z`);
	if (parsed.yearTo) url.searchParams.set("filter[date_published][lte]", `${parsed.yearTo}-12-31T23:59:59Z`);
	url.searchParams.set("page[size]", String(limit));
	url.searchParams.set("page[number]", "1");
	if (sort === "pub_date") url.searchParams.set("sort", "-date_published");

	const fetched = await fetchOsfJson(url, false, params.signal);
	const payload = fetched.payload ?? {};
	const includedByKey = new Map<string, Record<string, unknown>>();
	for (const inc of arrayValue(payload.included)) {
		const rec = recordValue(inc);
		const t = stringValue(rec.type);
		const i = stringValue(rec.id);
		if (t && i) includedByKey.set(`${t}:${i}`, rec);
	}
	const results = arrayValue(payload.data)
		.map((item) => normalizeOsfPreprint(item, abstractChars, includedByKey))
		.filter((row) => Object.keys(row).length > 0)
		.slice(0, limit);
	const meta = recordValue(recordValue(payload.links).meta);
	const totalCount = numberValue(meta.total) ?? results.length;

	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source,
		mode: "search",
		query: parsed.query,
		sort,
		...(providers.length ? { providers } : {}),
		totalCount,
		returned: results.length,
		results,
		...(results.length ? {} : { not_found: [parsed.query], note: `${sourceLabel} bu sorgu için kayıt döndürmedi.` }),
		provenance: { docs: OSF_DOCS, endpoints: [url.toString()] },
	};
}

export async function searchPsyArxiv(params: OsfSearchParams): Promise<Record<string, unknown>> {
	return searchOsf({ ...params, provider: "psyarxiv", source: "psyarxiv" });
}

export async function searchSocArxiv(params: OsfSearchParams): Promise<Record<string, unknown>> {
	return searchOsf({ ...params, provider: "socarxiv", source: "socarxiv" });
}
