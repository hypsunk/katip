import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
	clearSciDbCapturedCookie,
	getSciDbCapturedCookieHeader,
	resetSciDbInteractiveClearanceForTests,
	ScidbBrowserError,
	scidbInteractiveClearanceEnabled,
	scidbInteractiveClearanceTimeoutMs,
	type SciDbInteractiveClearanceResult,
} from "../extensions/research-tools/databases/scidb-browser.js";
import {
	resetSciDbTransportForTests,
	SciDbBlockedError,
	searchSciDb,
	setSciDbBrowserHooksForTests,
	setSciDbTransportHooksForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import { SCIDB_OFFICIAL_MIRRORS } from "../extensions/research-tools/databases/scidb-mirrors.js";

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
	"KATIP_HOME",
	"KATIP_SCIDB_BROWSER",
	"KATIP_SCIDB_INTERACTIVE",
	"KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS",
	"KATIP_SCIDB_PROBE",
	"KATIP_NO_REQUEST_PACING",
	"ANNAS_ARCHIVE_COOKIE",
	"ANNAS_ARCHIVE_MIRROR",
	"ANNAS_ARCHIVE_MIRRORS",
] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function recordPage(title: string): string {
	return `<html><body><div id="left-side-menu"><div>DOI: 10.1038/nature14539</div><div class="font-bold">${title}</div></div><div id="toggled-menu"></div></body></html>`;
}

function manualCheckUrl(): string {
	return `${SCIDB_OFFICIAL_MIRRORS[0]}/scidb/10.1038/nature14539/`;
}

function challengeResponse(): Response {
	return new Response("<html><title>DDoS-Guard</title>Checking your browser</html>", { status: 403 });
}

function socketError(code: string): TypeError {
	const error = new TypeError("fetch failed");
	Object.assign(error, { cause: Object.assign(new Error(code), { code }) });
	return error;
}

beforeEach(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	home = mkdtempSync(join(tmpdir(), "katip-scidb-interactive-"));
	for (const key of ENV_KEYS) {
		if (key !== "KATIP_HOME") delete process.env[key];
	}
	process.env.KATIP_HOME = home;
	resetSciDbTransportForTests();
	resetSciDbInteractiveClearanceForTests();
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	resetSciDbTransportForTests();
	resetSciDbInteractiveClearanceForTests();
	restoreEnv();
	rmSync(home, { recursive: true, force: true });
});

test("scidbInteractiveClearanceEnabled varsayılan açıktır ve 0/false/off/no ile kapanır", () => {
	delete process.env.KATIP_SCIDB_INTERACTIVE;
	assert.equal(scidbInteractiveClearanceEnabled(), true);

	for (const on of ["1", "true", "yes", "on"]) {
		process.env.KATIP_SCIDB_INTERACTIVE = on;
		assert.equal(scidbInteractiveClearanceEnabled(), true, on);
	}
	for (const off of ["0", "false", "off", "no"]) {
		process.env.KATIP_SCIDB_INTERACTIVE = off;
		assert.equal(scidbInteractiveClearanceEnabled(), false, off);
	}
});

test("scidbInteractiveClearanceTimeoutMs varsayılan 180000 ve 30000-600000 aralığına kırpılır", () => {
	delete process.env.KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS;
	assert.equal(scidbInteractiveClearanceTimeoutMs(), 180_000);

	process.env.KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS = "1000";
	assert.equal(scidbInteractiveClearanceTimeoutMs(), 30_000);

	process.env.KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS = "9999999";
	assert.equal(scidbInteractiveClearanceTimeoutMs(), 600_000);

	process.env.KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS = "geçersiz";
	assert.equal(scidbInteractiveClearanceTimeoutMs(), 180_000);
});

test("etkileşimli clearance bir kez açılır ve ikinci tarayıcı denemesi kaydı çözer", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	const interactiveCalls: string[] = [];
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserCalls += 1;
			if (browserCalls === 1) throw new ScidbBrowserError("manuel", { manualCheckRequired: true });
			if (browserCalls === 2) throw new ScidbBrowserError("DDoS-Guard JS challenge", { challengeDetected: true });
			if (browserCalls === 3) throw new ScidbBrowserError("chrome-error net::ERR_CONNECTION_RESET", { networkBlocked: true });
			return { body: recordPage("Interactive Clearance"), status: 200, url };
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls.push(url);
			return { cleared: true, url, cookieNames: ["__ddg1"] };
		},
	});
	globalThis.fetch = (async () => challengeResponse()) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const record = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(record.title, "Interactive Clearance");
	assert.deepEqual(interactiveCalls, [manualCheckUrl()]);
	assert.equal(browserCalls, 4);
});

