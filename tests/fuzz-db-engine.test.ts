import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { registerPubMedFetchFallback } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import { parseDevToolsActivePort, validateScidbCdpWebSocketUrl } from "../extensions/research-tools/databases/scidb-browser-guards.js";
import { searchBioc, setBiocTransportForTests } from "../extensions/research-tools/databases/science-database-bioc.js";
import { searchDataCite, setDataCiteTransportForTests } from "../extensions/research-tools/databases/science-database-datacite.js";
import { searchDblp, setDblpTransportForTests } from "../extensions/research-tools/databases/science-database-dblp.js";
import { searchEric, setEricTransportForTests } from "../extensions/research-tools/databases/science-database-eric.js";
import { searchEuropePmcFullText } from "../extensions/research-tools/databases/science-database-europepmc-fulltext.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { parseFullTextXml, parseJatsPermissionsXml } from "../extensions/research-tools/databases/science-database-pubmed-parsers.js";
import { searchZenodo } from "../extensions/research-tools/databases/science-database-zenodo.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";
import { enrichRecordsByDoiBatch, fillMissingPubmedAbstracts } from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { reconcileWaveA, reconcileWaveB } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { resolveMissingDoisByCitation } from "../extensions/research-tools/engine/batch-reconcile-citation.js";
import { resolveMissingDoisParallel, runBatchedDoiHydration } from "../extensions/research-tools/engine/batch-scrape-matrix.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import { isBlockedCanonicalWrite } from "../extensions/research-tools/engine/research-run.js";
import type { CanonicalRecord, QueryLogEntry, ScrapeProvenanceRow, ScrapeRecord } from "../scripts/lib/research/index.mjs";

const BASE_SEED = 0x5f3759df;
const mulberry32 = (seed: number): (() => number) => {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};
const randInt = (rng: () => number, min: number, max: number): number => min + Math.floor(rng() * (max - min + 1));
const pick = <T,>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
const chance = (rng: () => number, p: number): boolean => rng() < p;

const originalFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();
const ENV_KEYS = ["KATIP_NO_REQUEST_PACING", "NCBI_MIN_REQUEST_GAP_MS", "KATIP_SCIDB_BROWSER", "KATIP_SCIHUB_FALLBACK", "ZENODO_TOKEN", "OPENALEX_API_KEY"];
const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };
const jsonRes = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const xmlRes = (body: string, status = 200): Response => new Response(body, { status, headers: { "content-type": "application/xml; charset=utf-8" } });

beforeEach(() => {
	for (const k of ENV_KEYS) { savedEnv.set(k, process.env[k]); }
	process.env.KATIP_NO_REQUEST_PACING = "1";
	process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
	process.env.KATIP_SCIDB_BROWSER = "0";
	process.env.KATIP_SCIHUB_FALLBACK = "0";
	delete process.env.ZENODO_TOKEN;
	delete process.env.OPENALEX_API_KEY;
	setDataCiteTransportForTests({ retryDelayMs: 0 });
	setEricTransportForTests({ retryDelayMs: 0 });
	setDblpTransportForTests({ retryDelayMs: 0 });
	setBiocTransportForTests({ retryDelayMs: 0 });
	setEuropePmcTransportForTests({ minGapMs: 0, retryDelayMs: 0 });
	globalThis.fetch = (async (input: string | URL | Request) => { throw new Error(`Real network blocked in fuzz test: ${String(input)}`); }) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
	savedEnv.clear();
	setDataCiteTransportForTests({});
	setEricTransportForTests({});
	setDblpTransportForTests({});
	setBiocTransportForTests({});
	setEuropePmcTransportForTests({});
});

