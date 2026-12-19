// CDP WebSocket, port-file, download-deny, request-interception, and URL guards
// shared by the SciDB headless and interactive browser drivers.
import { validateFallbackUrl } from "./fetch-content-helpers.js";
import { type CdpClient, installRequestGuard, type RequestGuard } from "./fetch-web-browser-cdp.js";

export class ScidbBrowserError extends Error {
	readonly networkBlocked: boolean;
	readonly disconnected: boolean;
	readonly challengeDetected: boolean;
	readonly manualCheckRequired: boolean;
	constructor(
		message: string,
		options?: {
			networkBlocked?: boolean;
			disconnected?: boolean;
			challengeDetected?: boolean;
			manualCheckRequired?: boolean;
		},
	) {
		super(message);
		this.networkBlocked = options?.networkBlocked === true;
		this.disconnected = options?.disconnected === true;
		this.challengeDetected = options?.challengeDetected === true;
		this.manualCheckRequired = options?.manualCheckRequired === true;
	}
}

export type CdpSocket = {
	close: () => void;
	isClosed?: () => boolean;
	send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
	on?: (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) => () => void;
};

export type ScidbUrlValidator = (url: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
export type OpenSocketOptions = { validateUrl?: ScidbUrlValidator };

const abortError = (message = "Tarayıcı isteği iptal edildi."): ScidbBrowserError =>
	new ScidbBrowserError(message, { disconnected: true });

function hasUnsafeDevToolsPath(rawPath: string): boolean {
	if (!rawPath.startsWith("/devtools/")) return true;
	if (/[\x00-\x1f\x7f\\]|%2e|%5c/i.test(rawPath)) return true;
	if (rawPath.split("/").includes("..")) return true;
	try {
		const decoded = decodeURIComponent(rawPath);
		if (/[\x00-\x1f\x7f\\]/.test(decoded)) return true;
		if (decoded.split(/[\\/]/).includes("..")) return true;
	} catch {
		return true;
	}
	return false;
}

// Mirrors validateCdpWebSocketUrl in fetch-web-browser-cdp.ts, additionally allowing
// IPv6 loopback (::1) and requiring a /devtools/ path prefix.
export function validateScidbCdpWebSocketUrl(rawUrl: string, expectedPort?: number): string {
	if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
		throw new ScidbBrowserError("Tarayıcı hata ayıklama adresinde kontrol karakteri olamaz.");
	}
	let parsed: URL;
	try { parsed = new URL(rawUrl); } catch { throw new ScidbBrowserError("Geçersiz tarayıcı hata ayıklama WebSocket adresi."); }
	if (parsed.protocol !== "ws:") throw new ScidbBrowserError("Tarayıcı hata ayıklama adresi ws:// olmalıdır.");
	if (!/^ws:\/\//i.test(rawUrl)) {
		throw new ScidbBrowserError("Geçersiz tarayıcı hata ayıklama WebSocket adresi.");
	}
	const afterScheme = rawUrl.replace(/^ws:\/\//i, "");
	const authorityEnd = afterScheme.search(/[/?#]/);
	const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
	if (/[^\x20-\x7e]|\\/.test(rawAuthority)) {
		throw new ScidbBrowserError("Tarayıcı hata ayıklama konağı geçersiz karakter içeriyor.");
	}
	if (parsed.username || parsed.password || rawAuthority.includes("@")) {
		throw new ScidbBrowserError("Tarayıcı hata ayıklama adresinde kimlik bilgisi olamaz.");
	}
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
		throw new ScidbBrowserError(`Güvensiz tarayıcı hata ayıklama konağı reddedildi: ${host}`);
	}
	const rawPort = parsed.port || "80";
	const port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
	if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ScidbBrowserError("Tarayıcı hata ayıklama portu geçersiz.");
	if (expectedPort !== undefined && port !== expectedPort) {
		throw new ScidbBrowserError(`Tarayıcı hata ayıklama portu eşleşmiyor (beklenen: ${expectedPort}, gelen: ${port}).`);
	}
	const rawAfterAuthority = authorityEnd === -1 ? "" : afterScheme.slice(authorityEnd);
	const rawPath = rawAfterAuthority.split(/[?#]/, 1)[0] ?? "";
	if (hasUnsafeDevToolsPath(rawPath) || hasUnsafeDevToolsPath(parsed.pathname)) {
		throw new ScidbBrowserError(`Geçersiz tarayıcı hata ayıklama yolu reddedildi: ${parsed.pathname}`);
	}
	return parsed.toString();
}

export function parseDevToolsActivePort(contents: string): number {
	const lines = contents.split(/\r?\n/);
	const rawPort = (lines[0] ?? "").trim();
	if (!/^\d+$/.test(rawPort)) return 0;
	const port = Number(rawPort);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) return 0;
	const rawWsPath = lines[1] ?? "";
	if (/[\x00-\x1f\x7f]/.test(rawWsPath)) return 0;
	const wsPath = rawWsPath.trim();
	if (wsPath && hasUnsafeDevToolsPath(wsPath)) return 0;
	return port;
}

export async function readValidatedBrowserWsUrl(port: number, signal?: AbortSignal): Promise<string | undefined> {
	if (signal?.aborted) return undefined;
	try {
		const timeout = signal ? AbortSignal.any([AbortSignal.timeout(1500), signal]) : AbortSignal.timeout(1500);
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: timeout });
		if (!response.ok) { await response.body?.cancel().catch(() => {}); return undefined; }
		const info = (await response.json()) as { webSocketDebuggerUrl?: unknown };
		if (typeof info.webSocketDebuggerUrl !== "string") return undefined;
		return validateScidbCdpWebSocketUrl(info.webSocketDebuggerUrl, port);
	} catch {
		return undefined;
	}
}

export async function isValidatedPortAlive(port: number, signal?: AbortSignal): Promise<boolean> {
	return Boolean(await readValidatedBrowserWsUrl(port, signal));
}

export async function denyScidbDownloads(socket: CdpSocket, signal?: AbortSignal): Promise<void> {
	await socket.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(async () => {
		if (signal?.aborted || socket.isClosed?.()) throw abortError();
		await socket.send("Page.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
	});
}

export async function installScidbRequestGuard(
	socket: CdpSocket,
	validateUrl: ScidbUrlValidator = validateFallbackUrl,
): Promise<RequestGuard> {
	if (!socket.on) {
		throw new ScidbBrowserError("Tarayıcı CDP soketi olay dinlemeyi desteklemiyor; istek koruması kurulamadı.");
	}
	const client: CdpClient = {
		send: (method, params, sessionId) => socket.send(method, params, sessionId),
		on: (method, handler) => socket.on!(method, handler),
		evaluate: async <T>(expression: string, evalOptions?: { awaitPromise?: boolean }): Promise<T> => {
			const res = await socket.send("Runtime.evaluate", {
				expression,
				awaitPromise: evalOptions?.awaitPromise === true,
				returnByValue: true,
			});
			return (res.result as { value?: unknown } | undefined)?.value as T;
		},
		close: () => socket.close(),
		isClosed: () => socket.isClosed?.() ?? false,
	};
	return installRequestGuard(client, validateUrl);
}

export function connectScidbCdp(webSocketDebuggerUrl: string, signal?: AbortSignal, expectedPort?: number): Promise<CdpSocket> {
	if (signal?.aborted) return Promise.reject(abortError());
	let validatedUrl: string;
	try {
		validatedUrl = validateScidbCdpWebSocketUrl(webSocketDebuggerUrl, expectedPort);
	} catch (error) {
		return Promise.reject(error instanceof ScidbBrowserError ? error : new ScidbBrowserError(error instanceof Error ? error.message : String(error)));
	}
	const { promise, resolve, reject } = Promise.withResolvers<CdpSocket>();
	const socket = new WebSocket(validatedUrl);
	const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
	const listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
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
	const cleanupHandshake = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
	const onAbort = (): void => { cleanupHandshake(); closeSocket(); if (!opened) reject(abortError()); };
	const timer = setTimeout(() => {
		cleanupHandshake();
		closeSocket();
		reject(new ScidbBrowserError("Tarayıcı bağlantısı zaman aşımına uğradı.", { disconnected: true }));
	}, 10_000);
	timer.unref?.();
	signal?.addEventListener("abort", onAbort, { once: true });
	socket.onopen = () => {
		opened = true;
		cleanupHandshake();
		resolve({
			close: closeSocket,
			isClosed: isSocketClosed,
			on: (method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) => {
				const set = listeners.get(method) ?? new Set();
				set.add(handler);
				listeners.set(method, set);
				return () => { set.delete(handler); if (set.size === 0) listeners.delete(method); };
			},
			send: (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
				if (isSocketClosed()) return Promise.reject(new ScidbBrowserError(closeReason, { disconnected: true }));
				const { promise: p, resolve: sendResolve, reject: sendReject } = Promise.withResolvers<Record<string, unknown>>();
				const id = ++nextId;
				pending.set(id, { resolve: sendResolve, reject: sendReject });
				try { socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })); } catch (error) {
					pending.delete(id);
					sendReject(new ScidbBrowserError(error instanceof Error ? error.message : String(error), { disconnected: true }));
				}
				return p;
			},
		});
	};
	socket.onerror = () => { cleanupHandshake(); if (!opened) reject(new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı açılamadı.", { disconnected: true })); failPending("Tarayıcı hata ayıklama bağlantısında hata oluştu."); };
	socket.onclose = () => { cleanupHandshake(); if (!opened) reject(new ScidbBrowserError("Tarayıcı hata ayıklama bağlantısı kapandı.", { disconnected: true })); failPending("Tarayıcı hata ayıklama bağlantısı kapandı."); };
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
		if (data.error) entry.reject(new ScidbBrowserError(data.error.message ?? "CDP hatası"));
		else entry.resolve(data.result ?? {});
	};
	return promise;
}
