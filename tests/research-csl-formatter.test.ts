import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	CSL_STYLES,
	formatBibliography,
	formatCitationCluster,
	formatSingleReference,
	normalizeCitationStyle,
	normalizeCslLocale,
	parseCslAuthorName,
	recordToCslItem,
} from "../scripts/lib/research/csl-formatter.mjs";

const SAMPLE_SINGLE = {
	citekey: "yilmaz2024derin",
	title: "Derin Öğrenme ile Türkçe Metin Sınıflandırma",
	authors: ["Ahmet Yılmaz"],
	year: 2024,
	venue: "Türk Bilişim Dergisi",
	volume: "12",
	issue: "3",
	pages: "45-60",
	doi: "https://doi.org/10.1234/tbd.2024.01",
	type: "article-journal",
};

const SAMPLE_TWO_AUTHORS = {
	citekey: "yilmaz2024iki",
	title: "İki Yazarlı Klinik Değerlendirme",
	authors: ["Yılmaz, Ahmet", "Kaya, Zeynep"],
	year: 2024,
	venue: "Anadolu Tıp Dergisi",
	volume: "8",
	issue: "2",
	pages: "101-118",
	type: "article-journal",
};

const SAMPLE_THREE_AUTHORS = {
	citekey: "demir2023cok",
	title: "Şehir İçi Ulaşımda Öngörücü Modelleme",
	authors: ["Ömer Demir", "Şeyma Çelik", "İbrahim Güneş"],
	year: 2023,
	venue: "Ege Mühendislik Dergisi",
	volume: "15",
	issue: "1",
	pages: "12-29",
	type: "article-journal",
};

const SAMPLE_NO_YEAR = {
	citekey: "aydinNd",
	title: "Çağdaş Eğitim Yaklaşımları ve Ölçme",
	authors: ["Çağrı Aydın"],
	year: null,
	type: "book",
	publisher: "Ankara Akademi Yayınları",
};

const SAMPLE_TURKISH_CHARS = {
	citekey: "siginak2025",
	title: "Işık, İklim, Ğüçlü, Şekil, Çizgi, Örnek ve Üretim Üzerine İnceleme",
	authors: ["Şükrü Çiğdem", "İsmail Öztürk", "Ümit Işık"],
	year: 2025,
	venue: "Çağdaş Bilim ve İletişim Dergisi",
	volume: "4",
	issue: "1",
	pages: "1-19",
	type: "article-journal",
};

describe("csl-formatter: stil ve yerel normalleştirme", () => {
	it("desteklenen CSL stillerini ve takma adları doğru normalleştirir", () => {
		assert.deepEqual([...CSL_STYLES], ["apa", "isnad", "ieee", "numeric", "vancouver"]);
		assert.equal(normalizeCitationStyle(undefined), "apa");
		assert.equal(normalizeCitationStyle(""), "apa");
		assert.equal(normalizeCitationStyle("APA 7"), "apa");
		assert.equal(normalizeCitationStyle("apa-7"), "apa");
		assert.equal(normalizeCitationStyle("İSNAD"), "isnad");
		assert.equal(normalizeCitationStyle("isnad-metinici"), "isnad");
		assert.equal(normalizeCitationStyle("IEEE"), "ieee");
		assert.equal(normalizeCitationStyle("sayısal"), "numeric");
		assert.equal(normalizeCitationStyle("numeric"), "numeric");
		assert.equal(normalizeCitationStyle("Vancouver"), "vancouver");
		assert.equal(normalizeCitationStyle("kaeu"), "vancouver");
		assert.throws(() => normalizeCitationStyle("chicago"), /Desteklenmeyen atıf stili/u);
	});

	it("yerel kodları tr-TR ve en-US olarak normalleştirir", () => {
		assert.equal(normalizeCslLocale(undefined), "tr-TR");
		assert.equal(normalizeCslLocale("tr"), "tr-TR");
		assert.equal(normalizeCslLocale("tr_TR"), "tr-TR");
		assert.equal(normalizeCslLocale("en"), "en-US");
		assert.equal(normalizeCslLocale("en-US"), "en-US");
		assert.equal(normalizeCslLocale("en_GB"), "en-US");
	});
});

