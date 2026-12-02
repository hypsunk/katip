import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { registerPubMedFetchFallback, MAX_REPAIR_PMIDS } from "../extensions/research-tools/databases/fetch-content-pubmed.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import { runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import {
	MAX_RESPONSE_BYTES,
	readResponseTextLimited,
	runBatchedDoiHydration,
	type BatchHydrators,
} from "../extensions/research-tools/engine/batch-scrape-matrix.js";

const originalFetch = globalThis.fetch;
const originalGap = process.env.NCBI_MIN_REQUEST_GAP_MS;

afterEach(() => {
	globalThis.fetch = originalFetch;
	if (originalGap === undefined) delete process.env.NCBI_MIN_REQUEST_GAP_MS;
	else process.env.NCBI_MIN_REQUEST_GAP_MS = originalGap;
});

function workspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-scrape-signal-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

const baseInput = {
	slug: "sinyal-testi",
	turkishDirect: "uyku kalitesi",
	englishDirect: "sleep quality",
	skipSciDb: true,
	channels: ["openalex"],
	exportFormats: [] as [],
};

describe("scrape iptal, boyut ve sessiz hata sınırları", () => {
	it("keşif searchFn çağrısına iptal sinyali geçer ve iptalde sinyal aborted olur", async () => {
		const controller = new AbortController();
		const seen: Array<AbortSignal | undefined> = [];
		const searchFn = async (params: ScienceDatabaseSearchParams) => {
			seen.push(params.signal);
			controller.abort();
			return { results: [] };
		};
		await assert.rejects(
			runBatchScrape({ workspace: workspace(), ...baseInput }, { searchFn, signal: controller.signal, unpaywallEmail: null }),
			/iptal/u,
		);
		assert.ok(seen.length > 0);
		assert.ok(seen[0] instanceof AbortSignal);
		assert.equal(seen[0]?.aborted, true);
	});

	it("10 MB'ı aşan gövde (content-length veya akış) açık hata verir", async () => {
		const declared = new Response("x", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } });
		await assert.rejects(readResponseTextLimited(declared, "api.example.org"), /10 MB/u);

		const chunk = new Uint8Array(1024 * 1024);
		let sent = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(ctrl) {
				if (sent > 11) return ctrl.close();
				sent += 1;
				ctrl.enqueue(chunk);
			},
		});
		await assert.rejects(readResponseTextLimited(new Response(stream), "api.example.org"), /api\.example\.org.*10 MB/u);
		assert.ok(sent <= 11, "sınır aşılınca okuma durmalı");

		assert.equal(await readResponseTextLimited(new Response("küçük"), "h"), "küçük");
	});

	it("Semantic Scholar toplu yanıtı dizi değilse error köken satırı yazılır", async () => {
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "bozuk istek" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
		const empty = async () => new Map<string, Record<string, unknown>>();
		const hydrators: BatchHydrators = { openalex: empty, pubmed: empty, europepmc: empty, crossref: empty, datacite: empty };
		const out = await runBatchedDoiHydration({ dois: ["10.1000/xyz"], batchHydrators: hydrators });
		const row = out.provenanceRows.find((r) => r.source === "semanticscholar");
		assert.equal(row?.status, "error");
		assert.match(String(row?.reason), /dizi değil/u);
	});

	it("tüm keşif kanalları hata verirse isError ve uyarı döner", async () => {
		const searchFn = async () => {
			throw new Error("ağ yok");
		};
		const res = await runBatchScrape({ workspace: workspace(), ...baseInput, channels: ["openalex", "crossref"] }, { searchFn, unpaywallEmail: null });
		assert.equal(res.isError, true);
		assert.match(res.summaryText, /Uyarı/u);

		const ok = await runBatchScrape(
			{ workspace: workspace(), ...baseInput, slug: "sinyal-ok" },
			{ searchFn: async () => ({ results: [] }), unpaywallEmail: null },
		);
		assert.equal(ok.isError, undefined);
	});

	it("PubMed onarımı en fazla 200 PMID getirir; fazlası açık hata alır", async () => {
		process.env.NCBI_MIN_REQUEST_GAP_MS = "0";
		const requestedIds: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			for (const id of (url.searchParams.get("id") ?? "").split(",").filter(Boolean)) requestedIds.push(id);
			return new Response("<PubmedArticleSet></PubmedArticleSet>", { status: 200, headers: { "content-type": "application/xml" } });
		}) as typeof fetch;
		let handler: ((event: unknown, ctx?: unknown) => Promise<unknown>) | undefined;
		registerPubMedFetchFallback({ on: (_n: string, h: typeof handler) => { handler = h; return () => {}; } } as never);
		const total = MAX_REPAIR_PMIDS + 5;
		const urls = Array.from({ length: total }, (_, i) => ({ url: `https://pubmed.ncbi.nlm.nih.gov/${100000 + i}/`, title: "", content: "", error: "boş" }));
		const result = (await handler!(
			{ type: "tool_result", toolCallId: "c", toolName: "fetch_content", input: { urls: urls.map((u) => u.url) }, content: [], structuredContent: { responseId: null, urls } },
			{ signal: new AbortController().signal },
		)) as { structuredContent: { urls: Array<{ url: string; error: string | null }> } };
		assert.equal(MAX_REPAIR_PMIDS, 200);
		assert.ok(requestedIds.length <= MAX_REPAIR_PMIDS, `istenen PMID: ${requestedIds.length}`);
		assert.ok(!requestedIds.includes(String(100000 + MAX_REPAIR_PMIDS)));
		const last = result.structuredContent.urls.at(-1)!;
		assert.match(String(last.error), /200 PMID/u);
	});
});
