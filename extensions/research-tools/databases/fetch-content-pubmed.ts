// `fetch_content` PubMed düzeltmesi — PubMed HTML sayfası kısa, boş veya tarayıcı
// doğrulama kabuğu olarak döndüğünde kaydın gerçek başlık/özet/üstverisini
// NCBI E-utilities üzerinden getirir. Pi'nin belgelenmiş `tool_result`
// dönüşümü kullanılır; web paketi yamalanmaz ve ikinci bir araç kaydedilmez.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { mapWithConcurrency } from "./database-utils.js";
import { collectInputUrls, DOMAIN_POLICY_ERROR_PATTERNS, PDF_STUB_PATTERNS, stripPiWebFallbackOptions } from "./fetch-content-helpers.js";

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const PUBMED_PATH = /^\/(\d+)\/?$/;
const PMC_HOSTS = new Set(["pmc.ncbi.nlm.nih.gov", "www.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"]);
const PMC_ARTICLE_PATH = /^\/(?:pmc\/)?articles\/(PMC\d+)(?:\/.*)?$/i;
// Bu eşiğin altındaki gövde gerçek bir PubMed sayfası olamaz; sayfa iskeleti ya da hata metnidir.
const MIN_HEALTHY_CONTENT_CHARS = 200;
const BOT_SHELL_MARKERS = ["Checking your browser", "reCAPTCHA", "DDoS-Guard", "cf-browser-verification"];
// NCBI efetch tek istekte en fazla 100 kimlik kabul eder.
const PMID_BATCH_SIZE = 100;
// Tek hook çağrısında onarılacak en fazla PMID; fazlası açık hatayla işaretlenir.
export const MAX_REPAIR_PMIDS = 200;
export const MAX_REPAIR_PMCIDS = 8;
/** Onarılan `fetch_content` yanıtlarının satır içi karakter/bayt üst sınırları (pi-web-access 30K varsayılanıyla uyumlu). */
export const MAX_REPAIRED_INLINE_CHARS = 30_000;
export const MAX_REPAIRED_INLINE_BYTES = 40_000;
const WEB_SEARCH_CACHE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WEB_SEARCH_CACHE_READ_BYTES = 32 * 1024 * 1024;
const GENERIC_PDF_STEMS = new Set([
	"powerpoint-presentation", "presentation", "document", "untitled", "slide", "slides",
	"microsoft-word", "word-document", "download", "file", "article", "paper", "report",
	"manuscript", "pdf", "index", "fulltext", "default", "output", "temp", "tmp", "book", "draft",
]);
const ABSTRACT_HEADING = "PubMed kaydı — özet ve üstveri; tam metin değil";
const API_NOTE = "PubMed HTML sayfası kullanılabilir içerik vermedi; kayıt NCBI E-utilities üstveri/özet API'sinden alındı. Bu bir özet ve üstveri kaydıdır, açılmış tam metin değildir.";
const PMC_FULLTEXT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi; tam metin KATIP Europe PMC / NCBI BioC açık erişim API'sinden alındı.";
const PMC_ABSTRACT_NOTE = "PMC HTML sayfası dinamik/JS engeli verdi ve tam metin XML açık erişimde değildi; özet ve üstveri Europe PMC API'sinden alındı (tam metin değil).";

