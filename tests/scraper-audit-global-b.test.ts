import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { searchChemRxiv } from "../extensions/research-tools/databases/science-database-chemrxiv.js";
import { searchCore, setCoreTransportForTests } from "../extensions/research-tools/databases/science-database-core.js";
import { fetchDataCiteBatch, searchDataCite, setDataCiteTransportForTests } from "../extensions/research-tools/databases/science-database-datacite.js";
import { searchDblp, searchDblpRest, setDblpTransportForTests } from "../extensions/research-tools/databases/science-database-dblp.js";
import { clearDimensionsAuthCacheForTests, searchDimensions, setDimensionsTransportForTests } from "../extensions/research-tools/databases/science-database-dimensions.js";
import { DoajRequestError, searchDoaj } from "../extensions/research-tools/databases/science-database-doaj.js";
import { searchEarthArxiv } from "../extensions/research-tools/databases/science-database-eartharxiv.js";
import { parseEricId, searchEric, setEricTransportForTests } from "../extensions/research-tools/databases/science-database-eric.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";
import { parseIaScholarQuery, searchIaScholar, setIaScholarTransportForTests } from "../extensions/research-tools/databases/science-database-iascholar.js";
import { searchLens, setLensTransportForTests } from "../extensions/research-tools/databases/science-database-lens.js";
import { searchOpenAire, setOpenAireTransportForTests } from "../extensions/research-tools/databases/science-database-openaire.js";
import { searchOpenCitations } from "../extensions/research-tools/databases/science-database-opencitations.js";
import { searchOrcid, setOrcidTransportForTests } from "../extensions/research-tools/databases/science-database-orcid.js";
import { searchOsf } from "../extensions/research-tools/databases/science-database-osf.js";
import { searchUnpaywall, UnpaywallRequestError } from "../extensions/research-tools/databases/science-database-unpaywall.js";
import { searchZenodo } from "../extensions/research-tools/databases/science-database-zenodo.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";
import { rankDiscoveryRecords, scoreRecordRelevance } from "../extensions/research-tools/engine/batch-discovery-ranker.js";
import { relaxLongQuery } from "../extensions/research-tools/engine/batch-discovery-relax.js";
import { resolveDiscoveryChannelPlan } from "../extensions/research-tools/engine/batch-discovery-routing.js";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { extractPaperSections } from "../extensions/research-tools/providers/alpha-sections.js";
import { registerAlphaTools } from "../extensions/research-tools/providers/alpha.js";
import { registerDiscoveryCommands } from "../extensions/research-tools/providers/discovery.js";
import { registerHuggingFaceTools, setHfRequestTimeoutForTests } from "../extensions/research-tools/providers/huggingface.js";

