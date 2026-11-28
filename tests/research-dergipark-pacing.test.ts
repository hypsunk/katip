import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import {
	DERGIPARK_OPENALEX_MIN_GAP_MS,
	DergiParkRequestError,
	searchDergiPark,
} from "../extensions/research-tools/databases/science-database-dergipark.js";

// Bu dosya pacer'ı bilerek AÇIK bırakır; bekleme süreleri sahte saatle ölçülür.
const originalFetch = globalThis.fetch;
const savedEnv = {
	KATIP_NO_REQUEST_PACING: process.env.KATIP_NO_REQUEST_PACING,
	KATIP_HOME: process.env.KATIP_HOME,
	OPENALEX_API_KEY: process.env.OPENALEX_API_KEY,
	OPENALEX_MAILTO: process.env.OPENALEX_MAILTO,
	UNPAYWALL_EMAIL: process.env.UNPAYWALL_EMAIL,
	CROSSREF_MAILTO: process.env.CROSSREF_MAILTO,
	NCBI_EMAIL: process.env.NCBI_EMAIL,
};
const isolatedKatipHome = mkdtempSync(join(tmpdir(), "katip-dergipark-pacing-home-"));

function restoreEnvVar(key: keyof typeof savedEnv): void {
	const value = savedEnv[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(() => {
	process.env.KATIP_HOME = isolatedKatipHome;
	delete process.env.OPENALEX_API_KEY;
	delete process.env.OPENALEX_MAILTO;
	delete process.env.UNPAYWALL_EMAIL;
	delete process.env.CROSSREF_MAILTO;
	delete process.env.NCBI_EMAIL;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	mock.timers.reset();
	rmSync(join(isolatedKatipHome, ".katip"), { recursive: true, force: true });
	for (const key of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
		restoreEnvVar(key);
	}
});

after(() => {
	rmSync(isolatedKatipHome, { recursive: true, force: true });
});

const EMPTY_OAI = "<OAI-PMH><GetRecord></GetRecord></OAI-PMH>";
const RECORD_OAI = `<OAI-PMH><GetRecord><record>
<header><identifier>oai:dergipark.org.tr:article/1341157</identifier><datestamp>2023-01-01</datestamp></header>
<metadata><mods><titleInfo><title>Pacer kaydı</title></titleInfo></mods></metadata>
</record></GetRecord></OAI-PMH>`;

function openAlexWork(id = "W7123456789") {
	return {
		id: `https://openalex.org/${id}`,
		doi: null,
		title: "DergiPark Örnek Çalışma",
		language: "tr",
		publication_year: 2024,
		publication_date: "2024-05-01",
		cited_by_count: 3,
		abstract_inverted_index: { "Örnek": [0], "özet.": [1] },
		authorships: [{ author: { display_name: "Ayşe Yılmaz" } }],
		primary_location: { landing_page_url: "https://example.org/article/1", pdf_url: null },
		best_oa_location: { landing_page_url: "https://example.org/article/1", pdf_url: null },
		open_access: { is_oa: false, oa_status: "closed" },
		biblio: { volume: "1", issue: "1", first_page: "1", last_page: "10" },
	};
}

function openAlexJson(works = [openAlexWork()]): Response {
	return new Response(JSON.stringify({ meta: { count: works.length }, results: works }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

// Sahte saatte bekleyen zinciri ilerletir: mikro görevleri boşaltır, saati adım adım sarar.
async function drive(done: () => boolean, maxMs: number, stepMs = 250): Promise<void> {
	for (let elapsed = 0; elapsed <= maxMs && !done(); elapsed += stepMs) {
		for (let i = 0; i < 20; i += 1) await Promise.resolve();
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
		mock.timers.tick(stepMs);
	}
}

function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
	let settled = false;
	const tracked = promise.finally(() => {
		settled = true;
	});
	tracked.catch(() => {});
	return { promise: tracked, settled: () => settled };
}

test("DergiPark OAI: 200+boş yanıtta tek tekrar yapılır ve tekrar en az 6 sn sonra gelir", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const startedAt: number[] = [];
	globalThis.fetch = (async () => {
		startedAt.push(Date.now());
		const body = startedAt.length === 1 ? EMPTY_OAI : RECORD_OAI;
		return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
	}) as unknown as typeof fetch;

	const run = track(searchDergiPark({ query: "article:1341157", limit: 1 }));
	await drive(run.settled, 60_000);
	const result = await run.promise;

	assert.equal(result.mode, "oai");
	assert.equal(startedAt.length, 2, "boş yanıttan sonra tam olarak bir tekrar");
	const gap = startedAt[1]! - startedAt[0]!;
	assert.ok(gap >= 6_000, `tekrar aralığı ${gap} ms, beklenen >= 6000 ms`);
});

test("DergiPark OAI: aynı anda başlatılan iki sorgu arasında pacer en az 5 sn bırakır", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 2_000_000 });
	const startedAt: number[] = [];
	globalThis.fetch = (async () => {
		startedAt.push(Date.now());
		return new Response(RECORD_OAI, { status: 200, headers: { "content-type": "application/xml" } });
	}) as unknown as typeof fetch;

	const both = track(Promise.all([
		searchDergiPark({ query: "article:1341157", limit: 1 }),
		searchDergiPark({ query: "article:1341158", limit: 1 }),
	]));
	await drive(both.settled, 60_000);
	await both.promise;

	assert.equal(startedAt.length, 2);
	const gap = startedAt[1]! - startedAt[0]!;
	assert.ok(gap >= 5_000, `OAI istekleri arası ${gap} ms, beklenen >= 5000 ms`);
});