type FetchEntry = Record<string, unknown>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Yalnız tam host `pubmed.ncbi.nlm.nih.gov` ve `/<pmid>` yolu PubMed kaydıdır. */
function pubmedPmid(url: string): string | undefined {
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

/** `pmc.ncbi.nlm.nih.gov/articles/PMC...` ve `ncbi.nlm.nih.gov/pmc/articles/PMC...` yollarını tanır. */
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

/** Onarım gereken PMID'ler için tek toplu efetch; kayıtlar dönen `pmid` ile eşlenir. */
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

export type ExtractedPdfStubInfo = { path: string; basename: string; pages?: number; chars?: number; genericFilename: boolean };

export function parseExtractedPdfStub(content: string): ExtractedPdfStubInfo | undefined {
	if (!content) return undefined;
	const rawPath = (/^PDF extracted(?: and)? saved to:\s*([^\r\n]+)/im.exec(content) ?? /^PDF (?:extracted|saved) to:\s*([^\r\n]+)/im.exec(content))?.[1]?.trim();
	if (!rawPath) return undefined;
	const base = rawPath.split(/[\\/]/).pop()?.trim() || rawPath;
	const stem = base.replace(/\.[^.]+$/, "").toLowerCase().replace(/[_\s]+/g, "-").replace(/-\d+$/, "");
	const pages = Number(/^Pages:\s*(\d+)/im.exec(content)?.[1]);
	const chars = Number(/^Characters:\s*(\d+)/im.exec(content)?.[1]);
	return {
		path: rawPath, basename: base,
		...(Number.isFinite(pages) ? { pages } : {}), ...(Number.isFinite(chars) ? { chars } : {}),
		genericFilename: GENERIC_PDF_STEMS.has(stem),
	};
}

const formatGenericPdfWarning = (base: string): string =>
	`Genel PDF dosya adı (${base}); aynı oturumdaki başka bir PDF bu dosyanın üzerine yazabilir — okumadan önce ilk satırdaki Source URL'sini doğrulayın.`;

function resolvePiWebCacheDir(readEnv?: (key: string) => string | undefined): string {
	const getEnv = (key: string): string | undefined => (readEnv ? (readEnv(key) ?? process.env[key]) : process.env[key])?.trim() || undefined;
	const direct = getEnv("PI_WEB_ACCESS_CACHE_ROOT") ?? getEnv("PI_CODING_AGENT_DIR");
	if (direct) return join(direct, "web-search-cache");
	const legacy = join(homedir(), ".pi");
	const primary = getEnv("XDG_CONFIG_HOME") ? join(getEnv("XDG_CONFIG_HOME")!, "pi") : join(homedir(), ".pi", "agent");
	return join(!existsSync(join(primary, "web-search.json")) && existsSync(join(legacy, "web-search.json")) ? legacy : primary, "web-search-cache");
}

function readCachedFetchEntries(responseId: string, readEnv?: (key: string) => string | undefined): FetchEntry[] | undefined {
	if (!WEB_SEARCH_CACHE_ID_RE.test(responseId)) return undefined;
	const dir = resolvePiWebCacheDir(readEnv);
	const filePath = join(dir, `${responseId}.json`);
	try {
		const dirStat = lstatSync(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
		const fileStat = lstatSync(filePath);
		if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_WEB_SEARCH_CACHE_READ_BYTES) return undefined;
		const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
		if (!parsed || parsed.id !== responseId || parsed.type !== "fetch" || !Array.isArray(parsed.urls)) return undefined;
		return parsed.urls.map((raw) => ({ ...(asRecord(raw) ?? {}) }));
	} catch { return undefined; }
}

/** `pi-web-access` özet kipinde gizlenen PDF yollarını ve genel PDF dosya adı uyarılarını satır içine ekler. */
export function annotateSummaryPdfStubs<T extends { type: string; text?: string }>(
	contentParts: readonly T[],
	entries: readonly FetchEntry[],
	details: Record<string, unknown> | undefined,
	readEnv?: (key: string) => string | undefined,
): T[] | undefined {
	const textIdx = contentParts.findIndex((p) => p.type === "text" && typeof p.text === "string");
	const rawText = textIdx >= 0 ? (contentParts[textIdx]!.text ?? "") : "";
	if (!rawText) return undefined;
	const responseId = stringField(details, "responseId");
	if (responseId && rawText.includes("## Fetched URLs") && rawText.includes("get_search_content")) {
		const allInline = entries.length > 0 && entries.every((e) => Boolean(stringField(e, "error")) || (typeof e.content === "string" && e.content.length > 0));
		const cached = allInline ? undefined : readCachedFetchEntries(responseId, readEnv);
		const effective = cached ? (entries.length === cached.length ? entries.map((e, i) => ((typeof e.content === "string" && e.content.length > 0) ? e : cached[i]!)) : cached) : entries;
		const stubs = new Map<number, { title: string; stub: ExtractedPdfStubInfo }>();
		effective.forEach((entry, index) => {
			if (stringField(entry, "error")) return;
			const stub = parseExtractedPdfStub(typeof entry.content === "string" ? entry.content : "");
			if (stub && !rawText.includes(stub.path)) stubs.set(index, { title: stringField(entry, "title") ?? stringField(entry, "url") ?? `URL #${index}`, stub });
		});
		if (stubs.size === 0) return undefined;
		const formatNote = (index: number, stub: ExtractedPdfStubInfo): string => {
			const stats = [stub.pages ? `${stub.pages} sayfa` : "", stub.chars ? `${stub.chars} karakter` : ""].filter(Boolean).join(", ");
			const warn = stub.genericFilename ? ` Uyarı: ${formatGenericPdfWarning(stub.basename)}` : "";
			return `  - PDF extracted and saved to: ${stub.path}${stats ? ` (${stats})` : ""} — doğrudan \`read\` / \`document_search\` ile okuyun (urlIndex: ${index}); HTML'i yeniden getirmeye gerek yok.${warn}`;
		};
		const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
		const out: string[] = [];
		let inList = false;
		let bulletIndex = 0;
		const placed = new Set<number>();
		for (const line of rawText.split(/\r?\n/)) {
			if (line.trim() === "## Fetched URLs") { inList = true; out.push(line); continue; }
			if (inList && line.trim() === "---") inList = false;
			out.push(line);
			if (inList && line.startsWith("- ") && bulletIndex < effective.length) {
				let matched = -1;
				for (let p = bulletIndex; p < effective.length; p += 1) {
					const cur = effective[p]!;
					const u = stringField(cur, "url");
					const t = stringField(cur, "title");
					if ((t && line.startsWith(`- ${t} (`)) || (u && (line.startsWith(`- ${u} (`) || line.startsWith(`- ${u}: Error - `)))) { matched = p; break; }
				}
				if (matched >= 0) {
					const found = stubs.get(matched);
					if (found) { out.push(formatNote(matched, found.stub)); placed.add(matched); }
					bulletIndex = matched + 1;
				}
			}
		}
		const unplaced = [...stubs.entries()].filter(([idx]) => !placed.has(idx));
		let nextText = out.join(eol);
		if (unplaced.length > 0) {
			const block = ["### Kaydedilen PDF Çıktıları", ...unplaced.map(([idx, item]) => `- [${idx}] ${item.title}${eol}${formatNote(idx, item.stub)}`)].join(eol);
			const sep = nextText.lastIndexOf(`${eol}---`);
			nextText = sep >= 0 ? `${nextText.slice(0, sep)}${eol}${eol}${block}${nextText.slice(sep)}` : `${nextText.trimEnd()}${eol}${eol}${block}`;
		}
		return contentParts.map((p, i) => (i === textIdx ? { ...p, text: nextText } : p));
	}
	const inlineStub = parseExtractedPdfStub(rawText);
	if (inlineStub?.genericFilename && !rawText.includes("Genel PDF dosya adı (")) {
		const nextText = `${rawText.trimEnd()}\n\n> Uyarı: ${formatGenericPdfWarning(inlineStub.basename)}`;
		return contentParts.map((p, i) => (i === textIdx ? { ...p, text: nextText } : p));
	}
	return undefined;
}

const countTextLines = (text: string): number => (text ? text.split("\n").length : 0);

const stripTrailingHighSurrogate = (text: string): string => {
	const code = text.length > 0 ? text.charCodeAt(text.length - 1) : 0;
	return code >= 0xd800 && code <= 0xdbff ? text.slice(0, -1) : text;
};

function clipAtCleanBoundary(text: string, limit: number): string {
	if (limit <= 0) return "";
	if (text.length <= limit) return text;
	const slice = text.slice(0, limit);
	const nextChar = text.charAt(limit);
	if (nextChar && !/[\s.,;:!?)\]}]/.test(nextChar)) {
		const lastNl = slice.lastIndexOf("\n");
		if (lastNl >= Math.floor(limit * 0.7)) return stripTrailingHighSurrogate(slice.slice(0, lastNl).trimEnd());
		const lastSpace = slice.lastIndexOf(" ");
		if (lastSpace >= Math.floor(limit * 0.6)) return stripTrailingHighSurrogate(slice.slice(0, lastSpace).trimEnd());
	}
	return stripTrailingHighSurrogate(slice.trimEnd());
}

