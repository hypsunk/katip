import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
	registerWebFetchFallback,
	type DnsLookupFn,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import {
	deriveAcademicHtmlFallbackUrl,
	isBoilerplateShell,
	stripPiWebFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-helpers.js";
import { pmcIdFromUrl, registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import {
	EUROPE_PMC_REST_BASE,
	fetchEuropePmcJson,
	setEuropePmcTransportForTests,
} from "../extensions/research-tools/databases/science-database-europepmc-http.js";

type ContentPart = { type: "text"; text: string };
interface FetchEntry {
	url: string;
	title: string;
	content: string;
	error: string | null;
	status?: number;
	contentScope?: string;
	provenance?: { endpoints: string[]; note: string };
}
interface ToolResultEvent {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: ContentPart[];
	structuredContent?: { responseId: string | null; urls: FetchEntry[] };
	details?: Record<string, unknown>;
	isError?: boolean;
}

const PUBLIC_LOOKUP: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalNcbiGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

beforeEach(() => {
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalNcbiGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalNcbiGap;
});

function createCombinedChain(options: WebFetchFallbackOptions = {}): (event: ToolResultEvent) => Promise<ToolResultEvent> {
	const handlers: Array<(event: ToolResultEvent, ctx?: unknown) => Promise<unknown>> = [];
	const pi = {
		on(name: string, fn: (event: ToolResultEvent, ctx?: unknown) => Promise<unknown>) {
			if (name === "tool_result") handlers.push(fn);
			return () => {};
		},
	} as never;
	registerPubMedFetchFallback(pi);
	registerWebFetchFallback(pi, {
		lookup: PUBLIC_LOOKUP,
		probeScrapling: () => ({ available: false, pythonCommand: null }),
		readEnv: () => undefined,
		...options,
	});
	return async (event) => {
		let current = { ...event };
		for (const handler of handlers) {
			const res = (await handler(current, {})) as Partial<ToolResultEvent> | undefined;
			if (!res) continue;
			current = {
				...current,
				...(res.content !== undefined ? { content: res.content } : {}),
				...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
				...(res.details !== undefined ? { details: res.details } : {}),
				...(res.isError !== undefined ? { isError: res.isError } : {}),
			};
		}
		return current;
	};
}

test("Europe PMC transport runs up to 3 concurrent requests without head-of-line starvation and aborts cleanly", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	setEuropePmcTransportForTests({ minGapMs: 5, maxConcurrent: 3, retryDelayMs: 120, timeoutMs: 5_000 });
	let active = 0;
	let peakActive = 0;
	let retryUrlHits = 0;

	globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		active += 1;
		peakActive = Math.max(peakActive, active);
		try {
			if (url.includes("retry-slow")) {
				retryUrlHits += 1;
				if (retryUrlHits === 1) return new Response("busy", { status: 503 });
			}
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(resolve, 60);
				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
				}, { once: true });
			});
			return new Response(JSON.stringify({ hitCount: 1, resultList: { result: [] } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		} finally {
			active -= 1;
		}
	}) as typeof fetch;

	const start = Date.now();
	await Promise.all([
		fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=europepmc`)),
		fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=biorxiv`)),
		fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=medrxiv`)),
	]);
	const elapsed = Date.now() - start;
	assert.equal(peakActive, 3, "europepmc/biorxiv/medrxiv must overlap across 3 concurrent slots");
	assert.ok(elapsed < 170, `expected concurrent completion (<170ms), got ${elapsed}ms`);

	// Retry sleep must abort immediately when caller cancels.
	const ac = new AbortController();
	const retryPromise = fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=retry-slow`), ac.signal);
	setTimeout(() => ac.abort(new Error("caller-cancelled")), 25);
	await assert.rejects(retryPromise, /caller-cancelled|aborted/i);
});

