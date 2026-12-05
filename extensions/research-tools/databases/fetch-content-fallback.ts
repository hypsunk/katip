// `fetch_content` web yedek kancası — `readable` kipinde HTTP 403/406/202,
// "Client Challenge", eksik çıkarım veya bağlantı hatası alan sayfaları iki
// katmanda onarır: (1) isteğe bağlı yerel Scrapling HTTP/TLS (`Fetcher.get`),
// (2) resmî akademik API'ler (OpenAlex, Crossref, Unpaywall, Europe PMC).
// Güvenlik: WAF/CAPTCHA asla atlatılmaz; saptanınca HTTP durdurulur.

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { findWindowsPython } from "../../../dist/pi/runtime.js";
import { KATIP_RECOMMENDED_FETCH_USER_AGENT } from "../../../dist/pi/web-access.js";
import { KATIP_VERSION } from "../shared.js";
import { readDatabaseEnv } from "./database-env.js";
import { mapWithConcurrency, reconstructInvertedAbstract } from "./database-utils.js";
import {
	ARXIV_TABLE_ENRICHMENT_HEADING, collectInputUrls, deriveAcademicHtmlFallbackUrl,
	extractInstitutionalTitleQuery, extractLatexmlTablesMarkdown, extractRawErrorFromContent,
	fetchNormalizedHtmlPage, fetchPdfByMagicBytes, isBoilerplateShell, isPaywalledAbstractLandingPage,
	isRecoverableOctetStream, needsArxivTableEnrichment, PDF_STUB_PATTERNS, safeDecodeURIComponent,
	safeFromCodePoint, stripPiWebFallbackOptions, titleOverlapRatio, validateFallbackUrl,
	validateUrlHostnameSync, type DnsLookupFn,
} from "./fetch-content-helpers.js";
import { NON_RECOVERABLE_ERRORS, RECOVERABLE_ERRORS, shouldTryBrowserFallback } from "./fetch-content-browser-gate.js";
import { annotateSummaryPdfStubs, buildRepairedFetchDetails, pmcIdFromUrl, rebuildBoundedFetchText } from "./fetch-content-pubmed.js";
import type { BrowserFetcher, BrowserFetchOutcome } from "./fetch-web-browser.js";
import { fetchSemanticScholar } from "./science-database-http.js";
type BrowserModule = typeof import("./fetch-web-browser.js");
let browserModuleLoader: () => Promise<BrowserModule> = () => import("./fetch-web-browser.js");
let browserModulePromise: Promise<BrowserModule> | undefined;
const loadBrowserModule = (): Promise<BrowserModule> => {
	if (!browserModulePromise) {
		browserModulePromise = browserModuleLoader().catch((error) => {
			browserModulePromise = undefined;
			throw error;
		});
	}
	return browserModulePromise;
};

/** Closes the shared fetch browser only if the lazy browser module was previously loaded. */
export async function closeFetchBrowserIfLoaded(): Promise<void> {
	const pending = browserModulePromise;
	if (!pending) return;
	try {
		const mod = await pending;
		await mod.closeFetchBrowser();
	} catch { /* tarayıcı modülü yüklenemedi veya zaten kapalı */ }
}

export function setBrowserModuleLoaderForTests(loader?: () => Promise<BrowserModule>): void {
	browserModuleLoader = loader ?? (() => import("./fetch-web-browser.js"));
	browserModulePromise = undefined;
}

export { validateFallbackUrl, type DnsLookupFn };

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const MIN_HEALTHY_HTML_CHARS = 200;
const SHORT_SHELL_THRESHOLD = 300;
const SCRAPLING_TIMEOUT_MS = 25_000;
const API_TIMEOUT_MS = 15_000;
const MAX_FALLBACK_URLS = 8;
const ABSTRACT_HEADING = "Akademik API kaydı — özet ve üstveri; tam metin değil";

const SCRAPLING_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SCRAPLING_REDIRECT_HOPS = 5;

const ACADEMIC_HOSTS = new Set([
	"papers.ssrn.com", "ssrn.com", "ieeexplore.ieee.org", "dl.acm.org",
	"www.sciencedirect.com", "sciencedirect.com", "onlinelibrary.wiley.com",
	"link.springer.com", "www.mdpi.com", "mdpi.com", "www.semanticscholar.org",
	"semanticscholar.org", "academic.oup.com", "www.tandfonline.com",
	"journals.sagepub.com", "www.nature.com", "nature.com", "www.cambridge.org", "doi.org", "dx.doi.org",
	"chemrxiv.org", "eartharxiv.org", "osf.io", "zenodo.org", "www.zenodo.org",
	"figshare.com", "ndownloader.figshare.com", "hal.science", "api.lens.org", "www.lens.org",
	"metrics-api.dimensions.ai", "app.dimensions.ai", "pub.orcid.org", "orcid.org",
	"clinicaltrials.gov", "www.clinicaltrials.gov",
]);

const SCRAPLING_FETCH_SCRIPT = [
	"import json, os, sys, tempfile",
	"from scrapling.fetchers import Fetcher",
	"url, pdf_dir = sys.argv[1], sys.argv[2]",
	"temp_pdf = None",
	"try:",
	"    resp = Fetcher.get(url, timeout=15, retries=0, follow_redirects=False)",
	"    headers = {str(k).lower(): str(v) for k, v in (getattr(resp, 'headers', None) or {}).items()}",
	"    ct, cf, loc = headers.get('content-type', ''), headers.get('cf-mitigated', ''), headers.get('location', '')",
	"    status = int(getattr(resp, 'status', 0) or 0)",
	"    final_url = str(getattr(resp, 'url', url) or url)",
	"    raw = getattr(resp, 'body', b'')",
	"    raw_bytes = raw.encode('utf-8', errors='replace') if isinstance(raw, str) else bytes(raw or b'')",
	"    body_text = ''",
	"    if raw_bytes[:5] == b'%PDF-':",
	"        if status == 200 and len(raw_bytes) <= 25 * 1024 * 1024:",
	"            os.makedirs(pdf_dir, exist_ok=True)",
	"            fd, temp_pdf = tempfile.mkstemp(prefix='katip-scrapling-', suffix='.pdf', dir=pdf_dir)",
	"            with os.fdopen(fd, 'wb') as h: h.write(raw_bytes)",
	"    else:",
	"        body_text = raw_bytes[:2_000_000].decode('utf-8', errors='replace')",
	"    print(json.dumps({'ok': True, 'status': status, 'finalUrl': final_url, 'location': loc, 'contentType': ct, 'cfMitigated': cf, 'body': body_text, 'tempPdfPath': temp_pdf}, ensure_ascii=False))",
	"except Exception as exc:",
	"    if temp_pdf and os.path.exists(temp_pdf):",
	"        try: os.unlink(temp_pdf)",
	"        except OSError: pass",
	"    print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False))",
].join("\n");

type FetchEntry = Record<string, unknown>;
export type ScraplingProbeResult = { available: boolean; pythonCommand: string | null };
export type ScraplingFetchResponse = {
	ok: boolean; status?: number; finalUrl?: string; location?: string; contentType?: string;
	cfMitigated?: string; body?: string; tempPdfPath?: string | null; error?: string;
};
export type ScraplingRunner = (url: string, signal?: AbortSignal) => Promise<ScraplingFetchResponse | null>;
export type AcademicIdentifier =
	| { kind: "doi"; doi: string } | { kind: "ssrn"; id: string; inferredDoi: string }
	| { kind: "ieee"; id: string } | { kind: "pii"; id: string } | { kind: "clinicaltrials"; id: string }
	| { kind: "oup"; url: string; journal: string; articleCode: string; volume?: string; issue?: string; page?: string; assetId?: string }
	| { kind: "url"; url: string } | { kind: "title"; title: string };
export type AcademicMetadataRecord = {
	title: string; authors: string[]; venue?: string; year?: number; doi?: string;
	abstract?: string; oaPdfUrl?: string; oaUrl?: string; endpoints: string[];
};
export type WebFetchFallbackOptions = {
	lookup?: DnsLookupFn; probeScrapling?: () => ScraplingProbeResult; runScrapling?: ScraplingRunner;
	runBrowser?: BrowserFetcher; fetchApi?: typeof fetch; readEnv?: (key: string) => string | undefined;
};

