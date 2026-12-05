// CDP, launch and lifetime mechanics for the real-browser fetch fallback.
// Public fetch orchestration lives in `fetch-web-browser.ts`.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

import {
	parseFetchBrowserMaxPdfMb,
	parseFetchBrowserPort,
	parseFetchBrowserTimeoutMs,
	resolveChromeExecutablePath,
} from "../../../dist/config/fetch-browser-env.js";
import { expandHomePath, getKatipStateDir } from "../../../dist/config/paths.js";
import { readDatabaseEnv } from "./database-env.js";
import { sanitizeChromeProfilePreferences } from "./scidb-browser.js";

export { parseFetchBrowserTimeoutMs };

type ReadEnv = (key: string) => string | undefined;
const defaultReadEnv: ReadEnv = (key) => readDatabaseEnv(key);

const LAUNCH_BUDGET_MS = 20_000, GRACEFUL_CLOSE_BUDGET_MS = 2_000, FORCE_KILL_GRACE_MS = 1_000;
const CONNECT_TIMEOUT_MS = 10_000, TEARDOWN_BUDGET_MS = 1_000, IDLE_CLOSE_MS = 15_000, POLL_MS = 250;
const XVFB_START = 99, XVFB_ATTEMPTS = 50, XVFB_SETTLE_MS = 150, XVFB_TIMEOUT_MS = 1_500, XVFB_RETRIES = 3;
const ACCEPT_LANGUAGE = "tr-TR,tr;q=0.9,en;q=0.8";
const FETCH_ENABLE = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
const AUTO_ATTACH_ON = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const AUTO_ATTACH_OFF = { autoAttach: false, waitForDebuggerOnStart: false, flatten: true };

export class BrowserAbortError extends Error {
	constructor() { super("browser fetch aborted"); this.name = "BrowserAbortError"; }
}

const sleep = (ms: number): Promise<void> =>
	new Promise((done) => { setTimeout(done, ms).unref?.(); });

export async function bounded(task: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([task, new Promise<void>((done) => { timer = setTimeout(done, ms); timer.unref?.(); })]);
	} finally {
		clearTimeout(timer);
	}
}