const originalFetch = globalThis.fetch;
const isolatedHome = mkdtempSync(join(tmpdir(), "katip-gb-audit-home-"));
const ENV_KEYS = [
	"KATIP_NO_REQUEST_PACING", "KATIP_HOME", "HOME", "USERPROFILE", "PI_OFFLINE",
	"LENS_API_KEY", "DIMENSIONS_API_KEY", "UNPAYWALL_EMAIL", "CORE_API_KEY",
	"OPENALEX_API_KEY", "CROSSREF_MAILTO", "OPENAIRE_API_TOKEN", "OPENCITATIONS_TOKEN",
	"OSF_TOKEN", "ZENODO_TOKEN", "HF_TOKEN", "HUGGINGFACE_HUB_TOKEN",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.PI_OFFLINE = "1";
	process.env.KATIP_HOME = isolatedHome;
	process.env.HOME = isolatedHome;
	process.env.USERPROFILE = isolatedHome;
	for (const k of ENV_KEYS.slice(5)) delete process.env[k];
	clearDimensionsAuthCacheForTests();
	setCoreTransportForTests({ retryDelayMs: 0 });
	setDataCiteTransportForTests({ retryDelayMs: 0 });
	setDblpTransportForTests({ retryDelayMs: 0 });
	setDimensionsTransportForTests({ retryDelayMs: 0 });
	setEricTransportForTests({ retryDelayMs: 0 });
	setIaScholarTransportForTests({ retryDelayMs: 0 });
	setLensTransportForTests({ retryDelayMs: 0 });
	setOpenAireTransportForTests({ retryDelayMs: 0 });
	setOrcidTransportForTests({ retryDelayMs: 0 });
	setHfRequestTimeoutForTests();
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	clearDimensionsAuthCacheForTests();
	setCoreTransportForTests({});
	setDataCiteTransportForTests({});
	setDblpTransportForTests({});
	setDimensionsTransportForTests({});
	setEricTransportForTests({});
	setIaScholarTransportForTests({});
	setLensTransportForTests({});
	setOpenAireTransportForTests({});
	setOrcidTransportForTests({});
	setHfRequestTimeoutForTests();
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

after(() => {
	rmSync(isolatedHome, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

// ---------- HIGH bugs (GB-01 .. GB-16) ----------

test("GB-01: ChemRxiv empty 403/503 does not throw ReadableStream locked and handles cf-mitigated challenge", async () => {
	globalThis.fetch = (async () =>
		new Response("", { status: 403, statusText: "Forbidden", headers: { "cf-mitigated": "challenge" } })) as typeof fetch;
	const blocked = await searchChemRxiv({ query: "catalyst" });
	assert.equal(blocked.blocked, true);
	assert.equal(blocked.status, "blocked");

	globalThis.fetch = (async () => new Response("", { status: 403, statusText: "Forbidden" })) as typeof fetch;
	await assert.rejects(
		() => searchChemRxiv({ query: "catalyst" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 403,
	);
});

test("GB-02: ERIC parseEricId accepts 7-digit EJ IDs and routes lookup to id mode", async () => {
	assert.equal(parseEricId("EJ1390123"), "EJ1390123");
	assert.equal(parseEricId("eric:ej1400001"), "EJ1400001");
	assert.equal(parseEricId("https://eric.ed.gov/?id=EJ1390123"), "EJ1390123");
	assert.equal(parseEricId("https://files.eric.ed.gov/fulltext/EJ1390123.pdf"), "EJ1390123");
	assert.equal(parseEricId("ED12345"), undefined);

	let seenSearch = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenSearch = new URL(String(input)).searchParams.get("search") ?? "";
		return jsonResponse({ response: { numFound: 1, docs: [{ id: "EJ1390123", title: "Seven Digit Article" }] } });
	}) as typeof fetch;
	const res = await searchEric({ query: "https://eric.ed.gov/?id=EJ1390123" });
	assert.equal(res.mode, "id");
	assert.equal(seenSearch, "id:EJ1390123");
});

test("GB-03: EarthArXiv OpenAlex fallback returns exact slice for non-aligned offset >= limit", async () => {
	const corpus = Array.from({ length: 50 }, (_, i) => ({ id: `https://openalex.org/W${i}`, doi: `https://doi.org/10.31223/x5_${i}`, title: `Item ${i}` }));
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.crossref.org") return new Response("rate limit", { status: 429 });
		const page = Number(url.searchParams.get("page") ?? "1");
		const perPage = Number(url.searchParams.get("per-page") ?? "10");
		const start = (page - 1) * perPage;
		return jsonResponse({ meta: { count: corpus.length }, results: corpus.slice(start, start + perPage) });
	}) as typeof fetch;

	const page15 = await scienceDatabaseSearch({ source: "eartharxiv", query: "fault", limit: 10, offset: 15 });
	const titles15 = (page15.results as Array<{ title: string }>).map((r) => r.title);
	assert.deepEqual(titles15, Array.from({ length: 10 }, (_, i) => `Item ${15 + i}`));

	const page25 = await scienceDatabaseSearch({ source: "eartharxiv", query: "fault", limit: 10, offset: 25 });
	const titles25 = (page25.results as Array<{ title: string }>).map((r) => r.title);
	assert.deepEqual(titles25, Array.from({ length: 10 }, (_, i) => `Item ${25 + i}`));

	// Respects OpenAlex 10,000 basic-paging ceiling and meta.count boundary (no page=1001 or redundant page=2)
	const tailPages: number[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.crossref.org") return new Response("down", { status: 503 });
		const page = Number(url.searchParams.get("page") ?? "1");
		tailPages.push(page);
		return jsonResponse({ meta: { count: 10_000 }, results: corpus.slice(0, 10) });
	}) as typeof fetch;
	const tail = await searchEarthArxiv({ query: "climate", limit: 10, offset: 9_995 });
	assert.deepEqual(tailPages, [1000]);
	assert.equal(tail.returned, 5);
});

test("GB-04: DataCite and OpenAIRE slice non-aligned offset % pageSize correctly via scienceDatabaseSearch", async () => {
	const dcCorpus = Array.from({ length: 30 }, (_, i) => ({ id: `10.5281/z.${i}`, attributes: { doi: `10.5281/z.${i}`, titles: [{ title: `DC ${i}` }] } }));
	const oaCorpus = Array.from({ length: 30 }, (_, i) => ({ id: `oa-${i}`, mainTitle: `OA ${i}` }));
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "api.datacite.org") {
			const page = Number(url.searchParams.get("page[number]") ?? "1");
			const size = Number(url.searchParams.get("page[size]") ?? "10");
			return jsonResponse({ data: dcCorpus.slice((page - 1) * size, page * size), meta: { total: dcCorpus.length } });
		}
		const page = Number(url.searchParams.get("page") ?? "1");
		const size = Number(url.searchParams.get("pageSize") ?? "10");
		return jsonResponse({ header: { numFound: oaCorpus.length }, results: oaCorpus.slice((page - 1) * size, page * size) });
	}) as typeof fetch;

	const dc = await scienceDatabaseSearch({ source: "datacite", query: "climate", limit: 10, offset: 5 });
	assert.deepEqual((dc.results as Array<{ title: string }>).map((r) => r.title), Array.from({ length: 10 }, (_, i) => `DC ${5 + i}`));
	assert.equal(dc.offset, 5);

	const oa = await scienceDatabaseSearch({ source: "openaire", query: "climate", limit: 10, offset: 5 });
	assert.deepEqual((oa.results as Array<{ title: string }>).map((r) => r.title), Array.from({ length: 10 }, (_, i) => `OA ${5 + i}`));
	assert.equal(oa.offset, 5);
});

