import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadZip } from "./helpers/zip-test.js";

import { allocateCitationKey } from "../scripts/lib/research/export-scrape.mjs";
import {
	extractCanonicalRow,
	renderQuickScanReport,
	type ResearchInventory,
} from "../scripts/lib/research/index.mjs";
import {
	DEFAULT_REFERENCE_LIBRARY_RELATIVE,
	readReferenceLibrary,
	upsertRecordsToLibrary,
} from "../scripts/lib/research/reference-library.mjs";
import { ResearchError } from "../scripts/lib/research/workspace.mjs";
import { handleDocxCommand } from "../src/commands/docx.js";
import { validateDocx } from "../src/docx/ooxml.js";
import { parseKatipWorkspace } from "../src/docx/parser.js";
import { rewriteQuickScanCitations } from "../src/docx/quick-scan-adapter.js";

const APP_ROOT = process.cwd();

function makeTempWorkspace(prefix = "katip-quick-docx-"): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

async function readDocxText(docxPath: string): Promise<string> {
	const zip = loadZip(readFileSync(docxPath));
	const doc = zip.file("word/document.xml");
	assert.ok(doc, `word/document.xml eksik: ${docxPath}`);
	const xml = await doc.async("string");
	return xml.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim();
}

function makeLargeQuickScanFixture(workspace: string, slug: string) {
	const accepted = [
		{
			...extractCanonicalRow(
				{
					title: "Somon Yağının Kedi Tüy ve Deri Bariyerine Etkisi",
					authors: ["Yılmaz, A.", "Kaya, B."],
					year: 2025,
					venue: "Veteriner Bilimleri Dergisi",
					doi: "10.1000/vet.2025.1",
				},
				"trdizin",
			),
			recordId: "R1",
			integrity: "clean" as const,
		},
		{
			...extractCanonicalRow(
				{
					title: "Dietary Omega-3 Fatty Acids and Feline Coat Quality",
					authors: ["Smith, J."],
					year: 2024,
					venue: "Journal of Feline Nutrition",
					pmid: "39112233",
					url: "https://pubmed.ncbi.nlm.nih.gov/39112233/",
				},
				"pubmed",
			),
			recordId: "R2",
			integrity: "corrected" as const,
		},
		{
			...extractCanonicalRow(
				{
					title: "Marine Lipid Supplementation in Feline Dermatitis",
					authors: ["Demir, C.", "Özkan, D."],
					year: 2023,
					venue: null,
					arxivId: "2305.01234",
					url: "https://arxiv.org/abs/2305.01234",
				},
				"arxiv",
			),
			recordId: "R3",
			integrity: "clean" as const,
		},
	];

	const extraUnaccepted = Array.from({ length: 150 }, (_, idx) => ({
		...extractCanonicalRow(
			{
				title: `İlgisiz Su Ürünleri Yetiştiriciliği Kaydı ${idx + 1}`,
				authors: [`Gürültü, N${idx + 1}.`],
				year: 2020,
				venue: "Aquaculture Archive",
				doi: `10.9999/noise.${idx + 1}`,
			},
			"datacite",
		),
		recordId: `R${idx + 4}`,
		integrity: "unknown" as const,
	}));

	const inventory: ResearchInventory = {
		schemaVersion: 1,
		slug,
		topic: "Kedi tüyü sağlığı için somon yağı",
		createdAt: "2026-11-24T10:00:00.000Z",
		updatedAt: "2026-11-24T10:05:00.000Z",
		queries: {
			englishQuery: "salmon oil cat coat skin",
			turkishDirect: "kedi tüyü somon yağı",
			turkishSynonym: null,
			extraEnglishQueries: [],
		},
		channelStats: [
			{ channel: "trdizin", status: "ok", returned: 1, detail: "" },
			{ channel: "pubmed", status: "ok", returned: 1, detail: "" },
			{ channel: "dblp", status: "blocked", returned: null, detail: "HTTP 202 Anubis" },
		],
		queryLog: [],
		rawCount: 153,
		duplicates: 0,
		records: [...accepted, ...extraUnaccepted],
	};

	const judgment = {
		schemaVersion: 1,
		title: "Hızlı Kaynak Taraması: Kedi Tüyü ve Somon Yağı",
		question: "Somon yağı kedi tüy ve deri sağlığını nasıl etkiler?",
		directAnswer:
			"Somon yağı kaynaklı EPA ve DHA takviyesi kedi tüy parlaklığını artırmakta ve deri kuruluğunu azaltmaktadır (#1, #2). İyileşme genellikle 6–8 haftalık düzenli kullanımda gözlenir (#3).",
		themes: [
			{
				heading: "Omega-3 ve Deri Bariyeri",
				explanation: "EPA/DHA dengesi sebum kalitesini iyileştirir (#1, #2).",
				recordIds: ["R1", "R2"],
				evidenceStrength: "güçlü",
			},
		],
		scores: [
			{ recordId: "R1", relevance: 94, reason: "Doğrudan klinik çalışma" },
			{ recordId: "R2", relevance: 90, reason: "Kedi tüyü deneyi" },
			{ recordId: "R3", relevance: 87, reason: "Lipit takviyesi" },
			...extraUnaccepted.map((r) => ({ recordId: r.recordId, relevance: 10, reason: "Alakasız su ürünleri" })),
		],
		summaries: [
			{
				recordId: "R1",
				summary: "Klinik değerlendirmede tüy dökülmesinde anlamlı azalma saptanmıştır.",
				readingDepth: "full_text",
			},
			{ recordId: "R2", summary: "Omega-3 desteği parlaklık skorunu yükseltmiştir.", readingDepth: "abstract_only" },
			{ recordId: "R3", summary: "Lipit profilleri deri bariyerini desteklemiştir.", readingDepth: "abstract_only" },
		],
		takeaways: [
			{
				text: "Somon yağı 6–8 haftada tüy kalitesini destekler.",
				recordIds: ["R1", "R2", "R3"],
				evidenceLevel: "orta",
			},
		],
		limitations: ["Örneklem boyutları küçüktür."],
		readFullTextIds: ["R1"],
	};

	const rendered = renderQuickScanReport({ inventory, judgment, date: "2026-11-24" });
	writeFileSync(join(workspace, `outputs/.drafts/${slug}-inventory.json`), JSON.stringify(inventory, null, 2), "utf8");
	writeFileSync(join(workspace, `outputs/${slug}-hizli.md`), rendered.final, "utf8");
	writeFileSync(join(workspace, `outputs/${slug}-hizli.provenance.md`), rendered.provenance, "utf8");
	return rendered;
}

