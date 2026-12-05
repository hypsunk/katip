import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Theme } from "@earendil-works/pi-coding-agent";

import { shouldTryBrowserFallback } from "../extensions/research-tools/databases/fetch-content-browser-gate.js";
import {
	registerWebFetchFallback,
	validateFallbackUrl,
	type DnsLookupFn,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import { fetchPdfByMagicBytes } from "../extensions/research-tools/databases/fetch-content-helpers.js";
import type { BrowserFetchOutcome, BrowserFetcher } from "../extensions/research-tools/databases/fetch-web-browser.js";
import { createWebDocToolRenderer } from "../extensions/research-tools/ui/web-doc-tool-renderers.js";

type ContentPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

interface FetchEntry {
	url: string;
	title: string;
	content: string;
	error: string | null;
	status?: number;
	contentScope?: string;
	mimeType?: string;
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

function createFallbackHarness(options: WebFetchFallbackOptions = {}): (event: ToolResultEvent) => Promise<ToolResultEvent | undefined> {
	let handler: ((event: ToolResultEvent, ctx?: unknown) => Promise<unknown>) | undefined;
	registerWebFetchFallback(
		{
			on(name: string, fn: (event: ToolResultEvent, ctx?: unknown) => Promise<unknown>) {
				if (name === "tool_result") handler = fn;
				return () => {};
			},
		} as never,
		{ lookup: PUBLIC_LOOKUP, probeScrapling: () => ({ available: false, pythonCommand: null }), ...options },
	);
	assert.ok(handler, "tool_result handler must be registered");
	return async (event) => {
		const res = (await handler!(event, {})) as Partial<ToolResultEvent> | undefined;
		if (!res) return undefined;
		return {
			...event,
			...(res.content !== undefined ? { content: res.content } : {}),
			...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
			...(res.details !== undefined ? { details: res.details } : {}),
			...(res.isError !== undefined ? { isError: res.isError } : {}),
		};
	};
}

function makeEvent(urls: FetchEntry[], input: Record<string, unknown> = {}): ToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-browser",
		toolName: "fetch_content",
		input: { urls: urls.map((u) => u.url), ...input },
		content: [{ type: "text", text: "raw" }],
		structuredContent: { responseId: "resp-browser", urls },
		details: { urls: urls.map((u) => u.url), urlCount: urls.length, successful: 0, responseId: "resp-browser" },
		isError: urls.every((u) => Boolean(u.error)),
	};
}

const NO_API: typeof fetch = async () => new Response("{}", { status: 404 });
const OFFSCREEN_API_TIMEOUT = 5_000;

function pdfFiles(): string[] {
	const dir = join(tmpdir(), "pi-web-pdf");
	if (!existsSync(dir)) return [];
	return readdirSync(dir).filter((name) => name.endsWith(".pdf")).sort();
}

function textOf(event: ToolResultEvent): string {
	const part = event.content[0];
	assert.ok(part && part.type === "text", "first content part must be text");
	return part.text;
}

test("browser PDF success stores a verified temp PDF and reports provenance", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const pdfUrl = "https://protected.example.org/paper.pdf";
	const pdfText = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
	const pdfBytes = new TextEncoder().encode(pdfText);
	const before = pdfFiles();
	const runBrowser: BrowserFetcher = async (url) => {
		assert.equal(url, pdfUrl);
		return {
			ok: true,
			kind: "pdf",
			bytes: pdfBytes,
			status: 200,
			finalUrl: pdfUrl,
			contentType: "application/pdf",
			challengePassed: true,
		};
	};
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	let tempPath: string | undefined;
	try {
		const res = await run(
			makeEvent([
				{
					url: pdfUrl,
					title: "Paper",
					content: "",
					error: "PDF extraction failed: Invalid PDF structure.",
				},
			]),
		);

		assert.ok(res, "browser fallback must mutate the failed PDF entry");
		assert.equal(res.isError, false);
		const entry = res.structuredContent!.urls[0]!;
		assert.equal(entry.error, null);
		assert.equal(entry.mimeType, "application/pdf");
		assert.equal(entry.status, 200);
		assert.equal(entry.url, pdfUrl);
		assert.match(entry.content, /PDF indirildi \(%PDF- doğrulandı/u);
		assert.match(entry.content, /document_parse/u);
		assert.ok(entry.provenance, "PDF entry must keep provenance");
		assert.match(entry.provenance!.note, /Chrome/u);
		assert.deepEqual(entry.provenance!.endpoints, [pdfUrl]);

		const pathMatch = /PDF indirildi \([^)]*\): (.+?)(?:\r?\n|$)/u.exec(entry.content);
		assert.ok(pathMatch, `content must reference a temp PDF path: ${entry.content}`);
		tempPath = pathMatch[1]!.trim();
		assert.equal(existsSync(tempPath), true, `temp PDF must exist: ${tempPath}`);
		assert.ok(readFileSync(tempPath, "utf8").startsWith("%PDF-"));

		assert.deepEqual(res.details!.urlErrors, [null]);
		assert.equal(res.details!.successful, 1);
	} finally {
		if (tempPath) rmSync(tempPath, { force: true });
		assert.deepEqual(pdfFiles(), before, "only the referenced temp PDF may be created");
	}
});

