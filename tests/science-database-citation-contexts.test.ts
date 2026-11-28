import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

import { citationContexts, summarizeContexts } from "../extensions/research-tools/databases/science-database-citation-contexts.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

// Sahte fetch sunucusu gerçek kotayı beklemez; kota/retry davranışı ortak
// taşımanın kendi testinde sınanır.
process.env.KATIP_NO_REQUEST_PACING = "1";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
const originalKatipHome = process.env.KATIP_HOME;
const isolatedKatipHome = mkdtempSync(join(tmpdir(), "katip-sd-citations-home-"));

beforeEach(() => {
	process.env.KATIP_HOME = isolatedKatipHome;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalApiKey === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	else process.env.SEMANTIC_SCHOLAR_API_KEY = originalApiKey;
	if (originalKatipHome === undefined) delete process.env.KATIP_HOME;
	else process.env.KATIP_HOME = originalKatipHome;
});

after(() => {
	rmSync(isolatedKatipHome, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

type CitationDetails = {
	schema: string;
	source: string;
	mode: string;
	query: string;
	totalCount: number;
	returned: number;
	note?: string;
	counts: { total: number; returned: number; influential: number; byIntent: { background: number; method: number; result: number } };
	results: Array<{
		citingDoi?: string;
		citingArxivId?: string;
		citingPaperId: string;
		title: string;
		year?: number;
		venue?: string;
		citationCount?: number;
		intents: string[];
		isInfluential: boolean;
		contexts: string[];
	}>;
	provenance: { endpoints: string[] };
};

const citationFixture = {
	offset: 0,
	next: null,
	data: [
		{
			contexts: ["We build on the scaling law reported in this work to choose widths."],
			intents: ["method"],
			isInfluential: true,
			citingPaper: {
				paperId: "a".repeat(40),
				title: "A follow-up on scaling",
				year: 2025,
				venue: "NeurIPS",
				citationCount: 12,
				externalIds: { DOI: "10.1000/follow-up", ArXiv: "2501.00001" },
			},
		},
		{
			contexts: [],
			intents: ["background", "result"],
			isInfluential: false,
			citingPaper: {
				paperId: "b".repeat(40),
				title: "A survey",
				year: 2024,
				venue: "arXiv",
				citationCount: 3,
				externalIds: {},
			},
		},
	],
};

test("citations build a DOI paper id and read contexts and intents", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	const requests: Array<{ url: URL; headers: Headers }> = [];
	globalThis.fetch = async (input, init) => {
		requests.push({ url: new URL(String(input)), headers: new Headers(init?.headers) });
		return jsonResponse(citationFixture);
	};

	const details = await citationContexts({ limit: 2, query: "DOI:10.48550/arXiv.2309.08600" }) as CitationDetails;

	assert.equal(details.schema, "katip.scienceDatabaseSearch.v1");
	assert.equal(details.source, "semanticscholar");
	assert.equal(details.mode, "citations");
	assert.equal(details.query, "DOI:10.48550/arXiv.2309.08600");
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url.pathname, `/graph/v1/paper/DOI:10.48550/arXiv.2309.08600/citations`);
	assert.equal(requests[0].url.searchParams.get("limit"), "2");
	assert.match(requests[0].url.searchParams.get("fields") ?? "", /contexts,intents,isInfluential,citingPaper\.title/);
	assert.equal(requests[0].headers.get("x-api-key"), null);
	assert.deepEqual(details.provenance.endpoints, [requests[0].url.toString()]);

	assert.equal(details.returned, 2);
	assert.equal(details.totalCount, 2);
	assert.deepEqual(details.counts, {
		total: 2,
		returned: 2,
		influential: 1,
		byIntent: { background: 1, method: 1, result: 1 },
	});
	assert.deepEqual(details.results[0], {
		citingDoi: "10.1000/follow-up",
		citingArxivId: "2501.00001",
		citingPaperId: "a".repeat(40),
		title: "A follow-up on scaling",
		year: 2025,
		venue: "NeurIPS",
		citationCount: 12,
		intents: ["method"],
		isInfluential: true,
		contexts: ["We build on the scaling law reported in this work to choose widths."],
	});
	assert.deepEqual(details.results[1].intents, ["background", "result"]);
	assert.equal(details.results[1].isInfluential, false);
	assert.deepEqual(details.results[1].contexts, []);
	assert.equal(details.results[1].citingDoi, undefined);
});

test("citations build an arXiv paper id and truncate long contexts", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "test-key";
	let requestedUrl: URL | undefined;
	let requestedKey: string | null = null;
	globalThis.fetch = async (input, init) => {
		requestedUrl = new URL(String(input));
		requestedKey = new Headers(init?.headers).get("x-api-key");
		return jsonResponse({
			offset: 0,
			next: 10,
			data: [{
				contexts: ["x".repeat(900)],
				intents: ["background"],
				isInfluential: true,
				citingPaper: { paperId: "c".repeat(40), title: "Long context" },
			}],
		});
	};

	const details = await citationContexts({ query: "  arxiv: 2309.08600v2 " }) as CitationDetails;

	assert.equal(requestedUrl?.pathname, "/graph/v1/paper/ARXIV:2309.08600v2/citations");
	assert.equal(requestedKey, "test-key");
	assert.equal(details.results[0].contexts[0].length, 400);
	assert.ok(details.results[0].contexts[0].endsWith("…"));
	assert.equal(details.results[0].citingPaperId, "c".repeat(40));
	assert.match(details.note ?? "", /daha fazla atıf/i);
});