let cachedScraplingProbe: ScraplingProbeResult | undefined;
export function resetScraplingProbeCacheForTests(): void {
	cachedScraplingProbe = undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
	const value = record?.[key];
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "-", mdash: "—", copy: "©",
	rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", times: "×", plusmn: "±",
	le: "≤", ge: "≥", minus: "−", deg: "°",
	uuml: "ü", ouml: "ö", ccedil: "ç", Uuml: "Ü", Ouml: "Ö", Ccedil: "Ç",
};
function decodeHtmlEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
		if (Object.hasOwn(NAMED_HTML_ENTITIES, entity)) return NAMED_HTML_ENTITIES[entity]!;
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) return NAMED_HTML_ENTITIES[lower]!;
		if (lower.startsWith("#x")) return safeFromCodePoint(Number.parseInt(lower.slice(2), 16), full);
		if (lower.startsWith("#")) return safeFromCodePoint(Number.parseInt(lower.slice(1), 10), full);
		return full;
	});
}

function stripHtmlTagsOnly(html: string): string {
	return html
		.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function stripHtmlToText(html: string): string {
	return decodeHtmlEntities(stripHtmlTagsOnly(html));
}

/** WAF/CAPTCHA imzalarını saptar; eşleşme varsa HTTP denemesi derhâl durdurulur. */
export function detectWafOrCaptcha(response: { status?: number; cfMitigated?: string | null; contentType?: string | null; body?: string }): string | undefined {
	if ((response.cfMitigated ?? "").toLowerCase().includes("challenge")) return "Cloudflare challenge (cf-mitigated: challenge)";
	const body = response.body ?? "";
	const lower = body.toLowerCase();
	let cachedTextLen: number | undefined;
	const textLen = (): number => (cachedTextLen ??= stripHtmlToText(body).length);
	const allowWeak = (): boolean => response.status !== 200 || textLen() < 1_500;
	if (
		lower.includes("cf-browser-verification") || lower.includes("cdn-cgi/challenge-platform") ||
		lower.includes("<title>just a moment") ||
		((lower.includes("challenges.cloudflare.com/turnstile") || (body.length < 25_000 && lower.includes("just a moment..."))) && allowWeak())
	) return "Cloudflare Turnstile/challenge";
	if (lower.includes("?bm-verify") || lower.includes("_bm/verify") || lower.includes("akamai-bm")) return "Akamai Bot Manager (?bm-verify)";
	if ((lower.includes("g-recaptcha") || lower.includes("recaptcha/api.js") || lower.includes("google.com/recaptcha") || (body.length < 30_000 && lower.includes("recaptcha"))) && allowWeak()) return "reCAPTCHA challenge";
	if ((lower.includes("hcaptcha.com/1/api.js") || lower.includes("h-captcha")) && allowWeak()) return "hCaptcha challenge";
	if (lower.includes("<title>client challenge") || (body.length < 15_000 && lower.includes("client challenge") && allowWeak())) return "Client Challenge";
	if (lower.includes("anubis_challenge") || ((lower.includes("making sure you're not a bot") || lower.includes("making sure you&#39;re not a bot")) && allowWeak())) return "Anubis/PoW bot challenge";
	if (lower.includes("px-captcha") || lower.includes("captcha-delivery.com") || (lower.includes("ddos-guard") && allowWeak())) return "WAF/CAPTCHA challenge";
	if (response.status === 202 && (lower.includes("awswaf") || lower.includes("challenge.js") || textLen() < MIN_HEALTHY_HTML_CHARS)) return "WAF challenge (HTTP 202)";
	return undefined;
}

/** Ek npm paketi gerektirmeyen hafif HTML -> okunabilir Markdown çıkarıcı. */
export function htmlToReadableMarkdown(html: string, fallbackTitle: string): { title: string; markdown: string } {
	const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	const title = titleMatch ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim()) : fallbackTitle;
	const mainMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html) ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) ?? /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
	let body = (mainMatch ? mainMatch[1]! : html)
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(script|style|noscript|svg|iframe|template|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
			const clean = stripHtmlTagsOnly(inner);
			return clean ? `\n\n${"#".repeat(Number(lvl))} ${clean}\n\n` : "";
		})
		.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
			const label = stripHtmlTagsOnly(inner);
			return !label ? "" : /^https?:\/\//i.test(href) ? `[${label}](${href})` : label;
		})
		.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
			const clean = stripHtmlTagsOnly(inner);
			return clean ? `\n- ${clean}` : "";
		})
		.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
			const clean = stripHtmlTagsOnly(inner);
			return clean ? `\n\n> ${clean}\n\n` : "";
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|section|tr|header|figcaption|dd|dt)>/gi, "\n\n")
		.replace(/<[^>]+>/g, " ");

	const collapsed: string[] = [];
	let blanks = 0;
	for (const rawLine of decodeHtmlEntities(body).split(/\r?\n/)) {
		const line = rawLine.replace(/[ \t]+/g, " ").trim();
		if (!line) {
			blanks += 1;
			if (blanks <= 1 && collapsed.length > 0) collapsed.push("");
			continue;
		}
		blanks = 0;
		collapsed.push(line);
	}
	return { title: title || fallbackTitle, markdown: collapsed.join("\n").trim() };
}

/** Süreç başına önbellekli Scrapling + curl_cffi yoklaması. */
export function probeScraplingAvailable(): ScraplingProbeResult {
	if (cachedScraplingProbe) return cachedScraplingProbe;
	const candidates = process.platform === "win32" ? [findWindowsPython() ?? "python"] : ["python3", "python"];
	const probeCode = "import importlib.util, json; print(json.dumps({'scrapling': importlib.util.find_spec('scrapling') is not None, 'curl_cffi': importlib.util.find_spec('curl_cffi') is not None}))";
	for (const candidate of candidates) {
		const res = spawnSync(candidate, ["-c", probeCode], {
			encoding: "utf8",
			env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
			timeout: 5_000,
			windowsHide: true,
		});
		if (res.error || res.status !== 0) continue;
		try {
			const parsed = JSON.parse((res.stdout ?? "").trim()) as { scrapling?: boolean; curl_cffi?: boolean };
			if (parsed.scrapling && parsed.curl_cffi) {
				cachedScraplingProbe = { available: true, pythonCommand: candidate };
				return cachedScraplingProbe;
			}
		} catch { /* sonraki aday */ }
	}
	cachedScraplingProbe = { available: false, pythonCommand: null };
	return cachedScraplingProbe;
}

function runScraplingPython(pythonCommand: string, url: string, signal?: AbortSignal): Promise<ScraplingFetchResponse | null> {
	if (signal?.aborted) return Promise.resolve({ ok: false, error: "İstek iptal edildi" });
	const pdfRoot = join(tmpdir(), "pi-web-pdf");
	mkdirSync(pdfRoot, { recursive: true, mode: 0o700 });
	const runDir = mkdtempSync(join(pdfRoot, "req-"));
	const cleanupDir = (): void => { try { rmSync(runDir, { recursive: true, force: true }); } catch { /* yok say */ } };
	return new Promise((resolvePromise) => {
		const child = spawn(pythonCommand, ["-c", SCRAPLING_FETCH_SCRIPT, url, runDir], {
			env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		let stdout = "";
		let truncated = false;
		let keepRunDir = false;
		let settled = false;
		const finish = (value: ScraplingFetchResponse | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			keepRunDir = Boolean(value?.ok && value.tempPdfPath);
			if (!keepRunDir) cleanupDir();
			resolvePromise(value);
		};
		child.on("error", (error) => finish({ ok: false, error: error.message }));
		const killChild = (): void => { try { child.kill(); } catch { /* yok say */ } };
		const onAbort = (): void => { killChild(); finish({ ok: false, error: "İstek iptal edildi" }); };
		const timer = setTimeout(() => { killChild(); finish({ ok: false, error: "Scrapling zaman aşımına uğradı" }); }, SCRAPLING_TIMEOUT_MS);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length + chunk.length <= 4_500_000) stdout += chunk;
			else truncated = true;
		});
		child.on("close", () => {
			if (settled) {
				if (!keepRunDir) cleanupDir();
				return;
			}
			if (truncated) {
				finish({ ok: false, error: "Scrapling JSON çıktısı boyut sınırını aştı" });
				return;
			}
			try { finish(JSON.parse(stdout.trim()) as ScraplingFetchResponse); }
			catch { finish({ ok: false, error: "Scrapling JSON çıktısı ayrıştırılamadı" }); }
		});
	});
}

