import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
	SCIDB_OFFICIAL_MIRRORS,
	SciDbBlockedError,
	isScidbInfraBlocked,
	parseSciDbRecordHtml,
	parseSciDbSearchHtml,
	probeSciDbMirrors,
	resetSciDbTransportForTests,
	scidbDoi,
	searchSciDb,
	setSciDbBrowserHooksForTests,
	setSciDbTransportHooksForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	classifySciDbProbeResponse,
	isIspBlockPage,
	isSciDbChallengeResponse,
	isSciDbNegativeProbeCached,
	resolvePreferredSciDbMirror,
	saveCachedSciDbMirror,
} from "../extensions/research-tools/databases/scidb-mirrors.js";
import {
	SCIDB_BROWSER_IDLE_CLOSE_MS,
	buildChromeLaunchArgs,
	sanitizeChromeProfilePreferences,
	scidbBrowserHeadless,
	scidbBrowserIdleCloseMs,
	scidbNavigationFailure,
	scidbNavigationRetryable,
} from "../extensions/research-tools/databases/scidb-browser.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The mocked fetch handlers answer instantly, so the 1500 ms provider gap would
// only add wall time; the bypass is read per call, after this module loaded.
process.env.KATIP_NO_REQUEST_PACING = "1";
// These cases pin the HTTP transport; the browser fallback is on by default now
// and would launch Chrome against the mocked fetch otherwise.
process.env.KATIP_SCIDB_BROWSER = "0";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.ANNAS_ARCHIVE_COOKIE;
	delete process.env.ANNAS_ARCHIVE_MIRROR;
	resetSciDbTransportForTests();
});

// undici reports a socket failure as `TypeError: fetch failed` with the real
// reason in `cause`; the adapter must read through that chain.
function networkError(code: string): TypeError {
	const error = new TypeError("fetch failed");
	error.cause = Object.assign(new Error(`socket ${code}`), { code });
	return error;
}

function hostOf(url: string): string {
	return new URL(url).host;
}

function recordPage(title: string): string {
	return `<html><body>
<div id="left-side-menu" class="x">
  <div class="text-sm">DOI: 10.1038/nature14539</div>
  <div class="text-xs sm:text-sm">
    <div class="text-xs text-gray-500">English [en], .pdf, 🧬/🚀/lgli/scihub, 0.4MB, 📄&nbsp;Journal article, lgli/z:\\scimag\\10.1038.pdf</div>
    <div class="font-bold">${title} <a href="/search?q=x">🔍</a></div>
    <div>Nature Publishing Group, Nature, #7553, 521, pages 436-444, 2015 may 27</div>
    <div class="italic">Yann Lecun , Yoshua Bengio , Geoffrey Hinton ;1 FAIR - Facebook AI Research</div>
  </div>
  <ul>
    <li>- <a href="/md5/ffbdbfd16706ef08a0ddbf85a3889237">Record in Anna&#8217;s Archive</a></li>
    <li>- <a href="https://partner.example/paper.pdf">Download</a></li>
    <li>- <a href="https://sci-hub.ru/10.1038/nature14539">Sci-Hub</a></li>
  </ul>
</div>
<div id="toggled-menu"></div>
<iframe src="/pdfjs/web/viewer.html?file=https%3A//partner.example/paper.pdf"></iframe>
</body></html>`;
}

function searchPage(rows: number, total = 500): string {
	const body = Array.from({ length: rows }, (_unused, index) => `<div class="flex  pt-3 pb-3 border-b last:border-b-0 border-gray-100">
  <a href="/md5/${String(index).padStart(32, "0")}"><div></div></a>
  <div>
    <div class="line-clamp-[2] font-mono">nexusstc/Paper ${index}/${index}.pdf</div>
    <a href="/md5/${String(index).padStart(32, "0")}" class="js-vim-focus custom-a">Paper number ${index}</a>
    <a href="/search?q=A" class="block"><span class="icon-[mdi--user-edit]"></span> Ada Lovelace; Alan Turing</a>
    <a href="/search?q=B" class="block"><span class="icon-[mdi--company]"></span> Elsevier BV, Nature, 521, 2015</a>
    <div class="relative"><div class="text-sm text-gray-600 mt-2 mb-2">An abstract of paper ${index}.</div></div>
    <div class="font-semibold text-sm leading-[1.2] mt-2">English [en] · PDF · 0.6MB · 2015 · 📄&nbsp;Journal article · 🧬/scihub<a href="#">Save</a></div>
  </div>
</div>`).join("\n");
	return `<html><body>
<div class="mt-4 px-2 uppercase text-xs text-gray-500">Results 1-${rows} (${total} total)</div>
<div class="js-aarecord-list-outer">${body}</div>
</body></html>`;
}

