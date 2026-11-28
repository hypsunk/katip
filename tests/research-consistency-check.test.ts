import assert from "node:assert/strict";
import test from "node:test";

import { checkDocumentConsistency } from "../scripts/lib/research/consistency-check.mjs";
import { lintRenderedReport } from "../scripts/lib/research/output-linter.mjs";

test("checkDocumentConsistency temiz ve tutarlı belgeyi sıfır hata/uyarı ile geçirir", () => {
	const cleanDoc = [
		"# Araştırma Raporu",
		"",
		"## Bulgular",
		"",
		"Birincil analizde iyileşme %24 olarak gözlendi [1]. Ayrıntılar Şekil 1 ve Tablo 1'de sunulmaktadır.",
		"İkinci kohortta da benzer eğilim izlendi (#2) ve Tablo 2'de özetlendi.",
		"",
		"![Şekil 1: Akış şeması](fig1.png)",
		"",
		"**Tablo 1.** Birincil sonuçlar",
		"",
		"| Grup | Oran |",
		"| --- | --- |",
		"| Deney | %24 |",
		"",
		"Tablo 2. İkincil sonuçlar",
		"",
		"| Grup | Oran |",
		"| --- | --- |",
		"| Kontrol | %10 |",
		"",
		"```md",
		"[@kod_ici_yok_sayilir] [99] Şekil 99 Tablo 99",
		"```",
		"",
		"~~~text",
		"[@tilde_ici] [88] Figure 88 Table 88",
		"~~~",
		"",
		"Satır içi kodda `[@inline_key]`, `[77]`, `Şekil 77` ve `Tablo 77` yok sayılmalıdır.",
		"",
		"## Kaynakça",
		"",
		"1. Yılmaz, A. (2024). Birincil çalışma. Tıp Dergisi, 10(2), 1-10.",
		"2. Kaya, B. (2023). İkincil kohort. Klinik Dergi, 8(1), 5-12.",
	].join("\n");

	const res = checkDocumentConsistency(cleanDoc);
	assert.equal(res.ok, true);
	assert.deepEqual(res.errors, []);
	assert.deepEqual(res.warnings, []);
	assert.deepEqual(res.stats.citedNumbers, [1, 2]);
	assert.equal(res.stats.definedReferences, 2);
	assert.deepEqual(res.stats.orphanReferences, []);
	assert.deepEqual(res.stats.unresolvedCitekeys, []);
	assert.deepEqual(res.stats.figureCaptions, [1]);
	assert.deepEqual(res.stats.tableCaptions, [1, 2]);
	assert.deepEqual(res.stats.brokenFigureRefs, []);
	assert.deepEqual(res.stats.brokenTableRefs, []);
	assert.deepEqual(res.stats.numberingIssues, []);
});

test("checkDocumentConsistency çözümlenmemiş ve tanımsız [@citekey] anahtarlarını yakalar", () => {
	const doc = [
		"# Taslak",
		"",
		"Gövdede [@yilmaz2024; @bilinmeyen2025] ve [bkz. @yilmaz2024, s. 12] kaldı.",
		"Bağlantı [@handle](https://example.com) ve e-posta [a@b.com] ile `[@kod]` yok sayılır.",
	].join("\n");

	const withoutKnown = checkDocumentConsistency(doc);
	assert.equal(withoutKnown.ok, true);
	assert.deepEqual(withoutKnown.stats.unresolvedCitekeys, ["yilmaz2024", "bilinmeyen2025"]);
	assert.equal(
		withoutKnown.warnings.filter((w) => w.code === "W_CONSISTENCY_UNRESOLVED_CITEKEY").length,
		2,
	);

	const withKnown = checkDocumentConsistency(doc, { knownCitekeys: ["yilmaz2024"] });
	assert.equal(withKnown.ok, false);
	assert.equal(withKnown.errors.length, 1);
	assert.equal(withKnown.errors[0]?.code, "E_CONSISTENCY_UNRESOLVED_CITEKEY");
	assert.match(withKnown.errors[0]?.message ?? "", /bilinmeyen2025/);
	assert.equal(withKnown.warnings.length, 1);
	assert.equal(withKnown.warnings[0]?.code, "W_CONSISTENCY_UNRESOLVED_CITEKEY");
	assert.match(withKnown.warnings[0]?.message ?? "", /yilmaz2024/);
});

