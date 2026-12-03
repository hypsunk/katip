// `fetch_content` web yedek kancası — `readable` kipinde HTTP 403/406/202,
// "Client Challenge", eksik çıkarım veya bağlantı hatası alan sayfaları iki
// katmanda onarır: (1) isteğe bağlı yerel Scrapling HTTP/TLS (`Fetcher.get`),
// (2) resmî akademik API'ler (OpenAlex, Crossref, Unpaywall, Europe PMC).
// Güvenlik: WAF/CAPTCHA asla atlatılmaz; saptanınca HTTP durdurulur.

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

import { findWindowsPython } from "../../../dist/pi/runtime.js";
import { KATIP_RECOMMENDED_FETCH_USER_AGENT } from "../../../dist/pi/web-access.js";
import { readDatabaseEnv } from "./database-env.js";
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
	stripPiWebFallbackOptions,
	titleOverlapRatio,
	validateFallbackUrl,
	type DnsLookupFn,
} from "./fetch-content-helpers.js";
import { pmcIdFromUrl } from "./fetch-content-pubmed.js";

export { validateFallbackUrl, type DnsLookupFn };

const PUBMED_HOST = "pubmed.ncbi.nlm.nih.gov";
const MIN_HEALTHY_HTML_CHARS = 200;
const SHORT_SHELL_THRESHOLD = 300;
const SCRAPLING_TIMEOUT_MS = 25_000;
const API_TIMEOUT_MS = 15_000;
const MAX_FALLBACK_URLS = 8;
const ABSTRACT_HEADING = "Akademik API kaydı — özet ve üstveri; tam metin değil";

const NON_RECOVERABLE_ERRORS = [
	/^Blocked internal /i,
	/^Blocked hostname by fetch_content domain policy/i,
	/^Hostname not allowed by fetch_content domain policy/i,
	/^Refused cross-origin redirect/i,
	/^Authenticated fetch refused/i,
	/^Only HTTP and HTTPS URLs/i,
	/^URL must include a hostname/i,
	/^Unsupported content type/i,
	/^Response too large/i,
	/^PDF extraction is disabled/i,
	/^Image fetching is disabled/i,
	/^Failed to parse /i,
	/^HTTP (404|410)\b/i,
	/\b127\.0\.0\.1\b/,
	/\blocalhost\b/i,
	/\b::1\b/,
];

const RECOVERABLE_ERRORS = [
	/\bHTTP\s+(403|406|202)\b/i,
	/Client Challenge/i,
	/Extracted content appears incomplete/i,
	/Blocked by Cloudflare/i,
	/PDF extraction failed/i,
	/Invalid PDF structure/i,
	/JavaScript-rendered/i,
	/content loads dynamically/i,
	/fetch failed/i,
	/UND_ERR_CONNECT_TIMEOUT/i,
	/ETIMEDOUT/i,
	/ECONNRESET/i,
];

const PDF_STUB_PATTERNS = [/pi-web-pdf/i, /PDF extracted to\b/i, /PDF saved to\b/i];

const ACADEMIC_HOSTS = new Set([
	"papers.ssrn.com", "ssrn.com", "ieeexplore.ieee.org", "dl.acm.org",
	"www.sciencedirect.com", "sciencedirect.com", "onlinelibrary.wiley.com",
	"link.springer.com", "www.mdpi.com", "mdpi.com", "www.semanticscholar.org",
	"semanticscholar.org", "academic.oup.com", "www.tandfonline.com",
	"journals.sagepub.com", "www.nature.com", "www.cambridge.org", "doi.org", "dx.doi.org",
	"chemrxiv.org", "eartharxiv.org", "osf.io", "zenodo.org", "www.zenodo.org",
	"figshare.com", "ndownloader.figshare.com", "hal.science", "api.lens.org", "www.lens.org",
	"metrics-api.dimensions.ai", "app.dimensions.ai", "pub.orcid.org", "orcid.org",
	"clinicaltrials.gov", "www.clinicaltrials.gov",
]);

