import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
	registerWebFetchFallback,
	type DnsLookupFn,
	type WebFetchFallbackOptions,
} from "../extensions/research-tools/databases/fetch-content-fallback.js";
import {
	extractLatexmlTablesMarkdown,
	fetchNormalizedHtmlPage,
	fetchPdfByMagicBytes,
	isPaywalledAbstractLandingPage,
	isRecoverableOctetStream,
	needsArxivTableEnrichment,
	validateFallbackUrl,
} from "../extensions/research-tools/databases/fetch-content-helpers.js";
import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { checkIntegrity } from "../extensions/research-tools/databases/science-database-integrity.js";
import { searchPubMed, setRetryBaseDelayForTests } from "../extensions/research-tools/databases/science-database-pubmed.js";
import { searchTrDizin } from "../extensions/research-tools/databases/science-database-trdizin.js";
import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";
import { createReferenceThesisHandlers } from "../extensions/research-tools/engine/reference-thesis-tools.js";
import {
	handleRenderAuxiliaryDoc,
	isPersistableBibliographicSource,
} from "../extensions/research-tools/engine/research-auxiliary-tool.js";
import {
	captureReceipts,
	locateQuote,
	materializeSnapshots,
} from "../extensions/research-tools/engine/research-bundle-tool.js";
import { handleBuildEvidenceBundle } from "../extensions/research-tools/engine/research-report-tool.js";
import {
	handleChunkDocument,
	handleRecordExperiment,
} from "../extensions/research-tools/engine/research-utility-tools.js";
import {
	registerHuggingFaceTools,
	setHfRequestTimeoutForTests,
} from "../extensions/research-tools/providers/huggingface.js";
import {
	readReferenceLibrary,
	resolveWorkspaceRoot,
	sha256,
	validateEvidenceBundleSync,
} from "../scripts/lib/research/index.mjs";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalNcbiGap = process.env.NCBI_MIN_REQUEST_GAP_MS;
const originalHfToken = process.env.HF_TOKEN;
const originalHubToken = process.env.HUGGINGFACE_HUB_TOKEN;
const originalRw = process.env.KATIP_RETRACTION_WATCH;

const PUBLIC_LOOKUP: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	delete process.env.KATIP_RETRACTION_WATCH;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setRetryBaseDelayForTests(undefined);
	setHfRequestTimeoutForTests(undefined);
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalNcbiGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalNcbiGap;
	if (originalHfToken === undefined) delete process.env.HF_TOKEN;
	else process.env.HF_TOKEN = originalHfToken;
	if (originalHubToken === undefined) delete process.env.HUGGINGFACE_HUB_TOKEN;
	else process.env.HUGGINGFACE_HUB_TOKEN = originalHubToken;
	if (originalRw === undefined) delete process.env.KATIP_RETRACTION_WATCH;
	else process.env.KATIP_RETRACTION_WATCH = originalRw;
});

function jsonResp(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...extraHeaders },
	});
}

function makeWorkspace(prefix = "katip-l2-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(dir, "outputs", ".drafts"), { recursive: true });
	return dir;
}

