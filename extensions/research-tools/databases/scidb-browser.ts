// CDP browser helper for SciDB pages, on by default (`KATIP_SCIDB_BROWSER=0|false|off|no`
// disables it). Waits out DDoS-Guard's JS challenge and never clicks or solves tokens:
// a manual CAPTCHA opens a visible window (`KATIP_SCIDB_INTERACTIVE=0` restores fail-fast).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { resolveChromeExecutablePath } from "../../../dist/config/fetch-browser-env.js";
import { getKatipStateDir } from "../../../dist/config/paths.js";
import { readDatabaseEnv } from "./database-env.js";
import { validateFallbackUrl } from "./fetch-content-helpers.js";
import {
	CHALLENGE_TITLE, isScidbBrowserChallenge, isScidbManualCheckPage, scidbNavigationFailure, scidbNavigationRetryable,
} from "./scidb-browser-detect.js";
import {
	type CdpSocket, connectScidbCdp, denyScidbDownloads, installScidbRequestGuard, isValidatedPortAlive,
	type OpenSocketOptions, parseDevToolsActivePort, readValidatedBrowserWsUrl, ScidbBrowserError,
	type ScidbUrlValidator, validateScidbCdpWebSocketUrl,
} from "./scidb-browser-guards.js";
import { registerScidbBrowserCloser } from "./scidb-browser-lifecycle.js";

export { isScidbBrowserChallenge, isScidbManualCheckPage, scidbNavigationFailure, scidbNavigationRetryable } from "./scidb-browser-detect.js";
export {
	type CdpSocket, denyScidbDownloads, installScidbRequestGuard, type OpenSocketOptions, ScidbBrowserError,
	type ScidbUrlValidator, validateScidbCdpWebSocketUrl,
} from "./scidb-browser-guards.js";
export * from "./scidb-browser-interactive.js";

export type ScidbBrowserPage = { body: string; status: number; url: string };

const READY_BUDGET_MS = 12_000, CALL_TIMEOUT_MS = 45_000, LAUNCH_BUDGET_MS = 20_000;
const GRACEFUL_CLOSE_BUDGET_MS = 2_000, POLL_MS = 400;
const CHALLENGE_BODY_SCAN_CHARS = 8_192, CHALLENGE_FULL_BODY_MAX_CHARS = 32_768;
export const SCIDB_NETWORK_ERROR_BUDGET_MS = 30_000;
export const SCIDB_BROWSER_IDLE_CLOSE_MS = 15_000;
export const SCIDB_MAX_ERROR_PAGE_RELOADS = 10;
export const SCIDB_ERROR_PAGE_RETRY_DELAYS_MS = [400, 600, 900, 1200, 1500, 1800, 2200, 2600, 3000, 3400] as const;
export const SCIDB_INPAGE_FETCH_RETRIES = 2;

// KATIP_SCIDB_BROWSER_DEBUG=1 prints stage timings on stderr; the site changes its
// challenge duration, and a silent 40-second wait is impossible to diagnose.
const debug = (...parts: unknown[]): void => {
	if (readDatabaseEnv("KATIP_SCIDB_BROWSER_DEBUG") === "1") console.error("[scidb-browser]", ...parts);
};

const abortError = (message = "Tarayıcı isteği iptal edildi."): ScidbBrowserError =>
	new ScidbBrowserError(message, { disconnected: true });

const combineTimeoutSignal = (ms: number, signal?: AbortSignal): AbortSignal =>
	signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms);

const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
	if (signal?.aborted) throw abortError();
	if (ms <= 0) return;
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => { clearTimeout(timer); reject(abortError()); };
		const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
};