async function runScraplingValidated(
	startUrl: string,
	runner: ScraplingRunner,
	lookup: DnsLookupFn | undefined,
	signal?: AbortSignal,
): Promise<{ ok: true; res: ScraplingFetchResponse; finalUrl: string } | { ok: false; ssrfReason?: string }> {
	let currentUrl = startUrl;
	let validatedCurrent = false;
	for (let hop = 0; hop <= MAX_SCRAPLING_REDIRECT_HOPS; hop += 1) {
		if (signal?.aborted) return { ok: false };
		if (!validatedCurrent) {
			const pre = await validateFallbackUrl(currentUrl, lookup);
			if (!pre.ok) return { ok: false, ssrfReason: pre.reason };
		}
		validatedCurrent = false;
		const res = await runner(currentUrl, signal);
		if (!res?.ok) { safeUnlink(res?.tempPdfPath); return { ok: false }; }
		if (res.status && SCRAPLING_REDIRECT_STATUSES.has(res.status) && res.location?.trim()) {
			safeUnlink(res.tempPdfPath);
			if (hop >= MAX_SCRAPLING_REDIRECT_HOPS) return { ok: false };
			let nextUrl: string;
			try { nextUrl = new URL(res.location.trim(), currentUrl).toString(); } catch { return { ok: false }; }
			const nextCheck = await validateFallbackUrl(nextUrl, lookup);
			if (!nextCheck.ok) return { ok: false, ssrfReason: nextCheck.reason };
			currentUrl = nextUrl;
			validatedCurrent = true;
			continue;
		}
		const finalUrl = res.finalUrl || currentUrl;
		const post = await validateFallbackUrl(finalUrl, lookup);
		if (!post.ok) { safeUnlink(res.tempPdfPath); return { ok: false, ssrfReason: post.reason }; }
		return { ok: true, res, finalUrl };
	}
	return { ok: false };
}

function stripUnbalancedClosers(value: string): string {
	let out = value;
	while (out.endsWith(")") || out.endsWith("]")) {
		const close = out.slice(-1);
		const open = close === ")" ? "(" : "[";
		let depth = 0;
		for (const ch of out) {
			if (ch === open) depth += 1;
			else if (ch === close) depth -= 1;
		}
		if (depth >= 0) break;
		out = out.slice(0, -1);
	}
	return out;
}

function cleanDoi(raw: string): string {
	const decoded = safeDecodeURIComponent(raw)
		.replace(/\/(full|abstract|pdf|epdf|references|metrics|html)\/?$/i, "")
		.replace(/(?:\.full)?\.(?:pdf|html?)$/i, "")
		.replace(/[.,;]+$/, "")
		.trim();
	return stripUnbalancedClosers(decoded).replace(/[.,;]+$/, "").trim();
}

const MAX_IDENTIFIER_URL_LENGTH = 2_048;
const OUP_ARTICLE_PDF_RE = /^\/([a-z0-9-]{2,32})\/(?:advance-)?article-pdf\/(?:([^/]{1,20})\/([^/]{1,20})\/([^/]{1,32})\/)?(\d{4,16})\/([a-z0-9._-]{4,48})\.pdf$/i;
const NATURE_ARTICLE_SLUG_RE = /^\/articles\/([sdn][a-z0-9-]{5,40})(?:\.pdf)?\/?$/i;

const buildCrossrefUserAgent = (mailto?: string): string =>
	mailto ? `KATIP/${KATIP_VERSION} (mailto:${mailto})` : `KATIP/${KATIP_VERSION} (https://github.com/hypsunk/katip)`;

function dedupeAuthors(raw: Iterable<string | undefined>, limit = 12): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const clean = item?.replace(/\s+/g, " ").trim();
		const key = clean?.toLowerCase();
		if (!clean || !key || seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= limit) break;
	}
	return out;
}

const parseHttpUrl = (rawUrl: string): URL | undefined => {
	try { const u = new URL(rawUrl); return u.protocol === "http:" || u.protocol === "https:" ? u : undefined; } catch { return undefined; }
};
const isDoiLandingUrl = (rawUrl: string): boolean => {
	const host = parseHttpUrl(rawUrl)?.hostname.toLowerCase();
	return host === "doi.org" || host === "dx.doi.org";
};
function isLikelyPdfUrl(rawUrl: string): boolean {
	const parsed = parseHttpUrl(rawUrl);
	if (!parsed) return false;
	const host = parsed.hostname.toLowerCase();
	if (host === "doi.org" || host === "dx.doi.org") return false;
	const p = parsed.pathname.toLowerCase();
	return /\.pdf(?:\/|$)/.test(p) || /\/(?:pdf|epdf|pdfdirect|article-pdf|download-pdf|pdfdownload)(?:\/|$)/.test(p)
		|| /[?&](?:format|type|download)=pdf\b/i.test(parsed.search) || parsed.searchParams.get("pdf") === "true";
}

function classifyOaLinks(pdfCandidates: Array<string | undefined>, landingCandidates: Array<string | undefined>): { oaPdfUrl?: string; oaUrl?: string } {
	let oaPdfUrl: string | undefined;
	let oaUrl: string | undefined;
	for (const c of pdfCandidates) { if (c && parseHttpUrl(c)) { if (!isDoiLandingUrl(c)) oaPdfUrl ??= c; else oaUrl ??= c; } }
	for (const c of landingCandidates) { if (c && parseHttpUrl(c)) { if (isLikelyPdfUrl(c)) oaPdfUrl ??= c; else oaUrl ??= c; } }
	return { oaPdfUrl, oaUrl };
}

