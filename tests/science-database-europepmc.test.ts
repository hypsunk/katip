import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { registerScienceDatabaseTools } from "../extensions/research-tools/databases/science-databases.js";
import { EUROPE_PMC_REST_BASE, fetchEuropePmcJson, setEuropePmcTransportForTests } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { ScienceDatabaseRequestError } from "../extensions/research-tools/databases/science-database-http.js";

// Mocked fetch handlers make the service quota waits meaningless; the retry
// wait itself stays real so the Retry-After tests can measure it.
process.env.KATIP_NO_REQUEST_PACING = "1";

type Tool = {
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: unknown,
		onUpdate?: unknown,
		ctx?: { cwd: string },
	) => Promise<{ content: Array<{ text: string }>; details: unknown }>;
	name: string;
};

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	setEuropePmcTransportForTests({});
});

function registerTools(): Map<string, Tool> {
	const tools = new Map<string, Tool>();
	registerScienceDatabaseTools({
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
	} as never);
	return tools;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function topicPayload(): Record<string, unknown> {
	return {
		hitCount: 1,
		resultList: {
			result: [{
				id: "35000001",
				source: "MED",
				pmid: "35000001",
				doi: "10.1111/jdv.17738",
				title: "Topical finasteride for androgenetic alopecia",
				authorString: "A Author, B Author",
				journalTitle: "Journal of the European Academy of Dermatology and Venereology",
				pubYear: "2022",
				pubType: "research-article",
				citedByCount: "42",
				isOpenAccess: "N",
				inPMC: "N",
				hasReferences: "Y",
				hasTextMinedTerms: "Y",
			}],
		},
	};
}

type Details = {
	results: Array<{ doi?: string; title?: string }>;
	source: string;
	totalCount?: number;
};

function receiptLines(workspace: string): Array<Record<string, unknown>> {
	const path = join(workspace, "outputs", ".drafts", "channel-ledger.jsonl");
	return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("Europe PMC konu araması 503'ten sonra 200 ile gerçek kaydı döndürür", async () => {
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ error: "busy" }, 503);
		return jsonResponse(topicPayload());
	};

	const tools = registerTools();
	const result = await tools.get("katip_science_database_search")?.execute("call-epmc-retry", {
		source: "europepmc",
		query: "finasteride androgenetic alopecia",
		limit: 3,
	});
	const details = result?.details as Details;

	assert.equal(calls, 2);
	assert.equal(details.source, "europepmc");
	assert.equal(details.totalCount, 1);
	assert.equal(details.results[0]?.doi, "10.1111/jdv.17738");
	assert.equal(details.results[0]?.title, "Topical finasteride for androgenetic alopecia");
});

test("iki 503 terminal hatadır: durum kodu korunur ve kanal defterine hata makbuzu yazılır", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "katip-epmc-receipt-"));
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ error: "busy" }, 503);
	};
	try {
		const tools = registerTools();
		await assert.rejects(
			() => tools.get("katip_science_database_search")!.execute(
				"call-epmc-503",
				{ source: "europepmc", query: "finasteride androgenetic alopecia", limit: 3 },
				undefined,
				undefined,
				{ cwd: workspace },
			),
			(error: unknown) => error instanceof ScienceDatabaseRequestError && error.status === 503,
		);
		assert.equal(calls, 2);

		const receipts = receiptLines(workspace);
		assert.equal(receipts.length, 1);
		assert.equal(receipts[0]?.status, "error");
		assert.equal(receipts[0]?.source, "europepmc");
		assert.match(String(receipts[0]?.error), /503/);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

test("400/403/404 yeniden denenmez: tek istek ve gerçek durum kodu", async () => {
	for (const status of [400, 403, 404]) {
		let calls = 0;
		globalThis.fetch = async () => {
			calls += 1;
			return jsonResponse({ error: "no" }, status);
		};

		const tools = registerTools();
		await assert.rejects(
			() => tools.get("katip_science_database_search")!.execute("call-epmc-terminal", {
				source: "europepmc",
				query: "finasteride androgenetic alopecia",
				limit: 3,
			}),
			(error: unknown) => error instanceof ScienceDatabaseRequestError && error.status === status,
			`HTTP ${status} hata olarak kalmalı`,
		);
		assert.equal(calls, 1, `HTTP ${status} tek istekte bitmeli`);
	}
});

test("Retry-After saniye olarak verildiğinde varsayılan bekleme yerine o süre beklenir", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 5_000, timeoutMs: 5_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) return jsonResponse({ error: "busy" }, 429, { "retry-after": "1" });
		return jsonResponse(topicPayload());
	};

	const tools = registerTools();
	const startedAt = Date.now();
	await tools.get("katip_science_database_search")?.execute("call-epmc-retry-after-seconds", {
		source: "europepmc",
		query: "finasteride androgenetic alopecia",
		limit: 3,
	});
	const elapsed = Date.now() - startedAt;

	assert.equal(calls, 2);
	assert.ok(elapsed >= 900, `Retry-After: 1 en az ~1 sn beklemeliydi (ölçülen ${elapsed} ms)`);
	assert.ok(elapsed < 4_000, `varsayılan 5 sn beklenmemeliydi (ölçülen ${elapsed} ms)`);
});