test("allocateCitationKey is exported and produces deterministic collision-free keys", () => {
	const used = new Set<string>();
	assert.equal(
		allocateCitationKey({ authors: ["Ayşe Yılmaz", "Mehmet Öz"], year: 2025, title: "Türkiye'de Kedi Beslenmesi" }, used),
		"yilmaz2025turkiye",
	);
	assert.equal(
		allocateCitationKey({ authors: ["Yılmaz, A."], year: 2025, title: "Türkiye'de Diğer Çalışma" }, used),
		"yilmaz2025turkiyea",
	);
	assert.equal(allocateCitationKey({ authors: [], year: null, title: "A Survey on Cat Coat" }, used), "anonndsurvey");
});

test("upsertRecordsToLibrary normalizes canonical/quick-scan records, deduplicates DOI->citekey->title+year, and writes atomically", (t) => {
	const workspace = makeTempWorkspace("katip-upsert-lib-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const rec1 = {
		...extractCanonicalRow(
			{
				title: "Somon Yağının Kedi Tüyüne Etkisi",
				authors: ["Yılmaz, A.", "Kaya, B."],
				year: 2025,
				venue: "Veteriner Dergisi",
				doi: "10.1000/Cat.2025",
				url: "https://doi.org/10.1000/Cat.2025",
			},
			"trdizin",
		),
		recordId: "R1",
	};
	const rec2 = {
		title: "Türkiye'de Kedilerde Omega-3 Kullanımı",
		authors: ["Demir, Can"],
		year: "2024",
		venue: null,
		url: null,
	};

	const first = upsertRecordsToLibrary({ workspace, records: [rec1, rec2] });
	assert.equal(first.libraryPath, DEFAULT_REFERENCE_LIBRARY_RELATIVE);
	assert.equal(first.processed, 2);
	assert.equal(first.added, 2);
	assert.equal(first.updated, 0);
	assert.equal(first.total, 2);
	assert.equal(existsSync(join(workspace, DEFAULT_REFERENCE_LIBRARY_RELATIVE)), true);

	const second = upsertRecordsToLibrary({
		workspace,
		records: [
			// Match by DOI (case-insensitive URL form) -> enriches abstract, keeps original citekey
			{
				title: "Different Title Variant",
				authors: ["Yılmaz, A."],
				year: 2025,
				doiUrl: "https://doi.org/10.1000/cat.2025",
				abstract: "Eklenen özet bilgisi.",
			},
			// Match by citekey (uppercase) -> enriches pages
			{
				citekey: first.entries[1]!.citekey.toUpperCase(),
				title: "Ignored Title",
				pages: "10-22",
			},
			// Match by normalized title+year (ASCII-folded) -> enriches venue
			{
				title: "Turkiye'de Kedilerde Omega-3 Kullanimi",
				year: 2024,
				venue: "Anadolu Veterinerlik",
			},
			// Brand-new entry
			{
				title: "New Feline Lipid Study",
				authors: ["Smith, A."],
				year: 2026,
			},
		],
	});

	assert.equal(second.processed, 4);
	assert.equal(second.added, 1);
	assert.equal(second.updated, 3);
	assert.equal(second.total, 3);

	const persisted = readReferenceLibrary(workspace);
	assert.equal(persisted.entries.length, 3);
	const matched1 = persisted.entries.find((e) => e.doi === "10.1000/cat.2025");
	assert.equal(matched1?.citekey, first.entries[0]!.citekey);
	assert.equal(matched1?.abstract, "Eklenen özet bilgisi.");
	const matched2 = persisted.entries.find((e) => e.citekey === first.entries[1]!.citekey);
	assert.equal(matched2?.pages, "10-22");
	assert.equal(matched2?.venue, "Anadolu Veterinerlik");

	const customRes = upsertRecordsToLibrary({ workspace, records: [], libraryPath: "outputs/.library/custom.json" });
	assert.equal(customRes.libraryPath, "outputs/.library/custom.json");
	assert.equal(customRes.total, 0);
	assert.equal(existsSync(join(workspace, "outputs/.library/custom.json")), true);

	assert.throws(
		() => upsertRecordsToLibrary({ workspace, records: "bad" as never }),
		(err: unknown) => err instanceof ResearchError && err.code === "E_REF_PARSE",
	);
});