test("DergiPark OAI: sürekli boş 200 sonsuz döngüye girmez; iki istekten sonra bozuk kanal hatası verir", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		if (calls > 10) throw new Error("sonsuz döngü: 10'dan fazla istek");
		return new Response(EMPTY_OAI, { status: 200 });
	}) as unknown as typeof fetch;

	await assert.rejects(() => searchDergiPark({ query: "article:1341157", limit: 1 }), /boş yanıt/);
	assert.equal(calls, 2);
});

test("DergiPark OAI: HTTP 503 boş yanıt sayılıp tekrarlanmaz", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return new Response("", { status: 503 });
	}) as unknown as typeof fetch;

	await assert.rejects(() => searchDergiPark({ query: "article:1341157", limit: 1 }), /HTTP 503/);
	assert.equal(calls, 1);
});

test("DergiPark OpenAlex: aynı anda başlatılan iki konu araması arasında pacer en az 1100 ms bırakır", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 3_000_000 });
	const startedAt: number[] = [];
	globalThis.fetch = (async () => {
		startedAt.push(Date.now());
		return openAlexJson();
	}) as unknown as typeof fetch;

	const both = track(Promise.all([
		searchDergiPark({ query: "yapay zeka", limit: 1 }),
		searchDergiPark({ query: "derin öğrenme", limit: 1 }),
	]));
	await drive(both.settled, 30_000);
	await both.promise;

	assert.equal(startedAt.length, 2);
	const gap = startedAt[1]! - startedAt[0]!;
	assert.ok(gap >= DERGIPARK_OPENALEX_MIN_GAP_MS, `OpenAlex istekleri arası ${gap} ms, beklenen >= ${DERGIPARK_OPENALEX_MIN_GAP_MS} ms`);
});

test("DergiPark OpenAlex: HTTP 429 Retry-After süresine uyarak tek tekrar yapar ve kurtarır", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 4_000_000 });
	const startedAt: number[] = [];
	globalThis.fetch = (async () => {
		startedAt.push(Date.now());
		if (startedAt.length === 1) {
			return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "2" } });
		}
		return openAlexJson();
	}) as unknown as typeof fetch;

	const run = track(searchDergiPark({ query: "makine öğrenmesi", limit: 1 }));
	await drive(run.settled, 30_000);
	const result = await run.promise;

	assert.equal(result.mode, "search");
	assert.equal(result.returned, 1);
	assert.equal(startedAt.length, 2);
	const gap = startedAt[1]! - startedAt[0]!;
	assert.ok(gap >= 2_000, `Retry-After=2 sonrası aralık ${gap} ms, beklenen >= 2000 ms`);
});

test("DergiPark OpenAlex: Retry-After olmayan HTTP 429 sınırlı geri çekilmeyle tek tekrar yapar", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
	const startedAt: number[] = [];
	globalThis.fetch = (async () => {
		startedAt.push(Date.now());
		if (startedAt.length === 1) return new Response("Rate limit", { status: 429 });
		return openAlexJson();
	}) as unknown as typeof fetch;

	const run = track(searchDergiPark({ query: "doğal dil işleme", limit: 1 }));
	await drive(run.settled, 30_000);
	const result = await run.promise;

	assert.equal(result.returned, 1);
	assert.equal(startedAt.length, 2);
	const gap = startedAt[1]! - startedAt[0]!;
	assert.ok(gap >= 1_500 && gap <= 5_000, `Sınırlı geri çekilme ${gap} ms, beklenen [1500, 5000] ms`);
});

