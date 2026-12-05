import { normalizeArxivId, normalizeDoi, normalizePmcid, normalizePmid } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, currentAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer } from "./request-pacer.js";
import { stripXmlTagsPreservingInequalities } from "./science-database-europepmc-http.js";
import { parseRetryAfterMs, REQUEST_TIMEOUT_MS, ScienceDatabaseRequestError } from "./science-database-http.js";

const OPENAIRE_BASE = "https://api.openaire.eu/graph/v3/research-products";
const OPENAIRE_DOCS = "https://graph.openaire.eu/docs/apis/graph-api/";
const OPENAIRE_EXPLORE_BASE = "https://explore.openaire.eu/search/result?id=";
const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const MAX_OFFSET_RESULTS = 10_000;
const DEFAULT_ABSTRACT_CHARS = 4_000;
const MAX_AUTHORS = 12;
const MIN_GAP_AUTH_MS = 200;
const MIN_GAP_ANON_MS = 600;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;

const openAirePacer = createRequestPacer();

let timeoutMs = REQUEST_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setOpenAireTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export type OpenAireSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
	source?: string;
};

type ParsedOpenAireQuery =
	| { doi: string; mode: "doi" }
	| { mode: "search"; searchText: string; type?: string; yearFrom?: string; yearTo?: string };

function recordValue(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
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

function truncateText(value: string | undefined, maxChars: number): string | undefined {
	if (!value || maxChars <= 0) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length > maxChars ? `${clean.slice(0, maxChars).trimEnd()}...` : clean;
}

function abortError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	if (ms <= 0) return Promise.resolve();
	const pending = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		pending.reject(abortError(signal!));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		pending.resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return pending.promise;
}

function parseOpenAireQuery(rawQuery: string): ParsedOpenAireQuery {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("OpenAIRE araması için boş olmayan bir sorgu veya DOI gerekir.");
	}
	const strippedDoi = trimmed.replace(/^openaire_doi\s*:\s*/i, "").trim();
	const doi = normalizeDoi(strippedDoi);
	if (doi) return { doi, mode: "doi" };

	let type: string | undefined;
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	const cleaned = trimmed
		.replace(/(?:^|\s)(type|year_from|year_to)=([^\s]+)/gi, (_match, rawKey: string, rawVal: string) => {
			const key = rawKey.toLowerCase();
			const val = rawVal.trim();
			if (key === "type" && /^(?:publication|dataset|software|other)$/i.test(val)) {
				type = val.toLowerCase();
			} else if (key === "year_from" && /^\d{4}$/.test(val)) {
				yearFrom = val;
			} else if (key === "year_to" && /^\d{4}$/.test(val)) {
				yearTo = val;
			}
			return " ";
		})
		.replace(/\s+/g, " ")
		.trim();

	if (yearFrom && yearTo && Number(yearFrom) > Number(yearTo)) {
		throw new Error("OpenAIRE aramasında başlangıç yılı bitiş yılından büyük olamaz.");
	}
	if (!cleaned && !type && !yearFrom && !yearTo) {
		throw new Error("OpenAIRE araması için geçerli bir arama terimi veya filtre gerekir.");
	}
	return { mode: "search", searchText: cleaned, type, yearFrom, yearTo };
}

