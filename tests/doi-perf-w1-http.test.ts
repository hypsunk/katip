import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";

import {
	buildChromeLaunchArgs,
	fetchScidbViaBrowser,
	isScidbBrowserChallenge,
	isScidbBrowserNetworkError,
	SCIDB_MAX_ERROR_PAGE_RELOADS,
	SCIDB_NETWORK_ERROR_BUDGET_MS,
	ScidbBrowserError,
	scidbNavigationRetryable,
	waitForChallenge,
	type CdpSocket,
} from "../extensions/research-tools/databases/scidb-browser.js";
import {
	isScidbInfraBlocked,
	markScidbInfraBlocked,
	resetScidbInfraBlockForTests,
	resetSciDbTransportForTests,
	SCIDB_INFRA_BLOCK_TTL_MS,
	SCIDB_OFFICIAL_MIRRORS,
	SciDbBlockedError,
	searchSciDb,
	setSciDbBrowserHooksForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	resolveArxivDoisBatch,
	S2_BATCH_SIZE,
} from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import {
	postSemanticScholar,
	SEMANTIC_SCHOLAR_MIN_GAP_MS,
} from "../extensions/research-tools/databases/science-database-http.js";
import { UNPAYWALL_MIN_GAP_MS } from "../extensions/research-tools/databases/science-database-unpaywall.js";
import {
	resolveCrossrefMailto,
	scienceDatabaseSearch,
} from "../extensions/research-tools/databases/science-databases.js";

const originalFetch = globalThis.fetch;
const envKeys = [
	"KATIP_NO_REQUEST_PACING",
	"KATIP_HOME",
	"SEMANTIC_SCHOLAR_API_KEY",
	"CROSSREF_MAILTO",
	"NCBI_EMAIL",
	"UNPAYWALL_EMAIL",
	"OPENALEX_MAILTO",
	"ANNAS_ARCHIVE_MIRROR",
	"ANNAS_ARCHIVE_COOKIE",
	"KATIP_SCIDB_BROWSER",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const key of envKeys) {
		const value = originalEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	resetSciDbTransportForTests();
	resetScidbInfraBlockForTests();
});

function networkError(code: string): TypeError {
	const error = new TypeError("fetch failed");
	error.cause = Object.assign(new Error(`socket ${code}`), { code });
	return error;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function statePathFor(apiKey: string): string {
	const bucket = createHash("sha256").update(apiKey).digest("hex");
	return join(tmpdir(), "katip-semantic-scholar", `${bucket}.json`);
}

function createVirtualClock() {
	let currentMs = 1_000_000;
	return {
		now: () => currentMs,
		elapsed: () => currentMs - 1_000_000,
		sleepMs: async (ms: number) => {
			currentMs += Math.max(0, ms);
		},
	};
}

test("scidb-browser retries ERR_CONNECTION_RESET + chrome-error via Page.navigate and fails fast within 30s", async () => {
	const clock = createVirtualClock();
	let navs = 0;
	let reloads = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") {
				navs += 1;
				return { errorText: "net::ERR_CONNECTION_RESET" };
			}
			if (method === "Page.reload") {
				reloads += 1;
				return {};
			}
			if (method === "Runtime.evaluate") {
				return { result: { value: "annas-archive.gl|chrome-error://chromewebdata/|complete|1200" } };
			}
			return {};
		},
	};

	await assert.rejects(
		() =>
			waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: clock.now,
				sleepMs: clock.sleepMs,
			}),
		(error: unknown) => {
			assert.ok(error instanceof ScidbBrowserError);
			assert.equal(error.networkBlocked, true);
			assert.equal(isScidbBrowserNetworkError(error), true);
			assert.match(error.message, /chrome-error/i);
			assert.match(error.message, /ERR_CONNECTION_RESET/i);
			return true;
		},
	);
	assert.equal(navs, 1 + SCIDB_MAX_ERROR_PAGE_RELOADS);
	assert.equal(reloads, 0);
	assert.ok(
		clock.elapsed() <= SCIDB_NETWORK_ERROR_BUDGET_MS,
		`expected <= ${SCIDB_NETWORK_ERROR_BUDGET_MS}ms, got ${clock.elapsed()}ms`,
	);
});