function trimToUtf8Bytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return stripTrailingHighSurrogate(text.slice(0, lo));
}

function persistRepairedFetchText(fullText: string, cacheDir?: string): string | undefined {
	const dir = cacheDir ?? join(tmpdir(), "katip-fetch-cache");
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
		const filePath = join(dir, `katip-fetch-${randomUUID()}.md`);
		writeFileSync(filePath, fullText, { flag: "wx", mode: 0o600, encoding: "utf8" });
		return filePath;
	} catch { return undefined; }
}

export type BoundedFetchTextResult = {
	text: string; truncated: boolean; totalBytes: number; shownBytes: number;
	totalLines: number; shownLines: number; fullTextPath?: string;
};

/** Onarılmış `fetch_content` çıktısını güvenli satır içi sınırla oluşturur; aşılırsa tam metni diske yazar. */
export function rebuildBoundedFetchText(
	entries: readonly FetchEntry[],
	options: { maxChars?: number; maxBytes?: number; cacheDir?: string; persist?: boolean } = {},
): BoundedFetchTextResult {
	const maxChars = Math.max(256, Math.floor(options.maxChars ?? MAX_REPAIRED_INLINE_CHARS));
	const maxBytes = Math.max(256, Math.floor(options.maxBytes ?? MAX_REPAIRED_INLINE_BYTES));
	const bulletLines = entries.map((entry) => {
		const url = stringField(entry, "url") ?? "";
		const error = stringField(entry, "error");
		if (error) return `- ${url}: Error - ${error}`;
		return `- ${stringField(entry, "title") ?? url} (${(typeof entry.content === "string" ? entry.content : "").length} chars)`;
	});
	const bodyItems: Array<{ heading: string; content: string }> = [];
	for (const entry of entries) {
		if (stringField(entry, "error")) continue;
		const raw = typeof entry.content === "string" ? entry.content : "";
		const stub = parseExtractedPdfStub(raw);
		const body = stub?.genericFilename && !raw.includes("Genel PDF dosya adı (") ? `${raw.trimEnd()}\n\n> Uyarı: ${formatGenericPdfWarning(stub.basename)}` : raw;
		bodyItems.push({ heading: stringField(entry, "title") ?? stringField(entry, "url") ?? "İçerik", content: body });
	}
	const fullLines: string[] = ["## Fetched URLs", "", ...bulletLines, "", "---", ""];
	for (const item of bodyItems) fullLines.push(`## ${item.heading}`, "", item.content, "");
	const fullText = fullLines.join("\n");
	const totalBytes = Buffer.byteLength(fullText, "utf8");
	const totalLines = countTextLines(fullText);
	if (fullText.length <= maxChars && totalBytes <= maxBytes) {
		return { text: fullText, truncated: false, totalBytes, shownBytes: totalBytes, totalLines, shownLines: totalLines };
	}
	const fullTextPath = options.persist === false ? undefined : persistRepairedFetchText(fullText, options.cacheDir);
	const notice = fullTextPath
		? `> Satır içi çıktı bağlam bütçesi için kısaltıldı (${fullText.length} karakter / ${totalBytes} bayt). Tam metin: ${fullTextPath}\n> Kalan içeriği \`read\` (\`offset\`/\`limit\`) veya \`document_search\` ile okuyun; gerekirse URL'leri tek tek \`fetch_content\` ile getirin.`
		: `> Satır içi çıktı bağlam bütçesi için kısaltıldı (${fullText.length} karakter / ${totalBytes} bayt). Tam içerik için URL'leri tek tek \`fetch_content\` ile getirin.`;
	const headerCap = Math.min(Math.floor(maxChars * 0.35), 8_000);
	const keptBullets: string[] = [];
	let headerChars = "## Fetched URLs\n\n".length;
	for (let i = 0; i < bulletLines.length; i += 1) {
		const rawLine = bulletLines[i]!;
		const line = rawLine.length > 320 ? `${stripTrailingHighSurrogate(rawLine.slice(0, 317))}...` : rawLine;
		if (keptBullets.length > 0 && headerChars + line.length + 1 > headerCap) { keptBullets.push(`- ... (+${bulletLines.length - i} URL daha)`); break; }
		keptBullets.push(line);
		headerChars += line.length + 1;
	}
	const prefix = ["## Fetched URLs", "", ...keptBullets, "", notice, "", "---", ""].join("\n");
	const suffixTemplateLen = (fullTextPath ? fullTextPath.length : 0) + 64;
	const overhead = bodyItems.reduce((sum, item) => sum + Math.min(item.heading.length, 160) + 12 + suffixTemplateLen, 0);
	const allowances = new Array<number>(bodyItems.length).fill(0);
	const order = bodyItems.map((item, i) => ({ i, len: item.content.length })).sort((a, b) => a.len - b.len);
	const avgBpc = Math.max(1, totalBytes / Math.max(1, fullText.length));
	const charBudget = Math.min(maxChars, Math.floor(maxBytes / avgBpc));
	let rem = Math.max(0, charBudget - prefix.length - overhead - 32);
	for (let k = 0; k < order.length; k += 1) {
		const grant = Math.min(order[k]!.len, Math.floor(rem / (order.length - k)));
		allowances[order[k]!.i] = grant;
		rem -= grant;
	}
	const loc = fullTextPath ? `; tam metin: ${fullTextPath}` : "";
	const parts: string[] = [prefix];
	for (let i = 0; i < bodyItems.length; i += 1) {
		const item = bodyItems[i]!;
		const heading = item.heading.length > 160 ? `${stripTrailingHighSurrogate(item.heading.slice(0, 157))}...` : item.heading;
		const allow = allowances[i]!;
		if (allow >= item.content.length) parts.push(`## ${heading}\n\n${item.content}\n`);
		else if (allow < 80) parts.push(`## ${heading}\n\n*[İçerik satır içi bütçe nedeniyle atlandı (${item.content.length} karakter)${loc}]*\n`);
		else {
			const clipped = clipAtCleanBoundary(item.content, allow);
			parts.push(`## ${heading}\n\n${clipped}\n\n*[... +${Math.max(0, item.content.length - clipped.length)} karakter kırpıldı${loc}]*\n`);
		}
	}
	let text = parts.join("\n").trimEnd();
	const footer = fullTextPath ? `\n\n[kırpıldı; tam metin: ${fullTextPath}]` : "\n\n[kırpıldı]";
	if (text.length > maxChars || Buffer.byteLength(text, "utf8") > maxBytes) {
		const keepChars = maxChars - footer.length;
		const keepBytes = maxBytes - Buffer.byteLength(footer, "utf8");
		if (keepChars > 0 && keepBytes > 0) {
			let head = clipAtCleanBoundary(text, keepChars);
			if (Buffer.byteLength(head, "utf8") > keepBytes) head = trimToUtf8Bytes(head, keepBytes).trimEnd();
			text = `${stripTrailingHighSurrogate(head)}${footer}`;
		} else {
			text = stripTrailingHighSurrogate(trimToUtf8Bytes(text.slice(0, maxChars), maxBytes));
		}
	}
	return { text, truncated: true, totalBytes, shownBytes: Buffer.byteLength(text, "utf8"), totalLines, shownLines: countTextLines(text), ...(fullTextPath ? { fullTextPath } : {}) };
}

