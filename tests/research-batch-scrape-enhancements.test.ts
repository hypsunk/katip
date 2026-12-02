import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerBatchScrapeTool, relaxLongQuery, runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import {
	attachPmcFullTextLinks,
	resolveMissingDoisParallel,
	routeVariantsForChannel,
	runBatchedDoiHydration,
} from "../extensions/research-tools/engine/batch-scrape-matrix.js";
import { SciDbBlockedError } from "../extensions/research-tools/databases/science-database-scidb.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import type { ScrapeProvenanceRow, ScrapeRecord } from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(prefix = "katip-scrape-enh-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

describe("research batch scrape R3 enhancements", () => {
	it("runBatchedDoiHydration reduces 5 DOIs across 6 sources to batched HTTP calls, maps S2 ArXiv & DataCite, and isolates channel errors", async () => {
		const originalFetch = globalThis.fetch;
		const prevNoPacing = process.env.KATIP_NO_REQUEST_PACING;
		const prevKatipHome = process.env.KATIP_HOME;
		const prevOaKey = process.env.OPENALEX_API_KEY;
		const prevS2Key = process.env.SEMANTIC_SCHOLAR_API_KEY;
		const prevCrMailto = process.env.CROSSREF_MAILTO;

		const fakeHome = mkdtempSync(join(tmpdir(), "katip-home-batch-"));
		mkdirSync(join(fakeHome, ".katip"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".katip", ".env"),
			"OPENALEX_API_KEY=oa-fallback-key\nSEMANTIC_SCHOLAR_API_KEY=s2-fallback-key\nCROSSREF_MAILTO=polite@example.test\n",
		);
		process.env.KATIP_NO_REQUEST_PACING = "1";
		process.env.KATIP_HOME = fakeHome;
		delete process.env.OPENALEX_API_KEY;
		delete process.env.SEMANTIC_SCHOLAR_API_KEY;
		delete process.env.CROSSREF_MAILTO;

		const dois = [
			"10.1000/p1",
			"10.1000/p2",
			"10.1000/p3",
			"10.1000/p4",
			"10.5281/zenodo.55555",
		];
		const seenUrls: string[] = [];
		let seenS2ApiKey: string | null = null;
		let failCrossref = false;

		const pubmedXml = `<?xml version="1.0"?>
<PubmedArticleSet>
  <PubmedArticle>
    <MedlineCitation>
      <PMID>40111222</PMID>
      <Article>
        <Journal><Title>Neurology Reports</Title><JournalIssue><Volume>9</Volume><Issue>2</Issue><PubDate><Year>2025</Year></PubDate></JournalIssue></Journal>
        <ArticleTitle>Batch PubMed Paper</ArticleTitle>
        <Pagination><MedlinePgn>10-18</MedlinePgn></Pagination>
        <Abstract><AbstractText>PubMed batch abstract text.</AbstractText></Abstract>
      </Article>
    </MedlineCitation>
    <PubmedData>
      <ArticleIdList>
        <ArticleId IdType="pubmed">40111222</ArticleId>
        <ArticleId IdType="pmc">PMC9876543</ArticleId>
        <ArticleId IdType="doi">10.1000/p1</ArticleId>
      </ArticleIdList>
    </PubmedData>
  </PubmedArticle>
</PubmedArticleSet>`;

		try {
			globalThis.fetch = async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				seenUrls.push(url);
				if (url.startsWith("https://api.openalex.org/works")) {
					assert.ok(url.includes("api_key=oa-fallback-key"));
					assert.ok(url.includes("per-page=50"));
					return new Response(
						JSON.stringify({
							results: [
								{
									doi: "https://doi.org/10.1000/p1",
									title: "OpenAlex Batch Paper 1",
									publication_year: 2025,
									abstract_inverted_index: { OpenAlex: [0], inverted: [1], abstract: [2] },
									open_access: { is_oa: true, oa_status: "gold", oa_url: "https://oa.example/p1.html" },
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.startsWith("https://api.semanticscholar.org/graph/v1/paper/batch")) {
					const hdrs = new Headers(init?.headers);
					seenS2ApiKey = hdrs.get("x-api-key");
					assert.equal(init?.method, "POST");
					return new Response(
						JSON.stringify([
							{ title: "S2 P1", year: 2025, externalIds: { DOI: "10.1000/p1", ArXiv: "2501.00001" } },
							null,
							{ title: "S2 P3", year: 2024, externalIds: { DOI: "10.1000/p3", ArXiv: "2409.54321" } },
							null,
							null,
						]),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes("eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi")) {
					return new Response(JSON.stringify({ esearchresult: { idlist: ["40111222"] } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				if (url.includes("eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi")) {
					return new Response(pubmedXml, { status: 200, headers: { "content-type": "application/xml" } });
				}
				if (url.includes("ebi.ac.uk/europepmc/webservices/rest/searchPOST")) {
					assert.equal(init?.method, "POST");
					assert.ok(String(init?.body).includes("resultType=core"));
					return new Response(
						JSON.stringify({
							resultList: {
								result: [
									{
										id: "40111222",
										source: "MED",
										doi: "10.1000/p2",
										title: "Europe PMC Batch Paper 2",
										pubYear: "2024",
										pmcid: "PMC7029759",
										abstractText: "<p>Effect <i>p</i> &lt; 0.05 observed.</p>",
									},
								],
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.startsWith("https://api.crossref.org/works")) {
					assert.ok(url.includes("mailto=polite%40example.test"));
					if (failCrossref) return new Response("service unavailable", { status: 503 });
					return new Response(
						JSON.stringify({
							message: {
								items: [
									{
										DOI: "10.1000/p4",
										title: ["Crossref Batch Paper 4"],
										volume: "7",
										issue: "4",
										page: "100-110",
										issued: { "date-parts": [[2023]] },
									},
								],
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.startsWith("https://api.datacite.org/dois")) {
					return new Response(
						JSON.stringify({
							data: [
								{
									id: "10.5281/zenodo.55555",
									attributes: {
										doi: "10.5281/zenodo.55555",
										titles: [{ title: "Open Zenodo Benchmark Dataset" }],
										creators: [{ name: "Demir, K." }],
										publicationYear: 2025,
										publisher: "Zenodo",
										types: { resourceTypeGeneral: "Dataset" },
									},
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("unexpected url: " + url, { status: 404 });
			};

			const out = await runBatchedDoiHydration({ dois });
			// 5 DOIs across 6 sources took only 7 total HTTP calls (vs 30+ per-DOI calls)
			assert.equal(seenUrls.length, 7);
			assert.equal(seenS2ApiKey, "s2-fallback-key");
			assert.equal(out.arxivIdsByDoi.get("10.1000/p1"), "2501.00001");
			assert.equal(out.arxivIdsByDoi.get("10.1000/p3"), "2409.54321");
			assert.equal(out.recordsByDoi.get("10.1000/p1")?.some((e) => e.source === "openalex" && e.raw.abstract === "OpenAlex inverted abstract"), true);
			assert.equal(out.recordsByDoi.get("10.1000/p1")?.some((e) => e.source === "pubmed" && e.raw.pmcid === "PMC9876543"), true);
			assert.equal(out.recordsByDoi.get("10.1000/p2")?.some((e) => e.source === "europepmc" && e.raw.pmcid === "PMC7029759"), true);
			assert.equal(out.recordsByDoi.get("10.1000/p4")?.some((e) => e.source === "crossref" && e.raw.volume === "7"), true);
			assert.equal(out.recordsByDoi.get("10.5281/zenodo.55555")?.some((e) => e.source === "datacite" && e.raw.type === "Dataset"), true);

			// Channel isolation: Crossref 503 records error without aborting the other 5 channels
			failCrossref = true;
			const partial = await runBatchedDoiHydration({ dois });
			assert.equal(partial.provenanceRows.find((r) => r.source === "crossref")?.status, "error");
			assert.equal(partial.provenanceRows.find((r) => r.source === "openalex")?.status, "ok");
			assert.equal(partial.provenanceRows.find((r) => r.source === "datacite")?.status, "ok");
		} finally {
			globalThis.fetch = originalFetch;
			if (prevNoPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
			else process.env.KATIP_NO_REQUEST_PACING = prevNoPacing;
			if (prevKatipHome === undefined) delete process.env.KATIP_HOME;
			else process.env.KATIP_HOME = prevKatipHome;
			if (prevOaKey !== undefined) process.env.OPENALEX_API_KEY = prevOaKey;
			if (prevS2Key !== undefined) process.env.SEMANTIC_SCHOLAR_API_KEY = prevS2Key;
			if (prevCrMailto !== undefined) process.env.CROSSREF_MAILTO = prevCrMailto;
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("language-smart routing sends only EN queries to EN-only channels, TR+EN to multilingual, and falls back when no EN variant exists", () => {
		const variants = [
			{ lang: "TR", text: "uyku apnesi", label: "doğrudan TR" },
			{ lang: "EN", text: "sleep apnea", label: "doğrudan EN" },
		];
		const pubmedRouted = routeVariantsForChannel("pubmed", variants);
		assert.deepEqual(pubmedRouted.run.map((v) => v.lang), ["EN"]);
		assert.deepEqual(pubmedRouted.skipped.map((v) => v.lang), ["TR"]);

		const ericRouted = routeVariantsForChannel("eric", variants);
		assert.deepEqual(ericRouted.run.map((v) => v.lang), ["EN"]);

		const openaireRouted = routeVariantsForChannel("openaire", variants);
		assert.deepEqual(openaireRouted.run.map((v) => v.lang), ["TR", "EN"]);
		assert.equal(openaireRouted.skipped.length, 0);

		const harmanRouted = routeVariantsForChannel("harman", variants);
		assert.deepEqual(harmanRouted.run.map((v) => v.lang), ["TR", "EN"]);

		// Fallback if only TR variants are supplied
		const trOnly = [{ lang: "TR", text: "uyku apnesi", label: "doğrudan TR" }];
		const fallback = routeVariantsForChannel("pubmed", trOnly);
		assert.deepEqual(fallback.run.map((v) => v.lang), ["TR"]);
		assert.equal(fallback.skipped.length, 0);
	});

	it("attachPmcFullTextLinks deduplicates Europe PMC XML & NCBI BioC JSON links and integrates with runBatchScrape batched hydrators", async () => {
		const rec: ScrapeRecord = {
			title: "PMC Test", authors: ["Doe, J."], year: 2024, venue: "BMJ",
			doi: "10.1000/pmc.1", doiUrl: "https://doi.org/10.1000/pmc.1",
			arxivId: null, pmid: "12345678", pmcid: "PMC7029759",
			abstract: null, url: null, fullTextUrls: [], sources: ["pubmed"],
		};
		attachPmcFullTextLinks(rec);
		attachPmcFullTextLinks(rec); // idempotent deduplication
		assert.deepEqual(rec.fullTextUrls, [
			"https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7029759/fullTextXML",
			"https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC7029759/unicode",
		]);

		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const result = await runBatchScrape(
				{
					workspace,
					slug: "pmc-batch",
					turkishDirect: "uyku apnesi",
					englishDirect: "sleep apnea",
					channels: ["pubmed", "openalex", "europepmc", "harman"],
					skipSciDb: true,
				},
				{
					unpaywallEmail: null,
					date: "2026-11-22",
					searchFn: async (params) => {
						calls.push(params);
						if (params.source === "pubmed" && params.query === "sleep apnea") {
							return {
								results: [{ title: "Sleep Apnea Trial", authors: ["Kaya, A."], year: 2024, doi: "10.1000/sleep.1", pmid: "39000001" }],
							};
						}
						return { results: [] };
					},
					batchHydrators: {
						openalex: async () => new Map([["10.1000/sleep.1", { doi: "10.1000/sleep.1", pmcid: "PMC8888111", volume: "5" }]]),
						semanticscholar: async () => new Map([["10.1000/sleep.1", { doi: "10.1000/sleep.1", externalIds: { ArXiv: "2405.11111" } }]]),
						pubmed: async () => new Map(),
						europepmc: async () => new Map(),
						crossref: async () => new Map(),
						datacite: async () => new Map(),
					},
				},
			);

			// Language-smart: pubmed & europepmc never received TR query; openalex & harman received TR + EN
			assert.equal(calls.some((c) => c.source === "pubmed" && c.query.includes("uyku apnesi")), false);
			assert.equal(calls.some((c) => c.source === "europepmc" && c.query.includes("uyku apnesi")), false);
			assert.equal(calls.some((c) => c.source === "openalex" && c.query.includes("uyku apnesi")), true);
			assert.equal(calls.some((c) => c.source === "harman" && c.query.includes("uyku apnesi")), true);

			// abstracts=true passed for openalex & europepmc discovery only
			assert.equal(calls.filter((c) => c.source === "openalex").every((c) => c.query.includes("abstracts=true")), true);
			assert.equal(calls.filter((c) => c.source === "europepmc").every((c) => c.query.includes("abstracts=true")), true);
			assert.equal(calls.filter((c) => c.source === "pubmed").every((c) => !c.query.includes("abstracts=true")), true);

			// Per-DOI searchFn skipped batched channels (no openalex_get_work / DOI: matrix calls)
			assert.equal(calls.some((c) => c.source === "openalex" && c.query.startsWith("openalex_get_work:")), false);
			assert.equal(calls.some((c) => c.source === "crossref" && c.query === "10.1000/sleep.1"), false);

			// S2 ArXiv mapping + OpenAlex PMCID direct links attached
			const record = result.records[0]!;
			assert.equal(record.arxivId, "2405.11111");
			assert.equal(record.pmcid, "PMC8888111");
			assert.ok(record.fullTextUrls?.includes("https://www.ebi.ac.uk/europepmc/webservices/rest/PMC8888111/fullTextXML"));
			assert.ok(record.fullTextUrls?.includes("https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC8888111/unicode"));
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("resolveMissingDoisParallel runs up to 3 concurrent workers and deduplicates attemptedArxivIds", async () => {
		const records: ScrapeRecord[] = Array.from({ length: 6 }, (_, i) => ({
			title: `Missing DOI Study ${i + 1}`,
			authors: [`Author${i + 1}, A.`],
			year: 2024,
			venue: "Test Journal",
			doi: null,
			doiUrl: null,
			arxivId: null,
			pmid: null,
			pmcid: null,
			abstract: null,
			url: null,
			sources: ["trdizin"],
		}));
		const provenanceRows: ScrapeProvenanceRow[] = [];
		const attemptedArxivIds = new Set<string>();
		let active = 0;
		let maxConcurrent = 0;

		await resolveMissingDoisParallel({
			records,
			provenanceRows,
			attemptedArxivIds,
			concurrency: 3,
			extractRecord: (raw, src) => ({
				title: String((raw as Record<string, unknown>).title ?? ""),
				authors: ((raw as Record<string, unknown>).authors as string[]) ?? [],
				year: 2024,
				venue: null,
				doi: String((raw as Record<string, unknown>).doi ?? ""),
				doiUrl: null,
				arxivId: null,
				pmid: null,
				pmcid: null,
				abstract: null,
				url: null,
				sources: [src],
			}),
			mergeInto: () => undefined,
			searchFn: async (params) => {
				active += 1;
				maxConcurrent = Math.max(maxConcurrent, active);
				await new Promise((r) => setTimeout(r, 15));
				active -= 1;
				const match = /Missing DOI Study (\d+)/.exec(params.query);
				const num = match?.[1] ?? "0";
				return {
					results: [
						{
							title: `Missing DOI Study ${num}`,
							authors: [`Author${num}, A.`],
							year: 2024,
							doi: `10.1000/resolved.${num}`,
						},
					],
				};
			},
		});

		assert.equal(maxConcurrent, 3);
		assert.equal(records.every((r, idx) => r.doi === `10.1000/resolved.${idx + 1}`), true);
	});

	it("supports maxPages early stopping, sort forwarding, extended channels, DBLP blocked status, and selective exports with 5-file collision avoidance", async () => {
		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const res = await runBatchScrape(
				{
					workspace,
					slug: "multi-page",
					turkishDirect: "yapay zeka",
					englishDirect: "artificial intelligence",
					maxPages: 3,
					sort: "pub_date",
					channels: ["openalex", "dblp", "eric", "datacite"],
					skipSciDb: true,
				},
				{
					unpaywallEmail: null,
					date: "2026-11-22",
					searchFn: async (params) => {
						calls.push(params);
						if (params.source === "dblp") {
							return { blocked: true, status: "blocked", note: "HTTP 202 Anubis proof-of-work engeli", results: [] };
						}
						if (params.source === "eric") {
							return {
								results: [{ title: "AI in Education", authors: ["Smith, J."], year: 2025, doi: "10.1000/eric.1", pdfUrls: ["https://files.eric.ed.gov/fulltext/ED123456.pdf"] }],
							};
						}
						if (params.source === "datacite") {
							return {
								hasMore: false,
								results: Array.from({ length: 20 }, (_, i) => ({ title: `Dataset ${i + 1}`, authors: ["Data, D."], year: 2025, doi: `10.5281/zenodo.${i + 1}`, type: "Dataset" })),
							};
						}
						if (params.source === "openalex" && params.query.startsWith("artificial intelligence")) {
							if (params.offset === 0) {
								return { results: Array.from({ length: 20 }, (_, i) => ({ title: `OA P0-${i}`, authors: ["A, B."], year: 2025, doi: `10.1000/oa.0.${i}` })) };
							}
							if (params.offset === 20) {
								return { results: Array.from({ length: 20 }, (_, i) => ({ title: `OA P1-${i}`, authors: ["A, B."], year: 2025, doi: `10.1000/oa.1.${i}` })) };
							}
							return { results: [{ title: "OA P2-last", authors: ["A, B."], year: 2025, doi: "10.1000/oa.2.0" }] };
						}
						return { results: [] };
					},
					batchHydrators: {
						openalex: async () => new Map(),
						semanticscholar: async () => new Map(),
						pubmed: async () => new Map(),
						europepmc: async () => new Map(),
						crossref: async () => new Map(),
						datacite: async () => new Map(),
					},
				},
			);

			// sort forwarded on all discovery calls
			const discCalls = calls.filter((c) => ["openalex", "dblp", "eric", "datacite"].includes(c.source));
			assert.equal(discCalls.every((c) => c.sort === "pub_date"), true);
			// OpenAlex EN paginated 3 pages (offset 0, 20, 40)
			const oaEnOffsets = calls.filter((c) => c.source === "openalex" && c.query.startsWith("artificial intelligence")).map((c) => c.offset);
			assert.deepEqual(oaEnOffsets, [0, 20, 40]);
			// ERIC returned < 20 hits -> stopped at page 0; DataCite returned hasMore:false -> stopped at page 0
			assert.deepEqual(calls.filter((c) => c.source === "eric").map((c) => c.offset), [0]);
			assert.deepEqual(calls.filter((c) => c.source === "datacite").map((c) => c.offset), [0]);

			// All 5 files written and valid
			assert.ok(res.bibPath && existsSync(join(workspace, res.bibPath)));
			assert.ok(res.jsonPath && existsSync(join(workspace, res.jsonPath)));
			assert.ok(res.csvPath && existsSync(join(workspace, res.csvPath)));
			const reportMd = readFileSync(join(workspace, res.reportPath), "utf8");
			const provMd = readFileSync(join(workspace, res.provenancePath), "utf8");
			assert.match(reportMd, /\| DBLP \| .* \| blocked \| — \|/);
			assert.match(provMd, /\| keşif \| dblp \| dblp \| EN \| .* \| blocked \|/);
			assert.ok(reportMd.includes(res.bibPath));
			assert.ok(JSON.parse(readFileSync(join(workspace, res.jsonPath), "utf8")).length === res.records.length);
			assert.ok(readFileSync(join(workspace, res.bibPath), "utf8").includes("@"));
			assert.ok(readFileSync(join(workspace, res.csvPath), "utf8").replace(/^\uFEFF/u, "").startsWith("index,title,authors,"));

			// Collision on ONLY -2-scrape.csv must force next run to allocate -3
			writeFileSync(join(workspace, "outputs", "multi-page-2-scrape.csv"), "existing\r\n");
			const bibOnly = await runBatchScrape(
				{
					workspace,
					slug: "multi-page",
					turkishDirect: "yapay zeka",
					englishDirect: "artificial intelligence",
					channels: ["eric"],
					exportFormats: ["bib"],
					skipSciDb: true,
				},
				{ unpaywallEmail: null, searchFn: async () => ({ results: [] }) },
			);
			assert.equal(bibOnly.slug, "multi-page-3");
			assert.equal(bibOnly.bibPath, "outputs/multi-page-3-scrape.bib");
			assert.equal(bibOnly.jsonPath, undefined);
			assert.equal(bibOnly.csvPath, undefined);
			assert.equal(existsSync(join(workspace, "outputs", "multi-page-3-scrape.bib")), true);
			assert.equal(existsSync(join(workspace, "outputs", "multi-page-3-scrape.json")), false);
			assert.equal(existsSync(join(workspace, "outputs", "multi-page-2-scrape.csv")), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("standalone ~/.katip/.env readEnvFallbackValue resolves UNPAYWALL_EMAIL when deps.unpaywallEmail is undefined, while honoring explicit null", async () => {
		const workspace = makeTempWorkspace();
		const fakeHome = mkdtempSync(join(tmpdir(), "katip-home-unpaywall-"));
		mkdirSync(join(fakeHome, ".katip"), { recursive: true });
		writeFileSync(join(fakeHome, ".katip", ".env"), "UNPAYWALL_EMAIL=standalone@example.test\n");

		const prevKatipHome = process.env.KATIP_HOME;
		const prevUnpaywall = process.env.UNPAYWALL_EMAIL;
		process.env.KATIP_HOME = fakeHome;
		delete process.env.UNPAYWALL_EMAIL;

		try {
			const callsWithFallback: ScienceDatabaseSearchParams[] = [];
			await runBatchScrape(
				{ workspace, slug: "env-fallback", turkishDirect: "migren", englishDirect: "migraine", channels: ["pubmed"], skipSciDb: true },
				{
					searchFn: async (params) => {
						callsWithFallback.push(params);
						if (params.source === "pubmed" && params.query === "migraine") {
							return { results: [{ title: "Migraine Study", authors: ["A, B."], year: 2024, doi: "10.1000/env.1" }] };
						}
						return { results: [] };
					},
				},
			);
			assert.equal(callsWithFallback.some((c) => c.source === "unpaywall" && c.query === "10.1000/env.1"), true);

			const callsWithNull: ScienceDatabaseSearchParams[] = [];
			await runBatchScrape(
				{ workspace, slug: "env-null", turkishDirect: "migren", englishDirect: "migraine", channels: ["pubmed"], skipSciDb: true },
				{
					unpaywallEmail: null,
					searchFn: async (params) => {
						callsWithNull.push(params);
						if (params.source === "pubmed" && params.query === "migraine") {
							return { results: [{ title: "Migraine Study", authors: ["A, B."], year: 2024, doi: "10.1000/env.1" }] };
						}
						return { results: [] };
					},
				},
			);
			assert.equal(callsWithNull.some((c) => c.source === "unpaywall"), false);
		} finally {
			if (prevKatipHome === undefined) delete process.env.KATIP_HOME;
			else process.env.KATIP_HOME = prevKatipHome;
			if (prevUnpaywall !== undefined) process.env.UNPAYWALL_EMAIL = prevUnpaywall;
			rmSync(workspace, { recursive: true, force: true });
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("marks SciDB circuit-breaker skipped rows as status 'blocked' (not 'error') and validates new tool schema parameters", async () => {
		const workspace = makeTempWorkspace();
		try {
			let scidbCalls = 0;
			const res = await runBatchScrape(
				{
					workspace,
					slug: "scidb-blocked",
					turkishDirect: "kanser",
					englishDirect: "tumor",
					channels: ["pubmed"],
				},
				{
					unpaywallEmail: null,
					searchFn: async (params) => {
						if (params.source === "pubmed" && params.query === "tumor") {
							return {
								results: [1, 2, 3, 4, 5].map((n) => ({
									title: `Tumor Paper ${n}`,
									authors: [`Author${n}, X.`],
									year: 2024,
									doi: `10.1000/scidb.${n}`,
								})),
							};
						}
						if (params.source === "scidb") {
							scidbCalls += 1;
							throw new SciDbBlockedError("DDoS-Guard çerez yok");
						}
						return { results: [] };
					},
				},
			);

			assert.equal(scidbCalls, 3);
			const provMd = readFileSync(join(workspace, res.provenancePath), "utf8");
			const scidbRows = provMd.split(/\r?\n/u).filter((line) => line.startsWith("| DOI takibi | scidb |"));
			assert.equal(scidbRows.length, 5);
			assert.equal(scidbRows.filter((line) => line.includes("| error |")).length, 3);
			assert.equal(scidbRows.filter((line) => line.includes("| blocked |") && line.includes("devre kesici")).length, 2);

			// Verify Pi tool schema + prepareArguments for new R3 options
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown }>();
			registerBatchScrapeTool({
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
			} as never);
			const tool = tools.get("katip_kaynak_tara")!;
			const prepared = tool.prepareArguments!({
				slug: "yeni-param",
				turkishDirect: "uyku",
				englishDirect: "sleep",
				maxPages: "3",
				sort: "PUB_DATE",
				channels: "openalex, eric, dblp",
				exportFormats: '["bib","csv"]',
				yearFrom: null,
			}) as ToolCall["arguments"];
			assert.equal(prepared.maxPages, 3);
			assert.equal(prepared.sort, "pub_date");
			assert.deepEqual(prepared.channels, ["openalex", "eric", "dblp"]);
			assert.deepEqual(prepared.exportFormats, ["bib", "csv"]);
			assert.deepEqual(
				validateToolArguments(tool, { type: "toolCall", id: "tc-enh", name: "katip_kaynak_tara", arguments: prepared }),
				prepared,
			);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("relaxes 4+ content-term 0/0 queries, forwards year flags to crossref/europepmc without duplicating, and marks Step 3b blocked responses", async () => {
		assert.equal(relaxLongQuery("salmon oil cat coat skin omega-3"), "salmon oil cat");
		assert.equal(relaxLongQuery("kedi ve tüy için somon yağı sağlığı"), "kedi tüy somon");
		assert.equal(relaxLongQuery("short query"), null);
		assert.equal(relaxLongQuery('"exact phrase" one two three'), null);

		const workspace = makeTempWorkspace();
		try {
			const seenQueries: Array<{ source: string; query: string }> = [];
			const res = await runBatchScrape(
				{
					workspace,
					slug: "relax-and-blocked",
					turkishDirect: "kedi ve tüy sağlığı somon yağı",
					englishDirect: "salmon oil cat coat skin omega-3",
					yearFrom: 2020,
					yearTo: 2026,
					channels: ["crossref", "europepmc"],
					skipSciDb: true,
				},
				{
					unpaywallEmail: null,
					searchFn: async (params) => {
						seenQueries.push({ source: params.source, query: params.query });
						if (params.source === "crossref" && params.query.startsWith("salmon oil cat coat skin omega-3")) {
							return { results: [] };
						}
						if (params.source === "crossref" && params.query.startsWith("salmon oil cat ")) {
							return { results: [{ title: "Relaxed Crossref Hit", authors: ["Doe, J."], year: 2023, doi: "10.1000/relaxed.1" }] };
						}
						if (params.source === "doaj" && params.query === "10.1000/relaxed.1") {
							return { status: "blocked", blocked: true, note: "DOAJ Cloudflare challenge" };
						}
						return { results: [] };
					},
				},
			);

			assert.equal(res.records.length, 1);
			assert.equal(res.records[0]?.doi, "10.1000/relaxed.1");
			assert.equal(
				seenQueries.some((q) => q.source === "crossref" && q.query === "salmon oil cat year_from=2020 year_to=2026"),
				true,
			);
			assert.equal(
				seenQueries.some((q) => q.source === "europepmc" && q.query.includes("year_from=2020 year_to=2026") && q.query.includes("abstracts=true")),
				true,
			);
			const provMd = readFileSync(join(workspace, res.provenancePath), "utf8");
			assert.equal(provMd.includes("| DOI takibi | doaj |"), true);
			assert.equal(provMd.includes("| blocked | — | — | DOAJ Cloudflare challenge |"), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("Step 3b trips CORE 429 circuit-breaker, deduplicates missing UNPAYWALL_EMAIL log, and skips non-matching arXiv/bioRxiv/DergiPark DOIs in batched mode", async () => {
		const workspace = makeTempWorkspace();
		const matrixCalls: Array<{ source: string; query: string }> = [];
		try {
			const res = await runBatchScrape(
				{
					workspace,
					slug: "step3b-breakers",
					turkishDirect: "yapay zeka",
					englishDirect: "artificial intelligence",
					channels: ["openalex"],
					skipSciDb: true,
				},
				{
					unpaywallEmail: null,
					useBatchMatrix: true,
					batchHydrators: {
						openalex: async () => new Map(),
						semanticscholar: async () => new Map(),
						pubmed: async () => new Map(),
						europepmc: async () => new Map(),
						crossref: async () => new Map(),
						datacite: async () => new Map(),
					},
					searchFn: async (params) => {
						if (params.source === "openalex" && params.query.includes("artificial intelligence")) {
							return {
								results: [
									{ title: "Paper 1", authors: ["A, B."], year: 2024, doi: "10.1000/p1" },
									{ title: "Paper 2", authors: ["C, D."], year: 2024, doi: "10.1000/p2" },
									{ title: "Paper 3", authors: ["E, F."], year: 2024, doi: "10.1000/p3" },
									{ title: "Paper 4", authors: ["G, H."], year: 2024, doi: "10.1000/p4", arxivId: "2401.00004" },
								],
							};
						}
						matrixCalls.push({ source: params.source, query: params.query });
						if (params.source === "core") {
							throw new Error("CORE isteği başarısız: 429. CORE hız sınırına takıldı.");
						}
						return { results: [] };
					},
				},
			);

			assert.equal(res.records.length, 4);
			// CORE circuit-breaker: stops calling CORE after 2 consecutive 429 errors
			const coreCalls = matrixCalls.filter((c) => c.source === "core");
			assert.ok(coreCalls.length <= 3, `expected CORE circuit-breaker to limit calls, got ${coreCalls.length}`);
			// bioRxiv/medRxiv/dergipark/trdizin skipped for non-10.1101 / non-TR batched DOIs
			assert.equal(matrixCalls.some((c) => c.source === "biorxiv" || c.source === "medrxiv"), false);
			assert.equal(matrixCalls.some((c) => c.source === "dergipark" || c.source === "trdizin"), false);
			// arXiv only queried for Paper 4 (using its arxivId) and skipped for p1-p3
			const arxivCalls = matrixCalls.filter((c) => c.source === "arxiv");
			assert.deepEqual(arxivCalls, [{ source: "arxiv", query: "2401.00004" }]);
			// UNPAYWALL_EMAIL error logged once, not 4 times
			const provMd = readFileSync(join(workspace, res.provenancePath), "utf8");
			const unpaywallMatches = provMd.match(/yapılandırma eksik: UNPAYWALL_EMAIL tanımlı değil/g) ?? [];
			assert.equal(unpaywallMatches.length, 1);
			assert.equal(provMd.includes("devre kesici: CORE hız sınırı (429) sonrası atlandı"), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
