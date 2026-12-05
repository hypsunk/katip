// `fetch_content` yedeğinin hata sınıflandırması ve gerçek Chrome tarayıcı
// kapısı. Scrapling/akademik API katmanlarıyla paylaşılan "kurtarılabilir"
// listeleri burada tutulur; tarayıcı yedeği yalnızca belge/WAF hatalarında,
// SSRF/404/410/politika hatalarında asla denenmez.

import { DOMAIN_POLICY_ERROR_PATTERNS } from "./fetch-content-helpers.js";

export const NON_RECOVERABLE_ERRORS = [
	/^Blocked internal /i,
	...DOMAIN_POLICY_ERROR_PATTERNS,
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
	/(?:^|[\s[\]()])::1(?=$|[\s[\]():/])/,
];

export const RECOVERABLE_ERRORS = [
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

const DOCUMENT_PATH_SEGMENTS: Record<string, true> = {
	download: true,
	"article-file": true,
	pdf: true,
	epdf: true,
	bitstream: true,
	fulltext: true,
	"full-text": true,
};

function looksLikeDocumentPath(rawUrl: string): boolean {
	try {
		const path = new URL(rawUrl).pathname.toLowerCase();
		if (path.endsWith(".pdf")) return true;
		return path.split("/").some((segment) => Object.hasOwn(DOCUMENT_PATH_SEGMENTS, segment));
	} catch {
		return false;
	}
}

export function shouldTryBrowserFallback(args: { url: string; wafReason?: string; previousError?: string; enabled: boolean }): boolean {
	if (!args.enabled) return false;
	if (args.previousError && NON_RECOVERABLE_ERRORS.some((pattern) => pattern.test(args.previousError!))) return false;
	if (args.wafReason) return true;
	if (!args.previousError) return false;
	if (/PDF extraction failed|Invalid PDF structure/i.test(args.previousError)) return true;
	if (!/\bHTTP\s+(403|406|202)\b|Blocked by Cloudflare|Client Challenge/i.test(args.previousError)) return false;
	if (/Blocked by Cloudflare|Client Challenge/i.test(args.previousError)) return true;
	return looksLikeDocumentPath(args.url);
}
