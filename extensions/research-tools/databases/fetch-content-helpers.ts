import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

function normalizeHostname(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function parseIPv6(address: string): number[] | null {
	let target = address;
	if (target.includes(".")) {
		const lastColon = target.lastIndexOf(":");
		const ipv4 = target.slice(lastColon + 1);
		if (net.isIP(ipv4) !== 4) return null;
		const octets = ipv4.split(".").map(Number);
		target = `${target.slice(0, lastColon)}:${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
	}
	const pieces = target.split("::");
	if (pieces.length > 2) return null;
	const left = pieces[0] ? pieces[0].split(":") : [];
	const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if ((pieces.length === 1 && missing !== 0) || (pieces.length === 2 && missing < 0)) return null;
	const groups = [...left, ...Array<string>(missing).fill("0"), ...right].map((p) => (/^[0-9a-f]{1,4}$/i.test(p) ? Number.parseInt(p, 16) : -1));
	return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

function isBlockedIPv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
	const [a, b, c] = parts as [number, number, number, number];
	return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 192 && b === 88 && c === 99) ||
		(a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || a >= 224;
}

function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;
	const first = groups[0]!;
	const zeroHead4 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;
	if (zeroHead4 && groups[4] === 0 && groups[5] === 0) return true; // ::/96 (::, ::1, IPv4-compatible)
	if (zeroHead4 && groups[4] === 0xffff && groups[5] === 0) return true; // ::ffff:0:0:0/96 (IPv4-translated)
	if (first === 0x0064 && groups[1] === 0xff9b && (groups[2] === 1 || (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0))) return true; // NAT64
	if (first === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // 100::/64 discard
	if (first === 0x2001 && (groups[1] === 0 || groups[1] === 0x0db8 || (groups[1] === 2 && groups[2] === 0))) return true; // Teredo/doc/bench
	if (first === 0x2002) return true; // 2002::/16 6to4
	if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00) return true;
	if (zeroHead4 && groups[4] === 0 && groups[5] === 0xffff) {
		return isBlockedIPv4([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join("."));
	}
	return false;
}

function isBlockedIp(address: string): boolean {
	const normalized = normalizeHostname(address);
	const version = net.isIP(normalized);
	return version === 4 ? isBlockedIPv4(normalized) : version === 6 ? isBlockedIPv6(normalized) : true;
}

export const PDF_STUB_PATTERNS = [/pi-web-pdf/i, /PDF extracted to\b/i, /PDF saved to\b/i];
export const DOMAIN_POLICY_ERROR_PATTERNS = [
	/^Blocked hostname by fetch_content domain policy/i,
	/^Hostname not allowed by fetch_content domain policy/i,
];

export function validateUrlHostnameSync(
	rawUrl: string,
	options: { requireHttps?: boolean } = {},
): { ok: true; url: URL; hostname: string; isIp: boolean } | { ok: false; reason: string } {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, reason: "Geçersiz URL" };
	}
	const allowedProto = options.requireHttps ? parsed.protocol === "https:" : (parsed.protocol === "http:" || parsed.protocol === "https:");
	if (!allowedProto) {
		return { ok: false, reason: options.requireHttps ? "Yalnız HTTPS adreslerine izin verilir" : "Yalnız HTTP ve HTTPS adreslerine izin verilir" };
	}
	const hostname = normalizeHostname(parsed.hostname);
	if (!hostname) return { ok: false, reason: "URL ana bilgisayar adı içermiyor" };
	if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
		return { ok: false, reason: `Blocked internal hostname: ${hostname}` };
	}
	if (net.isIP(hostname) !== 0) {
		return isBlockedIp(hostname)
			? { ok: false, reason: `Blocked internal address for ${hostname}: ${hostname}` }
			: { ok: true, url: parsed, hostname, isIp: true };
	}
	return { ok: true, url: parsed, hostname, isIp: false };
}

/** SSRF ön denetimi ve yönlendirme sonrası hedef doğrulaması (Node tarafında). */
export async function validateFallbackUrl(
	rawUrl: string,
	lookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
	const base = validateUrlHostnameSync(rawUrl);
	if (!base.ok) return base;
	if (base.isIp) return { ok: true, url: base.url };
	const { url: parsed, hostname } = base;
	let addresses: Array<{ address: string; family: number }>;
	try {
		addresses = await lookup(hostname);
	} catch (error) {
		return { ok: false, reason: `Failed to resolve ${hostname}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (addresses.length === 0) return { ok: false, reason: `Failed to resolve ${hostname}: no addresses returned` };
	for (const item of addresses) {
		if (isBlockedIp(item.address)) return { ok: false, reason: `Blocked internal address for ${hostname}: ${item.address}` };
	}
	return { ok: true, url: parsed };
}

const BOILERPLATE_MARKERS = [
	"copyright",
	"all rights reserved",
	"privacy policy",
	"privacy statement",
	"cookie policy",
	"cookie settings",
	"manage cookies",
	"accept all cookies",
	"terms and conditions",
	"terms of use",
	"accessibility",
	"powered by pure",
	"elsevier",
	"fingerprint engine",
	"skip to main content",
	"data protection",
	"sitemap",
];

const BOILERPLATE_LINE_RE =
	/(?:copyright|©|all rights reserved|privacy|cookie|terms of use|terms and conditions|accessibility|powered by pure|elsevier|fingerprint|skip to main content|data protection|sitemap|sign in|log in|contact us|back to top)/i;

const PI_WEB_FALLBACK_SPAM_RE = /\n*\s*Fallback options:[\s\S]*$/i;
const PI_WEB_REMOTE_HINT_RE = /\b(?:Jina Reader|Firecrawl|Crawl4AI|TinyFish|allowRemoteHostedProviders|web-search\.json)\b/i;

const TITLE_STOPWORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into",
	"is", "of", "on", "or", "the", "to", "with", "via", "using", "study",
]);

