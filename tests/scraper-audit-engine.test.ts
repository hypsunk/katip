import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import { extractScrapeRecord, mergeScrapeInto } from "../extensions/research-tools/engine/batch-doi-enrich.js";
import { formatScrapeQuery } from "../extensions/research-tools/engine/batch-scrape-discovery.js";
import { resolveMissingDoisParallel, runBatchedDoiHydration } from "../extensions/research-tools/engine/batch-scrape-matrix.js";
import { registerBatchScrapeTool, runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import { detectSeedInventory, readDiscoverySeed } from "../extensions/research-tools/engine/discovery-seed.js";
import { serializeScrapeBibtex, serializeScrapeCslJson, serializeScrapeCsv } from "../scripts/lib/research/export-scrape.mjs";
import { parseBibtex } from "../scripts/lib/research/reference-library.mjs";
import {
	allocateScrapePaths,
	formatApa7Citation,
	renderScrapeOutputs,
	sanitizeHomePath,
	writeScrapeBundle,
	type ScrapeProvenanceRow,
	type ScrapeRecord,
} from "../scripts/lib/research/render-scrape.mjs";

const originalFetch = globalThis.fetch;
const originalNoPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalLens = process.env.LENS_API_KEY;
const originalDimensions = process.env.DIMENSIONS_API_KEY;

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalNoPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalNoPacing;
	if (originalLens === undefined) delete process.env.LENS_API_KEY;
	else process.env.LENS_API_KEY = originalLens;
	if (originalDimensions === undefined) delete process.env.DIMENSIONS_API_KEY;
	else process.env.DIMENSIONS_API_KEY = originalDimensions;
});

function makeWorkspace(prefix = "katip-eng-audit-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeRec(overrides: Partial<ScrapeRecord> = {}): ScrapeRecord {
	return {
		title: "Test Study",
		authors: ["Ada Lovelace"],
		year: 2024,
		venue: "Journal of Testing",
		doi: null,
		doiUrl: null,
		arxivId: null,
		pmid: null,
		pmcid: null,
		abstract: null,
		url: null,
		sources: ["openalex"],
		...overrides,
	};
}

function getBatchScrapeTool(): Tool & { prepareArguments: (args: unknown) => Record<string, unknown> } {
	let captured: (Tool & { prepareArguments: (args: unknown) => Record<string, unknown> }) | undefined;
	registerBatchScrapeTool({
		registerTool(tool: Tool) {
			captured = tool as never;
		},
	} as never);
	assert.ok(captured, "katip_kaynak_tara should be registered");
	return captured;
}

const emptyHydrator = async () => new Map<string, Record<string, unknown>>();