test("etkileşimli clearance tamamlanamazsa manuel doğrulama hatası korunur", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	const interactiveCalls: string[] = [];
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserCalls += 1;
			if (browserCalls === 1) throw new ScidbBrowserError("manuel", { manualCheckRequired: true });
			if (browserCalls === 2) throw new ScidbBrowserError("DDoS-Guard JS challenge", { challengeDetected: true });
			throw new ScidbBrowserError("chrome-error net::ERR_CONNECTION_RESET", { networkBlocked: true });
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls.push(url);
			return { cleared: false, reason: "pencere kapatıldı" };
		},
	});
	globalThis.fetch = (async () => challengeResponse()) as typeof fetch;

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.equal(error.manualCheckRequired, true);
			assert.equal(error.blockCategory, "bot_challenge");
			assert.equal(error.infraBlocked, false);
			assert.equal(error.allMirrorsExhausted, false);
			assert.match(error.shortReason, /scidb:clearance/);
			assert.match(error.shortReason, /annas-archive\.gl/);
			assert.match(error.shortReason, /pencere kapatıldı/);
			assert.match(error.message, /pencere kapatıldı/);
			return true;
		},
	);
	assert.deepEqual(interactiveCalls, [manualCheckUrl()]);
});

test("allowInteractiveBrowser=false etkileşimli clearance hook'unu çağırmaz", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	let interactiveCalls = 0;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async () => {
			browserCalls += 1;
			throw new ScidbBrowserError("manuel", { manualCheckRequired: true });
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls += 1;
			return { cleared: true, url, cookieNames: ["__ddg1"] };
		},
	});
	globalThis.fetch = (async () => challengeResponse()) as typeof fetch;

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", limit: 1, allowInteractiveBrowser: false }),
		(error: unknown) => error instanceof SciDbBlockedError && error.manualCheckRequired === false,
	);
	assert.equal(interactiveCalls, 0);
	assert.equal(browserCalls, 0);
});

test("yakalanan çerez yokken ANNAS_ARCHIVE_COOKIE ortam çerezi HTTP isteğine eklenir", async () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	process.env.KATIP_SCIDB_PROBE = "0";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1=env-cookie";
	clearSciDbCapturedCookie();
	// No test setter exists for capturedCookieHeader; real Chrome is never launched
	// here, so only the environment fallback of scidbCookie() can be covered.
	assert.equal(getSciDbCapturedCookieHeader(), undefined);

	let sentCookie: string | null = null;
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		sentCookie = new Headers(init?.headers).get("cookie");
		return new Response(recordPage("Env Cookie"), { status: 200 });
	}) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	assert.equal(sentCookie, "__ddg1=env-cookie");
});

test("ön yoklama tüm aynalarda ECONNRESET görünce pencereyi HTTP DOI denemelerinden önce açar", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "1";
	const httpPaths: string[] = [];
	let browserCalls = 0;
	const interactiveCalls: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = new URL(String(input));
		httpPaths.push(`${url.host}${url.pathname}`);
		throw socketError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserCalls += 1;
			return { body: recordPage("Probe Reset Cleared"), status: 200, url };
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls.push(url);
			return { cleared: true, url, cookieNames: ["__ddg1"] };
		},
	});

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const record = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(record.title, "Probe Reset Cleared");
	assert.deepEqual(interactiveCalls, [manualCheckUrl()]);
	assert.equal(browserCalls, 1);
	assert.ok(httpPaths.length > 0);
	assert.ok(httpPaths.every((path) => path.endsWith("/scidb")), `unexpected DOI HTTP attempts: ${httpPaths.join(", ")}`);
});

test("yoklama kapalıyken HTTP turu tüm aynalarda ECONNRESET görünce pencere açılır ve koşu sürer", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	const interactiveCalls: string[] = [];
	globalThis.fetch = (async () => {
		throw socketError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserCalls += 1;
			return { body: recordPage("HTTP Reset Cleared"), status: 200, url };
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls.push(url);
			return { cleared: true, url, cookieNames: ["__ddg1"] };
		},
	});

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const record = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(record.title, "HTTP Reset Cleared");
	assert.deepEqual(interactiveCalls, [manualCheckUrl()]);
	assert.equal(browserCalls, 1);
});

test("ağ sıfırlaması penceresi kapatılırsa altyapı hatası pencere nedeniyle raporlanır", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	process.env.KATIP_SCIDB_INTERACTIVE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_PROBE = "0";
	let browserCalls = 0;
	const interactiveCalls: string[] = [];
	globalThis.fetch = (async () => {
		throw socketError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserCalls += 1;
			throw new ScidbBrowserError(`chrome-error net::ERR_CONNECTION_RESET (${url})`, { networkBlocked: true });
		},
		openInteractiveClearance: async (url): Promise<SciDbInteractiveClearanceResult> => {
			interactiveCalls.push(url);
			return { cleared: false, reason: "pencere kapatıldı" };
		},
	});

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.equal(error.infraBlocked, true);
			assert.equal(error.allMirrorsExhausted, true);
			assert.equal(error.blockCategory, "network_reset");
			assert.match(error.message, /pencere kapatıldı/);
			return true;
		},
	);
	assert.deepEqual(interactiveCalls, [manualCheckUrl()]);
	assert.equal(browserCalls, SCIDB_OFFICIAL_MIRRORS.length);
});
