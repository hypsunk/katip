import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseKatipWorkspace } from "../src/docx/parser.js";
import { runYokTezPreflight } from "../src/docx/preflight.js";
import { loadDocxProfile } from "../src/docx/profiles.js";
import { exportLiteraturDocx } from "../src/docx/registry.js";
import type { DocxIr } from "../src/docx/types.js";

const APP_ROOT = process.cwd();

function makeWorkspace(prefix: string): string {
	const ws = mkdtempSync(join(tmpdir(), prefix));
	mkdirSync(join(ws, "outputs", ".drafts"), { recursive: true });
	return ws;
}

function makeNoisyInventoryRecords(count = 50): Array<Record<string, unknown>> {
	return Array.from({ length: count }, (_, idx) => {
		const n = idx + 100;
		// Mix of missing title, missing DOI/URL, and missing both — mimicking raw discovery noise
		if (idx % 3 === 0) {
			return { recordId: `R${n}`, title: "", authors: [`Gürültü, A${n}.`], year: 2021, doi: null, url: null, integrity: "unknown" };
		}
		if (idx % 3 === 1) {
			return { recordId: `R${n}`, title: `Elenmemiş Ham Keşif Kaydı ${n}`, authors: [], year: 2020, doi: null, url: null, integrity: "unknown" };
		}
		return { recordId: `R${n}`, title: "", authors: [], year: 2022, doi: null, url: `https://example.org/unincluded-${n}`, integrity: "unknown" };
	});
}

function writeCleanReportMarkdown(workspace: string, slug: string, bibLines: string[] | null): void {
	const lines = [
		"# Geri Bildirim Mekanizmasıyla Yapay Zekâ Sistemleri",
		"- Profil: hizli",
		"- İş akışı: literatur (hizli)",
		"- **Yazar:** Dr. Ayşe Yılmaz",
		"- **Danışman:** Prof. Dr. Mehmet Kaya",
		"- **Kurum:** Kırşehir Ahi Evran Üniversitesi",
		"- **Etik Kurul Onayı:** İkincil literatür sentezidir; etik kurul muafiyeti mevcuttur.",
		"- **Çıkar Çatışması:** Çıkar çatışması bulunmamaktadır.",
		"- **Yazar Katkı Oranı:** A.Y. (%70), M.K. (%30).",
		"",
		"## Özet",
		"Bu derleme, geri bildirim döngülerinin büyük dil modelleri üzerindeki doğrulanabilir etkilerini inceler [1, 2, 3].",
		"",
		"**Anahtar Kelimeler:** geri bildirim döngüsü, yapay zekâ, doğrulama",
		"",
		"## Abstract",
		"This review evaluates verifiable effects of feedback loops on large language models.",
		"",
		"**Keywords:** feedback loops, artificial intelligence, verification",
		"",
		"## Bulgular",
		"Seçilen üç temel çalışma geri bildirim mekanizmasının tutarlılığını göstermektedir [1, 2, 3].",
		"",
		...(bibLines !== null ? ["## Kaynakça", "", ...bibLines, ""] : []),
	];
	writeFileSync(join(workspace, "outputs", `${slug}.md`), lines.join("\n"), "utf8");
}

