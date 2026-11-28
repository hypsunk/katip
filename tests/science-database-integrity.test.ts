import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { checkIntegrity, parseDois } from "../extensions/research-tools/databases/science-database-integrity.js";
import { setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";

// Mocked fetch handlers make the service quota waits meaningless.
process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;
const originalRetractionWatch = process.env.KATIP_RETRACTION_WATCH;
const originalMailto = process.env.CROSSREF_MAILTO;

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
	if (originalRetractionWatch === undefined) delete process.env.KATIP_RETRACTION_WATCH;
	else process.env.KATIP_RETRACTION_WATCH = originalRetractionWatch;
	if (originalMailto === undefined) delete process.env.CROSSREF_MAILTO;
	else process.env.CROSSREF_MAILTO = originalMailto;
});

type Json = Record<string, unknown>;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function crossrefMessage(doi: string, fields: Json = {}): Json {
	return { status: "ok", message: { DOI: doi, type: "journal-article", ...fields } };
}

function europePmcEmpty(): Json {
	return { hitCount: 0, resultList: { result: [] } };
}

function europePmcResult(doi: string, fields: Json = {}): Json {
	return {
		hitCount: 1,
		resultList: { result: [{ id: "1", source: "MED", doi, ...fields }] },
	};
}

// Records every request so a test can prove the Retraction Watch CSV was never
// touched, and answers by URL shape.
function mockFetch(handler: (url: URL, init?: RequestInit) => Response): string[] {
	const requests: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requests.push(url.toString());
		return handler(url, init);
	}) as typeof fetch;
	return requests;
}

function extractDoiFromCrossrefFilter(filter: string): string[] {
	return filter
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.toLowerCase().startsWith("doi:"))
		.map((part) => part.slice(4).toLowerCase());
}

function extractDoisFromEuropePmcQuery(query: string): string[] {
	const out: string[] = [];
	const re = /DOI:"([^"]+)"/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(query)) !== null) out.push(m[1]!.toLowerCase());
	return out;
}

