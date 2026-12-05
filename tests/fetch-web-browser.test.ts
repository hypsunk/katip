import test from "node:test";
import assert from "node:assert/strict";

import {
	buildFetchBrowserArgs,
	buildInPagePdfExpression,
	fetchBrowserEnabled,
	fetchBrowserHeadless,
	fetchViaRealBrowser,
	isChallengeHtml,
	isOkHttpStatus,
	parseFetchBrowserTimeoutMs,
} from "../extensions/research-tools/databases/fetch-web-browser.js";
import {
	BrowserAbortError,
	configuredPort,
	connectCdp,
	fetchBrowserMaxPdfBytes,
	installRequestGuard,
	pickFreeXvfbDisplay,
	sleepAbortable,
	validateCdpWebSocketUrl,
	type CdpClient,
} from "../extensions/research-tools/databases/fetch-web-browser-cdp.js";
import {
	formatFetchBrowserStatus,
	getFetchBrowserConfig,
	parseFetchBrowserPort,
	resolveChromeExecutablePath,
	splitPathDirs,
} from "../src/config/fetch-browser-env.js";

function createMockCdpClient(options: { failAutoAttach?: boolean; failChildFetchEnable?: boolean } = {}) {
	const sent: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
	const listeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
	let closed = false;
	const client: CdpClient = {
		send: async (method, params = {}, sessionId) => {
			sent.push({ method, params, sessionId });
			if (options.failAutoAttach && method === "Target.setAutoAttach") {
				throw new Error("Target.setAutoAttach not supported");
			}
			if (options.failChildFetchEnable && method === "Fetch.enable" && sessionId) {
				throw new Error("Fetch.enable unsupported on target");
			}
			return {};
		},
		evaluate: async () => undefined as never,
		on: (method, handler) => {
			const set = listeners.get(method) ?? new Set();
			set.add(handler);
			listeners.set(method, set);
			return () => {
				set.delete(handler);
				if (set.size === 0) listeners.delete(method);
			};
		},
		close: () => {
			closed = true;
		},
		isClosed: () => closed,
	};
	const emit = (method: string, params: Record<string, unknown>, sessionId?: string): void => {
		for (const handler of listeners.get(method) ?? []) handler(params, sessionId);
	};
	return { client, sent, emit };
}

test("fetch browser: headed args bind 127.0.0.1 and omit automation flags", () => {
	const args = buildFetchBrowserArgs({ port: 4567, profile: "C:\\tmp\\fetch-browser", headless: false });
	assert.ok(!args.some((arg) => arg.startsWith("--headless")));
	assert.ok(!args.includes("--start-minimized"));
	assert.ok(!args.includes("--enable-automation"));
	assert.ok(!args.includes("--disable-blink-features=AutomationControlled"));
	assert.ok(args.includes("--window-position=-32000,-32000"));
	assert.ok(args.includes("--window-size=1400,1000"));
	assert.ok(args.includes("--lang=tr-TR"));
	assert.ok(args.includes("--accept-lang=tr-TR,tr;q=0.9,en;q=0.8"));
	assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
	assert.ok(args.includes("--remote-debugging-port=4567"));
	assert.ok(args.includes("--user-data-dir=C:\\tmp\\fetch-browser"));
	assert.ok(args.includes("--disable-features=Translate,TranslateUI"));
	assert.ok(!args.includes("--no-sandbox"));
	assert.equal(args.at(-1), "about:blank");
});

test("fetch browser: headless args use --headless=new and bind 127.0.0.1", () => {
	const args = buildFetchBrowserArgs({ port: 4568, profile: "/tmp/fetch-browser", headless: true });
	assert.ok(args.includes("--headless=new"));
	assert.ok(!args.includes("--start-minimized"));
	assert.ok(!args.includes("--window-position=-32000,-32000"));
	assert.ok(!args.includes("--enable-automation"));
	assert.ok(!args.includes("--disable-blink-features=AutomationControlled"));
	assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
	assert.ok(args.includes("--remote-debugging-port=4568"));
	assert.ok(args.includes("--disable-features=Translate,TranslateUI"));
});