test("SciDB record page yields metadata, absolute links, and the PDF viewer URL", () => {
	const record = parseSciDbRecordHtml(recordPage("Deep learning"), "https://annas-archive.gl/scidb/10.1038/nature14539/");
	assert.equal(record.title, "Deep learning");
	assert.equal(record.doi, "10.1038/nature14539");
	assert.deepEqual(record.authors, ["Yann Lecun", "Yoshua Bengio", "Geoffrey Hinton"]);
	assert.equal(record.year, 2015);
	assert.equal(record.publisher, "Nature Publishing Group");
	assert.equal(record.contentType, "Journal article");
	assert.equal(record.recordUrl, "https://annas-archive.gl/md5/ffbdbfd16706ef08a0ddbf85a3889237");
	assert.equal(record.pdfUrl, "https://partner.example/paper.pdf");
	assert.equal(record.sciHubUrl, "https://sci-hub.ru/10.1038/nature14539");
});

test("SciDB search page parses rows and skips hash-titled files", () => {
	const parsed = parseSciDbSearchHtml(`${searchPage(2, 7)}
	<div class="flex  pt-3 pb-3 border-b last:border-b-0 border-gray-100">
	  <a href="/md5/ffffffffffffffffffffffffffffffff"></a>
	  <a href="/md5/ffffffffffffffffffffffffffffffff" class="js-vim-focus custom-a">1t86xnb7cd6x29mqzpy17os8m.pdf</a>
	</div>`);
	assert.equal(parsed.total, 7);
	assert.equal(parsed.notFound, false);
	assert.equal(parsed.records.length, 2);
	assert.equal(parsed.records[0]?.title, "Paper number 0");
	assert.deepEqual(parsed.records[0]?.authors, ["Ada Lovelace", "Alan Turing"]);
	assert.equal(parsed.records[0]?.publisher, "Elsevier BV");
	assert.equal(parsed.records[0]?.year, 2015);
	assert.equal(parsed.records[0]?.format, "pdf");
});

test("a SciDB page without a result header is reported as no files found", () => {
	const parsed = parseSciDbSearchHtml(
		`<html><body><div class="mt-4 px-2"><span class="font-bold">No files found.</span></div><div class="js-aarecord-list-outer"></div>${searchPage(2)}</body></html>`,
	);
	assert.equal(parsed.notFound, true);
	assert.equal(parsed.total, 0);
	assert.deepEqual(parsed.records, []);
});

test("SciDB DOI input accepts DOI, doi.org URL, and /scidb/ URL forms", () => {
	assert.equal(scidbDoi("10.1038/nature14539"), "10.1038/nature14539");
	assert.equal(scidbDoi("https://doi.org/10.1038/nature14539"), "10.1038/nature14539");
	assert.equal(scidbDoi("/scidb/10.48550/arXiv.1706.03762/"), "10.48550/arXiv.1706.03762");
	assert.equal(scidbDoi("facial emotion recognition"), undefined);
});

test("a SciDB DOI lookup returns the record page", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=seed";
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		return new Response(recordPage("Deep learning"), { status: 200, headers: { "content-type": "text/html" } });
	}) as typeof fetch;
	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 5 });
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 1);
	assert.equal((result.results as Array<Record<string, unknown>>)[0]?.title, "Deep learning");
	assert.equal(seen[0], "https://annas-archive.gl/scidb/10.1038/nature14539/");
});

test("a topic search sends index=journals and respects the limit", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		return new Response(searchPage(5, 500), { status: 200 });
	}) as typeof fetch;
	const result = await searchSciDb({ query: "sparse autoencoders", limit: 2 });
	assert.equal(result.mode, "search");
	assert.equal(result.totalCount, 500);
	assert.equal(result.returned, 2);
	const url = new URL(seen[0]!);
	assert.equal(url.searchParams.get("index"), "journals");
	assert.equal(url.searchParams.get("q"), "sparse autoencoders");
});