/** Akademik URL'den DOI, SSRN, IEEE, ScienceDirect PII, OUP PDF veya akademik URL kimliği çıkarır. */
export function extractAcademicIdentifier(rawUrl: string): AcademicIdentifier | undefined {
	if (!rawUrl || rawUrl.length > MAX_IDENTIFIER_URL_LENGTH) return undefined;
	const checked = validateUrlHostnameSync(rawUrl);
	if (!checked.ok) return undefined;
	const parsed = checked.url;
	const host = checked.hostname;
	const path = parsed.pathname;

	if (host === "papers.ssrn.com" || host === "ssrn.com" || host.endsWith(".ssrn.com")) {
		const id = parsed.searchParams.get("abstract_id") ?? /abstract=(\d+)/i.exec(rawUrl)?.[1];
		if (id && /^\d+$/.test(id)) return { kind: "ssrn", id, inferredDoi: `10.2139/ssrn.${id}` };
	}
	if (host === "ieeexplore.ieee.org") {
		const id = /\/(?:abstract\/)?document\/(\d+)/i.exec(path)?.[1];
		if (id) return { kind: "ieee", id };
	}
	if (host === "sciencedirect.com" || host.endsWith(".sciencedirect.com")) {
		const pii = /\/pii\/([A-Z0-9]+)/i.exec(path)?.[1];
		if (pii) return { kind: "pii", id: pii.toUpperCase() };
	}
	if (host === "clinicaltrials.gov" || host === "www.clinicaltrials.gov") {
		const nct = /\b(NCT\d{8})\b/i.exec(rawUrl)?.[1];
		if (nct) return { kind: "clinicaltrials", id: nct.toUpperCase() };
	}
	const doiMatch = /(?:^|\/)(?:doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|article\/|chapter\/|book\/)?(10\.\d{4,9}(?:\/|%2f)[^\s?#]+)/i.exec(path);
	if (doiMatch?.[1]) {
		const doi = cleanDoi(doiMatch[1]);
		if (/^10\.\d{4,9}\/\S+$/.test(doi)) return { kind: "doi", doi };
	}
	if (host === "academic.oup.com") {
		const oup = OUP_ARTICLE_PDF_RE.exec(path);
		if (oup?.[1] && oup[6]) {
			return {
				kind: "oup", url: `${parsed.origin}${path}`, journal: oup[1].toLowerCase(), articleCode: oup[6],
				...(oup[2] ? { volume: oup[2] } : {}), ...(oup[3] ? { issue: oup[3] } : {}),
				...(oup[4] ? { page: oup[4] } : {}), ...(oup[5] ? { assetId: oup[5] } : {}),
			};
		}
	}
	return ACADEMIC_HOSTS.has(host) ? { kind: "url", url: `${parsed.origin}${parsed.pathname}${parsed.search}` } : undefined;
}

async function fetchJsonWithTimeout(url: string, fetchApi: typeof fetch, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	if (signal?.aborted) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const resp = await fetchApi(url, { headers: { accept: "application/json", ...headers }, signal: controller.signal });
		if (!resp.ok) {
			await resp.body?.cancel().catch(() => {});
			return undefined;
		}
		return asRecord(await resp.json());
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function scrubEndpoint(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.searchParams.has("api_key")) parsed.searchParams.set("api_key", "[redacted]");
		parsed.searchParams.delete("email");
		return parsed.toString();
	} catch { return rawUrl; }
}

function parseCrossrefItem(item: Record<string, unknown>, fallbackDoi?: string): Omit<AcademicMetadataRecord, "endpoints" | "title"> & { title?: string } {
	const titles = Array.isArray(item.title) ? item.title : [];
	const title = typeof titles[0] === "string" && titles[0].trim() ? titles[0].trim() : undefined;
	const authors = dedupeAuthors(
		(Array.isArray(item.author) ? item.author : []).map((a) => {
			const rec = asRecord(a);
			return stringField(rec, "name") ?? [stringField(rec, "given"), stringField(rec, "family")].filter(Boolean).join(" ").trim();
		}),
	);
	const rawAbs = stringField(item, "abstract");
	const container = Array.isArray(item["container-title"]) ? item["container-title"] : [];
	const venue = typeof container[0] === "string" && container[0].trim() ? container[0].trim() : undefined;
	const dateParts = Array.isArray(asRecord(item.issued)?.["date-parts"]) ? (asRecord(item.issued)!["date-parts"] as unknown[])[0] : undefined;
	const year = Array.isArray(dateParts) && typeof dateParts[0] === "number" ? dateParts[0] : undefined;
	return { title, authors, venue, year, doi: stringField(item, "DOI") ?? fallbackDoi, abstract: rawAbs ? stripHtmlToText(rawAbs) : undefined };
}

function parseEuropePmcItem(item: Record<string, unknown>, fallbackDoi?: string): Omit<AcademicMetadataRecord, "endpoints" | "title"> & { title?: string } {
	const rawAbs = stringField(item, "abstractText");
	const ftEntries = (Array.isArray(asRecord(item.fullTextUrlList)?.fullTextUrl) ? (asRecord(item.fullTextUrlList)!.fullTextUrl as unknown[]) : []).map(asRecord);
	const rawPdf = stringField(ftEntries.find((i) => stringField(i, "documentStyle")?.toLowerCase() === "pdf"), "url");
	const rawOaHtml = stringField(ftEntries.find((i) => stringField(i, "availabilityCode")?.toUpperCase() === "OA" && stringField(i, "documentStyle")?.toLowerCase() !== "pdf"), "url");
	const { oaPdfUrl, oaUrl } = classifyOaLinks([rawPdf], [rawOaHtml]);
	const venue = stringField(item, "journalTitle") ?? stringField(asRecord(asRecord(item.journalInfo)?.journal), "title");
	return {
		title: stringField(item, "title"), authors: dedupeAuthors(stringField(item, "authorString")?.split(/,\s*/) ?? []),
		venue, year: numberField(item, "pubYear"), doi: stringField(item, "doi") ?? fallbackDoi,
		abstract: rawAbs ? stripHtmlToText(rawAbs) : undefined, oaPdfUrl, oaUrl,
	};
}

function matchesOupEuropePmcItem(item: Record<string, unknown>, id: Extract<AcademicIdentifier, { kind: "oup" }>): boolean {
	const code = id.articleCode.toLowerCase();
	const isAlnumCode = /[a-z]/.test(code) && code.length >= 5;
	const ftEntries = Array.isArray(asRecord(item.fullTextUrlList)?.fullTextUrl) ? (asRecord(item.fullTextUrlList)!.fullTextUrl as unknown[]) : [];
	if (ftEntries.some((raw) => { const u = parseHttpUrl(stringField(asRecord(raw), "url") ?? ""); return u?.hostname.toLowerCase() === "academic.oup.com" && u.pathname.toLowerCase().includes(`/${code}.pdf`); })) return true;
	const doi = stringField(item, "doi")?.toLowerCase();
	if (!doi?.endsWith(`/${code}`)) return false;
	const ji = asRecord(item.journalInfo);
	const vol = stringField(ji, "volume") ?? stringField(item, "journalVolume");
	const iss = stringField(ji, "issue") ?? stringField(item, "issue");
	const pg = stringField(item, "pageInfo");
	if (isAlnumCode) return !id.volume || !vol || vol === id.volume;
	return Boolean(id.volume && id.page && vol === id.volume && (!id.issue || !iss || iss === id.issue) && (pg === id.page || pg?.startsWith(`${id.page}-`)));
}

function matchesOupCrossrefItem(item: Record<string, unknown>, id: Extract<AcademicIdentifier, { kind: "oup" }>): boolean {
	const code = id.articleCode.toLowerCase();
	const isAlnumCode = /[a-z]/.test(code) && code.length >= 5;
	const doi = stringField(item, "DOI")?.toLowerCase();
	const links = Array.isArray(item.link) ? item.link : [];
	const linkUrls = links.map((l) => parseHttpUrl(stringField(asRecord(l), "URL") ?? "")).filter((u): u is URL => Boolean(u));
	const primaryUrl = parseHttpUrl(stringField(asRecord(asRecord(item.resource)?.primary), "URL") ?? "");
	const oupUrls = [...(primaryUrl ? [primaryUrl] : []), ...linkUrls].filter((u) => u.hostname.toLowerCase() === "academic.oup.com");
	if (oupUrls.some((u) => u.pathname.toLowerCase().includes(`/${code}.pdf`))) return true;
	const isOupHosted = oupUrls.length > 0 || Boolean(doi?.startsWith("10.1093/"));
	if (!isOupHosted) return false;
	const vol = stringField(item, "volume");
	const pg = stringField(item, "page");
	const sameJournal = Boolean(doi?.includes(`/${id.journal}/`) || oupUrls.some((u) => u.pathname.toLowerCase().startsWith(`/${id.journal}/`)));
	const volPageOk = Boolean(id.volume && id.issue && id.page && vol === id.volume && stringField(item, "issue") === id.issue && (pg === id.page || pg?.startsWith(`${id.page}-`) || stringField(item, "article-number") === id.page));
	if (doi?.endsWith(`/${code}`)) return isAlnumCode ? (!id.volume || !vol || vol === id.volume) : (sameJournal && volPageOk);
	return sameJournal && volPageOk;
}

function parseOpenAlexWork(work: Record<string, unknown>, endpoint: string): AcademicMetadataRecord | undefined {
	const title = stringField(work, "display_name") ?? stringField(work, "title");
	if (!title) return undefined;
	const authors = dedupeAuthors(
		(Array.isArray(work.authorships) ? work.authorships : []).map((item) => stringField(asRecord(asRecord(item)?.author), "display_name")),
	);
	const primary = asRecord(work.primary_location);
	const bestOa = asRecord(work.best_oa_location);
	const openAccess = asRecord(work.open_access);
	const oaLanding = openAccess?.is_oa === false ? undefined : stringField(openAccess, "oa_url");
	const { oaPdfUrl, oaUrl } = classifyOaLinks([stringField(bestOa, "pdf_url"), stringField(primary, "pdf_url")], [oaLanding]);
	const rawDoi = stringField(work, "doi");
	return {
		title, authors, venue: stringField(asRecord(primary?.source), "display_name"), year: numberField(work, "publication_year"),
		doi: rawDoi ? rawDoi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "") : undefined,
		abstract: reconstructInvertedAbstract(work.abstract_inverted_index), oaPdfUrl, oaUrl, endpoints: [scrubEndpoint(endpoint)],
	};
}

