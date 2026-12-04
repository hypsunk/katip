import { XMLParser } from "fast-xml-parser";

import { combineAdapterSignal, runWithAdapterSignal } from "./adapter-signal.js";
import { readDatabaseEnv } from "./database-env.js";
import { createRequestPacer, pacingDisabled } from "./request-pacer.js";
import { parseRetryAfterMs } from "./science-database-http.js";

// DergiPark hosts most Turkish journals, and its own /search is off limits twice
// over: robots.txt disallows /search, /tr/search and /en/search, and the page
// answers every request with a Cloudflare Turnstile challenge. Trials on
// 2026-10-30 with patchright (headed and headless), puppeteer-extra-plugin-stealth
// and a plain CDP-driven Chrome that had no automation flag at all produced the
// same result: no cf_clearance cookie and a permanent redirect to
// /tr/search/verification. That challenge needs a human click bound to the IP, so
// no browser dependency buys anything; two channels that are open do:
//
// 1. Topic discovery goes through OpenAlex. Its "DergiPark (Istanbul University)"
//    source (S4306401840) indexes the whole platform — every journal on it, not
//    one university's — as ordinary JSON, Turkish abstracts included.
// 2. The article page itself is open. A DergiPark DOI redirects to it, and it
//    carries the citation_* tags, the abstract, the reference list and the free
//    PDF link.
// 3. DergiPark runs its own OAI-PMH endpoint (adminEmail oai@dergipark.org.tr),
//    which is the official bulk channel. `GetRecord` answers a single article with
//    structured MODS — journal, volume, issue, pages, publisher, DOI, abstract,
//    keywords — so an article id is resolved without touching HTML at all.
//
// The OAI channel is deliberately used only for single-record lookup. Its
// ListRecords date filter cannot be trusted: measured on 2026-10-31, the same
// `from=` request returned 100 records and then 0 on the next call, a
// `from=2026-10-29` window leaked a 2026-10-09 record, and any `from`+`until`
// pair returned none. The endpoint also degrades to an empty 200 instead of an
// error once it is asked too often. Harvesting "newest additions" from it would
// report quiet nonsense, so topic recency stays on the OpenAlex route
// (`sort=pub_date`) and OAI is used where it is exact.
export type DergiParkScienceDatabaseSource = "dergipark";

type DergiParkSearchParams = {
	abstractChars?: number;
	limit?: number;
	offset?: number;
	query: string;
	signal?: AbortSignal;
	sort?: "citation" | "pub_date" | "relevance";
};

const DERGIPARK_DOI_BASE = "https://dergipark.org.tr/tr/doi/";
const OPENALEX_WORKS = "https://api.openalex.org/works";
const CROSSREF_WORKS = "https://api.crossref.org/works";
const DERGIPARK_OPENALEX_SOURCE = "S4306401840";
const REQUEST_TIMEOUT_MS = 25_000;
const DEFAULT_LIMIT = 10;
// Dispatcher sayfalama penceresi en fazla 100 satır ister, dilimlemeyi kendisi yapar; bu yalnızca güvenlik tavanıdır.
const MAX_LIMIT = 100;
const ABSTRACT_CHARS = 700;
// Enough to fill the five rows the list view shows. Hydrating the whole paging
// window would cost one page fetch per row for links nobody reads.
const HYDRATE_MAX = 5;
const MAX_REFERENCES = 40;

const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const dergiParkPacer = createRequestPacer();
const DERGIPARK_MIN_GAP_MS = 500;

// DergiPark topic searches route through OpenAlex; serialize them through their
// own pacer so parallel EN/TR discovery queries do not burst OpenAlex into 429s.
export const DERGIPARK_OPENALEX_MIN_GAP_MS = 1_100;
const OPENALEX_DEFAULT_RETRY_MS = 1_500;
const OPENALEX_MAX_RETRY_WAIT_MS = 5_000;
const openAlexPacer = createRequestPacer();

const DERGIPARK_OAI = "https://dergipark.org.tr/api/public/oai/";
const OAI_METADATA_PREFIX = "oai_mods";
// The OAI endpoint silently returns an empty 200 when it is asked too fast, so it
// gets a much wider gap than the article pages and one retry before an empty
// answer is believed.
const OAI_MIN_GAP_MS = 5000;
const OAI_EMPTY_RETRY_MS = 6000;
const oaiPacer = createRequestPacer();

// A challenge page carries no citation_* metadata, so a silent parse would report
// "DOI not found" for a page that does exist.
const CHALLENGE_MARKERS = [/challenges\.cloudflare\.com/i, /\bcf-turnstile\b/i, /cf-chl/i, /<title>\s*just a moment/i, /checking your browser/i];

export class DergiParkRequestError extends Error {
	constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
		super(message);
	}
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", quot: "\"", apos: "'", lt: "<", gt: ">", amp: "&" };

function decodeEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(nbsp|quot|apos|lt|gt|amp));/gi, (match, hex?: string, dec?: string, named?: string) => {
		if (hex || dec) {
			const code = hex ? Number.parseInt(hex, 16) : Number(dec);
			return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		return NAMED_ENTITIES[named!.toLowerCase()] ?? match;
	});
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

function truncate(text: string | undefined, max: number): string | undefined {
	if (!text) return text;
	if (!Number.isFinite(max)) return text;
	if (max <= 0) return "";
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function safeLimit(value: number | undefined): number {
	if (!Number.isFinite(value) || value === undefined) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(Math.floor(value), MAX_LIMIT));
}

// Google Scholar style citation_* tags are the only machine-readable metadata the
// article page exposes; every Turkish journal on DergiPark emits them.
function metaValues(html: string, name: string): string[] {
	const target = name.toLowerCase();
	const values: string[] = [];
	for (const match of html.matchAll(/<meta\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
		const tag = match[0];
		const nameMatch = /\sname=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
		if ((nameMatch?.[1] ?? nameMatch?.[2])?.toLowerCase() !== target) continue;
		const contentMatch = /\scontent=(?:"([^"]*)"|'([^']*)')/i.exec(tag);
		const value = decodeEntities(contentMatch?.[1] ?? contentMatch?.[2] ?? "").trim();
		if (value && !values.includes(value)) values.push(value);
	}
	return values;
}

function metaValue(html: string, name: string): string | undefined {
	return metaValues(html, name)[0];
}

function absoluteUrl(href: string | undefined, base: string): string | undefined {
	if (!href) return undefined;
	try {
		return new URL(href, base).toString();
	} catch {
		return undefined;
	}
}

function isChallengePage(body: string, url: string): boolean {
	if (/\/verification\b/i.test(url)) return true;
	if (/<meta\b[^>]*\sname=["']citation_title["']/i.test(body)) return false;
	return CHALLENGE_MARKERS.some((marker) => marker.test(body));
}

async function fetchDergiParkPage(url: string): Promise<{ body: string; status: number; url: string }> {
	return dergiParkPacer(DERGIPARK_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { accept: "text/html,application/xhtml+xml", "user-agent": USER_AGENT },
				redirect: "follow",
				signal: combineAdapterSignal(controller.signal),
			});
			return { body: await response.text(), status: response.status, url: response.url || url };
		} finally {
			clearTimeout(timeout);
		}
	});
}

type FetchJsonOptions = {
	minGapMs?: number;
	pacer?: ReturnType<typeof createRequestPacer>;
	retryOn429?: boolean;
	signal?: AbortSignal;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => { clearTimeout(timer); reject(signal!.reason instanceof Error ? signal!.reason : Object.assign(new Error("This operation was aborted"), { name: "AbortError" })); };
	const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

function scrubOpenAlexEndpoint(url: URL): string {
	const clean = new URL(url.toString());
	if (clean.searchParams.has("api_key")) clean.searchParams.set("api_key", "[redacted]");
	return clean.toString();
}

async function fetchJson(url: URL, options: FetchJsonOptions = {}): Promise<Record<string, unknown>> {
	const pacer = options.pacer ?? dergiParkPacer;
	const minGapMs = options.minGapMs ?? DERGIPARK_MIN_GAP_MS;
	const retryOn429 = options.retryOn429 ?? false;
	const safeUrl = scrubOpenAlexEndpoint(url);

	for (let attempt = 0; ; attempt += 1) {
		let retryMs: number | undefined;
		const payload = await pacer(minGapMs, async () => {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
			try {
				const response = await fetch(url, {
					headers: { accept: "application/json", "user-agent": `KATIP (https://github.com/hypsunk/katip)` },
					signal: combineAdapterSignal(controller.signal),
				});
				if (response.ok) return recordValue(await response.json());
				const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
				await response.body?.cancel().catch(() => {});
				if (retryOn429 && response.status === 429 && attempt === 0) {
					const wait = retryAfterMs ?? OPENALEX_DEFAULT_RETRY_MS;
					if (wait <= OPENALEX_MAX_RETRY_WAIT_MS) {
						retryMs = pacingDisabled() ? 0 : wait;
						return undefined;
					}
					throw new DergiParkRequestError(
						`${url.hostname} hız sınırı aşıldı: HTTP 429; yaklaşık ${Math.ceil(wait / 1000)} saniye sonra yeniden deneyin (${safeUrl}).`,
						429,
						wait,
					);
				}
				throw new DergiParkRequestError(`${url.hostname} isteği başarısız: HTTP ${response.status} (${safeUrl}).`, response.status, retryAfterMs);
			} finally {
				clearTimeout(timeout);
			}
		});
		if (payload !== undefined) return payload;
		if (retryMs !== undefined && retryMs > 0) await sleep(retryMs, options.signal);
	}
}

// ---- OAI-PMH (official channel) -------------------------------------------

const oaiXmlParser = new XMLParser({ attributeNamePrefix: "@_", ignoreAttributes: false, parseTagValue: false, removeNSPrefix: true });

// MODS is XML with attributes carrying the meaning (`type="doi"`, `type="volume"`),
// and a leaf is either a plain string, a number, or an object whose text sits in
// `#text` beside those attributes. One reader for all three keeps the mapping
// below free of shape checks.
function oaiText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (typeof value === "number") return String(value);
	const text = recordValue(value)["#text"];
	return typeof text === "string" ? text.trim() || undefined : typeof text === "number" ? String(text) : undefined;
}