test("a DOI SciDB does not hold reports the redirected journal search as unverified", async () => {
	// SciDB answers an unknown DOI with a redirect to Anna's Archive's journal
	// search for that DOI string.
	globalThis.fetch = (async (input: string | URL) => {
		if (new URL(String(input)).pathname.startsWith("/scidb/")) {
			return new Response("", { status: 302, headers: { location: "/search?index=journals&q=doi&check=1" } });
		}
		return new Response(searchPage(3, 12), { status: 200 });
	}) as unknown as typeof fetch;
	const result = await searchSciDb({ query: "10.48550/arXiv.1706.03762", limit: 2 });
	assert.equal(result.mode, "search");
	assert.equal(result.doiNotInSciDb, true);
	assert.match(String(result.note), /doğrulanmış bir DOI eşleşmesi değil/);
	assert.equal(result.returned, 2);
});

test("a DDoS-Guard challenge names the cookie setting instead of failing blindly", async () => {
	globalThis.fetch = (async () =>
		new Response("<html><title>DDoS-Guard</title>Checking your browser before accessing</html>", { status: 403 })) as unknown as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		assert.match(error.message, /ANNAS_ARCHIVE_COOKIE/);
		return true;
	});
});

test("SciDB resends the rotated __ddg8_ cookie when DDoS-Guard redirects", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=seed";
	const cookies: Array<string | null> = [];
	let round = 0;
	globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
		cookies.push(new Headers(init?.headers).get("cookie"));
		round += 1;
		if (round === 1) {
			return new Response("", {
				status: 302,
				headers: {
					location: "/scidb/10.1038/nature14539/?&check=1",
					"set-cookie": "__ddg8_=rotated1; Domain=.annas-archive.gl; Path=/",
				},
			});
		}
		return new Response(recordPage("Deep learning"), { status: 200 });
	}) as unknown as typeof fetch;
	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	assert.match(String(cookies[0]), /__ddg1_=seed/);
	assert.match(String(cookies[1]), /__ddg8_=rotated1/);
});

// Two lookups can overlap; each redirect chain must carry the cookie it received
// itself instead of a jar shared with the other chain.
test("concurrent SciDB lookups keep their own rotated cookie", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=seed";
	const hops: Array<{ cookie: string | null; url: string }> = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		const cookie = new Headers(init?.headers).get("cookie");
		hops.push({ cookie, url });
		const name = /scidb\/10\.1000\/([ab])\//.exec(url)?.[1];
		if (!cookie?.includes(`__ddg8_=${name}-rotated`)) {
			return new Response("", {
				status: 302,
				headers: { location: `${url}?&check=1`, "set-cookie": `__ddg8_=${name}-rotated; Path=/` },
			});
		}
		return new Response(recordPage(`Paper ${name}`), { status: 200 });
	}) as unknown as typeof fetch;

	const [first, second] = await Promise.all([
		searchSciDb({ query: "10.1000/a", limit: 1 }),
		searchSciDb({ query: "10.1000/b", limit: 1 }),
	]);
	assert.equal(first.doi, "10.1000/a");
	assert.equal(second.doi, "10.1000/b");
	const secondHops = hops.filter((hop) => hop.cookie?.includes("-rotated"));
	assert.equal(secondHops.length, 2);
	for (const hop of secondHops) {
		const name = /scidb\/10\.1000\/([ab])\//.exec(hop.url)?.[1];
		assert.ok(hop.cookie?.includes(`__ddg8_=${name}-rotated`), `${name} zinciri kendi çerezini göndermeliydi: ${hop.cookie}`);
	}
});

