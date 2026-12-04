---
name: source-comparison
description: Bir konudaki birden çok kaynağı kanıta dayalı bir matriste karşılaştır. Kullanıcı makale, araç, yaklaşım, çerçeve veya farklı kaynakların iddialarını karşılaştırmak istediğinde kullan.
---

# Kaynak Karşılaştırması

KATIP'in `/karsilastir` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

Kullanılan ajanlar: `researcher`, `verifier`

Çıktı: `outputs/<slug>-comparison.md` (`verifier` kanıt paketini `katip_arastirma(islem: "kanit_paketi_kur", standalone: true)` ile üretir; etkin koşu varsa `standalone` gerekmez).
