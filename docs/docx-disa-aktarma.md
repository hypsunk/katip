# KATIP DOCX Dışa Aktarma Kılavuzu

KATIP, ürettiği doğrulanmış araştırma raporlarını (`outputs/<slug>.md`) üç birinci sınıf akademik biçim eklentisi üzerinden Microsoft Word (`.docx`) belgelerine dönüştürebilir: **KAEÜ Tez** (`kaeu`, varsayılan), **YÖK Tez** (`yok-tez`) ve **DergiPark / TR Dizin** (`dergipark`).

---

## 1. Neden Ayrı Biçim Eklentileri?

Kırşehir Ahi Evran Üniversitesi (KAEÜ) Tez Yazım Kılavuzu, genel YÖK Ulusal Tez Merkezi profilleri ve DergiPark / TR Dizin dergi şablonları yapısal olarak farklıdır:

- `/literatur` ve `/derinarastir` raporlarının teknik kapsam tablosu ile kimlik ve erişim günlüğü Markdown raporunda bulunur. DOCX kaynakçayı, metin içi atıfları, bilimsel tabloları ve varsa PRISMA akışını içerir.
- **Hedef ve bölüm düzeni farklıdır:** KAEÜ ve YÖK tez çıktıları ön sayfalar (kapak, kabul/onay, etik beyan, özet, içindekiler), numaralandırılmış ana bölümler ve tez kenar boşluklarıyla kurgulanırken; dergi makalesi çıktısı çift dilli özet, anahtar kelimeler, akış şeması (PRISMA 2020) ve dergi gövde düzenine odaklanır.
- **Birleştirilemezler:** `both` veya `all` seçildiğinde biçimler **hiçbir zaman tek dosyada birleştirilmez**; her eklenti kendi bağımsız `.docx` dosyasını üretir.
- **Ayrı Pi araçları olarak sunulurlar:** Oturum içinde `katip_docx_kaeu`, `katip_docx_yok_tez` ve `katip_docx_dergipark` araçları bağımsız çalışır. Bu sayede ajan yalnızca istenen biçimi çalıştırır, gereksiz bağımlılık veya yan çıktı üretmez.

### Biçim Karşılaştırması

