import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { runWithAdapterSignal } from "../extensions/research-tools/databases/adapter-signal.js";
import { searchArxiv } from "../extensions/research-tools/databases/science-database-arxiv.js";
import { resolveArxivDoisBatch } from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import { searchBioc, setBiocTransportForTests } from "../extensions/research-tools/databases/science-database-bioc.js";
import { citationContexts } from "../extensions/research-tools/databases/science-database-citation-contexts.js";
import { searchCitedBy } from "../extensions/research-tools/databases/science-database-cited-by.js";
import { searchClinicalTrials, setClinicalTrialsTransportForTests } from "../extensions/research-tools/databases/science-database-clinicaltrials.js";
import { isEuropePmcFullTextQuery, searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { fetchEuropePmcJson, fetchEuropePmcText, setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { ScienceDatabaseRequestError, setSemanticScholarRetryForTests } from "../extensions/research-tools/databases/science-database-http.js";
import { searchOpenAlex } from "../extensions/research-tools/databases/science-database-openalex.js";
import { searchExactOpenAlex } from "../extensions/research-tools/databases/science-database-openalex-exact.js";
import { searchPreprints } from "../extensions/research-tools/databases/science-database-preprints.js";
import { searchPubMed, setRetryBaseDelayForTests } from "../extensions/research-tools/databases/science-database-pubmed.js";
import { parseFullTextXml, parsePubmedArticles } from "../extensions/research-tools/databases/science-database-pubmed-parsers.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";

const originalFetch = globalThis.fetch;
const originalPacing = process.env.KATIP_NO_REQUEST_PACING;
const originalKatipHome = process.env.KATIP_HOME;
const originalOpenAlexKey = process.env.OPENALEX_API_KEY;
const originalS2Key = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalNcbiKey = process.env.NCBI_API_KEY;
const isolatedHome = mkdtempSync(join(tmpdir(), "katip-audit-global-a-"));

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

beforeEach(() => {
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.KATIP_HOME = isolatedHome;
	delete process.env.OPENALEX_API_KEY;
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	delete process.env.NCBI_API_KEY;
	setBiocTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	setClinicalTrialsTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 2_000 });
	setSemanticScholarRetryForTests({ maxAttempts: 1, baseRetryDelayMs: 0, maxRetryWaitMs: 0 });
	setRetryBaseDelayForTests(0);
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	setBiocTransportForTests({});
	setClinicalTrialsTransportForTests({});
	setEuropePmcTransportForTests({});
	setSemanticScholarRetryForTests({});
	setRetryBaseDelayForTests(undefined);
	if (originalPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
	else process.env.KATIP_NO_REQUEST_PACING = originalPacing;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
	if (originalOpenAlexKey === undefined) delete process.env.OPENALEX_API_KEY;
	else process.env.OPENALEX_API_KEY = originalOpenAlexKey;
	if (originalS2Key === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalS2Key;
	if (originalNcbiKey === undefined) delete process.env.NCBI_API_KEY;
	else process.env.NCBI_API_KEY = originalNcbiKey;
});

after(() => {
	rmSync(isolatedHome, { recursive: true, force: true });
});

test("H1: parseFullTextXml preserves inline JATS markup without dropping text or gluing words", () => {
	const xml = `<article><front><article-meta>
		<title-group><article-title>Effects of <italic>BRCA1</italic> mutation</article-title></title-group>
		<abstract><p>H<sub>2</sub>O at 10<sup>6</sup> cells/mL.</p></abstract>
	</article-meta></front><body>
		<sec><title>Analysis of <italic>TP53</italic></title>
			<p>Drug <italic>remdesivir</italic> reduced mortality (<xref ref-type="bibr" rid="r1">1</xref>) at 10<sup>6</sup> CFU.</p>
		</sec>
	</body></article>`;
	const r = parseFullTextXml(xml, "PMC1") as { title?: string; abstract?: string; sections: Array<{ title: string; textSnippet: string }> };
	assert.equal(r.title, "Effects of BRCA1 mutation");
	assert.equal(r.abstract, "H2O at 106 cells/mL.");
	assert.equal(r.sections[0]?.title, "Analysis of TP53");
	assert.equal(r.sections[0]?.textSnippet, "Analysis of TP53 Drug remdesivir reduced mortality (1) at 106 CFU.");

	const pm = parsePubmedArticles(`<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article>
		<ArticleTitle>T</ArticleTitle>
		<AuthorList><Author><LastName>Doe</LastName><AffiliationInfo><Affiliation>Dept of <i>Medicine</i>, Univ X</Affiliation></AffiliationInfo></Author></AuthorList>
	</Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`);
	const aff = ((pm[0]?.authors as Array<{ affiliations: string[] }>)[0]?.affiliations[0]) ?? "";
	assert.match(aff, /Medicine/);
});

test("H2: parseFullTextXml handles structured abstract, multi-abstract, nested sec, body p, multi-license, and restrictive license", () => {
	const xml = `<article xmlns:xlink="http://www.w3.org/1999/xlink"><front><article-meta>
		<title-group><article-title>T</article-title></title-group>
		<abstract><sec><title>Background</title><p>Bg text.</p></sec><sec><title>Results</title><p>Res text.</p></sec></abstract>
		<permissions>
			<license license-type="publisher-specific" xlink:href="https://example.org/closed"/>
			<license license-type="cc-by" xlink:href="https://creativecommons.org/licenses/by/4.0/"/>
		</permissions>
	</article-meta></front><body>
		<sec><title>Methods</title><sec><title>Cohort</title><p>120 patients enrolled.</p></sec></sec>
	</body></article>`;
	const r = parseFullTextXml(xml, "PMC2") as { abstract?: string; license?: { type?: string; isOpenAccess?: boolean }; sections: Array<{ textSnippet: string }> };
	assert.equal(r.abstract, "Background Bg text. Results Res text.");
	assert.equal(r.license?.type, "cc-by");
	assert.equal(r.license?.isOpenAccess, true);
	assert.match(r.sections[0]?.textSnippet ?? "", /Cohort 120 patients enrolled/);

	const multiAbs = parseFullTextXml(`<article><front><article-meta>
		<abstract abstract-type="graphical"><p>Graphical summary.</p></abstract>
		<abstract><p>Main abstract text.</p></abstract>
		<permissions><license license-type="publisher-specific" xlink:href="https://example.org/all-rights-reserved"/></permissions>
	</article-meta></front><body><p>Unsectioned letter text.</p></body></article>`, "PMC3") as {
		abstract?: string; license?: { isOpenAccess?: boolean }; sectionCount: number; sections: Array<{ textSnippet: string }>;
	};
	assert.equal(multiAbs.abstract, "Main abstract text.");
	assert.equal(multiAbs.license?.isOpenAccess, false);
	assert.equal(multiAbs.sectionCount, 1);
	assert.match(multiAbs.sections[0]?.textSnippet ?? "", /Unsectioned letter text/);
});

test("H3: PubMed ecitmatch.cgi rejects NOT_FOUND and AMBIGUOUS sentinels instead of reporting status found", async () => {
	globalThis.fetch = async () => new Response(
		"Nature|2020|580||Smith|citation-2|AMBIGUOUS\nNature|2020|580|999|Smith|citation-1|NOT_FOUND;INVALID_JOURNAL\nNature|2022|604|123|Doudna|citation-3|35486828\n",
		{ status: 200 },
	);
	const r = await searchPubMed({
		query: "citation journal=Nature year=2020 volume=580 first_page=999 author=Smith; journal=Nature year=2020 volume=580 author=Smith; journal=Nature year=2022 volume=604 first_page=123 author=Doudna",
	});
	const rows = r.results as Array<{ key?: string; pmid?: string; status?: string; pubmedUrl?: string }>;
	assert.equal(rows[0]?.status, "not_found");
	assert.equal(rows[0]?.pmid, undefined);
	assert.equal(rows[0]?.pubmedUrl, undefined);
	assert.equal(rows[1]?.status, "ambiguous");
	assert.equal(rows[1]?.pmid, undefined);
	assert.equal(rows[2]?.status, "found");
	assert.equal(rows[2]?.pmid, "35486828");
});

test("H4: BioC avoids fabricating PMCID/PMID across ID spaces and excludes REF passage authors/year", async () => {
	globalThis.fetch = async () => jsonRes([{
		documents: [
			{
				id: "32015508",
				infons: {},
				passages: [
					{ offset: 0, infons: { section_type: "TITLE", type: "front", "article-id_pmid": "32015508", "article-id_pmc": "7029759", name_0: "surname:Zhou;given-names:Peng" }, text: "Paper A" },
					{ offset: 100, infons: { section_type: "REF", type: "ref", year: "1998", name_0: "surname:CitedAuthor;given-names:Bob" }, text: "Ref 1" },
				],
			},
			{
				id: "7029759",
				infons: { name_0: "surname:DocAuth;given-names:Jane" },
				passages: [
					{ offset: 0, infons: { section_type: "TITLE", type: "front", "article-id_pmc": "7029759" }, text: "Paper B" },
				],
			},
		],
	}]);
	const r = await searchBioc({ query: "32015508, PMC7029759" });
	const rows = r.results as Array<{ pmcid?: string; pmid?: string; year?: number; authors: string[]; url?: string }>;
	assert.equal(rows[0]?.pmcid, "PMC7029759");
	assert.equal(rows[0]?.pmid, "32015508");
	assert.equal(rows[0]?.year, undefined);
	assert.deepEqual(rows[0]?.authors, ["Peng Zhou"]);
	assert.equal(rows[0]?.url, "https://pmc.ncbi.nlm.nih.gov/articles/PMC7029759/");
	assert.equal(rows[1]?.pmcid, "PMC7029759");
	assert.equal(rows[1]?.pmid, undefined);
	assert.deepEqual(rows[1]?.authors, ["Jane DocAuth"]);
});

test("H5: Europe PMC full-text queries pmcid:<digits> and pmcid=<digits> as PMCID, not PMID", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (u) => {
		seen.push(String(u));
		return jsonRes({ resultList: { result: [] } });
	};
	assert.equal(isEuropePmcFullTextQuery("pmcid:5815332"), true);
	const r1 = await searchEuropePmcFullText({ query: "pmcid:5815332" });
	const r2 = await searchEuropePmcFullText({ query: "fulltext: pmcid=5815332" });
	assert.equal(new URL(seen[0]!).searchParams.get("query"), "PMCID:PMC5815332");
	assert.equal((r1.results as Array<{ inputIdType: string; inputId: string }>)[0]?.inputIdType, "pmcid");
	assert.equal((r1.results as Array<{ inputId: string }>)[0]?.inputId, "PMC5815332");
	assert.equal(new URL(seen[1]!).searchParams.get("query"), "PMCID:PMC5815332");
	assert.equal((r2.results as Array<{ inputIdType: string }>)[0]?.inputIdType, "pmcid");
});

test("H6 & M8: ClinicalTrials post-filters by StartDate, preserves full date_from/date_to, and accepts date-only queries", async () => {
	const seen: URL[] = [];
	globalThis.fetch = async (u) => {
		seen.push(new URL(String(u)));
		return jsonRes({
			totalCount: 1,
			studies: [{
				protocolSection: {
					identificationModule: { nctId: "NCT04280705", briefTitle: "ACTT-1" },
					statusModule: {
						startDateStruct: { date: "2020-02-21" },
						completionDateStruct: { date: "2020-05-21" },
						lastUpdatePostDateStruct: { date: "2021-01-15" },
					},
				},
			}],
		});
	};
	const r = await searchClinicalTrials({ query: "remdesivir year_from=2020 year_to=2020" });
	assert.equal(r.returned, 1);

	await searchClinicalTrials({ query: "remdesivir date_from=2024-06-15 date_to=2024-06-20" });
	assert.equal(seen[1]?.searchParams.get("filter.advanced"), "AREA[StartDate]RANGE[2024-06-15,2024-06-20]");

	const dateOnly = await searchClinicalTrials({ query: "year_from=2020 year_to=2020" });
	assert.equal(dateOnly.returned, 1);
});

test("H7: Europe PMC parseJats survives out-of-range entities, <sec/>, <fig/>, CDATA, inline captions, and <back> titles", async () => {
	const xml = `<article>
		<body>
			<sec id="s0" sec-type="empty"/>
			<sec id="s1" sec-type="intro">
				<title>Intro</title>
				<p>Before &#9999999; &#x110000; &#38;lt;</p>
				<fig id="f1"/>
				<p>KEEP_AFTER_SELF_FIG</p>
				<fig id="f2"><label>Fig 2</label><caption><p>Expression of <italic>BRCA1</italic> at <italic>p</italic> &lt; 0.05.</p></caption></fig>
				<p><![CDATA[KEEP_CDATA < 5]]></p>
			</sec>
		</body>
		<back><ref-list><ref><mixed-citation><article-title>WRONG_CITED_REF_TITLE</article-title></mixed-citation></ref></ref-list></back>
	</article>`;
	globalThis.fetch = async (u) => {
		if (String(u).includes("/search")) {
			return jsonRes({ resultList: { result: [{ id: "PMC1", source: "PMC", pmcid: "PMC1", title: "Search Hit Title", isOpenAccess: "Y" }] } });
		}
		return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
	};
	const r = await searchEuropePmcFullText({ query: "fulltext:PMC1" });
	const row = (r.results as Array<Record<string, unknown>>)[0]!;
	assert.equal(row.title, "Search Hit Title");
	assert.equal(row.pmid, undefined); // L4: PMC-only record must not populate pmid with PMC ID
	const sections = row.sections as Array<{ secType?: string; title?: string; textSnippet?: string }>;
	assert.equal(sections[0]?.secType, "empty");
	assert.equal(sections[0]?.textSnippet ?? "", "");
	assert.equal(sections[1]?.secType, "intro");
	assert.match(sections[1]?.textSnippet ?? "", /KEEP_AFTER_SELF_FIG/);
	assert.match(sections[1]?.textSnippet ?? "", /KEEP_CDATA < 5/);
	assert.match(sections[1]?.textSnippet ?? "", /&lt;/);
	const figs = row.figureCaptions as Array<{ caption?: string }>;
	assert.equal(figs[1]?.caption, "Expression of BRCA1 at p < 0.05.");
});

test("H8: fast-xml-parser adapters decode XML 1.0 numeric entities, preserve strings, and read arXiv attributed #text", async () => {
	const pm = parsePubmedArticles(`<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>0012345</PMID><Article>
		<ArticleTitle>TNF-&#x03b1; &#8804; 5 &amp; O&#39;Brien</ArticleTitle>
		<Abstract><AbstractText>Effect &#946; = 0.4 &#x2013; 0.8.</AbstractText></Abstract>
	</Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`);
	assert.equal(pm[0]?.pmid, "0012345");
	assert.equal(pm[0]?.title, "TNF-α ≤ 5 & O'Brien");
	assert.equal(pm[0]?.abstract, "Effect β = 0.4 – 0.8.");

	globalThis.fetch = async () => new Response(`<feed xmlns="http://www.w3.org/2005/Atom">
		<entry><id>http://arxiv.org/abs/2309.08600v1</id><title type="html">TNF-&#x03b1; Title</title><summary type="text">O&#39;Brien summary</summary><arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom" extra="1">10.1000/x</arxiv:doi></entry>
		<entry><id>http://arxiv.org/abs/2309.08601v1</id><title>1984</title><summary>true</summary></entry>
	</feed>`);
	const arx = await searchArxiv({ query: "2309.08600, 2309.08601" });
	const arxRows = arx.results as Array<{ title?: string; abstract?: string; doi?: string }>;
	assert.equal(arxRows[0]?.title, "TNF-α Title");
	assert.equal(arxRows[0]?.abstract, "O'Brien summary");
	assert.equal(arxRows[0]?.doi, "10.1000/x");
	assert.equal(arxRows[1]?.title, "1984");
	assert.equal(arxRows[1]?.abstract, "true");

	globalThis.fetch = async () => new Response(
		`<collection><document><id>PMC7029759</id><passage><infon key="section_type">TITLE</infon><offset>0</offset><text>true</text></passage><passage><infon key="section_type">ABSTRACT</infon><offset>10</offset><text>TNF-&#x03b1; &#8804; 1</text></passage></document></collection>`,
		{ status: 200, headers: { "content-type": "application/xml" } },
	);
	const bioc = await searchBioc({ query: "bioc_xml:PMC7029759" });
	const biocRow = (bioc.results as Array<{ title?: string; abstract?: string }>)[0]!;
	assert.equal(biocRow.title, "true");
	assert.equal(biocRow.abstract, "TNF-α ≤ 1");
});

test("H9: arXiv accepts uppercase IDs from resolveArxivDoi without OpenAlex fallback and matches legacy case in byId", async () => {
	const urls: string[] = [];
	globalThis.fetch = async (u) => {
		const s = String(u);
		urls.push(s);
		if (s.includes("semanticscholar")) return jsonRes({ externalIds: { DOI: "10.1000/test", ArXiv: "HEP-TH/9901001" } });
		if (s.includes("export.arxiv.org")) {
			return new Response(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/hep-th/9901001v1</id><title>String Theory</title></entry></feed>`);
		}
		throw new Error(`unexpected fallback URL: ${s}`);
	};
	const resolved = await scienceDatabaseSearch({ source: "arxiv", query: "10.1000/test" });
	assert.equal(resolved.source, "arxiv");
	assert.equal((resolved.results as Array<{ title?: string }>)[0]?.title, "String Theory");
	assert.equal(urls.some((u) => u.includes("openalex")), false);

	globalThis.fetch = async () => new Response(
		`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/math.GT/0309136v1</id><title>Topology</title></entry></feed>`,
	);
	const legacy = await searchArxiv({ query: "math.gt/0309136" });
	assert.equal(legacy.n_found, 1);
	assert.deepEqual(legacy.not_found, []);
});

test("H10: cited_by Europe PMC rejects conflicting-DOI hits instead of fetching wrong paper citations", async () => {
	const urls: string[] = [];
	globalThis.fetch = async (u) => {
		urls.push(String(u));
		if (String(u).includes("/search")) {
			return jsonRes({ resultList: { result: [{ source: "MED", id: "99999999", doi: "10.1000/DIFFERENT" }] } });
		}
		throw new Error("should not fetch /citations for wrong DOI");
	};
	const r = await searchCitedBy({ query: "sources=europepmc 10.1000/target" });
	assert.equal(r.returned, 0);
	assert.equal(urls.length, 1);
});

test("H11: resolveArxivDoisBatch deduplicates remote DOIs, rejects conflicting DOI, and flags non-array/truncated 200 as error", async () => {
	const bodies: Array<{ ids: string[] }> = [];
	globalThis.fetch = async (_u, init) => {
		bodies.push(JSON.parse(String(init?.body)));
		return jsonRes([{ externalIds: { DOI: "10.1000/WRONG", ArXiv: "2301.00001" } }]);
	};
	const m1 = await resolveArxivDoisBatch(["10.1000/a", "10.1000/A", "https://doi.org/10.1000/a"]);
	assert.deepEqual(bodies[0]?.ids, ["DOI:10.1000/a"]);
	assert.equal(m1.get("10.1000/a")?.status, "error");

	globalThis.fetch = async () => jsonRes({ error: "unexpected object" });
	const m2 = await resolveArxivDoisBatch(["10.1000/b"]);
	assert.equal(m2.get("10.1000/b")?.status, "error");

	globalThis.fetch = async () => jsonRes([{ externalIds: { DOI: "10.1000/c1", ArXiv: "2301.00001" } }]);
	const m3 = await resolveArxivDoisBatch(["10.1000/c1", "10.1000/c2"]);
	assert.equal(m3.get("10.1000/c1")?.status, "error");
	assert.equal(m3.get("10.1000/c2")?.status, "error");
});

test("M1: PubMed copyrightStatus does not attribute license-less PMC XML as source pmc", async () => {
	globalThis.fetch = async (u) => {
		const s = String(u);
		if (s.includes("idconv")) return jsonRes({ records: [{ "requested-id": "12345", pmid: "12345", pmcid: "PMC12345" }] });
		if (s.includes("efetch")) {
			return new Response("<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>12345</PMID><Article><ArticleTitle>T</ArticleTitle><Abstract><CopyrightInformation>© 2022 Author</CopyrightInformation></Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>");
		}
		return new Response("<article><front><article-meta><title-group><article-title>T</article-title></title-group></article-meta></front><body/></article>");
	};
	const r = await searchPubMed({ query: "copyright:12345" });
	const rows = r.results as Array<{ source: string }>;
	assert.equal(rows[0]?.source, "pubmed");
	assert.deepEqual(r.summary, { totalChecked: 1, foundInPubmed: 1, foundInPmc: 0, notFound: 0, openAccessCount: 0 });
});

test("M2: OpenAlex exactGetWork enforces OPEN_ABSTRACT_LICENSES and workLicense checks best_oa_location & CC URLs", async () => {
	globalThis.fetch = async () => jsonRes({
		id: "https://openalex.org/W1/",
		ids: { pmcid: "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC123/" },
		primary_location: { license: "publisher-specific" },
		best_oa_location: { license: "elsevier-specific" },
		abstract_inverted_index: { Closed: [0], abstract: [1] },
	});
	const closed = await searchExactOpenAlex("openalex_get_work:W1") as Record<string, unknown>;
	assert.equal(closed.abstract, undefined);
	assert.ok(closed.abstract_policy);
	assert.equal(closed.openalex_id, "W1"); // L1
	assert.equal(closed.url, "https://openalex.org/W1"); // L1
	assert.equal(closed.pmcid, "PMC123"); // L1

	globalThis.fetch = async () => jsonRes({
		id: "https://openalex.org/W2",
		primary_location: { license: "publisher-specific" },
		best_oa_location: { license: "https://creativecommons.org/licenses/by/4.0/" },
		abstract_inverted_index: { Green: [0], OA: [1], bad: [-1], frac: [0.5], "": [2] },
	});
	const green = await searchOpenAlex({ source: "openalex", query: "work:W2" });
	const gRow = (green.results as Array<{ abstractLicense?: string; abstract?: string }>)[0]!;
	assert.equal(gRow.abstractLicense, "cc-by");
	assert.equal(gRow.abstract, "Green OA");
});

test("M3, M4, M5: OpenAlex validates year_from, maps date_from/date_to, avoids 10.x topic hijack, escapes comma DOI, preserves issn:", async () => {
	const urls: URL[] = [];
	globalThis.fetch = async (u) => {
		urls.push(new URL(String(u)));
		return jsonRes({ meta: { count: 0 }, results: [] });
	};
	await assert.rejects(() => searchOpenAlex({ source: "openalex", query: "crispr year_from=notayear" }));
	await searchOpenAlex({ source: "openalex", query: "crispr date_from=2024-01-01 date_to=2024-12-31" });
	assert.equal(urls[0]?.searchParams.get("filter"), "from_publication_date:2024-01-01,to_publication_date:2024-12-31");

	await searchOpenAlex({ source: "openalex", query: "10.5 mg/kg caffeine performance" });
	assert.equal(urls[1]?.searchParams.get("search"), "10.5 mg/kg caffeine performance");

	await searchOpenAlex({ source: "openalex", query: "source:issn:1087-0156" });
	assert.equal(urls[2]?.pathname, "/sources/issn%3A1087-0156");

	await searchOpenAlex({ source: "openalex", query: "crispr source=issn:1087-0156" });
	assert.equal(urls[3]?.searchParams.get("filter"), "primary_location.source.issn:1087-0156");

	globalThis.fetch = async (u) => {
		urls.push(new URL(String(u)));
		return jsonRes({ id: "https://openalex.org/W42", title: "Comma DOI" });
	};
	await searchOpenAlex({ source: "openalex", query: "doi:10.1000/a,b" });
	assert.match(urls[4]!.pathname, /^\/works\/https%3A%2F%2Fdoi\.org%2F10\.1000%2Fa%2Cb$/i);
});

test("M6: Natural-language topic queries are not hijacked as command modes in PubMed, OpenAlex, and Preprints", async () => {
	const urls: URL[] = [];
	globalThis.fetch = async (u) => {
		urls.push(new URL(String(u)));
		return jsonRes({ esearchresult: { count: "0", idlist: [] }, hitCount: 0, resultList: { result: [] }, meta: { count: 0 }, results: [] });
	};
	const pm = await searchPubMed({ query: "link between obesity and diabetes" });
	assert.equal(pm.mode, "search");
	assert.match(urls[0]!.pathname, /esearch\.fcgi$/);

	const oa = await searchOpenAlex({ source: "openalex", query: "citation network analysis" });
	assert.equal(oa.mode, "work-search");
	assert.equal(urls[1]?.searchParams.get("search"), "citation network analysis");

	const pp1 = await searchPreprints({ source: "biorxiv", query: "ROR receptor signaling" }, "biorxiv");
	assert.equal(pp1.searchMode, "europepmc-topic");
	const pp2 = await searchPreprints({ source: "medrxiv", query: "published clinical trials of remdesivir" }, "medrxiv");
	assert.equal(pp2.searchMode, "europepmc-topic");
});

test("M7, M13, L1, L6: Preprints preserves inequalities/entities, reads record.funder, guards parens/dates/DOI/through/ROR slash", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (u) => {
		const s = String(u);
		seen.push(s);
		if (s.includes("europepmc")) {
			return jsonRes({ hitCount: 1, resultList: { result: [{ id: "PPR1", source: "PPR", doi: "10.1101/1", title: "H<sub>2</sub>O (p<0.05, effect>0.3) &#x03b1;", bookOrReportDetails: { publisher: "bioRxiv" } }] } });
		}
		if (s.includes("/funder/")) return jsonRes({ messages: [{ total: 1 }], collection: [{ doi: "10.1101/2", funder: [{ name: "EC", id: "00k4n6c32" }] }] });
		if (s.includes("/usage/")) return jsonRes({ messages: [], usage: [{ month: "2024-12" }, { month: "2025-01" }, { month: "2025-12" }, { month: "2026-01" }] });
		return jsonRes({ messages: [{ total: 0 }], collection: [] });
	};
	const t = await searchPreprints({ source: "biorxiv", query: "foo) OR (SRC:MED" }, "biorxiv");
	assert.equal((t.results as Array<{ title: string }>)[0]?.title, "H2O (p<0.05, effect>0.3) α");
	const q = new URL(seen[0]!).searchParams.get("query") ?? "";
	assert.ok(!q.includes("(foo) OR (SRC:MED)"), `unbalanced paren broke out: ${q}`);

	const f = await searchPreprints({ source: "biorxiv", query: "funder:https://ror.org/00k4n6c32/ 2025-01-01..2025-02-01" }, "biorxiv");
	assert.equal((f.results as Array<{ funding: unknown[] }>)[0]?.funding.length, 1);

	const usage = await searchPreprints({ source: "biorxiv", query: "usage-stats interval=monthly through=2025" }, "biorxiv");
	assert.deepEqual((usage.results as Array<{ month: string }>).map((x) => x.month), ["2024-12", "2025-01", "2025-12"]);

	await assert.rejects(() => searchPreprints({ source: "biorxiv", query: "crispr date_from=2024-02-31 date_to=2024-03-01" }, "biorxiv"));

	await searchPreprints({ source: "biorxiv", query: "10.1101/foo?bar#baz" }, "biorxiv");
	assert.match(seen.at(-1)!, /10\.1101\/foo%3Fbar%23baz\/na\/json$/);

	const doiFlag = await searchPreprints({ source: "biorxiv", query: "10.1101/2020.03.01.123456 abstracts=true" }, "biorxiv");
	assert.equal(doiFlag.searchMode, "doi");
});

test("M9: AbortSignal propagates without retry-after-abort across BioC, ClinicalTrials, arXiv, citationContexts, and PubMed", async () => {
	let ctCalls = 0;
	const ctAc = new AbortController();
	globalThis.fetch = async () => { ctCalls += 1; ctAc.abort(); throw new DOMException("aborted", "AbortError"); };
	await assert.rejects(() => searchClinicalTrials({ query: "asthma", signal: ctAc.signal }));
	assert.equal(ctCalls, 1);

	let biocCalls = 0;
	const biocAc = new AbortController();
	globalThis.fetch = async () => { biocCalls += 1; biocAc.abort(); throw new DOMException("aborted", "AbortError"); };
	await assert.rejects(() => runWithAdapterSignal(biocAc.signal, () => searchBioc({ query: "PMC7029759", signal: biocAc.signal })));
	assert.equal(biocCalls, 1);

	const biocDirectAc = new AbortController();
	biocDirectAc.abort();
	let biocDirectSawAbort = false;
	globalThis.fetch = async (_u, init) => { biocDirectSawAbort = Boolean(init?.signal?.aborted); throw new DOMException("aborted", "AbortError"); };
	await assert.rejects(() => searchBioc({ query: "PMC7029759", signal: biocDirectAc.signal }));
	assert.equal(biocDirectSawAbort, true);

	const arxAc = new AbortController();
	arxAc.abort();
	let arxSawAbort = false;
	globalThis.fetch = async (_u, init) => { arxSawAbort = Boolean(init?.signal?.aborted); throw new DOMException("aborted", "AbortError"); };
	await assert.rejects(() => runWithAdapterSignal(arxAc.signal, () => searchArxiv({ query: "2309.08600" })));
	assert.equal(arxSawAbort, true);

	const ccAc = new AbortController();
	ccAc.abort();
	await assert.rejects(() => citationContexts({ query: "CorpusId:1", signal: ccAc.signal }));

	const pmAc = new AbortController();
	pmAc.abort();
	await assert.rejects(() => searchPubMed({ query: "crispr", signal: pmAc.signal }), (err: unknown) => err instanceof Error && err.name === "AbortError");

	const epAc = new AbortController();
	epAc.abort();
	await assert.rejects(() => fetchEuropePmcText(new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/PMC1/fullTextXML"), epAc.signal));
});

test("M10: HTTP 200 error envelopes and HTML pages fail cleanly without false empty/retrieved or JSON SyntaxError retry", async () => {
	let epmcCalls = 0;
	globalThis.fetch = async () => { epmcCalls += 1; return new Response("<html>Maintenance</html>", { status: 200, headers: { "content-type": "text/html" } }); };
	await assert.rejects(
		() => fetchEuropePmcJson(new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=x")),
		(err: unknown) => err instanceof ScienceDatabaseRequestError,
	);
	assert.equal(epmcCalls, 1);

	globalThis.fetch = async (u) => {
		if (String(u).includes("/search")) return jsonRes({ resultList: { result: [{ id: "1", source: "MED", pmid: "1", pmcid: "PMC1", isOpenAccess: "Y" }] } });
		return new Response("<html><body>Maintenance</body></html>", { status: 200, headers: { "content-type": "text/html" } });
	};
	await assert.rejects(
		() => searchEuropePmcFullText({ query: "fulltext:PMC1" }),
		(err: unknown) => err instanceof ScienceDatabaseRequestError,
	);

	globalThis.fetch = async () => jsonRes({ error: "API rate limit exceeded", esearchresult: { ERROR: "Invalid query" } });
	await assert.rejects(() => searchPubMed({ query: "crispr" }), ScienceDatabaseRequestError);

	globalThis.fetch = async (u) => {
		if (String(u).includes("esearch")) return jsonRes({ esearchresult: { count: "1", idlist: ["999999999"] } });
		return jsonRes({ result: { "999999999": { uid: "999999999", error: "cannot get document summary" } } });
	};
	const ghost = await searchPubMed({ query: "x" });
	assert.deepEqual(ghost.results, []);
});

test("M11: BioC ids= and Europe PMC pmcid= split comma-separated lists; bioc_xml space & bioc_json explicit mode honored", async () => {
	const seen: string[] = [];
	globalThis.fetch = async (u) => {
		const s = String(u);
		seen.push(s);
		if (s.includes("/BioC_xml/")) {
			return new Response("<collection><source>PMC</source></collection>", { status: 200, headers: { "content-type": "application/xml" } });
		}
		return jsonRes([]);
	};
	await searchBioc({ query: "ids=PMC7029759,PMC1790863" });
	assert.match(seen[0]!, /\/BioC_json\/PMC7029759,PMC1790863\/unicode$/);

	const xmlSpace = await searchBioc({ query: "bioc_xml PMC7029759" });
	assert.equal(xmlSpace.mode, "bioc_xml");
	assert.match(seen[1]!, /\/BioC_xml\/PMC7029759\/unicode$/);

	let jsonCalls = 0;
	globalThis.fetch = async () => { jsonCalls += 1; return new Response("{broken", { status: 200, headers: { "content-type": "application/json" } }); };
	await assert.rejects(() => searchBioc({ query: "bioc_json:PMC7029759" }), ScienceDatabaseRequestError);
	assert.equal(jsonCalls, 1);

	globalThis.fetch = async () => jsonRes({ resultList: { result: [] } });
	const ep = await searchEuropePmcFullText({ query: "fulltext: pmcid=PMC1,PMC2" });
	assert.deepEqual((ep.results as Array<{ inputId: string; inputIdType: string }>).map((r) => `${r.inputIdType}:${r.inputId}`), ["pmcid:PMC1", "pmcid:PMC2"]);
});

test("M12: citationContexts counts methodology, exposes hasMore and pmid, and accepts lowercase/multi-char legacy arXiv IDs", async () => {
	globalThis.fetch = async () => jsonRes({
		offset: 0,
		next: 2,
		data: [{ intents: ["methodology", "result"], isInfluential: false, contexts: [], citingPaper: { paperId: "a".repeat(40), title: "C", externalIds: { PubMed: "12345678" } } }],
	});
	const r = await scienceDatabaseSearch({ source: "citations", query: "CorpusId:1", limit: 1 }) as {
		counts: { byIntent: { method: number; result: number } }; hasMore: boolean; results: Array<{ pmid?: string }>;
	};
	assert.equal(r.counts.byIntent.method, 1);
	assert.equal(r.counts.byIntent.result, 1);
	assert.equal(r.hasMore, true);
	assert.equal(r.results[0]?.pmid, "12345678");

	const seen: string[] = [];
	globalThis.fetch = async (u) => { seen.push(String(u)); return jsonRes({ data: [] }); };
	await citationContexts({ query: "ARXIV:math.gt/0309136" });
	await citationContexts({ query: "ARXIV:cond-mat.mes-hall/9901001" });
	assert.equal(seen.length, 2);
});

test("M14: cited_by guards ambiguous titles and treats S2 404 / OpenAlex unindexed DOI as empty", async () => {
	const ambig = await searchCitedBy({
		query: "10.1000/target",
		sources: ["openalex", "europepmc"],
		adapters: {
			openalex: async () => ({ results: [{ doi: "10.1000/ed.1", title: "Editorial", publication_year: 2020 }, { doi: "10.1000/ed.2", title: "Editorial", publication_year: 2024 }] }),
			europepmc: async () => ({ results: [{ source: "MED", id: "37000009", pmid: "37000009", title: "Editorial", pubYear: 2019 }] }),
		},
	});
	assert.equal(ambig.totalCount, 3);

	globalThis.fetch = async (u) => String(u).includes("semanticscholar") ? new Response("not found", { status: 404 }) : jsonRes({ results: [] });
	const unindexed = await searchCitedBy({ query: "sources=semanticscholar,openalex 10.1000/unindexed" });
	assert.equal(unindexed.totalCount, 0);
	assert.deepEqual(unindexed.effectiveSources, ["semanticscholar", "openalex"]);
});

test("M15: PubMed parses MedlineDate and PubmedBookArticle, and infers convertArticleIds idtype", async () => {
	const xml = `<PubmedArticleSet>
		<PubmedArticle><MedlineCitation><PMID>12345</PMID><Article>
			<Journal><JournalIssue><PubDate><MedlineDate>2020 Jan-Feb</MedlineDate></PubDate></JournalIssue></Journal>
			<ArticleTitle>Article</ArticleTitle>
		</Article></MedlineCitation></PubmedArticle>
		<PubmedBookArticle><BookDocument><PMID>28613702</PMID><ArticleTitle>StatPearls Chapter</ArticleTitle><Book><BookTitle>StatPearls</BookTitle><PubDate><Year>2024</Year></PubDate></Book></BookDocument></PubmedBookArticle>
	</PubmedArticleSet>`;
	const parsed = parsePubmedArticles(xml) as Array<{ pmid?: string; title?: string; publicationDate?: Record<string, string> }>;
	assert.equal(parsed.length, 2);
	assert.equal(parsed[0]?.publicationDate?.year, "2020");
	assert.equal(parsed[1]?.pmid, "28613702");
	assert.equal(parsed[1]?.title, "StatPearls Chapter");

	let seenUrl = "";
	globalThis.fetch = async (u) => { seenUrl = String(u); return jsonRes({ status: "ok", records: [] }); };
	const conv = await searchPubMed({ query: "convert:PMC9046468" });
	assert.equal(conv.idType, "pmcid");
	assert.equal(new URL(seenUrl).searchParams.get("idtype"), "pmcid");
});

test("L2, L3, L5, L8: OpenAlex Retry-After/safeExactLimit, Europe PMC body <p> & UTF-8 rawXmlBytes, and body cancel on 404", async () => {
	let oaCalls = 0;
	globalThis.fetch = async () => { oaCalls += 1; return new Response("limit", { status: 429, headers: { "retry-after": "" } }); };
	await assert.rejects(() => searchOpenAlex({ source: "openalex", query: "test" }));
	assert.equal(oaCalls, 1);

	let exactCalls = 0;
	globalThis.fetch = async () => {
		exactCalls += 1;
		if (exactCalls === 1) return new Response("limit", { status: 429, headers: { "retry-after": "0" } });
		return jsonRes({ meta: { count: 0 }, results: [], referenced_works: Array.from({ length: 80 }, (_, i) => `https://openalex.org/W${i}`) });
	};
	let refPerPage = "";
	const prevFetch = globalThis.fetch;
	globalThis.fetch = async (u) => {
		const url = new URL(String(u));
		if (url.searchParams.has("per-page")) refPerPage = url.searchParams.get("per-page") ?? "";
		return prevFetch(u);
	};
	await searchExactOpenAlex("openalex_references:W1");
	assert.equal(exactCalls, 3); // 1st 429 + retry for work + 1 hydrate
	assert.equal(refPerPage, "80"); // MAX_EXACT_RECORDS=100 (DBB-02) hydrates all 80 refs in one request

	const letterXml = `<article><body><p>Letter with α β γ.</p></body></article>`;
	globalThis.fetch = async (u) => String(u).includes("/search")
		? jsonRes({ resultList: { result: [{ id: "1", source: "MED", pmid: "1", pmcid: "PMC1", isOpenAccess: "Y" }] } })
		: new Response(letterXml, { status: 200, headers: { "content-type": "application/xml" } });
	const letter = await searchEuropePmcFullText({ query: "fulltext:PMC1" });
	const lRow = (letter.results as Array<{ sectionCount: number; rawXmlBytes: number }>)[0]!;
	assert.equal(lRow.sectionCount, 1);
	assert.equal(lRow.rawXmlBytes, Buffer.byteLength(letterXml, "utf8"));

	let canceled = false;
	globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { canceled = true; } }), { status: 404 });
	const r404 = await fetchEuropePmcText(new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/PMC1/fullTextXML"));
	assert.equal(r404.status, 404);
	assert.equal(canceled, true);
});

test("Peer-review #89 fixes: calendar date bounds, mixed OpenAlex bounds, isOpenLicense & multi-license-p, native preprint range", async () => {
	// 1. ClinicalTrials true month-end (leap + non-leap) and calendar validation
	const ctUrls: string[] = [];
	globalThis.fetch = async (u) => { ctUrls.push(String(u)); return jsonRes({ totalCount: 0, studies: [] }); };
	await searchClinicalTrials({ query: "sepsis date_to=2024-02" });
	await searchClinicalTrials({ query: "sepsis date_to=2023-02" });
	assert.equal(new URL(ctUrls[0]!).searchParams.get("filter.advanced"), "AREA[StartDate]RANGE[MIN,2024-02-29]");
	assert.equal(new URL(ctUrls[1]!).searchParams.get("filter.advanced"), "AREA[StartDate]RANGE[MIN,2023-02-28]");
	await assert.rejects(() => searchClinicalTrials({ query: "sepsis date_to=2024-02-31" }), /Geçersiz date_to/);
	await assert.rejects(() => searchClinicalTrials({ query: "sepsis date_from=2024-13" }), /Geçersiz date_from/);

	// 2. OpenAlex + OpenAlex-exact preserve sibling year_* on mixed date_* queries and validate ISO calendar dates
	const oaFilters: string[] = [];
	globalThis.fetch = async (u) => {
		oaFilters.push(new URL(String(u)).searchParams.get("filter") ?? "");
		return jsonRes({ meta: { count: 0 }, results: [] });
	};
	await searchOpenAlex({ source: "openalex", query: "sepsis date_from=2024-01-01 year_to=2025" });
	await searchOpenAlex({ source: "openalex", query: "sepsis year_from=2022 date_to=2024-06-15" });
	await searchExactOpenAlex("openalex_search_works:sepsis date_from=2024-01-01 year_to=2025");
	assert.equal(oaFilters[0], "from_publication_date:2024-01-01,publication_year:<2026");
	assert.equal(oaFilters[1], "to_publication_date:2024-06-15,publication_year:>2021");
	assert.equal(oaFilters[2], "from_publication_date:2024-01-01,publication_year:<2026");
	await assert.rejects(() => searchExactOpenAlex("openalex_search_works:sepsis date_from=2024-02-31"), /Geçersiz date_from/);

	// 3. isOpenLicense rejects negated/substring false positives; multi-<license-p> keeps ext-link
	const jats = (licXml: string) => `<article><front><article-meta><permissions>${licXml}</permissions></article-meta></front><body><p>Body</p></body></article>`;
	const licOf = (res: Record<string, unknown>) => res.license as { type?: string; url?: string; isOpenAccess?: boolean };
	assert.equal(licOf(parseFullTextXml(jats('<license license-type="non-open-access"/>'), "PMC1")).isOpenAccess, false);
	assert.equal(licOf(parseFullTextXml(jats('<license license-type="ccc"/>'), "PMC2")).isOpenAccess, false);
	assert.equal(licOf(parseFullTextXml(jats('<license license-type="cc-by-4.0"/>'), "PMC3")).isOpenAccess, true);
	const multiP = licOf(parseFullTextXml(
		jats('<license><license-p>Notice text</license-p><license-p>See <ext-link xlink:href="https://creativecommons.org/licenses/by/4.0/">CC BY</ext-link></license-p></license>'),
		"PMC4",
	));
	assert.equal(multiP.isOpenAccess, true);
	assert.equal(multiP.url, "https://creativecommons.org/licenses/by/4.0/");

	// 4. Preprints native-window rejects invalid inline calendar dates without fetching
	let prepFetches = 0;
	globalThis.fetch = async () => { prepFetches += 1; return jsonRes({ collection: [], messages: [] }); };
	await assert.rejects(() => searchPreprints({ source: "biorxiv", query: "2024-02-31..2024-03-05" }, "biorxiv"));
	await assert.rejects(() => searchPreprints({ source: "biorxiv", query: "2024-03-10..2024-03-05" }, "biorxiv"));
	assert.equal(prepFetches, 0);
});
