---
name: docx-export
description: Doğrulanmış araştırma raporlarını (`outputs/<slug>.md`) YÖK Tez (`yok-tez`) ve/veya DergiPark (`dergipark`) biçiminde ayrı `.docx` dosyalarına aktar. `/literatur` veya `/derinarastir` teslimi sonrasında `docxExport` ayarlarına göre otomatik ya da kullanıcı `/docx` / DOCX çıktısı istediğinde kullan.
---

# DOCX Dışa Aktarma (`docx-export`)

KATIP'in araştırma ve tez çıktılarını (`outputs/<slug>.md`, `outputs/<slug>-tez.md` veya `--rapor`) Microsoft Word (`.docx`) biçiminde paketlemek için bu beceriyi kullan. Ayrıntılı kılavuz `docs/docx-disa-aktarma.md` dosyasındadır.

## Ne Zaman Çalışır?

1. **Kullanıcı açıkça istediğinde:** `/docx <slug> [yok-tez|dergipark|both] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]` komutu verildiğinde veya kullanıcı "Word / DOCX / YÖK Tez / KAEÜ / DergiPark çıktısı üret" dediğinde.
2. **Teslim sonrası otomatik kural (`autoOnDeliver`):** `/literatur` ve `/derinarastir` teslim aşaması tamamlandıktan sonra etkin ayarlarda `docxExport.autoOnDeliver === true` ve etkin biçim `"off"` değilse (varsayılan `{ "format": "both", "autoOnDeliver": true, "profile": "kaeu" }`) otomatik çalışır; `/arastir` için kullanıcı `/docx` veya `katip docx uret` istediğinde çalışır.

## Ayar ve Öncelik Kuralı

- Etkin yapılandırma `~/.katip/agent/settings.json` içindeki `docxExport` (`format`, `autoOnDeliver`, `profile` ve isteğe bağlı kalıcı `citationStyle`, `locale`, `blindReview`, `preflight`) alanından okunur; `.katip/settings.json` varsayılan şablonu sağlar.
- Ortam değişkenleri ayarları geçersiz kılar: `KATIP_DOCX_FORMAT` (`off | yok-tez | dergipark | both`), `KATIP_DOCX_PROFILE` (`kaeu | yok-varsayilan | itu | odtu | hacettepe | <yol.yaml>`), `KATIP_DOCX_STYLE` (`apa | isnad | ieee | numeric | vancouver`), `KATIP_DOCX_LOCALE` (`tr-TR | en-US`).
- Oturum içinde `/docx-ayar` (`durum`, `profiller`, `profil <id|yol>`, `stil <stil>`, `dil <tr-TR|en-US>`, `otomatik ac|otomatik kapat`, `<off|yok-tez|dergipark|both>`), terminalde `katip docx ayarla` (`--profil`, `--stil`, `--dil`, `--otomatik|--elle`) ve kurulumda `katip kurulum docx` ile yapılandırılır. Profil kaydı `loadDocxProfile` ile doğrulanır.
- `format` değeri `"off"` ise ve kullanıcı açıkça bir biçim belirtmediyse DOCX aracı çağırma.

## Araç Çağrı Kuralları

İki eklenti bağımsızdır ve çıktıları **asla tek dosyada birleştirilmez**:

- **`yok-tez` için:** `katip_docx_yok_tez` aracını çağır. Desteklenen parametreler: `slug`, `reportPath`, `outputPath`, `profile` (varsayılan `kaeu`), `citationStyle` (`apa|isnad|ieee|numeric|vancouver`), `locale` (`tr-TR|en-US`), `preflight` (`runYokTezPreflight`), `verify`, `offlineOnly`, `strict`, `thesisMode` (`true` olduğunda `assembleThesis` çalıştırıp manifestteki `profile`/`citationStyle`/`locale` değerlerini miras alır).
  - Üretilen çıktı: `outputs/<slug>-yok-tez.docx`
- **`dergipark` için:** `katip_docx_dergipark` aracını çağır (`exportLiteraturDocx` üzerinden CSL ön-biçimlendirmesiyle çalışır). Desteklenen parametreler: `slug`, `reportPath`, `outputPath`, `prismaImagePath`, `profile`, `citationStyle`, `locale` (dinamik OOXML `lang`), `blindReview` (`-kor-hakem.docx`), `preflight`, `verify`, `offlineOnly`, `strict`; geniş (`wide`) tablolarda otomatik yatay sayfa açıp ardından dikeye döner.
  - Üretilen çıktı: `outputs/<slug>-dergipark.docx`, (PRISMA sayıları varsa) `outputs/<slug>-prisma.png` ve (`blindReview: true` ise) `outputs/<slug>-dergipark-kor-hakem.docx`.
- **`both` için:** Önce `dergipark`, hemen ardından `yok-tez` çalışır (`["dergipark", "yok-tez"]`) — böylece `dergipark` PRISMA 2020 PNG'sini üretir ve `yok-tez` ilk koşuda gerçek PNG'yi gömer. İki biçimi tek `.docx` dosyasında birleştirme.
- **Son yanıt:** `/literatur` ve `/derinarastir` son yanıtında rapor ve `.provenance.md` yollarıyla birlikte üretilen DOCX dosya yollarını (`outputs/<slug>-dergipark.docx`, varsa `outputs/<slug>-prisma.png` ve `outputs/<slug>-yok-tez.docx`) açıkça listele.

## Doğrulama ve Kaynak Kökeni Koruması (`AGENTS.md`)

- DOCX dışa aktarma yalnızca teslim sonrası sunum adımıdır; `outputs/<slug>.md`, `outputs/<slug>.provenance.md`, `.claims.proposed.json`, `.claims.validated.json` ve `.verification.md` dosyalarını **değiştirme**.
- Doğrulanmış iddiaları, atıfları, DOI/URL bağlantılarını ve `Verification: PASS`, `PASS WITH NOTES`, `BLOCKED`, `N/A` belirteçlerini değiştirme veya gizleme.
- DOCX üretimi Python eksikliği (`python-docx`, `lxml`, `matplotlib`) nedeniyle başarısız olursa hatayı açıkça raporla (`katip docx durum` / `/docx-ayar durum` ve `pip install python-docx lxml matplotlib` öner); araştırma raporunun kendi `Verification` durumunu değiştirme.
