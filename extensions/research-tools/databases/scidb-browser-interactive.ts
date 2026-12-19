// Interactive DDoS-Guard clearance for SciDB. Opens a visible Chrome window on the
// shared profile and waits for the human to finish the check; it never clicks,
// solves, or injects tokens, and it only reads the session cookies afterwards.
import { readDatabaseEnv } from "./database-env.js";
import { validateFallbackUrl } from "./fetch-content-helpers.js";
import {
	isScidbBrowserChallenge, isScidbManualCheckPage, scidbNavigationFailure, scidbNavigationRetryable,
} from "./scidb-browser-detect.js";
import {
	beginSciDbBrowserCall, type CdpSocket, closeScidbBrowser, currentPage, debugSciDbBrowser,
	endSciDbBrowserCall, enqueueBrowserTask, ensureSession, isDisconnectError, openSocket, type PageSnapshot,
	SCIDB_ERROR_PAGE_RETRY_DELAYS_MS, setSciDbReadyHost, sleepAbortable,
} from "./scidb-browser.js";

export type SciDbInteractiveClearanceResult =
	| { cleared: true; url: string; cookieNames: string[] }
	| { cleared: false; reason: string; disconnected?: boolean };

// On by default; `KATIP_SCIDB_INTERACTIVE=0|false|off|no` restores the old fail-fast
// `manualCheckRequired` error instead of opening a window.
export function scidbInteractiveClearanceEnabled(): boolean {
	const raw = readDatabaseEnv("KATIP_SCIDB_INTERACTIVE")?.trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

const INTERACTIVE_CLEARANCE_TIMEOUT_MS = 180_000;
const INTERACTIVE_CLEARANCE_TIMEOUT_MIN_MS = 30_000;
const INTERACTIVE_CLEARANCE_TIMEOUT_MAX_MS = 600_000;
const INTERACTIVE_POLL_MS = 1_000;
const INTERACTIVE_NAV_RETRIES = 3;
const INTERACTIVE_RENAVIGATE_MS = 3_000;

export function scidbInteractiveClearanceTimeoutMs(): number {
	const raw = readDatabaseEnv("KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS")?.trim();
	if (!raw) return INTERACTIVE_CLEARANCE_TIMEOUT_MS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed)) return INTERACTIVE_CLEARANCE_TIMEOUT_MS;
	return Math.min(INTERACTIVE_CLEARANCE_TIMEOUT_MAX_MS, Math.max(INTERACTIVE_CLEARANCE_TIMEOUT_MIN_MS, parsed));
}

let capturedCookieHeader: string | undefined;
let capturedCookieNames: string[] = [];
let interactiveAttempted = false;
let interactiveInFlight: Promise<SciDbInteractiveClearanceResult> | undefined;

export function getSciDbCapturedCookieHeader(): string | undefined {
	return capturedCookieHeader;
}

export function clearSciDbCapturedCookie(): void {
	capturedCookieHeader = undefined;
	capturedCookieNames = [];
}

// Test seam: seed the captured header without launching Chrome.
export function setSciDbCapturedCookieHeaderForTests(header?: string): void {
	capturedCookieHeader = header;
}

export function resetSciDbInteractiveClearanceForTests(): void {
	interactiveAttempted = false;
	interactiveInFlight = undefined;
	clearSciDbCapturedCookie();
}

// Never log cookie values: they are live SciDB session cookies.
async function captureSciDbCookies(socket: CdpSocket): Promise<string[]> {
	const result = (await socket.send("Network.getAllCookies")) as {
		cookies?: Array<{ domain?: unknown; name?: unknown; value?: unknown }>;
	};
	const cookies = Array.isArray(result.cookies) ? result.cookies : [];
	const pairs: string[] = [];
	const names: string[] = [];
	for (const cookie of cookies) {
		if (typeof cookie?.domain !== "string" || !cookie.domain.includes("annas-archive")) continue;
		if (typeof cookie.name !== "string" || !cookie.name || typeof cookie.value !== "string") continue;
		pairs.push(`${cookie.name}=${cookie.value}`);
		names.push(cookie.name);
	}
	if (pairs.length > 0) {
		capturedCookieHeader = pairs.join("; ");
		capturedCookieNames = names;
	}
	return names;
}