test("browser HTML success converts a benign JS-rendered article into readable Markdown", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/spa-article";
	const articleText =
		"This peer-reviewed study evaluates robust retrieval systems across heterogeneous sources and reports reproducible precision, recall, latency, and calibration measurements for every experimental condition.";
	const html = `<!doctype html><html><head><title>Browser Recovered Article</title></head><body>
		<article><h1>Browser Recovered Article</h1><p>${articleText}</p><p>${articleText}</p></article>
		<footer>Copyright notice</footer></body></html>`;
	const runBrowser: BrowserFetcher = async () => ({
		ok: true,
		kind: "html",
		html,
		status: 200,
		finalUrl: url,
		contentType: "text/html; charset=utf-8",
		challengePassed: false,
	});
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	const res = await run(makeEvent([{ url, title: "SPA", content: "", error: "Page appears to be JavaScript-rendered (content loads dynamically)" }]));

	assert.ok(res);
	assert.equal(res.isError, false);
	const entry = res.structuredContent!.urls[0]!;
	assert.equal(entry.error, null);
	assert.match(entry.content, /^# Browser Recovered Article/mu);
	assert.ok(entry.content.length > 200);
	assert.equal(res.details!.successful, 1);
	assert.doesNotMatch(entry.provenance?.note ?? "", /duvarı.*geçildi/u);
});

test("browser challenge failure surfaces WAF/CAPTCHA fail-fast, the browser attempt and the exact reason", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/blocked.pdf";
	const reason = "doğrulama atlanmadı (Turnstile algılandı)";
	const before = pdfFiles();
	const runBrowser: BrowserFetcher = async () => ({ ok: false, reason, challengeDetected: true });
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	const res = await run(
		makeEvent([{ url, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]),
	);

	assert.ok(res);
	assert.equal(res.isError, true);
	const entry = res.structuredContent!.urls[0]!;
	assert.match(entry.error ?? "", /WAF\/CAPTCHA\/403/u);
	assert.match(entry.error ?? "", /doğrulama atlanmadı/u);
	assert.match(entry.error ?? "", /Tarayıcı yedeği/u);
	assert.ok((entry.error ?? "").includes(reason), `error must include the browser failure reason: ${entry.error}`);
	assert.equal(entry.content, "");
	assert.deepEqual(pdfFiles(), before, "a failed challenge must not leave a temp PDF behind");
});

