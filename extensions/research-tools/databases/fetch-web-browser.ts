// Optional opt-in (`KATIP_FETCH_BROWSER=1`) real-browser recovery for benign
// JS-rendered pages and non-gated PDFs. Compliance: never clicks, solves, or
// waits out Cloudflare Turnstile, reCAPTCHA, hCaptcha, or WAF challenges —
// if a challenge/CAPTCHA is present on initial load, fails fast immediately
// with `{ ok: false, challengeDetected: true }` so the user can open the page directly.
import {
	BrowserAbortError,
	beginBrowserCall,
	bounded,
	buildFetchBrowserArgs,
	closeBrowserSession,
	connectCdp,
	endBrowserCall,
	ensureBrowserSession,
	fetchBrowserEnabled,
	fetchBrowserHeadless,
	fetchBrowserMaxPdfBytes,
	installRequestGuard,
	navigateBlankBounded,
	parseFetchBrowserTimeoutMs,
	sleepAbortable,
	stopLoadingBounded,
	waitForBrowserTarget,
	type CdpClient,
	type RequestGuard,
} from "./fetch-web-browser-cdp.js";
import { readDatabaseEnv } from "./database-env.js";
import {
	fetchNormalizedHtmlPage,
	fetchPdfByMagicBytes,
	hasPdfMagicBytes,
	validateFallbackUrl,
} from "./fetch-content-helpers.js";

export type BrowserFetchOutcome =
	| { ok: true; kind: "pdf"; bytes: Uint8Array; status: number; finalUrl: string; contentType: string; challengePassed: boolean }
	| { ok: true; kind: "html"; html: string; status: number; finalUrl: string; contentType: string; challengePassed: boolean }
	| { ok: false; reason: string; finalUrl?: string; challengeDetected: boolean };

