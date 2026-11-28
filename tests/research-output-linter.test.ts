import assert from "node:assert/strict";
import test from "node:test";

import { lintRenderedReport } from "../scripts/lib/research/index.mjs";

const VALID_REPORT = [
	"# Hızlı Kaynak Taraması: Örnek Konu",
	"",
	"## Kapsam Tablosu",
	"",
	"| Kaynak | Durum | Kayıt |",
	"| --- | --- | --- |",
	"| PubMed | başarılı | 2 |",
	"",
	"## Sonuç Listesi (azalan alaka)",
	"",
	"| # | Başlık | Yıl |",
	"| --- | --- | --- |",
	"| 1 ✅ | Çalışma A | 2025 |",
	"",
	"## Eşik Üstü Özetler (≥85)",
	"",
	"Çalışma A umut verici sonuçlar gösterdi [1].",
	"",
	"## Çıkarımlar",
	"",
	"**Çıkarım 1:** Klinik yarar sınırlıdır (#1).",
	"",
	"## Kaynakça",
	"",
	"1. Yazar A. Çalışma A. 2025. https://doi.org/10.1000/a",
].join("\n");

test("lintRenderedReport geçerli raporu hatasız geçirir", () => {
	const result = lintRenderedReport(VALID_REPORT, {
		requiredHeadings: ["Kapsam Tablosu", "Sonuç Listesi", "Eşik Üstü Özetler", "Çıkarımlar", "Kaynakça"],
		requireCitations: true,
		language: "tr",
	});
	assert.equal(result.ok, true);
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.warnings, []);
});

test("lintRenderedReport yapısal, tablo, yer tutucu ve atıf hatalarını reddeder", () => {
	const empty = lintRenderedReport("   ");
	assert.equal(empty.ok, false);
	assert.equal(empty.errors[0]?.code, "E_LINT_EMPTY_DOCUMENT");

	const broken = [
		"# Başlık",
		"",
		"## Sonuç Listesi",
		"",
		"| # | Başlık |",
		"| --- | --- |",
		"| 1 | Yalnız üç sütun | fazla |",
		"",
		"## Özet",
		"",
		"Olmayan atıf [9] ve yer tutucu TODO: burayı yaz ve [konu].",
		"",
		"## Çıkarımlar",
		"",
		"**Çıkarım 1:** Geçersiz satır göndermesi (#99).",
		"",
		"## Kaynakça",
		"",
		"1. Yetim kaynak.",
	].join("\n");

	const res = lintRenderedReport(broken, {
		requiredHeadings: ["Kapsam Tablosu", "Sonuç Listesi"],
		requireCitations: true,
	});
	assert.equal(res.ok, false);
	const codes = new Set(res.errors.map((err) => err.code));
	assert.ok(codes.has("E_LINT_MISSING_HEADING"));
	assert.ok(codes.has("E_LINT_BROKEN_TABLE"));
	assert.ok(codes.has("E_LINT_PLACEHOLDER"));
	assert.ok(codes.has("E_LINT_ORPHAN_CITATION"));
});

test("lintRenderedReport üslup uyarılarını yayını durdurmadan warnings olarak bildirir", () => {
	const withWarnings = [
		"# Rapor",
		"",
		"## Özet",
		"",
		"Bu taramada tüm literatür tarandı ve sonuç kesin olarak kanıtlanmıştır.",
		"",
		"## References",
		"",
		"1. Kaynak.",
		"",
		"```md",
		"TODO: kod bloğu içi yok sayılır",
		"```",
	].join("\n");

	const res = lintRenderedReport(withWarnings, { language: "tr", minSectionSentences: 2 });
	assert.equal(res.ok, true, `Beklenmeyen error: ${JSON.stringify(res.errors)}`);
	const warningCodes = new Set(res.warnings.map((w) => w.code));
	assert.ok(warningCodes.has("W_LINT_OVERCLAIM"));
	assert.ok(warningCodes.has("W_LINT_ENGLISH_HEADING"));
	assert.ok(warningCodes.has("W_LINT_SHORT_SECTION"));
});

test("lintRenderedReport atıfsız sayısal iddialar (%, p<, n=) için ölümcül olmayan W_LINT_UNCITED_NUMERIC uyarısı üretir", () => {
	const uncitedDoc = [
		"# Hızlı Kaynak Taraması: Sayısal Denetim",
		"",
		"## Soruya Doğrudan Yanıt ve Sentez",
		"",
		"Randomize grupta iyileşme oranı %24 olarak bulundu ve fark anlamlıydı (p<0.05). Toplam örneklem n=120 katılımcıdan oluştu.",
		"",
		"## Eşik Üstü Özetler (≥85)",
		"",
		"Bağlantıdaki [test%20sayfa](https://example.org/?n=10) ve atıflı cümlede %18 artış görüldü (#1) ya da [1].",
		"",
		"| Çalışma | Etki |",
		"| --- | --- |",
		"| Tablo satırı | %50 |",
		"",
		"```text",
		"Kod bloğu içinde p<0.01 yok sayılır.",
		"```",
		"",
		"## Kaynakça",
		"",
		"1. Yazar A. Başlık. 2025. https://doi.org/10.1000/1",
	].join("\n");

	const res = lintRenderedReport(uncitedDoc, { language: "tr" });
	assert.equal(res.ok, true);
	const numericWarnings = res.warnings.filter((w) => w.code === "W_LINT_UNCITED_NUMERIC");
	assert.equal(numericWarnings.length, 2);

	const citedDoc = [
		"# Rapor",
		"",
		"## Soruya Doğrudan Yanıt ve Sentez",
		"",
		"Randomize grupta iyileşme %24 arttı (p<0.01, n=120) [1]. İkinci çalışmada ise %12 değişim izlendi (#2).",
		"",
		"## Kaynakça",
		"",
		"1. Kaynak 1.",
		"2. Kaynak 2.",
	].join("\n");
	const cleanRes = lintRenderedReport(citedDoc, { language: "tr" });
	assert.equal(cleanRes.warnings.filter((w) => w.code === "W_LINT_UNCITED_NUMERIC").length, 0);
});
