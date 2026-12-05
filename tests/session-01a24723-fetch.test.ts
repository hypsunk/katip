import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import {
	extractAcademicIdentifier,
	fetchAcademicApiMetadata,
	registerWebFetchFallback,
	type DnsLookupFn,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import {
	annotateSummaryPdfStubs,
	MAX_REPAIRED_INLINE_BYTES,
	MAX_REPAIRED_INLINE_CHARS,
	parseExtractedPdfStub,
	rebuildBoundedFetchText,
	registerPubMedFetchFallback,
} from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { KATIP_VERSION } from "../extensions/research-tools/shared.js";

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
});

function createChain(options: WebFetchFallbackOptions = {}): (event: ToolResultEvent) => Promise<ToolResultEvent> {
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
	};
}

// --- ISS-04: Bounded inline rebuild + disk persistence ---

test("ISS-04: rebuildBoundedFetchText caps large repaired batches, persists full content, and preserves short entries", () => {
	const cacheDir = mkdtempSync(join(tmpdir(), "katip-iss04-"));
	try {
		const bigA = `Alpha section start. ${"osteoporosis fracture prevention trial data ".repeat(1_000)}ALPHA_TAIL_SENTINEL`;
		const pdfStub = "PDF extracted and saved to: C:\\Temp\\pi-web-pdf\\unique-paper.md\n\nPages: 14\nCharacters: 67147";
		const bigB = `Beta section start. ${"vertebral bone mineral density projection ".repeat(1_200)}BETA_TAIL_SENTINEL`;
		const built = rebuildBoundedFetchText(
			[
				{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", title: "Paper A", content: bigA, error: null },
				{ url: "https://www.nature.com/articles/s41514.pdf", title: "Nature PDF", content: pdfStub, error: null },
				{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13722723/", title: "Paper B", content: bigB, error: null },
			],
			{ cacheDir },
		);

		assert.equal(built.truncated, true);
		assert.ok(built.text.length <= MAX_REPAIRED_INLINE_CHARS, `len=${built.text.length}`);
		assert.ok(Buffer.byteLength(built.text, "utf8") <= MAX_REPAIRED_INLINE_BYTES);
		assert.equal(built.shownBytes, Buffer.byteLength(built.text, "utf8"));
		assert.ok(built.totalBytes > built.shownBytes);
		assert.ok(built.text.includes("unique-paper.md"), "short PDF stub must stay intact via water-filling");
		assert.ok(built.text.includes("Alpha section start."), "Paper A head included");
		assert.ok(built.text.includes("Beta section start."), "Paper B head included");
		assert.doesNotMatch(built.text, /get_search_content/u);
		assert.match(built.text, /read|document_search/u);

		assert.ok(built.fullTextPath && existsSync(built.fullTextPath), "full merged text must be saved on disk");
		const saved = readFileSync(built.fullTextPath!, "utf8");
		assert.ok(saved.includes("ALPHA_TAIL_SENTINEL"));
		assert.ok(saved.includes("BETA_TAIL_SENTINEL"));
		assert.ok(built.text.includes(built.fullTextPath!));
	} finally {
		rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("ISS-04: rebuildBoundedFetchText enforces strict UTF-8 byte + char caps on 3-byte tails and avoids lone surrogates", () => {
	const cacheDir = mkdtempSync(join(tmpdir(), "katip-iss04-utf8-"));
	try {
		const turkish = "Kemik erimesi ölçümü şğüöçıİ — ".repeat(600);
		const built = rebuildBoundedFetchText(
			[{ url: "https://example.org/tr", title: "Türkçe", content: turkish, error: null }],
			{ maxChars: 10_000, maxBytes: 1_500, cacheDir },
		);
		assert.equal(built.truncated, true);
		assert.ok(built.text.length <= 10_000);
		assert.ok(Buffer.byteLength(built.text, "utf8") <= 1_500);
		assert.equal(built.text.includes("\uFFFD"), false, "no broken UTF-8 replacement");

		// 3-byte CJK tail: must never overshoot maxChars when byte trim appends ASCII footer
		const cjkTail = `${"a".repeat(249)}${"中".repeat(51)}`;
		const builtCjk = rebuildBoundedFetchText(
			[{ url: "https://example.org/cjk", title: "C", content: cjkTail, error: null }],
			{ maxChars: 300, maxBytes: 400, cacheDir },
		);
		assert.equal(builtCjk.truncated, true);
		assert.ok(builtCjk.text.length <= 300, `overshot maxChars: ${builtCjk.text.length}`);
		assert.ok(Buffer.byteLength(builtCjk.text, "utf8") <= 400, `overshot maxBytes: ${Buffer.byteLength(builtCjk.text, "utf8")}`);
		const lastCjkCode = builtCjk.text.charCodeAt(builtCjk.text.length - 1);
		assert.equal(lastCjkCode >= 0xd800 && lastCjkCode <= 0xdbff, false);

		// Sweep where fullText.length <= maxChars while UTF-8 bytes > maxBytes (3-byte CJK tail)
		for (const cjkCount of [140, 170, 200]) {
			const builtCjkBranch = rebuildBoundedFetchText(
				[{ url: "https://e.co/c", title: "C", content: `${"a".repeat(80)}${"中".repeat(cjkCount)}`, error: null }],
				{ maxChars: 420, maxBytes: 440, persist: false },
			);
			assert.equal(builtCjkBranch.truncated, true);
			assert.ok(builtCjkBranch.text.length <= 420, `cjk=${cjkCount} overshot maxChars: ${builtCjkBranch.text.length}`);
			assert.ok(Buffer.byteLength(builtCjkBranch.text, "utf8") <= 440, `cjk=${cjkCount} overshot maxBytes: ${Buffer.byteLength(builtCjkBranch.text, "utf8")}`);
			assert.equal(Buffer.from(builtCjkBranch.text, "utf8").toString("utf8"), builtCjkBranch.text);
		}

		// Tight SMP math italic surrogate pairs across boundaries (U+1D457, U+1D458)
		const smpUnspaced = `x${"𝑗𝑘".repeat(400)}`;
		const builtSmp = rebuildBoundedFetchText(
			[{ url: "https://example.org/smp", title: `${"𝑗".repeat(120)}`, content: smpUnspaced, error: null }],
			{ maxChars: 301, maxBytes: 900, cacheDir, persist: false },
		);
		assert.ok(builtSmp.text.length <= 301);
		assert.ok(Buffer.byteLength(builtSmp.text, "utf8") <= 900);
		assert.equal(Buffer.from(builtSmp.text, "utf8").toString("utf8"), builtSmp.text, "no dangling lone high surrogates");
	} finally {
		rmSync(cacheDir, { recursive: true, force: true });
	}
});

test("ISS-04: PubMed/PMC and web fallback hooks cap ~95KB repaired batches and set details.truncated", async () => {
	const sectionBody = "Clinical osteoporosis biomarker outcome measurement across multicenter cohort. ".repeat(60);
	const jats = `<article><front><article-meta><title-group><article-title>Repaired PMC</article-title></title-group></article-meta></front><body>${
		Array.from({ length: 8 }, (_, i) => `<sec><label>${i + 1}.</label><title>Section ${i + 1}</title><p>${sectionBody}</p></sec>`).join("")
	}</body></article>`;
	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("/search?")) {
			return new Response(JSON.stringify({ resultList: { result: [{ pmcid: "PMC12652459", isOpenAccess: "Y", title: "Repaired PMC" }] } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(jats, { status: 200, headers: { "content-type": "application/xml" } });
	}) as typeof fetch;

	const hugeExistingHtml = "Existing healthy PMC registry data row. ".repeat(1_800);
	const run = createChain();
	const res = await run({
		type: "tool_result",
		toolCallId: "call-l19",
		toolName: "fetch_content",
		input: {
			urls: [
				"https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/",
				"https://pmc.ncbi.nlm.nih.gov/articles/PMC13722723/",
			],
		},
		content: [{ type: "text", text: "raw" }],
		structuredContent: {
			responseId: "r-l19",
			urls: [
				{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC12652459/", title: "", content: "reCAPTCHA challenge", error: null },
				{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13722723/", title: "Registry Study", content: hugeExistingHtml, error: null },
			],
		},
		details: { urlCount: 2, successful: 1, responseId: "r-l19" },
		isError: false,
	});

	const inlineText = res.content[0]!.text;
	assert.ok(inlineText.length <= MAX_REPAIRED_INLINE_CHARS, `expected <= ${MAX_REPAIRED_INLINE_CHARS}, got ${inlineText.length}`);
	assert.ok(Buffer.byteLength(inlineText, "utf8") <= MAX_REPAIRED_INLINE_BYTES);
	assert.equal(res.details?.truncated, true);
	assert.equal(res.details?.responseId, undefined);
	assert.equal(res.structuredContent?.responseId, null);
	// Full content preserved inside structuredContent.urls and saved cache file
	assert.equal(res.structuredContent?.urls[1]?.content.length, hugeExistingHtml.length);
	const savedPath = res.details?.fullTextPath as string | undefined;
	assert.ok(savedPath && existsSync(savedPath));
	if (savedPath) rmSync(savedPath, { force: true });

	// Web fallback hook also enforces the cap on a huge repaired HTML batch
	const hugeScraplingBody = `<article><h1>Huge Paper</h1><p>${"Randomized clinical endpoint narrative word. ".repeat(2_000)}</p></article>`;
	const runWeb = createChain({
		runScrapling: async (url) => ({ ok: true, status: 200, finalUrl: url, contentType: "text/html", body: hugeScraplingBody }),
	});
	const webRes = await runWeb({
		type: "tool_result",
		toolCallId: "call-web-big",
		toolName: "fetch_content",
		input: { urls: ["https://example.org/huge"] },
		content: [{ type: "text", text: "raw" }],
		structuredContent: { responseId: "r-web", urls: [{ url: "https://example.org/huge", title: "", content: "", error: "Extracted content appears incomplete", status: 200 }] },
		details: { urlCount: 1, successful: 0, responseId: "r-web" },
		isError: true,
	});
	assert.ok(webRes.content[0]!.text.length <= MAX_REPAIRED_INLINE_CHARS);
	assert.equal(webRes.details?.truncated, true);
	const webSaved = webRes.details?.fullTextPath as string | undefined;
	assert.ok(webSaved && existsSync(webSaved));
	if (webSaved) rmSync(webSaved, { force: true });
});

// --- ISS-07: JATS heading deduplication, word-boundary truncation, charCount metadata ---

test("ISS-07: parseJats strips leading <label>/<title>, truncates at word boundary, and formatPmcSections surfaces charCount/truncation", async () => {
	// Place "strontium" directly across the 3000-char boundary
	const prefix = `${"a ".repeat(1_496)}`; // 2992 chars
	const longParagraph = `${prefix}strontium ranelate therapy improves bone density significantly in follow-up cohorts.`;
	const xml = `<article>
		<front><article-meta><title-group><article-title>Bone Therapy Review</article-title></title-group></article-meta></front>
		<body>
			<sec id="s1" sec-type="intro">
				<label>1.</label>
				<title>Introduction</title>
				<p>${longParagraph}</p>
			</sec>
			<sec id="s2">
				<title>2. Clinical Aspects</title>
				<p>Osteoporosis requires sequential therapy.</p>
				<sec id="s2-1"><title>2.1 Subheading Kept</title><p>Nested text stays.</p></sec>
			</sec>
			<sec id="s3">
				<label>3</label>
				<title>10-Year Outcomes</title>
				<p>Long-term cohort result.</p>
			</sec>
			<sec id="s4">
				<title>4. Formula</title>
				<p>${"x".repeat(2_999)}𝑗𝑘tail</p>
			</sec>
		</body>
	</article>`;

	globalThis.fetch = (async (input: string | URL) => {
		const url = String(input);
		if (url.includes("/search?")) {
			return new Response(JSON.stringify({ resultList: { result: [{ pmcid: "PMC9990001", isOpenAccess: "Y", title: "Bone Therapy Review" }] } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
	}) as typeof fetch;

	const parsed = await searchEuropePmcFullText({ query: "fulltext:PMC9990001", limit: 1 });
	const row = (parsed.results as Array<{
		sections: Array<{ title?: string; textSnippet?: string; charCount: number; truncated: boolean }>;
		sectionInventory: Array<{ title?: string; charCount: number; truncated: boolean }>;
	}>)[0]!;

	const [s1, s2, s3, s4] = row.sections;
	assert.equal(s1!.title, "1. Introduction");
	assert.equal(s1!.textSnippet?.startsWith("1. Introduction"), false, "leading label/title must not repeat");
	assert.equal(s1!.textSnippet?.startsWith("Introduction"), false);
	assert.equal(s1!.truncated, true);
	assert.equal(s1!.charCount, longParagraph.length);
	assert.equal(s1!.textSnippet?.endsWith("..."), true);
	assert.doesNotMatch(s1!.textSnippet!, /strontiu\.\.\.$/u, "must not cut mid-word");
	assert.equal(row.sectionInventory[0]?.truncated, true);
	assert.equal(row.sectionInventory[0]?.charCount, longParagraph.length);

	assert.equal(s2!.title, "2. Clinical Aspects");
	assert.equal(s2!.textSnippet?.startsWith("Osteoporosis requires"), true);
	assert.match(s2!.textSnippet!, /2\.1 Subheading Kept/, "nested subsection title preserved");
	assert.equal(s2!.truncated, false);

	assert.equal(s3!.title, "3 10-Year Outcomes", "label '3' does not collide with numeric title");
	assert.equal(s4!.truncated, true);
	assert.equal(Buffer.from(s4!.textSnippet!, "utf8").toString("utf8"), s4!.textSnippet!, "no lone high surrogate on SMP boundary");
	assert.equal(s4!.textSnippet!.endsWith("..."), true);

	// Verify formatPmcSections via PubMed/PMC hook surfaces charCount and truncation notice without duplicating headings
	const run = createChain();
	const hookRes = await run({
		type: "tool_result",
		toolCallId: "call-iss07",
		toolName: "fetch_content",
		input: { url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC9990001/" },
		content: [{ type: "text", text: "raw" }],
		structuredContent: { responseId: "r-7", urls: [{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC9990001/", title: "", content: "", error: "JS rendered" }] },
		isError: true,
	});
	const content = hookRes.structuredContent!.urls[0]!.content;
	assert.match(content, /## 1\. Introduction\n\na a /u);
	assert.doesNotMatch(content, /## 1\. Introduction\n\n1\. Introduction/u);
	assert.match(content, new RegExp(`Bölüm kısaltıldı: \\d+/${longParagraph.length} karakter gösteriliyor`, "u"));
	const sec2Block = content.slice(content.indexOf("## 2. Clinical Aspects"), content.indexOf("## 3 10-Year Outcomes"));
	assert.doesNotMatch(sec2Block, /Bölüm kısaltıldı/u);
	assert.match(content, /## 4\. Formula[\s\S]*Bölüm kısaltıldı: 2999\/3007 karakter gösteriliyor/u);
});

// --- ISS-08: OA landing vs PDF label, author dedupe, OUP non-DOI PDF lookup, dynamic UA ---

test("ISS-08: distinguishes OA landing/DOI links from verified PDF URLs, deduplicates authors across sources, and sends dynamic KATIP UA", async () => {
	const seenUserAgents: string[] = [];
	const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const headers = (init?.headers ?? {}) as Record<string, string>;
		const ua = headers["user-agent"] ?? headers["User-Agent"];
		if (ua) seenUserAgents.push(ua);

		if (url.includes("10.1146%2Fannurev-med-050124-040555") && url.includes("api.openalex.org")) {
			return new Response(
				JSON.stringify({
					display_name: "Recent Advances in Osteoporosis Therapeutics",
					publication_year: 2026,
					doi: "https://doi.org/10.1146/annurev-med-050124-040555",
					authorships: [
						{ author: { display_name: "J. Thomas Cross" } },
						{ author: { display_name: "j.  thomas   cross" } },
						{ author: { display_name: "Katherine Mackey" } },
						{ author: { display_name: "Katherine Mackey" } },
					],
					primary_location: { source: { display_name: "Annual Review of Medicine" }, pdf_url: null },
					best_oa_location: { pdf_url: null },
					open_access: { is_oa: true, oa_url: "https://doi.org/10.1146/annurev-med-050124-040555" },
					abstract_inverted_index: { Postmenopausal: [0], osteoporosis: [1], "review.": [2] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.unpaywall.org/v2/10.1146%2Fannurev-med-050124-040555")) {
			return new Response(
				JSON.stringify({ best_oa_location: { url_for_pdf: null, url_for_landing_page: "https://www.annualreviews.org/doi/10.1146/annurev-med-050124-040555" } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.crossref.org/works/10.7326%2FANNALS-26-02740")) {
			return new Response(
				JSON.stringify({
					message: {
						title: ["ACP Living Clinical Guideline"],
						author: [
							{ given: "Amir", family: "Qaseem" },
							{ given: "J. Thomas", family: "Cross" },
							{ given: "J. Thomas", family: "Cross" },
							{ given: "Katherine", family: "Mackey" },
							{ given: "katherine", family: "mackey" },
						],
						abstract: "<jats:p>Updated guideline abstract.</jats:p>",
						"container-title": ["Annals of Internal Medicine"],
						issued: { "date-parts": [[2026]] },
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.semanticscholar.org/graph/v1/paper/DOI:10.1000%2Fs2only")) {
			return new Response(
				JSON.stringify({
					title: "S2 Dedupe Test",
					abstract: "S2 abstract text.",
					authors: [{ name: "Alice Smith" }, { name: "alice  smith" }, { name: "Bob Jones" }],
					openAccessPdf: { url: "https://publisher.example.org/landing/html-only" },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	const run = createChain({
		fetchApi: mockFetch,
		readEnv: (k) => (k === "UNPAYWALL_EMAIL" ? "u@example.edu" : undefined),
	});
	const res = await run({
		type: "tool_result",
		toolCallId: "call-iss08",
		toolName: "fetch_content",
		input: {
			urls: [
				"https://www.annualreviews.org/content/journals/10.1146/annurev-med-050124-040555",
				"https://www.acpjournals.org/doi/10.7326/ANNALS-26-02740",
			],
		},
		content: [{ type: "text", text: "raw" }],
		structuredContent: {
			responseId: "r-8",
			urls: [
				{ url: "https://www.annualreviews.org/content/journals/10.1146/annurev-med-050124-040555", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 },
				{ url: "https://www.acpjournals.org/doi/10.7326/ANNALS-26-02740", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 },
			],
		},
		isError: true,
	});

	const [ar, acp] = res.structuredContent!.urls;
	assert.doesNotMatch(ar!.content, /Açık Erişim PDF:/u, "DOI landing URL must not be labeled as PDF");
	assert.match(ar!.content, /Açık Erişim Bağlantısı: https:\/\/doi\.org\/10\.1146\/annurev-med-050124-040555/u);
	assert.match(ar!.content, /Yazarlar: J\. Thomas Cross, Katherine Mackey\n/u);
	assert.match(acp!.content, /Yazarlar: Amir Qaseem, J\. Thomas Cross, Katherine Mackey\n/u);

	const s2Meta = await fetchAcademicApiMetadata({ kind: "doi", doi: "10.1000/s2only" }, { fetchApi: mockFetch, readEnv: () => undefined });
	assert.deepEqual(s2Meta?.authors, ["Alice Smith", "Bob Jones"]);
	assert.equal(s2Meta?.oaPdfUrl, undefined);
	assert.equal(s2Meta?.oaUrl, "https://publisher.example.org/landing/html-only");

	assert.ok(seenUserAgents.length >= 1);
	for (const ua of seenUserAgents) {
		assert.match(ua, new RegExp(`^KATIP/${KATIP_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
		assert.doesNotMatch(ua, /KATIP\/0\.[67]/);
	}
});

test("ISS-08: resolves non-DOI OUP PDF URLs safely and rejects malformed/internal/oversized URLs", async () => {
	const oupUrl = "https://academic.oup.com/edrv/article-pdf/47/4/468/67125105/bnag006.pdf?redirectedFrom=fulltext";
	assert.deepEqual(extractAcademicIdentifier(oupUrl), {
		kind: "oup",
		url: "https://academic.oup.com/edrv/article-pdf/47/4/468/67125105/bnag006.pdf",
		journal: "edrv",
		articleCode: "bnag006",
		volume: "47",
		issue: "4",
		page: "468",
		assetId: "67125105",
	});
	// SSRF / malformed / ReDoS length guards
	assert.equal(extractAcademicIdentifier("http://127.0.0.1/doi/10.1000/abc"), undefined);
	assert.equal(extractAcademicIdentifier("http://localhost:8080/edrv/article-pdf/47/4/468/67125105/bnag006.pdf"), undefined);
	assert.equal(extractAcademicIdentifier("file:///etc/passwd"), undefined);
	assert.equal(extractAcademicIdentifier(`https://academic.oup.com/${"a".repeat(2_100)}.pdf`), undefined);
	assert.equal(extractAcademicIdentifier("https://user:secret@academic.oup.com/edrv/article-pdf/47/4/468/67125105/bnag006.pdf")?.kind, "oup");

	// 1) Primary Europe PMC resolution (matches exact session 01a24723 society DOI 10.1210/endrev/bnag006)
	const seenEpmcUrls: string[] = [];
	const epmcMockFetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		seenEpmcUrls.push(url);
		assert.equal(url.includes("locations.pdf_url"), false, "must never call unsupported OpenAlex locations.pdf_url filter");
		if (url.includes("europepmc/webservices/rest/search") && url.includes("query=bnag006")) {
			return new Response(
				JSON.stringify({
					resultList: {
						result: [
							// Wrong volume must be rejected
							{ doi: "10.1210/other/bnag006", title: "Wrong Volume Hit", journalInfo: { volume: "99", issue: "1" }, pageInfo: "1-10" },
							// Exact session 01a24723 Endocrine Society article hosted on academic.oup.com
							{
								doi: "10.1210/endrev/bnag006",
								title: "Management of postmenopausal osteoporosis.",
								authorString: "Jane Doe, jane  doe, John Roe",
								journalInfo: { volume: "47", issue: "4", journal: { title: "Endocrine reviews" } },
								pageInfo: "468-495",
								pubYear: "2026",
								abstractText: "Recovered OUP review abstract from Europe PMC.",
								fullTextUrlList: {
									fullTextUrl: [
										{ availabilityCode: "S", documentStyle: "doi", url: "https://doi.org/10.1210/endrev/bnag006" },
										{ availabilityCode: "OA", documentStyle: "html", url: "https://europepmc.org/articles/PMC13368380" },
									],
								},
							},
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	const id = extractAcademicIdentifier(oupUrl)!;
	const meta = await fetchAcademicApiMetadata(id, { fetchApi: epmcMockFetch, readEnv: () => undefined });
	assert.equal(meta?.doi, "10.1210/endrev/bnag006");
	assert.equal(meta?.title, "Management of postmenopausal osteoporosis.");
	assert.equal(meta?.venue, "Endocrine reviews");
	assert.deepEqual(meta?.authors, ["Jane Doe", "John Roe"]);
	assert.equal(meta?.abstract, "Recovered OUP review abstract from Europe PMC.");
	assert.equal(meta?.oaPdfUrl, undefined, "OA Europe PMC HTML link must not be labeled as PDF");
	assert.equal(meta?.oaUrl, "https://europepmc.org/articles/PMC13368380");
	assert.ok(seenEpmcUrls.every((u) => !u.includes("locations.pdf_url")));

	// 2) Secondary Crossref fallback (non-10.1093 society prefix hosted on academic.oup.com, rejects unhosted & numeric false positives)
	const crUrls: string[] = [];
	const crMockFetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		crUrls.push(url);
		assert.equal(url.includes("locations.pdf_url"), false);
		if (url.includes("api.crossref.org/works?query.bibliographic=bnag006")) {
			assert.equal(url.includes("prefix:10.1093"), false, "must not lock Crossref query to 10.1093 only");
			return new Response(
				JSON.stringify({
					message: {
						items: [
							// Non-OUP host with matching suffix rejected
							{ DOI: "10.9999/other/bnag006", title: ["Non-OUP Spoof"], resource: { primary: { URL: "https://other.example.org/bnag006" } } },
							// OUP-hosted different journal same vol/issue/page rejected
							{ DOI: "10.1093/other/xyz999", title: ["Wrong Journal"], volume: "47", issue: "4", page: "468" },
							// OUP-hosted society journal accepted
							{
								DOI: "10.1210/endrev/bnag006",
								title: ["Endocrine Reviews Update"],
								author: [{ given: "Jane", family: "Doe" }, { given: "jane", family: "doe" }],
								"container-title": ["Endocrine Reviews"],
								issued: { "date-parts": [[2026]] },
								volume: "47",
								resource: { primary: { URL: "https://academic.oup.com/edrv/article/47/4/468/8498994" } },
							},
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("api.crossref.org/works?query.bibliographic=123456")) {
			return new Response(
				JSON.stringify({
					message: {
						items: [
							// Purely numeric suffix WITHOUT same-journal + vol/page corroboration must be rejected
							{ DOI: "10.1093/otherj/123456", title: ["Numeric Collision"], volume: "12", issue: "1", page: "99" },
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	const crMeta = await fetchAcademicApiMetadata(id, { fetchApi: crMockFetch, readEnv: () => undefined });
	assert.equal(crMeta?.doi, "10.1210/endrev/bnag006");
	assert.deepEqual(crMeta?.authors, ["Jane Doe"]);
	assert.ok(crUrls.some((u) => u.includes("query.bibliographic=bnag006")));

	const numId = extractAcademicIdentifier("https://academic.oup.com/edrv/article-pdf/47/4/468/67125105/123456.pdf")!;
	const numMeta = await fetchAcademicApiMetadata(numId, { fetchApi: crMockFetch, readEnv: () => undefined });
	assert.equal(numMeta, undefined, "purely numeric code requires same-journal + vol/page corroboration");

	// 3) Generic kind:"url" PDF also never emits locations.pdf_url
	const natureUrls: string[] = [];
	await fetchAcademicApiMetadata(
		{ kind: "url", url: "https://www.nature.com/articles/s41514-025-00269-2.pdf" },
		{
			fetchApi: (async (input: string | URL | Request) => {
				natureUrls.push(String(input instanceof Request ? input.url : input));
				return new Response("{}", { status: 404 });
			}) as typeof fetch,
			readEnv: () => undefined,
		},
	);
	assert.ok(natureUrls.every((u) => !u.includes("locations.pdf_url")));
	assert.ok(natureUrls.some((u) => u.includes("10.1038%2Fs41514-025-00269-2")));
});

// --- ISS-09: Summary-mode PDF path surfacing & generic filename collision warning ---

test("ISS-09: surfaces saved PDF path from web-search-cache in summary mode without dropping responseId or mutating cache", async () => {
	const cacheRoot = mkdtempSync(join(tmpdir(), "katip-iss09-"));
	try {
		const cacheDir = join(cacheRoot, "web-search-cache");
		mkdirSync(cacheDir, { recursive: true });
		const pdfPath = "C:\\Users\\ozi_t\\AppData\\Local\\Temp\\pi-web-pdf\\global-epidemiology-osteoporosis.md";
		const cachePayload = JSON.stringify({
			id: "mxany95rxiydcs",
			type: "fetch",
			timestamp: Date.now(),
			urls: [
				{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13492491/", title: "Long-Term Drug Therapy", content: "Long body ".repeat(500), error: null },
				{ url: "https://www.nature.com/articles/s41514-025-00269-2.pdf", title: "Global epidemiology", content: `PDF extracted and saved to: ${pdfPath}\n\nPages: 14\nCharacters: 67147`, error: null },
			],
		});
		const cacheFile = join(cacheDir, "mxany95rxiydcs.json");
		writeFileSync(cacheFile, cachePayload, "utf8");

		const summaryText = [
			"## Fetched URLs",
			"",
			"- Long-Term Drug Therapy (5000 chars)",
			"- Global epidemiology (205 chars)",
			"",
			"---",
			'Use get_search_content({ responseId: "mxany95rxiydcs", urlIndex: 0 }) to retrieve bounded content slices.',
		].join("\n");

		const run = createChain({
			readEnv: (k) => (k === "PI_WEB_ACCESS_CACHE_ROOT" ? cacheRoot : undefined),
		});
		// 1) Live pi-web-access summary mode with full structuredContent.urls (PubMed + web fallback chain)
		const liveRes = await run({
			type: "tool_result",
			toolCallId: "call-l24-live",
			toolName: "fetch_content",
			input: { urls: ["https://pmc.ncbi.nlm.nih.gov/articles/PMC13492491/", "https://www.nature.com/articles/s41514-025-00269-2.pdf"] },
			content: [{ type: "text", text: summaryText }],
			structuredContent: {
				responseId: "mxany95rxiydcs",
				urls: [
					{ url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13492491/", title: "Long-Term Drug Therapy", content: "Long body ".repeat(500), error: null },
					{ url: "https://www.nature.com/articles/s41514-025-00269-2.pdf", title: "Global epidemiology", content: `PDF extracted and saved to: ${pdfPath}\n\nPages: 14\nCharacters: 67147`, error: null },
				],
			},
			details: { urlCount: 2, successful: 2, totalChars: 5205, responseId: "mxany95rxiydcs" },
			isError: false,
		});
		assert.ok(liveRes.content[0]!.text.includes(`PDF extracted and saved to: ${pdfPath}`));
		assert.equal(liveRes.details?.responseId, "mxany95rxiydcs");
		assert.equal(liveRes.structuredContent?.responseId, "mxany95rxiydcs");

		// 2) Summary mode with empty structuredContent.urls (forces safe web-search-cache disk lookup)
		let webHandler: ((event: ToolResultEvent, ctx?: unknown) => Promise<Partial<ToolResultEvent> | undefined>) | undefined;
		registerWebFetchFallback(
			{ on(name: string, fn: typeof webHandler) { if (name === "tool_result") webHandler = fn; return () => {}; } } as never,
			{ lookup: PUBLIC_LOOKUP, probeScrapling: () => ({ available: false, pythonCommand: null }), readEnv: (k) => (k === "PI_WEB_ACCESS_CACHE_ROOT" ? cacheRoot : undefined) },
		);
		const cacheRes = await webHandler!({
			type: "tool_result",
			toolCallId: "call-l24-cache",
			toolName: "fetch_content",
			input: { urls: ["https://pmc.ncbi.nlm.nih.gov/articles/PMC13492491/", "https://www.nature.com/articles/s41514-025-00269-2.pdf"] },
			content: [{ type: "text", text: summaryText }],
			structuredContent: { responseId: "mxany95rxiydcs", urls: [] },
			details: { urlCount: 2, successful: 2, totalChars: 5205, responseId: "mxany95rxiydcs" },
			isError: false,
		});
		const text = cacheRes!.content![0]!.text;
		assert.ok(text.includes(`PDF extracted and saved to: ${pdfPath}`), text);
		assert.match(text, /14 sayfa, 67147 karakter/u);
		assert.match(text, /urlIndex: 1/u);
		assert.equal(cacheRes!.structuredContent?.responseId, "mxany95rxiydcs", "structuredContent preserved");
		assert.equal(readFileSync(cacheFile, "utf8"), cachePayload, "cache file left untouched");

		// Path traversal responseId is ignored safely
		const traversal = annotateSummaryPdfStubs(
			[{ type: "text", text: summaryText }],
			[],
			{ responseId: "..\\evil" },
			(k) => (k === "PI_WEB_ACCESS_CACHE_ROOT" ? cacheRoot : undefined),
		);
		assert.equal(traversal, undefined);

		// Symlinked cache entry is rejected safely when platform permits symlink creation
		const targetFile = join(cacheRoot, "outside.json");
		writeFileSync(targetFile, cachePayload.replace("mxany95rxiydcs", "symtest1"), "utf8");
		let createdSym = false;
		try {
			symlinkSync(targetFile, join(cacheDir, "symtest1.json"));
			createdSym = true;
		} catch { /* Windows non-admin may block symlinks */ }
		if (createdSym) {
			const symRes = annotateSummaryPdfStubs(
				[{ type: "text", text: summaryText.replace("mxany95rxiydcs", "symtest1") }],
				[],
				{ responseId: "symtest1" },
				(k) => (k === "PI_WEB_ACCESS_CACHE_ROOT" ? cacheRoot : undefined),
			);
			assert.equal(symRes, undefined);
		}
	} finally {
		rmSync(cacheRoot, { recursive: true, force: true });
	}
});

test("ISS-09: warns on generic collision-prone PDF filenames without false-positiving on descriptive names", () => {
	const generic = parseExtractedPdfStub(
		"PDF extracted and saved to: C:\\Temp\\pi-web-pdf\\powerpoint-presentation.md\n\nPages: 39\nCharacters: 36280",
	);
	assert.equal(generic?.genericFilename, true);
	assert.equal(generic?.basename, "powerpoint-presentation.md");
	assert.equal(generic?.pages, 39);
	assert.equal(generic?.chars, 36280);

	const specific = parseExtractedPdfStub(
		"PDF extracted and saved to: /tmp/pi-web-pdf/s41514-025-00269-2.md\n\nPages: 14\nCharacters: 67147",
	);
	assert.equal(specific?.genericFilename, false);

	const rebuilt = rebuildBoundedFetchText([
		{
			url: "https://investors.enterabio.com/static-files/abc",
			title: "PowerPoint Presentation",
			content: "PDF extracted and saved to: C:\\Temp\\pi-web-pdf\\powerpoint-presentation.md\n\nPages: 39\nCharacters: 36280",
			error: null,
		},
	]);
	assert.match(rebuilt.text, /Genel PDF dosya adı \(powerpoint-presentation\.md\)/u);
});