// A cleared page must be a real record page on the expected host: not a browser
// error, not blank, not the manual check, and not DDoS-Guard's JS challenge.
export function isSciDbInteractiveClearancePage(page: PageSnapshot, expectHost: string): boolean {
	const { href, size, sample, title } = page;
	const onErrorPage = href.startsWith("chrome-error://");
	const onBlankPage = href === "about:blank" || href.startsWith("about:blank");
	if (onErrorPage || onBlankPage || !href.includes(expectHost) || size <= 4000) return false;
	return !isScidbManualCheckPage(200, sample ?? "", title) && !isScidbBrowserChallenge(200, sample ?? "");
}

async function navigateInteractive(socket: CdpSocket, url: string, signal?: AbortSignal): Promise<void> {
	for (let attempt = 0; attempt <= INTERACTIVE_NAV_RETRIES; attempt += 1) {
		if (signal?.aborted) throw new Error("iptal edildi");
		const urlCheck = await validateFallbackUrl(url);
		if (!urlCheck.ok) throw new Error(`güvensiz adres: ${urlCheck.reason}`);
		const response = await socket.send("Page.navigate", { url: urlCheck.url.toString() });
		const failure = scidbNavigationFailure(typeof response.errorText === "string" ? response.errorText : undefined);
		if (!failure) return;
		if (!scidbNavigationRetryable(failure) || attempt >= INTERACTIVE_NAV_RETRIES) {
			debugSciDbBrowser(`etkileşimli gezinme başarısız: ${failure}`);
			return;
		}
		const delay = SCIDB_ERROR_PAGE_RETRY_DELAYS_MS[Math.min(attempt, SCIDB_ERROR_PAGE_RETRY_DELAYS_MS.length - 1)]!;
		debugSciDbBrowser(`etkileşimli gezinme ${failure}; yeniden deneniyor (${attempt + 1}/${INTERACTIVE_NAV_RETRIES})`);
		await sleepAbortable(delay, signal);
	}
}

