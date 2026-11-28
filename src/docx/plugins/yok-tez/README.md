# YÖK / Enstitü Tez Yazım Kılavuzu DOCX Eklentisi (`yok-tez`)

KATIP literatür taraması ve araştırma çıktılarını (`DocxIr`), **sıfır harici ikili dosya (Pandoc, LibreOffice veya LaTeX gerektirmeden)** saf Node.js `docx` kütüphanesi ile Türkiye'deki YÖK ve üniversite enstitü tez yazım kılavuzlarına uygun `.docx` belgesine dönüştürür.

Eklenti iki şablon kipini destekler:

1. **KAEÜ Kipi (`templateMode: "kaeu"`, varsayılan kullanıcı profili `kaeu`, `kaeu.ts`)**: T.C. Kırşehir Ahi Evran Üniversitesi Yüksek Lisans ve Doktora Tezleri Yazım Kılavuzu'na (tüm fakülte ve enstitüler için) birebir uyumlu tam tez şablonu.
2. **Genel YÖK Kipi (`templateMode: "yok-generic"`, `index.ts`)**: `yok-varsayilan`, `itu`, `odtu`, `hacettepe` ve çalışma alanı içi özel `.yaml`/`.json` profilleri.

## Varsayılan Profil: KAEÜ (`kaeu`) Biçim Kuralları

Takma adlar: `kaeu`, `kaeu-sbe`, `ahievran`, `ahi-evran`, `kirsehir`.

| Özellik | KAEÜ (`kaeu`) | Genel YÖK (`yok-varsayilan`) |
| :--- | :--- | :--- |
| Sayfa Boyutu | A4 (`210 mm × 297 mm`) | A4 (`210 mm × 297 mm`) |
| Dikey Sayfa Kenar Boşlukları | Sol: **30 mm (3.0 cm)**, Üst / Sağ / Alt: **25 mm (2.5 cm)** | Sol: **35 mm (3.5 cm)**, Üst / Alt / Sağ: **25 mm** |
| Yatay Sayfa Kenar Boşlukları (5+ sütun) | Üst: **30 mm**, Alt / Sol / Sağ: **25 mm** | Üst: **35 mm**, Alt / Sol / Sağ: **25 mm** |
| Yazı Tipi ve Renk | **Times New Roman**, **12 pt**, tam siyah (`#000000`) | Times New Roman 12 pt (`#1B365D` başlık) |
| Satır ve Paragraf Aralığı | **1.5 satır** (`360` twip), öncesi **10 nk** (`200` twip), sonrası **2 nk** (`40` twip), **0 mm girinti**, iki yana yaslı | 1.5 satır, **12.5 mm** ilk satır girintisi, iki yana yaslı |
| Başlık Hiyerarşisi | **H1**: 14 pt büyük harf, yeni sayfa, öncesi **60 nk** (`1200` twip), sonrası **24 nk** (`480` twip); **H2**: 12 pt, **24/6 nk** (`480/120` twip); **H3**: 12 pt, **12/6 nk** (`240/120` twip) | H1 14 pt, H2/H3 12 pt ondalık numaralandırma |
| Sayfalama | Ön kapak, iç kapak, kabul/onay ve etik beyan numarasız; ön bölümler alt-orta **10 pt kalın** küçük Romen **`iv`**'den (`start: 4`); ana metin ve arka bölümler alt-orta **10 pt kalın** Arapça **`1`**'den | Kapak numarasız; ön bölüm küçük Romen `i`; ana metin Arapça `1` |
| Tablo ve Şekiller | **Üç çizgili (dikey çizgisiz)** tablo (`insideV: none`), hücre **≤10 pt** (9.5 pt), dipnot **8 pt**, bölüm numaralı başlıklar (`Tablo X.Y:` üstte 11 pt 12/6 nk; `Şekil X.Y:` altta 11 pt 6/12 nk) | Kurumsal kenarlıklı tablo, düz `Tablo N.` / `Şekil N.` |
| Atıf ve Kaynakça | **Vancouver** (`vancouver` CSL; görünüm sırasına göre `(1)` / `1.`, 6+ yazarda `ve ark.` / `et al.`, tek satır aralığı) | APA 7 Türkçe (`apa`) — `itu` için `ieee` |

### KAEÜ Bölüm Sırası

1. **Numarasız Ön Sayfalar**: Dış Kapak (`T.C. / KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ` + enstitü/anabilim dalı üstverisi veya doldurulabilir yer tutucular), İç Kapak, **KABUL VE ONAY**, **ETİK BEYAN VE ARAŞTIRMA FONU DESTEĞİ**.
2. **Romen Numaralı Ön Kısım (`iv, v, vi...` — alt-orta 10 pt kalın)**:
   - **ÖNSÖZ**
   - **İÇİNDEKİLER** (`TableOfContents`, 1–3. düzey, köprülü)
   - **TABLO LİSTESİ** (bölüm numaralı `Tablo X.Y:` + Word `PAGEREF` yer imleri)
   - **ŞEKİL LİSTESİ** (bölüm numaralı `Şekil X.Y:` + Word `PAGEREF` yer imleri)
   - **SİMGE VE KISALTMA LİSTESİ** (rapordan otomatik ayıklanan kısaltmalar, ör. DOI, GRADE, PRISMA, TR Dizin)
   - **ÖZET** (Ek 12 düzeni, `NUMPAGES` sayfa sayısı alanı, Anahtar Kelimeler)
   - **ABSTRACT** (Ek 13 düzeni, `NUMPAGES` sayfa sayısı alanı, Keywords)