| Özellik | `kaeu` (`katip_docx_kaeu`) — *Varsayılan* | `yok-tez` (`katip_docx_yok_tez`) | `dergipark` (`katip_docx_dergipark`) |
| --- | --- | --- | --- |
| **Çıktı dosyaları** | `outputs/<slug>-kaeu.docx` | `outputs/<slug>-yok-tez.docx` | `outputs/<slug>-dergipark.docx` + `outputs/<slug>-prisma.png` (+ `--kor-hakem` ile `-dergipark-kor-hakem.docx`) |
| **Motor** | `docx` (saf Node.js; harici ikili veya Python gerektirmez) | `docx` (saf Node.js; harici ikili veya Pandoc gerektirmez) | `python-docx` + `lxml` + `matplotlib` |
| **Hedef ortam** | T.C. Kırşehir Ahi Evran Üniversitesi (KAEÜ) tüm fakülte ve enstitüler | YÖK Tez ve üniversite yazım profilleri (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe` veya özel `.yaml`) | DergiPark, TR Dizin ve hakemli dergi makalesi gönderimleri |
| **Sayfa ve tipografi** | A4 30/25/25/25 mm, Times New Roman 12 pt siyah, 1.5 satır, 10/2 nk, 0 mm girinti, `iv` Romen / `1` Arapça, üç çizgili `Tablo X.Y:` ve Vancouver kaynakça | Profil tabanlı kenar boşlukları, ön/arka sayfa sırası, yatay geniş tablolar, gerçek Word `SEQ`/`REF` çapraz referansları ve CSL kaynakça (`vancouver`/`apa`/`isnad`/`ieee`/`numeric`) | Dergi makalesi düzeni, opsiyonel profil yazı tipi/kenar boşluğu, 5+ sütunlu `wide` tablolarda otomatik yatay sayfa, dinamik `locale` (`tr-TR`/`en-US`), çift dilli özet, Word `SEQ`/`REF`, CSL kaynakça ve TR Dizin beyan bloğu |
| **Görsel / akış şeması** | Yerel Markdown görsellerini (`ImageRun`) ve varsa PRISMA şemasını bölüm numaralı `Şekil X.Y:` ile gömer | Yerel Markdown görsellerini (`ImageRun`) ve PRISMA şemasını tekil TS numaralandırmayla gömer, `Şekiller Dizini` üretir | Yerel Markdown görselleri + PRISMA 2020 akış şemasını (`outputs/<slug>-prisma.png`) tekil TS numaralandırmayla gömer |
| **Ön kontrol / kör hakem** | `--on-kontrol` (`runYokTezPreflight`) + `--dogrula` DOI kapısı (`--kor-hakem` desteklenmez, açık uyarı verir) | `--on-kontrol` (`runYokTezPreflight`) + `--dogrula` DOI kapısı (`--kor-hakem` desteklenmez, açık uyarı verir) | `--on-kontrol` (ISO 7064 ORCID, beyanlar, kimlik sızıntısı), `--kor-hakem` (anonimleştirilmiş IR + `core.xml`/`app.xml` temizliği) ve `--dogrula` DOI kapısı |
| **Ayrı araç / tetikleme** | `katip_docx_kaeu` (`thesisMode`, `preflight`, `verify`, `citationStyle`, `locale`) | `katip_docx_yok_tez` (`thesisMode`, `preflight`, `verify`, `profile`, `citationStyle`, `locale`) | `katip_docx_dergipark` (`profile`, `citationStyle`, `locale`, `blindReview`, `preflight`, `verify`, `strict`) |

`both` (`yok-tez` + `dergipark`) ve `all` (`kaeu` + `yok-tez` + `dergipark`) seçildiğinde her eklenti kendi bağımsız dosyasını (`outputs/<slug>-kaeu.docx`, `outputs/<slug>-yok-tez.docx`, `outputs/<slug>-dergipark.docx`) üretir ve biçimler asla birleştirilmez.

---

## 2. Dizin ve Mimari Yapısı

DOCX dışa aktarma katmanı çekirdek ve eklenti ayrımıyla tasarlanmıştır:

```text
src/docx/
├── types.ts        # Paylaşılan IR, ayar, profil, eklenti kimliği ve sonuç türleri
├── settings.ts     # ~/.katip/agent/settings.json okuma/yazma ve KATIP_DOCX_{FORMAT,PROFILE,STYLE,LOCALE} çözümü
├── profiles.ts     # Yerleşik ve özel YÖK/üniversite YAML profil yükleyici (metadata/docx-profiles/*.yaml)
├── figures.ts      # Tekil TypeScript şekil/tablo ve PRISMA numaralandırması (katip_tablo_N, katip_sekil_N)
├── parser.ts       # outputs/<slug>.md, inventory.json, ORCID/etik/telif üstverisi, Anahtar Sözcükler/Kelimeler ve görsel/tablo IR ayrıştırıcısı
├── ooxml-fields.ts # Gerçek Word SEQ/REF/bookmark OOXML çapraz referans yardımcıları
├── ooxml.ts        # OOXML son işleme (dinamik lang + updateFields) ve Word alan/yer imi doğrulaması
├── preflight.ts    # YÖK Tez (runYokTezPreflight) ve DergiPark ön kontrolü, kör hakemlik/XML temizliği
└── plugins/        # yok-tez (docx-js; kaeu.ts + index.ts) ve dergipark (python-docx) eklentileri + registry.ts orkestratörü

metadata/docx-profiles/
└── {kaeu,yok-varsayilan,itu,odtu,hacettepe}.yaml  # Yerleşik üniversite yazım profilleri (varsayılan: kaeu)

extensions/
├── docx-export.ts  # Pi uzantı giriş noktası (katip_docx_kaeu, katip_docx_yok_tez, katip_docx_dergipark, /docx, /docx-ayar)
└── docx-export/    # Pi araçları (plugins/{kaeu,yok-tez,dergipark}.ts), komutlar ve DergiPark Python betiği

skills/
└── docx-export/
    └── SKILL.md    # Ajanın /literatur sonrası DOCX dışa aktarma karar ve koruma kuralları
```

---

## 3. Ayarlar ve Öncelik Sırası

DOCX dışa aktarma davranışı `~/.katip/agent/settings.json` içindeki `docxExport` anahtarı ile yönetilir (varsayılan şablon `.katip/settings.json` içinde tohumlanır):

```json
{
  "docxExport": {
    "format": "kaeu",
    "autoOnDeliver": true,
    "profile": "kaeu",
    "citationStyle": "vancouver",
    "locale": "tr-TR",
    "blindReview": false,
    "preflight": true
  }
}
```

- **`format`**: `"kaeu"` (varsayılan; `outputs/<slug>-kaeu.docx`), `"yok-tez"`, `"dergipark"`, `"both"` (`yok-tez` + `dergipark`), `"all"` (`kaeu` + `yok-tez` + `dergipark`) veya `"off"` (kapalı).
- **`autoOnDeliver`**: Varsayılan `true` değerinde `/literatur` ve `/derinarastir` teslim akışları (`katip arastirma teslim` veya oturum içi `teslim`) etkin biçim, profil ve kalıcı tercihlerle otomatik DOCX üretir; `false` olduğunda yalnızca açıkça istendiğinde (`/docx` veya `--docx`) üretilir.
- **`profile`**: Varsayılan `"kaeu"` (T.C. Kırşehir Ahi Evran Üniversitesi Tez Yazım Kılavuzu). Yerleşik kimlikler (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`; takma adlar: `kaeu-sbe`, `ahievran`, `ahi-evran`, `kirsehir`) veya çalışma alanı içi özel `.yaml`/`.yml`/`.json` dosya yolu verilebilir; kaydetme öncesi `loadDocxProfile` ile doğrulanır.
- **İsteğe bağlı kalıcı tercihler (`citationStyle`, `locale`, `blindReview`, `preflight`):** Varsayılan şablonda zorunlu değildir; ayarlandığında hem oturum içi `/docx` / araç çağrılarına hem teslim sonrası otomatik üretime (`exportDocxOnPublish`) aktarılır.
- **Ortam değişkeni geçersiz kılmaları (`KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE`, `KATIP_DOCX_LOCALE`):** Kabukta veya `.env` dosyasında tanımlıysa ilgili alanı `~/.katip/agent/settings.json` değerinin önünde uygular.