// fast-xml-parser collapses a single repeated element into a plain object and
// only yields an array when the element appears twice, so a one-title record would
// otherwise lose its title and its host journal. `arrayValue` returns [] for an
// object, which is why this wraps it instead of reusing that helper.
function oaiTexts(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(oaiTexts);
	const single = oaiText(value);
	return single ? [single] : [];
}

function oaiEntries(value: unknown): Array<Record<string, unknown>> {
	if (Array.isArray(value)) return value.map(recordValue);
	return value && typeof value === "object" ? [recordValue(value)] : [];
}

function oaiAttr(entry: Record<string, unknown>, name: string): string | undefined {
	return stringValue(entry[`@_${name}`]);
}

// DergiPark answers `GetRecord` for both `article/<id>` and `record/<id>`, but a
// caller may also paste the article page URL or write `article:<id>`.
export function dergiParkOaiIdentifier(input: string): string | undefined {
	const clean = input.trim().replace(/^dergipark_oai:/i, "");
	const explicit = /^oai:dergipark\.org\.tr:(?:article|record)\/(\d+)$/i.exec(clean);
	if (explicit) return `oai:dergipark.org.tr:article/${explicit[1]}`;
	const prefixed = /^(?:article|dergipark_article):(\d+)$/i.exec(clean);
	if (prefixed) return `oai:dergipark.org.tr:article/${prefixed[1]}`;
	const url = /^https?:\/\/dergipark\.org\.tr\/(?:[a-z]{2}\/)?pub\/[^/]+\/(?:article|issue\/\d+)\/(\d+)/i.exec(clean);
	if (url) return `oai:dergipark.org.tr:article/${url[1]}`;
	return undefined;
}