export { debug as debugSciDbBrowser, sleep as sleepAbortable };

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) throw abortError();
	const { promise: gate, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(abortError());
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		void promise.catch(() => undefined);
		return await Promise.race([promise, gate]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

// On by default; only an explicit `KATIP_SCIDB_BROWSER=0|false|off|no` disables it.
export function scidbBrowserEnabled(): boolean {
	const raw = readDatabaseEnv("KATIP_SCIDB_BROWSER")?.trim().toLowerCase();
	return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

export const scidbBrowserHeadless = (): boolean => readDatabaseEnv("KATIP_SCIDB_BROWSER_HEADLESS") !== "0";

export function scidbBrowserIdleCloseMs(): number {
	const raw = readDatabaseEnv("KATIP_SCIDB_BROWSER_IDLE_MS")?.trim();
	if (!raw) return SCIDB_BROWSER_IDLE_CLOSE_MS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : SCIDB_BROWSER_IDLE_CLOSE_MS;
}

export function buildChromeLaunchArgs(options: { port: number; profile: string; headless: boolean; visible?: boolean; lang?: string }): string[] {
	const lang = options.lang?.trim() || "en-US";
	return [
		...(options.headless ? ["--headless=new", "--window-size=1280,900"]
			: options.visible ? ["--window-size=1280,900"] : ["--window-position=-32000,-32000", "--window-size=1280,900", "--start-minimized"]),
		"--remote-debugging-address=127.0.0.1",
		`--remote-debugging-port=${options.port}`,
		`--user-data-dir=${options.profile}`,
		`--lang=${lang}`,
		"--no-first-run", "--no-default-browser-check", "--disable-session-crashed-bubble", "--hide-crash-restore-bubble",
		"--noerrdialogs", "--disable-infobars", "--disable-extensions", "--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding", "--disable-sync", "--metrics-recording-only",
		// Chrome's native translate bubble is browser UI, not page content.
		"--disable-features=Translate,TranslateUI",
		"about:blank",
	];
}

// Clear Chrome's "Crashed" marker before launching so a previously killed
// browser never pops the "Restore pages?" dialog onto the user's screen.
export function sanitizeChromeProfilePreferences(profileDir: string): void {
	const prefsPath = join(profileDir, "Default", "Preferences");
	if (!existsSync(prefsPath)) return;
	try {
		const parsed = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
		const profileObj = parsed.profile && typeof parsed.profile === "object" && !Array.isArray(parsed.profile)
			? (parsed.profile as Record<string, unknown>) : {};
		if (profileObj.exit_type === "Normal" && profileObj.exited_cleanly === true) return;
		profileObj.exit_type = "Normal";
		profileObj.exited_cleanly = true;
		parsed.profile = profileObj;
		writeFileSync(prefsPath, JSON.stringify(parsed), "utf8");
	} catch {}
}

export function resolveChromePath(env: NodeJS.ProcessEnv = process.env, exists = existsSync): string | undefined {
	return resolveChromeExecutablePath(env, exists, env === process.env ? { readKey: readDatabaseEnv } : undefined);
}

const browserStateDir = (): string => join(getKatipStateDir(), "scidb-browser");

export async function openSocket(
	port: number,
	expectHost: string,
	signal?: AbortSignal,
	options: OpenSocketOptions = {},
): Promise<CdpSocket> {
	const deadline = Date.now() + LAUNCH_BUDGET_MS;
	const validateUrl = options.validateUrl ?? validateFallbackUrl;
	while (Date.now() < deadline) {
		if (signal?.aborted) throw abortError();
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: combineTimeoutSignal(2000, signal) });
			if (!response.ok) { await response.body?.cancel().catch(() => {}); }
			else {
				const targets = (await response.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
				const pages = targets.filter((target) => {
					if (target.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") return false;
					try {
						validateScidbCdpWebSocketUrl(target.webSocketDebuggerUrl, port);
						return true;
					} catch {
						return false;
					}
				});
				const page = pages.find((target) => (target.url ?? "").includes(expectHost)) ?? pages[0];
				if (page?.webSocketDebuggerUrl) {
					const socket = await connectScidbCdp(page.webSocketDebuggerUrl, signal, port);
					const onAbort = () => socket.close();
					if (signal?.aborted) { socket.close(); throw abortError(); }
					signal?.addEventListener("abort", onAbort, { once: true });
					try {
						await socket.send("Page.enable");
						await socket.send("Runtime.enable");
						await denyScidbDownloads(socket, signal);
						const guard = await installScidbRequestGuard(socket, validateUrl);
						const rawClose = socket.close;
						socket.close = () => {
							rawClose();
							void guard.close().catch(() => {});
						};
						return socket;
					} catch (error) {
						socket.close();
						throw error;
					} finally {
						signal?.removeEventListener("abort", onAbort);
					}
				}
			}
		} catch (error) {
			if (signal?.aborted) throw error instanceof ScidbBrowserError ? error : abortError();
			// Browser still starting up.
		}
		await sleep(POLL_MS, signal);
	}
	throw new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kurulamadı.");
}

type Session = { child?: ChildProcess; port: number; profile: string };

let session: Promise<Session> | undefined;
let activeSession: Session | undefined;
let readyHost: string | undefined;
let activeCalls = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let exitHooksInstalled = false;

const clearIdleTimer = (): void => { clearTimeout(idleTimer); idleTimer = undefined; };

function killProcessTreeSync(child: ChildProcess | undefined): void {
	const pid = child?.pid;
	if (!pid) return;
	try {
		if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
		else child.kill("SIGTERM");
	} catch {}
}

function installExitHooks(): void {
	if (exitHooksInstalled) return;
	exitHooksInstalled = true;
	process.once("beforeExit", () => { if (activeCalls === 0) void closeScidbBrowser(); });
	process.once("exit", () => {
		clearIdleTimer();
		const current = activeSession;
		activeSession = undefined; session = undefined; readyHost = undefined;
		if (current?.child) { killProcessTreeSync(current.child); sanitizeChromeProfilePreferences(current.profile); }
	});
}

async function closeSessionGracefully(target: Session): Promise<void> {
	const wsUrl = await readValidatedBrowserWsUrl(target.port);
	if (wsUrl) {
		try {
			const socket = await connectScidbCdp(wsUrl, undefined, target.port);
			try { await Promise.race([socket.send("Browser.close"), sleep(1500)]); } finally { socket.close(); }
		} catch {}
	}
	const deadline = Date.now() + GRACEFUL_CLOSE_BUDGET_MS;
	while (Date.now() < deadline) {
		if (!(await portAlive(target.port))) break;
		await sleep(150);
	}
	if (await portAlive(target.port)) killProcessTreeSync(target.child);
	sanitizeChromeProfilePreferences(target.profile);
}

export async function closeScidbBrowser(): Promise<void> {
	clearIdleTimer();
	const pending = session, snapshot = activeSession;
	session = undefined; activeSession = undefined; readyHost = undefined;
	let target = snapshot;
	if (!target && pending) {
		try { target = await pending; } catch { return; }
	}
	if (!target) return;
	debug(`tarayıcı kapatılıyor (port ${target.port})`);
	await closeSessionGracefully(target);
}

function scheduleIdleClose(): void {
	clearIdleTimer();
	if (activeCalls > 0 || (!session && !activeSession)) return;
	const delayMs = scidbBrowserIdleCloseMs();
	if (delayMs <= 0) { void closeScidbBrowser(); return; }
	idleTimer = setTimeout(() => { idleTimer = undefined; if (activeCalls === 0) void closeScidbBrowser(); }, delayMs);
	idleTimer.unref?.();
}

const readPort = (portFile: string): number =>
	existsSync(portFile) ? parseDevToolsActivePort(readFileSync(portFile, "utf8")) : 0;

// A fixed port is required: with --remote-debugging-port=0 the DDoS-Guard check
// never completes, while the same browser on a fixed port passes it in seconds.
async function freePort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		server.close(() => (port ? resolve(port) : reject(new ScidbBrowserError("Boş port bulunamadı."))));
	});
	return promise;
}

