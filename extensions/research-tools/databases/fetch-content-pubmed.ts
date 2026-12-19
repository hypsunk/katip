// `fetch_content` PubMed/PMC ön-yönlendirme ve yedek kancası — `readable` kipinde
// (kimlik doğrulamasız) PMC ve PubMed URL'lerini `tool_call` aşamasında ayırıp
// HTML kazıma / reCAPTCHA tetiklemeden doğrudan resmî Europe PMC JATS XML,
// NCBI BioC OA ve NCBI E-utilities API'lerinden getirir; domain policy kurallarına
// uyar. Ön-yönlendirilmeyen (ör. `mode: "answer"` hatalı) çağrılar için `tool_result`
// onarım katmanı korunur.
import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { getPiWebSearchConfigPath, type PiWebAccessConfig } from "../../../dist/pi/web-access.js";
import { mapWithConcurrency } from "./database-utils.js";
import {
	annotateSummaryPdfStubs,
	applyGenericPdfGuards,
	buildRepairedFetchDetails,
	guardGenericPdfFilename,
	MAX_REPAIRED_INLINE_BYTES,
	MAX_REPAIRED_INLINE_CHARS,
	parseExtractedPdfStub,
	readCachedFetchEntries,
	rebuildBoundedFetchText,
	type BoundedFetchTextResult,
	type ExtractedPdfStubInfo,
	type FetchEntry,
	type GuardedPdfCopyResult,
} from "./fetch-content-format.js";
import {
	collectInputUrls,
	DOMAIN_POLICY_ERROR_PATTERNS,
	extractRawErrorFromContent,
	PDF_STUB_PATTERNS,
	stripPiWebFallbackOptions,
} from "./fetch-content-helpers.js";

export {
	annotateSummaryPdfStubs,
	applyGenericPdfGuards,
	buildRepairedFetchDetails,
	guardGenericPdfFilename,
	MAX_REPAIRED_INLINE_BYTES,
	MAX_REPAIRED_INLINE_CHARS,
	parseExtractedPdfStub,
	rebuildBoundedFetchText,
	type BoundedFetchTextResult,
	type ExtractedPdfStubInfo,
	type GuardedPdfCopyResult,
};

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const PUBMED_PATH = /^\/(\d+)\/?$/;
const PMC_HOSTS = new Set(["pmc.ncbi.nlm.nih.gov", "www.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"]);
const PMC_ARTICLE_PATH = /^\/(?:pmc\/)?articles\/(PMC\d+)(?:\/.*)?$/i;
// Bu eşiğin altındaki gövde gerçek bir PubMed sayfası olamaz; sayfa iskeleti ya da hata metnidir.
const MIN_HEALTHY_CONTENT_CHARS = 200;
const BOT_SHELL_MARKERS = ["Checking your browser", "reCAPTCHA", "DDoS-Guard", "cf-browser-verification"];
// NCBI efetch tek istekte en fazla 100 kimlik kabul eder.
const PMID_BATCH_SIZE = 100;
const MAX_PENDING_INTERCEPTS = 64;
// Tek hook çağrısında onarılacak en fazla kimlik; fazlası açık hatayla işaretlenir.
export const MAX_REPAIR_PMIDS = 200;
export const MAX_REPAIR_PMCIDS = 8;

const ABSTRACT_HEADING = "PubMed kaydı — özet ve üstveri; tam metin değil";
const API_NOTE = "PubMed HTML sayfası kullanılabilir içerik vermedi; kayıt NCBI E-utilities üstveri/özet API'sinden alındı. Bu bir özet ve üstveri kaydıdır, açılmış tam metin değildir.";
const PUBMED_PREROUTED_NOTE = "PubMed URL'si HTML kazıma yerine doğrudan resmî NCBI E-utilities üstveri/özet API'sine ön-yönlendirildi. Bu bir özet ve üstveri kaydıdır, açılmış tam metin değildir.";
const PMC_FULLTEXT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi; tam metin KATIP Europe PMC / NCBI BioC açık erişim API'sinden alındı.";
const PMC_ABSTRACT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi ve tam metin XML açık erişimde değildi; özet ve üstveri Europe PMC API'sinden alındı (tam metin değil).";
const PMC_PREROUTED_FULLTEXT_NOTE = "PMC URL'si HTML kazıma ve reCAPTCHA tetiklemekten kaçınmak için doğrudan resmî Europe PMC / NCBI BioC açık erişim API'sine ön-yönlendirildi.";
const PMC_PREROUTED_ABSTRACT_NOTE = "PMC URL'si doğrudan resmî Europe PMC / NCBI BioC açık erişim API'sine ön-yönlendirildi; tam metin XML açık erişimde değildi, özet ve üstveri döndürüldü (tam metin değil).";