test("GB-05: Zenodo joins publication_date range with AND and parenthesizes OR queries", async () => {
	const seen: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seen.push(new URL(String(input)).searchParams.get("q") ?? "");
		return jsonResponse({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;

	await searchZenodo({ query: "climate OR weather year_from=2020 year_to=2024" });
	assert.equal(seen[0], "(climate OR weather) AND publication_date:[2020-01-01 TO 2024-12-31]");

	await searchZenodo({ query: "benchmark year_from=2022" });
	assert.equal(seen[1], "benchmark AND publication_date:[2022-01-01 TO 2100-12-31]");
});

test("GB-06 & GB-07: OpenAIRE drops DOI-less hits and Lens post-filters mismatched DOIs in DOI mode", async () => {
	globalThis.fetch = (async () =>
		jsonResponse({ header: { numFound: 3 }, results: [{ id: "no-doi-1", mainTitle: "Unrelated without DOI" }] })) as typeof fetch;
	const oa = await searchOpenAire({ query: "10.1038/wanted" });
	assert.equal(oa.returned, 0);
	assert.equal(oa.totalCount, 0);
	assert.deepEqual(oa.not_found, ["10.1038/wanted"]);

	process.env.LENS_API_KEY = "test-lens-key";
	globalThis.fetch = (async () => jsonResponse({ total: 1, data: [{ lens_id: "L1", title: "Wrong Paper", external_ids: [{ type: "doi", value: "10.1000/wrong" }] }] })) as typeof fetch;
	const lens = await searchLens({ query: "10.1000/right" });
	assert.equal(lens.returned, 0);
	assert.equal(lens.totalCount, 0);
	assert.deepEqual(lens.not_found, ["10.1000/right"]);
});

test("GB-08 & GB-09: OpenCitations encodes #/? per segment, keeps __ inside DOIs, and parses numeric counts", async () => {
	const seenUrls: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(String(input));
		return jsonResponse([{ count: 42 }]);
	}) as typeof fetch;

	const countRes = await searchOpenCitations({ query: "count:10.1000/foo#bar" });
	const row = (countRes.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.citationCount, 42);
	assert.equal(row.referenceCount, 42);
	assert.equal(new URL(seenUrls[0]!).hash, "");
	assert.ok(seenUrls[0]!.endsWith("/doi:10.1000/foo%23bar"));

	seenUrls.length = 0;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seenUrls.push(String(input));
		return jsonResponse([]);
	}) as typeof fetch;
	await searchOpenCitations({ query: "10.1000/foo?x=1" });
	assert.equal(new URL(seenUrls[0]!).search, "");
	assert.ok(seenUrls[0]!.endsWith("/doi:10.1000/foo%3Fx%3D1"));

	seenUrls.length = 0;
	await searchOpenCitations({ query: "metadata:10.5281/zenodo__123__doi:10.1000/b" });
	assert.equal(seenUrls[0], "https://api.opencitations.net/meta/v1/metadata/doi:10.5281/zenodo__123__doi:10.1000/b");
});

test("GB-10 & GB-11: Hugging Face rejects null datasetInfo, enforces timeout during body read, and bounds readRepoFile stream", { timeout: 2_500 }, async () => {
	const tools = new Map<string, { execute: (id: string, p: Record<string, unknown>, s?: AbortSignal) => Promise<{ details: Record<string, unknown> }> }>();
	registerHuggingFaceTools({ registerTool: (t: never) => tools.set((t as { name: string }).name, t as never) } as never);

	globalThis.fetch = (async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
	await assert.rejects(
		() => tools.get("hf_dataset_info")!.execute("1", { dataset: "org/ds" }),
		(err: unknown) => err instanceof Error && !(err instanceof TypeError),
	);

	// GB-11 checks run after GB-10; also add unref safety timer so RED does not hang Node exit
	setHfRequestTimeoutForTests(40);
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"id":'));
				init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
				const safety = setTimeout(() => { try { controller.close(); } catch {} }, 1_000);
				(safety as { unref?: () => void }).unref?.();
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	await assert.rejects(
		() => tools.get("hf_dataset_info")!.execute("2", { dataset: "org/slow" }),
		/zaman aşımı/i,
	);

	// Huge text stream is canceled early once readRepoFile's byte cap is exceeded
	setHfRequestTimeoutForTests(5_000);
	let chunksProduced = 0;
	let canceled = false;
	globalThis.fetch = (async () => {
		const chunk = new TextEncoder().encode("x".repeat(4_096));
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksProduced += 1;
				if (chunksProduced > 1_000) { controller.close(); return; }
				controller.enqueue(chunk);
			},
			cancel() { canceled = true; },
		});
		return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
	}) as typeof fetch;
	const read = await tools.get("hf_repo_read_file")!.execute("3", { repo: "org/big", path: "train.jsonl", maxChars: 100 });
	assert.equal(canceled, true);
	assert.ok(chunksProduced < 50, `expected early stream cancel, produced ${chunksProduced} chunks`);
	assert.equal(read.details.truncated, true);
	assert.ok(String(read.details.content).startsWith("x".repeat(100)));
});