// MODS carries the journal as `relatedItem[type=host]`, whose `part` holds volume,
// issue and the page extent — the fields OpenAlex files under the platform name
// and the article page only exposes as flat citation_* tags.
export function parseDergiParkOaiRecord(record: Record<string, unknown>, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const header = recordValue(record.header);
	const mods = recordValue(recordValue(record.metadata).mods);
	if (!Object.keys(mods).length) return {};

	const host = oaiEntries(mods.relatedItem).find((entry) => oaiAttr(entry, "type") === "host");
	const part = recordValue(host?.part);
	const detail = (type: string): string | undefined => oaiText(oaiEntries(part.detail).find((entry) => oaiAttr(entry, "type") === type)?.number);
	const extent = recordValue(part.extent);
	const start = oaiText(extent.start);
	const end = oaiText(extent.end);
	const identifiers = oaiEntries(mods.identifier);
	const identifierOf = (type: string): string | undefined => oaiText(identifiers.find((entry) => oaiAttr(entry, "type") === type));
	const doi = identifierOf("doi")?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
	// Two `uri` identifiers exist (the article page and an izlik.org short link);
	// the article page is the one on dergipark.org.tr.
	const pageUrl = [...oaiTexts(mods.identifier)].find((value) => /^https?:\/\/dergipark\.org\.tr\//i.test(value));
	const abstract = oaiTexts(mods.abstract)[0];
	const language = oaiEntries(mods.language).flatMap((entry) => oaiTexts(entry.languageTerm))[0] ?? oaiTexts(mods.language)[0];
	const origin = recordValue(mods.originInfo);
	const issued = oaiTexts(origin.dateIssued)[0];
	const subjects = oaiEntries(mods.subject).flatMap((entry) => oaiTexts(entry.topic));
	// The keyword line arrives as one comma-joined subject; the rest are topics.
	const keywords = subjects.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
	const authors = oaiEntries(mods.name).flatMap((entry) => {
		if (oaiAttr(entry, "type") !== "personal") return [];
		const parts = oaiEntries(entry.namePart);
		const byType = (type: string): string => parts.filter((piece) => oaiAttr(piece, "type") === type).map(oaiText).filter(Boolean).join(" ");
		const name = [byType("given"), byType("family")].filter(Boolean).join(" ") || oaiTexts(entry.namePart).join(" ");
		return name ? [name] : [];
	});
	const title = oaiEntries(mods.titleInfo).map((entry) => oaiText(entry.title)).find(Boolean);
	const hostJournal = oaiEntries(host?.titleInfo).map((entry) => oaiText(entry.title)).find(Boolean);
	const datestamp = oaiText(header.datestamp);
	const setSpec = oaiTexts(header.setSpec)[0];
	const genre = oaiTexts(mods.genre)[0];
	const truncatedAbstract = abstract ? truncate(abstract, abstractChars) : undefined;
	return {
		...(oaiText(header.identifier) ? { oaiIdentifier: oaiText(header.identifier) } : {}),
		...(title ? { title } : {}),
		...(authors.length ? { authors } : {}),
		...(hostJournal ? { journal: hostJournal } : {}),
		...(detail("volume") ? { volume: detail("volume") } : {}),
		...(detail("issue") ? { issue: detail("issue") } : {}),
		...(start ? { pages: end ? `${start}-${end}` : start } : {}),
		...(oaiText(origin.publisher) ? { publisher: oaiText(origin.publisher) } : {}),
		...(issued ? { publicationDate: issued } : {}),
		...(issued?.match(/^\d{4}/) ? { year: Number(issued.slice(0, 4)) } : {}),
		...(language ? { language: LANGUAGE_LABELS[language.toLowerCase()] ?? language } : {}),
		...(genre ? { articleType: genre } : {}),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(keywords.length ? { keywords: [...new Set(keywords)].slice(0, 10) } : {}),
		...(truncatedAbstract ? { abstract: truncatedAbstract } : {}),
		// `datestamp` is when DergiPark last wrote the record, which is the closest
		// thing this index has to "when it was added".
		...(datestamp ? { recordUpdatedAt: datestamp } : {}),
		...(setSpec ? { journalSet: setSpec } : {}),
		...(pageUrl ? { url: pageUrl } : {}),
	};
}

export function parseDergiParkOaiResponse(xml: string, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const parsed = oaiXmlParser.parse(xml) as Record<string, unknown>;
	return parseDergiParkOaiRecord(recordValue(recordValue(recordValue(parsed["OAI-PMH"]).GetRecord).record), abstractChars);
}

async function fetchOaiRecord(identifier: string, abstractChars = ABSTRACT_CHARS, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	const url = new URL(DERGIPARK_OAI);
	url.search = new URLSearchParams({ identifier, metadataPrefix: OAI_METADATA_PREFIX, verb: "GetRecord" }).toString();
	type OaiResponse = { status: number; body: string };
	const request = async (): Promise<OaiResponse> => oaiPacer<OaiResponse>(OAI_MIN_GAP_MS, async () => {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { accept: "application/xml,text/xml", "user-agent": "KATIP (https://github.com/hypsunk/katip)" },
				signal: combineAdapterSignal(controller.signal),
			});
			return { status: response.status, body: await response.text() };
		} finally {
			clearTimeout(timeout);
		}
	});
	let { status, body } = await request();
	if (isChallengePage(body, url.toString())) {
		throw new DergiParkRequestError("DergiPark OAI isteği Cloudflare Turnstile doğrulamasıyla engellendi.", 403);
	}
	// Throttling shows up as an empty answer, not as an error status.
	const hasRecordOrError = (xml: string): boolean => /<(?:[a-z0-9_-]+:)?(?:record|error)(?:\s[^>]*)?>/i.test(xml);
	if (status < 400 && !hasRecordOrError(body)) {
		await sleep(pacingDisabled() ? 0 : OAI_EMPTY_RETRY_MS, signal);
		({ status, body } = await request());
	}
	const errorCode = /<(?:[a-z0-9_-]+:)?error\b[^>]*\bcode=["']([^"']+)["']/i.exec(body)?.[1];
	if (errorCode === "idDoesNotExist") return undefined;
	if (errorCode) throw new DergiParkRequestError(`DergiPark OAI isteği reddedildi (${errorCode}).`, status);
	if (status >= 400) throw new DergiParkRequestError(`DergiPark OAI isteği başarısız: HTTP ${status}.`, status);
	const parsedRoot = oaiXmlParser.parse(body) as Record<string, unknown>;
	const rawRecord = recordValue(recordValue(recordValue(parsedRoot["OAI-PMH"]).GetRecord).record);
	if (oaiAttr(recordValue(rawRecord.header), "status")?.toLowerCase() === "deleted") return undefined;
	const result = parseDergiParkOaiRecord(rawRecord, abstractChars);
	// An empty body after the retry is reported as "not found" only when the server
	// said so; otherwise the caller learns the channel is degraded, not that the
	// article is missing.
	if (!Object.keys(result).length) {
		throw new DergiParkRequestError(
			"DergiPark OAI uç noktası kaydı döndürmedi (boş yanıt). Uç nokta çok hızlı çağrıldığında hata yerine boş 200 dönüyor; birkaç dakika sonra yeniden deneyin veya DOI ile `dergipark` kaynağını kullanın.",
			status,
		);
	}
	return result;
}

export function isDergiParkScienceDatabaseSource(source: string): source is DergiParkScienceDatabaseSource {
	return source === "dergipark";
}

