import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { stripXmlTagsPreservingInequalities } from "../extensions/research-tools/databases/science-database-europepmc-http.js";
import { scienceDatabaseSearch } from "../extensions/research-tools/databases/science-databases.js";
import { runBatchDiscovery } from "../extensions/research-tools/engine/batch-discovery.js";
import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { reconcileDoiAccessAndIntegrity } from "../extensions/research-tools/engine/batch-reconcile-access.js";
import { enrichRecordsByDoiBatch, fillMissingPubmedAbstracts } from "../extensions/research-tools/engine/batch-reconcile-abstracts.js";
import { handleQuickScanPublish } from "../extensions/research-tools/engine/research-bundle-tool.js";
import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { clearSessionResearchBinding } from "../extensions/research-tools/engine/research-session-state.js";
import { SciDbBlockedError } from "../extensions/research-tools/databases/science-database-scidb.js";
import {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	createRun,
	dedupeCanonicalRecords,
	extractCanonicalRow,
	formatRepairFeedback,
	recordChannelReceipt,
	renderQuickScanReport,
	validateQuickScanJudgment,
	type QueryLogEntry,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	clearSessionResearchBinding();
});

function makeTempWorkspace(): string {
	return mkdtempSync(join(tmpdir(), "katip-session-fixes-"));
}