function crossrefOrEuropePmc(byDoi: Record<string, { crossref?: Json; crossrefStatus?: number; europePmc?: Json }>): (url: URL, init?: RequestInit) => Response {
	return (url, init) => {
		const host = url.hostname;
		if (host === "api.crossref.org") {
			if (url.pathname === "/works") {
				const dois = extractDoiFromCrossrefFilter(url.searchParams.get("filter") ?? "");
				const items = dois.flatMap((d) => {
					const msg = byDoi[d]?.crossref?.message as Json | undefined;
					return msg ? [msg] : [];
				});
				return json({ status: "ok", message: { items } });
			}
			const doi = decodeURIComponent(url.pathname.replace(/^\/works\//, "")).toLowerCase();
			const entry = byDoi[doi];
			if (!entry?.crossref) return json({ status: "error" }, entry?.crossrefStatus ?? 404);
			return json(entry.crossref);
		}
		if (host === "www.ebi.ac.uk") {
			let query = url.searchParams.get("query") ?? "";
			if (!query && typeof init?.body === "string") {
				query = new URLSearchParams(init.body).get("query") ?? "";
			}
			const dois = extractDoisFromEuropePmcQuery(query);
			if (dois.length > 1 || url.pathname.endsWith("/searchPOST")) {
				const rows = dois.flatMap((d) => {
					const r = byDoi[d]?.europePmc?.resultList as { result?: Json[] } | undefined;
					return r?.result ?? [];
				});
				return json({ hitCount: rows.length, resultList: { result: rows } });
			}
			const entry = dois[0] ? byDoi[dois[0]] : undefined;
			return json(entry?.europePmc ?? europePmcEmpty());
		}
		throw new Error(`Beklenmeyen istek: ${url.toString()}`);
	};
}

test("parseDois accepts DOI, doi.org URL, doi: prefix, and comma/space/newline lists", () => {
	assert.deepEqual(parseDois("10.1016/S0140-6736(97)11096-0"), ["10.1016/s0140-6736(97)11096-0"]);
	assert.deepEqual(parseDois("https://doi.org/10.1038/nature14539"), ["10.1038/nature14539"]);
	assert.deepEqual(parseDois("doi:10.1038/NATURE14539"), ["10.1038/nature14539"]);
	assert.deepEqual(
		parseDois("10.1038/a,\n10.1038/b 10.1038/c"),
		["10.1038/a", "10.1038/b", "10.1038/c"],
	);
	assert.deepEqual(parseDois("10.1038/a, 10.1038/A"), ["10.1038/a"]);
	assert.throws(() => parseDois("Makale başlığı"), /geçerli DOI/);
});

test("a Crossref updated-by retraction wins over a correction", async () => {
	const doi = "10.1016/s0140-6736(97)11096-0";
	const requests = mockFetch(crossrefOrEuropePmc({
		[doi]: {
			crossref: crossrefMessage(doi, {
				"updated-by": [
					{
						DOI: "10.1016/S0140-6736(04)16612-9",
						type: "correction",
						label: "Correction",
						source: "publisher",
						updated: { "date-parts": [[2004, 1, 10]] },
					},
					{
						DOI: "10.1016/S0140-6736(10)60175-4",
						type: "retraction",
						label: "Retraction",
						source: "retraction-watch",
						updated: { "date-parts": [[2010, 1, 30]] },
					},
				],
			}),
		},
	}));

	const payload = await checkIntegrity({ query: doi });
	const result = (payload.results as Json[])[0];

	assert.equal(payload.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(payload.source, "integrity");
	assert.equal(payload.mode, "integrity");
	assert.equal(payload.returned, 1);
	assert.equal(result.doi, doi);
	assert.equal(result.status, "retracted");
	assert.equal(result.isRetracted, true);
	assert.equal(result.url, `https://doi.org/${doi}`);
	assert.equal(payload.not_found, undefined);

	const notices = result.notices as Json[];
	assert.equal(notices.length, 2);
	assert.deepEqual(notices.map((notice) => notice.type), ["correction", "retraction"]);
	assert.equal(notices[1].date, "2010-01-30");
	assert.equal(notices[1].noticeDoi, "10.1016/S0140-6736(10)60175-4");
	assert.equal(notices[1].source, "retraction-watch");
	assert.ok(requests.some((request) => request.includes("resultType=core")));
});

test("a clean DOI reports clean with no notices", async () => {
	const doi = "10.1038/nature14539";
	mockFetch(crossrefOrEuropePmc({ [doi]: { crossref: crossrefMessage(doi) } }));

	const payload = await checkIntegrity({ query: doi });
	const result = (payload.results as Json[])[0];

	assert.equal(result.status, "clean");
	assert.equal(result.isRetracted, false);
	assert.deepEqual(result.notices, []);
	assert.equal(payload.not_found, undefined);
});

test("a notice record is detected through update-to", async () => {
	const doi = "10.1016/s0140-6736(10)60175-4";
	mockFetch(crossrefOrEuropePmc({
		[doi]: {
			crossref: crossrefMessage(doi, {
				"update-to": [{
					DOI: "10.1016/S0140-6736(97)11096-0",
					type: "retraction",
					label: "Retraction of",
					source: "publisher",
					updated: { "date-parts": [[2010, 1, 30]] },
				}],
			}),
		},
	}));

	const payload = await checkIntegrity({ query: doi });
	const result = (payload.results as Json[])[0];
	const notices = result.notices as Json[];

	assert.equal(result.status, "retracted");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].noticeDoi, "10.1016/S0140-6736(97)11096-0");
	assert.equal(notices[0].type, "retraction");
});

test("Europe PMC counts an expression of concern and leaves errata as comments", async () => {
	const doi = "10.1136/bmj.m1234";
	mockFetch(crossrefOrEuropePmc({
		[doi]: {
			crossref: crossrefMessage(doi),
			europePmc: europePmcResult(doi, {
				pmid: "32000000",
				commentCorrectionList: {
					commentCorrection: [
						{ id: "33000000", source: "MED", reference: "10.1136/bmj.m5678", type: "Expression of concern", orderIn: "1" },
						{ id: "33000001", source: "MED", reference: "10.1136/bmj.m9999", type: "Erratum in", orderIn: "2" },
						{ id: "33000002", source: "MED", type: "Comment in", orderIn: "3" },
					],
				},
			}),
		},
	}));

	const payload = await checkIntegrity({ query: doi });
	const result = (payload.results as Json[])[0];
	const notices = result.notices as Json[];

	assert.equal(result.status, "expression_of_concern");
	assert.equal(result.isRetracted, false);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].type, "expression_of_concern");
	assert.equal(notices[0].source, "europepmc");
	assert.equal(notices[0].noticeDoi, "10.1136/bmj.m5678");
	assert.deepEqual(result.europePmc, { pmid: "32000000", comments: 2 });
});