after(() => { for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

function analyzeParenExpr(expr: string): { balanced: boolean; hasTopOr: boolean; topTokens: number; minDepth: number } {
	let depth = 0, minDepth = 0, inQuote = false, escaped = false, topTokens = 0, inTok = false, hasTopOr = false, cur = "";
	const flush = () => { if (cur === "OR" || cur === "||" || cur === "or") hasTopOr = true; cur = ""; inTok = false; };
	for (const ch of expr) {
		if (escaped) { escaped = false; if (depth === 0) cur += ch; continue; }
		if (ch === "\\") { escaped = true; continue; }
		if (ch === '"') { inQuote = !inQuote; if (depth === 0 && !inTok) { topTokens += 1; inTok = true; } continue; }
		if (inQuote) continue;
		if (ch === "(") { if (depth === 0 && inTok) flush(); if (depth === 0) topTokens += 1; depth += 1; continue; }
		if (ch === ")") { if (depth === 0) minDepth = Math.min(minDepth, -1); else depth -= 1; continue; }
		if (depth === 0) {
			if (/\s/.test(ch)) { if (inTok) flush(); }
			else { if (!inTok) { topTokens += 1; inTok = true; } cur += ch; }
		}
	}
	if (inTok) flush();
	return { balanced: depth === 0 && minDepth >= 0 && !inQuote, hasTopOr, topTokens, minDepth };
}

function genBalancedQuery(rng: () => number, depth = 0): string {
	const words = ["iklim", "değişikliği", "eğitim", "öğretim", "sağlık", "çözüm", "İstanbul", "Iğdır", "şekil", "veri", "model", "climate", "anomalies", "stem", "AI", "machine", "learning"];
	const atom = (): string => {
		const mode = randInt(rng, 0, depth >= 2 ? 2 : 4);
		if (mode === 0) return pick(rng, words);
		if (mode === 1) return `${pick(rng, words)} ${pick(rng, words)}`;
		if (mode === 2) return `"${pick(rng, words)} ${pick(rng, words)}"`;
		return `(${genBalancedQuery(rng, depth + 1)})`;
	};
	const ops = ["OR", "AND", "||", " "];
	const parts = randInt(rng, 1, 3);
	let out = atom();
	for (let i = 1; i < parts; i += 1) { const op = pick(rng, ops); out += op === " " ? ` ${atom()}` : ` ${op} ${atom()}`; }
	return out;
}

const stripTailFilter = (full: string, marker: RegExp): string => {
	const m = marker.exec(full);
	return m ? full.slice(0, m.index).trimEnd() : full;
};

test("1a. datacite/eric/zenodo query builders: 300 random balanced queries keep parens balanced and wrap before AND <filter>", async () => {
	const seed = BASE_SEED + 1;
	const rng = mulberry32(seed);
	let lastUrl = "";
	globalThis.fetch = (async (input: string | URL | Request) => {
		lastUrl = String(input);
		if (lastUrl.includes("api.datacite.org")) return jsonRes({ data: [], meta: { total: 0 } });
		if (lastUrl.includes("api.ies.ed.gov")) return jsonRes({ response: { numFound: 0, docs: [] } });
		return jsonRes({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;

	for (let i = 0; i < 300; i += 1) {
		const base = genBalancedQuery(rng);
		const useFrom = chance(rng, 0.7);
		const useTo = chance(rng, 0.6);
		const yFrom = randInt(rng, 1995, 2022);
		const yTo = yFrom + randInt(rng, 0, 6);
		const pr = chance(rng, 0.5) ? (chance(rng, 0.5) ? "true" : "false") : undefined;
		const ft = chance(rng, 0.5) ? (chance(rng, 0.5) ? "true" : "false") : undefined;
		const pub = chance(rng, 0.4) ? pick(rng, ["Springer", "TÜBİTAK", "CERN"]) : undefined;
		const type = chance(rng, 0.4) ? "dataset" : undefined;

		const dcFlags = [useFrom ? `year_from=${yFrom}` : "", useTo ? `year_to=${yTo}` : "", pub ? `publisher=${pub}` : "", type ? `type=${type}` : ""].filter(Boolean);
		const dcQuery = [base, ...dcFlags].join(" ");
		await searchDataCite({ query: dcQuery, limit: 5 });
		const dcSent = new URL(lastUrl).searchParams.get("query") ?? "";
		const dcHasFilter = useFrom || useTo || Boolean(pub);
		const dcCheck = analyzeParenExpr(dcSent);
		assert.equal(dcCheck.balanced, true, `seed=${seed} trial=${i} datacite unbalanced: query=${dcQuery} sent=${dcSent}`);
		if (dcHasFilter) {
			const head = stripTailFilter(dcSent, /\s+AND\s+(?:publicationYear:|publisher:)/);
			const headCheck = analyzeParenExpr(head);
			assert.equal(headCheck.hasTopOr, false, `seed=${seed} trial=${i} datacite top-level OR: query=${dcQuery} sent=${dcSent}`);
			assert.ok(headCheck.topTokens === 1, `seed=${seed} trial=${i} datacite unwrapped multi-term: query=${dcQuery} sent=${dcSent} head=${head}`);
		}

		const ericFlags = [useFrom ? `year_from=${yFrom}` : "", useTo ? `year_to=${yTo}` : "", pr ? `peer_reviewed=${pr}` : "", ft ? `fulltext=${ft}` : ""].filter(Boolean);
		const ericQuery = [base, ...ericFlags].join(" ");
		await searchEric({ query: ericQuery, limit: 5 });
		const ericSent = new URL(lastUrl).searchParams.get("search") ?? "";
		const ericHasFilter = useFrom || useTo || pr !== undefined || ft !== undefined;
		assert.equal(analyzeParenExpr(ericSent).balanced, true, `seed=${seed} trial=${i} eric unbalanced: query=${ericQuery} sent=${ericSent}`);
		if (ericHasFilter) {
			const head = stripTailFilter(ericSent, /\s+AND\s+(?:peerreviewed:|e_fulltextauth:|publicationdateyear:)/);
			const headCheck = analyzeParenExpr(head);
			assert.equal(headCheck.hasTopOr, false, `seed=${seed} trial=${i} eric top-level OR: query=${ericQuery} sent=${ericSent}`);
			assert.ok(headCheck.topTokens === 1, `seed=${seed} trial=${i} eric unwrapped multi-term: query=${ericQuery} sent=${ericSent} head=${head}`);
		}

		const zFlags = [useFrom ? `year_from=${yFrom}` : "", useTo ? `year_to=${yTo}` : "", type ? `type=${type}` : ""].filter(Boolean);
		const zQuery = [base, ...zFlags].join(" ");
		await searchZenodo({ query: zQuery, limit: 5 });
		const zSent = new URL(lastUrl).searchParams.get("q") ?? "";
		const zHasFilter = useFrom || useTo;
		assert.equal(analyzeParenExpr(zSent).balanced, true, `seed=${seed} trial=${i} zenodo unbalanced: query=${zQuery} sent=${zSent}`);
		if (zHasFilter) {
			const head = stripTailFilter(zSent, /\s+AND\s+publication_date:/);
			const headCheck = analyzeParenExpr(head);
			assert.equal(headCheck.hasTopOr, false, `seed=${seed} trial=${i} zenodo top-level OR: query=${zQuery} sent=${zSent}`);
			assert.ok(headCheck.topTokens === 1, `seed=${seed} trial=${i} zenodo unwrapped multi-term: query=${zQuery} sent=${zSent} head=${head}`);
		}
	}
});

test("1b. datacite/eric/zenodo wrapQueryForFilter resists paren-breakout queries before AND <filter>", async () => {
	const seed = BASE_SEED + 101;
	const samples = ["iklim) OR (sağlık year_from=2020 year_to=2024", "stem) || (literacy year_from=2021", "a) AND (b OR c year_from=2020"];
	let lastUrl = "";
	globalThis.fetch = (async (input: string | URL | Request) => {
		lastUrl = String(input);
		if (lastUrl.includes("api.datacite.org")) return jsonRes({ data: [], meta: { total: 0 } });
		if (lastUrl.includes("api.ies.ed.gov")) return jsonRes({ response: { numFound: 0, docs: [] } });
		return jsonRes({ hits: { total: 0, hits: [] } });
	}) as typeof fetch;

	for (const q of samples) {
		await searchDataCite({ query: q, limit: 5 });
		const dcHead = stripTailFilter(new URL(lastUrl).searchParams.get("query") ?? "", /\s+AND\s+publicationYear:/);
		assert.equal(analyzeParenExpr(dcHead).hasTopOr, false, `seed=${seed} datacite breakout leaked top-level OR: q=${q} head=${dcHead}`);
		await searchEric({ query: q, limit: 5 });
		const erHead = stripTailFilter(new URL(lastUrl).searchParams.get("search") ?? "", /\s+AND\s+publicationdateyear:/);
		assert.equal(analyzeParenExpr(erHead).hasTopOr, false, `seed=${seed} eric breakout leaked top-level OR: q=${q} head=${erHead}`);
		await searchZenodo({ query: q, limit: 5 });
		const zHead = stripTailFilter(new URL(lastUrl).searchParams.get("q") ?? "", /\s+AND\s+publication_date:/);
		assert.equal(analyzeParenExpr(zHead).hasTopOr, false, `seed=${seed} zenodo breakout leaked top-level OR: q=${q} head=${zHead}`);
	}
});

test("2. openalex-exact, bioc, science-databases dispatcher: 150 random (offset, limit) pairs with offset+limit<=100", async () => {
	const seed = BASE_SEED + 2;
	const rng = mulberry32(seed);
	const allOaWorks = Array.from({ length: 100 }, (_, i) => ({
		id: `https://openalex.org/W${1000 + i}`, title: `Work ${i}`, publication_year: 2020, doi: `https://doi.org/10.1000/w${i}`,
	}));
	const allPmcIds = Array.from({ length: 100 }, (_, i) => `PMC${10000 + i}`);
	const biocQuery = allPmcIds.join(" ");

	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.hostname === "api.openalex.org") {
			const perPage = Number(url.searchParams.get("per-page") ?? "25");
			return jsonRes({ meta: { count: 100 }, results: allOaWorks.slice(0, perPage) });
		}
		if (url.hostname === "www.ncbi.nlm.nih.gov" && url.pathname.includes("BioC_json")) {
			const idPart = decodeURIComponent(url.pathname.split("/BioC_json/")[1]!.split("/")[0]!);
			const ids = idPart.split(",").filter(Boolean);
			return jsonRes([{ documents: ids.map((id) => ({ id, infons: { "article-id_pmc": id }, passages: [{ offset: 0, infons: { section_type: "TITLE" }, text: `Title ${id}` }] })) }]);
		}
		throw new Error(`Unexpected URL in test 2: ${url}`);
	}) as typeof fetch;

	for (let i = 0; i < 150; i += 1) {
		const offset = i < 30 ? randInt(rng, 50, 99) : randInt(rng, 0, 99);
		const limit = randInt(rng, 1, 100 - offset);
		const oaRes = await scienceDatabaseSearch({ source: "openalex", query: "openalex_search_works:climate", offset, limit });
		const oaRows = oaRes.results as Array<{ openalex_id: string }>;
		assert.equal(oaRows.length, limit, `seed=${seed} trial=${i} openalex len offset=${offset} limit=${limit}`);
		assert.equal(oaRows[0]!.openalex_id, `W${1000 + offset}`, `seed=${seed} trial=${i} openalex first item offset=${offset}`);
		assert.equal(oaRows[limit - 1]!.openalex_id, `W${1000 + offset + limit - 1}`, `seed=${seed} trial=${i} openalex last item`);
		assert.equal(oaRes.hasMore, offset + limit < 100, `seed=${seed} trial=${i} openalex hasMore offset=${offset} limit=${limit}`);

		const biocRes = await scienceDatabaseSearch({ source: "bioc", query: biocQuery, offset, limit });
		const biocRows = biocRes.results as Array<{ pmcid: string }>;
		assert.equal(biocRows.length, limit, `seed=${seed} trial=${i} bioc len offset=${offset} limit=${limit}`);
		assert.equal(biocRows[0]!.pmcid, allPmcIds[offset], `seed=${seed} trial=${i} bioc first item offset=${offset}`);
		assert.equal(biocRows[limit - 1]!.pmcid, allPmcIds[offset + limit - 1], `seed=${seed} trial=${i} bioc last item`);
		assert.equal(biocRes.hasMore, false, `seed=${seed} trial=${i} bioc hasMore must not loop infinitely`);
	}
	const directBioc = await searchBioc({ query: biocQuery, limit: 100 });
	assert.equal((directBioc.results as unknown[]).length, 100, `seed=${seed} direct bioc limit=100`);
});

test("3. dblp.ts: 150 random year-filter & sort=pub_date queries on SPARQL failure/REST fallback", async () => {
	const seed = BASE_SEED + 3;
	const rng = mulberry32(seed);
	const hitPool = Array.from({ length: 120 }, (_, i) => ({
		"@id": `hit-${i}`,
		info: {
			key: `conf/test/p${i}`, title: `Paper ${i}`, venue: "CONF",
			...(i % 17 === 0 ? {} : { year: String(1995 + ((i * 7) % 33)) }),
			authors: { author: ["Ada Lovelace"] },
		},
	}));

	for (let i = 0; i < 150; i += 1) {
		const useFrom = chance(rng, 0.75);
		const useTo = chance(rng, 0.75);
		const yFrom = randInt(rng, 2000, 2024);
		const yTo = yFrom + randInt(rng, 0, 8);
		const sort = chance(rng, 0.6) ? "pub_date" : "relevance";
		const offset = randInt(rng, 0, 20);
		const limit = randInt(rng, 1, 20);
		const isSampled = chance(rng, 0.5);
		const rawTotal = isSampled ? hitPool.length + randInt(rng, 50, 500) : hitPool.length;
		const sparqlStatus = pick(rng, [500, 502, 503, 504]);
		let fetchedH = 0;

		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.hostname === "sparql.dblp.org") return new Response("err", { status: sparqlStatus });
			fetchedH = Number(url.searchParams.get("h") ?? "0");
			const f = Number(url.searchParams.get("f") ?? "0");
			const slice = hitPool.slice(f, f + fetchedH);
			return jsonRes({ result: { hits: { "@total": String(rawTotal), hit: slice } } });
		}) as typeof fetch;

		const q = ["neural networks", useFrom ? `year_from=${yFrom}` : "", useTo ? `year_to=${yTo}` : ""].filter(Boolean).join(" ");
		const res = await searchDblp({ query: q, limit, offset, sort });
		const rows = res.results as Array<{ year?: number }>;
		const hasYearFilter = useFrom || useTo;

		for (const row of rows) {
			if (useFrom) assert.ok(typeof row.year === "number" && row.year >= yFrom, `seed=${seed} trial=${i} leaked year=${row.year} < ${yFrom}`);
			if (useTo) assert.ok(typeof row.year === "number" && row.year <= yTo, `seed=${seed} trial=${i} leaked year=${row.year} > ${yTo}`);
		}
		if (sort === "pub_date" && rows.length > 1) {
			for (let j = 1; j < rows.length; j += 1) {
				const prev = typeof rows[j - 1]!.year === "number" ? rows[j - 1]!.year! : -1;
				const cur = typeof rows[j]!.year === "number" ? rows[j]!.year! : -1;
				assert.ok(prev >= cur, `seed=${seed} trial=${i} pub_date not desc: ${prev} < ${cur}`);
			}
		}
		if (hasYearFilter) {
			const expectedMatching = hitPool.filter((h) => {
				const y = h.info.year ? Number(h.info.year) : undefined;
				if (useFrom && (y === undefined || y < yFrom)) return false;
				if (useTo && (y === undefined || y > yTo)) return false;
				return true;
			}).length;
			assert.equal(res.totalCount, expectedMatching, `seed=${seed} trial=${i} totalCount mismatch`);
			assert.ok((res.totalCount as number) <= hitPool.length, `seed=${seed} trial=${i} totalCount exceeded fetched hits`);
			assert.equal(res.hasMore, expectedMatching > offset + rows.length, `seed=${seed} trial=${i} hasMore mismatch`);
			if (isSampled) {
				assert.equal(res.sampledHits, hitPool.length, `seed=${seed} trial=${i} missing sampledHits`);
				assert.match(String(res.note ?? ""), new RegExp(`${hitPool.length}/${rawTotal}`), `seed=${seed} trial=${i} sampling not disclosed`);
			}
		}
	}
});

