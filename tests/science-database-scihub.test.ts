import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
	getLastSciHubFailure,
	parseSciHubPage,
	resetSciHubForTests,
	resolveSciHubDoi,
	sciHubFallbackEnabled,
	sciHubMirrors,
	setSciHubTransportHooksForTests,
	SCIHUB_DEFAULT_MIRROR,
} from "../extensions/research-tools/databases/science-database-scihub.js";
import { resetSciDbTransportForTests, searchSciDb } from "../extensions/research-tools/databases/science-database-scidb.js";

const originalFetch = globalThis.fetch;
const savedNodeTestContext = process.env.NODE_TEST_CONTEXT;
const ENV_KEYS = [
	"KATIP_HOME",
	"KATIP_SCIHUB_FALLBACK",
	"KATIP_SCIHUB_MIRROR",
	"KATIP_SCIHUB_MIRRORS",
	"KATIP_SCIDB_BROWSER",
	"KATIP_SCIDB_PROBE",
	"KATIP_NO_REQUEST_PACING",
	"ANNAS_ARCHIVE_COOKIE",
	"ANNAS_ARCHIVE_MIRROR",
	"ANNAS_ARCHIVE_MIRRORS",
] as const;
const savedEnv: Record<string, string | undefined> = {};
let home = "";

const SCI_NET_PAGE = `<!DOCTYPE html>
<html>
<head><title>Sci-Net: Deep learning</title></head>
<body>
<div class="article">
  <span class="year">2015</span>
  <span class="journal">Nature</span>
  <div class="title">Deep learning</div>
  <div class="authors">Yann LeCun, Yoshua Bengio, Geoffrey Hinton</div>
</div>
<div class="pdf">
  <iframe src = "/storage/triplet/5547686/f17b/Deep-learning.pdf#view=FitH&navpanes=0"></iframe>
</div>
</body>
</html>`;

function recordPage(title: string): string {
	return `<html><body><div id="left-side-menu"><div>DOI: 10.1038/nature14539</div><div class="font-bold">${title}</div></div><div id="toggled-menu"></div></body></html>`;
}

function acceptDns(rawUrl: string): Promise<{ ok: true; url: URL }> {
	return Promise.resolve({ ok: true, url: new URL(rawUrl) });
}

function sciHubFetch(calls: string[] = []): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = String(input);
		calls.push(url);
		if (url === "https://sci-hub.ru/10.1038/nature14539") {
			return new Response(null, { status: 302, headers: { location: "https://sci-net.xyz/10.1038/nature14539" } });
		}
		if (url === "https://sci-net.xyz/10.1038/nature14539") {
			return new Response(SCI_NET_PAGE, { status: 200 });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
}

beforeEach(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	for (const key of ENV_KEYS) delete process.env[key];
	home = mkdtempSync(join(tmpdir(), "katip-scihub-"));
	process.env.KATIP_HOME = home;
	process.env.NODE_TEST_CONTEXT = "1";
	resetSciDbTransportForTests();
	resetSciHubForTests();
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	resetSciDbTransportForTests();
	resetSciHubForTests();
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (savedNodeTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
	else process.env.NODE_TEST_CONTEXT = savedNodeTestContext;
	rmSync(home, { recursive: true, force: true });
});

test("Sci-Hub fallback test ortamında varsayılan kapalıdır ve env ile açılıp kapanır", () => {
	delete process.env.KATIP_SCIHUB_FALLBACK;
	assert.equal(sciHubFallbackEnabled(), false);
	for (const on of ["1", "true", "yes", "on"]) {
		process.env.KATIP_SCIHUB_FALLBACK = on;
		assert.equal(sciHubFallbackEnabled(), true, on);
	}
	for (const off of ["0", "false", "off", "no"]) {
		process.env.KATIP_SCIHUB_FALLBACK = off;
		assert.equal(sciHubFallbackEnabled(), false, off);
	}
	assert.deepEqual(sciHubMirrors(), [SCIHUB_DEFAULT_MIRROR]);
});

test("Sci-Net sayfasındaki göreli PDF iframe'i mutlak HTTPS adresine çözülür", () => {
	const record = parseSciHubPage(SCI_NET_PAGE, "https://sci-net.xyz/10.1038/nature14539", "10.1038/nature14539");
	assert.ok(record);
	assert.equal(record.title, "Deep learning");
	assert.equal(record.year, "2015");
	assert.equal(record.journal, "Nature");
	assert.deepEqual(record.authors, ["Yann LeCun", "Yoshua Bengio", "Geoffrey Hinton"]);
	assert.equal(
		record.pdfUrl,
		"https://sci-net.xyz/storage/triplet/5547686/f17b/Deep-learning.pdf#view=FitH&navpanes=0",
	);
});