type ValidateUrl = (url: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;

export type BrowserFetchOptions = {
	signal?: AbortSignal;
	validateUrl?: ValidateUrl;
	timeoutMs?: number;
	maxBytes?: number;
};

export type BrowserFetcher = (url: string, options?: BrowserFetchOptions) => Promise<BrowserFetchOutcome>;

export { buildFetchBrowserArgs, fetchBrowserEnabled, fetchBrowserHeadless, parseFetchBrowserTimeoutMs };

const MAX_RENDERED_HTML_BYTES = 5 * 1024 * 1024;
const MAX_IN_PAGE_PDF_BYTES = 256 * 1024 * 1024;
const MAX_IN_PAGE_HTML_BYTES = 2 * 1024 * 1024;
const ABORT_TEARDOWN_FORCE_MS = 3_000;
const SMALL_CHALLENGE_TEXT_CHARS = 2_000;
const MIN_HTML_TEXT_CHARS = 200;
const ACCEPT_LANGUAGE = "tr-TR,tr;q=0.9,en;q=0.8";
const CHALLENGE_FAIL_FAST_REASON =
	"Sayfa WAF/CAPTCHA/403 koruması arkasında; doğrulama atlanmadı, gerekirse tarayıcınızda doğrudan açın.";

const CHALLENGE_TEXT =
	/just a moment|attention required|checking your browser|verify you are human|bir dakika lütfen|insan olduğunuzu doğrulayın|tarayıcınız kontrol ediliyor|bağlantınızın güvenliğini kontrol ediyoruz/i;
const CHALLENGE_TITLE = /just a moment|client challenge|attention required/i;
const STRONG_CHALLENGE_HTML =
	/cf-browser-verification|cdn-cgi\/challenge-platform|<title\b[^>]*>\s*(?:just a moment|client challenge)|\?bm-verify|_bm\/verify|akamai-bm|anubis_challenge|px-captcha|captcha-delivery\.com/i;
const WEAK_CHALLENGE_HTML =
	/(?:class=["'][^"']*\b(?:cf-turnstile|g-recaptcha|h-captcha)\b|\.cf-turnstile\b|<iframe[^>]+src=["'][^"']*(?:challenges\.cloudflare\.com|recaptcha|hcaptcha\.com)|challenges\.cloudflare\.com\/turnstile|recaptcha\/api\.js|google\.com\/recaptcha|hcaptcha\.com\/1\/api\.js|making sure you(?:'|&#39;)re not a bot|ddos-guard|awswaf|client challenge)/i;

type PageSnapshot = {
	title: string;
	href: string;
	readyState: string;
	text: string;
	html: string;
	widget: boolean;
	contentType: string;
};

const SNAPSHOT_EXPRESSION = `(() => {
	const root = document.documentElement;
	const body = document.body;
	return {
		title: document.title || "",
		href: location.href,
		readyState: document.readyState || "",
		text: (body && body.innerText ? body.innerText : "").slice(0, 8000),
		html: (root && root.outerHTML ? root.outerHTML : (body && body.innerHTML ? body.innerHTML : "")).slice(0, 60000),
		widget: !!document.querySelector(".cf-turnstile, iframe[src*='challenges.cloudflare.com'], .g-recaptcha, iframe[src*='recaptcha'], .h-captcha, iframe[src*='hcaptcha.com'], #px-captcha"),
		contentType: document.contentType || "",
	};
})()`;

async function snapshotPage(client: CdpClient): Promise<PageSnapshot> {
	const raw = await client.evaluate<Partial<PageSnapshot>>(SNAPSHOT_EXPRESSION);
	return {
		title: typeof raw?.title === "string" ? raw.title : "",
		href: typeof raw?.href === "string" ? raw.href : "",
		readyState: typeof raw?.readyState === "string" ? raw.readyState : "",
		text: typeof raw?.text === "string" ? raw.text : "",
		html: typeof raw?.html === "string" ? raw.html : "",
		widget: raw?.widget === true,
		contentType: typeof raw?.contentType === "string" ? raw.contentType : "",
	};
}

function visibleTextLength(html: string): number {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim().length;
}

// A login/comment widget embedded in a long article is not a wall; hard WAF
// interstitial markers always count, while widget/weak cues require short text.
function isChallenge(snapshot: PageSnapshot): boolean {
	if (CHALLENGE_TITLE.test(snapshot.title) || CHALLENGE_TEXT.test(snapshot.title) || CHALLENGE_TEXT.test(snapshot.text)) return true;
	if (STRONG_CHALLENGE_HTML.test(snapshot.html)) return true;
	const shortPage = snapshot.text.trim().length < SMALL_CHALLENGE_TEXT_CHARS;
	if (!shortPage) return false;
	return snapshot.widget || WEAK_CHALLENGE_HTML.test(snapshot.html) || (snapshot.html.length < 30_000 && /\brecaptcha\b/i.test(snapshot.html));
}

export function isChallengeHtml(html: string): boolean {
	if (!html) return false;
	if (CHALLENGE_TEXT.test(html) || STRONG_CHALLENGE_HTML.test(html)) return true;
	const shortPage = visibleTextLength(html) < SMALL_CHALLENGE_TEXT_CHARS;
	if (!shortPage) return false;
	return WEAK_CHALLENGE_HTML.test(html) || (html.length < 30_000 && /\brecaptcha\b/i.test(html));
}

type RenderedDom = { html: string; contentType: string; status: number };

function isUsableHtml(html: string): boolean {
	return !isChallengeHtml(html) && visibleTextLength(html) >= MIN_HTML_TEXT_CHARS;
}

function htmlOutcome(candidate: RenderedDom, finalUrl: string): BrowserFetchOutcome {
	return {
		ok: true,
		kind: "html",
		html: candidate.html,
		status: candidate.status,
		finalUrl,
		contentType: candidate.contentType,
		challengePassed: false,
	};
}

export function isOkHttpStatus(status: number): boolean {
	return status >= 200 && status < 300;
}

async function readRenderedDom(client: CdpClient): Promise<RenderedDom | null> {
	const expression = `(() => {
		const root = document.documentElement;
		const html = root ? root.outerHTML : "";
		const nav = performance.getEntriesByType("navigation")[0];
		return {
			html: html && html.length <= ${MAX_RENDERED_HTML_BYTES} ? html : "",
			contentType: document.contentType || "",
			pdfViewer: !!(root && root.querySelector("embed[type='application/pdf'], embed#plugin")),
			status: nav && typeof nav.responseStatus === "number" && nav.responseStatus >= 100 ? nav.responseStatus : 0,
		};
	})()`;
	const raw = await client.evaluate<Partial<RenderedDom> & { pdfViewer?: boolean }>(expression);
	const html = typeof raw?.html === "string" ? raw.html : "";
	const contentType = typeof raw?.contentType === "string" ? raw.contentType : "";
	if (!html || Buffer.byteLength(html, "utf8") > MAX_RENDERED_HTML_BYTES || raw?.pdfViewer === true || /pdf/i.test(contentType)) {
		return null;
	}
	const rawStatus = typeof raw?.status === "number" && raw.status >= 100 ? raw.status : 0;
	if (rawStatus >= 100 && !isOkHttpStatus(rawStatus)) return null;
	const status = rawStatus >= 100 ? rawStatus : 200;
	return { html, contentType: contentType || "text/html", status };
}

type InPagePdfResult =
	| { ok: true; bytes: Uint8Array; status: number; finalUrl: string; contentType: string }
	| { ok: false; reason: string; challengeDetected?: boolean; html?: string; status?: number; finalUrl?: string; contentType?: string };

export function buildInPagePdfExpression(pdfUrl: string, maxBytes: number): string {
	// Keep single-message CDP base64 JSON strictly below V8's max string length (~512 MiB).
	const safeMax = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
	const limit = Math.max(0, Math.min(safeMax, MAX_IN_PAGE_PDF_BYTES));
	return `(async () => {
		try {
			const limit = ${limit};
			const HTML_BODY_LIMIT = ${MAX_IN_PAGE_HTML_BYTES};
			const response = await fetch(${JSON.stringify(pdfUrl)}, { credentials: "include", cache: "no-store", redirect: "follow" });
			if (!response.ok) return { ok: false, error: "HTTP " + response.status };
			const rawLength = response.headers.get("content-length");
			const length = rawLength !== null && rawLength.trim() !== "" ? Number(rawLength) : Number.NaN;
			if (Number.isFinite(length) && length > limit) {
				try { await response.body?.cancel(); } catch {}
				return { ok: false, error: "too_large" };
			}
			const isPdfMagic = (buf) => buf.length >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d;
			const htmlBody = (chunks, kept) => {
				const merged = new Uint8Array(kept);
				let offset = 0;
				for (const chunk of chunks) {
					const take = Math.min(chunk.byteLength, kept - offset);
					if (take <= 0) break;
					merged.set(chunk.subarray(0, take), offset);
					offset += take;
				}
				return {
					ok: false, error: "not_pdf",
					html: new TextDecoder().decode(merged),
					status: response.status,
					url: response.url,
					contentType: response.headers.get("content-type") || "text/html",
				};
			};
			let bytes;
			if (response.body && typeof response.body.getReader === "function") {
				const reader = response.body.getReader();
				const chunks = [];
				const head = new Uint8Array(5);
				let headLen = 0;
				let total = 0;
				let kept = 0;
				let notPdf = false;
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value || value.byteLength === 0) continue;
					total += value.byteLength;
					if (!notPdf && total > limit) {
						try { await reader.cancel(); } catch {}
						return { ok: false, error: "too_large" };
					}
					if (!notPdf && headLen < 5) {
						const take = Math.min(5 - headLen, value.byteLength);
						head.set(value.subarray(0, take), headLen);
						headLen += take;
						if (headLen === 5 && !isPdfMagic(head)) notPdf = true;
					}
					if (notPdf) {
						if (kept + value.byteLength > HTML_BODY_LIMIT) {
							try { await reader.cancel(); } catch {}
							break;
						}
						kept += value.byteLength;
					}
					chunks.push(value);
				}
				if (notPdf) return htmlBody(chunks, kept);
				if (total < 5 || !isPdfMagic(head)) return { ok: false, error: "not_pdf" };
				bytes = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.byteLength;
				}
			} else {
				if (!Number.isFinite(length) || length < 0 || length > limit) return { ok: false, error: "too_large" };
				const buffer = await response.arrayBuffer();
				if (buffer.byteLength > limit) return { ok: false, error: "too_large" };
				bytes = new Uint8Array(buffer);
				if (!isPdfMagic(bytes)) {
					return { ok: false, error: "not_pdf", html: new TextDecoder().decode(bytes.subarray(0, HTML_BODY_LIMIT)), status: response.status, url: response.url, contentType: response.headers.get("content-type") || "text/html" };
				}
			}
			const STEP = 49152;
			const parts = [];
			for (let i = 0; i < bytes.length; i += STEP) {
				const slice = bytes.subarray(i, Math.min(i + STEP, bytes.length));
				let binary = "";
				for (let j = 0; j < slice.length; j += 8192) {
					binary += String.fromCharCode.apply(null, slice.subarray(j, j + 8192));
				}
				parts.push(btoa(binary));
			}
			return {
				ok: true,
				base64: parts.join(""),
				size: bytes.length,
				status: response.status,
				url: response.url,
				contentType: response.headers.get("content-type") || "application/pdf",
			};
		} catch (err) {
			const msg = err && typeof err === "object" && "message" in err ? String(err.message) : String(err || "");
			if (err instanceof RangeError || /string length|allocation|out of memory|too large/i.test(msg)) {
				return { ok: false, error: "too_large" };
			}
			if (err instanceof TypeError) return { ok: false, error: "cors" };
			return { ok: false, error: msg || "fetch_error" };
		}
	})()`;
}

/**
 * Fetches a benign non-gated PDF within the target origin's browser context and
 * returns the verified bytes as base64. Immediately aborts with `challengeDetected`
 * if any WAF/CAPTCHA wall appears on load. Always resets the tab to `about:blank`.
 */
async function tryInPagePdf(
	client: CdpClient,
	pdfUrl: string,
	validate: ValidateUrl,
	deadline: number,
	signal: AbortSignal,
	maxBytes: number,
): Promise<InPagePdfResult> {
	let target: URL;
	try {
		target = new URL(pdfUrl);
	} catch {
		return { ok: false, reason: "URL geçersiz" };
	}
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		return { ok: false, reason: "URL HTTP(S) değil" };
	}
	const originUrl = new URL("/", target.origin).toString();
	const originCheck = await validate(originUrl);
	if (!originCheck.ok) return { ok: false, reason: `kök sayfa SSRF: ${originCheck.reason}` };
	try {
		const nav = await client.send("Page.navigate", { url: originUrl });
		const navError = typeof nav.errorText === "string" ? nav.errorText : "";
		if (navError && navError !== "net::ERR_ABORTED") return { ok: false, reason: `sayfa açma hatası: ${navError}` };
		await sleepAbortable(1_500, signal, deadline);
		const snapshot = await snapshotPage(client);
		if (isChallenge(snapshot)) {
			return { ok: false, reason: CHALLENGE_FAIL_FAST_REASON, challengeDetected: true };
		}
		const expression = buildInPagePdfExpression(pdfUrl, maxBytes);
		const raw = await client.evaluate<{
			ok?: boolean;
			base64?: string;
			status?: number;
			url?: string;
			contentType?: string;
			error?: string;
			html?: string;
		}>(expression, { awaitPromise: true });
		if (raw?.ok !== true || typeof raw.base64 !== "string") {
			const reason = typeof raw?.error === "string" && raw.error ? raw.error : "fetch_error";
			if (reason === "not_pdf" && typeof raw?.html === "string" && raw.html.trim().length > 0) {
				if (isChallengeHtml(raw.html)) {
					return { ok: false, reason: CHALLENGE_FAIL_FAST_REASON, challengeDetected: true };
				}
				const htmlUrl = typeof raw.url === "string" && /^https?:/i.test(raw.url) ? raw.url : pdfUrl;
				const htmlCheck = await validate(htmlUrl);
				if (!htmlCheck.ok) return { ok: false, reason: `indirme SSRF: ${htmlCheck.reason}` };
				return {
					ok: false,
					reason,
					html: raw.html,
					status: typeof raw.status === "number" ? raw.status : 200,
					finalUrl: htmlUrl,
					contentType: typeof raw.contentType === "string" && raw.contentType ? raw.contentType : "text/html",
				};
			}
			return { ok: false, reason };
		}
		const decoded = Buffer.from(raw.base64, "base64");
		const bytes = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
		if (bytes.byteLength === 0) return { ok: false, reason: "boş yanıt" };
		if (bytes.byteLength > maxBytes) return { ok: false, reason: "too_large" };
		if (!hasPdfMagicBytes(bytes)) return { ok: false, reason: "not_pdf" };
		const finalUrl = typeof raw.url === "string" && /^https?:/i.test(raw.url) ? raw.url : pdfUrl;
		const finalCheck = await validate(finalUrl);
		if (!finalCheck.ok) return { ok: false, reason: `indirme SSRF: ${finalCheck.reason}` };
		return {
			ok: true,
			bytes,
			status: typeof raw.status === "number" ? raw.status : 200,
			finalUrl,
			contentType: typeof raw.contentType === "string" && raw.contentType ? raw.contentType : "application/pdf",
		};
	} catch (error) {
		if (error instanceof BrowserAbortError || signal.aborted) throw error;
		return { ok: false, reason: error instanceof Error ? error.message : "tarayıcı içi indirme hatası" };
	} finally {
		await navigateBlankBounded(client);
	}
}

function ssrfFailure(reason: string, finalUrl?: string): BrowserFetchOutcome {
	return {
		ok: false,
		reason: `Yönlendirme sonrası SSRF engeli (${reason})`,
		challengeDetected: false,
		...(finalUrl ? { finalUrl } : {}),
	};
}

function cookieHeader(cookies: unknown): string {
	if (!Array.isArray(cookies)) return "";
	const pairs: string[] = [];
	for (const item of cookies) {
		if (!item || typeof item !== "object") continue;
		const cookie = item as { name?: unknown; value?: unknown };
		if (typeof cookie.name !== "string" || typeof cookie.value !== "string") continue;
		if (!cookie.name) continue;
		pairs.push(`${cookie.name}=${cookie.value}`);
	}
	return pairs.join("; ");
}

function abortedOutcome(): BrowserFetchOutcome {
	return { ok: false, reason: "İstek iptal edildi.", challengeDetected: false };
}

async function runBrowserFetch(url: string, options: BrowserFetchOptions): Promise<BrowserFetchOutcome> {
	if (options.signal?.aborted) return abortedOutcome();
	if (!fetchBrowserEnabled()) {
		return {
			ok: false,
			reason: "Tarayıcı tabanlı indirme kapalı (etkinleştirmek için KATIP_FETCH_BROWSER=1 ayarlayın).",
			challengeDetected: false,
		};
	}
	const validate = options.validateUrl ?? validateFallbackUrl;
	const timeoutMs = options.timeoutMs ?? parseFetchBrowserTimeoutMs(readDatabaseEnv("KATIP_FETCH_BROWSER_TIMEOUT_MS"));
	const maxBytes = options.maxBytes ?? fetchBrowserMaxPdfBytes();
	const deadline = Date.now() + timeoutMs;
	const controller = new AbortController();
	let timedOut = false;
	let challengeObserved = false;
	let client: CdpClient | undefined;
	let rawClient: CdpClient | undefined;
	let guard: RequestGuard | undefined;
	let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	timer.unref?.();
	const onExternalAbort = (): void => controller.abort();
	options.signal?.addEventListener("abort", onExternalAbort, { once: true });
	const signal = controller.signal;
	// Reject in-flight CDP calls without closing the socket so stopLoading and about:blank teardown can run.
	const abortClient = (): void => {
		if (!rawClient || rawClient.isClosed()) return;
		if (rawClient.abortPending) rawClient.abortPending(new BrowserAbortError());
		else rawClient.close();
		forceCloseTimer = setTimeout(() => {
			try {
				if (rawClient && !rawClient.isClosed()) rawClient.close();
			} catch {}
		}, ABORT_TEARDOWN_FORCE_MS);
		forceCloseTimer.unref?.();
	};
	signal.addEventListener("abort", abortClient, { once: true });

	try {
		const initialCheck = await validate(url);
		if (!initialCheck.ok) return { ok: false, reason: initialCheck.reason, challengeDetected: false };

		const port = await ensureBrowserSession({ signal, deadline });
		const wsUrl = await waitForBrowserTarget(port, deadline, signal);
		rawClient = await connectCdp(wsUrl, { signal, deadline, expectedPort: port });
		const socketClient = rawClient;
		client = {
			...socketClient,
			send: (method, params, sid) => (signal.aborted ? Promise.reject(new BrowserAbortError()) : socketClient.send(method, params, sid)),
			evaluate: (expr, opts) => (signal.aborted ? Promise.reject(new BrowserAbortError()) : socketClient.evaluate(expr, opts)),
		};
		if (signal.aborted) throw new BrowserAbortError();
		await client.send("Page.enable");
		await client.send("Runtime.enable");
		await client.send("Network.enable");
		await client.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(async () => {
			if (signal.aborted) throw new BrowserAbortError();
			await client?.send("Page.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
		});
		if (signal.aborted) throw new BrowserAbortError();
		guard = await installRequestGuard(rawClient, validate);

		const navigation = await client.send("Page.navigate", { url: initialCheck.url.toString() });
		const navigationError = typeof navigation.errorText === "string" ? navigation.errorText : "";
		const downloadNavigation = navigation.isDownload === true || navigationError === "net::ERR_ABORTED";
		if (navigationError && !downloadNavigation) {
			if (guard.blockedHosts.length > 0) return ssrfFailure(guard.blockedHosts[0], initialCheck.url.toString());
			return { ok: false, reason: `Tarayıcı ${url} adresini açamadı: ${navigationError}`, challengeDetected: false };
		}
		if (!downloadNavigation) await sleepAbortable(1_500, signal, deadline);

		const snapshot = downloadNavigation
			? { title: "", href: "", readyState: "complete", text: "", html: "", widget: false, contentType: "" }
			: await snapshotPage(client);
		if (!downloadNavigation && isChallenge(snapshot)) {
			challengeObserved = true;
			return {
				ok: false,
				reason: CHALLENGE_FAIL_FAST_REASON,
				finalUrl: snapshot.href || undefined,
				challengeDetected: true,
			};
		}

		// A download response (Content-Disposition: attachment) leaves the tab on
		// about:blank; keep the requested URL rather than failing URL validation.
		const finalUrl = /^https?:/i.test(snapshot.href) ? snapshot.href : initialCheck.url.toString();
		const finalCheck = await validate(finalUrl);
		if (!finalCheck.ok) return ssrfFailure(finalCheck.reason, finalUrl);

		let renderedCandidate: RenderedDom | undefined;
		if (!downloadNavigation) {
			const candidate = await readRenderedDom(client);
			if (candidate) {
				if (isChallengeHtml(candidate.html)) {
					challengeObserved = true;
					return { ok: false, reason: CHALLENGE_FAIL_FAST_REASON, finalUrl, challengeDetected: true };
				}
				renderedCandidate = candidate;
			}
		}

		let inPageFailure: string | undefined;
		let inPageAttempted = false;
		const attemptInPage = async (): Promise<BrowserFetchOutcome | undefined> => {
			if (inPageAttempted) return undefined;
			inPageAttempted = true;
			const inPage = await tryInPagePdf(client!, finalUrl, validate, deadline, signal, maxBytes);
			if (inPage.ok) {
				return {
					ok: true,
					kind: "pdf",
					bytes: inPage.bytes,
					status: inPage.status,
					finalUrl: inPage.finalUrl,
					contentType: inPage.contentType,
					challengePassed: false,
				};
			}
			if (inPage.challengeDetected) {
				challengeObserved = true;
				return { ok: false, reason: inPage.reason, finalUrl, challengeDetected: true };
			}
			inPageFailure = inPage.reason;
			if (inPage.html && isUsableHtml(inPage.html)) {
				return htmlOutcome(
					{ html: inPage.html, status: inPage.status ?? 200, contentType: inPage.contentType ?? "text/html" },
					inPage.finalUrl ?? finalUrl,
				);
			}
			return undefined;
		};
		const browserLooksPdf = /pdf/i.test(snapshot.contentType) || /\.pdf(?:[?#]|$)/i.test(finalUrl);

		const cookies = await client.send("Network.getCookies", { urls: [finalUrl] });
		const cookie = cookieHeader(cookies.cookies);
		const browserUserAgent = await client.evaluate<string>("navigator.userAgent");
		const userAgent = typeof browserUserAgent === "string" && browserUserAgent ? browserUserAgent : "";
		const headers: Record<string, string> = { "accept-language": ACCEPT_LANGUAGE };
		if (cookie) headers.cookie = cookie;
		const cookieScopeHost = new URL(finalUrl).hostname;

		const remaining = (): number => Math.max(1_000, Math.min(timeoutMs, deadline - Date.now()));
		const pdfResult = await fetchPdfByMagicBytes(finalUrl, {
			fetchApi: fetch,
			userAgent,
			timeoutMs: remaining(),
			validateUrl: validate,
			signal,
			maxBytes,
			headers,
			cookieScopeHost,
		});
		if (signal.aborted) throw new BrowserAbortError();
		if (!pdfResult.ok && pdfResult.ssrfReason) return ssrfFailure(pdfResult.ssrfReason, finalUrl);
		if (pdfResult.ok) {
			const downloadedCheck = await validate(pdfResult.finalUrl);
			if (!downloadedCheck.ok) return ssrfFailure(downloadedCheck.reason, pdfResult.finalUrl);
			return {
				ok: true,
				kind: "pdf",
				bytes: pdfResult.bytes,
				status: pdfResult.status,
				finalUrl: pdfResult.finalUrl,
				contentType: pdfResult.contentType,
				challengePassed: false,
			};
		}

		if (!inPageAttempted && browserLooksPdf) {
			const outcome = await attemptInPage();
			if (outcome) return outcome;
		}

		const htmlResult = await fetchNormalizedHtmlPage(finalUrl, {
			fetchApi: fetch,
			userAgent,
			timeoutMs: remaining(),
			validateUrl: validate,
			signal,
			headers,
			cookieScopeHost,
		});
		if (signal.aborted) throw new BrowserAbortError();
		if (!htmlResult.ok) {
			if (htmlResult.ssrfReason) return ssrfFailure(htmlResult.ssrfReason, finalUrl);
			if (renderedCandidate && isUsableHtml(renderedCandidate.html)) return htmlOutcome(renderedCandidate, finalUrl);
			const detail = htmlResult.reason ?? pdfResult.reason ?? "bilinmeyen içerik";
			const prefix = inPageFailure ? `tarayıcı içi PDF: ${inPageFailure}; ` : "";
			return {
				ok: false,
				reason: `İçerik indirilemedi (${prefix}PDF: ${pdfResult.reason ?? "bilinmiyor"}; HTML: ${detail}).`,
				finalUrl,
				challengeDetected: false,
			};
		}
		if (isChallengeHtml(htmlResult.body)) {
			challengeObserved = true;
			return {
				ok: false,
				reason: CHALLENGE_FAIL_FAST_REASON,
				finalUrl: htmlResult.finalUrl,
				challengeDetected: true,
			};
		}
		const htmlCheck = await validate(htmlResult.finalUrl);
		if (!htmlCheck.ok) return ssrfFailure(htmlCheck.reason, htmlResult.finalUrl);
		if (!isOkHttpStatus(htmlResult.status)) {
			if (renderedCandidate && isUsableHtml(renderedCandidate.html)) return htmlOutcome(renderedCandidate, finalUrl);
			return {
				ok: false,
				reason: `HTTP ${htmlResult.status} döndü.`,
				finalUrl: htmlResult.finalUrl,
				challengeDetected: false,
			};
		}
		const nodeCandidate: RenderedDom = {
			html: htmlResult.body,
			status: htmlResult.status,
			contentType: htmlResult.contentType,
		};
		const nodeText = visibleTextLength(nodeCandidate.html);
		const nodeUsable = nodeText >= MIN_HTML_TEXT_CHARS;
		const renderedUsable = renderedCandidate ? isUsableHtml(renderedCandidate.html) : false;
		if (renderedUsable && renderedCandidate && (!nodeUsable || visibleTextLength(renderedCandidate.html) > nodeText)) {
			return htmlOutcome(renderedCandidate, finalUrl);
		}
		if (nodeUsable) return htmlOutcome(nodeCandidate, htmlResult.finalUrl);
		if (renderedUsable && renderedCandidate) return htmlOutcome(renderedCandidate, finalUrl);
		return {
			ok: false,
			reason: "İçerik kabuğu döndü (görünür metin çok kısa).",
			finalUrl: htmlResult.finalUrl,
			challengeDetected: false,
		};
	} catch (error) {
		if (error instanceof BrowserAbortError || signal.aborted) {
			await stopLoadingBounded(rawClient);
			return {
				ok: false,
				reason: timedOut ? "Tarayıcı isteği zaman aşımına uğradı." : "İstek iptal edildi.",
				challengeDetected: challengeObserved,
			};
		}
		return {
			ok: false,
			reason: error instanceof Error ? error.message : String(error),
			challengeDetected: challengeObserved,
		};
	} finally {
		clearTimeout(timer);
		if (forceCloseTimer !== undefined) clearTimeout(forceCloseTimer);
		options.signal?.removeEventListener("abort", onExternalAbort);
		signal.removeEventListener("abort", abortClient);
		await navigateBlankBounded(rawClient);
		if (guard) await bounded(guard.close(), 1_000);
		try {
			rawClient?.close();
		} catch {}
	}
}

let queue: Promise<unknown> = Promise.resolve();

/** Serializes optional browser calls across the single CDP session/profile. */
export async function fetchViaRealBrowser(url: string, options: BrowserFetchOptions = {}): Promise<BrowserFetchOutcome> {
	if (options.signal?.aborted) return abortedOutcome();
	const run = queue.catch(() => {}).then(() => {
		if (options.signal?.aborted) return abortedOutcome();
		beginBrowserCall();
		const failure = (error: unknown): BrowserFetchOutcome => ({
			ok: false,
			reason: error instanceof Error ? error.message : String(error),
			challengeDetected: false,
		});
		return runBrowserFetch(url, options)
			.catch(failure)
			.finally(() => {
				endBrowserCall();
			});
	});
	queue = run.catch(() => {});
	return run;
}

export async function closeFetchBrowser(): Promise<void> {
	await closeBrowserSession();
}