async function awaitAbortable<T>(task: Promise<T>, signal?: AbortSignal, deadline?: number): Promise<T> {
	if (signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) throw new BrowserAbortError();
	if (!signal && deadline === undefined) return task;
	const { promise: abortGate, reject } = Promise.withResolvers<never>();
	const onAbort = (): void => reject(new BrowserAbortError());
	let timer: ReturnType<typeof setTimeout> | undefined;
	signal?.addEventListener("abort", onAbort, { once: true });
	if (deadline !== undefined) { timer = setTimeout(onAbort, Math.max(0, deadline - Date.now())); timer.unref?.(); }
	try {
		void task.catch(() => {});
		return await Promise.race([task, abortGate]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

export function sleepAbortable(ms: number, signal: AbortSignal, deadline: number): Promise<void> {
	if (signal.aborted) return Promise.reject(new BrowserAbortError());
	const remaining = deadline - Date.now();
	if (remaining <= 0) return Promise.reject(new BrowserAbortError());
	const wait = Math.min(ms, remaining);
	if (wait <= 0) return Promise.resolve();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const nap = new Promise<void>((done) => { timer = setTimeout(done, wait); timer.unref?.(); });
	return awaitAbortable(nap, signal).finally(() => clearTimeout(timer));
}

export function fetchBrowserEnabled(readEnv: ReadEnv = defaultReadEnv): boolean {
	const env = readEnv ?? defaultReadEnv;
	if (env("NODE_TEST_CONTEXT")) return false;
	const raw = env("KATIP_FETCH_BROWSER")?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

export function fetchBrowserHeadless(readEnv: ReadEnv = defaultReadEnv): boolean {
	return (readEnv ?? defaultReadEnv)("KATIP_FETCH_BROWSER_HEADLESS")?.trim() === "1";
}

export function configuredPort(readEnv: ReadEnv = defaultReadEnv): number | undefined {
	return parseFetchBrowserPort((readEnv ?? defaultReadEnv)("KATIP_FETCH_BROWSER_PORT"));
}

export function fetchBrowserMaxPdfBytes(readEnv: ReadEnv = defaultReadEnv): number {
	return parseFetchBrowserMaxPdfMb((readEnv ?? defaultReadEnv)("KATIP_FETCH_BROWSER_MAX_PDF_MB")) * 1024 * 1024;
}

export function buildFetchBrowserArgs(options: {
	port: number; profile: string; headless: boolean; platform?: NodeJS.Platform; lang?: string;
}): string[] {
	const lang = options.lang?.trim() || "tr-TR";
	const base = lang.split("-")[0] || "tr";
	const acceptLang = lang === "tr-TR" ? ACCEPT_LANGUAGE : `${lang},${base};q=0.9,en;q=0.8`;
	const window = options.headless
		? ["--headless=new", "--window-size=1400,1000"]
		: ["--window-position=-32000,-32000", "--window-size=1400,1000", `--lang=${lang}`, `--accept-lang=${acceptLang}`];
	return [
		...window,
		"--remote-debugging-address=127.0.0.1",
		`--remote-debugging-port=${options.port}`,
		`--user-data-dir=${options.profile}`,
		"--no-first-run", "--no-default-browser-check", "--disable-session-crashed-bubble",
		"--hide-crash-restore-bubble", "--noerrdialogs", "--disable-infobars", "--disable-extensions",
		// Chrome's native translate bubble is browser UI, not page content; keep it
		// off the offscreen window regardless of the page language.
		"--disable-features=Translate,TranslateUI",
		"--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
		"--disable-sync", "--metrics-recording-only", "about:blank",
	];
}

export function validateCdpWebSocketUrl(rawUrl: string, expectedPort?: number): string {
	let parsed: URL;
	try { parsed = new URL(rawUrl); } catch { throw new Error("Geçersiz tarayıcı hata ayıklama WebSocket adresi."); }
	if (parsed.protocol !== "ws:") throw new Error("Tarayıcı hata ayıklama adresi ws:// olmalıdır.");
	if (parsed.username || parsed.password) throw new Error("Tarayıcı hata ayıklama adresinde kimlik bilgisi olamaz.");
	const host = parsed.hostname.toLowerCase();
	if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`Güvensiz tarayıcı hata ayıklama konağı reddedildi: ${host}`);
	const rawPort = parsed.port || "80";
	const port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
	if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Tarayıcı hata ayıklama portu geçersiz.");
	if (expectedPort !== undefined && port !== expectedPort) {
		throw new Error(`Tarayıcı hata ayıklama portu eşleşmiyor (beklenen: ${expectedPort}, gelen: ${port}).`);
	}
	return rawUrl;
}

export type CdpClient = {
	send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
	evaluate: <T>(expression: string, options?: { awaitPromise?: boolean }) => Promise<T>;
	on: (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) => () => void;
	abortPending?: (error?: Error) => void;
	close: () => void;
	isClosed: () => boolean;
};

export type ConnectCdpOptions = { signal?: AbortSignal; deadline?: number; expectedPort?: number };

export async function connectCdp(webSocketDebuggerUrl: string, options: ConnectCdpOptions = {}): Promise<CdpClient> {
	const validatedUrl = validateCdpWebSocketUrl(webSocketDebuggerUrl, options.expectedPort);
	if (options.signal?.aborted) throw new BrowserAbortError();
	const remaining = options.deadline !== undefined ? options.deadline - Date.now() : CONNECT_TIMEOUT_MS;
	if (options.deadline !== undefined && remaining <= 0) throw new BrowserAbortError();

	const { promise, resolve: done, reject } = Promise.withResolvers<CdpClient>();
	const socket = new WebSocket(validatedUrl);
	const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
	const listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
	let nextId = 0, opened = false, closed = false;
	const isClosed = (): boolean => closed || (typeof socket.readyState === "number" && socket.readyState >= 2);
	const rejectPending = (error: Error): void => {
		for (const entry of pending.values()) entry.reject(error);
		pending.clear();
	};
	const failPending = (message: string): void => { closed = true; rejectPending(new Error(message)); };
	const close = (): void => { failPending("Tarayıcı hata ayıklama bağlantısı kapatıldı."); try { socket.close(); } catch {} };
	const cleanupHandshake = (): void => { clearTimeout(timer); options.signal?.removeEventListener("abort", onAbort); };
	const onAbort = (): void => { cleanupHandshake(); close(); reject(new BrowserAbortError()); };
	const timer = setTimeout(() => { cleanupHandshake(); close(); reject(new Error("Tarayıcı bağlantısı zaman aşımına uğradı.")); }, Math.max(1, Math.min(CONNECT_TIMEOUT_MS, remaining)));
	timer.unref?.();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	socket.onopen = () => {
		opened = true;
		cleanupHandshake();
		const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
			if (isClosed()) return Promise.reject(new Error("Tarayıcı hata ayıklama bağlantısı kapalı."));
			const { promise: call, resolve: ok, reject: bad } = Promise.withResolvers<Record<string, unknown>>();
			const id = ++nextId;
			pending.set(id, { resolve: ok, reject: bad });
			try { socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })); }
			catch (error) { pending.delete(id); bad(error instanceof Error ? error : new Error(String(error))); }
			return call;
		};
		done({
			send,
			on: (method, handler) => {
				const set = listeners.get(method) ?? new Set();
				set.add(handler);
				listeners.set(method, set);
				return () => { set.delete(handler); if (set.size === 0) listeners.delete(method); };
			},
			evaluate: async <T>(expression: string, evalOptions: { awaitPromise?: boolean } = {}): Promise<T> => {
				const res = await send("Runtime.evaluate", { expression, awaitPromise: evalOptions.awaitPromise === true, returnByValue: true });
				if (res.exceptionDetails) {
					const d = res.exceptionDetails as { text?: string; exception?: { description?: string } };
					throw new Error(d.exception?.description ?? d.text ?? "Tarayıcı ifadesi çalıştırılamadı.");
				}
				return (res.result as { value?: unknown } | undefined)?.value as T;
			},
			abortPending: (error = new BrowserAbortError()) => rejectPending(error),
			close,
			isClosed,
		});
	};
	socket.onerror = () => { cleanupHandshake(); if (!opened) reject(new Error("Tarayıcı hata ayıklama bağlantısı açılamadı.")); failPending("Tarayıcı hata ayıklama bağlantısında hata oluştu."); };
	socket.onclose = () => { cleanupHandshake(); if (!opened) reject(new Error("Tarayıcı hata ayıklama bağlantısı kapandı.")); failPending("Tarayıcı hata ayıklama bağlantısı kapandı."); };
	socket.onmessage = (event: MessageEvent) => {
		let data: { error?: { message?: string }; id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; sessionId?: unknown };
		try { data = JSON.parse(String(event.data)) as typeof data; } catch { return; }
		if (typeof data.method === "string") {
			const sid = typeof data.sessionId === "string" ? data.sessionId : undefined;
			for (const handler of listeners.get(data.method) ?? []) { try { handler(data.params ?? {}, sid); } catch {} }
		}
		if (typeof data.id !== "number") return;
		const entry = pending.get(data.id);
		if (!entry) return;
		pending.delete(data.id);
		if (data.error) entry.reject(new Error(data.error.message ?? "CDP hatası"));
		else entry.resolve(data.result ?? {});
	};
	return promise;
}

