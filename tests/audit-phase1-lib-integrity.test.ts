import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	INTEGRITY_LABELS_TR,
	INTEGRITY_RANK,
	formatIntegrityLabelTr,
	getIntegrityRank,
	isRetractedIntegrity,
	mergePreprintIntoPublishedRecord,
	mergeRecordInto,
	normalizeIntegrityStatus,
	resolveIntegrityStatus,
} from "../scripts/lib/research/inventory-biblio.mjs";
import {
	enrichSourcesFromInventory,
	extractCanonicalRow,
	mergeScopedPublicationSources,
	type CanonicalRecord,
	type ResearchInventory,
} from "../scripts/lib/research/inventory.mjs";
import {
	importReferencesToLibrary,
	readReferenceLibrary,
	upsertRecordsToLibrary,
} from "../scripts/lib/research/reference-library.mjs";
import { renderQuickScanReport } from "../scripts/lib/research/render-quick-scan.mjs";
import {
	assembleThesis,
	initThesisWorkspace,
	thesisWorkspaceDir,
} from "../scripts/lib/research/thesis-assembler.mjs";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-audit-p1-lib-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

function makeRecord(overrides: Partial<CanonicalRecord> & { recordId: string; title: string }): CanonicalRecord {
	return {
		...extractCanonicalRow({ title: overrides.title, authors: ["Kaya A"], year: 2025, doi: "10.1000/test.1" }, "openalex"),
		...overrides,
	};
}