test("checkDocumentConsistency kaynakça sayısını aşan [k] atıfları için E_CONSISTENCY_UNDEFINED_CITATION üretir", () => {
	const doc = [
		"# Rapor",
		"",
		"İlk bulgu [1], taşan atıf [4] ve aralık [2-3] ile bağlantılı [10](https://example.org).",
		"",
		"## Kaynaklar",
		"",
		"[1] Birinci kaynak.",
		"[2] İkinci kaynak.",
	].join("\n");

	const res = checkDocumentConsistency(doc);
	assert.equal(res.ok, false);
	const undefErrors = res.errors.filter((e) => e.code === "E_CONSISTENCY_UNDEFINED_CITATION");
	assert.equal(undefErrors.length, 2);
	assert.match(undefErrors[0]?.message ?? "", /\[3\]/);
	assert.match(undefErrors[1]?.message ?? "", /\[4\]/);
	assert.equal(res.stats.definedReferences, 2);

	const noBibRes = checkDocumentConsistency("Tek bölümde [5] geçti.", { expectedCitationCount: 3 });
	assert.equal(noBibRes.ok, false);
	assert.equal(noBibRes.errors[0]?.code, "E_CONSISTENCY_UNDEFINED_CITATION");
});

test("checkDocumentConsistency yetim kaynakları hem sayısal hem yazar-tarih eşleşmesiyle denetler", () => {
	const doc = [
		"# Literatür",
		"",
		"## Sentez",
		"",
		"Türkçe kaynakta etki doğrulandı (Yılmaz ve Kaya, 2024). Çoklu atıfta (Demir, 2023; Öztürk vd., 2022) tutarlılık görüldü.",
		"Anlatısal olarak Işık (2021) bu bulguyu destekledi.",
		"",
		"## References",
		"",
		"Yılmaz, A. ve Kaya, B. (2024). Birinci çalışma. Dergi, 12, 1-10.",
		"Demir, C. (2023). İkinci çalışma. Dergi, 11, 2-9.",
		"Öztürk, M., Can, E. ve Ak, F. (2022). Üçüncü çalışma. Dergi, 9, 4-8.",
		"Işık, D. (2021). Dördüncü çalışma. Dergi, 7, 1-5.",
		"Şahin, K. (2020). Hiç atıf almayan yetim çalışma. Dergi, 5, 1-4.",
	].join("\n");

	const res = checkDocumentConsistency(doc);
	assert.equal(res.ok, true);
	assert.equal(res.stats.definedReferences, 5);
	assert.deepEqual(res.stats.orphanReferences, ["Şahin (2020)"]);
	const orphanWarnings = res.warnings.filter((w) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE");
	assert.equal(orphanWarnings.length, 1);
	assert.match(orphanWarnings[0]?.message ?? "", /Şahin \(2020\)/);
});

test("checkDocumentConsistency kırık Şekil/Tablo atıflarını ve markdown tablo sayısını kontrol eder", () => {
	const docWithCaptions = [
		"# Rapor",
		"",
		"Veriler Şekil 1, Figure 3, Tablo 1 ve Table 2 içinde verilmiştir.",
		"",
		"**Şekil 1.** Dağılım grafiği",
		"",
		"**Tablo 1** Özet değerler",
	].join("\n");

	const res = checkDocumentConsistency(docWithCaptions);
	assert.equal(res.ok, true);
	assert.deepEqual(res.stats.brokenFigureRefs, [3]);
	assert.deepEqual(res.stats.brokenTableRefs, [2]);
	assert.ok(res.warnings.some((w) => w.code === "W_CONSISTENCY_BROKEN_FIGURE_REF" && w.message.includes("Şekil 3")));
	assert.ok(res.warnings.some((w) => w.code === "W_CONSISTENCY_BROKEN_TABLE_REF" && w.message.includes("Tablo 2")));

	// Başlıksız markdown tabloları: 1 tablo varsa Tablo 1 geçerli, Tablo 2 kırık
	const uncaptionedTableDoc = [
		"# Rapor",
		"",
		"Tablo 1 özet sunar; Tablo 2 ise belgede yoktur.",
		"",
		"| A | B |",
		"| --- | --- |",
		"| 1 | 2 |",
	].join("\n");
	const tblRes = checkDocumentConsistency(uncaptionedTableDoc);
	assert.deepEqual(tblRes.stats.brokenTableRefs, [2]);
});

test("checkDocumentConsistency atlamalı, sıra dışı ve yinelenen Şekil/Tablo numaralandırmasını yakalar", () => {
	const doc = [
		"# Rapor",
		"",
		"Tablo 1. İlk tablo",
		"",
		"Tablo 3. Atlamalı tablo",
		"",
		"Şekil 1. İlk şekil",
		"",
		"**Şekil 2.** İkinci şekil",
		"",
		"![Şekil 2: Yinelenen şekil](fig2b.png)",
	].join("\n");

	const res = checkDocumentConsistency(doc);
	assert.equal(res.ok, true);
	assert.deepEqual(res.stats.tableCaptions, [1, 3]);
	assert.deepEqual(res.stats.figureCaptions, [1, 2, 2]);
	assert.equal(res.stats.numberingIssues.length, 2);
	const gapWarnings = res.warnings.filter((w) => w.code === "W_CONSISTENCY_NUMBERING_GAP");
	assert.equal(gapWarnings.length, 2);
	assert.ok(gapWarnings.some((w) => w.message.includes("Tablo 1") && w.message.includes("Tablo 3")));
	assert.ok(gapWarnings.some((w) => w.message.includes("Şekil 2")));
});

test("lintRenderedReport APA/İSNAD yazar-tarih atıflarında yanlış W_LINT_UNCITED_NUMERIC üretmez", () => {
	const authorDateReport = [
		"# CSL Yazar-Tarih Raporu",
		"",
		"## Bulgular",
		"",
		"İlk deneyde %24 iyileşme gözlendi (Yılmaz, 2024). İkinci çalışmada p<0.01 anlamlılık saptandı (Yılmaz ve Kaya, 2024).",
		"Üçüncü kohortta n=150 katılımcı izlendi (Yılmaz & Kaya, 2024). Çok merkezli analizde %18 azalma bulundu (Yılmaz vd., 2024).",
		"Karşılaştırmalı değerlendirmede %32 artış bildirildi (Demir, 2023; Yılmaz, 2024). Sayfa göndermeli veride p<0.05 bulundu (bkz. Yılmaz, 2024, s. 15).",
		"Anlatısal atıfta Kaya vd. (2023) %11 etki büyüklüğü raporladı.",
		"Ancak bu cümledeki %45 oranının hiçbir atıfı yoktur.",
		"",
		"## Kaynakça",
		"",
		"Yılmaz, A. (2024). İlk çalışma. Dergi, 10, 1-10.",
		"Yılmaz, A. ve Kaya, B. (2024). İkinci çalışma. Dergi, 11, 2-12.",
		"Demir, C. (2023). Üçüncü çalışma. Dergi, 9, 3-8.",
		"Kaya, B., Demir, C. ve Can, D. (2023). Dördüncü çalışma. Dergi, 8, 4-9.",
	].join("\n");

	const res = lintRenderedReport(authorDateReport, { language: "tr" });
	assert.equal(res.ok, true, `Beklenmeyen hata: ${JSON.stringify(res.errors)}`);
	const numericWarnings = res.warnings.filter((w) => w.code === "W_LINT_UNCITED_NUMERIC");
	assert.equal(numericWarnings.length, 1);
	assert.match(numericWarnings[0]?.message ?? "", /%45/);
	assert.equal(res.warnings.filter((w) => w.code === "W_CONSISTENCY_ORPHAN_REFERENCE").length, 0);
});

test("lintRenderedReport tutarlılık bulgularını varsayılan olarak warnings, strictConsistency ile errors olarak bildirir", () => {
	const inconsistentDoc = [
		"# Rapor",
		"",
		"## Bulgular",
		"",
		"Ayrıntılar Şekil 2'de gösterilmekte olup [@eksik2025] anahtarı çözülmemiştir.",
		"",
		"## Kaynakça",
		"",
		"1. Yetim kaynak (2024).",
	].join("\n");

	const defaultRes = lintRenderedReport(inconsistentDoc, { language: "tr" });
	assert.equal(defaultRes.ok, true);
	const warnCodes = new Set(defaultRes.warnings.map((w) => w.code));
	assert.ok(warnCodes.has("W_CONSISTENCY_BROKEN_FIGURE_REF"));
	assert.ok(warnCodes.has("W_CONSISTENCY_UNRESOLVED_CITEKEY"));
	assert.ok(warnCodes.has("W_CONSISTENCY_ORPHAN_REFERENCE"));

	const strictRes = lintRenderedReport(inconsistentDoc, { language: "tr", strictConsistency: true });
	assert.equal(strictRes.ok, false);
	const errCodes = new Set(strictRes.errors.map((e) => e.code));
	assert.ok(errCodes.has("W_CONSISTENCY_BROKEN_FIGURE_REF"));
	assert.ok(errCodes.has("W_CONSISTENCY_UNRESOLVED_CITEKEY"));
	assert.ok(errCodes.has("W_CONSISTENCY_ORPHAN_REFERENCE"));

	// Sıra dışı başlık numaralandırması ve boş belge sınır durumu
	const outOfOrder = checkDocumentConsistency("Tablo 2. İkinci\n\nTablo 1. Birinci");
	assert.equal(outOfOrder.warnings.filter((w) => w.code === "W_CONSISTENCY_NUMBERING_GAP").length, 2);
	const emptyRes = checkDocumentConsistency("   ");
	assert.equal(emptyRes.ok, true);
	assert.equal(emptyRes.stats.definedReferences, 0);
});
