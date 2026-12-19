import { XMLParser } from "fast-xml-parser";

import { normalizeDoi, normalizePmcid, normalizePmid } from "../../../scripts/lib/research/identity.mjs";
import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { mapWithConcurrency } from "./database-utils.js";
import { withNcbiRateLimit } from "./ncbi-rate-limit.js";
import { parseRetryAfterMs, ScienceDatabaseRequestError } from "./science-database-http.js";

const BIOC_BASE = "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi";
const BIOC_DOCS = "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/";
const IDCONV_BASE = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/";
const EUROPE_PMC_REST_BASE = "https://www.ebi.ac.uk/europepmc/webservices/rest";
const USER_AGENT = "katip-science-database-search/1.0 (https://github.com/hypsunk/katip)";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const BATCH_CHUNK_SIZE = 20;
const DEFAULT_ABSTRACT_CHARS = 2_000;
const SECTION_SNIPPET_CHARS = 1_200;
const MAX_SECTIONS_RETURNED = 12;
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_SERVER_RETRY_MS = 10_000;
const MAX_ATTEMPTS = 2;
const RETRY_STATUSES = new Set([429, 503]);

const NEVER_ABORTED = new AbortController().signal;

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	removeNSPrefix: true,
	htmlEntities: true,
	parseTagValue: false,
});

let timeoutMs = DEFAULT_TIMEOUT_MS;
let retryDelayMs = DEFAULT_RETRY_DELAY_MS;

export function setBiocTransportForTests(options: { retryDelayMs?: number; timeoutMs?: number }): void {
	timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
}

export type PmcFullTextLinks = {
	europePmcFullTextXmlUrl: string;
	ncbiBiocJsonUrl: string;
	ncbiBiocXmlUrl: string;
};

export type BiocSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "pub_date" | "relevance";
	source?: string;
};

type BiocFormat = "json" | "xml";
type BiocEncoding = "unicode" | "ascii";
type RequestedId = { id: string; original: string; type: "pmcid" | "pmid" };

type NormalizedPassage = {
	infons: Record<string, string>;
	offset: number;
	text: string;
};

type NormalizedDocument = {
	id: string;
	infons: Record<string, string>;
	passages: NormalizedPassage[];
};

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
	if (typeof value === "boolean") return String(value);
	return undefined;
}

function safeLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

function safeAbstractChars(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return DEFAULT_ABSTRACT_CHARS;
	return Math.max(1, Math.min(Math.floor(value), 20_000));
}

function truncateText(value: string | undefined, maxChars: number): string | undefined {
	if (!value) return undefined;
	const clean = value.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length > maxChars ? `${clean.slice(0, maxChars).trimEnd()}...` : clean;
}

function normalizePmcIdFlexible(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const direct = normalizePmcid(trimmed);
	if (direct) return direct;
	if (/^\d+$/.test(trimmed)) return `PMC${trimmed}`;
	const urlMatch = trimmed.match(/(?:ncbi\.nlm\.nih\.gov\/pmc|pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org)\/articles\/(PMC\d+)/i);
	if (urlMatch?.[1]) return urlMatch[1].toUpperCase();
	return undefined;
}

export function buildPmcFullTextLinks(pmcid: string): PmcFullTextLinks {
	const normalized = normalizePmcIdFlexible(pmcid);
	if (!normalized) {
		throw new Error(`Geçerli bir PMCID gerekir (ör. PMC7029759); verilen: "${pmcid}"`);
	}
	const encoded = encodeURIComponent(normalized);
	return {
		europePmcFullTextXmlUrl: `${EUROPE_PMC_REST_BASE}/${encoded}/fullTextXML`,
		ncbiBiocJsonUrl: `${BIOC_BASE}/BioC_json/${encoded}/unicode`,
		ncbiBiocXmlUrl: `${BIOC_BASE}/BioC_xml/${encoded}/unicode`,
	};
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
	const pending = Promise.withResolvers<void>();
	const onAbort = (): void => {
		clearTimeout(timer);
		pending.reject(signal!.reason ?? new DOMException("This operation was aborted", "AbortError"));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		pending.resolve();
	}, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return pending.promise;
}