test("S2-DOCX: preflight and IR scope to the 3 clean ## Kaynakça entries and ignore 50 noisy unincluded inventory.json rows", async (t) => {
	const workspace = makeWorkspace("katip-s2-docx-clean-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const slug = "geri-bildirim-temiz";

	const includedRecords = [
		{
			recordId: "R12",
			title: "RulePilot: Feedback-Guided Detection Rule Synthesis",
			authors: ["Yılmaz, A.", "Kaya, B.", "Demir, C."],
			year: 2025,
			venue: "IEEE S&P",
			doi: "10.1109/sp.2025.0012",
			url: "https://doi.org/10.1109/sp.2025.0012",
			integrity: "clean",
			sources: ["crossref"],
		},
		{
			recordId: "R32",
			title: "GRIDAI: Iterative Self-Correction in Security Agents",
			authors: ["Smith, J.", "Lee, K."],
			year: 2025,
			venue: "arXiv",
			doi: null,
			arxivId: "2511.12224",
			url: "https://arxiv.org/abs/2511.12224",
			integrity: "clean",
			sources: ["arxiv"],
		},
		{
			recordId: "R47",
			title: "CTI-REALM: Memory-Augmented Threat Intelligence Evaluation",
			authors: ["Özkan, D."],
			year: 2024,
			venue: "ACM CCS",
			doi: "10.1145/3658644.3690123",
			url: "https://doi.org/10.1145/3658644.3690123",
			integrity: "clean",
			sources: ["openalex"],
		},
	];

	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slug}-inventory.json`),
		JSON.stringify({ schemaVersion: 1, slug, records: [...makeNoisyInventoryRecords(50), ...includedRecords] }),
		"utf8",
	);

	writeCleanReportMarkdown(workspace, slug, [
		"1. RulePilot: Feedback-Guided Detection Rule Synthesis — Yılmaz, A. ve ark. — IEEE S&P — 2025 — https://doi.org/10.1109/sp.2025.0012 — doi:10.1109/sp.2025.0012 — bütünlük: clean",
		"2. GRIDAI: Iterative Self-Correction in Security Agents — Smith, J. ve ark. — arXiv — 2025 — https://arxiv.org/abs/2511.12224 — arXiv:2511.12224 — bütünlük: clean",
		"3. CTI-REALM: Memory-Augmented Threat Intelligence Evaluation — Özkan, D. — ACM CCS — 2024 — https://doi.org/10.1145/3658644.3690123 — doi:10.1145/3658644.3690123 — bütünlük: clean",
	]);

	const ir = parseKatipWorkspace({ workspace, slug });
	assert.equal(ir.sources.length, 3, `Yalnızca 3 kaynakça girdisi yüklenmeli, gelen: ${ir.sources.length}`);
	assert.equal(ir.sources[0]?.id, "R12");
	assert.deepEqual(ir.sources[0]?.authors, ["Yılmaz, A.", "Kaya, B.", "Demir, C."], "Envanter yazar listesi zenginleştirilmeli");
	assert.equal(ir.sources[1]?.id, "R32");
	assert.equal(ir.sources[1]?.arxivId, "2511.12224");
	assert.equal(ir.sources[2]?.id, "R47");

	const kaeuProfile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });
	const report = runYokTezPreflight(ir, kaeuProfile);
	const bibCheck = report.checks.find((c) => c.id === "bibliography");
	assert.equal(report.ok, true);
	assert.equal(bibCheck?.status, "pass");
	assert.equal(bibCheck?.message, "3 kaynak doğrulandı.");
	assert.equal(report.warnings.filter((w) => /Kaynakça Kontrolü/u.test(w)).length, 0);

	// End-to-end KAEÜ and YÖK Tez DOCX exports with preflight emit 0 bibliography warnings
	const exported = await exportLiteraturDocx({
		workspace,
		slug,
		formats: ["kaeu", "yok-tez"],
		appRoot: APP_ROOT,
		preflight: true,
	});
	assert.equal(exported.ok, true, JSON.stringify(exported.errors));
	assert.equal(exported.results.length, 2);
	for (const res of exported.results) {
		assert.equal(res.preflight?.checks.find((c) => c.id === "bibliography")?.status, "pass");
		assert.equal((res.warnings ?? []).some((w) => /Kaynakça Kontrolü/u.test(w)), false);
	}
});

test("S2-DOCX: preflight STILL flags a genuinely malformed ## Kaynakça entry (missing DOI/URL or missing title) accurately", (t) => {
	const workspace = makeWorkspace("katip-s2-docx-malformed-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const profile = loadDocxProfile({ profile: "kaeu", appRoot: APP_ROOT });

	// Case A: 1 entry missing both DOI and URL
	const slugNoUrl = "bozuk-url-eksik";
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slugNoUrl}-inventory.json`),
		JSON.stringify({ schemaVersion: 1, slug: slugNoUrl, records: makeNoisyInventoryRecords(50) }),
		"utf8",
	);
	writeCleanReportMarkdown(workspace, slugNoUrl, [
		"1. Geçerli İlk Çalışma — Yılmaz, A. — Tıp Dergisi — 2025 — https://doi.org/10.1000/ok.1 — doi:10.1000/ok.1 — bütünlük: clean",
		"2. Geçerli İkinci Çalışma — Demir, B. — Bilişim — 2024 — https://arxiv.org/abs/2401.00001 — bütünlük: clean",
		"3. Bağlantısız Eksik Kaynak — Kaya, C. — Bilinmeyen Dergi — 2023 — bütünlük: unknown",
	]);

	const irNoUrl = parseKatipWorkspace({ workspace, slug: slugNoUrl });
	assert.equal(irNoUrl.sources.length, 3);
	const reportNoUrl = runYokTezPreflight(irNoUrl, profile);
	const bibNoUrl = reportNoUrl.checks.find((c) => c.id === "bibliography");
	assert.equal(bibNoUrl?.status, "warn");
	assert.equal(bibNoUrl?.message, "3 kaynaktan 1 tanesinde başlık veya DOI/URL eksik.");

	// Case B: 1 entry missing title (URL-only item)
	const slugNoTitle = "bozuk-baslik-eksik";
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slugNoTitle}-inventory.json`),
		JSON.stringify({ schemaVersion: 1, slug: slugNoTitle, records: makeNoisyInventoryRecords(50) }),
		"utf8",
	);
	writeCleanReportMarkdown(workspace, slugNoTitle, [
		"1. Geçerli İlk Çalışma — Yılmaz, A. — 2025 — https://doi.org/10.1000/ok.1",
		"2. Geçerli İkinci Çalışma — Demir, B. — 2024 — https://example.org/ok-2",
		"3. https://example.org/basliksiz-kaynak",
	]);

	const irNoTitle = parseKatipWorkspace({ workspace, slug: slugNoTitle });
	assert.equal(irNoTitle.sources.length, 3);
	assert.equal(irNoTitle.sources[2]?.title, "");
	const reportNoTitle = runYokTezPreflight(irNoTitle, profile);
	const bibNoTitle = reportNoTitle.checks.find((c) => c.id === "bibliography");
	assert.equal(bibNoTitle?.status, "warn");
	assert.equal(bibNoTitle?.message, "3 kaynaktan 1 tanesinde başlık veya DOI/URL eksik.");
});

test("S2-DOCX: direct runYokTezPreflight scopes to ## Kaynakça even when ir.sources is unfiltered, and falls back only when ## Kaynakça is absent", (t) => {
	const workspace = makeWorkspace("katip-s2-docx-fallback-");
	t.after(() => rmSync(workspace, { recursive: true, force: true }));

	// 1. Direct runYokTezPreflight on an IR whose ir.sources contains 50 raw noisy records alongside 3 clean ## Kaynakça items
	const syntheticIr: DocxIr = {
		slug: "sentetik-on-kontrol",
		title: "Sentetik Ön Kontrol Testi",
		metadata: {
			yazar: "Dr. Ayşe Yılmaz",
			danisman: "Prof. Dr. Mehmet Kaya",
			kurum: "Kırşehir Ahi Evran Üniversitesi",
		},
		abstractTr: "Türkçe özet.",
		keywordsTr: ["yapay zekâ"],
		abstractEn: "English abstract.",
		keywordsEn: ["artificial intelligence"],
		sections: [
			{
				level: 2,
				title: "Kaynakça",
				blocks: [
					{
						type: "list",
						ordered: true,
						items: [
							"Temiz Birinci Çalışma — Yılmaz, A. — 2025 — doi:10.1000/c1",
							"Temiz İkinci Çalışma — Demir, B. — 2024 — https://example.org/c2",
							"Temiz Üçüncü Çalışma — Kaya, C. — 2023 — https://arxiv.org/abs/2301.00003",
						],
					},
				],
			},
		],
		figures: [],
		tables: [],
		prisma: null,
		sources: Array.from({ length: 50 }, (_, idx) => ({
			index: idx + 1,
			id: `R${idx + 1}`,
			citekey: `ref${idx + 1}`,
			title: idx % 2 === 0 ? "" : `Ham Kayıt ${idx + 1}`,
			authors: [],
			year: 2020,
			venue: null,
			doi: null,
			arxivId: null,
			pmid: null,
			url: null,
			integrity: "unknown",
			channel: null,
		})),
		cslJson: [],
		markdownRaw: "# Sentetik Ön Kontrol Testi\n",
		provenanceRaw: null,
		verificationRaw: null,
		paths: { final: "outputs/sentetik.md", provenance: "", verification: "", inventory: "" },
	};

	const scopedReport = runYokTezPreflight(syntheticIr);
	const scopedBib = scopedReport.checks.find((c) => c.id === "bibliography");
	assert.equal(scopedBib?.status, "pass");
	assert.equal(scopedBib?.message, "3 kaynak doğrulandı.");

	// 2. Fallback to inventory.json when document has NO ## Kaynakça section at all
	const slugNoBib = "kaynakcasiz-rapor";
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slugNoBib}-inventory.json`),
		JSON.stringify({
			schemaVersion: 1,
			slug: slugNoBib,
			records: [
				{ recordId: "R1", title: "Envanter Yedek Çalışma", authors: ["Yılmaz, A."], year: 2025, doi: "10.1000/fb.1", url: "https://doi.org/10.1000/fb.1", integrity: "clean" },
			],
		}),
		"utf8",
	);
	writeCleanReportMarkdown(workspace, slugNoBib, null);
	const fallbackIr = parseKatipWorkspace({ workspace, slug: slugNoBib });
	assert.equal(fallbackIr.sources.length, 1);
	assert.equal(runYokTezPreflight(fallbackIr).checks.find((c) => c.id === "bibliography")?.status, "pass");

	// 3. Explicit empty ## Kaynakça (_Kayıtlı kaynak yok._) does NOT pull in unincluded raw inventory rows
	const slugEmptyBib = "bos-kaynakcali-rapor";
	writeFileSync(
		join(workspace, "outputs", ".drafts", `${slugEmptyBib}-inventory.json`),
		JSON.stringify({ schemaVersion: 1, slug: slugEmptyBib, records: makeNoisyInventoryRecords(20) }),
		"utf8",
	);
	writeCleanReportMarkdown(workspace, slugEmptyBib, ["_Kayıtlı kaynak yok._"]);
	const emptyBibIr = parseKatipWorkspace({ workspace, slug: slugEmptyBib });
	assert.equal(emptyBibIr.sources.length, 0);
	assert.equal(runYokTezPreflight(emptyBibIr).checks.find((c) => c.id === "bibliography")?.status, "fail");
});