/** Katman 2: OpenAlex -> Crossref -> Unpaywall -> Europe PMC üzerinden dürüst üstveri/özet getirir. */
export async function fetchAcademicApiMetadata(
	identifier: AcademicIdentifier,
	options: { fetchApi?: typeof fetch; readEnv?: (key: string) => string | undefined; signal?: AbortSignal } = {},
): Promise<AcademicMetadataRecord | undefined> {
	const fetchApi = options.fetchApi ?? globalThis.fetch;
	const readEnv = options.readEnv ?? readDatabaseEnv;
	const openAlexKey = readEnv("OPENALEX_API_KEY");
	const withKey = (u: string) => (openAlexKey ? `${u}${u.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(openAlexKey)}` : u);

	let merged: AcademicMetadataRecord | undefined;
	const endpoints: string[] = [];
	const addEndpoint = (ep: string): void => {
		const clean = scrubEndpoint(ep);
		if (!endpoints.includes(clean)) endpoints.push(clean);
	};
	const tryOpenAlex = async (url: string): Promise<void> => {
		const payload = await fetchJsonWithTimeout(withKey(url), fetchApi, {}, options.signal);
		const work = payload ? (Array.isArray(payload.results) ? asRecord(payload.results[0]) : payload) : undefined;
		const parsed = work ? parseOpenAlexWork(work, url) : undefined;
		if (!parsed) return;
		merged = parsed;
		for (const ep of parsed.endpoints) addEndpoint(ep);
	};

	if (identifier.kind === "clinicaltrials") {
		const ctUrl = `https://clinicaltrials.gov/api/v2/studies/${encodeURIComponent(identifier.id)}`;
		const study = await fetchJsonWithTimeout(ctUrl, fetchApi, {}, options.signal);
		const ps = asRecord(study?.protocolSection);
		const ident = asRecord(ps?.identificationModule);
		const statusMod = asRecord(ps?.statusModule);
		const designMod = asRecord(ps?.designModule);
		const descMod = asRecord(ps?.descriptionModule);
		const sponsorMod = asRecord(ps?.sponsorCollaboratorsModule);
		const armsMod = asRecord(ps?.armsInterventionsModule);
		const outcomesMod = asRecord(ps?.outcomesModule);
		const title = stringField(ident, "officialTitle") ?? stringField(ident, "briefTitle");
		if (title) {
			addEndpoint(ctUrl);
			const leadSponsor = stringField(asRecord(sponsorMod?.leadSponsor), "name");
			const status = stringField(statusMod, "overallStatus");
			const startDate = stringField(asRecord(statusMod?.startDateStruct), "date");
			const yearMatch = startDate ? /\b(19|20)\d{2}\b/.exec(startDate) : null;
			const enrollment = asRecord(designMod?.enrollmentInfo);
			const enrollCount = numberField(enrollment, "count");
			const enrollType = stringField(enrollment, "type");
			const phases = Array.isArray(designMod?.phases) ? designMod.phases.filter((p): p is string => typeof p === "string") : [];
			const interventions = Array.isArray(armsMod?.interventions)
				? armsMod.interventions.map((i) => stringField(asRecord(i), "name")).filter((v): v is string => Boolean(v)).slice(0, 6)
				: [];
			const primaryOutcomes = Array.isArray(outcomesMod?.primaryOutcomes)
				? outcomesMod.primaryOutcomes.map((o) => stringField(asRecord(o), "measure")).filter((v): v is string => Boolean(v)).slice(0, 4)
				: [];
			const parts = [
				`NCT: ${identifier.id}${status ? ` · Durum: ${status}` : ""}${phases.length ? ` · Faz: ${phases.join(", ")}` : ""}${enrollCount !== undefined ? ` · Örneklem: ${enrollCount}${enrollType ? ` (${enrollType})` : ""}` : ""}`,
				interventions.length ? `Müdahaleler: ${interventions.join("; ")}` : "",
				primaryOutcomes.length ? `Birincil Sonlanımlar: ${primaryOutcomes.join("; ")}` : "",
				stringField(descMod, "briefSummary") ?? "",
				stringField(descMod, "detailedDescription") ?? "",
				study?.hasResults === true ? "Not: ClinicalTrials.gov kaydında çalışma sonuçları paylaşılmış." : "Not: ClinicalTrials.gov kaydında sonuç verisi paylaşılmamış.",
			].filter(Boolean);
			return {
				title,
				authors: leadSponsor ? [leadSponsor] : [],
				venue: "ClinicalTrials.gov",
				year: yearMatch ? Number(yearMatch[0]) : undefined,
				abstract: parts.join("\n\n"),
				endpoints,
			};
		}
		return undefined;
	}

	const initialDoi = identifier.kind === "doi" ? identifier.doi : identifier.kind === "ssrn" ? identifier.inferredDoi : undefined;
	if (initialDoi) await tryOpenAlex(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(initialDoi)}`);
	if (!merged && identifier.kind === "ssrn") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(`https://papers.ssrn.com/sol3/papers.cfm?abstract_id=${identifier.id}`)}&per-page=1`);
	} else if (!merged && identifier.kind === "ieee") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(`https://ieeexplore.ieee.org/document/${identifier.id}`)}&per-page=1`);
	} else if (!merged && identifier.kind === "pii") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=ids.pii:${encodeURIComponent(identifier.id)}&per-page=1`);
		if (!merged) {
			const ua = buildCrossrefUserAgent(readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL"));
			const crAltUrl = `https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(identifier.id)}&rows=1`;
			const crPayload = await fetchJsonWithTimeout(crAltUrl, fetchApi, { "user-agent": ua }, options.signal);
			const crItem = asRecord(Array.isArray(asRecord(crPayload?.message)?.items) ? (asRecord(crPayload?.message)!.items as unknown[])[0] : undefined);
			if (crItem && stringField(crItem, "DOI")) {
				addEndpoint(crAltUrl);
				const parsed = parseCrossrefItem(crItem);
				if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
			}
		}
		if (!merged) await tryOpenAlex(`https://api.openalex.org/works?search=${encodeURIComponent(identifier.id)}&per-page=1`);
	} else if (!merged && identifier.kind === "oup") {
		const epmcOupUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(identifier.articleCode)}&format=json&resultType=core&pageSize=5`;
		const epmcList = asRecord((await fetchJsonWithTimeout(epmcOupUrl, fetchApi, {}, options.signal))?.resultList);
		const epmcHit = (Array.isArray(epmcList?.result) ? epmcList.result : []).map(asRecord).find((it): it is Record<string, unknown> => Boolean(it && matchesOupEuropePmcItem(it, identifier)));
		if (epmcHit) {
			addEndpoint(epmcOupUrl);
			const parsed = parseEuropePmcItem(epmcHit);
			if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
		}
		if (!merged) {
			const ua = buildCrossrefUserAgent(readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL"));
			const crOupUrl = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(identifier.articleCode)}&rows=5`;
			const crPayload = await fetchJsonWithTimeout(crOupUrl, fetchApi, { "user-agent": ua }, options.signal);
			const items = Array.isArray(asRecord(crPayload?.message)?.items) ? (asRecord(crPayload?.message)!.items as unknown[]) : [];
			const match = items.map(asRecord).find((it): it is Record<string, unknown> => Boolean(it && matchesOupCrossrefItem(it, identifier)));
			if (match) {
				addEndpoint(crOupUrl);
				const parsed = parseCrossrefItem(match);
				if (parsed.title) merged = { ...parsed, title: parsed.title, endpoints };
			}
		}
	} else if (!merged && identifier.kind === "url") {
		if (isLikelyPdfUrl(identifier.url)) {
			const htmlAlt = deriveAcademicHtmlFallbackUrl(identifier.url);
			if (htmlAlt) await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(htmlAlt)}&per-page=1`);
			if (!merged) {
				const u = parseHttpUrl(identifier.url.split("?")[0]!);
				const slug = u && (u.hostname === "nature.com" || u.hostname === "www.nature.com") ? NATURE_ARTICLE_SLUG_RE.exec(u.pathname)?.[1] : undefined;
				if (slug) await tryOpenAlex(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(`10.1038/${slug}`)}`);
			}
		}
		if (!merged) await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(identifier.url)}&per-page=1`);
	} else if (!merged && identifier.kind === "title") {
		const url = `https://api.openalex.org/works?search=${encodeURIComponent(identifier.title)}&per-page=3`;
		const payload = await fetchJsonWithTimeout(withKey(url), fetchApi, {}, options.signal);
		const results = Array.isArray(payload?.results) ? payload.results : [];
		for (const item of results) {
			const parsed = parseOpenAlexWork(asRecord(item) ?? {}, url);
			if (parsed && titleOverlapRatio(identifier.title, parsed.title) >= 0.7) {
				merged = parsed;
				for (const ep of parsed.endpoints) addEndpoint(ep);
				break;
			}
		}
	}

	const activeDoi = merged?.doi ?? initialDoi;
	const unpaywallEmail = activeDoi ? readEnv("UNPAYWALL_EMAIL") : undefined;
	const crUrl = activeDoi && (!merged || !merged.abstract) ? `https://api.crossref.org/works/${encodeURIComponent(activeDoi)}` : undefined;
	const upUrl = activeDoi && unpaywallEmail && (!merged || !merged.oaPdfUrl) ? `https://api.unpaywall.org/v2/${encodeURIComponent(activeDoi)}?email=${encodeURIComponent(unpaywallEmail)}` : undefined;
	const crUa = buildCrossrefUserAgent(crUrl ? (readEnv("CROSSREF_MAILTO") ?? unpaywallEmail) : undefined);
	const [crPayload, up] = await Promise.all([
		crUrl ? fetchJsonWithTimeout(crUrl, fetchApi, { "user-agent": crUa }, options.signal) : Promise.resolve(undefined),
		upUrl ? fetchJsonWithTimeout(upUrl, fetchApi, {}, options.signal) : Promise.resolve(undefined),
	]);
	const msg = asRecord(crPayload?.message);
	if (msg && crUrl && activeDoi) {
		addEndpoint(crUrl);
		const parsed = parseCrossrefItem(msg, activeDoi);
		if (merged) merged = { ...merged, abstract: merged.abstract ?? parsed.abstract, venue: merged.venue ?? parsed.venue, year: merged.year ?? parsed.year, authors: merged.authors.length ? merged.authors : parsed.authors, endpoints };
		else if (parsed.title) merged = { ...parsed, title: parsed.title, doi: activeDoi, endpoints };
	}
	if (up && upUrl && activeDoi) {
		addEndpoint(upUrl);
		const bestOa = asRecord(up.best_oa_location);
		const { oaPdfUrl, oaUrl } = classifyOaLinks([stringField(bestOa, "url_for_pdf")], [stringField(bestOa, "url_for_landing_page")]);
		if (merged) merged = { ...merged, oaPdfUrl: merged.oaPdfUrl ?? oaPdfUrl, oaUrl: merged.oaUrl ?? oaUrl, endpoints };
		else if (stringField(up, "title")) merged = { title: stringField(up, "title")!, authors: [], venue: stringField(up, "journal_name"), year: numberField(up, "year"), doi: activeDoi, oaPdfUrl, oaUrl, endpoints };
	}

	if (activeDoi && (!merged || !merged.abstract)) {
		const epmcUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:"${activeDoi.replace(/"/g, '\\"')}"`)}&format=json&resultType=core&pageSize=1`;
		const list = asRecord((await fetchJsonWithTimeout(epmcUrl, fetchApi, {}, options.signal))?.resultList);
		const first = Array.isArray(list?.result) ? asRecord(list.result[0]) : undefined;
		if (first) {
			addEndpoint(epmcUrl);
			const parsed = parseEuropePmcItem(first, activeDoi);
			if (merged) merged = { ...merged, abstract: merged.abstract ?? parsed.abstract, oaPdfUrl: merged.oaPdfUrl ?? parsed.oaPdfUrl, oaUrl: merged.oaUrl ?? parsed.oaUrl, endpoints };
			else if (parsed.title) merged = { ...parsed, title: parsed.title, doi: activeDoi, endpoints };
		}
	}

	if (activeDoi && (!merged || !merged.abstract)) {
		const s2Url = `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(activeDoi)}?fields=title,abstract,year,venue,authors,openAccessPdf`;
		const useSharedS2 = !options.fetchApi || options.fetchApi === globalThis.fetch;
		const s2Key = useSharedS2 ? undefined : readEnv("SEMANTIC_SCHOLAR_API_KEY");
		const s2 = useSharedS2
			? await fetchSemanticScholar(new URL(s2Url), options.signal).then(asRecord).catch(() => undefined)
			: await fetchJsonWithTimeout(s2Url, fetchApi, s2Key ? { "x-api-key": s2Key } : {}, options.signal);
		if (s2 && (stringField(s2, "title") || stringField(s2, "abstract"))) {
			addEndpoint(s2Url);
			const s2Abs = stringField(s2, "abstract");
			const { oaPdfUrl, oaUrl } = classifyOaLinks([], [stringField(asRecord(s2.openAccessPdf), "url")]);
			const s2Authors = dedupeAuthors((Array.isArray(s2.authors) ? s2.authors : []).map((a) => stringField(asRecord(a), "name")));
			if (merged) {
				merged = {
					...merged, abstract: merged.abstract ?? s2Abs, oaPdfUrl: merged.oaPdfUrl ?? oaPdfUrl, oaUrl: merged.oaUrl ?? oaUrl,
					venue: merged.venue ?? stringField(s2, "venue"), year: merged.year ?? numberField(s2, "year"),
					authors: merged.authors.length ? merged.authors : s2Authors, endpoints,
				};
			} else if (stringField(s2, "title")) {
				merged = { title: stringField(s2, "title")!, authors: s2Authors, venue: stringField(s2, "venue"), year: numberField(s2, "year"), doi: activeDoi, abstract: s2Abs, oaPdfUrl, oaUrl, endpoints };
			}
		}
	}

	return merged ? { ...merged, endpoints } : undefined;
}