test("a network-dead mirror fails over to the next official mirror", async () => {
	process.env.ANNAS_ARCHIVE_COOKIE = "__ddg1_=seed";
	const calls: Array<{ url: string; cookie: string | null }> = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, cookie: new Headers(init?.headers).get("cookie") });
		const host = hostOf(url);
		if (host === "annas-archive.gl" || host === "annas-archive.pk") throw networkError("ECONNRESET");
		return new Response(recordPage("Deep learning"), { status: 200 });
	}) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const record = (result.results as Array<Record<string, unknown>>)[0]!;
	// Everything the record points at belongs to the mirror that answered.
	assert.equal(record.recordUrl, "https://annas-archive.gd/md5/ffbdbfd16706ef08a0ddbf85a3889237");
	assert.equal(record.sciDbUrl, "https://annas-archive.gd/scidb/10.1038/nature14539/");
	const provenance = result.provenance;
	assert.deepEqual(provenance, {
		docs: "https://annas-archive.gd/scidb",
		endpoints: [
			"https://annas-archive.gl/scidb/10.1038/nature14539/",
			"https://annas-archive.pk/scidb/10.1038/nature14539/",
			"https://annas-archive.gd/scidb/10.1038/nature14539/",
		],
		resolvedVia: "http",
		note: "SciDB bir DOI'yi tam metin PDF'ine çözer. PDF'ler telif hakkıyla korunuyor olabilir; kaynak künyesini atıf için doğrulayın.",
	});
	// The configured cookie belongs to the configured/default host only.
	const cookiesByHost = new Map<string, string | null>(calls.map((call) => [hostOf(call.url), call.cookie] as const));
	assert.match(String(cookiesByHost.get("annas-archive.gl")), /__ddg1_=seed/);
	assert.equal(cookiesByHost.get("annas-archive.pk"), null);
	assert.equal(cookiesByHost.get("annas-archive.gd"), null);
});

test("a search on a failover mirror builds record links on that mirror", async () => {
	globalThis.fetch = (async (input: string | URL) => {
		if (hostOf(String(input)) === "annas-archive.gl") throw networkError("ECONNREFUSED");
		return new Response(searchPage(2, 7), { status: 200 });
	}) as typeof fetch;
	const result = await searchSciDb({ query: "sparse autoencoders", limit: 2 });
	const records = result.results as Array<Record<string, unknown>>;
	assert.equal(records[0]?.recordUrl, "https://annas-archive.pk/md5/00000000000000000000000000000000");
	assert.deepEqual(result.provenance, {
		docs: "https://annas-archive.pk/scidb",
		endpoints: [
			"https://annas-archive.gl/search?index=journals&q=sparse+autoencoders",
			"https://annas-archive.pk/search?index=journals&q=sparse+autoencoders",
		],
		note: "SciDB, Sci-Hub arşivini ve yeni makaleleri DOI ile çözer; sonuç künyeleri Anna's Archive kayıtlarından gelir.",
	});
});

test("HTTP 429 stays on one mirror while browser-disabled challenges exhaust all mirrors, and 5xx retries fail over cleanly", async () => {
	resetSciDbTransportForTests();
	const seen429: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen429.push(String(input));
		return new Response("busy", { status: 429 });
	}) as unknown as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), /HTTP 429/);
	assert.deepEqual(seen429, ["https://annas-archive.gl/scidb/10.1038/nature14539/"]);

	for (const status of [500, 503]) {
		resetSciDbTransportForTests();
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });
		const seen: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			seen.push(String(input));
			return new Response("busy", { status });
		}) as unknown as typeof fetch;
		await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), new RegExp(`HTTP ${status}`));
		assert.equal(new Set(seen.map(hostOf)).size, SCIDB_OFFICIAL_MIRRORS.length);
		assert.equal(isScidbInfraBlocked(), false);
	}

	resetSciDbTransportForTests();
	const challenged: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		challenged.push(String(input));
		return new Response("<html><title>DDoS-Guard</title>Checking your browser before accessing</html>", { status: 403 });
	}) as unknown as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), SciDbBlockedError);
	assert.deepEqual(challenged, SCIDB_OFFICIAL_MIRRORS.map((mirror) => `${mirror}/scidb/10.1038/nature14539/`));
});

test("an explicit ANNAS_ARCHIVE_MIRROR pin retries transiently but never leaves that host", async () => {
	process.env.ANNAS_ARCHIVE_MIRROR = "https://annas-archive.pk";
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		throw networkError("ECONNRESET");
	}) as typeof fetch;

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		assert.match(error.message, /annas-archive\.pk \(ECONNRESET/);
		return true;
	});
	assert.deepEqual(seen, [
		"https://annas-archive.pk/scidb/10.1038/nature14539/",
		"https://annas-archive.pk/scidb/10.1038/nature14539/",
	]);
});

test("all mirrors network-dead reports the hosts and codes, never not_found", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		throw networkError("ENOTFOUND");
	}) as typeof fetch;

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		for (const mirror of SCIDB_OFFICIAL_MIRRORS) {
			assert.match(error.message, new RegExp(hostOf(mirror).replace(/\./g, "\\.")));
		}
		assert.match(error.message, /ENOTFOUND/);
		assert.match(error.message, /ANNAS_ARCHIVE_MIRROR/);
		assert.doesNotMatch(error.message, /not_found|doiNotInSciDb/);
		return true;
	});
	assert.equal(seen.length, SCIDB_OFFICIAL_MIRRORS.length);
});