### Ayar Yöntemleri

1. **Kurulum sihirbazı:** Oturumda `/kurulum` veya terminalde `katip kurulum docx` komutunu çalıştırın (yerleşik profiller `listBuiltinDocxProfiles` üzerinden dinamik listelenir; `kaeu` seçildiğinde ayrı YÖK profil sorusu atlanır).
2. **Oturum içi slash komutu (`/docx-ayar`):**
   - `/docx-ayar` — etkileşimli biçim (`KAEÜ Tez (kaeu)` en üstte), gerektiğinde YÖK tez profili ve otomatik teslim seçim menüsünü açar (UI yoksa etkin durum özetini gösterir).
   - `/docx-ayar durum` — etkin biçim, profil, stil, dil ve motor (`KAEÜ Tez` / `YÖK Tez` / `DergiPark`) durumlarını gösterir.
   - `/docx-ayar profiller` — yerleşik YAML profillerini dinamik listeler.
   - `/docx-ayar <kaeu|yok-tez|dergipark|both|all|off>` — etkin biçimi kaydeder (`kaeu` profili otomatik `"kaeu"` olarak ayarlar).
   - `/docx-ayar profil <id|yol>` — profili `loadDocxProfile` ile doğrulayıp kaydeder.
   - `/docx-ayar stil <apa|isnad|ieee|numeric|vancouver>` ve `/docx-ayar dil <tr-TR|en-US>` — kalıcı atıf stili ve belge dilini kaydeder.
   - `/docx-ayar <otomatik ac|otomatik kapat>` — `autoOnDeliver` bayrağını açar veya kapatır.