describe("csl-formatter: recordToCslItem ve yazar ayrıştırma", () => {
	it("Soyad, Ad; Ad Soyad; parçacıklı ad ve kurumsal yazarları ayrıştırır", () => {
		assert.deepEqual(parseCslAuthorName("Yılmaz, Ahmet"), { family: "Yılmaz", given: "Ahmet" });
		assert.deepEqual(parseCslAuthorName("Ahmet Can Yılmaz"), { family: "Yılmaz", given: "Ahmet Can" });
		assert.deepEqual(parseCslAuthorName("Johannes van der Waals"), { family: "van der Waals", given: "Johannes" });
		assert.deepEqual(parseCslAuthorName("Dünya Sağlık Örgütü"), { literal: "Dünya Sağlık Örgütü" });
		assert.deepEqual(parseCslAuthorName("World Health Organization"), { literal: "World Health Organization" });
		assert.deepEqual(parseCslAuthorName("TÜBİTAK"), { literal: "TÜBİTAK" });
		assert.deepEqual(parseCslAuthorName({ family: "Şahin", given: "Özgür" }), { family: "Şahin", given: "Özgür" });
	});

	it("KATIP kaydını geçerli CSL-JSON'a çevirir, DOI normalleştirir ve tarihsiz kayıtta issued atlar", () => {
		const item = recordToCslItem(SAMPLE_SINGLE);
		assert.equal(item.id, "yilmaz2024derin");
		assert.equal(item.type, "article-journal");
		assert.deepEqual(item.author, [{ family: "Yılmaz", given: "Ahmet" }]);
		assert.deepEqual(item.issued, { "date-parts": [[2024]] });
		assert.equal(item["container-title"], "Türk Bilişim Dergisi");
		assert.equal(item.volume, "12");
		assert.equal(item.issue, "3");
		assert.equal(item.page, "45-60");
		assert.equal(item.DOI, "10.1234/tbd.2024.01");

		const noYear = recordToCslItem(SAMPLE_NO_YEAR, "custom-id");
		assert.equal(noYear.id, "custom-id");
		assert.equal("issued" in noYear, false);
		assert.equal(noYear.type, "book");
	});

	it("mevcut CSL-JSON öğesi üzerinde idempotent çalışır", () => {
		const first = recordToCslItem(SAMPLE_SINGLE);
		const second = recordToCslItem(first);
		assert.deepEqual(second, first);
	});
});