test("GB-12: alpha-sections preserves wrapped body prose and child ### subsections", () => {
	const wrapped = extractPaperSections(
		"Abstract\nWe present a new method for neural machine translation\nthat achieves high accuracy on benchmarks.\n\nIntroduction\nBackground prose.",
		"abstract",
	);
	assert.deepEqual(wrapped.missing, []);
	assert.match(String(wrapped.selected.abstract), /We present a new method/);
	assert.match(String(wrapped.selected.abstract), /high accuracy on benchmarks\./);

	const nested = extractPaperSections(
		"## Methodology\nFirst sentence.\n### 3.1 Dataset\nWe collected 1000 samples.\n## Results\nFinal accuracy.",
		"methodology",
	);
	assert.match(String(nested.selected.methodology), /### 3\.1 Dataset/);
	assert.match(String(nested.selected.methodology), /We collected 1000 samples\./);
	assert.doesNotMatch(String(nested.selected.methodology), /Final accuracy/);
});

test("GB-13: batch-discovery-relax keeps uppercase Boolean guard but relaxes lowercase and/or/not", () => {
	assert.equal(relaxLongQuery("sleep deprivation and memory consolidation adolescents"), "sleep deprivation memory");
	assert.equal(relaxLongQuery("gut microbiome or probiotics depression recovery"), "gut microbiome probiotics");
	assert.equal(relaxLongQuery("öğrenci not ortalaması akademik başarı ilişkisi"), "öğrenci not ortalaması");
	assert.equal(relaxLongQuery("sleep AND memory consolidation adolescents"), null);
	assert.equal(relaxLongQuery("sleep OR memory consolidation adolescents"), null);
	assert.equal(relaxLongQuery("sleep NOT memory consolidation adolescents"), null);
	assert.equal(relaxLongQuery("sparql: graph neural network learning"), null);
	// GB-39: bare punctuation tokens dropped
	assert.equal(relaxLongQuery("machine learning - neural network"), "machine learning neural");
});

test("GB-14: batch-discovery-routing does not misclassify ASIC, Asian, or agriculture as clinical", () => {
	const asic = resolveDiscoveryChannelPlan({
		requestedChannels: ["semanticscholar", "pubmed", "europepmc", "biorxiv", "medrxiv", "clinicaltrials", "dblp"],
		explicitChannels: false,
		domainHint: "cs",
		englishQuery: "ASIC design for low-power edge inference",
		turkishDirect: "düşük güç uç çıkarım için ASIC tasarımı",
	});
	assert.deepEqual(asic.activeChannels, ["semanticscholar", "dblp"]);

	const agri = resolveDiscoveryChannelPlan({
		requestedChannels: ["semanticscholar", "pubmed", "clinicaltrials", "dblp"],
		explicitChannels: false,
		domainHint: "engineering",
		englishQuery: "agricultural drone irrigation optimization",
		turkishDirect: "tarımsal İHA sulama optimizasyonu",
	});
	assert.deepEqual(agri.activeChannels, ["semanticscholar"]);

	const asianEcon = resolveDiscoveryChannelPlan({
		requestedChannels: ["semanticscholar", "clinicaltrials"],
		explicitChannels: false,
		englishQuery: "Asian stock market inflation economics",
		turkishDirect: "Asya borsa enflasyon ekonomisi",
	});
	assert.deepEqual(asianEcon.activeChannels, ["semanticscholar"]);

	// Real Turkish vaccine/pain terms must still route clinically
	const trClinic = resolveDiscoveryChannelPlan({
		requestedChannels: ["semanticscholar", "pubmed", "clinicaltrials"],
		explicitChannels: false,
		englishQuery: "immunization schedule adherence",
		turkishDirect: "çocukluk çağı aşı takvimi ve baş ağrısı",
	});
	assert.deepEqual(trClinic.activeChannels, ["semanticscholar", "pubmed", "clinicaltrials"]);
});

test("GB-15: ranker does not stem English ctx.topic tokens as Turkish (taxi vs tax, car vs care)", () => {
	const taxiScore = scoreRecordRelevance(
		{ recordId: "R1", title: "Income tax policy reform in Europe", sources: ["openalex"] },
		{ topic: "autonomous taxi fleet", englishQuery: "autonomous taxi fleet" },
	);
	assert.ok(taxiScore < 0, `expected negative score for tax vs taxi, got ${taxiScore}`);

	const carScore = scoreRecordRelevance(
		{ recordId: "R1", title: "Patient care quality in hospitals", sources: ["openalex"] },
		{ topic: "electric car battery", englishQuery: "electric car battery" },
	);
	assert.ok(carScore < 0, `expected negative score for care vs car, got ${carScore}`);

	// GB-40: Turkish Unicode acronyms recognized & YÖK not dropped as stopword "yok"
	const ituTr = scoreRecordRelevance({ title: "İTÜ raporu", sources: ["openalex"] }, { turkishDirect: "İTÜ raporu" });
	const ituAscii = scoreRecordRelevance({ title: "ITU raporu", sources: ["openalex"] }, { turkishDirect: "ITU raporu" });
	assert.equal(ituTr, ituAscii);
	const yokHit = scoreRecordRelevance({ title: "YÖK tez yönergesi", sources: ["openalex"] }, { turkishDirect: "YÖK" });
	assert.ok(yokHit > 10, `expected strong score for YÖK acronym, got ${yokHit}`);
});

test("GB-16: DOAJ, OSF, Unpaywall, and Zenodo reject javascript:/data: URLs and encode fallback IDs", async () => {
	globalThis.fetch = (async () =>
		jsonResponse({
			total: 1,
			results: [{ id: "id/with?x", bibjson: { title: "D", link: [{ type: "fulltext", url: "javascript:alert(1)" }, { type: "pdf", url: "data:text/html,x" }] } }],
		})) as typeof fetch;
	const doaj = await searchDoaj({ query: "test" });
	const doajRow = (doaj.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(doajRow.url, "https://doaj.org/article/id%2Fwith%3Fx");
	assert.equal(doajRow.pdfUrl, undefined);

	globalThis.fetch = (async () =>
		jsonResponse({ data: [{ id: "ab/cd", attributes: { title: "O" }, links: { html: "javascript:alert(1)" } }] })) as typeof fetch;
	const osf = await searchOsf({ query: "test" });
	assert.equal((osf.results as Array<Record<string, unknown>>)[0]!.url, "https://osf.io/ab%2Fcd/");

	process.env.UNPAYWALL_EMAIL = "u@example.org";
	globalThis.fetch = (async () =>
		jsonResponse({ doi: "10.1000/x", is_oa: true, best_oa_location: { url_for_pdf: "javascript:alert(1)", url_for_landing_page: "data:text/html,hi" } })) as typeof fetch;
	const up = await searchUnpaywall({ query: "10.1000/x" });
	const upRow = (up.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(upRow.pdfUrl, undefined);
	assert.equal(upRow.url, "https://doi.org/10.1000/x");

	globalThis.fetch = (async () =>
		jsonResponse({ hits: { total: 1, hits: [{ id: "1/2", metadata: { title: "Z" }, links: { self_html: "javascript:alert(1)" } }] } })) as typeof fetch;
	const zen = await searchZenodo({ query: "test" });
	assert.equal((zen.results as Array<Record<string, unknown>>)[0]!.url, "https://zenodo.org/records/1%2F2");
});

// ---------- MEDIUM bugs (GB-17 .. GB-35) + selected LOW ----------

test("GB-17 & GB-18: OpenAIRE does not retry on AbortError; direct params.signal propagates in ERIC/OpenAIRE/OpenCitations/Zenodo; IA Scholar honors abort", { timeout: 2_500 }, async () => {
	const ac = new AbortController();
	ac.abort(new DOMException("cancelled", "AbortError"));

	let oaAbortCalls = 0;
	globalThis.fetch = (async () => {
		oaAbortCalls += 1;
		throw new DOMException("The operation was aborted", "AbortError");
	}) as typeof fetch;
	await assert.rejects(() => scienceDatabaseSearch({ source: "openaire", query: "climate", signal: ac.signal }));
	assert.ok(oaAbortCalls <= 1, `expected <=1 fetch on aborted OpenAIRE, got ${oaAbortCalls}`);

	const abortedFlags: boolean[] = [];
	globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
		abortedFlags.push(Boolean(init?.signal?.aborted));
		throw new DOMException("aborted", "AbortError");
	}) as typeof fetch;
	await assert.rejects(() => searchEric({ query: "math", signal: ac.signal }));
	await assert.rejects(() => searchOpenAire({ query: "math", signal: ac.signal }));
	await assert.rejects(() => searchOpenCitations({ query: "10.1000/a", signal: ac.signal }));
	await assert.rejects(() => searchZenodo({ query: "math", signal: ac.signal }));
	assert.ok(abortedFlags.every((flag) => flag === true), `expected all signals aborted: ${JSON.stringify(abortedFlags)}`);

	// Abortable DataCite retry sleep returns promptly instead of sleeping 10s
	const retryAc = new AbortController();
	globalThis.fetch = (async () => {
		setTimeout(() => retryAc.abort(new DOMException("stop", "AbortError")), 20);
		return new Response("slow", { status: 429, headers: { "retry-after": "9" } });
	}) as typeof fetch;
	const t0 = Date.now();
	await assert.rejects(() => searchDataCite({ query: "climate", signal: retryAc.signal }));
	assert.ok(Date.now() - t0 < 1_500, "DataCite retry sleep did not abort");

	// GB-42: pre-aborted fetchDataCiteBatch preserves AbortError name
	await assert.rejects(
		() => fetchDataCiteBatch(["10.5281/zenodo.1"], { signal: ac.signal }),
		(err: unknown) => err instanceof Error && err.name === "AbortError",
	);

	// IA Scholar does not swallow AbortError on parallel secondary fetches
	const iaAc = new AbortController();
	let iaCalls = 0;
	globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
		iaCalls += 1;
		if (iaCalls === 1) {
			iaAc.abort(new DOMException("cancelled", "AbortError"));
			return jsonResponse({ id: "r1", container_id: "c1", title: "T", extids: [] });
		}
		throw init?.signal?.reason ?? new DOMException("cancelled", "AbortError");
	}) as typeof fetch;
	await assert.rejects(() => searchIaScholar({ query: "10.1000/x", signal: iaAc.signal }));
});

