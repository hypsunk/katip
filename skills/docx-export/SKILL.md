---
name: docx-export
description: Doğrulanmış araştırma raporlarını (`outputs/<slug>.md`) KAEÜ Tez (`kaeu`, varsayılan), YÖK Tez (`yok-tez`) ve/veya DergiPark (`dergipark`) biçiminde ayrı `.docx` dosyalarına aktar. `/literatur` veya `/derinarastir` teslimi sonrasında `docxExport` ayarlarına göre otomatik ya da kullanıcı `/docx` / DOCX çıktısı istediğinde kullan.
---

# DOCX Dışa Aktarma (`docx-export`)

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

- **Ne zaman çalışır:** Kullanıcı `/docx` veya Word çıktısı istediğinde; ayrıca `/literatur` ve `/derinarastir` tesliminde `docxExport.autoOnDeliver === true` ve `format !== "off"` ise otomatik (`/arastir` için yalnızca kullanıcı isteğiyle). `format === "off"` iken açık biçim istenmedikçe araç çağırma.
- **Öncelik:** `KATIP_DOCX_FORMAT` / `KATIP_DOCX_PROFILE` / `KATIP_DOCX_STYLE` / `KATIP_DOCX_LOCALE` ortam değişkenleri > `~/.katip/agent/settings.json` `docxExport` (varsayılan `{ "format": "kaeu", "autoOnDeliver": true, "profile": "kaeu" }`). Ayar komutları: `/docx ayar` (takma ad `/docx-ayar`), `katip docx ayarla`, `katip kurulum docx`.
- **Üç bağımsız eklenti (parametreler araç şemalarındadır; çıktıları asla tek `.docx` dosyasında birleştirme):**
  - `kaeu` (varsayılan): `katip_docx_kaeu` → `outputs/<slug>-kaeu.docx` (Python gerektirmez).
  - `yok-tez`: `katip_docx_yok_tez` → `outputs/<slug>-yok-tez.docx` (açık `profile` verilmedikçe varsayılan şablon `yok-varsayilan`; Python gerektirmez; `thesisMode: true` tez manifestini miras alır).
  - `dergipark`: `katip_docx_dergipark` → `outputs/<slug>-dergipark.docx` (PRISMA varsa `-prisma.png`, `blindReview: true` ise `-kor-hakem.docx`; Python `python-docx`, `lxml`, `matplotlib` gerekir).
  - `both` = `yok-tez` + `dergipark`; `all` = üçü ayrı dosyalar olarak.
- **Kaynak kökeni koruması:** Sunum adımıdır; `outputs/<slug>.md`, `.provenance.md`, `.claims.*.json`, `.verification.md` ve `Verification` durumlarını değiştirme. `dergipark` Python eksikliğiyle hata verirse `katip docx durum` ve `pip install python-docx lxml matplotlib` öner; raporun `Verification` durumunu bozma. Üretilen `.docx`/`.png` yollarını son yanıtta listele.
