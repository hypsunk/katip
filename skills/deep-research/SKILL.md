---
name: deep-research
description: Bir konuyu çok sayıda birincil kaynakla kapsamlı biçimde araştır. Kullanıcı derin araştırma, ayrıntılı analiz, kapsamlı rapor veya çok kaynaklı inceleme istediğinde kullan. Atıflı rapor ve kaynak kökeni kaydı üretir.
---

# Derin Araştırma

KATIP'in `/derinarastir` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajanlar: `researcher`, `verifier`, `reviewer`

Çıktı: `outputs/` altında atıflı rapor ve yanında `.provenance.md` kaynak kökeni dosyası.

## İki fazlı kanıt

Geniş keşfi ana ajan yürütür. Keşif araştırmacıları devredilen envanter ve `queryLog` üzerinden kendi alt sorularındaki eksikleri tarar ve envanteri kanıt tablosundan ayrı tutar; küresel DOI erişim taramasını başlatmazlar. Keşif bittikten sonra tek bir `researcher` görevi `gorev=kimlik-erisim-uzlastir` etiketiyle çalışır: DOI yoksa arXiv kimliği → `crossref` → `openalex` künye çözümü, her DOI için `scidb` ve `unpaywall`, envanter tekilleştirmesi ve evidence önerisinin tek yazarlığı bu görevdedir. Evidence commit'i yalnız bu görev `ready` döndürdükten sonra çalışır; taslak, doğrulama ve inceleme `artifacts.evidence` yolundaki commit edilmiş `markdown` alanını kullanır.

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur")` aracını çağırır; motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
