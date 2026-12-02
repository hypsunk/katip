<div align="center">

<a href="https://github.com/hypsunk/katip">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-hero-light.svg" />
    <img src="assets/katip-hero-dark.svg" alt="KATIP — Türkçe Yapay Zekâ Akademik Araştırma CLI'ı" width="100%" />
  </picture>
</a>

<br />

<h3>Türkçe Arayüzlü Açık Kaynak Yapay Zekâ Akademik Araştırma CLI'ı</h3>

<p>
  <a href="https://www.npmjs.com/package/@hypsunk/katip"><img src="https://img.shields.io/badge/npm-%40hypsunk%2Fkatip-18181b?style=flat-square&logo=npm" alt="npm paketi" /></a>
  <a href="RELEASES.md"><img src="https://img.shields.io/badge/s%C3%BCr%C3%BCm-0.6.9-18181b?style=flat-square" alt="Sürüm" /></a>
  <a href="https://github.com/hypsunk/katip/actions/workflows/e2e.yml"><img src="https://img.shields.io/github/actions/workflow/status/hypsunk/katip/e2e.yml?branch=main&style=flat-square&label=CI" alt="GitHub Actions CI" /></a>
  <a href=".nvmrc"><img src="https://img.shields.io/badge/node-%3E%3D22.22.0-16a34a?style=flat-square&logo=node.js" alt="Node.js" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/lisans-MIT-18181b?style=flat-square" alt="MIT Lisansı" /></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/runtime-Pi-18181b?style=flat-square" alt="Pi Çalışma Zamanı" /></a>
</p>

<p>
  <strong>KATIP</strong> (<code>@hypsunk/katip</code>), <a href="https://github.com/earendil-works/pi">Pi</a> çalışma zamanı üzerinde çalışan;
  <strong>38 akademik kaynaktan</strong> kanıta dayalı literatür taraması, <strong>gerçek CSL kaynakça &amp; DOI/halüsinasyon/ISSN doğrulaması</strong>,
  <strong>çok bölümlü tez yönetimi</strong> ve <strong>YÖK Tez / DergiPark uyumlu Microsoft Word (<code>.docx</code>)</strong>
  üretimini tek terminal ortamında birleştiren araştırma aracıdır.
</p>

<p>
  <a href="#60-saniyede-kurulum"><strong>Kurulum</strong></a> ·
  <a href="#nasıl-çalışır"><strong>Nasıl Çalışır?</strong></a> ·
  <a href="#öne-çıkan-özellikler"><strong>Özellikler</strong></a> ·
  <a href="#hızlı-başlangıç-örnekleri"><strong>Hızlı Başlangıç</strong></a> ·
  <a href="#komut-referansı"><strong>Komutlar</strong></a> ·
  <a href="#belgeler-ve-lisans"><strong>Belgeler</strong></a>
</p>

</div>

---

## 60 Saniyede Kurulum

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-onboarding-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-onboarding-light.svg" />
    <img src="assets/katip-onboarding-dark.svg" alt="KATIP 3 Adımda Hızlı Başlangıç: Kur, Yapılandır, Araştır" width="100%" />
  </picture>
</div>

<br />

### Yöntem 1 — npm ile Global Kurulum *(Önerilen)*

Windows, macOS ve Linux üzerinde tek komutla kurun ve başlatın:

```bash
npm install -g @hypsunk/katip
katip
```

### Gereksinimler

<div align="center">