test("citations reject an id that is not a supported paper id", async () => {
	let called = false;
	globalThis.fetch = async () => {
		called = true;
		return jsonResponse(citationFixture);
	};

	await assert.rejects(citationContexts({ query: "attention is all you need" }), /Kabul edilen biçimler:.*DOI:10\.xxxx/);
	await assert.rejects(citationContexts({ query: "ARXIV:not-an-id" }), /Geçersiz makale kimliği/);
	await assert.rejects(citationContexts({ query: "   " }), /makale kimliği gerekir/);
	assert.equal(called, false);
});

test("a 429 is retried once after retry-after", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "0" });
		return jsonResponse(citationFixture);
	};

	const details = await citationContexts({ query: "CorpusId:123" }) as CitationDetails;

	assert.equal(calls, 2);
	assert.equal(details.returned, 2);
});

test("404 atıf kaydı yok anlamına eşlenir", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	globalThis.fetch = async () => jsonResponse({ error: "paper not found" }, 404);

	await assert.rejects(citationContexts({ query: "CorpusId:404" }), /atıf kaydı bulamadı \(HTTP 404\)/);
});

test("403 anahtar reddi boş satır değil hatadır", async () => {
	process.env.SEMANTIC_SCHOLAR_API_KEY = "test-key";
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ error: "forbidden" }, 403);
	};

	await assert.rejects(citationContexts({ query: "CorpusId:403" }), /anahtarını reddetti \(HTTP 403\)/);
	assert.equal(calls, 1);
});

test("429 tek yeniden denemeden sonra hata olarak kalır", async () => {
	delete process.env.SEMANTIC_SCHOLAR_API_KEY;
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "0" });
	};

	await assert.rejects(citationContexts({ query: "CorpusId:429" }), (error: unknown) => {
		assert.ok(error instanceof ScienceDatabaseRequestError);
		assert.equal(error.status, 429);
		return true;
	});
	assert.equal(calls, 2);
});

test("summarizeContexts counts influence, contexts and distinct citing papers", () => {
	const summary = summarizeContexts([
		{ citingPaperId: "a", contexts: ["one"], isInfluential: true, intents: ["method"] },
		{ citingPaperId: "a", contexts: ["two"], isInfluential: false, intents: ["background"] },
		{ citingPaperId: "b", contexts: [], isInfluential: true, intents: [] },
	]);
	assert.deepEqual(summary, { influential: 2, withContext: 2, distinctCiting: 2 });

	const empty = summarizeContexts([]);
	assert.deepEqual(empty, { influential: 0, withContext: 0, distinctCiting: 0, note: "Özetlenecek atıf satırı yok." });

	const noContexts = summarizeContexts([{ citingPaperId: "z", contexts: [], isInfluential: false, intents: [] }]);
	assert.equal(noContexts.withContext, 0);
	assert.match(noContexts.note ?? "", /bağlam cümlesi içermiyor/);
});
