# `docx-export` Pi Uzantısı Geliştirici Kılavuzu

Bu dizin, KATIP'in YÖK Tez (`yok-tez`) ve DergiPark (`dergipark`) Word dışa aktarma yeteneklerini Pi çalışma zamanına bağlayan uzantı katmanını barındırır. Son kullanıcı kılavuzu için [docs/docx-disa-aktarma.md](../../docs/docx-disa-aktarma.md) dosyasına bakın.

## Mimari: Çekirdek ve Eklenti Ayrımı

- **Çekirdek (`src/docx/`):** CLI, ayar yönetimi ve Pi uzantısı tarafından paylaşılan tarafsız katmandır:
  - `src/docx/types.ts`: Ortak IR (`DocxIr`), `DocxExportSettings`, `DocxPluginId`, `DocxExportFormat` ve sonuç sözleşmeleri.
  - `src/docx/settings.ts`: `~/.katip/agent/settings.json` (`docxExport`, varsayılan `{ "format": "both", "autoOnDeliver": true, "profile": "kaeu" }` — `/literatur` ve `/derinarastir` teslimine otomatik uygulanır; `yok-tez`, `dergipark`, `both` veya `off` ile kalıcı `citationStyle`, `locale`, `blindReview`, `preflight` ayarları) okuma/yazma ve `KATIP_DOCX_{FORMAT,PROFILE,STYLE,LOCALE}` ortam değişkeni çözümü.
  - `src/docx/profiles.ts`, `figures.ts`, `parser.ts`, `quick-scan-adapter.ts`: Yerleşik/özel YAML profilleri (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`), tekil şekil/tablo numaralandırması ve `outputs/<slug>.md` / `inventory.json` ayrıştırması.
  - `src/docx/ooxml.ts`, `ooxml-fields.ts`, `preflight.ts`: Gerçek Word `SEQ`/`REF`/bookmark alanları, OOXML son işleme/doğrulama, YÖK Tez ve DergiPark ön kontrolü ile kör hakemlik temizliği.
  - `src/docx/plugins/` & `registry.ts`: `yok-tez` (saf Node.js `docx`), `dergipark` (`python-docx` + `lxml` + `matplotlib`) ve `both` biçiminde `["dergipark", "yok-tez"]` sırasıyla çalışan orkestratör.
- **Pi Uzantısı (`extensions/docx-export.ts` + `extensions/docx-export/`):**
  - Giriş noktası `package.json` içindeki `pi.extensions` listesinde `./extensions/docx-export.ts` olarak kayıtlıdır.
  - İki ayrı Pi aracı sunar:
    - `katip_docx_yok_tez` → `outputs/<slug>-yok-tez.docx`
    - `katip_docx_dergipark` → `outputs/<slug>-dergipark.docx` + `outputs/<slug>-prisma.png` (+ `blindReview: true` ile `-dergipark-kor-hakem.docx`)
  - İki oturum içi slash komutu sunar:
    - `/docx <slug> [yok-tez|dergipark|both] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]`
    - `/docx-ayar [durum|profiller|yok-tez|dergipark|both|off|profil <id|yol>|stil <stil>|dil <dil>|otomatik ac|otomatik kapat]`

> **Tasarım kuralı:** `yok-tez` ve `dergipark` hiçbir zaman tek `.docx` dosyasında birleştirilmez. `both` seçildiğinde iki eklenti `["dergipark", "yok-tez"]` sırasıyla ayrı ayrı çalıştırılır.

## Yeni Bir DOCX Biçim Eklentisi Ekleme

1. `src/docx/types.ts` içindeki `DOCX_PLUGIN_IDS` (ve gerekirse `DOCX_EXPORT_FORMATS`) listesine yeni eklenti kimliğini ekleyin.
2. `src/docx/plugins/` altında ortak `DocxIr` sözleşmesini tüketen yeni biçim üreticisini yazın; mevcut `parser.ts`, `profiles.ts` ve `ooxml.ts` yardımcılarını yeniden kullanın.
3. Yeni eklenti için `extensions/docx-export/` altında ayrı bir Pi aracı (ör. `katip_docx_<bicim>`) tanımlayıp `extensions/docx-export.ts` üzerinden kaydedin; eklenti başına tek araç sınırını koruyun.
4. CLI (`katip docx ...`), `/docx`, `/docx-ayar` ve `katip kurulum docx` seçeneklerini yeni kimlikle hizalayın; `skills/docx-export/SKILL.md` ile [docs/docx-disa-aktarma.md](../../docs/docx-disa-aktarma.md) belgelerini güncelleyin.
5. `npm run build`, `npm run typecheck`, `npm run architecture:check` ve ilgili testleri çalıştırın.
