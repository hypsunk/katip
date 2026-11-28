import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	KAYNAK_TOOL_PARAMS,
	TEZ_TOOL_PARAMS,
	createReferenceThesisHandlers,
	registerReferenceThesisTools,
	type PiToolOutcome,
} from "../extensions/research-tools/engine/reference-thesis-tools.js";
import { renderOneri } from "../scripts/lib/research/render-auxiliary-extra.mjs";
import { readThesisManifest } from "../scripts/lib/research/thesis-assembler.mjs";

function makeWorkspace(): { workspace: string; cleanup: () => void } {
	const workspace = mkdtempSync(join(tmpdir(), "katip-w2-pi-ref-thesis-"));
	mkdirSync(join(workspace, "outputs", ".drafts"), { recursive: true });
	return { workspace, cleanup: () => rmSync(workspace, { recursive: true, force: true }) };
}

function writeSampleBib(workspace: string, fileName = "refs.bib"): void {
	writeFileSync(
		join(workspace, fileName),
		[
			"@article{yilmaz2024,",
			"  author = {Yılmaz, Ahmet and Kaya, Zeynep},",
			"  title = {Yapay Zeka Destekli Klinik Sentez},",
			"  journal = {Türk Tıp Dergisi},",
			"  year = {2024},",
			"  volume = {14},",
			"  number = {2},",
			"  pages = {10-22},",
			"  doi = {10.1038/clean.2024}",
			"}",
			"@article{cekilmis2020,",
			"  author = {Demir, Ali},",
			"  title = {Geri Çekilmiş Klinik Deneme},",
			"  journal = {Deney Dergisi},",
			"  year = {2020},",
			"  doi = {10.1002/retracted.2020}",
			"}",
		].join("\n"),
		"utf8",
	);
}

function writeRetractionCsv(workspace: string): string {
	const csvPath = join(workspace, "retraction-watch.csv");
	writeFileSync(
		csvPath,
		[
			"Record ID,Title,Subject,Institution,Date,Reason,RetractionDOI,OriginalPaperDOI,RetractionNature,Paywalled,Notes",
			"1,Geri Çekilmiş Klinik Deneme,Tıp,Örnek Üni,2021/06/15,Data Fabrication,10.1002/ret.notice,10.1002/retracted.2020,Retraction,No,",
		].join("\n"),
		"utf8",
	);
	return csvPath;
}

describe("registerReferenceThesisTools: kayıt ve şema denetimi", () => {
	it("katip_kaynak ve katip_tez araçlarını additionalProperties:false şemalarıyla kaydeder", async () => {
		const registered = new Map<string, { parameters: Record<string, unknown>; execute: (...args: unknown[]) => Promise<PiToolOutcome> }>();
		const mockPi = {
			registerTool(spec: { name: string; parameters: Record<string, unknown>; execute: (...args: unknown[]) => Promise<PiToolOutcome> }) {
				registered.set(spec.name, spec);
			},
		} as unknown as ExtensionAPI;

		registerReferenceThesisTools(mockPi);
		assert.equal(registered.has("katip_kaynak"), true);
		assert.equal(registered.has("katip_tez"), true);
		assert.equal((KAYNAK_TOOL_PARAMS as unknown as Record<string, unknown>).additionalProperties, false);
		assert.equal((TEZ_TOOL_PARAMS as unknown as Record<string, unknown>).additionalProperties, false);

		const { workspace, cleanup } = makeWorkspace();
		try {
			const kaynakTool = registered.get("katip_kaynak")!;
			const listOut = await kaynakTool.execute("t1", { islem: "liste" }, undefined, undefined, { cwd: workspace });
			assert.equal(listOut.isError, undefined);
			assert.match(listOut.content[0]!.text, /boş/u);
			assert.equal(listOut.structuredContent.total, 0);
		} finally {
			cleanup();
		}
	});
});

