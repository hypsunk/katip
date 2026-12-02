---
description: Araştırma bulgularını açık iddialar, bölümler ve gerektiğinde denklemler içeren makale biçimli bir taslağa dönüştür.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için makale biçiminde bir taslak yaz: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve taslağı Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

Konudan kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

Gereksinimler:
- Yazmadan önce taslak yapısını ana hatlarıyla çıkar: önerilen başlık, bölümler, ileri sürülecek temel iddialar, yararlanılacak kaynak malzeme ve kritik iddialar, şekiller ve hesaplamalar için bir doğrulama günlüğü. Ana hatları `outputs/.plans/<slug>.md` dosyasına yaz. Ana hatları kullanıcıya kısaca özetle ve hemen devam et. Kullanıcı açıkça ana hat incelemesi istemedikçe onay isteme veya devam yanıtı bekleme.
- Çalışma alanında aynı slug için önceki `outputs/<slug>.md`, `outputs/<slug>-guncel.md`, `outputs/<slug>-hizli.md`, `outputs/<slug>-comparison.md`, `outputs/<slug>-reproduction.md`, `outputs/<slug>-audit.md`, `outputs/<slug>-scrape.md` veya `outputs/<slug>-review.md` çıktıları varsa yazmadan önce bunları oku; özellikle `outputs/<slug>-review.md` içindeki FATAL/MAJOR inceleme bulgularını taslakta gider.
- Taslak önceden toplanmış notlardan üretilecekse ana ajan taslağı doğrudan `katip_arastirma` (`islem: "belge_uret"`, `docKind: "taslak"`) ile yazar (motor yapılandırılmış `sources` kayıtlarını otomatik olarak ortak kütüphaneye de kaydeder; ek tekil kaynaklar için `katip_kaynak(islem: "ekle")` kullanılabilir); ardından metin içi atıf eklemek ve kaynakları doğrulamak için `verifier` alt-ajanını kullan.
- Doğrulayıcı devrinde kanıt paketi zorunludur: verifier birincil olarak `katip_arastirma` (`islem: "kanit_paketi_kur"`, etkin araştırma koşusu yoksa `standalone: true` + `documentPath: "papers/<slug>.md"`) kullanır; yalnızca paketleme mümkün değilse yedek (fallback) olarak `kanit_kontrol` çağrısına düşer; `<output>.claims.validated.json` ve `<output>.verification.md` üretilir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
- En az şunları ekle: başlık, özet, problem tanımı, ilgili çalışmalar, yöntem veya sentez, kanıt veya deneyler, sınırlılıklar, sonuç.
- Temiz Markdown kullan; denklemlerin somut katkı sağladığı yerlerde LaTeX kullan.
- Tüm sonuçlar, şekiller, grafikler, görseller, tablolar, karşılaştırmalı ölçümler ve nicel karşılaştırmalar için sistem isteminin kaynak kökeni kurallarına uy. Kanıt eksikse bir sonuç iddia etmek yerine yer tutucu veya önerilen deney planı bırak.
- Ortak kütüphanedeki (`outputs/.library/references.json`) kayıtları metin içi `[@citekey]` ile kullanabilir ve `katip_kaynak(islem: "coz", dosya: "papers/<slug>.md", stil: "apa|isnad|ieee|vancouver|numeric")` ile seçili atıf stilinde çözümleyebilirsin.
- Nicel karşılaştırmalar için Markdown tabloları, mimariler ve işlem hatları için Mermaid kullan. Yalnızca kaynakla desteklenen verileri çiz ve çizim betiğini taslağın yanına kaydet. Çalışma alanında `/deney` çıktısı olan `autoresearch.jsonl` varsa deney bulgularını `tables[].provenanceRef: "autoresearch.jsonl"` ile tablolara bağla; her şekil veya tablonun kaynak kökeni olmalıdır.
- Teslimden önce taslağı desteğinden daha güçlü görünen iddialar açısından tara. Geçici sonuçları geçici olarak işaretle ve desteksiz sayısal değerleri verifier'ın sonradan bulmasına bırakmak yerine çıkar.
- Tam olarak bir taslağı `katip_arastirma` (`islem: "belge_uret"`, `docKind: "taslak"`, `payload: { schemaVersion: 1, title, abstract, problemStatement, relatedWork, methodOrSynthesis, evidenceOrExperiments, limitations, conclusion, tables?, sources }`) ile `papers/<slug>.md` dosyasına kaydet.
- Tüm birincil kaynakların doğrudan URL'lerini içeren bir `Kaynaklar` ekiyle bitir; kullanıcı açıkça kör hakem ön kontrollü DergiPark Word dışa aktarımı isterse `/docx <slug> dergipark --kor-hakem --on-kontrol` veya `katip_docx_dergipark({ reportPath: "papers/<slug>.md", preflight: true, blindReview: true })` kullanılır. Standart teslim sonrası geçiş seçenekleri (`/incele papers/<slug>.md`, `/docx <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulduğundan sohbet yanıtının sonuna ayrıca sonraki adım komut listesi yazma.