type BrowserSession = { child: ChildProcess; xvfb?: ChildProcess; port: number; profile: string; closed: boolean };
type InFlightLaunch = {
	child?: ChildProcess;
	xvfb?: ChildProcess;
	profile?: string;
	controller: AbortController;
	waiters: number;
	resolved?: BrowserSession;
};

let session: BrowserSession | undefined;
let launchPromise: Promise<BrowserSession> | undefined;
let inFlightLaunch: InFlightLaunch | undefined;
let closeGeneration = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let closingPromise: Promise<void> | undefined;
let activeCalls = 0;
let exitHooksInstalled = false;
let signalHooksAttached = false;

const clearIdleTimer = (): void => { clearTimeout(idleTimer); idleTimer = undefined; };
const isChildAlive = (child: ChildProcess | undefined): child is ChildProcess =>
	Boolean(child?.pid && child.exitCode === null && child.signalCode === null);

function signalPosixGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (!child.pid) return;
	try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}

function killProcessTree(child: ChildProcess | undefined, sync = false): void {
	if (!isChildAlive(child)) return;
	try {
		if (process.platform === "win32") {
			spawnSync("taskkill", ["/PID", String(child.pid!), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3_000 });
			return;
		}
		signalPosixGroup(child, "SIGTERM");
		if (sync) return;
		const force = setTimeout(() => { if (isChildAlive(child)) signalPosixGroup(child, "SIGKILL"); }, FORCE_KILL_GRACE_MS);
		force.unref?.();
		child.once("exit", () => clearTimeout(force));
	} catch {}
}

