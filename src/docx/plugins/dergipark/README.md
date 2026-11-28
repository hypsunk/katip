# DergiPark / TR Dizin DOCX Eklentisi

Bu eklenti, KATIP araştırma çıktılarından (`outputs/<slug>.md` ve `inventory.json` ya da doğrudan verilen bir Markdown raporundan) **DergiPark / TR Dizin** sistematik derleme makalesi biçiminde `.docx` belgesi ve **300 DPI PRISMA 2020** akış şeması (`.png`) üretir.

## Biçim Özellikleri

- **Sayfa Düzeni:** A4 (21.0 × 29.7 cm), tüm kenar boşlukları **2.5 cm** (isteğe bağlı profil verilirse yazı tipi ve kenar boşlukları profilden alınır; 5+ sütunlu `wide` tablolar otomatik yatay sayfada açılır).
- **Tipografi:** Times New Roman, gövde metni **11 pt**, satır aralığı **1.15**, iki yana yaslı (`JUSTIFY`), paragraf sonrası `6 pt`.
- **Üstbilgi ve Altbilgi:** İlk sayfada üstbilgi gizlenir (`different_first_page_header_footer = True`); 2. sayfadan itibaren sağa hizalı kısa başlık yer alır. Tüm sayfalarda ortalanmış Arap rakamlı (`decimal`) sayfa numarası bulunur.
- **Öz ve Abstract Kutuları:** Çerçeveli tek hücreli kutular içinde Türkçe **Öz** + **Anahtar Kelimeler** ve İngilizce **Abstract** + **Keywords** bölümleri.
- **3 Çizgili Booktabs Tabloları:** Üstte kalın çizgi, başlık altında ince çizgi, tablo altında kalın çizgi; dikey kenarlık yok. Tablo başlıkları (`Tablo N. ...`) tablonun üstünde yer alır, başlık satırları `w:tblHeader` ile sayfa geçişlerinde yinelenir ve `w:cantSplit` ile satır bölünmesi önlenir.
- **TR Dizin Beyanlar, Ön Kontrol ve Kör Hakemlik:** Etik Kurul Onayı, Çıkar Çatışması, Yazar Katkı Oranı ve Veri/Kaynak Kökeni Erişimi beyanlarını ekler; `--on-kontrol` (ISO 7064 ORCID, beyanlar, kimlik sızıntısı) ve `--kor-hakem` (`-dergipark-kor-hakem.docx` + `docProps/core.xml`/`app.xml` temizliği) desteklenir.
- **CSL Kaynakça:** Çevrimdışı `tr-TR`/`en-US` yerellerinde `apa` (varsayılan), `isnad`, `ieee`, `vancouver` veya `numeric` stilleriyle asılı girintili (`1.25 cm`) ve DOI/URL bağlantılı kaynakça üretilir.
- **OOXML Son İşleme:** `postProcessDocx` ile `word/settings.xml` içine `<w:updateFields w:val="true"/>` ve `word/styles.xml` içine seçilen `locale` (`w:lang w:val="tr-TR"` / `"en-US"`) eklenir; `validateDocx` ile yapısal doğrulama yapılır.

## PRISMA 2020 PNG Akış Şeması

- `extensions/docx-export/plugins/dergipark/render_dergipark.py` içindeki `render_prisma_flowchart`, `matplotlib` (`Agg` arka ucu, başsız/headless) kullanarak **300 DPI** çözünürlükte Türkçe PRISMA 2020 akış şeması üretir.
- Tanımlama (*Tanımlama*), Tarama (*Tarama*) ve Dahil Etme (*Dahil Etme*) aşamaları sol şerit bantlarıyla ayrılır; dışlanan ve erişilemeyen kayıtlar (E9) sağ sütunda gösterilir.
- Üretilen PNG dosyası varsayılan olarak `outputs/<slug>-prisma.png` konumuna kaydedilir ve `Şekil 1. PRISMA 2020 Tarama ve Eleme Akış Şeması` başlığıyla DOCX belgesine gömülür.

## Python Bağımlılıkları

Bu eklenti Python 3 ve aşağıdaki kütüphaneleri gerektirir:

- `python-docx`
- `lxml`
- `matplotlib`

Kurulum komutu:

```bash
pip install python-docx lxml matplotlib
```

Çalışma zamanı durumu `checkDergiparkRuntime(appRoot)` ile programatik olarak denetlenebilir; eksik paket varsa kurulum önerisi Türkçe olarak döndürülür.

## Windows Sorun Giderme

- **UTF-8 ve Türkçe Karakterler:** Eklenti, Python alt sürecini her zaman `PYTHONUTF8=1` ortam değişkeniyle başlatır ve `render_dergipark.py` içinde `stdout`/`stderr` akışlarını UTF-8 olarak yeniden yapılandırır. Betiği doğrudan el ile çalıştırıyorsanız:
  ```powershell
  $env:PYTHONUTF8=1
  python extensions/docx-export/plugins/dergipark/render_dergipark.py --ir ir.json --out out.docx --prisma-img prisma.png
  ```
- **`python` / `python3` Komutu:** `checkDergiparkRuntime` Windows üzerinde önce `python`, ardından `python3` komutunu dener. Microsoft Store sahte `python.exe` yönlendiricisi (App Execution Alias) etkinse ve gerçek Python kurulumunu gölgeliyorsa, Windows Ayarları → *Uygulama yürütme diğer adları* üzerinden kapatın veya sanal ortamı (`venv`) `PATH` önüne alın.
- **Matplotlib Başsız Çalışma:** Betik `matplotlib.use("Agg")` ayarladığından GUI pencere sunucusu gerekmez; PRISMA şemasında Türkçe glifler için `DejaVu Sans` kullanılır.

## Kullanım

### Pi Aracı (`katip_docx_dergipark`)

```json
{
  "slug": "ornek-arastirma",
  "outputPath": "outputs/ornek-arastirma-dergipark.docx",
  "prismaImagePath": "outputs/ornek-arastirma-prisma.png"
}
```

- `slug` veya `reportPath` verilir; `outputPath` ve `prismaImagePath` belirtilmezse çalışma dizinine göre `outputs/<slug>-dergipark.docx` ve `outputs/<slug>-prisma.png` üretilir (`blindReview: true` ise ayrıca `-dergipark-kor-hakem.docx`).
- Varsayılan `docxExport` ayarı `{ "format": "both", "autoOnDeliver": true, "profile": "kaeu" }` olduğundan `/literatur` ve `/derinarastir` tesliminde otomatik olarak çalıştırılır (`yok-tez`, `dergipark`, `both` veya `off` olarak yapılandırılabilir) ve son yanıtta üretilen dosya yolları listelenir. Ayrıntılar için [docs/docx-disa-aktarma.md](../../../../docs/docx-disa-aktarma.md) dosyasına bakın.

### TypeScript API (`src/docx/plugins/dergipark/index.ts`)

- `resolveDergiparkScriptPath(appRoot: string): string`
- `checkDergiparkRuntime(appRoot: string): DergiparkRuntimeStatus`
- `exportDergiparkDocx({ ir, outPath, prismaImgPath, appRoot }): Promise<DergiparkExportResult>`