const portAlive = (port: number, signal?: AbortSignal): Promise<boolean> => isValidatedPortAlive(port, signal);

export type LaunchOptions = { headless?: boolean; forceNew?: boolean; visible?: boolean };

async function launch(options: LaunchOptions = {}, signal?: AbortSignal): Promise<Session> {
	if (signal?.aborted) throw abortError();
	const chrome = resolveChromePath();
	if (!chrome) {
		throw new ScidbBrowserError(
			"SciDB için Chrome veya Edge bulunamadı. Tarayıcı yolu KATIP_CHROME_PATH ile verilebilir veya ANNAS_ARCHIVE_COOKIE ayarlanabilir.",
		);
	}
	const dir = browserStateDir();
	mkdirSync(dir, { recursive: true });
	const profile = join(dir, "profile");
	mkdirSync(profile, { recursive: true });
	const portFile = join(profile, "DevToolsActivePort");

	// Reuse a live leftover browser if present; otherwise clear stale artifacts.
	const existing = readPort(portFile);
	if (existing && (await portAlive(existing, signal))) {
		if (!options.forceNew) {
			if (signal?.aborted) throw abortError();
			const reused: Session = { port: existing, profile };
			activeSession = reused;
			installExitHooks();
			return reused;
		}
		// A headed window needs the profile to itself, so a leftover browser is closed first.
		await closeSessionGracefully({ port: existing, profile });
		if (signal?.aborted) throw abortError();
	}
	if (signal?.aborted) throw abortError();
	if (existsSync(portFile)) { try { rmSync(portFile, { force: true }); } catch {} }
	sanitizeChromeProfilePreferences(profile);

	const headless = options.headless ?? scidbBrowserHeadless();
	const port = await freePort();
	if (signal?.aborted) throw abortError();
	const child = spawn(chrome, buildChromeLaunchArgs({ port, profile, headless, visible: options.visible }), { stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
	installExitHooks();

	let killed = false;
	const killOnce = (): void => { if (!killed) { killed = true; killProcessTreeSync(child); } };
	signal?.addEventListener("abort", killOnce, { once: true });
	try {
		const deadline = Date.now() + LAUNCH_BUDGET_MS;
		while (Date.now() < deadline) {
			await sleep(POLL_MS, signal);
			if (await portAlive(port, signal)) {
				if (signal?.aborted) throw abortError();
				const launched: Session = { child, port, profile };
				activeSession = launched;
				return launched;
			}
		}
		throw new ScidbBrowserError(`Tarayıcı ${LAUNCH_BUDGET_MS / 1000} saniye içinde açılmadı.`);
	} catch (error) {
		killOnce();
		sanitizeChromeProfilePreferences(profile);
		throw error;
	} finally {
		signal?.removeEventListener("abort", killOnce);
	}
}

async function evaluate<T>(socket: CdpSocket, expression: string): Promise<T> {
	const result = (await socket.send("Runtime.evaluate", { awaitPromise: true, expression, returnByValue: true })) as { result?: { value?: T } };
	return result.result?.value as T;
}

export type PageSnapshot = { title: string; href: string; readyState: string; size: number; sample?: string };

const DISCONNECT_ERROR_RE =
	/bağlantı(?:sı|sında)\s+(?:kapandı|kapatıldı|açılamadı|hata|zaman aşımı)|socket\s+(?:closed|hang up)|websocket\s+is\s+(?:not\s+open|closed)/i;

export function isDisconnectError(error: unknown, socket: CdpSocket): boolean {
	if (socket.isClosed?.()) return true;
	if (error instanceof ScidbBrowserError && error.disconnected) return true;
	return DISCONNECT_ERROR_RE.test(error instanceof Error ? error.message : String(error));
}

export async function currentPage(socket: CdpSocket): Promise<PageSnapshot> {
	try {
		const expression =
			"(() => { const html = document.documentElement.outerHTML; return { title: String(document.title), href: String(location.href), readyState: String(document.readyState), size: Number(html.length), sample: html.length <= 40000 ? html.slice(0, 8192) : '' }; })()";
		const raw = await evaluate<PageSnapshot | string | undefined>(socket, expression);
		if (raw && typeof raw === "object") {
			return {
				title: typeof raw.title === "string" ? raw.title : "",
				href: typeof raw.href === "string" ? raw.href : "",
				readyState: typeof raw.readyState === "string" ? raw.readyState : "",
				size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : 0,
				...(typeof raw.sample === "string" && raw.sample ? { sample: raw.sample } : {}),
			};
		}
		if (typeof raw === "string") {
			const parts = raw.split("|");
			const size = Number(parts.pop() ?? "0");
			const readyState = parts.pop() ?? "";
			const href = parts.pop() ?? "";
			return { title: parts.join("|"), href, readyState, size: Number.isFinite(size) ? size : 0 };
		}
		return { title: "", href: "", readyState: "", size: 0 };
	} catch (error) {
		if (isDisconnectError(error, socket)) {
			throw error instanceof ScidbBrowserError ? error : new ScidbBrowserError(error instanceof Error ? error.message : String(error), { disconnected: true });
		}
		return { title: "", href: "", readyState: "", size: 0 };
	}
}

const BROWSER_NETWORK_ERROR_PATTERN =
	/chrome-error:\/\/|chrome-error|net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|TIMED_OUT|NAME_NOT_RESOLVED|EMPTY_RESPONSE|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|SSL_PROTOCOL_ERROR|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|SOCKET_NOT_CONNECTED)/i;

export function isScidbBrowserNetworkError(error: unknown): boolean {
	if (error instanceof ScidbBrowserError && error.networkBlocked) return true;
	const message = error instanceof Error ? error.message : String(error);
	return BROWSER_NETWORK_ERROR_PATTERN.test(message);
}

export type WaitForChallengeOptions = {
	now?: () => number; sleepMs?: (ms: number) => Promise<void>; pollMs?: number;
	readyBudgetMs?: number; networkErrorBudgetMs?: number; errorPageReloadDelayMs?: number;
	maxErrorPageReloads?: number; useReloadFirst?: boolean; signal?: AbortSignal;
	validateUrl?: ScidbUrlValidator;
};

// Navigates to `url` with transient transport retries. DDoS-Guard's automatic JS
// challenge is polled until `readyBudgetMs` (it passes by itself in seconds); a
// manual CAPTCHA is reported immediately and never clicked, solved, or injected.
export async function waitForChallenge(
	socket: CdpSocket,
	expectHost: string,
	url: string,
	options: WaitForChallengeOptions = {},
): Promise<void> {
	const now = options.now ?? Date.now;
	const pollMs = options.pollMs ?? POLL_MS;
	const readyBudgetMs = options.readyBudgetMs ?? READY_BUDGET_MS;
	const networkErrorBudgetMs = options.networkErrorBudgetMs ?? SCIDB_NETWORK_ERROR_BUDGET_MS;
	const maxErrorPageReloads = options.maxErrorPageReloads ?? SCIDB_MAX_ERROR_PAGE_RELOADS;
	const waitSignal = options.signal;
	const nextRetryDelay = (retryIndex: number): number =>
		options.errorPageReloadDelayMs !== undefined
			? options.errorPageReloadDelayMs
			: SCIDB_ERROR_PAGE_RETRY_DELAYS_MS[Math.min(retryIndex, SCIDB_ERROR_PAGE_RETRY_DELAYS_MS.length - 1)]!;
	const ensureActive = (): void => {
		if (waitSignal?.aborted || socket.isClosed?.()) throw abortError("Tarayıcı hata ayıklama bağlantısı kapatıldı.");
	};
	const sleepAbortable = async (ms: number): Promise<void> => {
		ensureActive();
		if (options.sleepMs) {
			await options.sleepMs(ms);
			ensureActive();
			return;
		}
		await sleep(ms, waitSignal);
		ensureActive();
	};
	const validateUrl = options.validateUrl ?? validateFallbackUrl;
	const ensureValidatedUrl = async (): Promise<string> => {
		ensureActive();
		const urlCheck = await validateUrl(url);
		if (!urlCheck.ok) {
			throw new ScidbBrowserError(`Güvensiz SciDB adresi reddedildi: ${urlCheck.reason}`, { networkBlocked: true });
		}
		ensureActive();
		return urlCheck.url.toString();
	};
	const navigateToTarget = async (): Promise<string | undefined> => {
		const safeUrl = await ensureValidatedUrl();
		const res = await socket.send("Page.navigate", { url: safeUrl });
		return scidbNavigationFailure(typeof res.errorText === "string" ? res.errorText : undefined);
	};

	ensureActive();
	const startedAt = now();
	let failure: string | undefined;
	if (options.useReloadFirst) {
		await ensureValidatedUrl();
		const res = await socket.send("Page.reload", { ignoreCache: false });
		failure = scidbNavigationFailure(typeof res.errorText === "string" ? res.errorText : undefined);
	} else {
		failure = await navigateToTarget();
	}
	const initialFailure = failure;
	let lastFailure = failure;
	let errorPageReloads = 0;
	let networkErrorStartedAt: number | undefined;
	let lastRetryAt = startedAt;
	let hostResponded = false;

	while (failure && scidbNavigationRetryable(failure)) {
		networkErrorStartedAt ??= startedAt;
		const remainingBudget = networkErrorStartedAt + networkErrorBudgetMs - now();
		if (errorPageReloads >= maxErrorPageReloads || remainingBudget <= 0) {
			throw new ScidbBrowserError(
				`Tarayıcı ${url} adresini açamadı: chrome-error ağ engeli (${errorPageReloads} yenileme sonrası: ${failure}).`,
				{ networkBlocked: true },
			);
		}
		const delay = nextRetryDelay(errorPageReloads);
		errorPageReloads += 1;
		debug(`ilk yükleme ${failure}; yeniden yönlendirme (${errorPageReloads}/${maxErrorPageReloads})`);
		await sleepAbortable(Math.min(delay, remainingBudget));
		lastRetryAt = now();
		failure = await navigateToTarget();
		if (failure) lastFailure = failure;
	}
	if (failure) {
		throw new ScidbBrowserError(`Tarayıcı ${url} adresini açamadı: ${failure}`, { networkBlocked: true });
	}

	const readyDeadline = startedAt + readyBudgetMs;
	let ticks = 0;
	let lastLength = -1;
	let challengeOnLastTick = false;
	while (true) {
		ensureActive();
		// A chrome-error/about:blank page gets the full network-error budget; the 12s
		// ready budget only bounds normal loading and automatic JS challenges.
		const deadline = networkErrorStartedAt !== undefined
			? networkErrorStartedAt + networkErrorBudgetMs
			: readyDeadline;
		const remaining = deadline - now();
		if (remaining <= 0) break;
		await sleepAbortable(Math.min(pollMs, remaining));
		const page = await currentPage(socket);
		if (ticks++ % 10 === 0) debug(`bekliyor: ${JSON.stringify(`${page.title}|${page.href}`.slice(0, 90))}`);
		const { title, href, size: length, sample } = page;
		const onErrorPage = href.startsWith("chrome-error://");
		const onBlankPage = href === "about:blank" || href.startsWith("about:blank");
		if (!onErrorPage && !onBlankPage && isScidbManualCheckPage(200, sample ?? "", title)) {
			throw new ScidbBrowserError(
				`SciDB manuel doğrulama (CAPTCHA) istiyor (${title || "doğrulama sayfası"}); doğrulama atlanmadı. ` +
					"Bir kez `npm run scidb:clearance` çalıştırıp açılan tarayıcıda kontrolü elle tamamlayın, sonra yeniden deneyin.",
				{ challengeDetected: true, manualCheckRequired: true },
			);
		}
		const onChallenge =
			!onErrorPage && !onBlankPage &&
			(CHALLENGE_TITLE.test(title) || (sample ? isScidbBrowserChallenge(200, sample) : false));
		challengeOnLastTick = onChallenge;
		if (onChallenge) {
			// DDoS-Guard's JS challenge passes by itself after a few seconds; keep
			// polling without clicking, solving, or injecting anything.
			debug(`JS doğrulaması sürüyor (${title || "doğrulama sayfası"}); otomatik geçmesi bekleniyor`);
		}
		if (onErrorPage || onBlankPage) {
			if (networkErrorStartedAt === undefined) {
				networkErrorStartedAt = hostResponded ? now() : startedAt;
				if (errorPageReloads === 0) lastRetryAt = networkErrorStartedAt;
			}
			const elapsed = now() - networkErrorStartedAt;
			const sinceLastRetry = now() - lastRetryAt;
			const neededDelay = nextRetryDelay(errorPageReloads);
			const settleGrace = Math.max(pollMs * 2, neededDelay);
			if (errorPageReloads < maxErrorPageReloads && sinceLastRetry >= neededDelay && elapsed < networkErrorBudgetMs) {
				errorPageReloads += 1;
				lastRetryAt = now();
				debug(`${onBlankPage ? "about:blank" : "chrome-error"} sürüyor; yeniden yönlendirme (${errorPageReloads}/${maxErrorPageReloads})`);
				const navFailure = await navigateToTarget();
				if (navFailure) {
					lastFailure = navFailure;
					if (!scidbNavigationRetryable(navFailure) || errorPageReloads >= maxErrorPageReloads) {
						throw new ScidbBrowserError(
							`Tarayıcı ${url} adresini açamadı: chrome-error (${navFailure}).`,
							{ networkBlocked: true },
						);
					}
				}
				lastLength = -1;
			} else if (elapsed >= networkErrorBudgetMs || (errorPageReloads >= maxErrorPageReloads && sinceLastRetry >= settleGrace)) {
				const reason = lastFailure ?? initialFailure;
				throw new ScidbBrowserError(
					`Tarayıcı ${url} adresini açamadı: ${onBlankPage ? "about:blank" : "chrome-error"} ağ engeli${reason ? ` (${reason})` : ""}.`,
					{ networkBlocked: true },
				);
			}
		} else if (href.includes(expectHost)) {
			hostResponded = true;
			networkErrorStartedAt = undefined;
		} else if (networkErrorStartedAt !== undefined && now() - networkErrorStartedAt >= networkErrorBudgetMs) {
			const reason = lastFailure ?? initialFailure;
			throw new ScidbBrowserError(
				`Tarayıcı ${url} adresini açamadı: chrome-error ağ engeli${reason ? ` (${reason})` : ""}.`,
				{ networkBlocked: true },
			);
		}
		// The record page keeps a PDF viewport open, so readyState never settles; the
		// page is ready once it is past the small challenge document and stops growing.
		const settled =
			!onErrorPage && !onBlankPage && !onChallenge && href.includes(expectHost) &&
			length > 4000 && length === lastLength && !CHALLENGE_TITLE.test(title);
		lastLength = length;
		if (settled) return;
	}
	if (challengeOnLastTick) {
		throw new ScidbBrowserError(
			"SciDB anti-bot/CAPTCHA doğrulaması zamanında geçmedi; doğrulama atlanmadı ve elle müdahale edilmedi. " +
				"Bir kez `npm run scidb:clearance` çalıştırıp kontrolü elle tamamlayabilirsiniz.",
			{ challengeDetected: true },
		);
	}
	throw new ScidbBrowserError(`Tarayıcı doğrulaması zamanında tamamlanmadı.${initialFailure ? ` İlk yükleme: ${initialFailure}.` : ""}`);
}

export async function ensureSession(options: LaunchOptions = {}, signal?: AbortSignal, retryCount = 0): Promise<Session> {
	if (signal?.aborted) throw abortError();
	if (options.forceNew && (session || activeSession)) await closeScidbBrowser();
	if (!session) {
		session = launch(options, signal).catch((error: unknown) => {
			session = undefined;
			throw error;
		});
	}
	const current = await awaitWithSignal(session, signal);
	if (signal?.aborted) throw abortError();
	if (!(await portAlive(current.port, signal))) {
		if (signal?.aborted) throw abortError();
		session = undefined;
		readyHost = undefined;
		if (retryCount >= 1) throw new ScidbBrowserError("Tarayıcı oturumu başlatıldıktan hemen sonra kapandı.");
		return ensureSession(options, signal, retryCount + 1);
	}
	return current;
}

// One page target serves every read, so calls are serialized instead of racing.
let queue: Promise<unknown> = Promise.resolve();

export function enqueueBrowserTask<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task);
	queue = run.catch(() => undefined);
	return run;
}