3. **Terminal (CLI) komutu:**
   - `katip docx durum` — yapılandırılmış ayarları (`format`, `profile`, `citationStyle`, `locale`), ortam geçersiz kılmalarını ve motor durumunu gösterir.
   - `katip docx ayarla <off|kaeu|yok-tez|dergipark|both|all> [--otomatik|--elle] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>]` veya `katip docx ayarla profil|stil|dil <değer>` — doğrulayarak `settings.json` içine kaydeder.

---

## 4. Kullanım

### Oturum İçi Slash Komutları

- `/docx <slug> [kaeu|yok-tez|dergipark|both|all] [--profil <id|yol>] [--stil <apa|isnad|ieee|numeric|vancouver>] [--dil <tr-TR|en-US>] [--kor-hakem] [--on-kontrol] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>] [--rapor <yol> | --tez]` — Terminaldeki `katip docx uret` ile tam bayrak paritesine sahiptir; bilinmeyen bayrakları sessizce atlamaz, hata bildirir. `--tez` verildiğinde `assembleThesis` çalıştırıp manifestteki `profile`, `citationStyle` ve `locale` değerlerini otomatik miras alır.
- `/docx-ayar [durum|profiller|kaeu|yok-tez|dergipark|both|all|off|profil <id|yol>|stil <stil>|dil <tr-TR|en-US>|otomatik ac|otomatik kapat]` — Varsayılan DOCX ayarlarını yönetir ve motor/profil durumunu gösterir.
- `/kurulum` — Genel kurulum sihirbazı üzerinden DOCX biçim ve tez profili ayarlarını da günceller.

### Terminal (CLI) Komutları

```bash
# Durum, bağımlılık ve yerleşik profil kontrolü (5 yerleşik profil)
katip docx durum
katip docx profiller

# Varsayılan biçimi, tez profilini ve otomatik teslimi ayarlama
katip docx ayarla kaeu --otomatik
katip docx ayarla all --otomatik
katip docx ayarla profil itu
katip docx ayarla dergipark --otomatik
katip docx ayarla both --elle

# Biçim, profil, CSL atıf stili, özel rapor yolu ve DOI doğrulamasıyla DOCX üretme
katip docx uret <slug>
katip docx uret <slug> --bicim kaeu --stil vancouver --dil tr-TR
katip docx uret <slug> --rapor outputs/<slug>-hizli.md --bicim kaeu
katip docx uret <slug> --bicim yok-tez --profil itu --stil ieee --dil tr-TR
katip docx uret <slug> --tez --profil odtu --stil apa --dogrula --kati
katip docx uret <slug> --bicim all --cikti outputs/

# DergiPark gönderim öncesi kontrol ve kör hakemlik kopyası üretme
katip docx uret <slug> --bicim dergipark --on-kontrol --kor-hakem --dogrula --cevrimdisi

# Kurulum sihirbazının yalnızca DOCX bölümünü açma (biçim + tez profili + otomatik teslim)
katip kurulum docx

# Araştırma teslimi sırasında isteğe bağlı DOCX üretimi
katip arastirma teslim <slug> --docx kaeu
```

### Varsayılan Profil: KAEÜ (`kaeu`) Yazım Kuralları

`kaeu` (`metadata/docx-profiles/kaeu.yaml`, takma adlar: `kaeu-sbe`, `ahievran`, `ahi-evran`, `kirsehir`) varsayılan tez profilidir ve **T.C. Kırşehir Ahi Evran Üniversitesi Yüksek Lisans ve Doktora Tezleri Yazım Kılavuzu** ile resmî Word şablonunu tüm fakülte ve enstitüler için uygular:

- **Sayfa Düzeni ve Kenar Boşlukları:** A4 (`210 × 297 mm`); dikey sayfalarda **sol 30 mm (3.0 cm)**, **üst / sağ / alt 25 mm (2.5 cm)**; 5+ sütunlu geniş tablolarda otomatik yatay sayfa (**üst 30 mm**, **alt / sol / sağ 25 mm**).
- **Yazı Tipi ve Paragraf Biçimi:** Tam siyah (`#000000`) **Times New Roman 12 pt**, **1.5 satır aralığı** (`360` twip), paragraf öncesi **10 nk** (`200` twip), paragraf sonrası **2 nk** (`40` twip), **0 mm** ilk satır girintisi, iki yana yaslı.
- **Başlık Hiyerarşisi:** **H1** `14 pt` tamamı büyük harf, yeni sayfada, öncesi **60 nk** (`1200` twip) / sonrası **24 nk** (`480` twip); **H2** `12 pt`, öncesi **24 nk** (`480` twip) / sonrası **6 nk** (`120` twip); **H3** `12 pt`, öncesi **12 nk** (`240` twip) / sonrası **6 nk** (`120` twip).
- **Sayfalama:** Dış Kapak, İç Kapak, Kabul ve Onay, Etik Beyan sayfaları numarasızdır. Ön bölümler alt-orta **Times New Roman kalın 10 pt** küçük Romen **`iv`**'den (`start: 4`) başlar; ana metin ve tamamlayıcı bölümler alt-orta **10 pt kalın** Arapça **`1`**'den başlar.
- **Ön ve Arka Bölümler:** Dış Kapak (`T.C. / KIRŞEHİR AHİ EVRAN ÜNİVERSİTESİ` + enstitü/anabilim dalı üstverisi veya doldurulabilir yer tutucular), İç Kapak, `KABUL VE ONAY`, `ETİK BEYAN VE ARAŞTIRMA FONU DESTEĞİ`, `ÖNSÖZ`, `İÇİNDEKİLER`, `TABLO LİSTESİ`, `ŞEKİL LİSTESİ`, `SİMGE VE KISALTMA LİSTESİ`, `ÖZET` (Ek 12 + `NUMPAGES`), `ABSTRACT` (Ek 13 + `NUMPAGES`), 5 kanonik ana bölüm (`1. GİRİŞ`, `2. GENEL BİLGİLER`, `3. GEREÇ VE YÖNTEM`, `4. BULGULAR`, `5. TARTIŞMA VE SONUÇ`), `KAYNAKLAR`, `EKLER` (`EK-1:` kaynak kökeni/doğrulama özeti) ve `ÖZGEÇMİŞ` (Ek 21).
- **Tablo ve Şekiller:** Dikey çizgisiz **üç çizgili** akademik tablolar (`w:insideV w:val="none"`), hücre metni **≤10 pt** (9.5 pt), dipnot **8 pt**, bölüm numaralı başlıklar (`Tablo X.Y:` tablo üstünde 11 pt 12/6 nk; `Şekil X.Y:` şekil altında 11 pt 6/12 nk, yer imi + `PAGEREF` dizin bağlantıları).
- **Vancouver Kaynakça (`vancouver`):** Metin içi görünüm sırasına göre `(1)` / `(1, 2)` numaralandırma, tek satır aralığı, 6'dan fazla yazarda `tr-TR` için `ve ark.` ve `en-US` için `et al.`.

### Profiller, CSL Stilleri, Çapraz Referanslar ve Kör Hakemlik