test("fetch browser: env defaults off (opt-in), accepts 1/true, trims, and preserves test-context guard", () => {
	assert.equal(fetchBrowserEnabled(() => undefined), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "" : undefined)), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "1" : undefined)), true);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? " 1 " : undefined)), true);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "true" : undefined)), true);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? " TRUE " : undefined)), true);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "0" : undefined)), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? " 0 " : undefined)), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "false" : undefined)), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "KATIP_FETCH_BROWSER" ? "yes" : undefined)), false);
	assert.equal(fetchBrowserEnabled((key) => (key === "NODE_TEST_CONTEXT" ? "1" : key === "KATIP_FETCH_BROWSER" ? "1" : undefined)), false);

	assert.equal(fetchBrowserHeadless(() => undefined), false);
	assert.equal(fetchBrowserHeadless((key) => (key === "KATIP_FETCH_BROWSER_HEADLESS" ? "1" : undefined)), true);
	assert.equal(fetchBrowserHeadless((key) => (key === "KATIP_FETCH_BROWSER_HEADLESS" ? " 1 " : undefined)), true);
	assert.equal(fetchBrowserHeadless((key) => (key === "KATIP_FETCH_BROWSER_HEADLESS" ? "0" : undefined)), false);
});

test("fetch browser: timeout defaults to 60 s, rejects trailing garbage, and clamps 5..180 s", () => {
	assert.equal(parseFetchBrowserTimeoutMs(), 60_000);
	assert.equal(parseFetchBrowserTimeoutMs(""), 60_000);
	assert.equal(parseFetchBrowserTimeoutMs("abc"), 60_000);
	assert.equal(parseFetchBrowserTimeoutMs("45000abc"), 60_000);
	assert.equal(parseFetchBrowserTimeoutMs("1000"), 5_000);
	assert.equal(parseFetchBrowserTimeoutMs("12000.4"), 12_000);
	assert.equal(parseFetchBrowserTimeoutMs("45000"), 45_000);
	assert.equal(parseFetchBrowserTimeoutMs("999999"), 180_000);
});

test("fetch browser: configuredPort and parseFetchBrowserPort reject 9222 and out-of-range values", () => {
	const read = (val: string | undefined) => (key: string) => (key === "KATIP_FETCH_BROWSER_PORT" ? val : undefined);
	assert.equal(configuredPort(read(undefined)), undefined);
	assert.equal(configuredPort(read("")), undefined);
	assert.equal(configuredPort(read("0")), undefined);
	assert.equal(configuredPort(read("-5")), undefined);
	assert.equal(configuredPort(read("9222")), undefined);
	assert.equal(configuredPort(read("65536")), undefined);
	assert.equal(configuredPort(read("99999")), undefined);
	assert.equal(configuredPort(read("4567abc")), undefined);
	assert.equal(configuredPort(read("4567.5")), undefined);
	assert.equal(configuredPort(read("1")), 1);
	assert.equal(configuredPort(read(" 4567 ")), 4567);
	assert.equal(configuredPort(read("65535")), 65535);
	assert.equal(parseFetchBrowserPort("9222"), undefined);
	assert.equal(parseFetchBrowserPort("70000"), undefined);
});

test("fetch browser: fetchBrowserMaxPdfBytes defaults to 25 MB and clamps 1..1024 MB", () => {
	const mb = (n: number) => n * 1024 * 1024;
	const read = (val: string | undefined) => (key: string) => (key === "KATIP_FETCH_BROWSER_MAX_PDF_MB" ? val : undefined);
	assert.equal(fetchBrowserMaxPdfBytes(read(undefined)), mb(25));
	assert.equal(fetchBrowserMaxPdfBytes(read("not-a-number")), mb(25));
	assert.equal(fetchBrowserMaxPdfBytes(read("0")), mb(1));
	assert.equal(fetchBrowserMaxPdfBytes(read("-10")), mb(1));
	assert.equal(fetchBrowserMaxPdfBytes(read("12.6")), mb(13));
	assert.equal(fetchBrowserMaxPdfBytes(read("2048")), mb(1024));
});

test("fetch browser: isChallengeHtml checks copy, widget on small pages, and ignores long articles", () => {
	assert.equal(isChallengeHtml("<title>Just a moment...</title>"), true);
	assert.equal(isChallengeHtml("<title>Attention Required! | Cloudflare</title>"), true);
	assert.equal(isChallengeHtml("<p>Checking your browser before accessing</p>"), true);
	assert.equal(isChallengeHtml("<p>Verify you are human</p>"), true);
	assert.equal(isChallengeHtml('<div class="cf-turnstile" data-sitekey="x"></div>'), true);
	assert.equal(
		isChallengeHtml('<iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe>'),
		true,
	);
	assert.equal(isChallengeHtml('<div class="g-recaptcha" data-sitekey="y"></div>'), true);
	assert.equal(isChallengeHtml('<div class="h-captcha" data-sitekey="z"></div>'), true);
	assert.equal(isChallengeHtml('<script src="/cdn-cgi/challenge-platform/h/b"></script>'), true);
	assert.equal(isChallengeHtml('<script src="/page?bm-verify=AAQ"></script>'), true);
	assert.equal(isChallengeHtml("<title>Client Challenge</title>"), true);
	assert.equal(isChallengeHtml('<div id="anubis_challenge"></div>'), true);
	assert.equal(isChallengeHtml('<div id="px-captcha"></div>'), true);
	const longArticle = `<article>${"Akademik metin paragrafi. ".repeat(100)}</article><div class="cf-turnstile"></div>`;
	assert.equal(isChallengeHtml(longArticle), false);
	assert.equal(isChallengeHtml("<html><body><h1>Example</h1></body></html>"), false);
	assert.equal(isChallengeHtml(""), false);
});