function formatAcademicRecord(record: AcademicMetadataRecord, gateReason?: string): string {
	const gateDetail = gateReason ? ` (${gateReason})` : "";
	const authors = dedupeAuthors(record.authors);
	const lines = [
		ABSTRACT_HEADING, "",
		`> Not: Yayıncı sayfası doğrudan açılamadı${gateDetail}; CAPTCHA/WAF atlanmadı. Üstveri ve özet resmî akademik API'lerden alındı.`, "",
		`Başlık: ${record.title}`,
		`Yazarlar: ${authors.length ? authors.join(", ") : "sağlanmadı"}`,
		`Dergi/Yer: ${record.venue ?? "sağlanmadı"}`,
		`Yıl: ${record.year ?? "sağlanmadı"}`,
		`DOI: ${record.doi ?? "sağlanmadı"}`,
	];
	if (record.oaPdfUrl && !isDoiLandingUrl(record.oaPdfUrl)) lines.push(`Açık Erişim PDF: ${record.oaPdfUrl}`);
	else if (record.oaUrl ?? record.oaPdfUrl) lines.push(`Açık Erişim Bağlantısı: ${record.oaUrl ?? record.oaPdfUrl}`);
	lines.push("", record.abstract ? `Özet:\n${record.abstract}` : "Özet: sağlanmadı (resmî akademik API kaydında özet metni yok).");
	return lines.join("\n");
}

function classifyFallbackCandidate(entry: FetchEntry, mode?: string): { attempt: boolean; wafReason?: string; wafChecked?: boolean } {
	const url = stringField(entry, "url");
	if (!url) return { attempt: false };
	try { if (new URL(url).hostname.toLowerCase() === PUBMED_HOST || pmcIdFromUrl(url)) return { attempt: false }; } catch { return { attempt: false }; }
	const error = stringField(entry, "error");
	const status = numberField(entry, "status");
	if (status === 404 || status === 410) return { attempt: false };
	if (error) {
		if (isRecoverableOctetStream(url, error, ACADEMIC_HOSTS)) return { attempt: true };
		if (NON_RECOVERABLE_ERRORS.some((p) => p.test(error))) return { attempt: false };
		return { attempt: RECOVERABLE_ERRORS.some((p) => p.test(error)) || stripPiWebFallbackOptions(error).stripped };
	}
	const content = typeof entry.content === "string" ? entry.content : "";
	if (mode !== "answer" && needsArxivTableEnrichment(url, content)) return { attempt: true };
	const scope = stringField(entry, "contentScope");
	if (PDF_STUB_PATTERNS.some((p) => p.test(content)) || scope === "abstract" || scope === "fulltext") return { attempt: false };
	const wafReason = detectWafOrCaptcha({ status, body: content });
	const attempt = Boolean(wafReason) || (mode !== "answer" && content.trim().length < SHORT_SHELL_THRESHOLD) || isBoilerplateShell(content);
	return { attempt, wafReason, wafChecked: true };
}

function writeTempKatipPdf(bytes: Uint8Array): string {
	const pdfDir = join(tmpdir(), "pi-web-pdf");
	mkdirSync(pdfDir, { recursive: true, mode: 0o700 });
	const tempPdfPath = join(pdfDir, `katip-pdf-${randomUUID()}.pdf`);
	writeFileSync(tempPdfPath, bytes, { flag: "wx", mode: 0o600 });
	return tempPdfPath;
}

function safeUnlink(filePath: string | null | undefined): void {
	if (!filePath) return;
	try { if (existsSync(filePath)) rmSync(filePath, { force: true }); } catch { /* yok say */ }
}

