import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	detectWafOrCaptcha,
	extractAcademicIdentifier,
	htmlToReadableMarkdown,
	registerWebFetchFallback,
	resetScraplingProbeCacheForTests,
	validateFallbackUrl,
	type DnsLookupFn,
	type ScraplingFetchResponse,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import { ensureLaunchWebSearchConfig } from "../src/pi/launch.js";
import {
	formatScraplingDoctorLine,
	KATIP_RECOMMENDED_FETCH_USER_AGENT,
	probeScraplingRuntime,
	SCRAPLING_INSTALL_HINT,
} from "../src/pi/web-access.js";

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
		{ lookup: PUBLIC_LOOKUP, ...options },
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
		toolCallId: "call-w3",
		toolName: "fetch_content",
		input: { urls: urls.map((u) => u.url), ...input },
		content: [{ type: "text", text: "raw" }],
		structuredContent: { responseId: "resp-1", urls },
		details: { urls: urls.map((u) => u.url), urlCount: urls.length, successful: 0, responseId: "resp-1" },
		isError: urls.every((u) => Boolean(u.error)),
	};
}

test("validateFallbackUrl blocks localhost, loopback, private, link-local, metadata, IPv6 ULA and non-HTTP schemes", async () => {
	const blockedUrls = [
		"http://127.0.0.1:8787/local.md",
		"http://localhost:3000/api",
		"http://sub.localhost/test",
		"http://10.0.0.1/internal",
		"http://172.16.5.4/internal",
		"http://192.168.1.10/router",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]/loopback",
		"http://[fc00::1]/ula",
		"http://[::ffff:127.0.0.1]/mapped",
		"file:///etc/passwd",
		"ftp://example.com/file.pdf",
	];
	for (const url of blockedUrls) {
		const verdict = await validateFallbackUrl(url, PUBLIC_LOOKUP);
		assert.equal(verdict.ok, false, `expected ${url} to be blocked`);
	}

	const dnsRebind = await validateFallbackUrl("https://rebind.example.com/paper", async () => [
		{ address: "169.254.169.254", family: 4 },
	]);
	assert.equal(dnsRebind.ok, false);

	const allowed = await validateFallbackUrl("https://link.springer.com/article/10.1007/s10462-022-10246-w", PUBLIC_LOOKUP);
	assert.equal(allowed.ok, true);
});

test("hook skips SSRF errors, 404/410, policy errors, non-readable modes, PDF stubs, and PubMed URLs", async () => {
	let scraplingCalls = 0;
	let apiCalls = 0;
	const run = createFallbackHarness({
		runScrapling: async () => {
			scraplingCalls += 1;
			return { ok: false };
		},
		fetchApi: (async () => {
			apiCalls += 1;
			return new Response("{}", { status: 404 });
		}) as typeof fetch,
	});

	const skipCases: Array<{ entry: FetchEntry; input?: Record<string, unknown> }> = [
		{ entry: { url: "http://127.0.0.1:8787/doc.md", title: "", content: "", error: "Blocked internal address for 127.0.0.1" } },
		{ entry: { url: "https://example.org/missing", title: "", content: "", error: "HTTP 404: Not Found", status: 404 } },
		{ entry: { url: "https://example.org/gone", title: "", content: "", error: "HTTP 410: Gone", status: 410 } },
		{ entry: { url: "https://blocked.example.org/p", title: "", content: "", error: "Blocked hostname by fetch_content domain policy: blocked.example.org" } },
		{ entry: { url: "https://example.org/paper.pdf", title: "Paper", content: "PDF extracted to C:\\Temp\\pi-web-pdf\\sec26.md", error: null } },
		{ entry: { url: "https://pubmed.ncbi.nlm.nih.gov/37000000/", title: "PubMed", content: "PubMed kaydı — özet", error: null, contentScope: "abstract" } },
		{ entry: { url: "https://link.springer.com/article/10.1007/s10462-022-10246-w", title: "", content: "", error: "HTTP 403: Forbidden" }, input: { mode: "extract" } },
		{ entry: { url: "https://link.springer.com/article/10.1007/s10462-022-10246-w", title: "Answer", content: "Kısa ve hatasız yanıt.", error: null }, input: { mode: "answer" } },
	];

	for (const item of skipCases) {
		const res = await run(makeEvent([item.entry], item.input));
		assert.equal(res, undefined, `must not intercept ${item.entry.url}`);
	}
	assert.equal(scraplingCalls, 0);
	assert.equal(apiCalls, 0);

	// BUG-DEEP-10: mode="answer" errors do invoke fallback recovery; HTTP 403 skips Scrapling and goes straight to academic APIs.
	await run(
		makeEvent(
			[{ url: "https://link.springer.com/article/10.1007/s10462-022-10246-w", title: "", content: "", error: "HTTP 403: Forbidden" }],
			{ mode: "answer" },
		),
	);
	assert.equal(scraplingCalls, 0);
	assert.ok(apiCalls >= 1);

	await run(
		makeEvent(
			[{ url: "https://link.springer.com/article/10.1007/s10462-022-10246-w", title: "", content: "", error: "Extracted content appears incomplete" }],
			{ mode: "answer" },
		),
	);
	assert.equal(scraplingCalls, 1);
});