test("fetch browser: isOkHttpStatus accepts only 2xx status codes", () => {
	assert.equal(isOkHttpStatus(200), true);
	assert.equal(isOkHttpStatus(204), true);
	assert.equal(isOkHttpStatus(299), true);
	assert.equal(isOkHttpStatus(199), false);
	assert.equal(isOkHttpStatus(301), false);
	assert.equal(isOkHttpStatus(403), false);
	assert.equal(isOkHttpStatus(404), false);
	assert.equal(isOkHttpStatus(500), false);
});

test("fetch browser: validateCdpWebSocketUrl enforces loopback host, ws scheme, and exact port", async () => {
	const okIp = "ws://127.0.0.1:9333/devtools/page/ABC";
	const okLocal = "ws://localhost:9333/devtools/browser/XYZ";
	assert.equal(validateCdpWebSocketUrl(okIp, 9333), okIp);
	assert.equal(validateCdpWebSocketUrl(okLocal, 9333), okLocal);
	assert.equal(validateCdpWebSocketUrl("ws://127.0.0.1:80/devtools/page/1", 80), "ws://127.0.0.1:80/devtools/page/1");
	assert.equal(validateCdpWebSocketUrl("ws://127.0.0.1/devtools/page/1", 80), "ws://127.0.0.1/devtools/page/1");

	for (const bad of [
		"not-a-url",
		"wss://127.0.0.1:9333/devtools/page/1",
		"http://127.0.0.1:9333/devtools/page/1",
		"ws://user:pass@127.0.0.1:9333/devtools/page/1",
		"ws://evil.example:9333/devtools/page/1",
		"ws://0.0.0.0:9333/devtools/page/1",
		"ws://127.0.0.1/devtools/page/1",
	]) {
		assert.throws(() => validateCdpWebSocketUrl(bad, 9333));
	}
	assert.throws(() => validateCdpWebSocketUrl(okIp, 9444));
	await assert.rejects(() => connectCdp("ws://evil.example:9333/devtools/page/1", { expectedPort: 9333 }));

	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(() => connectCdp(okIp, { expectedPort: 9333, signal: aborted.signal }), BrowserAbortError);
	await assert.rejects(() => connectCdp(okIp, { expectedPort: 9333, deadline: Date.now() - 10 }), BrowserAbortError);
});

test("fetch browser: sleepAbortable handles pre-abort, mid-sleep abort, deadline, and completion", async () => {
	const pre = new AbortController();
	pre.abort();
	await assert.rejects(() => sleepAbortable(50, pre.signal, Date.now() + 1_000), BrowserAbortError);

	const active = new AbortController();
	await assert.rejects(() => sleepAbortable(50, active.signal, Date.now() - 1), BrowserAbortError);

	const mid = new AbortController();
	const timer = setTimeout(() => mid.abort(), 15);
	await assert.rejects(() => sleepAbortable(5_000, mid.signal, Date.now() + 10_000), BrowserAbortError);
	clearTimeout(timer);

	await sleepAbortable(10, active.signal, Date.now() + 1_000);
	// Final partial tick (ms > remaining before deadline) must resolve cleanly instead of double-timer aborting.
	await sleepAbortable(5_000, active.signal, Date.now() + 20);
	await sleepAbortable(0, active.signal, Date.now() + 1_000);
});