const ENTITIES = ["&#x110000;", "&#1114112;", "&#999999999;", "&#xD800;", "&#55296;", "&#xDFFF;", "&#57343;", "&#x00;", "&#x1F600;", "&amp;", "&lt;"];

function buildJatsPayload(rng: () => number, idx: number): { xml: string; kind: string; expectEmpty: boolean; isMulti: boolean } {
	const ent = () => (chance(rng, 0.45) ? pick(rng, ENTITIES) : "");
	const licType = pick(rng, ["cc-by", "open-access", "non-open-access", "all-rights-reserved"]);
	const licHref = licType === "cc-by" ? "https://creativecommons.org/licenses/by/4.0/" : "https://example.org/closed";
	const art = (tag: string, bodyXml: string) =>
		`<article><front><article-meta><article-id pub-id-type="doi">10.1000/${tag}</article-id><article-id pub-id-type="pmid">100${idx}</article-id>`
		+ `<title-group><article-title>TITLE_${tag} ${ent()}</article-title></title-group>`
		+ `<abstract><p>ABS_${tag} ${ent()}</p></abstract>`
		+ `<permissions><copyright-statement>COPY_${tag}</copyright-statement><copyright-year>2024</copyright-year><license license-type="${licType}" href="${licHref}"><license-p>${tag} license</license-p></license></permissions>`
		+ `</article-meta></front>${bodyXml}</article>`;
	const kind = pick(rng, ["single", "set-one", "set-multi", "empty-body", "no-body", "malformed"]);
	if (kind === "malformed") {
		const raw = pick(rng, [
			`<article><front><article-meta><title-group><article-title>BAD ${ent()}`,
			`<pmc-articleset><article><front><article-meta><title-group><article-title>X</article-title></title-group></front><body><sec><p>unclosed ${ent()}`,
			`<article><body><p><![CDATA[broken ${ent()}`,
			`<<<not xml>>> ${ent()}`,
		]);
		return { xml: raw, kind, expectEmpty: true, isMulti: false };
	}
	const nonEmptyBody = `<body><sec><title>Intro</title><p>BODY_A ${ent()}</p><fig id="f1"><label>Fig 1</label><caption><p>CAP_A</p></caption></fig></sec></body>`;
	const body2 = `<body><sec><title>Other</title><p>BODY_B</p><fig id="f2"><label>Fig 2</label><caption><p>CAP_B</p></caption></fig></sec></body>`;
	if (kind === "single") return { xml: art("ART1", nonEmptyBody), kind, expectEmpty: false, isMulti: false };
	if (kind === "set-one") return { xml: `<pmc-articleset>${art("ART1", nonEmptyBody)}</pmc-articleset>`, kind, expectEmpty: false, isMulti: false };
	if (kind === "set-multi") return { xml: `<pmc-articleset>${art("ART1", nonEmptyBody)}${art("ART2", body2)}</pmc-articleset>`, kind, expectEmpty: false, isMulti: true };
	if (kind === "empty-body") return { xml: `<pmc-articleset>${art("ART1", "<body><sec><title></title><p>   </p></sec></body>")}</pmc-articleset>`, kind, expectEmpty: true, isMulti: false };
	return { xml: art("ART1", ""), kind, expectEmpty: true, isMulti: false };
}

