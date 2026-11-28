import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerBatchScrapeTool, runBatchScrape } from "../extensions/research-tools/engine/batch-scrape.js";
import type { ScienceDatabaseSearchParams } from "../extensions/research-tools/databases/science-databases.js";
import { SCRAPE_EXTENDED_DISCOVERY_CHANNELS, formatApa7Citation, type ScrapeRecord } from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-scrape-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

describe("research batch scrape (/scrape)", () => {
	it("formatApa7Citation handles missing authors and missing year without inventing metadata", () => {
		const rec: ScrapeRecord = {
			title: "Adsız ve Tarihsiz Rapor",
			authors: [],
			year: null,
			venue: "Teknik Bülten",
			doi: null,
			doiUrl: null,
			arxivId: null,
			pmid: null,
			pmcid: null,
			abstract: null,
			url: "https://example.org/report",
			sources: ["core"],
		};
		assert.equal(
			formatApa7Citation(rec, 1),
			"[1] Yazar yok. (t.y.). Adsız ve Tarihsiz Rapor. Teknik Bülten. https://example.org/report",
		);
	});

	it("runBatchScrape scans 20 channels, skips duplicate variants, resolves missing DOIs, runs 13-source DOI matrix, and prevents overwrites", async () => {
		const workspace = makeTempWorkspace();
		try {
			const calls: ScienceDatabaseSearchParams[] = [];
			const mockSearch = async (params: ScienceDatabaseSearchParams): Promise<Record<string, unknown>> => {
				calls.push(params);
				if (["citations", "integrity", "merge"].includes(params.source)) {
					throw new Error(`Yasaklı kanal çağrıldı: ${params.source}`);
				}
				// Discovery
				if (params.source === "semanticscholar" && params.query === "migraine therapy") {
					return {
						results: [
							{
								title: "CGRP Inhibitors in Acute Migraine",
								authors: ["Yılmaz, A.", "Demir, B."],
								year: 2024,
								venue: "Headache Journal",
								doi: "10.1000/mig.pub",
								openAccessPdf: "https://oa.example/mig.pdf",
							},
						],
					};
				}
				if (params.source === "biorxiv" && params.query === "migraine treatments") {
					return {
						results: [
							{
								title: "Early CGRP Preprint",
								authors: ["Kaya, C."],
								year: 2023,
								venue: "bioRxiv",
								doi: "10.1101/2023.01.01",
							},
						],
					};
				}
				if (params.source === "trdizin" && params.query === "migren tedavisi") {
					return {
						results: [
							{
								title: "Türkiye'de Migren Tedavi Yaklaşımları",
								authors: ["Öztürk, E."],
								year: 2024,
								venue: "Nöroloji Dergisi",
							},
						],
					};
				}
				// Missing DOI resolution
				if (params.source === "crossref" && params.limit === 3 && params.query.includes("Türkiye'de Migren")) {
					return {
						results: [{ title: "Yanlış Makale", authors: ["Other, Z."], year: 1990, doi: "10.1000/wrong" }],
					};
				}
				if (params.source === "openalex" && params.limit === 3 && params.query.includes("Türkiye'de Migren")) {
					return {
						results: [
							{
								title: "Türkiye'de Migren Tedavi Yaklaşımları",
								authors: ["Öztürk, E."],
								year: 2024,
								doi: "10.1000/mig.tr",
							},
						],
					};
				}
				// 13-source DOI matrix
				if (params.source === "biorxiv" && params.query === "10.1101/2023.01.01") {
					return {
						results: [
							{
								title: "Early CGRP Preprint",
								authors: ["Kaya, C."],
								year: 2023,
								doi: "10.1101/2023.01.01",
								published_doi: "10.1000/mig.linked",
							},
						],
					};
				}
				if (params.source === "scidb") {
					return { mode: "doi", results: [], doiNotInSciDb: true };
				}
				if (params.source === "crossref" && params.query === "10.1000/mig.pub") {
					return { results: [{ doi: "10.1000/mig.pub", volume: "12", issue: "3", pages: "45-52" }] };
				}
				return { results: [] };
			};

			const first = await runBatchScrape(
				{
					workspace,
					slug: "migren-tedavileri",
					topic: "Migren tedavileri",
					turkishDirect: "migren tedavisi",
					turkishSynonym: "MİGREN TEDAVİSİ",
					englishDirect: "migraine treatments",
					englishSynonym: "migraine therapy",
				},
				{ searchFn: mockSearch, unpaywallEmail: null, date: "2026-11-21" },
			);

			assert.equal(first.slug, "migren-tedavileri");
			assert.equal(existsSync(join(workspace, first.reportPath)), true);
			assert.equal(existsSync(join(workspace, first.provenancePath)), true);

			// Zero forbidden channels
			assert.equal(calls.some((c) => ["citations", "integrity", "merge"].includes(c.source)), false);

			// All 20 default discovery channels queried
			const queriedSources = new Set(calls.map((c) => c.source));
			for (const channel of SCRAPE_EXTENDED_DISCOVERY_CHANNELS) {
				assert.equal(queriedSources.has(channel as ScienceDatabaseSearchParams["source"]), true, `missing default channel ${channel}`);
			}

			// Exact matrix query syntax verified
			assert.equal(calls.some((c) => c.source === "openalex" && c.query === "openalex_get_work:10.1000/mig.pub"), true);
			assert.equal(calls.some((c) => c.source === "trdizin" && c.query === "trdizin_doi:10.1000/mig.pub"), true);
			assert.equal(calls.some((c) => c.source === "pubmed" && c.query === "10.1000/mig.pub[AID]"), true);
			assert.equal(calls.some((c) => c.source === "europepmc" && c.query === "DOI:10.1000/mig.pub"), true);
			// Linked published DOI discovered from bioRxiv got enqueued into matrix once
			assert.equal(calls.some((c) => c.source === "crossref" && c.query === "10.1000/mig.linked"), true);
			// Missing UNPAYWALL_EMAIL never called network for unpaywall
			assert.equal(calls.some((c) => c.source === "unpaywall"), false);

			const reportMd = readFileSync(join(workspace, first.reportPath), "utf8");
			const provMd = readFileSync(join(workspace, first.provenancePath), "utf8");
			assert.match(reportMd, /## 1\. Kapsam/);
			assert.match(reportMd, /## 4\. Kaynakça \(APA 7\)/);
			assert.match(reportMd, /10\.1000\/mig\.tr/);
			assert.match(reportMd, /12\(3\), 45-52/);
			assert.match(provMd, /çağrı yapılmadı: varyant aynı/);
			assert.match(provMd, /yapılandırma eksik: UNPAYWALL_EMAIL tanımlı değil/);
			assert.match(provMd, /doiNotInSciDb/);

			// Second run with same slug must allocate `-2` without overwriting first files
			const second = await runBatchScrape(
				{
					workspace,
					slug: "migren-tedavileri",
					turkishDirect: "migren tedavisi",
					englishDirect: "migraine treatments",
					skipSciDb: true,
				},
				{ searchFn: mockSearch, unpaywallEmail: "test@example.com", date: "2026-11-21" },
			);
			assert.equal(second.slug, "migren-tedavileri-2");
			assert.equal(existsSync(join(workspace, "outputs/migren-tedavileri-2-scrape.md")), true);
			assert.equal(existsSync(join(workspace, "outputs/migren-tedavileri-scrape.md")), true);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("katip_kaynak_tara Pi schema and prepareArguments clean optional nulls", () => {
		const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown }>();
		registerBatchScrapeTool({
			registerTool(tool: Tool) {
				tools.set(tool.name, tool as never);
			},
		} as never);
		const tool = tools.get("katip_kaynak_tara")!;
		assert.ok(tool);

		const prepared = tool.prepareArguments!({
			slug: "uyku-ve-bellek",
			topic: null,
			turkishDirect: "uyku ve bellek",
			turkishSynonym: "",
			englishDirect: "sleep and memory",
			englishSynonym: null,
			yearFrom: "2020",
			yearTo: null,
			skipSciDb: null,
		}) as ToolCall["arguments"];
		assert.equal("turkishSynonym" in prepared, false);
		assert.equal(prepared.yearFrom, 2020);
		assert.deepEqual(
			validateToolArguments(tool, { type: "toolCall", id: "tc-scrape", name: "katip_kaynak_tara", arguments: prepared }),
			prepared,
		);
	});
});