describe("LIB-03 canonical integrity enum, worst-wins merge, and Turkish badges", () => {
	it("normalizes both vocabularies, enforces strict monotonic rank order, and ignores prototype keys", () => {
		assert.equal(normalizeIntegrityStatus("  RETRACTED "), "retracted");
		assert.equal(normalizeIntegrityStatus("Expression of Concern"), "expression_of_concern");
		assert.equal(normalizeIntegrityStatus("metadata-mismatch"), "metadata_mismatch");
		assert.equal(normalizeIntegrityStatus("not found"), "not_found");
		assert.equal(normalizeIntegrityStatus("   "), undefined);
		assert.equal(normalizeIntegrityStatus(null), undefined);
		// Backward-compatible vocabulary values stay intact.
		assert.equal(normalizeIntegrityStatus("clean"), "clean");
		assert.equal(normalizeIntegrityStatus("verified"), "verified");
		assert.equal(normalizeIntegrityStatus("concern"), "concern");
		assert.equal(normalizeIntegrityStatus("expression_of_concern"), "expression_of_concern");

		const orderedPairs: Array<[string, string]> = [
			["unknown", "unverified"],
			["unchecked", "unverified"],
			["pending", "error"],
			["unverified", "clean"],
			["error", "verified"],
			["clean", "reinstated"],
			["verified", "reinstated"],
			["reinstated", "corrected"],
			["corrected", "expression_of_concern"],
			["corrected", "concern"],
			["expression_of_concern", "metadata_mismatch"],
			["concern", "metadata_mismatch"],
			["metadata_mismatch", "not_found"],
			["not_found", "retracted"],
		];
		for (const [lower, higher] of orderedPairs) {
			assert.ok(
				getIntegrityRank(higher) > getIntegrityRank(lower),
				`expected rank(${higher})=${getIntegrityRank(higher)} > rank(${lower})=${getIntegrityRank(lower)}`,
			);
			assert.equal(resolveIntegrityStatus(lower, higher), higher);
			assert.equal(resolveIntegrityStatus(higher, lower), higher);
		}

		assert.equal(INTEGRITY_RANK.concern, INTEGRITY_RANK.expression_of_concern);
		assert.equal(INTEGRITY_RANK.clean, INTEGRITY_RANK.verified);
		assert.equal(resolveIntegrityStatus("retracted", "verified"), "retracted");
		assert.equal(resolveIntegrityStatus("retracted", "clean"), "retracted");
		assert.equal(resolveIntegrityStatus("expression_of_concern", "verified"), "expression_of_concern");
		assert.equal(resolveIntegrityStatus("concern", "clean"), "concern");
		assert.equal(resolveIntegrityStatus("metadata_mismatch", "verified"), "metadata_mismatch");
		assert.equal(resolveIntegrityStatus("not_found", "clean"), "not_found");
		assert.equal(resolveIntegrityStatus("clean", "unknown"), "clean");
		assert.equal(resolveIntegrityStatus("unknown", "clean"), "clean");
		assert.equal(getIntegrityRank("toString"), 1);
		assert.equal(getIntegrityRank("constructor"), 1);
		assert.equal(getIntegrityRank("__proto__"), 1);
		assert.equal(isRetractedIntegrity(" RETRACTED "), true);
		assert.equal(isRetractedIntegrity("concern"), false);
		assert.equal(formatIntegrityLabelTr("toString"), "denetlenmedi");
		assert.equal(Object.isFrozen(INTEGRITY_RANK), true);
		assert.equal(Object.isFrozen(INTEGRITY_LABELS_TR), true);
	});

	it("preserves worst integrity across inventory-biblio, inventory, reference-library, and thesis-assembler", () => {
		// inventory-biblio.mjs
		const target = makeRecord({ recordId: "R1", title: "Alpha Study", integrity: "expression_of_concern" as CanonicalRecord["integrity"] });
		const incomingClean = makeRecord({ recordId: "R2", title: "Alpha Study", integrity: "verified" as unknown as CanonicalRecord["integrity"] });
		mergeRecordInto(target, incomingClean);
		assert.equal(target.integrity, "expression_of_concern");

		const incomingConcern = makeRecord({ recordId: "R3", title: "Alpha Study", integrity: "clean" });
		mergeRecordInto(incomingConcern, makeRecord({ recordId: "R4", title: "Alpha Study", integrity: "concern" as unknown as CanonicalRecord["integrity"] }));
		assert.equal(incomingConcern.integrity as string, "concern");

		const published = makeRecord({ recordId: "R5", title: "Beta Study", integrity: "clean" });
		const preprint = makeRecord({ recordId: "R6", title: "Beta Study", doi: "10.1101/2025.01.01", integrity: "metadata_mismatch" as unknown as CanonicalRecord["integrity"] });
		mergePreprintIntoPublishedRecord(published, preprint);
		assert.equal(published.integrity as string, "metadata_mismatch");

		// inventory.mjs
		const inventory: ResearchInventory = {
			schemaVersion: 1,
			slug: "lib03-test",
			topic: "Test",
			createdAt: "2026-12-01T00:00:00.000Z",
			updatedAt: "2026-12-01T00:00:00.000Z",
			queries: { englishQuery: "test", turkishDirect: "test", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "openalex", status: "ok", returned: 2, detail: "" }],
			queryLog: [],
			rawCount: 2,
			duplicates: 0,
			records: [
				makeRecord({ recordId: "R1", title: "Concerned Paper", doi: "10.1000/c1", integrity: "clean" }),
				makeRecord({ recordId: "R2", title: "Retracted Paper", doi: "10.1000/r1", integrity: "retracted" }),
			],
		};
		const enriched = enrichSourcesFromInventory(
			[
				{ id: "s1", title: "Concerned Paper", doi: "10.1000/c1", integrity: "concern" },
				{ id: "s2", title: "Retracted Paper", doi: "10.1000/r1", integrity: "verified" },
			],
			inventory,
		) as Array<{ integrity: string }>;
		assert.equal(enriched[0]?.integrity, "concern");
		assert.equal(enriched[1]?.integrity, "retracted");

		const scoped = mergeScopedPublicationSources(
			[{ id: "R1", recordId: "R1", title: "Concerned Paper", doi: "10.1000/c1", integrity: "expression_of_concern" }],
			[{ id: "s1", title: "Concerned Paper", doi: "10.1000/c1", integrity: "verified" }],
			inventory,
		) as Array<{ integrity: string }>;
		assert.equal(scoped[0]?.integrity, "expression_of_concern");

		// reference-library.mjs & thesis-assembler.mjs
		const workspace = makeTempWorkspace();
		try {
			upsertRecordsToLibrary({
				workspace,
				records: [
					{ citekey: "eoc2025", title: "EOC Study", authors: ["Ayşe Kaya"], year: 2025, doi: "10.1000/eoc.1", integrity: "expression_of_concern" },
					{ citekey: "ret2025", title: "Retracted Study", authors: ["Can Demir"], year: 2025, doi: "10.1000/ret.1", integrity: "retracted" },
					{ citekey: "mm2025", title: "Mismatch Study", authors: ["Elif Öz"], year: 2025, doi: "10.1000/mm.1", integrity: "metadata_mismatch" },
				],
			});
			upsertRecordsToLibrary({
				workspace,
				records: [
					{ citekey: "eoc2025", title: "EOC Study", authors: ["Ayşe Kaya"], year: 2025, doi: "10.1000/eoc.1", integrity: "verified" },
					{ citekey: "ret2025", title: "Retracted Study", authors: ["Can Demir"], year: 2025, doi: "10.1000/ret.1", integrity: "clean" },
					{ citekey: "mm2025", title: "Mismatch Study", authors: ["Elif Öz"], year: 2025, doi: "10.1000/mm.1", integrity: "verified" },
				],
			});
			const lib = readReferenceLibrary(workspace);
			const byKey = new Map(lib.entries.map((e) => [e.citekey, e.integrity]));
			assert.equal(byKey.get("eoc2025"), "expression_of_concern");
			assert.equal(byKey.get("ret2025"), "retracted");
			assert.equal(byKey.get("mm2025"), "metadata_mismatch");

			// thesis-assembler.mjs should also preserve expression_of_concern over verified
			const init = initThesisWorkspace({ workspace, slug: "integrity-tez", title: "Bütünlük Tezi" });
			const dir = thesisWorkspaceDir(workspace, init.slug);
			writeFileSync(
				join(dir, "bolum-01-giris.md"),
				"# 1. Giriş\n\nMetin [@eoc2025] ve [@mm2025] ve [@ret2025] ile yerel [1].\n\n## Kaynaklar\n\n1. EOC Study. doi:10.1000/eoc.1 (bütünlük: verified)\n",
				"utf8",
			);
			const assembled = assembleThesis({ workspace, slug: init.slug });
			const inv = JSON.parse(readFileSync(join(workspace, assembled.inventoryPath), "utf8")) as {
				sources: Array<{ citekey: string; integrity: string }>;
			};
			const invByKey = new Map(inv.sources.map((s) => [s.citekey, s.integrity]));
			assert.equal(invByKey.get("eoc2025"), "expression_of_concern");
			assert.equal(invByKey.get("mm2025"), "metadata_mismatch");
			assert.equal(invByKey.get("ret2025"), "retracted");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("renders proper Turkish badges and warning notes for both integrity vocabularies in renderQuickScanReport", () => {
		const expectedBadges: Array<[string, string]> = [
			["retracted", "geri çekilmiş"],
			["not_found", "bulunamadı"],
			["metadata_mismatch", "üstveri uyuşmazlığı"],
			["expression_of_concern", "yayın içi uyarı"],
			["concern", "yayın içi uyarı"],
			["corrected", "düzeltilmiş"],
			["reinstated", "yeniden geçerli"],
			["clean", "doğrulandı"],
			["verified", "doğrulandı"],
			["error", "doğrulama hatası"],
			["pending", "beklemede"],
			["unchecked", "denetlenmedi"],
			["unverified", "denetlenmedi"],
			["unknown", "denetlenmedi"],
		];
		for (const [status, label] of expectedBadges) {
			assert.equal(formatIntegrityLabelTr(status), label, `badge for ${status}`);
		}

		const records = [
			makeRecord({ recordId: "R1", title: "Verified Paper", doi: "10.1000/v1", integrity: "verified" as unknown as CanonicalRecord["integrity"] }),
			makeRecord({ recordId: "R2", title: "Concern Paper", doi: "10.1000/c1", integrity: "concern" as unknown as CanonicalRecord["integrity"] }),
			makeRecord({ recordId: "R3", title: "Mismatch Paper", doi: "10.1000/m1", integrity: "metadata_mismatch" as unknown as CanonicalRecord["integrity"] }),
			makeRecord({ recordId: "R4", title: "Missing Paper", doi: "10.1000/n1", integrity: "not_found" as unknown as CanonicalRecord["integrity"] }),
			makeRecord({ recordId: "R5", title: "Error Paper", doi: "10.1000/e1", integrity: "error" as unknown as CanonicalRecord["integrity"] }),
			makeRecord({ recordId: "R6", title: "Retracted Paper", doi: "10.1000/r1", integrity: "retracted" }),
		];
		const inventory: ResearchInventory = {
			schemaVersion: 1,
			slug: "badges-test",
			topic: "Bütünlük rozetleri",
			createdAt: "2026-12-01T00:00:00.000Z",
			updatedAt: "2026-12-01T00:00:00.000Z",
			queries: { englishQuery: "badges", turkishDirect: "rozet", turkishSynonym: null, extraEnglishQueries: [] },
			channelStats: [{ channel: "openalex", status: "ok", returned: 6, detail: "" }],
			queryLog: [],
			rawCount: 6,
			duplicates: 0,
			records,
		};
		const rendered = renderQuickScanReport({
			inventory,
			date: "2026-12-01",
			judgment: {
				schemaVersion: 1,
				title: "Bütünlük Rozet Testi",
				question: "Rozetler doğru mu?",
				scores: [
					{ recordId: "R1", relevance: 92, reason: "Doğrulandı" },
					{ recordId: "R2", relevance: 90, reason: "Uyarı" },
					{ recordId: "R3", relevance: 88, reason: "Üstveri çelişkisi" },
					{ recordId: "R4", relevance: 86, reason: "Bulunamadı" },
					{ recordId: "R5", relevance: 85, reason: "Hata" },
					{ recordId: "R6", relevance: 99, reason: "Geri çekildi" },
				],
				summaries: [
					{ recordId: "R1", summary: "Doğrulanmış özet." },
					{ recordId: "R2", summary: "Endişeli özet." },
					{ recordId: "R3", summary: "Uyuşmazlık özeti." },
					{ recordId: "R4", summary: "Bulunamayan özet." },
					{ recordId: "R5", summary: "Hata özeti." },
				],
				takeaways: [],
				limitations: [],
				unscoredPolicy: "exclude_below_threshold",
			},
		});

		assert.match(rendered.final, /\(bütünlük: doğrulandı\)/u);
		assert.match(rendered.final, /\(bütünlük: yayın içi uyarı\)/u);
		assert.match(rendered.final, /\(bütünlük: üstveri uyuşmazlığı\)/u);
		assert.match(rendered.final, /\(bütünlük: bulunamadı\)/u);
		assert.match(rendered.final, /\(bütünlük: doğrulama hatası\)/u);
		assert.match(rendered.final, /\(bütünlük: geri çekilmiş\)/u);
		assert.match(rendered.final, /1 geri çekilmiş kayıt özetten ve çıkarımlardan dışlandı\./u);
		assert.match(rendered.final, /yayın içi uyarı mevcuttur/u);
		assert.match(rendered.final, /DOI\/üstveri bilgileri çelişmektedir/u);
		assert.match(rendered.final, /dizinlerde doğrulanamadı \(bulunamadı\)/u);
		assert.match(rendered.final, /hata nedeniyle tamamlanamadı/u);
	});
});

describe("LIB-05 synthetic ref-N citekeys and conflicting identifier guards", () => {
	it("keeps CSL-JSON records with synthetic ref-1/ref-2 keys separate when DOIs or metadata conflict, and allocates unique citekeys", () => {
		const workspace = makeTempWorkspace();
		try {
			writeFileSync(
				join(workspace, "batch1.json"),
				JSON.stringify([
					{ title: "Quantum Sleep Models", author: [{ family: "Kaya", given: "Ali" }], issued: { "date-parts": [[2024]] }, DOI: "10.1000/batch1.a" },
					{ title: "No DOI First Paper", author: [{ family: "Demir", given: "Ece" }], issued: { "date-parts": [[2023]] } },
				]),
				"utf8",
			);
			writeFileSync(
				join(workspace, "batch2.json"),
				JSON.stringify([
					{ title: "Unrelated Oncology Trial", author: [{ family: "Yilmaz", given: "Can" }], issued: { "date-parts": [[2025]] }, DOI: "10.1000/batch2.a" },
					{ title: "Completely Different No DOI Paper", author: [{ family: "Sahin", given: "Deniz" }], issued: { "date-parts": [[2022]] } },
				]),
				"utf8",
			);

			const r1 = importReferencesToLibrary({ workspace, inputPath: "batch1.json" });
			assert.equal(r1.added, 2);
			assert.equal(r1.updated, 0);

			const r2 = importReferencesToLibrary({ workspace, inputPath: "batch2.json" });
			assert.equal(r2.added, 2);
			assert.equal(r2.updated, 0);
			assert.equal(r2.total, 4);

			const keys = new Set(r2.entries.map((e) => e.citekey));
			assert.equal(keys.size, 4, "all four records must keep distinct citekeys");
			assert.deepEqual(
				r2.entries.map((e) => e.title),
				[
					"Quantum Sleep Models",
					"No DOI First Paper",
					"Unrelated Oncology Trial",
					"Completely Different No DOI Paper",
				],
			);

			// Same DOI across synthetic ref-1 imports still merges cleanly.
			writeFileSync(
				join(workspace, "batch3.json"),
				JSON.stringify([
					{ title: "Quantum Sleep Models", DOI: "10.1000/batch1.a", volume: "18" },
				]),
				"utf8",
			);
			const r3 = importReferencesToLibrary({ workspace, inputPath: "batch3.json" });
			assert.equal(r3.added, 0);
			assert.equal(r3.updated, 1);
			assert.equal(r3.total, 4);
			assert.equal(r3.entries.find((e) => e.doi === "10.1000/batch1.a")?.volume, "18");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("never merges entries with conflicting PMID or arXiv IDs even when citekeys match", () => {
		const workspace = makeTempWorkspace();
		try {
			const res1 = upsertRecordsToLibrary({
				workspace,
				records: [
					{ citekey: "shared2025", title: "Paper Alpha", authors: ["Ali Kaya"], year: 2025, pmid: "11111111" },
					{ citekey: "arxiv2025", title: "Preprint One", authors: ["Ece Demir"], year: 2025, url: "https://arxiv.org/abs/2501.00001" },
				],
			});
			assert.equal(res1.added, 2);

			const res2 = upsertRecordsToLibrary({
				workspace,
				records: [
					{ citekey: "shared2025", title: "Paper Beta", authors: ["Can Yilmaz"], year: 2025, pmid: "22222222" },
					{ citekey: "arxiv2025", title: "Preprint Two", authors: ["Deniz Sahin"], year: 2025, url: "https://arxiv.org/abs/2501.00002" },
				],
			});
			assert.equal(res2.added, 2);
			assert.equal(res2.updated, 0);
			assert.equal(res2.total, 4);
			assert.equal(new Set(res2.entries.map((e) => e.citekey)).size, 4);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