describe("csl-formatter: APA 7 (tr-TR ve en-US)", () => {
	it("tr-TR için tek, iki, 3+ yazarlı, tarihsiz ve çoklu metin içi atıf üretir", () => {
		assert.equal(formatCitationCluster([SAMPLE_SINGLE], { style: "apa", locale: "tr-TR" }), "(Yılmaz, 2024)");
		assert.equal(
			formatCitationCluster([SAMPLE_TWO_AUTHORS], { style: "apa", locale: "tr-TR" }),
			"(Yılmaz & Kaya, 2024)",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS], { style: "apa", locale: "tr-TR" }),
			"(Demir vd., 2023)",
		);
		assert.equal(formatCitationCluster([SAMPLE_NO_YEAR], { style: "apa", locale: "tr-TR" }), "(Aydın, t.y.)");
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_THREE_AUTHORS], { style: "apa", locale: "tr-TR" }),
			"(Demir vd., 2023; Yılmaz, 2024)",
		);
	});

	it("en-US için et al. ve n.d. yerel terimlerini uygular", () => {
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS], { style: "apa", locale: "en-US" }),
			"(Demir et al., 2023)",
		);
		assert.equal(formatCitationCluster([SAMPLE_NO_YEAR], { style: "apa", locale: "en-US" }), "(Aydın, n.d.)");
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_THREE_AUTHORS], { style: "apa", locale: "en-US" }),
			"(Demir et al., 2023; Yılmaz, 2024)",
		);
	});

	it("APA 7 kaynakçasını alfabetik sıralar ve t.y. / DOI biçimlerini doğru üretir", () => {
		const bib = formatBibliography([SAMPLE_SINGLE, SAMPLE_NO_YEAR, SAMPLE_THREE_AUTHORS], {
			style: "apa",
			locale: "tr-TR",
		});
		assert.equal(bib.style, "apa");
		assert.equal(bib.locale, "tr-TR");
		assert.equal(bib.entries.length, 3);
		assert.deepEqual(
			bib.entries.map((e) => e.id),
			["aydinNd", "demir2023cok", "yilmaz2024derin"],
		);
		assert.match(bib.entries[0].text, /^Aydın, Ç\. \(t\.y\.\)\./u);
		assert.match(bib.entries[1].text, /^Demir, Ö\., Çelik, Ş\., & Güneş, İ\. \(2023\)\./u);
		assert.match(
			bib.entries[2].text,
			/^Yılmaz, A\. \(2024\)\. Derin Öğrenme ile Türkçe Metin Sınıflandırma\. Türk Bilişim Dergisi, 12\(3\), 45-60\. https:\/\/doi\.org\/10\.1234\/tbd\.2024\.01$/u,
		);
		assert.equal(bib.text.split("\n").length, 3);
	});
});

describe("csl-formatter: İSNAD 2. Baskı Metin İçi (tr-TR)", () => {
	it("İSNAD metin içi atıflarını (tek, iki, 3+ yazarlı ve çoklu) doğru üretir", () => {
		assert.equal(formatCitationCluster([SAMPLE_SINGLE], { style: "isnad", locale: "tr-TR" }), "(Yılmaz, 2024)");
		assert.equal(
			formatCitationCluster([SAMPLE_TWO_AUTHORS], { style: "isnad", locale: "tr-TR" }),
			"(Yılmaz - Kaya, 2024)",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS], { style: "isnad", locale: "tr-TR" }),
			"(Demir vd., 2023)",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS, SAMPLE_SINGLE], { style: "isnad", locale: "tr-TR" }),
			"(Demir vd., 2023; Yılmaz, 2024)",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_THREE_AUTHORS], { style: "isnad", locale: "tr-TR" }),
			"(Yılmaz, 2024; Demir vd., 2023)",
		);
	});

	it("İSNAD kaynakçasında tam ön ad, cilt/sayı (yıl) ve tarihsiz kitapta ts. biçimini üretir", () => {
		const single = formatSingleReference(SAMPLE_SINGLE, { style: "isnad", locale: "tr-TR" });
		assert.match(single, /^Yılmaz, Ahmet\./u);
		assert.match(single, /Türk Bilişim Dergisi 12\/3 \(2024\), 45-60/u);
		assert.match(single, /https:\/\/doi\.org\/10\.1234\/tbd\.2024\.01/u);

		const noYearBook = formatSingleReference(SAMPLE_NO_YEAR, { style: "isnad", locale: "tr-TR" });
		assert.match(noYearBook, /^Aydın, Çağrı\./u);
		assert.match(noYearBook, /\bts\./u);
	});
});

