import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { ResearchError, renderAuxiliaryDoc, type AuxiliaryDocKind } from "../scripts/lib/research/index.mjs";

function makeTempWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-aux-"));
	mkdirSync(join(root, "outputs"), { recursive: true });
	return root;
}

const SAMPLE_SOURCES = [{ title: "Örnek Makale", url: "https://example.org/paper" }];

describe("research auxiliary document renderer", () => {
	it("renders all 8 auxiliary docKinds deterministically with enum normalization and lint enforcement", () => {
		const samples: Record<AuxiliaryDocKind, Record<string, unknown>> = {
			ozet: {
				title: "Attention Is All You Need",
				source: "https://arxiv.org/abs/1706.03762",
				tierLabel: "1",
				claims: ["Öz-dikkat mekanizması yinelemeli ağları ortadan kaldırır."],
				context: "Dizi modellemede paralel eğitim ihtiyacını hedefler.",
				keyPoints: ["Çok başlı dikkat mimarisi."],
				limitations: ["Uzun dizilerde karesel bellek maliyeti."],
				nextQuestions: ["Seyrek dikkat yaklaşımları doğruluğu korur mu?"],
				assessment: "Temel mimari referans çalışmasıdır.",
				sources: SAMPLE_SOURCES,
			},
			karsilastir: {
				title: "Seyrek Dikkat Yöntemleri",
				topic: "Uzun bağlam dikkat mekanizmaları",
				matrix: [{ source: "S1", claim: "Bellek %40 düşer", evidenceType: "Deneysel", caveats: "Tek veri kümesi", confidence: "Orta" }],
				consensus: ["Bellek tasarrufu belirgindir."],
				disagreements: ["Doğruluk kaybı görev türüne göre değişir."],
				uncertainties: ["1M token üstü ölçekleme belirsizdir."],
				sources: SAMPLE_SOURCES,
			},
			denetle: {
				title: "Kod ve Makale Denetimi",
				paperRef: "arXiv:2401.00001",
				repoRef: "https://github.com/org/repo",
				summary: "Varsayılan öğrenme oranı makaleden farklıdır.",
				checks: [{ claim: "lr=1e-4", reported: "1e-4", actualCode: "3e-4", status: "UYUMSUZ", risk: "Yüksek" }],
				missingCode: ["Ablasyon betiği depoda yok."],
				unclearDefaults: ["Batch size belirtilmemiş."],
				reproductionRisks: ["Tohum sabitlenmemiş."],
				sources: SAMPLE_SOURCES,
			},
			incele: {
				title: "Makale Eleştirisi",
				documentRef: "papers/taslak.md",
				verificationStatus: "blocked",
				blockedReason: "Ek veri kümesi indirme bağlantısı 403 döndü.",
				overallAssessment: "Yöntem bölümü net ancak veri erişimi engelli.",
				strengths: ["Temiz problem tanımı."],
				criticalIssues: [{ id: "C1", text: "Veri kümesi doğrulanamadı.", section: "Yöntem", quote: "Dataset link..." }],
				majorIssues: [],
				minorIssues: [],
				reproducibility: "Kod eksikliği nedeniyle kısıtlı.",
				recommendation: "Veri bağlantısını düzeltin.",
				sources: SAMPLE_SOURCES,
			},
			tarif: {
				title: "Matematiksel Akıl Yürütme SFT",
				targetTask: "Küçük model ince ayarı",
				recommendation: "İlk olarak LoRA + GSM8K tarifi denenmelidir.",
				recipes: [
					{
						name: "LoRA-GSM8K",
						source: "Paper A",
						result: "72.4% GSM8K",
						dataset: "openai/gsm8k",
						method: "LoRA SFT",
						hyperparameters: "lr=2e-5, r=16",
						compute: "1x A100 2 saat",
						codeOrDocs: "scripts/train.py",
						status: "VERIFIED",
					},
				],
				datasetNotes: ["train/test ayrımı doğrulandı."],
				implementationPlan: ["Ortamı kur ve betiği çalıştır."],
				knownGaps: ["Çok dilli değerlendirme eksik."],
				sources: SAMPLE_SOURCES,
			},
			taslak: {
				title: "Deterministik Araştırma Raporları",
				abstract: "Bu çalışma yapısal şablonların çıktı tutarlılığını inceler.",
				problemStatement: "Serbest üretim modelden modele sapmaktadır.",
				relatedWork: "Önceki çalışmalar şema kısıtlarını önermektedir.",
				methodOrSynthesis: "TypeBox doğrulamalı şablon motoru kullanılmıştır.",
				evidenceOrExperiments: "Birim testlerde sıfır şema hatası gözlenmiştir.",
				limitations: "Yalnız Türkçe şablonlar test edilmiştir.",
				conclusion: "Şema kısıtlı üretim kararlılığı artırır.",
				sources: SAMPLE_SOURCES,
			},
			tekrarla: {
				title: "Tekrarlama Deneyi",
				paperRef: "https://arxiv.org/abs/2401.00001",
				repoRef: "https://github.com/org/repo",
				environment: "Python 3.11 + CUDA 12.1",
				claimsMatrix: [{ claim: "F1 %92", dataset: "SQuAD", metric: "F1", codePath: "eval.py", status: "tekrarlandı" }],
				checks: ["pytest geçti"],
				rawOutputPaths: ["logs/eval.txt"],
				gaps: ["Tek tohum"],
				sources: SAMPLE_SOURCES,
			},
			oneri: {
				title: "Türkçe Klinik Özetleme Önerisi",
				degreeLevel: "YUKSEK LISANS",
				problemStatement: "Klinik metin özetlemede olgusal sapmalar gözlenmektedir.",
				purposeAndSignificance: "Kaynak temelli doğrulama ile doğruluğu artırmak hedeflenir.",
				researchQuestions: ["Pasaj eşleme olgusal hataları ne ölçüde azaltır?"],
				hypothesesOrAssumptions: ["H1: Pasaj doğrulaması hata oranını azaltır."],
				literatureGapSummary: "Türkçe klinik derlemler üzerinde karşılaştırmalı değerlendirme sınırlıdır.",
				methodologyPlan: "Açık ağırlıklı modellerle kontrollü kıyaslama yapılacaktır.",
				ethicsAndKvkkChecklist: {
					ethicsApprovalRequired: true,
					kvkkScope: "Anonimleştirilmiş geriye dönük kayıtlar işlenecektir.",
					informedConsentPlan: "Kurum izni ve uzman değerlendirici onamı alınacaktır.",
					dataRetentionPlan: "Veriler şifreli enstitü deposunda 5 yıl saklanacaktır.",
				},
				timeline: [{ phase: "Etik ve Hazırlık", period: "Ay 1-2", deliverable: "Etik başvuru dosyası" }],
				expectedContributions: ["Türkçe klinik değerlendirme protokolü."],
				limitations: ["Tek merkezli veri kümesi."],
				sources: SAMPLE_SOURCES,
			},
		};

		for (const [kind, payload] of Object.entries(samples) as Array<[AuxiliaryDocKind, Record<string, unknown>]>) {
			const res = renderAuxiliaryDoc({ docKind: kind, slug: `test-${kind}`, payload, date: "2026-11-21" });
			assert.equal(res.lint.ok, true, `${kind} lint failed`);
			assert.ok(res.markdown.length > 100);
			if (kind === "denetle") assert.match(res.markdown, /\| uyumsuz \|/);
			if (kind === "incele") assert.match(res.markdown, /\*\*Verification:\*\* BLOCKED/);
			if (kind === "tarif") {
				assert.ok(res.provenance);
				assert.match(res.markdown, /\| verified \|/);
			}
			if (kind === "taslak") assert.equal(res.defaultOutputPath, "papers/test-taslak.md");
			if (kind === "oneri") {
				assert.equal(res.defaultOutputPath, "outputs/test-oneri-oneri.md");
				assert.match(res.markdown, /- \*\*Düzey:\*\* Yüksek Lisans/);
			}
		}

		// Linter rejects placeholder tokens
		assert.throws(
			() =>
				renderAuxiliaryDoc({
					docKind: "ozet",
					slug: "bad-ozet",
					payload: { ...samples.ozet, context: "Buraya [baslik] eklenecek." },
				}),
			(err: unknown) => err instanceof ResearchError && err.code === "E_AUX_LINT",
		);
	});

	it("katip_arastirma(islem: belge_uret) handles stringified JSON, null optionals, and writes tarif + taslak files", async () => {
		const workspace = makeTempWorkspace();
		try {
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engineTool = tools.get("katip_arastirma")!;

			const rawPayload = [
				"```json",
				JSON.stringify({
					title: "Test Tarifi",
					targetTask: "LoRA",
					recommendation: "Tarif 1",
					recipes: [
						{
							name: "R1",
							source: "S1",
							result: "80%",
							dataset: "D1",
							method: "LoRA",
							hyperparameters: "lr=1e-4",
							compute: "1 GPU",
							codeOrDocs: "run.py",
							status: "verified",
						},
					],
					datasetNotes: ["Temiz."],
					implementationPlan: ["Çalıştır."],
					knownGaps: ["Yok."],
					sources: SAMPLE_SOURCES,
				}),
				"```",
			].join("\n");

			const prepared = engineTool.prepareArguments!({
				islem: "belge_uret",
				slug: "lora-deneyi",
				docKind: "tarif",
				payload: rawPayload,
				documentPath: null,
				outputPath: null,
			}) as ToolCall["arguments"];

			const validated = validateToolArguments(engineTool, {
				type: "toolCall",
				id: "tc-aux-1",
				name: "katip_arastirma",
				arguments: prepared,
			});
			const outcome = (await engineTool.execute!("tc-aux-1", validated, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { outputPath: string; provenancePath: string };
			};
			assert.notEqual(outcome.isError, true);
			assert.equal(existsSync(join(workspace, "outputs/lora-deneyi-recipe.md")), true);
			assert.equal(existsSync(join(workspace, "outputs/lora-deneyi-recipe.provenance.md")), true);
			assert.match(readFileSync(join(workspace, "outputs/lora-deneyi-recipe.provenance.md"), "utf8"), /Doğrulanan/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("Faz 4: tekrarla docKind, tüm yardımcı türler için .provenance.md, sahipsiz [99] atıf reddi ve -2 çakışma koruması", async () => {
		const workspace = makeTempWorkspace();
		try {
			const tools = new Map<string, Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			const tekPayload = {
				schemaVersion: 1,
				title: "Tekrarlama Deneyi",
				paperRef: "https://arxiv.org/abs/2401.00001",
				repoRef: "https://github.com/org/repo",
				environment: "Python 3.11 + CUDA 12.1",
				claimsMatrix: [{ claim: "F1 %92", dataset: "SQuAD", metric: "F1", codePath: "eval.py", status: "tekrarlandı" }],
				checks: ["pytest geçti"],
				rawOutputPaths: ["logs/eval.txt"],
				gaps: ["Tek tohum"],
				sources: [{ title: "Makale", url: "https://arxiv.org/abs/2401.00001" }],
			};
			const callAux = async (slug: string, docKind: string, payload: unknown) => {
				const prep = engine.prepareArguments!({ islem: "belge_uret", slug, docKind, payload }) as ToolCall["arguments"];
				return (await engine.execute!("tc-aux", validateToolArguments(engine, { type: "toolCall", id: "tc-aux", name: "katip_arastirma", arguments: prep }), undefined, undefined, { cwd: workspace })) as {
					isError?: boolean;
					content: Array<{ text: string }>;
					details: { outputPath: string; provenancePath: string | null };
				};
			};

			const t1 = await callAux("rep-test", "tekrarla", tekPayload);
			assert.notEqual(t1.isError, true);
			assert.equal(t1.details.outputPath, "outputs/rep-test-reproduction.md");
			assert.equal(t1.details.provenancePath, "outputs/rep-test-reproduction.provenance.md");
			assert.equal(existsSync(join(workspace, "outputs/rep-test-reproduction.provenance.md")), true);

			// İkinci çağrıda üzerine yazmaz, -2 soneki üretir
			const t2 = await callAux("rep-test", "tekrarla", tekPayload);
			assert.notEqual(t2.isError, true);
			assert.equal(t2.details.outputPath, "outputs/rep-test-reproduction-2.md");

			// Sahipsiz [99] atıf reddedilir
			const badCit = await callAux("rep-bad", "tekrarla", {
				...tekPayload,
				checks: ["Sonuç doğrulandı [99]."],
			});
			assert.equal(badCit.isError, true);
			assert.match(badCit.content[0]!.text, /E_AUX_CITATION_OUT_OF_RANGE|aralığı/u);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
