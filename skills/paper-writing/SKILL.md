---
name: paper-writing
description: Araştırma bulgularını bölümler, denklemler ve atıflar içeren makale biçimli bir taslağa dönüştür. Kullanıcı makale, rapor, bulgu metni veya toplanmış araştırmadan teknik belge yazmak istediğinde kullan.
---

# Makale Yazımı

KATIP'in `/taslak` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

Kullanılan ajanlar: `verifier`, `reviewer`

Taslağı ana ajan yazar; `verifier` kanıt paketini `katip_arastirma(islem: "kanit_paketi_kur", standalone: true)` ile üretir (etkin koşu varsa `standalone` gerekmez), `reviewer` eleştirel inceleme yapar.

Çıktı: `papers/<slug>.md`