export function collectInputUrls(input: Record<string, unknown>): string[] {
	const urls: string[] = [];
	const push = (value: unknown): void => {
		if (typeof value !== "string") return;
		const clean = value.trim();
		if (clean && !urls.includes(clean)) urls.push(clean);
	};
	if (Array.isArray(input.urls)) for (const item of input.urls) push(item);
	push(input.url);
	return urls;
}

export function extractRawErrorFromContent(content: unknown, url: string): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const text = content
		.map((part) => (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
			? String((part as { text?: unknown }).text ?? "")
			: ""))
		.join("\n")
		.trim();
	if (!text) return undefined;
	const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const lineMatch = new RegExp(`-\\s*${escaped}\\s*:\\s*(?:Error\\s*-\\s*)?(.+)$`, "m").exec(text);
	if (lineMatch?.[1]?.trim()) {
		const restIdx = lineMatch.index + lineMatch[0].length;
		const tail = text.slice(restIdx);
		const fallbackBlock = PI_WEB_FALLBACK_SPAM_RE.exec(tail)?.[0] ?? "";
		return `${lineMatch[1].trim()}${fallbackBlock}`.trim();
	}
	if (/^Error:/i.test(text) || PI_WEB_FALLBACK_SPAM_RE.test(text)) {
		return text.replace(/^Error:\s*/i, "").trim();
	}
	return undefined;
}

/**
 * Yayıncı PDF bağlantılarını okunabilir açık HTML makale sayfasına eşler.
 * Yalnızca bilinen akademik yayıncı URL desenleri dönüştürülür.
 */