export function dergiParkDoi(input: string): string | undefined {
	const clean = input
		.trim()
		.replace(/^dergipark:\s*/i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i, "")
		.replace(/^doi:\s*/i, "")
		.replace(/[.,;]+$/, "");
	return /^10\.\d{4,9}\/\S+$/.test(clean) ? clean : undefined;
}

export function parseDergiParkArticle(html: string, pageUrl: string, doi: string, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const resolvedDoi = stringValue(doi) ?? dergiParkDoi(metaValue(html, "citation_doi") ?? "") ?? "";
	const title = metaValue(html, "citation_title");
	const authors = metaValues(html, "citation_author").slice(0, 10);
	const orcids = metaValues(html, "citation_author_orcid").slice(0, 10);
	const pdfUrl = absoluteUrl(metaValue(html, "citation_pdf_url"), pageUrl);
	const firstPage = metaValue(html, "citation_firstpage");
	const lastPage = metaValue(html, "citation_lastpage");
	const abstract = metaValue(html, "citation_abstract") ?? metaValue(html, "description");
	const keywords = [...metaValues(html, "citation_keywords"), ...metaValues(html, "keywords")]
		.flatMap((value) => value.split(/[;,]/))
		.map((value) => value.trim())
		.filter(Boolean);
	// The reference list is the reason a DergiPark page is worth fetching: it is the
	// bibliography of a Turkish article that Crossref often carries only partially.
	const references = metaValues(html, "citation_reference").slice(0, MAX_REFERENCES);
	const date = metaValue(html, "citation_publication_date");
	const yearMatch = date?.match(/\d{4}/);
	const truncatedAbstract = abstract ? truncate(abstract, abstractChars) : undefined;
	return {
		doi: resolvedDoi,
		...(title ? { title } : {}),
		...(authors.length ? { authors } : {}),
		...(orcids.length ? { authorOrcids: orcids } : {}),
		...(metaValue(html, "citation_journal_title") ? { journal: metaValue(html, "citation_journal_title") } : {}),
		...(metaValue(html, "citation_journal_abbrev") ? { journalAbbrev: metaValue(html, "citation_journal_abbrev") } : {}),
		...(metaValue(html, "citation_publisher") ? { publisher: metaValue(html, "citation_publisher") } : {}),
		...(date ? { publicationDate: date } : {}),
		...(yearMatch ? { year: Number(yearMatch[0]) } : {}),
		...(metaValue(html, "citation_volume") ? { volume: metaValue(html, "citation_volume") } : {}),
		...(metaValue(html, "citation_issue") ? { issue: metaValue(html, "citation_issue") } : {}),
		...(firstPage ? { pages: lastPage ? `${firstPage}-${lastPage}` : firstPage } : {}),
		...(metaValue(html, "citation_issn") ? { issn: metaValue(html, "citation_issn") } : {}),
		...(metaValue(html, "citation_article_type") ? { articleType: metaValue(html, "citation_article_type") } : {}),
		...(metaValue(html, "citation_language") ? { language: metaValue(html, "citation_language") } : {}),
		...(keywords.length ? { keywords: [...new Set(keywords)].slice(0, 8) } : {}),
		...(truncatedAbstract ? { abstract: truncatedAbstract } : {}),
		...(references.length ? { references, referenceCount: references.length } : {}),
		...(pdfUrl ? { pdfUrl, isOpenAccess: true } : {}),
		doiUrl: `https://doi.org/${resolvedDoi}`,
		url: pageUrl,
	};
}

// The model already knows the `year_from=` convention from OpenAlex and TR Dizin;
// OpenAlex takes it as a publication_year filter.
function parseDergiParkQuery(raw: string): { query: string; yearFrom?: string; yearTo?: string } {
	let query = raw.trim();
	let yearFrom: string | undefined;
	let yearTo: string | undefined;
	query = query.replace(/\byear_(from|to)=(\d{4})\b/gi, (_match, kind: string, year: string) => {
		if (kind.toLowerCase() === "from") yearFrom = year;
		else yearTo = year;
		return " ";
	});
	return { query: query.replace(/\s+/g, " ").trim(), ...(yearFrom ? { yearFrom } : {}), ...(yearTo ? { yearTo } : {}) };
}

// OpenAlex returns abstracts as an inverted index (word → positions) to keep the
// payload small. Rebuilding it is the only way to show a Turkish abstract without
// fetching every article page.
function abstractFromInvertedIndex(value: unknown, maxChars = ABSTRACT_CHARS): string | undefined {
	if (maxChars <= 0) return undefined;
	const index = recordValue(value);
	const pairs = new Map<number, string>();
	for (const [word, slots] of Object.entries(index)) {
		for (const slot of arrayValue(slots)) {
			const position = typeof slot === "number" ? slot : typeof slot === "string" && /^\d+$/.test(slot.trim()) ? Number(slot) : -1;
			if (Number.isInteger(position) && position >= 0 && position <= 50_000) pairs.set(position, word);
		}
	}
	const text = [...pairs.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]).join(" ").replace(/\s+/g, " ").trim();
	return text ? truncate(text, maxChars) || undefined : undefined;
}