export type PubMedFetchFallbackOptions = {
	readEnv?: (key: string) => string | undefined;
	loadConfig?: () => PiWebAccessConfig;
	pdfDir?: string;
};

type InterceptedTarget = { index: number; url: string; kind: "pubmed" | "pmc"; id: string };
type PendingIntercept = {
	originalUrls: string[];
	remainingUrls: string[];
	intercepted: InterceptedTarget[];
};
type ParsedDomainPolicy = { allow: string[]; deny: string[] } | "fail-closed";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const MAX_WEB_SEARCH_CONFIG_BYTES = 1_048_576;
const POLICY_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function normalizePolicyHost(raw: string): string | undefined {
	const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (!host || /\s|[\\/?:#@]/.test(host)) return undefined;
	if (isIP(host)) return host;
	if (host.length > 253 || !POLICY_HOSTNAME_RE.test(host)) return undefined;
	return host;
}

function parseDomainList(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return undefined;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		const normalized = normalizePolicyHost(item);
		if (!normalized) return undefined;
		out.push(normalized);
	}
	return out;
}

function readStrictWebSearchConfig(options: PubMedFetchFallbackOptions): Record<string, unknown> | undefined | "fail-closed" {
	if (options.loadConfig) {
		const loaded = asRecord(options.loadConfig());
		return loaded ?? "fail-closed";
	}
	const agentDir = (options.readEnv ? options.readEnv("PI_CODING_AGENT_DIR") : process.env.PI_CODING_AGENT_DIR)?.trim();
	const configPath = agentDir ? join(agentDir, "web-search.json") : getPiWebSearchConfigPath();
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(configPath);
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : "fail-closed";
	}
	if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_WEB_SEARCH_CONFIG_BYTES) return "fail-closed";
	const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
	return asRecord(parsed) ?? "fail-closed";
}

function readFetchDomainPolicy(options: PubMedFetchFallbackOptions): ParsedDomainPolicy {
	try {
		const config = readStrictWebSearchConfig(options);
		if (config === "fail-closed") return "fail-closed";
		if (!config) return { allow: [], deny: [] };
		const rawFetch = config.fetchContent;
		if (rawFetch === undefined || rawFetch === null) return { allow: [], deny: [] };
		const fetchRec = asRecord(rawFetch);
		if (!fetchRec) return "fail-closed";
		const rawPolicy = fetchRec.domainPolicy;
		if (rawPolicy === undefined || rawPolicy === null) return { allow: [], deny: [] };
		const policyRec = asRecord(rawPolicy);
		if (!policyRec) return "fail-closed";
		const allow = parseDomainList(policyRec.allow);
		const deny = parseDomainList(policyRec.deny);
		if (!allow || !deny) return "fail-closed";
		return { allow, deny };
	} catch {
		return "fail-closed";
	}
}

function domainMatches(hostname: string, entry: string): boolean {
	return hostname === entry || hostname.endsWith(`.${entry}`);
}

function isAllowedByDomainPolicy(rawUrl: string, policy: ParsedDomainPolicy): boolean {
	if (policy === "fail-closed") return false;
	if (policy.allow.length === 0 && policy.deny.length === 0) return true;
	let hostname: string;
	try {
		hostname = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	} catch {
		return false;
	}
	if (policy.deny.some((entry) => domainMatches(hostname, entry))) return false;
	if (policy.allow.length > 0 && !policy.allow.some((entry) => domainMatches(hostname, entry))) return false;
	return true;
}

/** `pi-web-access/fetch-params.ts` önceliğiyle (`urls` doluysa `url` yok sayılır) tekil URL listesini çıkarır. */
function collectNormalizedCallUrls(input: Record<string, unknown>): string[] {
	const seen = new Set<string>();
	const list: string[] = [];
	if (Array.isArray(input.urls)) {
		for (const item of input.urls) {
			if (typeof item !== "string") continue;
			const clean = item.trim();
			if (clean && !seen.has(clean)) {
				seen.add(clean);
				list.push(clean);
			}
		}
	}
	if (list.length > 0) return list;
	if (typeof input.url === "string" && input.url.trim()) return [input.url.trim()];
	return [];
}

/** Yalnız tam host `pubmed.ncbi.nlm.nih.gov` ve `/<pmid>` yolu PubMed kaydıdır. */
export function pubmedPmid(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	if (parsed.hostname.toLowerCase() !== PUBMED_HOST) return undefined;
	return PUBMED_PATH.exec(parsed.pathname)?.[1];
}

