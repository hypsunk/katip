import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
	detectWafOrCaptcha, extractAcademicIdentifier, fetchAcademicApiMetadata,
	htmlToReadableMarkdown, registerWebFetchFallback,
	type DnsLookupFn, type ScraplingFetchResponse, type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import {
	extractLatexmlTablesMarkdown, fetchNormalizedHtmlPage, fetchPdfByMagicBytes,
	titleOverlapRatio, validateFallbackUrl,
} from "../extensions/research-tools/databases/fetch-content-helpers.js";
import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { resetNcbiRateLimitForTests, withNcbiRateLimit } from "../extensions/research-tools/databases/ncbi-rate-limit.js";
import { createRequestPacer } from "../extensions/research-tools/databases/request-pacer.js";
import {
	closeScidbBrowser, fetchScidbViaBrowser, ScidbBrowserError, waitForChallenge, type CdpSocket,
} from "../extensions/research-tools/databases/scidb-browser.js";
import {
	isAuthenticSciDbProbeResponse, probeSciDbMirrors,
	resetSciDbMirrorProbeForTests, resolvePreferredSciDbMirror,
} from "../extensions/research-tools/databases/scidb-mirrors.js";
import { fetchJson, fetchSemanticScholar, parseRetryAfterMs, postJson } from "../extensions/research-tools/databases/science-database-http.js";
import {
	parseSciDbRecordHtml, resetSciDbTransportForTests, scidbDoi, searchSciDb, setSciDbBrowserHooksForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";

const PUBLIC_LOOKUP: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const RECORD_HTML = '<div id="left-side-menu"><div class="font-bold">OK</div></div>';
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const ENV_KEYS = [
	"KATIP_NO_REQUEST_PACING", "NCBI_MIN_REQUEST_GAP_MS", "SEMANTIC_SCHOLAR_API_KEY",
	"ANNAS_ARCHIVE_COOKIE", "ANNAS_ARCHIVE_MIRROR", "ANNAS_ARCHIVE_MIRRORS",
	"KATIP_SCIDB_PROBE", "KATIP_CHROME_PATH", "KATIP_HOME",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

type AnyEvent = {
	toolName: string;
	input: Record<string, unknown>;
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: { responseId?: string | null; urls: Array<Record<string, unknown>> };
	details?: Record<string, unknown>;
	isError?: boolean;
};

function makeEvent(urls: Array<Record<string, unknown>>, inputUrls?: string[]): AnyEvent {
	return {
		toolName: "fetch_content",
		input: { urls: inputUrls ?? urls.map((u) => String(u.url)) },
		content: [{ type: "text", text: "raw" }],
		structuredContent: { urls },
	};
}

function makeFallbackRunner(options: WebFetchFallbackOptions = {}) {
	let handler: ((e: AnyEvent, ctx?: unknown) => Promise<Partial<AnyEvent> | undefined>) | undefined;
	registerWebFetchFallback({ on: (n: string, fn: typeof handler) => { if (n === "tool_result") handler = fn; return () => {}; } } as never, { lookup: PUBLIC_LOOKUP, ...options });
	assert.ok(handler);
	return (event: AnyEvent, ctx: unknown = {}) => handler!(event, ctx);
}

function makePubMedRunner() {
	let handler: ((e: AnyEvent, ctx?: unknown) => Promise<Partial<AnyEvent> | undefined>) | undefined;
	registerPubMedFetchFallback({ on: (n: string, fn: typeof handler) => { if (n === "tool_result") handler = fn; return () => {}; } } as never);
	assert.ok(handler);
	return (event: AnyEvent, ctx: unknown = {}) => handler!(event, ctx);
}

async function runCookieScript(tag: string, mockFetch: typeof fetch): Promise<{ exitCode: number | string | undefined; logs: string[] }> {
	const origLog = console.log;
	const origExit = process.exitCode;
	const logs: string[] = [];
	globalThis.fetch = mockFetch;
	console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
	process.exitCode = undefined;
	try {
		await import(`../scripts/scidb-cookie.mjs?case=${tag}-${Date.now()}`);
		return { exitCode: process.exitCode, logs };
	} finally {
		console.log = origLog;
		process.exitCode = origExit;
		globalThis.fetch = originalFetch;
	}
}

function makeMockCdpWs(onNavigate?: (socketIndex: number, ws: { onclose: (() => void) | null }) => boolean): typeof WebSocket {
	let opened = 0;
	return class FakeWebSocket {
		onopen: (() => void) | null = null;
		onerror: (() => void) | null = null;
		onclose: (() => void) | null = null;
		onmessage: ((ev: MessageEvent) => void) | null = null;
		readonly idx: number;
		constructor() { this.idx = ++opened; queueMicrotask(() => this.onopen?.()); }
		send(raw: string) {
			const msg = JSON.parse(raw) as { id: number; method: string; params?: { expression?: string } };
			if (msg.method === "Page.navigate" && onNavigate?.(this.idx, this)) return;
			const value = msg.method === "Runtime.evaluate"
				? (msg.params?.expression?.includes("credentials")
					? { body: "<html>ok</html>", status: 200, url: "https://annas-archive.gl/scidb/10.1/a/" }
					: { title: "Record", href: "https://annas-archive.gl/scidb/10.1/a/", readyState: "complete", size: 9000 })
				: undefined;
			queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: value !== undefined ? { result: { value } } : {} }) } as MessageEvent));
		}
		close() {}
	} as unknown as typeof WebSocket;
}

