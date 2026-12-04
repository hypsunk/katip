---
name: ml-training-recipe
description: Makale, veri kümesi, belge ve koddan uygulanabilir makine öğrenmesi eğitim tarifleri çıkar. Kullanıcı ince ayar, eğitim, tekrarlama veya pratik yöntem, veri kümesi, hiperparametre ya da ölçüm tarifi seçmek istediğinde kullan.
---

# Makine Öğrenmesi Eğitim Tarifi

KATIP'in `/tarif` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

Kullanılan ajanlar: `researcher`, gerektiğinde `verifier`

Çıktı: `outputs/<slug>-recipe.md` ve `.provenance.md` (`verifier` çağrıldığında `katip_arastirma(islem: "kanit_paketi_kur")` ile doğrulanır).