/** `pmc.ncbi.nlm.nih.gov/articles/PMC...` ve `ncbi.nlm.nih.gov/pmc/articles/PMC...` (alt `/pdf/` yolları dâhil) yollarını tanır. */
export function pmcIdFromUrl(url: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
	const host = parsed.hostname.toLowerCase();
	if (!PMC_HOSTS.has(host)) return undefined;
	const match = PMC_ARTICLE_PATH.exec(parsed.pathname);
	if (!match?.[1]) return undefined;
	if (host !== "pmc.ncbi.nlm.nih.gov" && !parsed.pathname.toLowerCase().startsWith("/pmc/")) return undefined;
	return match[1].toUpperCase();
}

function looksLikeBotShell(content: string): boolean {
	if (content.length >= 1_500) return false;
	const lower = content.toLowerCase();
	return BOT_SHELL_MARKERS.some((marker) => lower.includes(marker.toLowerCase()));
}

/** Kayıt yoksa, hata taşıyorsa, gövde boş/kısaysa ya da tarayıcı doğrulama kabuğuysa onarım gerekir. */
function needsRepair(entry: FetchEntry | undefined, mode?: string, eventIsError?: boolean): boolean {
	if (!entry) return true;
	const error = stringField(entry, "error");
	if (error) return !DOMAIN_POLICY_ERROR_PATTERNS.some((p) => p.test(error));
	const content = typeof entry.content === "string" ? entry.content : "";
	if (PDF_STUB_PATTERNS.some((p) => p.test(content))) return false;
	if (looksLikeBotShell(content)) return true;
	if (mode === "answer") {
		return Boolean(eventIsError && content.length < MIN_HEALTHY_CONTENT_CHARS);
	}
	return content.length < MIN_HEALTHY_CONTENT_CHARS;
}

function authorLine(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	const names = value
		.map((item) => {
			const author = asRecord(item);
			if (!author) return undefined;
			const collective = stringField(author, "collectiveName");
			if (collective) return collective;
			const last = stringField(author, "lastName");
			const fore = stringField(author, "foreName") ?? stringField(author, "initials");
			if (last && fore) return `${last} ${fore}`;
			return last ?? fore;
		})
		.filter((name): name is string => Boolean(name));
	return names.length ? names.join(", ") : undefined;
}

function journalLine(record: Record<string, unknown>): string | undefined {
	const journal = asRecord(record.journal);
	const title = stringField(journal, "title") ?? stringField(journal, "isoAbbreviation");
	const date = asRecord(record.publicationDate);
	const stamp = date
		? [stringField(date, "year"), stringField(date, "month"), stringField(date, "day")].filter(Boolean).join("-")
		: undefined;
	if (title && stamp) return `${title} (${stamp})`;
	return title ?? stamp;
}

/** Gerçek PubMed kaydından modelin okuyacağı özet/üstveri metni. */
function recordContent(record: Record<string, unknown>): string {
	const lines: string[] = [ABSTRACT_HEADING, ""];
	lines.push(`Başlık: ${stringField(record, "title") ?? "sağlanmadı"}`);
	lines.push(`Yazarlar: ${authorLine(record.authors) ?? "sağlanmadı"}`);
	lines.push(`Dergi/tarih: ${journalLine(record) ?? "sağlanmadı"}`);
	lines.push(`PMID: ${stringField(record, "pmid") ?? "sağlanmadı"}`);
	lines.push(`DOI: ${stringField(record, "doi") ?? "sağlanmadı"}`);
	const pmcid = stringField(record, "pmcid");
	if (pmcid) lines.push(`PMCID: ${pmcid}`);
	lines.push("");
	const abstract = stringField(record, "abstract");
	lines.push(abstract ? `Özet:\n${abstract}` : "Özet: sağlanmadı (PubMed kaydında özet metni yok).");
	return lines.join("\n");
}