async function runInteractiveClearance(
	url: string,
	options: { timeoutMs: number; signal?: AbortSignal; onPrompt: (message: string) => void },
): Promise<SciDbInteractiveClearanceResult> {
	const signal = options.signal;
	if (signal?.aborted) return { cleared: false, reason: "iptal edildi" };
	if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
		return { cleared: false, reason: "görüntü oturumu yok" };
	}
	const urlCheck = await validateFallbackUrl(url);
	if (!urlCheck.ok) return { cleared: false, reason: `güvensiz adres: ${urlCheck.reason}` };
	const safeUrl = urlCheck.url.toString();
	const expectHost = urlCheck.url.host;
	let socket: CdpSocket | undefined;
	let onAbort: (() => void) | undefined;
	try {
		// The headless instance holds the profile, so it must be gone before the visible one starts.
		await closeScidbBrowser();
		if (signal?.aborted) return { cleared: false, reason: "iptal edildi" };
		const { port } = await ensureSession({ headless: false, visible: true, forceNew: true }, signal);
		socket = await openSocket(port, expectHost, signal);
		onAbort = () => socket?.close();
		signal?.addEventListener("abort", onAbort, { once: true });
		await navigateInteractive(socket, safeUrl, signal);
		options.onPrompt(
			`SciDB: DDoS-Guard/Turnstile doğrulaması veya ağ/ISS engeli algılandı. Açılan Chrome penceresinde sayfayı açın; doğrulama istiyorsa tamamlayın. Sayfa ERR_CONNECTION_RESET/ERR_TIMED_OUT gösteriyorsa sistem geneli VPN/proxy açıp sayfayı yenileyin. Kontrol otomatik algılanınca devam edilecek; en fazla ${Math.round(options.timeoutMs / 1000)} sn bekleniyor.`,
		);
		const deadline = Date.now() + options.timeoutMs;
		let lastNavigationAt = Date.now();
		while (Date.now() < deadline) {
			if (signal?.aborted) return { cleared: false, reason: "iptal edildi" };
			await sleepAbortable(Math.min(INTERACTIVE_POLL_MS, Math.max(1, deadline - Date.now())), signal);
			let page: PageSnapshot;
			try {
				page = await currentPage(socket);
			} catch (error) {
				if (isDisconnectError(error, socket)) return { cleared: false, reason: "tarayıcı kapandı", disconnected: true };
				return { cleared: false, reason: error instanceof Error ? error.message : String(error) };
			}
			if (isSciDbInteractiveClearancePage(page, expectHost)) {
				const cookieNames = await captureSciDbCookies(socket);
				setSciDbReadyHost(expectHost);
				debugSciDbBrowser(`etkileşimli doğrulama tamamlandı (${cookieNames.length} çerez)`);
				return { cleared: true, url: page.href || safeUrl, cookieNames };
			}
			const onErrorPage = page.href.startsWith("chrome-error://");
			const onBlankPage = page.href === "about:blank" || page.href.startsWith("about:blank");
			if ((onErrorPage || onBlankPage) && Date.now() - lastNavigationAt >= INTERACTIVE_RENAVIGATE_MS) {
				lastNavigationAt = Date.now();
				try {
					const retryCheck = await validateFallbackUrl(safeUrl);
					if (!retryCheck.ok) return { cleared: false, reason: `güvensiz adres: ${retryCheck.reason}` };
					await socket.send("Page.navigate", { url: retryCheck.url.toString() });
				} catch (error) {
					if (isDisconnectError(error, socket)) return { cleared: false, reason: "tarayıcı kapandı", disconnected: true };
				}
			}
		}
		return { cleared: false, reason: "zaman aşımı" };
	} catch (error) {
		if (signal?.aborted) return { cleared: false, reason: "iptal edildi" };
		if (socket && isDisconnectError(error, socket)) return { cleared: false, reason: "tarayıcı kapandı", disconnected: true };
		return { cleared: false, reason: error instanceof Error ? error.message : String(error) };
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		socket?.close();
	}
}

export async function openSciDbInteractiveClearance(
	url: string,
	options: { timeoutMs?: number; signal?: AbortSignal; onPrompt?: (message: string) => void } = {},
): Promise<SciDbInteractiveClearanceResult> {
	if (!scidbInteractiveClearanceEnabled()) {
		return { cleared: false, reason: "etkileşimli doğrulama kapalı (KATIP_SCIDB_INTERACTIVE=0)" };
	}
	const externalSignal = options.signal;
	if (externalSignal?.aborted) return { cleared: false, reason: "iptal edildi" };
	if (interactiveInFlight) return interactiveInFlight;
	if (interactiveAttempted) {
		return capturedCookieHeader
			? { cleared: true, url, cookieNames: [...capturedCookieNames] }
			: { cleared: false, reason: "etkileşimli doğrulama bu süreçte zaten denendi" };
	}
	interactiveAttempted = true;
	const timeoutMs = options.timeoutMs ?? scidbInteractiveClearanceTimeoutMs();
	const onPrompt = options.onPrompt ?? ((message: string) => console.error(message));
	const run = (async () => {
		const callAbort = new AbortController();
		const onExternalAbort = () => callAbort.abort();
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
		beginSciDbBrowserCall();
		try {
			return await enqueueBrowserTask(() => runInteractiveClearance(url, { timeoutMs, signal: callAbort.signal, onPrompt }));
		} finally {
			externalSignal?.removeEventListener("abort", onExternalAbort);
			endSciDbBrowserCall();
		}
	})();
	const tracked = run.finally(() => { if (interactiveInFlight === tracked) interactiveInFlight = undefined; });
	interactiveInFlight = tracked;
	return tracked;
}
