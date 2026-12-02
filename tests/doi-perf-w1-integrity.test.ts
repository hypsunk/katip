import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
	EUROPE_PMC_INTEGRITY_TIMEOUT_MS,
	fetchEuropePmcBatch,
	isNonCrossrefDoiPrefix,
	resolveCrossrefMailto,
	verifyReferencesIntegrity,
} from "../scripts/lib/research/doi-integrity.mjs";

const ENV_KEYS = ["CROSSREF_MAILTO", "NCBI_EMAIL", "UNPAYWALL_EMAIL", "OPENALEX_MAILTO"] as const;
const savedEnv = new Map<string, string | undefined>();
for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);

afterEach(() => {
	for (const key of ENV_KEYS) {
		const original = savedEnv.get(key);
		if (original === undefined) delete process.env[key];
		else process.env[key] = original;
	}
});

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeTempCsv(rows: string[]): { dir: string; cachePath: string } {
	const dir = mkdtempSync(join(tmpdir(), "katip-doi-perf-w1-"));
	const cachePath = join(dir, "retraction-watch.csv");
	const header = "Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes";
	writeFileSync(cachePath, [header, ...rows].join("\n"), "utf8");
	return { dir, cachePath };
}

function extractCrossrefFilterDois(url: URL): string[] {
	return (url.searchParams.get("filter") ?? "")
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.toLowerCase().startsWith("doi:"))
		.map((part) => part.slice(4).toLowerCase());
}

function extractEuropePmcDois(body: string): string[] {
	const query = new URLSearchParams(body).get("query") ?? "";
	const out: string[] = [];
	const re = /DOI:"([^"]+)"/gi;
	let match: RegExpExecArray | null;
	while ((match = re.exec(query)) !== null) out.push(match[1]!.toLowerCase());
	return out;
}

test("verifyReferencesIntegrity batches 50 DOIs into 2 concurrent Crossref batch calls (40 + 10)", async () => {
	const entries = Array.from({ length: 50 }, (_, idx) => ({
		citekey: `paper${idx + 1}`,
		title: `Title for 10.1000/batch.${idx + 1}`,
		doi: `10.1000/batch.${idx + 1}`,
	}));

	const batchSizes: number[] = [];
	let inFlight = 0;
	let maxInFlight = 0;

	const fakeFetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		assert.equal(url.hostname, "api.crossref.org");
		assert.equal(url.pathname, "/works");
		const dois = extractCrossrefFilterDois(url);
		batchSizes.push(dois.length);

		inFlight += 1;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await new Promise((resolve) => setTimeout(resolve, 15));
		inFlight -= 1;

		const items = dois.map((doi) => ({ DOI: doi, title: [`Title for ${doi}`] }));
		return jsonResponse({ status: "ok", message: { items } });
	}) as typeof fetch;

	const missingCache = join(tmpdir(), `katip-no-rw-${Date.now()}.csv`);
	const report = await verifyReferencesIntegrity(entries, {
		fetchFn: fakeFetch,
		cachePath: missingCache,
		mailto: "researcher@example.edu",
	});

	assert.equal(batchSizes.length, 2, "50 DOIs must issue exactly 2 Crossref batch calls");
	assert.deepEqual([...batchSizes].sort((a, b) => b - a), [40, 10]);
	assert.equal(maxInFlight, 2, "chunks >40 DOIs must run with concurrency 2");
	assert.equal(report.summary.total, 50);
	assert.equal(report.summary.verified, 50);
	assert.equal(report.results[0]?.crossrefTitle, "Title for 10.1000/batch.1");
	assert.equal(report.results[49]?.crossrefTitle, "Title for 10.1000/batch.50");
});

test("UNPAYWALL_EMAIL and OPENALEX_MAILTO serve as polite pool Crossref mailto fallbacks", async () => {
	for (const key of ENV_KEYS) delete process.env[key];
	process.env.OPENALEX_MAILTO = "openalex@example.org";
	assert.equal(resolveCrossrefMailto(), "openalex@example.org");

	process.env.UNPAYWALL_EMAIL = "unpaywall@example.org";
	assert.equal(resolveCrossrefMailto(), "unpaywall@example.org");

	const seenUserAgents: string[] = [];
	const seenMailtoParams: (string | null)[] = [];
	const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(init?.headers);
		seenUserAgents.push(headers.get("user-agent") ?? "");
		seenMailtoParams.push(url.searchParams.get("mailto"));
		const dois = extractCrossrefFilterDois(url);
		return jsonResponse({
			status: "ok",
			message: { items: dois.map((doi) => ({ DOI: doi })) },
		});
	}) as typeof fetch;

	const missingCache = join(tmpdir(), `katip-mailto-${Date.now()}.csv`);
	const report = await verifyReferencesIntegrity(
		[
			{ citekey: "a", doi: "10.1000/polite.a" },
			{ citekey: "b", doi: "10.1000/polite.b" },
		],
		{ fetchFn: fakeFetch, cachePath: missingCache },
	);

	assert.equal(report.summary.verified, 2);
	assert.equal(seenUserAgents.length, 1);
	assert.match(seenUserAgents[0]!, /mailto:unpaywall@example\.org/);
	assert.equal(seenMailtoParams[0], "unpaywall@example.org");

	process.env.NCBI_EMAIL = "ncbi@example.org";
	assert.equal(resolveCrossrefMailto(), "ncbi@example.org");
	process.env.CROSSREF_MAILTO = "crossref@example.org";
	assert.equal(resolveCrossrefMailto(), "crossref@example.org");
	assert.equal(resolveCrossrefMailto("explicit@example.org"), "explicit@example.org");
});