afterEach(async () => {
	globalThis.fetch = originalFetch;
	globalThis.WebSocket = originalWebSocket;
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	resetNcbiRateLimitForTests();
	resetSciDbTransportForTests();
	resetSciDbMirrorProbeForTests();
	await Promise.race([closeScidbBrowser(), new Promise((r) => setTimeout(r, 400))]);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

test("WEB-H1/M1/M2: Scrapling enforces manual redirects, retries=0, UTF-8 JSON, stderr drain, and %PDF- magic", async () => {
	const src = readFileSync("extensions/research-tools/databases/fetch-content-fallback.ts", "utf8");
	assert.match(src, /follow_redirects\s*=\s*False/);
	assert.match(src, /retries\s*=\s*0/);
	assert.match(src, /ensure_ascii\s*=\s*False/);
	assert.doesNotMatch(src, /stdio:\s*\[\s*"ignore",\s*"pipe",\s*"pipe"\s*\]/);
	assert.doesNotMatch(src, /'application\/pdf' in ct\.lower\(\) or raw_bytes\[:5\] == b'%PDF-'/);

	const calledUrls: string[] = [];
	const roguePdf = join(makeTempDir("katip-h1-"), "hop.pdf");
	writeFileSync(roguePdf, "%PDF-1.4", "utf8");
	const run = makeFallbackRunner({
		runScrapling: async (url): Promise<ScraplingFetchResponse> => {
			calledUrls.push(url);
			return { ok: true, status: 302, finalUrl: url, location: "http://169.254.169.254/latest/meta-data/", tempPdfPath: roguePdf } as ScraplingFetchResponse;
		},
	});
	const res = await run(makeEvent([{ url: "https://public.example/start", title: "", content: "", error: "Extracted content appears incomplete", status: 200 }]));
	assert.deepEqual(calledUrls, ["https://public.example/start"]);
	assert.equal(res?.isError, true);
	assert.match(String(res?.structuredContent?.urls[0]?.error ?? ""), /SSRF engeli/u);
	assert.equal(existsSync(roguePdf), false);
});

test("WEB-H2: fetchNormalizedHtmlPage ssrfReason fails closed without calling Scrapling", async () => {
	let scraplingCalled = false;
	const run = makeFallbackRunner({
		fetchApi: (async () => new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })) as typeof fetch,
		runScrapling: async () => { scraplingCalled = true; return { ok: false }; },
	});
	const res = await run(makeEvent([{ url: "https://arxiv.org/pdf/2401.00001.pdf", title: "", content: "", error: "HTTP 403", status: 403 }]));
	assert.equal(scraplingCalled, false);
	assert.equal(res?.isError, true);
	assert.match(String(res?.structuredContent?.urls[0]?.error ?? ""), /SSRF engeli/u);
});

test("WEB-H3: validateFallbackUrl blocks IPv4-embedded/special-use IPv6, reserved IPv4, and localhost..", async () => {
	for (const url of [
		"http://[::127.0.0.1]/", "http://[::7f00:1]/", "http://[64:ff9b::127.0.0.1]/",
		"http://[64:ff9b:1::127.0.0.1]/", "http://[::ffff:0:127.0.0.1]/", "http://[2002:7f00:1::]/",
		"http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/", "http://[fec0::1]/", "http://[100::1]/",
		"http://192.0.0.1/", "http://192.0.2.1/", "http://198.51.100.1/", "http://203.0.113.1/",
		"http://192.88.99.1/", "http://localhost../",
	]) {
		assert.equal((await validateFallbackUrl(url, PUBLIC_LOOKUP)).ok, false, `expected blocked: ${url}`);
	}
	assert.equal((await validateFallbackUrl("http://[2606:2800:220:1:248:1893:25c8:1946]/", PUBLIC_LOOKUP)).ok, true);
});

test("WEB-H4: SciDB requestChain blocks HTTPS->HTTP downgrade & internal redirects before fetching", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=SECRET_SCIDB";
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		seen.push(String(input));
		return new Response("", { status: 302, headers: { location: "http://annas-archive.gl/downgraded" } });
	}) as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }));
	assert.equal(seen.length, 1);

	resetSciDbTransportForTests();
	seen.length = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		seen.push(String(input));
		return new Response("", { status: 302, headers: { location: "https://127.0.0.1/admin" } });
	}) as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }));
	assert.equal(seen.length, 1);
});

