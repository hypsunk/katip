import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Value } from "typebox/value";

import {
	QUICK_SCAN_PARAM_SCHEMA,
	SKELETON_HINTS,
	appendSchemaHint,
} from "../extensions/research-tools/engine/research-engine-schemas.js";
import {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	extractCanonicalRow,
	formatRepairFeedback,
	validateQuickScanJudgment,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeParityInventory(): ResearchInventory {
	const r1 = {
		...extractCanonicalRow(
			{
				title: "CGRP Antagonists in Acute and Preventive Migraine Care",
				authors: ["Kaya A", "Demir B"],
				year: 2025,
				venue: "Cephalalgia",
				doi: "10.1000/cgrp.1",
			},
			"openalex",
		),
		recordId: "R1",
		integrity: "clean" as const,
	};
	const r2 = {
		...extractCanonicalRow(
			{
				title: "Real-World Gepant Effectiveness in Refractory Migraine",
				authors: ["Yilmaz C"],
				year: 2024,
				venue: "Journal of Headache",
				doi: "10.1000/cgrp.2",
			},
			"pubmed",
		),
		recordId: "R2",
		integrity: "corrected" as const,
	};
	const r3 = {
		...extractCanonicalRow(
			{
				title: "Off-Topic Nutritional Survey",
				authors: ["Oz D"],
				year: 2023,
				venue: "General Notes",
				doi: "10.1000/cgrp.3",
			},
			"crossref",
		),
		recordId: "R3",
		integrity: "clean" as const,
	};
	const r4 = {
		...extractCanonicalRow(
			{
				title: "Retracted Migraine Protocol",
				authors: ["Fake E"],
				year: 2022,
				venue: "Retracted Journal",
				doi: "10.1000/cgrp.4",
			},
			"semanticscholar",
		),
		recordId: "R4",
		integrity: "retracted" as const,
	};

	return {
		schemaVersion: 1,
		slug: "migren-cgrp-parite",
		topic: "Migren tedavisinde CGRP ve gepantlar",
		createdAt: "2026-11-25T00:00:00.000Z",
		updatedAt: "2026-11-25T00:00:00.000Z",
		queries: {
			englishQuery: "migraine CGRP gepant",
			turkishDirect: "migren CGRP tedavisi",
			turkishSynonym: null,
			extraEnglishQueries: [],
		},
		channelStats: [
			{ channel: "openalex", status: "ok", returned: 10, detail: "" },
			{ channel: "pubmed", status: "ok", returned: 5, detail: "" },
		],
		queryLog: [],
		rawCount: 15,
		duplicates: 11,
		records: [r1, r2, r3, r4],
	};
}

describe("quick-scan param schema and skeleton hint parity", () => {
	it("aligns QUICK_SCAN_PARAM_SCHEMA fields and enum descriptions with canonical quick-scan schema", () => {
		const themesSchema = QUICK_SCAN_PARAM_SCHEMA.properties.themes as {
			items?: {
				required?: string[];
				properties?: Record<string, { type?: string; description?: string }>;
			};
		};
		const themeItems = themesSchema.items?.properties;
		assert.ok(themeItems, "themes item properties missing");
		assert.ok("heading" in themeItems);
		assert.ok("explanation" in themeItems);
		assert.equal("title" in themeItems, false);
		assert.equal("synthesis" in themeItems, false);
		assert.deepEqual(themesSchema.items?.required, ["heading", "explanation", "recordIds"]);
		assert.equal(themeItems.evidenceStrength?.description, "güçlü | orta | sınırlı | çelişkili");

		const summariesSchema = QUICK_SCAN_PARAM_SCHEMA.properties.summaries as {
			items?: {
				required?: string[];
				properties?: Record<string, { type?: string; items?: { type?: string } }>;
			};
		};
		const summaryItems = summariesSchema.items?.properties;
		assert.ok(summaryItems, "summaries item properties missing");
		assert.equal(summaryItems.keyFindings?.type, "array");
		assert.equal(summaryItems.keyFindings?.items?.type, "string");
		assert.equal(summaryItems.studyDesign?.type, "string");
		assert.equal(summaryItems.effectDirection?.type, "string");
		assert.equal(summariesSchema.items?.required?.includes("studyDesign"), false);
		assert.equal(summariesSchema.items?.required?.includes("effectDirection"), false);

		const takeawayItems = (QUICK_SCAN_PARAM_SCHEMA.properties.takeaways as {
			items?: { properties?: Record<string, { description?: string }> };
		}).items?.properties;
		assert.ok(takeawayItems, "takeaways item properties missing");
		assert.equal(takeawayItems.evidenceLevel?.description, "güçlü | orta | sınırlı | çelişkili");

		assert.equal((QUICK_SCAN_PARAM_SCHEMA.required as readonly string[] | undefined)?.includes("unscoredPolicy"), false);
		assert.equal(
			(QUICK_SCAN_PARAM_SCHEMA.properties.unscoredPolicy as { description?: string }).description,
			"strict | exclude_below_threshold",
		);
	});

	it("provides a canonical SKELETON_HINTS.hizli_yayinla that passes param schema, judgment schema, and validateQuickScanJudgment", () => {
		const rawHint = SKELETON_HINTS.hizli_yayinla;
		assert.ok(rawHint);
		const parsedHint = JSON.parse(rawHint) as Record<string, unknown>;

		assert.deepEqual(Object.keys((parsedHint.themes as Array<Record<string, unknown>>)[0]!), [
			"heading",
			"explanation",
			"recordIds",
			"evidenceStrength",
		]);
		assert.equal((parsedHint.themes as Array<Record<string, unknown>>)[0]!.evidenceStrength, "güçlü");
		assert.deepEqual((parsedHint.summaries as Array<Record<string, unknown>>)[0]!.keyFindings, ["..."]);
		assert.equal((parsedHint.takeaways as Array<Record<string, unknown>>)[0]!.evidenceLevel, "güçlü");
		assert.equal(parsedHint.unscoredPolicy, "exclude_below_threshold");

		const appended = appendSchemaHint("Doğrulama başarısız.", "hizli_yayinla");
		assert.ok(appended.includes(rawHint));
		assert.equal(appended.includes('"tam_metin"'), false);
		assert.equal(appended.includes('"synthesis"'), false);

		assert.equal(Value.Check(QUICK_SCAN_PARAM_SCHEMA, parsedHint), true);
		const schemaCheck = formatRepairFeedback(QUICK_SCAN_JUDGMENT_SCHEMA, parsedHint);
		assert.equal(schemaCheck.ok, true, schemaCheck.feedback);

		// Includes unscored records R2..R4; unscoredPolicy: "exclude_below_threshold" handles them cleanly.
		const validation = validateQuickScanJudgment(parsedHint, makeParityInventory());
		assert.equal(validation.ok, true, validation.feedback);
		assert.deepEqual(validation.errors, []);
	});

	it("accepts full QUICK_SCAN_PARAM_SCHEMA samples across all canonical enum values and summary fields", () => {
		const inventory = makeParityInventory();
		const fullStrictSample = {
			schemaVersion: 1,
			title: "Migren Tedavisinde CGRP İnhibitörleri ve Gepantlar",
			question: "CGRP yolunu hedefleyen ajanların akut ve koruyucu migren tedavisindeki etkinliği nedir?",
			directAnswer: "Tam metin incelemeleri CGRP monoklonal antikorları ve oral gepantların aylık migren günlerini anlamlı ölçüde azalttığını göstermektedir.",
			themes: [
				{
					heading: "Koruyucu Tedavi Etkinliği",
					explanation: "Klinik çalışmalar aylık migren günlerinde tutarlı düşüş bildirmektedir.",
					recordIds: ["R1", "R2"],
					evidenceStrength: "güçlü",
				},
				{
					heading: "Kısa Dönem Güvenlilik",
					explanation: "Gözlemsel veriler kabul edilebilir yan etki profili sunmaktadır.",
					recordIds: ["R2"],
					evidenceStrength: "orta",
				},
				{
					heading: "Alt Grup Farklılıkları",
					explanation: "Dirençli hasta verileri henüz küçük örneklemlidir.",
					recordIds: ["R2"],
					evidenceStrength: "sınırlı",
				},
				{
					heading: "Uzun Dönem Kardiyovasküler İzlem",
					explanation: "Farklı kohortlarda çelişkili damar riski sinyalleri bildirilmiştir.",
					recordIds: ["R1", "R2"],
					evidenceStrength: "çelişkili",
				},
			],
			scores: [
				{ recordId: "R1", relevance: 94, reason: "Doğrudan randomize kontrollü CGRP verisi" },
				{ recordId: "R2", relevance: 88, reason: "Dirençli migrende gerçek yaşam gepant çalışması" },
				{ recordId: "R3", relevance: 35, reason: "Konu dışı beslenme anketi" },
				{ recordId: "R4", relevance: 20, reason: "Geri çekilmiş protokol" },
			],
			summaries: [
				{
					recordId: "R1",
					summary: "Çift kör çalışma 12 haftalık CGRP blokajının aylık migren günlerini belirgin biçimde azalttığını ortaya koymuştur.",
					readingDepth: "full_text",
					studyDesign: "RCT",
					effectDirection: "olumlu",
					methodology: "Çok merkezli randomize kontrollü klinik çalışma",
					sampleOrSetting: "420 epizodik migren hastası",
					keyFindings: [
						"Aylık migren günlerinde 3.8 gün ek azalma",
						"Ciddi advers olay oranı plasebodan farksız",
					],
					caveat: "İzlem süresi 12 hafta ile sınırlıdır.",
				},
				{
					recordId: "R2",
					summary: "Prospektif gerçek yaşam kohortunda oral gepant tedavisi önceki yanıtsız hastalarda ağrısız yanıt oranını artırmıştır.",
					readingDepth: "abstract_only",
					studyDesign: "gözlemsel",
					effectDirection: "olumlu",
					methodology: "Prospektif klinik kohort analizi",
					sampleOrSetting: "180 dirençli migren hastası",
					keyFindings: ["2 saatte ağrısızlık oranı %31"],
					caveat: "Yalnızca özet ve üstveri incelenmiştir.",
				},
			],
			takeaways: [
				{ text: "CGRP hedefli ajanlar migren sıklığını azaltır.", recordIds: ["R1", "R2"], evidenceLevel: "güçlü" },
				{ text: "Gerçek yaşam tolerabilitesi olumludur.", recordIds: ["R2"], evidenceLevel: "orta" },
				{ text: "Çoklu tedavi başarısızlığında veri görece dardır.", recordIds: ["R2"], singleSource: true, evidenceLevel: "sınırlı" },
				{ text: "Uzun dönem vasküler güvenlik bulguları karışık seyretmektedir.", recordIds: ["R1", "R2"], weakEvidence: true, evidenceLevel: "çelişkili" },
			],
			practicalGuidance: [
				"Önceki profilaktiklere yanıtsız hastalarda CGRP hedefli ajanlar değerlendirilebilir.",
			],
			openQuestions: [
				"5 yıllık kesintisiz kullanım sonrası vasküler risk profili nedir?",
			],
			limitations: [
				"Gözlemsel gerçek yaşam verisi yalnızca özet üzerinden değerlendirilmiştir.",
			],
			webNotes: [
				{
					url: "https://example.org/cgrp-guideline",
					title: "2026 Headache Guideline Update",
					keyFinding: "Birinci basamak seçenekler arasına eklenmiştir.",
				},
			],
			readFullTextIds: ["R1"],
			unscoredPolicy: "strict",
		};

		const paramErrors = [...Value.Errors(QUICK_SCAN_PARAM_SCHEMA, fullStrictSample)];
		assert.equal(paramErrors.length, 0, JSON.stringify(paramErrors));

		const strictValidated = validateQuickScanJudgment(fullStrictSample, inventory);
		assert.equal(strictValidated.ok, true, strictValidated.feedback);
		assert.deepEqual(strictValidated.errors, []);

		const excludeBelowSample = {
			...fullStrictSample,
			scores: fullStrictSample.scores.slice(0, 2),
			unscoredPolicy: "exclude_below_threshold" as const,
		};
		assert.equal(Value.Check(QUICK_SCAN_PARAM_SCHEMA, excludeBelowSample), true);
		const excludedValidated = validateQuickScanJudgment(excludeBelowSample, inventory);
		assert.equal(excludedValidated.ok, true, excludedValidated.feedback);
		assert.deepEqual(excludedValidated.errors, []);
	});
});