test("GB-19: CORE and IA Scholar fail fast on Retry-After > 10s and throw ScienceDatabaseRequestError with status + retryAfterMs", { timeout: 2_500 }, async () => {
	let coreCalls = 0;
	globalThis.fetch = (async () => {
		coreCalls += 1;
		return new Response("rate limit", { status: 429, headers: { "retry-after": "30" } });
	}) as typeof fetch;
	const t0 = Date.now();
	await assert.rejects(
		() => searchCore({ query: "foo" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 30_000,
	);
	assert.equal(coreCalls, 1);
	assert.ok(Date.now() - t0 < 1_000);

	let iaCalls = 0;
	globalThis.fetch = (async () => {
		iaCalls += 1;
		return new Response("rate limit", { status: 429, headers: { "retry-after": "45" } });
	}) as typeof fetch;
	await assert.rejects(
		() => searchIaScholar({ query: "10.1000/x" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 45_000,
	);
	assert.equal(iaCalls, 1);
});

test("GB-20, GB-21 & GB-22: OR/AND precedence, escaped DOI quotes, and DOAJ dot-segment path guard", async () => {
	const coreQs: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		coreQs.push(new URL(String(input)).searchParams.get("q") ?? "");
		return jsonResponse({ totalHits: 10, results: [{ id: 1, title: "Other", doi: "10.1000/other" }] });
	}) as typeof fetch;
	await searchCore({ query: "(foo) OR (bar) year_from=2020" });
	const coreMiss = await searchCore({ query: '10.1000/a"OR"b' });
	assert.equal(coreQs[0], "((foo) OR (bar)) AND yearPublished>=2020");
	assert.equal(coreQs[1], 'doi:"10.1000/a\\"or\\"b"');
	assert.equal(coreMiss.totalCount, 0); // GB-37

	let dcQ = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		dcQ = new URL(String(input)).searchParams.get("query") ?? "";
		return jsonResponse({ data: [], meta: { total: 0 } });
	}) as typeof fetch;
	await searchDataCite({ query: "climate OR weather year_from=2020" });
	assert.equal(dcQ, "(climate OR weather) AND publicationYear:[2020 TO *]");

	let ericQ = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		ericQ = new URL(String(input)).searchParams.get("search") ?? "";
		return jsonResponse({ response: { numFound: 0, docs: [] } });
	}) as typeof fetch;
	await searchEric({ query: "math OR science peer_reviewed=true" });
	assert.equal(ericQ, "(math OR science) AND peerreviewed:T");

	let doajPath = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		doajPath = decodeURIComponent(new URL(String(input)).pathname);
		return jsonResponse({ total: 5, results: [{ id: "1", bibjson: { title: "X", identifier: [{ type: "doi", id: "10.1000/other" }] } }] });
	}) as typeof fetch;
	const doajMiss = await searchDoaj({ query: '10.1000/a"OR"b' });
	assert.equal(doajPath, '/api/search/articles/doi:"10.1000/a\\"or\\"b"');
	assert.equal(doajMiss.totalCount, 0); // GB-37
	await assert.rejects(() => searchDoaj({ query: ".." }));
	await assert.rejects(() => searchDoaj({ query: "." }));

	let zenQ = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		zenQ = new URL(String(input)).searchParams.get("q") ?? "";
		return jsonResponse({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;
	await searchZenodo({ query: '10.1000/a"OR"b' });
	assert.equal(zenQ, 'doi:"10.1000/a\\"or\\"b"');
});