test("the mirror that last answered is tried first, and a setting change drops it", async () => {
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		seen.push(url);
		if (hostOf(url) === "annas-archive.gl") throw networkError("ECONNRESET");
		return new Response(recordPage("Deep learning"), { status: 200 });
	}) as typeof fetch;

	await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(hostOf(seen[seen.length - 1]!), "annas-archive.pk");
	seen.length = 0;
	// The host that answered is preferred, so the dead one is not paid for again.
	await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(hostOf(seen[0]!), "annas-archive.pk");

	process.env.ANNAS_ARCHIVE_MIRROR = "https://annas-archive.gd";
	seen.length = 0;
	await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.deepEqual(seen.map(hostOf), ["annas-archive.gd"]);

	delete process.env.ANNAS_ARCHIVE_MIRROR;
	seen.length = 0;
	await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(hostOf(seen[0]!), "annas-archive.gl");
});

test("a CDP navigation error is reported at once instead of as a challenge timeout", () => {
	assert.equal(scidbNavigationFailure("net::ERR_CONNECTION_RESET"), "net::ERR_CONNECTION_RESET");
	assert.equal(scidbNavigationFailure(" net::ERR_NAME_NOT_RESOLVED "), "net::ERR_NAME_NOT_RESOLVED");
	assert.equal(scidbNavigationFailure("net::ERR_CERT_AUTHORITY_INVALID"), "net::ERR_CERT_AUTHORITY_INVALID");
	assert.equal(scidbNavigationFailure(""), undefined);
	assert.equal(scidbNavigationFailure(undefined), undefined);
	assert.equal(scidbNavigationFailure("net::OK"), undefined);
});

test("only transient CDP navigation failures get the F5 retry", () => {
	for (const code of [
		"net::ERR_CONNECTION_RESET",
		"net::ERR_CONNECTION_CLOSED",
		"net::ERR_CONNECTION_ABORTED",
		"net::ERR_CONNECTION_TIMED_OUT",
		"net::ERR_EMPTY_RESPONSE",
		"net::ERR_NETWORK_CHANGED",
		"net::ERR_TIMED_OUT",
		"net::ERR_HTTP2_PROTOCOL_ERROR",
	]) {
		assert.equal(scidbNavigationRetryable(code), true, code);
	}
	for (const code of [
		"net::ERR_NAME_NOT_RESOLVED",
		"net::ERR_CERT_AUTHORITY_INVALID",
		"net::ERR_CONNECTION_REFUSED",
		"net::ERR_INTERNET_DISCONNECTED",
		"net::ERR_ABORTED",
		"net::OK",
		"",
	]) {
		assert.equal(scidbNavigationRetryable(code), false, code);
	}
	assert.equal(scidbNavigationRetryable(undefined), false);
});