test("4a. pubmed-parsers.ts: 200 random JATS/pmc-articleset/malformed/surrogate XML payloads", () => {
	const seed = BASE_SEED + 4;
	const rng = mulberry32(seed);
	for (let i = 0; i < 200; i += 1) {
		const fx = buildJatsPayload(rng, i);
		let res: Record<string, unknown>;
		let perms: { license: Record<string, unknown>; copyright: Record<string, unknown> };
		try {
			res = parseFullTextXml(fx.xml, `PMC${5000 + i}`);
			perms = parseJatsPermissionsXml(fx.xml);
		} catch (err) {
			assert.ok(!(err instanceof RangeError), `seed=${seed} trial=${i} kind=${fx.kind} threw RangeError: ${err}`);
			continue;
		}
		const sections = res.sections as unknown[];
		if (sections.length === 0) {
			assert.notEqual(res.fullTextStatus, "retrieved", `seed=${seed} trial=${i} kind=${fx.kind} retrieved with 0 sections`);
			assert.equal(res.fullTextAvailable, false, `seed=${seed} trial=${i} kind=${fx.kind} fullTextAvailable true with 0 sections`);
		}
		if (fx.isMulti) {
			assert.match(String(res.title ?? ""), /TITLE_ART1/, `seed=${seed} trial=${i} multi title mismatch`);
			const dump = JSON.stringify({ res, perms });
			assert.ok(!dump.includes("ART2") && !dump.includes("BODY_B") && !dump.includes("CAP_B"), `seed=${seed} trial=${i} multi cross-bleed: ${dump.slice(0, 200)}`);
		}
	}
});

