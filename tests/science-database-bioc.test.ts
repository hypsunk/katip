import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { resetNcbiRateLimitForTests, withNcbiRateLimit } from "../extensions/research-tools/databases/ncbi-rate-limit.js";
import { buildPmcFullTextLinks, searchBioc, setBiocTransportForTests } from "../extensions/research-tools/databases/science-database-bioc.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalNcbiGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

process.env.KATIP_NO_REQUEST_PACING = "1";

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	if (originalNcbiGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalNcbiGap;
	resetNcbiRateLimitForTests();
	setBiocTransportForTests({});
});

after(() => {
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function biocCollectionFixture(pmcid = "PMC7029759") {
	return [{
		bioctype: "BioCCollection",
		documents: [{
			id: pmcid,
			infons: { license: "CC BY" },
			passages: [
				{
					offset: 0,
					infons: {
						section_type: "TITLE",
						type: "front",
						"article-id_doi": "10.1038/s41586-020-2008-3",
						"article-id_pmc": pmcid,
						"article-id_pmid": "32015508",
						year: "2020",
						name_0: "surname:Zhou;given-names:Peng",
					},
					text: "A pneumonia outbreak associated with a new coronavirus of probable bat origin",
				},
				{
					offset: 100,
					infons: { section_type: "ABSTRACT", type: "abstract" },
					text: "Since the outbreak of severe acute respiratory syndrome in 2002, bats have been identified as natural reservoirs.",
				},
				{
					offset: 250,
					infons: { section_type: "METHODS", type: "paragraph" },
					text: "Samples were collected and sequenced using metagenomic RNA sequencing.",
				},
			],
		}],
	}];
}

function biocXmlFixture(pmcid = "PMC7029759"): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<collection>
  <document>
    <id>${pmcid}</id>
    <infon key="license">CC BY</infon>
    <passage>
      <infon key="section_type">TITLE</infon>
      <infon key="type">front</infon>
      <infon key="article-id_doi">10.1038/s41586-020-2008-3</infon>
      <infon key="article-id_pmid">32015508</infon>
      <infon key="year">2020</infon>
      <offset>0</offset>
      <text>Bat coronavirus study</text>
    </passage>
    <passage>
      <infon key="section_type">ABSTRACT</infon>
      <infon key="type">abstract</infon>
      <offset>50</offset>
      <text>Full XML abstract text for BioC.</text>
    </passage>
  </document>
</collection>`;
}

test("buildPmcFullTextLinks normalizes PMCID, bare digits, and PMC URLs and rejects invalid IDs", () => {
	const expected = {
		europePmcFullTextXmlUrl: "https://www.ebi.ac.uk/europepmc/webservices/rest/PMC7029759/fullTextXML",
		ncbiBiocJsonUrl: "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC7029759/unicode",
		ncbiBiocXmlUrl: "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_xml/PMC7029759/unicode",
	};
	assert.deepEqual(buildPmcFullTextLinks("pmc7029759"), expected);
	assert.deepEqual(buildPmcFullTextLinks("7029759"), expected);
	assert.deepEqual(buildPmcFullTextLinks("https://pmc.ncbi.nlm.nih.gov/articles/PMC7029759/"), expected);
	assert.deepEqual(buildPmcFullTextLinks("https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7029759/"), expected);

	assert.throws(() => buildPmcFullTextLinks(""), /PMCID/);
	assert.throws(() => buildPmcFullTextLinks("not-a-pmc-id"), /PMCID/);
});

test("searchBioc parses BioC_json documents, passages, fullTextLinks, and abstractChars truncation", async () => {
	const requestedUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		requestedUrls.push(url);
		return jsonResponse(biocCollectionFixture("PMC7029759"));
	};

	const result = await searchBioc({
		query: "PMC7029759",
		abstractChars: 45,
	});
	const rows = result.results as Array<Record<string, unknown>>;

	assert.equal(result.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(result.source, "bioc");
	assert.equal(result.mode, "bioc_json");
	assert.equal(result.returned, 1);
	assert.equal(requestedUrls[0], "https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC7029759/unicode");
	assert.equal(rows[0]?.pmcid, "PMC7029759");
	assert.equal(rows[0]?.pmid, "32015508");
	assert.equal(rows[0]?.doi, "10.1038/s41586-020-2008-3");
	assert.equal(rows[0]?.year, 2020);
	assert.equal(rows[0]?.license, "CC BY");
	assert.deepEqual(rows[0]?.authors, ["Peng Zhou"]);
	assert.equal(rows[0]?.passageCount, 3);
	assert.ok((rows[0]?.abstract as string).length <= 48);
	assert.ok((rows[0]?.abstract as string).endsWith("..."));
	assert.deepEqual(rows[0]?.fullTextLinks, buildPmcFullTextLinks("PMC7029759"));
});

test("searchBioc supports comma-separated PMCIDs, PMIDs, and DOI->idconv resolution", async () => {
	const requestedUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		requestedUrls.push(url);
		if (url.includes("idconv")) {
			return jsonResponse({
				status: "ok",
				records: [{ "requested-id": "10.1038/s41586-020-2008-3", pmcid: "PMC7029759", pmid: "32015508" }],
			});
		}
		return jsonResponse([
			...biocCollectionFixture("PMC7029759"),
			...biocCollectionFixture("PMC1790863"),
		]);
	};

	const result = await searchBioc({
		query: "PMC1790863, 32015508, 10.1038/s41586-020-2008-3",
		limit: 5,
	});
	assert.equal(requestedUrls.some((u) => u.includes("pmc.ncbi.nlm.nih.gov/tools/idconv")), true);
	assert.equal(requestedUrls.some((u) => u.includes("/BioC_json/PMC1790863,32015508,PMC7029759/unicode")), true);
	assert.equal(result.returned, 2);
});

test("searchBioc handles HTTP 200 text/html [Error] : No result can be found without SyntaxError", async () => {
	globalThis.fetch = async () => new Response("[Error] : No result can be found. <BR>", {
		status: 200,
		headers: { "content-type": "text/html; charset=UTF-8" },
	});

	const result = await searchBioc({ query: "PMC999999999" });
	assert.equal(result.returned, 0);
	assert.deepEqual(result.results, []);
	assert.deepEqual(result.not_found, ["PMC999999999"]);
});

test("searchBioc supports BioC_xml mode and falls back from broken JSON to BioC_xml", async () => {
	const requestedUrls: string[] = [];
	globalThis.fetch = async (input) => {
		const url = String(input instanceof Request ? input.url : input);
		requestedUrls.push(url);
		if (url.includes("/BioC_json/")) {
			return new Response("{broken-json", { status: 200, headers: { "content-type": "application/json" } });
		}
		return new Response(biocXmlFixture("PMC7029759"), {
			status: 200,
			headers: { "content-type": "application/xml" },
		});
	};

	const fallbackResult = await searchBioc({ query: "PMC7029759" });
	assert.equal(fallbackResult.mode, "bioc_xml_fallback");
	assert.equal(fallbackResult.returned, 1);
	assert.equal((fallbackResult.results as Array<Record<string, unknown>>)[0]?.title, "Bat coronavirus study");
	assert.equal(requestedUrls.length, 2);

	requestedUrls.length = 0;
	const explicitXml = await searchBioc({ query: "bioc_xml:PMC7029759" });
	assert.equal(explicitXml.mode, "bioc_xml");
	assert.equal(requestedUrls.length, 1);
	assert.match(requestedUrls[0]!, /\/BioC_xml\/PMC7029759\/unicode$/);
});

test("searchBioc rejects non-not_found HTML error pages and persistently malformed responses cleanly", async () => {
	globalThis.fetch = async () => new Response("<html><body>Gateway Maintenance</body></html>", {
		status: 200,
		headers: { "content-type": "text/html" },
	});
	await assert.rejects(
		() => searchBioc({ query: "PMC7029759" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !/Gateway Maintenance/.test(err.message),
	);

	globalThis.fetch = async () => new Response("{broken", { status: 200, headers: { "content-type": "application/json" } });
	await assert.rejects(
		() => searchBioc({ query: "PMC7029759" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && !(err instanceof SyntaxError),
	);

	globalThis.fetch = async () => jsonResponse([]);
	const emptyResult = await searchBioc({ query: "PMC7029759" });
	assert.equal(emptyResult.returned, 0);
	assert.deepEqual(emptyResult.not_found, ["PMC7029759"]);
});

test("searchBioc retries 429/503 once, fails fast on long Retry-After, and aborts stalled bodies", async () => {
	setBiocTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
		return jsonResponse(biocCollectionFixture("PMC7029759"));
	};
	const ok = await searchBioc({ query: "PMC7029759" });
	assert.equal(calls, 2);
	assert.equal(ok.returned, 1);

	calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return new Response("", { status: 429, headers: { "retry-after": "60" } });
	};
	await assert.rejects(
		() => searchBioc({ query: "PMC7029759" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError && err.status === 429 && err.retryAfterMs === 60_000,
	);
	assert.equal(calls, 1);

	setBiocTransportForTests({ retryDelayMs: 0, timeoutMs: 50 });
	globalThis.fetch = async (_input, init) => {
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("[{"));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};
	await assert.rejects(
		() => searchBioc({ query: "PMC7029759" }),
		(err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
	);
});

test("withNcbiRateLimit paces www.ncbi.nlm.nih.gov BioC >= 400ms even with api_key, honors KATIP_NO_REQUEST_PACING and NCBI_MIN_REQUEST_GAP_MS", async () => {
	delete process.env.KATIP_NO_REQUEST_PACING;
	delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	resetNcbiRateLimitForTests();

	const biocWithKey = new URL("https://www.ncbi.nlm.nih.gov/research/bionlp/RESTful/pmcoa.cgi/BioC_json/PMC7029759/unicode?api_key=ignored");
	const starts: number[] = [];
	await Promise.all(Array.from({ length: 3 }, () =>
		withNcbiRateLimit(biocWithKey, async () => { starts.push(performance.now()); })));
	const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
	for (const gap of gaps) {
		assert.ok(gap >= 400, `expected BioC gap >=400ms even with api_key, saw ${gap.toFixed(0)}ms`);
	}

	// Empty NCBI_MIN_REQUEST_GAP_MS="" must NOT disable pacing.
	process.env.NCBI_MIN_REQUEST_GAP_MS = "";
	resetNcbiRateLimitForTests();
	const emptyOverrideStarts: number[] = [];
	await Promise.all(Array.from({ length: 2 }, () =>
		withNcbiRateLimit(biocWithKey, async () => { emptyOverrideStarts.push(performance.now()); })));
	assert.ok(emptyOverrideStarts[1]! - emptyOverrideStarts[0]! >= 400, "empty NCBI_MIN_REQUEST_GAP_MS must not bypass BioC pacing");

	// Explicit numeric NCBI_MIN_REQUEST_GAP_MS override works.
	process.env.NCBI_MIN_REQUEST_GAP_MS = "50";
	resetNcbiRateLimitForTests();
	const overrideStarts: number[] = [];
	await Promise.all(Array.from({ length: 2 }, () =>
		withNcbiRateLimit(biocWithKey, async () => { overrideStarts.push(performance.now()); })));
	assert.ok(overrideStarts[1]! - overrideStarts[0]! >= 35, "explicit NCBI_MIN_REQUEST_GAP_MS=50 should apply");

	// KATIP_NO_REQUEST_PACING=1 bypasses wait completely.
	delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	process.env.KATIP_NO_REQUEST_PACING = "1";
	resetNcbiRateLimitForTests();
	const fastStarts: number[] = [];
	await Promise.all(Array.from({ length: 4 }, () =>
		withNcbiRateLimit(biocWithKey, async () => { fastStarts.push(performance.now()); })));
	const span = Math.max(...fastStarts) - Math.min(...fastStarts);
	assert.ok(span < 80, `expected KATIP_NO_REQUEST_PACING=1 to bypass delay, saw ${span.toFixed(0)}ms`);
});