test("SciDB browser defaults to silent --headless=new, suppresses crash-restore bubbles, and sanitizes Crashed profile prefs", () => {
	const prevHeadless = process.env.KATIP_SCIDB_BROWSER_HEADLESS;
	const prevIdle = process.env.KATIP_SCIDB_BROWSER_IDLE_MS;
	try {
		delete process.env.KATIP_SCIDB_BROWSER_HEADLESS;
		delete process.env.KATIP_SCIDB_BROWSER_IDLE_MS;
		assert.equal(scidbBrowserHeadless(), true);
		assert.equal(scidbBrowserIdleCloseMs(), SCIDB_BROWSER_IDLE_CLOSE_MS);

		const headlessArgs = buildChromeLaunchArgs({ port: 9222, profile: "/tmp/p", headless: true });
		assert.ok(headlessArgs.includes("--headless=new"));
		assert.ok(headlessArgs.includes("--disable-session-crashed-bubble"));
		assert.ok(headlessArgs.includes("--hide-crash-restore-bubble"));
		assert.ok(headlessArgs.includes("--noerrdialogs"));
		assert.ok(headlessArgs.includes("--disable-features=Translate,TranslateUI"));

		process.env.KATIP_SCIDB_BROWSER_HEADLESS = "0";
		process.env.KATIP_SCIDB_BROWSER_IDLE_MS = "0";
		assert.equal(scidbBrowserHeadless(), false);
		assert.equal(scidbBrowserIdleCloseMs(), 0);

		const windowedArgs = buildChromeLaunchArgs({ port: 9222, profile: "/tmp/p", headless: false });
		assert.equal(windowedArgs.includes("--headless=new"), false);
		assert.ok(windowedArgs.includes("--start-minimized"));
		assert.ok(windowedArgs.includes("--disable-session-crashed-bubble"));

		const dir = mkdtempSync(join(tmpdir(), "katip-scidb-prefs-"));
		try {
			const defaultDir = join(dir, "Default");
			mkdirSync(defaultDir, { recursive: true });
			const prefsPath = join(defaultDir, "Preferences");
			writeFileSync(prefsPath, JSON.stringify({ profile: { exit_type: "Crashed", exited_cleanly: false }, other: 1 }), "utf8");
			sanitizeChromeProfilePreferences(dir);
			const updated = JSON.parse(readFileSync(prefsPath, "utf8")) as { profile: { exit_type: string; exited_cleanly: boolean }; other: number };
			assert.equal(updated.profile.exit_type, "Normal");
			assert.equal(updated.profile.exited_cleanly, true);
			assert.equal(updated.other, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		if (prevHeadless === undefined) delete process.env.KATIP_SCIDB_BROWSER_HEADLESS;
		else process.env.KATIP_SCIDB_BROWSER_HEADLESS = prevHeadless;
		if (prevIdle === undefined) delete process.env.KATIP_SCIDB_BROWSER_IDLE_MS;
		else process.env.KATIP_SCIDB_BROWSER_IDLE_MS = prevIdle;
	}
});

test("probeSciDbMirrors races official mirrors in parallel, rejects ISP block pages, and picks the fastest healthy mirror", async () => {
	const probedHosts: string[] = [];
	const mockFetch = (async (input: string | URL) => {
		const url = String(input);
		const host = hostOf(url);
		probedHosts.push(host);
		if (host === "annas-archive.gl") {
			return new Response("<html>5651 sayılı kanun gereğince BTK tarafından erişime engellenmiştir</html>", { status: 451 });
		}
		if (host === "annas-archive.pk") {
			await new Promise((r) => setTimeout(r, 40));
			return new Response("<html><title>Anna's Archive SciDB</title></html>", { status: 200 });
		}
		if (host === "annas-archive.gd") {
			return new Response("<html><title>DDoS-Guard</title>Checking your browser before accessing</html>", { status: 403 });
		}
		throw networkError("ENOTFOUND");
	}) as unknown as typeof fetch;

	const probed = await probeSciDbMirrors({
		mirrors: [...SCIDB_OFFICIAL_MIRRORS],
		fetchFn: mockFetch,
		timeoutMs: 1000,
		persist: false,
	});
	assert.equal(probed.winner, "https://annas-archive.gd");
	assert.equal(probedHosts.length, 3);
});

test("SciDB fails over on HTTP 451 / Turkish ISP block pages and honors ANNAS_ARCHIVE_MIRRORS custom pool", async () => {
	const prevMirrors = process.env.ANNAS_ARCHIVE_MIRRORS;
	try {
		process.env.ANNAS_ARCHIVE_MIRRORS = "https://custom-scidb.example, https://annas-archive.pk";
		resetSciDbTransportForTests();
		const seen: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			const url = String(input);
			seen.push(hostOf(url));
			if (hostOf(url) === "custom-scidb.example") {
				return new Response("<html>Erişime engellenmiştir (btk.gov.tr)</html>", { status: 200 });
			}
			return new Response(recordPage("Deep learning"), { status: 200 });
		}) as unknown as typeof fetch;

		const res = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
		assert.equal(res.mode, "doi");
		assert.deepEqual(seen, ["custom-scidb.example", "annas-archive.pk"]);
	} finally {
		if (prevMirrors === undefined) delete process.env.ANNAS_ARCHIVE_MIRRORS;
		else process.env.ANNAS_ARCHIVE_MIRRORS = prevMirrors;
	}
});

