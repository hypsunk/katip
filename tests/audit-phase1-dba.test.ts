import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import {
	type CdpSocket,
	denyScidbDownloads,
	fetchScidbViaBrowser,
	installScidbRequestGuard,
	openSciDbInteractiveClearance,
	openSocket,
	resetSciDbInteractiveClearanceForTests,
	ScidbBrowserError,
	validateScidbCdpWebSocketUrl,
	waitForChallenge,
} from "../extensions/research-tools/databases/scidb-browser.js";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

beforeEach(() => {
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	resetSciDbInteractiveClearanceForTests();
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	globalThis.WebSocket = originalWebSocket;
	resetSciDbInteractiveClearanceForTests();
	if (originalGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalGap;
});

function createPubMedHook(loadConfig?: () => unknown) {
	let resultHandler: ((event: Record<string, unknown>, ctx?: unknown) => Promise<unknown>) | undefined;
	registerPubMedFetchFallback(
		{
			on(name: string, handler: (event: Record<string, unknown>, ctx?: unknown) => Promise<unknown>) {
				if (name === "tool_result") resultHandler = handler;
				return () => {};
			},
		} as never,
		loadConfig ? { loadConfig: loadConfig as never } : {},
	);
	assert.ok(resultHandler);
	return resultHandler;
}

function pubmedResultEvent(overrides: Record<string, unknown> = {}) {
	return {
		type: "tool_result",
		toolCallId: "call-dba01",
		toolName: "fetch_content",
		input: { urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"] },
		content: [{ type: "text", text: "getirildi" }],
		structuredContent: { responseId: "r1", urls: [] },
		details: { urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"], urlCount: 1, successful: 0, responseId: "r1" },
		...overrides,
	};
}

test("DBA-01: tool_result else branch skips repair when input.auth is set", async () => {
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("", { status: 200 });
	}) as typeof fetch;

	const onResult = createPubMedHook();
	const out = await onResult(
		pubmedResultEvent({
			input: { urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/"], auth: { bearer: "secret" } },
			structuredContent: {
				responseId: "r1",
				urls: [{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", title: "", content: "short", error: null }],
			},
		}),
	);
	assert.equal(out, undefined);
	assert.equal(fetchCalls, 0);
});

test("DBA-01: tool_result else branch fails closed on invalid domainPolicy config", async () => {
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("", { status: 200 });
	}) as typeof fetch;

	const onResult = createPubMedHook(() => ({ fetchContent: { domainPolicy: { deny: [123] } } }));
	const out = await onResult(pubmedResultEvent());
	assert.equal(out, undefined);
	assert.equal(fetchCalls, 0);
});

test("DBA-01: tool_result else branch enforces domainPolicy deny for missing and existing entries", async () => {
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("", { status: 200 });
	}) as typeof fetch;

	const onResult = createPubMedHook(() => ({
		fetchContent: { domainPolicy: { deny: ["pubmed.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"] } },
	}));

	const missingOut = await onResult(
		pubmedResultEvent({
			input: { urls: ["https://pubmed.ncbi.nlm.nih.gov/34291720/", "https://pmc.ncbi.nlm.nih.gov/articles/PMC123456/"] },
		}),
	);
	assert.equal(missingOut, undefined);

	const existingOut = await onResult(
		pubmedResultEvent({
			structuredContent: {
				responseId: "r1",
				urls: [{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", title: "", content: "short", error: null }],
			},
		}),
	);
	assert.equal(existingOut, undefined);
	assert.equal(fetchCalls, 0);
});

test("DBA-01: tool_result else branch extracts domain policy error from content for missing entries", async () => {
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("", { status: 200 });
	}) as typeof fetch;

	const onResult = createPubMedHook();
	const url = "https://pubmed.ncbi.nlm.nih.gov/34291720/";
	const out = await onResult(
		pubmedResultEvent({
			input: { urls: [url] },
			content: [{ type: "text", text: `- ${url}: Error - Blocked hostname by fetch_content domain policy (pubmed.ncbi.nlm.nih.gov)` }],
			structuredContent: { responseId: "r1", urls: [] },
			isError: true,
		}),
	);
	assert.equal(out, undefined);
	assert.equal(fetchCalls, 0);
});

