---
description: Yüksek lisans, doktora veya makale için problem, literatür boşluğu, yöntem, etik kurul, KVKK ve zaman çizelgesi içeren yapılandırılmış araştırma önerisi paketi hazırlar.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için yapılandırılmış tez / araştırma önerisi paketi hazırla: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve öneri metnini doğal, akıcı akademik Türkçe ile yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan alan adlarını değiştirme.

## Adım 1: Slug ve Kapsam Belirle

- Konudan kısa bir `slug` türet: ASCII küçük harf (`ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c`), yalnızca kısa çizgi (`-`), Türkçe/İngilizce dolgu sözcükleri (`ve, ile, için, hakkında, üzerine, the, of, for, in, on, and, a` vb.) yok, 2–5 somut çekirdek terim; aynı çalıştırmadaki tüm dosya ve araç çağrılarında birebir aynı `slug` kullanılır.
- Girdiden çalışma düzeyini belirle: `"yüksek lisans"`, `"doktora"` veya `"makale"`. Kullanıcı belirtmediyse bağlamdan en uygun düzeyi seç (varsayılan `"yüksek lisans"`) ve çıktıda açıkça belirt.
- Çalışma alanında aynı konuya ait önceki `outputs/` raporları veya taramaları varsa önce bunları incele; yoksa `katip_kesif_yurut` veya `katip_science_database_search` (küresel dizinler + `trdizin`, `yoktez`, `dergipark`, `harman`) ile temel literatürü ve gerçek boşlukları doğrula. Kaynak veya boşluk uydurma; her temel iddiayı gerçek bir birincil kaynağa (`[1]`, `[2]` vb.) bağla.

## Adım 2: Öneri İçeriğini Kurgula

Aşağıdaki akademik bileşenlerin her birini somut, ölçülebilir ve denetlenebilir biçimde hazırla:

1. **Problem Durumu, Amaç ve Önem:** Araştırma problemini netleştir; alan için kuramsal ve/veya uygulamalı özgün değerini belirt.
2. **Araştırma Soruları ve Hipotezler / Varsayımlar:** En az bir yanıtlanabilir araştırma sorusu yaz; nicel/deneysel tasarımlarda test edilebilir hipotezleri, nitel/keşifsel çalışmalarda temel varsayımları açıkça ifade et.
3. **Literatür Boşluğu ve Özgünlük:** İncelenen birincil kaynaklardaki uzlaşı, ayrışma ve yöntem/örneklem boşluklarını atıflarla özetle; bu önerinin hangi boşluğu nasıl kapatacağını göster.
4. **Yöntem Planı:** Araştırma tasarımı, örneklem/veri kümesi, veri toplama araçları, analiz yöntemi, geçerlilik/güvenilirlik veya tekrarlanabilirlik önlemlerini somutlaştır.
5. **Etik Kurul ve KVKK Kontrol Listesi (zorunlu):**
   - İnsan katılımcı, anket, görüşme, gözlem, klinik/sağlık verisi, öğrenci verisi veya kişisel veri işleme içeren her öneride `ethicsApprovalRequired: true` işaretle.
   - Etik kurul onayını asla önceden alınmış gibi uydurma; başvuru aşamasını, 6698 sayılı KVKK kapsamını (veri sorumlusu/hukuki dayanak/özel nitelikli veri durumu), aydınlatılmış onam sürecini ve veri saklama, anonimleştirme ile imha planını dürüstçe doldur.
   - Yalnızca herkese açık ikincil veri veya tamamen kuramsal/hesaplamalı çalışma söz konusuysa `ethicsApprovalRequired: false` işaretleyip muafiyet gerekçesini açıkça belgele.
6. **Zaman Çizelgesi:** Literatür/etik başvuru, veri toplama/deney, analiz, yazım ve teslim aşamalarını dönem ve somut çıktı/teslimat ile tablo hâlinde planla.
7. **Beklenen Katkılar ve Sınırlılıklar:** Özgün bilimsel/uygulamalı katkılar ile kapsam, veri erişimi, dış geçerlilik ve kaynak kısıtlarını dürüstçe ayır.

## Adım 3: Deterministik Belge Üretimi (`belge_uret`)

Öneri belgesini ve kaynak kökenini doğrudan elle yazma; `katip_arastirma` aracını `islem: "belge_uret"`, `docKind: "oneri"` ile çağır:

- `slug`: Adım 1'de türetilen slug
- `docKind`: `"oneri"`
- `payload`: `{ schemaVersion: 1, title, degreeLevel, date?, problemStatement, purposeAndSignificance, researchQuestions, hypothesesOrAssumptions, literatureGapSummary, methodologyPlan, ethicsAndKvkkChecklist: { ethicsApprovalRequired, kvkkScope, informedConsentPlan, dataRetentionPlan, notes? }, timeline: [{ phase, period, deliverable }], expectedContributions, limitations, sources: [{ title, url, authors?, year?, doi?, venue? }] }`

Motor şema ve yapısal linter denetimini tamamlayıp şu dosyaları yazar:
- `outputs/<slug>-oneri.md`
- `outputs/<slug>-oneri.provenance.md`

Doğrulama veya şema hatası dönerse yalnızca bildirilen alanları düzeltip `belge_uret` çağrısını tekrarla. Mevcut dosya varsa motor üzerine yazmadan `-2` sonekiyle korur.

## Adım 4: İsteğe Bağlı Doğrulama ve Teslim

- Kapsamlı bir doktora/tez önerisinde kullanıcı doğrulama veya eleştirel ön inceleme isterse `verifier` (`katip_arastirma(islem: "kanit_paketi_kur")`) ve `reviewer` alt-ajanlarıyla kontrol turu yürüt.
- **Kütüphane kaydı:** `belge_uret` (`docKind: "oneri"`) yapılandırılmış `sources` kayıtlarını otomatik olarak ortak kütüphaneye (`outputs/.library/references.json`) ekler; öneride atıf yapılan temel birincil kaynakların tam künyelerini (başlık, yazar, yıl, DOI/URL) varsayılan olarak `katip_kaynak(islem: "ekle")` aracıyla ortak kütüphanede (`outputs/.library/references.json`) zenginleştir.
- **Tez çalışma alanına devir:** Öneri teslim edildikten sonra `/tez baslat <slug> --oneri <slug>` geçiş seçeneği KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur (araç/CLI karşılığı: `katip_tez(islem: "baslat", slug: "<slug>", oneriSlug: "<slug>")`); sohbet yanıtının sonuna ayrıca komut listesi yazma.
- Son yanıtta kısa Türkçe özet, etik kurul / KVKK için öncelikli eylem maddeleri ve `outputs/<slug>-oneri.md` ile `outputs/<slug>-oneri.provenance.md` dosyalarının mutlak `file:///...` bağlantılarını paylaş.
