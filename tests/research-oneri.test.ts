import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

import { registerResearchEngine } from "../extensions/research-tools/engine/research-engine.js";
import { readPromptSpecs } from "../metadata/commands.mjs";
import {
	AUXILIARY_DOC_KINDS,
	AUXILIARY_DOC_SCHEMAS,
	ResearchError,
	renderAuxiliaryDoc,
	validateAuxiliaryDoc,
} from "../scripts/lib/research/index.mjs";

const rootDir = join(import.meta.dirname, "..");

function makeValidOneriPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: 1,
		title: "Türkçe Klinik Metinlerde Büyük Dil Modellerinin Halüsinasyon Azaltma Yöntemleri",
		degreeLevel: "doktora",
		date: "2026-11-24",
		problemStatement:
			"Türkçe klinik not özetlemede büyük dil modelleri kaynak metinde yer almayan tanı ve dozaj bilgileri üretebilmektedir [1].",
		purposeAndSignificance:
			"Bu tez çalışması, erişim destekli üretim ve kaynak temelli doğrulama katmanlarıyla Türkçe klinik metinlerde halüsinasyon oranını ölçülebilir biçimde azaltmayı amaçlamaktadır [1, 2].",
		researchQuestions: [
			"Türkçe klinik özetlemede alıntı doğrulamalı erişim mimarisi olgusal tutarlılığı ne ölçüde artırır?",
			"Klinik alan sözlükleri ve Türkçe tıbbi gömme modelleri halüsinasyon türlerini nasıl etkiler?",
		],
		hypothesesOrAssumptions: [
			"H1: Pasaj düzeyinde kaynak eşlemeli üretim, standart istemlemeye kıyasla olgusal hata oranını anlamlı biçimde düşürür.",
			"Varsayım: Anonimleştirilmiş elektronik sağlık kayıtları klinik dil dağılımını temsil etmektedir.",
		],
		literatureGapSummary:
			"Mevcut çalışmaların büyük bölümü İngilizce klinik derlemlere odaklanmakta, Türkçe tıbbi metinlerde kaynak destekli doğrulama kıyaslaması sınırlı kalmaktadır [2].",
		methodologyPlan:
			"Karşılaştırmalı deneysel tasarım uygulanacak; üç açık ağırlıklı model, hekim onaylı değerlendirme rubriği ve otomatik olgusal tutarlılık ölçütleriyle test edilecektir.",
		ethicsAndKvkkChecklist: {
			ethicsApprovalRequired: true,
			kvkkScope: "6698 sayılı KVKK m. 6 kapsamında özel nitelikli sağlık verisi; yalnız geriye dönük anonimleştirilmiş kayıtlar işlenecektir.",
			informedConsentPlan: "Geriye dönük anonim veri için kurum izni; uzman hekim değerlendiriciler için yazılı aydınlatılmış onam formu alınacaktır.",
			dataRetentionPlan: "Ham erişim anahtarları hastane sunucusu dışına çıkarılmayacak; anonim deney çıktıları şifreli enstitü deposunda 5 yıl saklanıp imha edilecektir.",
			notes: "Veri işleme yalnızca üniversite klinik araştırmalar etik kurulu onayı alındıktan sonra başlatılacaktır.",
		},
		timeline: [
			{ phase: "Literatür ve Etik Başvuru", period: "Ay 1-3", deliverable: "Protokol ve etik kurul başvuru dosyası" },
			{ phase: "Veri Anonimleştirme ve Derlem", period: "Ay 4-6", deliverable: "Anonim Türkçe klinik kıyaslama kümesi" },
			{ phase: "Model Deneyleri ve Değerlendirme", period: "Ay 7-10", deliverable: "Ablasyon sonuçları ve hekim değerlendirmesi" },
			{ phase: "Tez Yazımı ve Savunma", period: "Ay 11-12", deliverable: "Tamamlanmış doktora tezi ve makale taslağı" },
		],
		expectedContributions: [
			"Türkçe klinik metin özetleme için ilk açık değerlendirme protokolü.",
			"Kaynak pasaj doğrulamalı Türkçe tıbbi dil modeli iş hattı.",
		],
		limitations: [
			"Tek merkezli klinik veri dağılımı nedeniyle dış geçerlilik sınırlı olabilir.",
			"Kapalı ağırlıklı ticari modeller veri mahremiyeti gereği deney kapsamı dışında tutulacaktır.",
		],
		sources: [
			{ title: "Clinical LLM Hallucination Survey", url: "https://doi.org/10.1000/clinical-llm" },
			{ title: "Turkish Biomedical NLP Benchmarks", url: "https://dergipark.org.tr/tr/pub/example/article/12345" },
		],
		...overrides,
	};
}