test("fetch browser env: Windows case-insensitive lookup, PATH quote stripping, parity, and honest label", () => {
	assert.deepEqual(
		splitPathDirs(' "C:\\Program Files\\Chrome" ; C:\\Edge ; "" ; ', ";", true),
		["C:\\Program Files\\Chrome", "C:\\Edge"],
	);
	assert.deepEqual(splitPathDirs('/usr/bin:"/opt/bin"', ":", false), ["/usr/bin", '"/opt/bin"']);

	const winPathChrome = "C:\\Program Files\\Custom Chrome\\chrome.exe";
	const foundFromQuotedPath = resolveChromeExecutablePath(
		{ path: `"C:\\Program Files\\Custom Chrome";C:\\Other` },
		(candidate) => candidate === winPathChrome,
		{ platform: "win32", fallbackPaths: [] },
	);
	assert.equal(foundFromQuotedPath, winPathChrome);

	const foundCaseInsensitive = resolveChromeExecutablePath(
		{ katip_chrome_path: "D:\\Tools\\chrome.exe" },
		(candidate) => candidate === "D:\\Tools\\chrome.exe",
		{ platform: "win32", fallbackPaths: [] },
	);
	assert.equal(foundCaseInsensitive, "D:\\Tools\\chrome.exe");

	const foundLinux = resolveChromeExecutablePath(
		{ PATH: "/usr/local/bin:/opt/chrome" },
		(candidate) => candidate === "/opt/chrome/google-chrome-stable",
		{ platform: "linux", fallbackPaths: [] },
	);
	assert.equal(foundLinux, "/opt/chrome/google-chrome-stable");

	const cfg9222 = getFetchBrowserConfig(
		{
			katip_fetch_browser_port: "9222",
			katip_fetch_browser_timeout_ms: "45000abc",
			katip_fetch_browser_max_pdf_mb: "5000",
			katip_fetch_browser: "1",
		},
		() => false,
		{ platform: "win32", fallbackPaths: [] },
	);
	assert.equal(cfg9222.enabled, true);
	assert.equal(cfg9222.port, 0);
	assert.equal(cfg9222.timeoutMs, 60_000);
	assert.equal(cfg9222.maxPdfMb, 1_024);

	const cfgOverflow = getFetchBrowserConfig(
		{ KATIP_FETCH_BROWSER_PORT: "70000" },
		() => false,
		{ platform: "win32", fallbackPaths: [] },
	);
	assert.equal(cfgOverflow.enabled, false);
	assert.equal(cfgOverflow.port, 0);
	assert.equal(
		getFetchBrowserConfig({ KATIP_FETCH_BROWSER: "true" }, () => false, { platform: "win32", fallbackPaths: [] }).enabled,
		true,
	);

	const status = formatFetchBrowserStatus(cfg9222);
	assert.ok(status.includes("ekran dışı pencere"));
	assert.ok(!status.includes("görünür pencere"));
	assert.ok(formatFetchBrowserStatus(cfgOverflow).includes("KATIP_FETCH_BROWSER=1"));
});

test("fetch browser: pickFreeXvfbDisplay skips locked displays and throws when exhausted", () => {
	const occupied = new Set(["/tmp/.X99-lock", "/tmp/.X11-unix/X100"]);
	assert.equal(pickFreeXvfbDisplay((p) => occupied.has(p), 99, 5), ":101");
	assert.throws(() => pickFreeXvfbDisplay(() => true, 99, 3));
});

test("fetch browser: installRequestGuard re-validates every request and guards auto-attached sub-targets", async () => {
	const { client, sent, emit } = createMockCdpClient({ failChildFetchEnable: true });
	let checks = 0;
	const guard = await installRequestGuard(client, async (url) => {
		checks += 1;
		if (checks === 1) return { ok: true, url: new URL(url) };
		return { ok: false, reason: "rebound to private IP" };
	});

	assert.ok(sent.some((c) => c.method === "Target.setAutoAttach" && c.params.flatten === true));
	emit("Fetch.requestPaused", { requestId: "r1", request: { url: "https://rebind.example/a" } });
	await new Promise((r) => setTimeout(r, 15));
	emit("Fetch.requestPaused", { requestId: "r2", request: { url: "https://rebind.example/b" } });
	emit("Fetch.requestPaused", { requestId: "r3", request: { url: "data:text/plain,ok" } });
	emit("Target.attachedToTarget", { sessionId: "child-1", waitingForDebugger: true });
	emit("Fetch.requestPaused", { requestId: "r4", request: { url: "https://rebind.example/c" } }, "child-1");
	await new Promise((r) => setTimeout(r, 25));

	assert.equal(checks, 3);
	assert.ok(sent.some((c) => c.method === "Fetch.continueRequest" && c.params.requestId === "r1"));
	assert.ok(sent.some((c) => c.method === "Fetch.failRequest" && c.params.requestId === "r2"));
	assert.ok(sent.some((c) => c.method === "Fetch.continueRequest" && c.params.requestId === "r3"));
	assert.ok(sent.some((c) => c.method === "Fetch.failRequest" && c.params.requestId === "r4" && c.sessionId === "child-1"));
	assert.ok(sent.some((c) => c.method === "Runtime.runIfWaitingForDebugger" && c.sessionId === "child-1"));
	assert.deepEqual(guard.blockedHosts, ["rebind.example", "rebind.example"]);

	await guard.close();
	assert.ok(sent.some((c) => c.method === "Fetch.disable" && c.sessionId === "child-1"));

	const fallbackMock = createMockCdpClient({ failAutoAttach: true });
	const fallbackGuard = await installRequestGuard(fallbackMock.client, async (url) => ({ ok: true, url: new URL(url) }));
	await fallbackGuard.close();
});