test("4b. europepmc-fulltext.ts: 200 random JATS/pmc-articleset/malformed/surrogate XML payloads", async () => {
	const seed = BASE_SEED + 401;
	const rng = mulberry32(seed);
	for (let i = 0; i < 200; i += 1) {
		const fx = buildJatsPayload(rng, i);
		const pmcid = `PMC${8000 + i}`;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const u = String(input);
			if (u.includes("/fullTextXML")) return xmlRes(fx.xml);
			return jsonRes({ resultList: { result: [{ source: "PMC", id: pmcid, pmcid, isOpenAccess: "Y", inPMC: "Y", inEPMC: "Y", title: "Fallback" }] } });
		}) as typeof fetch;
		let out: Record<string, unknown>;
		try {
			out = await searchEuropePmcFullText({ query: `fulltext:${pmcid}`, limit: 1 });
		} catch (err) {
			assert.ok(!(err instanceof RangeError), `seed=${seed} trial=${i} kind=${fx.kind} threw RangeError: ${err}`);
			continue;
		}
		const rec = (out.results as Array<Record<string, unknown>>)[0]!;
		const sections = Array.isArray(rec.sections) ? rec.sections : [];
		if (sections.length === 0) {
			assert.notEqual(rec.fullTextStatus, "retrieved", `seed=${seed} trial=${i} kind=${fx.kind} europepmc emitted fullTextStatus="retrieved" with sections.length===0 (xml=${fx.xml.slice(0, 120)})`);
		}
		if (fx.isMulti) {
			const dump = JSON.stringify(rec);
			assert.ok(!dump.includes("ART2") && !dump.includes("BODY_B") && !dump.includes("CAP_B"), `seed=${seed} trial=${i} europepmc multi cross-bleed`);
		}
	}
});

