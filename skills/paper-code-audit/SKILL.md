---
name: paper-code-audit
description: Bir makalenin iddialarını herkese açık koduyla karşılaştır. Kullanıcı makale denetimi, kod-iddia tutarlılığı, belirli bir makalenin tekrarlanabilirliği veya makale ile uygulaması arasındaki farkları istediğinde kullan.
---

# Makale ve Kod Denetimi

KATIP'in `/denetle` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

Kullanılan ajanlar: `researcher`, `verifier`

Çıktı: `outputs/<slug>-audit.md` (`verifier` kanıt paketini `katip_arastirma(islem: "kanit_paketi_kur")` ile üretir).