- **Girdi Seçimi (`--rapor <yol>` / `--tez`):** Varsayılan olarak `outputs/<slug>.md` (veya yedek olarak `outputs/<slug>-hizli.md`, `outputs/<slug>-tez.md`, `papers/<slug>.md`) okunur. `--rapor <yol>` ile herhangi bir Markdown rapor dosyası doğrudan kaynak olarak gösterilebilir; `--tez` (veya Pi aracında `thesisMode: true`) `assembleThesis` çalıştırıp `outputs/<slug>-tez.md` üretir ve tez manifestindeki (`tez.json`) `profile`, `citationStyle` ile `locale` değerlerini otomatik miras alır (açık CLI/araç bayrakları önceliklidir; `--rapor` ve `--tez` aynı anda kullanılmaz).
- **YÖK & Üniversite YAML Profilleri (`metadata/docx-profiles/*.yaml`):** `kaeu` (varsayılan), `yok-varsayilan`, `itu`, `odtu` ve `hacettepe` yerleşik profillerine ek olarak çalışma alanı içindeki özel `.yaml`/`.yml`/`.json` profil yolları (`--profil ./özel-profil.yaml`) desteklenir. Profil YÖK Tez'de tüm sayfa/başlık/tablo kurallarını, DergiPark'ta ise isteğe bağlı verildiğinde yazı tipi ve kenar boşluklarını belirler (`profile` verilmezse DergiPark varsayılanları korunur).
- **Gerçek CSL İşlemcisi ve Dinamik Dil (`--stil <apa|isnad|ieee|numeric|vancouver> --dil <tr-TR|en-US>`):** `@citation-js/core` + `@citation-js/plugin-csl` ile çevrimdışı `tr-TR`/`en-US` yerellerinde kaynakça üretilir; seçilen `locale` hem YÖK Tez hem DergiPark çıktısında `word/styles.xml` (`w:lang`) etiketine dinamik yazılır.
- **Geniş Tablo Yatay Sayfa Paritesi & Tekil Word `SEQ`/`REF` Alanları:** Hem YÖK Tez hem DergiPark çıktılarında 5+ sütunlu geniş (`wide`) tablolar otomatik yatay (`LANDSCAPE`) bölümde açılıp ardından dikeye döner. Şekil/tablo numaraları tekil TypeScript hattında (`katip_tablo_N`, `katip_sekil_N`) atanır; başlıklar gerçek Word `SEQ` alanları ve yer imleriyle (`w:bookmarkStart`), gövdedeki `Tablo X` / `Şekil X` göndermeleri ise `REF <bookmarkId> \h` alanlarıyla yazılır.
- **DOI Bütünlük Kapısı (`--dogrula [--cevrimdisi] [--kati]`):** Dışa aktarma öncesi Crossref ve Retraction Watch CSV önbelleğiyle geri çekilmiş veya bulunamayan DOI'leri denetler; `--kati` ile kritik bulgularda DOCX üretimini durdurur.
- **YÖK Tez & DergiPark Ön Kontrol (`--on-kontrol`) ve Kör Hakemlik (`--kor-hakem`):**
  - **YÖK Tez (`runYokTezPreflight`):** Kapak meta verilerini (`yazar`, `kurum`, `danisman`), Türkçe/İngilizce özet ve anahtar kelime varlığını, `TODO`/`TBD`/yer tutucuları ve kaynakça eksiklerini denetler.
  - **DergiPark (`runDergiparkPreflight`):** ISO 7064 Mod 11-2 ORCID doğrulaması, etik kurul, çıkar çatışması, telif devir formu, yazar katkısı ve gövde/özet kimlik sızıntısı denetimi yapar. `--kor-hakem` ana dosyaya ek olarak anonimleştirilmiş `outputs/<slug>-dergipark-kor-hakem.docx` kopyasını üretir ve arşivdeki `docProps/core.xml` ile `docProps/app.xml` kimlik etiketlerini atomik olarak temizler.

### Ajan Araçları (`extensions/docx-export.ts`)

Oturum içinde ajan, `skills/docx-export/SKILL.md` kurallarına göre üç ayrı Pi aracını (`exportLiteraturDocx` orkestratörü üzerinden) çağırabilir:

- `katip_docx_kaeu`: Yalnızca `outputs/<slug>-kaeu.docx` üretir (`slug`, `reportPath`, `outputPath`, `citationStyle`, `locale`, `preflight`, `verify`, `offlineOnly`, `strict`, `thesisMode`).
- `katip_docx_yok_tez`: Yalnızca `outputs/<slug>-yok-tez.docx` üretir (`slug`, `reportPath`, `outputPath`, `profile`, `citationStyle`, `locale`, `preflight`, `verify`, `offlineOnly`, `strict`, `thesisMode`).
- `katip_docx_dergipark`: Yalnızca `outputs/<slug>-dergipark.docx`, (PRISMA sayıları varsa) `outputs/<slug>-prisma.png` ve (`blindReview: true` ise) `outputs/<slug>-dergipark-kor-hakem.docx` üretir (`slug`, `reportPath`, `outputPath`, `prismaImagePath`, `profile`, `citationStyle`, `locale`, `blindReview`, `preflight`, `verify`, `offlineOnly`, `strict`).

