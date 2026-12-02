import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

function normalizeHostname(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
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
	const [a, b] = parts as [number, number, number, number];
	return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;
	const first = groups[0]!;
	if (groups.every((g) => g === 0)) return true;
	if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
	if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
	if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
		return isBlockedIPv4([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join("."));
	}
	return false;
}

function isBlockedIp(address: string): boolean {
	const normalized = normalizeHostname(address);
	const version = net.isIP(normalized);
	return version === 4 ? isBlockedIPv4(normalized) : version === 6 ? isBlockedIPv6(normalized) : true;
}

/** SSRF ön denetimi ve yönlendirme sonrası hedef doğrulaması (Node tarafında). */
export async function validateFallbackUrl(
	rawUrl: string,
	lookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, reason: "Geçersiz URL" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, reason: "Yalnız HTTP ve HTTPS adreslerine izin verilir" };
	}
	const hostname = normalizeHostname(parsed.hostname);
	if (!hostname) return { ok: false, reason: "URL ana bilgisayar adı içermiyor" };
	if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
		return { ok: false, reason: `Blocked internal hostname: ${hostname}` };
	}
	if (net.isIP(hostname) !== 0) {
		return isBlockedIp(hostname) ? { ok: false, reason: `Blocked internal address for ${hostname}: ${hostname}` } : { ok: true, url: parsed };
	}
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

export function isRecoverableOctetStream(
	url: string,
	error: string,
	academicHosts: ReadonlySet<string>,
): boolean {
	if (!/^Unsupported content type:\s*application\/octet-stream\b/i.test(error)) return false;
	if (deriveAcademicHtmlFallbackUrl(url)) return true;
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		const path = parsed.pathname.toLowerCase();
		if (academicHosts.has(host)) return true;
		return /(?:\/pdf(?:\/|$)|\.pdf$)/i.test(path);
	} catch {
		return false;
	}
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

function titleTokens(text: string): Set<string> {
	const tokens = text
		.toLowerCase()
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

export async function fetchNormalizedHtmlPage(
	htmlUrl: string,
	options: {
		fetchApi: typeof fetch;
		userAgent: string;
		timeoutMs: number;
		validateUrl: (rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
		signal?: AbortSignal;
	},
): Promise<
	| { ok: true; status: number; finalUrl: string; contentType: string; cfMitigated: string; body: string }
	| { ok: false; ssrfReason?: string }
> {
	const pre = await options.validateUrl(htmlUrl);
	if (!pre.ok) return { ok: false, ssrfReason: pre.reason };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs);
	(timer as { unref?: () => void }).unref?.();
	const onAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const resp = await options.fetchApi(htmlUrl, {
			headers: {
				accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
				"user-agent": options.userAgent,
			},
			redirect: "follow",
			signal: controller.signal,
		});
		const finalUrl = resp.url || htmlUrl;
		const post = await options.validateUrl(finalUrl);
		if (!post.ok) {
			await resp.body?.cancel().catch(() => {});
			return { ok: false, ssrfReason: post.reason };
		}
		const contentType = resp.headers.get("content-type") ?? "";
		const cfMitigated = resp.headers.get("cf-mitigated") ?? "";
		if (contentType && !/(?:text\/html|application\/xhtml|text\/plain)/i.test(contentType)) {
			await resp.body?.cancel().catch(() => {});
			return { ok: false };
		}
		const body = (await resp.text()).slice(0, 2_000_000);
		return { ok: true, status: resp.status, finalUrl, contentType, cfMitigated, body };
	} catch {
		return { ok: false };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