/** Onarım/ön-yönlendirme gereken PMID'ler için tek toplu efetch; kayıtlar dönen `pmid` ile eşlenir. */
async function fetchRecords(pmids: string[], signal?: AbortSignal): Promise<{ records: Map<string, Record<string, unknown>>; endpoints: string[]; failedPmids: Map<string, string> }> {
	const records = new Map<string, Record<string, unknown>>();
	const endpoints: string[] = [];
	const failedPmids = new Map<string, string>();
	const { searchPubMed } = pmids.length > 0 ? await import("./science-database-pubmed.js") : { searchPubMed: undefined };
	const batches: string[][] = [];
	for (let index = 0; index < pmids.length; index += PMID_BATCH_SIZE) {
		batches.push(pmids.slice(index, index + PMID_BATCH_SIZE));
	}
	const batchOutcomes = await mapWithConcurrency(batches, 3, async (batch) => {
		if (signal?.aborted) return { batch, error: "İstek iptal edildi" as string };
		try {
			const payload = await searchPubMed!({ query: `pmid:${batch.join(",")}`, limit: batch.length, signal });
			return { batch, payload };
		} catch (error) {
			return { batch, error: error instanceof Error ? error.message : String(error) };
		}
	});
	for (const outcome of batchOutcomes) {
		if ("error" in outcome) {
			for (const id of outcome.batch) failedPmids.set(id, outcome.error!);
			continue;
		}
		const results = Array.isArray(outcome.payload.results) ? outcome.payload.results : [];
		for (const item of results) {
			const record = asRecord(item);
			const pmid = stringField(record, "pmid");
			if (record && pmid) records.set(pmid, record);
		}
		const provenance = asRecord(outcome.payload.provenance);
		for (const endpoint of Array.isArray(provenance?.endpoints) ? provenance.endpoints : []) {
			if (typeof endpoint === "string" && !endpoints.includes(endpoint)) endpoints.push(endpoint);
		}
	}
	return { records, endpoints, failedPmids };
}

function formatPmcSections(record: Record<string, unknown>, sourceLabel: string): string {
	const isFullText = record.fullTextAvailable === true && Array.isArray(record.sections) && record.sections.length > 0;
	const lines: string[] = [
		isFullText
			? `PMC tam metin kaydı (${sourceLabel})`
			: "PMC kaydı — özet ve üstveri; tam metin XML açık erişimde değil",
		"",
	];
	lines.push(`Başlık: ${stringField(record, "title") ?? "sağlanmadı"}`);
	const authors = Array.isArray(record.authors)
		? record.authors.filter((a): a is string => typeof a === "string" && Boolean(a.trim())).join(", ")
		: stringField(record, "authors");
	lines.push(`Yazarlar: ${authors || "sağlanmadı"}`);
	const journal = stringField(record, "journal");
	const year = record.publicationYear ?? record.year;
	if (journal || year) lines.push(`Dergi/yıl: ${[journal, year ? `(${year})` : ""].filter(Boolean).join(" ")}`);
	const pmcid = stringField(record, "pmcid");
	const pmid = stringField(record, "pmid");
	const doi = stringField(record, "doi");
	if (pmcid) lines.push(`PMCID: ${pmcid}`);
	if (pmid) lines.push(`PMID: ${pmid}`);
	if (doi) lines.push(`DOI: ${doi}`);
	lines.push("");
	const abstract = stringField(record, "abstract");
	if (abstract) lines.push(`## Özet`, "", abstract, "");
	if (isFullText && Array.isArray(record.sections)) {
		for (const rawSec of record.sections) {
			const sec = asRecord(rawSec);
			const snippet = stringField(sec, "textSnippet");
			if (!snippet) continue;
			const heading = stringField(sec, "title") ?? stringField(sec, "sectionType") ?? "Bölüm";
			const rawCharCount = typeof sec?.charCount === "number" && Number.isFinite(sec.charCount) ? sec.charCount : undefined;
			const isTruncated = sec?.truncated === true || (rawCharCount !== undefined && rawCharCount > snippet.length && snippet.endsWith("..."));
			const shownChars = isTruncated && snippet.endsWith("...") ? snippet.length - 3 : snippet.length;
			lines.push(`## ${heading}`, "", snippet);
			if (isTruncated) {
				lines.push(
					rawCharCount !== undefined
						? `*[Bölüm kısaltıldı: ${shownChars}/${rawCharCount} karakter gösteriliyor]*`
						: "*[Bölüm kısaltıldı]*",
				);
			}
			lines.push("");
		}
		if (typeof record.sectionCount === "number" && Number.isFinite(record.sectionCount) && record.sectionCount > record.sections.length) {
			lines.push(`*[Not: Toplam ${record.sectionCount} bölümden ilk ${record.sections.length} bölüm gösteriliyor.]*`, "");
		}
	}
	return lines.join("\n").trim();
}