async function killProcessTreeBounded(child: ChildProcess | undefined): Promise<void> {
	if (!isChildAlive(child)) return;
	if (process.platform === "win32") { killProcessTree(child, true); return; }
	const exited = new Promise<void>((done) => child.once("exit", () => done()));
	signalPosixGroup(child, "SIGTERM");
	await bounded(exited, FORCE_KILL_GRACE_MS);
	if (isChildAlive(child)) signalPosixGroup(child, "SIGKILL");
}

function detachSignalHooks(): void {
	if (!signalHooksAttached) return;
	signalHooksAttached = false;
	process.off("SIGINT", onSigInt);
	process.off("SIGTERM", onSigTerm);
}

function cleanupSync(): void {
	clearIdleTimer();
	closeGeneration += 1;
	const current = session, launching = inFlightLaunch;
	session = undefined; inFlightLaunch = undefined; launchPromise = undefined;
	detachSignalHooks();
	if (launching) {
		launching.controller.abort();
		if (launching.resolved) launching.resolved.closed = true;
		killProcessTree(launching.child, true);
		killProcessTree(launching.xvfb, true);
		if (launching.profile) sanitizeChromeProfilePreferences(launching.profile);
	}
	if (current && !current.closed) {
		current.closed = true;
		killProcessTree(current.child, true);
		killProcessTree(current.xvfb, true);
		sanitizeChromeProfilePreferences(current.profile);
	}
}

function handleTerminationSignal(signal: NodeJS.Signals): void {
	cleanupSync();
	// Re-raise only when no host handler remains so we never override Pi TUI or swallow native termination.
	if (process.listenerCount(signal) === 0) {
		try { process.kill(process.pid, signal); } catch { process.exit(signal === "SIGINT" ? 130 : 143); }
	}
}

const onSigInt = (): void => handleTerminationSignal("SIGINT");
const onSigTerm = (): void => handleTerminationSignal("SIGTERM");

function installExitHooks(): void {
	if (!exitHooksInstalled) {
		exitHooksInstalled = true;
		process.once("beforeExit", () => {
			if (activeCalls === 0) void closeBrowserSession();
		});
		process.once("exit", cleanupSync);
	}
	if (!signalHooksAttached) {
		signalHooksAttached = true;
		process.once("SIGINT", onSigInt);
		process.once("SIGTERM", onSigTerm);
	}
}

function fetchBrowserProfileDir(): string {
	const configured = readDatabaseEnv("KATIP_FETCH_BROWSER_PROFILE");
	return configured ? resolve(expandHomePath(configured)) : join(getKatipStateDir(), "fetch-browser", "profile");
}

function freePort(): Promise<number> {
	const { promise, resolve: done, reject } = Promise.withResolvers<number>();
	const server = createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		server.close(() => (port ? done(port) : reject(new Error("Boş port bulunamadı."))));
	});
	return promise;
}

function canBindLoopback(port: number): Promise<boolean> {
	const { promise, resolve: done } = Promise.withResolvers<boolean>();
	const server = createServer();
	server.once("error", () => done(false));
	server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
	return promise;
}

async function fetchLoopbackJson<T>(port: number, path: string): Promise<T | undefined> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1_500) });
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			return undefined;
		}
		return (await res.json()) as T;
	} catch {
		return undefined;
	}
}

async function portAlive(port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_500) });
		await res.body?.cancel().catch(() => {});
		return res.ok;
	} catch {
		return false;
	}
}