test("mixed multi-URL browser run keeps per-URL errors aligned with outcomes", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const goodUrl = "https://protected.example.org/good.pdf";
	const badUrl = "https://protected.example.org/bad.pdf";
	const reason = "doğrulama 60 sn içinde tamamlanmadı";
	const pdfBytes = new TextEncoder().encode("%PDF-1.7\nmixed\n%%EOF\n");
	const runBrowser: BrowserFetcher = async (url) => {
		if (url === goodUrl) {
			return {
				ok: true,
				kind: "pdf",
				bytes: pdfBytes,
				status: 200,
				finalUrl: goodUrl,
				contentType: "application/pdf",
				challengePassed: true,
			};
		}
		return { ok: false, reason, challengeDetected: true };
	};
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	let tempPath: string | undefined;
	try {
		const res = await run(
			makeEvent([
				{ url: goodUrl, title: "Good", content: "", error: "PDF extraction failed: Invalid PDF structure." },
				{ url: badUrl, title: "Bad", content: "", error: "PDF extraction failed: Invalid PDF structure." },
			]),
		);

		assert.ok(res);
		assert.equal(res.isError, false);
		assert.equal(res.details!.successful, 1);
		const urlErrors = res.details?.urlErrors;
		assert.ok(Array.isArray(urlErrors), "details.urlErrors must be an array");
		assert.deepEqual(urlErrors, [null, res.structuredContent!.urls[1]!.error]);
		assert.equal(urlErrors[0], null);
		assert.match(String(urlErrors[1]), new RegExp(reason, "u"));
		assert.equal(res.structuredContent!.urls[0]!.error, null);
		assert.ok(textOf(res).includes(`- ${badUrl}: Error - `), "text must list the failed URL with its error");

		const pathMatch = /PDF indirildi \([^)]*\): (.+?)(?:\r?\n|$)/u.exec(res.structuredContent!.urls[0]!.content);
		assert.ok(pathMatch);
		tempPath = pathMatch[1]!.trim();
	} finally {
		if (tempPath) rmSync(tempPath, { force: true });
	}
});

test("browser PDF success with a metadata final URL is rejected as SSRF without keeping a temp file", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/redirect.pdf";
	const privateFinalUrl = "http://169.254.169.254/latest/meta-data/";
	const before = pdfFiles();
	const runBrowser: BrowserFetcher = async () => ({
		ok: true,
		kind: "pdf",
		bytes: new TextEncoder().encode("%PDF-1.4\nssrf\n%%EOF\n"),
		status: 200,
		finalUrl: privateFinalUrl,
		contentType: "application/pdf",
		challengePassed: true,
	});
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	const res = await run(
		makeEvent([{ url, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]),
	);

	assert.ok(res);
	assert.equal(res.isError, true);
	const entry = res.structuredContent!.urls[0]!;
	assert.match(entry.error ?? "", /SSRF/u);
	assert.equal(entry.content, "");
	assert.deepEqual(pdfFiles(), before, "post-browser SSRF must not keep a temp PDF");
});

test("a DergiPark download/article-file HTTP 403 fails fast without invoking the browser; HTTP 406 uses opt-in browser", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://dergipark.org.tr/en/download/article-file/4523692";
	const pdfText = "%PDF-1.5\nDergiPark article\n%%EOF\n";
	let browserCalls = 0;
	const runBrowser: BrowserFetcher = async (requestedUrl) => {
		browserCalls += 1;
		assert.equal(requestedUrl, url);
		return {
			ok: true,
			kind: "pdf",
			bytes: new TextEncoder().encode(pdfText),
			status: 200,
			finalUrl: url,
			contentType: "application/pdf",
			challengePassed: false,
		};
	};
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	const blocked = await run(
		makeEvent([{ url, title: "", content: "", error: "HTTP 403: Forbidden", status: 403 }]),
	);
	assert.equal(browserCalls, 0, "HTTP 403 must never launch Chrome");
	assert.ok(blocked);
	assert.equal(blocked.isError, true);
	assert.match(blocked.structuredContent!.urls[0]!.error ?? "", /Sayfa WAF\/CAPTCHA\/403 koruması arkasında; doğrulama atlanmadı, gerekirse tarayıcınızda doğrudan açın/u);

	let tempPath: string | undefined;
	try {
		const res = await run(
			makeEvent([{ url, title: "", content: "", error: "HTTP 406: Not Acceptable", status: 406 }]),
		);

		assert.equal(browserCalls, 1);
		assert.ok(res, "a benign document-looking HTTP 406 URL may use opt-in browser fallback");
		assert.equal(res.isError, false);
		const entry = res.structuredContent!.urls[0]!;
		assert.equal(entry.error, null);
		assert.equal(entry.mimeType, "application/pdf");
		assert.match(entry.content, /PDF indirildi \(%PDF- doğrulandı/u);
		assert.deepEqual(res.details!.urlErrors, [null]);
		assert.equal(res.details!.successful, 1);

		const pathMatch = /PDF indirildi \([^)]*\): (.+?)(?:\r?\n|$)/u.exec(entry.content);
		assert.ok(pathMatch);
		tempPath = pathMatch[1]!.trim();
		assert.ok(readFileSync(tempPath, "utf8").startsWith("%PDF-"));
	} finally {
		if (tempPath) rmSync(tempPath, { force: true });
	}
});