test("parseKatipWorkspace & katip docx uret handle -hizli.md, restrict sources to displayed bibliography, extract Verification and abstractTr, and generate valid YOK-Tez + DergiPark DOCX", async (t) => {
	const workspace = makeTempWorkspace("katip-quick-export-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const slug = "kedi-tuyu-somon";
	makeLargeQuickScanFixture(workspace, slug);

	// 1. Lookup by base slug -> falls back to outputs/<slug>-hizli.md and strips -hizli for inventory
	const ir = parseKatipWorkspace({ workspace, slug });
	assert.ok(ir.paths.final.endsWith(`${slug}-hizli.md`));
	assert.ok(ir.paths.provenance.endsWith(`${slug}-hizli.provenance.md`));
	assert.ok(ir.paths.inventory.endsWith(`${slug}-inventory.json`));
	assert.equal(ir.metadata.profil, "hizli");
	assert.equal(ir.metadata.isAkisi, "arastir");
	assert.match(ir.abstractTr ?? "", /Somon yağı kaynaklı EPA ve DHA/);
	assert.match(ir.verificationRaw ?? "", /Motor hükmü:\s*\*\*PASS WITH NOTES\*\*/);

	// Restricted to displayed/accepted bibliography entries (23 in rendered report: 3 passing + 20 fallback below threshold, NOT 153!)
	assert.equal(ir.sources.length, 23);
	assert.deepEqual(ir.sources[0]!.authors, ["Yılmaz, A.", "Kaya, B."]);
	assert.equal(ir.sources[0]!.id, "R1");
	assert.equal(ir.sources[0]!.doi, "10.1000/vet.2025.1");
	assert.equal(ir.sources[1]!.pmid, "39112233");
	assert.equal(ir.sources[2]!.arxivId, "2305.01234");
	assert.equal(ir.sources.filter((s) => s.title.includes("İlgisiz Su Ürünleri")).length, 20);

	// 2. Lookup with --rapor outputs/<slug>-hizli.md (omitting slug) also resolves inventory and provenance
	const irByPath = parseKatipWorkspace({ workspace, reportPath: `outputs/${slug}-hizli.md` });
	assert.equal(irByPath.sources.length, 23);
	assert.ok(irByPath.paths.inventory.endsWith(`${slug}-inventory.json`));
	assert.match(irByPath.verificationRaw ?? "", /PASS WITH NOTES/);

	// 3. Full CLI `katip docx uret <slug> --bicim both` generates valid YÖK Tez & DergiPark DOCX
	const settingsPath = join(workspace, "settings.json");
	const exitCode = await handleDocxCommand({
		subcommand: "uret",
		args: [slug, "--bicim", "both"],
		cwd: workspace,
		settingsPath,
		appRoot: APP_ROOT,
	});
	assert.equal(exitCode, 0);

	const yokPath = join(workspace, "outputs", `${slug}-yok-tez.docx`);
	const dergiPath = join(workspace, "outputs", `${slug}-dergipark.docx`);
	assert.equal(existsSync(yokPath), true);
	assert.equal(existsSync(dergiPath), true);

	const yokVal = await validateDocx(yokPath);
	assert.equal(yokVal.ok, true, yokVal.errors.join("; "));
	assert.equal(yokVal.turkishCharsPresent, true);
	const yokText = await readDocxText(yokPath);
	assert.ok(yokText.includes("PASS WITH NOTES"));
	assert.equal(yokText.includes("DOĞRULANMADI"), false);
	assert.ok(yokText.includes("Somon yağı kaynaklı EPA ve DHA"));
	assert.equal(yokText.includes("Kaydı 150"), false);

	const dergiVal = await validateDocx(dergiPath);
	assert.equal(dergiVal.ok, true, dergiVal.errors.join("; "));
	assert.equal(dergiVal.turkishCharsPresent, true);
	const dergiText = await readDocxText(dergiPath);
	assert.ok(dergiText.includes("Somon yağı kaynaklı EPA ve DHA"));
	assert.equal(dergiText.includes("Kaydı 150"), false);

	// 5. Collision suffix (-hizli-2.md) also strips suffix for base inventory lookup
	writeFileSync(join(workspace, `outputs/${slug}-hizli-2.md`), readFileSync(join(workspace, `outputs/${slug}-hizli.md`), "utf8"), "utf8");
	writeFileSync(join(workspace, `outputs/${slug}-hizli-2.provenance.md`), readFileSync(join(workspace, `outputs/${slug}-hizli.provenance.md`), "utf8"), "utf8");
	const irSuffix2 = parseKatipWorkspace({ workspace, reportPath: `outputs/${slug}-hizli-2.md` });
	assert.ok(irSuffix2.paths.inventory.endsWith(`${slug}-inventory.json`));
	assert.equal(irSuffix2.sources.length, 23);
});

test("quick-scan adapter parses standalone ## Kaynakça without inventory.json, respects empty bibliography, and rewrites (#N) + [N] markers", (t) => {
	const workspace = makeTempWorkspace("katip-quick-standalone-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	const standaloneMd = [
		"# Hızlı Kaynak Taraması: Bağlantısız Test",
		"",
		"- **Tarih:** 2026-11-24",
		"- **Araştırma Sorusu:** Bağlantısız rapor doğru ayrışıyor mu?",
		"",
		"## Soruya Doğrudan Yanıt ve Sentez",
		"",
		"Doğrudan yanıt metni (#1, #2), ayrıca klasik [3] ve çelişen (#1; çelişki: #4) ile [bağlantı](https://example.org/(#9)) korunur.",
		"",
		"## Kaynakça",
		"",
		"1. Yılmaz, A. ve ark. İlk Çalışma Başlığı. Anadolu Tıp Dergisi, 2025. https://doi.org/10.1000/a1 (bütünlük: doğrulandı)",
		"2. Dr. Can Demir. İkinci Çalışma. 2024. https://pubmed.ncbi.nlm.nih.gov/12345678/ (bütünlük: düzeltilmiş)",
		"3. Yazar bilinmiyor. Üçüncü Çalışma. arXiv, https://arxiv.org/abs/2402.00001 (bütünlük: geri çekilmiş)",
		"4. Kaya, B. Dördüncü Çalışma. URL yok (bütünlük: denetlenmedi)",
		"",
	].join("\n");

	writeFileSync(join(workspace, "custom-quick.md"), standaloneMd, "utf8");
	writeFileSync(
		join(workspace, "custom-quick.provenance.md"),
		"- **Verification:** PASS\n- **Doğrulama notları:** Tek tur tamamlandı.\n",
		"utf8",
	);

	const ir = parseKatipWorkspace({ workspace, reportPath: "custom-quick.md" });
	assert.equal(ir.sources.length, 4);
	assert.deepEqual(ir.sources[0]!.authors, ["Yılmaz, A. ve ark."]);
	assert.equal(ir.sources[0]!.title, "İlk Çalışma Başlığı");
	assert.equal(ir.sources[0]!.venue, "Anadolu Tıp Dergisi");
	assert.equal(ir.sources[0]!.year, 2025);
	assert.equal(ir.sources[0]!.doi, "10.1000/a1");
	assert.equal(ir.sources[0]!.integrity, "clean");

	assert.deepEqual(ir.sources[1]!.authors, ["Dr. Can Demir"]);
	assert.equal(ir.sources[1]!.venue, null);
	assert.equal(ir.sources[1]!.year, 2024);
	assert.equal(ir.sources[1]!.pmid, "12345678");
	assert.equal(ir.sources[1]!.integrity, "corrected");

	assert.deepEqual(ir.sources[2]!.authors, []);
	assert.equal(ir.sources[2]!.venue, "arXiv");
	assert.equal(ir.sources[2]!.year, null);
	assert.equal(ir.sources[2]!.arxivId, "2402.00001");
	assert.equal(ir.sources[2]!.integrity, "retracted");

	assert.deepEqual(ir.sources[3]!.authors, ["Kaya, B."]);
	assert.equal(ir.sources[3]!.url, null);
	assert.equal(ir.sources[3]!.integrity, "unknown");

	assert.match(ir.verificationRaw ?? "", /Motor hükmü:\s*\*\*PASS\*\*/);
	const normalizedCitations = rewriteQuickScanCitations(
		"Doğrudan yanıt metni (#1, #2), ayrıca klasik [3] ve çelişen (#1; çelişki: #4).",
	);
	assert.equal(
		normalizedCitations,
		"Doğrudan yanıt metni [1, 2], ayrıca klasik [3] ve çelişen [1; çelişki: 4].",
	);

	// Empty quick-scan bibliography MUST NOT dump 150 inventory records
	writeFileSync(
		join(workspace, "outputs/.drafts/bos-scan-inventory.json"),
		JSON.stringify({
			records: Array.from({ length: 10 }, (_, i) => ({ recordId: `R${i + 1}`, title: `Unaccepted ${i + 1}` })),
		}),
		"utf8",
	);
	writeFileSync(
		join(workspace, "outputs/bos-scan-hizli.md"),
		"# Hızlı Kaynak Taraması: Boş\n\n## Soruya Doğrudan Yanıt ve Sentez\n\nKayıt bulunamadı.\n\n## Kaynakça\n\n_Kayıtlı kaynak yok._\n",
		"utf8",
	);
	const emptyIr = parseKatipWorkspace({ workspace, slug: "bos-scan" });
	assert.equal(emptyIr.sources.length, 0);

	// ## Özet takes precedence over ## Soruya Doğrudan Yanıt ve Sentez when both exist
	writeFileSync(
		join(workspace, "outputs/ozet-oncelik-hizli.md"),
		"# Hızlı Kaynak Taraması: Özet Önceliği\n\n## Özet\n\nÖzel özet metni.\n\n## Soruya Doğrudan Yanıt ve Sentez\n\nSentez metni.\n\n## Kaynakça\n\n_Kayıtlı kaynak yok._\n",
		"utf8",
	);
	const ozetIr = parseKatipWorkspace({ workspace, slug: "ozet-oncelik" });
	assert.equal(ozetIr.abstractTr, "Özel özet metni.");
});
