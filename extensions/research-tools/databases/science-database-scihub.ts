// Sci-Hub/Sci-Net closed-access fallback for DOI lookups. SciDB (Anna's Archive)
// can be reset before DDoS-Guard answers (ECONNRESET); Sci-Hub mirrors resolve
// the same DOI directly and commonly redirect to Sci-Net, whose page embeds the
// PDF. The result uses the SciDB result schema so the batch access stage can
// consume it without a second channel.
import { readDatabaseEnv } from "./database-env.js";
import { readBoundedUtf8Text, validateFallbackUrl, validateUrlHostnameSync } from "./fetch-content-helpers.js";

export const SCIHUB_FALLBACK_ENV = "KATIP_SCIHUB_FALLBACK";
export const SCIHUB_MIRROR_ENV = "KATIP_SCIHUB_MIRROR";
export const SCIHUB_MIRRORS_ENV = "KATIP_SCIHUB_MIRRORS";
export const SCIHUB_DEFAULT_MIRROR = "https://sci-hub.ru";
// The batch's warm per-DOI SciDB budget is 8s; a longer Sci-Hub timeout would be
// aborted by the outer race and misclassified as a SciDB timeout. The batch adds
// a matching per-DOI headroom, but keep this bounded so the combined path stays
// finite even when the caller uses an explicit budget.
export const SCIHUB_TIMEOUT_MS = 6_000;

const SCIHUB_MAX_REDIRECTS = 5;
const SCIHUB_MAX_HTML_BYTES = 2 * 1024 * 1024;
const SCIHUB_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CHALLENGE_PATTERNS = [
	/DDoS-Guard/i,
	/Just a moment/i,
	/Checking your browser/i,
	/\bcf-turnstile\b/i,
	/\bcaptcha\b/i,
	/could not verify your browser automatically/i,
];

export type SciHubRecord = {
	title: string;
	doi: string;
	pdfUrl: string;
	url: string;
	authors?: string[];
	year?: string;
	journal?: string;
	endpoints: string[];
};

type DnsValidator = (rawUrl: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;

let testFetch: typeof fetch | undefined;
let testDnsValidator: DnsValidator | undefined;
let lastFailure: string | undefined;

export function setSciHubTransportHooksForTests(hooks?: {
	fetchFn?: typeof fetch;
	dnsValidator?: DnsValidator;
}): void {
	testFetch = hooks?.fetchFn;
	testDnsValidator = hooks?.dnsValidator;
}

export function resetSciHubForTests(): void {
	testFetch = undefined;
	testDnsValidator = undefined;
	lastFailure = undefined;
}

export function getLastSciHubFailure(): string | undefined {
	return lastFailure;
}

// On by default outside the test runner; `KATIP_SCIHUB_FALLBACK=0|false|off|no`
// disables the fallback and restores SciDB-only behavior.
export function sciHubFallbackEnabled(): boolean {
	const raw = readDatabaseEnv(SCIHUB_FALLBACK_ENV)?.trim().toLowerCase();
	if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
	if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
	return !process.env.NODE_TEST_CONTEXT;
}

function normalizeMirror(raw: string): string | undefined {
	const trimmed = raw.trim().replace(/\/+$/u, "");
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "https:") return undefined;
		return url.origin;
	} catch {
		return undefined;
	}
}

export function sciHubMirrors(): string[] {
	const pinned = normalizeMirror(readDatabaseEnv(SCIHUB_MIRROR_ENV) ?? "");
	if (pinned) return [pinned];
	const custom = (readDatabaseEnv(SCIHUB_MIRRORS_ENV) ?? "")
		.split(/[\s,;]+/u)
		.map(normalizeMirror)
		.filter((mirror): mirror is string => Boolean(mirror));
	return [...new Set([...custom, SCIHUB_DEFAULT_MIRROR])];
}

async function assertSafeUrl(rawUrl: string): Promise<URL> {
	const sync = validateUrlHostnameSync(rawUrl, { requireHttps: true });
	if (!sync.ok) throw new Error(sync.reason);
	if (testDnsValidator) {
		const checked = await testDnsValidator(rawUrl);
		if (!checked.ok) throw new Error(checked.reason);
		return checked.url;
	}
	if (process.env.NODE_TEST_CONTEXT) return sync.url;
	const checked = await validateFallbackUrl(rawUrl);
	if (!checked.ok) throw new Error(checked.reason);
	return checked.url;
}