async function readTargetWsUrl(port: number): Promise<string | undefined> {
	const targets = await fetchLoopbackJson<Array<{ type?: string; webSocketDebuggerUrl?: string }>>(port, "/json/list");
	for (const target of targets ?? []) {
		if (target.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") continue;
		try {
			return validateCdpWebSocketUrl(target.webSocketDebuggerUrl, port);
		} catch {}
	}
	return undefined;
}

async function readTargetWsUrlForClose(port: number): Promise<string | undefined> {
	const info = await fetchLoopbackJson<{ webSocketDebuggerUrl?: unknown }>(port, "/json/version");
	if (typeof info?.webSocketDebuggerUrl !== "string") return undefined;
	try {
		return validateCdpWebSocketUrl(info.webSocketDebuggerUrl, port);
	} catch {
		return undefined;
	}
}

export async function waitForBrowserTarget(port: number, deadline: number, signal: AbortSignal): Promise<string> {
	while (Date.now() < deadline) {
		if (signal.aborted) throw new BrowserAbortError();
		const wsUrl = await readTargetWsUrl(port);
		if (wsUrl) return wsUrl;
		await sleepAbortable(200, signal, deadline);
	}
	throw new Error("Tarayıcı hedefi bulunamadı.");
}

export function pickFreeXvfbDisplay(exists: (path: string) => boolean = existsSync, start = XVFB_START, maxAttempts = XVFB_ATTEMPTS): string {
	for (let offset = 0; offset < maxAttempts; offset += 1) {
		const num = start + offset;
		if (!exists(`/tmp/.X${num}-lock`) && !exists(`/tmp/.X11-unix/X${num}`)) return `:${num}`;
	}
	throw new Error("Xvfb için boş DISPLAY bulunamadı.");
}

function spawnXvfbDisplay(display: string, inFlight: InFlightLaunch, signal: AbortSignal): Promise<ChildProcess> {
	if (signal.aborted) return Promise.reject(new BrowserAbortError());
	const { promise, resolve: done, reject } = Promise.withResolvers<ChildProcess>();
	const child = spawn("Xvfb", [display, "-screen", "0", "1400x1000x24", "-nolisten", "tcp"], {
		stdio: "ignore",
		detached: process.platform !== "win32",
	});
	child.unref();
	inFlight.xvfb = child;
	let settled = false;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	const cleanup = (): void => { clearTimeout(startTimer); clearTimeout(settleTimer); signal.removeEventListener("abort", onAbort); };
	const fail = (error: Error, killChild: boolean): void => {
		if (settled) return;
		settled = true; cleanup();
		if (killChild) killProcessTree(child);
		if (inFlight.xvfb === child) inFlight.xvfb = undefined;
		reject(error);
	};
	const onAbort = (): void => fail(new BrowserAbortError(), true);
	const startTimer = setTimeout(() => fail(new Error("Xvfb başlatılamadı: görüntü sunucusu yanıt vermedi."), true), XVFB_TIMEOUT_MS);
	startTimer.unref?.();
	signal.addEventListener("abort", onAbort, { once: true });
	child.once("error", () => fail(Object.assign(new Error("Xvfb bulunamadı: pencereli tarayıcı için DISPLAY gerekli (Xvfb kurun veya KATIP_FETCH_BROWSER_HEADLESS=1 ayarlayın)."), { name: "XvfbMissingError" }), false));
	child.once("exit", (code, sig) => fail(Object.assign(new Error(`Xvfb erken kapandı (${display}, kod: ${code ?? sig ?? "bilinmiyor"}).`), { name: "XvfbExitedError" }), false));
	child.once("spawn", () => {
		if (settled) { killProcessTree(child); return; }
		settleTimer = setTimeout(() => { if (!settled) { settled = true; cleanup(); done(child); } }, XVFB_SETTLE_MS);
		settleTimer.unref?.();
	});
	return promise;
}

async function startXvfb(inFlight: InFlightLaunch, signal: AbortSignal): Promise<{ child: ChildProcess; display: string }> {
	let nextStart = XVFB_START, lastError: Error | undefined;
	for (let attempt = 0; attempt < XVFB_RETRIES; attempt += 1) {
		const display = pickFreeXvfbDisplay(existsSync, nextStart, XVFB_ATTEMPTS);
		nextStart = Number(display.slice(1)) + 1;
		try {
			return { child: await spawnXvfbDisplay(display, inFlight, signal), display };
		} catch (error) {
			if (error instanceof BrowserAbortError) throw error;
			const err = error instanceof Error ? error : new Error(String(error));
			if (err.name !== "XvfbExitedError") throw err;
			lastError = err;
		}
	}
	throw lastError ?? new Error("Xvfb başlatılamadı.");
}

async function launchSession(inFlight: InFlightLaunch): Promise<BrowserSession> {
	const signal = inFlight.controller.signal;
	const chrome = resolveChromeExecutablePath(process.env, existsSync, { readKey: readDatabaseEnv });
	if (!chrome) throw new Error("Chrome/Edge bulunamadı (KATIP_CHROME_PATH ayarlayın).");
	const profile = fetchBrowserProfileDir();
	mkdirSync(profile, { recursive: true, mode: 0o700 });
	const portFile = join(profile, "DevToolsActivePort");
	if (existsSync(portFile)) {
		try {
			rmSync(portFile, { force: true });
		} catch {}
	}
	sanitizeChromeProfilePreferences(profile);
	inFlight.profile = profile;
	installExitHooks();

	const headless = fetchBrowserHeadless();
	let xvfb: ChildProcess | undefined;
	let child: ChildProcess | undefined;
	let succeeded = false;
	try {
		const env: NodeJS.ProcessEnv = { ...process.env };
		if (!headless && process.platform === "linux" && !process.env.DISPLAY) {
			const started = await startXvfb(inFlight, signal);
			xvfb = started.child;
			xvfb.once("exit", () => {
				if (inFlight.xvfb === xvfb) inFlight.xvfb = undefined;
				xvfb = undefined;
			});
			env.DISPLAY = started.display;
		}
		if (signal.aborted) throw new BrowserAbortError();

		const requestedPort = configuredPort();
		if (requestedPort !== undefined && !(await canBindLoopback(requestedPort))) {
			throw new Error(`KATIP_FETCH_BROWSER_PORT (${requestedPort}) zaten kullanılıyor; mevcut tarayıcıya bağlanılmadı.`);
		}
		let port = requestedPort;
		if (port === undefined) {
			do {
				port = await freePort();
			} while (port === 9222);
		}
		if (signal.aborted) throw new BrowserAbortError();

		const args = buildFetchBrowserArgs({ port, profile, headless });
		if (readDatabaseEnv("KATIP_CHROME_NO_SANDBOX") === "1") args.push("--no-sandbox");
		child = spawn(chrome, args, { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32", env });
		child.unref();
		inFlight.child = child;

		let spawnError: Error | undefined;
		let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		const { promise: earlyEnd, resolve: notifyEarlyEnd } = Promise.withResolvers<void>();
		child.once("error", (error) => {
			spawnError = error;
			notifyEarlyEnd();
		});
		child.once("exit", (code, sig) => {
			exitInfo = { code, signal: sig };
			notifyEarlyEnd();
		});

		const deadline = Date.now() + LAUNCH_BUDGET_MS;
		while (Date.now() < deadline) {
			if (signal.aborted) throw new BrowserAbortError();
			if (await portAlive(port)) {
				if (signal.aborted) throw new BrowserAbortError();
				const launched: BrowserSession = { child, xvfb, port, profile, closed: false };
				succeeded = true;
				inFlight.resolved = launched;
				return launched;
			}
			if (spawnError || exitInfo) break;
			await Promise.race([sleepAbortable(POLL_MS, signal, deadline).catch(() => {}), earlyEnd]);
		}
		if (signal.aborted) throw new BrowserAbortError();
		if (spawnError) throw new Error(`Tarayıcı başlatılamadı: ${spawnError.message}`);
		if (exitInfo) throw new Error(`Tarayıcı erken kapandı (kod: ${exitInfo.code ?? exitInfo.signal ?? "bilinmiyor"}).`);
		throw new Error(`Tarayıcı ${LAUNCH_BUDGET_MS / 1_000} saniye içinde açılmadı.`);
	} catch (error) {
		killProcessTree(child);
		killProcessTree(xvfb);
		sanitizeChromeProfilePreferences(profile);
		throw error;
	} finally {
		if (!succeeded) {
			if (inFlightLaunch === inFlight) inFlightLaunch = undefined;
			if (!session && !inFlightLaunch) detachSignalHooks();
		}
	}
}

function disposeSession(target: BrowserSession): void {
	if (target.closed) return;
	target.closed = true;
	killProcessTree(target.child);
	killProcessTree(target.xvfb);
	sanitizeChromeProfilePreferences(target.profile);
	if (!session && !inFlightLaunch) detachSignalHooks();
}

export type EnsureSessionOptions = { signal?: AbortSignal; deadline?: number };

async function ensureSession(options: EnsureSessionOptions = {}): Promise<BrowserSession> {
	const { signal, deadline } = options;
	if (signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) throw new BrowserAbortError();
	if (closingPromise) await awaitAbortable(closingPromise, signal, deadline);

	const gen = closeGeneration;
	if (session && !session.closed && (await awaitAbortable(portAlive(session.port), signal, deadline))) {
		if (gen === closeGeneration && !closingPromise && session && !session.closed) return session;
		throw new BrowserAbortError();
	}
	if (session) {
		const stale = session;
		session = undefined;
		if (!stale.closed) {
			stale.closed = true;
			killProcessTree(stale.child);
			killProcessTree(stale.xvfb);
		}
	}
	if (!launchPromise) {
		const ownInFlight: InFlightLaunch = { controller: new AbortController(), waiters: 0 };
		inFlightLaunch = ownInFlight;
		launchPromise = launchSession(ownInFlight).finally(() => {
			launchPromise = undefined;
		});
	}
	const pending = launchPromise;
	const pendingInFlight = inFlightLaunch!;
	pendingInFlight.waiters += 1;
	let launched: BrowserSession;
	try {
		launched = await awaitAbortable(pending, signal, deadline);
	} catch (error) {
		if (pendingInFlight.waiters === 1) {
			pendingInFlight.controller.abort();
			// Dispose if launchSession resolved in the same microtask the last waiter aborted.
			void pending.then((orphan) => {
				if (inFlightLaunch === pendingInFlight) inFlightLaunch = undefined;
				if (pendingInFlight.waiters === 0 && session !== orphan && !closingPromise) disposeSession(orphan);
			}, () => {});
		}
		throw error;
	} finally {
		pendingInFlight.waiters = Math.max(0, pendingInFlight.waiters - 1);
	}
	if (inFlightLaunch === pendingInFlight) inFlightLaunch = undefined;
	if (gen !== closeGeneration || closingPromise || launched.closed) {
		if (!closingPromise) disposeSession(launched);
		throw new BrowserAbortError();
	}
	session = launched;
	return session;
}

function scheduleIdleClose(): void {
	clearIdleTimer();
	if (closingPromise || activeCalls > 0) return;
	idleTimer = setTimeout(() => {
		idleTimer = undefined;
		if (activeCalls === 0) void closeBrowserSession();
	}, IDLE_CLOSE_MS);
	idleTimer.unref?.();
}

export async function closeBrowserSession(): Promise<void> {
	if (closingPromise) return closingPromise;
	closingPromise = performClose().finally(() => {
		closingPromise = undefined;
	});
	return closingPromise;
}

async function performClose(): Promise<void> {
	clearIdleTimer();
	closeGeneration += 1;
	const pending = launchPromise;
	const pendingInFlight = inFlightLaunch;
	pendingInFlight?.controller.abort();
	let target = session;
	session = undefined;
	if (!target && pending) target = await pending.catch(() => undefined);
	if (!target && pendingInFlight?.resolved) target = pendingInFlight.resolved;
	if (inFlightLaunch === pendingInFlight) inFlightLaunch = undefined;
	if (!target || target.closed) {
		if (!session && !inFlightLaunch) detachSignalHooks();
		return;
	}
	target.closed = true;

	const wsUrl = await readTargetWsUrlForClose(target.port);
	if (wsUrl) {
		try {
			const client = await connectCdp(wsUrl, { expectedPort: target.port });
			try {
				await bounded(client.send("Browser.close").catch(() => {}), GRACEFUL_CLOSE_BUDGET_MS);
			} finally {
				client.close();
			}
		} catch {}
	}
	const deadline = Date.now() + GRACEFUL_CLOSE_BUDGET_MS;
	while (Date.now() < deadline && isChildAlive(target.child) && (await portAlive(target.port))) {
		await sleep(150);
	}
	if (isChildAlive(target.child) || (await portAlive(target.port))) await killProcessTreeBounded(target.child);
	await killProcessTreeBounded(target.xvfb);
	sanitizeChromeProfilePreferences(target.profile);
	if (!session && !inFlightLaunch) detachSignalHooks();
}

export const ensureBrowserSession = async (options?: EnsureSessionOptions): Promise<number> => (await ensureSession(options)).port;
export const beginBrowserCall = (): void => {
	activeCalls += 1;
};
export const endBrowserCall = (): void => {
	activeCalls = Math.max(0, activeCalls - 1);
	scheduleIdleClose();
};
export async function stopLoadingBounded(client: CdpClient | undefined): Promise<void> {
	if (!client || client.isClosed()) return;
	await bounded(client.send("Page.stopLoading").catch(() => {}), TEARDOWN_BUDGET_MS);
}
export async function navigateBlankBounded(client: CdpClient | undefined): Promise<void> {
	if (!client || client.isClosed()) return;
	await bounded(client.send("Page.navigate", { url: "about:blank" }).catch(() => {}), TEARDOWN_BUDGET_MS);
}

export type RequestGuard = { blockedHosts: string[]; close: () => Promise<void> };

export async function installRequestGuard(
	client: CdpClient,
	validateUrl: (url: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>,
): Promise<RequestGuard> {
	const blockedHosts: string[] = [];
	const attachedSessions = new Set<string>();
	const allowedScheme = new Set(["data:", "blob:", "chrome-extension:", "about:", "chrome:", "devtools:"]);
	// Re-validate every HTTP(S) hop without hostname caching to avoid cross-request DNS-rebinding reuse.
	const validateHop = (rawUrl: string): Promise<boolean> => {
		let parsed: URL;
		try {
			parsed = new URL(rawUrl);
		} catch {
			return Promise.resolve(false);
		}
		if (allowedScheme.has(parsed.protocol)) return Promise.resolve(true);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return Promise.resolve(false);
		return validateUrl(rawUrl).then((r) => r.ok).catch(() => false);
	};
	const offFetch = client.on("Fetch.requestPaused", (params, sessionId) => {
		const requestId = typeof params.requestId === "string" ? params.requestId : "";
		if (!requestId) return;
		const rawUrl = typeof (params.request as { url?: unknown } | undefined)?.url === "string"
			? (params.request as { url: string }).url
			: "";
		void validateHop(rawUrl).then(async (allowed) => {
			if (client.isClosed()) return;
			if (allowed) {
				await client.send("Fetch.continueRequest", { requestId }, sessionId);
				return;
			}
			try {
				const host = new URL(rawUrl).hostname;
				if (host) blockedHosts.push(host);
			} catch {}
			await client.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId);
		}).catch(() => {});
	});
	const offAttach = client.on("Target.attachedToTarget", (params) => {
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
		if (!sessionId) return;
		const waiting = params.waitingForDebugger === true;
		attachedSessions.add(sessionId);
		void (async () => {
			try {
				if (client.isClosed()) return;
				await client.send("Fetch.enable", FETCH_ENABLE, sessionId).catch(() => {});
				await client.send("Target.setAutoAttach", AUTO_ATTACH_ON, sessionId).catch(() => {});
			} finally {
				if (waiting && !client.isClosed()) await client.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
			}
		})();
	});
	const offDetach = client.on("Target.detachedFromTarget", (params) => {
		if (typeof params.sessionId === "string") attachedSessions.delete(params.sessionId);
	});
	await client.send("Fetch.enable", FETCH_ENABLE);
	await client.send("Target.setAutoAttach", AUTO_ATTACH_ON).catch(() => {});
	return {
		blockedHosts,
		close: async () => {
			offFetch();
			offAttach();
			offDetach();
			if (client.isClosed()) return;
			await client.send("Target.setAutoAttach", AUTO_ATTACH_OFF).catch(() => {});
			for (const sessionId of attachedSessions) await client.send("Fetch.disable", {}, sessionId).catch(() => {});
			attachedSessions.clear();
			await client.send("Fetch.disable").catch(() => {});
		},
	};
}
