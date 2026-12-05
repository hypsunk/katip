// `fetch_content` web yedek kancası — `readable` kipinde bozuk PDF, eksik
// çıkarım, JS-rendered sayfa veya bağlantı hatası alan sayfaları onarır.
// Güvenlik/uyumluluk: WAF, CAPTCHA, Turnstile, reCAPTCHA, hCaptcha, Client
// Challenge ve HTTP 403 korumalı sayfalarda Scrapling ve Chrome derhâl atlanır;
// akademik URL'ler doğrudan resmî API'lere (OpenAlex, Crossref, Unpaywall,
// Europe PMC) yönlendirilir, akademik olmayanlar dürüst Türkçe mesajla sonlanır.

import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { findWindowsPython } from "../../../dist/pi/runtime.js";
import { KATIP_RECOMMENDED_FETCH_USER_AGENT } from "../../../dist/pi/web-access.js";
import { mapWithConcurrency } from "./database-utils.js";
import {
	ACADEMIC_HOSTS,
	API_TIMEOUT_MS,
	asRecord,
	decodeHtmlEntities,
	extractAcademicIdentifier,
	fetchAcademicApiMetadata,
	formatAcademicRecord,
	numberField,
	stringField,
	stripHtmlTagsOnly,
	stripHtmlToText,
	type AcademicIdentifier,
	type AcademicMetadataRecord,
} from "./fetch-content-academic-api.js";
import {
	GATED_ERROR_PATTERN,
	isWafOrAccessGate,
	NON_RECOVERABLE_ERRORS,
	RECOVERABLE_ERRORS,
	shouldTryBrowserFallback,
} from "./fetch-content-browser-gate.js";
import {
	ARXIV_TABLE_ENRICHMENT_HEADING,
	collectInputUrls,
	deriveAcademicHtmlFallbackUrl,
	extractInstitutionalTitleQuery,
	extractLatexmlTablesMarkdown,
	extractRawErrorFromContent,
	fetchNormalizedHtmlPage,
	fetchPdfByMagicBytes,
	isBoilerplateShell,
	isPaywalledAbstractLandingPage,
	isRecoverableOctetStream,
	needsArxivTableEnrichment,
	PDF_STUB_PATTERNS,
	stripPiWebFallbackOptions,
	validateFallbackUrl,
	type DnsLookupFn,
} from "./fetch-content-helpers.js";
import {
	annotateSummaryPdfStubs,
	applyGenericPdfGuards,
	buildRepairedFetchDetails,
	pmcIdFromUrl,
	rebuildBoundedFetchText,
} from "./fetch-content-pubmed.js";
import type { BrowserFetcher, BrowserFetchOutcome } from "./fetch-web-browser.js";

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

export {
	extractAcademicIdentifier,
	fetchAcademicApiMetadata,
	validateFallbackUrl,
	type AcademicIdentifier,
	type AcademicMetadataRecord,
	type DnsLookupFn,
};

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const MIN_HEALTHY_HTML_CHARS = 200;
const SHORT_SHELL_THRESHOLD = 300;
const SCRAPLING_TIMEOUT_MS = 25_000;
const MAX_FALLBACK_URLS = 8;
const EXPLICIT_CHALLENGE_ERROR_RE = /Blocked by Cloudflare|Client Challenge|reCAPTCHA|Turnstile|hCaptcha|CAPTCHA/i;
const GATED_FAIL_FAST_SUFFIX = "doğrulama atlanmadı, gerekirse tarayıcınızda doğrudan açın.";

const SCRAPLING_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SCRAPLING_REDIRECT_HOPS = 5;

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
export type WebFetchFallbackOptions = {
	lookup?: DnsLookupFn;
	probeScrapling?: () => ScraplingProbeResult;
	runScrapling?: ScraplingRunner;
	runBrowser?: BrowserFetcher;
	fetchApi?: typeof fetch;
	readEnv?: (key: string) => string | undefined;
	pdfDir?: string;
};

