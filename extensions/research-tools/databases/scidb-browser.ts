// SciDB and Sci-Hub both sit behind bot checks that a plain HTTP client cannot
// pass: DDoS-Guard fingerprints the TLS/HTTP2 stack, and the cookie it hands out
// expires within minutes. A real browser passes those checks by itself, so the
// page is fetched from inside the user's own Chrome/Edge through the DevTools
// protocol instead of asking anyone to copy cookies by hand.
//
// One browser instance is reused during active SciDB reads (keeping its profile
// in `~/.katip/.state/scidb-browser`), runs silently in `--headless=new` by
// default without stealing focus or showing crash-restore popups, and closes
// gracefully via CDP `Browser.close` once SciDB work goes idle or fails.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";

import { getKatipStateDir } from "../../../dist/config/paths.js";
import { readDatabaseEnv } from "./database-env.js";
import { registerScidbBrowserCloser } from "./scidb-browser-lifecycle.js";

export type ScidbBrowserPage = { body: string; status: number; url: string };

export class ScidbBrowserError extends Error {
	readonly networkBlocked: boolean;
	readonly disconnected: boolean;
	constructor(message: string, options?: { networkBlocked?: boolean; disconnected?: boolean }) {
		super(message);
		this.networkBlocked = options?.networkBlocked === true;
		this.disconnected = options?.disconnected === true;
	}
}

const READY_BUDGET_MS = 60_000;
export const SCIDB_NETWORK_ERROR_BUDGET_MS = 8_000;
export const SCIDB_BROWSER_IDLE_CLOSE_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const LAUNCH_BUDGET_MS = 20_000;
const GRACEFUL_CLOSE_BUDGET_MS = 2_000;
const POLL_MS = 400;

// KATIP_SCIDB_BROWSER_DEBUG=1 prints stage timings on stderr; the site changes its
// challenge duration, and a silent 40-second wait is impossible to diagnose.
const debug = (...parts: unknown[]): void => {
	if (readDatabaseEnv("KATIP_SCIDB_BROWSER_DEBUG") === "1") console.error("[scidb-browser]", ...parts);
};
const CHALLENGE = /DDoS-Guard|Checking your browser|are you are robot|altcha/i;

const CHROME_CANDIDATES: Partial<Record<NodeJS.Platform, string[]>> = {
	win32: [
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
		"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
	],
	darwin: [
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
	],
	linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"],
};

const PATH_COMMANDS: Partial<Record<NodeJS.Platform, string[]>> = {
	win32: ["chrome.exe", "msedge.exe"],
	darwin: [],
	linux: ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"],
};

const sleep = async (ms: number): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	await promise;
};

// `KATIP_SOURCE_BROWSER=0` keeps the browser off for hosts that cannot open a
// window, such as a headless server or CI runner.
export function scidbBrowserEnabled(): boolean {
	if (readDatabaseEnv("KATIP_SCIDB_BROWSER") === "0") return false;
	// The node:test runner marks its children; a test that mocks a challenge must
	// not start a real browser (it would stall the suite for a minute).
	return !process.env.NODE_TEST_CONTEXT;
}

export function scidbBrowserHeadless(): boolean {
	return readDatabaseEnv("KATIP_SCIDB_BROWSER_HEADLESS") !== "0";
}

export function scidbBrowserIdleCloseMs(): number {
	const raw = readDatabaseEnv("KATIP_SCIDB_BROWSER_IDLE_MS")?.trim();
	if (!raw) return SCIDB_BROWSER_IDLE_CLOSE_MS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : SCIDB_BROWSER_IDLE_CLOSE_MS;
}