test("scidb-browser retries chrome-error without synchronous errorText via Page.navigate and fails fast within 30s", async () => {
	const clock = createVirtualClock();
	let navs = 0;
	let reloads = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") {
				navs += 1;
				return {};
			}
			if (method === "Page.reload") {
				reloads += 1;
				return {};
			}
			if (method === "Runtime.evaluate") {
				return { result: { value: "This site can't be reached|chrome-error://chromewebdata/|complete|950" } };
			}
			return {};
		},
	};

	await assert.rejects(
		() =>
			waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: clock.now,
				sleepMs: clock.sleepMs,
			}),
		(error: unknown) => {
			assert.ok(error instanceof ScidbBrowserError);
			assert.equal(error.networkBlocked, true);
			return true;
		},
	);
	assert.equal(navs, 1 + SCIDB_MAX_ERROR_PAGE_RELOADS);
	assert.equal(reloads, 0);
	assert.ok(clock.elapsed() <= SCIDB_NETWORK_ERROR_BUDGET_MS);
});

test("scidb-browser recovers on attempt #4 after 3 resets, handles about:blank, expanded transient codes, and >400-char challenges", async () => {
	const clock = createVirtualClock();
	let navs = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") {
				navs += 1;
				if (navs <= 3) return { errorText: "net::ERR_CONNECTION_RESET" };
				return {};
			}
			if (method === "Runtime.evaluate") {
				if (navs <= 3) return { result: { value: "|about:blank|complete|0" } };
				return { result: { value: "Deep learning - Anna's Archive|https://annas-archive.pk/scidb/10.1038/nature14539/|complete|14000" } };
			}
			return {};
		},
	};
	await waitForChallenge(socket, "annas-archive.pk", "https://annas-archive.pk/scidb/10.1038/nature14539/", {
		now: clock.now,
		sleepMs: clock.sleepMs,
	});
	assert.equal(navs, 4);

	for (const code of ["net::ERR_SSL_PROTOCOL_ERROR", "net::ERR_QUIC_PROTOCOL_ERROR", "net::ERR_SOCKET_NOT_CONNECTED"]) {
		assert.equal(scidbNavigationRetryable(code), true, code);
	}
	const longPadding = "<!-- padding -->".repeat(60); // > 900 chars (> 400)
	assert.equal(isScidbBrowserChallenge(200, `${longPadding}<div class="cf-turnstile"></div>`), true);
	assert.equal(isScidbBrowserChallenge(200, `${longPadding}<div id="left-side-menu">altcha study</div>`), false);

	const launchArgs = buildChromeLaunchArgs({ port: 9222, profile: "/tmp/p", headless: true });
	assert.ok(launchArgs.includes("--remote-debugging-address=127.0.0.1"));
	assert.ok(launchArgs.some((arg) => arg.startsWith("--lang=")));

	// Pre-aborted AbortSignal rejects fetchScidbViaBrowser immediately without launching Chrome.
	const ac = new AbortController();
	ac.abort();
	await assert.rejects(
		() => fetchScidbViaBrowser("https://annas-archive.gl/scidb/10.1038/nature14539/", { signal: ac.signal }),
		(error: unknown) => error instanceof ScidbBrowserError && error.disconnected === true,
	);
});

test("scidb-browser fails immediately on non-retryable ERR_NAME_NOT_RESOLVED with networkBlocked", async () => {
	const clock = createVirtualClock();
	let reloads = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") return { errorText: "net::ERR_NAME_NOT_RESOLVED" };
			if (method === "Page.reload") reloads += 1;
			return {};
		},
	};

	await assert.rejects(
		() =>
			waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: clock.now,
				sleepMs: clock.sleepMs,
			}),
		(error: unknown) => {
			assert.ok(error instanceof ScidbBrowserError);
			assert.equal(error.networkBlocked, true);
			assert.match(error.message, /ERR_NAME_NOT_RESOLVED/);
			return true;
		},
	);
	assert.equal(reloads, 0);
	assert.equal(clock.elapsed(), 0);
});