| Bileşen | Durum | Açıklama |
| --- | :---: | --- |
| **Node.js `>=22.22.0`** | **Zorunlu** | Önerilen sürüm `.nvmrc` ile `24.21.0` (`24.x`). |
| **Git Bash** *(Git for Windows)* | **Yalnızca Windows** | Pi kabuk araçları için [Git for Windows](https://git-scm.com/downloads/win) gerekir. |
| **Python 3** (`python-docx`, `lxml`, `matplotlib`) | *İsteğe bağlı* | Yalnızca **DergiPark** DOCX ve PRISMA 2020 şeması (`dergipark` / `both` / `all`) için gerekir. |

</div>

> [!TIP]
> **KAEÜ Tez (`kaeu`, varsayılan) ve YÖK Tez (`yok-tez`) DOCX dışa aktarma tamamen saf Node.js ile çalışır** — Python, Pandoc, LibreOffice veya LaTeX gerektirmez. İsteğe bağlı DergiPark eklentisi için `pip install python-docx lxml matplotlib` kurmanız yeterlidir.

### İlk Kurulum ve Ortam Doğrulama

İlk açılışta `katip` kurulum sihirbazını otomatik başlatır; istediğiniz zaman terminalden veya oturum içinden yeniden açabilirsiniz:

```bash
katip kurulum        # 6 bölümlü sihirbaz: model, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX
katip kurulum docx   # Yalnızca DOCX biçimi, üniversite profili ve otomatik üretim ayarları
katip durum          # Geçerli kurulum, model ve sağlayıcı özeti
katip tani           # Ortam tanısı, Retraction Watch önbelleği, YAML profilleri ve CSL XML bütünlüğü
katip docx durum     # Etkin DOCX profili, atıf stili ve YÖK Tez / DergiPark motor durumu
```

<details>
<summary><strong>Yöntem 2 — GitHub Kaynağından Kurulum (Geliştirici / Yerel Bağlantı / Windows <code>baslat.bat</code>)</strong></summary>

<br />

```bash
git clone https://github.com/hypsunk/katip.git
cd katip
npm install
npm run build
npm link
katip
```

- **Windows (PowerShell kurulum betiği):** `.\scripts\install\install.ps1`
- **Windows (ayrı pencerede başlatma):** `baslat.bat` veya son oturum için `baslat.bat devam`
- **macOS / Linux (kurulum betiği):** `sh scripts/install/install.sh`
- **Global bağlantı olmadan doğrudan çalıştırma:** `npm run dev -- yardim` veya `node bin/katip.js yardim`

</details>

<details>
<summary><strong>Ortam Değişkenleri (<code>.env</code>) Öncelik Sırası ve API Anahtarları</strong></summary>

<br />

```text
kabuk ortamı (shell)  >  çalışma dizini .env (cwd/.env)  >  genel ~/.katip/.env
```

`UNPAYWALL_EMAIL`, `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY` ve isteğe bağlı açık erişim anahtarlarını (`OPENAIRE_API_TOKEN`, `DATACITE_MAILTO`, `ZENODO_TOKEN`, `OSF_TOKEN`, `OPENCITATIONS_TOKEN`) `~/.katip/.env` içinde tek kez tanımlayarak tüm projelerde paylaşabilirsiniz. Tam şablon için [.env.example](.env.example) dosyasına bakın.

</details>

---

## Nasıl Çalışır?

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-pipeline-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-pipeline-light.svg" />
    <img src="assets/katip-pipeline-dark.svg" alt="KATIP Uçtan Uca Araştırma ve Yayın Hattı" width="100%" />
  </picture>
</div>

---

## 38 Akademik Kaynak ve Kanıt Katmanı

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-sources-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-sources-light.svg" />
    <img src="assets/katip-sources-dark.svg" alt="KATIP 38 Akademik Kaynak Ekosistemi ve Kanıt Katmanı" width="100%" />
  </picture>
</div>

---

## Öne Çıkan Özellikler

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>38 Akademik Kaynak &amp; Kanıt Katmanı</h4>
      <code>semanticscholar</code>, <code>openalex</code>, <code>crossref</code>, <code>pubmed</code>, <code>europepmc</code>, <code>arxiv</code>, <code>biorxiv</code>, <code>medrxiv</code>, <code>chemrxiv</code>, <code>eartharxiv</code>, <code>osf</code>, <code>psyarxiv</code>, <code>socarxiv</code>, <code>doaj</code>, <code>core</code>, <code>unpaywall</code>, <code>scidb</code>, <code>trdizin</code>, <code>yoktez</code>, <code>dergipark</code>, <code>bioc</code>, <code>openaire</code>, <code>datacite</code>, <code>harman</code>, <code>zenodo</code>, <code>clinicaltrials</code>, <code>opencitations</code>, <code>dblp</code>, <code>eric</code>, <code>iascholar</code>, <code>lens</code>, <code>dimensions</code>, <code>orcid</code> ile atıf bağlamı (<code>citations</code>), 4 açık kaynaklı ileri atıf (<code>cited_by</code>), Retraction Watch + Crossref DOI denetimi (<code>integrity</code>), ISSN/dergi doğrulaması (<code>journal_check</code>) ve ön baskı→yayın + ORCID yazar birleştirmeli tekilleştirme (<code>merge</code>).
    </td>
    <td width="50%" valign="top">
      <h4>15 Araştırma İş Akışı &amp; 3 Alt-Ajan</h4>
      <code>researcher</code>, <code>reviewer</code> ve <code>verifier</code> alt-ajanlarıyla <code>/arastir</code>, <code>/derinarastir</code>, 6 kipli <code>/literatur</code> (PRISMA 2020, RoB2, GRADE kapıları), Etik Kurul/KVKK kontrol listeli <code>/oneri</code>, <code>/tez</code>, <code>/scrape</code>, <code>/incele</code>, <code>/denetle</code>, <code>/tekrarla</code>, <code>/tarif</code>, <code>/karsilastir</code>, <code>/taslak</code>, <code>/deney</code>, <code>/ozetle</code> ve <code>/gunluk</code>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Gerçek CSL Kaynakça &amp; Halüsinasyon / ISSN Doğrulama</h4>
      <code>katip kaynak</code> ve oturum içi <code>/kaynak</code> ile BibTeX/CSL-JSON içe aktarma, ortak <code>outputs/.library/references.json</code> kütüphanesi, Markdown içi <code>[@citekey]</code> çözümleme, çevrimdışı <code>apa</code>, <code>isnad</code>, <code>ieee</code>, <code>numeric</code>, <code>vancouver</code> stilleri (<code>tr-TR</code>/<code>en-US</code>), Crossref + OpenAlex + Retraction Watch bütünlük doğrulaması, DOI üstveri uyuşmazlığı / DOI'siz halüsinasyon algılama ve ISSN/dergi denetimi.
    </td>
    <td width="50%" valign="top">
      <h4>Çok Bölümlü Tez Çalışma Alanı</h4>
      <code>katip tez</code> ve oturum içi <code>/tez baslat|durum|birlestir</code> ile <code>outputs/.tez/&lt;slug&gt;/</code> altında bölüm taslakları, <code>--oneri</code> ve <code>--literatur</code> çıktılarından otomatik tohum aktarımı, tekilleştirilmiş küresel kaynakça birleştirme, atıf/şekil/tablo tutarlılık denetimi ve <code>--dogrula</code> DOI bütünlük kapısı.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>KAEÜ Tez, YÖK Tez &amp; DergiPark DOCX Motoru</h4>
      <code>katip docx</code> ile birinci sınıf <code>kaeu</code> (varsayılan, <code>outputs/&lt;slug&gt;-kaeu.docx</code>), <code>yok-tez</code>, <code>dergipark</code>, <code>both</code> ve <code>all</code> biçimleri; yerleşik 5 üniversite YAML profili (<code>kaeu</code>, <code>yok-varsayilan</code>, <code>itu</code>, <code>odtu</code>, <code>hacettepe</code> + özel <code>.yaml</code>), gerçek Word <code>SEQ</code>/<code>REF</code> çapraz referansları, PRISMA 2020 PNG gömme, <code>--on-kontrol</code>, <code>--kor-hakem</code>, <code>--dogrula</code>, <code>--rapor</code> ve <code>--tez</code>.
    </td>
    <td width="50%" valign="top">
      <h4>Esnek Sağlayıcılar, TUI Rehberi &amp; Gizlilik</h4>
      Bulut (OpenAI, Anthropic, Gemini, OpenRouter, DeepSeek, Groq vb.) ve yerel/özel sağlayıcılar (Evren, Magpie, LM Studio, LiteLLM, Ollama); etkileşimli <strong>Komut Rehberi</strong>, otomatik tamamlama ve katmanlı sihirbaz; <code>PI_TELEMETRY=0</code> ile telemetri her zaman kapalıdır.
    </td>
  </tr>
</table>

---

## YÖK Tez, DergiPark DOCX ve Gerçek CSL

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-docx-csl-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-docx-csl-light.svg" />
    <img src="assets/katip-docx-csl-dark.svg" alt="KATIP YÖK Tez, DergiPark DOCX ve Gerçek CSL Stüdyosu" width="100%" />
  </picture>
</div>

---

## Hızlı Başlangıç Örnekleri

```bash
# 20 kanalda hızlı tarama, 3–6 tam metin okuma ve Türkçe sentez
katip arastir "eğitimde üretken yapay zekâ değerlendirme yöntemleri"

# Sistemli literatür taraması (PRISMA 2020 + RoB2 + GRADE + otomatik DOCX)
katip literatur "klinik karar destek sistemlerinde büyük dil modelleri kip:sistemli"

# BibTeX/CSL-JSON içe aktarma, CSL kaynakça çözümü ve DOI bütünlük doğrulaması
katip kaynak ice-aktar kaynaklar.bib
katip kaynak coz outputs/rapor.md --stil isnad --dil tr-TR
katip kaynak dogrula --kati

# Öneri ve literatür çıktılarından çok bölümlü tez başlatma ve birleştirme
katip tez baslat ornek-tez --baslik "Tez Başlığı" --profil kaeu --stil vancouver --oneri ornek-oneri --literatur ornek-lit
katip tez birlestir ornek-tez --dogrula

# KAEÜ Tez, YÖK Tez ve DergiPark DOCX dışa aktarma (ön kontrol + kör hakemlik kopyası)
katip docx uret ornek-tez --tez --bicim kaeu --on-kontrol --dogrula
katip docx uret ornek-lit --bicim dergipark --on-kontrol --kor-hakem --dogrula
```

---

## Etkileşimli TUI ve Alt-Ajan Mimarisi

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-tui-showcase-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-tui-showcase-light.svg" />
    <img src="assets/katip-tui-showcase-dark.svg" alt="KATIP Etkileşimli TUI Komut Rehberi ve 3 Uzman Alt-Ajan Mimarisi" width="100%" />
  </picture>
</div>

---

## Komut Referansı

### Terminal Komutları

| Komut | Açıklama |
| --- | --- |
| `katip` / `katip sohbet [istem]` | Yeni etkileşimli araştırma oturumu başlatır (`-c`/`--continue` ile son oturumu sürdürür) |
| `katip yardim [--tumu\|--gelismis]` | Kısa akademik komut satırı yardımını gösterir; `--tumu` veya `--gelismis` ile `katip gunluk`, `alpha` ve dahili `arastirma` motoru dâhil tam kataloğu listeler |
| `katip kurulum [docx\|onizleme]` | 6 bölümlü kurulum sihirbazını açar (model sağlayıcıları, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX) |
| `katip tani` / `katip durum` | Ortam tanısı, Retraction Watch yerel önbelleği, yerleşik YAML profilleri, CSL XML bütünlüğü ve kurulum özetini gösterir |
| `katip model <liste\|giris\|cikis\|sec\|katman\|yardim>` | Model sağlayıcı kimliklerini (OAuth / API anahtarı), varsayılan modeli ve hizmet katmanını yönetir |
| `katip arastirma <liste\|durum\|kontrol\|kanal_durum\|kanit\|asama\|revize\|teslim>` | Kalıcı araştırma koşularını listeler, makbuz ve commit tutarlılığını denetler; `asama ... kaydet` isteğe bağlı `--proposal`, `teslim` ise `--docx`, `--profil`, `--stil`, `--dil`, `--kor-hakem`, `--on-kontrol`, `--dogrula`, `--cevrimdisi`, `--kati`, `--no-library` destekler |
| `katip kaynak <ice-aktar\|liste\|coz\|dogrula>` | BibTeX/CSL-JSON kütüphanesini yönetir, `[@citekey]` atıflarını gerçek CSL (`apa`, `isnad`, `ieee`, `numeric`, `vancouver`) ile çözer; Crossref/OpenAlex/Retraction Watch bütünlük, halüsinasyon ve ISSN/dergi doğrulaması yapar |
| `katip tez <baslat\|birlestir\|durum>` | `outputs/.tez/<slug>/` altında çok bölümlü tez oluşturur (`--oneri`/`--literatur` tohum aktarımı), tutarlılık denetimi ve `--dogrula` kapısıyla birleştirir |
| `katip docx <durum\|profiller\|ayarla\|uret>` | Birinci sınıf `kaeu` (varsayılan), `yok-tez`, `dergipark`, `both` ve `all` biçimleri ile yerleşik YAML profilleri (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`) veya özel `.yaml` kullanarak `.docx` üretir (`--rapor`, `--tez`, `--on-kontrol`, `--kor-hakem`, `--dogrula`) |
| `katip ara <durum\|ayarla\|temizle>` | Web arama sağlayıcısını ve yapılandırma durumunu yönetir |
| `katip paketler <liste\|kur\|kaldir>` | Temel ve isteğe bağlı Pi paketlerini yönetir |
| `katip guncelle [paket]` | Kurulu isteğe bağlı Pi paketlerini günceller |
| `katip alpha <login\|logout\|status\|search\|get\|ask\|code\|annotate>` | Birlikte gelen alphaXiv CLI'ına aktarır |

<details>
<summary><strong>15 Araştırma İş Akışı (Terminal <code>katip &lt;komut&gt;</code> veya Oturum İçi <code>/&lt;komut&gt;</code>)</strong></summary>

<br />

| İş Akışı | Amaç |
| --- | --- |
| `arastir` | 20 konu kanalında hızlı tarama, deterministik ön-sıralama, 3–6 tam metin okuma, karşılaştırma matrisi, ortak kütüphane kaydı ve Türkçe sentez (`outputs/<slug>-hizli.md`) |
| `derinarastir` | Çok turlu paralel araştırma (`researcher`, `verifier`, `reviewer`), tohum envanteri devralma, kanıt doğrulama ve teslimde otomatik `.docx` üretimi |
| `literatur` | 6 kipli literatür taraması (`konu`, `hizli`, `kapsam`, `sistemli`, `kulliyat`, `guncelle`); `sistemli` kipinde gerçek PRISMA 2020, RoB2, GRADE ve kanıt/atıf kapıları |
| `oneri` | 11 bölümlü tez/araştırma önerisi paketi, Etik Kurul ve KVKK kontrol listesi (`outputs/<slug>-oneri.md`; `/tez` alanına tohum aktarılabilir) |
| `tez` | Çok bölümlü tez çalışma alanı kurulumu (`outputs/.tez/<slug>/`), bölüm yazımı, kaynakça tekilleştirme ve YÖK Tez DOCX hazırlığı; oturum içinde `/tez baslat\|durum\|birlestir\|yardim` doğrudan (modelsiz) çalışır |
| `scrape` | 20 keşif kanalı + toplu DOI matrisi ile APA 7 raporu ve `.bib`/`.json`/`.csv` çıktıları (`maxPages`, `sort`, `channels`, `exportFormats`) |
| `incele` | Araştırma belgesini olası itirazlar, önem dereceleri ve düzeltme planıyla eleştirme |
| `denetle` | Makale iddialarını herkese açık kaynak koduyla karşılaştırma ve tekrarlanabilirlik risklerini belirleme |
| `tekrarla` | Makale/ölçüt için tekrarlama planı hazırlama ve kullanıcı ortam seçimi sonrası uygulama |
| `tarif` | Makaleler, veri kümeleri ve kod destekli uygulanabilir makine öğrenmesi eğitim tarifleri |
| `karsilastir` | Kaynaklar arası uzlaşı, görüş ayrılığı ve güven düzeyini gösteren karşılaştırma matrisi |
| `taslak` | Araştırma bulgularından açık iddialar ve denklemler içeren makale biçimli taslak üretme (`papers/`) |
| `deney` | Yineleme sınırlı, ölçüt kanıtlı hipotez deneme ve iyileştirme döngüsü |
| `ozetle` | Makale, rapor veya PDF'yi sınırlı okuma pencereleriyle özetleme |
| `gunluk` | Oturum bulgularını, açık soruları ve sonraki adımları `notes/session-logs/` altına kaydetme |

</details>

<details>
<summary><strong>Oturum İçi Komutlar, Birinci Sınıf Pi Araçları ve Sık Kullanılan Bayraklar</strong></summary>

<br />

- `/literatur` ve `/derinarastir` Word çıktıları kaynakçayı ve bilimsel tabloları içerir. Teknik kapsam ve sorgu günlükleri Markdown raporunda bulunur.
- **Oturum içi yardımcı komutlar:** `/yardim [--tumu]`, `/kisayollar` (`Alt+H/O/R/K`, `Alt+1..5`, `Alt+Enter`/`Ctrl+J`), `/oturum-ozeti`, `/sonraki`, `/arama [kaynak] [--sayfa <no>] [--kaydet] [sorgu]` (38 kaynak, 6 kategori, çoklu seçimle kütüphaneye kayıt ve `/ozetle` devri), `/kaynak [panel] | <liste|ice-aktar|ekle|coz|dogrula>` (2 sütunlu kütüphane gezgini + modelsiz yönetim), `/tez <panel|baslat|durum|birlestir|yardim>` (etkileşimli tez panosu + deterministik tez yönetimi; `/tez <konu>` akışı korunur), `/arastirma [panel]` (arama, durum filtresi, tek tuşlu aksiyonlar, tez ayrımı, `--devam` ve `/docx`), `/docx <slug|ayar ...>` (canlı 5 stilli atıf önizlemesi ve 12 çıktı türünün otomatik keşfi), `/ciktilar` (yerleşik önizleme, sistemde açma ve bağlama duyarlı eylemler), `/kurulum`, `/baslat`, `/araclar`, `/hizmet-katmani`.
- **Sade `/` tamamlama ve uçtan uca akışlar:** Varsayılan `/` listesi 15 KATIP iş akışını (`scrape`, `deney`, `tekrarla`, `tarif`, `denetle`, `gunluk` dâhil) ve temel Pi komutlarını görünür tutar (`/taslak`, `/karsilastir`, `/oneri` için slug tamamlaması; sade `/ozetle` ipucu); `/skill:*`, `docparser:doctor`, `docx-ayar` ve 11 geliştirici Pi yerleşiğini gizler (`/yardim --tumu` gizli komutları da listeler). Yazım/inceleme akışları (`ozetle`, `karsilastir`, `oneri`, `incele`, `denetle`, `tekrarla`, `taslak`, `gunluk`) kaynakları `outputs/.library/references.json` içine aktarır ve sonraki adıma devreder.
- **Birinci sınıf Pi araçları:** `katip_science_database_search` (38 kaynak), `katip_kesif_yurut`, `katip_kimlik_uzlastir`, `katip_kaynak_tara`, `katip_arastirma`, `katip_kaynak`, `katip_tez`, `katip_docx_kaeu`, `katip_docx_yok_tez`, `katip_docx_dergipark`, `subagent` (`researcher`, `reviewer`, `verifier`).
- **Sık kullanılan oturum bayrakları:** `--model <saglayici/model>`, `--thinking <off|minimal|low|medium|high|xhigh|max>`, `--devam <slug>`, `--tohum <slug>`, `--no-splash`, `--no-anim`, `--no-maximize`, `-p` / `--prompt "<metin>"`, `-c` / `--continue`, `-r` / `--resume`.

</details>

---

## Proje Yapısı ve Geliştirme

<details>
<summary><strong>Dizin Haritası (<code>src/</code>, <code>extensions/</code>, 15 istem, 15 beceri, 3 alt-ajan)</strong></summary>

<br />

```text
assets/                  README görselleri ve hareketli SVG diyagramları
bin/katip.js             CLI giriş noktası (Node/Pi kontrolleri → dist/index.js)
src/                     CLI, kurulum, model yönetimi, Pi çalışma zamanı köprüsü ve DOCX çekirdeği
extensions/              2 Pi uzantısı: research-tools/{databases,engine,providers,commands,ui} ve docx-export
prompts/                 15 araştırma iş akışı istem şablonu
skills/                  İş akışlarına bağlı 15 beceri tanımı
.katip/                  3 alt-ajan (researcher, reviewer, verifier), SYSTEM.md, temalar ve ayarlar
metadata/                Komut kataloğu, yardım metinleri ve 5 yerleşik DOCX YAML profili
scripts/                 Derleme, kurulum (install.sh / install.ps1), denetim ve araştırma motoru kitaplığı
tests/                   Birim ve entegrasyon testleri (node:test)
outputs/                 Üretilen araştırma raporları, .provenance.md, .docx, .tez/ ve .library/ (git dışı)
papers/ notes/ experiments/  Makale taslakları, oturum günlükleri ve deney çıktıları (git dışı)
```

</details>

`dist/` dizini derleme çıktısıdır; elle düzenlenmez. Değişikliklerden sonra aşağıdaki doğrulama komutlarını çalıştırın:

```bash
npm run dev                        # TypeScript kaynağından doğrudan çalıştır
npm run build                      # dist/ altına derle ve .d.ts dosyalarını üret
npm run typecheck                  # TypeScript tür denetimi (tsc --noEmit)
npm test                           # Tüm birim ve entegrasyon testleri
npm run architecture:check         # Mimari ve dosya boyutu sınırlarını denetle
node scripts/check-pi-rpc.mjs      # Pi RPC kipinde uzantı ve komut yüklemesini doğrula
npm pack --dry-run                 # npm paket içeriğini ve bütçesini önizle
```

Katkıda bulunmadan önce depo kuralları, çıktı sözleşmeleri ve sürümleme önergesi için [AGENTS.md](AGENTS.md) dosyasını inceleyin.

---

## Belgeler ve Lisans

<div align="center">

| Belge | İçerik |
| --- | --- |
| [REHBER-TR.md](REHBER-TR.md) | Ayrıntılı kullanım, model sağlayıcıları, 38 akademik kaynak, SciDB sorun giderme ve `~/.katip` yapılandırması |
| [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) | YÖK Tez ve DergiPark DOCX dışa aktarma kılavuzu (üniversite YAML profilleri, CSL stilleri, `SEQ`/`REF`, `--on-kontrol`, `--kor-hakem`, `--dogrula`) |
| [RELEASES.md](RELEASES.md) | Sürüm notları ve değişiklik geçmişi |
| [AGENTS.md](AGENTS.md) | Depo ajan sözleşmesi, kaynak kökeni, doğrulama ve dev sürümleme kuralları |
| [.env.example](.env.example) | Desteklenen ortam değişkenleri şablonu |
| [LICENSE](LICENSE) | MIT Lisansı |

<br />

<sub><strong>KATIP</strong> · <code>https://github.com/hypsunk/katip</code> · <code>@hypsunk/katip</code> · <code>v0.6.9</code> · MIT Lisansı</sub>

</div>
