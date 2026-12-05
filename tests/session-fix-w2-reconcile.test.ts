import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import {
	DEFAULT_DISCOVERY_CONCURRENCY,
	registerBatchDiscoveryTool,
	runBatchDiscovery,
} from "../extensions/research-tools/engine/batch-discovery.js";
import {
	DEFAULT_CHANNEL_TIMEOUT_MS,
	resolveDiscoveryChannelPlan,
} from "../extensions/research-tools/engine/batch-discovery-routing.js";
import {
	INLINE_ABSTRACT_MAX_CHARS,
	INLINE_NDJSON_MAX_RECORDS,
	INLINE_SUMMARY_MAX_BYTES,
	registerBatchReconcileTool,
	runBatchReconcile,
} from "../extensions/research-tools/engine/batch-reconcile.js";
import {
	normalizeChannelStatCounts,
	updateReconcileChannelStats,
} from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { reconcileDoiAccessAndIntegrity } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import {
	INVENTORY_SCHEMA_VERSION,
	createRun,
	extractCanonicalRow,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ChannelStat,
	type QueryLogEntry,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

const ALL_20_CHANNELS = [
	"semanticscholar",
	"openalex",
	"crossref",
	"pubmed",
	"europepmc",
	"biorxiv",
	"medrxiv",
	"doaj",
	"core",
	"trdizin",
	"yoktez",
	"dergipark",
	"harman",
	"openaire",
	"datacite",
	"osf",
	"zenodo",
	"clinicaltrials",
	"dblp",
	"eric",
] as const;

function makeTempWorkspace(prefix = "katip-w2-rec-"): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	const doi = overrides.doi ?? null;
	return {
		authors: ["Kaya, A.", "Demir, B.", "Yılmaz, C.", "Öztürk, D."],
		year: 2025,
		venue: "Applied Thermal Engineering",
		abstract: "Battery thermal management under forced-air cooling reduces peak cell temperature. ".repeat(14),
		citationCount: 15,
		doi,
		arxivId: null,
		pmid: null,
		pmcid: null,
		url: doi ? `https://doi.org/${doi}` : null,
		doiUrl: doi ? `https://doi.org/${doi}` : null,
		openAccessPdf: null,
		scidbPdf: null,
		scidbUrl: null,
		scidbStatus: "n/a",
		arxivDoiStatus: "n/a",
		unpaywallStatus: "n/a",
		doiResolution: doi ? "existing" : "unresolved",
		integrity: "clean",
		integrityNotices: [],
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
		preprintOfDoi: null,
		publishedVersionDoi: null,
		...overrides,
	};
}