test("DergiPark OpenAlex: KATIP_NO_REQUEST_PACING=1 pacing beklemesini atlar", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 6_000_000 });
	let calls = 0;
	globalThis.fetch = (async () => {
		calls += 1;
		return openAlexJson();
	}) as unknown as typeof fetch;

	const both = await Promise.all([
		searchDergiPark({ query: "sorgu bir", limit: 1 }),
		searchDergiPark({ query: "sorgu iki", limit: 1 }),
	]);
	assert.equal(calls, 2);
	assert.equal(both[0].returned, 1);
	assert.equal(both[1].returned, 1);
});

test("DergiPark OpenAlex: OPENALEX_API_KEY ve OPENALEX_MAILTO sorguya eklenir ve anahtar provenance'tan gizlenir", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	const seenUrls: URL[] = [];
	globalThis.fetch = (async (input: string | URL) => {
		seenUrls.push(new URL(String(input)));
		return openAlexJson();
	}) as unknown as typeof fetch;

	// 1. Ortam değişkeni yokken ve KATIP_HOME boşken api_key/mailto eklenmez.
	await searchDergiPark({ query: "katip test", limit: 1 });
	assert.equal(seenUrls[0]!.searchParams.has("api_key"), false);
	assert.equal(seenUrls[0]!.searchParams.has("mailto"), false);

	// 2. process.env üzerinden OPENALEX_API_KEY ve OPENALEX_MAILTO gönderilir ve provenance'ta sansürlenir.
	process.env.OPENALEX_API_KEY = "oa-secret-env-key";
	process.env.OPENALEX_MAILTO = "researcher@example.edu";
	process.env.CROSSREF_MAILTO = "crossref@example.edu";
	const envResult = await searchDergiPark({ query: "katip test", limit: 1 });
	assert.equal(seenUrls[1]!.searchParams.get("api_key"), "oa-secret-env-key");
	assert.equal(seenUrls[1]!.searchParams.get("mailto"), "researcher@example.edu");
	const envEndpoints = (envResult.provenance as { endpoints: string[] }).endpoints;
	assert.equal(envEndpoints[0]!.includes("oa-secret-env-key"), false);
	assert.equal(envEndpoints[0]!.includes("api_key=%5Bredacted%5D"), true);
	assert.equal(JSON.stringify(envResult).includes("oa-secret-env-key"), false);

	// 3. Yalıtılmış KATIP_HOME/.katip/.env yedeğinden okunan anahtar da eklenir ve gizlenir.
	delete process.env.OPENALEX_API_KEY;
	delete process.env.OPENALEX_MAILTO;
	delete process.env.CROSSREF_MAILTO;
	const katipDir = join(isolatedKatipHome, ".katip");
	mkdirSync(katipDir, { recursive: true });
	writeFileSync(join(katipDir, ".env"), "OPENALEX_API_KEY=oa-fallback-secret\nOPENALEX_MAILTO=fallback@example.edu\n", "utf8");
	const fallbackResult = await searchDergiPark({ query: "katip test", limit: 1 });
	assert.equal(seenUrls[2]!.searchParams.get("api_key"), "oa-fallback-secret");
	assert.equal(seenUrls[2]!.searchParams.get("mailto"), "fallback@example.edu");
	assert.equal(JSON.stringify(fallbackResult).includes("oa-fallback-secret"), false);
	assert.equal((fallbackResult.provenance as { endpoints: string[] }).endpoints[0]!.includes("api_key=%5Bredacted%5D"), true);
});

test("DergiPark OpenAlex: ikinci 429'da durur, uzun Retry-After'da hızlı reddeder ve hatada anahtarı sızdırmaz", async () => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.OPENALEX_API_KEY = "oa-secret-err-key";

	let terminalCalls = 0;
	globalThis.fetch = (async () => {
		terminalCalls += 1;
		return new Response("Too Many Requests", { status: 429, headers: { "retry-after": "0" } });
	}) as unknown as typeof fetch;

	await assert.rejects(
		() => searchDergiPark({ query: "sürekli limit", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof DergiParkRequestError);
			assert.equal(error.status, 429);
			assert.equal(error.message.includes("oa-secret-err-key"), false);
			assert.equal(error.message.includes("api_key=%5Bredacted%5D"), true);
			return true;
		},
	);
	assert.equal(terminalCalls, 2);

	let longCalls = 0;
	globalThis.fetch = (async () => {
		longCalls += 1;
		return new Response("Slow down", { status: 429, headers: { "retry-after": "45" } });
	}) as unknown as typeof fetch;

	await assert.rejects(
		() => searchDergiPark({ query: "uzun bekleme", limit: 1 }),
		(error: unknown) => {
			assert.ok(error instanceof DergiParkRequestError);
			assert.equal(error.status, 429);
			assert.equal(error.retryAfterMs, 45_000);
			assert.equal(error.message.includes("oa-secret-err-key"), false);
			return true;
		},
	);
	assert.equal(longCalls, 1);
});
