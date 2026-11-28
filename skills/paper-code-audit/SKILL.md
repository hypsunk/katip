---
name: paper-code-audit
description: Bir makalenin iddialarını herkese açık koduyla karşılaştır. Kullanıcı makale denetimi, kod-iddia tutarlılığı, belirli bir makalenin tekrarlanabilirliği veya makale ile uygulaması arasındaki farkları istediğinde kullan.
---

# Makale ve Kod Denetimi

KATIP'in `/denetle` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajanlar: `researcher`, `verifier`

Çıktı: `outputs/` altında denetim raporu.

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur")` aracını çağırır; motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