test("session 01a237ce #23/#25/#39: Springer Invalid PDF structure & MDPI octet-stream PDF auto-normalize to HTML full text", async () => {
	assert.equal(
		deriveAcademicHtmlFallbackUrl("https://link.springer.com/content/pdf/10.1007/s10194-009-0140-4.pdf"),
		"https://link.springer.com/article/10.1007/s10194-009-0140-4",
	);
	assert.equal(
		deriveAcademicHtmlFallbackUrl("https://www.mdpi.com/1422-0067/26/18/9225/pdf?version=1758272277"),
		"https://www.mdpi.com/1422-0067/26/18/9225",
	);

	const longArticleBody = "<article><h1>Ginkgo biloba in Migraine</h1><p>" +
		"Clinical cohort evaluation of ginkgolide B in migraine prophylaxis showed a significant reduction in monthly attack frequency and duration across pediatric and adult subgroups. ".repeat(4) +
		"</p></article>";

	const requested: string[] = [];
	const run = createCombinedChain({
		fetchApi: (async (input: string | URL) => {
			const url = String(input);
			requested.push(url);
			const resp = new Response(`<html><head><title>Full Article</title></head><body>${longArticleBody}</body></html>`, {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
			Object.defineProperty(resp, "url", { value: url });
			return resp;
		}) as typeof fetch,
	});

	const res = await run({
		type: "tool_result",
		toolCallId: "call-pdf-html",
		toolName: "fetch_content",
		input: {
			urls: [
				"https://link.springer.com/content/pdf/10.1007/s10194-009-0140-4.pdf",
				"https://www.mdpi.com/1422-0067/26/18/9225/pdf?version=1758272277",
			],
		},
		content: [{ type: "text", text: "raw" }],
		structuredContent: {
			responseId: "r1",
			urls: [
				{
					url: "https://link.springer.com/content/pdf/10.1007/s10194-009-0140-4.pdf",
					title: "",
					content: "",
					error: "PDF extraction failed: Invalid PDF structure.",
				},
				{
					url: "https://www.mdpi.com/1422-0067/26/18/9225/pdf?version=1758272277",
					title: "",
					content: "",
					error: "Unsupported content type: application/octet-stream",
				},
			],
		},
		isError: true,
	});

	assert.equal(res.isError, false);
	assert.equal(res.details?.successful, 2);
	assert.deepEqual(requested, [
		"https://link.springer.com/article/10.1007/s10194-009-0140-4",
		"https://www.mdpi.com/1422-0067/26/18/9225",
	]);
	for (const entry of res.structuredContent!.urls) {
		assert.equal(entry.error, null);
		assert.equal(entry.contentScope, "fulltext");
		assert.match(entry.content, /ginkgolide B in migraine prophylaxis/i);
	}
});

test("session 01a237ce #24: PMC JS-rendered error recovers full text via Europe PMC JATS XML (and BioC fallback)", async () => {
	assert.equal(pmcIdFromUrl("https://pmc.ncbi.nlm.nih.gov/articles/PMC3084934/"), "PMC3084934");
	assert.equal(pmcIdFromUrl("https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3084934/"), "PMC3084934");

	process.env.KATIP_NO_REQUEST_PACING = "1";
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("/europepmc/webservices/rest/search")) {
			return new Response(JSON.stringify({
				resultList: {
					result: [{
						id: "21509519",
						source: "MED",
						pmid: "21509519",
						pmcid: "PMC3084934",
						doi: "10.1007/s10194-011-0318-4",
						title: "Migraine with aura: Ginkgolide B open-label pilot study",
						authorString: "D'Andrea G, Bussone G, Allais G",
						journalTitle: "The Journal of Headache and Pain",
						pubYear: "2011",
						isOpenAccess: "Y",
						inEPMC: "Y",
						inPMC: "Y",
						abstractText: "Open-label study of ginkgolide B in migraine with aura.",
					}],
				},
			}), { status: 200, headers: { "content-type": "application/json" } });
		}
		if (url.includes("/PMC3084934/fullTextXML")) {
			return new Response(
				`<article><front><article-meta><title-group><article-title>Migraine with aura: Ginkgolide B open-label pilot study</article-title></title-group></article-meta></front><body><sec sec-type="results"><title>Results</title><p>Aura frequency decreased from 3.7 to 2.0 episodes per month after treatment (p &lt; 0.01).</p></sec></body></article>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;

	const run = createCombinedChain();
	const res = await run({
		type: "tool_result",
		toolCallId: "call-pmc",
		toolName: "fetch_content",
		input: { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC3084934/" },
		content: [{ type: "text", text: "raw" }],
		structuredContent: {
			responseId: "r-pmc",
			urls: [{
				url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC3084934/",
				title: "",
				content: "",
				error: "Page appears to be JavaScript-rendered (content loads dynamically)\n\nFallback options: Enable Jina Reader",
			}],
		},
		isError: true,
	});

	assert.equal(res.isError, false);
	const entry = res.structuredContent!.urls[0]!;
	assert.equal(entry.error, null);
	assert.equal(entry.contentScope, "fulltext");
	assert.match(entry.content, /Aura frequency decreased from 3\.7 to 2\.0/);
});

test("session 01a237ce #34/#41: empty structuredContent.urls synthesizes from input and strips Jina/Firecrawl Fallback options spam", async () => {
	const spam = "fetch failed\n\nFallback options:\n- Enable the keyless Jina Reader fallback in web-search.json\n- Configure Firecrawl or Crawl4AI";
	const stripped = stripPiWebFallbackOptions(spam);
	assert.equal(stripped.stripped, true);
	assert.doesNotMatch(stripped.cleaned, /Jina|Firecrawl|Crawl4AI|Fallback options/i);

	const run = createCombinedChain({
		fetchApi: (async () => new Response("{}", { status: 404 })) as typeof fetch,
	});
	const url = "http://actanp.hebeinu.edu.cn/EN/10.3969/j.issn.2095-1396.2023.03.008";
	const res = await run({
		type: "tool_result",
		toolCallId: "call-cnki",
		toolName: "fetch_content",
		input: { url },
		content: [{ type: "text", text: `Error: ${spam}` }],
		structuredContent: { responseId: null, urls: [] },
		isError: true,
	});

	assert.equal(res.isError, true);
	const entry = res.structuredContent!.urls[0]!;
	assert.equal(entry.url, url);
	assert.ok(entry.error);
	assert.doesNotMatch(entry.error, /Jina|Firecrawl|Crawl4AI|Fallback options/i);
	assert.match(entry.error, /Sayfa getirilemedi \(fetch failed\)/);
});

test("session 01a237ce #52: Monash Pure cookie/footer boilerplate shell (>300 chars) is detected and repaired via OpenAlex title match", async () => {
	const monashShell = [
		"Skip to main content",
		"Monash University Research Portal — Powered by Pure & Elsevier Fingerprint Engine",
		"Copyright © 2026 Monash University. All rights reserved.",
		"Privacy Statement · Cookie Policy · Cookie Settings · Terms and Conditions · Accessibility",
		"Manage Cookies · Accept All Cookies · Data Protection · Sitemap · Contact Us",
		"We use cookies to improve your browsing experience and analyze site traffic across institutional repositories.",
	].join("\n");
	assert.ok(monashShell.length > 300);
	assert.equal(isBoilerplateShell(monashShell), true);

	const run = createCombinedChain({
		fetchApi: (async (input: string | URL) => {
			const u = String(input);
			if (u.includes("api.openalex.org/works?search=")) {
				return new Response(JSON.stringify({
					results: [{
						display_name: "The efficacy and safety of Ginkgo biloba in migraine: a systematic review",
						publication_year: 2024,
						doi: "https://doi.org/10.1016/j.ctim.2024.103001",
						authorships: [{ author: { display_name: "Monash Author" } }],
						abstract_inverted_index: { Systematic: [0], review: [1], of: [2], Ginkgo: [3], in: [4], "migraine.": [5] },
					}],
				}), { status: 200, headers: { "content-type": "application/json" } });
			}
			return new Response("{}", { status: 404 });
		}) as typeof fetch,
	});

	const url = "https://research.monash.edu/en/publications/the-efficacy-and-safety-of-ginkgo-biloba-in-migraine-a-systematic";
	const res = await run({
		type: "tool_result",
		toolCallId: "call-monash",
		toolName: "fetch_content",
		input: { url },
		content: [{ type: "text", text: monashShell }],
		structuredContent: {
			responseId: "r-monash",
			urls: [{ url, title: "Monash Pure", content: monashShell, error: null }],
		},
		isError: false,
	});

	assert.equal(res.isError, false);
	const entry = res.structuredContent!.urls[0]!;
	assert.equal(entry.contentScope, "abstract");
	assert.match(entry.content, /Systematic review of Ginkgo in migraine\./);
});