export function deriveAcademicHtmlFallbackUrl(rawUrl: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return undefined;
	}
	const host = parsed.hostname.toLowerCase();
	const path = parsed.pathname;

	if (host === "link.springer.com") {
		const m = /^\/content\/pdf\/(10\.\d{4,9}\/[^?#]+?)(?:\.pdf)?\/?$/i.exec(path);
		if (m?.[1]) return `https://link.springer.com/article/${m[1]}`;
	}
	if (host === "mdpi.com" || host === "www.mdpi.com") {
		const m = /^\/(\d{4}-\d{4}\/\d+\/\d+\/\d+)\/pdf\/?$/i.exec(path);
		if (m?.[1]) return `https://www.mdpi.com/${m[1]}`;
	}
	if (host === "nature.com" || host === "www.nature.com") {
		const m = /^\/articles\/([^/?#]+)\.pdf\/?$/i.exec(path);
		if (m?.[1]) return `https://www.nature.com/articles/${m[1]}`;
	}
	if (host === "onlinelibrary.wiley.com") {
		const m = /^\/doi\/(?:e?pdf|pdfdirect)\/(10\.\d{4,9}\/.+?)\/?$/i.exec(path);
		if (m?.[1]) return `https://onlinelibrary.wiley.com/doi/full/${m[1]}`;
	}
	if (host === "frontiersin.org" || host === "www.frontiersin.org") {
		const m = /^\/(articles|journals)\/(.+?)\/pdf\/?$/i.exec(path);
		if (m?.[1] && m?.[2]) return `https://www.frontiersin.org/${m[1]}/${m[2]}/full`;
	}
	if (host === "arxiv.org" || host === "export.arxiv.org") {
		const m = /^\/pdf\/([^/?#]+?)(?:\.pdf)?\/?$/i.exec(path);
		if (m?.[1]) return `https://arxiv.org/html/${m[1]}`;
	}
	if (host === "journals.plos.org") {
		const doi = parsed.searchParams.get("id");
		const m = /^\/([^/]+)\/article\/file\/?$/i.exec(path);
		if (m?.[1] && doi && /^10\.\d{4,9}\//.test(doi)) {
			return `https://journals.plos.org/${m[1]}/article?id=${encodeURIComponent(doi)}`;
		}
	}
	return undefined;
}

const PDF_LIKE_PATH_RE = /(?:\/pdf(?:\/|$)|\.pdf(?:\/content|\/download|\/|$))/i;

export function isRecoverableOctetStream(
	url: string,
	error: string,
	academicHosts: ReadonlySet<string>,
): boolean {
	if (!/^Unsupported content type:/i.test(error)) return false;
	const isOctetStream = /^Unsupported content type:\s*(?:application|binary)\/octet-stream\b/i.test(error);
	if (isOctetStream && deriveAcademicHtmlFallbackUrl(url)) return true;
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		const path = parsed.pathname.toLowerCase();
		if (PDF_LIKE_PATH_RE.test(path)) return true;
		if (isOctetStream && (academicHosts.has(host) || host === "zenodo.org" || host.endsWith(".zenodo.org"))) return true;
		return false;
	} catch {
		return false;
	}
}

const MAX_PAYWALL_LANDING_CHARS = 14_000;
const STRONG_PAYWALL_LANDING_RE = /\b(?:access through your institution|buy article(?:\s+pdf)?|rent or buy|purchase instant access|purchase pdf|this is a preview of subscription content|check if you have access|log in via an institution|sign in (?:via|through) (?:an |your )?institution|institutional access|subscribe to (?:read|access)|you do not have access to this|full[\s-]text access requires|get access to full text|get full access|access options)\b/gi;
const SECONDARY_PAYWALL_CUE_RE = /\b(?:similar content(?: being viewed by others)?|reprints and permissions|rights and permissions|buy print|instant pdf download|price includes vat|tax calculation will be finalised|change institution)\b/gi;
const FULLTEXT_BODY_HEADING_RE = /(?:^|\n)\s*#{1,4}\s+(?:\d+(?:\.\d+)*\.?\s+)?(?:methods?|methodology|materials?\s+and\s+methods?|results?(?:\s+and\s+discussion)?|discussion|experimental(?:\s+setup|\s+results)?|evaluation|experiments?|findings?|implementation|yöntem(?:ler)?|gereç\s+ve\s+yöntem|bulgular|tartışma)\b/imu;

/**
 * Yayıncı PDF bağlantısından yönlenilen veya Scrapling ile çekilen HTML sayfasının
 * tam metin yerine ödeme duvarlı özet/giriş sayfası olup olmadığını saptar.
 */
export function isPaywalledAbstractLandingPage(markdown: string, rawHtml?: string): boolean {
	const trimmed = markdown.trim();
	if (!trimmed || trimmed.length > MAX_PAYWALL_LANDING_CHARS) return false;
	const strongMatches = new Set<string>();
	for (const m of trimmed.matchAll(STRONG_PAYWALL_LANDING_RE)) strongMatches.add(m[0]!.toLowerCase());
	if (strongMatches.size === 0 && rawHtml && rawHtml.length <= 250_000) {
		for (const m of rawHtml.matchAll(/\b(?:access through your institution|this is a preview of subscription content|buy article pdf)\b/gi)) {
			strongMatches.add(m[0]!.toLowerCase());
		}
	}
	if (strongMatches.size === 0) return false;
	const hasBodyHeadings = FULLTEXT_BODY_HEADING_RE.test(trimmed);
	if (!hasBodyHeadings) return true;
	const secondaryHits = [...trimmed.matchAll(SECONDARY_PAYWALL_CUE_RE)].length;
	return trimmed.length < 7_500 && (strongMatches.size >= 2 || secondaryHits >= 2);
}

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
export const MAX_DIRECT_PDF_BYTES = 25 * 1024 * 1024;
const MAX_HTML_BYTES = 2_000_000;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function hasPdfMagicBytes(bytes: Uint8Array): boolean {
	if (bytes.length < PDF_MAGIC.length) return false;
	for (let i = 0; i < PDF_MAGIC.length; i += 1) {
		if (bytes[i] !== PDF_MAGIC[i]) return false;
	}
	return true;
}

function parseContentLength(headers: Headers): number | undefined {
	const raw = headers.get("content-length")?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Her yönlendirme adımından önce `validateUrl` çalıştırarak `redirect: "manual"`
 * ile güvenli HTTP GET yürütür; iç/özel IP yönlendirmelerinde asla istek atmaz.
 */
async function fetchWithValidatedRedirects(
	startUrl: string,
	options: {
		fetchApi: typeof fetch;
		headers: Record<string, string>;
		cookieScopeHost?: string;
		validateUrl: (u: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
		signal: AbortSignal;
		maxHops?: number;
	},
): Promise<{ ok: true; response: Response; finalUrl: string } | { ok: false; ssrfReason?: string; reason?: string }> {
	const maxHops = options.maxHops ?? MAX_REDIRECT_HOPS;
	const startParsed = URL.canParse(startUrl) ? new URL(startUrl) : undefined;
	const scopeHost = options.cookieScopeHost?.trim().toLowerCase() || startParsed?.hostname.toLowerCase();
	const startIsHttps = startParsed ? startParsed.protocol === "https:" : /^https:/i.test(startUrl.trim());
	const hasCookie = Object.keys(options.headers).some((key) => key.toLowerCase() === "cookie");
	const strippedHeaders = hasCookie
		? Object.fromEntries(Object.entries(options.headers).filter(([key]) => key.toLowerCase() !== "cookie"))
		: options.headers;
	let currentUrl = startUrl;
	let validatedCurrent = false;
	for (let hop = 0; hop <= maxHops; hop += 1) {
		if (!validatedCurrent) {
			const check = await options.validateUrl(currentUrl);
			if (!check.ok) return { ok: false, ssrfReason: check.reason };
		}
		validatedCurrent = false;
		const hopUrl = URL.canParse(currentUrl) ? new URL(currentUrl) : undefined;
		const samePort = !startParsed || hopUrl?.hostname.toLowerCase() !== startParsed.hostname.toLowerCase() || hopUrl.port === startParsed.port;
		const scoped = !scopeHost || !hasCookie || (hopUrl?.hostname.toLowerCase() === scopeHost && samePort && !(startIsHttps && hopUrl.protocol !== "https:"));
		const resp = await options.fetchApi(currentUrl, { headers: scoped ? options.headers : strippedHeaders, redirect: "manual", signal: options.signal });
		if (REDIRECT_STATUSES.has(resp.status)) {
			await resp.body?.cancel().catch(() => {});
			const location = resp.headers.get("location")?.trim();
			if (!location) return { ok: false, reason: "redirect_missing_location" };
			if (hop >= maxHops) return { ok: false, reason: "too_many_redirects" };
			let nextUrl: string;
			try { nextUrl = new URL(location, currentUrl).toString(); } catch { return { ok: false, reason: "redirect_invalid_url" }; }
			const nextCheck = await options.validateUrl(nextUrl);
			if (!nextCheck.ok) return { ok: false, ssrfReason: nextCheck.reason };
			currentUrl = nextUrl;
			validatedCurrent = true;
			continue;
		}
		const finalUrl = resp.url || currentUrl;
		if (finalUrl !== currentUrl) {
			const post = await options.validateUrl(finalUrl);
			if (!post.ok) { await resp.body?.cancel().catch(() => {}); return { ok: false, ssrfReason: post.reason }; }
		}
		return { ok: true, response: resp, finalUrl };
	}
	return { ok: false, reason: "too_many_redirects" };
}

/**
 * `application/octet-stream` veya hatalı MIME ile sunulan PDF bağlantılarını SSRF
 * doğrulaması (adım başı `redirect: "manual"`) ve `%PDF-` sihirli bayt kontrolüyle indirir (<= 25 MB).
 */
export async function fetchPdfByMagicBytes(
	rawUrl: string,
	options: {
		fetchApi: typeof fetch;
		userAgent: string;
		timeoutMs: number;
		validateUrl: (u: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
		signal?: AbortSignal;
		maxBytes?: number;
		headers?: Record<string, string>;
		cookieScopeHost?: string;
	},
): Promise<
	| { ok: true; status: number; finalUrl: string; contentType: string; bytes: Uint8Array }
	| { ok: false; ssrfReason?: string; reason?: string }
> {
	if (options.signal?.aborted) return { ok: false, reason: "aborted" };
	const maxBytes = options.maxBytes ?? MAX_DIRECT_PDF_BYTES;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const fetched = await fetchWithValidatedRedirects(rawUrl, {
			fetchApi: options.fetchApi,
			headers: {
				accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.5", "user-agent": options.userAgent, ...(options.headers ?? {}),
			},
			cookieScopeHost: options.cookieScopeHost,
			validateUrl: options.validateUrl,
			signal: controller.signal,
		});
		if (!fetched.ok) return fetched;
		const { response: resp, finalUrl } = fetched;
		if (resp.status < 200 || resp.status >= 300) {
			await resp.body?.cancel().catch(() => {});
			return { ok: false, reason: `HTTP ${resp.status}` };
		}
		const contentLength = parseContentLength(resp.headers);
		if (contentLength !== undefined && contentLength > maxBytes) {
			await resp.body?.cancel().catch(() => {});
			return { ok: false, reason: "size_limit" };
		}
		let buf: Uint8Array;
		if (resp.body && typeof resp.body.getReader === "function") {
			const reader = resp.body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			let checkedHeader = false;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value || value.byteLength === 0) continue;
					total += value.byteLength;
					if (total > maxBytes) {
						await reader.cancel().catch(() => {});
						return { ok: false, reason: "size_limit" };
					}
					chunks.push(value);
					if (!checkedHeader && total >= PDF_MAGIC.length) {
						const probe = new Uint8Array(PDF_MAGIC.length);
						let filled = 0;
						for (const c of chunks) {
							const take = Math.min(c.byteLength, PDF_MAGIC.length - filled);
							probe.set(c.subarray(0, take), filled);
							filled += take;
							if (filled >= PDF_MAGIC.length) break;
						}
						if (!hasPdfMagicBytes(probe)) {
							await reader.cancel().catch(() => {});
							return { ok: false, reason: "not_pdf" };
						}
						checkedHeader = true;
					}
				}
			} finally {
				reader.releaseLock();
			}
			buf = new Uint8Array(total);
			let pos = 0;
			for (const c of chunks) {
				buf.set(c, pos);
				pos += c.byteLength;
			}
		} else {
			buf = new Uint8Array(await resp.arrayBuffer());
		}
		if (buf.byteLength > maxBytes) return { ok: false, reason: "size_limit" };
		if (!hasPdfMagicBytes(buf)) return { ok: false, reason: "not_pdf" };
		return { ok: true, status: resp.status, finalUrl, contentType: resp.headers.get("content-type") ?? "application/pdf", bytes: buf };
	} catch {
		return { ok: false, reason: "fetch_error" };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

export const ARXIV_TABLE_ENRICHMENT_HEADING = "### Ek: arXiv HTML Tabloları (LaTeXML)";

export function isArxivHtmlUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		const host = parsed.hostname.toLowerCase();
		return (host === "arxiv.org" || host === "export.arxiv.org") && /^\/html\/[^/?#]+/i.test(parsed.pathname);
	} catch {
		return false;
	}
}

export function needsArxivTableEnrichment(rawUrl: string, content: string): boolean {
	if (!isArxivHtmlUrl(rawUrl) || content.length < 300) return false;
	if (content.includes(ARXIV_TABLE_ENRICHMENT_HEADING)) return false;
	const captionMatches = content.match(/(?:^|\n)\s*(?:\*\*|__)?Table\s+\d+\s*(?:\*\*|__)?\s*[:.]/gim);
	if (!captionMatches || captionMatches.length === 0) return false;
	const mdTableSeparators = content.match(/(?:^|\n)\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*(?=\n|$)/g);
	return (mdTableSeparators?.length ?? 0) < captionMatches.length;
}

export function safeFromCodePoint(code: number, fallback: string): string {
	if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
		return fallback;
	}
	return String.fromCodePoint(code);
}

export function safeDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

const LATEXML_NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "—", times: "×", plusmn: "±" };
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function cleanLatexmlCell(raw: string): string {
	let text = raw.replace(/<(script|style|annotation-xml|annotation)(?=[\s>/])[^>]*>[\s\S]*?<\/\1\s*>/gi, "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ");
	if (text.includes("&")) {
		text = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, ent: string) => {
			const lower = ent.toLowerCase();
			if (Object.hasOwn(LATEXML_NAMED_ENTITIES, lower)) return LATEXML_NAMED_ENTITIES[lower]!;
			if (lower.startsWith("#x")) return safeFromCodePoint(Number.parseInt(lower.slice(2), 16), full);
			if (lower.startsWith("#")) return safeFromCodePoint(Number.parseInt(lower.slice(1), 10), full);
			return full;
		});
	}
	return text.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
}