test("a DergiPark download/article-file 406 browser challenge detection returns an honest fail-fast error", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://dergipark.org.tr/en/download/article-file/4523692";
	const reason = "ilk yüklemede WAF doğrulaması algılandı";
	const runBrowser: BrowserFetcher = async () => ({ ok: false, reason, challengeDetected: true });
	const run = createFallbackHarness({ runBrowser, fetchApi: NO_API });

	const res = await run(makeEvent([{ url, title: "", content: "", error: "HTTP 406: Not Acceptable", status: 406 }]));

	assert.ok(res, "the browser failure must still mutate the entry instead of returning undefined");
	assert.equal(res.isError, true);
	const entry = res.structuredContent!.urls[0]!;
	assert.ok((entry.error ?? "").includes(reason), `error must name the browser failure: ${entry.error}`);
	assert.match(entry.error ?? "", /Tarayıcı yedeği/u);
	assert.equal(entry.content, "");
	assert.deepEqual(res.details!.urlErrors, [entry.error]);
});

test("without runBrowser the WAF path returns an honest fail-fast error promptly", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://blocked.example.org/article";
	const challengeHtml =
		"<!doctype html><html><head><title>Just a moment...</title></head><body><div class=\"cf-turnstile\"></div><script src=\"https://challenges.cloudflare.com/turnstile/v0/api.js\"></script></body></html>";
	const run = createFallbackHarness({ fetchApi: NO_API });

	const res = await run(makeEvent([{ url, title: "", content: challengeHtml, error: "HTTP 403: Forbidden", status: 403 }]));

	assert.ok(res, "the WAF path must report an error");
	assert.equal(res.isError, true);
	const entry = res.structuredContent!.urls[0]!;
	assert.match(entry.error ?? "", /WAF\/CAPTCHA\/403/u);
	assert.match(entry.error ?? "", /doğrulama atlanmadı/u);
	assert.match(entry.error ?? "", /tarayıcınızda doğrudan açın/u);
	assert.equal(entry.content, "");
});

const LONG_ARTICLE_PARAGRAPH =
	"This peer-reviewed benchmark evaluates deterministic retrieval accuracy, latency percentiles, calibration curves, and error bounds across five independent corpora with reproducible experimental configurations.";

const OPENALEX_OK_JSON = JSON.stringify({
	display_name: "Should Not Be Queried On SSRF",
	publication_year: 2025,
	doi: "https://doi.org/10.1002/asi.24542",
	authorships: [{ author: { display_name: "Test Author" } }],
	abstract_inverted_index: { Blocked: [0] },
});

const PLAIN_THEME = {
	fg: (_token: string, str: string) => str,
	bg: (_token: string, str: string) => str,
	bold: (str: string) => str,
	getBgAnsi: () => "",
} as unknown as Theme;

test("browser HTML redirect to private finalUrl fails closed as SSRF without querying academic APIs", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://onlinelibrary.wiley.com/doi/pdf/10.1002/asi.24542";
	let browserRan = false;
	const postBrowserUrls: string[] = [];
	const runBrowser: BrowserFetcher = async () => {
		browserRan = true;
		return {
			ok: true,
			kind: "html",
			html: `<html><body><article><p>${LONG_ARTICLE_PARAGRAPH}</p><p>${LONG_ARTICLE_PARAGRAPH}</p></article></body></html>`,
			status: 200,
			finalUrl: "http://169.254.169.254/latest/meta-data/",
			contentType: "text/html",
			challengePassed: true,
		};
	};
	const run = createFallbackHarness({
		runBrowser,
		fetchApi: async (input) => {
			if (browserRan) postBrowserUrls.push(String(input));
			return new Response(OPENALEX_OK_JSON, { status: 200, headers: { "content-type": "application/json" } });
		},
	});

	const res = await run(makeEvent([{ url, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]));
	assert.ok(res);
	assert.equal(browserRan, true);
	assert.equal(res.isError, true);
	assert.deepEqual(postBrowserUrls, [], "HTML post-browser SSRF must not fall through to academic APIs");
	const entry = res.structuredContent!.urls[0]!;
	assert.match(entry.error ?? "", /SSRF/u);
	assert.equal(entry.content, "");
});