export function buildRepairedFetchDetails(
	prevDetails: unknown,
	entries: readonly FetchEntry[],
	built: BoundedFetchTextResult,
	options: { includeUrlErrors?: boolean } = {},
): { details: Record<string, unknown>; successful: number } {
	const successful = entries.filter((entry) => !stringField(entry, "error")).length;
	const totalChars = entries.reduce((sum, entry) => sum + (typeof entry.content === "string" ? entry.content.length : 0), 0);
	const details: Record<string, unknown> = { ...(asRecord(prevDetails) ?? {}) };
	for (const k of ["responseId", "truncated", "totalBytes", "totalLines", "shownBytes", "shownLines", "fullTextPath"]) delete details[k];
	details.urls = entries.map((entry) => stringField(entry, "url") ?? "");
	if (options.includeUrlErrors) details.urlErrors = entries.map((entry) => stringField(entry, "error") ?? null);
	details.urlCount = entries.length;
	details.successful = successful;
	details.totalChars = totalChars;
	if (built.truncated) {
		Object.assign(details, { truncated: true, totalBytes: built.totalBytes, totalLines: built.totalLines, shownBytes: built.shownBytes, shownLines: built.shownLines, ...(built.fullTextPath ? { fullTextPath: built.fullTextPath } : {}) });
	}
	if (entries.length === 1) {
		const only = entries[0]!;
		details.title = stringField(only, "title") ?? "";
		const onlyErr = stringField(only, "error");
		if (onlyErr) details.error = onlyErr;
		else delete details.error;
	}
	return { details, successful };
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
): Promise<{ title?: string; content: string; contentScope: "fulltext" | "abstract"; endpoints: string[]; note: string } | { error: string }> {
	const endpoints: string[] = [];
	let epmcRecord: Record<string, unknown> | undefined;
	const errors: string[] = [];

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
					note: PMC_FULLTEXT_NOTE,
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
				note: PMC_FULLTEXT_NOTE,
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
			note: PMC_ABSTRACT_NOTE,
		};
	}

	return {
		error: errors.length
			? `PMC tam metin kurtarma başarısız (${pmcid}): ${errors.join("; ")}`
			: `Europe PMC ve NCBI BioC, ${pmcid} için açık erişimli tam metin veya kayıt döndürmedi.`,
	};
}

