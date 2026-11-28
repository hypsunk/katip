# KATIP

[![npm paketi](https://img.shields.io/badge/npm-%40hypsunk%2Fkatip-cb3837?logo=npm)](https://www.npmjs.com/package/@hypsunk/katip)
[![Sürüm](https://img.shields.io/badge/s%C3%BCr%C3%BCm-0.6.5--dev003-blue)](RELEASES.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.22.0-339933?logo=node.js)](.nvmrc)
[![Lisans](https://img.shields.io/badge/lisans-MIT-green)](LICENSE)
[![Çalışma Zamanı](https://img.shields.io/badge/runtime-Pi-6c5ce7)](https://github.com/earendil-works/pi)

**KATIP** (`@hypsunk/katip`), [Pi](https://github.com/earendil-works/pi) çalışma zamanı üzerinde çalışan, tam Türkçe arayüzlü açık kaynak yapay zekâ araştırma CLI'ıdır. 28 akademik kaynaktan kanıta dayalı literatür taraması, gerçek CSL kaynakça ve DOI bütünlük doğrulaması, çok bölümlü tez yönetimi ile YÖK Tez ve DergiPark uyumlu Microsoft Word (`.docx`) dışa aktarma iş akışlarını tek bir terminal ortamında birleştirir.

> **Depo:** `https://github.com/hypsunk/katip` · **Paket:** `@hypsunk/katip` · **Sürüm:** `v0.6.5-dev003` · **Lisans:** MIT · **Node.js:** `>=22.22.0`

---

## Öne Çıkan Özellikler

- **28 Akademik Kaynak ve Kanıt Katmanı:** `semanticscholar`, `openalex`, `crossref`, `pubmed`, `europepmc`, `arxiv`, `biorxiv`, `medrxiv`, `doaj`, `core`, `unpaywall`, `scidb`, `trdizin`, `yoktez`, `dergipark`, `bioc`, `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric` ile atıf bağlamı (`citations`), Retraction Watch + Crossref DOI bütünlük denetimi (`integrity`) ve çok kaynaklı tekilleştirme (`merge`).
- **15 Araştırma İş Akışı ve 3 Uzman Alt-Ajan (`researcher`, `reviewer`, `verifier`):** `/arastir`, `/derinarastir`, 6 kipli `/literatur` (PRISMA 2020, RoB2, GRADE kapılarıyla), Etik Kurul/KVKK kontrol listeli `/oneri`, `/tez`, `/scrape`, `/incele`, `/denetle`, `/tekrarla`, `/tarif`, `/karsilastir`, `/taslak`, `/deney`, `/ozetle` ve `/gunluk`.
- **Gerçek CSL Kaynakça ve Atıf Motoru (`katip kaynak`):** BibTeX ve CSL-JSON içe aktarma, ortak `outputs/.library/references.json` kütüphanesi, Markdown içi `[@citekey]` çözümleme, çevrimdışı `apa`, `isnad`, `ieee`, `numeric`, `vancouver` stilleri (`tr-TR`/`en-US`) ve Crossref + Retraction Watch DOI doğrulaması.
- **Çok Bölümlü Tez Çalışma Alanı (`katip tez`):** `outputs/.tez/<slug>/` altında bölüm taslakları, `--oneri` ve `--literatur` çıktılarından otomatik tohum aktarımı, tekilleştirilmiş küresel kaynakça birleştirme, atıf/şekil/tablo tutarlılık denetimi ve `--dogrula` DOI bütünlük kapısı.
- **YÖK Tez & DergiPark DOCX Dışa Aktarma (`katip docx`):** Yerleşik üniversite YAML profilleri (`kaeu` varsayılan, `yok-varsayilan`, `itu`, `odtu`, `hacettepe` + özel `.yaml`), gerçek Word `SEQ`/`REF` çapraz referansları, `both` kipinde `dergipark` → `yok-tez` PRISMA 2020 PNG gömme sırası, `--on-kontrol`, `--kor-hakem`, `--dogrula`, `--rapor` ve `--tez` desteği.
- **Esnek Model Sağlayıcıları ve Gizlilik:** Bulut sağlayıcıları (OpenAI, Anthropic, Google Gemini, OpenRouter, DeepSeek, Groq, Perplexity, Venice vb.) ile yerel/özel sağlayıcılar (Evren, Magpie, LM Studio, LiteLLM, Ollama ve özel OpenAI uyumlu uç noktalar); üst Pi telemetrisi `PI_TELEMETRY=0` ile her zaman kapalıdır.

---

## Bilgisayarınıza Kurulum

### Gereksinimler

| Bileşen | Durum | Açıklama |
| --- | --- | --- |
| **Node.js** `>=22.22.0` | Zorunlu | Önerilen sürüm `.nvmrc` ile `24.21.0` (`24.x`). |
| **Git Bash** (Git for Windows) | Yalnızca Windows | Pi kabuk araçlarının Windows'ta çalışması için [Git for Windows](https://git-scm.com/downloads/win) gerekir. |
| **Python 3** (`python-docx`, `lxml`, `matplotlib`) | İsteğe bağlı | Yalnızca **DergiPark** DOCX ve PRISMA 2020 şeması (`dergipark` veya `both`) için gerekir. **`yok-tez` saf Node.js ile çalışır; Python, Pandoc, LibreOffice veya LaTeX gerektirmez.** |

İsteğe bağlı DergiPark Python paketlerini kurmak için:

```bash
pip install python-docx lxml matplotlib
```

### Yöntem 1 — npm ile Global Kurulum (Önerilen)

Windows, macOS ve Linux üzerinde doğrudan global komut olarak kurun:

```bash
npm install -g @hypsunk/katip
katip
```

### Yöntem 2 — GitHub Kaynağından Kurulum (Geliştirici / Yerel Bağlantı)

Depoyu klonlayıp derleyerek `katip` komutunu sisteme bağlayın:

```bash
git clone https://github.com/hypsunk/katip.git
cd katip
npm install
npm run build
npm link
katip
```

**İşletim sistemine özel kurulum betikleri ve hızlı çalıştırma:**

- **Windows (PowerShell kurulum betiği):**
  ```powershell
  .\scripts\install\install.ps1
  ```
- **Windows (ayrı pencerede doğrudan başlatma):**
  ```bat
  baslat.bat
  baslat.bat devam
  ```
- **macOS / Linux (kurulum betiği):**
  ```bash
  sh scripts/install/install.sh
  ```
- **Global bağlantı (`npm link`) olmadan doğrudan çalıştırma:**
  ```bash
  npm run dev -- yardim
  # veya derleme sonrası
  node bin/katip.js yardim
  ```

### İlk Kurulum ve Ortam Doğrulama

1. **Kurulum sihirbazını çalıştırın:** İlk etkileşimli açılışta (`katip`) otomatik başlar; istediğiniz zaman terminalden veya oturum içinden yeniden açabilirsiniz:
   ```bash
   katip kurulum        # 6 bölümlü sihirbaz: model, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX
   katip kurulum docx   # Yalnızca DOCX biçimi, üniversite profili ve otomatik üretim ayarları
   ```
2. **Ortamı doğrulayın:**
   ```bash
   katip durum          # Geçerli kurulum, model ve sağlayıcı özeti
   katip tani           # Ortam tanısı, Retraction Watch yerel önbelleği, YAML profilleri ve CSL XML bütünlüğü
   katip docx durum     # Etkin DOCX profili, atıf stili ve YÖK Tez / DergiPark motor durumu
   ```
3. **Ortam değişkenleri (`.env`) öncelik sırası:**
   ```text
   kabuk ortamı (shell)  >  çalışma dizini .env (cwd/.env)  >  genel ~/.katip/.env
   ```
   `UNPAYWALL_EMAIL`, `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY` ve isteğe bağlı açık erişim anahtarlarını (`OPENAIRE_API_TOKEN`, `DATACITE_MAILTO`, `ZENODO_TOKEN`, `OSF_TOKEN`, `OPENCITATIONS_TOKEN`) `~/.katip/.env` içinde tek kez tanımlayarak tüm projelerde paylaşabilirsiniz. Tam liste için [.env.example](.env.example) dosyasına bakın.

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

# YÖK Tez ve DergiPark DOCX dışa aktarma (ön kontrol + kör hakemlik kopyası)
katip docx uret ornek-tez --tez --profil kaeu --on-kontrol --dogrula
katip docx uret ornek-lit --bicim dergipark --on-kontrol --kor-hakem --dogrula
```

---

## Komut Referansı

### Terminal Komutları

| Komut | Açıklama |
| --- | --- |
| `katip` / `katip sohbet [istem]` | Yeni etkileşimli araştırma oturumu başlatır (`-c`/`--continue` ile son oturumu sürdürür) |
| `katip yardim` | Komut satırı yardımını gösterir |
| `katip kurulum [docx\|onizleme]` | 6 bölümlü kurulum sihirbazını açar (model sağlayıcıları, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX) |
| `katip tani` / `katip durum` | Ortam tanısı, Retraction Watch yerel önbelleği, yerleşik YAML profilleri, CSL XML bütünlüğü ve kurulum özetini gösterir |
| `katip model <liste\|giris\|cikis\|sec\|katman\|yardim>` | Model sağlayıcı kimliklerini (OAuth / API anahtarı), varsayılan modeli ve hizmet katmanını yönetir |
| `katip arastirma <liste\|durum\|kontrol\|kanal_durum\|kanit\|asama\|revize\|teslim>` | Kalıcı araştırma koşularını listeler, makbuz ve commit tutarlılığını denetler; `asama ... kaydet` isteğe bağlı `--proposal`, `teslim` ise `--docx`, `--profil`, `--stil`, `--dil`, `--kor-hakem`, `--on-kontrol`, `--dogrula`, `--cevrimdisi`, `--kati`, `--no-library` destekler |
| `katip kaynak <ice-aktar\|liste\|coz\|dogrula>` | BibTeX/CSL-JSON kütüphanesini yönetir, `[@citekey]` atıflarını gerçek CSL (`apa`, `isnad`, `ieee`, `numeric`, `vancouver`) ile çözer ve Crossref/Retraction Watch DOI doğrulaması yapar |
| `katip tez <baslat\|birlestir\|durum>` | `outputs/.tez/<slug>/` altında çok bölümlü tez oluşturur (`--oneri`/`--literatur` tohum aktarımı), tutarlılık denetimi ve `--dogrula` kapısıyla birleştirir |
| `katip docx <durum\|profiller\|ayarla\|uret>` | Yerleşik YAML profilleri (`kaeu`, `yok-varsayilan`, `itu`, `odtu`, `hacettepe`) veya özel `.yaml` ile YÖK Tez & DergiPark `.docx` üretir (`--rapor`, `--tez`, `--on-kontrol`, `--kor-hakem`, `--dogrula`) |
| `katip ara <durum\|ayarla\|temizle>` | Web arama sağlayıcısını ve yapılandırma durumunu yönetir |
| `katip paketler <liste\|kur\|kaldir>` | Temel ve isteğe bağlı Pi paketlerini yönetir |
| `katip guncelle [paket]` | Kurulu isteğe bağlı Pi paketlerini günceller |
| `katip alpha <login\|logout\|status\|search\|get\|ask\|code\|annotate>` | Birlikte gelen alphaXiv CLI'ına aktarır |

### Araştırma İş Akışları (15 İş Akışı)

Tüm iş akışları terminalden `katip <komut> "<girdi>"` veya oturum içinden `/<komut> <girdi>` olarak çalışır:

| İş Akışı | Amaç |
| --- | --- |
| `arastir` | 20 konu kanalında hızlı tarama, deterministik ön-sıralama, 3–6 tam metin okuma, karşılaştırma matrisi, ortak kütüphane kaydı ve Türkçe sentez (`outputs/<slug>-hizli.md`) |
| `derinarastir` | Çok turlu paralel araştırma (`researcher`, `verifier`, `reviewer`), tohum envanteri devralma, kanıt doğrulama ve teslimde otomatik `.docx` üretimi |
| `literatur` | 6 kipli literatür taraması (`konu`, `hizli`, `kapsam`, `sistemli`, `kulliyat`, `guncelle`); `sistemli` kipinde gerçek PRISMA 2020, RoB2, GRADE ve kanıt/atıf kapıları |
| `oneri` | 11 bölümlü tez/araştırma önerisi paketi, Etik Kurul ve KVKK kontrol listesi (`outputs/<slug>-oneri.md`; `/tez` alanına tohum aktarılabilir) |
| `tez` | Çok bölümlü tez çalışma alanı kurulumu (`outputs/.tez/<slug>/`), bölüm yazımı, kaynakça tekilleştirme ve YÖK Tez DOCX hazırlığı |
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

### Oturum İçi Komutlar ve Birinci Sınıf Pi Araçları

- **Oturum içi yardımcı komutlar:** `/yardim`, `/arama [kaynak] [--sayfa <no>] [--kaydet] [sorgu]`, `/arastirma [panel]`, `/docx`, `/docx-ayar`, `/kurulum`, `/baslat`, `/ciktilar`, `/araclar`, `/hizmet-katmani`.
- **Birinci sınıf Pi araçları:** `katip_science_database_search` (28 kaynak), `katip_kesif_yurut`, `katip_kimlik_uzlastir`, `katip_kaynak_tara`, `katip_arastirma`, `katip_kaynak`, `katip_tez`, `katip_docx_yok_tez`, `katip_docx_dergipark`, `subagent` (`researcher`, `reviewer`, `verifier`).
- **Sık kullanılan oturum bayrakları:** `--model <saglayici/model>`, `--thinking <off|minimal|low|medium|high|xhigh|max>`, `--devam <slug>`, `-p` / `--prompt "<metin>"`, `-c` / `--continue`, `-r` / `--resume`.

---

## Proje Yapısı

```text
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

---

## Geliştirme, Doğrulama ve Katkı

`dist/` dizini derleme çıktısıdır; elle düzenlenmez. Değişikliklerden sonra aşağıdaki doğrulama komutlarını çalıştırın.

### Geliştirme Komutları

```bash
npm run dev                        # TypeScript kaynağından doğrudan çalıştır
npm run build                      # dist/ altına derle ve .d.ts dosyalarını üret
npm run typecheck                  # TypeScript tür denetimi (tsc --noEmit)
npm test                           # Tüm birim ve entegrasyon testleri
npm run architecture:check         # Mimari ve dosya boyutu sınırlarını denetle
node scripts/check-pi-rpc.mjs      # Pi RPC kipinde uzantı ve komut yüklemesini doğrula
npm pack --dry-run                 # npm paket içeriğini ve bütçesini önizle
```

Katkıda bulunmadan önce depo kuralları, çıktı sözleşmeleri ve modül sınırları için [AGENTS.md](AGENTS.md) dosyasını inceleyin.

---

## Belgeler ve Lisans

- [REHBER-TR.md](REHBER-TR.md) — Ayrıntılı kullanım, model sağlayıcıları, 28 akademik kaynak, SciDB sorun giderme ve `~/.katip` yapılandırması
- [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) — YÖK Tez ve DergiPark DOCX dışa aktarma kılavuzu (üniversite YAML profilleri, CSL stilleri, Word `SEQ`/`REF`, `--on-kontrol`, `--kor-hakem` ve `--dogrula`)
- [RELEASES.md](RELEASES.md) — Sürüm notları
- [AGENTS.md](AGENTS.md) — Depo ajan sözleşmesi, kaynak kökeni ve doğrulama kuralları
- [.env.example](.env.example) — Desteklenen ortam değişkenleri şablonu
- [LICENSE](LICENSE) — MIT Lisansı