test("WEB-H5 & WEB-M21: scidb-cookie.mjs prevents cross-origin cookie leak and exits 1 on redirect loop", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=SECRET_TEST";
	process.env.ANNAS_ARCHIVE_MIRROR = "https://mirror.example";
	const seen: string[] = [];
	const cross = await runCookieScript("h5", (async (input: string | URL | Request) => {
		seen.push(String(input));
		return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
	}) as typeof fetch);
	assert.equal(seen.length, 1);
	assert.equal(cross.exitCode, 2);

	let hops = 0;
	const loop = await runCookieScript("m21", (async () =>
		new Response("", { status: 302, headers: { location: `/scidb/10.1038/nature14539/?check=${++hops}` } })) as typeof fetch);
	assert.equal(loop.exitCode, 1);
	assert.match(loop.logs.join("\n"), /YÖNLENDİRME DÖNGÜSÜ/u);
});

test("WEB-H6: parseRetryAfterMs rejects overflow/hex and publishCooldown caps huge values cleanly", async () => {
	assert.equal(parseRetryAfterMs("1e306"), undefined);
	assert.equal(parseRetryAfterMs("0x10"), undefined);
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = `audit-h6-${Date.now()}`;
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	globalThis.fetch = (async () => new Response("{}", { status: 429, headers: { "retry-after": "1e306" } })) as typeof fetch;
	await assert.rejects(() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/DOI:10.1/a"), undefined, { maxAttempts: 1, baseRetryDelayMs: 0, maxRetryWaitMs: 0 }));

	const statePath = join(tmpdir(), "katip-semantic-scholar", `${createHash("sha256").update(apiKey).digest("hex")}.json`);
	const s1 = JSON.parse(readFileSync(statePath, "utf8")) as { cooldownUntil: unknown };
	assert.equal(typeof s1.cooldownUntil === "number" && Number.isFinite(s1.cooldownUntil), true);

	const before = Date.now();
	globalThis.fetch = (async () => new Response("{}", { status: 429, headers: { "retry-after": "999999999" } })) as typeof fetch;
	await assert.rejects(() => fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/DOI:10.1/b"), undefined, { maxAttempts: 1, maxRetryWaitMs: 1_000 }));
	const s2 = JSON.parse(readFileSync(statePath, "utf8")) as { cooldownUntil: number };
	assert.ok(s2.cooldownUntil - before <= 3_600_000 + 5_000);
});

test("WEB-H7: withNcbiRateLimit recovers after transient malformed .env failure", async () => {
	const home = makeTempDir("katip-h7-");
	const katipDir = join(home, ".katip");
	mkdirSync(katipDir, { recursive: true });
	process.env.KATIP_HOME = home;
	process.env.KATIP_NO_REQUEST_PACING = "0";
	delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	writeFileSync(join(katipDir, ".env"), "INVALID LINE WITHOUT EQUALS\n", "utf8");

	const url = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi");
	await assert.rejects(() => withNcbiRateLimit(url, async () => "first"));
	writeFileSync(join(katipDir, ".env"), "NCBI_MIN_REQUEST_GAP_MS=0\n", "utf8");
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	assert.equal(await withNcbiRateLimit(url, async () => "recovered"), "recovered");
});

test("WEB-H8: scidb-browser WebSocket onclose rejects pending CDP calls without deadlocking queue", async () => {
	const home = makeTempDir("katip-h8-");
	process.env.KATIP_HOME = home;
	process.env.KATIP_CHROME_PATH = process.execPath;
	for (const rel of [join(".state", "scidb-browser", "profile"), join(".katip", ".state", "scidb-browser", "profile")]) {
		const dir = join(home, rel);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "DevToolsActivePort"), "9333\n", "utf8");
	}
	globalThis.fetch = (async (u: string | URL | Request) => {
		const s = String(u);
		if (s.endsWith("/json/version")) return new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/b" }), { status: 200 });
		if (s.endsWith("/json/list")) return new Response(JSON.stringify([{ type: "page", url: "https://annas-archive.gl/", webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/p" }]), { status: 200 });
		return new Response("", { status: 404 });
	}) as typeof fetch;
	globalThis.WebSocket = makeMockCdpWs((idx, ws) => {
		if (idx !== 1) return false;
		queueMicrotask(() => ws.onclose?.());
		return true;
	});
	const race = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("STALLED")), ms))]);
	await assert.rejects(() => race(fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1/a/"), 300), (e: unknown) => e instanceof Error && e.message !== "STALLED");
	const second = await race(fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1/a/"), 1500);
	assert.equal(second.status, 200);
});

test("WEB-H9: out-of-range numeric HTML entities never throw RangeError across all 3 decoders", async () => {
	assert.match(htmlToReadableMarkdown("<article><h1>&#x110000; &#99999999; &#xD800;</h1></article>", "fb").markdown, /&#x110000;/);
	assert.equal(typeof detectWafOrCaptcha({ status: 202, body: "&#99999999;" }), "string");
	const rec = parseSciDbRecordHtml('<div id="left-side-menu"><div class="font-bold">T &#x110000;</div></div>', "https://annas-archive.gl/scidb/10.1/a/");
	assert.match(String(rec.title), /&#x110000;/);

	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=ok";
	process.env.ANNAS_ARCHIVE_MIRROR = "https://mirror.example";
	const out = await runCookieScript("h9", (async () => new Response("<html><head><title>Bad &#x110000;</title></head></html>", { status: 200 })) as typeof fetch);
	assert.equal(out.exitCode, 0);
	assert.match(out.logs.join("\n"), /&#x110000;/);
});

test("WEB-H10: runScraplingPython checks signal.aborted before spawn (no uncaught ENOENT)", async () => {
	const uncaught: Error[] = [];
	const onErr = (err: Error) => { uncaught.push(err); };
	process.prependListener("uncaughtException", onErr);
	try {
		const ac = new AbortController();
		const run = makeFallbackRunner({
			probeScrapling: () => ({ available: true, pythonCommand: "nonexistent-katip-python-xyz-999" }),
			lookup: async () => { ac.abort(); return [{ address: "93.184.216.34", family: 4 }]; },
			fetchApi: (async () => new Response("{}", { status: 404 })) as typeof fetch,
		});
		await run(makeEvent([{ url: "https://example.org/p", title: "", content: "", error: "HTTP 403", status: 403 }]), { signal: ac.signal });
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(uncaught.length, 0, uncaught[0]?.message);
	} finally {
		process.removeListener("uncaughtException", onErr);
	}
});

test("WEB-M3: Tier 2 Semantic Scholar honors shared fetchSemanticScholar cooldown on default fetch", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = `audit-m3-${Date.now()}`;
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const dir = join(tmpdir(), "katip-semantic-scholar");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${createHash("sha256").update(apiKey).digest("hex")}.json`), JSON.stringify({ lastStartedAt: Date.now(), cooldownUntil: Date.now() + 60_000 }), "utf8");
	let s2Hits = 0;
	globalThis.fetch = (async (u: string | URL | Request) => { if (String(u).includes("api.semanticscholar.org")) s2Hits += 1; return new Response("{}", { status: 404 }); }) as typeof fetch;
	await fetchAcademicApiMetadata({ kind: "doi", doi: "10.1000/s2-quota" });
	assert.equal(s2Hits, 0);
});

test("WEB-M4: response bodies are canceled on errors/redirects and mirror probe streams <=16 KB", async () => {
	let canceledGet = false, canceledPost = false, canceledApi = false, canceledRedirect = false;
	globalThis.fetch = (async () => ({ ok: false, status: 429, statusText: "429", headers: new Headers(), body: { cancel: async () => { canceledGet = true; } } }) as unknown as Response) as typeof fetch;
	await fetchJson(new URL("https://example.org/a")).catch(() => {});
	globalThis.fetch = (async () => ({ ok: false, status: 500, statusText: "500", headers: new Headers(), body: { cancel: async () => { canceledPost = true; } } }) as unknown as Response) as typeof fetch;
	await postJson(new URL("https://example.org/a"), {}).catch(() => {});
	await fetchAcademicApiMetadata({ kind: "clinicaltrials", id: "NCT00000001" }, {
		fetchApi: (async () => ({ ok: false, status: 404, headers: new Headers(), body: { cancel: async () => { canceledApi = true; } } }) as unknown as Response) as typeof fetch,
	});
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let hops = 0;
	globalThis.fetch = (async () => (++hops === 1
		? { status: 302, headers: new Headers({ location: "/scidb/10.1038/nature14539/?check=1" }), body: { cancel: async () => { canceledRedirect = true; } } } as unknown as Response
		: new Response(RECORD_HTML, { status: 200 }))) as typeof fetch;
	await searchSciDb({ query: "10.1038/nature14539" });

	let chunks = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(c) {
			chunks += 1;
			if (chunks === 1) c.enqueue(new TextEncoder().encode("<html>Anna's Archive SciDB</html>" + "x".repeat(8192)));
			else if (chunks <= 20) c.enqueue(new Uint8Array(8192).fill(0x61));
			else c.close();
		},
	});
	const probed = await probeSciDbMirrors({ mirrors: ["https://mirror.example"], persist: false, fetchFn: (async () => new Response(stream, { status: 200 })) as typeof fetch });
	assert.equal(probed.winner, "https://mirror.example");
	assert.ok(chunks <= 4, `read ${chunks} chunks`);
	assert.deepEqual({ canceledGet, canceledPost, canceledApi, canceledRedirect }, { canceledGet: true, canceledPost: true, canceledApi: true, canceledRedirect: true });
});

test("WEB-M5: pre-aborted & live AbortSignal cancel helper, API, and SciDB fetches", async () => {
	const aborted = new AbortController();
	aborted.abort();
	let calls = 0;
	const countFetch = (async () => { calls += 1; return new Response("ok", { status: 200, headers: { "content-type": "text/html" } }); }) as typeof fetch;
	await fetchNormalizedHtmlPage("https://example.org/p", { fetchApi: countFetch, userAgent: "UA", timeoutMs: 1000, validateUrl: (u) => validateFallbackUrl(u, PUBLIC_LOOKUP), signal: aborted.signal });
	await fetchPdfByMagicBytes("https://example.org/p.pdf", { fetchApi: countFetch, userAgent: "UA", timeoutMs: 1000, validateUrl: (u) => validateFallbackUrl(u, PUBLIC_LOOKUP), signal: aborted.signal });
	await fetchAcademicApiMetadata({ kind: "doi", doi: "10.1000/x" }, { fetchApi: countFetch, readEnv: () => undefined, signal: aborted.signal });
	assert.equal(calls, 0);

	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	const live = new AbortController();
	let sawAborted = false;
	globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => { live.abort(); sawAborted = Boolean(init?.signal?.aborted); return new Response(RECORD_HTML, { status: 200 }); }) as typeof fetch;
	await searchSciDb({ query: "10.1038/nature14539", signal: live.signal });
	assert.equal(sawAborted, true);
});

test("WEB-M6: allowInteractiveBrowser=false blocks browser fallback after all mirrors fail", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	setSciDbBrowserHooksForTests({ enabled: () => true, fetchViaBrowser: async (u) => ({ body: RECORD_HTML, status: 200, url: (browserCalls++, u) }) });
	globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539", allowInteractiveBrowser: false }));
	assert.equal(browserCalls, 0);
});

test("WEB-M7: htmlToReadableMarkdown preserves math/generics, avoids double-decode, decodes Turkish HTML4 entities", () => {
	const out = htmlToReadableMarkdown("<article><h2>Comparing x &lt; 1 and y &gt; 2</h2><ul><li>Vector&lt;int&gt;</li><li>a &amp;lt; b</li></ul><p>T&uuml;rkiye&rsquo;de &ouml;&ccedil;e</p></article>", "fb");
	assert.match(out.markdown, /## Comparing x < 1 and y > 2/);
	assert.match(out.markdown, /- Vector<int>/);
	assert.match(out.markdown, /- a &lt; b/);
	assert.match(out.markdown, /Türkiye’de öçe/);
});

test("WEB-M8 & WEB-M9: safe URI decoding, clean DOI extraction, and anchored /search check", async () => {
	assert.doesNotThrow(() => extractAcademicIdentifier("https://doi.org/10.1000/100%ZZ"));
	assert.deepEqual(extractAcademicIdentifier("https://link.springer.com/content/pdf/10.1007/s10462-022-10246-w.pdf"), { kind: "doi", doi: "10.1007/s10462-022-10246-w" });
	assert.deepEqual(extractAcademicIdentifier("https://www.biorxiv.org/content/10.1101/2024.01.01.573800v1.full.pdf"), { kind: "doi", doi: "10.1101/2024.01.01.573800v1" });
	assert.deepEqual(extractAcademicIdentifier("https://doi.org/10.1007%2Fs10462-022-10246-w"), { kind: "doi", doi: "10.1007/s10462-022-10246-w" });
	assert.deepEqual(extractAcademicIdentifier("https://doi.org/10.1002/1097-0142(19900101)"), { kind: "doi", doi: "10.1002/1097-0142(19900101)" });
	assert.equal(scidbDoi("https://doi.org/10.1038/nature14539#Sec1"), "10.1038/nature14539");
	assert.equal(scidbDoi("https://annas-archive.gl/scidb/10.1002/%28SICI%291097-4571/"), "10.1002/(SICI)1097-4571");
	assert.equal(scidbDoi("https://doi.org/10.1038%2Fnature14539"), "10.1038/nature14539");
	assert.equal(scidbDoi("doi: 10.1038/nature14539"), "10.1038/nature14539");
	assert.equal(scidbDoi("10.1038/nature14539 deep learning"), undefined);
	assert.doesNotThrow(() => parseSciDbRecordHtml('<iframe src="/v?file=bad%ZZ"></iframe>', "https://annas-archive.gl/scidb/10.1/a/"));

	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	globalThis.fetch = (async () => new Response(RECORD_HTML, { status: 200 })) as typeof fetch;
	const res = await searchSciDb({ query: "10.1234/search.2024" });
	assert.equal(res.mode, "doi");
	assert.equal(res.returned, 1);
});

test("WEB-M10/M11/M12: PubMed canonical dedup, PMC PDF stub preservation, domainPolicy & abort message", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	const run = makePubMedRunner();
	let fetches = 0;
	globalThis.fetch = (async () => { fetches += 1; return new Response("<PubmedArticleSet></PubmedArticleSet>", { status: 200 }); }) as typeof fetch;

	const dup = await run(makeEvent([
		{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", title: "PM", content: "x".repeat(400), error: null },
		{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/", title: "PMC", content: "y".repeat(400), error: null },
	], ["https://pubmed.ncbi.nlm.nih.gov/34291720", "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1234567/"]));
	assert.equal(fetches, 0);
	assert.equal(dup?.structuredContent?.urls.length ?? 2, 2);

	assert.equal(await run(makeEvent([{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/pdf/main.pdf", title: "PDF", content: "PDF extracted to C:\\Temp\\pi-web-pdf\\a.md", error: null }])), undefined);
	assert.equal(await run(makeEvent([{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", title: "", content: "", error: "Blocked hostname by fetch_content domain policy: pubmed.ncbi.nlm.nih.gov" }])), undefined);
	assert.equal(fetches, 0);

	const ac = new AbortController();
	ac.abort();
	const aborted = await run(makeEvent([{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/", title: "", content: "short", error: null }]), { signal: ac.signal });
	assert.doesNotMatch(String(aborted?.structuredContent?.urls[0]?.error ?? ""), /sınırı/u);
	assert.match(String(aborted?.structuredContent?.urls[0]?.error ?? ""), /iptal/iu);
});

test("WEB-M13/M14/L3: healthy 200 reCAPTCHA article, Turkish titleOverlapRatio, LaTeXML annotation-xml", () => {
	const article = `<html><body><article><h1>Usability of reCAPTCHA</h1><p>${"Detailed empirical findings across participants. ".repeat(60)}</p></article><footer><script src="https://www.google.com/recaptcha/api.js"></script></footer></body></html>`;
	assert.equal(detectWafOrCaptcha({ status: 200, body: article }), undefined);
	assert.match(detectWafOrCaptcha({ status: 200, body: '<div class="g-recaptcha"></div>' }) ?? "", /reCAPTCHA/i);
	assert.ok(titleOverlapRatio("turkiyede yapay zeka saglik ogretim calismasi", "Türkiye'de Yapay Zeka Sağlık Öğretim Çalışması") >= 0.9);
	const tbl = extractLatexmlTablesMarkdown('<figure class="ltx_table"><table><tr><th>A</th><th>B</th></tr><tr><td><math><annotation-xml><annotation>tex</annotation><ci>LEAK</ci></annotation-xml>val</td><td>1</td></tr></table></figure>');
	assert.doesNotMatch(tbl.markdown, /LEAK/);
});

test("WEB-M15: createRequestPacer checks KATIP_NO_REQUEST_PACING per call without import freeze", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	const pacer = createRequestPacer();
	delete process.env.KATIP_NO_REQUEST_PACING;
	const t0 = Date.now();
	await pacer(80, async () => {});
	await pacer(80, async () => {});
	assert.ok(Date.now() - t0 >= 60);
});

test("WEB-M17/M23: scidb-mirrors blocks spoofed redirects, snapshots results, isolates caller abort", async () => {
	assert.equal(isAuthenticSciDbProbeResponse(302, "", "//evil.example/block"), false);
	assert.equal(isAuthenticSciDbProbeResponse(302, "", "https://block.isp.example/?url=annas-archive.gl"), false);
	assert.equal(isAuthenticSciDbProbeResponse(302, "", "/btk-block"), false);
	assert.equal(isAuthenticSciDbProbeResponse(302, "", "/scidb/"), true);
	assert.equal(isAuthenticSciDbProbeResponse(302, "", "https://annas-archive.pk/scidb"), true);

	const probed = await probeSciDbMirrors({
		mirrors: ["https://fast.example", "https://slow.example"], persist: false,
		fetchFn: (async (u: string | URL | Request) => String(u).includes("fast")
			? new Response("SciDB Anna's Archive", { status: 200 })
			: (await new Promise((r) => setTimeout(r, 25)), Promise.reject(new Error("late")))) as typeof fetch,
	});
	const len0 = probed.results.length;
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(probed.results.length, len0);

	process.env.KATIP_SCIDB_PROBE = "1";
	globalThis.fetch = (async () => { await new Promise((r) => setTimeout(r, 30)); return new Response("SciDB Anna's Archive", { status: 200 }); }) as typeof fetch;
	const acA = new AbortController();
	const pA = resolvePreferredSciDbMirror({ signal: acA.signal });
	const pB = resolvePreferredSciDbMirror({});
	acA.abort();
	const [, winB] = await Promise.all([pA, pB]);
	assert.ok(winB);
});

test("WEB-M18 & WEB-M20: waitForChallenge handles '|' in <title> and browserStateDir uses KATIP_HOME/.katip/.state", async () => {
	let now = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (m) => m === "Page.navigate" ? {} : { result: { value: { title: "Deep learning | Nature", href: "https://annas-archive.gl/scidb/10.1/a/", readyState: "complete", size: 50_000 } } },
	};
	await waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1/a/", { now: () => now, sleepMs: async (ms) => { now += ms; }, pollMs: 400, readyBudgetMs: 2000 });
	assert.ok(now < 2000);

	const home = makeTempDir("katip-m20-");
	process.env.KATIP_HOME = home;
	process.env.KATIP_CHROME_PATH = process.execPath;
	const canonical = join(home, ".katip", ".state", "scidb-browser", "profile");
	mkdirSync(canonical, { recursive: true });
	writeFileSync(join(canonical, "DevToolsActivePort"), "9334\n", "utf8");
	let probed9334 = false;
	globalThis.fetch = (async (u: string | URL | Request) => {
		const s = String(u);
		if (s.includes(":9334/json/version")) { probed9334 = true; return new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/browser/b" }), { status: 200 }); }
		if (s.includes(":9334/json/list")) return new Response(JSON.stringify([{ type: "page", url: "https://annas-archive.gl/", webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/p" }]), { status: 200 });
		return new Response("", { status: 404 });
	}) as typeof fetch;
	globalThis.WebSocket = makeMockCdpWs();
	await Promise.race([fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1/a/").catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
	assert.equal(probed9334, true);
	assert.equal(existsSync(join(home, ".state")), false);
});

test("WEB-M22 & WEB-L6: scidbCookie strips single quotes/lone CR; parseSciDbRecordHtml handles ASCII ' & // URLs", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	process.env.ANNAS_ARCHIVE_COOKIE = "'__ddg1_=abc\r__ddg8_=def'";
	let sentCookie: string | null = null;
	globalThis.fetch = (async (_u: string | URL | Request, init?: RequestInit) => { sentCookie = new Headers(init?.headers).get("cookie"); return new Response(RECORD_HTML, { status: 200 }); }) as typeof fetch;
	await searchSciDb({ query: "10.1038/nature14539" });
	assert.equal(sentCookie, "__ddg1_=abc __ddg8_=def");

	const rec = parseSciDbRecordHtml('<div id="left-side-menu"><div class="font-bold">T</div><a href="/md5/0123456789abcdef0123456789abcdef">Record in Anna\'s Archive</a><a href="//cdn.example/p.pdf">Download</a></div>', "https://annas-archive.gl/scidb/10.1/a/");
	assert.equal(rec.recordUrl, "https://annas-archive.gl/md5/0123456789abcdef0123456789abcdef");
	assert.equal(rec.downloadUrl, "https://cdn.example/p.pdf");
});

test("WEB-L1/L2/L4: ::1 regex matches loopback errors, Europe PMC quotes DOI, PubMed isolates batch errors", async () => {
	let scraplingCalls = 0;
	const runFallback = makeFallbackRunner({ runScrapling: async () => { scraplingCalls += 1; return { ok: false }; } });
	assert.equal(await runFallback(makeEvent([{ url: "https://rebind.example/x", title: "", content: "", error: "fetch failed: connect ECONNREFUSED ::1:8080" }])), undefined);
	assert.equal(scraplingCalls, 0);

	const apiUrls: string[] = [];
	await fetchAcademicApiMetadata({ kind: "doi", doi: "10.1002/(SICI)1097-4571" }, {
		readEnv: () => undefined,
		fetchApi: (async (u: string | URL | Request) => { apiUrls.push(String(u)); return new Response("{}", { status: 404 }); }) as typeof fetch,
	});
	assert.equal(new URL(apiUrls.find((u) => u.includes("europepmc"))!).searchParams.get("query"), 'DOI:"10.1002/(SICI)1097-4571"');

	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	const pmids = Array.from({ length: 105 }, (_, i) => String(40_000_000 + i));
	globalThis.fetch = (async (input: string | URL | Request) => {
		const ids = (new URL(String(input)).searchParams.get("id") ?? "").split(",");
		if (ids.includes(pmids[100]!)) return new Response("err", { status: 500, statusText: "Server Error" });
		const present = ids.filter((id) => id !== pmids[0]);
		return new Response(`<PubmedArticleSet>${present.map((id) => `<PubmedArticle><MedlineCitation><PMID>${id}</PMID><Article><ArticleTitle>T ${id}</ArticleTitle></Article></MedlineCitation></PubmedArticle>`).join("")}</PubmedArticleSet>`, { status: 200 });
	}) as typeof fetch;
	const pmRes = await makePubMedRunner()(makeEvent(pmids.map((id) => ({ url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`, title: "", content: "s", error: null }))));
	assert.match(String(pmRes?.structuredContent?.urls[0]?.error ?? ""), /kayıt döndürmedi/u);
	assert.match(String(pmRes?.structuredContent?.urls[100]?.error ?? ""), /PubMed API isteği başarısız/u);
});

