---
name: docx-export
description: Doğrulanmış araştırma raporlarını (`outputs/<slug>.md`) KAEÜ Tez (`kaeu`, varsayılan), YÖK Tez (`yok-tez`) ve/veya DergiPark (`dergipark`) biçiminde ayrı `.docx` dosyalarına aktar. `/literatur` veya `/derinarastir` teslimi sonrasında `docxExport` ayarlarına göre otomatik ya da kullanıcı `/docx` / DOCX çıktısı istediğinde kullan.
---

# DOCX Dışa Aktarma (`docx-export`)

KATIP'in araştırma ve tez çıktılarını (`outputs/<slug>.md`, `outputs/<slug>-guncel.md`, `outputs/<slug>-tez.md`, `outputs/<slug>-hizli.md`, `papers/<slug>.md`, `outputs/<slug>-oneri.md`, `outputs/<slug>-comparison.md`, `outputs/<slug>-summary.md`, `outputs/<slug>-review.md`, `outputs/<slug>-audit.md`, `outputs/<slug>-reproduction.md`, `outputs/<slug>-recipe.md` veya `--rapor`) ortak `report-paths` çözümleyicisi üzerinden Microsoft Word (`.docx`) biçiminde paketlemek için bu beceriyi kullan; `--dogrula` / `--kati` kapısı ortak `verifySourcesGate` ile tam üstveri, halüsinasyon ve ISSN/dergi doğrulaması yürütür. Ayrıntılı kılavuz `docs/docx-disa-aktarma.md` dosyasındadır.

## Ne Zaman Çalışır?

1. **Kullanıcı açıkça istediğinde:** `/docx <slug> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]` komutu verildiğinde veya kullanıcı "Word / DOCX / KAEÜ / YÖK Tez / DergiPark çıktısı üret" dediğinde.
2. **Teslim sonrası otomatik kural (`autoOnDeliver`):** `/literatur` ve `/derinarastir` teslim aşaması tamamlandıktan sonra etkin ayarlarda `docxExport.autoOnDeliver === true` ve etkin biçim `"off"` değilse (varsayılan `{ "format": "kaeu", "autoOnDeliver": true, "profile": "kaeu" }`) otomatik çalışır; `/arastir` için kullanıcı `/docx` veya `katip docx uret` istediğinde çalışır.

## Ayar ve Öncelik Kuralı

- Etkin yapılandırma `~/.katip/agent/settings.json` içindeki `docxExport` (`format`, `autoOnDeliver`, `profile` ve isteğe bağlı kalıcı `citationStyle`, `locale`, `blindReview`, `preflight`) alanından okunur; `.katip/settings.json` varsayılan şablonu sağlar.
- Ortam değişkenleri ayarları geçersiz kılar: `KATIP_DOCX_FORMAT` (`off | kaeu | yok-tez | dergipark | both | all`), `KATIP_DOCX_PROFILE` (`kaeu | yok-varsayilan | itu | odtu | hacettepe | <yol.yaml>`), `KATIP_DOCX_STYLE` (`apa | isnad | ieee | numeric | vancouver`), `KATIP_DOCX_LOCALE` (`tr-TR | en-US`).
- Oturum içinde `/docx-ayar` (`kaeu`, `yok-tez`, `dergipark`, `both`, `all`, `off`, `durum`, `profiller`, `profil <id|yol>`, `stil <stil>`, `dil <tr-TR|en-US>`, `otomatik ac|otomatik kapat`), terminalde `katip docx ayarla` (`--profil`, `--stil`, `--dil`, `--otomatik|--elle`) ve kurulumda `katip kurulum docx` ile yapılandırılır. Profil kaydı `loadDocxProfile` ile doğrulanır.
- `format` değeri `"off"` ise ve kullanıcı açıkça bir biçim belirtmediyse DOCX aracı çağırma.

## Araç Çağrı Kuralları

Üç eklenti bağımsızdır ve çıktıları **asla tek dosyada birleştirilmez**:

- **`kaeu` için (varsayılan):** `katip_docx_kaeu` aracını çağır. Desteklenen parametreler: `slug`, `reportPath`, `outputPath`, `citationStyle` (varsayılan `vancouver`; `vancouver|apa|isnad|ieee|numeric`), `locale` (`tr-TR|en-US`), `preflight` (`runYokTezPreflight`), `verify`, `offlineOnly`, `strict`, `thesisMode` (`true` olduğunda `assembleThesis` çalıştırıp manifestteki `citationStyle`/`locale` değerlerini miras alır).
  - Üretilen çıktı: `outputs/<slug>-kaeu.docx`
- **`yok-tez` için:** `katip_docx_yok_tez` aracını çağır. Desteklenen parametreler: `slug`, `reportPath`, `outputPath`, `profile` (varsayılan `kaeu`), `citationStyle` (`apa|isnad|ieee|numeric|vancouver`), `locale` (`tr-TR|en-US`), `preflight` (`runYokTezPreflight`), `verify`, `offlineOnly`, `strict`, `thesisMode` (`true` olduğunda `assembleThesis` çalıştırıp manifestteki `profile`/`citationStyle`/`locale` değerlerini miras alır).
  - Üretilen çıktı: `outputs/<slug>-yok-tez.docx`
- **`dergipark` için:** `katip_docx_dergipark` aracını çağır (`exportLiteraturDocx` üzerinden CSL ön-biçimlendirmesiyle çalışır). Desteklenen parametreler: `slug`, `reportPath`, `outputPath`, `prismaImagePath`, `profile`, `citationStyle`, `locale` (dinamik OOXML `lang`), `blindReview` (`-kor-hakem.docx`), `preflight`, `verify`, `offlineOnly`, `strict`; geniş (`wide`) tablolarda otomatik yatay sayfa açıp ardından dikeye döner.
  - Üretilen çıktı: `outputs/<slug>-dergipark.docx`, (PRISMA sayıları varsa) `outputs/<slug>-prisma.png` ve (`blindReview: true` ise) `outputs/<slug>-dergipark-kor-hakem.docx`.
- **`both` ve `all` için:** `both` için `yok-tez` ve `dergipark`; `all` için `kaeu`, `yok-tez` ve `dergipark` ayrı ayrı çalıştırılır. Biçimleri asla tek `.docx` dosyasında birleştirme.
- **Son yanıt:** `/literatur` ve `/derinarastir` son yanıtında rapor ve `.provenance.md` yollarıyla birlikte üretilen DOCX dosya yollarını (`outputs/<slug>-kaeu.docx`, varsa `outputs/<slug>-yok-tez.docx`, `outputs/<slug>-dergipark.docx` ve `outputs/<slug>-prisma.png`) açıkça listele.

## Doğrulama ve Kaynak Kökeni Koruması (`AGENTS.md`)

- DOCX dışa aktarma yalnızca teslim sonrası sunum adımıdır; `outputs/<slug>.md`, `outputs/<slug>.provenance.md`, `.claims.proposed.json`, `.claims.validated.json` ve `.verification.md` dosyalarını **değiştirme**.
- Doğrulanmış iddiaları, atıfları, DOI/URL bağlantılarını ve `Verification: PASS`, `PASS WITH NOTES`, `BLOCKED`, `N/A` belirteçlerini değiştirme veya gizleme.
- DOCX üretimi Python eksikliği (`python-docx`, `lxml`, `matplotlib`) nedeniyle başarısız olursa hatayı açıkça raporla (`katip docx durum` / `/docx-ayar durum` ve `pip install python-docx lxml matplotlib` öner); araştırma raporunun kendi `Verification` durumunu değiştirme.
