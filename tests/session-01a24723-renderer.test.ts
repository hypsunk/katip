import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runBatchReconcile } from "../extensions/research-tools/engine/batch-reconcile.js";
import { handleQuickScanPublish } from "../extensions/research-tools/engine/research-quickscan-publish.js";
import {
	INVENTORY_SCHEMA_VERSION,
	dedupeCanonicalRecords,
	extractCanonicalRow,
	renderQuickScanReport,
	writeFileAtomicSync,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(prefix = "katip-01a24723-renderer-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

function makeRow(
	raw: Record<string, unknown>,
	source = "openalex",
	recordId = "",
): CanonicalRecord {
	const row = extractCanonicalRow(raw, source);
	row.recordId = recordId;
	return row;
}

function makeInventory(slug: string, records: CanonicalRecord[], channelStats: ResearchInventory["channelStats"] = []): ResearchInventory {
	return {
		schemaVersion: INVENTORY_SCHEMA_VERSION,
		slug,
		topic: "osteoporoz 2027",
		createdAt: "2026-12-05T17:00:00.000Z",
		updatedAt: "2026-12-05T17:00:00.000Z",
		queries: {
			englishQuery: "osteoporosis treatment guidelines 2027",
			turkishDirect: "kemik erimesi tedavisi",
			turkishSynonym: "osteoporoz",
			extraEnglishQueries: [],
		},
		channelStats,
		queryLog: [],
		rawCount: records.length,
		duplicates: 0,
		records,
	};
}

describe("ISS-11: dedupeCanonicalRecords stabilizes existing R<n> recordIds", () => {
	it("assigns sequential R1..Rn in sorted order when records enter unnumbered", () => {
		const low = makeRow({ title: "Beta Study", doi: "10.1000/low", citationCount: 5, year: 2023 }, "crossref");
		const high = makeRow({ title: "Alpha Study", doi: "10.1000/high", citationCount: 250, year: 2024 }, "pubmed");
		const multiA = makeRow({ title: "Multi Index Study", doi: "10.1000/multi", citationCount: 10, year: 2025 }, "openalex");
		const multiB = makeRow({ title: "Multi Index Study", doi: "10.1000/multi", citationCount: 12, year: 2025 }, "pubmed");

		const res = dedupeCanonicalRecords([low, high, multiA, multiB]);
		assert.equal(res.duplicates, 1);
		assert.deepEqual(
			res.records.map((r) => [r.recordId, r.doi]),
			[
				["R1", "10.1000/multi"],
				["R2", "10.1000/high"],
				["R3", "10.1000/low"],
			],
		);
	});

	it("preserves discovery-assigned R<n> IDs regardless of citation/coverage sort and assigns R<maxExisting+1>.. to unnumbered extras", () => {
		const r1 = makeRow({ title: "ACP Osteoporosis Guideline", doi: "10.7326/m19-0533", citationCount: 12, year: 2023 }, "pubmed", "R1");
		const r2 = makeRow({ title: "Turkish Osteoporosis Consensus", doi: "10.4274/tjem.omkhttk", citationCount: 2, year: 2025 }, "trdizin", "R2");
		const r9 = makeRow({ title: "German Osteoporosis Burden", doi: "10.1007/s11657-026-01796-5", citationCount: 1, year: 2026 }, "crossref", "R9");
		const r15 = makeRow(
			{ title: "High Citation Review", doi: "10.1000/review.15", citationCount: 900, year: 2024, sources: ["openalex", "pubmed", "crossref"] },
			"semanticscholar",
			"R15",
		);
		const extraHigh = makeRow({ title: "Extra High Cite Paper", doi: "10.1000/extra.high", citationCount: 500, year: 2026 }, "web_search");
		const extraLow = makeRow({ title: "Extra Low Cite Paper", doi: "10.1000/extra.low", citationCount: 3, year: 2026 }, "web_search");

		const res = dedupeCanonicalRecords([r1, r2, r9, r15, extraHigh, extraLow]);
		const idByDoi = new Map(res.records.map((r) => [r.doi, r.recordId]));
		assert.equal(idByDoi.get("10.7326/m19-0533"), "R1");
		assert.equal(idByDoi.get("10.4274/tjem.omkhttk"), "R2");
		assert.equal(idByDoi.get("10.1007/s11657-026-01796-5"), "R9");
		assert.equal(idByDoi.get("10.1000/review.15"), "R15");
		assert.equal(idByDoi.get("10.1000/extra.high"), "R16");
		assert.equal(idByDoi.get("10.1000/extra.low"), "R17");
		assert.deepEqual(
			res.records.map((r) => r.recordId),
			["R1", "R2", "R9", "R15", "R16", "R17"],
		);
	});

	it("keeps lower numeric R<n> when numbered duplicates or preprint pairs merge and never recycles absorbed IDs", () => {
		const dupHigh = makeRow({ title: "Bone Trial Extended Title", doi: "10.1000/dup.1", citationCount: 80, year: 2025 }, "openalex", "R10");
		const dupLow = makeRow({ title: "Bone Trial", doi: "10.1000/dup.1", citationCount: 10, year: 2025 }, "pubmed", "R2");
		const unnumberedFirst = makeRow({ title: "Romosozumab Extension", doi: "10.1000/romo.1", year: 2025 }, "web_search", "");
		const numberedSecond = makeRow({ title: "Romosozumab Extension", doi: "10.1000/romo.1", year: 2025 }, "pubmed", "R7");
		const preprintR1 = makeRow(
			{
				title: "Sclerostin Antibody Mechanistic Study",
				doi: "10.1101/2025.01.10.123456",
				authors: ["Ada Lovelace"],
				year: 2025,
				openAccessPdf: "https://biorxiv.org/123456.pdf",
			},
			"biorxiv",
			"R1",
		);
		const publishedUnnumbered = makeRow(
			{
				title: "Sclerostin Antibody Mechanistic Study",
				doi: "10.1038/s41591-025-00001-1",
				authors: ["Ada Lovelace"],
				year: 2025,
				venue: "Nature Medicine",
			},
			"web_search",
			"",
		);
		const brandNew = makeRow({ title: "Brand New Paper", doi: "10.1000/new.1", year: 2026 }, "web_search", "");

		const res = dedupeCanonicalRecords([
			dupHigh,
			dupLow,
			unnumberedFirst,
			numberedSecond,
			preprintR1,
			publishedUnnumbered,
			brandNew,
		]);
		assert.equal(res.records.length, 4);
		assert.equal(res.preprintsCollapsed, 1);
		assert.equal(res.duplicates, 3);
		const idByDoi = new Map(res.records.map((r) => [r.doi, r.recordId]));
		assert.equal(idByDoi.get("10.1038/s41591-025-00001-1"), "R1");
		assert.equal(idByDoi.get("10.1000/dup.1"), "R2");
		assert.equal(idByDoi.get("10.1000/romo.1"), "R7");
		assert.equal(idByDoi.get("10.1000/new.1"), "R11");
	});

	it("resolves colliding valid R<n> IDs on distinct records deterministically and normalizes malformed IDs", () => {
		const loser = makeRow({ title: "Collision Low Cites", doi: "10.1000/col.low", citationCount: 5, year: 2024 }, "crossref", "R2");
		const winner = makeRow({ title: "Collision High Cites", doi: "10.1000/col.high", citationCount: 200, year: 2025 }, "crossref", "R2");
		const padded = makeRow({ title: "Whitespace Padded ID", doi: "10.1000/pad", citationCount: 1, year: 2022 }, "crossref", " R4 ");
		const invalidZero = makeRow({ title: "Zero ID Paper", doi: "10.1000/zero", citationCount: 30, year: 2025 }, "crossref", "R0");
		const invalidLeadZero = makeRow({ title: "Leading Zero Paper", doi: "10.1000/lead", citationCount: 20, year: 2025 }, "crossref", "R01");
		const invalidCustom = makeRow({ title: "Custom Prefix Paper", doi: "10.1000/custom", citationCount: 10, year: 2025 }, "crossref", "S1");

		const res = dedupeCanonicalRecords([loser, winner, padded, invalidZero, invalidLeadZero, invalidCustom]);
		const ids = res.records.map((r) => r.recordId);
		assert.equal(new Set(ids).size, res.records.length, `Duplicate IDs generated: ${ids.join(", ")}`);
		const idByDoi = new Map(res.records.map((r) => [r.doi, r.recordId]));
		assert.equal(idByDoi.get("10.1000/col.high"), "R2");
		assert.equal(idByDoi.get("10.1000/pad"), "R4");
		assert.equal(idByDoi.get("10.1000/zero"), "R5");
		assert.equal(idByDoi.get("10.1000/lead"), "R6");
		assert.equal(idByDoi.get("10.1000/custom"), "R7");
		assert.equal(idByDoi.get("10.1000/col.low"), "R8");
	});

	it("preserves discovery R<n> IDs end-to-end across runBatchReconcile with extraRecords and repeated runs", async (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "osteo-stable-ids";
		const seedRecords = [
			makeRow({ title: "ACP Guideline 2023", doi: "10.7326/m19-0533", citationCount: 5, year: 2023 }, "pubmed", "R1"),
			makeRow({ title: "Turkish Society Guideline", doi: "10.4274/tjem.omkhttk", citationCount: 1, year: 2025 }, "trdizin", "R2"),
			makeRow({ title: "Massive Global Meta-Analysis", doi: "10.1000/meta.heavy", citationCount: 1200, year: 2024, sources: ["openalex", "pubmed", "semanticscholar"] }, "crossref", "R3"),
		];
		const inv = makeInventory(slug, seedRecords, [{ channel: "pubmed", status: "ok", returned: 3, detail: "" }]);
		writeFileAtomicSync(join(ws, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`);

		const deps = {
			unpaywallEmail: "",
			batchArxivLookupFn: async (dois: string[]) =>
				new Map(dois.map((d) => [d, { status: "not_found" as const, method: "semanticscholar-batch" as const }])),
			batchOpenAlexLookupFn: async () => [],
			integrityCheckFn: async (params: { query: string }) => ({
				results: params.query.split(",").map((d) => d.trim()).filter(Boolean).map((doi) => ({ doi, status: "clean" as const, notices: [] })),
			}),
			searchFn: async () => ({ results: [] }),
		};

		const first = await runBatchReconcile(
			{
				workspace: ws,
				slug,
				skipSciDb: true,
				extraRecords: [
					{ title: "ACP Guideline 2023 Duplicate", doi: "10.7326/m19-0533", year: 2023, source: "web_search" },
					{ title: "UK NOGG 2026 Update", doi: "10.1000/nogg.2026", year: 2026, source: "web_search" },
				],
			},
			deps,
		);
		const firstMap = new Map(first.inventory.records.map((r) => [r.doi, r.recordId]));
		assert.equal(first.inventory.records.length, 4);
		assert.equal(firstMap.get("10.7326/m19-0533"), "R1");
		assert.equal(firstMap.get("10.4274/tjem.omkhttk"), "R2");
		assert.equal(firstMap.get("10.1000/meta.heavy"), "R3");
		assert.equal(firstMap.get("10.1000/nogg.2026"), "R4");

		const second = await runBatchReconcile({ workspace: ws, slug, skipSciDb: true }, deps);
		assert.deepEqual(
			second.inventory.records.map((r) => [r.recordId, r.doi]),
			first.inventory.records.map((r) => [r.recordId, r.doi]),
		);
	});
});

describe("ISS-12 & ISS-16: renderQuickScanReport punctuation, provenance, sorted full-text refs, and failing channels", () => {
	it("strips trailing '.'/';' from keyFindings without '.; ', preserves '...', sorts full-text row refs numerically, and formats provenance cleanly", () => {
		const records: CanonicalRecord[] = Array.from({ length: 40 }, (_, i) => {
			const idx = i + 1;
			return makeRow(
				{
					title: `Osteoporosis Study ${idx}`,
					authors: [`Yazar ${idx}`],
					year: 2025,
					venue: "Bone Journal",
					doi: `10.1000/osteo.${idx}`,
					isRetracted: idx === 12,
				},
				"openalex",
				`R${idx}`,
			);
		});

		// Map scores so fullText records end up at rows #2, #3, #5, #7, #9, #10 regardless of readFullTextIds order.
		const scoreSpecs: Array<{ recordId: string; relevance: number; reason: string }> = [
			{ recordId: "R1", relevance: 99, reason: "Birinci" },
			{ recordId: "R37", relevance: 98, reason: "İkinci" },
			{ recordId: "R36", relevance: 97, reason: "Üçüncü" },
			{ recordId: "R4", relevance: 96, reason: "Dördüncü" },
			{ recordId: "R6", relevance: 95, reason: "Beşinci" },
			{ recordId: "R35", relevance: 94, reason: "Altıncı" },
			{ recordId: "R34", relevance: 93, reason: "Yedinci" },
			{ recordId: "R33", relevance: 92, reason: "Sekizinci" },
			{ recordId: "R8", relevance: 91, reason: "Dokuzuncu" },
			{ recordId: "R10", relevance: 83, reason: "Onuncu (eşik altı tam metin)" },
			{ recordId: "R11", relevance: 0, reason: "Açıkça sıfır puanlı konu dışı kayıt" },
		];
		const passingIds = scoreSpecs.filter((s) => s.relevance >= 85).map((s) => s.recordId);
		const summaries = passingIds.map((id, i) => ({
			recordId: id,
			summary: `${id} için kanıt özeti.`,
			readingDepth: (["R6", "R8", "R37", "R36", "R34"].includes(id) ? "full_text" : "abstract_only") as "full_text" | "abstract_only",
			studyDesign: "rct",
			effectDirection: "olumlu",
			keyFindings:
				i === 0
					? ["Kırık riski %40 çıktı.", "Lomber KMY %8 arttı.; ", "İzlem devam ediyor...; ", ".", " ; ", "Veri umut verici…;"]
					: ["Kalça KMY %5 yükseldi."],
		}));

		const inventory = makeInventory("osteo-render", records, [
			{ channel: "openalex", status: "ok", returned: 40, detail: "" },
			{ channel: "unpaywall", status: "blocked", returned: null, detail: "UNPAYWALL_EMAIL eksik." },
			{ channel: "scidb", status: "blocked", returned: null, detail: "29 DOI süre bütçesiyle atlandı" },
			{ channel: "arxiv", status: "error", returned: null, detail: "163 DOI sorgulandı (163 hata)." },
			{ channel: "biorxiv", status: "error", returned: 0, detail: "22 sn zaman aşımı" },
			{ channel: "core", status: "blocked", returned: 0, detail: "HTTP 403" },
			{ channel: "dblp", status: "blocked", returned: 0, detail: "Anubis 202" },
		]);

		const rendered = renderQuickScanReport({
			inventory,
			date: "2026-12-05",
			judgment: {
				schemaVersion: 1,
				title: "Osteoporoz 2027",
				question: "Osteoporoz tedavisinde güncel kanıtlar nelerdir?",
				unscoredPolicy: "exclude_below_threshold",
				scores: scoreSpecs,
				summaries,
				takeaways: [{ text: "Güncel tedaviler kırık riskini azaltmaktadır.", recordIds: ["R1"], evidenceLevel: "güçlü" }],
				// Mentions "score" (must NOT suppress "core") and "DBLP" (MUST suppress "dblp").
				limitations: ["Risk score hesaplaması heterojendir.", "DBLP erişimi engellendi."],
				readFullTextIds: ["R6", "R8", "R37", "R36", "R34", "R10"],
			},
		});

		// ISS-12.1: no single-dot ".; " anywhere; ellipsis "...; " preserved; punctuation-only dropped
		assert.doesNotMatch(rendered.final, /(?<!\.\.)\.; /u, "Unexpected double punctuation '.; '");
		assert.match(
			rendered.final,
			/\| olumlu: Kırık riski %40 çıktı; Lomber KMY %8 arttı \|/u,
		);
		assert.match(
			rendered.final,
			/- \*\*Öne Çıkan Bulgular:\*\* Kırık riski %40 çıktı; Lomber KMY %8 arttı; İzlem devam ediyor\.\.\.; Veri umut verici…$/mu,
		);

		// ISS-12.3: numerically sorted full-text row labels (#2 before #10)
		assert.match(
			rendered.final,
			/- Hızlı tarama: #2, #3, #5, #7, #9, #10 tam metinden, kalan kayıtlar özet ve üstveriden değerlendirildi\./u,
		);

		// ISS-12.2: provenance distinguishes unscored (puanlanmadı), explicit 0 (alaka 0), retracted, and (+N daha)
		// 40 records total - 9 passing = 31 rejected -> 25 shown + (+6 daha)
		const rejectedLine = rendered.provenance.split("\n").find((l) => l.startsWith("- **Reddedilen/dışlanan kaynaklar:**")) ?? "";
		assert.match(rejectedLine, /\bR2 \(puanlanmadı\)/u);
		assert.match(rejectedLine, /\bR10 \(alaka 83\)/u);
		assert.match(rejectedLine, /\bR11 \(alaka 0\)/u);
		assert.match(rejectedLine, /\bR12 \(geri çekilmiş\)/u);
		assert.doesNotMatch(rejectedLine, /\bR2 \(alaka 0\)/u);
		assert.ok(rejectedLine.endsWith(" (+6 daha)"), `Expected (+6 daha) suffix, got: ${rejectedLine}`);

		// ISS-16: limitations include unpaywall, scidb, arxiv, biorxiv, core; suppress DBLP; no double trailing dots
		assert.match(rendered.final, /- Unpaywall erişim denemesi tamamlanamadı: UNPAYWALL_EMAIL eksik\.$/mu);
		assert.match(rendered.final, /- SciDB erişim denemesi tamamlanamadı: 29 DOI süre bütçesiyle atlandı\.$/mu);
		assert.match(rendered.final, /- arXiv erişim denemesi tamamlanamadı: 163 DOI sorgulandı \(163 hata\)\.$/mu);
		assert.match(rendered.final, /- biorxiv kanalı tamamlanamadı: 22 sn zaman aşımı\.$/mu);
		assert.match(rendered.final, /- core kanalı tamamlanamadı: HTTP 403\.$/mu);
		assert.equal(rendered.final.includes("dblp kanalı tamamlanamadı"), false);

		// ISS-17 (renderer side): verificationNotes exposed
		assert.ok(Array.isArray(rendered.verificationNotes));
		assert.ok(rendered.verificationNotes.some((n) => n.startsWith("arxiv: error")));
		assert.ok(rendered.verificationNotes.some((n) => n.startsWith("scidb: blocked")));
	});

	it("omits (+N daha) when rejected provenance records are exactly 25", () => {
		const records = Array.from({ length: 26 }, (_, i) =>
			makeRow({ title: `Study ${i + 1}`, doi: `10.1000/exact.${i + 1}`, year: 2025, authors: ["A. Yazar"] }, "openalex", `R${i + 1}`),
		);
		const rendered = renderQuickScanReport({
			inventory: makeInventory("exact-25", records, [{ channel: "openalex", status: "ok", returned: 26, detail: "" }]),
			date: "2026-12-05",
			judgment: {
				schemaVersion: 1,
				title: "Tam 25 Reddedilen",
				question: "Soru?",
				unscoredPolicy: "exclude_below_threshold",
				scores: [{ recordId: "R1", relevance: 92, reason: "Yüksek alaka" }],
				summaries: [{ recordId: "R1", summary: "Özet metni." }],
				takeaways: [{ text: "Ana bulgu.", recordIds: ["R1"] }],
				limitations: [],
			},
		});
		const rejectedLine = rendered.provenance.split("\n").find((l) => l.startsWith("- **Reddedilen/dışlanan kaynaklar:**")) ?? "";
		assert.doesNotMatch(rejectedLine, /\(\+\d+ daha\)/u);
		assert.match(rejectedLine, /\bR26 \(puanlanmadı\)/u);
	});

	it("omits Öne Çıkan Bulgular for punctuation-only keyFindings and puts non-displayed full-text authors after numeric row refs", () => {
		const records = Array.from({ length: 45 }, (_, i) =>
			makeRow({ title: `Trial ${i + 1}`, doi: `10.1000/tr.${i + 1}`, year: 2024, authors: [`Yazar${i + 1}`] }, "openalex", `R${i + 1}`),
		);
		const scores = records.map((r, i) => ({
			recordId: r.recordId,
			relevance: i === 0 ? 95 : i === 1 ? 90 : Math.max(1, 50 - i),
			reason: "Test",
		}));
		const rendered = renderQuickScanReport({
			inventory: makeInventory("punct-and-overflow", records, [{ channel: "openalex", status: "ok", returned: 45, detail: "" }]),
			date: "2026-12-05",
			judgment: {
				schemaVersion: 1,
				title: "Sınır Durumları",
				question: "Soru?",
				scores,
				summaries: [
					{ recordId: "R1", summary: "Özet 1.", readingDepth: "full_text", keyFindings: [".", "; ", " . ; "] },
					{ recordId: "R2", summary: "Özet 2.", readingDepth: "full_text" },
				],
				takeaways: [{ text: "Bulgu.", recordIds: ["R1"] }],
				limitations: [],
				// R45 & R44 are scored but omitted past displayed rows (2 passing + 20 below = 22 displayed)
				readFullTextIds: ["R45", "R2", "R44", "R1"],
			},
		});
		assert.equal(rendered.final.includes("**Öne Çıkan Bulgular:**"), false);
		assert.match(
			rendered.final,
			/- Hızlı tarama: #1, #2, Yazar44 \(2024\), Yazar45 \(2024\) tam metinden, kalan kayıtlar özet ve üstveriden değerlendirildi\./u,
		);
	});
});

describe("ISS-17: handleQuickScanPublish surfaces verificationNotes and places prose guidance after bullets", () => {
	it("includes verificationNotes in details and text, emits below-threshold full-text note without altering fullTextCount, and puts reply guidance at the end", (t) => {
		const ws = makeTempWorkspace();
		t.after(() => rmSync(ws, { recursive: true, force: true }));
		const slug = "osteo-publish-notes";
		const records = [
			makeRow({ title: "Primary Osteoporosis RCT", doi: "10.1000/pub.1", year: 2026, authors: ["A. Demir"], pmcid: "PMC111111" }, "pubmed", "R1"),
			makeRow({ title: "Germany Burden Cohort", doi: "10.1000/pub.2", year: 2026, authors: ["B. Kaya"], pmcid: "PMC222222" }, "crossref", "R2"),
		];
		const inv = makeInventory(slug, records, [
			{ channel: "pubmed", status: "ok", returned: 2, detail: "" },
			{ channel: "arxiv", status: "error", returned: null, detail: "163 DOI hata" },
			{ channel: "scidb", status: "blocked", returned: null, detail: "29 DOI zaman aşımı" },
		]);
		writeFileAtomicSync(join(ws, "outputs", ".drafts", `${slug}-inventory.json`), `${JSON.stringify(inv, null, 2)}\n`);

		const outcome = handleQuickScanPublish({
			workspaceRoot: ws,
			workspace: ws,
			slug,
			date: "2026-12-05",
			overwrite: true,
			saveToLibrary: false,
			exportFormats: ["bib"],
			judgment: {
				schemaVersion: 1,
				title: "Osteoporoz Özeti",
				question: "Kırık önlemede güncel sonuçlar nelerdir?",
				scores: [
					{ recordId: "R1", relevance: 92, reason: "Doğrudan RKÇ" },
					{ recordId: "R2", relevance: 83, reason: "Eşik altı epidemiyoloji" },
				],
				summaries: [{ recordId: "R1", summary: "Kırık riskini anlamlı düşürdü.", readingDepth: "full_text" }],
				takeaways: [{ text: "R1 tedavisi etkilidir.", recordIds: ["R1"] }],
				limitations: [],
				readFullTextIds: ["R1", "R2"],
			},
		});

		assert.equal(outcome.ok, true, outcome.text);
		const notes = outcome.details.verificationNotes as string[];
		assert.ok(Array.isArray(notes) && notes.length >= 3);
		assert.ok(notes.some((n) => n.includes("arxiv: error (163 DOI hata)")));
		assert.ok(notes.some((n) => n.includes("scidb: blocked (29 DOI zaman aşımı)")));

		// fullTextCount semantics preserved (2 read in session) + informational note for R2 (<85)
		const stats = outcome.details.stats as { fullTextCount: number; passingCount: number };
		assert.equal(stats.fullTextCount, 2);
		assert.equal(stats.passingCount, 1);
		assert.match(outcome.text, /- Doğrulama notları: .*arxiv: error \(163 DOI hata\).*scidb: blocked \(29 DOI zaman aşımı\)/u);
		assert.match(outcome.text, /- Eşik altı tam metin notu: R2 tam metinden okundu/u);

		// Prose instruction sits AFTER all bullet lines (e.g. after "- BibTeX:")
		const bibIdx = outcome.text.indexOf("- BibTeX:");
		const guidanceIdx = outcome.text.indexOf("Son yanıtında kullanıcıya");
		assert.ok(bibIdx > 0, "Expected - BibTeX: bullet");
		assert.ok(guidanceIdx > bibIdx, `Expected reply guidance after bullet list:\n${outcome.text}`);
	});
});
