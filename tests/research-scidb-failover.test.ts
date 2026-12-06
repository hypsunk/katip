import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
	SCIDB_OFFICIAL_MIRRORS,
	SciDbBlockedError,
	isScidbInfraBlocked,
	resetSciDbTransportForTests,
	searchSciDb,
	setSciDbBrowserHooksForTests,
	setSciDbTransportHooksForTests,
} from "../extensions/research-tools/databases/science-database-scidb.js";
import { ScidbBrowserError } from "../extensions/research-tools/databases/scidb-browser.js";

// Sahte fetch anında yanıt veriyor; 1500 ms ayna aralığı yalnız duvar saati ekler.
process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.ANNAS_ARCHIVE_COOKIE;
	delete process.env.ANNAS_ARCHIVE_MIRROR;
	delete process.env.KATIP_SCIDB_BROWSER;
	resetSciDbTransportForTests();
});

function hostOf(url: string): string {
	return new URL(url).host;
}

// undici gerçek nedeni `cause` içine koyar; `TypeError: fetch failed` tek başına
// da ağ hatasıdır ve ayna değiştirmeyi hak eder.
function socketError(code: string): TypeError {
	const error = new TypeError("fetch failed");
	error.cause = Object.assign(new Error(`socket ${code}`), { code });
	return error;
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
</body></html>`;
}

// Dört ağ hatası türü de "bu host erişilebilir değil" demektir; yanıt hiç
// gelmediği için ayna yürüyüşü sıradaki host'a geçmeli. Geçici soket hataları
// sıradaki aynaya geçmeden önce bir kez hızlıca yeniden denenir.
for (const [label, makeError, expectedGlAttempts] of [
	["TypeError: fetch failed (cause yok)", () => new TypeError("fetch failed"), 2],
	["ENOTFOUND", () => socketError("ENOTFOUND"), 1],
	["ECONNRESET", () => socketError("ECONNRESET"), 2],
	["ETIMEDOUT", () => socketError("ETIMEDOUT"), 1],
] as const) {
	test(`SciDB ilk ayna ${label} atınca sonraki aynaya geçer`, async () => {
		resetSciDbTransportForTests();
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });
		const seen: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			const url = String(input);
			seen.push(url);
			if (hostOf(url) === "annas-archive.gl") throw makeError();
			return new Response(recordPage("Deep learning"), { status: 200 });
		}) as typeof fetch;

		const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
		assert.equal(result.mode, "doi");
		const record = (result.results as Array<Record<string, unknown>>)[0]!;
		assert.equal(record.title, "Deep learning");
		// Kayıt bağlantıları sayfayı gerçekten sunan aynaya kurulur.
		assert.equal(record.sciDbUrl, "https://annas-archive.pk/scidb/10.1038/nature14539/");
		assert.equal(seen.filter((u) => hostOf(u) === "annas-archive.gl").length, expectedGlAttempts);
		assert.equal(seen.filter((u) => hostOf(u) === "annas-archive.pk").length, 1);
		const provenance = result.provenance as { endpoints: string[] };
		assert.deepEqual(provenance.endpoints, [
			"https://annas-archive.gl/scidb/10.1038/nature14539/",
			"https://annas-archive.pk/scidb/10.1038/nature14539/",
		]);
	});
}

test("SciDB'de tüm aynalar düşünce her host ve kod raporlanır, kayıt yok denmez", async () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	globalThis.fetch = (async (input: string | URL) => {
		const host = hostOf(String(input));
		if (host === "annas-archive.gl") throw new TypeError("fetch failed");
		if (host === "annas-archive.pk") throw socketError("ENOTFOUND");
		throw socketError("ETIMEDOUT");
	}) as typeof fetch;

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.ok(error instanceof SciDbBlockedError);
		assert.match(error.message, /annas-archive\.gl \(FETCH_FAILED/);
		assert.match(error.message, /annas-archive\.pk \(ENOTFOUND/);
		assert.match(error.message, /annas-archive\.gd \(ETIMEDOUT/);
		assert.doesNotMatch(error.message, /not_found/);
		return true;
	});
});

// Zaman bütçesi aşımı host hakkında bir şey söylemez: iptal aynalar arasında
// dolaşmaya dönüşmemeli, ilk isteğin iptali olduğu gibi yukarı çıkmalı.
test("SciDB iptali/zaman aşımı ayna değiştirmez", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		throw new DOMException("This operation was aborted", "AbortError");
	}) as typeof fetch;

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
		assert.equal((error as Error).name, "AbortError");
		return true;
	});
	assert.deepEqual(seen, ["https://annas-archive.gl/scidb/10.1038/nature14539/"]);
});

// DDoS-Guard doğrulaması bir ağ hatası değildir; tarayıcı kapalıyken HTTP
// challenge kaydedilir, ayna yürüyüşü sürer ve sonuç "kayıt yok" olmaz.
test("SciDB bot doğrulaması tarayıcı kapalıyken tüm aynalarda raporlanır ve kalıcı engel yazmaz", async () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seen.push(String(input));
		return new Response("<html><title>DDoS-Guard</title>Checking your browser before accessing</html>", {
			status: 403,
		});
	}) as unknown as typeof fetch;

	try {
		await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.match(error.message, /DDoS-Guard|Turnstile/i);
			assert.equal(error.blockCategory, "bot_challenge");
			assert.equal(error.infraBlocked, false);
			assert.equal(error.manualCheckRequired, false);
			return true;
		});
		assert.equal(isScidbInfraBlocked(), false);
	} finally {
		delete process.env.KATIP_SCIDB_BROWSER;
	}
	// HTTP yanıtı alan üç ayna da challenge döndürür; hiçbiri kayıt sayılmaz.
	assert.deepEqual(seen, SCIDB_OFFICIAL_MIRRORS.map((mirror) => `${mirror}/scidb/10.1038/nature14539/`));
});

// TICKET SÖZLEŞMESİ: "hepsi düşünce tarayıcı/CDP yedeğine ulaşılır".
// Tarayıcı kapalıyken bile kullanıcı yedek yolun denendiğini/skip edildiğini görmeli.
test("SciDB tüm aynalar ağ hatasıyla düşünce tarayıcı yedeği bildirilir", async () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	globalThis.fetch = (async () => {
		throw socketError("ECONNRESET");
	}) as typeof fetch;

	try {
		await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.match(error.message, /tarayıcı/i);
			assert.equal(error.allMirrorsExhausted, true);
			assert.equal(error.infraBlocked, false);
			return true;
		});
		// Tarayıcı kapalıyken süreç geneli infra-block zehirlenmez.
		assert.equal(isScidbInfraBlocked(), false);
	} finally {
		delete process.env.KATIP_SCIDB_BROWSER;
	}
});

test("SciDB iç istek zaman aşımı sonraki aynaya geçer; dış kullanıcı iptali hemen durur", async () => {
	setSciDbTransportHooksForTests({ requestTimeoutMs: 35, retryDelayMs: 0 });
	const seenHosts: string[] = [];
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const host = hostOf(String(input));
		seenHosts.push(host);
		if (host === "annas-archive.gl") {
			return await new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new DOMException("This operation was aborted", "AbortError"));
				}, { once: true });
			});
		}
		return new Response(recordPage("Timeout Failover"), { status: 200 });
	}) as typeof fetch;

	const res = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(res.mode, "doi");
	assert.equal(seenHosts[seenHosts.length - 1], "annas-archive.pk");
	assert.ok(seenHosts.includes("annas-archive.gl"));

	// Dış kullanıcı sinyali iptal edildiğinde sıradaki aynaya geçilmez.
	resetSciDbTransportForTests();
	setSciDbTransportHooksForTests({ requestTimeoutMs: 5_000, retryDelayMs: 0 });
	const callerSeen: string[] = [];
	const caller = new AbortController();
	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		callerSeen.push(hostOf(String(input)));
		return await new Promise<Response>((_resolve, reject) => {
			setTimeout(() => caller.abort(), 15);
			init?.signal?.addEventListener("abort", () => {
				reject(new DOMException("Caller aborted", "AbortError"));
			}, { once: true });
		});
	}) as typeof fetch;

	await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539", signal: caller.signal }));
	assert.deepEqual(callerSeen, ["annas-archive.gl"]);
});

test("SciDB geçici ECONNRESET, 503 ve boş gövde durumlarında aynı aynada ikinci denemede kurtarır", async () => {
	for (const kind of ["reset", "503", "empty"] as const) {
		resetSciDbTransportForTests();
		setSciDbTransportHooksForTests({ retryDelayMs: 0 });
		let calls = 0;
		const seenHosts: string[] = [];
		globalThis.fetch = (async (input: string | URL) => {
			calls += 1;
			seenHosts.push(hostOf(String(input)));
			if (calls === 1) {
				if (kind === "reset") throw socketError("ECONNRESET");
				if (kind === "503") return new Response("temporarily unavailable", { status: 503 });
				return new Response("   ", { status: 200 });
			}
			return new Response(recordPage(`Recovered ${kind}`), { status: 200 });
		}) as typeof fetch;

		const res = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
		assert.equal(res.mode, "doi");
		assert.deepEqual(seenHosts, ["annas-archive.gl", "annas-archive.gl"]);
	}
});

test("SciDB tarayıcı yedeği ilk ayna hata verince break yapmaz, sonraki aynada açar ve sıcak aynaya hızlı geçer", async () => {
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	let httpCalls = 0;
	const browserHosts: string[] = [];
	globalThis.fetch = (async () => {
		httpCalls += 1;
		throw socketError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			const host = hostOf(url);
			browserHosts.push(host);
			if (host === "annas-archive.gl") {
				throw new ScidbBrowserError("Tarayıcı chrome-error ağ engeli (net::ERR_CONNECTION_RESET)", { networkBlocked: true });
			}
			return { body: recordPage("Browser Failover"), status: 200, url };
		},
	});

	const first = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(first.mode, "doi");
	assert.deepEqual(browserHosts, ["annas-archive.gl", "annas-archive.pk"]);
	assert.equal(isScidbInfraBlocked(), false);

	// 2. DOI: HTTP tüm aynalarda reset yediği ve .pk tarayıcıda doğrulandığı için
	// ölü HTTP denemeleri atlanır, doğrudan sıcak tarayıcı aynasına (.pk) gidilir.
	const httpCallsBeforeSecond = httpCalls;
	browserHosts.length = 0;
	const second = await searchSciDb({ query: "10.1038/nature14540", limit: 1 });
	assert.equal(second.mode, "doi");
	assert.equal(httpCalls, httpCallsBeforeSecond);
	assert.deepEqual(browserHosts, ["annas-archive.pk"]);
});

test("SciDB HTTP challenge sonrası tarayıcı yedeğine geçer ve manuel doğrulamayı kalıcı engel yazmadan bildirir", async () => {
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	const httpHosts: string[] = [];
	const browserHosts: string[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		const host = hostOf(String(input));
		httpHosts.push(host);
		return new Response("<html><title>Just a moment...</title><div class=\"cf-turnstile\"></div></html>", { status: 503 });
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			browserHosts.push(hostOf(url));
			throw new ScidbBrowserError("manuel doğrulama", { manualCheckRequired: true });
		},
	});

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.equal(error.browserAttempted, true);
			assert.equal(error.manualCheckRequired, true);
			assert.equal(error.blockCategory, "bot_challenge");
			assert.equal(error.infraBlocked, false);
			assert.match(error.message, /scidb:clearance/);
			return true;
		},
	);
	assert.deepEqual(httpHosts, SCIDB_OFFICIAL_MIRRORS.map((mirror) => hostOf(mirror)));
	assert.deepEqual(browserHosts, SCIDB_OFFICIAL_MIRRORS.map((mirror) => hostOf(mirror)));
});

test("SciDB tek aynadaki manuel doğrulama diğer ayna hatalarına rağmen kalıcı engel yazmadan raporlanır", async () => {
	process.env.KATIP_SCIDB_BROWSER = "1";
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	globalThis.fetch = (async () =>
		new Response("<html><title>DDoS-Guard</title>Checking your browser</html>", { status: 403 })) as typeof fetch;
	const browserHosts: string[] = [];
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => {
			const host = hostOf(url);
			browserHosts.push(host);
			if (host === "annas-archive.gl") {
				throw new ScidbBrowserError("manuel doğrulama", { manualCheckRequired: true });
			}
			if (host === "annas-archive.pk") {
				throw new ScidbBrowserError("DDoS-Guard JS challenge", { challengeDetected: true });
			}
			throw new ScidbBrowserError("chrome-error net::ERR_CONNECTION_RESET", { networkBlocked: true });
		},
	});

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.equal(error.manualCheckRequired, true);
			assert.equal(error.blockCategory, "bot_challenge");
			assert.equal(error.infraBlocked, false);
			assert.equal(error.allMirrorsExhausted, false);
			assert.equal(error.browserAttempted, true);
			assert.match(error.message, /scidb:clearance/);
			assert.match(error.message, /annas-archive\.gl/);
			assert.match(error.shortReason, /scidb:clearance/);
			assert.match(error.shortReason, /annas-archive\.gl/);
			return true;
		},
	);
	assert.deepEqual(browserHosts, SCIDB_OFFICIAL_MIRRORS.map((mirror) => hostOf(mirror)));
});

test("SciDB allowInteractiveBrowser=false küresel infra-block zehirlemez", async () => {
	setSciDbTransportHooksForTests({ retryDelayMs: 0 });
	globalThis.fetch = (async () => {
		throw socketError("ECONNRESET");
	}) as typeof fetch;
	setSciDbBrowserHooksForTests({
		enabled: () => true,
		fetchViaBrowser: async (url) => ({ body: recordPage("Interactive OK"), status: 200, url }),
	});

	await assert.rejects(
		() => searchSciDb({ query: "10.1038/nature14539", allowInteractiveBrowser: false }),
		(error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.equal(error.allMirrorsExhausted, true);
			assert.equal(error.infraBlocked, false);
			assert.equal(error.browserAttempted, false);
			return true;
		},
	);
	assert.equal(isScidbInfraBlocked(), false);

	// Ardından etkileşimli tarayıcı izniyle çağrı sorunsuz çözülür.
	const interactive = await searchSciDb({ query: "10.1038/nature14539" });
	assert.equal(interactive.mode, "doi");
});