test("browser PDF SSRF failure fails closed and does not fall through to academic APIs", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://onlinelibrary.wiley.com/doi/pdf/10.1002/asi.24542";
	const before = pdfFiles();
	let browserRan = false;
	const postBrowserUrls: string[] = [];
	const runBrowser: BrowserFetcher = async () => {
		browserRan = true;
		return {
			ok: true,
			kind: "pdf",
			bytes: new TextEncoder().encode("%PDF-1.4\nssrf\n%%EOF\n"),
			status: 200,
			finalUrl: "http://127.0.0.1:8080/internal.pdf",
			contentType: "application/pdf",
			challengePassed: false,
		};
	};
	const run = createFallbackHarness({
		runBrowser,
		fetchApi: async (input) => {
			if (browserRan) postBrowserUrls.push(String(input));
			return new Response(OPENALEX_OK_JSON, { status: 200, headers: { "content-type": "application/json" } });
		},
	});

	const res = await run(
		makeEvent([{ url, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]),
	);
	assert.ok(res);
	assert.equal(browserRan, true);
	assert.equal(res.isError, true);
	assert.deepEqual(postBrowserUrls, [], "PDF post-browser SSRF must not fall through to academic APIs");
	const entry = res.structuredContent!.urls[0]!;
	assert.match(entry.error ?? "", /SSRF/u);
	assert.equal(entry.content, "");
	assert.deepEqual(pdfFiles(), before);
});

test("browser HTML rejects non-2xx responses and stays compatible when status is omitted", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/paper.pdf";
	const cleanHtml = `<!doctype html><html><head><title>Notice</title></head><body><article><p>${LONG_ARTICLE_PARAGRAPH}</p><p>${LONG_ARTICLE_PARAGRAPH}</p></article></body></html>`;

	for (const badStatus of [403, 500]) {
		const run = createFallbackHarness({
			fetchApi: NO_API,
			runBrowser: async () => ({
				ok: true,
				kind: "html",
				html: cleanHtml,
				status: badStatus,
				finalUrl: url,
				contentType: "text/html",
				challengePassed: false,
			}),
		});
		const res = await run(makeEvent([{ url, title: "", content: "", error: "Page appears to be JavaScript-rendered" }]));
		assert.ok(res);
		assert.equal(res.isError, true, `HTTP ${badStatus} HTML must be rejected`);
		const entry = res.structuredContent!.urls[0]!;
		assert.match(entry.error ?? "", new RegExp(`HTTP ${badStatus}`, "u"));
		assert.equal(entry.content, "");
	}

	const runOmittedStatus = createFallbackHarness({
		fetchApi: NO_API,
		runBrowser: async () =>
			({
				ok: true,
				kind: "html",
				html: cleanHtml,
				finalUrl: url,
				contentType: "text/html",
				challengePassed: false,
			}) as unknown as BrowserFetchOutcome,
	});
	const okRes = await runOmittedStatus(makeEvent([{ url, title: "", content: "", error: "Page appears to be JavaScript-rendered" }]));
	assert.ok(okRes);
	assert.equal(okRes.isError, false);
	const okEntry = okRes.structuredContent!.urls[0]!;
	assert.equal(okEntry.error, null);
	assert.doesNotMatch(okEntry.provenance?.note ?? "", /duvarı.*geçildi/u);
});