---

## 5. Python Önkoşulları (Yalnızca `dergipark` Eklentisi)

- **`kaeu` (varsayılan) ve `yok-tez` eklentileri** saf Node.js (`docx` + `jszip`) ile çalışır; **Python, Pandoc, LibreOffice veya LaTeX gerektirmez**.
- **`dergipark` eklentisi** (ve PRISMA 2020 akış şeması çizimi) için **yalnızca `dergipark`, `both` veya `all` kullanıldığında** Python 3 ortamında şu paketlerin kurulu olması gerekir:

```bash
pip install python-docx lxml matplotlib
```

Kurulumun hazır olup olmadığını doğrulamak için:

```bash
katip docx durum
```

---

## 6. `AGENTS.md` Kaynak Kökeni ve Doğrulama Koruması

DOCX dışa aktarma katmanı yalnızca **sunum ve paketleme** aşamasıdır. `AGENTS.md` sözleşmesi gereği:

- Kaynak Markdown raporu (`outputs/<slug>.md`), kaynak kökeni yan dosyası (`outputs/<slug>.provenance.md`), iddia doğrulama dosyaları (`.claims.proposed.json`, `.claims.validated.json`, `.verification.md`) ve araştırma envanteri **değiştirilmez**.
- Doğrulanmış iddialar, atıf numaraları (`[1]`, `[2]`), DOI/URL bağlantıları ve `Verification: PASS`, `PASS WITH NOTES`, `BLOCKED`, `N/A` belirteçleri aynen korunur; DOCX üretimi başarısız olsa bile bilimsel doğrulama durumu bozulmaz.
- `Verification: BLOCKED` durumundaki bir rapor için DOCX üretilirse, belgedeki uyarı ve sınırlama notları gizlenmez; rapordaki özgün hâliyle aktarılır.

---

## 7. Sorun Giderme

| Belirti | Olası Neden | Çözüm |
| --- | --- | --- |
| `python-docx`, `lxml` veya `matplotlib` eksik hatası | Yalnızca `dergipark` eklentisinin gerektirdiği Python paketleri kurulu değil veya farklı Python yorumlayıcısı kullanılıyor (`kaeu` ve `yok-tez` Python gerektirmez) | `pip install python-docx lxml matplotlib` çalıştırın ve `katip docx durum` ile doğrulayın (veya Python olmadan `--bicim kaeu` ya da `--bicim yok-tez` kullanın) |
| `/docx <slug>` çalıştırıldığında dosya bulunamıyor | `outputs/<slug>.md` henüz diske yazılmamış veya slug farklı | `outputs/` altındaki tam dosya adını kontrol edin; önce `/literatur` veya `/arastir` çıktısını teslim edin |
| `settings.json` değişmesine rağmen eski biçim, profil, stil veya dil çalışıyor | `KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE` veya `KATIP_DOCX_LOCALE` ortam değişkeni ayarlı | Kabukta veya `.env` içinde ilgili `KATIP_DOCX_*` değişkenlerini kaldırın ya da güncelleyin |
| `dergipark` çıktısında `outputs/<slug>-prisma.png` oluşmadı | Raporda PRISMA 2020 sayıları bulunmuyor (ör. `konu` veya `hizli` kipi) | Bu beklenen davranıştır; PRISMA akış şeması yalnızca PRISMA sayıları mevcutsa üretilir |
| `both` veya `all` seçili ama tek araç çağrıldı | Ajan yalnızca tek eklentiyi çağırmış olabilir | Her biçim kendi aracıyla (`katip_docx_kaeu`, `katip_docx_yok_tez`, `katip_docx_dergipark`) ayrı ayrı çağrılmalı veya `katip docx uret <slug> --bicim both|all` kullanılmalıdır |