describe("Wave 2 w2-ext-reconcile fixes", () => {
	it("1. katip_kimlik_uzlastir keeps full records on disk & details while capping inline summaryText <= 14 KB and <= 25 short-abstract NDJSON records", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		const slug = "ev-diet-test";
		const longAbstract = "Thermal cooling channel optimization for lithium-ion battery pack modules. ".repeat(15).trim();
		assert.ok(longAbstract.length > 900);

		const records: CanonicalRecord[] = Array.from({ length: 60 }, (_, idx) =>
			makeRecord({
				recordId: `R${idx + 1}`,
				title: `Forced-Air Battery Thermal Management Study #${idx + 1} with Extended Experimental Validation`,
				doi: `10.1000/ev.${idx + 1}`,
				openAccessPdf: idx % 2 === 0 ? `https://repo.example.org/papers/ev-${idx + 1}.pdf` : null,
				abstract: longAbstract,
			}),
		);
		const inv: ResearchInventory = {
			schemaVersion: INVENTORY_SCHEMA_VERSION,
			slug,
			topic: "EV battery forced-air cooling",
			createdAt: "2026-11-28T10:00:00.000Z",
			updatedAt: "2026-11-28T10:00:00.000Z",
			queries: {
				englishQuery: "EV battery forced-air thermal management",
				turkishDirect: "elektrikli araç batarya hava soğutma",
				turkishSynonym: null,
				extraEnglishQueries: [],
			},
			channelStats: [{ channel: "openalex", status: "ok", returned: 60, totalCount: 500, detail: "" }],
			queryLog: [],
			rawCount: 60,
			duplicates: 0,
			records,
		};
		writeFileAtomicSync(join(ws, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`);

		const result = await runBatchReconcile(
			{ workspace: ws, slug, skipSciDb: true },
			{
				unpaywallEmail: "",
				batchArxivLookupFn: async (dois) =>
					new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
				batchOpenAlexLookupFn: async () => [],
				searchFn: async () => ({ results: [] }),
			},
		);

		const summaryBytes = Buffer.byteLength(result.summaryText, "utf8");
		assert.ok(summaryBytes <= INLINE_SUMMARY_MAX_BYTES, `summaryText must be <= ${INLINE_SUMMARY_MAX_BYTES} B, got ${summaryBytes} B`);

		const inlineRecords = result.summaryText
			.split("\n")
			.filter((line) => line.startsWith("{"))
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		assert.ok(inlineRecords.length >= 1 && inlineRecords.length <= INLINE_NDJSON_MAX_RECORDS);
		for (const item of inlineRecords) {
			if (typeof item.abstractSnippet === "string") {
				assert.ok(
					item.abstractSnippet.length <= INLINE_ABSTRACT_MAX_CHARS + 1,
					`inline abstractSnippet too long: ${item.abstractSnippet.length}`,
				);
			}
		}

		// Summary points agent to disk paths for the remaining records
		assert.ok(result.summaryText.includes(result.ndjsonPath));
		assert.ok(result.summaryText.includes(result.inventoryPath));

		// Full data preserved on disk and in compactRecords
		assert.equal(result.compactRecords.length, 60);
		assert.equal(result.inventory.records.length, 60);
		assert.equal(existsSync(join(ws, result.ndjsonPath)), true);
		const diskNdjsonLines = readFileSync(join(ws, result.ndjsonPath), "utf8").trim().split("\n");
		assert.equal(diskNdjsonLines.length, 60);

		const diskInv = JSON.parse(readFileSync(join(ws, result.inventoryPath), "utf8")) as ResearchInventory;
		assert.equal(diskInv.records.length, 60);
		assert.equal(diskInv.records[0]?.abstract, longAbstract);

		// Tool registration exposes ndjsonPath in details alongside records
		const registered = new Map<string, Tool>();
		registerBatchReconcileTool({
			registerTool(tool: Tool) {
				registered.set(tool.name, tool);
			},
		} as never);
		assert.ok(registered.has("katip_kimlik_uzlastir"));
	});

	it("2. channelStats avoids 'hızlı taramada kullanılmaz' outside hizli, uses neutral 'henüz çalıştırılmadı' for web_search/alpha_search, and never emits returned > totalCount", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		// 2a. Multi-query discovery where summed returned (18) exceeds max single-query totalCount (10)
		const discovery = await runBatchDiscovery(
			{
				workspace: ws,
				slug: "multi-total-check",
				englishQuery: "battery thermal cooling",
				turkishDirect: "batarya termal soğutma",
				turkishSynonym: "pil ısı yönetimi",
				extraEnglishQueries: ["lithium-ion air cooling", "forced convection battery"],
				channels: ["pubmed", "yoktez", "dergipark"],
			},
			{
				searchFn: async (params) => {
					if (params.source === "pubmed") {
						return {
							totalCount: 10,
							results: Array.from({ length: 6 }, (_, i) => ({
								title: `PubMed Battery ${params.query.slice(0, 12)} #${i}`,
								doi: `10.1000/pm.${params.query.length}.${i}`,
								year: 2024,
							})),
						};
					}
					if (params.source === "yoktez") {
						return {
							totalCount: 12,
							results: Array.from({ length: 6 }, (_, i) => ({
								title: `YOKTez ${params.query.slice(0, 10)} #${i}`,
								year: 2023,
							})),
						};
					}
					return {
						totalCount: 10,
						results: Array.from({ length: 6 }, (_, i) => ({
							title: `DergiPark ${params.query.slice(0, 10)} #${i}`,
							year: 2023,
						})),
					};
				},
			},
		);

		for (const ch of ["pubmed", "yoktez", "dergipark"]) {
			const stat = discovery.inventory.channelStats.find((s) => s.channel === ch)!;
			assert.equal(stat.returned, 18);
			assert.ok(typeof stat.totalCount === "number" && stat.totalCount >= stat.returned, `${ch}: totalCount (${stat.totalCount}) < returned (${stat.returned})`);
			assert.match(stat.detail, /tekil sorgu üst sınırı: (10|12)/);
		}

		// 2b. Reconcile inside literatur/kapsam run: neutral citations + web_search/alpha_search wording + sanitization of stale counts
		const run = createRun({ workspace: ws, workflow: "literatur", mode: "kapsam", topic: "EV battery thermal cooling" });
		const staleStats: ChannelStat[] = [
			{ channel: "pubmed", status: "ok", returned: 18, totalCount: 10, detail: "" },
			{ channel: "citations", status: "n/a", returned: null, detail: "hızlı taramada kullanılmaz" },
			{ channel: "web_search", status: "n/a", returned: null, detail: "web araması yapılmadı" },
		];
		updateReconcileChannelStats({
			channelStats: staleStats,
			records: [],
			receipts: [],
			crossrefTried: 0,
			crossrefSolved: 0,
			crossrefErrors: 0,
			openalexFallbackSolved: 0,
			unpaywallEmail: "",
			skipSciDb: true,
			integrityErrors: 0,
			alphaSignedIn: true,
			workflow: run.workflow,
			mode: run.mode,
		});

		const pmSanitized = staleStats.find((s) => s.channel === "pubmed")!;
		assert.equal(pmSanitized.returned, 18);
		assert.equal(pmSanitized.totalCount, 18);
		assert.match(pmSanitized.detail, /tekil sorgu üst sınırı: 10/);

		const citStat = staleStats.find((s) => s.channel === "citations")!;
		assert.equal(citStat.detail, "bu koşuda çalıştırılmadı");
		assert.doesNotMatch(citStat.detail, /hızlı taramada kullanılmaz/);

		const webStat = staleStats.find((s) => s.channel === "web_search")!;
		assert.equal(webStat.detail, "henüz çalıştırılmadı");
		assert.doesNotMatch(webStat.detail, /web araması yapılmadı/);

		const alphaStat = staleStats.find((s) => s.channel === "alpha_search")!;
		assert.equal(alphaStat.detail, "henüz çalıştırılmadı");

		// Signed-out alphaXiv reports disabled status rather than "henüz çalıştırılmadı"
		const signedOutStats: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: signedOutStats,
			records: [],
			receipts: [],
			crossrefTried: 0,
			crossrefSolved: 0,
			crossrefErrors: 0,
			openalexFallbackSolved: 0,
			unpaywallEmail: "",
			skipSciDb: true,
			integrityErrors: 0,
			alphaSignedIn: false,
			workflow: run.workflow,
			mode: run.mode,
		});
		assert.equal(signedOutStats.find((s) => s.channel === "alpha_search")?.detail, "alphaXiv oturumu kapalı (devre dışı)");

		// 2c. Explicit hizli workflow retains "hızlı taramada kullanılmaz"
		const quickStats: ChannelStat[] = [];
		updateReconcileChannelStats({
			channelStats: quickStats,
			records: [],
			receipts: [],
			crossrefTried: 0,
			crossrefSolved: 0,
			crossrefErrors: 0,
			openalexFallbackSolved: 0,
			unpaywallEmail: "",
			skipSciDb: true,
			integrityErrors: 0,
			workflow: "hizli",
		});
		assert.equal(quickStats.find((s) => s.channel === "citations")?.detail, "hızlı taramada kullanılmaz");
		assert.equal(normalizeChannelStatCounts({ channel: "yoktez", status: "ok", returned: 17, totalCount: 12, detail: "" }).totalCount, 17);
	});

	it("3. batch-reconcile-access attributes Semantic Scholar batch 429 errors to 'semanticscholar-batch', not 'arxiv'", async () => {
		const records = [1, 2, 3].map((n) =>
			extractCanonicalRow({ title: `Battery Paper ${n}`, doi: `10.1000/s2err.${n}`, year: 2025 }, "openalex"),
		);
		records.forEach((r, i) => {
			r.recordId = `R${i + 1}`;
		});

		const queryLog: QueryLogEntry[] = [];
		const receipts: Array<{ source: string; status: string; channels?: string[]; error?: string }> = [];
		const summary = await reconcileDoiAccessAndIntegrity({
			records,
			attemptedArxivIds: new Set(),
			skipSciDb: true,
			unpaywallEmail: "",
			queryLog,
			batchArxivLookupFn: async (dois) =>
				new Map(
					dois.map((d) => [
						d,
						{
							status: "error" as const,
							method: "semanticscholar-batch" as const,
							error: "Semantic Scholar HTTP 429 Too Many Requests",
						},
					]),
				),
			searchFn: async () => ({ results: [] }),
			logReceipt: (entry) => receipts.push(entry),
		});

		assert.equal(summary.arxivDoiErrors, 3);
		const errorLogs = queryLog.filter((q) => q.status === "error");
		assert.equal(errorLogs.length, 1);
		assert.equal(errorLogs[0]?.source, "semanticscholar-batch");
		assert.equal(errorLogs[0]?.effectiveSource, "semanticscholar-batch");
		assert.match(errorLogs[0]?.query ?? "", /^3 DOI \(toplu Semantic Scholar\)$/);
		assert.match(errorLogs[0]?.reason ?? "", /^3× .*429/);
		assert.equal(errorLogs.some((q) => q.source === "arxiv"), false);

		const batchReceipt = receipts.find((r) => r.status === "error");
		assert.equal(batchReceipt?.source, "semanticscholar-batch");
		assert.deepEqual(batchReceipt?.channels, ["semanticscholar-batch"]);
		assert.match(batchReceipt?.error ?? "", /429/);
	});

	it("4. batch-discovery bounds concurrent requests and routing raises timeout to 22s + supports engineering domain auto/explicit routing", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));

		assert.equal(DEFAULT_CHANNEL_TIMEOUT_MS, 22_000);
		assert.ok(DEFAULT_DISCOVERY_CONCURRENCY >= 10 && DEFAULT_DISCOVERY_CONCURRENCY <= 12);

		// 4a. Verify bounded concurrency with default pool and custom cap
		let active = 0;
		let peakActive = 0;
		await runBatchDiscovery(
			{
				workspace: ws,
				slug: "concurrency-pool-test",
				englishQuery: "battery cooling",
				turkishDirect: "batarya soğutma",
				turkishSynonym: "pil soğutma",
				domainHint: "general",
			},
			{
				maxConcurrency: 4,
				searchFn: async () => {
					active += 1;
					if (active > peakActive) peakActive = active;
					await new Promise((resolve) => setTimeout(resolve, 15));
					active -= 1;
					return { totalCount: 0, results: [] };
				},
			},
		);
		assert.ok(peakActive >= 2 && peakActive <= 4, `expected peak concurrency in [2, 4], got ${peakActive}`);

		// 4b. Auto routing detects EV battery / thermal / engineering and skips biomed/edu/cs/osf silos
		const autoEngPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			topic: "Electric vehicle lithium-ion battery forced-air thermal management",
			englishQuery: "EV battery forced-air cooling heat transfer thermal management",
			turkishDirect: "elektrikli araç lityum-iyon batarya zorlanmış hava termal yönetimi",
		});
		const autoActive = new Set<string>(autoEngPlan.activeChannels);
		const autoSkipped = new Set<string>(autoEngPlan.skippedChannels.map((s) => s.channel));
		for (const required of ["semanticscholar", "openalex", "crossref", "doaj", "core", "openaire", "trdizin", "yoktez", "dergipark", "harman", "datacite", "zenodo"]) {
			assert.equal(autoActive.has(required), true, `${required} must stay active for engineering`);
		}
		for (const skipped of ["biorxiv", "medrxiv", "pubmed", "europepmc", "clinicaltrials", "eric", "dblp", "osf"]) {
			assert.equal(autoSkipped.has(skipped), true, `${skipped} should be skipped for pure EV battery engineering`);
		}

		// 4c. Explicit domainHint: "engineering" works even without engineering keywords
		const explicitEngPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			domainHint: "engineering",
			englishQuery: "parametric optimization benchmark",
			turkishDirect: "parametrik eniyileme",
		});
		const expSkipped = new Set<string>(explicitEngPlan.skippedChannels.map((s) => s.channel));
		for (const skipped of ["biorxiv", "medrxiv", "pubmed", "europepmc", "clinicaltrials", "eric"]) {
			assert.equal(expSkipped.has(skipped), true, `${skipped} should be skipped with domainHint: engineering`);
		}

		// 4d. Biomedical engineering bridge preserves biomed channels
		const bioEngPlan = resolveDiscoveryChannelPlan({
			requestedChannels: [...ALL_20_CHANNELS],
			explicitChannels: false,
			englishQuery: "titanium alloy orthopedic implant fatigue clinical patient outcomes",
			turkishDirect: "titanyum alaşım ortopedik implant hasta sonuçları",
		});
		assert.equal(bioEngPlan.activeChannels.includes("pubmed"), true);
		assert.equal(bioEngPlan.activeChannels.includes("clinicaltrials"), true);
		assert.equal(bioEngPlan.activeChannels.includes("biorxiv"), true);

		// 4e. Tool TypeBox schema accepts domainHint: "engineering"
		let discoveryTool: (Tool & { prepareArguments?: (a: unknown) => unknown }) | undefined;
		registerBatchDiscoveryTool({
			registerTool(tool: Tool) {
				discoveryTool = tool as never;
			},
		} as never);
		const prepared = discoveryTool!.prepareArguments!({
			slug: "eng-schema",
			englishQuery: "battery thermal management",
			turkishDirect: "batarya termal yönetimi",
			domainHint: " ENGINEERING ",
		}) as ToolCall["arguments"];
		assert.equal(prepared.domainHint, "engineering");
		validateToolArguments(discoveryTool!, {
			type: "toolCall",
			id: "tc-eng",
			name: "katip_kesif_yurut",
			arguments: prepared,
		});
	});
});