describe("katip_kaynak: ice_aktar, liste, coz ve dogrula", () => {
	it("ice_aktar, liste, coz (apa/isnad/vancouver) ve dogrula (temiz + kati hata) akışlarını çalıştırır", async () => {
		const { workspace, cleanup } = makeWorkspace();
		try {
			writeSampleBib(workspace);
			const cachePath = writeRetractionCsv(workspace);
			const { executeKaynak } = createReferenceThesisHandlers({ integrityOptions: { cachePath } });

			const imp = await executeKaynak({ islem: "ice_aktar", dosya: "refs.bib" }, workspace);
			assert.equal(imp.isError, undefined);
			assert.equal(imp.structuredContent.added, 2);
			assert.match(imp.content[0]!.text, /2 eklendi/u);

			const listRes = await executeKaynak({ islem: "liste", stil: "vancouver", dil: "tr-TR" }, workspace);
			assert.equal(listRes.isError, undefined);
			assert.equal(listRes.structuredContent.total, 2);
			assert.match(listRes.content[0]!.text, /Yılmaz A, Kaya Z/u);

			writeFileSync(join(workspace, "outputs", "draft.md"), "Klinik bulgu önemlidir [@yilmaz2024].\n", "utf8");

			const apaRes = await executeKaynak(
				{ islem: "coz", dosya: "outputs/draft.md", cikti: "outputs/apa.md", stil: "apa", dil: "tr-TR" },
				workspace,
			);
			assert.equal(apaRes.isError, undefined);
			assert.equal(apaRes.structuredContent.style, "apa");
			assert.match(readFileSync(join(workspace, "outputs", "apa.md"), "utf8"), /\(Yılmaz (&|ve) Kaya, 2024\)/u);

			const isnadRes = await executeKaynak(
				{ islem: "coz", dosya: "outputs/draft.md", cikti: "outputs/isnad.md", stil: "isnad", dil: "tr-TR" },
				workspace,
			);
			assert.equal(isnadRes.isError, undefined);
			assert.match(readFileSync(join(workspace, "outputs", "isnad.md"), "utf8"), /\(Yılmaz - Kaya, 2024\)/u);

			const vancRes = await executeKaynak(
				{ islem: "coz", dosya: "outputs/draft.md", cikti: "outputs/vancouver.md", stil: "vancouver", dil: "tr-TR" },
				workspace,
			);
			assert.equal(vancRes.isError, undefined);
			assert.equal(vancRes.structuredContent.style, "vancouver");
			assert.match(readFileSync(join(workspace, "outputs", "vancouver.md"), "utf8"), /\(1\)/u);

			// Çevrimdışı doğrulama: kati:false uyarır ama isError dönmez; kati:true isError:true döner
			const warnOnly = await executeKaynak({ islem: "dogrula", cevrimdisi: true, kati: false }, workspace);
			assert.equal(warnOnly.isError, undefined);
			assert.equal(warnOnly.structuredContent.hasCritical, true);
			assert.match(warnOnly.content[0]!.text, /GERİ ÇEKİLMİŞ/u);

			const strictFail = await executeKaynak({ islem: "dogrula", cevrimdisi: true, kati: true }, workspace);
			assert.equal(strictFail.isError, true);
			assert.equal((strictFail.structuredContent.summary as { retracted: number }).retracted, 1);

			// Yalnız temiz kaynaklı kütüphanede kati:true temiz geçmeli
			writeFileSync(
				join(workspace, "clean.bib"),
				"@article{clean2024, author={Yılmaz, Ahmet}, title={Temiz Çalışma}, year={2024}, doi={10.1038/clean.2024}}\n",
				"utf8",
			);
			await executeKaynak({ islem: "ice_aktar", dosya: "clean.bib", kutuphane: "outputs/.library/clean.json" }, workspace);
			const cleanOk = await executeKaynak(
				{ islem: "dogrula", kutuphane: "outputs/.library/clean.json", cevrimdisi: true, kati: true },
				workspace,
			);
			assert.equal(cleanOk.isError, undefined);
			assert.equal(cleanOk.structuredContent.hasCritical, false);
		} finally {
			cleanup();
		}
	});
});

