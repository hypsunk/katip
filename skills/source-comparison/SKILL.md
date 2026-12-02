---
name: source-comparison
description: Bir konudaki birden çok kaynağı kanıta dayalı bir matriste karşılaştır. Kullanıcı makale, araç, yaklaşım, çerçeve veya farklı kaynakların iddialarını karşılaştırmak istediğinde kullan.
---

# Kaynak Karşılaştırması

KATIP'in `/karsilastir` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajanlar: `researcher`, `verifier`

Çıktı: `outputs/` altında karşılaştırma matrisi.

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur", standalone: true, documentPath: "outputs/<slug>-comparison.md")` aracını çağırır (etkin araştırma koşusu varsa `standalone` gerekmez); motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
