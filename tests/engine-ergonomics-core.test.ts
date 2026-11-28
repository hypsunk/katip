import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Type } from "typebox";

import {
	ResearchError,
	coerceJudgmentNumbers,
	extractCanonicalRow,
	formatRepairFeedback,
	renderQuickScanReport,
	renderReviewMarkdown,
	validateQuickScanJudgment,
	validateResearchSynthesis,
	validateReviewReport,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeInventory(): ResearchInventory {
	const records = [
		{ id: "R1", title: "Adaptive Cooling in EV Batteries", doi: "10.1000/ev.1" },
		{ id: "R2", title: "Phase Change Composites for Pack Uniformity", doi: "10.1000/ev.2" },
		{ id: "R3", title: "Off-Topic Battery Supply Chain Note", doi: "10.1000/ev.3" },
	].map((item) => ({
		...extractCanonicalRow(
			{ title: item.title, authors: ["Kaya A"], year: 2025, venue: "Energy J", doi: item.doi },
			"openalex",
		),
		recordId: item.id,
		integrity: "clean" as const,
	}));

	return {
		schemaVersion: 1,
		slug: "ergonomics-core-test",
		topic: "EV batarya soğutması",
		createdAt: "2026-11-28T10:00:00.000Z",
		updatedAt: "2026-11-28T10:00:00.000Z",
		queries: { englishQuery: "EV battery cooling", turkishDirect: "EV batarya soğutma", turkishSynonym: null, extraEnglishQueries: [] },
		channelStats: [{ channel: "openalex", status: "ok", returned: 3, detail: "" }],
		queryLog: [],
		rawCount: 3,
		duplicates: 0,
		records,
	};
}

describe("engine-ergonomics-core: Postel forgiving input & received-value diagnostics", () => {
	it("quick-scan-schema: auto-fills missing/null schemaVersion, coerces comma/single-string arrays, and strips null optional fields", () => {
		const inventory = makeInventory();
		const baseWithoutVersion = {
			title: "EV Batarya Soğutma Taraması",
			question: "Hangi soğutma stratejisi en etkilidir?",
			directAnswer: null,
			themes: [
				{
					heading: "Hava ve Faz Değişimi",
					explanation: "İki yaklaşım sıcaklık farkını azaltmaktadır.",
					recordIds: "R1, R2, R1",
					evidenceStrength: "guclu",
				},
			],
			practicalGuidance: "Yüksek akımda hibrit soğutma tercih edilmelidir.",
			openQuestions: "Uzun dönem döngü ömrü etkisi nedir?",
			scores: [
				{ recordId: "R1", relevance: 94, reason: "Doğrudan deney" },
				{ recordId: "R2", relevance: 89, reason: "Doğrudan karşılaştırma" },
				{ recordId: "R3", relevance: 30, reason: "Konu dışı" },
			],
			summaries: [
				{
					recordId: "R1",
					summary: "Zorlamalı soğutma tepe sıcaklığı 6 °C düşürdü.",
					readingDepth: "full_text",
					keyFindings: "Tepe sıcaklık %15 azaldı",
					caveat: null,
					methodology: null,
				},
				{
					recordId: "R2",
					summary: "PCM kompozitleri sıcaklık homojenliğini iyileştirdi.",
					studyDesign: null,
				},
			],
			takeaways: [{ text: "Hibrit mimariler en tutarlı sonucu verir.", recordIds: "R1, R2", evidenceLevel: null }],
			limitations: "Kısa dönemli testler ağırlıktadır.",
			webNotes: null,
			readFullTextIds: "R2, R1, R2",
		};

		const validatedOmitted = validateQuickScanJudgment(baseWithoutVersion, inventory);
		assert.equal(validatedOmitted.ok, true, validatedOmitted.feedback);
		assert.equal(validatedOmitted.value?.schemaVersion, 1);
		assert.deepEqual(validatedOmitted.value?.readFullTextIds, ["R2", "R1"]);
		assert.deepEqual(validatedOmitted.value?.limitations, ["Kısa dönemli testler ağırlıktadır."]);
		assert.deepEqual(validatedOmitted.value?.practicalGuidance, ["Yüksek akımda hibrit soğutma tercih edilmelidir."]);
		assert.deepEqual(validatedOmitted.value?.openQuestions, ["Uzun dönem döngü ömrü etkisi nedir?"]);
		assert.deepEqual(validatedOmitted.value?.themes?.[0]?.recordIds, ["R1", "R2"]);
		assert.deepEqual(validatedOmitted.value?.takeaways[0]?.recordIds, ["R1", "R2"]);
		assert.deepEqual(validatedOmitted.value?.summaries[0]?.keyFindings, ["Tepe sıcaklık %15 azaldı"]);
		assert.equal("directAnswer" in validatedOmitted.value!, false);
		assert.equal("webNotes" in validatedOmitted.value!, false);
		assert.equal("caveat" in validatedOmitted.value!.summaries[0]!, false);

		// Explicit null schemaVersion & null readFullTextIds also succeed cleanly
		const validatedNullVersion = validateQuickScanJudgment(
			{ ...baseWithoutVersion, schemaVersion: null, readFullTextIds: null },
			inventory,
		);
		assert.equal(validatedNullVersion.ok, true, validatedNullVersion.feedback);
		assert.equal(validatedNullVersion.value?.schemaVersion, 1);
		assert.equal("readFullTextIds" in validatedNullVersion.value!, false);

		// Invalid explicit schemaVersion (e.g. 2) still fails validation
		const badVersion = validateQuickScanJudgment({ ...baseWithoutVersion, schemaVersion: 2 }, inventory);
		assert.equal(badVersion.ok, false);

		// Direct coerceJudgmentNumbers also auto-fills schemaVersion and splits comma-separated IDs
		const coerced = coerceJudgmentNumbers({ readFullTextIds: "R8, R72, R196" }) as Record<string, unknown>;
		assert.equal(coerced.schemaVersion, 1);
		assert.deepEqual(coerced.readFullTextIds, ["R8", "R72", "R196"]);
	});

	it("synthesis-schema: auto-fills missing/null schemaVersion and coerces string array fields in synthesis & review reports", () => {
		const syn = validateResearchSynthesis(
			{
				title: "Sentez Başlığı",
				includedRecordIds: "R1, R2, R1",
				citedRecordIds: "R1, R2",
				executiveSummary: "Tek paragraflık yönetici özeti.",
				sections: [
					{
						title: "Bulgular",
						blocks: [{ kind: "claim", text: "Ana bulgu [@R1].", claimIds: "c1, c2" }],
					},
				],
			},
			{ claimIds: ["c1", "c2"] },
		);
		assert.equal(syn.ok, true, syn.ok ? "" : syn.feedback);
		if (syn.ok) {
			assert.equal(syn.value.schemaVersion, 1);
			assert.deepEqual(syn.value.includedRecordIds, ["R1", "R2"]);
			assert.deepEqual(syn.value.citedRecordIds, ["R1", "R2"]);
			assert.deepEqual(syn.value.sections[0]?.blocks[0]?.claimIds, ["c1", "c2"]);
		}

		const synNullVer = validateResearchSynthesis(
			{
				schemaVersion: null,
				title: "Null Sürümlü Sentez",
				sections: [{ title: "Özet", blocks: [{ kind: "context", text: "Bağlam." }] }],
			},
		);
		assert.equal(synNullVer.ok, true, synNullVer.ok ? "" : synNullVer.feedback);
		if (synNullVer.ok) assert.equal(synNullVer.value.schemaVersion, 1);

		const rev = validateReviewReport({
			schemaVersion: null,
			summary: "Kapsamlı inceleme özeti.",
			strengths: "Çok kanallı kapsam güçlü.",
			findings: [],
			questions: ["İkinci faz verisi eklenecek mi?", "Maliyet analizi var mı?"],
			decision: "Küçük düzeltme ile kabul.",
			revisionPlan: "Kaynakça biçimini hizala.",
		});
		assert.equal(rev.ok, true, rev.ok ? "" : rev.feedback);
		if (rev.ok) {
			assert.equal(rev.value.schemaVersion, 1);
			assert.deepEqual(rev.value.strengths, [{ id: "S1", text: "Çok kanallı kapsam güçlü." }]);
			assert.deepEqual(rev.value.questions, [
				{ id: "Q1", text: "İkinci faz verisi eklenecek mi?" },
				{ id: "Q2", text: "Maliyet analizi var mı?" },
			]);
			assert.deepEqual(rev.value.revisionPlan, ["Kaynakça biçimini hizala."]);
			const md = renderReviewMarkdown(rev.value);
			assert.match(md, /- \[S1\] Çok kanallı kapsam güçlü\./);
			assert.match(md, /- \[Q2\] Maliyet analizi var mı\?/);
			assert.match(md, /1\. Kaynakça biçimini hizala\./);
		}
	});

	it("normalize-json: formatRepairFeedback appends received length and type diagnostics while preserving original TypeBox text", () => {
		const Schema = Type.Object(
			{
				ids: Type.Array(Type.String(), { minItems: 1, maxItems: 3 }),
				title: Type.String(),
				count: Type.Integer(),
				ratio: Type.Number(),
				flag: Type.Boolean(),
				meta: Type.Object({ ok: Type.Boolean() }),
			},
			{ additionalProperties: false },
		);

		const tooMany = formatRepairFeedback(Schema, {
			ids: ["R1", "R2", "R3", "R4", "R5"],
			title: null,
			count: "5",
			ratio: "0.5",
			flag: "true",
			meta: [],
		});
		assert.equal(tooMany.ok, false);
		const byPath = new Map(tooMany.errors.map((e) => [e.path, e.message]));
		assert.match(byPath.get("/ids") ?? "", /^must not have more than 3 items \[gelen: 5 öğe\]$/u);
		assert.match(byPath.get("/title") ?? "", /^must be string \[gelen tip: null\]$/u);
		assert.match(byPath.get("/count") ?? "", /^must be integer \[gelen tip: string\]$/u);
		assert.match(byPath.get("/ratio") ?? "", /^must be number \[gelen tip: string\]$/u);
		assert.match(byPath.get("/flag") ?? "", /^must be boolean \[gelen tip: string\]$/u);
		assert.match(byPath.get("/meta") ?? "", /^must be object \[gelen tip: array\]$/u);

		const wrongArrayType = formatRepairFeedback(Schema, {
			ids: "R1, R2",
			title: "Geçerli",
			count: 1,
			ratio: 0.5,
			flag: true,
			meta: { ok: true },
		});
		assert.equal(wrongArrayType.ok, false);
		assert.match(wrongArrayType.errors[0]?.message ?? "", /^must be array \[gelen tip: string\]$/u);

		const tooFew = formatRepairFeedback(Schema, {
			ids: [],
			title: "Geçerli",
			count: 1,
			ratio: 0.5,
			flag: true,
			meta: { ok: true },
		});
		assert.equal(tooFew.ok, false);
		assert.match(tooFew.errors[0]?.message ?? "", /^must not have fewer than 1 items \[gelen: 0 öğe\]$/u);
	});

	it("render-quick-scan: preserves E_QUICK_SCAN_INVALID for invalid direct callers and deduplicates full-text IDs cleanly", () => {
		const inventory = makeInventory();
		assert.throws(
			() => renderQuickScanReport({ inventory, judgment: { title: "Eksik" } }),
			(err: unknown) => err instanceof ResearchError && err.code === "E_QUICK_SCAN_INVALID",
		);

		const rendered = renderQuickScanReport({
			inventory,
			date: "2026-11-28",
			judgment: {
				title: "Tekilleştirme Testi",
				question: "Hangi çalışma tam metin?",
				scores: [
					{ recordId: "R1", relevance: 95, reason: "Doğrudan" },
					{ recordId: "R2", relevance: 90, reason: "İlgili" },
					{ recordId: "R3", relevance: 20, reason: "Düşük" },
				],
				summaries: [
					{ recordId: "R1", summary: "Özet 1.", readingDepth: "full_text" },
					{ recordId: "R2", summary: "Özet 2.", readingDepth: "full_text" },
				],
				takeaways: [{ text: "Ana çıkarım.", recordIds: ["R1", "R1", "R2"] }],
				limitations: "Kısa sınırlama.",
				readFullTextIds: "R2, R1, R2",
			},
		});
		assert.equal(rendered.lint.ok, true);
		assert.equal(rendered.stats.fullTextCount, 2);
		assert.match(rendered.provenance, /- \*\*Tam metin okunan kayıtlar:\*\* R2, R1$/m);
		assert.match(rendered.final, /1\. Ana çıkarım\. \(#1, #2\)/);
		assert.equal(rendered.final.includes("(#1, #1"), false);
	});
});