test("5. fetch-content-pubmed.ts: 150 random tool_result events honor input.auth, domain policy, missing entries, and normal HTML", async () => {
	const seed = BASE_SEED + 5;
	const rng = mulberry32(seed);
	const longHtml = "<html><body>" + "Academic paper content ".repeat(15) + "</body></html>";
	const policyErrors = [
		"Blocked hostname by fetch_content domain policy: pubmed.ncbi.nlm.nih.gov",
		"Hostname not allowed by fetch_content domain policy: pmc.ncbi.nlm.nih.gov",
		"  Blocked hostname by fetch_content domain policy: ncbi.nlm.nih.gov",
	];
	let deniedConfig = false;
	const handlers: Array<(event: unknown, ctx?: unknown) => Promise<unknown>> = [];
	registerPubMedFetchFallback(
		{ on(name: string, fn: (event: unknown, ctx?: unknown) => Promise<unknown>) { if (name === "tool_result") handlers.push(fn); return () => {}; } } as never,
		{ loadConfig: () => (deniedConfig ? { fetchContent: { domainPolicy: { deny: ["pubmed.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"] } } } : {}) } as never,
	);
	const handler = handlers[0]!;

	for (let i = 0; i < 150; i += 1) {
		deniedConfig = chance(rng, 0.25);
		const fetched: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			fetched.push(String(input));
			return xmlRes(`<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1234${i}</PMID><Article><ArticleTitle>Repaired ${i}</ArticleTitle></Article></MedlineCitation></PubmedArticle><PubmedArticle><MedlineCitation><PMID>9999${i}</PMID><Article><ArticleTitle>Allowed ${i}</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`);
		}) as typeof fetch;

		const hasAuth = chance(rng, 0.25);
		const pUrl = `https://pubmed.ncbi.nlm.nih.gov/1234${i}/`;
		const okUrl = `https://pubmed.ncbi.nlm.nih.gov/9999${i}/`;
		const scenario = pick(rng, ["policy-entry", "policy-missing", "policy-missing-mixed", "normal-html", "short-allowed"]);
		const reqUrls = scenario === "policy-missing-mixed" ? [pUrl, okUrl] : [pUrl];
		const input: Record<string, unknown> = { urls: reqUrls, mode: "readable", ...(hasAuth ? { auth: pick(rng, [{ bearer: "tok" }, "", null]) } : {}) };
		let urls: Array<Record<string, unknown>> = [];
		let content = [{ type: "text", text: "fetched" }];
		if (scenario === "policy-entry") urls = [{ url: pUrl, title: "", content: "", error: pick(rng, policyErrors) }];
		else if (scenario === "policy-missing") content = [{ type: "text", text: `- ${pUrl}: Error - ${pick(rng, policyErrors)}` }];
		else if (scenario === "policy-missing-mixed") {
			urls = [{ url: okUrl, title: "", content: "Checking your browser", error: null }];
			content = [{ type: "text", text: `- ${pUrl}: Error - ${pick(rng, policyErrors)}` }];
		} else if (scenario === "normal-html") urls = [{ url: pUrl, title: "OK", content: longHtml, error: null }];
		else urls = [{ url: pUrl, title: "", content: "Checking your browser", error: null }];

		const res = (await handler({ type: "tool_result", toolCallId: `c-${i}`, toolName: "fetch_content", input, content, structuredContent: { responseId: `r-${i}`, urls }, details: { urls: reqUrls, urlCount: reqUrls.length, successful: 0 } })) as
			| { structuredContent?: { urls?: Array<Record<string, unknown>> } }
			| undefined;

		if (hasAuth || deniedConfig || scenario === "policy-entry" || scenario === "policy-missing" || scenario === "normal-html") {
			assert.equal(fetched.length, 0, `seed=${seed} trial=${i} scenario=${scenario} auth=${hasAuth} deny=${deniedConfig} unexpectedly fetched: ${fetched.join(",")}`);
		}
		if (!hasAuth && !deniedConfig && scenario === "policy-entry") {
			assert.equal(res, undefined, `seed=${seed} trial=${i} policy-denied entry should not be rewritten/repaired`);
		}
		if (!hasAuth && !deniedConfig && scenario === "policy-missing") {
			assert.equal(res, undefined, `seed=${seed} trial=${i} lone policy-missing URL should stay untouched without repair`);
		}
		if (!hasAuth && !deniedConfig && scenario === "policy-missing-mixed") {
			assert.ok(fetched.length >= 1, `seed=${seed} trial=${i} mixed allowed URL did not repair`);
			assert.ok(!fetched.some((u) => u.includes(`1234${i}`)), `seed=${seed} trial=${i} denied URL leaked into repair fetch: ${fetched.join(",")}`);
			const deniedOut = res?.structuredContent?.urls?.find((e) => e.url === pUrl);
			assert.ok(typeof deniedOut?.error === "string" && /domain policy/i.test(deniedOut.error), `seed=${seed} trial=${i} mixed denied error dropped: ${JSON.stringify(deniedOut)}`);
		}
		if (!hasAuth && !deniedConfig && scenario === "short-allowed") {
			assert.ok(fetched.length >= 1, `seed=${seed} trial=${i} short allowed URL did not enter repair queue`);
		}
	}
});

test("6a. scidb-browser-guards.ts validateScidbCdpWebSocketUrl: 400 random CDP WebSocket URLs", () => {
	const seed = BASE_SEED + 6;
	const rng = mulberry32(seed);
	const validHosts = ["127.0.0.1", "localhost", "[::1]"];
	const badHosts = ["127.0.0.2", "0.0.0.0", "localhost.evil.com", "127.0.0.1.evil.com", "[::ffff:127.0.0.1]", "[::]", "lоcalhost", "１２７.０.０.１", "localhost."];
	const badPaths = ["/json/list", "/devtools", "/devtools/../foo", "/devtools/%2e%2e/foo", "/devtools/..%5cfoo", "/devtools/a\nb", "/devtools/a\x00b", "/devtools/a\rb"];

	for (let i = 0; i < 400; i += 1) {
		const expPort = randInt(rng, 1024, 60000);
		const mode = pick(rng, ["valid", "bad-proto", "creds", "bad-host", "wrong-port", "bad-path", "ctrl-url"]);
		let url = "";
		if (mode === "valid") url = `ws://${pick(rng, validHosts)}:${expPort}/devtools/${pick(rng, ["browser", "page"])}/id-${i}`;
		else if (mode === "bad-proto") url = `${pick(rng, ["wss:", "http:", "https:", "file:"])}//127.0.0.1:${expPort}/devtools/browser/1`;
		else if (mode === "creds") url = `ws://${pick(rng, ["user:pass@", "user@", ":pass@", ":@"])}127.0.0.1:${expPort}/devtools/browser/1`;
		else if (mode === "bad-host") url = `ws://${pick(rng, badHosts)}:${expPort}/devtools/browser/1`;
		else if (mode === "wrong-port") url = `ws://127.0.0.1:${pick(rng, [0, 65536, expPort + 1, 80])}/devtools/browser/1`;
		else if (mode === "bad-path") url = `ws://127.0.0.1:${expPort}${pick(rng, badPaths)}`;
		else url = `ws://127.0.0.1:${expPort}/dev\ntools/browser/1`;

		if (mode === "valid") {
			assert.equal(validateScidbCdpWebSocketUrl(url, expPort), url, `seed=${seed} trial=${i} valid rejected: ${url}`);
		} else {
			assert.throws(() => validateScidbCdpWebSocketUrl(url, expPort), `seed=${seed} trial=${i} mode=${mode} accepted unsafe URL: ${JSON.stringify(url)}`);
		}
	}
});

test("6b. scidb-browser-guards.ts parseDevToolsActivePort: 120 random port-file payloads", () => {
	const seed = BASE_SEED + 601;
	const rng = mulberry32(seed);
	for (let i = 0; i < 120; i += 1) {
		const port = randInt(rng, 1024, 60000);
		const bad = pick(rng, [
			`${port}\n/devtools/../foo`,
			`${port}\n/devtools/%2e%2e/foo`,
			`${port}\n/evil/path`,
			`0\n/devtools/browser/1`,
			`70000\n/devtools/browser/1`,
			`-1\n/devtools/browser/1`,
			`${port}abc\n/devtools/browser/1`,
			`${port}\n/devtools/a\x00b`,
			`${port}\n/devtools/a\rb`,
			"",
		]);
		assert.equal(parseDevToolsActivePort(bad), 0, `seed=${seed} port-trial=${i} accepted bad DevToolsActivePort: ${JSON.stringify(bad)}`);
		assert.equal(parseDevToolsActivePort(`${port}\n/devtools/browser/abc-${i}\n`), port, `seed=${seed} valid port rejected`);
	}
});