test("Sci-Hub DOI'si sci-net.xyz yönlendirmesini izler ve PDF'i çözer", async () => {
	process.env.KATIP_SCIHUB_FALLBACK = "1";
	const calls: string[] = [];
	setSciHubTransportHooksForTests({ dnsValidator: acceptDns, fetchFn: sciHubFetch(calls) });

	const record = await resolveSciHubDoi("10.1038/nature14539");
	assert.ok(record);
	assert.equal(record.doi, "10.1038/nature14539");
	assert.match(record.pdfUrl, /^https:\/\/sci-net\.xyz\/storage\/.+\.pdf/);
	assert.deepEqual(calls, [
		"https://sci-hub.ru/10.1038/nature14539",
		"https://sci-net.xyz/10.1038/nature14539",
	]);
});

test("Sci-Hub doğrulama sayfası PDF çözmez ve neden kaydedilir", async () => {
	process.env.KATIP_SCIHUB_FALLBACK = "1";
	setSciHubTransportHooksForTests({
		dnsValidator: acceptDns,
		fetchFn: (async () =>
			new Response("<html><title>DDoS-Guard</title><div class=\"captcha\">Complete the manual check</div></html>", {
				status: 200,
			})) as typeof fetch,
	});

	const record = await resolveSciHubDoi("10.1038/nature14539");
	assert.equal(record, undefined);
	assert.match(getLastSciHubFailure() ?? "", /doğrulama\/engel/);
});

test("searchSciDb DOI sorgusunda Sci-Hub'u SciDB'den önce dener", async () => {
	process.env.KATIP_SCIHUB_FALLBACK = "1";
	process.env.KATIP_SCIDB_PROBE = "1";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	const calls: string[] = [];
	setSciHubTransportHooksForTests({ dnsValidator: acceptDns, fetchFn: sciHubFetch(calls) });
	globalThis.fetch = (async () => {
		throw new Error("SciDB HTTP yolu Sci-Hub başarılıyken çağrılmamalı");
	}) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	assert.equal(result.returned, 1);
	const hit = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(hit.title, "Deep learning");
	assert.match(String(hit.pdfUrl), /Deep-learning\.pdf/);
	assert.equal((result.provenance as Record<string, unknown>).resolvedVia, "sci-hub");
	assert.deepEqual(calls, [
		"https://sci-hub.ru/10.1038/nature14539",
		"https://sci-net.xyz/10.1038/nature14539",
	]);
});

test("Sci-Hub PDF bulamazsa searchSciDb SciDB yoluna devam eder", async () => {
	process.env.KATIP_SCIHUB_FALLBACK = "1";
	process.env.KATIP_SCIDB_BROWSER = "0";
	process.env.KATIP_SCIDB_PROBE = "0";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	const sciHubCalls: string[] = [];
	setSciHubTransportHooksForTests({
		dnsValidator: acceptDns,
		fetchFn: (async (input: string | URL | Request) => {
			sciHubCalls.push(String(input));
			return new Response("<html><title>Sci-Hub</title><p>no pdf here</p></html>", { status: 200 });
		}) as typeof fetch,
	});
	const scidbCalls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		scidbCalls.push(String(input));
		return new Response(recordPage("SciDB Fallback"), { status: 200 });
	}) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const hit = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(hit.title, "SciDB Fallback");
	assert.ok(sciHubCalls.some((url) => url.startsWith("https://sci-hub.ru/")));
	assert.ok(scidbCalls.some((url) => url.includes("annas-archive") && url.includes("/scidb/")));
});

test("KATIP_SCIHUB_FALLBACK=0 Sci-Hub isteğini atlar", async () => {
	process.env.KATIP_SCIHUB_FALLBACK = "0";
	process.env.KATIP_SCIDB_BROWSER = "0";
	process.env.KATIP_SCIDB_PROBE = "0";
	process.env.KATIP_NO_REQUEST_PACING = "1";
	let sciHubCalls = 0;
	setSciHubTransportHooksForTests({
		dnsValidator: acceptDns,
		fetchFn: (async () => {
			sciHubCalls += 1;
			return new Response("", { status: 404 });
		}) as typeof fetch,
	});
	globalThis.fetch = (async () => new Response(recordPage("SciDB Only"), { status: 200 })) as typeof fetch;

	const result = await searchSciDb({ query: "10.1038/nature14539", limit: 1 });
	assert.equal(result.mode, "doi");
	const hit = (result.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(hit.title, "SciDB Only");
	assert.equal(sciHubCalls, 0);
});