function parseQuery(rawQuery: string): {
	dois: string[];
	encoding: BiocEncoding;
	explicitFormat: boolean;
	format: BiocFormat;
	ids: RequestedId[];
} {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		throw new Error("NCBI BioC araması için en az bir PMCID, PMID veya DOI gerekir (ör. PMC7029759).");
	}
	let format: BiocFormat = "json";
	let explicitFormat = false;
	if (/^bioc_xml(?:\s*:|\s+)/i.test(trimmed)) {
		format = "xml";
		explicitFormat = true;
	} else if (/^bioc_json(?:\s*:|\s+)/i.test(trimmed)) {
		format = "json";
		explicitFormat = true;
	}
	let cleaned = trimmed.replace(/^(?:bioc_json|bioc_xml|bioc|fulltext|full-text|pmcoa)(?::|\s+)\s*/i, "");
	let encoding: BiocEncoding = "unicode";
	const optionIds: string[] = [];

	cleaned = cleaned.replace(/(?:^|\s)(format|mode|encoding|pmcid|pmid|ids)=([^\s]+)/gi, (_match, rawKey: string, rawVal: string) => {
		const key = rawKey.toLowerCase();
		const val = rawVal.trim();
		if (key === "format" || key === "mode") {
			if (val.toLowerCase() === "xml" || val.toLowerCase() === "bioc_xml") {
				format = "xml";
				explicitFormat = true;
			} else if (val.toLowerCase() === "json" || val.toLowerCase() === "bioc_json") {
				format = "json";
				explicitFormat = true;
			}
		} else if (key === "encoding") {
			if (val.toLowerCase() === "ascii") encoding = "ascii";
		} else if (key === "pmcid" || key === "pmid" || key === "ids") {
			optionIds.push(val);
		}
		return " ";
	}).trim();

	const tokens = [...optionIds.flatMap((v) => v.split(/[\s,;]+/)), ...cleaned.split(/[\s,;]+/)].map((t) => t.trim()).filter(Boolean);
	const ids: RequestedId[] = [];
	const dois: string[] = [];
	const seen = new Set<string>();

	for (const token of tokens) {
		const pmcid = normalizePmcid(token) ?? (() => {
			const urlMatch = token.match(/(?:ncbi\.nlm\.nih\.gov\/pmc|pmc\.ncbi\.nlm\.nih\.gov|europepmc\.org)\/articles\/(PMC\d+)/i);
			return urlMatch?.[1]?.toUpperCase();
		})();
		if (pmcid) {
			if (!seen.has(pmcid)) {
				seen.add(pmcid);
				ids.push({ id: pmcid, original: token, type: "pmcid" });
			}
			continue;
		}
		const doi = normalizeDoi(token);
		if (doi) {
			if (!seen.has(`doi:${doi}`)) {
				seen.add(`doi:${doi}`);
				dois.push(doi);
			}
			continue;
		}
		const bareDigits = token.replace(/^pmid\s*:\s*/i, "").replace(/^(?:https?:\/\/)?pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)\/?$/i, "$1");
		const pmid = normalizePmid(bareDigits) ?? (/^\d{1,10}$/.test(bareDigits) ? bareDigits : undefined);
		if (pmid) {
			if (!seen.has(`pmid:${pmid}`)) {
				seen.add(`pmid:${pmid}`);
				ids.push({ id: pmid, original: token, type: "pmid" });
			}
		}
	}

	if (!ids.length && !dois.length) {
		throw new Error("NCBI BioC yalnızca PMCID, PMID veya DOI ile tam metin getirir; serbest metin sorgusu desteklenmez.");
	}
	return { dois, encoding, explicitFormat, format, ids };
}

type NcbiTextOutcome =
	| { body: string; contentType: string; ok: true; status: number }
	| { err: unknown; ok: false; retryAfterMs: number | undefined; retryable: boolean };