const SCRAPLING_FETCH_SCRIPT = [
	"import json, os, sys, tempfile",
	"from scrapling.fetchers import Fetcher",
	"url, pdf_dir = sys.argv[1], sys.argv[2]",
	"try:",
	"    resp = Fetcher.get(url, timeout=15, retries=1)",
	"    headers = {str(k).lower(): str(v) for k, v in (getattr(resp, 'headers', None) or {}).items()}",
	"    ct, cf = headers.get('content-type', ''), headers.get('cf-mitigated', '')",
	"    status = int(getattr(resp, 'status', 0) or 0)",
	"    final_url = str(getattr(resp, 'url', url) or url)",
	"    raw = getattr(resp, 'body', b'')",
	"    raw_bytes = raw.encode('utf-8', errors='replace') if isinstance(raw, str) else bytes(raw or b'')",
	"    temp_pdf, body_text = None, ''",
	"    if 'application/pdf' in ct.lower() or raw_bytes[:5] == b'%PDF-':",
	"        if status == 200 and len(raw_bytes) <= 25 * 1024 * 1024:",
	"            os.makedirs(pdf_dir, exist_ok=True)",
	"            fd, temp_pdf = tempfile.mkstemp(prefix='katip-scrapling-', suffix='.pdf', dir=pdf_dir)",
	"            with os.fdopen(fd, 'wb') as h: h.write(raw_bytes)",
	"    else:",
	"        body_text = raw_bytes[:2_000_000].decode('utf-8', errors='replace')",
	"    print(json.dumps({'ok': True, 'status': status, 'finalUrl': final_url, 'contentType': ct, 'cfMitigated': cf, 'body': body_text, 'tempPdfPath': temp_pdf}, ensure_ascii=True))",
	"except Exception as exc:",
	"    print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=True))",
].join("\n");

type FetchEntry = Record<string, unknown>;
export type ScraplingProbeResult = { available: boolean; pythonCommand: string | null };
export type ScraplingFetchResponse = {
	ok: boolean;
	status?: number;
	finalUrl?: string;
	contentType?: string;
	cfMitigated?: string;
	body?: string;
	tempPdfPath?: string | null;
	error?: string;
};
export type ScraplingRunner = (url: string, signal?: AbortSignal) => Promise<ScraplingFetchResponse | null>;
export type AcademicIdentifier =
	| { kind: "doi"; doi: string }
	| { kind: "ssrn"; id: string; inferredDoi: string }
	| { kind: "ieee"; id: string }
	| { kind: "pii"; id: string }
	| { kind: "clinicaltrials"; id: string }
	| { kind: "url"; url: string }
	| { kind: "title"; title: string };
export type AcademicMetadataRecord = {
	title: string;
	authors: string[];
	venue?: string;
	year?: number;
	doi?: string;
	abstract?: string;
	oaPdfUrl?: string;
	endpoints: string[];
};
export type WebFetchFallbackOptions = {
	lookup?: DnsLookupFn;
	probeScrapling?: () => ScraplingProbeResult;
	runScrapling?: ScraplingRunner;
	fetchApi?: typeof fetch;
	readEnv?: (key: string) => string | undefined;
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

function decodeHtmlEntities(text: string): string {
	const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "-", mdash: "—", copy: "©" };
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
		const lower = entity.toLowerCase();
		if (lower in named) return named[lower]!;
		if (lower.startsWith("#x")) {
			const code = Number.parseInt(lower.slice(2), 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : full;
		}
		if (lower.startsWith("#")) {
			const code = Number.parseInt(lower.slice(1), 10);
			return Number.isFinite(code) ? String.fromCodePoint(code) : full;
		}
		return full;
	});
}

function stripHtmlToText(html: string): string {
	return decodeHtmlEntities(
		html
			.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+/g, " ")
			.trim(),
	);
}