async function fetchPmcArticle(
	pmcid: string,
	signal?: AbortSignal,
	options: { preRouted?: boolean } = {},
): Promise<{ title?: string; content: string; contentScope: "fulltext" | "abstract"; endpoints: string[]; note: string } | { error: string }> {
	const endpoints: string[] = [];
	let epmcRecord: Record<string, unknown> | undefined;
	const errors: string[] = [];
	const fullTextNote = options.preRouted ? PMC_PREROUTED_FULLTEXT_NOTE : PMC_FULLTEXT_NOTE;
	const abstractNote = options.preRouted ? PMC_PREROUTED_ABSTRACT_NOTE : PMC_ABSTRACT_NOTE;

	try {
		const { searchEuropePmcFullText } = await import("./science-database-europepmc-fulltext.js");
		const payload = await searchEuropePmcFullText({ query: `fulltext:${pmcid}`, limit: 1, signal });
		const prov = asRecord(payload.provenance);
		for (const ep of Array.isArray(prov?.endpoints) ? prov.endpoints : []) {
			if (typeof ep === "string" && !endpoints.includes(ep)) endpoints.push(ep);
		}
		const first = Array.isArray(payload.results) ? asRecord(payload.results[0]) : undefined;
		if (first) {
			epmcRecord = first;
			if (first.fullTextAvailable === true && Array.isArray(first.sections) && first.sections.length > 0) {
				return {
					title: stringField(first, "title"),
					content: formatPmcSections(first, "Europe PMC JATS XML"),
					contentScope: "fulltext",
					endpoints,
					note: fullTextNote,
				};
			}
		}
	} catch (error) {
		errors.push(`Europe PMC: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		const { searchBioc } = await import("./science-database-bioc.js");
		const biocPayload = await searchBioc({ query: pmcid, limit: 1, signal });
		const prov = asRecord(biocPayload.provenance);
		for (const ep of Array.isArray(prov?.endpoints) ? prov.endpoints : []) {
			if (typeof ep === "string" && !endpoints.includes(ep)) endpoints.push(ep);
		}
		const first = Array.isArray(biocPayload.results) ? asRecord(biocPayload.results[0]) : undefined;
		if (first && first.fullTextAvailable === true && Array.isArray(first.sections) && first.sections.length > 0) {
			return {
				title: stringField(first, "title") ?? stringField(epmcRecord, "title"),
				content: formatPmcSections(first, "NCBI BioC OA"),
				contentScope: "fulltext",
				endpoints,
				note: fullTextNote,
			};
		}
	} catch (error) {
		errors.push(`NCBI BioC: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (epmcRecord && epmcRecord.found === true && (stringField(epmcRecord, "abstract") || stringField(epmcRecord, "title"))) {
		return {
			title: stringField(epmcRecord, "title"),
			content: formatPmcSections(epmcRecord, "Europe PMC"),
			contentScope: "abstract",
			endpoints,
			note: abstractNote,
		};
	}

	return {
		error: errors.length
			? `PMC tam metin kurtarma başarısız (${pmcid}): ${errors.join("; ")}`
			: `Europe PMC ve NCBI BioC, ${pmcid} için açık erişimli tam metin veya kayıt döndürmedi.`,
	};
}

function hydrateRemainingEntries(
	rawEntries: FetchEntry[],
	pending: PendingIntercept,
	eventContent: unknown,
	eventDetails: unknown,
	readEnv?: (key: string) => string | undefined,
): FetchEntry[] {
	if (pending.remainingUrls.length === 0) return [];
	const detailsRec = asRecord(eventDetails);
	const responseId = stringField(detailsRec, "responseId");
	let effective = rawEntries;
	const missingInline = effective.length < pending.remainingUrls.length
		|| effective.some((e) => !stringField(e, "error") && !(typeof e.content === "string" && e.content.length > 0));
	if (responseId && missingInline) {
		const cached = readCachedFetchEntries(responseId, readEnv);
		if (cached) {
			effective = effective.length === cached.length
				? effective.map((e, i) => ((typeof e.content === "string" && e.content.length > 0) || stringField(e, "error") ? e : cached[i]!))
				: cached;
		}
	}
	if (effective.length === pending.remainingUrls.length) return effective;
	const byUrl = new Map<string, FetchEntry[]>();
	for (const entry of effective) {
		const key = stringField(entry, "url") ?? "";
		const bucket = byUrl.get(key) ?? [];
		bucket.push(entry);
		byUrl.set(key, bucket);
	}
	const fallbackErr = stringField(detailsRec, "error");
	const matched: FetchEntry[] = [];
	const consumed = new Set<FetchEntry>();
	for (const remUrl of pending.remainingUrls) {
		const bucket = byUrl.get(remUrl);
		const hit = bucket?.shift();
		if (hit) {
			matched.push(hit);
			consumed.add(hit);
			continue;
		}
		const rawErr = extractRawErrorFromContent(eventContent, remUrl) ?? fallbackErr ?? "fetch failed";
		matched.push({ url: remUrl, title: "", content: "", error: rawErr });
	}
	for (const entry of effective) {
		if (!consumed.has(entry)) matched.push(entry);
	}
	return matched;
}

async function resolvePubMedEntries(
	entries: FetchEntry[],
	targetIndexes: number[],
	preRoutedIndexes: ReadonlySet<number>,
	signal?: AbortSignal,
): Promise<void> {
	const pmids: string[] = [];
	for (const index of targetIndexes) {
		const pmid = pubmedPmid(stringField(entries[index], "url") ?? "");
		if (pmid && !pmids.includes(pmid)) pmids.push(pmid);
	}
	const requested = pmids.slice(0, MAX_REPAIR_PMIDS);
	const overLimit = new Set(pmids.slice(MAX_REPAIR_PMIDS));
	const { records, endpoints, failedPmids } = await fetchRecords(requested, signal);

	for (const index of targetIndexes) {
		const entry = entries[index]!;
		const url = stringField(entry, "url") ?? "";
		const pmid = pubmedPmid(url);
		const record = pmid ? records.get(pmid) : undefined;
		if (!record) {
			const batchError = pmid ? failedPmids.get(pmid) : undefined;
			const reason = pmid && overLimit.has(pmid)
				? `PubMed onarım sınırı (${MAX_REPAIR_PMIDS} PMID) aşıldı; PMID ${pmid} getirilmedi.`
				: batchError
				? `PubMed API isteği başarısız: ${batchError}`
				: `PubMed API'si ${pmid ? `PMID ${pmid}` : "bu URL"} için kayıt döndürmedi.`;
			const previous = preRoutedIndexes.has(index) ? undefined : stringField(entry, "error");
			const cleanedPrev = previous ? stripPiWebFallbackOptions(previous).cleaned : undefined;
			entries[index] = { ...entry, url, title: stringField(entry, "title") ?? "", content: "", error: cleanedPrev ? `${reason} Önceki hata: ${cleanedPrev}` : reason };
			continue;
		}
		entries[index] = {
			...entry,
			url,
			title: stringField(record, "title") ?? stringField(entry, "title") ?? url,
			content: recordContent(record),
			error: null,
			contentScope: "abstract",
			provenance: { endpoints, note: preRoutedIndexes.has(index) ? PUBMED_PREROUTED_NOTE : API_NOTE },
		};
	}
}

async function resolvePmcEntries(
	entries: FetchEntry[],
	targetItems: Array<{ index: number; pmcid: string }>,
	preRoutedIndexes: ReadonlySet<number>,
	signal?: AbortSignal,
): Promise<void> {
	const uniquePmcids: string[] = [];
	const preRoutedPmcids = new Set<string>();
	for (const item of targetItems) {
		if (!uniquePmcids.includes(item.pmcid)) uniquePmcids.push(item.pmcid);
		if (preRoutedIndexes.has(item.index)) preRoutedPmcids.add(item.pmcid);
	}
	const overLimitPmc = new Set(uniquePmcids.slice(MAX_REPAIR_PMCIDS));
	const pmcResults = new Map<string, Awaited<ReturnType<typeof fetchPmcArticle>>>();
	const targetPmcids = uniquePmcids.slice(0, MAX_REPAIR_PMCIDS);
	const fetchedPmc = await mapWithConcurrency(targetPmcids, 3, async (pmcid) => {
		if (signal?.aborted) return undefined;
		return { pmcid, outcome: await fetchPmcArticle(pmcid, signal, { preRouted: preRoutedPmcids.has(pmcid) }) };
	});
	for (const item of fetchedPmc) {
		if (item) pmcResults.set(item.pmcid, item.outcome);
	}
	for (const item of targetItems) {
		const entry = entries[item.index]!;
		const url = stringField(entry, "url") ?? "";
		const outcome = pmcResults.get(item.pmcid);
		if (!outcome || "error" in outcome) {
			const reason = outcome && "error" in outcome
				? outcome.error
				: overLimitPmc.has(item.pmcid)
				? `PMC onarım sınırı (${MAX_REPAIR_PMCIDS} PMCID) aşıldı; ${item.pmcid} getirilmedi.`
				: `PMC tam metin kurtarma iptal edildi (${item.pmcid}).`;
			const previous = preRoutedIndexes.has(item.index) ? undefined : stringField(entry, "error");
			const cleanedPrev = previous ? stripPiWebFallbackOptions(previous).cleaned : undefined;
			entries[item.index] = { ...entry, url, title: stringField(entry, "title") ?? "", content: "", error: cleanedPrev ? `${reason} Önceki hata: ${cleanedPrev}` : reason };
			continue;
		}
		const note = preRoutedIndexes.has(item.index)
			? (outcome.contentScope === "fulltext" ? PMC_PREROUTED_FULLTEXT_NOTE : PMC_PREROUTED_ABSTRACT_NOTE)
			: (outcome.contentScope === "fulltext" ? PMC_FULLTEXT_NOTE : PMC_ABSTRACT_NOTE);
		entries[item.index] = {
			...entry,
			url,
			title: outcome.title ?? stringField(entry, "title") ?? url,
			content: outcome.content,
			error: null,
			contentScope: outcome.contentScope,
			provenance: { endpoints: outcome.endpoints, note },
		};
	}
}

export function registerPubMedFetchFallback(pi: ExtensionAPI, options: PubMedFetchFallbackOptions = {}): void {
	const pendingIntercepts = new Map<string, PendingIntercept>();
	const recordPending = (toolCallId: string, entry: PendingIntercept): void => {
		if (pendingIntercepts.has(toolCallId)) pendingIntercepts.delete(toolCallId);
		while (pendingIntercepts.size >= MAX_PENDING_INTERCEPTS) {
			const oldest = pendingIntercepts.keys().next().value;
			if (oldest === undefined) break;
			pendingIntercepts.delete(oldest);
		}
		pendingIntercepts.set(toolCallId, entry);
	};

	pi.on("tool_call", (event) => {
		if (event.toolName !== "fetch_content") return undefined;
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const input = asRecord(event.input);
		if (!toolCallId || !input) return undefined;
		if (input.mode !== undefined && input.mode !== "readable") return undefined;
		if (input.auth !== undefined) return undefined;

		const originalUrls = collectNormalizedCallUrls(input);
		if (originalUrls.length === 0) return undefined;

		const policy = readFetchDomainPolicy(options);
		if (policy === "fail-closed") return undefined;

		const intercepted: InterceptedTarget[] = [];
		const remainingUrls: string[] = [];
		originalUrls.forEach((url, index) => {
			const pmid = pubmedPmid(url);
			const pmcid = pmid ? undefined : pmcIdFromUrl(url);
			if ((pmid || pmcid) && isAllowedByDomainPolicy(url, policy)) {
				intercepted.push({ index, url, kind: pmid ? "pubmed" : "pmc", id: (pmid ?? pmcid)! });
			} else {
				remainingUrls.push(url);
			}
		});
		if (intercepted.length === 0) return undefined;

		try {
			input.urls = remainingUrls;
			delete input.url;
		} catch {
			return undefined;
		}
		recordPending(toolCallId, { originalUrls, remainingUrls, intercepted });
		return undefined;
	});

	pi.on("tool_execution_end", (event) => {
		if (typeof event.toolCallId === "string" && event.toolCallId) {
			pendingIntercepts.delete(event.toolCallId);
		}
	});

	pi.on("session_shutdown", () => {
		pendingIntercepts.clear();
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "fetch_content") return undefined;
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
		const pending = toolCallId ? pendingIntercepts.get(toolCallId) : undefined;
		if (toolCallId) pendingIntercepts.delete(toolCallId);

		const input = asRecord(event.input) ?? {};
		const mode = typeof input.mode === "string" ? input.mode : undefined;
		if (!pending && mode !== undefined && mode !== "readable" && mode !== "answer") return undefined;

		const structured = asRecord(event.structuredContent);
		const rawEntries: FetchEntry[] = (Array.isArray(structured?.urls) ? structured.urls : []).map((raw) => ({ ...(asRecord(raw) ?? {}) }));
		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;

		let entries: FetchEntry[];
		const preRoutedIndexes = new Set<number>();
		const repairPubMedIndexes: number[] = [];
		const repairPmcItems: Array<{ index: number; pmcid: string }> = [];

		if (pending) {
			const bySlot = new Map<number, InterceptedTarget>();
			for (const item of pending.intercepted) bySlot.set(item.index, item);
			const remainingEntries = hydrateRemainingEntries(rawEntries, pending, event.content, event.details, options.readEnv);
			entries = [];
			let remCursor = 0;
			for (let slot = 0; slot < pending.originalUrls.length; slot += 1) {
				const hit = bySlot.get(slot);
				if (hit) {
					const idx = entries.length;
					entries.push({ url: hit.url, title: "", content: "", error: null });
					preRoutedIndexes.add(idx);
					if (hit.kind === "pubmed") repairPubMedIndexes.push(idx);
					else repairPmcItems.push({ index: idx, pmcid: hit.id });
				} else if (remCursor < remainingEntries.length) {
					entries.push(remainingEntries[remCursor++]!);
				}
			}
			while (remCursor < remainingEntries.length) entries.push(remainingEntries[remCursor++]!);
		} else {
			if (input.auth !== undefined) return undefined;
			const policy = readFetchDomainPolicy(options);
			if (policy === "fail-closed") return undefined;
			entries = rawEntries;
			const inputUrls = collectInputUrls(input);
			// Girdi listesinde olup yanıtta hiç görünmeyen PubMed ve PMC URL'leri de onarılır (kanonik yönlendirmeler yinelenmez).
			const knownUrls = new Set<string>();
			const knownPmids = new Set<string>();
			const knownPmcids = new Set<string>();
			for (const entry of entries) {
				const existingUrl = stringField(entry, "url");
				if (!existingUrl) continue;
				knownUrls.add(existingUrl);
				const existingPmid = pubmedPmid(existingUrl);
				if (existingPmid) knownPmids.add(existingPmid);
				const existingPmcid = pmcIdFromUrl(existingUrl);
				if (existingPmcid) knownPmcids.add(existingPmcid);
			}
			const fallbackErr = stringField(asRecord(event.details), "error");
			for (const url of inputUrls) {
				const pmid = pubmedPmid(url);
				const pmcid = pmcIdFromUrl(url);
				if (knownUrls.has(url) || (!pmid && !pmcid) || (pmid && knownPmids.has(pmid)) || (pmcid && knownPmcids.has(pmcid))) continue;
				if (!isAllowedByDomainPolicy(url, policy)) continue;
				const rawError = extractRawErrorFromContent(event.content, url) ?? fallbackErr ?? null;
				entries.push({ url, title: "", content: "", error: rawError });
				knownUrls.add(url);
				if (pmid) knownPmids.add(pmid);
				if (pmcid) knownPmcids.add(pmcid);
			}

			const pubmedIndexes: { index: number; pmid: string }[] = [];
			const pmcIndexes: { index: number; pmcid: string }[] = [];
			entries.forEach((entry, index) => {
				const url = stringField(entry, "url") ?? "";
				if (!isAllowedByDomainPolicy(url, policy)) return;
				const pmid = pubmedPmid(url);
				if (pmid) { pubmedIndexes.push({ index, pmid }); return; }
				const pmcid = pmcIdFromUrl(url);
				if (pmcid) pmcIndexes.push({ index, pmcid });
			});
			if (pubmedIndexes.length === 0 && pmcIndexes.length === 0) return undefined;

			for (const item of pubmedIndexes) {
				if (needsRepair(entries[item.index], mode, event.isError)) repairPubMedIndexes.push(item.index);
			}
			for (const item of pmcIndexes) {
				if (needsRepair(entries[item.index], mode, event.isError)) repairPmcItems.push(item);
			}
			if (repairPubMedIndexes.length === 0 && repairPmcItems.length === 0) {
				// Sağlıklı answer yanıtı veya uzun sayfa: API çağrısı yok; readable kipinde PubMed kapsamı işaretlenir.
				if (mode === "answer") return undefined;
				const healthyPubMed = pubmedIndexes.filter((item) => !stringField(entries[item.index], "error"));
				if (healthyPubMed.length === 0 || healthyPubMed.every((item) => stringField(entries[item.index], "contentScope") === "abstract")) return undefined;
				for (const item of healthyPubMed) entries[item.index] = { ...entries[item.index]!, contentScope: "abstract" };
				return { structuredContent: { ...(structured ?? {}), urls: entries } as ToolResultEventResult["structuredContent"] };
			}
		}

		if (repairPubMedIndexes.length > 0) {
			await resolvePubMedEntries(entries, repairPubMedIndexes, preRoutedIndexes, signal);
		}
		if (repairPmcItems.length > 0) {
			await resolvePmcEntries(entries, repairPmcItems, preRoutedIndexes, signal);
		}

		const guarded = applyGenericPdfGuards(entries, { pdfDir: options.pdfDir });
		const finalEntries = guarded.changed ? guarded.entries : entries;
		const built = rebuildBoundedFetchText(finalEntries, { pdfDir: options.pdfDir });
		const { details, successful } = buildRepairedFetchDetails(event.details, finalEntries, built);
		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: built.text }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: finalEntries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
