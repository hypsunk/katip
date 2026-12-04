---
name: deep-research
description: Bir konuyu çok sayıda birincil kaynakla kapsamlı biçimde araştır. Kullanıcı derin araştırma, ayrıntılı analiz, kapsamlı rapor veya çok kaynaklı inceleme istediğinde kullan. Atıflı rapor ve kaynak kökeni kaydı üretir.
---

# Derin Araştırma

KATIP'in `/derinarastir` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

Kullanılan ajanlar: `researcher`, `verifier`, `reviewer`

- **Kanıt akışı:** Geniş keşfi ana ajan yürütür; keşif alt-ajanları alt soru eksiklerini tamamlar, küresel DOI/erişim uzlaştırmasını ve evidence önerisini tek `researcher` (`gorev=kimlik-erisim-uzlastir`) yazar.
- **Doğrulama:** `verifier` kanıt paketini `katip_arastirma(islem: "kanit_paketi_kur")` ile üretir (ayrıntılar `verifier` tanımındadır).
- **Çıktı:** `outputs/<slug>.md` ve `outputs/<slug>.provenance.md`.