function isPdfLikeUrl(url: string, instanceType?: string): boolean {
	if (/\.pdf(?:$|[?#])/i.test(url)) return true;
	if (/(?:\/pdf\b|\/bitstream\/|\/download\b|\/content$|format=pdf)/i.test(url)) return true;
	if (instanceType && /pdf/i.test(instanceType)) return true;
	return false;
}

function extractPids(record: Record<string, unknown>): {
	arxivId?: string;
	doi?: string;
	pmcid?: string;
	pmid?: string;
} {
	const pidEntries: unknown[] = [...arrayValue(record.pids)];
	for (const inst of arrayValue(record.instances)) {
		pidEntries.push(...arrayValue(recordValue(inst).pids));
	}
	let doi: string | undefined;
	let pmid: string | undefined;
	let pmcid: string | undefined;
	let arxivId: string | undefined;

	for (const entry of pidEntries) {
		const rec = recordValue(entry);
		const scheme = stringValue(rec.scheme)?.toLowerCase();
		const value = stringValue(rec.value);
		if (!value) continue;
		if (!doi && (scheme === "doi" || !scheme)) doi = normalizeDoi(value);
		if (!pmid && scheme === "pmid") pmid = normalizePmid(value);
		if (!pmcid && (scheme === "pmc" || scheme === "pmcid")) pmcid = normalizePmcid(value);
		if (!arxivId && scheme === "arxiv") arxivId = normalizeArxivId(value);
	}
	return { arxivId, doi, pmcid, pmid };
}

function normalizeOpenAireRecord(raw: unknown, abstractChars: number): Record<string, unknown> {
	const record = recordValue(raw);
	const id = stringValue(record.id);
	const mainTitle = stringValue(record.mainTitle);
	const subTitle = stringValue(record.subTitle);
	const title = [mainTitle, subTitle].filter(Boolean).join(": ") || undefined;

	const authors = arrayValue(record.authors)
		.map((item) => {
			if (typeof item === "string") return stringValue(item);
			const author = recordValue(item);
			return stringValue(author.fullName) ?? ([stringValue(author.name), stringValue(author.surname)].filter(Boolean).join(" ") || undefined);
		})
		.filter((a): a is string => Boolean(a))
		.slice(0, MAX_AUTHORS);

	const publicationDate = stringValue(record.publicationDate);
	const yearMatch = publicationDate?.match(/^(\d{4})/);
	const year = yearMatch?.[1] ? Number.parseInt(yearMatch[1], 10) : undefined;

	const descriptionParts = arrayValue(record.descriptions)
		.map((entry) => {
			if (typeof entry === "string") return entry;
			const rec = recordValue(entry);
			return stringValue(rec.value) ?? stringValue(rec.description) ?? "";
		})
		.map((rawDesc) => stripXmlTagsPreservingInequalities(rawDesc.replace(/<(\/?)jats:/gi, "<$1")))
		.filter(Boolean);
	const abstract = truncateText(descriptionParts.join(" "), abstractChars);

	const { arxivId, doi, pmcid, pmid } = extractPids(record);
	const doiUrl = doi ? `https://doi.org/${doi}` : undefined;

	const bestAccess = recordValue(record.bestAccessRight);
	const oaLabel = stringValue(bestAccess.label);
	const oaStatus = oaLabel ? oaLabel.toLowerCase() : undefined;
	const openAccessColor = stringValue(record.openAccessColor);
	const isOpenAccess = oaLabel ? oaLabel.toUpperCase() === "OPEN" : undefined;
	const isGreen = typeof record.isGreen === "boolean" ? record.isGreen : undefined;

	const pdfUrls: string[] = [];
	const repositoryUrls: string[] = [];
	const seenUrls = new Set<string>();
	let openLicense: string | undefined;
	let fallbackLicense: string | undefined;
	let hostedVenue: string | undefined;

	for (const rawInst of arrayValue(record.instances)) {
		const inst = recordValue(rawInst);
		const accessRight = recordValue(inst.accessRight);
		const instOpen = stringValue(accessRight.label)?.toUpperCase() === "OPEN";
		const instLicense = stringValue(inst.license);
		if (instLicense) {
			if (instOpen && !openLicense) openLicense = instLicense;
			if (!fallbackLicense) fallbackLicense = instLicense;
		}
		const hostedBy = recordValue(inst.hostedBy);
		const hostedName = stringValue(hostedBy.value) ?? stringValue(hostedBy.key);
		if (!hostedVenue && hostedName) hostedVenue = hostedName;

		const instType = stringValue(inst.type);
		for (const rawUrl of arrayValue(inst.urls)) {
			const safe = httpUrl(rawUrl);
			if (!safe || seenUrls.has(safe)) continue;
			seenUrls.add(safe);
			if (isPdfLikeUrl(safe, instType)) {
				pdfUrls.push(safe);
			} else if (!/^https?:\/\/(?:dx\.)?doi\.org\//i.test(safe)) {
				repositoryUrls.push(safe);
			}
		}
	}

	const license = openLicense ?? fallbackLicense;
	const venue = stringValue(record.publisher) ?? hostedVenue;
	const type = stringValue(record.type);
	const url = repositoryUrls[0] ?? pdfUrls[0] ?? doiUrl ?? (id ? `${OPENAIRE_EXPLORE_BASE}${encodeURIComponent(id)}` : undefined);

	const fundersSet = new Set<string>();
	const projects = arrayValue(record.projects).map((rawProj) => {
		const proj = recordValue(rawProj);
		const projFunders: string[] = [];
		for (const rawFunding of arrayValue(proj.fundings)) {
			const funder = recordValue(recordValue(rawFunding).funder);
			const funderName = stringValue(funder.shortName) ?? stringValue(funder.name);
			if (funderName) {
				if (!projFunders.includes(funderName)) projFunders.push(funderName);
				fundersSet.add(funderName);
			}
		}
		return {
			...(stringValue(proj.id) ? { id: stringValue(proj.id) } : {}),
			...(stringValue(proj.code) ? { code: stringValue(proj.code) } : {}),
			...(stringValue(proj.acronym) ? { acronym: stringValue(proj.acronym) } : {}),
			...(stringValue(proj.title) ? { title: stringValue(proj.title) } : {}),
			...(stringValue(proj.callIdentifier) ? { callIdentifier: stringValue(proj.callIdentifier) } : {}),
			...(projFunders.length ? { funders: projFunders } : {}),
		};
	}).filter((proj) => Object.keys(proj).length > 0);
	const funders = [...fundersSet];

	return {
		...(id ? { id } : {}),
		...(title ? { title } : {}),
		authors,
		...(year !== undefined ? { year } : {}),
		...(publicationDate ? { publicationDate } : {}),
		...(venue ? { venue } : {}),
		...(type ? { type } : {}),
		...(doi ? { doi, doiUrl } : {}),
		...(pmid ? { pmid } : {}),
		...(pmcid ? { pmcid } : {}),
		...(arxivId ? { arxivId } : {}),
		...(abstract ? { abstract } : {}),
		...(oaStatus ? { oaStatus } : {}),
		...(openAccessColor ? { openAccessColor } : {}),
		...(isOpenAccess !== undefined ? { isOpenAccess } : {}),
		...(isGreen !== undefined ? { isGreen } : {}),
		...(license ? { license } : {}),
		pdfUrls,
		...(pdfUrls[0] ? { pdfUrl: pdfUrls[0] } : {}),
		repositoryUrls,
		...(funders.length ? { funders } : {}),
		...(projects.length ? { projects } : {}),
		...(url ? { url } : {}),
	};
}

async function fetchOpenAireJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const token = readDatabaseEnv("OPENAIRE_API_TOKEN");
	const minGapMs = token ? MIN_GAP_AUTH_MS : MIN_GAP_ANON_MS;

	const callerSignal = currentAdapterSignal(signal);
	let lastError: unknown;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		let retryable = false;
		let attemptAborted = false;
		let waitMs = retryDelayMs;
		const headers: Record<string, string> = {
			accept: "application/json",
			"user-agent": USER_AGENT,
			...(token ? { authorization: `Bearer ${token}` } : {}),
		};
		const parsed = await openAirePacer(minGapMs, async () => {
			const controller = new AbortController();
			const effectiveSignal = combineAdapterSignal(controller.signal, callerSignal);
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(url, { headers, signal: effectiveSignal });
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				if (!response.ok) {
					await response.body?.cancel().catch(() => {});
					const tokenHint = (response.status === 401 || response.status === 403 || response.status === 429) && !token
						? " OPENAIRE_API_TOKEN ayarlamak hız sınırını yükseltebilir."
						: "";
					lastError = new ScienceDatabaseRequestError(
						`OpenAIRE Graph isteği başarısız: ${response.status} ${response.statusText}.${tokenHint}`,
						response.status,
						retryAfterMs,
					);
					waitMs = retryAfterMs ?? retryDelayMs;
					attemptAborted = effectiveSignal.aborted;
					retryable = !attemptAborted && response.status === 429 && waitMs <= MAX_SERVER_RETRY_MS;
					return undefined;
				}
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const text = await response.text();
				const trimmed = text.trimStart();
				if (contentType.includes("text/html") || trimmed.startsWith("<")) {
					throw new ScienceDatabaseRequestError("OpenAIRE Graph JSON yerine HTML yanıtı döndürdü.", response.status);
				}
				if (!trimmed) {
					throw new ScienceDatabaseRequestError("OpenAIRE Graph boş yanıt döndürdü.", response.status);
				}
				let body: unknown;
				try {
					body = JSON.parse(trimmed);
				} catch {
					throw new ScienceDatabaseRequestError("OpenAIRE Graph yanıtı geçerli JSON değil.", response.status);
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					throw new ScienceDatabaseRequestError("OpenAIRE Graph beklenmeyen JSON kök yapısı döndürdü.", response.status);
				}
				return body as Record<string, unknown>;
			} catch (error) {
				const isAborted = effectiveSignal.aborted
					|| (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
				if (error instanceof ScienceDatabaseRequestError || isAborted) {
					lastError = error;
					retryable = false;
				} else {
					lastError = error;
					retryable = true;
				}
				return undefined;
			} finally {
				clearTimeout(timer);
			}
		});
		if (parsed !== undefined) return parsed;
		if (attemptAborted || callerSignal?.aborted || !retryable || attempt === MAX_ATTEMPTS) break;
		await sleep(waitMs, callerSignal);
	}
	throw lastError;
}

export async function searchOpenAire(params: OpenAireSearchParams): Promise<Record<string, unknown>> {
	const parsed = parseOpenAireQuery(params.query);
	const pageSize = safeLimit(params.limit);
	const offset = safeOffset(params.offset);
	const page = Math.floor(offset / pageSize) + 1;
	const sliceStart = parsed.mode === "doi" ? 0 : offset % pageSize;
	if (offset + pageSize > MAX_OFFSET_RESULTS) {
		throw new Error(`OpenAIRE Graph sayfalama sınırı: en fazla ${MAX_OFFSET_RESULTS} sonuca kadar ilerlenebilir.`);
	}
	const abstractChars = safeAbstractChars(params.abstractChars);
	const sort = params.sort ?? "relevance";

	const url = new URL(OPENAIRE_BASE);
	if (parsed.mode === "doi") {
		url.searchParams.set("pid", parsed.doi);
	} else {
		if (parsed.searchText) url.searchParams.set("search", parsed.searchText);
		if (parsed.type) url.searchParams.set("type", parsed.type);
		if (parsed.yearFrom) url.searchParams.set("fromPublicationYear", parsed.yearFrom);
		if (parsed.yearTo) url.searchParams.set("toPublicationYear", parsed.yearTo);
		if (sort === "pub_date") url.searchParams.set("sortBy", "publicationDate DESC");
	}
	url.searchParams.set("page", String(parsed.mode === "doi" ? 1 : page));
	url.searchParams.set("pageSize", String(pageSize));

	const endpoints = [url.toString()];
	const payload = await fetchOpenAireJson(url, params.signal);
	const header = recordValue(payload.header);
	const firstBatch = arrayValue(payload.results);
	const combinedRaw = [...firstBatch];
	if (sliceStart > 0 && firstBatch.length === pageSize && (page + 1) * pageSize <= MAX_OFFSET_RESULTS) {
		const nextUrl = new URL(url.toString());
		nextUrl.searchParams.set("page", String(page + 1));
		endpoints.push(nextUrl.toString());
		const nextPayload = await fetchOpenAireJson(nextUrl, params.signal);
		combinedRaw.push(...arrayValue(nextPayload.results));
	}
	let results = combinedRaw.slice(sliceStart, sliceStart + pageSize).map((item) => normalizeOpenAireRecord(item, abstractChars));

	let notFound: string[] | undefined;
	if (parsed.mode === "doi") {
		results = results.filter((row) => row.doi === parsed.doi);
		if (!results.length) notFound = [parsed.doi];
	}

	const totalCount = parsed.mode === "doi" ? results.length : (numberValue(header.numFound) ?? results.length);
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "openaire",
		mode: parsed.mode,
		query: params.query,
		sort,
		totalCount,
		returned: results.length,
		results,
		...(notFound ? { not_found: notFound } : {}),
		provenance: {
			docs: OPENAIRE_DOCS,
			endpoints,
		},
	};
}