test("browser HTML runs WAF detection on raw HTML markers stripped from Markdown", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/doc.pdf";
	const cases = [
		`<!doctype html><html><head><title>Just a moment...</title></head><body><article><p>${LONG_ARTICLE_PARAGRAPH}</p><p>${LONG_ARTICLE_PARAGRAPH}</p></article></body></html>`,
		`<!doctype html><html><head><title>Article</title></head><body><article><p>${LONG_ARTICLE_PARAGRAPH}</p><p>${LONG_ARTICLE_PARAGRAPH}</p><iframe src="https://challenges.cloudflare.com/turnstile/v0/api"></iframe></article></body></html>`,
	];
	for (const html of cases) {
		const run = createFallbackHarness({
			fetchApi: NO_API,
			runBrowser: async () => ({
				ok: true,
				kind: "html",
				html,
				status: 200,
				finalUrl: url,
				contentType: "text/html",
				challengePassed: false,
			}),
		});
		const res = await run(makeEvent([{ url, title: "", content: "", error: "Page appears to be JavaScript-rendered" }]));
		assert.ok(res);
		assert.equal(res.isError, true);
		const entry = res.structuredContent!.urls[0]!;
		assert.match(entry.error ?? "", /WAF\/CAPTCHA|Turnstile/u);
		assert.equal(entry.content, "");
	}
});

test("challengePassed=false PDF provenance avoids claiming a challenge wall was passed", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const url = "https://protected.example.org/plain.pdf";
	const run = createFallbackHarness({
		fetchApi: NO_API,
		runBrowser: async () => ({
			ok: true,
			kind: "pdf",
			bytes: new TextEncoder().encode("%PDF-1.4\nplain\n%%EOF\n"),
			status: 200,
			finalUrl: url,
			contentType: "application/pdf",
			challengePassed: false,
		}),
	});
	let tempPath: string | undefined;
	try {
		const res = await run(makeEvent([{ url, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]));
		assert.ok(res);
		const entry = res.structuredContent!.urls[0]!;
		assert.equal(entry.error, null);
		assert.match(entry.provenance?.note ?? "", /Chrome/u);
		assert.doesNotMatch(entry.provenance?.note ?? "", /duvarı.*geçildi/u);
		tempPath = /PDF indirildi \([^)]*\): (.+?)(?:\r?\n|$)/u.exec(entry.content)?.[1]?.trim();
	} finally {
		if (tempPath) rmSync(tempPath, { force: true });
	}
});

test("options.readEnv is passed to fetchBrowserEnabled while preserving NODE_TEST_CONTEXT guard", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const seen: string[] = [];
	const run = createFallbackHarness({
		fetchApi: NO_API,
		readEnv: (key) => {
			seen.push(key);
			if (key === "NODE_TEST_CONTEXT") return "";
			if (key === "KATIP_FETCH_BROWSER") return "0";
			return undefined;
		},
	});
	const res = await run(makeEvent([{ url: "https://protected.example.org/a.pdf", title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]));
	assert.equal(res, undefined);
	assert.ok(seen.includes("KATIP_FETCH_BROWSER"));

	const runDefaultGuard = createFallbackHarness({ fetchApi: NO_API, readEnv: () => undefined });
	const guarded = await runDefaultGuard(makeEvent([{ url: "https://protected.example.org/a.pdf", title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }]));
	assert.equal(guarded, undefined);
});

test("shouldTryBrowserFallback blocks WAF/CAPTCHA/403 and allows only benign non-gated fallbacks", () => {
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/x.pdf", wafReason: "Turnstile", enabled: false }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/x.pdf", wafReason: "Turnstile", previousError: "HTTP 404: Not Found", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/x.pdf", previousError: "Blocked internal address 127.0.0.1", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", wafReason: "Turnstile", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "Blocked by Cloudflare", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "Client Challenge", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "reCAPTCHA challenge", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "hCaptcha verification", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/download/42", previousError: "HTTP 403: Forbidden", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/blog/post", previousError: "HTTP 403: Forbidden", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "PDF extraction failed", enabled: true }), true);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/article", previousError: "Page appears to be JavaScript-rendered", enabled: true }), true);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/download/42", previousError: "HTTP 406: Not Acceptable", enabled: true }), true);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/blog/post", previousError: "HTTP 406: Not Acceptable", enabled: true }), false);
	assert.equal(shouldTryBrowserFallback({ url: "https://a.example/x.pdf", enabled: true }), false);
});