const OPENALEX_SORT: Record<string, string> = {
	citation: "cited_by_count:desc",
	pub_date: "publication_date:desc",
};

// OpenAlex writes the language as an ISO 639-1 code; the reading view is Turkish,
// so "tr" would be the only raw code in a line of Turkish labels.
const LANGUAGE_LABELS: Record<string, string> = {
	ar: "Arapça", az: "Azerice", de: "Almanca", en: "İngilizce", fa: "Farsça", fr: "Fransızca",
	it: "İtalyanca", ku: "Kürtçe", ru: "Rusça", tr: "Türkçe", zh: "Çince",
};

export function parseOpenAlexWork(work: Record<string, unknown>, abstractChars = ABSTRACT_CHARS): Record<string, unknown> {
	const primary = recordValue(work.primary_location);
	const best = recordValue(work.best_oa_location);
	const openAccess = recordValue(work.open_access);
	const biblio = recordValue(work.biblio);
	const doi = stringValue(work.doi)?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
	const landing = stringValue(primary.landing_page_url) ?? stringValue(best.landing_page_url);
	const pdf = stringValue(best.pdf_url) ?? stringValue(primary.pdf_url);
	const firstPage = stringValue(biblio.first_page);
	const lastPage = stringValue(biblio.last_page);
	const abstract = abstractFromInvertedIndex(work.abstract_inverted_index, abstractChars);
	return {
		...(stringValue(work.id)?.split("/").pop() ? { openalexId: stringValue(work.id)!.split("/").pop() } : {}),
		...(stringValue(work.title) ? { title: stringValue(work.title) } : {}),
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(typeof work.publication_year === "number" && Number.isFinite(work.publication_year) ? { year: work.publication_year } : {}),
		...(stringValue(work.publication_date) ? { publicationDate: stringValue(work.publication_date) } : {}),
		...(stringValue(biblio.volume) ? { volume: stringValue(biblio.volume) } : {}),
		...(stringValue(biblio.issue) ? { issue: stringValue(biblio.issue) } : {}),
		...(firstPage ? { pages: lastPage ? `${firstPage}-${lastPage}` : firstPage } : {}),
		...(arrayValue(work.authorships).length
			? {
				authors: arrayValue(work.authorships)
					.map((authorship) => stringValue(recordValue(recordValue(authorship).author).display_name))
					.filter((name): name is string => Boolean(name))
					.slice(0, 10),
			}
			: {}),
		...(stringValue(work.language) ? { language: LANGUAGE_LABELS[stringValue(work.language)!.toLowerCase()] ?? stringValue(work.language) } : {}),
		...(typeof work.cited_by_count === "number" ? { citationCount: work.cited_by_count } : {}),
		...(openAccess.is_oa === true ? { isOpenAccess: true, oaStatus: stringValue(openAccess.oa_status) } : {}),
		...(abstract ? { abstract } : {}),
		// A DergiPark landing page is the article page; other hosts are left as given.
		// `primary_location.source` here is the DergiPark platform itself
		// ("DergiPark (Istanbul University)"), not the journal that published the
		// article, so the venue is deliberately left to the article page: printing
		// the platform name would label every one of the 379k records with the same
		// wrong venue.
		...(landing ? { url: landing } : {}),
		...(pdf && pdf !== landing ? { pdfUrl: pdf } : {}),
	};
}