test("Peer-review #91: scidb-cookie BlockList (fdroid/fec ok, hex ::/96 & Teredo/TEST-NET blocked) & single-pass decodeEntities", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=ok";
	for (const allowed of ["https://fdroid.org", "https://fec.gov", "https://ff.annas-archive.gl"]) {
		process.env.ANNAS_ARCHIVE_MIRROR = allowed;
		const ok = await runCookieScript(`allow-${allowed.slice(8, 12)}`, (async () =>
			new Response("<html><head><title>&#38;lt;script&#38;gt;</title></head></html>", { status: 200 })) as typeof fetch);
		assert.equal(ok.exitCode, 0, `${allowed} must not be rejected as IPv6`);
		assert.match(ok.logs.join("\n"), /&lt;script&gt;/);
		assert.doesNotMatch(ok.logs.join("\n"), /<script>/);
	}
	process.env.ANNAS_ARCHIVE_MIRROR = "https://mirror.example";
	for (const blocked of [
		"https://[::169.254.169.254]/",
		"https://[::10.0.0.1]/",
		"https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
		"https://[2001:db8::1]/",
		"https://192.0.2.1/",
		"https://224.0.0.1/",
	]) {
		const seen: string[] = [];
		const out = await runCookieScript(`blk-${blocked.slice(8, 13)}`, (async (u: string | URL | Request) => {
			seen.push(String(u));
			return new Response("", { status: 302, headers: { location: blocked } });
		}) as typeof fetch);
		assert.equal(seen.length, 1, `redirect to ${blocked} must be blocked`);
		assert.equal(out.exitCode, 2);
	}
	const rec = parseSciDbRecordHtml(
		'<div id="left-side-menu"><div class="font-bold">Title &#38;lt;script&#38;gt; &constructor;</div></div>',
		"https://annas-archive.gl/scidb/10.1/a/",
	);
	assert.equal(rec.title, "Title &lt;script&gt; &constructor;");
	assert.equal(htmlToReadableMarkdown("<article><p>&constructor; &toString;</p></article>", "fb").markdown, "&constructor; &toString;");
});