test("an unknown DOI lands in not_found instead of throwing", async () => {
	const known = "10.1038/nature14539";
	const missing = "10.9999/does-not-exist";
	mockFetch(crossrefOrEuropePmc({ [known]: { crossref: crossrefMessage(known) } }));

	const payload = await checkIntegrity({ query: `${known}, ${missing}` });
	const results = payload.results as Json[];

	assert.equal(payload.returned, 2);
	assert.deepEqual(payload.not_found, [missing]);
	assert.equal(results[0].status, "clean");
	assert.equal(results[1].status, "unknown");
	assert.equal(results[1].isRetracted, false);
	assert.deepEqual(results[1].notices, []);
});

test("all unknown DOIs throw a Turkish no-record error", async () => {
	mockFetch(crossrefOrEuropePmc({}));

	await assert.rejects(
		() => checkIntegrity({ query: "10.9999/one, 10.9999/two" }),
		/hiçbir kayıt bulunamadı.*DOI/,
	);
});

test("the Retraction Watch CSV stays off unless KATIP_RETRACTION_WATCH=1", async () => {
	delete process.env.KATIP_RETRACTION_WATCH;
	const doi = "10.1038/nature14539";
	const requests = mockFetch(crossrefOrEuropePmc({ [doi]: { crossref: crossrefMessage(doi) } }));

	const payload = await checkIntegrity({ query: doi });

	assert.equal(requests.some((request) => request.includes("gitlab.com")), false);
	const provenance = payload.provenance as Json;
	assert.equal((provenance.endpoints as string[]).some((endpoint) => endpoint.includes("gitlab.com")), false);
	assert.equal((payload.results as Json[])[0].retractionWatch, undefined);
});

test("KATIP_RETRACTION_WATCH=1 indexes the cached CSV and exposes Reason and RetractionNature", async () => {
	const doi = "10.1002/duplicate.2020";
	const home = mkdtempSync(join(tmpdir(), "katip-integrity-"));
	const previousHome = process.env.KATIP_HOME;
	process.env.KATIP_HOME = home;
	process.env.KATIP_RETRACTION_WATCH = "1";
	try {
		const csv = [
			"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
			`1,Duplicate paper,Biology,Example University,2021/03/04,Duplication of text,10.1002/notice.2021,${doi.toUpperCase()},Retraction,No,`,
		].join("\n");
		const requests = mockFetch((url) => {
			if (url.hostname === "gitlab.com") return new Response(csv, { status: 200, headers: { "content-type": "text/csv" } });
			return crossrefOrEuropePmc({})(url);
		});

		const payload = await checkIntegrity({ query: doi });
		const result = (payload.results as Json[])[0];
		const notices = result.notices as Json[];

		assert.equal(requests.filter((request) => request.includes("gitlab.com")).length, 1);
		assert.equal(result.status, "retracted");
		assert.deepEqual(result.retractionWatch, { reason: "Duplication of text", nature: "Retraction" });
		assert.equal(notices[0].noticeDoi, "10.1002/notice.2021");
		assert.equal(notices[0].date, "2021-03-04");
		assert.equal(notices[0].source, "retraction-watch");
		assert.ok(existsSync(join(home, ".katip", "cache", "retraction-watch.csv")));

		// The cached file is reused: a second check makes no download.
		const before = requests.length;
		await checkIntegrity({ query: doi });
		assert.equal(requests.filter((request) => request.includes("gitlab.com")).length, 1);
		assert.ok(requests.length > before);
	} finally {
		if (previousHome === undefined) delete process.env.KATIP_HOME;
		else process.env.KATIP_HOME = previousHome;
		rmSync(home, { recursive: true, force: true });
	}
});