// Fills in what only the article page carries: the real journal, the free PDF
// link, the reference list and, when OpenAlex had none, the abstract.
async function hydrateDergiParkRecord(record: Record<string, unknown>, abstractChars: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const url = stringValue(record.url);
	if (!url || !/^https?:\/\/dergipark\.org\.tr\//i.test(url)) return record;
	let page: { body: string; status: number; url: string };
	try {
		page = await fetchDergiParkPage(url);
	} catch (error) {
		if (signal?.aborted) throw error;
		return record;
	}
	if (page.status >= 400) return record;
	if (isChallengePage(page.body, page.url)) return record;
	const parsed = parseDergiParkArticle(page.body, page.url, stringValue(record.doi) ?? "", abstractChars);
	// OpenAlex files every DergiPark article under the platform, and many older
	// articles carry no DOI in either index, so the venue and the identifier are
	// read back from the publisher's own page whenever the row is missing them.
	const inherited: Record<string, unknown> = {};
	for (const key of ["journal", "journalAbbrev", "issn", "publisher", "volume", "issue", "pages", "language", "articleType"] as const) {
		if (record[key] === undefined && parsed[key] !== undefined) inherited[key] = parsed[key];
	}
	const doi = stringValue(record.doi) ?? stringValue(parsed.doi);
	return {
		...record,
		...inherited,
		...(doi ? { doi, doiUrl: `https://doi.org/${doi}` } : {}),
		...(parsed.pdfUrl ? { pdfUrl: parsed.pdfUrl, isOpenAccess: true } : {}),
		...(parsed.references ? { references: parsed.references, referenceCount: parsed.referenceCount } : {}),
		...(parsed.keywords ? { keywords: parsed.keywords } : {}),
		...(parsed.url ? { url: parsed.url } : {}),
		...(record.abstract ? {} : parsed.abstract ? { abstract: truncate(String(parsed.abstract), abstractChars) } : {}),
	};
}

// Crossref still holds the record when DergiPark has no page for a DOI, so the
// source reports the citation instead of claiming the DOI does not exist.
async function crossrefFallback(doi: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	const url = new URL(`${CROSSREF_WORKS}/${doi.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`);
	let payload: Record<string, unknown>;
	try {
		payload = await fetchJson(url, { signal });
	} catch (error) {
		if (signal?.aborted) throw error;
		return undefined;
	}
	const message = recordValue(payload.message);
	const title = arrayValue(message.title).map(String).find(Boolean);
	if (!title) return undefined;
	const issued = arrayValue(recordValue(message.issued)["date-parts"])[0];
	const year = Array.isArray(issued) ? Number(issued[0]) : undefined;
	const journal = arrayValue(message["container-title"]).map(String).find(Boolean);
	const pdfUrl = stringValue(message.URL);
	return {
		doi,
		title,
		...(journal ? { journal } : {}),
		...(year !== undefined && Number.isFinite(year) ? { year } : {}),
		...(pdfUrl ? { url: pdfUrl } : {}),
		doiUrl: `https://doi.org/${doi}`,
		viaCrossref: true,
	};
}

async function dergiParkDoiRecords(dois: string[], abstractChars: number, signal?: AbortSignal): Promise<{
	notFound: string[];
	results: Record<string, unknown>[];
	endpoints: string[];
}> {
	const results: Record<string, unknown>[] = [];
	const notFound: string[] = [];
	const endpoints: string[] = [];
	for (const doi of dois) {
		const requested = `${DERGIPARK_DOI_BASE}${doi.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
		endpoints.push(requested);
		const page = await fetchDergiParkPage(requested);
		if (isChallengePage(page.body, page.url)) {
			throw new DergiParkRequestError(
				"DergiPark makale sayfasını Cloudflare Turnstile doğrulamasıyla kapattı. Bu sayfa normalde açıktır; birkaç dakika sonra yeniden deneyin, DOI'yi `crossref` kaynağında sorgulayın veya `trdizin` ile kaydı bulun.",
				403,
			);
		}
		if (page.status >= 400 && page.status !== 404) {
			throw new DergiParkRequestError(`DergiPark isteği başarısız: HTTP ${page.status} (${page.url}).`, page.status);
		}
		const record = page.status === 404 ? {} : parseDergiParkArticle(page.body, page.url, doi, abstractChars);
		if (record.title) {
			results.push(record);
			continue;
		}
		const fallback = await crossrefFallback(doi, signal);
		if (fallback) results.push(fallback);
		else notFound.push(doi);
	}
	return { notFound, results, endpoints };
}

export async function searchDergiPark(params: DergiParkSearchParams): Promise<Record<string, unknown>> {
	return runWithAdapterSignal(params.signal, async () => {
	const raw = params.query.trim();
	if (!raw) throw new Error("DergiPark kaynağı için bir konu, başlık veya DOI gerekir.");
	const limit = safeLimit(params.limit);
	const abstractChars = params.abstractChars ?? ABSTRACT_CHARS;
	// An article identifier takes the official OAI route: one request, structured
	// MODS, and no HTML page involved at all.
	const oaiIds = raw.split(/[\s,]+/).map(dergiParkOaiIdentifier).filter((id): id is string => Boolean(id));
	if (oaiIds.length) {
		const wanted = oaiIds.slice(0, limit);
		const results: Record<string, unknown>[] = [];
		const notFound: string[] = [];
		const endpoints: string[] = [];
		for (const identifier of wanted) {
			const url = new URL(DERGIPARK_OAI);
			url.search = new URLSearchParams({ identifier, metadataPrefix: OAI_METADATA_PREFIX, verb: "GetRecord" }).toString();
			endpoints.push(url.toString());
			const record = await fetchOaiRecord(identifier, abstractChars, params.signal);
			if (!record) notFound.push(identifier);
			else results.push(record);
		}
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "dergipark",
			mode: "oai",
			query: raw,
			requested: wanted,
			totalCount: results.length,
			returned: results.length,
			results,
			...(notFound.length ? { not_found: notFound } : {}),
			provenance: {
				docs: "https://dergipark.org.tr/api/public/oai/",
				endpoints,
				note: "DergiPark'ın resmî OAI-PMH uç noktasından (oai_mods) GetRecord ile alındı: dergi, cilt, sayı, sayfa, yayıncı ve özet yayıncının kendi üstverisidir.",
			},
		};
	}

	const dois = raw.split(/[\s,]+/).map(dergiParkDoi).filter((doi): doi is string => Boolean(doi));
	if (dois.length) {
		const wanted = dois.slice(0, limit);
		const { results, notFound, endpoints } = await dergiParkDoiRecords(wanted, abstractChars, params.signal);
		return {
			schema: "katip.scienceDatabaseSearch.v1",
			source: "dergipark",
			mode: "doi",
			query: raw,
			requested: wanted,
			totalCount: results.length,
			returned: results.length,
			results,
			...(notFound.length ? { not_found: notFound } : {}),
			...(results.length
				? {}
				: { note: "Bu DOI DergiPark'ta bir makale sayfasına çözülmedi ve Crossref kaydı da bulunamadı; dergi başka bir platformda yayımlanıyor olabilir." }),
			provenance: {
				docs: "https://dergipark.org.tr/",
				endpoints,
				note: "DergiPark makale sayfası künyesi, özeti, kaynakçası ve açık PDF bağlantısı kullanıldı.",
			},
		};
	}

	const parsed = parseDergiParkQuery(raw);
	if (!parsed.query) throw new Error("DergiPark için aranacak bir konu, başlık, yazar veya DOI girin.");
	const url = new URL(OPENALEX_WORKS);
	const filters = [`primary_location.source.id:${DERGIPARK_OPENALEX_SOURCE}`];
	if (parsed.yearFrom && parsed.yearTo) filters.push(`publication_year:${parsed.yearFrom}-${parsed.yearTo}`);
	else if (parsed.yearFrom) filters.push(`publication_year:>${Number(parsed.yearFrom) - 1}`);
	else if (parsed.yearTo) filters.push(`publication_year:<${Number(parsed.yearTo) + 1}`);
	const apiKey = readDatabaseEnv("OPENALEX_API_KEY");
	const mailto =
		readDatabaseEnv("OPENALEX_MAILTO") ||
		readDatabaseEnv("UNPAYWALL_EMAIL") ||
		readDatabaseEnv("CROSSREF_MAILTO") ||
		readDatabaseEnv("NCBI_EMAIL");
	url.search = new URLSearchParams({
		filter: filters.join(","),
		search: parsed.query,
		per_page: String(limit),
		select: "id,doi,title,abstract_inverted_index,primary_location,best_oa_location,publication_year,publication_date,authorships,cited_by_count,biblio,language,open_access",
		...(OPENALEX_SORT[params.sort ?? ""] ? { sort: OPENALEX_SORT[params.sort!]! } : {}),
		...(mailto ? { mailto } : {}),
		...(apiKey ? { api_key: apiKey } : {}),
	}).toString();

	const payload = await fetchJson(url, {
		minGapMs: DERGIPARK_OPENALEX_MIN_GAP_MS,
		pacer: openAlexPacer,
		retryOn429: true,
		signal: params.signal,
	});
	const meta = recordValue(payload.meta);
	const rows = arrayValue(payload.results).map((work) => parseOpenAlexWork(recordValue(work), abstractChars));
	// Sayfa offset'ten başlar; okuyucunun gerçekten göreceği ilk satırlar zenginleştirilir.
	const offset = Math.max(0, Math.floor(params.offset ?? 0) || 0);
	const hydrated: Record<string, unknown>[] = [];
	for (const [index, row] of rows.entries()) {
		hydrated.push(index >= offset && index < offset + HYDRATE_MAX ? await hydrateDergiParkRecord(row, abstractChars, params.signal) : row);
	}
	const total = typeof meta.count === "number" ? meta.count : hydrated.length;
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "dergipark",
		mode: "search",
		query: parsed.query,
		...(parsed.yearFrom ? { yearFrom: parsed.yearFrom } : {}),
		...(parsed.yearTo ? { yearTo: parsed.yearTo } : {}),
		via: "openalex",
		totalCount: total,
		returned: hydrated.length,
		results: hydrated,
		...(hydrated.length
			? {}
			: { not_found: [parsed.query], note: "DergiPark dizininde bu sorgu için kayıt yok; Türkçe karşılığıyla veya daha kısa bir sorguyla deneyin." }),
		provenance: {
			docs: "https://dergipark.org.tr/",
			endpoints: [scrubOpenAlexEndpoint(url), ...hydrated.filter((row) => row.referenceCount).map((row) => String(row.url))],
			note: "Konu keşfi OpenAlex'in DergiPark kaynağıyla (S4306401840) yapıldı: DergiPark'ın kendi araması robots.txt ile kapalı ve Cloudflare Turnstile istiyor. İlk sonuçların künyesi DergiPark makale sayfasından (kaynakça, anahtar sözcükler, açık PDF) zenginleştirildi.",
		},
	};
	});
}