test("Peer-review #91: scidb-browser rejects send() after silent WHATWG close & waitForChallenge stops on disconnect", async () => {
	// 1. A manual-check page fails fast after 1 eval with manualCheckRequired (never solved).
	let now = 0;
	let evalCalls = 0;
	const manualCheckSocket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") return {};
			evalCalls += 1;
			return {
				result: {
					value: {
						title: "DDoS-Guard",
						href: "https://annas-archive.gl/scidb/10.1/a/",
						readyState: "complete",
						size: 1_800,
						sample: "<div class=\"ddg-captcha-page\">Complete the manual check</div>",
					},
				},
			};
		},
	};
	await assert.rejects(
		() => waitForChallenge(manualCheckSocket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1/a/", {
			now: () => now,
			sleepMs: async (ms) => { now += ms; },
			pollMs: 400,
		}),
		(err: unknown) => err instanceof ScidbBrowserError && err.challengeDetected === true && err.manualCheckRequired === true,
	);
	assert.equal(evalCalls, 1, `expected 1 Runtime.evaluate for the manual check, got ${evalCalls}`);

	// 2. waitForChallenge must abort on the 1st fatal disconnect instead of spinning 120 ticks / 60s.
	now = 0;
	evalCalls = 0;
	const closedSocket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") return {};
			evalCalls += 1;
			throw new Error("Tarayıcı bağlantısı kapandı.");
		},
	};
	await assert.rejects(() =>
		waitForChallenge(closedSocket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1/a/", {
			now: () => now,
			sleepMs: async (ms) => { now += ms; },
			pollMs: 400,
			readyBudgetMs: 60_000,
		}),
	);
	assert.equal(evalCalls, 1, `expected 1 Runtime.evaluate before fail-fast, got ${evalCalls}`);

	// 3. Drop socket between Page.enable and Runtime.enable where ws.send() silently returns undefined (readyState === 3).
	const home = makeTempDir("katip-pr91-");
	process.env.KATIP_HOME = home;
	process.env.KATIP_CHROME_PATH = process.execPath;
	const dir = join(home, ".katip", ".state", "scidb-browser", "profile");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "DevToolsActivePort"), "9335\n", "utf8");
	globalThis.fetch = (async (u: string | URL | Request) => {
		const s = String(u);
		if (s.endsWith("/json/version")) return new Response(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9335/devtools/browser/b" }), { status: 200 });
		if (s.endsWith("/json/list")) return new Response(JSON.stringify([{ type: "page", url: "https://annas-archive.gl/", webSocketDebuggerUrl: "ws://127.0.0.1:9335/devtools/page/p" }]), { status: 200 });
		return new Response("", { status: 404 });
	}) as typeof fetch;
	let opened = 0;
	globalThis.WebSocket = class SilentClosedWs {
		readyState = 1;
		onopen: (() => void) | null = null;
		onerror: (() => void) | null = null;
		onclose: (() => void) | null = null;
		onmessage: ((ev: MessageEvent) => void) | null = null;
		readonly idx: number;
		constructor() { this.idx = ++opened; queueMicrotask(() => this.onopen?.()); }
		send(raw: string) {
			if (this.readyState >= 2) return; // WHATWG spec: returns undefined without throwing
			const msg = JSON.parse(raw) as { id: number; method: string; params?: { expression?: string } };
			if (this.idx === 1 && msg.method === "Page.enable") {
				this.readyState = 3;
				queueMicrotask(() => {
					this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) } as MessageEvent);
					this.onclose?.();
				});
				return;
			}
			const value = msg.method === "Runtime.evaluate"
				? (msg.params?.expression?.includes("credentials")
					? { body: "<html>ok</html>", status: 200, url: "https://annas-archive.gl/scidb/10.1/a/" }
					: { title: "Record", href: "https://annas-archive.gl/scidb/10.1/a/", readyState: "complete", size: 9000 })
				: undefined;
			queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: value !== undefined ? { result: { value } } : {} }) } as MessageEvent));
		}
		close() { this.readyState = 3; }
	} as unknown as typeof WebSocket;
	const ok = await Promise.race([
		fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1/a/"),
		new Promise<never>((_r, rej) => setTimeout(() => rej(new Error("STALLED_AFTER_CLOSE")), 2000)),
	]);
	assert.equal(ok.status, 200);
	assert.ok(opened >= 2, "openSocket should retry on next socket instead of hanging in closed send()");
});