test("scidb-browser fails fast on a manual CAPTCHA check without solving it", async () => {
	const clock = createVirtualClock();
	let reloads = 0;
	let evals = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") return {};
			if (method === "Page.reload") reloads += 1;
			if (method === "Runtime.evaluate") {
				evals += 1;
				return {
					result: {
						value: {
							title: "DDoS-Guard",
							href: "https://annas-archive.gl/scidb/10.1038/nature14539/",
							readyState: "complete",
							size: 1_800,
							sample: "<div class=\"ddg-captcha-page\">Complete the manual check</div>",
						},
					},
				};
			}
			return {};
		},
	};

	await assert.rejects(
		() =>
			waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: clock.now,
				sleepMs: clock.sleepMs,
			}),
		(error: unknown) => {
			assert.ok(error instanceof ScidbBrowserError);
			assert.equal(error.challengeDetected, true);
			assert.equal(error.manualCheckRequired, true);
			return true;
		},
	);
	assert.equal(reloads, 0);
	assert.equal(evals, 1);
	assert.ok(clock.elapsed() <= 500, `expected fail-fast <=500ms, got ${clock.elapsed()}ms`);
});

test("scidb-browser waits out the auto-passing DDoS-Guard JS challenge until the ready budget without solving it", async () => {
	const clock = createVirtualClock();
	let evals = 0;
	const socket: CdpSocket = {
		close: () => {},
		send: async (method) => {
			if (method === "Page.navigate") return {};
			if (method === "Runtime.evaluate") {
				evals += 1;
				return {
					result: {
						value: {
							title: "DDoS-Guard",
							href: "https://annas-archive.gl/.well-known/ddos-guard/js-challenge/",
							readyState: "complete",
							size: 1_800,
						},
					},
				};
			}
			return {};
		},
	};

	await assert.rejects(
		() =>
			waitForChallenge(socket, "annas-archive.gl", "https://annas-archive.gl/scidb/10.1038/nature14539/", {
				now: clock.now,
				sleepMs: clock.sleepMs,
			}),
		(error: unknown) => {
			assert.ok(error instanceof ScidbBrowserError);
			assert.equal(error.challengeDetected, true);
			assert.equal(error.manualCheckRequired, false);
			return true;
		},
	);
	assert.ok(evals > 1, `expected polling before the ready budget, got ${evals} eval(s)`);
	assert.ok(clock.elapsed() >= 12_000, `expected the ready budget to elapse, got ${clock.elapsed()}ms`);
});

test("science-database-scidb infra-block cooldown lasts 10 minutes and resets cleanly for tests", () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	const t0 = 5_000_000;
	assert.equal(SCIDB_INFRA_BLOCK_TTL_MS, 10 * 60 * 1000);
	assert.equal(isScidbInfraBlocked(t0), false);

	markScidbInfraBlocked("ISP reset", t0);
	assert.equal(isScidbInfraBlocked(t0), true);
	assert.equal(isScidbInfraBlocked(t0 + SCIDB_INFRA_BLOCK_TTL_MS - 1), true);
	assert.equal(isScidbInfraBlocked(t0 + SCIDB_INFRA_BLOCK_TTL_MS), false);

	markScidbInfraBlocked("ISP reset 2", t0);
	assert.equal(isScidbInfraBlocked(t0), true);
	resetScidbInfraBlockForTests();
	assert.equal(isScidbInfraBlocked(t0), false);
});

