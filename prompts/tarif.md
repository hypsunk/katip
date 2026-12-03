---
description: Makaleler, veri kümeleri, belgeler ve kodla desteklenen, uygulanabilir makine öğrenmesi eğitim tariflerini sıralayarak sun.
args: <gorev-veya-makale>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu hedef için uygulanabilir makine öğrenmesi eğitim tarifleri bul: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Aşağıdaki başlıklar biçim örneğidir; dosya yollarını, araç API'lerini ve `verified`, `unverified`, `blocked`, `inferred` durum belirteçlerini değiştirme.

Görevden kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

## Gerekli çıktılar

- `outputs/.plans/<slug>-recipe.md`
- `outputs/.drafts/<slug>-recipe-research.md`
- `outputs/<slug>-recipe.md`
- `outputs/<slug>-recipe.provenance.md`

## Araştırma ve yakınsama bütçesi

- `/tarif` sınırlı, uygulanabilir bir eğitim tarifi sentezidir; 20 kanallı derin literatür taraması değildir. Ağır `/derinarastir` araçlarını (`katip_kesif_yurut`, `katip_kimlik_uzlastir`) çağırma; hedefli `katip_science_database_search`, `web_search`, `fetch_content`, `hf_dataset_info`, `hf_repo_files` ve `hf_repo_read_file` kullan.
- Çok megabaytlık ham veri kümesi/korpus dosyaları indirme veya bu aşamada plansız tokenizer/eğitim deneyi çalıştırma; şema/bölümleme için yalnızca üstveri ve hafif API sorgularına dayan.
- **Yakınsama bütçesi:** en fazla ~15–20 araştırma/doğrulama araç çağrısı, en fazla 3–5 aday tarif ve en fazla 3–4 birincil veri kümesi kontrolü. Bütçeye yaklaştığında veya yeterli kanıt toplandığında aramayı durdur; **mutlaka** `outputs/.drafts/<slug>-recipe-research.md` taslağını yaz ve `katip_arastirma(islem: "belge_uret", docKind: "tarif", ...)` ile teslimi tamamla.

## İş Akışı

1. **Plan** — `outputs/.plans/<slug>-recipe.md` dosyasını hedef görev, karşılaştırmalı ölçüm veya istenen davranış, aday kaynak türleri, uygulanabilirlik kısıtları ve bir görev çizelgesiyle yaz. Planı yazdıktan sonra otomatik olarak devam et.
2. **Araştırma** — Görev geniş bir makale/kod taraması gerektiriyorsa `researcher` alt-ajanını kullan. Dar görevlerde kanıtı doğrudan topla. Araştırma yalnızca örnek betiklerden değil, sonuç kanıtından başlamalıdır; `katip_kesif_yurut`/`katip_kimlik_uzlastir` yerine hedefli sorgularla ilerle.
3. **Tarif çıkarma** — Umut vadeden her yaklaşım için gözlenen sonucu, onu üreten tam tarife bağla. Yararlı bir kayıt şunları içerir: makale veya rapor, karşılaştırmalı ölçüm/sonuç, veri kümesi, eğitim yöntemi, temel hiperparametreler, hesaplama varsayımları, uygulama kod yolu ve güncel belgeler.
4. **Veri kümesi doğrulama** — Her veri kümesinin erişilebilir olup olmadığını, hangi bölümlemeleri/sütunları sunduğunu ve biçiminin yöntemle uyuşup uyuşmadığını kontrol et. Mevcut olduğunda Hugging Face veri kümeleri için `hf_dataset_info` kullan (kapalı/gated veri kümelerinde `401` alırsan bunu erişim kısıtı olarak kaydet). Ham veri dosyaları indirme; şema veya erişilebilirlik doğrudan kontrol edilmediyse `unverified` olarak işaretle, kullanılabilir olduğunu ima etme.
5. **Uygulama dayanağı** — Seçilen eğitim yolu için çalışan kod veya resmî belgeler bul. İlgili Hugging Face Hub depoları için `hf_repo_files` ve `hf_repo_read_file` kullan. Güncel resmî belgeleri ve etkin biçimde bakımı yapılan depoları tercih et. Mevcut olduğunda tam dosya yollarını, fonksiyon adlarını, sınıf adlarını ve komut kalıplarını kaydet.
6. **Sentez ve kaynak kökeni** — Önce `outputs/.drafts/<slug>-recipe-research.md` dosyasını yaz, ardından yapılandırılmış `payload` ile `katip_arastirma` (`islem: "belge_uret"`, `docKind: "tarif"`, `slug: "<slug>"`) çağırarak `outputs/<slug>-recipe.md` ve `outputs/<slug>-recipe.provenance.md` dosyalarını deterministik üret. Tam `payload` şeması (`additionalProperties: false`; her tarifte `codeOrDocs` zorunludur):
   `{ schemaVersion: 1, title, targetTask, date?, recommendation, recipes: [{ name, source, result, dataset, method, hyperparameters, compute, codeOrDocs, status: "verified" | "unverified" | "blocked" | "inferred" }], datasetNotes: string[], implementationPlan: string[], knownGaps: string[], sources: [{ title, url, authors?, year?, doi?, venue? }], rejectedSources?: string[] }`.
7. **Doğrulama** — İlk sıraya koyduğun her tarif için son teslimden önce temel kaynak URL'lerini ve veri kümesi/kod erişilebilirliğini doğrula. Bir kaynak, veri kümesi veya kod yolu kontrol edilemiyorsa onu `status: "blocked"` veya `"unverified"` etiketiyle tut.

## Gerekli son biçim

Son özet şunları içermelidir:

- **Öneri:** ilk denenecek tek tarif ve nedeni.
- **Sıralı tarif tablosu:** her aday için makale/kaynak, sonuç, veri kümesi, yöntem, hiperparametreler, hesaplama, kod/belgeler ve doğrulama durumunu içeren bir satır.
- **Veri kümesi notları:** kontrol edildiyse şema, bölümleme, boyut, lisans/erişim kısıtları.
- **Uygulama planı:** en üstteki tarifi çalıştırmak için asgari adımlar.
- **Bilinen boşluklar:** eksik kod, erişilemeyen veri, belirsiz hiperparametreler veya karşılaştırmalı ölçüm uyumsuzluğu.
- **Kaynaklar:** kullanılan her makale, depo, veri kümesi ve belge sayfasının URL'leri.

Dayanak kontroller kanıtlamadıkça bir yöntemin en ileri düzeyde, tekrarlanmış veya üretime hazır olduğunu söyleme. `verified`, `unverified`, `blocked` ve `inferred` belirteçlerini tam yerinde kullan.