export function registerPubMedFetchFallback(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "fetch_content") return undefined;
		const input = asRecord(event.input) ?? {};
		const mode = typeof input.mode === "string" ? input.mode : undefined;
		if (mode !== undefined && mode !== "readable" && mode !== "answer") return undefined;

		const inputUrls = collectInputUrls(input);
		const structured = asRecord(event.structuredContent);
		const rawEntries = Array.isArray(structured?.urls) ? structured.urls : [];
		const entries: FetchEntry[] = rawEntries.map((raw) => ({ ...(asRecord(raw) ?? {}) }));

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
		for (const url of inputUrls) {
			const pmid = pubmedPmid(url);
			const pmcid = pmcIdFromUrl(url);
			if (knownUrls.has(url) || (!pmid && !pmcid) || (pmid && knownPmids.has(pmid)) || (pmcid && knownPmcids.has(pmcid))) continue;
			entries.push({ url, title: "", content: "", error: null });
			knownUrls.add(url);
			if (pmid) knownPmids.add(pmid);
			if (pmcid) knownPmcids.add(pmcid);
		}

		const pubmedIndexes: { index: number; pmid: string }[] = [];
		const pmcIndexes: { index: number; pmcid: string }[] = [];
		entries.forEach((entry, index) => {
			const url = stringField(entry, "url") ?? "";
			const pmid = pubmedPmid(url);
			if (pmid) {
				pubmedIndexes.push({ index, pmid });
				return;
			}
			const pmcid = pmcIdFromUrl(url);
			if (pmcid) pmcIndexes.push({ index, pmcid });
		});
		if (pubmedIndexes.length === 0 && pmcIndexes.length === 0) return undefined;

		const repairPubMedIndexes = pubmedIndexes.filter((item) => needsRepair(entries[item.index], mode, event.isError)).map((item) => item.index);
		const repairPmcItems = pmcIndexes.filter((item) => needsRepair(entries[item.index], mode, event.isError));
		if (repairPubMedIndexes.length === 0 && repairPmcItems.length === 0) {
			// Sağlıklı answer yanıtı veya uzun sayfa: API çağrısı yok; readable kipinde PubMed kapsamı işaretlenir.
			if (mode === "answer") return undefined;
			const healthyPubMed = pubmedIndexes.filter((item) => !stringField(entries[item.index], "error"));
			if (healthyPubMed.length === 0 || healthyPubMed.every((item) => stringField(entries[item.index], "contentScope") === "abstract")) return undefined;
			for (const item of healthyPubMed) entries[item.index] = { ...entries[item.index]!, contentScope: "abstract" };
			return { structuredContent: { ...(structured ?? {}), urls: entries } as ToolResultEventResult["structuredContent"] };
		}

		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
		if (repairPubMedIndexes.length > 0) {
			const pmids: string[] = [];
			for (const index of repairPubMedIndexes) {
				const pmid = pubmedPmid(stringField(entries[index], "url") ?? "");
				if (pmid && !pmids.includes(pmid)) pmids.push(pmid);
			}
			const requested = pmids.slice(0, MAX_REPAIR_PMIDS);
			const overLimit = new Set(pmids.slice(MAX_REPAIR_PMIDS));
			const { records, endpoints, failedPmids } = await fetchRecords(requested, signal);

			for (const index of repairPubMedIndexes) {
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
					const previous = stringField(entry, "error");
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
					provenance: { endpoints, note: API_NOTE },
				};
			}
		}

		if (repairPmcItems.length > 0) {
			const uniquePmcids: string[] = [];
			for (const item of repairPmcItems) {
				if (!uniquePmcids.includes(item.pmcid)) uniquePmcids.push(item.pmcid);
			}
			const overLimitPmc = new Set(uniquePmcids.slice(MAX_REPAIR_PMCIDS));
			const pmcResults = new Map<string, Awaited<ReturnType<typeof fetchPmcArticle>>>();
			const targetPmcids = uniquePmcids.slice(0, MAX_REPAIR_PMCIDS);
			const fetchedPmc = await mapWithConcurrency(targetPmcids, 3, async (pmcid) => {
				if (signal?.aborted) return undefined;
				return { pmcid, outcome: await fetchPmcArticle(pmcid, signal) };
			});
			for (const item of fetchedPmc) {
				if (item) pmcResults.set(item.pmcid, item.outcome);
			}
			for (const item of repairPmcItems) {
				const entry = entries[item.index]!;
				const url = stringField(entry, "url") ?? "";
				const outcome = pmcResults.get(item.pmcid);
				if (!outcome || "error" in outcome) {
					const reason = outcome && "error" in outcome
						? outcome.error
						: overLimitPmc.has(item.pmcid)
						? `PMC onarım sınırı (${MAX_REPAIR_PMCIDS} PMCID) aşıldı; ${item.pmcid} getirilmedi.`
						: `PMC tam metin kurtarma iptal edildi (${item.pmcid}).`;
					const previous = stringField(entry, "error");
					const cleanedPrev = previous ? stripPiWebFallbackOptions(previous).cleaned : undefined;
					entries[item.index] = { ...entry, url, title: stringField(entry, "title") ?? "", content: "", error: cleanedPrev ? `${reason} Önceki hata: ${cleanedPrev}` : reason };
					continue;
				}
				entries[item.index] = {
					...entry,
					url,
					title: outcome.title ?? stringField(entry, "title") ?? url,
					content: outcome.content,
					error: null,
					contentScope: outcome.contentScope,
					provenance: { endpoints: outcome.endpoints, note: outcome.note },
				};
			}
		}

		const built = rebuildBoundedFetchText(entries);
		const { details, successful } = buildRepairedFetchDetails(event.details, entries, built);
		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: built.text }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: entries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