function decodeHtmlEntities(value: string): string {
	return value
		.replace(/&amp;/giu, "&")
		.replace(/&quot;/giu, "\"")
		.replace(/&#39;|&apos;/giu, "'")
		.replace(/&lt;/giu, "<")
		.replace(/&gt;/giu, ">")
		.replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

function stripTags(value: string): string {
	return decodeHtmlEntities(value.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();
}

function firstMatch(body: string, pattern: RegExp): string | undefined {
	const match = pattern.exec(body);
	if (!match?.[1]) return undefined;
	const clean = stripTags(match[1]);
	return clean || undefined;
}

function extractPdfUrl(body: string, pageUrl: string): string | undefined {
	const tagPattern = /<(iframe|embed|object|a)\b[^>]*?\b(src|data|href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/giu;
	for (let match = tagPattern.exec(body); match; match = tagPattern.exec(body)) {
		const raw = decodeHtmlEntities(match[4] ?? match[5] ?? match[6] ?? "").trim();
		if (!raw || raw.startsWith("#") || /^javascript:/iu.test(raw)) continue;
		let resolved: URL;
		try {
			resolved = new URL(raw, pageUrl);
		} catch {
			continue;
		}
		if (resolved.protocol !== "https:") continue;
		if (!validateUrlHostnameSync(resolved.toString(), { requireHttps: true }).ok) continue;
		const href = resolved.toString();
		if (/\.pdf(?:$|[?#])/iu.test(href) || /\/pdf(?:\/|$|[?#])/iu.test(`${resolved.pathname}${resolved.search}`)) {
			return href;
		}
	}
	return undefined;
}

function parseAuthors(body: string): string[] | undefined {
	const raw = firstMatch(
		body,
		/<div[^>]*class\s*=\s*["'][^"']*\bauthors\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/iu,
	);
	if (!raw) return undefined;
	const authors = raw
		.split(/\s*(?:,|;|\band\b)\s*/iu)
		.map((author) => author.trim())
		.filter(Boolean);
	return authors.length > 0 ? authors : undefined;
}

export function parseSciHubPage(body: string, pageUrl: string, doi: string): SciHubRecord | undefined {
	const pdfUrl = extractPdfUrl(body, pageUrl);
	if (!pdfUrl) return undefined;
	const title =
		firstMatch(body, /<div[^>]*class\s*=\s*["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/iu) ??
		firstMatch(body, /<title>\s*(?:Sci-Hub|Sci-Net)\s*:\s*([^<]+)<\/title>/iu) ??
		doi;
	const year = firstMatch(body, /<span[^>]*class\s*=\s*["'][^"']*\byear\b[^"']*["'][^>]*>([^<]+)<\/span>/iu);
	const journal = firstMatch(body, /<span[^>]*class\s*=\s*["'][^"']*\bjournal\b[^"']*["'][^>]*>([^<]+)<\/span>/iu);
	const authors = parseAuthors(body);
	return {
		title,
		doi,
		pdfUrl,
		url: pageUrl,
		...(year ? { year } : {}),
		...(journal ? { journal } : {}),
		...(authors ? { authors } : {}),
		endpoints: [pageUrl, pdfUrl],
	};
}

async function fetchSciHubPage(
	url: string,
	signal?: AbortSignal,
): Promise<{ body: string; url: string; endpoints: string[] } | undefined> {
	if (signal?.aborted) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), SCIHUB_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
	const endpoints: string[] = [];
	try {
		let current = url;
		for (let hop = 0; hop <= SCIHUB_MAX_REDIRECTS; hop += 1) {
			const safe = await assertSafeUrl(current);
			endpoints.push(safe.toString());
			const response = await (testFetch ?? fetch)(safe, {
				redirect: "manual",
				signal: combined,
				headers: {
					accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
					"accept-language": "tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7",
					"user-agent": SCIHUB_USER_AGENT,
				},
			});
			const location = response.headers.get("location")?.trim();
			if (REDIRECT_STATUSES.has(response.status) && location) {
				await response.body?.cancel().catch(() => undefined);
				current = new URL(location, safe).toString();
				continue;
			}
			const body = (await readBoundedUtf8Text(response, SCIHUB_MAX_HTML_BYTES, { truncate: true })) ?? "";
			if (response.status >= 400) {
				lastFailure = `Sci-Hub HTTP ${response.status}`;
				return undefined;
			}
			if (!body.trim()) {
				lastFailure = "Sci-Hub boş yanıt döndürdü";
				return undefined;
			}
			return { body, url: safe.toString(), endpoints };
		}
		lastFailure = `Sci-Hub çok fazla yönlendirme (${SCIHUB_MAX_REDIRECTS})`;
		return undefined;
	} catch (error) {
		if (signal?.aborted) return undefined;
		lastFailure = error instanceof Error ? error.message : String(error);
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export async function resolveSciHubDoi(
	doi: string,
	options: { signal?: AbortSignal } = {},
): Promise<SciHubRecord | undefined> {
	if (!sciHubFallbackEnabled()) return undefined;
	const normalized = doi.trim();
	if (!normalized) return undefined;
	lastFailure = undefined;
	const doiPath = normalized.split("/").map((part) => encodeURIComponent(part)).join("/");
	for (const mirror of sciHubMirrors()) {
		if (options.signal?.aborted) return undefined;
		const page = await fetchSciHubPage(`${mirror}/${doiPath}`, options.signal);
		if (!page) continue;
		const record = parseSciHubPage(page.body, page.url, normalized);
		if (record) return record;
		lastFailure = CHALLENGE_PATTERNS.some((pattern) => pattern.test(page.body))
			? "Sci-Hub doğrulama/engel sayfası döndürdü"
			: "Sci-Hub sayfasında PDF bağlantısı bulunamadı";
	}
	return undefined;
}

export function sciHubSearchResult(record: SciHubRecord, query: string, doi: string): Record<string, unknown> {
	return {
		schema: "katip.scienceDatabaseSearch.v1",
		source: "scidb",
		mode: "doi",
		query,
		doi,
		totalCount: 1,
		returned: 1,
		results: [
			{
				title: record.title,
				doi,
				...(record.authors?.length ? { authors: record.authors } : {}),
				...(record.year ? { year: record.year } : {}),
				...(record.journal ? { journal: record.journal } : {}),
				pdfUrl: record.pdfUrl,
				url: record.url,
				sciDbUrl: record.url,
				source: "sci-hub",
			},
		],
		provenance: {
			docs: "https://sci-hub.ru",
			endpoints: record.endpoints,
			resolvedVia: "sci-hub",
			note: "SciDB aynaları kullanılamadığı için Sci-Hub/Sci-Net yedeği kullanıldı. PDF telif hakkıyla korunuyor olabilir; künyeyi atıf için doğrulayın.",
		},
	};
}