test("GB-23, GB-24 & GB-25: ORCID Solr escaping, DBLP hasMore & empty quotes, Lens closed OA flag", async () => {
	let orcidQ = "";
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		orcidQ = new URL(String(input)).searchParams.get("q") ?? "";
		return jsonResponse({ "num-found": 0, "expanded-result": [] });
	}) as typeof fetch;
	await searchOrcid({ query: 'affiliation:MIT(CSAIL) keyword:a:b family:""' });
	assert.equal(orcidQ, 'affiliation-org-name:"MIT(CSAIL)" AND keyword:"a:b"');

	globalThis.fetch = (async () => jsonResponse({
		result: { hits: { "@total": "2", hit: [{ "@id": "1", info: { title: "Old", year: "2010" } }, { "@id": "2", info: { title: "New", year: "2024" } }] } },
	})) as typeof fetch;
	const rest = await searchDblpRest({ query: "graph year_from=2020", limit: 10, offset: 0 });
	assert.equal(rest.hasMore, false);

	globalThis.fetch = (async () =>
		jsonResponse({
			results: {
				bindings: [
					{ publ: { value: "https://dblp.org/rec/conf/icml/P1" }, title: { value: "P1" }, type: { value: "https://dblp.org/rdf/schema#Inproceedings" } },
					{ publ: { value: "https://dblp.org/rec/conf/icml/P1" }, title: { value: "P1" }, type: { value: "https://dblp.org/rdf/schema#Article" } },
				],
			},
		})) as typeof fetch;
	const sparql = await searchDblp({ query: "sparql: P1", limit: 2 });
	assert.equal(sparql.returned, 1);
	assert.equal(sparql.hasMore, true);
	await assert.rejects(() => searchDblp({ query: 'sparql: ""' })); // GB-41

	process.env.LENS_API_KEY = "k";
	globalThis.fetch = (async () =>
		jsonResponse({ total: 1, data: [{ lens_id: "L1", title: "Closed", open_access: { colour: "closed" } }] })) as typeof fetch;
	const lens = await searchLens({ query: "closed study" });
	const row = (lens.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.isOpenAccess, false);
	assert.equal(row.oaStatus, "closed");
});