describe("session 01a1fff1 hata düzeltmeleri regresyon paketleri", () => {
	it("1. Europe PMC core yanıtında yazar/dergi/JATS p<0.05 korur ve tek harfli çöp kaydı eler", async () => {
		const rawHtml =
			"<h4>Results</h4>Improved coat scores (<i>p</i> < 0.05) and stable weight (<i>p > 0.05</i>); TNF-α dropped (<i>p</i> < 0.01).";
		const cleaned = stripXmlTagsPreservingInequalities(rawHtml);
		assert.match(cleaned, /\(p < 0\.05\)/);
		assert.match(cleaned, /\(p > 0\.05\)/);
		assert.match(cleaned, /\(p < 0\.01\)/);

		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					hitCount: 2,
					resultList: {
						result: [
							{
								id: "PMC9771679",
								source: "PMC",
								pmcid: "PMC9771679",
								title: "D",
								pubYear: "2020",
							},
							{
								id: "42376104",
								source: "MED",
								pmid: "42376104",
								pmcid: "PMC13314326",
								doi: "10.5455/ovj.2026.v16.i3.38",
								title: "PUFA-rich oil supplement improves hair condition of cats and dogs.",
								authorString: "Cai X, Xiong C, Zhu L",
								journalInfo: { yearOfPublication: 2026, journal: { title: "Open veterinary journal", medlineAbbreviation: "Open Vet J" } },
								pubTypeList: { pubType: ["Journal Article"] },
								abstractText: rawHtml,
							},
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)) as typeof fetch;

		const res = await scienceDatabaseSearch({ source: "europepmc", query: "feline coat abstracts=true", limit: 8 });
		const rows = res.results as Array<Record<string, unknown>>;
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.journal, "Open veterinary journal");
		assert.equal(rows[0]?.authors, "Cai X, Xiong C, Zhu L");
		assert.match(String(rows[0]?.abstract), /\(p < 0\.05\)/);
	});

	it("2. extractCanonicalRow + mergeRecordInto: string authors, URL'den pmcid/pmid ve jenerik PMC venue yükseltmesi", () => {
		const fromEuropePmc = extractCanonicalRow(
			{
				title: "PUFA-rich oil supplement improves hair condition of cats and dogs.",
				authors: "Cai X, Xiong C, Zhu L",
				journal: "Open veterinary journal",
				doi: "10.5455/ovj.2026.v16.i3.38",
				url: "https://europepmc.org/article/MED/42376104",
			},
			"europepmc",
		);
		const fromWeb = extractCanonicalRow(
			{
				title: "PUFA-rich oil supplement improves hair condition of cats and dogs",
				authors: ["Xuan Cai", "Chunhong Xiong"],
				venue: "PMC",
				doi: "10.5455/ovj.2026.v16.i3.38",
				url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13314326/",
			},
			"web_search",
		);
		assert.deepEqual(fromEuropePmc.authors, ["Cai X", "Xiong C", "Zhu L"]);
		assert.equal(fromWeb.pmcid, "PMC13314326");

		const deduped = dedupeCanonicalRecords([fromWeb, fromEuropePmc]);
		assert.equal(deduped.records.length, 1);
		assert.equal(deduped.records[0]?.venue, "Open veterinary journal");
	});

	it("3. enrichRecordsByDoiBatch + fillMissingPubmedAbstracts zinciri eksik özet, dergi ve PMID'yi tamamlar", async () => {
		const rec = extractCanonicalRow(
			{
				title: "The Effect of the Addition of Oil Preparation with Increased Content of n-3 Fatty Acids",
				authors: ["R. Lechowski"],
				year: 1998,
				doi: "10.1111/j.1439-0442.1998.tb00844.x",
			},
			"web_search",
		);
		const queryLog: QueryLogEntry[] = [];
		const receipts: string[] = [];
		await enrichRecordsByDoiBatch({
			records: [rec],
			batchOpenAlexLookupFn: async () => [
				{
					doi: "https://doi.org/10.1111/j.1439-0442.1998.tb00844.x",
					ids: { pmid: "https://pubmed.ncbi.nlm.nih.gov/9793472" },
					primary_location: { source: { display_name: "Zentralblatt für Veterinärmedizin Reihe A" } },
					abstract_inverted_index: { Cats: [0], "showed": [1], "clinical": [2], "improvement.": [3] },
				},
			],
			logReceipt: (e) => receipts.push(`${e.source}:${e.status}`),
			queryLog,
		});
		assert.equal(rec.venue, "Zentralblatt für Veterinärmedizin Reihe A");
		assert.equal(rec.pmid, "9793472");
		assert.equal(rec.abstract, "Cats showed clinical improvement.");

		const rec2 = extractCanonicalRow(
			{
				title: "Therapeutic use of fish oils in companion animals",
				authors: ["John E. Bauer"],
				year: 2011,
				doi: "10.2460/javma.239.11.1441",
			},
			"web_search",
		);
		await enrichRecordsByDoiBatch({
			records: [rec2],
			batchOpenAlexLookupFn: async () => [
				{
					doi: "https://doi.org/10.2460/javma.239.11.1441",
					ids: { pmid: "https://pubmed.ncbi.nlm.nih.gov/22087720" },
					primary_location: { source: { display_name: "JAVMA" } },
				},
			],
			logReceipt: () => undefined,
			queryLog,
		});
		await fillMissingPubmedAbstracts({
			records: [rec2],
			searchFn: async () => ({ results: [{ pmid: "22087720", abstract: "Comprehensive review on fish oils." }] }),
			logReceipt: () => undefined,
			queryLog,
		});
		assert.equal(rec2.abstract, "Comprehensive review on fish oils.");
	});

	it("4. Çapraz koşu izolasyonu: eski aktif /derinarastir koşusu olsa bile yeni /arastir deftere ve kapsama sızmaz", async () => {
		const workspace = makeTempWorkspace();
		try {
			const oldRun = createRun({ workspace, workflow: "derinarastir", topic: "Eski migren koşusu" });
			recordChannelReceipt({
				workspace,
				run: oldRun.slug,
				runId: oldRun.runId,
				tool: "web_search",
				source: "web_search",
				query: "eski migren sorgusu",
				results: 75,
				status: "ok",
				channels: ["web_search"],
			});

			const discovery = await runBatchDiscovery(
				{
					workspace,
					slug: "kedi-omega3",
					topic: "Kedi omega-3",
					englishQuery: "cats omega 3 coat",
					turkishDirect: "kedi omega 3",
					turkishSynonym: "kedilerde yağ asitleri",
					channels: ["openalex"],
				},
				{
					searchFn: async () => ({
						totalCount: 1,
						results: [{ title: "Feline coat omega 3 study", doi: "10.1000/cat.1", year: 2025, authors: ["Cai X"] }],
					}),
				},
			);
			assert.ok(discovery.inventory.runId);
			assert.notEqual(discovery.inventory.runId, oldRun.runId);

			const reconciled = await runBatchReconcile(
				{ workspace, slug: "kedi-omega3", skipSciDb: true },
				{
					unpaywallEmail: "",
					batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
					batchOpenAlexLookupFn: async () => [],
					searchFn: async () => ({ results: [] }),
				},
			);
			const webStat = reconciled.inventory.channelStats.find((c) => c.channel === "web_search");
			assert.equal(webStat?.status, "n/a");

			const ledgerLines = readFileSync(join(workspace, "outputs", ".drafts", "channel-ledger.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { run: string; runId: string });
			assert.equal(ledgerLines.some((l) => l.run === "kedi-omega3" && l.runId === discovery.inventory.runId), true);
			assert.equal(ledgerLines.some((l) => l.run === oldRun.slug && l.runId === oldRun.runId && l.run !== "kedi-omega3" && ledgerLines.indexOf(l) > 0), false);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("5. batch-reconcile-access: SciDB devre kesici 3 hata + kalan blocked ve toplu arXiv not_found tek satır sıkıştırması", async () => {
		const records = [1, 2, 3, 4, 5].map((n) =>
			extractCanonicalRow({ title: `Çalışma ${n} Yeterli Uzunluk`, doi: `10.1000/acc.${n}`, year: 2025 }, "openalex"),
		);
		records.forEach((r, i) => {
			r.recordId = `R${i + 1}`;
		});
		const queryLog: QueryLogEntry[] = [];
		const summary = await reconcileDoiAccessAndIntegrity({
			records,
			attemptedArxivIds: new Set(),
			unpaywallEmail: "",
			queryLog,
			batchArxivLookupFn: async (dois) => new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
			searchFn: async (params) => {
				if (params.source === "scidb") throw new SciDbBlockedError("DDoS-Guard çerez yok");
				return { results: [] };
			},
			logReceipt: () => undefined,
		});
		assert.equal(summary.scidbErrors, 3);
		assert.equal(summary.scidbBlocked, 2);
		assert.equal(records[0]?.scidbStatus, "error");
		assert.equal(records[3]?.scidbStatus, "blocked");
		assert.equal(queryLog.filter((q) => q.source === "arxiv" && q.status === "not_found").length, 1);
	});

	it("6. formatRepairFeedback additionalProperties ihlalinde schema is false tekrarını eler", () => {
		const res = formatRepairFeedback(QUICK_SCAN_JUDGMENT_SCHEMA, {
			schemaVersion: 1,
			title: "Test",
			question: "Soru?",
			scores: [{ recordId: "R1", relevance: 90, reason: "Uygun" }],
			summaries: [{ recordId: "R1", summary: "Özet.", claims: [] }],
			takeaways: [{ text: "Bulgu", recordIds: ["R1"] }],
			limitations: ["Kısıt."],
		});
		assert.equal(res.ok, false);
		assert.equal(res.errors.length, 1);
		assert.match(res.feedback, /izin verilmeyen alan: claims/);
		assert.equal(res.feedback.includes("schema is false"), false);
	});

	it("7. validateQuickScanJudgment + renderQuickScanReport: claims:[] kırpılır, başlık/nokta/tablo/sınırlama çelişkileri düzelir", () => {
		const inv: ResearchInventory = {
			schemaVersion: 1,
			slug: "kedi-test",
			topic: "Kedi",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			queries: { englishQuery: "cat", turkishDirect: "kedi", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [
				{ channel: "openalex", status: "ok", returned: 45, detail: "" },
				{ channel: "unpaywall", status: "blocked", returned: null, detail: "UNPAYWALL_EMAIL ayarlanmamış" },
				{ channel: "scidb", status: "blocked", returned: null, detail: "45 DOI (0 çözüldü, 0 bulunamadı, 3 hata, 42 devre kesiciyle atlandı)" },
			],
			queryLog: [],
			rawCount: 45,
			duplicates: 0,
			records: Array.from({ length: 45 }, (_, i) => ({
				...extractCanonicalRow({ title: `Study number ${i + 1} with trailing dot.`, doi: `10.1000/s.${i + 1}`, year: 2025, authors: ["Cai X"] }, "openalex"),
				recordId: `R${i + 1}`,
			})),
		};
		const judgment = {
			schemaVersion: 1,
			title: "Hızlı Kaynak Taraması: Kedi Tüyü",
			question: "Soru?",
			scores: inv.records.map((r, i) => ({ recordId: r.recordId, relevance: i === 0 ? 94 : 40, reason: "Neden" })),
			summaries: [{ recordId: "R1", summary: "Cai ve ark. (2025) bulgusu.", claims: [] }],
			takeaways: [{ text: "Ana çıkarım.", recordIds: ["R1"], singleSource: true }],
			limitations: ["Unpaywall erişimi yok."],
			readFullTextIds: ["R1"],
		};
		const valid = validateQuickScanJudgment(judgment, inv);
		assert.equal(valid.ok, true);

		const rendered = renderQuickScanReport({ inventory: inv, judgment });
		assert.match(rendered.final, /^# Hızlı Kaynak Taraması: Kedi Tüyü$/m);
		assert.equal(rendered.final.includes("Hızlı Kaynak Taraması: Hızlı Kaynak Taraması:"), false);
		assert.equal(rendered.final.includes("dot.."), false);
		assert.match(rendered.final, /Eşik üstü 1 ve eşik altı en yüksek 20 kayıt listelendi \(toplam 21\/45\); kalan 24 düşük alakalı kayıt gösterilmedi/);
		assert.match(rendered.final, /Hızlı tarama: #1 tam metinden/);
		assert.equal(rendered.final.includes("Lite tarama: tam metin okunmadı"), false);
		assert.equal(rendered.final.includes("Unpaywall erişim denemesi tamamlanamadı"), false);
		assert.match(rendered.final, /SciDB erişim denemesi tamamlanamadı/);
	});

	it("8. katip_arastirma hizli_yayinla: eksik slug'ı oturum bağından kurtarır ve fetch_content makbuzundan readFullTextIds algılar", async () => {
		const workspace = makeTempWorkspace();
		try {
			await runBatchDiscovery(
				{
					workspace,
					slug: "otomatik-kurtar",
					topic: "Kedi",
					englishQuery: "cat coat",
					turkishDirect: "kedi tüyü",
					turkishSynonym: "kedi kürkü",
					channels: ["openalex"],
				},
				{
					searchFn: async () => ({
						totalCount: 1,
						results: [
							{
								title: "PUFA-rich oil supplement improves hair condition",
								doi: "10.5455/ovj.2026.v16.i3.38",
								pmcid: "PMC13314326",
								year: 2026,
								authors: ["Cai X"],
							},
						],
					}),
				},
			);

			let toolResultHandler: ((event: unknown, ctx: { cwd: string }) => unknown) | undefined;
			let researchTool: { execute: (id: string, params: Record<string, unknown>, sig?: unknown, upd?: unknown, ctx?: { cwd: string }) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> } | undefined;
			registerResearchEngine({
				on(event: string, fn: (e: unknown, ctx: { cwd: string }) => unknown) {
					if (event === "tool_result") toolResultHandler = fn;
				},
				registerTool(tool: { name: string } & Record<string, unknown>) {
					if (tool.name === "katip_arastirma") researchTool = tool as never;
				},
				events: { emit() {}, on() { return () => {}; } },
			} as never);

			toolResultHandler!(
				{
					toolCallId: "fetch-1",
					toolName: "fetch_content",
					isError: false,
					structuredContent: {
						urls: [
							{
								url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC13314326/",
								title: "PUFA-rich oil supplement improves hair condition",
								content: "Full article text ".repeat(30),
							},
						],
					},
				},
				{ cwd: workspace },
			);

			const pub = await researchTool!.execute(
				"pub-1",
				{
					islem: "hizli_yayinla",
					judgment: {
						schemaVersion: 1,
						title: "Otomatik Kurtarma",
						question: "Soru?",
						scores: [{ recordId: "R1", relevance: 94, reason: "Doğrudan" }],
						summaries: [{ recordId: "R1", summary: "Özet." }],
						takeaways: [{ text: "Çıkarım.", recordIds: ["R1"], singleSource: true }],
						limitations: ["Küçük örneklem."],
					},
				},
				undefined,
				undefined,
				{ cwd: workspace },
			);
			assert.notEqual(pub.isError, true);
			const md = readFileSync(join(workspace, "outputs", "otomatik-kurtar-hizli.md"), "utf8");
			assert.match(md, /Hızlı tarama: #1 tam metinden/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