// Seams for the interactive-clearance module: keep the idle-close timer away while
// a human is in the loop, and mark the host as challenge-cleared after success.
export const beginSciDbBrowserCall = (): void => { activeCalls += 1; clearIdleTimer(); };
export const endSciDbBrowserCall = (): void => { activeCalls = Math.max(0, activeCalls - 1); if (activeCalls === 0) scheduleIdleClose(); };
export const setSciDbReadyHost = (host: string | undefined): void => { readyHost = host; };

async function readPage(url: string, callSignal?: AbortSignal): Promise<ScidbBrowserPage> {
	if (callSignal?.aborted) throw abortError();
	const initialCheck = await validateFallbackUrl(url);
	if (!initialCheck.ok) {
		throw new ScidbBrowserError(`Güvensiz SciDB adresi reddedildi: ${initialCheck.reason}`, { networkBlocked: true });
	}
	const safeUrl = initialCheck.url.toString();
	const started = Date.now();
	const targetHost = initialCheck.url.host;
	const { port } = await ensureSession({}, callSignal);
	debug(`oturum hazır (${Date.now() - started}ms), port ${port}`);
	const socket = await openSocket(port, targetHost, callSignal);
	const onAbort = () => socket.close();
	if (callSignal?.aborted) {
		socket.close();
		throw abortError();
	}
	callSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (readyHost !== targetHost) {
			await waitForChallenge(socket, targetHost, safeUrl, { signal: callSignal });
			debug(`doğrulama geçildi (${Date.now() - started}ms)`);
			readyHost = targetHost;
		}
		const expression = `(async () => {
			try {
				const response = await fetch(${JSON.stringify(safeUrl)}, { credentials: "include" });
				return { body: await response.text(), status: response.status, url: response.url };
			} catch (error) {
				return { body: String(error), status: 0, url: ${JSON.stringify(safeUrl)} };
			}
		})()`;
		for (let attempt = 0; attempt <= SCIDB_INPAGE_FETCH_RETRIES; attempt += 1) {
			if (callSignal?.aborted) throw abortError();
			const fetchCheck = await validateFallbackUrl(safeUrl);
			if (!fetchCheck.ok) {
				readyHost = undefined;
				throw new ScidbBrowserError(`Güvensiz SciDB adresi reddedildi: ${fetchCheck.reason}`, { networkBlocked: true });
			}
			let page: ScidbBrowserPage | undefined;
			try {
				page = await evaluate<ScidbBrowserPage | undefined>(socket, expression);
			} catch (error) {
				if (callSignal?.aborted || isDisconnectError(error, socket)) {
					readyHost = undefined;
					throw error instanceof ScidbBrowserError ? error : abortError();
				}
			}
			const validShape = Boolean(page && typeof page.status === "number");
			if (validShape && typeof page!.url === "string" && page!.url) {
				const finalCheck = await validateFallbackUrl(page!.url);
				if (!finalCheck.ok) {
					readyHost = undefined;
					throw new ScidbBrowserError(`Güvensiz yönlendirme adresi reddedildi: ${finalCheck.reason}`, { networkBlocked: true });
				}
			}
			const isManualCheck = validShape && isScidbManualCheckPage(page!.status, page!.body);
			const isChallenge = validShape && isScidbBrowserChallenge(page!.status, page!.body);
			const isEmptyBody = validShape && page!.status !== 404 && page!.body.trim().length === 0;
			const isTransient = !validShape || page!.status === 0 || page!.status >= 500 || isEmptyBody;
			if (isManualCheck) {
				readyHost = undefined;
				throw new ScidbBrowserError(
					`SciDB manuel doğrulama (CAPTCHA) istiyor (HTTP ${page!.status}); doğrulama atlanmadı. ` +
						"Bir kez `npm run scidb:clearance` çalıştırıp açılan tarayıcıda kontrolü elle tamamlayın, sonra yeniden deneyin.",
					{ challengeDetected: true, manualCheckRequired: true },
				);
			}
			if (isChallenge) {
				readyHost = undefined;
				throw new ScidbBrowserError(
					`SciDB anti-bot/CAPTCHA doğrulaması tespit edildi (HTTP ${page!.status}); doğrulama atlanmadı.`,
					{ challengeDetected: true },
				);
			}
			if (!isTransient) return page!;

			readyHost = undefined;
			if (attempt < SCIDB_INPAGE_FETCH_RETRIES) {
				await sleep(350 * (attempt + 1), callSignal);
				await waitForChallenge(socket, targetHost, safeUrl, { signal: callSignal });
				readyHost = targetHost;
				continue;
			}
			if (!validShape) throw new ScidbBrowserError("Tarayıcı sayfa yanıtı alınamadı.");
			if (page!.status === 0) {
				throw new ScidbBrowserError(`Tarayıcı isteği başarısız: ${page!.body.slice(0, 120)}`, { networkBlocked: true });
			}
			if (page!.status >= 500) throw new ScidbBrowserError(`Tarayıcı isteği başarısız: HTTP ${page!.status}.`);
			throw new ScidbBrowserError("Tarayıcı boş sayfa yanıtı döndürdü.");
		}
		throw new ScidbBrowserError("Tarayıcı sayfa yanıtı alınamadı.");
	} finally {
		callSignal?.removeEventListener("abort", onAbort);
		socket.close();
	}
}