describe("csl-formatter: IEEE (tr-TR ve en-US) ve numeric", () => {
	it("IEEE sayısal metin içi atıfları indexMap olmadan ve indexMap ile doğru üretir", () => {
		assert.equal(formatCitationCluster([SAMPLE_SINGLE], { style: "ieee", locale: "tr-TR" }), "[1]");
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS], { style: "ieee", locale: "tr-TR" }),
			"[1], [2]",
		);

		const indexMap = new Map([
			["yilmaz2024derin", 3],
			["demir2023cok", 5],
		]);
		assert.equal(formatCitationCluster([SAMPLE_SINGLE], { style: "ieee", locale: "tr-TR", indexMap }), "[3]");
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS, SAMPLE_SINGLE], { style: "ieee", locale: "tr-TR", indexMap }),
			"[3], [5]",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE], {
				style: "ieee",
				locale: "en-US",
				indexMap: { yilmaz2024derin: 4 },
			}),
			"[4]",
		);
	});

	it("IEEE kaynakçasında tr-TR (ve, c., sy., ss.) ve en-US (and, vol., no., pp.) yerel terimlerini uygular", () => {
		const bibTr = formatBibliography([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS], { style: "ieee", locale: "tr-TR" });
		assert.match(bibTr.entries[0].text, /^\[1\] A\. Yılmaz, .*c\. 12, sy\. 3, ss\. 45-60, 2024/u);
		assert.match(bibTr.entries[1].text, /^\[2\] A\. Yılmaz ve Z\. Kaya,/u);

		const bibEn = formatBibliography([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS], { style: "ieee", locale: "en-US" });
		assert.match(bibEn.entries[0].text, /^\[1\] A\. Yılmaz, .*vol\. 12, no\. 3, pp\. 45–60, 2024/u);
		assert.match(bibEn.entries[1].text, /^\[2\] A\. Yılmaz and Z\. Kaya,/u);
	});

	it("numeric stili geriye dönük uyumlu [1, 2] atıf ve sıralı kaynakça üretir", () => {
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS], { style: "numeric" }),
			"[1, 2]",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS, SAMPLE_SINGLE], {
				style: "numeric",
				indexMap: { yilmaz2024derin: 2, demir2023cok: 5 },
			}),
			"[5, 2]",
		);

		const bib = formatBibliography([SAMPLE_SINGLE, SAMPLE_NO_YEAR], {
			style: "numeric",
			locale: "tr-TR",
		});
		assert.equal(bib.entries.length, 2);
		assert.equal(bib.entries[0].id, "yilmaz2024derin");
		assert.equal(bib.entries[1].id, "aydinNd");
		assert.doesNotMatch(bib.entries[0].text, /^\[1\]/u);
		assert.match(bib.text, /^\[1\] Yılmaz, A\. \(2024\)/mu);
		assert.match(bib.text, /^\[2\] Aydın, Ç\. \(t\.y\.\)/mu);

		const single = formatSingleReference(SAMPLE_SINGLE, { style: "numeric", locale: "tr-TR" });
		assert.match(single, /^Yılmaz, A\. \(2024\)/u);
	});
});

