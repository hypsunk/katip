import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	assembleThesis,
	formatReferenceEntry,
	importReferencesToLibrary,
	initThesisWorkspace,
	readReferenceLibrary,
	readThesisManifest,
	renderOneri,
	resolveCitekeysInMarkdown,
	thesisWorkspaceDir,
	upsertRecordsToLibrary,
	type ReferenceLibraryEntry,
	type ThesisWorkspaceInitOptions,
} from "../scripts/lib/research/index.mjs";

function makeWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "katip-w1-thesis-lib-"));
	mkdirSync(join(root, "outputs", ".drafts"), { recursive: true });
	return root;
}

describe("reference-library: Vancouver ve integrity alanı", () => {
	it("resolveCitekeysInMarkdown vancouver stilinde sıralı (1)/(2)/(1, 2) ve Vancouver kaynakçası üretir", () => {
		const entries: ReferenceLibraryEntry[] = [
			{
				citekey: "yilmaz2024",
				title: "Klinik Yapay Zeka Değerlendirmesi",
				authors: ["Ahmet Yılmaz", "Zeynep Kaya"],
				year: 2024,
				venue: "Türk Tıp Dergisi",
				volume: "14",
				issue: "2",
				pages: "10-18",
				doi: "10.1000/ttd.2024.01",
				type: "article-journal",
			},
			{
				citekey: "demir2025",
				title: "Çok Merkezli Biyomedikal Tarama",
				authors: ["Ömer Demir"],
				year: 2025,
				venue: "Anadolu Sağlık Dergisi",
				volume: "9",
				issue: "1",
				pages: "44-52",
				doi: "10.1000/asd.2025.02",
				type: "article-journal",
			},
		];

		const single = formatReferenceEntry(entries[0]!, { style: "vancouver", locale: "tr-TR" });
		assert.match(single, /^1\. Yılmaz A, Kaya Z\. Klinik Yapay Zeka Değerlendirmesi\..*2024;14\(2\):10-18/u);

		const md = "İlk çalışma [@yilmaz2024], ikinci çalışma [@demir2025] ve birlikte [@yilmaz2024; @demir2025] raporlandı.\n";
		const resolved = resolveCitekeysInMarkdown(md, entries, { style: "vancouver", locale: "tr-TR" });
		assert.equal(resolved.style, "vancouver");
		assert.ok(resolved.markdown.includes("İlk çalışma (1), ikinci çalışma (2) ve birlikte (1, 2) raporlandı."));

		const bib = resolved.markdown.slice(resolved.markdown.indexOf("## Kaynakça"));
		assert.match(bib, /^1\. Yılmaz A, Kaya Z\./mu);
		assert.match(bib, /^2\. Demir Ö\./mu);
	});

	it("upsertRecordsToLibrary ve importReferencesToLibrary integrity değerini saklar ve bilgilendirici yönde korur", () => {
		const workspace = makeWorkspace();
		try {
			upsertRecordsToLibrary({
				workspace,
				records: [
					{
						citekey: "alpha2024",
						title: "Alpha Clinical Trial",
						authors: ["Alice Smith"],
						year: 2024,
						doi: "10.1000/alpha.2024",
						integrity: "unknown",
					},
					{
						citekey: "beta2023",
						title: "Beta Retracted Study",
						authors: ["Bob Lee"],
						year: 2023,
						doi: "10.1000/beta.2023",
						integrity: "verified",
					},
				],
			});

			// unknown -> verified yükseltilmeli; verified -> retracted yükseltilmeli
			upsertRecordsToLibrary({
				workspace,
				records: [
					{ citekey: "alpha2024", title: "Alpha Clinical Trial", doi: "10.1000/alpha.2024", integrity: "verified" },
					{ citekey: "beta2023", title: "Beta Retracted Study", doi: "10.1000/beta.2023", integrity: "retracted" },
				],
			});
			let lib = readReferenceLibrary(workspace);
			assert.equal(lib.entries.find((e) => e.citekey === "alpha2024")?.integrity, "verified");
			assert.equal(lib.entries.find((e) => e.citekey === "beta2023")?.integrity, "retracted");

			// Daha az bilgilendirici güncelleme (unknown / verified) mevcut verified / retracted değerini ezmemeli
			const jsonPath = join(workspace, "update.csl.json");
			writeFileSync(
				jsonPath,
				JSON.stringify([
					{ id: "alpha2024", title: "Alpha Clinical Trial", DOI: "10.1000/alpha.2024", integrity: "unknown" },
					{ id: "beta2023", title: "Beta Retracted Study", DOI: "10.1000/beta.2023", integrity: "verified" },
				]),
				"utf8",
			);
			importReferencesToLibrary({ workspace, inputPath: "update.csl.json" });
			lib = readReferenceLibrary(workspace);
			assert.equal(lib.entries.find((e) => e.citekey === "alpha2024")?.integrity, "verified");
			assert.equal(lib.entries.find((e) => e.citekey === "beta2023")?.integrity, "retracted");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});

describe("thesis-assembler: öneri/literatür tohum aktarımı ve zengin envanter koruma", () => {
	it("initThesisWorkspace fromProposalSlug ve fromLiteratureSlug ile tohum aktarır, assembleThesis profil/stil/yerel ve integrity korur", () => {
		const workspace = makeWorkspace();
		try {
			const proposal = renderOneri(
				{
					schemaVersion: 1,
					title: "Klinik Karar Destek Sistemlerinde Doğrulama",
					degreeLevel: "doktora",
					problemStatement: "Klinik modellerde atıf doğrulaması eksiktir.",
					purposeAndSignificance: "Güvenilir sentez boru hattı kurmak amaçlanır.",
					researchQuestions: ["S1: Atıf doğrulama doğruluğu nasıl artırılır?"],
					hypothesesOrAssumptions: ["H1: Çok kanallı doğrulama hataları azaltır."],
					literatureGapSummary: "Türkçe klinik doğrulama derlemleri sınırlıdır.",
					methodologyPlan: "Çok aşamalı deneysel tasarım ve sistematik tarama uygulanacaktır.",
					ethicsAndKvkkChecklist: {
						ethicsApprovalRequired: true,
						kvkkScope: "Anonimleştirilmiş klinik kayıtlar",
						informedConsentPlan: "Yazılı aydınlatılmış onam alınacaktır",
						dataRetentionPlan: "Şifreli sunucuda 5 yıl saklama",
					},
					timeline: [{ phase: "Aşama 1", period: "Ay 1-3", deliverable: "Protokol" }],
					expectedContributions: ["Açık doğrulama ölçütü"],
					limitations: ["Tek merkezli örneklem"],
					sources: [{ title: "Klinik Standartlar", url: "https://example.org/std" }],
				},
				"2026-11-27",
			);
			writeFileSync(join(workspace, "outputs", "klinik-oneri-oneri.md"), proposal.markdown, "utf8");

			const litMarkdown = [
				"# Klinik Yapay Zeka Literatürü",
				"",
				"## Güncel Bulgular",
				"",
				"Önceki sistematik tarama [1] yüksek doğruluk rapor ederken [2] uyarı taşır.",
				"",
				"## Kaynakça",
				"",
				"1. Yılmaz, A. (2024). Klinik Doğrulama Modeli. Türk Tıp Dergisi. https://doi.org/10.1000/klinik.2024",
				"2. Demir, B. (2023). Riskli Klinik Deneme. Sağlık Dergisi. https://doi.org/10.1000/risk.2023",
				"",
			].join("\n");
			writeFileSync(join(workspace, "outputs", "klinik-lit.md"), litMarkdown, "utf8");
			writeFileSync(
				join(workspace, "outputs", ".drafts", "klinik-lit-inventory.json"),
				JSON.stringify({
					records: [
						{
							citekey: "yilmaz2024",
							title: "Klinik Doğrulama Modeli",
							authors: ["Yılmaz, Ahmet"],
							year: 2024,
							venue: "Türk Tıp Dergisi",
							volume: "18",
							issue: "4",
							pages: "100-112",
							doi: "10.1000/klinik.2024",
							integrity: "verified",
						},
						{
							citekey: "demir2023",
							title: "Riskli Klinik Deneme",
							authors: ["Demir, Burak"],
							year: 2023,
							venue: "Sağlık Dergisi",
							volume: "7",
							issue: "2",
							pages: "30-39",
							doi: "10.1000/risk.2023",
							integrity: "concern",
						},
					],
				}),
				"utf8",
			);

			const options: ThesisWorkspaceInitOptions = {
				workspace,
				slug: "klinik-tezi",
				fromProposalSlug: "klinik-oneri",
				fromLiteratureSlug: "klinik-lit",
				profile: "kaeu",
				citationStyle: "vancouver",
				locale: "tr-TR",
			};
			const init = initThesisWorkspace(options);
			const manifest = readThesisManifest(workspace, init.slug);
			assert.equal(manifest.title, "Klinik Karar Destek Sistemlerinde Doğrulama");
			assert.equal(manifest.degree, "Doktora");
			assert.match(manifest.ethicsStatement ?? "", /Etik Kurul Onayı.*KVKK Kapsamı/u);
			assert.equal(manifest.profile, "kaeu");
			assert.equal(manifest.citationStyle, "vancouver");
			assert.equal(manifest.locale, "tr-TR");
			assert.equal(manifest.sourceProposalSlug, "klinik-oneri");
			assert.equal(manifest.sourceLiteratureSlug, "klinik-lit");

			const dir = thesisWorkspaceDir(workspace, init.slug);
			const ch1 = readFileSync(join(dir, "bolum-01-giris.md"), "utf8");
			const ch2 = readFileSync(join(dir, "bolum-02-literatur.md"), "utf8");
			const ch3 = readFileSync(join(dir, "bolum-03-yontem.md"), "utf8");
			assert.match(ch1, /Klinik modellerde atıf doğrulaması eksiktir\./u);
			assert.match(ch2, /Önceki sistematik tarama \[1\]/u);
			assert.doesNotMatch(ch2, /^# Klinik Yapay Zeka Literatürü$/mu);
			assert.match(ch3, /Çok aşamalı deneysel tasarım/u);
			assert.match(ch3, /Etik Kurul ve KVKK Kontrol Listesi/u);

			const lib = readReferenceLibrary(workspace);
			assert.equal(lib.entries.length, 3);
			assert.equal(lib.entries.find((e) => e.doi === "10.1000/klinik.2024")?.integrity, "verified");
			assert.ok(lib.entries.some((e) => /Klinik Standartlar/u.test(e.title)));

			const assembled = assembleThesis({ workspace, slug: init.slug });
			assert.equal(assembled.profile, "kaeu");
			assert.equal(assembled.citationStyle, "vancouver");
			assert.equal(assembled.locale, "tr-TR");
			assert.equal(assembled.dedupedSources, 3);

			const inv = JSON.parse(readFileSync(join(workspace, assembled.inventoryPath), "utf8")) as {
				profile?: string;
				citationStyle: string;
				locale: string;
				sources: Array<{ doi: string; volume: string | null; issue: string | null; pages: string | null; integrity: string }>;
			};
			assert.equal(inv.profile, "kaeu");
			assert.equal(inv.citationStyle, "vancouver");
			assert.equal(inv.locale, "tr-TR");
			const s1 = inv.sources.find((s) => s.doi === "10.1000/klinik.2024");
			const s2 = inv.sources.find((s) => s.doi === "10.1000/risk.2023");
			assert.equal(s1?.volume, "18");
			assert.equal(s1?.issue, "4");
			assert.equal(s1?.pages, "100-112");
			assert.equal(s1?.integrity, "verified");
			assert.equal(s2?.volume, "7");
			assert.equal(s2?.integrity, "concern");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