describe("scraper audit — engine HIGH fixes", () => {
	it("ENG-01: detectSeedInventory and readDiscoverySeed reject path traversal and symlink escapes", (t) => {
		const outer = mkdtempSync(join(tmpdir(), "katip-eng01-outer-"));
		const ws = join(outer, "ws");
		mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
		t.after(() => rmSync(outer, { recursive: true, force: true }));

		const outsideInv = join(outer, "secret-inventory.json");
		const outsideScrape = join(outer, "secret-scrape.json");
		writeFileSync(outsideInv, JSON.stringify({ records: [{ title: "LEAKED_INV" }] }), "utf8");
		writeFileSync(outsideScrape, JSON.stringify([{ id: "x", title: "LEAKED_SCRAPE" }]), "utf8");

		assert.equal(detectSeedInventory(ws, "safe", { explicitSeedSlug: "../../../secret" }), null);
		assert.equal(detectSeedInventory(ws, "safe", { explicitSeedSlug: "../../secret" }), null);
		assert.equal(detectSeedInventory(ws, "../../../secret"), null);
		assert.equal(detectSeedInventory(ws, "safe", { parentSlug: "..\\..\\..\\secret" }), null);
		assert.deepEqual(
			readDiscoverySeed(ws, "safe", join(ws, "outputs", ".drafts", "safe-inventory.json"), {
				managed: true,
				explicitSeedSlug: "../../../secret",
			}),
			[],
		);

		// Also reject symlinks inside outputs/ pointing outside the workspace when OS allows symlink creation.
		const linkPath = join(ws, "outputs", ".drafts", "linked-inventory.json");
		let symlinkCreated = false;
		try {
			symlinkSync(outsideInv, linkPath, "file");
			symlinkCreated = true;
		} catch {
			// Non-elevated Windows without Developer Mode may forbid file symlinks; directory junction fallback below.
		}
		if (symlinkCreated) {
			assert.equal(detectSeedInventory(ws, "linked"), null);
			assert.deepEqual(readDiscoverySeed(ws, "linked", linkPath, { managed: true }), []);
		}

		// Valid BOM-prefixed file inside workspace still resolves cleanly.
		writeFileSync(join(ws, "outputs", "valid-bom-scrape.json"), `\uFEFF${JSON.stringify([{ id: "v1", title: "Valid" }])}`, "utf8");
		assert.deepEqual(detectSeedInventory(ws, "valid-bom"), {
			path: "outputs/valid-bom-scrape.json",
			kind: "scrape",
			recordCount: 1,
		});
	});

	it("ENG-02: readDiscoverySeed preserves custom.katip.integrity (retracted/concern/clean) and populates openAccessPdf & oaLandingUrl", (t) => {
		const ws = makeWorkspace("katip-eng02-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const csl = serializeScrapeCslJson([
			makeRec({
				title: "Retracted Trial",
				doi: "10.1000/ret.1",
				doiUrl: "https://doi.org/10.1000/ret.1",
				pdfUrls: ["https://example.org/ret.pdf"],
				fullTextUrls: ["https://example.org/ret.html"],
				integrity: "retracted",
				isRetracted: true,
			}),
			makeRec({
				title: "Concern Trial",
				doi: "10.1000/con.2",
				doiUrl: "https://doi.org/10.1000/con.2",
				integrity: "concern",
			}),
			makeRec({
				title: "Clean Trial",
				doi: "10.1000/cln.3",
				doiUrl: "https://doi.org/10.1000/cln.3",
				integrity: "clean",
			}),
		]);
		writeFileSync(join(ws, "outputs", "seed-int-scrape.json"), csl, "utf8");

		const loaded = readDiscoverySeed(ws, "seed-int", join(ws, "outputs", ".drafts", "seed-int-inventory.json"));
		assert.equal(loaded.length, 3);
		assert.equal(loaded[0]?.integrity, "retracted");
		assert.equal(loaded[0]?.openAccessPdf, "https://example.org/ret.pdf");
		assert.equal(loaded[0]?.oaLandingUrl, "https://example.org/ret.html");
		assert.equal(loaded[1]?.integrity, "expression_of_concern");
		assert.equal(loaded[2]?.integrity, "clean");
	});

	it("ENG-03: folded TR/EN collisions keep primary EN query on EN-only channels and send ASCII instead of Turkish diacritics", async (t) => {
		const ws = makeWorkspace("katip-eng03-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const seenCovid: Array<{ source: string; query: string }> = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "covid-collision",
				turkishDirect: "COVID-19",
				englishDirect: "covid-19",
				englishSynonym: "SARS-CoV-2",
				channels: ["pubmed", "crossref", "openalex"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				searchFn: async (p) => {
					seenCovid.push({ source: p.source, query: p.query });
					return { results: [] };
				},
			},
		);
		assert.deepEqual(
			seenCovid.filter((c) => c.source === "pubmed").map((c) => c.query).sort(),
			["SARS-CoV-2", "covid-19"],
		);
		assert.deepEqual(
			seenCovid.filter((c) => c.source === "crossref").map((c) => c.query).sort(),
			["SARS-CoV-2", "covid-19"],
		);
		// Multilingual OpenAlex must not run COVID-19 twice.
		const oaCovid = seenCovid.filter((c) => c.source === "openalex" && c.query.toLowerCase().includes("covid-19"));
		assert.equal(oaCovid.length, 1);

		const seenInsulin: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "insulin-diacritic",
				turkishDirect: "insülin",
				englishDirect: "insulin",
				channels: ["pubmed"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				searchFn: async (p) => {
					seenInsulin.push(p.query);
					return { results: [] };
				},
			},
		);
		assert.deepEqual(seenInsulin, ["insulin"]);
	});

	it("ENG-04: katip_kaynak_tara schema accepts citationStyle: 'numeric' and renders Sayısal heading", async (t) => {
		const tool = getBatchScrapeTool();
		const prepared = tool.prepareArguments({
			slug: "num-style",
			turkishDirect: "uyku",
			englishDirect: "sleep",
			citationStyle: "NUMERIC",
		}) as ToolCall["arguments"];
		assert.equal(prepared.citationStyle, "numeric");
		assert.deepEqual(
			validateToolArguments(tool, { type: "toolCall", id: "tc-num", name: "katip_kaynak_tara", arguments: prepared }),
			prepared,
		);

		const ws = makeWorkspace("katip-eng04-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const res = await runBatchScrape(
			{
				workspace: ws,
				slug: "num-style",
				turkishDirect: "uyku",
				englishDirect: "sleep",
				citationStyle: "numeric" as never,
				channels: ["pubmed"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				searchFn: async (p) =>
					p.source === "pubmed" && p.query === "sleep"
						? { results: [{ title: "Sleep Paper", authors: ["Doe, J."], year: 2024, doi: "10.1000/slp.1" }] }
						: { results: [] },
			},
		);
		assert.match(readFileSync(join(ws, res.reportPath), "utf8"), /## 4\. Kaynakça \(Sayısal\)/);
	});

	it("ENG-05: extractScrapeRecord extracts publishedVersionDoi from bioRxiv/medRxiv publishedDoi and published DOI fields", () => {
		const fromCamel = extractScrapeRecord({ doi: "10.1101/2024.01.01", publishedDoi: "10.1038/pub1" }, "biorxiv");
		const fromPublished = extractScrapeRecord({ doi: "10.1101/2024.01.02", published: "10.1038/pub2" }, "biorxiv");
		const fromNa = extractScrapeRecord({ doi: "10.1101/2024.01.03", published: "NA" }, "biorxiv");
		const fromDate = extractScrapeRecord({ doi: "10.1101/2024.01.04", published: "2024-03-15" }, "arxiv");
		assert.equal(fromCamel.publishedVersionDoi, "10.1038/pub1");
		assert.equal(fromPublished.publishedVersionDoi, "10.1038/pub2");
		assert.equal(fromNa.publishedVersionDoi, null);
		assert.equal(fromDate.publishedVersionDoi, null);
	});
});

