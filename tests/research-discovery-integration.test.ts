import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import { registerBatchDiscoveryTool, runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { createRun, readChannelReceipts } from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-discovery-int-"));
}

describe("batch-discovery Wave 2 integration", () => {
	it("keeps distinct variants and old candidates while sending each planned query once", async (t) => {
		const workspace = makeTempWorkspace();
		t.after(() => rmSync(workspace, { recursive: true, force: true }));
		const run = createRun({ workspace, workflow: "literatur", mode: "hizli", topic: "İndeks Sorgusu" });
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		writeFileSync(join(workspace, "outputs", `${run.slug}-scrape.json`), JSON.stringify([{ title: "Önceki taramadan çalışma", DOI: "10.1000/eski" }]));
		const calls: Array<[string, string]> = [];
		const result = await runBatchDiscovery({
			workspace, slug: run.slug, englishQuery: "sqlite index", turkishDirect: "sqlite index",
			turkishSynonym: "sqlite dizin", extraEnglishQueries: ["query planner", "query planner"], channels: ["trdizin", "crossref"],
		}, { searchFn: async ({ source, query }) => {
			calls.push([source, query]);
			return { results: [{ title: "Güncel arama sonucu", doi: "10.1000/yeni" }] };
		} });
		assert.equal(calls.length, new Set(calls.map((call) => JSON.stringify(call))).size);
		assert.ok(calls.some(([source, query]) => source === "trdizin" && query === "sqlite dizin"));
		assert.ok(result.inventory.records.some((record) => record.doi === "10.1000/eski"));
		assert.ok(result.inventory.records.some((record) => record.doi === "10.1000/yeni"));
		assert.equal(readChannelReceipts({ workspace, slug: run.slug, runId: run.runId }).length, calls.length);
	});

	it("enforces per-channel timeout signal even when searchFn ignores AbortSignal, and forwards signal param", async () => {
		const workspace = makeTempWorkspace();
		try {
			const seenSignals: Array<{ source: string; hasSignal: boolean }> = [];
			const started = Date.now();
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "timeout-signal-test",
					englishQuery: "migraine gepant",
					turkishDirect: "migren gepant",
					channels: ["openalex", "core"],
				},
				{
					channelTimeoutMs: 45,
					searchFn: async (params: ScienceDatabaseSearchParams) => {
						seenSignals.push({ source: params.source, hasSignal: params.signal instanceof AbortSignal });
						if (params.source === "core") {
							return await new Promise<Record<string, unknown>>(() => {
								// Simulates a hung upstream that ignores params.signal
							});
						}
						return {
							totalCount: 1,
							results: [{ title: "Gepant acute migraine efficacy", doi: "10.1000/gep.1", year: 2024 }],
						};
					},
				},
			);
			const elapsed = Date.now() - started;
			assert.ok(elapsed < 1500, `expected timeout < 1500ms, got ${elapsed}ms`);
			assert.equal(seenSignals.every((s) => s.hasSignal), true);
			assert.equal(result.inventory.channelStats.find((s) => s.channel === "core")?.status, "error");
			assert.match(result.inventory.channelStats.find((s) => s.channel === "core")?.detail ?? "", /zaman aşımı/u);
			assert.equal(result.inventory.channelStats.find((s) => s.channel === "openalex")?.status, "ok");
			assert.equal(result.inventory.records.length, 1);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("routes domainHint and records domain-skipped channels cleanly in channelStats as n/a", async () => {
		const workspace = makeTempWorkspace();
		try {
			const biomedQueried: string[] = [];
			const biomedResult = await runBatchDiscovery(
				{
					workspace,
					slug: "migren-domain-auto",
					topic: "Migrende CGRP antagonistleri",
					englishQuery: "migraine treatment gepant CGRP",
					turkishDirect: "migren profilaksisi",
				},
				{
					searchFn: async (params) => {
						biomedQueried.push(params.source);
						return { totalCount: 0, results: [] };
					},
				},
			);
			const biomedSet = new Set(biomedQueried);
			assert.equal(biomedSet.has("pubmed"), true);
			assert.equal(biomedSet.has("clinicaltrials"), true);
			assert.equal(biomedSet.has("dblp"), false);
			assert.equal(biomedSet.has("eric"), false);
			assert.equal(biomedSet.has("osf"), false);
			for (const skipped of ["dblp", "eric", "osf"]) {
				const stat = biomedResult.inventory.channelStats.find((s) => s.channel === skipped);
				assert.equal(stat?.status, "n/a");
				assert.equal(stat?.returned, null);
				assert.match(stat?.detail ?? "", /konu alanı dışı/u);
			}

			const csQueried: string[] = [];
			const csResult = await runBatchDiscovery(
				{
					workspace,
					slug: "cs-hint-test",
					englishQuery: "quantization benchmarks",
					turkishDirect: "nicemleme kıyaslaması",
					domainHint: "cs",
				},
				{
					searchFn: async (params) => {
						csQueried.push(params.source);
						return { totalCount: 0, results: [] };
					},
				},
			);
			assert.equal(csQueried.includes("dblp"), true);
			assert.equal(csQueried.includes("eric"), false);
			assert.equal(csQueried.includes("clinicaltrials"), false);
			assert.equal(csResult.inventory.channelStats.find((s) => s.channel === "eric")?.status, "n/a");
			assert.equal(csResult.inventory.channelStats.find((s) => s.channel === "clinicaltrials")?.status, "n/a");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("ranks deduplicated records by query relevance before assigning R1..Rn while keeping all records", async () => {
		const workspace = makeTempWorkspace();
		try {
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "ranker-r1-rn",
					topic: "Kedi tüyü için somon yağı",
					englishQuery: "salmon oil cat coat skin omega-3",
					turkishDirect: "kedi tüyü somon yağı",
					channels: ["openalex", "semanticscholar", "pubmed"],
				},
				{
					searchFn: async (params) => {
						if (params.source === "openalex") {
							return {
								results: [
									{
										title: "Atlantic salmon aquaculture feed growth trial",
										doi: "10.1000/noise.1",
										year: 2024,
										citationCount: 250,
										abstract: "Farmed salmon nutrition in marine cages.",
									},
									{
										title: "Feline skin and coat response to salmon oil omega-3 supplementation",
										doi: "10.1000/cat.hit",
										year: 2023,
										citationCount: 8,
										abstract: "Cats receiving dietary salmon oil showed improved coat gloss.",
									},
								],
							};
						}
						if (params.source === "semanticscholar") {
							return {
								results: [
									{
										title: "Atlantic salmon aquaculture feed growth trial",
										doi: "10.1000/noise.1",
										year: 2024,
										citationCount: 250,
									},
								],
							};
						}
						return { results: [] };
					},
				},
			);

			assert.equal(result.inventory.records.length, 2);
			assert.equal(result.inventory.records[0]?.recordId, "R1");
			assert.equal(result.inventory.records[0]?.doi, "10.1000/cat.hit");
			assert.equal(result.inventory.records[1]?.recordId, "R2");
			assert.equal(result.inventory.records[1]?.doi, "10.1000/noise.1");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("validates yearFrom <= yearTo, uses currentYear+1 for PubMed/preprints, aligns YEAR_FLAG_CHANNELS, and post-filters clinicaltrials/core", async () => {
		const workspace = makeTempWorkspace();
		try {
			let called = false;
			await assert.rejects(
				() =>
					runBatchDiscovery(
						{
							workspace,
							slug: "bad-year-range",
							englishQuery: "sleep memory",
							turkishDirect: "uyku bellek",
							yearFrom: 2026,
							yearTo: 2020,
						},
						{
							searchFn: async () => {
								called = true;
								return { results: [] };
							},
						},
					),
				/yearFrom \(2026\) yearTo \(2020\)/,
			);
			assert.equal(called, false);

			const nextYear = new Date().getUTCFullYear() + 1;
			const queries: Array<{ source: string; query: string }> = [];
			const openToResult = await runBatchDiscovery(
				{
					workspace,
					slug: "year-parity-and-filter",
					englishQuery: "migraine CGRP",
					turkishDirect: "migren CGRP",
					channels: ["crossref", "europepmc", "doaj", "yoktez", "pubmed", "biorxiv", "medrxiv", "clinicaltrials", "core"],
					yearFrom: 2022,
				},
				{
					searchFn: async (params) => {
						queries.push({ source: params.source, query: params.query });
						if (params.source === "clinicaltrials") {
							return {
								results: [
									{ nctId: "NCT0001", briefTitle: "Old 2019 Trial", completionDate: "2019-06-01" },
									{ nctId: "NCT0002", briefTitle: "Recent 2024 Trial", lastUpdatePostDate: "2024-03-15" },
									{ nctId: "NCT0003", briefTitle: "Undated Ongoing Trial" },
								],
							};
						}
						if (params.source === "core") {
							return {
								results: [
									{ title: "CORE Pre-Cutoff 2020 Paper", doi: "10.1000/core.2020", year: 2020 },
									{ title: "CORE In-Range 2023 Paper", doi: "10.1000/core.2023", year: 2023 },
									{ title: "CORE Unknown Year Paper", doi: "10.1000/core.noyear" },
								],
							};
						}
						return { results: [] };
					},
				},
			);

			for (const ch of ["crossref", "europepmc", "doaj", "yoktez"]) {
				assert.equal(
					queries.some((q) => q.source === ch && q.query.includes("year_from=2022")),
					true,
					`${ch} should receive year_from=2022`,
				);
			}
			assert.equal(
				queries.some((q) => q.source === "pubmed" && q.query.includes(`date_to=${nextYear}/12/31`)),
				true,
			);
			assert.equal(
				queries.some((q) => q.source === "biorxiv" && q.query.includes(`date_to=${nextYear}-12-31`)),
				true,
			);
			assert.equal(
				queries.some((q) => q.source === "medrxiv" && q.query.includes(`date_to=${nextYear}-12-31`)),
				true,
			);

			const titles = openToResult.inventory.records.map((r) => r.title);
			assert.equal(titles.includes("Old 2019 Trial"), false);
			assert.equal(titles.includes("CORE Pre-Cutoff 2020 Paper"), false);
			assert.equal(titles.includes("Recent 2024 Trial"), true);
			assert.equal(titles.includes("Undated Ongoing Trial"), true);
			assert.equal(titles.includes("CORE In-Range 2023 Paper"), true);
			assert.equal(titles.includes("CORE Unknown Year Paper"), true);
			assert.equal(openToResult.inventory.channelStats.find((s) => s.channel === "clinicaltrials")?.returned, 2);
			assert.equal(openToResult.inventory.channelStats.find((s) => s.channel === "core")?.returned, 2);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("restricts relaxation to shouldRelaxChannel and logs failed intermediate relaxed retries in queryLog", async () => {
		const workspace = makeTempWorkspace();
		try {
			const queriesBySource = new Map<string, string[]>();
			const result = await runBatchDiscovery(
				{
					workspace,
					slug: "relax-querylog",
					englishQuery: "migraine treatment gepant CGRP 2026",
					turkishDirect: "migren profilaksisi yeni ilaçlar",
					channels: ["pubmed", "semanticscholar", "openalex", "openaire", "trdizin"],
				},
				{
					searchFn: async (params) => {
						const list = queriesBySource.get(params.source) ?? [];
						list.push(params.query);
						queriesBySource.set(params.source, list);
						if (params.source === "pubmed" && params.query === "migraine CGRP") {
							return { results: [{ title: "CGRP antagonists in migraine", doi: "10.1000/cgrp.1", year: 2024 }] };
						}
						if (params.source === "semanticscholar" && params.query === "migraine CGRP") {
							throw new Error("S2 rate limit on secondary relaxed");
						}
						return { results: [] };
					},
				},
			);

			// openalex (2: EN + TR), openaire (1: EN), trdizin (2: EN + TR) are NOT in STRICT_AND_RELAX_CHANNELS
			assert.equal(queriesBySource.get("openalex")?.length, 2);
			assert.equal(queriesBySource.get("openaire")?.length, 1);
			assert.equal(queriesBySource.get("trdizin")?.length, 2);

			// pubmed tried initial -> 3-term (empty, logged!) -> secondary "migraine CGRP" (ok, logged!)
			const pmQueries = queriesBySource.get("pubmed") ?? [];
			assert.deepEqual(pmQueries, [
				"migraine treatment gepant CGRP 2026",
				"migraine treatment gepant",
				"migraine CGRP",
			]);
			const pmLogs = result.inventory.queryLog.filter((q) => q.source === "pubmed");
			assert.equal(pmLogs.length, 3);
			assert.equal(pmLogs[0]?.status, "empty");
			assert.equal(pmLogs[1]?.status, "empty");
			assert.equal(pmLogs[1]?.query, "migraine treatment gepant");
			assert.equal(pmLogs[2]?.status, "ok");
			assert.equal(pmLogs[2]?.query, "migraine CGRP");

			// semanticscholar failed BOTH intermediate 3-term (empty) and secondary (error) -> all 3 logged in queryLog
			const s2Logs = result.inventory.queryLog.filter((q) => q.source === "semanticscholar");
			assert.equal(s2Logs.length, 3);
			assert.equal(s2Logs[0]?.status, "empty");
			assert.equal(s2Logs[1]?.status, "empty");
			assert.equal(s2Logs[1]?.query, "migraine treatment gepant");
			assert.equal(s2Logs[2]?.status, "error");
			assert.equal(s2Logs[2]?.query, "migraine CGRP");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("attempts web_enable({}) in execute hook when web_search is inactive, skips when active, and exposes domainHint/year descriptions", async () => {
		const workspace = makeTempWorkspace();
		try {
			const registerWithTools = (activeTools: string[]) => {
				let tool: (Tool & { prepareArguments?: (a: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }) | undefined;
				registerBatchDiscoveryTool({
					getActiveTools: () => activeTools,
					registerTool(t: Tool) {
						tool = t as never;
					},
				} as never);
				return tool!;
			};

			const inactiveTool = registerWithTools(["katip_kesif_yurut"]);
			const schemaProps = (inactiveTool.parameters as unknown as { properties: Record<string, { description?: string }> }).properties;
			assert.match(schemaProps.yearFrom?.description ?? "", /öncü eski çalışmaları kesmemek/u);
			assert.match(schemaProps.yearTo?.description ?? "", /öncü eski çalışmaları kesmemek/u);

			const prepared = inactiveTool.prepareArguments!({
				slug: "schema-test",
				englishQuery: "sleep memory",
				turkishDirect: "uyku bellek",
				domainHint: " BIOMED ",
				yearFrom: null,
			}) as ToolCall["arguments"];
			assert.equal(prepared.domainHint, "biomed");
			validateToolArguments(inactiveTool, {
				type: "toolCall",
				id: "tc-domain",
				name: "katip_kesif_yurut",
				arguments: prepared,
			});

			const enabledCalls: string[] = [];
			// Trigger execute when web_search is NOT active -> calls web_enable({})
			// Using invalid yearFrom > yearTo to short-circuit before hitting live network APIs
			await inactiveTool.execute!(
				"tc-1",
				{
					slug: "web-enable-check",
					englishQuery: "sleep memory",
					turkishDirect: "uyku bellek",
					yearFrom: 2026,
					yearTo: 2020,
				},
				undefined,
				undefined,
				{
					cwd: workspace,
					executeTool: async (name: string) => {
						enabledCalls.push(name);
						return { content: [] };
					},
				},
			);
			assert.deepEqual(enabledCalls, ["web_enable"]);

			const activeTool = registerWithTools(["katip_kesif_yurut", "web_search"]);
			const activeCalls: string[] = [];
			await activeTool.execute!(
				"tc-2",
				{
					slug: "web-enable-skip",
					englishQuery: "sleep memory",
					turkishDirect: "uyku bellek",
					yearFrom: 2026,
					yearTo: 2020,
				},
				undefined,
				undefined,
				{
					cwd: workspace,
					executeTool: async (name: string) => {
						activeCalls.push(name);
						return { content: [] };
					},
				},
			);
			assert.deepEqual(activeCalls, []);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