export function registerWebFetchFallback(pi: ExtensionAPI, options: WebFetchFallbackOptions = {}): void {
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "fetch_content") return undefined;
		const input = asRecord(event.input) ?? {};
		const mode = typeof input.mode === "string" ? input.mode : undefined;
		if (mode !== undefined && mode !== "readable" && mode !== "answer") return undefined;

		const structured = asRecord(event.structuredContent);
		const rawEntries = Array.isArray(structured?.urls) ? structured.urls : [];
		const entries: FetchEntry[] = rawEntries.map((raw) => ({ ...(asRecord(raw) ?? {}) }));
		if (entries.length === 0) {
			for (const inputUrl of collectInputUrls(input)) {
				const synthesizedErr = extractRawErrorFromContent(event.content, inputUrl);
				if (synthesizedErr || event.isError) {
					entries.push({ url: inputUrl, title: "", content: "", error: synthesizedErr ?? "fetch failed" });
				}
			}
		}
		const maybeAnnotateSummary = (): ToolResultEventResult | undefined => {
			const annotated = annotateSummaryPdfStubs(event.content, entries, asRecord(event.details), options.readEnv);
			if (!annotated) return undefined;
			return {
				content: annotated,
				...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent as ToolResultEventResult["structuredContent"] } : {}),
			};
		};
		if (entries.length === 0) return maybeAnnotateSummary();

		const candidates: Array<{ index: number; wafReason?: string; wafChecked?: boolean }> = [];
		for (let index = 0; index < entries.length && candidates.length < MAX_FALLBACK_URLS; index += 1) {
			const v = classifyFallbackCandidate(entries[index]!, mode);
			if (v.attempt) candidates.push({ index, wafReason: v.wafReason, wafChecked: v.wafChecked });
		}
		if (candidates.length === 0) return maybeAnnotateSummary();

		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
		const fetchApi = options.fetchApi ?? globalThis.fetch;
		let scraplingInit = false;
		let scraplingRunner: ScraplingRunner | undefined;
		const getScrapling = (): ScraplingRunner | undefined => {
			if (!scraplingInit) {
				scraplingInit = true;
				const p = options.runScrapling ? undefined : (options.probeScrapling ?? probeScraplingAvailable)();
				scraplingRunner = options.runScrapling ?? (p?.available && p.pythonCommand ? (u, s) => runScraplingPython(p.pythonCommand!, u, s) : undefined);
			}
			return scraplingRunner;
		};
		const browserReadEnv = options.readEnv ? (key: string) => options.readEnv!(key) ?? (key === "NODE_TEST_CONTEXT" ? process.env.NODE_TEST_CONTEXT : undefined) : undefined;
		let browserRunnerPromise: Promise<BrowserFetcher | undefined> | undefined;
		const getBrowser = (): Promise<BrowserFetcher | undefined> => {
			if (!browserRunnerPromise) {
				browserRunnerPromise = (options.runBrowser
					? Promise.resolve(options.runBrowser)
					: loadBrowserModule().then((m) => (m.fetchBrowserEnabled(browserReadEnv) ? m.fetchViaRealBrowser : undefined))
				).catch((error) => {
					browserRunnerPromise = undefined;
					throw error;
				});
			}
			return browserRunnerPromise;
		};
		let browserChain: Promise<unknown> = Promise.resolve();
		let mutated = false;
		await mapWithConcurrency(candidates, 3, async ({ index, wafReason: preWaf, wafChecked }) => {
			if (signal?.aborted) return;
			const entry = entries[index]!;
			const url = stringField(entry, "url") ?? "";
			const previousError = stringField(entry, "error");
			const preflight = await validateFallbackUrl(url, options.lookup);
			if (!preflight.ok) return;

			const rawContent = typeof entry.content === "string" ? entry.content : "";
			if (!previousError && mode !== "answer" && needsArxivTableEnrichment(url, rawContent)) {
				const htmlRes = await fetchNormalizedHtmlPage(url, { fetchApi, userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT, timeoutMs: API_TIMEOUT_MS, validateUrl: (u) => validateFallbackUrl(u, options.lookup), signal });
				if (htmlRes.ok && htmlRes.status >= 200 && htmlRes.status < 300 && htmlRes.body) {
					const tables = extractLatexmlTablesMarkdown(htmlRes.body);
					if (tables.count > 0) {
						const prevEndpoints = Array.isArray(asRecord(entry.provenance)?.endpoints) ? (asRecord(entry.provenance)!.endpoints as unknown[]).map(String) : [];
						entries[index] = {
							...entry, content: `${rawContent.trimEnd()}\n\n---\n\n${ARXIV_TABLE_ENRICHMENT_HEADING}\n\n${tables.markdown}`,
							provenance: { endpoints: prevEndpoints.includes(htmlRes.finalUrl) ? prevEndpoints : [...prevEndpoints, htmlRes.finalUrl], note: `Okunabilir metinde eksik kalan ${tables.count} LaTeXML tablo gövdesi doğrudan arXiv HTML kaynağından eklendi.` },
						};
						mutated = true;
					}
				}
				return;
			}

			let wafReason = wafChecked ? preWaf : detectWafOrCaptcha({ status: numberField(entry, "status"), body: rawContent });
			let tier1Repaired = false;

			const htmlAltUrl = deriveAcademicHtmlFallbackUrl(url);
			if (htmlAltUrl) {
				const htmlRes = await fetchNormalizedHtmlPage(htmlAltUrl, { fetchApi, userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT, timeoutMs: API_TIMEOUT_MS, validateUrl: (u) => validateFallbackUrl(u, options.lookup), signal });
				if (htmlRes.ok) {
					const detectedWaf = detectWafOrCaptcha({ status: htmlRes.status, cfMitigated: htmlRes.cfMitigated, contentType: htmlRes.contentType, body: htmlRes.body });
					if (detectedWaf) wafReason = detectedWaf;
					else if (htmlRes.status >= 200 && htmlRes.status < 300 && htmlRes.body) {
						const extracted = htmlToReadableMarkdown(htmlRes.body, stringField(entry, "title") ?? htmlRes.finalUrl);
						if (extracted.markdown.length >= MIN_HEALTHY_HTML_CHARS && !isBoilerplateShell(extracted.markdown) && !detectWafOrCaptcha({ status: htmlRes.status, body: extracted.markdown })) {
							const paywalledLanding = isPaywalledAbstractLandingPage(extracted.markdown, htmlRes.body);
							entries[index] = {
								...entry, url: htmlRes.finalUrl, title: extracted.title, content: extracted.markdown, error: null,
								status: htmlRes.status, mimeType: htmlRes.contentType || "text/html", contentScope: paywalledLanding ? "abstract" : "fulltext",
								provenance: { endpoints: [htmlRes.finalUrl], note: paywalledLanding ? "PDF bağlantısı doğrudan okunamadı; yayıncının HTML sayfası ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)." : "PDF bağlantısı doğrudan okunamadı; tam metin yayıncının açık HTML makale sayfasından alındı." },
							};
							mutated = tier1Repaired = true;
						}
					}
				} else if (htmlRes.ssrfReason) {
					entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${htmlRes.ssrfReason}).` };
					mutated = true;
					return;
				}
			}
			if (tier1Repaired) return;

			if (previousError && isRecoverableOctetStream(url, previousError, ACADEMIC_HOSTS)) {
				const pdfRes = await fetchPdfByMagicBytes(url, { fetchApi, userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT, timeoutMs: API_TIMEOUT_MS, validateUrl: (u) => validateFallbackUrl(u, options.lookup), signal });
				if (pdfRes.ok) {
					const tempPdfPath = writeTempKatipPdf(pdfRes.bytes);
					entries[index] = {
						...entry, url: pdfRes.finalUrl, title: stringField(entry, "title") ?? pdfRes.finalUrl,
						content: `PDF indirildi (%PDF- doğrulandı, ${pdfRes.bytes.byteLength} bayt): ${tempPdfPath}\nMetni ayrıştırmak için document_parse aracını kullanın.`,
						error: null, status: pdfRes.status, mimeType: "application/pdf",
						provenance: { endpoints: [pdfRes.finalUrl], note: `Yanıt \`${pdfRes.contentType || "application/octet-stream"}\` MIME türüyle geldi; %PDF- sihirli baytları doğrulanarak geçici PDF dosyasına kaydedildi.` },
					};
					mutated = tier1Repaired = true;
				} else if (pdfRes.ssrfReason) {
					entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${pdfRes.ssrfReason}).` };
					mutated = true;
					return;
				}
			}
			if (tier1Repaired) return;

			const runScrapling = getScrapling();
			if (runScrapling) {
				const outcome = await runScraplingValidated(htmlAltUrl ?? url, runScrapling, options.lookup, signal);
				if (!outcome.ok && outcome.ssrfReason) {
					entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${outcome.ssrfReason}).` };
					mutated = true;
					return;
				}
				if (outcome.ok) {
					const { res, finalUrl } = outcome;
					const detectedWaf = detectWafOrCaptcha({ status: res.status, cfMitigated: res.cfMitigated, contentType: res.contentType, body: res.body });
					if (detectedWaf) {
						safeUnlink(res.tempPdfPath);
						wafReason = detectedWaf;
					} else if (res.status && res.status >= 200 && res.status < 300) {
						if (res.tempPdfPath) {
							entries[index] = {
								...entry, url: finalUrl, title: stringField(entry, "title") ?? finalUrl,
								content: `PDF indirildi (Scrapling TLS HTTP): ${res.tempPdfPath}`, error: null,
								status: res.status, mimeType: res.contentType || "application/pdf",
								provenance: { endpoints: [finalUrl], note: "PDF yanıtı yerel Scrapling HTTP/TLS (Fetcher.get) ile indirildi." },
							};
							mutated = tier1Repaired = true;
						} else if (res.body) {
							const extracted = htmlToReadableMarkdown(res.body, stringField(entry, "title") ?? finalUrl);
							if (extracted.markdown.length >= MIN_HEALTHY_HTML_CHARS && !isBoilerplateShell(extracted.markdown) && !detectWafOrCaptcha({ status: res.status, body: extracted.markdown })) {
								const paywalledLanding = isPaywalledAbstractLandingPage(extracted.markdown, res.body);
								entries[index] = {
									...entry, url: finalUrl, title: extracted.title, content: extracted.markdown, error: null,
									status: res.status, mimeType: res.contentType || "text/html",
									...(paywalledLanding ? { contentScope: "abstract" } : {}),
									provenance: {
										endpoints: [finalUrl],
										note: paywalledLanding
											? "Sayfa yerel Scrapling yedeğiyle alındı ancak ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)."
											: "Sayfa içeriği yerel Scrapling HTTP/TLS (Fetcher.get) yedeğiyle alındı.",
									},
								};
								mutated = tier1Repaired = true;
							}
						}
					}
				}
			}
			if (tier1Repaired) return;

			let browserFailure: string | undefined;
			let runBrowser: BrowserFetcher | undefined;
			if (shouldTryBrowserFallback({ url, wafReason, previousError, enabled: true })) {
				try {
					runBrowser = await getBrowser();
				} catch (error) {
					browserFailure = error instanceof Error ? error.message : String(error);
				}
			}
			if (runBrowser) {
				const browserPreflight = await validateFallbackUrl(url, options.lookup);
				if (!browserPreflight.ok) {
					entries[index] = { ...entry, url, content: "", error: `Tarayıcı yedeği SSRF engeli (${browserPreflight.reason}).` };
					mutated = true;
					return;
				}
				let outcome: BrowserFetchOutcome;
				try {
					const task = browserChain.then(() => runBrowser(url, { signal, validateUrl: (u) => validateFallbackUrl(u, options.lookup) }));
					browserChain = task.catch(() => {});
					outcome = await task;
				} catch (error) {
					outcome = { ok: false, reason: error instanceof Error ? error.message : String(error), challengeDetected: false };
				}
				if (outcome.ok && outcome.kind === "pdf") {
					const finalCheck = await validateFallbackUrl(outcome.finalUrl, options.lookup);
					if (!finalCheck.ok) {
						entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${finalCheck.reason}).` };
						mutated = true;
						return;
					}
					let tempPdfPath: string | undefined;
					let writeError: string | undefined;
					try {
						tempPdfPath = writeTempKatipPdf(outcome.bytes);
					} catch (error) {
						safeUnlink(tempPdfPath);
						tempPdfPath = undefined;
						writeError = error instanceof Error ? error.message : String(error);
					}
					if (tempPdfPath) {
						entries[index] = {
							...entry, url: outcome.finalUrl, title: stringField(entry, "title") ?? outcome.finalUrl,
							content: `PDF indirildi (%PDF- doğrulandı, ${outcome.bytes.byteLength} bayt; tarayıcı): ${tempPdfPath}\nMetni ayrıştırmak için document_parse aracını kullanın.`,
							error: null, status: outcome.status, mimeType: "application/pdf",
							provenance: {
								endpoints: [outcome.finalUrl],
								note: outcome.challengePassed
									? "Cloudflare/JS duvarı gerçek Chrome ile geçildi; PDF %PDF- sihirli baytlarıyla doğrulandı."
									: "PDF gerçek Chrome tarayıcı oturumuyla indirildi ve %PDF- sihirli baytlarıyla doğrulandı.",
							},
						};
						mutated = tier1Repaired = true;
					} else {
						browserFailure = `PDF diske yazılamadı: ${writeError ?? "bilinmeyen hata"}`;
					}
				} else if (outcome.ok && outcome.kind === "html") {
					const finalCheck = await validateFallbackUrl(outcome.finalUrl, options.lookup);
					if (!finalCheck.ok) {
						entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${finalCheck.reason}).` };
						mutated = true;
						return;
					}
					const rawWaf = detectWafOrCaptcha({ status: outcome.status, contentType: outcome.contentType, body: outcome.html });
					const non2xx = typeof outcome.status === "number" && (outcome.status < 200 || outcome.status >= 300);
					if (rawWaf) {
						wafReason = rawWaf;
						browserFailure = `tarayıcı yanıtında WAF/CAPTCHA sürdü (${rawWaf})`;
					} else if (non2xx) {
						browserFailure = `tarayıcı HTTP ${outcome.status} döndürdü`;
					} else {
						const extracted = htmlToReadableMarkdown(outcome.html, stringField(entry, "title") ?? outcome.finalUrl);
						const mdWaf = detectWafOrCaptcha({ status: outcome.status, body: extracted.markdown });
						if (mdWaf) {
							wafReason = mdWaf;
							browserFailure = `tarayıcı yanıtında WAF/CAPTCHA sürdü (${mdWaf})`;
						} else if (extracted.markdown.length >= MIN_HEALTHY_HTML_CHARS && !isBoilerplateShell(extracted.markdown)) {
							const paywalledLanding = isPaywalledAbstractLandingPage(extracted.markdown, outcome.html);
							entries[index] = {
								...entry, url: outcome.finalUrl, title: extracted.title, content: extracted.markdown, error: null,
								status: outcome.status, mimeType: outcome.contentType || "text/html",
								contentScope: paywalledLanding ? "abstract" : "fulltext",
								provenance: {
									endpoints: [outcome.finalUrl],
									note: outcome.challengePassed
										? (paywalledLanding
											? "Cloudflare/JS duvarı gerçek Chrome ile geçildi; sayfa ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)."
											: "Cloudflare/JS duvarı gerçek Chrome ile geçildi; sayfa içeriği tarayıcı oturumundan alındı.")
										: (paywalledLanding
											? "Sayfa gerçek Chrome tarayıcı oturumuyla alındı; ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)."
											: "Sayfa içeriği gerçek Chrome tarayıcı oturumuyla alındı."),
								},
							};
							mutated = tier1Repaired = true;
						} else {
							browserFailure = "tarayıcıdan gelen HTML okunabilir içerik üretmedi";
						}
					}
				} else if (!outcome.ok) {
					browserFailure = outcome.reason;
					if (outcome.challengeDetected && !wafReason) wafReason = "Cloudflare Turnstile/challenge";
				}
			}
			if (tier1Repaired) return;

			const instTitle = isBoilerplateShell(rawContent) || previousError ? extractInstitutionalTitleQuery(url) : undefined;
			const academicId = extractAcademicIdentifier(url) ?? (instTitle ? { kind: "title" as const, title: instTitle } : undefined);
			if (academicId) {
				const metadata = await fetchAcademicApiMetadata(academicId, { fetchApi, readEnv: options.readEnv, signal });
				if (metadata) {
					const cleanPrev = previousError ? stripPiWebFallbackOptions(previousError).cleaned : undefined;
					entries[index] = {
						...entry, url, title: metadata.title, content: formatAcademicRecord(metadata, wafReason ?? cleanPrev),
						error: null, contentScope: "abstract",
						provenance: { endpoints: metadata.endpoints, note: "Yayıncı sayfası doğrudan açılamadı; özet ve üstveri resmî akademik API'lerden alındı (tam metin değil)." },
					};
					mutated = true;
					return;
				}
			}

			if (wafReason) {
				const reason = `Sayfa WAF/CAPTCHA koruması arkasında (${wafReason}); CAPTCHA atlanmadı.`;
				const cleanPrev = previousError ? stripPiWebFallbackOptions(previousError).cleaned : undefined;
				const browserNote = browserFailure ? ` Tarayıcı yedeği: ${browserFailure}` : "";
				entries[index] = { ...entry, url, content: "", error: `${cleanPrev ? `${reason} Önceki hata: ${cleanPrev}` : reason}${browserNote}` };
				mutated = true;
				return;
			}

			if (previousError && browserFailure) {
				const cleanPrev = stripPiWebFallbackOptions(previousError).cleaned;
				let pdfTarget = /PDF extraction failed|Invalid PDF structure/i.test(previousError);
				if (!pdfTarget) {
					try { pdfTarget = new URL(url).pathname.toLowerCase().endsWith(".pdf"); } catch { /* yok say */ }
				}
				entries[index] = {
					...entry, url, content: "",
					error: `${pdfTarget ? "PDF içeriği alınamadı" : "Sayfa içeriği alınamadı"}; gerçek Chrome tarayıcı yedeği de başarısız oldu (${browserFailure}). Önceki hata: ${cleanPrev}`,
				};
				mutated = true;
				return;
			}

			if (previousError) {
				const stripped = stripPiWebFallbackOptions(previousError);
				if (stripped.stripped) {
					entries[index] = { ...entry, url, content: "", error: stripped.cleaned };
					mutated = true;
				}
			} else if (isBoilerplateShell(rawContent)) {
				entries[index] = {
					...entry, url, content: "",
					error: "Sayfa yalnızca çerez/telif/footer iskeleti döndürdü (gerçek makale metni yok); akademik API'de eşleşme bulunamadı.",
				};
				mutated = true;
			}
		});

		if (!mutated) return maybeAnnotateSummary();

		const built = rebuildBoundedFetchText(entries);
		const { details, successful } = buildRepairedFetchDetails(event.details, entries, built, { includeUrlErrors: true });
		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: built.text }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: entries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