test("DataCite/arXiv prefixes skip Crossref HTTP calls while still honoring Retraction Watch and passed retracted metadata", async () => {
	const skippedDois = [
		"10.48550/arXiv.2401.12345",
		"10.5281/zenodo.998877",
		"10.6084/m9.figshare.12345",
		"10.17605/OSF.IO/ABCDE",
		"10.13140/RG.2.2.12345.67890",
	];
	for (const doi of skippedDois) assert.equal(isNonCrossrefDoiPrefix(doi), true);
	assert.equal(isNonCrossrefDoiPrefix("10.1038/nature14539"), false);

	const { dir, cachePath } = makeTempCsv([
		`99,Retracted Zenodo Dataset,CS,Uni X,2024/06/01,Data Fabrication,10.5281/zenodo.notice,10.5281/zenodo.998877,Retraction,No,`,
	]);

	const crossrefQueriedDois: string[] = [];
	const fakeFetch = (async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		assert.equal(url.hostname, "api.crossref.org");
		if (url.pathname === "/works") {
			const dois = extractCrossrefFilterDois(url);
			crossrefQueriedDois.push(...dois);
			return jsonResponse({ status: "ok", message: { items: dois.map((doi) => ({ DOI: doi })) } });
		}
		const doi = decodeURIComponent(url.pathname.replace(/^\/works\//, "")).toLowerCase();
		crossrefQueriedDois.push(doi);
		return jsonResponse({ status: "ok", message: { DOI: doi } });
	}) as typeof fetch;

	try {
		const report = await verifyReferencesIntegrity(
			[
				{ citekey: "arxivMetaRet", doi: "10.48550/arXiv.2401.12345", retracted: true },
				{ citekey: "zenodoRwRet", doi: "10.5281/zenodo.998877" },
				{ citekey: "figshareClean", doi: "10.6084/m9.figshare.12345" },
				{ citekey: "osfClean", doi: "10.17605/OSF.IO/ABCDE" },
				{ citekey: "rgClean", doi: "10.13140/RG.2.2.12345.67890" },
				{ citekey: "realCrossref", doi: "10.1038/nature14539" },
			],
			{ fetchFn: fakeFetch, cachePath, mailto: "test@example.org" },
		);

		assert.deepEqual(crossrefQueriedDois, ["10.1038/nature14539"]);
		assert.equal(report.results[0]?.status, "retracted");
		assert.equal(report.results[0]?.isRetracted, true);
		assert.equal(report.results[0]?.notices[0]?.source, "metadata");

		assert.equal(report.results[1]?.status, "retracted");
		assert.equal(report.results[1]?.isRetracted, true);
		assert.equal(report.results[1]?.retractionWatch?.reason, "Data Fabrication");
		assert.deepEqual(report.results[1]?.sourcesChecked, ["retraction-watch"]);

		assert.equal(report.results[2]?.status, "unverified");
		assert.equal(report.results[3]?.status, "unverified");
		assert.equal(report.results[4]?.status, "unverified");
		assert.equal(report.results[5]?.status, "verified");
		assert.deepEqual(report.summary, {
			total: 6,
			verified: 1,
			retracted: 2,
			concern: 0,
			corrected: 0,
			notFound: 0,
			unverified: 3,
			metadataMismatch: 0,
			journalWarnings: 0,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fetchEuropePmcBatch sends synonym=FALSE and enforces timeoutMs", async () => {
	assert.equal(EUROPE_PMC_INTEGRITY_TIMEOUT_MS, 8_000);

	let capturedForm: URLSearchParams | undefined;
	const okFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		capturedForm = new URLSearchParams(String(init?.body ?? ""));
		return jsonResponse({
			hitCount: 1,
			resultList: { result: [{ doi: "10.1136/bmj.1", pmid: "123456" }] },
		});
	}) as typeof fetch;

	const map = await fetchEuropePmcBatch(["10.1136/bmj.1"], { fetchFn: okFetch });
	assert.equal(capturedForm?.get("synonym"), "FALSE");
	assert.equal(capturedForm?.get("resultType"), "core");
	assert.equal(map.get("10.1136/bmj.1")?.pmid, "123456");

	// Stalled EBI endpoint aborts promptly at timeoutMs
	let aborted = false;
	const stalledFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		return await new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				aborted = true;
				reject(new Error("aborted by timeout"));
			});
		});
	}) as typeof fetch;

	const started = Date.now();
	await assert.rejects(
		() => fetchEuropePmcBatch(["10.1136/bmj.slow"], { fetchFn: stalledFetch, timeoutMs: 40 }),
		/Europe PMC kaydı alınamadı/,
	);
	assert.equal(aborted, true);
	assert.ok(Date.now() - started < 1_000);
});

