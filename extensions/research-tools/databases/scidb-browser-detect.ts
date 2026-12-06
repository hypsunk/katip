// Pure page-shape detection for SciDB's DDoS-Guard screens. Kept apart from the
// CDP driver so fetch/fallback code and tests can share the patterns without
// pulling in browser process management.

const CHALLENGE_BODY_SCAN_CHARS = 8_192, CHALLENGE_FULL_BODY_MAX_CHARS = 32_768;
export const CHALLENGE_TITLE =
	/DDoS-Guard|Just a moment|Checking your browser|Attention Required|are you (?:a|are) robot|altcha/i;
const CHALLENGE_BODY =
	/DDoS-Guard|\.well-known\/ddos-guard|Checking your browser|Just a moment|cf-turnstile|cf-mitigated|challenges\.cloudflare\.com|are you (?:a|are) robot|altcha|ddg-captcha-page|h-captcha|could not verify your browser automatically|complete the manual check/i;
const MANUAL_CHECK_PAGE =
	/ddg-captcha-page|h-captcha|could not verify your browser automatically|complete the manual check|cf-turnstile|challenges\.cloudflare\.com|altcha/i;

export function isScidbBrowserChallenge(status: number, body: string): boolean {
	if (status === 403) return true;
	if (status !== 200 && status !== 202 && status !== 429 && status !== 503) return false;
	if (status === 200 && /id=["']left-side-menu["']|js-aarecord-list-outer/i.test(body)) return false;
	const sample = body.length <= CHALLENGE_FULL_BODY_MAX_CHARS ? body : body.slice(0, CHALLENGE_BODY_SCAN_CHARS);
	return CHALLENGE_BODY.test(sample);
}

// Manual checks (DDoS-Guard `?&check=1`, hCaptcha/Turnstile/Altcha widgets) never
// pass on their own, so they are reported immediately instead of being waited out
// like DDoS-Guard's automatic JS challenge.
export function isScidbManualCheckPage(status: number, body: string, title = ""): boolean {
	if (status === 200 && /id=["']left-side-menu["']|js-aarecord-list-outer/i.test(body)) return false;
	const sample = body.length <= CHALLENGE_FULL_BODY_MAX_CHARS ? body : body.slice(0, CHALLENGE_BODY_SCAN_CHARS);
	return MANUAL_CHECK_PAGE.test(sample) || MANUAL_CHECK_PAGE.test(title);
}

// A CDP navigation that failed at the network layer never reaches the challenge
// page, so waiting out the budget would report "verification timed out" for a
// host that is simply unreachable.
export function scidbNavigationFailure(errorText: string | undefined): string | undefined {
	if (typeof errorText !== "string") return undefined;
	const trimmed = errorText.trim();
	return /^net::ERR_/i.test(trimmed) ? trimmed : undefined;
}

const TRANSIENT_NAVIGATION_FAILURES: Record<string, true> = {
	"NET::ERR_CONNECTION_RESET": true, "NET::ERR_CONNECTION_CLOSED": true, "NET::ERR_CONNECTION_ABORTED": true,
	"NET::ERR_CONNECTION_TIMED_OUT": true, "NET::ERR_EMPTY_RESPONSE": true, "NET::ERR_NETWORK_CHANGED": true,
	"NET::ERR_TIMED_OUT": true, "NET::ERR_HTTP2_PROTOCOL_ERROR": true, "NET::ERR_SSL_PROTOCOL_ERROR": true,
	"NET::ERR_QUIC_PROTOCOL_ERROR": true, "NET::ERR_SOCKET_NOT_CONNECTED": true,
};

// Chrome often resets initial navigations to SciDB under DPI/middlebox resets and
// connects on retries #2-#4, like refreshing the tab. Only transport failures are
// retried; DNS, certificate and refusal errors keep their original report.
export function scidbNavigationRetryable(errorText: string | undefined): boolean {
	const failure = scidbNavigationFailure(errorText);
	return failure !== undefined && TRANSIENT_NAVIGATION_FAILURES[failure.toUpperCase()] === true;
}