async function fetchNcbiText(url: URL, accept: string): Promise<{ body: string; contentType: string; status: number }> {
	const callerSignal = combineAdapterSignal(NEVER_ABORTED);
	let lastError: unknown;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
		const result = await withNcbiRateLimit<NcbiTextOutcome>(url, async () => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await fetch(url, {
					headers: { accept, "user-agent": USER_AGENT },
					signal: combineAdapterSignal(controller.signal),
				});
				const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				if (!response.ok) {
					await response.body?.cancel();
					const err = new ScienceDatabaseRequestError(
						`NCBI BioC isteği başarısız: ${response.status} ${response.statusText}`,
						response.status,
						retryAfterMs,
					);
					const retryable = RETRY_STATUSES.has(response.status) && (retryAfterMs ?? retryDelayMs) <= MAX_SERVER_RETRY_MS;
					return { err, ok: false, retryAfterMs, retryable };
				}
				const body = await response.text();
				return { body, contentType, ok: true, status: response.status };
			} catch (error) {
				return { err: error, ok: false, retryAfterMs: undefined, retryable: !callerSignal.aborted };
			} finally {
				clearTimeout(timer);
			}
		});

		if (result.ok) return { body: result.body, contentType: result.contentType, status: result.status };
		lastError = result.err;
		if (callerSignal.aborted || !result.retryable || attempt === MAX_ATTEMPTS) break;
		await sleep(result.retryAfterMs ?? retryDelayMs, callerSignal);
	}
	throw lastError;
}

async function resolveDoisViaIdConv(dois: string[], endpoints: string[]): Promise<{ notFoundDois: string[]; resolved: RequestedId[] }> {
	if (!dois.length) return { notFoundDois: [], resolved: [] };
	const url = new URL(IDCONV_BASE);
	url.searchParams.set("ids", dois.join(","));
	url.searchParams.set("format", "json");
	url.searchParams.set("tool", "katip");
	endpoints.push(url.toString());

	const { body, contentType, status } = await fetchNcbiText(url, "application/json");
	const trimmed = body.trimStart();
	if (contentType.includes("text/html") || trimmed.startsWith("<")) {
		throw new ScienceDatabaseRequestError("NCBI ID Converter JSON yerine HTML yanıtı döndürdü.", status);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new ScienceDatabaseRequestError("NCBI ID Converter geçersiz JSON döndürdü.", status);
	}
	const records = arrayValue(recordValue(parsed).records);
	const byRequested = new Map<string, { pmcid?: string; pmid?: string }>();
	for (const entry of records) {
		const rec = recordValue(entry);
		const req = normalizeDoi(stringValue(rec["requested-id"]) ?? stringValue(rec.doi));
		if (!req) continue;
		const pmcid = normalizePmcid(stringValue(rec.pmcid));
		const pmid = normalizePmid(stringValue(rec.pmid));
		if (pmcid || pmid) byRequested.set(req, { pmcid, pmid });
	}
	const resolved: RequestedId[] = [];
	const notFoundDois: string[] = [];
	for (const doi of dois) {
		const hit = byRequested.get(doi);
		if (hit?.pmcid) resolved.push({ id: hit.pmcid, original: doi, type: "pmcid" });
		else if (hit?.pmid) resolved.push({ id: hit.pmid, original: doi, type: "pmid" });
		else notFoundDois.push(doi);
	}
	return { notFoundDois, resolved };
}

function normalizeInfonsMap(raw: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (Array.isArray(raw)) {
		for (const item of raw) {
			const rec = recordValue(item);
			const key = stringValue(rec["@_key"]);
			const text = stringValue(rec["#text"]);
			if (key && text) out[key] = text;
		}
		return out;
	}
	const rec = recordValue(raw);
	if (typeof rec["@_key"] === "string") {
		const text = stringValue(rec["#text"]);
		if (text) out[rec["@_key"]] = text;
		return out;
	}
	for (const [k, v] of Object.entries(rec)) {
		const str = stringValue(v);
		if (str !== undefined) out[k] = str;
	}
	return out;
}

function normalizeJsonDocuments(parsed: unknown): NormalizedDocument[] {
	const collections = Array.isArray(parsed) ? parsed : [parsed];
	const docs: NormalizedDocument[] = [];
	for (const col of collections) {
		const colRec = recordValue(col);
		const rawDocs = arrayValue(colRec.documents ?? colRec.document);
		for (const rawDoc of rawDocs) {
			const docRec = recordValue(rawDoc);
			const id = stringValue(docRec.id);
			if (!id) continue;
			const passages: NormalizedPassage[] = arrayValue(docRec.passages).map((rawPassage) => {
				const p = recordValue(rawPassage);
				const offset = typeof p.offset === "number" && Number.isFinite(p.offset) ? p.offset : 0;
				return {
					infons: normalizeInfonsMap(p.infons),
					offset,
					text: stringValue(p.text) ?? "",
				};
			});
			docs.push({ id, infons: normalizeInfonsMap(docRec.infons), passages });
		}
	}
	return docs;
}