test("fetch browser: buildInPagePdfExpression streams, enforces limits, encodes base64 chunks, and maps errors", async () => {
	const evalExpr = async (mockFetch: unknown, maxBytes: number) => {
		const expr = buildInPagePdfExpression("https://example.org/paper.pdf", maxBytes);
		const fn = new Function("fetch", `return ${expr};`) as (f: unknown) => Promise<Record<string, unknown>>;
		return fn(mockFetch);
	};

	const payload = new Uint8Array(60_000);
	payload.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
	for (let i = 5; i < payload.length; i += 1) payload[i] = i % 251;
	const streamFrom = (chunks: Uint8Array[], onCancel?: () => void) => {
		let idx = 0;
		return {
			getReader: () => ({
				read: async () => (idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true, value: undefined }),
				cancel: async () => {
					onCancel?.();
				},
			}),
		};
	};

	const okRes = await evalExpr(
		async () => ({
			ok: true,
			status: 200,
			url: "https://example.org/paper.pdf",
			headers: new Headers({ "content-type": "application/pdf" }),
			body: streamFrom([payload.subarray(0, 3), payload.subarray(3, 50_000), payload.subarray(50_000)]),
		}),
		100_000,
	);
	assert.equal(okRes.ok, true);
	assert.equal(okRes.base64, Buffer.from(payload).toString("base64"));

	let cancelledLarge = false;
	const tooLargeRes = await evalExpr(
		async () => ({
			ok: true,
			status: 200,
			url: "https://example.org/paper.pdf",
			headers: new Headers(),
			body: streamFrom([payload.subarray(0, 10), payload.subarray(10, 40)], () => {
				cancelledLarge = true;
			}),
		}),
		20,
	);
	assert.deepEqual(tooLargeRes, { ok: false, error: "too_large" });
	assert.equal(cancelledLarge, true);

	let cancelledHtml = false;
	const notPdfRes = await evalExpr(
		async () => ({
			ok: true,
			status: 200,
			url: "https://example.org/paper.pdf",
			headers: new Headers(),
			body: streamFrom([new TextEncoder().encode("<html>not a pdf</html>")], () => {
				cancelledHtml = true;
			}),
		}),
		1_000,
	);
	assert.deepEqual(notPdfRes, {
		ok: false, error: "not_pdf", html: "<html>not a pdf</html>",
		status: 200, url: "https://example.org/paper.pdf", contentType: "text/html",
	});
	assert.equal(cancelledHtml, false);

	const noReaderMissingLen = await evalExpr(
		async () => ({
			ok: true,
			status: 200,
			url: "https://example.org/paper.pdf",
			headers: new Headers(),
			body: null,
			arrayBuffer: async () => {
				throw new Error("should not buffer unknown length");
			},
		}),
		1_000,
	);
	assert.deepEqual(noReaderMissingLen, { ok: false, error: "too_large" });

	const rangeErr = await evalExpr(async () => {
		throw new RangeError("Invalid string length");
	}, 1_000);
	assert.deepEqual(rangeErr, { ok: false, error: "too_large" });

	const corsErr = await evalExpr(async () => {
		throw new TypeError("Failed to fetch");
	}, 1_000);
	assert.deepEqual(corsErr, { ok: false, error: "cors" });

	for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
		const res = await evalExpr(
			async () => ({
				ok: true,
				status: 200,
				url: "https://example.org/paper.pdf",
				headers: new Headers(),
				body: streamFrom([payload.subarray(0, 10)]),
			}),
			badMax,
		);
		assert.deepEqual(res, { ok: false, error: "too_large" });
	}
});

test("fetch browser: fetchViaRealBrowser returns aborted immediately when signal is pre-aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const outcome = await fetchViaRealBrowser("https://example.org/paper.pdf", { signal: controller.signal });
	assert.deepEqual(outcome, {
		ok: false,
		reason: "İstek iptal edildi.",
		challengeDetected: false,
	});
});
