import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	QUICK_SCAN_JUDGMENT_SCHEMA,
	QUICK_SCAN_REQUIRED_HEADINGS,
	QUICK_SCAN_SUPPORTING_THRESHOLD,
	allocateCitationKey,
	coerceJudgmentNumbers,
	extractCanonicalRow,
	formatRepairFeedback,
	renderQuickScanReport,
	upsertRecordsToLibrary,
	validateQuickScanJudgment,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";

function makeRichInventory(): ResearchInventory {
	const r1 = {
		...extractCanonicalRow(
			{
				title: "Deep Sleep Consolidation in Hippocampal Circuits",
				authors: ["Kaya A", "Demir B"],
				year: 2025,
				venue: "Nature Neuroscience",
				doi: "10.1000/sleep.1",
			},
			"openalex",
		),
		recordId: "R1",
		integrity: "clean" as const,
	};
	const r2 = {
		...extractCanonicalRow(
			{
				title: "REM Oscillations and Procedural Memory Retention",
				authors: ["Yilmaz C"],
				year: 2024,
				venue: "Sleep Medicine",
				doi: "10.1000/sleep.2",
			},
			"pubmed",
		),
		recordId: "R2",
		integrity: "corrected" as const,
	};
	const r3 = {
		...extractCanonicalRow(
			{
				title: "Retracted Sleep Deprivation Trial",
				authors: ["Fake D"],
				year: 2023,
				venue: "Journal of Doubt",
				doi: "10.1000/sleep.3",
			},
			"crossref",
		),
		recordId: "R3",
		integrity: "retracted" as const,
	};
	const r4 = {
		...extractCanonicalRow(
			{
				title: "Low Relevance Circadian Lighting Note",
				authors: ["Oz E"],
				year: 2022,
				venue: "Lighting Notes",
				doi: "10.1000/sleep.4",
			},
			"semanticscholar",
		),
		recordId: "R4",
		integrity: "expression_of_concern" as const,
	};

	return {
		schemaVersion: 1,
		slug: "uyku-bellek-sentez",
		topic: "Uyku ve bellek pekişmesi",
		createdAt: "2026-11-22T10:00:00.000Z",
		updatedAt: "2026-11-22T10:00:00.000Z",
		queries: {
			englishQuery: "sleep memory consolidation",
			turkishDirect: "uyku bellek",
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

describe("research quick-scan rich synthesis", () => {
	it("binds each answer paragraph to its report rows and rejects invalid evidence", () => {
		const inventory = makeRichInventory();
		const judgment = {
			schemaVersion: 1, title: "Uyku ve Bellek", question: "Uyku belleği nasıl etkiler?",
			scores: [{ recordId: "R1", relevance: 95, reason: "Doğrudan kanıt" }, { recordId: "R2", relevance: 87, reason: "İlgili kanıt" }],
			summaries: [{ recordId: "R1", summary: "İlk çalışma." }, { recordId: "R2", summary: "İkinci çalışma." }],
			takeaways: [], limitations: [], unscoredPolicy: "exclude_below_threshold",
		};
		const directAnswerBlocks = [{ text: "Birinci bulgu.", recordIds: ["R1"] }, { text: "İkinci bulgu.", recordIds: ["R2", "R2"] }];
		const result = renderQuickScanReport({ inventory, judgment: { ...judgment, directAnswerBlocks } });
		assert.match(result.final, /Birinci bulgu\. \(#1\)\n\nİkinci bulgu\. \(#2\)/u);
		const invalid = validateQuickScanJudgment({ ...judgment, directAnswerBlocks: [{ text: "Hatalı.", recordIds: ["R3", "R999"] }] }, inventory);
		assert.equal(invalid.ok, false);
		assert.match(invalid.feedback, /Geri çekilmiş kayıt "R3"/u);
		assert.match(invalid.feedback, /Bilinmeyen kayıt kimliği "R999"/u);
	});

	it("renders rich synthesis, reader-first section order, ASCII-normalized evidence, and fluent Turkish without legacy English tags", () => {
		const inventory = makeRichInventory();
		const judgment = {
			schemaVersion: 1,
			title: "Hızlı Kaynak Taraması: Uyku ve Bellek Pekişmesi",
			question: "Yavaş dalga uykusu ile REM uykusu bellek pekişmesini nasıl etkiler?",
			directAnswer:
				"Mevcut yüksek alakalı çalışmalar yavaş dalga uykusunun bildirimsel belleği, REM uykusunun ise işlemsel belleği öncelikli olarak desteklediğini göstermektedir.",
			themes: [
				{
					heading: "Yavaş Dalga Uykusu ve Bildirimsel Bellek",
					explanation: "Hipokampal keskin dalga-dalgalancıkları neokortikal aktarımı hızlandırır.",
					recordIds: ["R1"],
					evidenceStrength: "guclu",
				},
				{
					heading: "REM Uykusu ve İşlemsel Beceriler",
					explanation: "REM dönemindeki teta salınımları motor beceri kalıcılığını artırır.",
					recordIds: ["R2"],
					evidenceStrength: "celiskili",
				},
			],
			practicalGuidance: [
				"Öğrenme oturumlarından sonraki ilk gece kesintisiz uyku süresi korunmalıdır.",
				"Klinik uyku değerlendirmelerinde REM parçalanması ayrıca izlenmelidir.",
			],
			openQuestions: [
				"Yaşlı yetişkinlerde aynı sinirsel eşleşme korunuyor mu?",
			],
			scores: [
				{ recordId: "R1", relevance: 95, reason: "Doğrudan hipokampal mekanizma" },
				{ recordId: "R2", relevance: 88, reason: "REM ve motor bellek verisi" },
				{ recordId: "R3", relevance: 90, reason: "Konuyla ilgili ancak geri çekilmiş" },
				{ recordId: "R4", relevance: 45, reason: "Düşük alaka" },
			],
			summaries: [
				{
					recordId: "R1",
					summary: "Yavaş dalga uykusu sırasında hipokampal-kortikal eşleşmenin arttığı saptanmıştır.",
					readingDepth: "full_text",
					methodology: "Çift kör polisomnografi ve fMRI",
					sampleOrSetting: "64 sağlıklı yetişkin, uyku laboratuvarı",
					keyFindings: ["Gecikmeli hatırlama %22 arttı", "İğcik yoğunluğu ile güçlü korelasyon"],
					caveat: "Yalnızca tek gece izlem yapılmıştır.",
				},
				{
					recordId: "R2",
					summary: "REM uykusu baskılandığında motor dizi öğrenmesinde belirgin düşüş gözlenmiştir.",
					readingDepth: "abstract_only",
					methodology: "Randomize kontrollü uyku bölme deneyi",
					sampleOrSetting: "40 üniversite öğrencisi",
					keyFindings: ["Motor doğrulukta %14 kayıp"],
					caveat: "Örneklem genç erişkinlerle sınırlıdır.",
				},
			],
			takeaways: Array.from({ length: 8 }, (_, idx) => ({
				text: `Temel çıkarım ${idx + 1}.`,
				recordIds: idx % 2 === 0 ? ["R1"] : ["R2"],
				evidenceLevel: idx === 0 ? "guclu" : idx === 1 ? "sinirli" : "orta",
				singleSource: idx === 1,
				weakEvidence: idx === 1,
			})),
			limitations: ["Örneklemler görece küçüktür."],
			readFullTextIds: ["R1"],
		};

		const rendered = renderQuickScanReport({ inventory, judgment, date: "2026-11-22" });
		assert.equal(rendered.lint.ok, true);
		assert.equal(rendered.stats.fullTextCount, 1);
		assert.equal(rendered.stats.passingCount, 2);

		// Required headings list includes the new direct answer heading
		assert.ok(QUICK_SCAN_REQUIRED_HEADINGS.includes("Soruya Doğrudan Yanıt ve Sentez"));

		// Reader-first section order
		const orderedHeadings = [
			"## Soruya Doğrudan Yanıt ve Sentez",
			"## Tematik Analiz ve Bulgular",
			"## Çıkarımlar",
			"## Pratik Değerlendirme ve Açık Sorular",
			"## Eşik Üstü Özetler (≥85)",
			"## Sınırlamalar",
			"## Sonuç Listesi (azalan alaka)",
			"## Kapsam Tablosu",
			"## Kimlik ve Erişim Günlüğü",
			"## Kaynakça",
		];
		let prevIdx = -1;
		for (const heading of orderedHeadings) {
			const idx = rendered.final.indexOf(heading);
			assert.ok(idx > prevIdx, `Bölüm sırası hatalı veya eksik: ${heading}`);
			prevIdx = idx;
		}

		// Rich synthesis content & ASCII normalization
		assert.match(rendered.final, /_Kanıt düzeyi: güçlü_/);
		assert.match(rendered.final, /_Kanıt düzeyi: çelişkili_/);
		assert.match(rendered.final, /8\. Temel çıkarım 8\. \(#3\) — _kanıt: orta_/);
		assert.match(rendered.final, /— _kanıt: sınırlı, tek kaynak, kanıt zayıf_/);
		assert.match(rendered.final, /### Uygulamaya Yönelik Notlar/);
		assert.match(rendered.final, /### Açık Kalan Sorular/);
		assert.match(rendered.final, /İnceleme düzeyi: Tam metin incelendi/);
		assert.match(rendered.final, /İnceleme düzeyi: Özet ve üstveri/);
		assert.match(rendered.final, /- \*\*Yöntem:\*\* Çift kör polisomnografi ve fMRI/);
		assert.match(rendered.final, /- \*\*Örneklem ve Bağlam:\*\* 64 sağlıklı yetişkin, uyku laboratuvarı/);
		assert.match(rendered.final, /- \*\*Öne Çıkan Bulgular:\*\* Gecikmeli hatırlama %22 arttı; İğcik yoğunluğu ile güçlü korelasyon/);
		assert.match(rendered.final, /- \*\*Sınırlılık:\*\* Yalnızca tek gece izlem yapılmıştır\./);
		assert.match(rendered.final, /⚠ geri çekilmiş/);
		assert.match(rendered.final, /\(bütünlük: doğrulandı\)/);
		assert.match(rendered.final, /\(bütünlük: düzeltilmiş\)/);
		assert.match(rendered.final, /\(bütünlük: yayın içi uyarı\)/);
		assert.match(rendered.final, /\(bütünlük: geri çekilmiş\)/);

		// Absence of legacy / English parenthetical / clunky strings
		for (const forbidden of ["Lite tarama", "(clean)", "(retracted)", "deterministik motor"]) {
			assert.equal(rendered.final.includes(forbidden), false, `İstenmeyen ifade bulundu: ${forbidden}`);
			assert.equal(rendered.provenance.includes(forbidden), false, `Provenance içinde istenmeyen ifade: ${forbidden}`);
		}

		// Provenance additions
		assert.match(rendered.provenance, /- \*\*Taranan kaynaklar:\*\*/);
		assert.match(rendered.provenance, /- \*\*Tam metin okunan kayıtlar:\*\* R1/);
	});

	it("rejects retracted or unknown recordIds in themes[]", () => {
		const inventory = makeRichInventory();
		const base = {
			schemaVersion: 1,
			title: "Test",
			question: "Soru?",
			scores: [
				{ recordId: "R1", relevance: 92, reason: "İlgili" },
				{ recordId: "R2", relevance: 90, reason: "İlgili" },
				{ recordId: "R3", relevance: 88, reason: "Geri çekilmiş" },
				{ recordId: "R4", relevance: 40, reason: "Düşük" },
			],
			summaries: [
				{ recordId: "R1", summary: "Özet 1." },
				{ recordId: "R2", summary: "Özet 2." },
			],
			takeaways: [{ text: "Çıkarım.", recordIds: ["R1"] }],
			limitations: [],
		};

		const withRetractedTheme = validateQuickScanJudgment(
			{
				...base,
				themes: [{ heading: "Tema", explanation: "Açıklama.", recordIds: ["R3"] }],
			},
			inventory,
		);
		assert.equal(withRetractedTheme.ok, false);
		assert.ok(withRetractedTheme.errors.some((e) => e.path === "/themes/0/recordIds" && e.message.includes("Geri çekilmiş")));

		const withUnknownTheme = validateQuickScanJudgment(
			{
				...base,
				themes: [{ heading: "Tema", explanation: "Açıklama.", recordIds: ["R999"] }],
			},
			inventory,
		);
		assert.equal(withUnknownTheme.ok, false);
		assert.ok(withUnknownTheme.errors.some((e) => e.path === "/themes/0/recordIds" && e.message.includes("bilinmeyen")));
	});

	it("rejects unknown claims on summaries[] in schema check while stripping claims cleanly in validateQuickScanJudgment", () => {
		const inventory = makeRichInventory();
		const rawWithClaims = {
			schemaVersion: 1,
			title: "Test",
			question: "Soru?",
			scores: [
				{ recordId: "R1", relevance: 92, reason: "İlgili" },
				{ recordId: "R2", relevance: 90, reason: "İlgili" },
				{ recordId: "R3", relevance: 40, reason: "Geri çekilmiş" },
				{ recordId: "R4", relevance: 40, reason: "Düşük" },
			],
			summaries: [
				{
					recordId: "R1",
					summary: "Özet 1.",
					readingDepth: "full_text",
					methodology: "RCT",
					claims: [{ text: "Yasaklı alan" }],
				},
				{ recordId: "R2", summary: "Özet 2." },
			],
			takeaways: [{ text: "Çıkarım.", recordIds: ["R1"], evidenceLevel: "guclu" }],
			limitations: [],
		};

		const schemaOnly = formatRepairFeedback(QUICK_SCAN_JUDGMENT_SCHEMA, rawWithClaims);
		assert.equal(schemaOnly.ok, false);
		assert.match(schemaOnly.feedback, /izin verilmeyen alan: claims/);

		const validated = validateQuickScanJudgment(rawWithClaims, inventory);
		assert.equal(validated.ok, true);
		assert.equal("claims" in validated.value!.summaries[0]!, false);
		assert.equal(validated.value!.summaries[0]!.readingDepth, "full_text");
		assert.equal(validated.value!.summaries[0]!.methodology, "RCT");
		assert.equal(validated.value!.takeaways[0]!.evidenceLevel, "güçlü");
	});

	it("remains 100% backward-compatible with legacy minimal judgments (lint.ok === true, no Lite tarama)", () => {
		const inventory = makeRichInventory();
		const minimalJudgment = {
			schemaVersion: 1,
			title: "Klasik Minimal Tarama",
			question: "Uyku belleği etkiler mi?",
			scores: [
				{ recordId: "R1", relevance: 91, reason: "Doğrudan" },
				{ recordId: "R2", relevance: 86, reason: "İlgili" },
				{ recordId: "R3", relevance: 30, reason: "Geri çekilmiş" },
				{ recordId: "R4", relevance: 25, reason: "Alakasız" },
			],
			summaries: [
				{ recordId: "R1", summary: "Kısa özet bir." },
				{ recordId: "R2", summary: "Kısa özet iki." },
			],
			takeaways: [{ text: "Uyku bellek pekişmesini destekler.", recordIds: ["R1", "R2"] }],
			limitations: [],
		};

		const rendered = renderQuickScanReport({ inventory, judgment: minimalJudgment, date: "2026-11-22" });
		assert.equal(rendered.lint.ok, true);
		assert.equal(rendered.stats.fullTextCount, 0);
		assert.match(rendered.final, /## Soruya Doğrudan Yanıt ve Sentez\n\nUyku bellek pekişmesini destekler\./);
		assert.match(rendered.final, /Bu taramada tam metin incelenmedi; değerlendirmeler kaynak özetleri ve üstveriye dayanmaktadır\./);
		assert.equal(rendered.final.includes("Lite tarama"), false);
		assert.equal(rendered.provenance.includes("Lite tarama"), false);
		assert.match(rendered.provenance, /Tam metin okunmadı; yalnızca özet ve üstveri incelendi\./);
	});

	it("exports QUICK_SCAN_SUPPORTING_THRESHOLD, upsertRecordsToLibrary, allocateCitationKey, coerces theme/keyFindings aliases, closes unscored bypass, validates readFullTextIds & minItems, and caps mandatory summaries at 12", () => {
		assert.equal(QUICK_SCAN_SUPPORTING_THRESHOLD, 70);
		assert.equal(typeof upsertRecordsToLibrary, "function");
		assert.equal(typeof allocateCitationKey, "function");

		const coerced = coerceJudgmentNumbers({
			schemaVersion: "1",
			themes: [{ title: "Eski Başlık", synthesis: "Eski sentez.", recordIds: ["R1"], evidenceStrength: "guclu" }],
			summaries: [{ recordId: "R1", summary: "Özet.", studyDesign: "rct", effectDirection: "olumlu", keyFindings: "Tek dize bulgu", claims: ["x"] }],
		}) as Record<string, unknown>;
		assert.deepEqual((coerced.themes as Array<Record<string, unknown>>)[0], {
			heading: "Eski Başlık",
			explanation: "Eski sentez.",
			recordIds: ["R1"],
			evidenceStrength: "güçlü",
		});
		assert.deepEqual((coerced.summaries as Array<Record<string, unknown>>)[0], {
			recordId: "R1",
			summary: "Özet.",
			studyDesign: "rct",
			effectDirection: "olumlu",
			keyFindings: ["Tek dize bulgu"],
		});

		const inv = makeRichInventory();
		const unscoredLeak = validateQuickScanJudgment(
			{
				schemaVersion: 1,
				title: "Test",
				question: "Soru?",
				unscoredPolicy: "exclude_below_threshold",
				scores: [
					{ recordId: "R1", relevance: 95, reason: "İyi" },
					{ recordId: "R2", relevance: 90, reason: "İyi" },
					{ recordId: "R3", relevance: 88, reason: "Retracted" },
				],
				themes: [{ heading: "Tema", explanation: "Açıklama.", recordIds: ["R4"] }],
				summaries: [
					{ recordId: "R1", summary: "Özet 1." },
					{ recordId: "R2", summary: "Özet 2." },
					{ recordId: "R4", summary: "Puanlanmamış kayıt." },
				],
				takeaways: [{ text: "Çıkarım.", recordIds: ["R4"] }],
				limitations: [],
			},
			inv,
		);
		assert.equal(unscoredLeak.ok, false);
		assert.ok(unscoredLeak.errors.some((e) => e.path === "/summaries/2/recordId" && e.message.includes("puanlanmamış")));
		assert.ok(unscoredLeak.errors.some((e) => e.path === "/takeaways/0/recordIds" && e.message.includes("puanlanmamış")));
		assert.ok(unscoredLeak.errors.some((e) => e.path === "/themes/0/recordIds" && e.message.includes("puanlanmamış")));

		const emptyIds = validateQuickScanJudgment(
			{
				schemaVersion: 1,
				title: "Test",
				question: "Soru?",
				scores: inv.records.map((r) => ({ recordId: r.recordId, relevance: r.recordId === "R1" ? 90 : 40, reason: "n" })),
				summaries: [{ recordId: "R1", summary: "Özet." }],
				takeaways: [{ text: "Çıkarım.", recordIds: [] }],
				limitations: [],
			},
			inv,
		);
		assert.equal(emptyIds.ok, false);

		const badFullText = validateQuickScanJudgment(
			{
				schemaVersion: 1,
				title: "Test",
				question: "Soru?",
				scores: [
					{ recordId: "R1", relevance: 95, reason: "İyi" },
					{ recordId: "R2", relevance: 90, reason: "İyi" },
					{ recordId: "R3", relevance: 90, reason: "Retracted" },
					{ recordId: "R4", relevance: 40, reason: "Düşük" },
				],
				summaries: [
					{ recordId: "R1", summary: "Özet 1." },
					{ recordId: "R2", summary: "Özet 2." },
				],
				takeaways: [{ text: "Çıkarım.", recordIds: ["R1"] }],
				limitations: [],
				readFullTextIds: ["R3", "R999"],
			},
			inv,
		);
		assert.equal(badFullText.ok, false);
		assert.ok(badFullText.errors.some((e) => e.path === "/readFullTextIds/0" && e.message.includes("Geri çekilmiş")));
		assert.ok(badFullText.errors.some((e) => e.path === "/readFullTextIds/1" && e.message.includes("bilinmeyen")));

		// Mandatory summaries capped at top 12 by relevance + readFullTextIds (>=85)
		const manyRecords = Array.from({ length: 16 }, (_, idx) => ({
			...extractCanonicalRow({ title: `Study ${idx + 1}`, doi: `10.1000/cap.${idx + 1}`, year: 2025 }, "openalex"),
			recordId: `R${idx + 1}`,
			integrity: "clean" as const,
		}));
		const manyInv: ResearchInventory = { ...inv, records: manyRecords, rawCount: 16, duplicates: 0 };
		// R16 has relevance 85 (lowest of 16), R1..R15 have 100..86
		const manyScores = manyRecords.map((r, idx) => ({
			recordId: r.recordId,
			relevance: 100 - idx,
			reason: "İlgili",
		}));
		const top12PlusR16 = [...manyRecords.slice(0, 12), manyRecords[15]!];
		const cappedOk = validateQuickScanJudgment(
			{
				schemaVersion: 1,
				title: "Çoklu Eşik Üstü",
				question: "Soru?",
				scores: manyScores,
				summaries: top12PlusR16.map((r) => ({ recordId: r.recordId, summary: "Özet." })),
				takeaways: [{ text: "Özet çıkarım.", recordIds: ["R1"] }],
				limitations: [],
				readFullTextIds: ["R16"],
			},
			manyInv,
		);
		assert.equal(cappedOk.ok, true, cappedOk.feedback);
	});

	it("renders study-design/preprint badges, R# labels, comparison matrix, supporting 70-84 band, and excludes retracted from aboveThreshold overflow", () => {
		const r1 = {
			...extractCanonicalRow(
				{
					title: "RCT Study on Cats",
					authors: ["Demir A"],
					year: 2025,
					venue: "Vet J",
					doi: "10.1000/m.1",
					publicationTypes: ["Randomized Controlled Trial"],
				},
				"pubmed",
			),
			recordId: "R1",
			integrity: "clean" as const,
		};
		const r2 = {
			...extractCanonicalRow(
				{
					title: "Preprint Systematic Review on Feline Lipids",
					authors: ["Kaya B"],
					year: 2025,
					doi: "10.1101/2025.03.01.111111",
					abstract: "Destekleyici ön baskı özeti.",
				},
				"biorxiv",
			),
			recordId: "R2",
			integrity: "clean" as const,
		};
		const extras = Array.from({ length: 40 }, (_, i) => ({
			...extractCanonicalRow({ title: `Retracted or Low ${i + 3}`, doi: `10.1000/o.${i + 3}`, year: 2022 }, "crossref"),
			recordId: `R${i + 3}`,
			integrity: i === 0 ? ("retracted" as const) : ("clean" as const),
		}));
		const inv: ResearchInventory = {
			...makeRichInventory(),
			records: [r1, r2, ...extras],
			rawCount: 42,
			duplicates: 0,
		};
		const rendered = renderQuickScanReport({
			inventory: inv,
			date: "2026-11-24",
			judgment: {
				schemaVersion: 1,
				title: "Destekleyici ve Matris Testi",
				question: "Soru?",
				scores: [
					{ recordId: "R1", relevance: 92, reason: "Doğrudan RKÇ" },
					{ recordId: "R2", relevance: 76, reason: "İkincil ön baskı bağlamı" },
					{ recordId: "R3", relevance: 95, reason: "Yüksek puanlı ama geri çekilmiş" },
					...extras.slice(1).map((r) => ({ recordId: r.recordId, relevance: 30, reason: "Düşük" })),
				],
				summaries: [
					{
						recordId: "R1",
						summary: "RKÇ olumlu sonuç verdi.",
						readingDepth: "full_text",
						studyDesign: "RCT",
						effectDirection: "olumlu",
						sampleOrSetting: "80 kedi",
						keyFindings: ["Parlaklık skoru yükseldi"],
					},
				],
				takeaways: [{ text: "Ana bulgu RKÇ'den gelir.", recordIds: ["R1"], singleSource: true }],
				limitations: ["Tek birincil RKÇ mevcuttur."],
				readFullTextIds: ["R1"],
			},
		});

		assert.equal(rendered.lint.ok, true);
		assert.match(rendered.final, /## Kanıt Karşılaştırma Matrisi/);
		assert.match(rendered.final, /\| Çalışma \| Tasarım \| Örneklem\/Bağlam \| Yön\/Bulgu \| İnceleme Düzeyi \|/);
		assert.match(rendered.final, /\| #1 \(R1\) · Demir A \(2025\) \| RCT \| 80 kedi \| olumlu: Parlaklık skoru yükseldi \| Tam metin \|/);
		assert.match(rendered.final, /### #1 — RCT Study on Cats \[RCT\]/);
		assert.match(rendered.final, /## Destekleyici Bağlam \(70–84\)/);
		assert.match(rendered.final, /Preprint Systematic Review on Feline Lipids \[Sistematik Derleme\] \[Ön Baskı\]/);
		assert.match(rendered.final, /\| 1 \(R1\) ✅ \|/);
		assert.match(rendered.final, /Eşik üstü 1 ve eşik altı en yüksek 20 kayıt listelendi/);
		assert.equal(rendered.final.includes("Retracted or Low 3"), false);
	});
});