test("GB-26, GB-27 & GB-28: reject non-object JSON roots, abstractChars=0, JATS spacing & single-pass entity decode", async () => {
	globalThis.fetch = (async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
	await assert.rejects(() => searchDimensions({ query: "10.1038/nature12373" }), ScienceDatabaseRequestError);
	await assert.rejects(() => searchIaScholar({ query: "10.1000/x" }), ScienceDatabaseRequestError);
	await assert.rejects(() => searchOrcid({ query: "0000-0002-1825-0097" }), ScienceDatabaseRequestError);

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (new URL(String(input)).hostname === "api.datacite.org") {
			return jsonResponse({ data: [{ id: "10.5281/z.1", attributes: { doi: "10.5281/z.1", titles: [{ title: "T" }], descriptions: [{ descriptionType: "Abstract", description: "Hello world" }] } }], meta: { total: 1 } });
		}
		return jsonResponse({ header: { numFound: 1 }, results: [{ id: "oa-1", mainTitle: "T", descriptions: ["Hello world"] }] });
	}) as typeof fetch;
	const dc0 = await searchDataCite({ query: "climate", abstractChars: 0 });
	assert.equal((dc0.results as Array<Record<string, unknown>>)[0]!.abstract, undefined);
	const oa0 = await searchOpenAire({ query: "climate", abstractChars: 0 });
	assert.equal((oa0.results as Array<Record<string, unknown>>)[0]!.abstract, undefined);

	globalThis.fetch = (async () =>
		jsonResponse({ message: { "total-results": 1, items: [{ DOI: "10.31223/x5a", title: ["A &amp;lt; B"], abstract: "<jats:title>Abstract</jats:title><jats:p>First.</jats:p><jats:p>Second.</jats:p>" }] } })) as typeof fetch;
	const ea = await searchEarthArxiv({ query: "fault" });
	const eaRow = (ea.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(eaRow.title, "A &lt; B");
	assert.equal(eaRow.abstract, "Abstract First. Second.");

	globalThis.fetch = (async () =>
		jsonResponse({ totalCount: 1, itemHits: [{ item: { id: "1", title: "A &amp;lt; B &amp;amp; C", abstract: "literal &amp;#65;" } }] })) as typeof fetch;
	const cr = await searchChemRxiv({ query: "catalyst" });
	const crRow = (cr.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(crRow.title, "A &lt; B &amp; C");
	assert.equal(crRow.abstract, "literal &#65;");
});

test("GB-29: IA Scholar file PDF detection, >6 files scan, invalid doi: rejection, and www.orcid.org", async () => {
	assert.throws(() => parseIaScholarQuery("doi:not-a-doi"));
	assert.throws(() => parseIaScholarQuery("isbn:not-an-isbn"));
	assert.deepEqual(parseIaScholarQuery("https://www.orcid.org/0000-0002-1825-0097"), {
		mode: "creator",
		orcid: "0000-0002-1825-0097",
	});

	globalThis.fetch = (async (input: RequestInfo | URL) => {
		if (String(input).includes("/files")) {
			return jsonResponse({
				items: [
					{ urls: [{ rel: "web", url: "https://example.org/archive.zip" }] },
					...Array.from({ length: 5 }, (_, i) => ({ mimetype: "application/xml", urls: [{ rel: "web", url: `https://example.org/${i}.xml` }] })),
					{ mimetype: "application/pdf", urls: [{ rel: "webarchive", url: "https://web.archive.org/web/2020/https://example.org/p.pdf" }] },
				],
			});
		}
		return jsonResponse({ id: "r1", title: "T", extids: [] });
	}) as typeof fetch;
	const res = await searchIaScholar({ query: "10.1000/x" });
	const row = (res.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.pdfUrl, "https://web.archive.org/web/2020/https://example.org/p.pdf");
	assert.equal((row.files as unknown[]).length, 6);
});

test("GB-30 & GB-31: batch-discovery date bounds, yearFrom validation, and NaN guards", async () => {
	const rankNan = rankDiscoveryRecords(
		[{ recordId: "R1", title: "Migraine study", citationCount: Number.NaN, sources: ["openalex"] }],
		{ englishQuery: "migraine" },
		{ maxTopCandidates: Number.NaN },
	);
	assert.equal(Number.isFinite(rankNan.scoresById.R1), true);
	assert.equal(rankNan.topCandidateCount, 1);

	const ws = mkdtempSync(join(tmpdir(), "katip-gb-bd-"));
	try {
		const seen: Array<{ source: string; query: string }> = [];
		await runBatchDiscovery(
			{ workspace: ws, slug: "yr-test", englishQuery: "neural network", turkishDirect: "sinir ağı", channels: ["biorxiv", "pubmed"], yearTo: 1995 },
			{
				searchFn: async (p) => {
					seen.push({ source: p.source, query: p.query });
					return { source: p.source, returned: 0, results: [] };
				},
			},
		);
		assert.equal(seen.find((s) => s.source === "biorxiv")?.query, "neural network date_from=1995-01-01 date_to=1995-12-31");
		await assert.rejects(() =>
			runBatchDiscovery(
				{ workspace: ws, slug: "yr-zero", englishQuery: "graph", turkishDirect: "graf", channels: ["dblp"], yearFrom: 0, yearTo: 2024 },
				{ searchFn: async () => ({ results: [] }) },
			),
		);
		const nanRes = await runBatchDiscovery(
			{ workspace: ws, slug: "nan-test", englishQuery: "graph", turkishDirect: "graf", channels: ["openalex"] },
			{ searchFn: async () => ({ source: "openalex", returned: Number.NaN, totalCount: Number.NaN, results: [] }) },
		);
		assert.equal(nanRes.inventory.channelStats[0]?.returned, 0);
	} finally {
		rmSync(ws, { recursive: true, force: true });
	}
});

test("GB-32, GB-33, GB-34, GB-35 & GB-38: HF token/path guards, DOAJ/Unpaywall HTML error, yearFrom>yearTo, alpha arXiv:/signal, /araclar SCIENCE", async () => {
	const hfTools = new Map<string, { execute: (id: string, p: Record<string, unknown>) => Promise<unknown> }>();
	registerHuggingFaceTools({ registerTool: (t: never) => hfTools.set((t as { name: string }).name, t as never) } as never);
	process.env.HF_TOKEN = "   ";
	process.env.HUGGINGFACE_HUB_TOKEN = "hf_fallback";
	let seenAuth: string | undefined;
	globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
		seenAuth = (init?.headers as Record<string, string> | undefined)?.Authorization;
		return jsonResponse({ id: "org/ds" });
	}) as typeof fetch;
	await hfTools.get("hf_dataset_info")!.execute("1", { dataset: "org/ds" });
	assert.equal(seenAuth, "Bearer hf_fallback");
	await assert.rejects(() => hfTools.get("hf_dataset_info")!.execute("2", { dataset: "   " }));
	await assert.rejects(() => hfTools.get("hf_dataset_info")!.execute("3", { dataset: "../models/gpt2" }));
	await assert.rejects(() => hfTools.get("hf_repo_read_file")!.execute("4", { repo: "org/m", path: "model.bin/" }));
	await assert.rejects(() => hfTools.get("hf_repo_files")!.execute("5", { repo: "org/ds", revision: ".." }));
	await assert.rejects(() => hfTools.get("hf_repo_read_file")!.execute("6", { repo: "org/ds", path: "README.md", revision: "." }));

	// GB-33: HTML 200 throws typed error instead of raw SyntaxError
	process.env.UNPAYWALL_EMAIL = "a@b.org";
	globalThis.fetch = (async () => new Response("<html>502</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
	await assert.rejects(() => searchDoaj({ query: "test" }), DoajRequestError);
	await assert.rejects(() => searchUnpaywall({ query: "10.1000/x" }), UnpaywallRequestError);

	// GB-34: yearFrom > yearTo rejected across adapters + DOAJ flag-only abstracts=false rejected
	process.env.LENS_API_KEY = "k";
	process.env.DIMENSIONS_API_KEY = "k";
	const inv = "climate year_from=2025 year_to=2020";
	for (const fn of [
		() => searchCore({ query: inv }),
		() => searchDataCite({ query: inv }),
		() => searchDblp({ query: inv }),
		() => searchDimensions({ query: inv }),
		() => searchDoaj({ query: inv }),
		() => searchDoaj({ query: "abstracts=false" }),
		() => searchEric({ query: inv }),
		() => searchLens({ query: inv }),
		() => searchOpenAire({ query: inv }),
		() => searchOsf({ query: inv }),
		() => searchZenodo({ query: inv }),
	]) {
		await assert.rejects(fn);
	}

	// GB-35: alpha_get_paper falls back on arXiv:<id> and respects aborted signal
	const alphaTools = new Map<string, { execute: (id: string, p: Record<string, unknown>, s?: AbortSignal) => Promise<{ details: Record<string, unknown> }> }>();
	registerAlphaTools({ registerTool: (t: never) => alphaTools.set((t as { name: string }).name, t as never), on: () => {} } as never, true);
	let arxivCalled = 0;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === "export.arxiv.org") {
			arxivCalled += 1;
			return new Response(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2309.08600v1</id><title>Test Paper</title><summary>Sum.</summary><published>2023-09-15T00:00:00Z</published><author><name>A</name></author></entry></feed>`);
		}
		throw new Error(`unexpected ${url}`);
	}) as typeof fetch;
	const alphaRes = await alphaTools.get("alpha_get_paper")!.execute("a1", { paper: "arXiv:2309.08600" });
	assert.equal(alphaRes.details.isFallback, true);
	assert.equal(arxivCalled, 1);

	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(() => alphaTools.get("alpha_get_paper")!.execute("a2", { paper: "arXiv:2309.08600" }, aborted.signal));
	assert.equal(arxivCalled, 1);

	// GB-38: /araclar SCIENCE matches katip_science_database_search
	const cmds = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sent: string[] = [];
	registerDiscoveryCommands({
		getAllTools: () => [{ name: "katip_science_database_search", description: "Arama", parameters: {}, sourceInfo: { source: "local", path: "/x/extensions/research-tools.ts" } }],
		registerCommand: (n: string, s: never) => cmds.set(n, s),
		sendMessage: (m: { content?: string }) => sent.push(String(m?.content ?? "")),
	} as never);
	let notified = "";
	await cmds.get("araclar")!.handler("SCIENCE", { hasUI: false, ui: { notify: (m: string) => { notified = m; } } });
	assert.doesNotMatch(notified, /bulunamadı/i);
	assert.ok(notified.includes("katip_science_database_search") || sent.some((s) => s.includes("katip_science_database_search")));
});