describe("csl-formatter: Vancouver (tr-TR ve en-US)", () => {
	it("metin içi sayısal atıfları (1), (1, 2) ve indexMap ile görünüm sırasına göre üretir", () => {
		assert.equal(formatCitationCluster([SAMPLE_SINGLE], { style: "vancouver", locale: "tr-TR" }), "(1)");
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS], { style: "vancouver", locale: "tr-TR" }),
			"(1, 2)",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_THREE_AUTHORS, SAMPLE_SINGLE], {
				style: "vancouver",
				locale: "tr-TR",
				indexMap: { yilmaz2024derin: 2, demir2023cok: 5 },
			}),
			"(2, 5)",
		);
	});

	it("6+ yazarda tr-TR için 've ark.', en-US için 'et al.' ve görünüm sırasını korur", () => {
		const eightAuthors = {
			citekey: "demir2025multi",
			title: "Çok Merkezli Klinik Beslenme Değerlendirmesi",
			authors: [
				"Ömer Demir",
				"Şeyma Çelik",
				"İbrahim Güneş",
				"Ümit Işık",
				"Çağrı Aydın",
				"Fatma Şahin",
				"Ali Kaya",
				"Zeynep Arslan",
			],
			year: 2025,
			venue: "Türkiye Klinikleri Sağlık Bilimleri Dergisi",
			volume: "10",
			issue: "1",
			pages: "12-24",
			doi: "10.5336/healthsci.2025.1001",
			type: "article-journal",
		};
		const bibTr = formatBibliography([SAMPLE_SINGLE, eightAuthors], { style: "vancouver", locale: "tr-TR" });
		assert.equal(bibTr.style, "vancouver");
		assert.deepEqual(
			bibTr.entries.map((e) => e.id),
			["yilmaz2024derin", "demir2025multi"],
		);
		assert.match(bibTr.entries[0].text, /^1\. Yılmaz A\. Derin Öğrenme ile Türkçe Metin Sınıflandırma\./u);
		assert.match(bibTr.entries[1].text, /^2\. Demir Ö, Çelik Ş, Güneş İ, Işık Ü, Aydın Ç, Şahin F, ve ark\./u);

		const bibEn = formatBibliography([eightAuthors], { style: "vancouver", locale: "en-US" });
		assert.match(bibEn.entries[0].text, /^1\. Demir Ö, Çelik Ş, Güneş İ, Işık Ü, Aydın Ç, Şahin F, et al\./u);
	});
});

describe("csl-formatter: Türkçe karakterler, HTML temizliği ve sınır durumları", () => {
	it("tüm stillerde ıİğĞşŞçÇöÖüÜ karakterlerini bozmadan korur", () => {
		for (const style of CSL_STYLES) {
			const cluster = formatCitationCluster([SAMPLE_TURKISH_CHARS], { style, locale: "tr-TR" });
			const ref = formatSingleReference(SAMPLE_TURKISH_CHARS, { style, locale: "tr-TR" });
			assert.ok(cluster.length > 0);
			assert.ok(ref.includes("Işık, İklim, Ğüçlü, Şekil, Çizgi, Örnek ve Üretim Üzerine İnceleme"));
			assert.ok(ref.includes("Çağdaş Bilim ve İletişim Dergisi"));
			assert.ok(ref.includes("Çiğdem"));
		}
		assert.equal(
			formatCitationCluster([SAMPLE_TURKISH_CHARS], { style: "apa", locale: "tr-TR" }),
			"(Çiğdem vd., 2025)",
		);
	});

	it("başlık veya dergi içindeki HTML etiketlerini güvenle temizler ve boş girdilerde hata atmaz", () => {
		const htmlRecord = {
			citekey: "html2024",
			title: "<i>İtalik</i> &amp; <b>Kalın</b> Başlık: a < b",
			authors: ["Özgür Şahin"],
			year: 2024,
			venue: "<em>Türk</em> Biyoloji Dergisi",
		};
		const ref = formatSingleReference(htmlRecord, { style: "apa", locale: "tr-TR" });
		assert.doesNotMatch(ref, /<\/?(?:i|b|em)\b/iu);
		assert.ok(ref.includes("İtalik & Kalın Başlık: a < b"));
		assert.ok(ref.includes("Türk Biyoloji Dergisi"));

		assert.equal(formatCitationCluster([], { style: "apa" }), "");
		assert.deepEqual(formatBibliography([], { style: "apa" }), {
			style: "apa",
			locale: "tr-TR",
			entries: [],
			text: "",
		});
		assert.equal(formatSingleReference(null as unknown as Record<string, never>), "");
	});
});