test("DBA-02: validateScidbCdpWebSocketUrl accepts loopback ws:// with matching port and /devtools/ path", () => {
	assert.equal(
		validateScidbCdpWebSocketUrl("ws://127.0.0.1:9222/devtools/page/ABC", 9222),
		"ws://127.0.0.1:9222/devtools/page/ABC",
	);
	assert.equal(
		validateScidbCdpWebSocketUrl("ws://localhost:9222/devtools/browser/XYZ", 9222),
		"ws://localhost:9222/devtools/browser/XYZ",
	);
	assert.equal(
		validateScidbCdpWebSocketUrl("ws://[::1]:9222/devtools/page/IP6", 9222),
		"ws://[::1]:9222/devtools/page/IP6",
	);
});

test("DBA-02: validateScidbCdpWebSocketUrl rejects non-loopback, wrong-port, non-ws, creds, and non-devtools URLs", () => {
	const rejected = [
		"wss://127.0.0.1:9222/devtools/page/1",
		"http://127.0.0.1:9222/devtools/page/1",
		"ws://evil.example:9222/devtools/page/1",
		"ws://127.0.0.1.evil.example:9222/devtools/page/1",
		"ws://[::ffff:127.0.0.1]:9222/devtools/page/1",
		"ws://user:pass@127.0.0.1:9222/devtools/page/1",
		"ws://127.0.0.1:9333/devtools/page/1",
		"ws://127.0.0.1/devtools/page/1",
		"ws://127.0.0.1:0/devtools/page/1",
		"ws://127.0.0.1:9222/other",
		"ws://127.0.0.1:9222/devtools",
		"ws://127.0.0.1:9222/devtools/../admin",
		"not-a-url",
	];
	for (const candidate of rejected) {
		assert.throws(() => validateScidbCdpWebSocketUrl(candidate, 9222), ScidbBrowserError, candidate);
	}
});