test("Retry-After HTTP tarihi olarak verildiğinde de sunucunun istediği an beklenir", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 5_000, timeoutMs: 5_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		if (calls === 1) {
			return jsonResponse({ error: "busy" }, 429, { "retry-after": new Date(Date.now() + 3_000).toUTCString() });
		}
		return jsonResponse(topicPayload());
	};

	const tools = registerTools();
	const startedAt = Date.now();
	await tools.get("katip_science_database_search")?.execute("call-epmc-retry-after-date", {
		source: "europepmc",
		query: "finasteride androgenetic alopecia",
		limit: 3,
	});
	const elapsed = Date.now() - startedAt;

	assert.equal(calls, 2);
	assert.ok(elapsed >= 1_500, `HTTP tarihli Retry-After beklenmeliydi (ölçülen ${elapsed} ms)`);
	assert.ok(elapsed < 4_500, `varsayılan 5 sn beklenmemeliydi (ölçülen ${elapsed} ms)`);
});

test("200 gövdesindeki errCode zarfı boş kayıt değil sağlayıcı hatasıdır", async () => {
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ errCode: "EPMC_QUERY_INVALID", errMsg: "Sorgu ayrıştırılamadı" });
	};

	const tools = registerTools();
	await assert.rejects(
		() => tools.get("katip_science_database_search")!.execute("call-epmc-envelope", {
			source: "europepmc",
			query: "finasteride androgenetic alopecia",
			limit: 3,
		}),
		(error: unknown) => error instanceof ScienceDatabaseRequestError && /EPMC_QUERY_INVALID/.test(error.message),
	);
	assert.equal(calls, 1);
});

test("gövdesi takılan yanıt zaman aşımıyla iptal edilir", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 60 });
	let calls = 0;
	// Yerel Response nesnesi ağ isteğine bağlı olmadığı için iptali gövdeye
	// kendimiz bağlıyoruz; gerçek ağda bu bağı undici kurar.
	globalThis.fetch = async (_input, init) => {
		calls += 1;
		const signal = init?.signal;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"hitCount":'));
				signal?.addEventListener("abort", () => {
					controller.error(new DOMException("This operation was aborted", "AbortError"));
				});
			},
		});
		return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
	};

	await assert.rejects(
		() => fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=finasteride&format=json`)),
		(error: unknown) => error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message)),
	);
	// Zaman aşımı da yeniden denenebilir bir taşıma hatasıdır: iki deneme.
	assert.equal(calls, 2);
});

test("sunucunun 10 saniyeyi aşan beklemesi kırpılıp erken yeniden denenmez", async () => {
	setEuropePmcTransportForTests({ retryDelayMs: 0, timeoutMs: 5_000 });
	let calls = 0;
	globalThis.fetch = async () => {
		calls += 1;
		return jsonResponse({ error: "busy" }, 429, { "retry-after": "60" });
	};

	await assert.rejects(
		() => fetchEuropePmcJson(new URL(`${EUROPE_PMC_REST_BASE}/search?query=finasteride&format=json`)),
		(error: unknown) => error instanceof ScienceDatabaseRequestError
			&& error.status === 429
			&& error.retryAfterMs === 60_000,
	);
	// Erken deneme kotayı yakardı: tek istek, bekleme süresi hatada bildirilir.
	assert.equal(calls, 1);
});

test("europepmc abstracts=true ile resultType=core gönderir ve JATS temizlenmiş özeti döndürür", async () => {
	const tools = registerTools();
	const tool = tools.get("katip_science_database_search")!;
	const requestedUrls: URL[] = [];
	globalThis.fetch = async (input) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
		requestedUrls.push(url);
		return jsonResponse({
			hitCount: 1,
			resultList: {
				result: [{
					id: "35000002",
					source: "MED",
					pmid: "35000002",
					doi: "10.1111/jdv.17739",
					title: "Coat shine study",
					authorString: "A Author",
					journalTitle: "Vet J",
					pubYear: "2024",
					abstractText: "<h4>Background</h4><p>Omega-3 improved <b>coat</b> shine.</p>",
				}],
			},
		});
	};

	const out = await tool.execute("tc-epmc-abs", {
		source: "europepmc",
		query: "cat coat shine abstracts=true",
		limit: 5,
	});
	const details = out.details as { results: Array<{ abstract?: string }> };
	assert.equal(requestedUrls[0]?.searchParams.get("resultType"), "core");
	assert.equal(requestedUrls[0]?.searchParams.get("query"), "cat coat shine");
	assert.equal(details.results[0]?.abstract, "Background Omega-3 improved coat shine.");
});