describe("scraper audit — engine MEDIUM fixes", () => {
	it("ENG-07: BibTeX braces Turkish non-ASCII corporate authors and single authors containing 'and'", () => {
		for (const corp of [
			"T.C. Sağlık Bakanlığı",
			"Ankara Üniversitesi",
			"Türk Standartları Enstitüsü",
			"Türk Eğitim Vakfı",
			"TÜBİTAK",
		]) {
			const bib = serializeScrapeBibtex([makeRec({ authors: [corp] })]);
			assert.ok(bib.includes(`author = {{${corp}}}`), `expected braced corporate author for ${corp}, got:\n${bib}`);
		}
		const fdaBib = serializeScrapeBibtex([makeRec({ authors: ["Food and Drug Administration"] })]);
		assert.ok(fdaBib.includes("author = {{Food and Drug Administration}}"));
		assert.deepEqual(parseBibtex(fdaBib)[0]?.authors, ["Food and Drug Administration"]);

		// Existing contract: R&D Team_1 remains unbraced because '_' is a word character.
		const teamBib = serializeScrapeBibtex([makeRec({ authors: ["Ada Lovelace", "R&D Team_1"] })]);
		assert.ok(teamBib.includes("author = {Ada Lovelace and R\\&D Team\\_1}"));
	});

	it("ENG-08: escapeBibtexDoi encodes backslashes so parseBibtex round-trips without E_REF_PARSE", () => {
		for (const doi of ["10.1000/abc\\", "10.1000/a\\{b}"]) {
			const bib = serializeScrapeBibtex([makeRec({ doi })]);
			const parsed = parseBibtex(bib);
			assert.equal(parsed.length, 1);
			assert.ok(bib.includes("%5C"));
			assert.ok(parsed[0]?.doi?.toLowerCase().includes("%5c"));
		}
	});

	it("ENG-09: inferBibtexType and inferCslType classify case-report, YÜKSEK LİSANS, book-review, and research-synthesis accurately", () => {
		const check = (type: string, expectedBib: string, expectedCsl: string) => {
			const bib = serializeScrapeBibtex([makeRec({ type })]);
			const csl = JSON.parse(serializeScrapeCslJson([makeRec({ type })]))[0] as Record<string, unknown>;
			assert.equal(bib.split("{")[0], expectedBib, `BibTeX type mismatch for "${type}"`);
			assert.equal(csl.type, expectedCsl, `CSL type mismatch for "${type}"`);
		};
		check("case-report", "@article", "article-journal");
		check("Case Reports", "@article", "article-journal");
		check("YÜKSEK LİSANS", "@mastersthesis", "thesis");
		check("YÜKSEK LİSANS TEZİ", "@mastersthesis", "thesis");
		check("book-review", "@article", "article-journal");
		check("research-synthesis", "@article", "article-journal");

		const caseCsl = JSON.parse(serializeScrapeCslJson([makeRec({ type: "case-report", venue: "NEJM" })]))[0] as Record<string, unknown>;
		assert.equal(caseCsl["container-title"], "NEJM");
	});

	it("ENG-10: readDiscoverySeed honors explicit --tohum -scrape.json over stale base inventory", (t) => {
		const ws = makeWorkspace("katip-eng10-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		writeFileSync(join(ws, "outputs", ".drafts", "base-topic-inventory.json"), JSON.stringify({ records: [{ title: "OLD_INV" }] }), "utf8");
		writeFileSync(join(ws, "outputs", "fresh-scrape-scrape.json"), JSON.stringify([{ id: "f1", title: "FRESH_SCRAPE" }]), "utf8");

		const detected = detectSeedInventory(ws, "base-topic", { explicitSeedSlug: "fresh-scrape" });
		const loaded = readDiscoverySeed(ws, "base-topic", join(ws, "outputs", ".drafts", "base-topic-inventory.json"), {
			managed: true,
			explicitSeedSlug: "fresh-scrape",
		});
		assert.equal(detected?.path, "outputs/fresh-scrape-scrape.json");
		assert.equal(loaded[0]?.title, "FRESH_SCRAPE");
	});

	it("ENG-11: formatScrapeQuery clamps historical yearTo ranges and emits year_from/year_to for 6 extended channels", () => {
		assert.equal(formatScrapeQuery("biorxiv", "migraine", undefined, 1995), "migraine date_from=1995-01-01 date_to=1995-12-31");
		assert.equal(formatScrapeQuery("pubmed", "migraine", undefined, 1850), "migraine date_from=1850/01/01 date_to=1850/12/31");
		for (const ch of ["chemrxiv", "eartharxiv", "psyarxiv", "socarxiv", "lens", "dimensions"]) {
			assert.equal(formatScrapeQuery(ch, "q", 2022, 2025), "q year_from=2022 year_to=2025", `missing year flags for ${ch}`);
		}
	});

	it("ENG-12: applyBatchedHydration separates & links S2 published DOI instead of merging conflicts onto preprint", async (t) => {
		const ws = makeWorkspace("katip-eng12-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		process.env.KATIP_NO_REQUEST_PACING = "1";
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify([{ title: "Published Nature Version", year: 2025, venue: "Nature", externalIds: { DOI: "10.1038/s41586-025-0001" } }]),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as typeof fetch;

		const res = await runBatchScrape(
			{
				workspace: ws,
				slug: "s2-preprint-link",
				turkishDirect: "migren",
				englishDirect: "migraine",
				channels: ["biorxiv"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				useBatchMatrix: true,
				batchHydrators: { openalex: emptyHydrator, pubmed: emptyHydrator, europepmc: emptyHydrator, crossref: emptyHydrator, datacite: emptyHydrator },
				searchFn: async (p) =>
					p.source === "biorxiv" && p.query === "migraine"
						? { results: [{ title: "Preprint Version", authors: ["Doe, J."], year: 2024, venue: "bioRxiv", doi: "10.1101/2024.01.01" }] }
						: { results: [] },
			},
		);
		const pre = res.records.find((r) => r.doi === "10.1101/2024.01.01");
		const pub = res.records.find((r) => r.doi === "10.1038/s41586-025-0001");
		assert.ok(pre && pub, "preprint and published DOI should be separate records");
		assert.equal(pre.publishedVersionDoi, "10.1038/s41586-025-0001");
		assert.equal(pub.preprintOfDoi, "10.1101/2024.01.01");
		assert.deepEqual(pre.conflicts, []);
	});

	it("ENG-13: NaN concurrency falls back to default workers in discovery and missing-DOI resolution", async (t) => {
		const ws = makeWorkspace("katip-eng13-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		let discCalls = 0;
		const res = await runBatchScrape(
			{
				workspace: ws,
				slug: "nan-conc",
				turkishDirect: "migren",
				englishDirect: "migraine",
				channels: ["pubmed"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				discoveryConcurrency: Number.NaN,
				searchFn: async () => {
					discCalls += 1;
					return { results: [] };
				},
			},
		);
		assert.ok(discCalls >= 1, "discovery should run with default concurrency when NaN is passed");
		assert.equal(res.isError, undefined);

		let doiCalls = 0;
		await resolveMissingDoisParallel({
			records: [makeRec({ doi: null })],
			searchFn: async () => {
				doiCalls += 1;
				return { results: [] };
			},
			extractRecord: (r, s) => extractScrapeRecord(r, s),
			mergeInto: mergeScrapeInto,
			provenanceRows: [],
			attemptedArxivIds: new Set(),
			concurrency: Number.NaN,
		});
		assert.ok(doiCalls >= 1, "missing-DOI resolution should run with default concurrency when NaN is passed");
	});

	it("ENG-14: Crossref/OpenAlex special-DOI fallbacks propagate AbortSignal and retry backoff wakes immediately on abort", async () => {
		process.env.KATIP_NO_REQUEST_PACING = "1";

		const acCr = new AbortController();
		globalThis.fetch = (async () => {
			acCr.abort();
			throw new DOMException("Aborted", "AbortError");
		}) as typeof fetch;
		await assert.rejects(
			runBatchedDoiHydration({
				dois: ["10.1000/a,b"],
				signal: acCr.signal,
				batchHydrators: { openalex: emptyHydrator, semanticscholar: emptyHydrator, pubmed: emptyHydrator, europepmc: emptyHydrator, datacite: emptyHydrator },
			}),
		);

		const acOa = new AbortController();
		globalThis.fetch = (async () => {
			acOa.abort();
			throw new DOMException("Aborted", "AbortError");
		}) as typeof fetch;
		await assert.rejects(
			runBatchedDoiHydration({
				dois: ["10.1000/a|b"],
				signal: acOa.signal,
				batchHydrators: { crossref: emptyHydrator, semanticscholar: emptyHydrator, pubmed: emptyHydrator, europepmc: emptyHydrator, datacite: emptyHydrator },
			}),
		);

		const acSleep = new AbortController();
		globalThis.fetch = (async () => new Response("rate limited", { status: 429, headers: { "retry-after": "8" } })) as typeof fetch;
		setTimeout(() => acSleep.abort(), 30);
		const started = Date.now();
		await assert.rejects(
			runBatchedDoiHydration({
				dois: ["10.1000/retry.1"],
				signal: acSleep.signal,
				batchHydrators: { openalex: emptyHydrator, semanticscholar: emptyHydrator, pubmed: emptyHydrator, europepmc: emptyHydrator, datacite: emptyHydrator },
			}),
		);
		assert.ok(Date.now() - started < 1500, "retry sleep should abort promptly instead of waiting 8s");
	});

	it("ENG-15: normalizeAuthorsList keeps single 'Yılmaz, Ahmet' intact while splitting 'Smith J, Doe A'", () => {
		assert.deepEqual(extractScrapeRecord({ title: "T", authors: "Yılmaz, Ahmet" }, "europepmc").authors, ["Yılmaz, Ahmet"]);
		assert.deepEqual(extractScrapeRecord({ title: "T", authors: "Smith J, Doe A" }, "europepmc").authors, ["Smith J", "Doe A"]);
	});

	it("ENG-16: pre-seeded reservedQueries prevents relaxation from duplicating a queued synonym query", async (t) => {
		const ws = makeWorkspace("katip-eng16-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const seen: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "no-dup-relax",
				turkishDirect: "somon",
				englishDirect: "salmon oil cat coat skin omega-3",
				englishSynonym: "salmon oil cat",
				channels: ["crossref"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				discoveryConcurrency: 1,
				searchFn: async (p) => {
					seen.push(p.query);
					return { results: [] };
				},
			},
		);
		assert.equal(seen.filter((q) => q === "salmon oil cat").length, 1, `unexpected duplicate calls: ${JSON.stringify(seen)}`);
	});

	it("ENG-17: Pass-0 linked DOI is batch-hydrated in Pass 1 before non-batched arXiv worker runs", async (t) => {
		const ws = makeWorkspace("katip-eng17-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const arxivQueries: string[] = [];
		await runBatchScrape(
			{
				workspace: ws,
				slug: "linked-arxiv",
				turkishDirect: "migren",
				englishDirect: "migraine",
				channels: ["biorxiv"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				useBatchMatrix: true,
				batchHydrators: {
					openalex: async (dois) =>
						dois.includes("10.1101/2024.01.01")
							? new Map([["10.1101/2024.01.01", { doi: "10.1101/2024.01.01", publishedVersionDoi: "10.1000/linked.pub" }]])
							: new Map(),
					semanticscholar: async (dois) =>
						dois.includes("10.1000/linked.pub")
							? new Map([["10.1000/linked.pub", { doi: "10.1000/linked.pub", title: "Linked Pub", externalIds: { ArXiv: "2402.99999" } }]])
							: new Map(),
					pubmed: emptyHydrator,
					europepmc: emptyHydrator,
					crossref: emptyHydrator,
					datacite: emptyHydrator,
				},
				searchFn: async (p: ScienceDatabaseSearchParams) => {
					if (p.source === "biorxiv" && p.query === "migraine") {
						return { results: [{ title: "Pre", authors: ["A, B."], year: 2024, doi: "10.1101/2024.01.01" }] };
					}
					if (p.source === "arxiv") arxivQueries.push(p.query);
					return { results: [] };
				},
			},
		);
		assert.deepEqual(arxivQueries, ["2402.99999"]);
	});

	it("ENG-18: CSL-JSON keeps language, ISSN, version, doiResolution, non-DOI publisherUrl; primaryUrlOf skips empty url", () => {
		const item = JSON.parse(
			serializeScrapeCslJson([
				makeRec({
					doi: "10.1000/x",
					doiUrl: "https://doi.org/10.1000/x",
					url: "https://doi.org/10.1000/x",
					publisherUrl: "https://journal.example/x",
					language: "tr",
					issn: "1234-5678",
					version: "publishedVersion",
					doiResolution: "crossref",
				}),
			]),
		)[0] as { URL?: string; language?: string; ISSN?: string; custom?: { katip?: Record<string, unknown> } };
		assert.equal(item.URL, "https://journal.example/x");
		assert.equal(item.language, "tr");
		assert.equal(item.ISSN, "1234-5678");
		assert.equal(item.custom?.katip?.version, "publishedVersion");
		assert.equal(item.custom?.katip?.doiResolution, "crossref");

		const bib = serializeScrapeBibtex([makeRec({ url: "", publisherUrl: "https://pub.example/1" })]);
		assert.ok(bib.includes("url = {https://pub.example/1}"));
	});

	it("ENG-19: writeScrapeBundle cleans 0-byte report reservation on sibling collision or report-omitted failure", (t) => {
		const ws = makeWorkspace("katip-eng19-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const alloc1 = allocateScrapePaths(ws, "leak-sibling");
		writeFileSync(alloc1.bibPath.absolute, "existing\n", "utf8");
		assert.throws(
			() => writeScrapeBundle(alloc1, { report: "# r\n", provenance: "# p\n", bib: "@misc{a}\n" }),
			(err: unknown) => (err as { code?: string })?.code === "E_SCRAPE_BUNDLE_EXISTS",
		);
		assert.equal(existsSync(alloc1.reportPath.absolute), false, "0-byte report reservation must be cleaned up");
		assert.equal(readFileSync(alloc1.bibPath.absolute, "utf8"), "existing\n");

		const alloc2 = allocateScrapePaths(ws, "leak-noreport");
		assert.throws(() => writeScrapeBundle(alloc2, { provenance: "# p\n", csv: 42 as unknown as string }));
		assert.equal(existsSync(alloc2.reportPath.absolute), false, "0-byte report reservation must be cleaned even when contents omits report");
	});

	it("ENG-20: verifyIntegrity headers and summaryText surface metadata retractions even when RW cache is absent", async (t) => {
		const ws = makeWorkspace("katip-eng20-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const res = await runBatchScrape(
			{
				workspace: ws,
				slug: "ret-no-cache",
				turkishDirect: "migren",
				englishDirect: "migraine",
				channels: ["openalex"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
				verifyIntegrity: true,
			},
			{
				unpaywallEmail: null,
				retractionWatchCachePath: join(ws, "missing-rw.csv"),
				searchFn: async (p) =>
					p.source === "openalex" && p.query.includes("migraine")
						? { results: [{ title: "Bad Paper", authors: ["A, B."], year: 2024, doi: "10.1000/bad.1", isRetracted: true }] }
						: { results: [] },
			},
		);
		assert.equal(res.integritySummary?.retracted, 1);
		assert.match(res.summaryText, /1 geri çekilmiş/);
		assert.match(readFileSync(join(ws, res.reportPath), "utf8"), /Bütünlük denetimi:.*1 geri çekilmiş/);
		assert.match(readFileSync(join(ws, res.provenancePath), "utf8"), /Bütünlük denetimi:.*1 geri çekilmiş/);
	});

	it("ENG-21: channelStats reports 'blocked' (not 'empty') when multilingual channel has ok(0) + blocked", async (t) => {
		const ws = makeWorkspace("katip-eng21-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const res = await runBatchScrape(
			{
				workspace: ws,
				slug: "mixed-blocked",
				turkishDirect: "migren",
				englishDirect: "migraine",
				channels: ["openalex"],
				skipSciDb: true,
				exportFormats: [],
				saveToLibrary: false,
			},
			{
				unpaywallEmail: null,
				searchFn: async (p) => (p.query.includes("migraine") ? { blocked: true, status: "blocked", note: "403 WAF" } : { results: [] }),
			},
		);
		assert.equal(res.channelStats?.[0]?.status, "blocked");
	});
});

describe("scraper audit — engine LOW fixes", () => {
	it("ENG-22 & ENG-29: prepareArguments preserves exportFormats '[]' and skips whitespace-only LENS_API_KEY", async (t) => {
		const tool = getBatchScrapeTool();
		const prep = tool.prepareArguments({ slug: "x", turkishDirect: "a", englishDirect: "b", exportFormats: "[]" });
		assert.deepEqual(prep.exportFormats, []);

		const ws = makeWorkspace("katip-eng29-");
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		delete process.env.LENS_API_KEY;
		delete process.env.DIMENSIONS_API_KEY;
		writeFileSync(join(ws, ".env"), 'LENS_API_KEY="   "\nDIMENSIONS_API_KEY="  "\n', "utf8");
		let paidCalls = 0;
		await runBatchScrape(
			{ workspace: ws, slug: "ws-keys", turkishDirect: "migren", englishDirect: "migraine", skipSciDb: true, exportFormats: [], saveToLibrary: false },
			{
				unpaywallEmail: null,
				searchFn: async (p) => {
					if (p.source === "lens" || p.source === "dimensions") paidCalls += 1;
					return { results: [] };
				},
			},
		);
		assert.equal(paidCalls, 0);
	});

	it("ENG-24: CSV formula guard neutralizes leading whitespace or newline before =/+/-/@", () => {
		const csv = serializeScrapeCsv([makeRec({ title: " =CMD()", abstract: "\n=1+1" })]);
		const row = csv.split("\r\n")[1]!;
		assert.ok(row.includes("' =CMD()"), `expected guarded leading space formula, got: ${row}`);
		assert.ok(row.includes(`"'\n=1+1"`), `expected guarded leading newline formula, got: ${row}`);
	});

	it("ENG-25, ENG-26, ENG-27 & ENG-28: renderScrapeOutputs topic/reason sanitization, URL-safe sanitizeHomePath, en-US APA & fallback doiStats", () => {
		assert.equal(
			sanitizeHomePath("See https://example.org/home/alice/paper and /home/alice/.katip/x"),
			"See https://example.org/home/alice/paper and ~/.katip/x",
		);
		const enApa = formatApa7Citation(makeRec({ authors: ["ivan petrov"], issue: "42", url: "" }), 1, {
			locale: "en-US",
			abbreviateAuthors: true,
		} as never);
		assert.equal(enApa, "[1] petrov, I. (2024). Test Study. Journal of Testing, (42). URL not provided");

		const rendered = renderScrapeOutputs({
			slug: "san",
			topic: "AI\n```",
			queries: { turkishDirect: "a", turkishSynonym: null, englishDirect: "b", englishSynonym: null },
			scopeRows: [],
			records: [makeRec({ doi: "10.1000/a", doiUrl: "https://doi.org/10.1000/a" })],
			provenanceRows: [
				{
					stage: "keşif",
					source: "scidb",
					language: "—",
					query: "10.1000/a",
					status: "error",
					returned: null,
					reason: "ENOENT C:\\Users\\secretuser\\.katip\\cookie.json",
				},
			],
		});
		assert.equal(rendered.lint.ok, true);
		assert.ok(!rendered.provenance.includes("secretuser"));
		assert.match(rendered.provenance, /çözülen\/mevcut 1, çözülemeyen 0/);
	});

	it("ENG-30.1: resolveMissingDoisParallel logs linked DOI and doiResolution='arxiv' for published_doi hits", async () => {
		const prov: ScrapeProvenanceRow[] = [];
		const rec = extractScrapeRecord({ title: "Arxiv Paper", authors: ["Doe, J."], year: 2024, arxivId: "2401.12345" }, "openalex");
		await resolveMissingDoisParallel({
			records: [rec],
			provenanceRows: prov,
			attemptedArxivIds: new Set(),
			extractRecord: extractScrapeRecord,
			mergeInto: mergeScrapeInto,
			searchFn: async () => ({ results: [{ title: "Arxiv Paper", arxiv_id: "2401.12345", published_doi: "10.1000/pub.7" }] }),
		});
		assert.equal(rec.doi, "10.1000/pub.7");
		assert.equal(rec.doiResolution, "arxiv");
		assert.equal(prov[0]?.linked, "10.1000/pub.7");
	});
});
