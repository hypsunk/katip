---
name: ml-training-recipe
description: Makale, veri kümesi, belge ve koddan uygulanabilir makine öğrenmesi eğitim tarifleri çıkar. Kullanıcı ince ayar, eğitim, tekrarlama veya pratik yöntem, veri kümesi, hiperparametre ya da ölçüm tarifi seçmek istediğinde kullan.
---

# Makine Öğrenmesi Eğitim Tarifi

KATIP'in `/tarif` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajanlar: `researcher`, gerektiğinde `verifier`

Çıktı: `outputs/` altında veri kümesi, yöntem, kod ve kaynak kökeni bilgilerini içeren sıralı tarif raporu.

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur")` aracını çağırır; motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