function renderHtmlTableToMarkdown(tableHtml: string, maxRows: number): string | undefined {
	if (/\bltx_eqn(?:_table|_row)?\b|\bltx_equation(?:group)?\b/i.test(tableHtml.slice(0, 300))) return undefined;
	const rows: string[][] = [];
	const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
	let rm: RegExpExecArray | null;
	while ((rm = rowRe.exec(tableHtml)) !== null && rows.length < maxRows) {
		const cells: string[] = [];
		const cellRe = /<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/gi;
		let cm: RegExpExecArray | null;
		while ((cm = cellRe.exec(rm[1]!)) !== null && cells.length < 20) {
			const attrs = cm[2] ?? "";
			const val = cleanLatexmlCell(cm[3] ?? "");
			const colspanMatch = /\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs);
			const span = colspanMatch ? Math.max(1, Math.min(Number(colspanMatch[1]), 6)) : 1;
			cells.push(val);
			for (let s = 1; s < span && cells.length < 20; s += 1) cells.push("");
		}
		if (cells.some((c) => c.length > 0)) rows.push(cells);
	}
	if (rows.length < 2) return undefined;
	const colCount = Math.min(20, Math.max(...rows.map((r) => r.length)));
	if (colCount < 2) return undefined;
	const pad = (row: string[]): string[] => {
		const out = row.slice(0, colCount);
		while (out.length < colCount) out.push("");
		return out;
	};
	const header = pad(rows[0]!);
	const sep = Array.from({ length: colCount }, () => "---");
	const bodyLines = rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`);
	return [`| ${header.join(" | ")} |`, `| ${sep.join(" | ")} |`, ...bodyLines].join("\n");
}

/**
 * `arxiv.org/html/...` LaTeXML çıktısından okunabilir metin çıkarımında kaybolan
 * `<table>` gövdelerini sınırlı ve güvenli biçimde GFM tabloları olarak ayıklar.
 */
export function extractLatexmlTablesMarkdown(
	html: string,
	options: { maxTables?: number; maxRowsPerTable?: number; maxChars?: number } = {},
): { count: number; markdown: string } {
	const maxTables = options.maxTables ?? 12;
	const maxRowsPerTable = options.maxRowsPerTable ?? 40;
	const maxChars = options.maxChars ?? 16_000;
	const blocks: string[] = [];
	let totalChars = 0;

	const pushBlock = (caption: string | undefined, mdTable: string): boolean => {
		const block = caption ? `**${caption}**\n\n${mdTable}` : mdTable;
		if (blocks.length > 0 && totalChars + block.length + 2 > maxChars) return false;
		const clipped = block.length > maxChars ? `${block.slice(0, maxChars)}\n\n[tablo kısaltıldı]` : block;
		blocks.push(clipped);
		totalChars += clipped.length + 2;
		return blocks.length < maxTables && totalChars < maxChars;
	};

	const figRe = /<figure\b[^>]*class=["'][^"']*\bltx_table\b[^"']*["'][^>]*>([\s\S]*?)<\/figure>/gi;
	let fm: RegExpExecArray | null;
	while ((fm = figRe.exec(html)) !== null) {
		const inner = fm[1]!;
		const capMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i.exec(inner);
		const caption = capMatch ? cleanLatexmlCell(capMatch[1]!) : undefined;
		const tblMatch = /<table\b[^>]*>[\s\S]*?<\/table>/i.exec(inner);
		if (!tblMatch) continue;
		const md = renderHtmlTableToMarkdown(tblMatch[0]!, maxRowsPerTable);
		if (!md) continue;
		if (!pushBlock(caption || undefined, md)) break;
	}

	if (blocks.length === 0) {
		const tblRe = /<table\b[^>]*class=["'][^"']*\bltx_tabular\b[^"']*["'][^>]*>[\s\S]*?<\/table>/gi;
		let tm: RegExpExecArray | null;
		while ((tm = tblRe.exec(html)) !== null) {
			const md = renderHtmlTableToMarkdown(tm[0]!, maxRowsPerTable);
			if (!md) continue;
			if (!pushBlock(`Tablo ${blocks.length + 1}`, md)) break;
		}
	}

	return { count: blocks.length, markdown: blocks.join("\n\n") };
}

/**
 * 300 karakter eşiğinden uzun olsa bile yalnızca çerez/telif/footer/Pure iskeleti
 * döndüren kurumsal portal kabuklarını saptar; gerçek makale metinlerini etkilemez.
 */
export function isBoilerplateShell(content: string): boolean {
	const trimmed = content.trim();
	if (!trimmed || trimmed.length > 2_500) return false;
	const lower = trimmed.toLowerCase();
	let markerHits = 0;
	for (const marker of BOILERPLATE_MARKERS) {
		if (lower.includes(marker)) markerHits += 1;
	}
	if (markerHits < 2) return false;
	const meaningfulLines = trimmed
		.split(/\r?\n/)
		.map((line) => line.replace(/\[[^\]]*\]\([^)]*\)/g, " ").replace(/\s+/g, " ").trim())
		.filter((line) => line.length >= 25 && !BOILERPLATE_LINE_RE.test(line));
	const proseLength = meaningfulLines.join(" ").length;
	return proseLength < 220;
}

export function extractInstitutionalTitleQuery(rawUrl: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return undefined;
	}
	const host = parsed.hostname.toLowerCase();
	const isInstitutional =
		host.endsWith(".edu") ||
		host.endsWith(".edu.tr") ||
		host.endsWith(".edu.au") ||
		host.endsWith(".ac.uk") ||
		host.startsWith("research.") ||
		host.startsWith("pure.") ||
		host.startsWith("repository.");
	if (!isInstitutional) return undefined;
	const match = /\/(?:publications?|research-outputs?|works?|items?)\/([a-z0-9][a-z0-9-]{14,})\/?$/i.exec(parsed.pathname);
	if (!match?.[1]) return undefined;
	const words = match[1]
		.split("-")
		.map((w) => w.trim())
		.filter((w) => w.length >= 2 && !/^\d+$/.test(w));
	return words.length >= 4 ? words.join(" ") : undefined;
}

function foldTurkishAscii(text: string): string {
	return text
		.replace(/[İIı]/g, "i")
		.replace(/[ğĞ]/g, "g")
		.replace(/[üÜ]/g, "u")
		.replace(/[şŞ]/g, "s")
		.replace(/[öÖ]/g, "o")
		.replace(/[çÇ]/g, "c")
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase();
}

function titleTokens(text: string): Set<string> {
	const tokens = foldTurkishAscii(text)
		.replace(/['’]/g, "")
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter((t) => t.length >= 3 && !TITLE_STOPWORDS.has(t));
	return new Set(tokens);
}

export function titleOverlapRatio(queryTitle: string, candidateTitle: string): number {
	const qTokens = titleTokens(queryTitle);
	const cTokens = titleTokens(candidateTitle);
	if (qTokens.size === 0 || cTokens.size === 0) return 0;
	let matches = 0;
	for (const token of qTokens) {
		if (cTokens.has(token)) matches += 1;
	}
	return matches / qTokens.size;
}

export function stripPiWebFallbackOptions(errorText: string): { cleaned: string; stripped: boolean } {
	const hasSpam = PI_WEB_FALLBACK_SPAM_RE.test(errorText) || PI_WEB_REMOTE_HINT_RE.test(errorText);
	if (!hasSpam) return { cleaned: errorText.trim(), stripped: false };
	const core = errorText
		.replace(PI_WEB_FALLBACK_SPAM_RE, "")
		.replace(/^Error:\s*/i, "")
		.replace(/\s+/g, " ")
		.trim();
	const summary = core
		? `Sayfa getirilemedi (${core}); yerel KATIP araçlarıyla açılamadı.`
		: "Sayfa getirilemedi; yerel KATIP araçlarıyla açılamadı.";
	return { cleaned: summary, stripped: true };
}

export async function readBoundedUtf8Text(resp: Response, maxBytes: number, options: { truncate?: boolean } = {}): Promise<string | null> {
	const truncate = options.truncate === true;
	const contentLength = parseContentLength(resp.headers);
	if (!truncate && contentLength !== undefined && contentLength > maxBytes) {
		await resp.body?.cancel().catch(() => {});
		return null;
	}
	if (resp.body && typeof resp.body.getReader === "function") {
		const reader = resp.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				if (total + value.byteLength > maxBytes) {
					if (truncate) {
						const take = maxBytes - total;
						if (take > 0) {
							chunks.push(value.subarray(0, take));
							total += take;
						}
						await reader.cancel().catch(() => {});
						break;
					}
					await reader.cancel().catch(() => {});
					return null;
				}
				total += value.byteLength;
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
		return UTF8_DECODER.decode(merged);
	}
	const buf = new Uint8Array(await resp.arrayBuffer());
	if (buf.byteLength > maxBytes) {
		return truncate ? UTF8_DECODER.decode(buf.subarray(0, maxBytes)) : null;
	}
	return UTF8_DECODER.decode(buf);
}

export async function fetchNormalizedHtmlPage(
	htmlUrl: string,
	options: {
		fetchApi: typeof fetch;
		userAgent: string;
		timeoutMs: number;
		validateUrl: (rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
		signal?: AbortSignal;
		maxBytes?: number;
		headers?: Record<string, string>;
		cookieScopeHost?: string;
	},
): Promise<
	| { ok: true; status: number; finalUrl: string; contentType: string; cfMitigated: string; body: string }
	| { ok: false; ssrfReason?: string; reason?: string }
> {
	if (options.signal?.aborted) return { ok: false, reason: "aborted" };
	const maxBytes = options.maxBytes ?? MAX_HTML_BYTES;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const fetched = await fetchWithValidatedRedirects(htmlUrl, {
			fetchApi: options.fetchApi,
			headers: {
				accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", "user-agent": options.userAgent, ...(options.headers ?? {}),
			},
			cookieScopeHost: options.cookieScopeHost,
			validateUrl: options.validateUrl,
			signal: controller.signal,
		});
		if (!fetched.ok) return fetched;
		const { response: resp, finalUrl } = fetched;
		const contentType = resp.headers.get("content-type") ?? "";
		const cfMitigated = resp.headers.get("cf-mitigated") ?? "";
		if (contentType && !/(?:text\/html|application\/xhtml|text\/plain)/i.test(contentType)) {
			await resp.body?.cancel().catch(() => {});
			return { ok: false };
		}
		const body = await readBoundedUtf8Text(resp, maxBytes);
		if (body === null) return { ok: false, reason: "size_limit" };
		return { ok: true, status: resp.status, finalUrl, contentType, cfMitigated, body };
	} catch {
		return { ok: false };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
