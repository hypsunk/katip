---
name: literature-review
description: Altı kipli literatür taraması yap. Kullanıcı bir alanın haritasını (konu), hızlı ama izlenebilir bir inceleme (hizli), "neler var?" kapsam taraması (kapsam), etkililik/kanıt hükmü veren sistemli derleme (sistemli), yazar/laboratuvar/kurum külliyatı (kulliyat) veya önceki taramanın güncellemesini (guncelle) istediğinde kullan; kip `kip:<ad>` ile seçilir.
---

# Literatür Taraması

KATIP'in `/literatur` iş akışını çalıştır; kurulu beceri dizininden göreli şablon okuma. (Tam protokol, arama günlüğü, `E1–E14` dışlama kodları, RoB 2/GRADE/PRISMA şemaları ve doğrulama ölçütleri `/literatur` isteminde tanımlıdır.)

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı, kimlik ve `Verification` belirteçlerini koru.

- **Kipler (`kip:<ad>`):** `konu` (varsayılan), `hizli`, `kapsam`, `sistemli`, `kulliyat` (kipsiz yazar/lab/kurum girdisinde varsayılan), `guncelle` (önceki çıktı yoksa `konu` kipine düş). Yalnız hızlı alaka listesi isteniyorsa `/arastir` kullan.
- **Doğrulama:** `verifier` kanıt paketini `katip_arastirma(islem: "kanit_paketi_kur")` ile üretir (ayrıntılar `verifier` tanımındadır).
- **Çıktılar:** `outputs/<slug>.md` ve `outputs/<slug>.provenance.md` (`guncelle` için `-guncel.*`, `sistemli`/`kapsam` için `outputs/.drafts/<slug>-screening.md`, `kulliyat` için `notes/<slug>-publications.md`).

Kullanılan ajanlar: `researcher`, `verifier`, `reviewer`
