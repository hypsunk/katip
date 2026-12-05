import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Tool } from "@earendil-works/pi-ai";

import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { registerBatchReconcileTool, runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { resolveArxivDoisBatch } from "../extensions/research-tools/databases/science-database-arxiv-doi.js";
import { SciDbBlockedError } from "../extensions/research-tools/databases/science-database-scidb.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-batch-imp-"));
}

describe("research batch improvements (Faz 1-2)", () => {
	it("batch-discovery OpenAlex/EuropePMC sorgularına abstracts=true ekler ve batch-reconcile PubMed özetlerini toplu efetch ile doldurur", async () => {
		const workspace = makeTempWorkspace();
		try {
			const discoveryCalls: ScienceDatabaseSearchParams[] = [];
			await runBatchDiscovery(
				{
					workspace,
					slug: "ozet-tamamlama",
					topic: "Kedi tüy sağlığı",
					englishQuery: "cat coat shine",
					turkishDirect: "kedi tüy parlaklığı",
					turkishSynonym: "kedi kürk sağlığı",
					channels: ["openalex", "europepmc", "pubmed"],
				},
				{
					searchFn: async (params) => {
						discoveryCalls.push(params);
						if (params.source === "pubmed") {
							return {
								totalCount: 1,
								results: [{ pmid: "38625527", title: "Trace mineral source on haircoat", year: 2025 }],
							};
						}
						return { totalCount: 0, results: [] };
					},
				},
			);
			const oaCall = discoveryCalls.find((c) => c.source === "openalex");
			const epmcCall = discoveryCalls.find((c) => c.source === "europepmc");
			assert.match(oaCall?.query ?? "", /abstracts=true/u);
			assert.match(epmcCall?.query ?? "", /abstracts=true/u);

			const recCalls: ScienceDatabaseSearchParams[] = [];
			const reconciled = await runBatchReconcile(
				{ workspace, slug: "ozet-tamamlama", skipSciDb: true },
				{
					unpaywallEmail: "",
					searchFn: async (params) => {
						recCalls.push(params);
						if (params.source === "pubmed" && params.query.startsWith("metadata:")) {
							return {
								results: [{ pmid: "38625527", abstract: "Organic trace minerals improved coat gloss in cats." }],
							};
						}
						return { results: [] };
					},
				},
			);
			assert.equal(recCalls.some((c) => c.source === "pubmed" && c.query === "metadata:38625527"), true);
			assert.equal(reconciled.inventory.records[0]?.abstract, "Organic trace minerals improved coat gloss in cats.");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("Faz 2: SciDB 3 ardışık blokta devre kesici açar, extraRecords ile envantersiz bootstrap yapar ve prepareArguments string diziyi ayrıştırır", async () => {
		const workspace = makeTempWorkspace();
		try {
			const scidbCalls: string[] = [];
			const extraRecords = [1, 2, 3, 4, 5].map((n) => ({
				title: `Çalışma Başlığı Uzun Yeterli ${n}`,
				doi: `10.1000/breaker.${n}`,
				year: 2024,
			}));

			const res = await runBatchReconcile(
				{ workspace, slug: "bootstrap-breaker", extraRecords },
				{
					unpaywallEmail: "",
					batchArxivLookupFn: async (dois) =>
						new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
					searchFn: async (params) => {
						if (params.source === "scidb") {
							scidbCalls.push(params.query);
							throw new SciDbBlockedError("DDoS-Guard çerez yok");
						}
						return { results: [] };
					},
				},
			);
			assert.equal(scidbCalls.length, 3);
			assert.equal(res.inventory.records.length, 5);
			assert.equal(res.inventory.records.slice(0, 3).every((r) => r.scidbStatus === "error"), true);
			assert.equal(res.inventory.records.slice(3).every((r) => r.scidbStatus === "blocked"), true);
			const scidbStat = res.inventory.channelStats.find((c) => c.channel === "scidb");
			assert.equal(scidbStat?.status, "blocked");
			assert.match(scidbStat?.detail ?? "", /3 hata, 2 devre kesiciyle atlandı/);
			assert.equal(res.inventory.queryLog.some((q) => q.source === "scidb" && q.reason.includes("devre kesici")), true);

			const registered = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown }>();
			registerBatchReconcileTool({
				registerTool(tool: Tool) {
					registered.set(tool.name, tool as never);
				},
			} as never);
			const reconcileTool = registered.get("katip_kimlik_uzlastir")!;
			const prepared = reconcileTool.prepareArguments!({
				slug: "bootstrap-breaker",
				extraRecords: JSON.stringify([{ title: "Stringified Record" }]),
			}) as { extraRecords?: unknown[] };
			assert.equal(Array.isArray(prepared.extraRecords), true);
			assert.equal(prepared.extraRecords?.length, 1);

			const registeredSignedIn = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown }>();
			registerBatchReconcileTool(
				{ registerTool(tool: Tool) { registeredSignedIn.set(tool.name, tool as never); } } as never,
				true,
			);
			const signedInGuidelines = ((registeredSignedIn.get("katip_kimlik_uzlastir") as unknown as { promptGuidelines?: string[] }).promptGuidelines ?? []).join("\n");
			assert.match(signedInGuidelines, /fetch_content/);
			assert.match(signedInGuidelines, /document_parse/);
			assert.match(signedInGuidelines, /alpha_get_paper/);
			assert.match(signedInGuidelines, /belge_parcala/);

			const registeredSignedOut = new Map<string, Tool>();
			registerBatchReconcileTool(
				{ registerTool(tool: Tool) { registeredSignedOut.set(tool.name, tool); } } as never,
				false,
			);
			const signedOutGuidelines = ((registeredSignedOut.get("katip_kimlik_uzlastir") as unknown as { promptGuidelines?: string[] }).promptGuidelines ?? []).join("\n");
			assert.doesNotMatch(signedOutGuidelines, /alpha_get_paper/);
			assert.match(signedOutGuidelines, /fetch_content/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("Faz 2: resolveArxivDoisBatch 10.48550 yerel çözer, /paper/batch ile eşler ve HTTP 500'ü dürüstçe error işaretler", async () => {
		const originalFetch = globalThis.fetch;
		const prevNoPacing = process.env.KATIP_NO_REQUEST_PACING;
		process.env.KATIP_NO_REQUEST_PACING = "1";
		try {
			globalThis.fetch = async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.includes("/paper/batch")) {
					return new Response(
						JSON.stringify([
							{ externalIds: { ArXiv: "2401.12345" } },
							{ externalIds: { DOI: "10.1000/noarxiv" } },
						]),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("err", { status: 500 });
			};
			const map = await resolveArxivDoisBatch([
				"10.48550/arXiv.2309.08600",
				"10.1000/matched",
				"10.1000/noarxiv",
			]);
			assert.equal(map.get("10.48550/arxiv.2309.08600")?.status, "found");
			assert.equal(map.get("10.48550/arxiv.2309.08600")?.arxivId, "2309.08600");
			assert.equal(map.get("10.1000/matched")?.status, "found");
			assert.equal(map.get("10.1000/matched")?.arxivId, "2401.12345");
			assert.equal(map.get("10.1000/noarxiv")?.status, "not_found");

			globalThis.fetch = async () => new Response("server down", { status: 500 });
			const errMap = await resolveArxivDoisBatch(["10.1000/fail"]);
			assert.equal(errMap.get("10.1000/fail")?.status, "error");
		} finally {
			globalThis.fetch = originalFetch;
			if (prevNoPacing === undefined) delete process.env.KATIP_NO_REQUEST_PACING;
			else process.env.KATIP_NO_REQUEST_PACING = prevNoPacing;
		}
	});
});
