import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";

import {
	SCIDB_INFRA_BLOCK_CLOCK_SKEW_MS,
	SCIDB_MIRROR_INFRA_BLOCK_TTL_MS,
	SCIDB_OFFICIAL_MIRRORS,
	getPersistedSciDbInfraBlock,
	savePersistedSciDbInfraBlock,
} from "../extensions/research-tools/databases/scidb-mirrors.js";
import {
	SCIDB_INFRA_BLOCK_TTL_MS,
	SciDbBlockedError,
	extractConciseSciDbReason,
	formatSciDbBlockReason,
	getScidbInfraBlockInfo,
	inferSciDbBlockCategory,
	isScidbInfraBlocked,
	markScidbInfraBlocked,
	resetSciDbTransportForTests,
	searchSciDb,
	setSciDbBrowserHooksForTests,
	setSciDbTransportHooksForTests,
	truncateCleanText,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import { SCIENCE_DATABASE_TOOL_DOCS } from "../extensions/research-tools/databases/science-database-dispatch.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import { RESEARCH_GROUP_NOTES } from "../src/setup/research-fields.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const originalFetch = globalThis.fetch;
const ENV_KEYS = [
	"KATIP_HOME",
	"KATIP_NO_REQUEST_PACING",
	"KATIP_SCIDB_PROBE",
	"KATIP_SCIDB_BROWSER",
	"KATIP_SKIP_SCIDB",
	"ANNAS_ARCHIVE_MIRROR",
	"ANNAS_ARCHIVE_MIRRORS",
	"ANNAS_ARCHIVE_COOKIE",
	"ANNAS_ARCHIVE_USER_AGENT",
] as const;
const savedEnv: Record<string, string | undefined> = {};

function snapshotEnv(): void {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function socketError(code: string): TypeError {
	const err = new TypeError("fetch failed");
	err.cause = Object.assign(new Error(`socket ${code}`), { code });
	return err;
}

function recordPage(title: string): string {
	return `<html><body><div id="left-side-menu"><div>DOI: 10.1038/nature14539</div><div class="font-bold">${title}</div></div><div id="toggled-menu"></div></body></html>`;
}

function makeTempHome(t: TestContext, prefix: string): string {
	const home = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	process.env.KATIP_HOME = home;
	return home;
}

describe("session 01a24ba9 SciDB Wave 2A regressions (B1, B2, B3, B7, B8)", () => {
	beforeEach(() => {
		snapshotEnv();
		process.env.KATIP_NO_REQUEST_PACING = "1";
		delete process.env.KATIP_SCIDB_PROBE;
		delete process.env.KATIP_SCIDB_BROWSER;
		delete process.env.KATIP_SKIP_SCIDB;
		delete process.env.ANNAS_ARCHIVE_MIRROR;
		delete process.env.ANNAS_ARCHIVE_MIRRORS;
		delete process.env.ANNAS_ARCHIVE_COOKIE;
		delete process.env.ANNAS_ARCHIVE_USER_AGENT;
		resetSciDbTransportForTests();
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		resetSciDbTransportForTests();
		restoreEnv();
	});

	it("B1: persists concise reason once, skips redundant disk overwrites, and prevents double-wrapped cached notes", async (t) => {
		const home = makeTempHome(t, "katip-scidb-b1-");
		process.env.KATIP_SCIDB_PROBE = "1";
		process.env.KATIP_SCIDB_BROWSER = "0";
		resetSciDbTransportForTests();

		globalThis.fetch = (async () => {
			throw socketError("ECONNRESET");
		}) as typeof fetch;

		let caught: SciDbBlockedError | undefined;
		await assert.rejects(
			() => searchSciDb({ query: "10.35749/70r92c41" }),
			(err: unknown) => {
				assert.ok(err instanceof SciDbBlockedError);
				caught = err;
				assert.equal(err.allMirrorsExhausted, true);
				assert.equal(err.infraBlocked, true);
				assert.equal(err.blockCategory, "network_reset");
				assert.match(err.shortReason, /annas-archive\.gl/i);
				assert.doesNotMatch(err.shortReason, /kayıt yok/i);
				return true;
			},
		);

		const cachePath = join(home, ".katip", ".state", "scidb-mirror.json");
		assert.equal(existsSync(cachePath), true);
		const firstStat = statSync(cachePath, { bigint: true });
		const firstDisk = JSON.parse(readFileSync(cachePath, "utf8")) as {
			infraBlockedReason?: string;
			infraBlockedUntil?: number;
		};
		assert.ok(firstDisk.infraBlockedReason);
		assert.doesNotMatch(firstDisk.infraBlockedReason!, /SciDB'ye hiçbir resmî ayna/i);
		assert.doesNotMatch(firstDisk.infraBlockedReason!, /Ağ hatası bir kaydın yokluğu değildir/i);

		// Calling markScidbInfraBlocked with the full wrapped error text must NOT rewrite disk or bloat reason.
		markScidbInfraBlocked(caught!.message);
		const secondStat = statSync(cachePath, { bigint: true });
		const secondDisk = JSON.parse(readFileSync(cachePath, "utf8")) as { infraBlockedReason?: string };
		assert.equal(secondStat.mtimeNs, firstStat.mtimeNs);
		assert.equal(secondDisk.infraBlockedReason, firstDisk.infraBlockedReason);
		assert.equal(
			savePersistedSciDbInfraBlock(firstDisk.infraBlockedReason!, firstDisk.infraBlockedUntil!),
			false,
		);

		// Cached blocked response includes blockCategory, shortReason, and only one disclaimer sentence.
		const cached = await searchSciDb({ query: "10.1016/j.jfo.2017.06.032" });
		assert.equal(cached.status, "blocked");
		assert.equal(cached.skipped, true);
		assert.equal(cached.infraBlocked, true);
		assert.equal(cached.blockCategory, "network_reset");
		assert.equal(typeof cached.shortReason, "string");
		assert.doesNotMatch(String(cached.shortReason), /SciDB'ye hiçbir resmî ayna/i);
		const disclaimerHits = String(cached.note).match(/bir kaydın yokluğu değildir/gi) ?? [];
		assert.equal(disclaimerHits.length, 1);
	});

	it("B1: pure formatting helpers classify categories, strip nested wrappers, and truncate cleanly at word boundaries", () => {
		const wrapped =
			'SciDB altyapı/ağ engeli soğuma süresinde olduğu için atlandı (~9 dk kaldı): SciDB\'ye hiçbir resmî ayna üzerinden ulaşılamadı (ön yoklama başarısız): annas-archive.gl (network_reset: bağlantı sıfırlandı (ECONNRESET)). Ağ hatası bir kaydın yokluğu değildir ve "kayıt yok" diye raporlanmaz. Ağ engeli bir kaydın yokluğu değildir.';
		assert.equal(
			extractConciseSciDbReason(wrapped),
			"annas-archive.gl (network_reset: bağlantı sıfırlandı (ECONNRESET))",
		);
		const fmt = formatSciDbBlockReason(wrapped);
		assert.equal(fmt.category, "network_reset");
		assert.equal(fmt.label, "ağ/TLS sıfırlaması (ECONNRESET)");
		assert.equal(inferSciDbBlockCategory("HTTP 403 DDoS-Guard"), "bot_challenge");
		assert.equal(inferSciDbBlockCategory("ERR_NAME_NOT_RESOLVED"), "dns_blocked");
		assert.equal(inferSciDbBlockCategory("HTTP_451 btk.gov.tr"), "isp_blocked");
		assert.equal(inferSciDbBlockCategory("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), "tls_error");
		assert.equal(inferSciDbBlockCategory("ETIMEDOUT zaman aşımı"), "timeout");
		assert.equal(inferSciDbBlockCategory("sunucu hatası HTTP 502"), "http_error");

		const cut = truncateCleanText(
			"annas-archive.gl (ECONNRESET); annas-archive.pk (ECONNRESET); annas-archive.gd (ECONNRESET). Ağ hatası",
			96,
		);
		assert.ok(cut.endsWith("…"));
		assert.doesNotMatch(cut, /Ağ…$/u);
		assert.ok(cut.length <= 96);
	});

	it("B2: keys in-memory infra-block by mirror pool and pinned ANNAS_ARCHIVE_MIRROR", () => {
		process.env.KATIP_SCIDB_BROWSER = "0";
		const t0 = 10_000_000;
		markScidbInfraBlocked("annas-archive.gl (ECONNRESET)", t0);
		assert.equal(isScidbInfraBlocked(t0), true);
		assert.equal(getScidbInfraBlockInfo(t0)?.category, "network_reset");

		// Switching to a pinned mirror clears stale default-pool block.
		process.env.ANNAS_ARCHIVE_MIRROR = "https://annas-archive.pk";
		assert.equal(isScidbInfraBlocked(t0), false);

		// Blocking the pinned mirror does not block a different pinned mirror.
		markScidbInfraBlocked("annas-archive.pk (ETIMEDOUT)", t0);
		assert.equal(isScidbInfraBlocked(t0), true);
		process.env.ANNAS_ARCHIVE_MIRROR = "https://annas-archive.gd";
		assert.equal(isScidbInfraBlocked(t0), false);

		// Adding a custom mirror changes poolKey and drops prior default-pool in-memory block.
		delete process.env.ANNAS_ARCHIVE_MIRROR;
		markScidbInfraBlocked("default pool reset", t0);
		assert.equal(isScidbInfraBlocked(t0), true);
		process.env.ANNAS_ARCHIVE_MIRRORS = "https://custom-mirror.example.org";
		assert.equal(isScidbInfraBlocked(t0), false);
	});

	it("B2: rejects persisted infra-block entries with forward clock skew or oversized TTL", (t) => {
		const home = makeTempHome(t, "katip-scidb-b2-");
		const cachePath = join(home, ".katip", ".state", "scidb-mirror.json");
		mkdirSync(join(home, ".katip", ".state"), { recursive: true });
		const poolKey = SCIDB_OFFICIAL_MIRRORS.join("|");
		const now = 20_000_000;

		// Forward clock skew > SCIDB_INFRA_BLOCK_CLOCK_SKEW_MS rejected & removed.
		writeFileSync(
			cachePath,
			JSON.stringify({
				poolKey,
				checkedAt: now + SCIDB_INFRA_BLOCK_CLOCK_SKEW_MS + 10_000,
				infraBlockedUntil: now + 120_000,
				infraBlockedReason: "skewed",
			}),
		);
		assert.equal(getPersistedSciDbInfraBlock(now), null);
		assert.equal(existsSync(cachePath), false);

		// Oversized TTL (> SCIDB_MIRROR_INFRA_BLOCK_TTL_MS) rejected & removed.
		writeFileSync(
			cachePath,
			JSON.stringify({
				poolKey,
				checkedAt: now,
				infraBlockedUntil: now + SCIDB_MIRROR_INFRA_BLOCK_TTL_MS + 30_000,
				infraBlockedReason: "oversized",
			}),
		);
		assert.equal(getPersistedSciDbInfraBlock(now), null);
		assert.equal(existsSync(cachePath), false);

		// Small skew within tolerance and valid remaining TTL accepted.
		writeFileSync(
			cachePath,
			JSON.stringify({
				poolKey,
				checkedAt: now + 5_000,
				infraBlockedUntil: now + SCIDB_INFRA_BLOCK_TTL_MS - 1_000,
				infraBlockedReason: "valid reset",
			}),
		);
		assert.deepEqual(getPersistedSciDbInfraBlock(now), {
			until: now + SCIDB_INFRA_BLOCK_TTL_MS - 1_000,
			reason: "valid reset",
		});
	});

	it("B3: probe short-circuit does not poison global infra-block when allowInteractiveBrowser=false and browser is opted in", async (t) => {
		const home = makeTempHome(t, "katip-scidb-b3-probe-");
		process.env.KATIP_SCIDB_PROBE = "1";
		resetSciDbTransportForTests();

		const httpPaths: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			const u = new URL(String(input));
			httpPaths.push(`${u.host}${u.pathname}`);
			throw socketError("ECONNRESET");
		}) as typeof fetch;

		let browserCalls = 0;
		setSciDbBrowserHooksForTests({
			enabled: () => true,
			fetchViaBrowser: async (url) => {
				browserCalls += 1;
				return { body: recordPage("Opt-in Browser Paper"), status: 200, url };
			},
		});

		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539", allowInteractiveBrowser: false }),
			(err: unknown) => {
				assert.ok(err instanceof SciDbBlockedError);
				assert.equal(err.allMirrorsExhausted, true);
				assert.equal(err.infraBlocked, false);
				assert.equal(err.browserAttempted, false);
				assert.equal(err.blockCategory, "network_reset");
				return true;
			},
		);
		assert.equal(isScidbInfraBlocked(), false);
		assert.equal(existsSync(join(home, ".katip", ".state", "scidb-mirror.json")), false);
		assert.equal(browserCalls, 0);
		const probeFetchCount = httpPaths.length;
		assert.ok(httpPaths.every((p) => p.endsWith("/scidb")));

		// Follow-up interactive call reuses negative probe (0 extra HTTP fetches) and succeeds via opt-in browser hook.
		const res = await searchSciDb({ query: "10.1038/nature14539" });
		assert.equal(res.mode, "doi");
		assert.equal(browserCalls, 1);
		assert.equal(httpPaths.length, probeFetchCount);
	});

	it("B3: KATIP_SCIDB_PROBE=0 with browser disabled sets infraBlocked=true and persists cooldown on 3/3 network/ISP failures", async (t) => {
		const home = makeTempHome(t, "katip-scidb-b3-nopr-");
		process.env.KATIP_SCIDB_PROBE = "0";
		process.env.KATIP_SCIDB_BROWSER = "0";
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });
		resetSciDbTransportForTests();
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });

		let calls = 0;
		globalThis.fetch = (async () => {
			calls += 1;
			throw socketError("ECONNRESET");
		}) as typeof fetch;

		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539" }),
			(err: unknown) => {
				assert.ok(err instanceof SciDbBlockedError);
				assert.equal(err.allMirrorsExhausted, true);
				assert.equal(err.infraBlocked, true);
				assert.equal(err.blockCategory, "network_reset");
				return true;
			},
		);
		assert.equal(isScidbInfraBlocked(), true);
		assert.equal(existsSync(join(home, ".katip", ".state", "scidb-mirror.json")), true);

		const afterFirst = calls;
		const skipped = await searchSciDb({ query: "10.1038/nature14540" });
		assert.equal(calls, afterFirst);
		assert.equal(skipped.infraBlocked, true);
		assert.equal(skipped.blockCategory, "network_reset");

		// Also verify ISP block (HTTP 451) persists with isp_blocked category.
		resetSciDbTransportForTests();
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });
		globalThis.fetch = (async () => new Response("Unavailable For Legal Reasons", { status: 451 })) as typeof fetch;
		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539" }),
			(err: unknown) =>
				err instanceof SciDbBlockedError && err.infraBlocked === true && err.blockCategory === "isp_blocked",
		);
		assert.equal(isScidbInfraBlocked(), true);
	});

	it("B7: runBatchScrape honors KATIP_SKIP_SCIDB, respects active infra-block, and trips immediately on allMirrorsExhausted/infraBlocked", async (t) => {
		const ws = mkdtempSync(join(tmpdir(), "katip-scrape-scidb-"));
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const makeDiscoveryResults = () =>
			[1, 2, 3, 4, 5, 6].map((n) => ({
				title: `Dry eye CMC randomized study ${n}`,
				doi: `10.1000/cmc.${n}`,
				year: 2024,
				authors: ["Author One"],
			}));

		// 1) KATIP_SKIP_SCIDB=1 skips scidb completely.
		process.env.KATIP_SKIP_SCIDB = "1";
		const skippedCalls: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "skip-env-case",
				turkishDirect: "kuru göz",
				englishDirect: "dry eye",
				channels: ["pubmed"],
				exportFormats: [],
				saveToLibrary: false,
				verifyIntegrity: false,
			},
			{
				searchFn: async (params) => {
					if (params.source === "scidb") skippedCalls.push(params.query);
					if (params.source === "pubmed" && !params.query.startsWith("10.")) {
						return { results: makeDiscoveryResults() };
					}
					return { results: [] };
				},
			},
		);
		assert.deepEqual(skippedCalls, []);
		delete process.env.KATIP_SKIP_SCIDB;

		// 2) Active global infra-block causes 0 scidb calls.
		process.env.KATIP_SCIDB_BROWSER = "0";
		markScidbInfraBlocked("annas-archive.gl (network_reset: bağlantı sıfırlandı (ECONNRESET))");
		const preBlockedCalls: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "pre-blocked-case",
				turkishDirect: "kuru göz",
				englishDirect: "dry eye",
				channels: ["pubmed"],
				exportFormats: [],
				saveToLibrary: false,
				verifyIntegrity: false,
			},
			{
				searchFn: async (params) => {
					if (params.source === "scidb") preBlockedCalls.push(params.query);
					if (params.source === "pubmed" && !params.query.startsWith("10.")) {
						return { results: makeDiscoveryResults() };
					}
					return { results: [] };
				},
			},
		);
		assert.deepEqual(preBlockedCalls, []);
		resetSciDbTransportForTests();

		// 3) Single infraBlocked/allMirrorsExhausted response opens circuit immediately (fewer than 6 calls even with concurrency=3).
		const tripCalls: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "immediate-trip-case",
				turkishDirect: "kuru göz",
				englishDirect: "dry eye",
				channels: ["pubmed"],
				exportFormats: [],
				saveToLibrary: false,
				verifyIntegrity: false,
			},
			{
				searchFn: async (params) => {
					if (params.source === "pubmed" && !params.query.startsWith("10.")) {
						return { results: makeDiscoveryResults() };
					}
					if (params.source === "scidb") {
						tripCalls.push(params.query);
						throw new SciDbBlockedError("all mirrors down", {
							allMirrorsExhausted: true,
							infraBlocked: true,
							blockCategory: "network_reset",
							shortReason: "annas-archive.gl (ECONNRESET)",
						});
					}
					return { results: [] };
				},
			},
		);
		assert.ok(tripCalls.length >= 1 && tripCalls.length <= 3, `expected immediate trip (<=3 in-flight), got ${tripCalls.length}`);

		// 4) manualCheckRequired also trips immediately (no Chrome launch per DOI).
		resetSciDbTransportForTests();
		const manualCheckCalls: string[] = [];
		const manualCheckParams: Array<Record<string, unknown>> = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "manual-check-trip-case",
				turkishDirect: "kuru göz",
				englishDirect: "dry eye",
				channels: ["pubmed"],
				exportFormats: [],
				saveToLibrary: false,
				verifyIntegrity: false,
			},
			{
				searchFn: async (params) => {
					if (params.source === "pubmed" && !params.query.startsWith("10.")) {
						return { results: makeDiscoveryResults() };
					}
					if (params.source === "scidb") {
						manualCheckCalls.push(params.query);
						manualCheckParams.push(params as unknown as Record<string, unknown>);
						throw new SciDbBlockedError("manuel doğrulama", {
							manualCheckRequired: true,
							blockCategory: "bot_challenge",
							shortReason: "DDoS-Guard manuel doğrulaması (CAPTCHA) gerekiyor",
						});
					}
					return { results: [] };
				},
			},
		);
		assert.ok(manualCheckCalls.length >= 1 && manualCheckCalls.length <= 3, `expected immediate manual-check trip (<=3 in-flight), got ${manualCheckCalls.length}`);
		assert.ok(manualCheckParams.every((params) => !("allowInteractiveBrowser" in params)), "batch must not force allowInteractiveBrowser=false");
	});

	it("B8: HTTP 403 reports bot_challenge without spawning Chrome; scidb-cookie.mjs loads ~/.katip/.env + prints cause codes without leaking values", async (t) => {
		process.env.KATIP_SCIDB_BROWSER = "0";
		globalThis.fetch = (async () =>
			new Response("<html><title>DDoS-Guard</title>Checking your browser</html>", { status: 403 })) as typeof fetch;
		await assert.rejects(
			() => searchSciDb({ query: "10.1038/nature14539" }),
			(err: unknown) => {
				assert.ok(err instanceof SciDbBlockedError);
				assert.equal(err.blockCategory, "bot_challenge");
				assert.equal(err.manualCheckRequired, false);
				assert.match(err.message, /KATIP_SCIDB_BROWSER=0/);
				return true;
			},
		);

		const home = makeTempHome(t, "katip-cookie-home-");
		const emptyCwd = mkdtempSync(join(tmpdir(), "katip-cookie-cwd-"));
		t.after(() => rmSync(emptyCwd, { recursive: true, force: true }));
		mkdirSync(join(home, ".katip"), { recursive: true });
		const secretToken = "SUPER_SECRET_NEVER_PRINT_TOKEN_999";
		writeFileSync(join(home, ".katip", ".env"), `ANNAS_ARCHIVE_COOKIE="__ddg1_=${secretToken}"\n`, "utf8");

		const origCwd = process.cwd();
		const origLog = console.log;
		const origExit = process.exitCode;
		const logs: string[] = [];
		process.chdir(emptyCwd);
		console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
		process.exitCode = undefined;
		globalThis.fetch = (async () => {
			throw socketError("ECONNRESET");
		}) as typeof fetch;
		try {
			await import(`../scripts/scidb-cookie.mjs?b8=${Date.now()}`);
			assert.equal(process.exitCode, 2);
		} finally {
			process.chdir(origCwd);
			console.log = origLog;
			process.exitCode = origExit;
		}
		const combined = logs.join("\n");
		assert.doesNotMatch(combined, new RegExp(secretToken));
		assert.match(combined, /~\/\.katip\/\.env/);
		assert.match(combined, /\[kod: ECONNRESET\]/);
		assert.match(combined, /TLS\/ağ bağlantısı sıfırlandı/i);
		assert.match(combined, /annas-archive\.pk/);
		assert.match(combined, /ANNAS_ARCHIVE_MIRRORS/);
	});

	it("B8: tool guidance, setup notes, and REHBER-TR.md reflect default-on browser, manual clearance, and closed-access fallback role", () => {
		const scidbGuideline = SCIENCE_DATABASE_TOOL_DOCS.promptGuidelines.find((g) => g.includes('source: "scidb"')) ?? "";
		assert.ok(scidbGuideline.length > 0);
		assert.doesNotMatch(scidbGuideline, /tarayıcısını otomatik açar/i);
		assert.match(scidbGuideline, /kapalı erişim/i);
		assert.match(scidbGuideline, /ön baskı/i);
		assert.match(scidbGuideline, /varsayılan olarak açıktır/i);
		assert.match(scidbGuideline, /KATIP_SCIDB_BROWSER=0/);
		assert.match(scidbGuideline, /scidb:clearance/);

		assert.doesNotMatch(RESEARCH_GROUP_NOTES.scidb, /Normal Chrome\/Edge doğrulaması/i);
		assert.match(RESEARCH_GROUP_NOTES.scidb, /kapalı erişim/i);
		assert.match(RESEARCH_GROUP_NOTES.scidb, /varsayılan olarak açıktır/i);
		assert.match(RESEARCH_GROUP_NOTES.scidb, /KATIP_SCIDB_BROWSER=0/);
		assert.match(RESEARCH_GROUP_NOTES.scidb, /scidb:clearance/);
		assert.match(RESEARCH_GROUP_NOTES.scidb, /KATIP_SKIP_SCIDB=1/);

		const rehber = readFileSync(join(REPO_ROOT, "REHBER-TR.md"), "utf8");
		assert.doesNotMatch(rehber, /DDoS-Guard challenge dönerse KATIP kullanıcının Chrome\/Edge/i);
		assert.match(rehber, /KATIP_SCIDB_BROWSER=0/);
		assert.match(rehber, /scidb:clearance/);
		assert.match(rehber, /KATIP_SKIP_SCIDB=1/);
		assert.match(rehber, /kapalı erişim PDF yedeği/i);
	});
});