test("fetchPdfByMagicBytes strips Cookie headers case-insensitively on cross-origin and HTTPS->HTTP redirects", { timeout: OFFSCREEN_API_TIMEOUT }, async () => {
	const pdfBytes = new TextEncoder().encode("%PDF-1.4\nok\n%%EOF\n");
	const validateUrl = (u: string) => validateFallbackUrl(u, PUBLIC_LOOKUP);

	const runRedirect = async (startUrl: string, targetUrl: string, cookieScopeHost?: string) => {
		const captured: Record<string, string>[] = [];
		const fetchApi: typeof fetch = async (_input, init) => {
			const raw = (init?.headers ?? {}) as Record<string, string>;
			captured.push({ ...raw });
			if (captured.length === 1) return new Response(null, { status: 302, headers: { location: targetUrl } });
			return new Response(pdfBytes, { status: 200, headers: { "content-type": "application/pdf" } });
		};
		const res = await fetchPdfByMagicBytes(startUrl, {
			fetchApi,
			userAgent: "KatipTest/1.0",
			timeoutMs: 2_000,
			validateUrl,
			headers: { Cookie: "cf_clearance=secret", COOKIE: "extra=1" },
			cookieScopeHost,
		});
		assert.equal(res.ok, true);
		return captured;
	};

	const hasAnyCookie = (hdrs: Record<string, string>) => Object.keys(hdrs).some((k) => k.toLowerCase() === "cookie");

	const sameOrigin = await runRedirect("https://a.example.org/1.pdf", "https://a.example.org/2.pdf", "a.example.org");
	assert.equal(hasAnyCookie(sameOrigin[0]!), true);
	assert.equal(hasAnyCookie(sameOrigin[1]!), true);

	const crossOrigin = await runRedirect("https://a.example.org/1.pdf", "https://b.example.org/2.pdf", "a.example.org");
	assert.equal(hasAnyCookie(crossOrigin[0]!), true);
	assert.equal(hasAnyCookie(crossOrigin[1]!), false);
	assert.equal(crossOrigin[1]!["user-agent"], "KatipTest/1.0");

	const crossPort = await runRedirect("https://a.example.org/1.pdf", "https://a.example.org:8443/2.pdf", "a.example.org");
	assert.equal(hasAnyCookie(crossPort[1]!), false);

	const downgrade = await runRedirect("HTTPS://a.example.org/1.pdf", "http://a.example.org/2.pdf", "a.example.org");
	assert.equal(hasAnyCookie(downgrade[0]!), true);
	assert.equal(hasAnyCookie(downgrade[1]!), false);
});

test("web-doc-tool-renderers stops text fallback at ---, suppresses failure when failed=0, and preserves URL indices", () => {
	const renderer = createWebDocToolRenderer("fetch_content");
	const render = (details: Record<string, unknown>, text: string, expanded = false): string =>
		renderer
			.renderResult!(
				{ content: [{ type: "text", text }], details } as never,
				{ expanded, isPartial: false },
				PLAIN_THEME,
				{ args: {}, isError: false, outputPad: 0 } as never,
			)
			.render(120)
			.join("\n");

	const bodyBulletText = [
		"## Fetched URLs",
		"",
		"- Ok Page (120 chars)",
		"- Missing Page (0 chars)",
		"",
		"---",
		"",
		"## Ok Page",
		"",
		"- https://fake.example/body: Error - body markdown must not parse",
	].join("\n");
	const partialOut = render(
		{ urlCount: 2, successful: 1, urls: ["https://ok.example/a", "https://miss.example/b"] },
		bodyBulletText,
	);
	assert.doesNotMatch(partialOut, /body markdown must not parse/u);
	assert.doesNotMatch(partialOut, /fake\.example/u);

	const allOkOut = render(
		{
			urlCount: 2,
			successful: 2,
			urls: ["https://ok.example/a", "https://ok.example/b"],
			urlErrors: ["stale error", null],
		},
		"## Fetched URLs\n\n- https://ok.example/a: Error - stale header error\n\n---\n",
	);
	assert.doesNotMatch(allOkOut, /⤷/u);
	assert.doesNotMatch(allOkOut, /stale error/u);

	const alignedOut = render(
		{
			urlCount: 2,
			successful: 1,
			urls: [null, "https://second.example/fail.pdf"],
			urlErrors: [null, "HTTP 403 blocked"],
		},
		"## Fetched URLs\n\n---\n",
	);
	assert.match(alignedOut, /second\.example\/fail\.pdf: HTTP 403 blocked/u);
});