test("post-redirect SSRF check rejects private redirect target and deletes temp PDF", async () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-w3-ssrf-"));
	const tempPdf = join(dir, "leak.pdf");
	writeFileSync(tempPdf, "%PDF-1.4 fake", "utf8");
	try {
		const run = createFallbackHarness({
			runScrapling: async () => ({
				ok: true,
				status: 200,
				finalUrl: "http://169.254.169.254/latest/meta-data/",
				contentType: "application/pdf",
				body: "",
				tempPdfPath: tempPdf,
			}),
		});
		const res = await run(
			makeEvent([
				{ url: "https://attacker.example.org/redirect", title: "", content: "", error: "Extracted content appears incomplete", status: 200 },
			]),
		);
		assert.ok(res);
		assert.equal(res.isError, true);
		assert.match(res.structuredContent!.urls[0]!.error ?? "", /SSRF engeli/u);
		assert.equal(existsSync(tempPdf), false, "temp PDF from SSRF redirect must be deleted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Tier 1 Scrapling repairs incomplete non-gated SpringerLink HTML into clean readable Markdown", async () => {
	const springerHtml = `
		<!doctype html>
		<html>
			<head><title>A Survey of Deep Learning in Security | SpringerLink</title></head>
			<body>
				<nav>Skip to main content</nav>
				<article>
					<h1>A Survey of Deep Learning in Security</h1>
					<p>This peer-reviewed article examines detection models, evaluation benchmarks, and adversarial robustness across modern intrusion detection systems in extensive experimental detail.</p>
					<h2>Methodology</h2>
					<p>We evaluate twelve architectures across five public datasets with reproducible splits and report precision, recall, and false-positive rates at operational thresholds.</p>
					<ul>
						<li>Dataset coverage includes enterprise logs and cloud telemetry.</li>
						<li>Open-source reference code is archived at <a href="https://example.org/repo">GitHub Mirror</a>.</li>
					</ul>
				</article>
				<footer>Copyright Springer</footer>
			</body>
		</html>
	`;
	let calledUrl = "";
	const run = createFallbackHarness({
		runScrapling: async (url) => {
			calledUrl = url;
			return {
				ok: true,
				status: 200,
				finalUrl: url,
				contentType: "text/html; charset=utf-8",
				cfMitigated: "",
				body: springerHtml,
			};
		},
	});

	const target = "https://link.springer.com/article/10.1007/s10462-022-10246-w";
	const res = await run(
		makeEvent([
			{ url: target, title: "Incomplete", content: "Loading content...", error: "Extracted content appears incomplete", status: 200 },
		]),
	);

	assert.equal(calledUrl, target);
	assert.ok(res);
	assert.equal(res.isError, false);
	const entry = res.structuredContent!.urls[0]!;
	assert.equal(entry.error, null);
	assert.equal(entry.title, "A Survey of Deep Learning in Security | SpringerLink");
	assert.match(entry.content, /# A Survey of Deep Learning in Security/);
	assert.match(entry.content, /## Methodology/);
	assert.match(entry.content, /\[GitHub Mirror\]\(https:\/\/example\.org\/repo\)/);
	assert.doesNotMatch(entry.content, /Skip to main content/);
	assert.equal(entry.contentScope, undefined, "clean full HTML is not downgraded to abstract");
	assert.equal(res.details?.successful, 1);
	assert.equal(res.details?.responseId, undefined);
});

test("Tier 1 detects WAF/CAPTCHA signatures immediately (zero retries) and falls through to Tier 2 or honest error", async () => {
	assert.match(detectWafOrCaptcha({ status: 403, cfMitigated: "challenge", body: "Just a moment..." }) ?? "", /Cloudflare/i);
	assert.match(detectWafOrCaptcha({ status: 403, body: '<script src="/page?bm-verify=AAQ"></script>' }) ?? "", /Akamai/i);
	assert.match(detectWafOrCaptcha({ status: 202, body: "<html><head><script src='challenge.js'></script></head><body></body></html>" }) ?? "", /HTTP 202/i);
	assert.match(detectWafOrCaptcha({ status: 200, body: "<html><title>Client Challenge</title><body>Please wait</body></html>" }) ?? "", /Client Challenge/i);
	assert.match(detectWafOrCaptcha({ status: 200, body: '<div class="g-recaptcha"></div>' }) ?? "", /reCAPTCHA/i);

	// Non-academic site behind Cloudflare Turnstile -> 1 Scrapling call, zero retries, honest WAF error
	let attempts = 0;
	const run = createFallbackHarness({
		runScrapling: async (url): Promise<ScraplingFetchResponse> => {
			attempts += 1;
			return {
				ok: true,
				status: 403,
				finalUrl: url,
				contentType: "text/html",
				cfMitigated: "challenge",
				body: "<html><title>Just a moment...</title></html>",
			};
		},
		fetchApi: (async () => new Response("{}", { status: 404 })) as typeof fetch,
	});

	const res = await run(
		makeEvent([{ url: "https://protected-blog.example.com/post", title: "", content: "", error: "Extracted content appears incomplete", status: 200 }]),
	);
	assert.equal(attempts, 1, "must stop HTTP immediately on WAF/CAPTCHA");
	assert.ok(res);
	assert.equal(res.isError, true);
	assert.match(res.structuredContent!.urls[0]!.error ?? "", /WAF\/CAPTCHA\/403 koruması arkasında/u);
	assert.match(res.structuredContent!.urls[0]!.error ?? "", /doğrulama atlanmadı/u);
	assert.match(res.structuredContent!.urls[0]!.error ?? "", /tarayıcınızda doğrudan açın/u);
});

test("extractAcademicIdentifier parses DOI, SSRN, IEEE, ACM, Wiley, Springer and ScienceDirect PII URLs", () => {
	assert.deepEqual(extractAcademicIdentifier("https://dl.acm.org/doi/10.1145/3576915.3623192"), {
		kind: "doi",
		doi: "10.1145/3576915.3623192",
	});
	assert.deepEqual(extractAcademicIdentifier("https://onlinelibrary.wiley.com/doi/full/10.1002/asi.24542"), {
		kind: "doi",
		doi: "10.1002/asi.24542",
	});
	assert.deepEqual(extractAcademicIdentifier("https://papers.ssrn.com/sol3/papers.cfm?abstract_id=6823718"), {
		kind: "ssrn",
		id: "6823718",
		inferredDoi: "10.2139/ssrn.6823718",
	});
	assert.deepEqual(extractAcademicIdentifier("https://ieeexplore.ieee.org/document/9356353"), {
		kind: "ieee",
		id: "9356353",
	});
	assert.deepEqual(extractAcademicIdentifier("https://www.sciencedirect.com/science/article/pii/S0167404823002511"), {
		kind: "pii",
		id: "S0167404823002511",
	});
});

test("Tier 2 Academic API fallback repairs WAF-gated SSRN, IEEE, ACM and ScienceDirect URLs with honest abstract + OA PDF", async () => {
	const requestedUrls: string[] = [];
	const mockFetch = (async (input: string | URL | Request) => {
		const url = String(input);
		requestedUrls.push(url);
		if (url.startsWith("https://api.openalex.org/works/https://doi.org/10.1145%2F3576915.3623192")) {
			return new Response(
				JSON.stringify({
					display_name: "ACM Security Benchmark Study",
					publication_year: 2024,
					doi: "https://doi.org/10.1145/3576915.3623192",
					authorships: [{ author: { display_name: "Ada Lovelace" } }, { author: { display_name: "Alan Turing" } }],
					primary_location: { source: { display_name: "ACM CCS" } },
					abstract_inverted_index: { Secure: [0], benchmark: [1], "results.": [2] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.startsWith("https://api.unpaywall.org/v2/10.1145%2F3576915.3623192")) {
			return new Response(
				JSON.stringify({
					best_oa_location: { url_for_pdf: "https://arxiv.org/pdf/2401.00001.pdf" },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("ieeexplore.ieee.org%2Fdocument%2F9356353")) {
			return new Response(
				JSON.stringify({
					results: [
						{
							display_name: "IEEE Signal Processing Paper",
							publication_year: 2021,
							doi: "https://doi.org/10.1109/TSP.2021.9356353",
							authorships: [{ author: { display_name: "Claude Shannon" } }],
							primary_location: { source: { display_name: "IEEE TSP" } },
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.startsWith("https://api.crossref.org/works/10.1109%2FTSP.2021.9356353")) {
			return new Response(
				JSON.stringify({
					message: {
						title: ["IEEE Signal Processing Paper"],
						abstract: "<jats:p>Crossref JATS abstract for IEEE paper.</jats:p>",
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("ids.pii:S0167404823002511")) {
			return new Response(
				JSON.stringify({
					results: [
						{
							display_name: "Computers & Security Empirical Audit",
							publication_year: 2023,
							doi: "https://doi.org/10.1016/j.cose.2023.103399",
							authorships: [{ author: { display_name: "Grace Hopper" } }],
							primary_location: { source: { display_name: "Computers & Security" } },
							best_oa_location: { pdf_url: "https://repo.example.edu/cose-2023.pdf" },
							abstract_inverted_index: { Empirical: [0], audit: [1], "abstract.": [2] },
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (url.includes("10.2139%2Fssrn.6823718")) {
			return new Response(
				JSON.stringify({
					display_name: "SSRN Working Paper on Sigma Rules",
					publication_year: 2026,
					doi: "https://doi.org/10.2139/ssrn.6823718",
					authorships: [{ author: { display_name: "Ozan Test" } }],
					primary_location: { source: { display_name: "SSRN Electronic Journal" } },
					abstract_inverted_index: { Sigma: [0], rules: [1], "study.": [2] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response("{}", { status: 404 });
	}) as typeof fetch;

	const run = createFallbackHarness({
		runScrapling: async (url) => ({
			ok: true,
			status: url.includes("ieee") ? 202 : 403,
			finalUrl: url,
			contentType: "text/html",
			cfMitigated: url.includes("ieee") ? "" : "challenge",
			body: url.includes("ieee") ? "<html><body></body></html>" : "<html><title>Just a moment...</title></html>",
		}),
		fetchApi: mockFetch,
		readEnv: (key) => (key === "UNPAYWALL_EMAIL" ? "researcher@example.edu" : undefined),
	});

	const res = await run(
		makeEvent([
			{ url: "https://dl.acm.org/doi/10.1145/3576915.3623192", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 },
			{ url: "https://ieeexplore.ieee.org/document/9356353", title: "", content: "", error: "HTTP 202: Accepted", status: 202 },
			{ url: "https://www.sciencedirect.com/science/article/pii/S0167404823002511", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 },
			{ url: "https://papers.ssrn.com/sol3/papers.cfm?abstract_id=6823718", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 },
		]),
	);

	assert.ok(res);
	assert.equal(res.isError, false);
	assert.equal(res.details?.successful, 4);
	const [acm, ieee, sd, ssrn] = res.structuredContent!.urls;

	assert.equal(acm!.contentScope, "abstract");
	assert.equal(acm!.title, "ACM Security Benchmark Study");
	assert.match(acm!.content, /Secure benchmark results\./);
	assert.match(acm!.content, /Açık Erişim PDF: https:\/\/arxiv\.org\/pdf\/2401\.00001\.pdf/);
	assert.ok(
		acm!.provenance!.endpoints.every((ep) => !ep.includes("researcher@example.edu")),
		"Unpaywall email must be scrubbed from provenance endpoints",
	);

	assert.equal(ieee!.contentScope, "abstract");
	assert.match(ieee!.content, /Crossref JATS abstract for IEEE paper\./);

	assert.equal(sd!.contentScope, "abstract");
	assert.match(sd!.content, /Empirical audit abstract\./);
	assert.match(sd!.content, /https:\/\/repo\.example\.edu\/cose-2023\.pdf/);

	assert.equal(ssrn!.contentScope, "abstract");
	assert.match(ssrn!.content, /Sigma rules study\./);
	assert.ok(requestedUrls.length >= 5);
});

test("graceful no-op when Python/Scrapling is absent (non-academic returns undefined; academic still uses Tier 2)", async () => {
	resetScraplingProbeCacheForTests();
	const runNonAcademic = createFallbackHarness({
		probeScrapling: () => ({ available: false, pythonCommand: null }),
		fetchApi: (async () => new Response("{}", { status: 404 })) as typeof fetch,
	});
	const noOp = await runNonAcademic(
		makeEvent([{ url: "https://random-site.example.org/incomplete", title: "", content: "", error: "Extracted content appears incomplete", status: 200 }]),
	);
	assert.equal(noOp, undefined, "graceful no-op when Scrapling unavailable and non-gated error has no academic match");

	const gated403 = await runNonAcademic(
		makeEvent([{ url: "https://random-site.example.org/403", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 }]),
	);
	assert.ok(gated403, "gated non-academic HTTP 403 fails fast with honest Turkish notice");
	assert.equal(gated403.isError, true);
	assert.match(
		gated403.structuredContent!.urls[0]!.error ?? "",
		/Sayfa WAF\/CAPTCHA\/403 koruması arkasında; doğrulama atlanmadı, gerekirse tarayıcınızda doğrudan açın/u,
	);

	const runAcademic = createFallbackHarness({
		probeScrapling: () => ({ available: false, pythonCommand: null }),
		fetchApi: (async () =>
			new Response(
				JSON.stringify({
					display_name: "Offline Tier 2 Paper Without Python",
					publication_year: 2025,
					doi: "https://doi.org/10.1002/asi.24542",
					authorships: [{ author: { display_name: "Deniz Yilmaz" } }],
					abstract_inverted_index: { Works: [0], without: [1], "python.": [2] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as typeof fetch,
		readEnv: () => undefined,
	});
	const repaired = await runAcademic(
		makeEvent([{ url: "https://onlinelibrary.wiley.com/doi/10.1002/asi.24542", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 }]),
	);
	assert.ok(repaired);
	assert.equal(repaired.isError, false);
	assert.equal(repaired.structuredContent!.urls[0]!.contentScope, "abstract");
	assert.match(repaired.structuredContent!.urls[0]!.content, /Works without python\./);
});

test("ensureLaunchWebSearchConfig seeds web-search.json when missing and never overwrites existing user config", () => {
	const dir = mkdtempSync(join(tmpdir(), "katip-w3-launch-"));
	try {
		const agentDir = join(dir, "agent");
		const configPath = join(agentDir, "web-search.json");
		assert.equal(existsSync(configPath), false);

		const first = ensureLaunchWebSearchConfig(agentDir);
		assert.ok(first);
		assert.equal(first.created, true);
		assert.equal(existsSync(configPath), true);
		const seeded = JSON.parse(readFileSync(configPath, "utf8")) as {
			fetchContent?: { userAgent?: string };
			fetchRouting?: { allowRemoteHostedProviders?: boolean };
		};
		assert.equal(seeded.fetchContent?.userAgent, KATIP_RECOMMENDED_FETCH_USER_AGENT);
		assert.equal(seeded.fetchRouting?.allowRemoteHostedProviders, false);

		// Customize user config and verify subsequent launch never overwrites it
		const custom = JSON.stringify({ searchProvider: "brave", braveApiKey: "$BRAVE_API_KEY", fetchContent: { userAgent: "CustomUA/1.0" } }, null, 2) + "\n";
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(configPath, custom, "utf8");

		const second = ensureLaunchWebSearchConfig(agentDir);
		assert.ok(second);
		assert.equal(second.created, false);
		assert.equal(readFileSync(configPath, "utf8"), custom);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("probeScraplingRuntime and formatScraplingDoctorLine report optional status non-blockingly", () => {
	const installed = probeScraplingRuntime({
		candidates: ["python"],
		runProbe: () => ({ ok: true, stdout: "[]" }),
	});
	assert.equal(installed.available, true);
	assert.equal(installed.pythonCommand, "python");
	assert.match(formatScraplingDoctorLine(installed), /hazır/u);

	const missing = probeScraplingRuntime({
		candidates: ["python"],
		runProbe: () => ({ ok: true, stdout: '["scrapling", "curl_cffi"]' }),
	});
	assert.equal(missing.available, false);
	assert.deepEqual(missing.missingPackages, ["scrapling", "curl_cffi"]);
	assert.match(formatScraplingDoctorLine(missing), new RegExp(SCRAPLING_INSTALL_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

	const htmlSample = htmlToReadableMarkdown("<html><head><title>T &amp; A</title></head><body><main><p>Hello &mdash; world</p></main></body></html>", "Fallback");
	assert.equal(htmlSample.title, "T & A");
	assert.equal(htmlSample.markdown, "Hello — world");
});