describe("P0-6 Tez Önerisi Paketi (docKind: oneri + /oneri)", () => {
	it("registers oneri in AUXILIARY_DOC_KINDS and AUXILIARY_DOC_SCHEMAS", () => {
		assert.ok(AUXILIARY_DOC_KINDS.includes("oneri"));
		assert.ok(AUXILIARY_DOC_SCHEMAS.oneri);
	});

	it("validates valid oneri payload, normalizes degreeLevel variants, and rejects missing required fields", () => {
		const valid = validateAuxiliaryDoc("oneri", makeValidOneriPayload({ degreeLevel: "YUKSEK LISANS" }));
		assert.equal(valid.ok, true, valid.feedback);
		assert.equal(valid.value?.degreeLevel, "yüksek lisans");

		// Eksik ethicsAndKvkkChecklist reddedilir
		const missingEthics = makeValidOneriPayload();
		delete missingEthics.ethicsAndKvkkChecklist;
		const resEthics = validateAuxiliaryDoc("oneri", missingEthics);
		assert.equal(resEthics.ok, false);
		assert.ok(resEthics.errors.length > 0);

		// Boş researchQuestions (minItems: 1) reddedilir
		const emptyRq = validateAuxiliaryDoc("oneri", makeValidOneriPayload({ researchQuestions: [] }));
		assert.equal(emptyRq.ok, false);

		// Boş timeline (minItems: 1) reddedilir
		const emptyTimeline = validateAuxiliaryDoc("oneri", makeValidOneriPayload({ timeline: [] }));
		assert.equal(emptyTimeline.ok, false);

		// Geçersiz degreeLevel reddedilir
		const badDegree = validateAuxiliaryDoc("oneri", makeValidOneriPayload({ degreeLevel: "lisans" }));
		assert.equal(badDegree.ok, false);

		// Eksik ethicsAndKvkkChecklist alt alanı reddedilir
		const badChecklist = validateAuxiliaryDoc(
			"oneri",
			makeValidOneriPayload({
				ethicsAndKvkkChecklist: {
					ethicsApprovalRequired: true,
					kvkkScope: "KVKK kapsamı",
				},
			}),
		);
		assert.equal(badChecklist.ok, false);
	});

	it("renders all required Turkish sections, ethics/KVKK table, timeline table, bibliography, and enforces citation bounds", () => {
		const res = renderAuxiliaryDoc({
			docKind: "oneri",
			slug: "turkce-klinik-llm",
			payload: makeValidOneriPayload(),
			date: "2026-11-24",
		});

		assert.equal(res.lint.ok, true);
		assert.equal(res.defaultOutputPath, "outputs/turkce-klinik-llm-oneri.md");
		assert.equal(res.defaultProvenancePath, "outputs/turkce-klinik-llm-oneri.provenance.md");
		assert.ok(res.provenance);

		for (const heading of [
			"## Problem Durumu",
			"## Amaç ve Önem",
			"## Araştırma Soruları",
			"## Hipotezler / Varsayımlar",
			"## Literatür Boşluğu",
			"## Yöntem Planı",
			"## Etik Kurul ve KVKK Kontrol Listesi",
			"## Zaman Çizelgesi",
			"## Beklenen Katkılar",
			"## Sınırlılıklar",
			"## Kaynakça",
		]) {
			assert.ok(res.markdown.includes(heading), `Eksik bölüm başlığı: ${heading}`);
		}

		assert.match(res.markdown, /- \*\*Düzey:\*\* Doktora/);
		assert.match(res.markdown, /\| Etik Kurul Onayı \| Gerekli \(başvuru planlanmalı\) \|/);
		assert.match(res.markdown, /\| KVKK Kapsamı \| 6698 sayılı KVKK/);
		assert.match(res.markdown, /\| Aydınlatılmış Onam Planı \|/);
		assert.match(res.markdown, /\| Veri Saklama ve Anonimleştirme Planı \|/);
		assert.match(res.markdown, /\| Ek Etik \/ KVKK Notları \|/);
		assert.match(res.markdown, /\| Aşama \| Dönem \| Çıktı \/ Teslimat \|/);
		assert.match(res.markdown, /\| Literatür ve Etik Başvuru \| Ay 1-3 \|/);
		assert.match(res.markdown, /1\. Clinical LLM Hallucination Survey — https:\/\/doi\.org\/10\.1000\/clinical-llm/);

		// Boş opsiyonel diziler (hypothesesOrAssumptions, expectedContributions, limitations) linter hatası üretmez
		const minimalArrays = renderAuxiliaryDoc({
			docKind: "oneri",
			slug: "minimal-oneri",
			payload: makeValidOneriPayload({
				degreeLevel: "makale",
				hypothesesOrAssumptions: [],
				expectedContributions: [],
				limitations: [],
				ethicsAndKvkkChecklist: {
					ethicsApprovalRequired: false,
					kvkkScope: "Kişisel veri işlenmemektedir.",
					informedConsentPlan: "İnsan katılımcı bulunmadığından onam gerekmemektedir.",
					dataRetentionPlan: "Açık lisanslı kıyaslama verileri sürüm kontrolünde saklanacaktır.",
				},
			}),
			date: "2026-11-24",
		});
		assert.equal(minimalArrays.lint.ok, true);
		assert.match(minimalArrays.markdown, /Gerekmiyor \(muafiyet gerekçesi belgelenmelidir\)/);

		// Sahipsiz [9] atıfı reddedilir
		assert.throws(
			() =>
				renderAuxiliaryDoc({
					docKind: "oneri",
					slug: "bad-cit-oneri",
					payload: makeValidOneriPayload({
						problemStatement: "Desteksiz atıf [9] reddedilmelidir.",
					}),
				}),
			(err: unknown) => err instanceof ResearchError && err.code === "E_AUX_LINT",
		);
	});

	it("wires docKind: oneri end-to-end through katip_arastirma(islem: belge_uret)", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "katip-oneri-"));
		mkdirSync(join(workspace, "outputs"), { recursive: true });
		try {
			const tools = new Map<
				string,
				Tool & { prepareArguments?: (args: unknown) => unknown; execute?: (...args: unknown[]) => Promise<unknown> }
			>();
			registerResearchEngine({
				on() {},
				registerTool(tool: Tool) {
					tools.set(tool.name, tool as never);
				},
				events: { on: () => () => undefined, emit: () => undefined },
			} as never);
			const engine = tools.get("katip_arastirma")!;

			const prepared = engine.prepareArguments!({
				islem: "belge_uret",
				slug: "klinik-llm-oneri",
				docKind: "oneri",
				payload: makeValidOneriPayload(),
			}) as ToolCall["arguments"];

			const validated = validateToolArguments(engine, {
				type: "toolCall",
				id: "tc-oneri-1",
				name: "katip_arastirma",
				arguments: prepared,
			});

			const outcome = (await engine.execute!("tc-oneri-1", validated, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				details: { outputPath: string; provenancePath: string };
			};

			assert.notEqual(outcome.isError, true);
			assert.equal(outcome.details.outputPath, "outputs/klinik-llm-oneri-oneri.md");
			assert.equal(outcome.details.provenancePath, "outputs/klinik-llm-oneri-oneri.provenance.md");
			assert.equal(existsSync(join(workspace, "outputs/klinik-llm-oneri-oneri.md")), true);
			assert.equal(existsSync(join(workspace, "outputs/klinik-llm-oneri-oneri.provenance.md")), true);

			// Eksik alanla çağrıldığında oneri minimal iskelet ipucu döner
			const badPrep = engine.prepareArguments!({
				islem: "belge_uret",
				slug: "hatali-oneri",
				docKind: "oneri",
				payload: { title: "Eksik Öneri" },
			}) as ToolCall["arguments"];
			const badValidated = validateToolArguments(engine, {
				type: "toolCall",
				id: "tc-oneri-2",
				name: "katip_arastirma",
				arguments: badPrep,
			});
			const badOutcome = (await engine.execute!("tc-oneri-2", badValidated, undefined, undefined, { cwd: workspace })) as {
				isError?: boolean;
				content: Array<{ text: string }>;
			};
			assert.equal(badOutcome.isError, true);
			assert.match(badOutcome.content[0]!.text, /Beklenen minimal JSON iskeleti \(oneri\)/);
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("prompts/oneri.md uses LF line endings and parses cleanly via Pi parseFrontmatter and readPromptSpecs", () => {
		const promptPath = join(rootDir, "prompts", "oneri.md");
		const raw = readFileSync(promptPath, "utf8");

		assert.equal(raw.includes("\r\n"), false, "prompts/oneri.md LF (\\n) satır sonu kullanmalıdır");
		assert.match(raw, /ğ→g, ü→u, ş→s, ı\/İ→i, ö→o, ç→c/);
		assert.match(raw, /2–5 somut çekirdek terim/);
		assert.match(raw, /docKind.*oneri/);
		assert.match(raw, /KVKK/);

		const parsed = parseFrontmatter(raw);
		const fm = parsed.frontmatter as Record<string, unknown>;
		assert.equal(fm.args, "<konu>");
		assert.equal(fm.section, "Araştırma İş Akışları");
		assert.equal(fm.topLevelCli, true);
		assert.match(String(fm.description), /[çğıöşüÇĞİÖŞÜ]/);
		assert.equal(String(fm.description).includes(":"), false, "description tırnaksız iki nokta içermemeli");

		const specs = readPromptSpecs(rootDir);
		const oneriSpec = specs.find((spec) => spec.name === "oneri");
		assert.ok(oneriSpec, "readPromptSpecs içinde oneri bulunamadı");
		assert.equal(oneriSpec.args, "<konu>");
		assert.equal(oneriSpec.section, "Araştırma İş Akışları");
		assert.equal(oneriSpec.topLevelCli, true);
		assert.match(oneriSpec.description, /[çğıöşüÇĞİÖŞÜ]/);
	});
});