test("DBA-02: denyScidbDownloads sends Browser.setDownloadBehavior deny and falls back to Page domain", async () => {
	const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
	const primarySocket: CdpSocket = {
		close: () => {},
		send: async (method, params) => {
			calls.push({ method, params });
			return {};
		},
	};
	await denyScidbDownloads(primarySocket);
	assert.deepEqual(calls, [{ method: "Browser.setDownloadBehavior", params: { behavior: "deny" } }]);

	const fallbackCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
	const fallbackSocket: CdpSocket = {
		close: () => {},
		send: async (method, params) => {
			fallbackCalls.push({ method, params });
			if (method === "Browser.setDownloadBehavior") throw new Error("unsupported");
			return {};
		},
	};
	await denyScidbDownloads(fallbackSocket);
	assert.deepEqual(fallbackCalls, [
		{ method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
		{ method: "Page.setDownloadBehavior", params: { behavior: "deny" } },
	]);
});

test("DBA-02: installScidbRequestGuard enables Fetch interception, allows safe mirror URLs, blocks private/non-http, and fails closed without on()", async () => {
	await assert.rejects(
		() => installScidbRequestGuard({ close: () => {}, send: async () => ({}) }),
		ScidbBrowserError,
	);

	const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
	const handlers = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
	const socket: CdpSocket = {
		close: () => {},
		isClosed: () => false,
		send: async (method, params, sessionId) => {
			sent.push({ method, params, sessionId });
			return {};
		},
		on: (method, handler) => {
			const set = handlers.get(method) ?? new Set();
			set.add(handler);
			handlers.set(method, set);
			return () => { set.delete(handler); };
		},
	};

	const guard = await installScidbRequestGuard(socket, async (rawUrl) => {
		const parsed = new URL(rawUrl);
		if (parsed.hostname === "annas-archive.gl") return { ok: true, url: parsed };
		return { ok: false, reason: `blocked:${parsed.hostname}` };
	});

	assert.equal(sent[0]?.method, "Fetch.enable");
	assert.equal(sent[1]?.method, "Target.setAutoAttach");

	const emitPaused = (requestId: string, url: string) => {
		for (const handler of handlers.get("Fetch.requestPaused") ?? []) {
			handler({ requestId, request: { url } });
		}
	};
	emitPaused("ok-1", "https://annas-archive.gl/scidb/10.1038/nature14539/");
	emitPaused("data-1", "data:text/plain,hello");
	emitPaused("bad-1", "http://127.0.0.1:8080/secret");
	emitPaused("bad-2", "file:///etc/passwd");
	emitPaused("bad-3", "https://internal.corp/admin");

	await new Promise((r) => setTimeout(r, 20));
	const byId = new Map(
		sent
			.filter((entry) => entry.method === "Fetch.continueRequest" || entry.method === "Fetch.failRequest")
			.map((entry) => [String(entry.params?.requestId), entry]),
	);
	assert.equal(byId.get("ok-1")?.method, "Fetch.continueRequest");
	assert.equal(byId.get("data-1")?.method, "Fetch.continueRequest");
	assert.equal(byId.get("bad-1")?.method, "Fetch.failRequest");
	assert.equal(byId.get("bad-1")?.params?.errorReason, "BlockedByClient");
	assert.equal(byId.get("bad-2")?.method, "Fetch.failRequest");
	assert.equal(byId.get("bad-3")?.method, "Fetch.failRequest");
	assert.deepEqual(guard.blockedHosts, ["127.0.0.1", "internal.corp"]);
	await guard.close();
});

test("DBA-02: openSocket ignores invalid /json/list ws URLs and installs download deny + Fetch guard on valid targets", async () => {
	const createdWsUrls: string[] = [];
	const sentMethods: string[] = [];

	class FakeWebSocket {
		readyState = 0;
		onopen: (() => void) | null = null;
		onerror: (() => void) | null = null;
		onclose: (() => void) | null = null;
		onmessage: ((event: MessageEvent) => void) | null = null;
		constructor(url: string) {
			createdWsUrls.push(url);
			queueMicrotask(() => {
				this.readyState = 1;
				this.onopen?.();
			});
		}
		send(raw: string) {
			const msg = JSON.parse(raw) as { id: number; method: string };
			sentMethods.push(msg.method);
			queueMicrotask(() => {
				this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) } as MessageEvent);
			});
		}
		close() {
			this.readyState = 3;
		}
	}
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify([{ type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://evil.example:9222/devtools/page/1" }]),
			{ status: 200 },
		)) as typeof fetch;

	await assert.rejects(() => openSocket(9222, "annas-archive.gl", AbortSignal.timeout(120)));
	assert.deepEqual(createdWsUrls, []);

	globalThis.fetch = (async () =>
		new Response(
			JSON.stringify([
				{ type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/wrong-port" },
				{ type: "page", url: "https://annas-archive.gl/", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/good" },
			]),
			{ status: 200 },
		)) as typeof fetch;

	const socket = await openSocket(9222, "annas-archive.gl", AbortSignal.timeout(1000));
	try {
		assert.deepEqual(createdWsUrls, ["ws://127.0.0.1:9222/devtools/page/good"]);
		assert.ok(sentMethods.includes("Page.enable"));
		assert.ok(sentMethods.includes("Runtime.enable"));
		assert.ok(sentMethods.includes("Browser.setDownloadBehavior"));
		assert.ok(sentMethods.includes("Fetch.enable"));
		assert.ok(sentMethods.includes("Target.setAutoAttach"));
	} finally {
		socket.close();
	}
});

test("DBA-02: waitForChallenge, fetchScidbViaBrowser, and openSciDbInteractiveClearance block unsafe URLs before navigation/launch", async () => {
	const navCalls: string[] = [];
	const socket: CdpSocket = {
		close: () => {},
		send: async (method, params) => {
			navCalls.push(`${method}:${String(params?.url ?? "")}`);
			return {};
		},
	};
	for (const badUrl of ["http://127.0.0.1:8080/secret", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd"]) {
		await assert.rejects(
			() => waitForChallenge(socket, "127.0.0.1", badUrl, { pollMs: 1, readyBudgetMs: 10 }),
			ScidbBrowserError,
		);
		await assert.rejects(
			() => waitForChallenge(socket, "127.0.0.1", badUrl, { useReloadFirst: true, pollMs: 1, readyBudgetMs: 10 }),
			ScidbBrowserError,
		);
		await assert.rejects(() => fetchScidbViaBrowser(badUrl), ScidbBrowserError);
		resetSciDbInteractiveClearanceForTests();
		const interactive = await openSciDbInteractiveClearance(badUrl);
		assert.equal(interactive.cleared, false);
		assert.match(interactive.reason, /güvensiz adres/i);
	}
	assert.deepEqual(navCalls, []);
});