describe("Lane 2 audit fixes: databases, fetch fallbacks, HF provider, and engine tools", () => {
	it("BUG-LAB-04: Crossref search detects DOI inputs and queries /works/<encoded-doi> directly", async () => {
		const seen: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			seen.push(url);
			if (url.includes("/works/10.18653%2Fv1%2FN19-1423")) {
				return jsonResp({
					message: {
						DOI: "10.18653/v1/N19-1423",
						title: ["BERT: Pre-training of Deep Bidirectional Transformers"],
						"container-title": ["NAACL-HLT"],
						type: "proceedings-article",
						issued: { "date-parts": [[2019, 6]] },
						author: [{ given: "Jacob", family: "Devlin" }],
						"is-referenced-by-count": 90000,
					},
				});
			}
			if (url.includes("/works/10.9999%2Fmissing.404")) {
				return new Response("Resource not found.", { status: 404 });
			}
			if (url.includes("/works?")) {
				return jsonResp({ message: { "total-results": 2, items: [{ DOI: "10.1000/kw", title: ["Keyword hit"] }] } });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as typeof fetch;

		const tools = new Map<string, { execute: (id: string, p: Record<string, unknown>) => Promise<{ details: Record<string, unknown> }> }>();
		registerScienceDatabaseTools({ registerTool(t: { name: string }) { tools.set(t.name, t as never); } } as never);
		const search = tools.get("katip_science_database_search")!;

		for (const q of ["10.18653/v1/N19-1423", "https://doi.org/10.18653/v1/N19-1423", "doi: 10.18653/v1/N19-1423"]) {
			const res = await search.execute("c-doi", { source: "crossref", query: q });
			assert.equal(res.details.mode, "doi");
			assert.equal(res.details.totalCount, 1);
			assert.equal((res.details.results as Array<{ doi: string }>)[0]?.doi, "10.18653/v1/N19-1423");
		}
		assert.equal(seen.every((u) => u.includes("/works/10.18653%2Fv1%2FN19-1423") && !u.includes("query=")), true);

		const miss = await search.execute("c-404", { source: "crossref", query: "10.9999/missing.404" });
		assert.equal(miss.details.mode, "doi");
		assert.equal(miss.details.returned, 0);
		assert.deepEqual(miss.details.not_found, ["10.9999/missing.404"]);

		const kw = await search.execute("c-kw", { source: "crossref", query: "bidirectional transformers" });
		assert.equal(kw.details.totalCount, 2);
		assert.ok(seen.at(-1)?.includes("/works?query="));
	});

	it("BUG-LAB-03: checkIntegrity always queries OpenAlex for DataCite/arXiv DOIs and clarifies Crossref 429 + empty OpenAlex", async () => {
		const calls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			calls.push(url.hostname);
			if (url.hostname === "api.openalex.org") {
				return jsonResp({
					results: [
						{ doi: "https://doi.org/10.48550/arXiv.2310.06825", display_name: "Mistral 7B", is_retracted: false },
						{ doi: "https://doi.org/10.5281/zenodo.77777", display_name: "Retracted Zenodo", is_retracted: true },
					],
				});
			}
			if (url.hostname === "www.ebi.ac.uk") {
				return jsonResp({ hitCount: 0, resultList: { result: [] } });
			}
			throw new Error(`Unexpected host: ${url.hostname}`);
		}) as typeof fetch;

		const payload = await checkIntegrity({ query: "10.48550/arXiv.2310.06825, 10.5281/zenodo.77777" });
		assert.equal(calls.includes("api.crossref.org"), false, "Crossref must be skipped for DataCite/arXiv");
		assert.equal(calls.includes("api.openalex.org"), true, "OpenAlex must be queried even when crossrefDois is empty");
		const rows = payload.results as Array<{ doi: string; status: string; isRetracted: boolean }>;
		assert.equal(rows[0]?.status, "clean");
		assert.equal(rows[1]?.status, "retracted");
		assert.equal(rows[1]?.isRetracted, true);
		assert.equal(payload.not_found, undefined);

		// Crossref 429 + OpenAlex 0 hits surfaces clear combined message
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "api.crossref.org") return new Response("Too Many Requests", { status: 429 });
			if (url.hostname === "api.openalex.org") return jsonResp({ results: [] });
			if (url.hostname === "www.ebi.ac.uk") return jsonResp({ hitCount: 0, resultList: { result: [] } });
			throw new Error(`Unexpected: ${url.toString()}`);
		}) as typeof fetch;

		await assert.rejects(
			() => checkIntegrity({ query: "10.1000/fake.rate.limit", biomedicalDois: new Set() }),
			/Crossref erişim hatası.*OpenAlex yedeğinde de istenen DOI'ler için kayıt bulunamadı/u,
		);
	});

	it("BUG-WRT-02: TR Dizin returns clean author names without institution suffix and stores authorAffiliations separately", async () => {
		globalThis.fetch = (async () =>
			jsonResp({
				hits: {
					total: { value: 1 },
					hits: [{
						_id: "1377886",
						_source: {
							id: 1377886,
							orderTitle: "TEST",
							publicationYear: 2025,
							authors: [
								{ inPublicationName: "Özlem BAĞ", institution: { fullTitle: ["SAĞLIK BİLİMLERİ ÜNİVERSİTESİ"] } },
								{ inPublicationName: "Nimet Emel LÜLECİ", institution: { fullTitle: ["MARMARA ÜNİVERSİTESİ > TIP FAKÜLTESİ"] } },
								{ inPublicationName: "Bağımsız Yazar" },
							],
							abstracts: [{ language: "TUR", title: "Deneme Başlık", abstract: "Özet metni." }],
						},
					}],
				},
			})) as unknown as typeof fetch;

		const res = await searchTrDizin({ query: "deneme", limit: 1 });
		const row = (res.results as Array<Record<string, unknown>>)[0]!;
		assert.deepEqual(row.authors, ["Özlem BAĞ", "Nimet Emel LÜLECİ", "Bağımsız Yazar"]);
		assert.deepEqual(row.authorAffiliations, [
			{ author: "Özlem BAĞ", institution: "SAĞLIK BİLİMLERİ ÜNİVERSİTESİ" },
			{ author: "Nimet Emel LÜLECİ", institution: "MARMARA ÜNİVERSİTESİ > TIP FAKÜLTESİ" },
		]);
	});

	it("BUG-DEEP-16: PubMed retries HTTP 429 with exponential backoff, honors Retry-After, and aborts cleanly", async () => {
		setRetryBaseDelayForTests(10);
		let attempts = 0;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("esearch.fcgi")) {
				attempts += 1;
				if (attempts <= 3) {
					return new Response("Rate limited", { status: 429, headers: attempts === 2 ? { "retry-after": "0" } : {} });
				}
				return jsonResp({ esearchresult: { count: "0", idlist: [] } });
			}
			throw new Error(`Unexpected: ${url}`);
		}) as typeof fetch;

		const res = await searchPubMed({ query: "insulin resistance", limit: 2 });
		assert.equal(attempts, 4, "1 initial + 3 retries should succeed on 4th attempt");
		assert.equal(res.returned, 0);

		// Abort during retry pause fails immediately
		setRetryBaseDelayForTests(5_000);
		const ac = new AbortController();
		let abortedCalls = 0;
		globalThis.fetch = (async () => {
			abortedCalls += 1;
			setTimeout(() => ac.abort(), 20);
			return new Response("Rate limited", { status: 429 });
		}) as typeof fetch;
		const t0 = Date.now();
		await assert.rejects(() => searchPubMed({ query: "abort test", signal: ac.signal }), /iptal edildi/i);
		assert.equal(abortedCalls, 1);
		assert.ok(Date.now() - t0 < 1_000, "backoff sleep must abort promptly");
	});

	it("BUG-DEEP-02 + BUG-DEEP-10 + BUG-WRT-15: paywall landing scope, mode=answer fallback, Zenodo %PDF- sniff, and arXiv LaTeXML tables", async () => {
		const paywalledSpringerHtml = `<html><head><title>Exercise Study | SpringerLink</title></head><body><article>
			<h1>Exercise Physiology Trial</h1>
			<h2>Abstract</h2>
			<p>${"Background and summary sentences describing key findings from a closed-access trial. ".repeat(18)}</p>
			<p>This is a preview of subscription content, log in via an institution to check access.</p>
			<p>Access through your institution. Buy article PDF 39,95 EUR. Price includes VAT.</p>
			<h2>Similar content being viewed by others</h2>
			<p>Related article listing for institutional subscribers.</p>
		</article></body></html>`;

		assert.equal(
			isPaywalledAbstractLandingPage("# T\n## Abstract\nText.\nAccess through your institution.\nBuy article PDF."),
			true,
		);
		assert.equal(
			isPaywalledAbstractLandingPage("# T\n## Methods\nDetails.\n## Results\nNumbers.\n".repeat(10)),
			false,
		);
		assert.equal(
			isRecoverableOctetStream(
				"https://zenodo.org/records/123456/files/report.pdf/content",
				"Unsupported content type: application/octet-stream, application/octet-stream",
				new Set(),
			),
			true,
		);

		const createdTempPdfs: string[] = [];
		const makeFallback = (opts: WebFetchFallbackOptions) => {
			let fn: ((ev: Record<string, unknown>, ctx?: unknown) => Promise<Record<string, unknown> | undefined>) | undefined;
			registerWebFetchFallback(
				{ on(name: string, h: typeof fn) { if (name === "tool_result") fn = h; return () => {}; } } as never,
				{ lookup: PUBLIC_LOOKUP, probeScrapling: () => ({ available: false, pythonCommand: null }), ...opts },
			);
			return fn!;
		};

		try {
			// 1) Springer PDF -> paywalled HTML alt page gets contentScope: "abstract" (NOT "fulltext")
			const springerHook = makeFallback({
				fetchApi: (async (input: string | URL | Request) => {
					const u = String(input);
					if (u === "https://link.springer.com/article/10.1007/s00421-025-05820-3") {
						return new Response(paywalledSpringerHtml, { status: 200, headers: { "content-type": "text/html" } });
					}
					return new Response("{}", { status: 404 });
				}) as typeof fetch,
			});
			const spRes = await springerHook({
				type: "tool_result",
				toolCallId: "fc-sp",
				toolName: "fetch_content",
				input: { urls: ["https://link.springer.com/content/pdf/10.1007/s00421-025-05820-3.pdf"] },
				content: [{ type: "text", text: "err" }],
				structuredContent: {
					responseId: "r1",
					urls: [{ url: "https://link.springer.com/content/pdf/10.1007/s00421-025-05820-3.pdf", title: "", content: "", error: "HTTP 403: Forbidden", status: 403 }],
				},
				details: {},
				isError: true,
			});
			const spEntry = (spRes!.structuredContent as { urls: Array<Record<string, unknown>> }).urls[0]!;
			assert.equal(spEntry.contentScope, "abstract");
			assert.match(String((spEntry.provenance as { note: string }).note), /ödeme duvarlı özet/u);

			// 2) mode: "answer" recovers on error in both fetch-content-fallback & fetch-content-pubmed
			const answerRes = await springerHook({
				type: "tool_result",
				toolCallId: "fc-ans",
				toolName: "fetch_content",
				input: { urls: ["https://link.springer.com/content/pdf/10.1007/s00421-025-05820-3.pdf"], mode: "answer" },
				content: [{ type: "text", text: "err" }],
				structuredContent: {
					responseId: "r2",
					urls: [{ url: "https://link.springer.com/content/pdf/10.1007/s00421-025-05820-3.pdf", title: "", content: "", error: "Extracted content appears incomplete" }],
				},
				details: {},
				isError: true,
			});
			assert.ok(answerRes, "mode: answer with error must invoke fallback");
			assert.equal((answerRes.structuredContent as { urls: Array<Record<string, unknown>> }).urls[0]?.error, null);

			let pmHandler: ((ev: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>) | undefined;
			registerPubMedFetchFallback({
				on(name: string, h: typeof pmHandler) { if (name === "tool_result") pmHandler = h; return () => {}; },
			} as never);
			globalThis.fetch = (async () => new Response(
				"<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>23669879</PMID><Article><ArticleTitle>Recovered PM</ArticleTitle><Abstract><AbstractText>Recovered abstract text.</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType='pubmed'>23669879</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>",
				{ status: 200, headers: { "content-type": "application/xml" } },
			)) as typeof fetch;

			const pmOkConcise = await pmHandler!({
				type: "tool_result", toolCallId: "pm-ok", toolName: "fetch_content",
				input: { urls: ["https://pubmed.ncbi.nlm.nih.gov/23669879/"], mode: "answer" },
				content: [{ type: "text", text: "Yes." }],
				structuredContent: { responseId: "r", urls: [{ url: "https://pubmed.ncbi.nlm.nih.gov/23669879/", title: "", content: "Kısa yanıt.", error: null }] },
				details: {},
			});
			assert.equal(pmOkConcise, undefined, "concise error-free mode=answer must remain untouched");

			const pmRepaired = await pmHandler!({
				type: "tool_result", toolCallId: "pm-err", toolName: "fetch_content",
				input: { urls: ["https://pubmed.ncbi.nlm.nih.gov/23669879/"], mode: "answer" },
				content: [{ type: "text", text: "err" }],
				structuredContent: { responseId: "r", urls: [{ url: "https://pubmed.ncbi.nlm.nih.gov/23669879/", title: "", content: "", error: "Extracted content appears incomplete" }] },
				details: {},
				isError: true,
			});
			assert.ok(pmRepaired);
			assert.equal(pmRepaired.isError, false);
			assert.match(String((pmRepaired.structuredContent as { urls: Array<{ content: string }> }).urls[0]?.content), /Recovered abstract text\./);

			// 3) Zenodo application/octet-stream %PDF- sniffing works and rejects non-PDF bytes
			const pdfBytes = new TextEncoder().encode("%PDF-1.7\n%mock-zenodo-pdf-body\n");
			const zenodoHook = makeFallback({
				fetchApi: (async (input: string | URL | Request) => {
					const u = String(input);
					if (u.includes("good.pdf/content")) {
						return new Response(pdfBytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
					}
					return new Response(new TextEncoder().encode("<html>not a pdf</html>"), { status: 200, headers: { "content-type": "application/octet-stream" } });
				}) as typeof fetch,
			});
			const zGood = await zenodoHook({
				type: "tool_result", toolCallId: "z-1", toolName: "fetch_content",
				input: { urls: ["https://zenodo.org/records/1/files/good.pdf/content"] },
				content: [{ type: "text", text: "err" }],
				structuredContent: {
					responseId: "rz",
					urls: [{ url: "https://zenodo.org/records/1/files/good.pdf/content", title: "", content: "", error: "Unsupported content type: application/octet-stream, application/octet-stream" }],
				},
				details: {},
				isError: true,
			});
			assert.ok(zGood);
			const zContent = String((zGood.structuredContent as { urls: Array<{ content: string }> }).urls[0]?.content);
			assert.match(zContent, /PDF indirildi \(%PDF- doğrulandı/);
			const pathMatch = /:\s*([^\r\n]+\.pdf)/i.exec(zContent);
			assert.ok(pathMatch?.[1] && existsSync(pathMatch[1]!));
			createdTempPdfs.push(pathMatch[1]!);

			const zBad = await zenodoHook({
				type: "tool_result", toolCallId: "z-2", toolName: "fetch_content",
				input: { urls: ["https://zenodo.org/records/1/files/bad.pdf/content"] },
				content: [{ type: "text", text: "err" }],
				structuredContent: {
					responseId: "rz2",
					urls: [{ url: "https://zenodo.org/records/1/files/bad.pdf/content", title: "", content: "", error: "Unsupported content type: application/octet-stream" }],
				},
				details: {},
				isError: true,
			});
			assert.equal(zBad, undefined, "non-%PDF- octet-stream must not be saved as PDF");

			// 4) arXiv HTML LaTeXML table enrichment
			const strippedReadable = `# Mistral 7B\n\n${"Experimental overview paragraph. ".repeat(15)}\n\nTable 1: Benchmark results across MMLU and GSM8K.\n\nDiscussion continues.`;
			assert.equal(needsArxivTableEnrichment("https://arxiv.org/html/2310.06825v1", strippedReadable), true);
			const latexmlHtml = `<html><body>
				<table class="ltx_equation"><tr><td>x=y</td><td>(1)</td></tr></table>
				<figure class="ltx_table">
					<figcaption>Table 1: Benchmark comparison.</figcaption>
					<table class="ltx_tabular">
						<tr><th>Model</th><th>MMLU</th><th>HellaSwag</th></tr>
						<tr><td>LLaMA 2 7B</td><td>44.4</td><td>77.1</td></tr>
						<tr><td>Mistral 7B</td><td>60.1</td><td>83.9</td></tr>
					</table>
				</figure>
			</body></html>`;
			const extractedTables = extractLatexmlTablesMarkdown(latexmlHtml);
			assert.equal(extractedTables.count, 1);
			assert.match(extractedTables.markdown, /\| Mistral 7B \| 60\.1 \| 83\.9 \|/);
			assert.doesNotMatch(extractedTables.markdown, /x=y/);

			const arxivHook = makeFallback({
				fetchApi: (async () => new Response(latexmlHtml, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch,
			});
			const axRes = await arxivHook({
				type: "tool_result", toolCallId: "ax-1", toolName: "fetch_content",
				input: { urls: ["https://arxiv.org/html/2310.06825v1"], mode: "readable" },
				content: [{ type: "text", text: strippedReadable }],
				structuredContent: {
					responseId: "rax",
					urls: [{ url: "https://arxiv.org/html/2310.06825v1", title: "Mistral 7B", content: strippedReadable, error: null }],
				},
				details: {},
				isError: false,
			});
			assert.ok(axRes);
			const enrichedText = String((axRes.structuredContent as { urls: Array<{ content: string }> }).urls[0]?.content);
			assert.match(enrichedText, /Mistral 7B \| 60\.1 \| 83\.9/);
			assert.equal(needsArxivTableEnrichment("https://arxiv.org/html/2310.06825v1", enrichedText), false, "idempotent after enrichment");
		} finally {
			for (const p of createdTempPdfs) rmSync(p, { force: true });
		}
	});

	it("BUG-LAB-09: Hugging Face tools honor AbortSignal/timeout, query datasets-server fallback, and give Turkish 401/403 hints", async () => {
		delete process.env.HF_TOKEN;
		delete process.env.HUGGINGFACE_HUB_TOKEN;
		const tools = new Map<string, { execute: (id: string, p: Record<string, unknown>, sig?: AbortSignal) => Promise<{ details: Record<string, unknown> }> }>();
		registerHuggingFaceTools({ registerTool(t: { name: string }) { tools.set(t.name, t as never); } } as never);
		const infoTool = tools.get("hf_dataset_info")!;

		// Fallback to datasets-server/info when cardData.dataset_info missing
		globalThis.fetch = (async (input: string | URL | Request) => {
			const u = String(input);
			if (u.startsWith("https://huggingface.co/api/datasets/")) {
				return jsonResp({ id: "org/no-card-info", cardData: { license: "apache-2.0" }, siblings: [] });
			}
			if (u.startsWith("https://datasets-server.huggingface.co/info?")) {
				return jsonResp({
					dataset_info: {
						default: {
							features: { prompt: { dtype: "string" }, label: { dtype: "int64" } },
							splits: { train: { name: "train", num_examples: 12000 }, test: { name: "test", num_examples: 1500 } },
						},
					},
				});
			}
			throw new Error(`Unexpected: ${u}`);
		}) as typeof fetch;

		const enriched = await infoTool.execute("hf-1", { dataset: "org/no-card-info" });
		assert.equal(enriched.details.datasetInfoSource, "datasets-server");
		const dInfo = enriched.details.datasetInfo as { source: string; configs: { default: { columns: string[]; splits: Array<{ name: string; num_examples: number }> } } };
		assert.equal(dInfo.source, "datasets-server/info");
		assert.deepEqual(dInfo.configs.default.columns, ["prompt", "label"]);
		assert.equal(dInfo.configs.default.splits[0]?.num_examples, 12000);

		// Fallback to /size when /info fails
		globalThis.fetch = (async (input: string | URL | Request) => {
			const u = String(input);
			if (u.includes("/api/datasets/")) return jsonResp({ id: "org/size-only", cardData: {} });
			if (u.includes("/info?")) return new Response("not ready", { status: 404 });
			if (u.includes("/size?")) return jsonResp({ size: { dataset: { num_rows: 500 }, splits: [{ config: "default", split: "train", num_rows: 500 }] } });
			throw new Error(`Unexpected: ${u}`);
		}) as typeof fetch;
		const sized = await infoTool.execute("hf-2", { dataset: "org/size-only" });
		assert.equal((sized.details.datasetInfo as { source: string; total_rows: number }).source, "datasets-server/size");
		assert.equal((sized.details.datasetInfo as { total_rows: number }).total_rows, 500);

		// Gated 401/403 Turkish hint
		globalThis.fetch = (async () => new Response("Unauthorized", { status: 401, statusText: "Unauthorized" })) as typeof fetch;
		await assert.rejects(() => infoTool.execute("hf-3", { dataset: "meta-llama/gated" }), /HF_TOKEN.*kısıtlı|kısıtlı.*HF_TOKEN/u);

		// Explicit timeout & AbortSignal
		setHfRequestTimeoutForTests(40);
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
			})) as typeof fetch;
		await assert.rejects(() => tools.get("hf_repo_files")!.execute("hf-t", { repo: "org/slow" }), /zaman aşımı/u);

		setHfRequestTimeoutForTests(5_000);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 20);
		await assert.rejects(() => tools.get("hf_repo_read_file")!.execute("hf-a", { repo: "org/slow", path: "README.md" }, ac.signal), /iptal edildi/u);
	});

	it("BUG-LAB-01 + BUG-LAB-10: local read receipts are realpath-confined, bundle-valid, redirect code .sources/, and reject bot/404/paywall stubs", () => {
		const ws = makeWorkspace("katip-bundle-");
		const outside = mkdtempSync(join(tmpdir(), "katip-outside-"));
		try {
			const workspaceRoot = resolveWorkspaceRoot(ws);
			mkdirSync(join(ws, "src"), { recursive: true });
			const codeContent = "def focal_loss(pt, gamma=2.0):\n    return -((1 - pt) ** gamma)\n";
			writeFileSync(join(ws, "src", "focal_model.py"), codeContent, "utf8");
			writeFileSync(join(ws, "outputs", "audit.md"), "# Denetim\n\nGamma parametresi 2.0 olarak tanımlıdır.\n", "utf8");
			writeFileSync(join(outside, "secret.txt"), "TOP SECRET OUTSIDE WORKSPACE\n", "utf8");
			writeFileSync(join(ws, "src", "binary.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
			symlinkSync(outside, join(ws, "src", "escape-dir"), process.platform === "win32" ? "junction" : "dir");

			// Confined full local read
			const fullRec = captureReceipts(
				{ toolCallId: "rd-1", toolName: "read", input: { path: "src/focal_model.py" }, details: {}, isError: false },
				{ workspaceRoot },
			);
			assert.equal(fullRec.length, 1);
			assert.equal(fullRec[0]!.origin, "local_file");
			assert.equal(fullRec[0]!.localLabel, "src/focal_model.py");
			assert.equal(fullRec[0]!.scope, "full_text");
			assert.equal(fullRec[0]!.complete, true);
			assert.equal(fullRec[0]!.fileSha256, sha256(Buffer.from(codeContent, "utf8")));

			// Partial slice read -> selected_passages, complete: false
			const sliceRec = captureReceipts(
				{ toolCallId: "rd-2", toolName: "read", input: { path: "src/focal_model.py", offset: 2, limit: 1 }, details: {}, isError: false },
				{ workspaceRoot },
			);
			assert.equal(sliceRec.length, 1);
			assert.equal(sliceRec[0]!.scope, "selected_passages");
			assert.equal(sliceRec[0]!.complete, false);

			// Reject traversal, symlink escape, URI schemes, binary files
			for (const badPath of ["../secret.txt", join(outside, "secret.txt"), "src/escape-dir/secret.txt", "file:///etc/passwd", "http://127.0.0.1/x", "src/binary.dat"]) {
				const blocked = captureReceipts(
					{ toolCallId: "rd-bad", toolName: "read", input: { path: badPath }, details: {}, isError: false },
					{ workspaceRoot },
				);
				assert.equal(blocked.length, 0, `must block read receipt for ${badPath}`);
			}

			// End-to-end bundle build + validation with local read receipt
			const mat = materializeSnapshots({ workspaceRoot, workspace: ws, documentPath: "outputs/audit.md", receipts: fullRec });
			assert.equal(existsSync(join(ws, "outputs", "audit.md.sources")), true);
			const quote = "def focal_loss(pt, gamma=2.0):";
			const located = locateQuote({ workspaceRoot, documentPath: "outputs/audit.md", snapshotId: mat.snapshots[0]!.id, quote });
			assert.equal(located.error, undefined);
			const built = handleBuildEvidenceBundle({
				workspaceRoot,
				workspace: ws,
				documentPath: "outputs/audit.md",
				receipts: fullRec,
				evidenceJudgment: {
					schemaVersion: 1,
					claims: [{ id: "c1", text: "Gamma parametresi 2.0 olarak tanımlıdır.", critical: true }],
					evidence: [{ claimId: "c1", snapshotId: mat.snapshots[0]!.id, quotes: [quote], assessment: "assessed", verdict: "supports", rationale: "Kodda doğrudan tanımlı." }],
				},
			});
			assert.equal(built.ok, true, built.text);
			const validation = validateEvidenceBundleSync({
				workspace: ws,
				proposalPath: "outputs/audit.md.claims.proposed.json",
				documentPath: "outputs/audit.md",
			});
			assert.equal(validation.ok, true, JSON.stringify(validation.diagnostics));

			// Non-output document path redirects .sources/ under outputs/.evidence/ without polluting src/
			const matCode = materializeSnapshots({ workspaceRoot, workspace: ws, documentPath: "src/focal_model.py", receipts: fullRec });
			assert.equal(existsSync(join(ws, "src", "focal_model.py.sources")), false, "must NOT pollute src/");
			assert.match(matCode.snapshots[0]!.artifactPath, /^outputs\/\.evidence\//);
			const locatedCode = locateQuote({ workspaceRoot, documentPath: "src/focal_model.py", snapshotId: matCode.snapshots[0]!.id, quote });
			assert.equal(locatedCode.error, undefined);

			// BUG-LAB-10 & BUG-DEEP-02: bot challenge, 14-char 404, 3KB paywalled landing, physics paper w/ "forbidden"
			const fcReceipts = captureReceipts({
				toolCallId: "fc-1",
				toolName: "fetch_content",
				isError: false,
				details: {},
				structuredContent: {
					urls: [
						{ url: "https://trepo.tuni.fi/bitstream/x.pdf", title: "Making sure you're not a bot!", content: "Please wait while we verify your browser with Anubis challenge. ".repeat(20), error: null },
						{ url: "https://raw.githubusercontent.com/org/repo/main/README.md", title: "README", content: "404: Not Found", error: null },
						{ url: "https://link.springer.com/article/10.1007/x", title: "Springer", content: `${"Abstract summary content here. ".repeat(60)}\nAccess through your institution.\nBuy article PDF.\nSimilar content being viewed by others.`, error: null },
						{ url: "https://zenodo.org/records/1/files/x.pdf/content", title: "PDF", content: "PDF indirildi (%PDF- doğrulandı, 1234 bayt): /tmp/pi-web-pdf/x.pdf", error: null },
						{ url: "https://example.org/quantum", title: "Quantum Optics", content: `${"We analyze forbidden transitions in atomic spectroscopy across thermal regimes. ".repeat(35)}`, error: null },
					],
				},
			});
			assert.equal(fcReceipts[0]!.scope, "snippet");
			assert.equal(fcReceipts[0]!.complete, false);
			assert.equal(fcReceipts[1]!.scope, "snippet");
			assert.equal(fcReceipts[1]!.complete, false);
			assert.equal(fcReceipts[2]!.scope, "abstract");
			assert.equal(fcReceipts[2]!.complete, false);
			assert.equal(fcReceipts[3]!.scope, "snippet");
			assert.equal(fcReceipts[3]!.complete, false);
			assert.equal(fcReceipts[4]!.scope, "full_text");
			assert.equal(fcReceipts[4]!.complete, true);
		} finally {
			rmSync(ws, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("BUG-LAB-11 + BUG-LAB-07: belge_uret puts provenance beside custom outputPath and skips file:/// & 404/fabricated DOIs", () => {
		const ws = makeWorkspace("katip-aux-");
		try {
			assert.equal(isPersistableBibliographicSource({ title: "Script", url: "file:///C:/repo/src/model.py" }), false);
			assert.equal(isPersistableBibliographicSource({ title: "Log", url: "notes/run.log" }), false);
			assert.equal(isPersistableBibliographicSource({ title: "Fake Ref (HTTP 404)", url: "https://doi.org/10.1000/fake.adasparse.99999" }), false);
			assert.equal(isPersistableBibliographicSource({ title: "Missing", doi: "10.1234/real-shape", status: "not_found" }), false);
			assert.equal(isPersistableBibliographicSource({ title: "Clean Study", url: "https://doi.org/10.1038/nature14539" }), true);

			const res = handleRenderAuxiliaryDoc({
				workspaceRoot: ws,
				slug: "schema-probe",
				docKind: "oneri",
				outputPath: "outputs/.drafts/custom-oneri.md",
				date: "2026-12-03",
				payload: {
					schemaVersion: 1,
					title: "Özel Tez Önerisi",
					degreeLevel: "yuksek-lisans",
					problemStatement: "Klinik sentezlerde kaynak bütünlüğü denetimi eksiktir.",
					purposeAndSignificance: "Uçtan uca doğrulama hattı geliştirilecektir.",
					researchQuestions: ["S1: Geri çekilmiş kaynaklar nasıl engellenir?"],
					hypothesesOrAssumptions: ["H1: Otomatik denetim hatayı düşürür."],
					literatureGapSummary: "Türkçe derlemler sınırlıdır.",
					methodologyPlan: "Sistematik tarama ve doğrulama deneyi uygulanacaktır.",
					ethicsAndKvkkChecklist: {
						ethicsApprovalRequired: false,
						kvkkScope: "Kişisel veri işlenmeyecektir",
						informedConsentPlan: "Gerekmiyor",
						dataRetentionPlan: "Açık kaynak bibliyografik kayıtlar",
					},
					timeline: [{ phase: "Faz 1", period: "Ay 1-2", deliverable: "Literatür" }],
					expectedContributions: ["Açık doğrulama aracı"],
					limitations: ["Açık erişim kapsamı"],
					sources: [
						{ title: "Valid Paper", url: "https://doi.org/10.1038/nature14539" },
						{ title: "Local Script", url: "file:///C:/repo/eval.py" },
						{ title: "Fabricated Study (HTTP 404)", url: "https://doi.org/10.1000/fake.study.999" },
					],
				},
			});
			assert.equal(res.ok, true, res.text);
			assert.equal(res.details.outputPath, "outputs/.drafts/custom-oneri.md");
			assert.equal(res.details.provenancePath, "outputs/.drafts/custom-oneri.provenance.md");
			assert.equal(existsSync(join(ws, "outputs/.drafts/custom-oneri.provenance.md")), true);
			assert.equal(existsSync(join(ws, "outputs/schema-probe-oneri.provenance.md")), false);
			assert.equal(res.details.librarySkippedCount, 2);
			const lib = readReferenceLibrary(ws);
			assert.equal(lib.entries.length, 1);
			assert.equal(lib.entries[0]?.title, "Valid Paper");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-LAB-08 + BUG-WRT-14: deney_kaydet accepts baseline & locks baselineValue; belge_parcala strictly enforces maxChars & preserves overlap", () => {
		const ws = makeWorkspace("katip-util-");
		try {
			const e0 = handleRecordExperiment({
				workspaceRoot: ws,
				experiment: { iteration: 0, hypothesis: "Başlangıç", metricName: "f1", metricValue: 0.7, direction: "higher", decision: "baseline", command: "node eval.mjs" },
			});
			assert.equal(e0.ok, true, e0.text);
			assert.deepEqual(Object.keys(e0.details).sort(), ["entry", "ledgerPath", "totalExperiments"]);
			assert.equal((e0.details.entry as { decision: string; deltaFromBaseline: number }).decision, "baseline");
			assert.equal((e0.details.entry as { deltaFromBaseline: number }).deltaFromBaseline, 0);

			// Attempt to shift baselineValue on iteration 1 -> locked to 0.7
			const e1 = handleRecordExperiment({
				workspaceRoot: ws,
				experiment: { iteration: 1, hypothesis: "Adım 1", metricName: "f1", metricValue: 0.78, baselineValue: 0.75, direction: "higher", decision: "keep", command: "node eval.mjs --v1" },
			});
			assert.equal(e1.ok, true);
			const entry1 = e1.details.entry as { baselineValue: number; deltaFromBaseline: number };
			assert.equal(entry1.baselineValue, 0.7);
			assert.equal(entry1.deltaFromBaseline, 0.08);
			assert.match(e1.text, /kilitlendi/u);

			// Explicit resetBaseline: true updates baseline
			const e2 = handleRecordExperiment({
				workspaceRoot: ws,
				experiment: { iteration: 2, hypothesis: "Yeni baz", metricName: "f1", metricValue: 0.82, baselineValue: 0.8, resetBaseline: true, direction: "higher", decision: "keep", command: "node eval.mjs --v2" },
			});
			assert.equal((e2.details.entry as { baselineValue: number; deltaFromBaseline: number }).baselineValue, 0.8);
			assert.equal((e2.details.entry as { deltaFromBaseline: number }).deltaFromBaseline, 0.02);

			// BUG-WRT-14: near-maxChars block after tail + oversized block preserving prior tail
			const docPath = "outputs/.drafts/overflow.md";
			const marker = "UNIQUE_OVERLAP_MARKER_XYZ_987654321";
			const sec1 = `${"A".repeat(1400)} ${marker}`;
			const sec2 = "B".repeat(4850); // + 400 tail + 2 previously overflowed to ~5252 > 5000!
			const sec3Marker = "PRE_OVERSIZED_TAIL_777";
			const sec3 = `${"C".repeat(1200)} ${sec3Marker}`;
			const sec4 = "D".repeat(6500); // oversized > 5000
			writeFileSync(join(ws, docPath), `# S1\n${sec1}\n\n# S2\n${sec2}\n\n# S3\n${sec3}\n\n# S4\n${sec4}\n`, "utf8");

			const chunkRes = handleChunkDocument({ workspaceRoot: ws, slug: "strict-cap", sourcePath: docPath, maxChunkChars: 5000, overlapChars: 400 });
			assert.equal(chunkRes.ok, true, chunkRes.text);
			const chunks = (chunkRes.details as { chunks: Array<{ path: string; chars: number; labels: string[] }> }).chunks;
			assert.ok(chunks.length >= 4);
			for (const c of chunks) {
				assert.ok(c.chars <= 5000, `${c.path} exceeded maxChars: ${c.chars}`);
				const diskText = readFileSync(join(ws, c.path), "utf8").trim();
				assert.equal(diskText.length, c.chars);
			}
			const firstS4Chunk = chunks.find((c) => c.labels.includes("S4"));
			assert.ok(firstS4Chunk, "S4 chunk must exist");
			const s4Text = readFileSync(join(ws, firstS4Chunk.path), "utf8");
			assert.ok(s4Text.includes(sec3Marker), "first slice of oversized block must preserve prior tail overlap");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("BUG-WRT-09: katip_kaynak(dogrula) validates .bib/.json dosya inputs, rejects .md and conflicts clearly", async () => {
		const ws = makeWorkspace("katip-ref-");
		try {
			const csvPath = join(ws, "rw.csv");
			writeFileSync(
				csvPath,
				"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes\n1,Bad Paper,CS,Uni,2022/01/01,Fraud,10.1000/ret.1,10.1000/bad.doi,Retraction,No,\n",
				"utf8",
			);
			writeFileSync(join(ws, "outputs", "scrape.json"), JSON.stringify({
				records: [
					{ recordId: "R1", title: "Bad Paper", authors: ["Ali, V."], year: 2021, doi: "10.1000/bad.doi" },
					{ recordId: "R2", title: "Good Paper", authors: ["Ayşe, K."], year: 2024, doi: "10.1000/good.doi" },
				],
			}), "utf8");
			writeFileSync(join(ws, "refs.bib"), "@article{b1, author={Demir, A.}, title={Bad Paper}, year={2021}, doi={10.1000/bad.doi}}\n", "utf8");
			writeFileSync(join(ws, "outputs", "draft.md"), "# Taslak\n", "utf8");

			const { executeKaynak } = createReferenceThesisHandlers({ integrityOptions: { cachePath: csvPath } });

			// Default library is EMPTY, proving dosya is actually read (not silently ignored!)
			const jsonRes = await executeKaynak({ islem: "dogrula", dosya: "outputs/scrape.json", cevrimdisi: true }, ws);
			assert.equal(jsonRes.isError, undefined);
			assert.equal(jsonRes.structuredContent.sourceFile, "outputs/scrape.json");
			assert.equal((jsonRes.structuredContent.summary as { total: number; retracted: number }).total, 2);
			assert.equal((jsonRes.structuredContent.summary as { retracted: number }).retracted, 1);

			const bibRes = await executeKaynak({ islem: "dogrula", dosya: "refs.bib", cevrimdisi: true, kati: true }, ws);
			assert.equal(bibRes.isError, true);
			assert.equal((bibRes.structuredContent.summary as { retracted: number }).retracted, 1);

			const mdRes = await executeKaynak({ islem: "dogrula", dosya: "outputs/draft.md", cevrimdisi: true }, ws);
			assert.equal(mdRes.isError, true);
			assert.equal(mdRes.structuredContent.error, "E_UNSUPPORTED_ARGUMENT");
			assert.match(mdRes.content[0]!.text, /kutuphane/u);

			const conflictRes = await executeKaynak({ islem: "dogrula", dosya: "refs.bib", kutuphane: "outputs/.library/references.json" }, ws);
			assert.equal(conflictRes.isError, true);
			assert.equal(conflictRes.structuredContent.error, "E_CONFLICTING_ARGUMENTS");

			const escRes = await executeKaynak({ islem: "dogrula", dosya: "../outside.json", cevrimdisi: true }, ws);
			assert.equal(escRes.isError, true);
			assert.match(String(escRes.structuredContent.error ?? mdRes.content[0]!.text), /E_WORKSPACE_ESCAPE|çalışma alanı/iu);

			// #54 minor: boolean-like kutuphane and explicit nonexistent kutuphane fail clearly; omitted default stays empty OK
			for (const boolVal of ["true", "false", "TRUE"]) {
				const boolRes = await executeKaynak({ islem: "dogrula", kutuphane: boolVal, cevrimdisi: true }, ws);
				assert.equal(boolRes.isError, true);
				assert.equal(boolRes.structuredContent.error, "E_INVALID_ARGUMENT");
				assert.match(boolRes.content[0]!.text, /outputs\/\.library\/references\.json/u);
			}
			const missingLib = await executeKaynak({ islem: "dogrula", kutuphane: "outputs/.library/nonexistent.json", cevrimdisi: true }, ws);
			assert.equal(missingLib.isError, true);
			assert.equal(missingLib.structuredContent.error, "E_PATH_MISSING");
			const defaultEmpty = await executeKaynak({ islem: "dogrula", cevrimdisi: true }, ws);
			assert.equal(defaultEmpty.isError, undefined);
			assert.equal((defaultEmpty.structuredContent.summary as { total: number }).total, 0);
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});

	it("Phase 3 hardening: pre-hop redirect SSRF guard, bounded HTML read, invalid codepoint safety, and secret-file receipt exclusion", async () => {
		const validate = (u: string) => validateFallbackUrl(u, PUBLIC_LOOKUP);

		// 1) Pre-hop manual redirect rejects 302 -> metadata/loopback BEFORE sending internal GET
		const pdfRequested: string[] = [];
		const pdfSsrf = await fetchPdfByMagicBytes("https://public.example.org/doc.pdf", {
			fetchApi: (async (input: string | URL | Request, init?: RequestInit) => {
				assert.equal(init?.redirect, "manual");
				pdfRequested.push(String(input));
				return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
			}) as typeof fetch,
			userAgent: "katip-test",
			timeoutMs: 2_000,
			validateUrl: validate,
		});
		if (pdfSsrf.ok) assert.fail("expected SSRF redirect failure for PDF");
		assert.ok(pdfSsrf.ssrfReason);
		assert.deepEqual(pdfRequested, ["https://public.example.org/doc.pdf"]);

		const htmlRequested: string[] = [];
		const htmlSsrf = await fetchNormalizedHtmlPage("https://public.example.org/article", {
			fetchApi: (async (input: string | URL | Request, init?: RequestInit) => {
				assert.equal(init?.redirect, "manual");
				htmlRequested.push(String(input));
				return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/internal" } });
			}) as typeof fetch,
			userAgent: "katip-test",
			timeoutMs: 2_000,
			validateUrl: validate,
		});
		if (htmlSsrf.ok) assert.fail("expected SSRF redirect failure for HTML");
		assert.ok(htmlSsrf.ssrfReason);
		assert.deepEqual(htmlRequested, ["https://public.example.org/article"]);

		// 1b) Redirect hop cap & bounded HTML size limit (content-length + streaming)
		const loopRes = await fetchNormalizedHtmlPage("https://public.example.org/loop", {
			fetchApi: (async () => new Response(null, { status: 302, headers: { location: "/loop" } })) as typeof fetch,
			userAgent: "katip-test",
			timeoutMs: 2_000,
			validateUrl: validate,
		});
		if (loopRes.ok) assert.fail("expected redirect loop failure");
		assert.equal(loopRes.reason, "too_many_redirects");

		const clOversize = await fetchNormalizedHtmlPage("https://public.example.org/huge-cl", {
			fetchApi: (async () => new Response("<html>small</html>", { status: 200, headers: { "content-type": "text/html", "content-length": "9999999" } })) as typeof fetch,
			userAgent: "katip-test",
			timeoutMs: 2_000,
			validateUrl: validate,
			maxBytes: 256,
		});
		if (clOversize.ok) assert.fail("expected content-length size limit failure");
		assert.equal(clOversize.reason, "size_limit");

		let streamedChunks = 0;
		const streamOversize = await fetchNormalizedHtmlPage("https://public.example.org/huge-stream", {
			fetchApi: (async () => new Response(new ReadableStream({
				pull(ctrl) {
					streamedChunks += 1;
					ctrl.enqueue(new Uint8Array(128).fill(65));
				},
			}), { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch,
			userAgent: "katip-test",
			timeoutMs: 2_000,
			validateUrl: validate,
			maxBytes: 256,
		});
		if (streamOversize.ok) assert.fail("expected streaming size limit failure");
		assert.equal(streamOversize.reason, "size_limit");
		assert.ok(streamedChunks <= 4, `stream should cancel promptly on cap, got ${streamedChunks} chunks`);

		// 2) Invalid Unicode codepoints in LaTeXML tables never throw RangeError
		const badEntitiesHtml = `<figure class="ltx_table"><figcaption>Table 1: &#x41; &#x110000; &#xD800; &#999999999;</figcaption>
			<table class="ltx_tabular">
				<tr><th>Col</th><th>Val</th></tr>
				<tr><td>&#x42;</td><td>&#x110000; &#57343;</td></tr>
			</table></figure>`;
		const safeTables = extractLatexmlTablesMarkdown(badEntitiesHtml);
		assert.equal(safeTables.count, 1);
		assert.match(safeTables.markdown, /Table 1: A &#x110000; &#xD800; &#999999999;/);
		assert.match(safeTables.markdown, /\| B \| &#x110000; &#57343; \|/);

		// 3) Secret files (.env*, *.pem, *.key, *.p12, *.pfx, .git/*, id_rsa, id_ed25519) excluded from read receipts
		const ws = makeWorkspace("katip-secrets-");
		try {
			const workspaceRoot = resolveWorkspaceRoot(ws);
			const secretRelPaths = [
				".env",
				".env.local",
				"config/.env.production",
				"certs/server.pem",
				"certs/private.key",
				"certs/bundle.p12",
				"certs/store.pfx",
				".git/config",
				".ssh/id_rsa",
				".ssh/id_ed25519",
			];
			for (const rel of secretRelPaths) {
				const abs = join(ws, rel);
				mkdirSync(join(abs, ".."), { recursive: true });
				writeFileSync(abs, "SECRET_TOKEN=super-secret-value\n", "utf8");
				const rec = captureReceipts(
					{ toolCallId: `sec-${rel}`, toolName: "read", input: { path: rel }, details: {}, isError: false },
					{ workspaceRoot },
				);
				assert.equal(rec.length, 0, `must skip secret file ${rel}`);
			}
			mkdirSync(join(ws, "src"), { recursive: true });
			writeFileSync(join(ws, "src", "environment.ts"), "export const ENV_NAME = 'dev';\n", "utf8");
			const benign = captureReceipts(
				{ toolCallId: "ok-env-ts", toolName: "read", input: { path: "src/environment.ts" }, details: {}, isError: false },
				{ workspaceRoot },
			);
			assert.equal(benign.length, 1, "benign src/environment.ts must still be captured");
		} finally {
			rmSync(ws, { recursive: true, force: true });
		}
	});
});