export function buildChromeLaunchArgs(options: { port: number; profile: string; headless: boolean }): string[] {
	return [
		...(options.headless
			? ["--headless=new", "--window-size=1280,900"]
			: ["--window-position=-32000,-32000", "--window-size=1280,900", "--start-minimized"]),
		`--remote-debugging-port=${options.port}`,
		`--user-data-dir=${options.profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-session-crashed-bubble",
		"--hide-crash-restore-bubble",
		"--noerrdialogs",
		"--disable-infobars",
		"--disable-extensions",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-sync",
		"--metrics-recording-only",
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
		const profileObj =
			parsed.profile && typeof parsed.profile === "object" && !Array.isArray(parsed.profile)
				? (parsed.profile as Record<string, unknown>)
				: {};
		if (profileObj.exit_type === "Normal" && profileObj.exited_cleanly === true) return;
		profileObj.exit_type = "Normal";
		profileObj.exited_cleanly = true;
		parsed.profile = profileObj;
		writeFileSync(prefsPath, JSON.stringify(parsed), "utf8");
	} catch {
		// Unreadable or partially written Preferences: never block browser launch.
	}
}

export function resolveChromePath(env: NodeJS.ProcessEnv = process.env, exists = existsSync): string | undefined {
	for (const key of ["KATIP_CHROME_PATH", "PUPPETEER_EXECUTABLE_PATH"]) {
		const configured = (env === process.env ? readDatabaseEnv(key) : env[key])?.trim();
		if (configured && exists(configured)) return configured;
	}
	const candidates = CHROME_CANDIDATES[process.platform] ?? [];
	const known = candidates.find((candidate) => exists(candidate));
	if (known) return known;
	const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
	for (const name of PATH_COMMANDS[process.platform] ?? []) {
		const match = dirs.map((dir) => join(dir, name)).find((candidate) => exists(candidate));
		if (match) return match;
	}
	return undefined;
}

function browserStateDir(): string {
	return join(getKatipStateDir(), "scidb-browser");
}

export type CdpSocket = {
	close: () => void;
	isClosed?: () => boolean;
	send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

async function openSocket(port: number, expectHost: string): Promise<CdpSocket> {
	const deadline = Date.now() + LAUNCH_BUDGET_MS;
	while (Date.now() < deadline) {
		try {
			const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json()) as Array<{
				type?: string;
				url?: string;
				webSocketDebuggerUrl?: string;
			}>;
			const pages = targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
			const page = pages.find((target) => (target.url ?? "").includes(expectHost)) ?? pages[0];
			if (page?.webSocketDebuggerUrl) {
				const socket = await connect(page.webSocketDebuggerUrl);
				await socket.send("Page.enable");
				await socket.send("Runtime.enable");
				return socket;
			}
		} catch {
			// Browser still starting up.
		}
		await sleep(POLL_MS);
	}
	throw new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kurulamadı.");
}

function connect(webSocketDebuggerUrl: string): Promise<CdpSocket> {
	const { promise, resolve, reject } = Promise.withResolvers<CdpSocket>();
	const socket = new WebSocket(webSocketDebuggerUrl);
	const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
	let nextId = 0;
	let opened = false;
	let closed = false;
	let closeReason = "Tarayıcı hata ayıklama bağlantısı kapandı.";
	const isSocketClosed = (): boolean => closed || (typeof socket.readyState === "number" && socket.readyState >= 2);
	const failPending = (message: string): void => {
		if (!closed) closeReason = message;
		closed = true;
		const err = new ScidbBrowserError(message, { disconnected: true });
		for (const entry of pending.values()) entry.reject(err);
		pending.clear();
	};
	const closeSocket = (): void => {
		failPending("Tarayıcı hata ayıklama bağlantısı kapatıldı.");
		try { socket.close(); } catch {}
	};
	const timer = setTimeout(() => {
		closeSocket();
		reject(new ScidbBrowserError("Tarayıcı bağlantısı zaman aşımına uğradı.", { disconnected: true }));
	}, 10_000);
	timer.unref?.();
	socket.onopen = () => {
		opened = true;
		clearTimeout(timer);
		resolve({
			close: closeSocket,
			isClosed: isSocketClosed,
			send: (method: string, params: Record<string, unknown> = {}) => {
				if (isSocketClosed()) return Promise.reject(new ScidbBrowserError(closeReason, { disconnected: true }));
				const { promise: p, resolve: sendResolve, reject: sendReject } = Promise.withResolvers<Record<string, unknown>>();
				const id = ++nextId;
				pending.set(id, { resolve: sendResolve, reject: sendReject });
				try {
					socket.send(JSON.stringify({ id, method, params }));
				} catch (error) {
					pending.delete(id);
					sendReject(new ScidbBrowserError(error instanceof Error ? error.message : String(error), { disconnected: true }));
				}
				return p;
			},
		});
	};
	socket.onerror = () => {
		clearTimeout(timer);
		if (!opened) reject(new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı açılamadı.", { disconnected: true }));
		failPending("Tarayıcı hata ayıklama bağlantısında hata oluştu.");
	};
	socket.onclose = () => {
		clearTimeout(timer);
		if (!opened) reject(new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kapandı.", { disconnected: true }));
		failPending("Tarayıcı hata ayıklama bağlantısı kapandı.");
	};
	socket.onmessage = (event: MessageEvent) => {
		let data: { error?: { message?: string }; id?: number; result?: Record<string, unknown> };
		try { data = JSON.parse(String(event.data)) as typeof data; } catch { return; }
		if (typeof data.id !== "number") return;
		const entry = pending.get(data.id);
		if (!entry) return;
		pending.delete(data.id);
		if (data.error) entry.reject(new ScidbBrowserError(data.error.message ?? "CDP hatası"));
		else entry.resolve(data.result ?? {});
	};
	return promise;
}

type Session = { child?: ChildProcess; port: number; profile: string };

let session: Promise<Session> | undefined;
let activeSession: Session | undefined;
let readyHost: string | undefined;
let activeCalls = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let exitHooksInstalled = false;

function clearIdleTimer(): void {
	if (idleTimer !== undefined) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
}

function killProcessTreeSync(child: ChildProcess | undefined): void {
	const pid = child?.pid;
	if (!pid) return;
	try {
		if (process.platform === "win32") {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
		} else {
			child.kill("SIGTERM");
		}
	} catch {
		// Process already exited.
	}
}

function installExitHooks(): void {
	if (exitHooksInstalled) return;
	exitHooksInstalled = true;
	process.once("beforeExit", () => {
		if (activeCalls === 0) void closeScidbBrowser();
	});
	process.once("exit", () => {
		clearIdleTimer();
		const current = activeSession;
		activeSession = undefined;
		session = undefined;
		readyHost = undefined;
		if (current?.child) {
			killProcessTreeSync(current.child);
			sanitizeChromeProfilePreferences(current.profile);
		}
	});
}

async function readBrowserWsUrl(port: number): Promise<string | undefined> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			return undefined;
		}
		const info = (await response.json()) as { webSocketDebuggerUrl?: unknown };
		return typeof info.webSocketDebuggerUrl === "string" ? info.webSocketDebuggerUrl : undefined;
	} catch {
		return undefined;
	}
}

async function closeSessionGracefully(target: Session): Promise<void> {
	const wsUrl = await readBrowserWsUrl(target.port);
	if (wsUrl) {
		try {
			const socket = await connect(wsUrl);
			try {
				await Promise.race([socket.send("Browser.close"), sleep(1500)]);
			} finally {
				socket.close();
			}
		} catch {
			// Fall back to process-tree termination below if still alive.
		}
	}
	const deadline = Date.now() + GRACEFUL_CLOSE_BUDGET_MS;
	while (Date.now() < deadline) {
		if (!(await portAlive(target.port))) break;
		await sleep(150);
	}
	if (await portAlive(target.port)) {
		killProcessTreeSync(target.child);
	}
	sanitizeChromeProfilePreferences(target.profile);
}

export async function closeScidbBrowser(): Promise<void> {
	clearIdleTimer();
	const pending = session;
	const snapshot = activeSession;
	session = undefined;
	activeSession = undefined;
	readyHost = undefined;

	let target = snapshot;
	if (!target && pending) {
		try {
			target = await pending;
		} catch {
			return;
		}
	}
	if (!target) return;
	debug(`tarayıcı kapatılıyor (port ${target.port})`);
	await closeSessionGracefully(target);
}

function scheduleIdleClose(): void {
	clearIdleTimer();
	if (activeCalls > 0 || (!session && !activeSession)) return;
	const delayMs = scidbBrowserIdleCloseMs();
	if (delayMs <= 0) {
		void closeScidbBrowser();
		return;
	}
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (activeCalls === 0) {
			void closeScidbBrowser();
		}
	}, delayMs);
	idleTimer.unref?.();
}

function readPort(portFile: string): number {
	if (!existsSync(portFile)) return 0;
	const port = Number.parseInt(readFileSync(portFile, "utf8").split("\n")[0] ?? "", 10);
	return Number.isInteger(port) && port > 0 ? port : 0;
}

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

async function portAlive(port: number): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
		await response.body?.cancel().catch(() => {});
		return response.ok;
	} catch {
		return false;
	}
}

async function launch(): Promise<Session> {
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

	// A browser left over from an earlier run already holds the profile; reuse it
	// only if it still answers, and otherwise clear stale crash/port artifacts.
	const existing = readPort(portFile);
	if (existing && (await portAlive(existing))) {
		const reused: Session = { port: existing, profile };
		activeSession = reused;
		installExitHooks();
		return reused;
	}
	if (existsSync(portFile)) {
		try {
			rmSync(portFile, { force: true });
		} catch {
			// Non-fatal stale port file.
		}
	}
	sanitizeChromeProfilePreferences(profile);

	const headless = scidbBrowserHeadless();
	const port = await freePort();
	// The first load happens through the command line, not through DevTools: a
	// CDP-initiated navigation is what DDoS-Guard answers with "Sorry, we could
	// not verify". From then on only in-page fetches are used.
	const child = spawn(chrome, buildChromeLaunchArgs({ port, profile, headless }), {
		stdio: "ignore",
		windowsHide: true,
	});
	child.on("error", () => {
		// Surfaced through the launch timeout instead of an unhandled event.
	});
	// Unreferenced so a one-shot `katip -p` run can exit; graceful idle/exit
	// hooks still close Chrome cleanly without leaving background windows open.
	child.unref();
	installExitHooks();

	const deadline = Date.now() + LAUNCH_BUDGET_MS;
	while (Date.now() < deadline) {
		await sleep(POLL_MS);
		if (await portAlive(port)) {
			const launched: Session = { child, port, profile };
			activeSession = launched;
			return launched;
		}
	}
	killProcessTreeSync(child);
	sanitizeChromeProfilePreferences(profile);
	throw new ScidbBrowserError(`Tarayıcı ${LAUNCH_BUDGET_MS / 1000} saniye içinde açılmadı.`);
}

async function evaluate<T>(socket: CdpSocket, expression: string): Promise<T> {
	const result = (await socket.send("Runtime.evaluate", {
		awaitPromise: true,
		expression,
		returnByValue: true,
	})) as { result?: { value?: T } };
	return result.result?.value as T;
}

type PageSnapshot = { title: string; href: string; readyState: string; size: number };

const DISCONNECT_ERROR_RE =
	/bağlantı(?:sı|sında)\s+(?:kapandı|kapatıldı|açılamadı|hata|zaman aşımı)|socket\s+(?:closed|hang up)|websocket\s+is\s+(?:not\s+open|closed)/i;

function isDisconnectError(error: unknown, socket: CdpSocket): boolean {
	if (socket.isClosed?.()) return true;
	if (error instanceof ScidbBrowserError && error.disconnected) return true;
	return DISCONNECT_ERROR_RE.test(error instanceof Error ? error.message : String(error));
}

async function currentPage(socket: CdpSocket): Promise<PageSnapshot> {
	try {
		const expression =
			"({ title: String(document.title), href: String(location.href), readyState: String(document.readyState), size: Number(document.documentElement.outerHTML.length) })";
		const raw = await evaluate<PageSnapshot | string | undefined>(socket, expression);
		if (raw && typeof raw === "object") {
			return {
				title: typeof raw.title === "string" ? raw.title : "",
				href: typeof raw.href === "string" ? raw.href : "",
				readyState: typeof raw.readyState === "string" ? raw.readyState : "",
				size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : 0,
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

// A CDP navigation that failed at the network layer never reaches the challenge
// page, so waiting out the budget would report "verification timed out" for a
// host that is simply unreachable.
export function scidbNavigationFailure(errorText: string | undefined): string | undefined {
	if (typeof errorText !== "string") return undefined;
	const trimmed = errorText.trim();
	return /^net::ERR_/i.test(trimmed) ? trimmed : undefined;
}

const TRANSIENT_NAVIGATION_FAILURES = new Set([
	"NET::ERR_CONNECTION_RESET",
	"NET::ERR_CONNECTION_CLOSED",
	"NET::ERR_CONNECTION_ABORTED",
	"NET::ERR_CONNECTION_TIMED_OUT",
	"NET::ERR_EMPTY_RESPONSE",
	"NET::ERR_NETWORK_CHANGED",
	"NET::ERR_TIMED_OUT",
	"NET::ERR_HTTP2_PROTOCOL_ERROR",
]);

// Chrome often resets the first navigation to SciDB and serves the challenge on
// the next load, exactly like the F5 a user performs. Only transport failures
// are retried; DNS, certificate and refusal errors keep their original report.
export function scidbNavigationRetryable(errorText: string | undefined): boolean {
	const failure = scidbNavigationFailure(errorText);
	return failure !== undefined && TRANSIENT_NAVIGATION_FAILURES.has(failure.toUpperCase());
}

const ERROR_PAGE_RELOAD_DELAY_MS = 1_500;
const MAX_ERROR_PAGE_RELOADS = 1;

const BROWSER_NETWORK_ERROR_PATTERN =
	/chrome-error:\/\/|chrome-error|net::ERR_(?:CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_ABORTED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|TIMED_OUT|NAME_NOT_RESOLVED|EMPTY_RESPONSE|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|SSL_PROTOCOL_ERROR|HTTP2_PROTOCOL_ERROR)/i;

export function isScidbBrowserNetworkError(error: unknown): boolean {
	if (error instanceof ScidbBrowserError && error.networkBlocked) return true;
	const message = error instanceof Error ? error.message : String(error);
	return BROWSER_NETWORK_ERROR_PATTERN.test(message);
}

export type WaitForChallengeOptions = {
	now?: () => number;
	sleepMs?: (ms: number) => Promise<void>;
	pollMs?: number;
	readyBudgetMs?: number;
	networkErrorBudgetMs?: number;
	errorPageReloadDelayMs?: number;
	maxErrorPageReloads?: number;
	signal?: AbortSignal;
};

// The bot check resolves itself after a few seconds; nothing is spoofed, the
// browser just has to be allowed to finish it. Reloading keeps the same URL, so
// the check never sees a DevTools-driven navigation. Network/ISP errors
// (`chrome-error://` or `net::ERR_*`) fail fast within `SCIDB_NETWORK_ERROR_BUDGET_MS`
// after at most one quick reload; the longer `READY_BUDGET_MS` is reserved for
// hosts that actually answered with a DDoS-Guard challenge page.
export async function waitForChallenge(
	socket: CdpSocket,
	expectHost: string,
	url: string,
	options: WaitForChallengeOptions = {},
): Promise<void> {
	const now = options.now ?? Date.now;
	const sleepMs = options.sleepMs ?? sleep;
	const pollMs = options.pollMs ?? POLL_MS;
	const readyBudgetMs = options.readyBudgetMs ?? READY_BUDGET_MS;
	const networkErrorBudgetMs = options.networkErrorBudgetMs ?? SCIDB_NETWORK_ERROR_BUDGET_MS;
	const errorPageReloadDelayMs = options.errorPageReloadDelayMs ?? ERROR_PAGE_RELOAD_DELAY_MS;
	const maxErrorPageReloads = options.maxErrorPageReloads ?? MAX_ERROR_PAGE_RELOADS;
	const waitSignal = options.signal;
	const sleepAbortable = async (ms: number): Promise<void> => {
		if (waitSignal?.aborted || socket.isClosed?.()) throw new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kapatıldı.", { disconnected: true });
		if (options.sleepMs || !waitSignal) { await sleepMs(ms); return; }
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => { clearTimeout(t); reject(new ScidbBrowserError("Tarayıcı isteği zaman aşımına uğradı.", { disconnected: true })); };
			const t = setTimeout(() => { waitSignal.removeEventListener("abort", onAbort); resolve(); }, ms);
			waitSignal.addEventListener("abort", onAbort, { once: true });
		});
	};

	const startedAt = now();
	const navigation = await socket.send("Page.navigate", { url });
	let failure = scidbNavigationFailure(typeof navigation.errorText === "string" ? navigation.errorText : undefined);
	const initialFailure = failure;
	let errorPageReloads = 0;
	let networkErrorStartedAt: number | undefined;
	let hostResponded = false;

	if (failure && scidbNavigationRetryable(failure)) {
		networkErrorStartedAt = startedAt;
		debug(`ilk yükleme ${failure}; F5 benzeri tek yenileme`);
		await sleepAbortable(Math.min(errorPageReloadDelayMs, networkErrorBudgetMs));
		const reload = await socket.send("Page.reload", { ignoreCache: false });
		errorPageReloads = 1;
		const reloadFailure = scidbNavigationFailure(typeof reload.errorText === "string" ? reload.errorText : undefined);
		if (reloadFailure) {
			throw new ScidbBrowserError(
				`Tarayıcı ${url} adresini açamadı (yenileme sonrası ağ engeli: ${reloadFailure}).`,
				{ networkBlocked: true },
			);
		}
		failure = undefined;
	}
	if (failure) {
		throw new ScidbBrowserError(`Tarayıcı ${url} adresini açamadı: ${failure}`, { networkBlocked: true });
	}

	const deadline = startedAt + readyBudgetMs;
	let ticks = 0;
	let lastLength = -1;
	while (now() < deadline) {
		if (waitSignal?.aborted || socket.isClosed?.()) throw new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kapatıldı.", { disconnected: true });
		const effectiveDeadline =
			networkErrorStartedAt !== undefined ? Math.min(deadline, networkErrorStartedAt + networkErrorBudgetMs) : deadline;
		const remaining = effectiveDeadline - now();
		if (remaining > 0) await sleepAbortable(Math.min(pollMs, remaining));
		const page = await currentPage(socket);
		if (ticks++ % 10 === 0) debug(`bekliyor: ${JSON.stringify(`${page.title}|${page.href}`.slice(0, 90))}`);
		const { title, href, size: length } = page;
		const onErrorPage = href.startsWith("chrome-error://");
		if (onErrorPage) {
			networkErrorStartedAt ??= hostResponded ? now() : startedAt;
			const elapsed = now() - networkErrorStartedAt;
			if (
				errorPageReloads < maxErrorPageReloads
				&& elapsed >= errorPageReloadDelayMs
				&& elapsed < networkErrorBudgetMs
			) {
				errorPageReloads += 1;
				debug(`chrome-error sürüyor; hızlı tek yenileme (${errorPageReloads}/${maxErrorPageReloads})`);
				const reload = await socket.send("Page.reload", { ignoreCache: false });
				const reloadFailure = scidbNavigationFailure(typeof reload.errorText === "string" ? reload.errorText : undefined);
				if (reloadFailure) {
					throw new ScidbBrowserError(
						`Tarayıcı ${url} adresini açamadı: chrome-error (${reloadFailure}).`,
						{ networkBlocked: true },
					);
				}
				lastLength = -1;
			} else if (elapsed >= networkErrorBudgetMs) {
				throw new ScidbBrowserError(
					`Tarayıcı ${url} adresini açamadı: chrome-error ağ engeli${initialFailure ? ` (${initialFailure})` : ""}.`,
					{ networkBlocked: true },
				);
			}
		} else if (href.includes(expectHost)) {
			hostResponded = true;
			networkErrorStartedAt = undefined;
		} else if (networkErrorStartedAt !== undefined && now() - networkErrorStartedAt >= networkErrorBudgetMs) {
			throw new ScidbBrowserError(
				`Tarayıcı ${url} adresini açamadı: chrome-error ağ engeli${initialFailure ? ` (${initialFailure})` : ""}.`,
				{ networkBlocked: true },
			);
		}
		// The record page keeps a PDF viewport open, so readyState never settles; the
		// page is ready once it is past the small challenge document and stops growing.
		const settled = !onErrorPage && href.includes(expectHost) && length > 4000 && length === lastLength && !CHALLENGE.test(title);
		lastLength = length;
		if (settled) return;
	}
	throw new ScidbBrowserError(`Tarayıcı doğrulaması zamanında tamamlanmadı.${initialFailure ? ` İlk yükleme: ${initialFailure}.` : ""}`);
}