3. **Ana Metin (`1, 2, 3...` — alt-orta 10 pt kalın)**:
   - 5 kanonik ana bölüm: **`1. GİRİŞ`**, **`2. GENEL BİLGİLER`**, **`3. GEREÇ VE YÖNTEM`**, **`4. BULGULAR`**, **`5. TARTIŞMA VE SONUÇ`** (mevcut `/literatur` başlıkları otomatik olarak alt bölümlere haritalanır).
4. **Tamamlayıcı Bölümler (Arapça sayfalama sürer, her biri yeni sayfada)**:
   - **KAYNAKLAR** (Vancouver numaralı kaynakça)
   - **EKLER** (`EK-1: Kaynak Kökeni ve Doğrulama Özeti`)
   - **ÖZGEÇMİŞ** (Ek 21 tabloları: Kişisel Bilgiler, Eğitim Bilgileri, Makale ve Bildiriler)

## OOXML Son İşlemi ve Doğrulama

Üretilen `.docx` dosyası üzerinde otomatik olarak:
- `postProcessDocx(outPath, { updateFields: true, lang: "tr-TR" })`: `word/settings.xml` içine `<w:updateFields w:val="true"/>` ekler (Word açılışında İçindekiler ve alanları günceller) ve `word/styles.xml` varsayılan dilini `tr-TR` yapar.
- `validateDocx(outPath)`: XML bütünlüğünü, Türkçe karakter varlığını, başlık/tablo sayılarını, yatay bölüm sayısını, `SEQ`/`REF`/bookmark alanlarını ve sayfa numarası biçimlerini (`lowerRoman`, `decimal`) doğrular.

## Kullanım

### TypeScript API

```ts
import { parseKatipWorkspace } from "../../parser.js";
import { loadDocxProfile } from "../../profiles.js";
import { exportYokTezDocx } from "./index.js";

const ir = parseKatipWorkspace({
  workspace: process.cwd(),
  slug: "ornek-calisma",
});
const profile = loadDocxProfile({ profile: "kaeu", appRoot: process.cwd() });

const result = await exportYokTezDocx({
  ir,
  outPath: "outputs/ornek-calisma-yok-tez.docx",
  profile,
});
```

### Pi Araçları (`katip_docx_kaeu`, `katip_docx_yok_tez`) ve Ayarlar

- `extensions/docx-export/plugins/kaeu.ts` üzerinden birinci sınıf **`katip_docx_kaeu`** aracı kaydedilir: doğrudan `formats: ["kaeu"]` ve `profile: "kaeu"` ile `outputs/<slug>-kaeu.docx` üretir (`slug`, `reportPath`, `outputPath`, `citationStyle` varsayılan `vancouver`, `locale`, `preflight`, `verify`, `offlineOnly`, `strict`, `thesisMode`).
- `extensions/docx-export/plugins/yok-tez.ts` üzerinden **`katip_docx_yok_tez`** aracı kaydedilir:
  - `slug` (isteğe bağlı): `outputs/<slug>.md` ve yan dosyalarını okur.
  - `reportPath` (isteğe bağlı): Doğrudan Markdown dosya yolunu okur.
  - `outputPath` (isteğe bağlı): Hedef `.docx` yolu (varsayılan: `outputs/<slug>-yok-tez.docx`).
  - `profile` (isteğe bağlı): Profil kimliği (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`) veya çalışma alanı içi `.yaml`/`.json` yolu (varsayılan: `settings.json` / `KATIP_DOCX_PROFILE` → `kaeu`).
  - `citationStyle` (isteğe bağlı): `vancouver`, `apa`, `isnad`, `ieee` veya `numeric`.
  - `locale` (isteğe bağlı): `tr-TR` veya `en-US`.
  - `preflight`, `verify`, `offlineOnly`, `strict`, `thesisMode` (isteğe bağlı): YÖK Tez ön kontrolü (`runYokTezPreflight`), Crossref/Retraction Watch DOI doğrulaması ve çok bölümlü tez birleştirme desteği.
- Varsayılan `docxExport` ayarı `{ "format": "kaeu", "autoOnDeliver": true, "profile": "kaeu" }` olduğundan `/literatur` ve `/derinarastir` tesliminde KAEÜ tez şablonuyla otomatik olarak `outputs/<slug>-kaeu.docx` üretilir (`KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `katip docx ayarla`, `/docx-ayar` veya `katip kurulum docx` ile `yok-tez`, `dergipark`, `both`, `all` veya `off` olarak değiştirilebilir). Ayrıntılar için [docs/docx-disa-aktarma.md](../../../../docs/docx-disa-aktarma.md) dosyasına bakın.

## Harici Bağımlılık Yoktur

Bu eklenti yalnızca `docx` ve `jszip` npm paketlerini kullanır; sistemde Pandoc, LibreOffice, Python veya LaTeX kurulu olmasını gerektirmez.