test("probeSciDbMirrors retries transient reset once, supports scanAll diagnostics, and classifies challenge/ISP/DNS/timeout", async () => {
	const attemptsByHost = new Map<string, number>();
	const mockFetch = (async (input: string | URL) => {
		const host = hostOf(String(input));
		const n = (attemptsByHost.get(host) ?? 0) + 1;
		attemptsByHost.set(host, n);
		if (host === "annas-archive.gl") {
			return new Response("<html><title>Just a moment...</title><div class=\"cf-turnstile\"></div></html>", { status: 503 });
		}
		if (host === "annas-archive.pk") {
			if (n === 1) throw networkError("ECONNRESET");
			return new Response("<html><title>Anna's Archive SciDB</title></html>", { status: 200 });
		}
		throw networkError("ENOTFOUND");
	}) as unknown as typeof fetch;

	const scan = await probeSciDbMirrors({
		mirrors: [...SCIDB_OFFICIAL_MIRRORS],
		fetchFn: mockFetch,
		timeoutMs: 1_500,
		retryDelayMs: 5,
		scanAll: true,
		persist: false,
	});
	assert.equal(scan.results.length, 3);
	assert.equal(scan.winner, "https://annas-archive.pk");
	assert.equal(scan.results[0]?.classification, "challenge");
	assert.equal(scan.results[0]?.ok, true);
	assert.equal(scan.results[1]?.classification, "ok");
	assert.equal(scan.results[1]?.attempts, 2);
	assert.equal(scan.results[2]?.classification, "dns_blocked");
	assert.equal(attemptsByHost.get("annas-archive.gd"), 1);
});

test("scidb-mirrors classifies 503/429/202/200 challenges, ISP blocks, negative probe cache, and browser-verified cache", async () => {
	assert.equal(isSciDbChallengeResponse(503, "<title>Just a moment...</title>"), true);
	assert.equal(isSciDbChallengeResponse(429, "<div>altcha challenge</div>"), true);
	assert.equal(isSciDbChallengeResponse(202, "Are you a robot?"), true);
	assert.equal(isSciDbChallengeResponse(200, "<html><title>DDoS-Guard</title></html>"), true);
	assert.equal(isSciDbChallengeResponse(200, recordPage("Altcha in medicine")), false);
	assert.equal(isSciDbChallengeResponse(200, "<html></html>", new Headers({ "cf-mitigated": "challenge" })), true);
	assert.equal(classifySciDbProbeResponse(503, "<title>DDoS-Guard</title>").classification, "challenge");
	assert.equal(isIspBlockPage(200, "Access to this website has been blocked by your ISP"), true);
	assert.equal(isIspBlockPage(200, recordPage("Study of btk.gov.tr")), false);

	// Negative probe cache prevents re-probing dead HTTP mirrors within TTL,
	// and saveCachedSciDbMirror supersedes it so subsequent calls reuse the verified mirror.
	const prevProbe = process.env.KATIP_SCIDB_PROBE;
	process.env.KATIP_SCIDB_PROBE = "1";
	try {
		let calls = 0;
		globalThis.fetch = (async () => {
			calls += 1;
			throw networkError("ECONNRESET");
		}) as typeof fetch;
		const first = await probeSciDbMirrors({ mirrors: [...SCIDB_OFFICIAL_MIRRORS], retryDelayMs: 0, maxAttempts: 1, persist: true });
		assert.equal(first.winner, null);
		assert.equal(isSciDbNegativeProbeCached(), true);
		const callsAfterFirst = calls;
		assert.equal(await resolvePreferredSciDbMirror({}), null);
		assert.equal(calls, callsAfterFirst);

		saveCachedSciDbMirror("https://annas-archive.pk", { verifiedVia: "browser", persist: false });
		assert.equal(isSciDbNegativeProbeCached(), false);
		assert.equal(await resolvePreferredSciDbMirror({}), "https://annas-archive.pk");
		assert.equal(calls, callsAfterFirst);
	} finally {
		if (prevProbe === undefined) delete process.env.KATIP_SCIDB_PROBE;
		else process.env.KATIP_SCIDB_PROBE = prevProbe;
	}
});