test("science-database-scidb marks infra-block on network-dead mirrors + browser network block and skips next call immediately", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_BROWSER = "0";
	let fetchCalls = 0;
	let browserCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		throw networkError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async () => {
			browserCalls += 1;
			throw new ScidbBrowserError("Tarayıcı chrome-error ağ engeli (net::ERR_CONNECTION_RESET)", { networkBlocked: true });
		},
	});

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		assert.equal(error.allMirrorsExhausted, true);
		assert.equal(error.infraBlocked, true);
		return true;
	});
	// Each mirror retries once on transient ECONNRESET, and browser tries all 3 mirrors (no early break).
	assert.equal(fetchCalls, SCIDB_OFFICIAL_MIRRORS.length * 2);
	assert.equal(browserCalls, SCIDB_OFFICIAL_MIRRORS.length);
	// Browser hook must be off for the persisted cooldown to be consulted.
	setSciDbBrowserHooksForTests();
	assert.equal(isScidbInfraBlocked(), true);

	// Subsequent call returns immediate non-throwing skipped/infra-blocked result with 0 network/browser calls.
	const skipped = await searchSciDb({ query: "10.1038/nature14539" });
	assert.equal(fetchCalls, SCIDB_OFFICIAL_MIRRORS.length * 2);
	assert.equal(browserCalls, SCIDB_OFFICIAL_MIRRORS.length);
	assert.equal(skipped.status, "blocked");
	assert.equal(skipped.skipped, true);
	assert.equal(skipped.infraBlocked, true);
	assert.equal(skipped.returned, 0);
	assert.deepEqual(skipped.results, []);
	assert.equal(skipped.notFound, undefined);
});

test("science-database-scidb does NOT mark infra-block when browser returns a per-DOI HTTP 404", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_SCIDB_BROWSER = "0";
	globalThis.fetch = (async () => {
		throw networkError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => ({ body: "Not Found", status: 404, url }),
	});

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), SciDbBlockedError);
	setSciDbBrowserHooksForTests();
	assert.equal(isScidbInfraBlocked(), false);
});

test("science-database-scidb does not sleep 1500ms across dead mirrors before browser fallback", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	let browserCalledAt = 0;
	const startedAt = Date.now();
	globalThis.fetch = (async () => {
		throw networkError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async () => {
			browserCalledAt = Date.now();
			throw new ScidbBrowserError("chrome-error net::ERR_CONNECTION_RESET", { networkBlocked: true });
		},
	});

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), SciDbBlockedError);
	const elapsedToBrowser = browserCalledAt - startedAt;
	assert.ok(elapsedToBrowser < 1_000, `expected <1000ms without 1500ms dead-mirror sleeps, got ${elapsedToBrowser}ms`);
});

test("S2_BATCH_SIZE is 100 so 158 DOIs split into [100, 58] and 450 DOIs into 5 POSTs", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	assert.equal(S2_BATCH_SIZE, 100);

	const postSizes: number[] = [];
	globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] };
		const ids = body.ids ?? [];
		postSizes.push(ids.length);
		return jsonResponse(
			ids.map((id, idx) => ({
				externalIds: { DOI: id.replace(/^DOI:/, ""), ...(idx === 0 ? { ArXiv: "2401.12345" } : {}) },
			})),
		);
	}) as typeof fetch;

	const dois158 = Array.from({ length: 158 }, (_, i) => `10.1000/paper-${i}`);
	const map158 = await resolveArxivDoisBatch(dois158);
	assert.deepEqual(postSizes, [100, 58]);
	assert.equal(map158.size, 158);
	assert.equal(map158.get("10.1000/paper-0")?.arxivId, "2401.12345");

	postSizes.length = 0;
	const dois450 = Array.from({ length: 450 }, (_, i) => `10.1000/bulk-${i}`);
	const map450 = await resolveArxivDoisBatch(dois450);
	assert.deepEqual(postSizes, [100, 100, 100, 100, 50]);
	assert.equal(map450.size, 450);
});

async function driveTimers<T>(t: TestContext, promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
	try {
		const outcome: { value?: T; error?: unknown } = {};
		let settled = false;
		promise.then(
			(value) => {
				outcome.value = value;
				settled = true;
			},
			(error: unknown) => {
				outcome.error = error;
				settled = true;
			},
		);
		for (let i = 0; i < 4_000 && !settled; i += 1) {
			await new Promise((resolve) => setImmediate(resolve));
			t.mock.timers.tick(100);
		}
		if (!settled) throw new Error("Timed out driving fake timers");
		return outcome;
	} finally {
		t.mock.timers.reset();
	}
}