test("verifyReferencesIntegrity scopes Europe PMC to biomedical DOIs (chunks of 25, synonym=FALSE) and degrades gracefully on EBI timeout", async () => {
	const biomedEntries = Array.from({ length: 30 }, (_, idx) => ({
		citekey: `bio${idx + 1}`,
		doi: `10.1136/bmj.${idx + 1}`,
		pmid: String(30000000 + idx),
	}));
	const csEntries = [
		{ citekey: "ieee1", doi: "10.1109/cvpr.2024.001", source: "ieee" },
		{ citekey: "dblp1", doi: "10.1145/3580305.3599", sources: ["dblp", "openalex"] },
	];

	const epmcBatchSizes: number[] = [];
	const epmcSynonyms: (string | null)[] = [];
	const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.hostname === "api.crossref.org") {
			const dois = extractCrossrefFilterDois(url);
			return jsonResponse({ status: "ok", message: { items: dois.map((doi) => ({ DOI: doi })) } });
		}
		if (url.hostname === "www.ebi.ac.uk") {
			assert.equal(url.pathname.endsWith("/searchPOST"), true);
			const body = String(init?.body ?? "");
			const form = new URLSearchParams(body);
			epmcSynonyms.push(form.get("synonym"));
			const dois = extractEuropePmcDois(body);
			epmcBatchSizes.push(dois.length);
			// Ensure CS DOIs never hit Europe PMC
			assert.equal(dois.includes("10.1109/cvpr.2024.001"), false);
			assert.equal(dois.includes("10.1145/3580305.3599"), false);
			return jsonResponse({
				hitCount: dois.length,
				resultList: { result: dois.map((doi, i) => ({ doi, pmid: String(40000000 + i) })) },
			});
		}
		throw new Error(`Unexpected request: ${url.toString()}`);
	}) as typeof fetch;

	const missingCache = join(tmpdir(), `katip-epmc-scope-${Date.now()}.csv`);
	const report = await verifyReferencesIntegrity([...biomedEntries, ...csEntries], {
		fetchFn: fakeFetch,
		cachePath: missingCache,
		checkEuropePmc: true,
		mailto: "bio@example.org",
	});

	assert.deepEqual(epmcBatchSizes, [25, 5], "30 biomedical DOIs should batch into 25 + 5 Europe PMC calls");
	assert.deepEqual(epmcSynonyms, ["FALSE", "FALSE"]);
	assert.equal(report.summary.verified, 32);
	assert.deepEqual(report.results[0]?.sourcesChecked, ["crossref", "europepmc"]);
	assert.deepEqual(report.results[30]?.sourcesChecked, ["crossref"]);

	// Now test graceful degradation when Europe PMC stalls/times out
	const { dir, cachePath } = makeTempCsv([
		`77,Retracted Bio Study,Medicine,Uni Z,2024/02/10,Image Duplication,10.1136/ret.77,10.1136/bmj.ret,Retraction,No,`,
	]);
	try {
		const stallEpmcFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") {
				const dois = extractCrossrefFilterDois(url);
				return jsonResponse({ status: "ok", message: { items: dois.map((doi) => ({ DOI: doi })) } });
			}
			if (url.hostname === "www.ebi.ac.uk") {
				// Simulate hung EBI server (never resolves until aborted)
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("EBI timed out")));
				});
			}
			throw new Error(`Unexpected request: ${url.toString()}`);
		}) as typeof fetch;

		const degraded = await verifyReferencesIntegrity(
			[
				{ citekey: "bioOk", doi: "10.1136/bmj.ok", source: "pubmed" },
				{ citekey: "bioRet", doi: "10.1136/bmj.ret", source: "pubmed" },
			],
			{
				fetchFn: stallEpmcFetch,
				cachePath,
				checkEuropePmc: true,
				europePmcTimeoutMs: 40,
				mailto: "bio@example.org",
			},
		);

		assert.equal(degraded.results[0]?.status, "verified");
		assert.deepEqual(degraded.results[0]?.sourcesChecked, ["crossref", "retraction-watch"]);
		assert.equal(degraded.results[1]?.status, "retracted");
		assert.equal(degraded.results[1]?.isRetracted, true);
		assert.ok(degraded.notes.some((n) => n.includes("Europe PMC")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