function normalizeXmlDocuments(xmlText: string): NormalizedDocument[] {
	const trimmed = xmlText.trimStart();
	if (!trimmed.startsWith("<")) {
		throw new ScienceDatabaseRequestError("NCBI BioC XML yanıtı geçerli XML değil.", 200);
	}
	let parsed: unknown;
	try {
		parsed = xmlParser.parse(trimmed);
	} catch {
		throw new ScienceDatabaseRequestError("NCBI BioC XML yanıtı ayrıştırılamadı.", 200);
	}
	const collection = recordValue(recordValue(parsed).collection);
	if (!Object.keys(collection).length) {
		throw new ScienceDatabaseRequestError("NCBI BioC XML yanıtı beklenen collection yapısını içermiyor.", 200);
	}
	const rawDocs = arrayValue(collection.document);
	const docs: NormalizedDocument[] = [];
	for (const rawDoc of rawDocs) {
		const docRec = recordValue(rawDoc);
		const id = stringValue(docRec.id);
		if (!id) continue;
		const passages: NormalizedPassage[] = arrayValue(docRec.passage).map((rawPassage) => {
			const p = recordValue(rawPassage);
			const offsetRaw = Number(p.offset);
			return {
				infons: normalizeInfonsMap(p.infon),
				offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
				text: stringValue(p.text) ?? "",
			};
		});
		docs.push({ id, infons: normalizeInfonsMap(docRec.infon), passages });
	}
	return docs;
}

function isBiocHtmlOrNotFound(body: string, contentType: string): "not_found" | "html_error" | undefined {
	const trimmed = body.trimStart();
	if (!trimmed) return undefined;
	if (/^\[Error\]\s*:/i.test(trimmed) || contentType.includes("text/html") || /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
		if (/no result can be found/i.test(trimmed)) return "not_found";
		return "html_error";
	}
	return undefined;
}

function formatBiocNameInfon(raw: string): string {
	return raw.replace(/^surname:([^;]+);given-names:([^;]+)(?:;.*)?$/i, "$2 $1").trim();
}

const NAME_INFON_RE = /^name_\d+$/i;
const MAX_BIOC_AUTHORS = 12;

