import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runWithAdapterSignal } from "../extensions/research-tools/databases/adapter-signal.js";
import { findHtmlHeadEnd, mapWithConcurrency, reconstructInvertedAbstract } from "../extensions/research-tools/databases/database-utils.js";
import {
	closeFetchBrowserIfLoaded,
	registerWebFetchFallback,
	setBrowserModuleLoaderForTests,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import { searchCitedBy } from "../extensions/research-tools/databases/science-database-cited-by.js";
import { parseDergiParkArticle } from "../extensions/research-tools/databases/science-database-dergipark.js";
import { searchEric, setEricTransportForTests } from "../extensions/research-tools/databases/science-database-eric.js";
import { searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { dbFetch, fetchSemanticScholar } from "../extensions/research-tools/databases/science-database-http.js";
import { checkIntegrity } from "../extensions/research-tools/databases/science-database-integrity.js";
import { mergeSourceResults } from "../extensions/research-tools/databases/science-database-merge.js";
import { searchOpenAire, setOpenAireTransportForTests } from "../extensions/research-tools/databases/science-database-openaire.js";
import { searchOpenCitations } from "../extensions/research-tools/databases/science-database-opencitations.js";
import {
	copyrightFromPubmedXml,
	copyrightOnlyFromPubmedXml,
	parseFullTextXml,
	parseJatsPermissionsXml,
	parsePubmedArticles,
} from "../extensions/research-tools/databases/science-database-pubmed-parsers.js";
import { parseCards } from "../extensions/research-tools/databases/science-database-yoktez.js";
import { searchZenodo } from "../extensions/research-tools/databases/science-database-zenodo.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";

async function withLoopbackServer(
	handler: http.RequestListener,
	run: (baseUrl: string) => Promise<void>,
): Promise<void> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	try {
		await run(`http://127.0.0.1:${addr.port}`);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

async function withEnv(patch: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const prev = new Map<string, string | undefined>();
	for (const key of Object.keys(patch)) {
		prev.set(key, process.env[key]);
		if (patch[key] === undefined) delete process.env[key];
		else process.env[key] = patch[key];
	}
	try {
		await run();
	} finally {
		for (const [key, val] of prev.entries()) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
	}
}

async function withMockFetch(impl: typeof fetch, run: () => Promise<void>): Promise<void> {
	const orig = globalThis.fetch;
	globalThis.fetch = impl;
	try {
		await run();
	} finally {
		globalThis.fetch = orig;
	}
}

describe("v1.0.0 database bugfixes (BUG-DB-1..16)", () => {
	it("BUG-DB-1 & BUG-DB-7: dbFetch supports native Request, uses pooled undici on native fetch, and respects pre-import fetch wrapper", async () => {
		await withLoopbackServer((req, res) => {
			if (req.url === "/slow") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200);
						res.end("late");
					}
				}, 400);
				res.on("close", () => clearTimeout(timer));
				return;
			}
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					method: req.method,
					header: req.headers["x-custom"],
					body: Buffer.concat(chunks).toString("utf8"),
				}));
			});
		}, async (baseUrl) => {
			// Verify pooled undici fast path is STILL active on unmodified native fetch
			// (undici v8 returns its own Response class distinct from globalThis.Response).
			const pooledRes = await dbFetch(`${baseUrl}/echo`);
			assert.equal(pooledRes.status, 200);
			assert.equal(pooledRes instanceof globalThis.Response, false);
			await pooledRes.body?.cancel();

			// Native globalThis.Request input must NOT throw "[object Request]" invalid URL TypeError.
			const req = new Request(`${baseUrl}/echo`, {
				method: "POST",
				headers: { "x-custom": "katip", "content-type": "text/plain" },
				body: "hello-request",
			});
			const reqRes = await dbFetch(req);
			const payload = await reqRes.json() as { method: string; header: string; body: string };
			assert.deepEqual(payload, { method: "POST", header: "katip", body: "hello-request" });

			// Aborted Request.signal must abort.
			const ac = new AbortController();
			const abortedReq = new Request(`${baseUrl}/slow`, { signal: ac.signal });
			ac.abort(new Error("req-aborted"));
			await assert.rejects(() => dbFetch(abortedReq), /req-aborted/);

			// Pre-import named `async function fetch` monkey-patch must be invoked instead of bypassed.
			const origFetch = globalThis.fetch;
			let intercepted = false;
			async function fetch(): Promise<Response> {
				intercepted = true;
				return new Response(JSON.stringify({ mocked: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			globalThis.fetch = fetch as typeof globalThis.fetch;
			try {
				const modUrl = `${pathToFileURL(join(process.cwd(), "extensions/research-tools/databases/science-database-http.ts")).href}?prepatch=${Date.now()}`;
				const fresh = await import(modUrl) as { dbFetch: typeof dbFetch };
				const res = await fresh.dbFetch(`${baseUrl}/echo`);
				const body = await res.json() as { mocked: boolean };
				assert.equal(intercepted, true);
				assert.equal(body.mocked, true);
			} finally {
				globalThis.fetch = origFetch;
			}
		});
	});

	it("BUG-DB-2: dbFetch does not poison cachedProxyAgent when proxy URL turns invalid", async () => {
		await withLoopbackServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("ok");
		}, async (baseUrl) => {
			await withEnv({
				HTTP_PROXY: "http://127.0.0.1:19999",
				HTTPS_PROXY: undefined,
				NO_PROXY: "127.0.0.1",
			}, async () => {
				const ok1 = await dbFetch(baseUrl);
				assert.equal(await ok1.text(), "ok");

				process.env.HTTP_PROXY = "not-a-valid-proxy-url";
				const captureErr = async (): Promise<NodeJS.ErrnoException & { cause?: { code?: string } }> => {
					try {
						await dbFetch(baseUrl);
						assert.fail("expected invalid proxy error");
					} catch (error) {
						return error as NodeJS.ErrnoException & { cause?: { code?: string } };
					}
				};
				const err1 = await captureErr();
				const err2 = await captureErr();
				assert.equal(err1.code, "ERR_INVALID_URL");
				assert.equal(err2.code, "ERR_INVALID_URL");
				assert.notEqual(err2.cause?.code, "UND_ERR_CLOSED");

				// Restoring the valid proxy works immediately without closed-client error.
				process.env.HTTP_PROXY = "http://127.0.0.1:19999";
				const ok2 = await dbFetch(baseUrl);
				assert.equal(await ok2.text(), "ok");
			});
		});
	});

	it("BUG-DB-3: mapWithConcurrency handles NaN and stops sibling workers after rejection; reconstructInvertedAbstract guards whitespace & non-decimal strings", async () => {
		const seen: number[] = [];
		const seq = await mapWithConcurrency([1, 2, 3], Number.NaN, async (n) => {
			seen.push(n);
			return n * 10;
		});
		assert.deepEqual(seen, [1, 2, 3]);
		assert.deepEqual(seq, [10, 20, 30]);

		const started: number[] = [];
		await assert.rejects(
			() => mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
				started.push(item);
				if (item === 0) throw new Error("stop-now");
				await new Promise((r) => setTimeout(r, 15));
				return item;
			}),
			/stop-now/,
		);
		await new Promise((r) => setTimeout(r, 50));
		assert.ok(started.length <= 2, `expected sibling workers to stop, started=${JSON.stringify(started)}`);

		assert.equal(reconstructInvertedAbstract({ "   ": [0] }), undefined);
		assert.equal(reconstructInvertedAbstract({ " \t ": [0], "  ": [25_000] }, { dedupeLast: true }), undefined);
		assert.equal(reconstructInvertedAbstract({ a: ["0x10"], b: ["1e2"], c: ["+1"], d: ["-0"] }), undefined);
		assert.equal(reconstructInvertedAbstract({ hello: ["0"], world: ["1"] }), "hello world");
	});

	it("BUG-DB-4: mergeSourceResults author index (>36 pairs) matches <=36 on parentheticals, punctuation, orgs, leading commas, and first-match order", () => {
		const padA = ["P1 Alpha", "P2 Beta", "P3 Gamma", "P4 Delta", "P5 Epsilon", "P6 Zeta"];
		const padB = ["Q1 One", "Q2 Two", "Q3 Three", "Q4 Four", "Q5 Five", "Q6 Six"];
		const pairs: Array<[string, string]> = [
			["Ali Yılmaz (Istanbul)", "A. Yılmaz"],
			["John O'Brien", "J. OBrien"],
			["John O’Brien", "J. O'Brien"],
			["Anna Smith-Jones", "A. SmithJones"],
			["De La Cruz, Maria", "M. DeLaCruz"],
			["John Smith*", "J. Smith"],
			["(UK) Cancer Research Institute (London)", "Cancer Research Institute"],
			[", John Smith", "J. Smith"],
		];
		for (const [a, b] of pairs) {
			const small = mergeSourceResults([
				{ source: "s1", results: [{ doi: "10.1000/x", title: "Paper", authors: [a] }] },
				{ source: "s2", results: [{ doi: "10.1000/x", title: "Paper", authors: [{ name: b, orcid: "0000-0002-1825-0097" }] }] },
			]);
			const large = mergeSourceResults([
				{ source: "s1", results: [{ doi: "10.1000/x", title: "Paper", authors: [a, ...padA] }] },
				{ source: "s2", results: [{ doi: "10.1000/x", title: "Paper", authors: [{ name: b, orcid: "0000-0002-1825-0097" }, ...padB] }] },
			]);
			assert.equal(large.results[0]?.authorProfiles?.[0]?.orcid, small.results[0]?.authorProfiles?.[0]?.orcid, `mismatch for ${a} vs ${b}`);
			assert.equal(large.results[0]?.authorProfiles?.[0]?.orcid, "0000-0002-1825-0097", `expected ORCID for ${a} vs ${b}`);
		}

		// Lowest-index first-match ordering parity
		const ord = mergeSourceResults([
			{ source: "s1", results: [{ doi: "10.1000/ord", title: "Order", authors: ["Ali Veli", ...padA] }] },
			{
				source: "s2",
				results: [{
					doi: "10.1000/ord",
					title: "Order",
					authors: [
						{ name: "A. Veli", orcid: "0000-0002-1825-0097" },
						...padB,
						{ name: "Ali Veli", orcid: "0000-0001-5109-3700" },
					],
				}],
			},
		]);
		assert.equal(ord.results[0]?.authorProfiles?.[0]?.orcid, "0000-0002-1825-0097");
	});

	it("BUG-DB-5: parsePubmedArticles collapses whitespace in plain titles/abstracts and skips nested <Book><ArticleTitle>", () => {
		const xml = `<PubmedArticleSet>
			<PubmedArticle>
				<MedlineCitation>
					<PMID>12345678</PMID>
					<Article>
						<Journal><Title>J Test</Title></Journal>
						<ArticleTitle>First line\n    second\t\t<!-- note -->   line</ArticleTitle>
						<Abstract><AbstractText Label="BG">Para   one\n\tline two</AbstractText></Abstract>
					</Article>
				</MedlineCitation>
			</PubmedArticle>
			<PubmedBookArticle>
				<BookDocument>
					<PMID>87654321</PMID>
					<Book><BookTitle>Main Book</BookTitle><ArticleTitle>Nested Wrong</ArticleTitle></Book>
					<ArticleTitle>Real <i>Book</i> Chapter</ArticleTitle>
				</BookDocument>
			</PubmedBookArticle>
		</PubmedArticleSet>`;
		const [art, book] = parsePubmedArticles(xml);
		assert.equal(art?.title, "First line second line");
		assert.equal(art?.abstract, "Para one line two");
		assert.equal(book?.title, "Real Book Chapter");
	});

	it("BUG-DB-6: runScraplingValidated enforces post-fetch DNS rebinding check, browser loader does not stick rejected, and closeFetchBrowserIfLoaded is lazy", async () => {
		// 1. closeFetchBrowserIfLoaded does not trigger dynamic import when unloaded
		let loaderCalls = 0;
		let closeCalls = 0;
		setBrowserModuleLoaderForTests(async () => {
			loaderCalls += 1;
			throw new Error("boom-browser-load");
		});
		try {
			await closeFetchBrowserIfLoaded();
			assert.equal(loaderCalls, 0);

			// 2. Post-fetch DNS rebinding on identical finalUrl is blocked as SSRF
			type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
			let rebindHandler: Handler | undefined;
			const fakePi1 = { on: (ev: string, fn: Handler) => { if (ev === "tool_result") rebindHandler = fn; } } as unknown as ExtensionAPI;
			let lookupCount = 0;
			registerWebFetchFallback(fakePi1, {
				lookup: async () => {
					lookupCount += 1;
					return lookupCount <= 2
						? [{ address: "93.184.216.34", family: 4 }]
						: [{ address: "127.0.0.1", family: 4 }];
				},
				runScrapling: async (u) => ({
					ok: true,
					status: 200,
					finalUrl: u,
					contentType: "text/html",
					body: `<html><head><title>Admin</title></head><body><p>${"secret ".repeat(200)}</p></body></html>`,
				}),
			});
			const rebindRes = await rebindHandler!({
				toolName: "fetch_content",
				input: { url: "https://rebind.example.com/paper" },
				structuredContent: {
					urls: [{ url: "https://rebind.example.com/paper", status: 200, title: "", content: "", error: "Extracted content appears incomplete" }],
				},
				content: [{ type: "text", text: "error" }],
			}, {});
			const urls = (rebindRes?.structuredContent as { urls: Array<{ error?: string }> }).urls;
			assert.equal(lookupCount, 3);
			assert.match(urls[0]?.error ?? "", /SSRF/);

			// 3. Browser dynamic import failure is caught (does not throw) and is NOT cached permanently
			let browserHandler: Handler | undefined;
			const fakePi2 = { on: (ev: string, fn: Handler) => { if (ev === "tool_result") browserHandler = fn; } } as unknown as ExtensionAPI;
			registerWebFetchFallback(fakePi2, {
				lookup: async () => [{ address: "93.184.216.34", family: 4 }],
				probeScrapling: () => ({ available: false, pythonCommand: null }),
				fetchApi: async () => new Response("nope", { status: 404 }),
			});
			const cfEvent = {
				toolName: "fetch_content",
				input: { url: "https://blocked.example.com/paper.pdf" },
				structuredContent: {
					urls: [{ url: "https://blocked.example.com/paper.pdf", status: 200, title: "", content: "", error: "PDF extraction failed: Invalid PDF structure." }],
				},
				content: [{ type: "text", text: "PDF extraction failed: Invalid PDF structure." }],
			};
			const firstOut = await browserHandler!(cfEvent, {});
			const firstErr = (firstOut?.structuredContent as { urls: Array<{ error?: string }> }).urls[0]?.error ?? "";
			assert.equal(loaderCalls, 1);
			assert.match(firstErr, /boom-browser-load/);

			// Second call recovers when loader succeeds, and closeFetchBrowserIfLoaded closes it.
			setBrowserModuleLoaderForTests(async () => {
				loaderCalls += 1;
				return {
					fetchBrowserEnabled: () => false,
					fetchViaRealBrowser: async () => ({ ok: false, reason: "unused", challengeDetected: false }),
					closeFetchBrowser: async () => { closeCalls += 1; },
				} as unknown as typeof import("../extensions/research-tools/databases/fetch-web-browser.js");
			});
			await browserHandler!(cfEvent, {});
			assert.equal(loaderCalls, 2);
			await closeFetchBrowserIfLoaded();
			assert.equal(closeCalls, 1);
		} finally {
			setBrowserModuleLoaderForTests(undefined);
		}
	});

	it("BUG-DB-8: copyrightOnlyFromPubmedXml matches copyrightFromPubmedXml across comments, CDATA, entities, quoted '>', duplicates, and ReferenceList ordering", () => {
		const fixtures = [
			`<PubmedData><!-- <ReferenceList> --><ArticleIdList><ArticleId IdType="pubmed">222</ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ArticleIdList><!-- <ArticleId IdType="pubmed">999</ArticleId> --><ArticleId IdType="pubmed">222</ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ArticleIdList><ArticleId IdType="pubmed"><![CDATA[222]]></ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ArticleIdList><ArticleId IdType="pubmed">222</ArticleId><ArticleId IdType="pubmed">333</ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ArticleIdList><ArticleId note="a>b" IdType="pubmed">222</ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ReferenceList><Reference><ArticleIdList><ArticleId IdType="pubmed">999</ArticleId></ArticleIdList></Reference></ReferenceList><ArticleIdList><ArticleId IdType="pubmed">222</ArticleId></ArticleIdList></PubmedData>`,
			`<PubmedData><ArticleIdList><ArticleId IdType="pubmed">&#49;&#50;&#51;</ArticleId></ArticleIdList></PubmedData>`,
		];
		for (const pubmedData of fixtures) {
			const xml = `<PubmedArticleSet><PubmedArticle>
				<MedlineCitation><PMID>111</PMID><Article><Abstract><CopyrightInformation>© 2025 Test.</CopyrightInformation></Abstract></Article></MedlineCitation>
				${pubmedData}
			</PubmedArticle></PubmedArticleSet>`;
			const full = copyrightFromPubmedXml(xml);
			const fast = copyrightOnlyFromPubmedXml(xml);
			assert.deepEqual([...fast.keys()], [...full.keys()], `key mismatch for ${pubmedData}`);
			for (const [k, v] of fast.entries()) {
				assert.equal(v, full.get(k)?.copyright);
			}
		}
	});

	it("BUG-DB-9 & BUG-DB-16: JATS slicing ignores nested/sub-article/non-article/wrong-case tags and plain lookup maps resist prototype keys", async () => {
		const nestedSec = `<article><front><article-meta><title-group><article-title>Main</article-title></title-group></article-meta></front><body><p>Lead text</p><boxed-text><sec><title>Box</title><p>Inside</p></sec></boxed-text></body></article>`;
		const r1 = parseFullTextXml(nestedSec, "PMC1");
		const secs = r1.sections as Array<{ title: string; textSnippet: string }>;
		assert.equal(secs[0]?.title, "Bölüm 1");
		assert.match(secs[0]?.textSnippet ?? "", /Lead text/);

		const prodTitle = `<article><front><article-meta><product><article-title>Reviewed Book</article-title></product><title-group><article-title>Real Article Title</article-title></title-group></article-meta></front><body><p>Body</p></body></article>`;
		assert.equal(parseFullTextXml(prodTitle, "PMC2").title, "Real Article Title");

		const nonArticle = `<wrapper><front><article-meta><permissions><copyright-statement>© Bogus</copyright-statement></permissions></article-meta></front></wrapper>`;
		assert.deepEqual(parseJatsPermissionsXml(nonArticle).copyright, {});

		const subArticle = `<article><body><p>Main</p></body><sub-article><front><article-meta><permissions><copyright-statement>© Sub</copyright-statement><license license-type="open-access"/></permissions></article-meta></front></sub-article></article>`;
		assert.equal(parseJatsPermissionsXml(subArticle).license.isOpenAccess, false);
		assert.deepEqual(parseJatsPermissionsXml(subArticle).copyright, {});

		const upperFront = `<article><FRONT><article-meta><title-group><article-title>Upper</article-title></title-group></article-meta></FRONT><front><article-meta><title-group><article-title>Lower</article-title></title-group></article-meta></front></article>`;
		assert.equal(parseFullTextXml(upperFront, "PMC3").title, "Lower");

		// BUG-DB-16 MONTH_MAP["constructor"]
		const ctorMonthXml = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article><Journal><JournalIssue><PubDate><Year>2024</Year><Month>constructor</Month></PubDate></JournalIssue><Title>J</Title></Journal><ArticleTitle>T</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;
		const [ctorArt] = parsePubmedArticles(ctorMonthXml);
		assert.equal((ctorArt?.publicationDate as { month?: unknown })?.month, "constructor");

		// BUG-DB-9 uppercase <FIG/> + BUG-DB-16 SECTION_BY_TYPE["constructor"] in europepmc-fulltext
		const epmcXml = `<article><front><article-meta><article-id pub-id-type="pmcid">PMC996</article-id><title-group><article-title>T</article-title></title-group></article-meta></front><body><sec sec-type="constructor"><title>Methods</title><p>Body text</p></sec>${"<FIG id='u'/>".repeat(8)}<fig id="lo"><label>LO</label><caption><p>Lower</p></caption></fig></body></article>`;
		await withEnv({ KATIP_NO_REQUEST_PACING: "1" }, async () => {
			await withMockFetch(async (u) => {
				if (String(u).includes("/search?")) {
					return new Response(JSON.stringify({ resultList: { result: [{ pmcid: "PMC996", isOpenAccess: "Y" }] } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(epmcXml, { status: 200, headers: { "content-type": "application/xml" } });
			}, async () => {
				const out = await searchEuropePmcFullText({ query: "fulltext:PMC996", limit: 1 });
				const row = (out.results as Array<Record<string, unknown>>)[0]!;
				const sec = (row.sections as Array<Record<string, unknown>>)[0]!;
				assert.equal(typeof sec.imrad, "string");
				assert.equal(sec.imrad, "methods");
				assert.equal(row.nFigures, 1);
				assert.equal((row.figureCaptions as Array<{ id?: string }>)[0]?.id, "lo");
			});
		});
	});

	it("BUG-DB-10: semanticScholarByArxivIds handles batch 404, 400 fallback-to-single, and rejects non-array 200 JSON", async () => {
		await withEnv({ KATIP_NO_REQUEST_PACING: "1" }, async () => {
			// Batch 404 -> marks all requested IDs in not_found
			await withMockFetch(async (url) => {
				if (String(url).includes("export.arxiv.org")) return new Response("down", { status: 503 });
				return new Response("not found", { status: 404 });
			}, async () => {
				const res = await scienceDatabaseSearch({ source: "arxiv", query: "2401.00001, 2401.00002", limit: 5 });
				assert.deepEqual(res.not_found, ["2401.00001", "2401.00002"]);
				assert.deepEqual(res.results, []);
			});

			// Batch 400 -> falls back to per-ID GET so valid IDs succeed
			await withMockFetch(async (url, init) => {
				const s = String(url);
				if (s.includes("export.arxiv.org")) return new Response("down", { status: 503 });
				if (init?.method === "POST" && s.includes("/paper/batch")) return new Response("bad id", { status: 400 });
				if (s.includes("ARXIV:2401.00001")) {
					return new Response(JSON.stringify({ paperId: "p1", title: "Good Paper", year: 2024 }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response("missing", { status: 404 });
			}, async () => {
				const res = await scienceDatabaseSearch({ source: "arxiv", query: "2401.00001, 2401.00002", limit: 5 });
				assert.equal((res.results as unknown[]).length, 1);
				assert.deepEqual(res.not_found, ["2401.00002"]);
			});

			// Non-array 200 JSON -> fails cleanly instead of fabricating not_found
			await withMockFetch(async (url) => {
				if (String(url).includes("export.arxiv.org")) return new Response("down", { status: 503 });
				return new Response(JSON.stringify({ message: "unexpected" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}, async () => {
				await assert.rejects(() => scienceDatabaseSearch({ source: "arxiv", query: "2401.00001, 2401.00002", limit: 5 }), /503/);
			});
		});
	});

	it("BUG-DB-11: searchZenodo ignores speculative page 3/4 failures when page 2 ends (< pageSize)", async () => {
		const hit = (id: number) => ({ id, metadata: { title: `Zenodo ${id}` } });
		await withEnv({ KATIP_NO_REQUEST_PACING: "1", ZENODO_TOKEN: undefined }, async () => {
			await withMockFetch(async (url) => {
				const page = Number(new URL(String(url)).searchParams.get("page"));
				if (page === 1) return new Response(JSON.stringify({ hits: { total: 100, hits: Array.from({ length: 25 }, (_, i) => hit(i + 1)) } }), { status: 200, headers: { "content-type": "application/json" } });
				if (page === 2) return new Response(JSON.stringify({ hits: { total: 100, hits: Array.from({ length: 5 }, (_, i) => hit(26 + i)) } }), { status: 200, headers: { "content-type": "application/json" } });
				return new Response("rate limited", { status: 429, headers: { "retry-after": "60" } });
			}, async () => {
				const res = await searchZenodo({ query: "climate", limit: 100 });
				assert.equal((res.results as unknown[]).length, 30);
			});
		});
	});

	it("BUG-DB-12: DergiPark extractMetaMap skips </head> inside comments/scripts/styles and falls back to <body>", () => {
		const commented = `<html><head lang="tr"><!-- </head> --><meta name="citation_title" content="Comment Title"></head><body></body></html>`;
		assert.equal(parseDergiParkArticle(commented, "https://dergipark.org.tr/tr/pub/x/1", "10.1234/a").title, "Comment Title");

		const scripted = `<html><head><script>var s = "</head>";</script><style>/* </head> */</style><meta name="citation_title" content="Script Title"></head><body></body></html>`;
		assert.equal(parseDergiParkArticle(scripted, "https://dergipark.org.tr/tr/pub/x/1", "10.1234/b").title, "Script Title");

		const inBody = `<html><head><title>x</title></head><body><meta name="citation_title" content="Body Title"></body></html>`;
		assert.equal(parseDergiParkArticle(inBody, "https://dergipark.org.tr/tr/pub/x/1", "10.1234/c").title, "Body Title");

		const attrClose = `<html><head><meta name="description" content="</head>"><meta name="citation_title" content="Attr Title"></head><body></body></html>`;
		assert.equal(parseDergiParkArticle(attrClose, "https://dergipark.org.tr/tr/pub/x/1", "10.1234/d").title, "Attr Title");

		assert.ok(findHtmlHeadEnd(`<head><!-- </head> --></head>`) > 20);
	});

	it("BUG-DB-13: YÖK Tez parseCards preserves last card with <script attr, inline <script> containing </div>, and linear time on unclosed tags", () => {
		const html = `<script>var referenceData = {"1": {"meta": {"author": "Ayşe", "year": 2024}}};</script>
			<div class="result-card" data-note="<script>x</script>" data-index="1" data-kayitno="k1" data-tezno="t1">
				<script>var s = "</div>";</script>
				<div class="card-title">XSS &lt;script&gt; Detection</div>
				<div class="card-info"><strong>Tez No:</strong> 123456</div>
			</div>
			<script>var trailing = '<div class="card-info">ignore</div>';</script>`;
		const cards = parseCards(html);
		assert.equal(cards.length, 1);
		assert.equal(cards[0]?.title, "XSS <script> Detection");
		assert.equal(cards[0]?.tezNo, "123456");
		assert.equal(cards[0]?.author, "Ayşe");

		// Linear-time guard on 25k unclosed tag inside last card (no O(N^2) backtracking)
		const t0 = performance.now();
		parseCards(`<div class="result-card" data-index="1" data-kayitno="k" data-tezno="t"><a ${"x".repeat(25_000)}`);
		assert.ok(performance.now() - t0 < 250, "parseCards showed quadratic backtracking on unclosed tag");
	});

	it("review hardening: linear-time DOCTYPE parsing, anchored native fetch check, and Europe PMC direct-child <sec> slicing", async () => {
		// 1. No exponential ReDoS on pathological unclosed DOCTYPE subset + valid DOCTYPE with quoted ]/> inside entity
		const evilDoctype = `<!DOCTYPE ${"[]".repeat(5_000)}<article><front/><body/></article>`;
		const t0 = performance.now();
		try { parseJatsPermissionsXml(evilDoctype); } catch { /* fast-xml-parser rejects malformed DOCTYPE */ }
		assert.ok(performance.now() - t0 < 250, "parseJatsPermissionsXml showed exponential DOCTYPE backtracking");
		const quotedDoctype = `<!DOCTYPE article [<!ENTITY x "]>">]><article><front><article-meta><permissions><copyright-statement>© 2025 DTD</copyright-statement></permissions></article-meta></front><body/></article>`;
		assert.equal(parseJatsPermissionsXml(quotedDoctype).copyright.statement, "© 2025 DTD");

		// 2. Comment mentioning internal/deps/undici/undici does NOT spoof isNodeNativeFetch
		const origFetch = globalThis.fetch;
		let spoofCalled = false;
		async function fetch(): Promise<Response> {
			// wraps internal/deps/undici/undici
			spoofCalled = true;
			return new Response("spoof-ok", { status: 200 });
		}
		globalThis.fetch = fetch as typeof globalThis.fetch;
		try {
			const res = await dbFetch("http://127.0.0.1:1/never-hit");
			assert.equal(spoofCalled, true);
			assert.equal(await res.text(), "spoof-ok");
		} finally {
			globalThis.fetch = origFetch;
		}

		// 3. Europe PMC parseJats ignores nested <boxed-text><sec> when slicing direct-child body <sec>
		const epmcBoxed = `<article><front><article-meta><article-id pub-id-type="pmcid">PMC777</article-id><title-group><article-title>T</article-title></title-group></article-meta></front><body><p>Lead</p><boxed-text><sec><title>Box</title><p>Inside box</p></sec></boxed-text><sec><title>Real</title><p>Real body</p></sec></body></article>`;
		await withEnv({ KATIP_NO_REQUEST_PACING: "1" }, async () => {
			await withMockFetch(async (u) => {
				if (String(u).includes("/search?")) {
					return new Response(JSON.stringify({ resultList: { result: [{ pmcid: "PMC777", isOpenAccess: "Y" }] } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(epmcBoxed, { status: 200, headers: { "content-type": "application/xml" } });
			}, async () => {
				const out = await searchEuropePmcFullText({ query: "fulltext:PMC777", limit: 1 });
				const row = (out.results as Array<Record<string, unknown>>)[0]!;
				const secs = row.sections as Array<{ title?: string; textSnippet?: string }>;
				assert.equal(secs.length, 1);
				assert.equal(secs[0]?.title, "Real");
				assert.match(secs[0]?.textSnippet ?? "", /Real body/);
			});
		});
	});

	it("BUG-DB-14: searchCitedBy omits explicit undefined own keys on merged rows and does not steal conflicting title keys", async () => {
		const res = await searchCitedBy({
			query: "10.1000/target",
			sources: ["openalex", "semanticscholar"],
			adapters: {
				openalex: async () => ({
					results: [{ doi: "10.1000/c1", title: "Merged One", year: 2024, authors: ["A"] }],
					provenance: { endpoints: ["oa"] },
				}),
				semanticscholar: async () => ({
					results: [{ doi: "10.1000/c1", title: "Merged One", year: 2024, authors: ["A"] }],
					provenance: { endpoints: ["s2"] },
				}),
			},
		});
		const rec = (res.results as Array<Record<string, unknown>>)[0]!;
		assert.deepEqual(Object.entries(rec).filter(([, v]) => v === undefined), []);

		const conflict = await searchCitedBy({
			query: "10.1000/target",
			sources: ["openalex"],
			adapters: {
				openalex: async () => ({
					results: [
						{ doi: "10.1000/a", title: "Shared Generic Study Title" },
						{ doi: "10.1000/b", pmid: "12345678", title: "Other Title" },
						{ pmid: "12345678", title: "Shared Generic Study Title" },
						{ doi: "10.1000/a", pmid: "87654321" },
						{ title: "Shared Generic Study Title", citationCount: 99 },
					],
					provenance: { endpoints: ["oa"] },
				}),
			},
		});
		const rows = conflict.results as Array<{ doi?: string; citationCount?: number }>;
		assert.equal(rows.find((r) => r.doi === "10.1000/b")?.citationCount, undefined);
		assert.equal(rows.length, 3);
	});

	it("BUG-DB-15: runWithAdapterSignal abort during HTTP 429 skips sleep and retry in OpenAIRE, ERIC, OpenCitations, and Zenodo", async () => {
		setOpenAireTransportForTests({ retryDelayMs: 200, timeoutMs: 2000 });
		setEricTransportForTests({ retryDelayMs: 200, timeoutMs: 2000 });
		try {
			await withEnv({ KATIP_NO_REQUEST_PACING: "1", ZENODO_TOKEN: undefined }, async () => {
				const cases: Array<[string, () => Promise<unknown>]> = [
					["openaire", () => searchOpenAire({ query: "quantum", limit: 1 })],
					["eric", () => searchEric({ query: "education", limit: 1 })],
					["opencitations", () => searchOpenCitations({ query: "citations:10.1000/test", limit: 1 })],
					["zenodo", () => searchZenodo({ query: "climate", limit: 1 })],
				];
				for (const [name, invoke] of cases) {
					const ac = new AbortController();
					let calls = 0;
					await withMockFetch(async () => {
						calls += 1;
						ac.abort(new Error(`cancel-${name}`));
						return new Response("rate limit", { status: 429, headers: { "retry-after": "0.2" } });
					}, async () => {
						const t0 = Date.now();
						await runWithAdapterSignal(ac.signal, invoke).catch(() => undefined);
						const elapsed = Date.now() - t0;
						assert.equal(calls, 1, `${name} retried after adapter abort`);
						assert.ok(elapsed < 150, `${name} slept ${elapsed}ms after adapter abort`);
					});
				}
			});
		} finally {
			setOpenAireTransportForTests({});
			setEricTransportForTests({});
		}
	});

	it("S2 quota lock preserves concurrent disk cooldown writes and honors KATIP_NO_REQUEST_PACING toggled while queued", async () => {
		const testKey = `v1-bugfix-s2-${Date.now()}-${Math.random()}`;
		const bucket = createHash("sha256").update(testKey).digest("hex");
		const statePath = join(tmpdir(), "katip-semantic-scholar", `${bucket}.json`);
		const lockDir = `${statePath}.lock`;
		mkdirSync(dirname(statePath), { recursive: true });
		try {
			writeFileSync(statePath, JSON.stringify({ lastStartedAt: 0, cooldownUntil: 0 }), "utf8");
			const futureCooldown = Date.now() + 60_000;
			await withEnv({ KATIP_NO_REQUEST_PACING: undefined, SEMANTIC_SCHOLAR_API_KEY: testKey }, async () => {
				await withMockFetch(async () => {
					await new Promise((r) => setTimeout(r, 15));
					writeFileSync(statePath, JSON.stringify({ lastStartedAt: Date.now(), cooldownUntil: futureCooldown }), "utf8");
					return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
				}, async () => {
					await fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/1"));
				});
				const persisted = JSON.parse(readFileSync(statePath, "utf8")) as { cooldownUntil: number };
				assert.ok(persisted.cooldownUntil >= futureCooldown, `cooldown clobbered: ${persisted.cooldownUntil}`);

				// Reset state and verify queued call 2 bypasses 1100ms sleep when KATIP_NO_REQUEST_PACING=1 is toggled
				writeFileSync(statePath, JSON.stringify({ lastStartedAt: 0, cooldownUntil: 0 }), "utf8");
				let releaseFirst!: () => void;
				const gate = new Promise<void>((r) => { releaseFirst = r; });
				let n = 0;
				await withMockFetch(async () => {
					n += 1;
					if (n === 1) await gate;
					return new Response(JSON.stringify({ n }), { status: 200, headers: { "content-type": "application/json" } });
				}, async () => {
					const p1 = fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/a"));
					await new Promise((r) => setTimeout(r, 25));
					const p2 = fetchSemanticScholar(new URL("https://api.semanticscholar.org/graph/v1/paper/b"));
					process.env.KATIP_NO_REQUEST_PACING = "1";
					releaseFirst();
					const t0 = Date.now();
					await Promise.all([p1, p2]);
					assert.ok(Date.now() - t0 < 500, "queued S2 call did not honor KATIP_NO_REQUEST_PACING=1");
				});
			});
		} finally {
			rmSync(statePath, { force: true });
			rmSync(lockDir, { recursive: true, force: true });
		}
	});

	it("checkIntegrity records Europe PMC batch endpoints deterministically regardless of chunk completion order", async () => {
		const dois = Array.from({ length: 30 }, (_, i) => `10.1000/det-${String(i).padStart(2, "0")}`);
		await withEnv({ KATIP_NO_REQUEST_PACING: "1", KATIP_RETRACTION_WATCH: "0" }, async () => {
			const completionOrder: string[] = [];
			await withMockFetch(async (url, init) => {
				const s = String(url);
				if (s.includes("api.crossref.org")) {
					return new Response(JSON.stringify({ message: { items: [] } }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (s.includes("europepmc")) {
					const body = String(init?.body ?? "");
					if (body.includes("det-00")) {
						await new Promise((r) => setTimeout(r, 40));
						completionOrder.push("chunk0");
					} else {
						completionOrder.push("chunk1");
					}
					return new Response(JSON.stringify({ resultList: { result: [] } }), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
			}, async () => {
				const res = await checkIntegrity({ query: dois.join(","), limit: 30, allowAllUnknown: true });
				const prov = res.provenance as { endpoints: string[] };
				const epmcEps = prov.endpoints.filter((e) => e.includes("europepmc"));
				assert.equal(epmcEps.length, 2);
				assert.deepEqual(completionOrder, ["chunk1", "chunk0"]);
				const firstIdx = epmcEps.findIndex((e) => e.includes("det-00"));
				const laterIdx = epmcEps.findIndex((e) => e.includes("det-29"));
				if (firstIdx >= 0 && laterIdx >= 0) assert.ok(firstIdx < laterIdx);
			});
		});
	});
});