export type FetchScidbViaBrowserOptions = { signal?: AbortSignal };

export async function fetchScidbViaBrowser(
	url: string,
	options?: FetchScidbViaBrowserOptions | AbortSignal,
): Promise<ScidbBrowserPage> {
	const externalSignal = options instanceof AbortSignal ? options : options?.signal;
	if (externalSignal?.aborted) throw abortError();
	activeCalls += 1;
	clearIdleTimer();
	const callAbort = new AbortController();
	const timeout = Promise.withResolvers<never>();
	const abortGate = Promise.withResolvers<never>();
	const onExternalAbort = () => {
		callAbort.abort();
		abortGate.reject(abortError());
	};
	externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
	const timer = setTimeout(() => {
		callAbort.abort();
		timeout.reject(new ScidbBrowserError("Tarayıcı isteği zaman aşımına uğradı."));
	}, CALL_TIMEOUT_MS);
	timer.unref?.();
	const task = enqueueBrowserTask(() => {
		if (callAbort.signal.aborted) throw abortError();
		return readPage(url, callAbort.signal);
	});
	try {
		return await Promise.race([task, timeout.promise, abortGate.promise]);
	} finally {
		clearTimeout(timer);
		externalSignal?.removeEventListener("abort", onExternalAbort);
		activeCalls = Math.max(0, activeCalls - 1);
		if (activeCalls === 0) scheduleIdleClose();
	}
}

registerScidbBrowserCloser(closeScidbBrowser);