function normalizeBiocRecord(
	doc: NormalizedDocument,
	abstractChars: number,
	requestedTypes?: ReadonlyMap<string, "pmcid" | "pmid">,
): Record<string, unknown> {
	const mergedInfons: Record<string, string> = { ...doc.infons };
	const seenAuthors = new Set<string>();
	const authors: string[] = [];
	const pushAuthor = (name: string | undefined): void => {
		if (!name || authors.length >= MAX_BIOC_AUTHORS) return;
		const clean = name.replace(/\s+/g, " ").trim();
		if (clean && !seenAuthors.has(clean)) {
			seenAuthors.add(clean);
			authors.push(clean);
		}
	};
	for (const [k, v] of Object.entries(doc.infons)) {
		if (authors.length >= MAX_BIOC_AUTHORS) break;
		if (NAME_INFON_RE.test(k)) pushAuthor(formatBiocNameInfon(v));
		else if (k === "authors") {
			for (const part of v.split(";")) {
				pushAuthor(part);
				if (authors.length >= MAX_BIOC_AUTHORS) break;
			}
		}
	}

	let titlePassageText: string | undefined;
	const abstractTexts: string[] = [];
	const sectionInventory = new Array<{ index: number; sectionType: string; charCount: number }>(doc.passages.length);
	const sections: Array<{ index: number; sectionType: string; type: string | undefined; charCount: number; textSnippet: string }> = [];

	for (let index = 0; index < doc.passages.length; index += 1) {
		const passage = doc.passages[index]!;
		const secTypeRaw = passage.infons.section_type;
		const typeRaw = passage.infons.type;
		const secUpper = (secTypeRaw ?? "").toUpperCase();
		const typeLower = (typeRaw ?? "").toLowerCase();
		const isRef = secUpper === "REF" || typeLower === "ref";
		if (!isRef) {
			const needAuthors = authors.length < MAX_BIOC_AUTHORS;
			for (const [key, val] of Object.entries(passage.infons)) {
				if (!(key in mergedInfons) && val) mergedInfons[key] = val;
				if (needAuthors && authors.length < MAX_BIOC_AUTHORS && NAME_INFON_RE.test(key)) {
					pushAuthor(formatBiocNameInfon(val));
				}
			}
		}
		if (titlePassageText === undefined && (secUpper === "TITLE" || typeLower === "front" || typeLower === "title")) {
			titlePassageText = passage.text.trim();
		}
		if (secUpper === "ABSTRACT") {
			const trimmedAbs = passage.text.trim();
			if (trimmedAbs) abstractTexts.push(trimmedAbs);
		}
		const sectionType = secTypeRaw ?? typeRaw ?? "UNKNOWN";
		const charCount = passage.text.length;
		sectionInventory[index] = { index, sectionType, charCount };
		if (index < MAX_SECTIONS_RETURNED) {
			sections.push({
				index,
				sectionType,
				type: typeRaw,
				charCount,
				textSnippet: truncateText(passage.text, SECTION_SNIPPET_CHARS) ?? "",
			});
		}
	}

	const explicitPmcid = normalizePmcIdFlexible(mergedInfons["article-id_pmc"] ?? "") ?? normalizePmcid(doc.id);
	const explicitPmid = normalizePmid(mergedInfons["article-id_pmid"]);
	const bareDocDigits = /^\d+$/.test(doc.id) ? doc.id : undefined;
	const reqType = bareDocDigits ? requestedTypes?.get(bareDocDigits) : undefined;
	const pmcid = explicitPmcid ?? (bareDocDigits && reqType !== "pmid" && bareDocDigits !== explicitPmid ? `PMC${bareDocDigits}` : undefined);
	const pmid = explicitPmid ?? (bareDocDigits && reqType === "pmid" ? bareDocDigits : undefined);
	const doi = normalizeDoi(mergedInfons["article-id_doi"]);
	const license = mergedInfons.license;
	const yearRaw = mergedInfons.year ? Number.parseInt(mergedInfons.year, 10) : undefined;
	const year = yearRaw && Number.isFinite(yearRaw) && yearRaw >= 1500 && yearRaw <= 3000 ? yearRaw : undefined;

	const title = titlePassageText || mergedInfons.title || doc.id;
	const abstract = truncateText(abstractTexts.join(" "), abstractChars);

	const fullTextLinks = pmcid ? buildPmcFullTextLinks(pmcid) : undefined;
	return {
		id: pmcid ?? pmid ?? doc.id,
		...(pmcid ? { pmcid } : {}),
		...(pmid ? { pmid } : {}),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		title,
		authors,
		...(year !== undefined ? { year } : {}),
		...(license ? { license } : {}),
		...(abstract ? { abstract } : {}),
		passageCount: doc.passages.length,
		sectionCount: doc.passages.length,
		sectionInventory,
		sections,
		isOpenAccess: true,
		fullTextAvailable: true,
		fullTextStatus: "retrieved",
		...(pmcid ? { url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/` } : {}),
		...(fullTextLinks ? { fullTextLinks } : {}),
	};
}

async function fetchBiocBatch(
	chunk: RequestedId[],
	format: BiocFormat,
	explicitFormat: boolean,
	encoding: BiocEncoding,
	endpoints: string[],
): Promise<{ docs: NormalizedDocument[]; usedXmlFallback: boolean }> {
	const idPath = chunk.map((item) => encodeURIComponent(item.id)).join(",");
	if (format === "xml") {
		const xmlUrl = new URL(`${BIOC_BASE}/BioC_xml/${idPath}/${encoding}`);
		endpoints.push(xmlUrl.toString());
		const { body, contentType, status } = await fetchNcbiText(xmlUrl, "application/xml, text/xml");
		const htmlCheck = isBiocHtmlOrNotFound(body, contentType);
		if (htmlCheck === "not_found") return { docs: [], usedXmlFallback: false };
		if (htmlCheck === "html_error") {
			throw new ScienceDatabaseRequestError("NCBI BioC XML yerine HTML/hata sayfası döndürdü.", status);
		}
		return { docs: normalizeXmlDocuments(body), usedXmlFallback: false };
	}

	const jsonUrl = new URL(`${BIOC_BASE}/BioC_json/${idPath}/${encoding}`);
	endpoints.push(jsonUrl.toString());
	const { body, contentType, status } = await fetchNcbiText(jsonUrl, "application/json");
	const htmlCheck = isBiocHtmlOrNotFound(body, contentType);
	if (htmlCheck === "not_found") return { docs: [], usedXmlFallback: false };
	if (htmlCheck === "html_error") {
		throw new ScienceDatabaseRequestError("NCBI BioC JSON yerine HTML/hata sayfası döndürdü.", status);
	}

	const trimmed = body.trim();
	if (!trimmed) return { docs: [], usedXmlFallback: false };
	try {
		const parsed = JSON.parse(trimmed);
		return { docs: normalizeJsonDocuments(parsed), usedXmlFallback: false };
	} catch {
		if (explicitFormat) {
			throw new ScienceDatabaseRequestError("NCBI BioC JSON yanıtı ayrıştırılamadı.", status);
		}
		const xmlUrl = new URL(`${BIOC_BASE}/BioC_xml/${idPath}/${encoding}`);
		endpoints.push(xmlUrl.toString());
		const xmlRes = await fetchNcbiText(xmlUrl, "application/xml, text/xml");
		const xmlCheck = isBiocHtmlOrNotFound(xmlRes.body, xmlRes.contentType);
		if (xmlCheck === "not_found") return { docs: [], usedXmlFallback: true };
		if (xmlCheck === "html_error") {
			throw new ScienceDatabaseRequestError("NCBI BioC XML yedek isteği HTML/hata sayfası döndürdü.", xmlRes.status);
		}
		return { docs: normalizeXmlDocuments(xmlRes.body), usedXmlFallback: true };
	}
}

export async function searchBioc(params: BiocSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const limit = safeLimit(params.limit);
	const abstractChars = safeAbstractChars(params.abstractChars);
	const parsed = parseQuery(params.query);
	const endpoints: string[] = [];

	const { notFoundDois, resolved } = parsed.ids.length >= limit || parsed.dois.length === 0
		? { notFoundDois: [] as string[], resolved: [] as RequestedId[] }
		: await resolveDoisViaIdConv(parsed.dois, endpoints);
	const allTargets = [...parsed.ids, ...resolved].slice(0, limit);
	const requestedTypes = new Map<string, "pmcid" | "pmid">();
	for (const target of allTargets) {
		const digits = target.id.replace(/^PMC/i, "");
		if (!requestedTypes.has(digits)) requestedTypes.set(digits, target.type);
	}
	const chunks: RequestedId[][] = [];
	for (let i = 0; i < allTargets.length; i += BATCH_CHUNK_SIZE) {
		chunks.push(allTargets.slice(i, i + BATCH_CHUNK_SIZE));
	}
	const batchResults = await mapWithConcurrency(chunks, 3, async (chunk) => {
		const chunkEndpoints: string[] = [];
		const batch = await fetchBiocBatch(chunk, parsed.format, parsed.explicitFormat, parsed.encoding, chunkEndpoints);
		return { batch, chunkEndpoints };
	});
	const allDocs: NormalizedDocument[] = [];
	let usedXmlFallback = false;
	for (const { batch, chunkEndpoints } of batchResults) {
		endpoints.push(...chunkEndpoints);
		allDocs.push(...batch.docs);
		if (batch.usedXmlFallback) usedXmlFallback = true;
	}

	const results = allDocs.map((doc) => normalizeBiocRecord(doc, abstractChars, requestedTypes));
	const matchedKeys = new Set<string>();
	for (const row of results) {
		if (typeof row.pmcid === "string") matchedKeys.add(row.pmcid.toUpperCase());
		if (typeof row.pmid === "string") matchedKeys.add(row.pmid);
		if (typeof row.id === "string") matchedKeys.add(row.id.toUpperCase());
	}
	const notFound = [
		...notFoundDois,
		...allTargets.filter((target) => !matchedKeys.has(target.id.toUpperCase())).map((target) => target.id),
	];

	const mode = parsed.format === "xml" ? "bioc_xml" : usedXmlFallback ? "bioc_xml_fallback" : "bioc_json";
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "bioc",
		mode,
		query: params.query,
		totalCount: results.length,
		returned: results.length,
		results,
		...(notFound.length ? { not_found: notFound } : {}),
		provenance: {
			docs: BIOC_DOCS,
			endpoints,
		},
	};
	});
}
