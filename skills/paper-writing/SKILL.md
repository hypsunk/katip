---
name: paper-writing
description: Araştırma bulgularını bölümler, denklemler ve atıflar içeren makale biçimli bir taslağa dönüştür. Kullanıcı makale, rapor, bulgu metni veya toplanmış araştırmadan teknik belge yazmak istediğinde kullan.
---

# Makale Yazımı

KATIP'in `/taslak` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve taslakları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajanlar: `verifier`, `reviewer`

Taslak doğrudan ana ajan tarafından yazılır; atıf ve kaynak doğrulaması `verifier`, eleştirel inceleme `reviewer` alt-ajanıyla yürütülür.

Çıktı: `papers/` altında makale taslağı.

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur", standalone: true, documentPath: "papers/<slug>.md")` aracını çağırır (etkin araştırma koşusu varsa `standalone` gerekmez); motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