test("7a. research-run.ts isBlockedCanonicalWrite: 300 random canonical file aliases & normal paths", () => {
	const seed = BASE_SEED + 7;
	const rng = mulberry32(seed);
	const ws = makeTempDir("katip-fuzz-rr-");
	const wsName = ws.split(/[\\/]/).pop()!;
	const aliasify = (rel: string): string => {
		let p = rel;
		if (chance(rng, 0.5)) p = `./${p}`;
		if (chance(rng, 0.4)) p = p.replace(/\//g, () => pick(rng, ["/", "//", "\\"]));
		if (chance(rng, 0.4)) p = `outputs/../${p}`;
		if (chance(rng, 0.35)) p = `../${wsName}/${p}`;
		if ((process.platform === "win32" || process.platform === "darwin") && chance(rng, 0.5)) {
			p = [...p].map((c) => (chance(rng, 0.4) ? c.toUpperCase() : c)).join("");
		}
		return p;
	};
	for (let i = 0; i < 300; i += 1) {
		const slug = `run-${i}`;
		const kind = pick(rng, ["state", "engine-file", "ledger", "normal-md", "draft-proposed"]);
		if (kind === "state") {
			const p = aliasify(`outputs/.plans/${slug}.state.json${chance(rng, 0.3) ? "/" : ""}`);
			assert.equal(isBlockedCanonicalWrite(ws, p).blocked, true, `seed=${seed} trial=${i} state alias allowed: ${p}`);
		} else if (kind === "engine-file") {
			const p = aliasify(`outputs/.drafts/${slug}-engine/commit.json`);
			assert.equal(isBlockedCanonicalWrite(ws, p).blocked, true, `seed=${seed} trial=${i} engine-file alias allowed: ${p}`);
		} else if (kind === "ledger") {
			const p = aliasify(`outputs/.drafts/channel-ledger.jsonl${chance(rng, 0.3) ? "/" : ""}`);
			assert.equal(isBlockedCanonicalWrite(ws, p).blocked, true, `seed=${seed} trial=${i} ledger alias allowed: ${p}`);
		} else if (kind === "normal-md") {
			const p = aliasify(`outputs/${slug}.md`);
			assert.equal(isBlockedCanonicalWrite(ws, p).blocked, false, `seed=${seed} trial=${i} normal md blocked: ${p}`);
		} else {
			const p = aliasify(`outputs/.drafts/${slug}-draft-a1.proposed.json`);
			assert.equal(isBlockedCanonicalWrite(ws, p).blocked, false, `seed=${seed} trial=${i} proposed draft blocked: ${p}`);
		}
	}
});

test("7b. research-run.ts isBlockedCanonicalWrite: blocks canonical *-engine directory root with or without trailing slash", () => {
	const seed = BASE_SEED + 701;
	const ws = makeTempDir("katip-fuzz-rr-dir-");
	for (const p of ["./outputs/.drafts/run-3-engine/", "outputs/.drafts/run-3-engine", "outputs\\.drafts\\run-3-engine\\"]) {
		assert.equal(isBlockedCanonicalWrite(ws, p).blocked, true, `seed=${seed} engine-dir root alias allowed: ${p}`);
	}
});

const isAbortMsg = (err: unknown): boolean => err instanceof Error && /iptal|abort/i.test(`${err.name} ${err.message}`);
const makeCanonRec = (i: number, withDoi: boolean): CanonicalRecord => ({
	recordId: `R${i}`, doi: withDoi ? `10.1000/fuzz-${i}` : null, doiUrl: withDoi ? `https://doi.org/10.1000/fuzz-${i}` : null,
	pmid: `5000${i}`, pmcid: null, arxivId: null, title: `Randomized Study About Climate Change ${i}`,
	authors: ["Ayşe Yılmaz"], year: 2022, venue: null, abstract: null, url: null, openAccessPdf: null, scidbPdf: null,
	sources: ["openalex"], effectiveIndexes: ["openalex"], preprintOfDoi: null, publishedVersionDoi: null,
	citationCount: null, integrity: "unknown", integrityNotices: [],
	doiResolution: withDoi ? "existing" : "unresolved", arxivDoiStatus: "n/a", unpaywallStatus: "n/a", scidbStatus: "n/a",
});
const makeScrapeRec = (i: number, withDoi: boolean): ScrapeRecord => ({
	doi: withDoi ? `10.1000/scr-${i}` : null, doiUrl: withDoi ? `https://doi.org/10.1000/scr-${i}` : null,
	pmid: null, pmcid: null, arxivId: null, title: `Scrape Study On Energy Systems ${i}`,
	authors: ["Mehmet Demir"], year: 2023, venue: null, abstract: null, url: null,
	publisherUrl: null, volume: null, issue: null, pages: null, type: null, language: "en",
	sources: ["openalex"], doiResolution: withDoi ? "existing" : "unresolved",
});

test("8. batch-reconcile-{abstracts,access,citation} + batch-scrape-matrix + batch-scrape: 100 randomized abort-point trials", async () => {
	const seed = BASE_SEED + 8;
	const rng = mulberry32(seed);
	const noopLog = () => {};

	for (let trial = 0; trial < 100; trial += 1) {
		const target = pick(rng, ["abstracts-oa", "abstracts-pm", "waveA", "waveB", "citation", "matrix-hydrate", "matrix-missing", "scrape"]);
		const mode = pick(rng, ["before", "during-throw", "late-resolve"]);
		const k = randInt(rng, 0, 2);
		const ac = new AbortController();
		const qLog: QueryLogEntry[] = [];
		const prov: ScrapeProvenanceRow[] = [];
		const abortErr = new DOMException("Aborted in fuzz", "AbortError");
		let step = 0;
		const maybeTrigger = () => {
			const cur = step++;
			if (cur === k) {
				ac.abort();
				if (mode === "during-throw") throw abortErr;
			}
		};
		if (mode === "before") ac.abort();

		if (target === "abstracts-oa") {
			const recs = Array.from({ length: 150 }, (_, idx) => makeCanonRec(idx, true));
			await assert.rejects(() => enrichRecordsByDoiBatch({
				records: recs, logReceipt: noopLog, queryLog: qLog, signal: ac.signal,
				batchOpenAlexLookupFn: async () => { maybeTrigger(); return []; },
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
		} else if (target === "abstracts-pm") {
			const recs = Array.from({ length: 250 }, (_, idx) => makeCanonRec(idx, false));
			await assert.rejects(() => fillMissingPubmedAbstracts({
				records: recs, logReceipt: noopLog, queryLog: qLog, signal: ac.signal,
				searchFn: async () => { maybeTrigger(); return { results: [] }; },
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
		} else if (target === "waveA") {
			const recs = [makeCanonRec(0, true), makeCanonRec(1, true), makeCanonRec(2, true)];
			await assert.rejects(() => reconcileWaveA({
				records: recs, attemptedArxivIds: new Set(), queryLog: qLog, logReceipt: noopLog, signal: ac.signal,
				searchFn: async () => { maybeTrigger(); return { results: [] }; },
				integrityCheckFn: async () => { maybeTrigger(); return { results: [] }; },
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
			assert.ok(recs.every((r) => r.integrity === "unknown"), `seed=${seed} trial=${trial} waveA mutated integrity on abort`);
		} else if (target === "waveB") {
			const recs = [makeCanonRec(0, true), makeCanonRec(1, true), makeCanonRec(2, true)];
			let infraTripped = false;
			await assert.rejects(() => reconcileWaveB({
				records: recs, unpaywallEmail: "a@b.test", queryLog: qLog, logReceipt: noopLog, signal: ac.signal,
				isScidbInfraBlockedFn: () => infraTripped,
				searchFn: async (p) => {
					maybeTrigger();
					if (p.source === "scidb" && ac.signal.aborted) return { status: "blocked", infraBlocked: true, results: [] };
					return { results: [] };
				},
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
			assert.ok(recs.every((r) => r.scidbStatus !== "blocked"), `seed=${seed} trial=${trial} waveB tripped scidbStatus=blocked on abort`);
			infraTripped = false;
		} else if (target === "citation") {
			const recs = [makeCanonRec(0, false), makeCanonRec(1, false), makeCanonRec(2, false)];
			await assert.rejects(() => resolveMissingDoisByCitation({
				records: recs, totalMissing: recs.length, queryLog: qLog, logReceipt: noopLog, signal: ac.signal,
				searchFn: async () => { maybeTrigger(); return { results: [] }; },
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
			for (const r of recs) {
				assert.notEqual((r as { citationAttempted?: boolean }).citationAttempted, true, `seed=${seed} trial=${trial} citationAttempted flipped true on abort`);
			}
		} else if (target === "matrix-hydrate") {
			const hydrators = Object.fromEntries(
				(["openalex", "semanticscholar", "pubmed", "europepmc", "crossref", "datacite"] as const).map((src) => [
					src, async () => { maybeTrigger(); return new Map<string, Record<string, unknown>>(); },
				]),
			);
			await assert.rejects(() => runBatchedDoiHydration({
				dois: ["10.1000/a", "10.1000/b"], batchHydrators: hydrators, signal: ac.signal,
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
		} else if (target === "matrix-missing") {
			const recs = [makeScrapeRec(0, false), makeScrapeRec(1, false), makeScrapeRec(2, false)];
			await assert.rejects(() => resolveMissingDoisParallel({
				records: recs, extractRecord: (_r, s) => makeScrapeRec(9, true), mergeInto: () => {},
				provenanceRows: prov, attemptedArxivIds: new Set(), concurrency: 1, signal: ac.signal,
				searchFn: async () => { maybeTrigger(); return { results: [] }; },
			}), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
		} else {
			const ws = makeTempDir("katip-fuzz-scr-");
			await assert.rejects(() => runBatchScrape(
				{
					workspace: ws, slug: `ab-${trial}`, turkishDirect: "iklim", englishDirect: "climate",
					channels: ["openalex", "crossref"], saveToLibrary: true, skipSciDb: true,
				},
				{
					signal: ac.signal, discoveryConcurrency: 1, unpaywallEmail: "",
					searchFn: async () => {
						maybeTrigger();
						return { results: [{ title: "Climate Paper One", authors: ["Ali"], year: 2023, doi: `10.1000/sc-${trial}` }] };
					},
					batchHydrators: {
						openalex: async () => { maybeTrigger(); return new Map(); },
						semanticscholar: async () => { maybeTrigger(); return new Map(); },
						pubmed: async () => { maybeTrigger(); return new Map(); },
						europepmc: async () => { maybeTrigger(); return new Map(); },
						crossref: async () => { maybeTrigger(); return new Map(); },
						datacite: async () => { maybeTrigger(); return new Map(); },
					},
				},
			), isAbortMsg, `seed=${seed} trial=${trial} ${target}/${mode}`);
			const outDir = join(ws, "outputs");
			const libExists = existsSync(join(outDir, ".library", "references.json"));
			const outFiles = existsSync(outDir) ? readdirSync(outDir).filter((f) => /\.(md|bib|json|csv)$/i.test(f)) : [];
			assert.equal(libExists, false, `seed=${seed} trial=${trial} scrape wrote library after abort`);
			assert.deepEqual(outFiles, [], `seed=${seed} trial=${trial} scrape wrote bundle files after abort: ${outFiles.join(",")}`);
		}
	}
});
