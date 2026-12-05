// `fetch_content` yedeğinin hata sınıflandırması ve isteğe bağlı yerel Chrome
// tarayıcı kapısı. Güvenlik/uyumluluk: WAF, CAPTCHA, Turnstile, reCAPTCHA,
// hCaptcha, Client Challenge ve HTTP 403 korumalı sayfalar için Scrapling ve
// tarayıcı yedeği ASLA çalıştırılmaz; akademik URL'ler resmî API'lere gider,
// akademik olmayanlar kullanıcıya dürüst hata mesajıyla hızlıca bildirilir.

import { DOMAIN_POLICY_ERROR_PATTERNS } from "./fetch-content-helpers.js";

export const GATED_ERROR_PATTERN =
	/Blocked by Cloudflare|Client Challenge|reCAPTCHA|Turnstile|hCaptcha|CAPTCHA|\bHTTP\s+403\b/i;

export function isWafOrAccessGate(args: { wafReason?: string; previousError?: string }): boolean {
	if (args.wafReason) return true;
	return Boolean(args.previousError && GATED_ERROR_PATTERN.test(args.previousError));
}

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
	/\b(?:reCAPTCHA|Turnstile|hCaptcha|CAPTCHA)\b/i,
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
	if (isWafOrAccessGate(args)) return false;
	if (!args.previousError) return false;
	if (/PDF extraction failed|Invalid PDF structure/i.test(args.previousError)) return true;
	if (/JavaScript-rendered|content loads dynamically/i.test(args.previousError)) return true;
	if (!/\bHTTP\s+(406|202)\b/i.test(args.previousError)) return false;
	return looksLikeDocumentPath(args.url);
}