async function ensureSession(retryCount = 0): Promise<Session> {
	if (!session) {
		session = launch().catch((error: unknown) => {
			session = undefined;
			throw error;
		});
	}
	const current = await session;
	if (!(await portAlive(current.port))) {
		session = undefined;
		readyHost = undefined;
		if (retryCount >= 1) throw new ScidbBrowserError("Tarayıcı oturumu başlatıldıktan hemen sonra kapandı.");
		return ensureSession(retryCount + 1);
	}
	return current;
}

// One page target serves every read, so calls are serialized instead of racing.
let queue: Promise<unknown> = Promise.resolve();

async function readPage(url: string, callSignal?: AbortSignal): Promise<ScidbBrowserPage> {
	if (callSignal?.aborted) throw new ScidbBrowserError("Tarayıcı isteği zaman aşımına uğradı.");
	const started = Date.now();
	const targetHost = new URL(url).host;
	const { port } = await ensureSession();
	debug(`oturum hazır (${Date.now() - started}ms), port ${port}`);
	const socket = await openSocket(port, targetHost);
	const onAbort = () => socket.close();
	if (callSignal?.aborted) {
		socket.close();
		throw new ScidbBrowserError("Tarayıcı isteği zaman aşımına uğradı.");
	}
	callSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (readyHost !== targetHost) {
			await waitForChallenge(socket, targetHost, url, { signal: callSignal });
			debug(`doğrulama geçildi (${Date.now() - started}ms)`);
			readyHost = targetHost;
		}
		const expression = `(async () => {
			try {
				const response = await fetch(${JSON.stringify(url)}, { credentials: "include" });
				return { body: await response.text(), status: response.status, url: response.url };
			} catch (error) {
				return { body: String(error), status: 0, url: ${JSON.stringify(url)} };
			}
		})()`;
		let page = await evaluate<ScidbBrowserPage | undefined>(socket, expression);
		if (!page || typeof page.status !== "number") {
			readyHost = undefined;
			throw new ScidbBrowserError("Tarayıcı sayfa yanıtı alınamadı.");
		}
		if (page.status === 403 || CHALLENGE.test(page.body.slice(0, 400))) {
			readyHost = undefined;
			await socket.send("Page.reload", { ignoreCache: false });
			await waitForChallenge(socket, targetHost, url, { signal: callSignal });
			readyHost = targetHost;
			page = await evaluate<ScidbBrowserPage | undefined>(socket, expression);
			if (!page || typeof page.status !== "number") {
				readyHost = undefined;
				throw new ScidbBrowserError("Tarayıcı sayfa yanıtı alınamadı.");
			}
		}
		if (page.status === 0) {
			readyHost = undefined;
			throw new ScidbBrowserError(`Tarayıcı isteği başarısız: ${page.body.slice(0, 120)}`);
		}
		return page;
	} finally {
		callSignal?.removeEventListener("abort", onAbort);
		socket.close();
	}
}

export async function fetchScidbViaBrowser(url: string): Promise<ScidbBrowserPage> {
	activeCalls += 1;
	clearIdleTimer();
	const callAbort = new AbortController();
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		callAbort.abort();
		timeout.reject(new ScidbBrowserError("Tarayıcı isteği zaman aşımına uğradı."));
	}, CALL_TIMEOUT_MS);
	timer.unref?.();
	const task = queue.then(() => readPage(url, callAbort.signal));
	queue = task.catch(() => undefined);
	let closeImmediately = false;
	try {
		return await Promise.race([task, timeout.promise]);
	} catch (error) {
		if (isScidbBrowserNetworkError(error)) {
			closeImmediately = true;
		}
		throw error;
	} finally {
		clearTimeout(timer);
		activeCalls = Math.max(0, activeCalls - 1);
		if (activeCalls === 0) {
			if (closeImmediately) {
				void closeScidbBrowser();
			} else {
				scheduleIdleClose();
			}
		}
	}
}

registerScidbBrowserCloser(closeScidbBrowser);