test("parseSciDbRecordHtml handles extra Tailwind classes and single-quoted iframe/anchor attributes", () => {
	const html = `<html><body>
<div id='left-side-menu' class='panel'>
  <div>DOI: 10.1038/nature14539</div>
  <div class="mb-1 text-gray-500 text-xs tracking-wide">English [en], .pdf, 🧬/scihub, 0.4MB, 📄 Journal article</div>
  <div class="text-lg font-bold mt-2">Resilient Title <a href='/search?q=x'>🔍</a></div>
  <div class="text-sm text-gray-700">Nature Publishing Group, Nature, 2015 may 27</div>
  <div class="mt-1 italic text-sm">Ada Lovelace, Alan Turing</div>
  <a href='/md5/ffbdbfd16706ef08a0ddbf85a3889237'>Record in Anna's Archive</a>
</div>
<div id='toggled-menu'></div>
<iframe src='/pdfjs/web/viewer.html?file=https%3A//partner.example/single.pdf'></iframe>
</body></html>`;
	const record = parseSciDbRecordHtml(html, "https://annas-archive.pk/scidb/10.1038/nature14539/");
	assert.equal(record.title, "Resilient Title");
	assert.equal(record.format, "pdf");
	assert.equal(record.year, 2015);
	assert.equal(record.publisher, "Nature Publishing Group");
	assert.deepEqual(record.authors, ["Ada Lovelace", "Alan Turing"]);
	assert.equal(record.recordUrl, "https://annas-archive.pk/md5/ffbdbfd16706ef08a0ddbf85a3889237");
	assert.equal(record.pdfUrl, "https://partner.example/single.pdf");
});

test("assertSafeSciDbUrl fails over on mirror DNS failure/sinkhole while preserving SSRF block for non-mirror redirects", async () => {
	setSciDbTransportHooksForTests({
		retryDelayMs: 0,
		dnsValidator: async (rawUrl) => {
			const host = hostOf(rawUrl);
			if (host === "annas-archive.gl") return { ok: false, reason: "Failed to resolve annas-archive.gl: getaddrinfo ENOTFOUND" };
			if (host === "annas-archive.pk") return { ok: false, reason: "Blocked internal address for annas-archive.pk: 127.0.0.1" };
			return { ok: true, url: new URL(rawUrl) };
		},
	});
	const fetchedHosts: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		fetchedHosts.push(hostOf(String(input)));
		return new Response(recordPage("DNS Failover Paper"), { status: 200 });
	}) as typeof fetch;

	const res = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(res.mode, "doi");
	assert.deepEqual(fetchedHosts, ["annas-archive.gd"]);

	// Non-mirror redirect resolving to internal IP must STILL fail closed with SciDbBlockedError (SSRF protection).
	resetSciDbTransportForTests();
	setSciDbTransportHooksForTests({
		retryDelayMs: 0,
		dnsValidator: async (rawUrl) => {
			if (hostOf(rawUrl) === "evil-ssrf.example") {
				return { ok: false, reason: "Blocked internal address for evil-ssrf.example: 127.0.0.1" };
			}
			return { ok: true, url: new URL(rawUrl) };
		},
	});
	const ssrfFetched: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		ssrfFetched.push(hostOf(String(input)));
		return new Response("", { status: 302, headers: { location: "https://evil-ssrf.example/secret" } });
	}) as typeof fetch;
	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		assert.match(error.message, /SSRF/);
		return true;
	});
	assert.deepEqual(ssrfFetched, ["annas-archive.gl"]);
});

test("browser fallback rejects unsafe http/internal final URLs and never remembers off-pool hosts as preferredMirror", async () => {
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	globalThis.fetch = (async () => {
		throw networkError("ECONNRESET");
	}) as typeof fetch;

	const browserUrls: string[] = [];
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserUrls.push(url);
			const host = hostOf(url);
			if (host === "annas-archive.gl") {
				return { body: recordPage("Downgraded"), status: 200, url: "http://annas-archive.gl/scidb/10.1038/nature14539/" };
			}
			if (host === "annas-archive.pk") {
				return { body: recordPage("Loopback"), status: 200, url: "https://127.0.0.1/scidb/10.1038/nature14539/" };
			}
			return { body: recordPage("Off-pool Redirect"), status: 200, url: "https://offpool-cdn.example/scidb/10.1038/nature14539/" };
		},
	});

	const first = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(first.mode, "doi");
	assert.deepEqual(browserUrls.map(hostOf), ["annas-archive.gl", "annas-archive.pk", "annas-archive.gd"]);

	// Off-pool origin must NOT become preferredMirror or fast-path target on the next call.
	const secondHttpHosts: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		secondHttpHosts.push(hostOf(String(input)));
		return new Response(recordPage("Official Pool"), { status: 200 });
	}) as typeof fetch;
	const second = await searchSciDb({ query: "10.1038/nature14540", limit: 1 });
	assert.equal(second.mode, "doi");
	assert.deepEqual(secondHttpHosts, ["annas-archive.gl"]);
});