let cachedScraplingProbe: ScraplingProbeResult | undefined;
export function resetScraplingProbeCacheForTests(): void {
	cachedScraplingProbe = undefined;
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
	const body = (mainMatch ? mainMatch[1]! : html)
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

function formatGatedError(wafReason: string | undefined, previousError: string | undefined, browserFailure: string | undefined): string {
	const detail = wafReason ? ` (${wafReason})` : "";
	const base = `Sayfa WAF/CAPTCHA/403 koruması arkasında${detail}; ${GATED_FAIL_FAST_SUFFIX}`;
	const cleanPrev = previousError ? stripPiWebFallbackOptions(previousError).cleaned : undefined;
	const browserNote = browserFailure ? ` Tarayıcı yedeği: ${browserFailure}` : "";
	return `${cleanPrev ? `${base} Önceki hata: ${cleanPrev}` : base}${browserNote}`;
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
		const inputUrls = collectInputUrls(input);
		if (entries.length === 0) {
			for (const inputUrl of inputUrls) {
				const synthesizedErr = extractRawErrorFromContent(event.content, inputUrl);
				if (synthesizedErr || event.isError) {
					entries.push({ url: inputUrl, title: "", content: "", error: synthesizedErr ?? "fetch failed" });
				}
			}
		}
		const maybeAnnotateSummary = (): ToolResultEventResult | undefined => {
			const annotated = annotateSummaryPdfStubs(event.content, entries, asRecord(event.details), options.readEnv, { pdfDir: options.pdfDir, inputUrls });
			const guarded = rawEntries.length > 0 ? applyGenericPdfGuards(entries, { pdfDir: options.pdfDir }) : { entries, changed: false };
			if (!annotated && !guarded.changed) return undefined;
			const nextStructured = guarded.changed && structured
				? ({ ...structured, urls: guarded.entries } as ToolResultEventResult["structuredContent"])
				: (event.structuredContent as ToolResultEventResult["structuredContent"] | undefined);
			return {
				...(annotated ? { content: annotated } : {}),
				...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}),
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
			const gated = (): boolean => isWafOrAccessGate({ wafReason, previousError });
			const explicitChallengeErr = Boolean(previousError && EXPLICIT_CHALLENGE_ERROR_RE.test(previousError));
			let tier1Repaired = false;

			const htmlAltUrl = !wafReason && !explicitChallengeErr ? deriveAcademicHtmlFallbackUrl(url) : undefined;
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

			if (previousError && !gated() && isRecoverableOctetStream(url, previousError, ACADEMIC_HOSTS)) {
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

			// WAF/CAPTCHA/403 korumalı sayfalarda Scrapling ve Chrome derhâl atlanır.
			const runScrapling = gated() ? undefined : getScrapling();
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
								note: "PDF isteğe bağlı yerel Chrome tarayıcı oturumuyla indirildi ve %PDF- sihirli baytlarıyla doğrulandı.",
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
						browserFailure = `tarayıcı yanıtında WAF/CAPTCHA saptandı (${rawWaf})`;
					} else if (non2xx) {
						browserFailure = `tarayıcı HTTP ${outcome.status} döndürdü`;
					} else {
						const extracted = htmlToReadableMarkdown(outcome.html, stringField(entry, "title") ?? outcome.finalUrl);
						const mdWaf = detectWafOrCaptcha({ status: outcome.status, body: extracted.markdown });
						if (mdWaf) {
							wafReason = mdWaf;
							browserFailure = `tarayıcı yanıtında WAF/CAPTCHA saptandı (${mdWaf})`;
						} else if (extracted.markdown.length >= MIN_HEALTHY_HTML_CHARS && !isBoilerplateShell(extracted.markdown)) {
							const paywalledLanding = isPaywalledAbstractLandingPage(extracted.markdown, outcome.html);
							entries[index] = {
								...entry, url: outcome.finalUrl, title: extracted.title, content: extracted.markdown, error: null,
								status: outcome.status, mimeType: outcome.contentType || "text/html",
								contentScope: paywalledLanding ? "abstract" : "fulltext",
								provenance: {
									endpoints: [outcome.finalUrl],
									note: paywalledLanding
										? "Sayfa isteğe bağlı yerel Chrome tarayıcı oturumuyla alındı; ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)."
										: "Sayfa içeriği isteğe bağlı yerel Chrome tarayıcı oturumuyla alındı.",
								},
							};
							mutated = tier1Repaired = true;
						} else {
							browserFailure = "tarayıcıdan gelen HTML okunabilir içerik üretmedi";
						}
					}
				} else if (!outcome.ok) {
					browserFailure = outcome.reason;
					if (outcome.challengeDetected && !wafReason) wafReason = "WAF/CAPTCHA challenge";
				}
			}
			if (tier1Repaired) return;

			const instTitle = isBoilerplateShell(rawContent) || previousError || wafReason ? extractInstitutionalTitleQuery(url) : undefined;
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

			if (wafReason || (previousError && GATED_ERROR_PATTERN.test(previousError))) {
				entries[index] = { ...entry, url, content: "", error: formatGatedError(wafReason, previousError, browserFailure) };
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
					error: `${pdfTarget ? "PDF içeriği alınamadı" : "Sayfa içeriği alınamadı"}; isteğe bağlı Chrome tarayıcı yedeği de başarısız oldu (${browserFailure}). Önceki hata: ${cleanPrev}`,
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

		const guarded = applyGenericPdfGuards(entries, { pdfDir: options.pdfDir });
		const finalEntries = guarded.changed ? guarded.entries : entries;
		const built = rebuildBoundedFetchText(finalEntries, { pdfDir: options.pdfDir });
		const { details, successful } = buildRepairedFetchDetails(event.details, finalEntries, built, { includeUrlErrors: true });
		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: built.text }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: finalEntries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
