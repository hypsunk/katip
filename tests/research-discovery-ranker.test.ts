import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	rankDiscoveryRecords,
	scoreRecordRelevance,
	type CanonicalRecordLike,
	type PreRankQueryContext,
} from "../extensions/research-tools/engine/batch-discovery-ranker.js";

function makeRecord(overrides: Partial<CanonicalRecordLike> & { recordId: string; title: string }): CanonicalRecordLike {
	return {
		abstract: null,
		citationCount: 0,
		year: 2024,
		sources: ["openalex"],
		effectiveIndexes: ["openalex"],
		integrity: "unknown",
		...overrides,
	};
}

describe("batch-discovery-ranker", () => {
	it("kedi tüyü somon yağı sorgusunda aquaculture/ADHD/ERIC gürültüsünü kedi ve omega-3 çalışmalarının altına iter", () => {
		const ctx: PreRankQueryContext = {
			topic: "kedi tüyü somon yağı",
			englishQuery: "salmon oil cat coat skin omega-3",
			extraEnglishQueries: ["feline haircoat omega-3 fatty acids EPA DHA"],
			turkishDirect: "kedi tüyü somon yağı",
			turkishSynonym: "kedi deri tüy sağlığı omega-3",
		};

		const aquaculture = makeRecord({
			recordId: "R1",
			title: "Effect of dietary salmon oil replacement on growth and fillet profile of Atlantic salmon",
			abstract: "Farmed Atlantic salmon fed salmon oil and omega-3 diets in aquaculture cages.",
			citationCount: 180,
			sources: ["openalex", "crossref", "semanticscholar"],
			effectiveIndexes: ["openalex", "crossref", "semanticscholar"],
		});
		const adhd = makeRecord({
			recordId: "R2",
			title: "Omega-3 supplementation (EPA and DHA) in children with ADHD: a randomized trial",
			abstract: "Pediatric ADHD outcomes after dietary EPA and DHA omega-3 supplementation.",
			citationCount: 250,
			sources: ["pubmed", "openalex", "crossref"],
			effectiveIndexes: ["pubmed", "openalex", "crossref"],
		});
		const ericDictionary = makeRecord({
			recordId: "R3",
			title: "Skin care curriculum for preschool classrooms",
			abstract: null,
			citationCount: 12,
			sources: ["eric"],
			effectiveIndexes: ["eric"],
		});
		const catEn = makeRecord({
			recordId: "R4",
			title: "Dietary salmon oil and omega-3 fatty acids improve haircoat and skin condition in domestic cats",
			abstract: "Feline skin barrier and coat quality improved after salmon oil supplementation.",
			citationCount: 18,
			sources: ["pubmed", "openalex"],
			effectiveIndexes: ["pubmed", "openalex"],
		});
		const catTr = makeRecord({
			recordId: "R5",
			title: "Kedilerde somon yağının tüy sağlığına etkisi",
			abstract: "Kedi tüyü ve deri bariyeri üzerinde omega-3 içeren somon yağı takviyesi değerlendirildi.",
			citationCount: 3,
			sources: ["dergipark"],
			effectiveIndexes: ["dergipark"],
		});
		const catLegacy = makeRecord({
			recordId: "R6",
			title: "Salmon oil in cats",
			abstract: null,
			citationCount: 4,
			sources: ["web_search"],
			effectiveIndexes: ["web_search"],
		});
		const birdEric = makeRecord({
			recordId: "R7",
			title: "BIRD MIGRATION PATTERNS",
			abstract: null,
			citationCount: 40,
			sources: ["eric"],
			effectiveIndexes: ["eric"],
		});

		const result = rankDiscoveryRecords([aquaculture, adhd, ericDictionary, catEn, catTr, catLegacy, birdEric], ctx);
		const order = result.ranked.map((r) => r.recordId);

		assert.deepEqual(order.slice(0, 3), ["R4", "R5", "R6"]);
		assert.ok(result.scoresById.R4! > result.scoresById.R1!, "kedi EN hit aquaculture üstünde olmalı");
		assert.ok(result.scoresById.R5! > result.scoresById.R1!, "kedi TR hit aquaculture üstünde olmalı");
		assert.ok(result.scoresById.R6! > result.scoresById.R1!, "kısa kedi hit bile yüksek atıflı aquaculture üstünde olmalı");
		assert.ok(result.scoresById.R6! > result.scoresById.R2!, "kedi hit ADHD omega-3 hit üstünde olmalı");
		assert.ok(result.scoresById.R3! < 0, "ERIC tekil gürültülü kayıt negatif puana düşmeli");
		assert.ok(result.scoresById.R7! < -50, "sıfır örtüşmeli kayıt güçlü düşürülmeli");
		assert.ok(order.indexOf("R3") > order.indexOf("R1"));
		assert.equal(order[order.length - 1], "R7");

		const cappedTop = rankDiscoveryRecords([aquaculture, adhd, ericDictionary, catEn, catTr, catLegacy, birdEric], ctx, {
			maxTopCandidates: 4,
		});
		assert.equal(cappedTop.topCandidateCount, 4);
		assert.equal(cappedTop.filteredLowRelevance, 2);
	});

	it("migren tedavileri CGRP sorgusunda tinnitus, FAFSA 2026 ve çay-göç gürültüsünü düşürür", () => {
		const ctx: PreRankQueryContext = {
			topic: "migren tedavileri CGRP",
			englishQuery: "migraine treatment gepant CGRP 2026",
			extraEnglishQueries: ["CGRP monoclonal antibodies migraine prophylaxis"],
			turkishDirect: "migren tedavileri CGRP",
			turkishSynonym: "migren profilaksisi yeni ilaçlar",
		};

		const tinnitus = makeRecord({
			recordId: "R1",
			title: "Tinnitus management and auditory cortex modulation",
			abstract: "Clinical outcomes of sound therapy in chronic tinnitus patients.",
			citationCount: 300,
			sources: ["pubmed", "openalex", "crossref"],
			effectiveIndexes: ["pubmed", "openalex", "crossref"],
		});
		const fafsa = makeRecord({
			recordId: "R2",
			title: "FAFSA completion and 2026 college enrollment trends",
			abstract: "New approaches to higher education financial aid in 2026.",
			citationCount: 45,
			sources: ["eric"],
			effectiveIndexes: ["eric"],
		});
		const teaMigration = makeRecord({
			recordId: "R3",
			title: "Doğu Karadeniz çay tarımında iç göç ve ortakçılık (Internal migration in tea cultivation)",
			abstract: "Migration patterns and tea farming labor dynamics in Turkey.",
			citationCount: 15,
			sources: ["trdizin"],
			effectiveIndexes: ["trdizin"],
		});
		const toddlerGeneric = makeRecord({
			recordId: "R4",
			title: "New treatment strategies in toddler classrooms",
			abstract: "Clinical study of classroom behavior management.",
			citationCount: 25,
			sources: ["zenodo"],
			effectiveIndexes: ["zenodo"],
		});
		const cgrpEn = makeRecord({
			recordId: "R5",
			title: "Anti-CGRP monoclonal antibodies and gepants for migraine prophylaxis",
			abstract: "Randomized trial evaluating CGRP receptor antagonists in episodic migraine.",
			citationCount: 42,
			sources: ["pubmed", "openalex"],
			effectiveIndexes: ["pubmed", "openalex"],
		});
		const cgrpTr = makeRecord({
			recordId: "R6",
			title: "Migrende CGRP hedefli yeni tedaviler ve profilaksi yaklaşımları",
			abstract: "Migren profilaksisinde monoklonal antikorların etkinliği incelendi.",
			citationCount: 2,
			sources: ["trdizin"],
			effectiveIndexes: ["trdizin"],
		});

		const result = rankDiscoveryRecords([tinnitus, fafsa, teaMigration, toddlerGeneric, cgrpEn, cgrpTr], ctx);
		const order = result.ranked.map((r) => r.recordId);

		assert.deepEqual(order.slice(0, 2), ["R5", "R6"]);
		assert.ok(result.scoresById.R5! > 0);
		assert.ok(result.scoresById.R6! > 0);
		for (const noisyId of ["R1", "R2", "R3", "R4"]) {
			assert.ok(result.scoresById[noisyId]! < 0, `${noisyId} güçlü düşürülmeli`);
		}
		// Tinnitus has higher citations/indexes than FAFSA among zero-overlap records
		assert.ok(result.scoresById.R1! > result.scoresById.R2!);
	});

	it("başlık 3x, özet 1x, omega-3 bileşik terim ayrımı ve 2 karakter kısaltmaları destekler", () => {
		const ctx: PreRankQueryContext = {
			topic: "AI GLP-1 omega-3",
			englishQuery: "AI GLP-1 omega-3",
		};
		const titleHit = makeRecord({
			recordId: "T1",
			title: "GLP-1 agonist outcomes",
			abstract: "Unrelated summary.",
		});
		const abstractHit = makeRecord({
			recordId: "A1",
			title: "Metabolic cohort outcomes",
			abstract: "Patients received GLP-1 therapy.",
		});
		assert.ok(scoreRecordRelevance(titleHit, ctx) > scoreRecordRelevance(abstractHit, ctx));

		const omega3Spaced = makeRecord({
			recordId: "O3",
			title: "Omega 3 fatty acids in AI diagnostics",
		});
		const omega6Only = makeRecord({
			recordId: "O6",
			title: "Omega-6 fatty acids in metabolic disease",
		});
		assert.ok(scoreRecordRelevance(omega3Spaced, ctx) > 0);
		assert.ok(scoreRecordRelevance(omega6Only, ctx) < 0, "omega-3 sorgusu omega-6 ile yanlış eşleşmemeli");
	});

	it("maxTopCandidates tavanını, 20 tabanını, küçük/boş envanterleri ve kararlı eşitlik bozmayı korur", () => {
		const ctx: PreRankQueryContext = { englishQuery: "migraine CGRP" };

		const empty = rankDiscoveryRecords([], ctx);
		assert.deepEqual(empty, { ranked: [], topCandidateCount: 0, filteredLowRelevance: 0, scoresById: {} });

		const small = [
			makeRecord({ recordId: "S1", title: "Migraine CGRP", citationCount: 5 }),
			makeRecord({ recordId: "S2", title: "Unrelated botany", citationCount: 100 }),
		];
		const smallResult = rankDiscoveryRecords(small, ctx);
		assert.equal(smallResult.topCandidateCount, 2);
		assert.equal(smallResult.filteredLowRelevance, 0);
		assert.deepEqual(smallResult.ranked.map((r) => r.recordId), ["S1", "S2"]);

		// 5 strong + 35 noise -> floor 20, filteredLowRelevance = 20
		const scarce = [
			...Array.from({ length: 5 }, (_, i) => makeRecord({ recordId: `G${i}`, title: "Migraine CGRP trial" })),
			...Array.from({ length: 35 }, (_, i) => makeRecord({ recordId: `N${i}`, title: `Unrelated ${i}` })),
		];
		const scarceResult = rankDiscoveryRecords(scarce, ctx);
		assert.equal(scarceResult.topCandidateCount, 20);
		assert.equal(scarceResult.filteredLowRelevance, 20);
		assert.equal(scarceResult.ranked.length, 40);

		// maxTopCandidates = 10 MUST never be exceeded even when < 20
		const cappedSmall = rankDiscoveryRecords(scarce, ctx, { maxTopCandidates: 10 });
		assert.equal(cappedSmall.topCandidateCount, 10);
		assert.equal(cappedSmall.filteredLowRelevance, 30);

		// 75 strong + 15 noise with default maxTopCandidates = 60 -> capped at 60, 15 demoted outside
		const abundant = [
			...Array.from({ length: 75 }, (_, i) => makeRecord({ recordId: `S${i}`, title: "Migraine CGRP review" })),
			...Array.from({ length: 15 }, (_, i) => makeRecord({ recordId: `Z${i}`, title: `Noise ${i}` })),
		];
		const abundantResult = rankDiscoveryRecords(abundant, ctx);
		assert.equal(abundantResult.topCandidateCount, 60);
		assert.equal(abundantResult.filteredLowRelevance, 15);
		// Tie-breaking preserves original input order when scores & metadata match
		assert.deepEqual(
			abundantResult.ranked.slice(0, 5).map((r) => r.recordId),
			["S0", "S1", "S2", "S3", "S4"],
		);
	});
});
