import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
	SCIDB_OFFICIAL_MIRRORS,
	SciDbBlockedError,
	resetSciDbTransportForTests,
	searchSciDb,
} from "../extensions/research-tools/databases/science-database-scidb.js";

// Sahte fetch anında yanıt veriyor; 1500 ms ayna aralığı yalnız duvar saati ekler.
process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.ANNAS_ARCHIVE_COOKIE;
	delete process.env.ANNAS_ARCHIVE_MIRROR;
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
// gelmediği için ayna yürüyüşü sıradaki host'a geçmeli.
for (const [label, makeError] of [
	["TypeError: fetch failed (cause yok)", () => new TypeError("fetch failed")],
	["ENOTFOUND", () => socketError("ENOTFOUND")],
	["ECONNRESET", () => socketError("ECONNRESET")],
	["ETIMEDOUT", () => socketError("ETIMEDOUT")],
] as const) {
	test(`SciDB ilk ayna ${label} atınca sonraki aynaya geçer`, async () => {
		resetSciDbTransportForTests();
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
		assert.deepEqual(seen, [
			"https://annas-archive.gl/scidb/10.1038/nature14539/",
			"https://annas-archive.pk/scidb/10.1038/nature14539/",
		]);
		const provenance = result.provenance as { endpoints: string[] };
		assert.deepEqual(provenance.endpoints, seen);
	});
}

test("SciDB'de tüm aynalar düşünce her host ve kod raporlanır, kayıt yok denmez", async () => {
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

// DDoS-Guard doğrulaması bir ağ hatası değildir: host yanıt verdi, sayfayı
// vermedi. Bu durumda sıradaki ayna denenmez; otomatik tarayıcı (CDP) yedeği
// devreye girer ve bu ortamda çalışamıyorsa çerez/tarayıcı yönlendirmesi döner.
test("SciDB bot doğrulaması ayna yürüyüşünü durdurup tarayıcı yedeğini bildirir", async () => {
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
			assert.match(error.message, /DDoS-Guard/);
			assert.match(error.message, /ANNAS_ARCHIVE_COOKIE/);
			return true;
		});
	} finally {
		delete process.env.KATIP_SCIDB_BROWSER;
	}
	// Tek ayna denendi: HTTP yanıtı alan bir host için failover yok.
	assert.deepEqual(seen, [SCIDB_OFFICIAL_MIRRORS[0]! + "/scidb/10.1038/nature14539/"]);
});

// TICKET SÖZLEŞMESİ: "hepsi düşünce tarayıcı/CDP yedeğine ulaşılır".
// Bugünkü kod, ağ hatasıyla düşen aynalardan sonra CDP yolunu hiç çağırmıyor
// (science-database-scidb.ts:389 yalnız 403 doğrulama dalında). Tarayıcı yolu
// kapalıyken bile kullanıcı yedek yolun denendiğini/skip edildiğini görmeli.
// Bu test bu yüzden BAŞARISIZ kalıyor; kaynak dosya bu dilimin kapsamı dışında.
test("SciDB tüm aynalar ağ hatasıyla düşünce tarayıcı yedeği bildirilir", async () => {
	process.env.KATIP_SCIDB_BROWSER = "0";
	globalThis.fetch = (async () => {
		throw socketError("ECONNRESET");
	}) as typeof fetch;

	try {
		await assert.rejects(() => searchSciDb({ query: "10.1038/nature14539" }), (error: unknown) => {
			assert.ok(error instanceof SciDbBlockedError);
			assert.match(error.message, /tarayıcı/i);
			return true;
		});
	} finally {
		delete process.env.KATIP_SCIDB_BROWSER;
	}
});