/** WAF/CAPTCHA imzalarını saptar; eşleşme varsa HTTP denemesi derhâl durdurulur. */
export function detectWafOrCaptcha(response: { status?: number; cfMitigated?: string | null; contentType?: string | null; body?: string }): string | undefined {
	if ((response.cfMitigated ?? "").toLowerCase().includes("challenge")) return "Cloudflare challenge (cf-mitigated: challenge)";
	const body = response.body ?? "";
	const lower = body.toLowerCase();
	if (
		lower.includes("cf-browser-verification") || lower.includes("cdn-cgi/challenge-platform") ||
		lower.includes("challenges.cloudflare.com/turnstile") || lower.includes("<title>just a moment") ||
		(body.length < 25_000 && lower.includes("just a moment..."))
	) return "Cloudflare Turnstile/challenge";
	if (lower.includes("?bm-verify") || lower.includes("_bm/verify") || lower.includes("akamai-bm")) return "Akamai Bot Manager (?bm-verify)";
	if (lower.includes("g-recaptcha") || lower.includes("recaptcha/api.js") || lower.includes("google.com/recaptcha") || (body.length < 30_000 && lower.includes("recaptcha"))) {
		return "reCAPTCHA challenge";
	}
	if (lower.includes("hcaptcha.com/1/api.js") || lower.includes("h-captcha")) return "hCaptcha challenge";
	if (lower.includes("<title>client challenge") || (body.length < 15_000 && lower.includes("client challenge"))) return "Client Challenge";
	if (lower.includes("making sure you're not a bot") || lower.includes("making sure you&#39;re not a bot") || lower.includes("anubis_challenge")) {
		return "Anubis/PoW bot challenge";
	}
	if (lower.includes("ddos-guard") || lower.includes("px-captcha") || lower.includes("captcha-delivery.com")) return "WAF/CAPTCHA challenge";
	if (response.status === 202 && (stripHtmlToText(body).length < MIN_HEALTHY_HTML_CHARS || lower.includes("awswaf") || lower.includes("challenge.js"))) {
		return "WAF challenge (HTTP 202)";
	}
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
			const clean = stripHtmlToText(inner);
			return clean ? `\n\n${"#".repeat(Number(lvl))} ${clean}\n\n` : "";
		})
		.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
			const label = stripHtmlToText(inner);
			return !label ? "" : /^https?:\/\//i.test(href) ? `[${label}](${href})` : label;
		})
		.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => (stripHtmlToText(inner) ? `\n- ${stripHtmlToText(inner)}` : ""))
		.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => (stripHtmlToText(inner) ? `\n\n> ${stripHtmlToText(inner)}\n\n` : ""))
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
		const res = spawnSync(candidate, ["-c", probeCode], { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" }, timeout: 5_000 });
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
	return new Promise((resolvePromise) => {
		const child = spawn(pythonCommand, ["-c", SCRAPLING_FETCH_SCRIPT, url, join(tmpdir(), "pi-web-pdf")], {
			env: { ...process.env, PYTHONUTF8: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let settled = false;
		const finish = (value: ScraplingFetchResponse | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolvePromise(value);
		};
		const killChild = (): void => { try { child.kill(); } catch { /* yok say */ } };
		const onAbort = (): void => { killChild(); finish({ ok: false, error: "İstek iptal edildi" }); };
		const timer = setTimeout(() => { killChild(); finish({ ok: false, error: "Scrapling zaman aşımına uğradı" }); }, SCRAPLING_TIMEOUT_MS);
		(timer as { unref?: () => void }).unref?.();
		if (signal?.aborted) { onAbort(); return; }
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => { if (stdout.length < 3_000_000) stdout += chunk; });
		child.on("error", (error) => finish({ ok: false, error: error.message }));
		child.on("close", () => {
			try { finish(JSON.parse(stdout.trim()) as ScraplingFetchResponse); }
			catch { finish({ ok: false, error: "Scrapling JSON çıktısı ayrıştırılamadı" }); }
		});
	});
}

function cleanDoi(raw: string): string {
	return decodeURIComponent(raw).replace(/\/(full|abstract|pdf|epdf|references|metrics|html)\/?$/i, "").replace(/[.,;)\]]+$/, "").trim();
}

/** Akademik URL'den DOI, SSRN, IEEE, ScienceDirect PII veya akademik URL kimliği çıkarır. */
export function extractAcademicIdentifier(rawUrl: string): AcademicIdentifier | undefined {
	let parsed: URL;
	try { parsed = new URL(rawUrl); } catch { return undefined; }
	const host = parsed.hostname.toLowerCase();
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
	const doiMatch = /(?:^|\/)(?:doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|article\/|chapter\/|book\/)?(10\.\d{4,9}\/[^\s?#]+)/i.exec(path);
	if (doiMatch?.[1]) {
		const doi = cleanDoi(doiMatch[1]);
		if (/^10\.\d{4,9}\/\S+$/.test(doi)) return { kind: "doi", doi };
	}
	return ACADEMIC_HOSTS.has(host) ? { kind: "url", url: `${parsed.origin}${parsed.pathname}${parsed.search}` } : undefined;
}

function reconstructInvertedAbstract(index: unknown): string | undefined {
	const rec = asRecord(index);
	if (!rec) return undefined;
	const positions: Array<[number, string]> = [];
	for (const [word, offsets] of Object.entries(rec)) {
		if (!Array.isArray(offsets)) continue;
		for (const pos of offsets) if (typeof pos === "number" && Number.isInteger(pos) && pos >= 0) positions.push([pos, word]);
	}
	if (positions.length === 0) return undefined;
	positions.sort((a, b) => a[0] - b[0]);
	return positions.map(([, word]) => word).join(" ").trim() || undefined;
}

async function fetchJsonWithTimeout(url: string, fetchApi: typeof fetch, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const resp = await fetchApi(url, { headers: { accept: "application/json", ...headers }, signal: controller.signal });
		return resp.ok ? asRecord(await resp.json()) : undefined;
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

function parseOpenAlexWork(work: Record<string, unknown>, endpoint: string): AcademicMetadataRecord | undefined {
	const title = stringField(work, "display_name") ?? stringField(work, "title");
	if (!title) return undefined;
	const authors = (Array.isArray(work.authorships) ? work.authorships : [])
		.map((item) => stringField(asRecord(asRecord(item)?.author), "display_name"))
		.filter((name): name is string => Boolean(name))
		.slice(0, 12);
	const primary = asRecord(work.primary_location);
	const bestOa = asRecord(work.best_oa_location);
	const rawDoi = stringField(work, "doi");
	return {
		title,
		authors,
		venue: stringField(asRecord(primary?.source), "display_name"),
		year: numberField(work, "publication_year"),
		doi: rawDoi ? rawDoi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "") : undefined,
		abstract: reconstructInvertedAbstract(work.abstract_inverted_index),
		oaPdfUrl: stringField(bestOa, "pdf_url") ?? stringField(primary, "pdf_url") ?? stringField(asRecord(work.open_access), "oa_url"),
		endpoints: [scrubEndpoint(endpoint)],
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
			const mailto = readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL");
			const ua = mailto ? `KATIP/0.7 (mailto:${mailto})` : "KATIP/0.7 (https://github.com/hypsunk/katip)";
			const crAltUrl = `https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(identifier.id)}&rows=1`;
			const crPayload = await fetchJsonWithTimeout(crAltUrl, fetchApi, { "user-agent": ua }, options.signal);
			const crItem = asRecord((Array.isArray(asRecord(crPayload?.message)?.items) ? (asRecord(crPayload?.message)!.items as unknown[])[0] : undefined));
			const crDoi = stringField(crItem, "DOI");
			if (crItem && crDoi) {
				addEndpoint(crAltUrl);
				const titles = Array.isArray(crItem.title) ? crItem.title : [];
				const crTitle = typeof titles[0] === "string" && titles[0].trim() ? titles[0].trim() : undefined;
				const crAuthors = (Array.isArray(crItem.author) ? crItem.author : [])
					.map((a) => [stringField(asRecord(a), "given"), stringField(asRecord(a), "family")].filter(Boolean).join(" ").trim())
					.filter(Boolean).slice(0, 12);
				const rawAbs = stringField(crItem, "abstract");
				const container = Array.isArray(crItem["container-title"]) ? crItem["container-title"] : [];
				const crVenue = typeof container[0] === "string" && container[0].trim() ? container[0].trim() : undefined;
				const dateParts = Array.isArray(asRecord(crItem.issued)?.["date-parts"]) ? (asRecord(crItem.issued)!["date-parts"] as unknown[])[0] : undefined;
				const crYear = Array.isArray(dateParts) && typeof dateParts[0] === "number" ? dateParts[0] : undefined;
				if (crTitle) {
					merged = { title: crTitle, authors: crAuthors, venue: crVenue, year: crYear, doi: crDoi, abstract: rawAbs ? stripHtmlToText(rawAbs) : undefined, endpoints };
				}
			}
		}
		if (!merged) await tryOpenAlex(`https://api.openalex.org/works?search=${encodeURIComponent(identifier.id)}&per-page=1`);
	} else if (!merged && identifier.kind === "url") {
		await tryOpenAlex(`https://api.openalex.org/works?filter=locations.landing_page_url:${encodeURIComponent(identifier.url)}&per-page=1`);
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
	if (activeDoi && (!merged || !merged.abstract)) {
		const mailto = readEnv("CROSSREF_MAILTO") ?? readEnv("UNPAYWALL_EMAIL");
		const ua = mailto ? `KATIP/0.6 (mailto:${mailto})` : "KATIP/0.6 (https://github.com/hypsunk/katip)";
		const crUrl = `https://api.crossref.org/works/${encodeURIComponent(activeDoi)}`;
		const msg = asRecord((await fetchJsonWithTimeout(crUrl, fetchApi, { "user-agent": ua }, options.signal))?.message);
		if (msg) {
			addEndpoint(crUrl);
			const titles = Array.isArray(msg.title) ? msg.title : [];
			const crTitle = typeof titles[0] === "string" && titles[0].trim() ? titles[0].trim() : undefined;
			const crAuthors = (Array.isArray(msg.author) ? msg.author : [])
				.map((a) => [stringField(asRecord(a), "given"), stringField(asRecord(a), "family")].filter(Boolean).join(" ").trim())
				.filter(Boolean).slice(0, 12);
			const rawAbs = stringField(msg, "abstract");
			const crAbstract = rawAbs ? stripHtmlToText(rawAbs) : undefined;
			const container = Array.isArray(msg["container-title"]) ? msg["container-title"] : [];
			const crVenue = typeof container[0] === "string" && container[0].trim() ? container[0].trim() : undefined;
			const dateParts = Array.isArray(asRecord(msg.issued)?.["date-parts"]) ? (asRecord(msg.issued)!["date-parts"] as unknown[])[0] : undefined;
			const crYear = Array.isArray(dateParts) && typeof dateParts[0] === "number" ? dateParts[0] : undefined;
			if (merged) {
				merged = { ...merged, abstract: merged.abstract ?? crAbstract, venue: merged.venue ?? crVenue, year: merged.year ?? crYear, authors: merged.authors.length ? merged.authors : crAuthors, endpoints };
			} else if (crTitle) {
				merged = { title: crTitle, authors: crAuthors, venue: crVenue, year: crYear, doi: activeDoi, abstract: crAbstract, endpoints };
			}
		}
	}

	const unpaywallEmail = readEnv("UNPAYWALL_EMAIL");
	if (activeDoi && unpaywallEmail && (!merged || !merged.oaPdfUrl)) {
		const upUrl = `https://api.unpaywall.org/v2/${encodeURIComponent(activeDoi)}?email=${encodeURIComponent(unpaywallEmail)}`;
		const up = await fetchJsonWithTimeout(upUrl, fetchApi, {}, options.signal);
		if (up) {
			addEndpoint(upUrl);
			const bestOa = asRecord(up.best_oa_location);
			const oaPdf = stringField(bestOa, "url_for_pdf") ?? stringField(bestOa, "url_for_landing_page");
			if (merged) merged = { ...merged, oaPdfUrl: merged.oaPdfUrl ?? oaPdf, endpoints };
			else if (stringField(up, "title")) {
				merged = { title: stringField(up, "title")!, authors: [], venue: stringField(up, "journal_name"), year: numberField(up, "year"), doi: activeDoi, oaPdfUrl: oaPdf, endpoints };
			}
		}
	}

	if (activeDoi && (!merged || !merged.abstract)) {
		const epmcUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:${activeDoi}`)}&format=json&resultType=core&pageSize=1`;
		const list = asRecord((await fetchJsonWithTimeout(epmcUrl, fetchApi, {}, options.signal))?.resultList);
		const first = Array.isArray(list?.result) ? asRecord(list.result[0]) : undefined;
		if (first) {
			addEndpoint(epmcUrl);
			const epmcAbs = stringField(first, "abstractText");
			const ftEntries = Array.isArray(asRecord(first.fullTextUrlList)?.fullTextUrl) ? (asRecord(first.fullTextUrlList)!.fullTextUrl as unknown[]) : [];
			const pdfUrl = stringField(ftEntries.map(asRecord).find((i) => stringField(i, "documentStyle")?.toLowerCase() === "pdf"), "url");
			if (merged) {
				merged = { ...merged, abstract: merged.abstract ?? (epmcAbs ? stripHtmlToText(epmcAbs) : undefined), oaPdfUrl: merged.oaPdfUrl ?? pdfUrl, endpoints };
			} else if (stringField(first, "title")) {
				merged = {
					title: stringField(first, "title")!,
					authors: stringField(first, "authorString")?.split(/,\s*/).filter(Boolean).slice(0, 12) ?? [],
					venue: stringField(first, "journalTitle"),
					year: numberField(first, "pubYear"),
					doi: activeDoi,
					abstract: epmcAbs ? stripHtmlToText(epmcAbs) : undefined,
					oaPdfUrl: pdfUrl,
					endpoints,
				};
			}
		}
	}

	if (activeDoi && (!merged || !merged.abstract)) {
		const s2Key = readEnv("SEMANTIC_SCHOLAR_API_KEY");
		const s2Url = `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(activeDoi)}?fields=title,abstract,year,venue,authors,openAccessPdf`;
		const s2Headers: Record<string, string> = s2Key ? { "x-api-key": s2Key } : {};
		const s2 = await fetchJsonWithTimeout(s2Url, fetchApi, s2Headers, options.signal);
		if (s2 && (stringField(s2, "title") || stringField(s2, "abstract"))) {
			addEndpoint(s2Url);
			const s2Abs = stringField(s2, "abstract");
			const s2Pdf = stringField(asRecord(s2.openAccessPdf), "url");
			const s2Authors = (Array.isArray(s2.authors) ? s2.authors : [])
				.map((a) => stringField(asRecord(a), "name"))
				.filter((n): n is string => Boolean(n))
				.slice(0, 12);
			if (merged) {
				merged = {
					...merged,
					abstract: merged.abstract ?? s2Abs,
					oaPdfUrl: merged.oaPdfUrl ?? s2Pdf,
					venue: merged.venue ?? stringField(s2, "venue"),
					year: merged.year ?? numberField(s2, "year"),
					authors: merged.authors.length ? merged.authors : s2Authors,
					endpoints,
				};
			} else if (stringField(s2, "title")) {
				merged = {
					title: stringField(s2, "title")!,
					authors: s2Authors,
					venue: stringField(s2, "venue"),
					year: numberField(s2, "year"),
					doi: activeDoi,
					abstract: s2Abs,
					oaPdfUrl: s2Pdf,
					endpoints,
				};
			}
		}
	}

	return merged ? { ...merged, endpoints } : undefined;
}

function formatAcademicRecord(record: AcademicMetadataRecord, gateReason?: string): string {
	const gateDetail = gateReason ? ` (${gateReason})` : "";
	const lines = [
		ABSTRACT_HEADING, "",
		`> Not: Yayıncı sayfası doğrudan açılamadı${gateDetail}; CAPTCHA/WAF atlanmadı. Üstveri ve özet resmî akademik API'lerden alındı.`, "",
		`Başlık: ${record.title}`,
		`Yazarlar: ${record.authors.length ? record.authors.join(", ") : "sağlanmadı"}`,
		`Dergi/Yer: ${record.venue ?? "sağlanmadı"}`,
		`Yıl: ${record.year ?? "sağlanmadı"}`,
		`DOI: ${record.doi ?? "sağlanmadı"}`,
	];
	if (record.oaPdfUrl) lines.push(`Açık Erişim PDF: ${record.oaPdfUrl}`);
	lines.push("", record.abstract ? `Özet:\n${record.abstract}` : "Özet: sağlanmadı (resmî akademik API kaydında özet metni yok).");
	return lines.join("\n");
}

function shouldAttemptFallback(entry: FetchEntry, mode?: string): boolean {
	const url = stringField(entry, "url");
	if (!url) return false;
	try {
		if (new URL(url).hostname.toLowerCase() === PUBMED_HOST || pmcIdFromUrl(url)) return false;
	} catch { return false; }
	const error = stringField(entry, "error");
	const status = numberField(entry, "status");
	if (status === 404 || status === 410) return false;
	if (error) {
		if (isRecoverableOctetStream(url, error, ACADEMIC_HOSTS)) return true;
		if (NON_RECOVERABLE_ERRORS.some((p) => p.test(error))) return false;
		if (RECOVERABLE_ERRORS.some((p) => p.test(error))) return true;
		return stripPiWebFallbackOptions(error).stripped;
	}
	const content = typeof entry.content === "string" ? entry.content : "";
	if (mode !== "answer" && needsArxivTableEnrichment(url, content)) return true;
	const scope = stringField(entry, "contentScope");
	if (PDF_STUB_PATTERNS.some((p) => p.test(content)) || scope === "abstract" || scope === "fulltext") return false;
	if (mode === "answer") {
		return Boolean(detectWafOrCaptcha({ status, body: content })) || isBoilerplateShell(content);
	}
	return Boolean(detectWafOrCaptcha({ status, body: content })) || content.trim().length < SHORT_SHELL_THRESHOLD || isBoilerplateShell(content);
}

function rebuildText(entries: FetchEntry[]): string {
	const lines: string[] = ["## Fetched URLs", ""];
	for (const entry of entries) {
		const url = stringField(entry, "url") ?? "";
		const error = stringField(entry, "error");
		lines.push(error ? `- ${url}: Error - ${error}` : `- ${stringField(entry, "title") ?? url} (${(typeof entry.content === "string" ? entry.content : "").length} chars)`);
	}
	lines.push("", "---", "");
	for (const entry of entries) {
		if (!stringField(entry, "error")) {
			lines.push(`## ${stringField(entry, "title") ?? stringField(entry, "url") ?? "İçerik"}`, "", typeof entry.content === "string" ? entry.content : "", "");
		}
	}
	return lines.join("\n");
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
		if (entries.length === 0) return undefined;

		const candidateIndexes: number[] = [];
		entries.forEach((entry, index) => {
			if (candidateIndexes.length < MAX_FALLBACK_URLS && shouldAttemptFallback(entry, mode)) candidateIndexes.push(index);
		});
		if (candidateIndexes.length === 0) return undefined;

		const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
		const fetchApi = options.fetchApi ?? globalThis.fetch;
		const probe = options.runScrapling ? { available: true, pythonCommand: "injected" } : (options.probeScrapling ?? probeScraplingAvailable)();
		const runScrapling: ScraplingRunner | undefined = options.runScrapling
			?? (probe.available && probe.pythonCommand ? (u, s) => runScraplingPython(probe.pythonCommand!, u, s) : undefined);

		let mutated = false;
		for (const index of candidateIndexes) {
			if (signal?.aborted) break;
			const entry = entries[index]!;
			const url = stringField(entry, "url") ?? "";
			const previousError = stringField(entry, "error");
			const preflight = await validateFallbackUrl(url, options.lookup);
			if (!preflight.ok) continue;

			const rawContent = typeof entry.content === "string" ? entry.content : "";
			if (!previousError && mode !== "answer" && needsArxivTableEnrichment(url, rawContent)) {
				const htmlRes = await fetchNormalizedHtmlPage(url, {
					fetchApi,
					userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT,
					timeoutMs: API_TIMEOUT_MS,
					validateUrl: (u) => validateFallbackUrl(u, options.lookup),
					signal,
				});
				if (htmlRes.ok && htmlRes.status >= 200 && htmlRes.status < 300 && htmlRes.body) {
					const tables = extractLatexmlTablesMarkdown(htmlRes.body);
					if (tables.count > 0) {
						const prevProv = asRecord(entry.provenance);
						const prevEndpoints = Array.isArray(prevProv?.endpoints) ? prevProv.endpoints.map(String) : [];
						entries[index] = {
							...entry,
							content: `${rawContent.trimEnd()}\n\n---\n\n${ARXIV_TABLE_ENRICHMENT_HEADING}\n\n${tables.markdown}`,
							provenance: {
								endpoints: prevEndpoints.includes(htmlRes.finalUrl) ? prevEndpoints : [...prevEndpoints, htmlRes.finalUrl],
								note: `Okunabilir metinde eksik kalan ${tables.count} LaTeXML tablo gövdesi doğrudan arXiv HTML kaynağından eklendi.`,
							},
						};
						mutated = true;
					}
				}
				continue;
			}

			let wafReason = detectWafOrCaptcha({ status: numberField(entry, "status"), body: rawContent });
			let tier1Repaired = false;

			const htmlAltUrl = deriveAcademicHtmlFallbackUrl(url);
			if (htmlAltUrl) {
				const htmlRes = await fetchNormalizedHtmlPage(htmlAltUrl, {
					fetchApi,
					userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT,
					timeoutMs: API_TIMEOUT_MS,
					validateUrl: (u) => validateFallbackUrl(u, options.lookup),
					signal,
				});
				if (htmlRes.ok) {
					const detectedWaf = detectWafOrCaptcha({ status: htmlRes.status, cfMitigated: htmlRes.cfMitigated, contentType: htmlRes.contentType, body: htmlRes.body });
					if (detectedWaf) {
						wafReason = detectedWaf;
					} else if (htmlRes.status >= 200 && htmlRes.status < 300 && htmlRes.body) {
						const extracted = htmlToReadableMarkdown(htmlRes.body, stringField(entry, "title") ?? htmlRes.finalUrl);
						if (extracted.markdown.length >= MIN_HEALTHY_HTML_CHARS && !isBoilerplateShell(extracted.markdown) && !detectWafOrCaptcha({ status: htmlRes.status, body: extracted.markdown })) {
							const paywalledLanding = isPaywalledAbstractLandingPage(extracted.markdown, htmlRes.body);
							entries[index] = {
								...entry, url: htmlRes.finalUrl, title: extracted.title, content: extracted.markdown, error: null,
								status: htmlRes.status, mimeType: htmlRes.contentType || "text/html",
								contentScope: paywalledLanding ? "abstract" : "fulltext",
								provenance: {
									endpoints: [htmlRes.finalUrl],
									note: paywalledLanding
										? "PDF bağlantısı doğrudan okunamadı; yayıncının HTML sayfası ödeme duvarlı özet/giriş sayfasıdır (tam metin değil)."
										: "PDF bağlantısı doğrudan okunamadı; tam metin yayıncının açık HTML makale sayfasından alındı.",
								},
							};
							mutated = tier1Repaired = true;
						}
					}
				}
			}
			if (tier1Repaired) continue;

			if (previousError && isRecoverableOctetStream(url, previousError, ACADEMIC_HOSTS)) {
				const pdfRes = await fetchPdfByMagicBytes(url, {
					fetchApi,
					userAgent: KATIP_RECOMMENDED_FETCH_USER_AGENT,
					timeoutMs: API_TIMEOUT_MS,
					validateUrl: (u) => validateFallbackUrl(u, options.lookup),
					signal,
				});
				if (pdfRes.ok) {
					const pdfDir = join(tmpdir(), "pi-web-pdf");
					mkdirSync(pdfDir, { recursive: true });
					const hash = createHash("sha256").update(pdfRes.bytes).digest("hex").slice(0, 12);
					const tempPdfPath = join(pdfDir, `katip-pdf-${hash}.pdf`);
					writeFileSync(tempPdfPath, pdfRes.bytes);
					entries[index] = {
						...entry,
						url: pdfRes.finalUrl,
						title: stringField(entry, "title") ?? pdfRes.finalUrl,
						content: `PDF indirildi (%PDF- doğrulandı, ${pdfRes.bytes.byteLength} bayt): ${tempPdfPath}\nMetni ayrıştırmak için document_parse aracını kullanın.`,
						error: null,
						status: pdfRes.status,
						mimeType: "application/pdf",
						provenance: {
							endpoints: [pdfRes.finalUrl],
							note: `Yanıt \`${pdfRes.contentType || "application/octet-stream"}\` MIME türüyle geldi; %PDF- sihirli baytları doğrulanarak geçici PDF dosyasına kaydedildi.`,
						},
					};
					mutated = tier1Repaired = true;
				} else if (pdfRes.ssrfReason) {
					entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${pdfRes.ssrfReason}).` };
					mutated = true;
					continue;
				}
			}
			if (tier1Repaired) continue;

			if (runScrapling) {
				const res = await runScrapling(htmlAltUrl ?? url, signal);
				if (res?.ok) {
					const finalUrl = res.finalUrl || htmlAltUrl || url;
					const postCheck = await validateFallbackUrl(finalUrl, options.lookup);
					if (!postCheck.ok) {
						safeUnlink(res.tempPdfPath);
						entries[index] = { ...entry, url, content: "", error: `Yönlendirme sonrası SSRF engeli (${postCheck.reason}).` };
						mutated = true;
						continue;
					}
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
			if (tier1Repaired) continue;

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
					continue;
				}
			}

			if (wafReason) {
				const reason = `Sayfa WAF/CAPTCHA koruması arkasında (${wafReason}); CAPTCHA atlanmadı.`;
				const cleanPrev = previousError ? stripPiWebFallbackOptions(previousError).cleaned : undefined;
				entries[index] = { ...entry, url, content: "", error: cleanPrev ? `${reason} Önceki hata: ${cleanPrev}` : reason };
				mutated = true;
				continue;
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
		}

		if (!mutated) return undefined;

		const successful = entries.filter((e) => !stringField(e, "error")).length;
		const totalChars = entries.reduce((sum, e) => sum + (typeof e.content === "string" ? e.content.length : 0), 0);
		const details: Record<string, unknown> = { ...(asRecord(event.details) ?? {}) };
		for (const k of ["responseId", "truncated", "totalBytes", "totalLines", "shownBytes", "shownLines"]) delete details[k];
		details.urls = entries.map((e) => stringField(e, "url") ?? "");
		details.urlCount = entries.length;
		details.successful = successful;
		details.totalChars = totalChars;
		if (entries.length === 1) {
			const only = entries[0]!;
			details.title = stringField(only, "title") ?? "";
			const onlyErr = stringField(only, "error");
			if (onlyErr) details.error = onlyErr;
			else delete details.error;
		}
		const media = event.content.filter((part) => part.type !== "text");
		return {
			content: [{ type: "text" as const, text: rebuildText(entries) }, ...media],
			structuredContent: { ...(structured ?? {}), responseId: null, urls: entries } as ToolResultEventResult["structuredContent"],
			details,
			isError: successful === 0,
		};
	});
}
