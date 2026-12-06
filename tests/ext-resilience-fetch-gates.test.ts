import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
	extractAcademicIdentifier as extractFromApiModule,
	fetchAcademicApiMetadata as fetchFromApiModule,
} from "../extensions/research-tools/databases/fetch-content-academic-api.js";
import {
	GATED_ERROR_PATTERN,
	isWafOrAccessGate,
	shouldTryBrowserFallback,
} from "../extensions/research-tools/databases/fetch-content-browser-gate.js";
import {
	extractAcademicIdentifier,
	fetchAcademicApiMetadata,
	registerWebFetchFallback,
	type DnsLookupFn,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import {
	annotateSummaryPdfStubs,
	buildRepairedFetchDetails,
	guardGenericPdfFilename,
	parseExtractedPdfStub,
	rebuildBoundedFetchText,
} from "../extensions/research-tools/databases/fetch-content-format.js";
import {
	pmcIdFromUrl,
	pubmedPmid,
	registerPubMedFetchFallback,
	type PubMedFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { fetchBrowserEnabled, isChallengeHtml } from "../extensions/research-tools/databases/fetch-web-browser.js";

type TextPart = { type: "text"; text: string };
type FetchEntry = {
	url: string;
	title: string;
	content: string;
	error: string | null;
	status?: number;
	contentScope?: string;
	provenance?: { endpoints: string[]; note: string };
};
type ToolCallEvent = { type: "tool_call"; toolCallId: string; toolName: string; input: Record<string, unknown> };
type ToolResultEvent = {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: TextPart[];
	structuredContent?: { responseId: string | null; urls: FetchEntry[] };
	details?: Record<string, unknown>;
	isError?: boolean;
};

const PUBLIC_LOOKUP: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalNcbiGap = process.env.NCBI_MIN_REQUEST_GAP_MS;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalNcbiGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalNcbiGap;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createLifecycleHarness(
	pubmedOptions: PubMedFetchFallbackOptions = {},
	webOptions: WebFetchFallbackOptions = {},
) {
	const toolCallHandlers: Array<(event: ToolCallEvent) => unknown> = [];
	const toolResultHandlers: Array<(event: ToolResultEvent, ctx?: unknown) => Promise<unknown>> = [];
	const execEndHandlers: Array<(event: { toolCallId: string; toolName: string }) => unknown> = [];
	const shutdownHandlers: Array<() => unknown> = [];
	const pi = {
		on(name: string, fn: (...args: never[]) => unknown) {
			if (name === "tool_call") toolCallHandlers.push(fn as unknown as (event: ToolCallEvent) => unknown);
			else if (name === "tool_result") toolResultHandlers.push(fn as unknown as (event: ToolResultEvent, ctx?: unknown) => Promise<unknown>);
			else if (name === "tool_execution_end") execEndHandlers.push(fn as unknown as (event: { toolCallId: string; toolName: string }) => unknown);
			else if (name === "session_shutdown") shutdownHandlers.push(fn as unknown as () => unknown);
			return () => {};
		},
	} as never;
	registerPubMedFetchFallback(pi, pubmedOptions);
	registerWebFetchFallback(pi, {
		lookup: PUBLIC_LOOKUP,
		probeScrapling: () => ({ available: false, pythonCommand: null }),
		readEnv: () => undefined,
		...webOptions,
	});
	return {
		call(event: ToolCallEvent) {
			for (const h of toolCallHandlers) h(event);
			return event.input;
		},
		async result(event: ToolResultEvent, ctx: { signal?: AbortSignal } = {}): Promise<ToolResultEvent> {
			let current = { ...event };
			for (const h of toolResultHandlers) {
				const res = (await h(current, ctx)) as Partial<ToolResultEvent> | undefined;
				if (!res) continue;
				const next = { ...current };
				if (res.content !== undefined) {
					next.content = res.content;
					if (res.structuredContent === undefined) delete next.structuredContent;
				}
				if (res.details !== undefined) next.details = res.details;
				if (res.structuredContent !== undefined) next.structuredContent = res.structuredContent;
				if (res.isError !== undefined) next.isError = res.isError;
				current = next;
			}
			return current;
		},
		end(toolCallId: string) {
			for (const h of execEndHandlers) h({ toolCallId, toolName: "fetch_content" });
		},
		shutdown() {
			for (const h of shutdownHandlers) h();
		},
	};
}

function mockPmcAndPubMedFetch() {
	const seen: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
		const url = String(input instanceof Request ? input.url : input);
		seen.push(url);
		if (url.includes("efetch.fcgi")) {
			return new Response(
				`<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>34291720</PMID><Article><ArticleTitle>Pre-routed PubMed Title</ArticleTitle><Abstract><AbstractText>PubMed API abstract body.</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="pubmed">34291720</ArticleId><ArticleId IdType="doi">10.1000/pm</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}
		if (url.includes("/europepmc/webservices/rest/search") && url.includes("PMC12652459")) {
			return new Response(
				JSON.stringify({ resultList: { result: [{ pmcid: "PMC12652459", isOpenAccess: "Y", title: "Pre-routed PMC Full Text" }] } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("/PMC12652459/fullTextXML")) {
			return new Response(
				`<article><front><article-meta><title-group><article-title>Pre-routed PMC Full Text</article-title></title-group></article-meta></front><body><sec><title>Results</title><p>Full-text XML section fetched directly without PMC HTML scraping.</p></sec></body></article>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}
		if (url.includes("pmcoa.cgi/BioC_json/PMC7770001")) {
			return new Response(
				JSON.stringify([{
					documents: [{
						id: "PMC7770001",
						passages: [
							{ infons: { section_type: "TITLE", type: "front" }, offset: 0, text: "BioC Fallback Article" },
							{ infons: { section_type: "RESULTS", type: "paragraph" }, offset: 30, text: "Recovered via NCBI BioC open access API." },
						],
					}],
				}]),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("pmcoa.cgi/BioC_xml/PMC7770001")) {
			return new Response(
				`<collection><document><id>PMC7770001</id><passage><infon key="section_type">TITLE</infon><offset>0</offset><text>BioC Fallback Article</text></passage><passage><infon key="section_type">RESULTS</infon><offset>30</offset><text>Recovered via NCBI BioC open access XML API.</text></passage></document></collection>`,
				{ status: 200, headers: { "content-type": "application/xml" } },
			);
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	return seen;
}

// --- 1. Module split & S2 single-attempt fail-fast ---

test("academic API extraction preserves re-exports and performs single-attempt fail-fast on S2 HTTP 429", async () => {
	assert.equal(extractAcademicIdentifier, extractFromApiModule);
	assert.equal(fetchAcademicApiMetadata, fetchFromApiModule);

	let s2Calls = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.includes("api.openalex.org")) {
			return new Response(
				JSON.stringify({ display_name: "OpenAlex Title Only", doi: "https://doi.org/10.1000/s2-429", publication_year: 2025 }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.semanticscholar.org")) {
			s2Calls += 1;
			return new Response(JSON.stringify({ message: "Too Many Requests" }), { status: 429 });
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	const meta = await fetchAcademicApiMetadata({ kind: "doi", doi: "10.1000/s2-429" }, { readEnv: () => undefined });
	assert.equal(s2Calls, 1, "S2 fallback must be single-attempt fail-fast on HTTP 429");
	assert.equal(meta?.title, "OpenAlex Title Only");
});

// --- 2. PMC & PubMed tool_call pre-routing ---

test("tool_call pre-routes PMC-only (/pdf/ subpath included) & multi-URL PMC+PubMed batches with zero HTML fetch", async () => {
	assert.equal(pmcIdFromUrl("https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/pdf/main.pdf"), "PMC12652459");
	assert.equal(pubmedPmid("https://pubmed.ncbi.nlm.nih.gov/34291720/"), "34291720");

	const seen = mockPmcAndPubMedFetch();
	const harness = createLifecycleHarness({ loadConfig: () => ({}) });

	// Single PMC /pdf/ URL
	const singleInput: Record<string, unknown> = { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/pdf/main.pdf" };
	harness.call({ type: "tool_call", toolCallId: "tc-single", toolName: "fetch_content", input: singleInput });
	assert.deepEqual(singleInput.urls, []);
	assert.equal("url" in singleInput, false);

	const singleRes = await harness.result({
		type: "tool_result",
		toolCallId: "tc-single",
		toolName: "fetch_content",
		input: singleInput,
		content: [{ type: "text", text: "Error: No URL provided. Use the 'url' parameter, or 'urls' for parallel fetches." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(singleRes.isError, false);
	assert.equal(singleRes.details?.error, undefined, "stale No URL provided error must be cleared");
	assert.equal(singleRes.details?.successful, 1);
	assert.equal(singleRes.structuredContent?.urls.length, 1);
	const pmcEntry = singleRes.structuredContent!.urls[0]!;
	assert.equal(pmcEntry.url, "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/pdf/main.pdf");
	assert.equal(pmcEntry.contentScope, "fulltext");
	assert.match(pmcEntry.provenance?.note ?? "", /ön-yönlendirildi/u);
	assert.doesNotMatch(pmcEntry.provenance?.note ?? "", /JS engeli verdi/u);
	assert.ok(seen.every((u) => !u.startsWith("https://pmc.ncbi.nlm.nih.gov/")));

	// Multi-URL PMC + PubMed batch (also verifies buildRepairedFetchDetails clears details.error for multi-URL!)
	const multiInput: Record<string, unknown> = {
		urls: [
			"https://pubmed.ncbi.nlm.nih.gov/34291720/",
			"https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/",
		],
	};
	harness.call({ type: "tool_call", toolCallId: "tc-multi", toolName: "fetch_content", input: multiInput });
	assert.deepEqual(multiInput.urls, []);
	const multiRes = await harness.result({
		type: "tool_result",
		toolCallId: "tc-multi",
		toolName: "fetch_content",
		input: multiInput,
		content: [{ type: "text", text: "Error: No URL provided." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(multiRes.isError, false);
	assert.equal(multiRes.details?.error, undefined, "multi-URL batch must also clear stale details.error");
	assert.equal(multiRes.details?.urlCount, 2);
	assert.equal(multiRes.details?.successful, 2);
	assert.deepEqual(
		multiRes.structuredContent?.urls.map((u) => u.url),
		["https://pubmed.ncbi.nlm.nih.gov/34291720/", "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/"],
	);
	assert.match(multiRes.structuredContent!.urls[0]!.provenance?.note ?? "", /ön-yönlendirildi/u);

	// Direct buildRepairedFetchDetails check on multi-URL batch with pre-existing details.error
	const rebuilt = rebuildBoundedFetchText(multiRes.structuredContent!.urls);
	const { details } = buildRepairedFetchDetails({ error: "No URL provided" }, multiRes.structuredContent!.urls, rebuilt);
	assert.equal(details.error, undefined);

	// Failed pre-routed lookup never appends synthetic "No URL provided" as previous error
	const missInput: Record<string, unknown> = { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC4040404/" };
	harness.call({ type: "tool_call", toolCallId: "tc-miss", toolName: "fetch_content", input: missInput });
	const missRes = await harness.result({
		type: "tool_result",
		toolCallId: "tc-miss",
		toolName: "fetch_content",
		input: missInput,
		content: [{ type: "text", text: "Error: No URL provided." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(missRes.isError, true);
	assert.doesNotMatch(missRes.structuredContent!.urls[0]!.error ?? "", /No URL provided/i);

	// Pre-routed PMC falls back to official NCBI BioC OA XML when Europe PMC returns 404
	const biocInput: Record<string, unknown> = { url: "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7770001/" };
	harness.call({ type: "tool_call", toolCallId: "tc-bioc", toolName: "fetch_content", input: biocInput });
	assert.deepEqual(biocInput.urls, []);
	const biocRes = await harness.result({
		type: "tool_result",
		toolCallId: "tc-bioc",
		toolName: "fetch_content",
		input: biocInput,
		content: [{ type: "text", text: "Error: No URL provided." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(biocRes.isError, false);
	assert.equal(biocRes.details?.error, undefined);
	assert.match(biocRes.structuredContent!.urls[0]!.content, /NCBI BioC OA/u);
	assert.match(biocRes.structuredContent!.urls[0]!.provenance?.note ?? "", /ön-yönlendirildi/u);
});

test("mixed batch preserves originalUrls order and skips mode!=readable or auth!==undefined", async () => {
	mockPmcAndPubMedFetch();
	const harness = createLifecycleHarness({ loadConfig: () => ({}) });

	const mixedInput: Record<string, unknown> = {
		urls: [
			"https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/",
			"https://example.org/one",
			"https://pubmed.ncbi.nlm.nih.gov/34291720/",
			"https://example.org/two",
		],
	};
	harness.call({ type: "tool_call", toolCallId: "tc-mixed", toolName: "fetch_content", input: mixedInput });
	assert.deepEqual(mixedInput.urls, ["https://example.org/one", "https://example.org/two"]);

	const body = "Substantive healthy web article paragraph content. ".repeat(10);
	const res = await harness.result({
		type: "tool_result",
		toolCallId: "tc-mixed",
		toolName: "fetch_content",
		input: mixedInput,
		content: [{ type: "text", text: "raw" }],
		structuredContent: {
			responseId: "resp-mix",
			urls: [
				{ url: "https://example.org/one", title: "One", content: body, error: null },
				{ url: "https://example.org/two", title: "Two", content: body, error: null },
			],
		},
		details: { urlCount: 2, successful: 2, responseId: "resp-mix" },
		isError: false,
	});
	assert.equal(res.isError, false);
	assert.deepEqual(
		res.structuredContent?.urls.map((u) => u.url),
		[
			"https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/",
			"https://example.org/one",
			"https://pubmed.ncbi.nlm.nih.gov/34291720/",
			"https://example.org/two",
		],
	);

	// Non-readable modes and auth calls must NOT be intercepted
	for (const skip of [
		{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", mode: "answer" },
		{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", mode: "raw" },
		{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", mode: "extract" },
		{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", auth: true },
		{ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/", auth: "corp" },
	]) {
		const copy: Record<string, unknown> = { ...skip };
		harness.call({ type: "tool_call", toolCallId: `tc-skip-${Math.random()}`, toolName: "fetch_content", input: copy });
		assert.deepEqual(copy, skip, `must not intercept ${JSON.stringify(skip)}`);
	}
});

test("pre-router honors web-search.json domainPolicy (deny, parent suffix, allow, malformed) and evicts map entries", async () => {
	mockPmcAndPubMedFetch();
	const agentDir = makeTempDir("katip-policy-");
	writeFileSync(
		join(agentDir, "web-search.json"),
		JSON.stringify({ fetchContent: { domainPolicy: { deny: ["pmc.ncbi.nlm.nih.gov"] } } }),
		"utf8",
	);
	const harness = createLifecycleHarness({
		readEnv: (k) => (k === "PI_CODING_AGENT_DIR" ? agentDir : undefined),
	});

	const input: Record<string, unknown> = {
		urls: [
			"https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/",
			"https://pubmed.ncbi.nlm.nih.gov/34291720/",
		],
	};
	harness.call({ type: "tool_call", toolCallId: "tc-deny", toolName: "fetch_content", input });
	assert.deepEqual(input.urls, ["https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/"], "denied PMC stays in event.input");

	const res = await harness.result({
		type: "tool_result",
		toolCallId: "tc-deny",
		toolName: "fetch_content",
		input,
		content: [{ type: "text", text: "Blocked" }],
		structuredContent: {
			responseId: "r-deny",
			urls: [{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", title: "", content: "", error: "Blocked hostname by fetch_content domain policy: pmc.ncbi.nlm.nih.gov" }],
		},
		isError: true,
	});
	assert.equal(res.isError, false);
	assert.match(res.structuredContent!.urls[0]!.error ?? "", /domain policy/i);
	assert.equal(res.structuredContent!.urls[1]!.error, null);

	// Parent suffix deny leaves both untouched
	const parentDeny = createLifecycleHarness({ loadConfig: () => ({ fetchContent: { domainPolicy: { deny: ["ncbi.nlm.nih.gov"] } } }) });
	const both = { urls: ["https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", "https://pubmed.ncbi.nlm.nih.gov/34291720/"] };
	parentDeny.call({ type: "tool_call", toolCallId: "tc-parent", toolName: "fetch_content", input: both });
	assert.equal(both.urls.length, 2);

	// Allowlist blocks unlisted PMC/PubMed from pre-routing
	const allowOnly = createLifecycleHarness({ loadConfig: () => ({ fetchContent: { domainPolicy: { allow: ["example.org"] } } }) });
	const unlisted: Record<string, unknown> = { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/" };
	allowOnly.call({ type: "tool_call", toolCallId: "tc-allow", toolName: "fetch_content", input: unlisted });
	assert.equal(unlisted.url, "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/");

	// Malformed policy, wildcard/invalid hostnames, corrupt JSON, and array web-search.json all fail closed
	for (const badConfig of [
		{ fetchContent: { domainPolicy: "bad" as never } },
		{ fetchContent: { domainPolicy: { deny: ["*.ncbi.nlm.nih.gov"] } } },
		{ fetchContent: { domainPolicy: { deny: ["bad..host"] } } },
		{ fetchContent: { domainPolicy: { allow: ["bad_host.org"] } } },
		[] as unknown as Record<string, unknown>,
	]) {
		const failClosed = createLifecycleHarness({ loadConfig: () => badConfig });
		const probe: Record<string, unknown> = { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/" };
		failClosed.call({ type: "tool_call", toolCallId: `tc-fc-${Math.random()}`, toolName: "fetch_content", input: probe });
		assert.equal(probe.url, "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", `must fail closed for ${JSON.stringify(badConfig)}`);
	}

	for (const rawConfig of ["{not-valid-json", "[]", '"just-a-string"']) {
		const badDir = makeTempDir("katip-badcfg-");
		writeFileSync(join(badDir, "web-search.json"), rawConfig, "utf8");
		const badHarness = createLifecycleHarness({ readEnv: (k) => (k === "PI_CODING_AGENT_DIR" ? badDir : undefined) });
		const probe: Record<string, unknown> = { url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" };
		badHarness.call({ type: "tool_call", toolCallId: `tc-raw-${Math.random()}`, toolName: "fetch_content", input: probe });
		assert.equal(probe.url, "https://pubmed.ncbi.nlm.nih.gov/34291720/", `must fail closed for raw config ${rawConfig}`);
	}

	// Frozen event.input fails soft without leaking a pending intercept
	const frozenHarness = createLifecycleHarness({ loadConfig: () => ({}) });
	const frozenInput = Object.freeze({ url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" }) as Record<string, unknown>;
	frozenHarness.call({ type: "tool_call", toolCallId: "tc-frozen", toolName: "fetch_content", input: frozenInput });
	const afterFrozen = await frozenHarness.result({
		type: "tool_result",
		toolCallId: "tc-frozen",
		toolName: "fetch_content",
		input: { urls: [] },
		content: [{ type: "text", text: "Error: No URL provided." }],
		isError: true,
	});
	assert.equal(afterFrozen.structuredContent, undefined);

	// Multi-URL buildRepairedFetchDetails clears stale single-URL details.title
	const mixedStale = buildRepairedFetchDetails(
		{ title: "Stale Remaining Single Title", error: "stale" },
		[
			{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", title: "PMC", content: "ok", error: null },
			{ url: "https://example.org/only-remaining", title: "Only", content: "ok", error: null },
		],
		rebuildBoundedFetchText([
			{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", title: "PMC", content: "ok", error: null },
			{ url: "https://example.org/only-remaining", title: "Only", content: "ok", error: null },
		]),
	);
	assert.equal(mixedStale.details.title, undefined);
	assert.equal(mixedStale.details.error, undefined);

	// Eviction on tool_execution_end & session_shutdown prevents stale replay
	const evictHarness = createLifecycleHarness({ loadConfig: () => ({}) });
	const ev1: Record<string, unknown> = { url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" };
	evictHarness.call({ type: "tool_call", toolCallId: "tc-ev1", toolName: "fetch_content", input: ev1 });
	evictHarness.end("tc-ev1");
	const afterEnd = await evictHarness.result({
		type: "tool_result",
		toolCallId: "tc-ev1",
		toolName: "fetch_content",
		input: { urls: [] },
		content: [{ type: "text", text: "Error: No URL provided." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(afterEnd.structuredContent, undefined);

	const ev2: Record<string, unknown> = { url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" };
	evictHarness.call({ type: "tool_call", toolCallId: "tc-ev2", toolName: "fetch_content", input: ev2 });
	evictHarness.shutdown();
	const afterShutdown = await evictHarness.result({
		type: "tool_result",
		toolCallId: "tc-ev2",
		toolName: "fetch_content",
		input: { urls: [] },
		content: [{ type: "text", text: "Error: No URL provided." }],
		details: { error: "No URL provided" },
		isError: true,
	});
	assert.equal(afterShutdown.structuredContent, undefined);

	// Bounded cap (64) evicts oldest unconsumed toolCallId
	for (let i = 0; i < 70; i += 1) {
		evictHarness.call({
			type: "tool_call",
			toolCallId: `tc-cap-${i}`,
			toolName: "fetch_content",
			input: { url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" },
		});
	}
	const evictedOldest = await evictHarness.result({
		type: "tool_result",
		toolCallId: "tc-cap-0",
		toolName: "fetch_content",
		input: { urls: [] },
		content: [{ type: "text", text: "Error: No URL provided." }],
		isError: true,
	});
	assert.equal(evictedOldest.structuredContent, undefined, "oldest pending intercept must be evicted past cap");

	// Pre-aborted ctx.signal stops pre-routed fetch promptly
	const ac = new AbortController();
	ac.abort();
	const abortedInput: Record<string, unknown> = { url: "https://pubmed.ncbi.nlm.nih.gov/34291720/" };
	evictHarness.call({ type: "tool_call", toolCallId: "tc-abort", toolName: "fetch_content", input: abortedInput });
	const abortedRes = await evictHarness.result(
		{
			type: "tool_result",
			toolCallId: "tc-abort",
			toolName: "fetch_content",
			input: abortedInput,
			content: [{ type: "text", text: "Error: No URL provided." }],
			isError: true,
		},
		{ signal: ac.signal },
	);
	assert.equal(abortedRes.isError, true);
	assert.match(abortedRes.structuredContent!.urls[0]!.error ?? "", /iptal/u);
});

// --- 3. Compliant WAF / 403 / Turnstile / CAPTCHA fail-fast ---

test("compliance: fetch-web-browser.ts has zero anti-bot clicking or challenge polling loops", () => {
	const src = readFileSync("extensions/research-tools/databases/fetch-web-browser.ts", "utf8");
	assert.doesNotMatch(src, /\bclickWidget\b/);
	assert.doesNotMatch(src, /\bpassChallenge\b/);
	assert.doesNotMatch(src, /Input\.dispatchMouseEvent/);
	assert.doesNotMatch(src, /\bTURNSTILE_ATTEMPTS\b/);
	assert.doesNotMatch(src, /\bTURNSTILE_TOKEN_EXPRESSION\b/);
	assert.equal(fetchBrowserEnabled(() => undefined), false);
	assert.equal(isChallengeHtml("<html><body><div class='g-recaptcha'></div></body></html>"), true);
});

test("gated URLs skip Scrapling and Chrome completely; academic routes to API, non-academic fails fast with exact Turkish notice", async () => {
	let probeCalls = 0;
	let scraplingCalls = 0;
	let browserCalls = 0;
	const harness = createLifecycleHarness(
		{},
		{
			probeScrapling: () => { probeCalls += 1; return { available: true, pythonCommand: "python" }; },
			runScrapling: async () => { scraplingCalls += 1; return { ok: false }; },
			runBrowser: async () => { browserCalls += 1; return { ok: false, reason: "must not run", challengeDetected: false }; },
			fetchApi: (async (input: string | URL | Request) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url.includes("10.1002%2Fasi.24542")) {
					return new Response(
						JSON.stringify({
							display_name: "Direct API Rescued Paper",
							publication_year: 2025,
							doi: "https://doi.org/10.1002/asi.24542",
							best_oa_location: { pdf_url: "https://repo.example.edu/paper.pdf" },
							abstract_inverted_index: { Fast: [0], rescue: [1] },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("{}", { status: 404 });
			}) as typeof fetch,
		},
	);

	for (const gatedErr of [
		"HTTP 403: Forbidden",
		"Blocked by Cloudflare",
		"Client Challenge",
		"reCAPTCHA verification required",
		"Cloudflare Turnstile",
		"hCaptcha required",
		"CAPTCHA gate",
	]) {
		assert.equal(GATED_ERROR_PATTERN.test(gatedErr), true, gatedErr);
		assert.equal(isWafOrAccessGate({ previousError: gatedErr }), true, gatedErr);
		assert.equal(shouldTryBrowserFallback({ url: "https://site.example/doc.pdf", previousError: gatedErr, enabled: true }), false, gatedErr);

		const res = await harness.result({
			type: "tool_result",
			toolCallId: `tc-gate-${gatedErr}`,
			toolName: "fetch_content",
			input: { url: "https://site.example/doc.pdf" },
			content: [{ type: "text", text: gatedErr }],
			structuredContent: {
				responseId: "r-g",
				urls: [{ url: "https://site.example/doc.pdf", title: "", content: "", error: gatedErr }],
			},
			isError: true,
		});
		assert.equal(res.isError, true);
		assert.ok(
			(res.structuredContent!.urls[0]!.error ?? "").includes(
				"Sayfa WAF/CAPTCHA/403 koruması arkasında; doğrulama atlanmadı, gerekirse tarayıcınızda doğrudan açın",
			),
			`unexpected error for ${gatedErr}: ${res.structuredContent!.urls[0]!.error}`,
		);
	}

	const academicRes = await harness.result({
		type: "tool_result",
		toolCallId: "tc-acad-403",
		toolName: "fetch_content",
		input: { url: "https://onlinelibrary.wiley.com/doi/full/10.1002/asi.24542" },
		content: [{ type: "text", text: "HTTP 403" }],
		structuredContent: {
			responseId: "r-a",
			urls: [{ url: "https://onlinelibrary.wiley.com/doi/full/10.1002/asi.24542", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 }],
		},
		isError: true,
	});
	assert.equal(academicRes.isError, false);
	assert.equal(academicRes.structuredContent!.urls[0]!.title, "Direct API Rescued Paper");
	assert.match(academicRes.structuredContent!.urls[0]!.content, /Açık Erişim PDF: https:\/\/repo\.example\.edu\/paper\.pdf/);
	assert.equal(probeCalls, 0);
	assert.equal(scraplingCalls, 0);
	assert.equal(browserCalls, 0);
});

// --- 4. Generic PDF .md filename collision guard ---

test("generic PDF filename copy guard snapshots matching source, reuses identical target, rejects mismatch/outside/symlink", async () => {
	const pdfDir = join(makeTempDir("katip-pdf-guard-"), "pi-web-pdf");
	mkdirSync(pdfDir, { recursive: true });
	const url1 = "https://investors.enterabio.com/static-files/4915413d-4518-428b-86ad-e88a185b1497";
	const url2 = "https://investors.enterabio.com/static-files/99999999-aaaa-bbbb-cccc-111111111111";
	const hash1 = createHash("sha256").update(url1, "utf8").digest("hex").slice(0, 8);
	const hash2 = createHash("sha256").update(url2, "utf8").digest("hex").slice(0, 8);
	const genericPath = join(pdfDir, "powerpoint-presentation.md");
	const md1 = `# PowerPoint Presentation\n\n> Source: ${url1}\n> Pages: 39\n\n---\n\nDeck ONE payload.`;
	writeFileSync(genericPath, md1, "utf8");

	// Inline tool_result rewrites path and copies to <stem>-<hash1>.md
	const harness = createLifecycleHarness({ pdfDir }, { pdfDir });
	const res1 = await harness.result({
		type: "tool_result",
		toolCallId: "tc-pdf-1",
		toolName: "fetch_content",
		input: { url: url1 },
		content: [{ type: "text", text: `PDF extracted and saved to: ${genericPath}\n\nPages: 39\nCharacters: 120` }],
		structuredContent: {
			responseId: "r-p1",
			urls: [{ url: url1, title: "PowerPoint Presentation", content: `PDF extracted and saved to: ${genericPath}\n\nPages: 39\nCharacters: 120`, error: null }],
		},
		details: { responseId: "r-p1", urlCount: 1, successful: 1 },
		isError: false,
	});
	const expected1 = join(pdfDir, `powerpoint-presentation-${hash1}.md`);
	assert.equal(existsSync(expected1), true);
	assert.equal(readFileSync(expected1, "utf8"), md1);
	assert.ok(res1.content[0]!.text.includes(expected1));
	assert.ok(res1.structuredContent!.urls[0]!.content.includes(expected1));
	assert.equal(res1.structuredContent?.responseId, "r-p1");

	// Reuses existing target when source matches
	const reused = guardGenericPdfFilename(genericPath, url1, { pdfDir });
	assert.deepEqual(reused, { path: expected1, basename: `powerpoint-presentation-${hash1}.md`, copied: false, reused: true });

	// Later call overwrites generic powerpoint-presentation.md -> first snapshot remains untouched!
	const md2 = `# PowerPoint Presentation\n\n> Source: ${url2}\n> Pages: 12\n\n---\n\nDeck TWO payload.`;
	writeFileSync(genericPath, md2, "utf8");
	const summaryAnnotated = annotateSummaryPdfStubs(
		[{ type: "text", text: "## Fetched URLs\n\n- PowerPoint Presentation (120 chars)\n\n---\nUse get_search_content({ responseId: \"r-p2\", urlIndex: 0 })." }],
		[{ url: url2, title: "PowerPoint Presentation", content: `PDF extracted and saved to: ${genericPath}\n\nPages: 12\nCharacters: 120`, error: null }],
		{ responseId: "r-p2" },
		undefined,
		{ pdfDir },
	);
	const expected2 = join(pdfDir, `powerpoint-presentation-${hash2}.md`);
	assert.ok(summaryAnnotated?.[0]?.text?.includes(expected2));
	assert.equal(readFileSync(expected1, "utf8"), md1, "first snapshot must survive overwrite of generic file");
	assert.equal(readFileSync(expected2, "utf8"), md2);

	// Mismatched > Source: fails soft (returns undefined)
	assert.equal(guardGenericPdfFilename(genericPath, "https://other.example/mismatch.pdf", { pdfDir }), undefined);

	// Target file collision with different > Source: fails soft
	const docUrl = "https://example.org/doc-collision.pdf";
	const docHash = createHash("sha256").update(docUrl, "utf8").digest("hex").slice(0, 8);
	const docPath = join(pdfDir, "document.md");
	writeFileSync(docPath, `# Document\n\n> Source: ${docUrl}\n\n---\nA`, "utf8");
	writeFileSync(join(pdfDir, `document-${docHash}.md`), "# Document\n\n> Source: https://evil.example/other.pdf\n\n---\nB", "utf8");
	assert.equal(guardGenericPdfFilename(docPath, docUrl, { pdfDir }), undefined);

	// Outside pi-web-pdf/ rejected
	const outside = join(makeTempDir("katip-outside-"), "document.md");
	writeFileSync(outside, `# Document\n\n> Source: ${docUrl}\n\n---\nOut`, "utf8");
	assert.equal(guardGenericPdfFilename(outside, docUrl, { pdfDir }), undefined);

	// All-digit 8-char hash suffix is NOT misclassified as generic
	const numericHashStub = parseExtractedPdfStub(`PDF extracted and saved to: ${join(pdfDir, "document-12345678.md")}\n\nPages: 3`);
	assert.equal(numericHashStub?.genericFilename, false);

	// Symlink rejected safely when platform permits symlinks
	const symPath = join(pdfDir, "untitled.md");
	let createdSym = false;
	try {
		symlinkSync(outside, symPath);
		createdSym = true;
	} catch { /* Windows non-admin may deny symlinks */ }
	if (createdSym) {
		assert.equal(guardGenericPdfFilename(symPath, docUrl, { pdfDir }), undefined);
	}
});

// --- 5. .env.example contract ---

test(".env.example keeps KATIP_FETCH_BROWSER and KATIP_SKIP_SCIDB at 0 while enabling KATIP_SCIDB_BROWSER by default without Turnstile auto-click claims", () => {
	const envExample = readFileSync(".env.example", "utf8");
	assert.match(envExample, /^KATIP_FETCH_BROWSER=0$/m);
	assert.match(envExample, /^KATIP_SKIP_SCIDB=0$/m);
	assert.match(envExample, /^KATIP_SCIDB_BROWSER=1$/m);
	assert.doesNotMatch(envExample, /otomatik CDP tıklaması/u);
});