describe("katip_tez: baslat (tohum), durum ve birlestir (tutarlılık + doğrulama)", () => {
	it("oneriSlug ve literaturSlug ile tohum aktarır, durum ve birlestir + dogrula + kati akışını yürütür", async () => {
		const { workspace, cleanup } = makeWorkspace();
		try {
			const cachePath = writeRetractionCsv(workspace);
			const { executeKaynak, executeTez } = createReferenceThesisHandlers({ integrityOptions: { cachePath } });
			writeSampleBib(workspace);
			await executeKaynak({ islem: "ice_aktar", dosya: "refs.bib" }, workspace);

			const oneri = renderOneri(
				{
					schemaVersion: 1,
					title: "Klinik Doğrulama Tezi",
					degreeLevel: "doktora",
					problemStatement: "Klinik sentezlerde kaynak bütünlüğü denetimi eksiktir.",
					purposeAndSignificance: "Uçtan uca doğrulama hattı geliştirilecektir.",
					researchQuestions: ["S1: Geri çekilmiş kaynaklar nasıl engellenir?"],
					hypothesesOrAssumptions: ["H1: Otomatik denetim hatayı düşürür."],
					literatureGapSummary: "Türkçe derlemler sınırlıdır.",
					methodologyPlan: "Sistematik tarama ve doğrulama deneyi uygulanacaktır.",
					ethicsAndKvkkChecklist: {
						ethicsApprovalRequired: false,
						kvkkScope: "Kişisel veri işlenmeyecektir",
						informedConsentPlan: "Gerekmiyor",
						dataRetentionPlan: "Açık kaynak bibliyografik kayıtlar",
					},
					timeline: [{ phase: "Faz 1", period: "Ay 1-2", deliverable: "Literatür" }],
					expectedContributions: ["Açık doğrulama aracı"],
					limitations: ["Açık erişim kapsamı"],
					sources: [{ title: "Standart", url: "https://example.org/s" }],
				},
				"2026-11-27",
			);
			writeFileSync(join(workspace, "outputs", "tez-oneri-oneri.md"), oneri.markdown, "utf8");
			writeFileSync(
				join(workspace, "outputs", "tez-lit.md"),
				"# Literatür\n\nÖnceki bulgular [@yilmaz2024; @cekilmis2020] ile özetlenir. Bakınız Tablo 9.\n",
				"utf8",
			);

			const startRes = await executeTez(
				{
					islem: "baslat",
					slug: "klinik-doktora",
					oneriSlug: "tez-oneri",
					literaturSlug: "tez-lit",
					profil: "kaeu",
					stil: "vancouver",
					dil: "tr-TR",
				},
				workspace,
			);
			assert.equal(startRes.isError, undefined);
			const manifest = readThesisManifest(workspace, "klinik-doktora");
			assert.equal(manifest.title, "Klinik Doğrulama Tezi");
			assert.equal(manifest.profile, "kaeu");
			assert.equal(manifest.citationStyle, "vancouver");

			const statusRes = await executeTez({ islem: "durum", slug: "klinik-doktora" }, workspace);
			assert.equal(statusRes.isError, undefined);
			assert.equal(statusRes.structuredContent.slug, "klinik-doktora");
			assert.ok(Number(statusRes.structuredContent.totalWords) > 0);

			const mergeStrict = await executeTez(
				{
					islem: "birlestir",
					slug: "klinik-doktora",
					dogrula: true,
					cevrimdisi: true,
					kati: true,
				},
				workspace,
			);
			assert.equal(mergeStrict.isError, true);
			assert.equal(mergeStrict.structuredContent.profile, "kaeu");
			assert.equal(mergeStrict.structuredContent.citationStyle, "vancouver");
			assert.equal(mergeStrict.structuredContent.locale, "tr-TR");
			assert.equal(existsSync(join(workspace, String(mergeStrict.structuredContent.outputPath))), true);
			assert.match(mergeStrict.content[0]!.text, /Tutarlılık denetimi/u);
			assert.match(mergeStrict.content[0]!.text, /GERİ ÇEKİLMİŞ/u);
		} finally {
			cleanup();
		}
	});
});