test("bütünlük denetiminde Europe PMC üstverisi keşif başarısı sayılmaz", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-integrity-ledger-"));
	const known = "10.1038/nature14539";
	const missing = "10.9999/no-record";
	try {
		mockFetch((url, init) => {
			if (url.hostname === "api.crossref.org") {
				if (url.pathname === "/works") {
					return json({ status: "ok", message: { items: [crossrefMessage(known).message] } });
				}
				const doi = decodeURIComponent(url.pathname.replace(/^\/works\//, "")).toLowerCase();
				return doi === known ? json(crossrefMessage(known)) : json({ status: "error" }, 404);
			}
			// Europe PMC 200 döner ama kaydı yoktur: bu bir keşif başarısı değildir.
			if (url.hostname === "www.ebi.ac.uk") {
				void init;
				return json(europePmcEmpty());
			}
			throw new Error(`Beklenmeyen istek: ${url.toString()}`);
		});

		const tools = new Map<string, { execute: (toolCallId: string, params: Record<string, unknown>, signal?: unknown, onUpdate?: unknown, ctx?: { cwd: string }) => Promise<{ details: unknown }> }>();
		registerScienceDatabaseTools({
			registerTool(tool: { name: string } & Record<string, unknown>) {
				tools.set(tool.name, tool as never);
			},
		} as never);
		const result = await tools.get("katip_science_database_search")!.execute(
			"call-integrity-ledger",
			{ source: "integrity", query: `${known}, ${missing}` },
			undefined,
			undefined,
			{ cwd: workspace },
		);
		const details = result.details as Json;

		assert.deepEqual(details.not_found, [missing]);
		assert.equal((details.results as Json[])[1]?.status, "unknown");

		const receipts = readFileSync(join(workspace, "outputs", ".drafts", "channel-ledger.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Json);
		assert.equal(receipts.length, 1);
		assert.equal(receipts[0]?.source, "integrity");
		assert.equal(receipts.some((receipt) => receipt.source === "europepmc"), false);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("kalıcı Europe PMC 503 hatası temiz karar yerine hata olarak yükselir", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0 });
	const doi = "10.1038/nature14539";
	const requests = mockFetch((url) => {
		if (url.hostname === "api.crossref.org") return json(crossrefMessage(doi));
		if (url.hostname === "www.ebi.ac.uk") return json({ error: "busy" }, 503);
		throw new Error(`Beklenmeyen istek: ${url.toString()}`);
	});

	await assert.rejects(() => checkIntegrity({ query: doi }), /Europe PMC kaydı alınamadı.*503/);
	// Sınırlı yeniden deneme: iki istek, sonra hata.
	assert.equal(requests.filter((request) => request.includes("ebi.ac.uk")).length, 2);
});

test("Europe PMC hata zarfı kayıt yokluğu sayılmaz", async () => {
	const doi = "10.1038/nature14539";
	mockFetch((url) => {
		if (url.hostname === "api.crossref.org") return json(crossrefMessage(doi));
		if (url.hostname === "www.ebi.ac.uk") return json({ errCode: "EPMC_QUERY_INVALID", errMsg: "Sorgu ayrıştırılamadı" });
		throw new Error(`Beklenmeyen istek: ${url.toString()}`);
	});

	await assert.rejects(() => checkIntegrity({ query: doi }), /EPMC_QUERY_INVALID/);
});

test("çoklu DOI bütünlük denetimi Crossref ve Europe PMC'ye tek toplu istek atar", async () => {
	const d1 = "10.1000/batch.clean";
	const d2 = "10.1000/batch.retracted";
	const d3 = "10.1000/batch.missing";
	const d4 = "10.1000/batch.epmc";
	const d5 = "10.1000/batch.clean2";
	const requests = mockFetch(crossrefOrEuropePmc({
		[d1]: { crossref: crossrefMessage(d1) },
		[d2]: {
			crossref: crossrefMessage(d2, {
				"updated-by": [{ type: "retraction", label: "Retraction", DOI: "10.1000/notice", updated: { "date-parts": [[2025, 2, 1]] } }],
			}),
		},
		[d4]: {
			crossref: crossrefMessage(d4),
			europePmc: europePmcResult(d4, {
				pmid: "998877",
				commentCorrectionList: { commentCorrection: [{ type: "Expression of concern", reference: "10.1000/eoc" }] },
			}),
		},
		[d5]: { crossref: crossrefMessage(d5) },
	}));

	const payload = await checkIntegrity({ query: [d1, d2, d3, d4, d5].join(", ") });
	const results = payload.results as Json[];

	assert.equal(requests.filter((r) => r.includes("api.crossref.org")).length, 1);
	assert.equal(requests.filter((r) => r.includes("ebi.ac.uk/europepmc/webservices/rest/searchPOST")).length, 1);
	assert.equal(results.length, 5);
	assert.equal(results[0].status, "clean");
	assert.equal(results[1].status, "retracted");
	assert.equal(results[2].status, "unknown");
	assert.equal(results[3].status, "expression_of_concern");
	assert.equal(results[4].status, "clean");
	assert.deepEqual(payload.not_found, [d3]);
});