test("S2 quota refreshes on request completion so a slow (>1s) batch chunk never fires next chunk 0ms later", async (t) => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	const apiKey = "katip-w1-s2-completion-pacing";
	process.env.SEMANTIC_SCHOLAR_API_KEY = apiKey;
	const statePath = statePathFor(apiKey);
	rmSync(statePath, { force: true });

	const starts: number[] = [];
	const completions: number[] = [];
	let callIndex = 0;
	globalThis.fetch = (async () => {
		const idx = callIndex;
		callIndex += 1;
		starts.push(Date.now());
		if (idx === 0) {
			await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
		}
		completions.push(Date.now());
		return jsonResponse([]);
	}) as typeof fetch;

	const batchUrl = new URL("https://api.semanticscholar.org/graph/v1/paper/batch?fields=externalIds");
	try {
		const outcome = await driveTimers(
			t,
			(async () => {
				await postSemanticScholar(batchUrl, { ids: ["DOI:10.1000/a"] });
				await postSemanticScholar(batchUrl, { ids: ["DOI:10.1000/b"] });
			})(),
		);
		assert.equal(outcome.error, undefined, String(outcome.error));
		assert.equal(starts.length, 2);
		assert.equal(completions.length, 2);
		const gapFromCompletion = starts[1]! - completions[0]!;
		assert.ok(
			gapFromCompletion >= SEMANTIC_SCHOLAR_MIN_GAP_MS,
			`expected next chunk >= ${SEMANTIC_SCHOLAR_MIN_GAP_MS}ms after first completion, got ${gapFromCompletion}ms`,
		);
	} finally {
		rmSync(statePath, { force: true });
	}
});

test("UNPAYWALL_MIN_GAP_MS is lowered to 150ms", () => {
	assert.equal(UNPAYWALL_MIN_GAP_MS, 150);
	assert.ok(UNPAYWALL_MIN_GAP_MS <= 150);
});

test("Crossref mailto falls back through CROSSREF_MAILTO -> NCBI_EMAIL -> UNPAYWALL_EMAIL -> OPENALEX_MAILTO", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	const emptyHome = mkdtempSync(join(tmpdir(), "katip-w1-mailto-"));
	process.env.KATIP_HOME = emptyHome;
	try {
		delete process.env.CROSSREF_MAILTO;
		delete process.env.NCBI_EMAIL;
		delete process.env.UNPAYWALL_EMAIL;
		delete process.env.OPENALEX_MAILTO;

		assert.equal(resolveCrossrefMailto(), undefined);

		process.env.OPENALEX_MAILTO = "oa@example.test";
		assert.equal(resolveCrossrefMailto(), "oa@example.test");

		process.env.UNPAYWALL_EMAIL = "unpaywall@example.test";
		assert.equal(resolveCrossrefMailto(), "unpaywall@example.test");

		// Verify live Crossref query carries UNPAYWALL_EMAIL as mailto.
		const requestedUrls: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			requestedUrls.push(String(input));
			return jsonResponse({ message: { "total-results": 0, items: [] } });
		}) as typeof fetch;

		await scienceDatabaseSearch({ source: "crossref", query: "feedback mechanisms", limit: 1 });
		assert.equal(requestedUrls.length, 1);
		assert.equal(new URL(requestedUrls[0]!).searchParams.get("mailto"), "unpaywall@example.test");

		process.env.NCBI_EMAIL = "ncbi@example.test";
		assert.equal(resolveCrossrefMailto(), "ncbi@example.test");

		process.env.CROSSREF_MAILTO = "crossref@example.test";
		assert.equal(resolveCrossrefMailto(), "crossref@example.test");
	} finally {
		rmSync(emptyHome, { recursive: true, force: true });
	}
});