describe("csl-formatter: tür kapsamı, çoklu yazar eşikleri ve ayrıştırma (disambiguation)", () => {
	it("book, chapter, paper-conference, thesis, report, webpage, dataset ve software türlerini 4 stilde doğru biçimlendirir", () => {
		const book = {
			citekey: "karasar2020",
			title: "Bilimsel Araştırma Yöntemi",
			authors: ["Niyazi Karasar"],
			year: 2020,
			type: "book",
			publisher: "Nobel Akademik Yayıncılık",
			publisherPlace: "Ankara",
			edition: "35",
			doi: "10.1234/book.2020",
		};
		const chapter = {
			citekey: "chap2023",
			title: "Neural Scaling Laws",
			authors: ["Jane Doe", "John Roe"],
			year: 2023,
			type: "chapter",
			"container-title": "Handbook of Artificial Intelligence",
			publisher: "Springer",
			publisherPlace: "Berlin",
			edition: "2",
			volume: "3",
			pages: "110-145",
			doi: "10.1007/978-3-000-1",
		};
		const conf = {
			citekey: "conf2024",
			title: "Efficient Transformers for Turkish NLP",
			authors: ["Ali Kaya", "Veli Demir"],
			issued: { "date-parts": [[2024, 11]] },
			type: "paper-conference",
			"container-title": "Proceedings of EMNLP 2024",
			publisher: "ACL",
			publisherPlace: "Miami, FL",
			pages: "200-212",
		};
		const thesisUrl = {
			citekey: "tezurl2024",
			title: "Deep Learning for Medical Imaging",
			authors: ["Zeynep Arslan"],
			year: 2024,
			type: "thesis",
			publisher: "Middle East Technical University",
			publisherPlace: "Ankara",
			genre: "Doctoral dissertation",
			url: "https://open.metu.edu.tr/handle/12345",
		};
		const webpage = {
			citekey: "web2024",
			title: "Open Science Policy",
			accessed: "2025-02-05",
			type: "webpage",
			"container-title": "UNESCO",
			url: "https://unesco.org/open-science",
		};
		const dataset = {
			citekey: "data2024",
			title: "Turkish Corpus v2",
			authors: ["Hasan Çelik"],
			year: 2024,
			type: "dataset",
			publisher: "Zenodo",
			doi: "10.5281/zenodo.12345",
		};

		assert.equal(
			formatSingleReference(book, { style: "apa", locale: "tr-TR" }),
			"Karasar, N. (2020). Bilimsel Araştırma Yöntemi (35. bs.). Nobel Akademik Yayıncılık. https://doi.org/10.1234/book.2020",
		);
		assert.equal(
			formatSingleReference(book, { style: "apa", locale: "en-US" }),
			"Karasar, N. (2020). Bilimsel Araştırma Yöntemi (35th ed.). Nobel Akademik Yayıncılık. https://doi.org/10.1234/book.2020",
		);
		assert.equal(
			formatSingleReference(book, { style: "isnad", locale: "tr-TR" }),
			"Karasar, Niyazi. Bilimsel Araştırma Yöntemi. Ankara: Nobel Akademik Yayıncılık, 35. Basım, 2020. https://doi.org/10.1234/book.2020",
		);
		assert.equal(
			formatSingleReference(book, { style: "ieee", locale: "en-US" }),
			"[1] N. Karasar, Bilimsel Araştırma Yöntemi, 35th ed. Ankara: Nobel Akademik Yayıncılık, 2020. doi: 10.1234/book.2020.",
		);
		assert.equal(
			formatSingleReference(book, { style: "vancouver", locale: "tr-TR" }),
			"1. Karasar N. Bilimsel Araştırma Yöntemi. 35. bs. Ankara: Nobel Akademik Yayıncılık; 2020. doi:10.1234/book.2020",
		);

		assert.equal(
			formatSingleReference(chapter, { style: "apa", locale: "en-US" }),
			"Doe, J., & Roe, J. (2023). Neural Scaling Laws. In Handbook of Artificial Intelligence (2nd ed., Vol. 3, pp. 110\u2013145). Springer. https://doi.org/10.1007/978-3-000-1",
		);
		assert.equal(
			formatSingleReference(chapter, { style: "isnad", locale: "tr-TR" }),
			"Doe, Jane - Roe, John. \u201CNeural Scaling Laws\u201D. Handbook of Artificial Intelligence. 3/110-145. Berlin: Springer, 2. Basım, 2023. https://doi.org/10.1007/978-3-000-1",
		);
		assert.equal(
			formatSingleReference(conf, { style: "ieee", locale: "en-US" }),
			"[1] A. Kaya and V. Demir, \u201CEfficient Transformers for Turkish NLP,\u201D in Proceedings of EMNLP 2024, Miami, FL: ACL, Nov. 2024, pp. 200\u2013212.",
		);
		assert.equal(
			formatSingleReference(thesisUrl, { style: "apa", locale: "en-US" }),
			"Arslan, Z. (2024). Deep Learning for Medical Imaging [Doctoral dissertation, Middle East Technical University]. https://open.metu.edu.tr/handle/12345",
		);
		assert.equal(
			formatSingleReference(webpage, { style: "apa", locale: "tr-TR" }),
			"Open Science Policy. (t.y.). UNESCO. Erişim 05 Şubat 2025, adresinden https://unesco.org/open-science",
		);
		assert.equal(
			formatSingleReference(webpage, { style: "vancouver", locale: "tr-TR" }),
			"1. Open Science Policy [Internet]. [Erişim Tarihi: 05 Şubat 2025]. Erişim Adresi: https://unesco.org/open-science",
		);
		assert.equal(
			formatSingleReference(dataset, { style: "apa", locale: "tr-TR" }),
			"Çelik, H. (2024). Turkish Corpus v2 [Veri kümesi]. Zenodo. https://doi.org/10.5281/zenodo.12345",
		);
	});

	it("APA 7 yıl eki (a/b), aynı yazar yıl birleştirme, ön ad ayrıştırması, 21+ yazar üç nokta ve Türkçe sıralamayı uygular", () => {
		const yA = { citekey: "y2024a", title: "Alpha Study", authors: ["Ahmet Yılmaz"], year: 2024, venue: "J A", type: "article-journal" };
		const yB = { citekey: "y2024b", title: "Beta Study", authors: ["Ahmet Yılmaz"], year: 2024, venue: "J B", type: "article-journal" };
		const yOld = { citekey: "y2022", title: "Earlier Study", authors: ["Ahmet Yılmaz"], year: 2022, venue: "J C", type: "article-journal" };
		const yOther = { citekey: "my2024", title: "Other Author", authors: ["Mehmet Yılmaz"], year: 2024, venue: "J D", type: "article-journal" };

		assert.equal(formatCitationCluster([yB, yA], { style: "apa", locale: "tr-TR" }), "(Yılmaz, 2024a, 2024b)");
		assert.equal(formatCitationCluster([yA, yOld], { style: "apa", locale: "tr-TR" }), "(Yılmaz, 2022, 2024)");
		assert.equal(formatCitationCluster([yA, yOther], { style: "apa", locale: "tr-TR" }), "(A. Yılmaz, 2024; M. Yılmaz, 2024)");

		const bib = formatBibliography([yB, yA, yOld, yOther], { style: "apa", locale: "tr-TR" });
		assert.deepEqual(bib.entries.map((e) => e.id), ["y2022", "y2024a", "y2024b", "my2024"]);
		assert.match(bib.entries[1]!.text, /^Yılmaz, A\. \(2024a\)\./u);
		assert.match(bib.entries[2]!.text, /^Yılmaz, A\. \(2024b\)\./u);
		assert.match(bib.entries[3]!.text, /^Yılmaz, M\. \(2024\)\./u);

		const twentyTwo = {
			citekey: "many22",
			title: "Large Consortium Paper",
			authors: Array.from({ length: 22 }, (_, i) => `First${i + 1} Last${i + 1}`),
			year: 2024,
			venue: "Consortium J",
			type: "article-journal",
		};
		assert.match(formatSingleReference(twentyTwo, { style: "apa", locale: "en-US" }), /Last19, F\., \u2026 Last22, F\. \(2024\)/u);
		assert.match(formatSingleReference(twentyTwo, { style: "ieee", locale: "tr-TR" }), /^\[1\] F\. Last1 vd\.,/u);
		assert.match(formatSingleReference(twentyTwo, { style: "ieee", locale: "en-US" }), /^\[1\] F\. Last1 et al\.,/u);

		const trSort = formatBibliography(
			[
				{ citekey: "s2", title: "T", authors: ["Şamil Şahin"], year: 2024, venue: "V" },
				{ citekey: "s1", title: "T", authors: ["Sami Say"], year: 2024, venue: "V" },
				{ citekey: "i2", title: "T", authors: ["İsmail İşler"], year: 2024, venue: "V" },
				{ citekey: "i1", title: "T", authors: ["Ilker Işık"], year: 2024, venue: "V" },
				{ citekey: "c2", title: "T", authors: ["Çetin Çelik"], year: 2024, venue: "V" },
				{ citekey: "c1", title: "T", authors: ["Can Celik"], year: 2024, venue: "V" },
			],
			{ style: "apa", locale: "tr-TR" },
		);
		assert.deepEqual(trSort.entries.map((e) => e.id), ["c1", "c2", "i1", "i2", "s1", "s2"]);
	});

	it("tireli adlar, parçacıklı soyadlar, soru/ünlem sonlu başlıklar ve Vancouver aralık daraltmayı doğru işler", () => {
		const qPaper = {
			citekey: "picard2022",
			title: "Single Page Study with Question?",
			authors: ["Jean-Luc Picard", "Johannes van der Waals"],
			year: 2022,
			venue: "Nature",
			volume: "600",
			pages: "42",
			type: "article-journal",
		};
		assert.equal(
			formatSingleReference(qPaper, { style: "apa", locale: "tr-TR" }),
			"Picard, J.-L., & van der Waals, J. (2022). Single Page Study with Question? Nature, 600, 42.",
		);
		assert.equal(
			formatSingleReference(qPaper, { style: "isnad", locale: "tr-TR" }),
			"Picard, Jean-Luc - Waals, Johannes van der. \u201CSingle Page Study with Question?\u201D Nature 600 (2022), 42.",
		);
		assert.equal(
			formatSingleReference(qPaper, { style: "ieee", locale: "en-US" }),
			"[1] J.-L. Picard and J. van der Waals, \u201CSingle Page Study with Question?,\u201D Nature, vol. 600, p. 42, 2022.",
		);
		assert.equal(
			formatSingleReference(qPaper, { style: "vancouver", locale: "en-US" }),
			"1. Picard J-L, van der Waals J. Single Page Study with Question? Nature. 2022;600:42.",
		);
		assert.equal(
			formatCitationCluster([SAMPLE_SINGLE, SAMPLE_TWO_AUTHORS, SAMPLE_THREE_AUTHORS], { style: "vancouver", locale: "tr-TR" }),
			"(1\u20133)",
		);
	});

	it("HTML etiket temizleyici kapanmamış büyük girdilerde doğrusal O(n) sürede çalışır (ReDoS koruması)", () => {
		const startedAt = performance.now();
		const formatted = formatSingleReference(
			{
				citekey: "redos2026",
				title: `<i>Başlık</i> <a${" ".repeat(50_000)} son`,
				authors: ["Ali Yılmaz"],
				year: 2026,
				venue: "Test Dergisi",
				type: "article-journal",
			},
			{ style: "apa", locale: "tr-TR" },
		);
		const elapsedMs = performance.now() - startedAt;
		assert.ok(elapsedMs < 150, `expected linear HTML sanitization (<150ms), took ${elapsedMs.toFixed(1)}ms`);
		assert.ok(formatted.includes("Başlık"), "valid HTML tag content preserved");
		assert.ok(!formatted.includes("<i>"), "valid HTML tags stripped");
	});
});
