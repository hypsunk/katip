# KATIP — Kullanım ve Yapılandırma Rehberi

Hızlı kurulum ve komut özeti için [README.md](README.md) dosyasına bakın. Bu rehber; kurulum sihirbazı, sağlayıcılar, araştırma iş akışları, kaynaklar, SciDB sorun giderme ve `~/.katip` yapılandırmasını kapsar.

---

## 1. Kurulum ve Sağlayıcı Ayarları

### Kurulum Seçenekleri (Node.js `>=22.22`)

KATIP (`@hypsunk/katip`), doğrudan npm üzerinden küresel olarak ya da kaynak depodan (`https://github.com/hypsunk/katip`) kurulabilir:

```bash
# 1) npm üzerinden küresel kurulum (önerilen)
npm install -g @hypsunk/katip
katip kurulum
```

```bash
# 2) Kaynak depodan kurulum (geliştirme ve yerel derleme)
git clone https://github.com/hypsunk/katip.git
cd katip
npm install && npm run build && npm link
```

- **Otomatik kurulum betikleri:** Kaynak depo kökünden Windows PowerShell için `powershell -ExecutionPolicy Bypass -File scripts/install/install.ps1`, macOS/Linux için `sh scripts/install/install.sh` çalıştırılabilir (`-Prefix` / `--prefix` ile özel bağlantı dizini verilebilir).
- **Windows başlatıcısı (`baslat.bat`):** Kaynak depo içinden ayrı konsol penceresinde açmak için `baslat.bat` (yeni oturum), `baslat.bat devam` (son oturuma devam) veya `baslat.bat yeni` kullanılabilir.

### Kurulum Sihirbazı (`katip kurulum` / `/kurulum`)

`katip kurulum` yedi bölümlü tek bir sihirbaz açar: **Model sağlayıcıları**, **Araştırma erişimi**, **alphaXiv**, **İsteğe bağlı paketler**, **Önizleme/dışa aktarma**, **DOCX dışa aktarma (Tez / DergiPark)** ve **Görünüm / animasyon / splash (`katipUi`)**. Her bölüm satırı canlı kurulum durumu ipucu (`hint`) gösterir; oturum içindeki `/kurulum` bitişinde değişikliklerin anında etkinleşmesi için yeniden yükleme önerir.

- İlk etkileşimli açılışta `~/.katip/.state/setup.json` yoksa sihirbaz bir kez çalışır; sonraki açılışlarda yalnızca model erişimi bozulduğunda onarım istenir.
- Projeye özel araştırma anahtarları çalışma dizinindeki `.env` dosyasına yazılır; `.env` Git tarafından izleniyorsa yazım reddedilir.
- Ortam değişkenleri **`kabuk ortamı (shell) > çalışma dizini .env (cwd/.env) > genel ~/.katip/.env`** önceliğiyle okunur. Böylece `UNPAYWALL_EMAIL`, `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY` ve isteğe bağlı açık erişim anahtarları (`OPENAIRE_API_TOKEN`, `DATACITE_MAILTO`, `ZENODO_TOKEN`, `OSF_TOKEN`, `OPENCITATIONS_TOKEN`) `~/.katip/.env` içinde tek kez tanımlandığında tüm çalışma dizinlerinde geçerli olur.
- Model kimlikleri Pi kimlik deposunda (`~/.katip/agent/auth.json`) saklanır.

### Sağlayıcılar (`Evren`, `Magpie`, API Anahtarlı Sağlayıcılar)

- **Evren (`katip model giris evren`)**: API anahtarını güvenli biçimde alır, `GET https://evren-llmapi.ssyz.org.tr/v1/models` üzerinden yalnızca `chat` / `vision_chat` modellerini listeler ve seçilen modeli varsayılan kaydeder.
- **Magpie (`katip model giris magpie`)**: `http://127.0.0.1:3425/v1` yerel ağ geçidini (`/v1/models`) Pi sağlayıcısı olarak bağlar (`MAGPIE_BASE_URL`, `MAGPIE_API_KEY`).
- **Özel ve yerleşik sağlayıcılar**: `katip model liste`, `katip model giris [saglayici]`, `katip model sec [saglayici/model]` ile yönetilir (Perplexity, Venice, DeepSeek, OpenAI, Anthropic, Google, Cloudflare AI Gateway/Workers AI vb.).

---

## 2. Araştırma İş Akışları ve Literatür Kipleri

KATIP **15 araştırma iş akışı** (`/arastir`, `/derinarastir`, `/literatur`, `/scrape`, `/oneri`, `/tez`, `/ozetle`, `/karsilastir`, `/denetle`, `/incele`, `/tarif`, `/taslak`, `/tekrarla`, `/deney`, `/gunluk`) ve **15 beceri** (`skills/`) ile 38 akademik kaynağa erişir.

| İhtiyaç | Önerilen İş Akışı |
| --- | --- |
| Hızlı alaka listesi, 3–6 tam metin okuma ve ≥85 sentez | `/arastir` (`katip_kesif_yurut` `domainHint`, 15 sn/kanal zaman aşımı, akıllı gevşetme ve deterministik ön-sıralamayla 20 konu kanalını tarar; idempotent `katip_kimlik_uzlastir` ilk 60 adayı zenginleştirir; makbuzla doğrulanan 3–6 tam metin okuması sonrası `hizli_yayinla` çalışma tasarımı rozetleri, Kanıt Karşılaştırma Matrisi, <3 birincil kayıtta 70–84 Destekleyici Bağlam ve varsayılan opt-out ortak kütüphane kaydıyla `outputs/<slug>-hizli.md` ile `-hizli.provenance.md` üretir) |
| Derin çok turlu araştırma, tam metin ve kanıt doğrulama | `/derinarastir` (paralel `researcher` alt-ajanları, `verifier` + `reviewer`, motor commit'leri; aynı slug'lı `/arastir`/`/scrape` tohum envanterini devralır, teslimde ortak kütüphaneye kaydeder ve `autoOnDeliver` açıksa otomatik `.docx` üretir) |
| Yalnızca künye, DOI/tam metin bağlantısı, APA 7 ve `.bib`/`.json`/`.csv` | `/scrape` (varsayılan 26 keşif kanalı, toplu DOI matrisi, dil-duyarlı yönlendirme, varsayılan opt-out ortak kütüphane kaydı, bilimsel çıkarım yok) |
| Yapılandırılmış literatür taraması | `/literatur` (varsayılan `konu`, yazar/kurum girdisinde `kulliyat`; önceki tohum envanterini devralır; `kip:sistemli` gerçek PRISMA, RoB2, GRADE, `PRISMA2020`, tutarlılık ve çevrimdışı bütünlük kapılarını zorunlu kılar; teslimde kütüphaneyi besler ve otomatik `.docx` üretir) |
| Tez ve araştırma önerisi paketi | `/oneri` (`belge_uret(docKind: "oneri")` ile 11 bölümlü Tez Önerisi Paketi ve Etik Kurul/KVKK kontrol listesi → `outputs/<slug>-oneri.md`; `/tez` başlatırken `--oneri` tohumu olarak aktarılabilir) |
| Çok bölümlü tez ve kaynak kütüphanesi | Oturum içinde modelsiz `/kaynak <liste\|ice-aktar\|coz\|dogrula>` ve `/tez <baslat\|durum\|birlestir\|yardim>` (`/tez <konu>` iş akışının yanında), birinci sınıf Pi araçları `katip_tez` / `katip_kaynak` ve terminalde `katip tez <baslat\|birlestir\|durum>` (`--oneri <slug>`, `--literatur <slug>`, `--stil`, `--dil`, `--profil`, tutarlılık denetimi ve `--dogrula [--cevrimdisi] [--kati]`), `katip kaynak <ice-aktar\|liste\|coz\|dogrula>` (BibTeX/CSL-JSON kütüphanesi, 5 CSL stili `apa`/`isnad`/`ieee`/`vancouver`/`numeric` ve Crossref + Retraction Watch DOI doğrulaması) |

### Komut Zincirleri ve Ortak Kütüphane

- **Otomatik (opt-out) ortak kütüphane beslemesi ve uçtan uca devir:** `/arastir` (`hizli_yayinla`), `/scrape` (`katip_kaynak_tara`), `/literatur` ve `/derinarastir` (`teslim`) yayınlanan kaynakları varsayılan olarak `outputs/.library/references.json` içine aktarır (`saveToLibrary: false` ile devre dışı bırakılabilir); `/ozetle`, `/karsilastir` ve `/oneri` de kaynak üstverilerini `katip_kaynak` üzerinden kütüphaneye kaydeder. Oturum içi `/arama` sonuç menüsü tek kaydı veya tüm sayfayı kütüphaneye ekleyip `/ozetle` komutuna devredebilir (`/arama --kaydet` ile toplu kayıt korunur). Ayrıca `ozetle`, `karsilastir`, `oneri`, `incele`, `denetle`, `tekrarla`, `taslak` ve `gunluk` iş akışları kapalı uç bırakmadan sonraki komuta devreder.
- **Tohum envanteri ve öneri/literatür → tez köprüsü:** `/derinarastir` veya `/literatur` aynı `slug` için mevcut `outputs/.drafts/<slug>-inventory.json` ya da `outputs/<slug>-scrape.json` dosyasını tespit ederek devralır. `/oneri` ve `/literatur` çıktıları `katip tez baslat <slug> --oneri <slug> --literatur <slug>` (veya `katip_tez(islem: "baslat", oneriSlug, literaturSlug)`) ile doğrudan tez manifestine ve `bolum-01-giris.md` / `bolum-02-literatur.md` / `bolum-03-yontem.md` taslaklarına aktarılır.
- **Sadeleştirilmiş beceriler (15 beceri):** `preview` ve `session-search` becerileri kaldırılmıştır; `alpha-research`, `pdf-explore` ve `eli5` becerileri `/arastir`, `/ozetle`, `/incele`, `belge_parcala` ve 38 akademik kaynakla hizalanmıştır.

### `/literatur` Kipleri (`kip:<ad>`)

| Kip | İş | Asgari Çıktı |
| --- | --- | --- |
| `konu` | Alan haritası: uzlaşı, ayrışma ve boşluk | İzlenebilir arama + kar topu |
| `hizli` | Karar için hızlı ama izlenebilir kanıt | Kısayol + kanıt tablosu |
| `kapsam` | Kavram ve kanıt türü haritası | PCC + çizelge + PRISMA-ScR |
| `sistemli` | Tek yanıtlanabilir soru için etkililik hükmü | Protokol + gerçek PRISMA 2020 + RoB2 + GRADE + `PRISMA2020` + kanıt/atıf kapıları |
| `kulliyat` | Yazar, laboratuvar veya kurum yayın gidişatı | Kimlik + yayın günlüğü (`notes/<slug>-publications.md`) |
| `guncelle` | Önceki taramayı tarih kesitinden tazeleme | Delta tablosu (`outputs/<slug>-guncel.md`) |

### `/scrape` Parametreleri ve Çıktı Paketi

`katip_kaynak_tara` şu isteğe bağlı parametreleri destekler:

- `maxPages`: `1`–`5` arası sayfa sayısı (varsayılan `1`, sayfa başına `20` kayıt; sonuç `< 20` veya `hasMore: false` olduğunda erken durur).
- `sort`: `"relevance"` (varsayılan) veya `"pub_date"` (OpenAlex, Crossref, DBLP, ERIC ve uyumlu kaynaklara iletilir).
- `domainHint`: `"auto"` (varsayılan), `"general"`, `"biomed"`, `"cs"`, `"education"`, `"social"` veya `"engineering"`.
- `channels`: Varsayılan 26 keşif kanalı (20 temel kanal + `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv`, `lens`, `dimensions`) içinden istenen alt küme seçilebilir; bilinmeyen kanal adları uyarı olarak raporlanır.
- `yearFrom` / `yearTo`: İsteğe bağlı yıl aralığı süzgeci (ClinicalTrials.gov dâhil uyumlu tüm kaynaklara iletilir).
- `citationStyle` / `locale`: `"apa"` (varsayılan), `"isnad"`, `"ieee"`, `"vancouver"` veya `"numeric"` ve `"tr-TR"` / `"en-US"`.
- `verifyIntegrity`: İsteğe bağlı `true` — çevrimdışı Retraction Watch / bütünlük taraması (önbellek yaşı uyarısıyla birlikte rapor ve dışa aktarımlara yansır).
- `saveToLibrary`: Varsayılan `true` (opt-out) — toplanan kayıtları `outputs/.library/references.json` deposuna ekler.
- `exportFormats`: Varsayılan `["bib", "json", "csv"]`; 5 dosyalı çarpışma korumasıyla `outputs/<slug>-scrape.md`, `.provenance.md`, `.bib` (BibTeX, `$` kaçışı + kurumsal yazar `{...}`), `.json` (CSL-JSON + `custom.katip` tohum zenginleştirmesi) ve `.csv` (UTF-8 BOM + formül korumalı 28 sütunlu RFC 4180) üretir.

Tarama motoru İngilizce ağırlıklı kanallara yalnız EN sorgularını, Türkçe/çok dilli kanallara TR + EN sorgularını yönlendirir; OpenAlex ve Europe PMC için `abstracts=true` ekler; eksik DOI çözümünü 3 işçili paralel hatla (`arXiv → Crossref → OpenAlex`) yürütür; 14 kanallı toplu (batched) DOI matrisi (OpenAlex, Semantic Scholar, PubMed, Europe PMC, Crossref, DataCite, Unpaywall, SciDB, Internet Archive Scholar `iascholar` ve ek kanallar) çalıştırır; `pmcid` taşıyan kayıtlara doğrudan Europe PMC tam metin XML ve NCBI BioC JSON bağlantılarını ekler; SciDB 3 ardışık engel sonrası devre kesicisini (ve DBLP Anubis HTTP 202 engellerini) hata yerine `blocked` durumuyla raporlar.

### Arayüz, Kısayollar ve Görünüm Ayarları (`katipUi`)

- **Oturum panelleri ve kısayollar:** `/kisayollar` Türkçe kısayol kartını açar; `Alt+H` (`/yardim`), `Alt+O` (`/ciktilar`), `Alt+R` (`/arastirma panel`), `Alt+K` (`/kaynak panel`), `Alt+1..5` (`/sonraki`) ve çok satırlı giriş için `Alt+Enter` / `Ctrl+J` kullanılabilir. `/oturum-ozeti` aktif oturumun çıktıları ile maliyet/token özetini, `/tez panel` etkileşimli tez bölüm panosunu açar.
- **Açık/koyu tema ve animasyon denetimi:** CLI ve açılış splash ekranı terminal görünümüne göre Catppuccin Latte (açık) veya Mocha (koyu) paletini seçer; `NO_COLOR`, `KATIP_NO_ANIM`, `--no-splash`, `--no-anim` bayrakları ve `.katip/settings.json` içindeki `katipUi` (`splash`, `animations`, `compactHeader`) ayarları desteklenir. `katip arastirma durum|kontrol|kanal_durum` etkileşimli terminalde okunaklı tablo, boru hattında veya `--json` ile ham JSON verir.

### Çalıştırma Kapıları ve İngilizce Komutlar

- `/tekrarla` kullanıcı ortam seçmeden paket kurmaz; `/deney` plan ve ölçüm komutu onaylanmadan döngüyü başlatmaz.
- Pi'ye ait `/model`, `/thinking`, `/settings`, `/login`, `/logout`, `/import`, `/export`, `/compact`, `/session`, `/resume`, `/hotkeys`, `/new`, `/quit` komutları ve `katip alpha ...` alt komutları İngilizce kalır.
- **Sade `/` menüsü ve kademeli yardım:** Varsayılan `/` tamamlama listesi 15 KATIP iş akışını (`scrape`, `deney`, `tekrarla`, `tarif`, `denetle`, `gunluk` dâhil) ve temel Pi komutlarını gösterir; `/skill:*` girdileri, `docparser:doctor`, `docx-ayar` takma adı ve 11 geliştirici Pi yerleşiği gizlenir (komutlar silinmez; `/yardim --tumu` tümünü listeler). Terminalde `katip yardim` kısa akademik yardım sunar; `katip yardim --tumu` (veya `--gelismis`) `katip gunluk`, `alpha` ve dahili `arastirma` motoru dâhil tam kataloğu gösterir.

---

## 3. Araştırma Kaynakları ve Araçlar

| Kategori | Araç / Kaynaklar |
| --- | --- |
| Bilimsel veri tabanları (`katip_science_database_search` ve `/arama`, 38 kaynak) | `semanticscholar`, `openalex`, `arxiv`, `pubmed`, `europepmc`, `biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `osf`, `psyarxiv`, `socarxiv`, `crossref`, `doaj`, `core`, `unpaywall`, `scidb`, `trdizin`, `yoktez`, `dergipark`, `bioc`, `openaire`, `datacite`, `harman`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar`, `lens`, `dimensions`, `orcid` |
| Kanıt ve bütünlük katmanı | `citations` (`summary` + atıf bağlamı), `cited_by` (OpenCitations, Semantic Scholar, OpenAlex, Europe PMC 4 kaynaklı paralel ileri atıf tekilleştirme), `integrity` (geri çekme/düzeltme), `journal_check` (ISSN sağlama toplamı, dergi adı değişikliği/yayın durdurma, DOI–dergi uyuşmazlığı), `merge` (ön baskı→yayın eşlemesi ve ORCID yazar birleştirmeli tekilleştirme); `katip kaynak dogrula` ile DOI üstveri uyuşmazlığı, DOI'siz halüsinasyon algılama ve ISSN doğrulaması; `/arama --kaydet` ile kütüphaneye kayıt |
| Birinci sınıf oturum araçları | `katip_kaynak` (`ice_aktar`, `ekle`, `liste`, `coz`, `dogrula`), `katip_tez` (`baslat`, `durum`, `birlestir`), `katip_docx_kaeu`, `katip_docx_yok_tez`, `katip_docx_dergipark` |
| Derin keşif ve kaynak devri | `/literatur` ve `/derinarastir` ilk geniş turu ana ajanda yürütür. Alt görevler envanter ve `queryLog` üzerinden eksikleri tamamlar. `/arastir` yanıt paragrafları dayanak kayıtlarını gösterir. `/tez`, literatür envanteri eksikse yayımlanmış doğrulama kaynaklarını kullanır. |
| Oturum inceleme ve çıktılar | `/yardim [--tumu]` (dinamik bölüm listesi; `--tumu` gizli komutları da gösterir), `/arama` (TUI tek kayıt/sayfa kütüphane kaydı ve `/ozetle` devri), `/kaynak <liste\|ice-aktar\|coz\|dogrula>`, `/tez <baslat\|durum\|birlestir\|yardim>`, `/docx ayar`, `/ciktilar` (`.docx`/`.png`/`.bib`/`.jsonl`, `outputs/.tez/` ve TUI bağlama duyarlı eylem menüsü), `/arastirma` paneli (`outputs/.tez/` ve `--devam`/`/docx` hızlı eylemleri); `/taslak`, `/karsilastir`, `/oneri` için slug tamamlaması ve sade `/ozetle` ipucu |
| alphaXiv | `alpha_search`, `alpha_get_paper`, `alpha_ask_paper`, `alpha_read_code` |
| Hugging Face | `hf_dataset_info`, `hf_repo_files`, `hf_repo_read_file` |
| Web ve Belgeler | `web_search`, `fetch_content`, `get_search_content`, `document_parse`, `document_search`, `document_screenshot` |
| Görev devri | `subagent` (`researcher`, `verifier`, `reviewer`) |

### Genişletilmiş 20 Akademik Kaynak ve Doğrulama Katmanı

| Kaynak | Kapsam / Özellik | İsteğe Bağlı Ortam Değişkeni |
| --- | --- | --- |
| `bioc` | NCBI PMC BioC açık erişim tam metin XML/JSON pasajları (`PMCID`/`PMID`) | Anahtar gerekmez |
| `openaire` | OpenAIRE Graph v3 yayın, veri kümesi, yazılım ve fon/proje bağlantıları | `OPENAIRE_API_TOKEN` |
| `datacite` | DataCite DOI, veri kümesi, yazılım ve toplu DOI sorguları | `DATACITE_MAILTO` (`CROSSREF_MAILTO` / `NCBI_EMAIL` yedeği) |
| `harman` | ULAKBİM Harman Türkiye üniversite kurumsal açık erişim arşivleri | Anahtar gerekmez |
| `osf` | OSF Preprints v2 (PsyArXiv, SocArXiv, EdArXiv, MetaArXiv vb.) | `OSF_TOKEN` |
| `psyarxiv` | PsyArXiv psikoloji ve bilişsel bilimler ön baskıları (OSF ön-filtreli) | `OSF_TOKEN` |
| `socarxiv` | SocArXiv sosyal bilimler ön baskıları (OSF ön-filtreli) | `OSF_TOKEN` |
| `chemrxiv` | ChemRxiv kimya ön baskıları (Cambridge Open Engage v1, `vorDoi` ve yazar ORCID) | Anahtar gerekmez |
| `eartharxiv` | EarthArXiv yer bilimleri ön baskıları (`10.31223/`, Crossref birincil + OpenAlex yedek) | `CROSSREF_MAILTO` / `OPENALEX_API_KEY` |
| `zenodo` | Zenodo açık veri kümeleri, yazılımlar, raporlar ve PDF dosyaları | `ZENODO_TOKEN` (sayfa tavanı 25 → 100) |
| `clinicaltrials` | ClinicalTrials.gov v2 klinik çalışma protokolleri, `NCT` kimlikleri ve sonuçları | Anahtar gerekmez |
| `opencitations` | OpenCitations Index v2 / Meta v1 DOI tabanlı açık atıf grafiği ve üstveri | `OPENCITATIONS_TOKEN` |
| `cited_by` | 4 açık atıf kaynağından (OpenCitations, Semantic Scholar, OpenAlex, Europe PMC) tekilleştirilmiş ileri atıf listesi | İsteğe bağlı kaynak anahtarları |
| `dblp` | DBLP bilgisayar bilimleri (birincil SPARQL + REST yedek; HTTP 202 Anubis `blocked` zarfı) | Anahtar gerekmez |
| `eric` | ERIC eğitim bilimleri (`ED`/`EJ` kimlikleri, hakem durumu, `e_fulltextauth` PDF türetimi) | Anahtar gerekmez |
| `iascholar` | Internet Archive Scholar / Fatcat v2 kalıcı kimlik çözümü (DOI/PMID/PMCID/arXiv/ISBN-13/`orcid:`/`issn:`) ve Wayback Machine korunmuş PDF bağlantıları | Anahtar gerekmez |
| `lens` | Lens.org Scholarly API akademik yayın, patent atıf sayıları ve ORCID yazar profilleri | `LENS_API_KEY` (ücretsiz akademik belirteç) |
| `dimensions` | Dimensions DOI etki metrikleri (atıf, güncel atıf, RCR, FCR — anahtarsız) + DSL v2 konu araması | `DIMENSIONS_API_KEY` (yalnız DSL konu araması için) |
| `orcid` | ORCID Public API v3.0 araştırmacı profili (ISO 7064 sağlama toplamı, kurum geçmişi, yayınlar) ve yazar araması | Anahtar gerekmez |
| `journal_check` | ISSN sağlama toplamı, Crossref/OpenAlex dergi durumu (ad değişikliği, yayın durdurma) ve DOI–dergi uyuşmazlığı | `CROSSREF_MAILTO` / `OPENALEX_MAILTO` |

### SciDB çerezi nasıl alınır?

`katip_science_database_search` (`source: "scidb"`), açık erişim bağlantısı (`unpaywall`, `pmc`, `europepmc`, `arxiv`, `iascholar`, `core`) bulunmayan DOI kayıtları için **isteğe bağlı bir kapalı erişim PDF yedeğidir** (ön baskı veya konu keşif kanalı değildir):

1. KATIP SciDB kullanılmadan önce resmî aynaları (`annas-archive.gl`, `.pk`, `.gd` + varsa `ANNAS_ARCHIVE_MIRRORS`) 5 sn bütçeli paralel sağlık yoklamasıyla test eder; ISS engel sayfalarını (HTTP 451 / BTK engeli), DNS/TLS sıfırlamalarını (`ECONNRESET`) ve zaman aşımına düşen aynaları eleyip erişilebilir aynayı `~/.katip/.state/scidb-mirror.json` içinde 30 dk önbellekler. Tüm resmî aynalar ağ/altyapı hatasıyla başarısız olursa `10 dk` soğuma (`infraBlockedUntil`) kaydedilir ve kalan DOI'ler devre kesiciyle hızla atlanır (`ANNAS_ARCHIVE_MIRROR` ile tek ayna sabitlenebilir, `KATIP_SCIDB_PROBE=0` ile yoklama kapatılabilir).
2. **Tarayıcı yedeği varsayılan olarak açıktır** (`KATIP_SCIDB_BROWSER=0` kapatır). Gezinme yeniden denemeleri (~30 sn'ye kadar) bölgesel ağ/TLS sıfırlamalarını (`ECONNRESET`) ve kendiliğinden geçen DDoS-Guard JS challenge'ını ele alır; **elle CAPTCHA doğrulaması asla çözülmez veya tıklanmaz** — gerektiğinde aynı profille bir kez `npm run scidb:clearance` çalıştırın, ardından yeniden deneyin. Tüm resmî aynalar DDoS-Guard'a ulaşamadan `ECONNRESET` ile sıfırlanırsa KATIP aynı görünür pencereyi **HTTP/tarayıcı denemelerinden önce** açar; pencere `ERR_CONNECTION_RESET` gösteriyorsa sistem geneli VPN/proxy açıp sayfayı yenileyin.

**Otomatik DDoS-Guard clearance akışı (varsayılan açık):**

- Bir ayna elle doğrulama sayfası döndürürse (DDoS-Guard / "could not verify your browser automatically") veya **tüm resmî aynalar DDoS-Guard'a ulaşamadan ağ/TLS sıfırlaması (`ECONNRESET`) ile düşerse** KATIP kalıcı profille (`~/.katip/.state/scidb-browser/profile`) **görünür bir Chrome penceresi** açar. Sıfırlama durumunda pencere, başsız tarayıcı denemeleri bütçeyi tüketmeden önce açılır.
- Doğrulamayı pencerede siz tamamlarsınız; araç CAPTCHA'yı asla çözmez, tıklamaz veya token enjekte etmez. Pencere `ERR_CONNECTION_RESET`/`ERR_TIMED_OUT` gösteriyorsa sistem geneli VPN/proxy açıp sayfayı yenileyin; KATIP hata sayfasını otomatik yeniden dener.
- Gerçek sayfa yüklendiğinde araç bunu otomatik algılar (Enter beklenmez), çerezleri profile yazar ve aynı çalışma kaldığı yerden devam eder.
- Pencere en fazla `KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS` (varsayılan `180000` ms) bekler; `KATIP_SCIDB_INTERACTIVE=0` bu akışı kapatır.
- Akış atlanır veya zaman aşımına uğrarsa bir kez `npm run scidb:clearance` ile aynı profile elle clearance yapıp yeniden deneyin.

Erişilebilir bir ağda kendi tarayıcı oturumunuzdan geçerli çerez vermek için:

1. Kendi tarayıcınızda `https://annas-archive.gl/scidb/10.1038/nature14539` (veya erişilebilir bir resmî ayna) adresini açın.
2. `F12` → `Network` → `Doc` filtresiyle `200` dönen isteği seçin ve `Request Headers` altındaki `Cookie:` değerinin **tamamını** kopyalayın.
3. Proje kökündeki `.env` veya genel `~/.katip/.env` dosyasına tek satır olarak ekleyin: `ANNAS_ARCHIVE_COOKIE="<değer>"` (farklı bir tarayıcı kullandıysanız `ANNAS_ARCHIVE_USER_AGENT` ekleyin).
4. `npm run scidb:cookie` (veya `node scripts/scidb-cookie.mjs`) ile `TAMAM (HTTP 200)` çıktısını doğrulayın. (Ağınız resmî aynalara TLS/SNI sıfırlaması `ECONNRESET` uyguluyorsa çerez bunu çözmez; Sci-Hub/Sci-Net yedeği otomatik denenir, sistem geneli VPN/proxy açıp görünür pencereyi yenileyebilir, açık erişim kanallarını kullanabilir veya `KATIP_SKIP_SCIDB=1` ile SciDB adımını kapatabilirsiniz.)

### Sci-Hub / Sci-Net yedeği

SciDB DOI çözümünde resmî aynalar DDoS-Guard'a ulaşamadan sıfırlanırsa (veya tarayıcı yedeği `KATIP_SCIDB_BROWSER=0` ile kapatılmışsa), KATIP **Sci-Hub/Sci-Net yedeğini** dener:

- DOI sorgusunda önce `https://sci-hub.ru/<DOI>` açılır; `sci-net.xyz` yönlendirmesi izlenir.
- Sayfadaki `iframe`/`embed`/`object`/`a` PDF bağlantısı mutlak HTTPS adresine çözülür ve sonuçtaki `pdfUrl` alanına yazılır.
- PDF bulunamazsa, sayfa CAPTCHA/403 döndürürse veya ağ hatası olursa SciDB yolu (yoklama → tarayıcı → görünür pencere) çalışmaya devam eder; hata mesajında Sci-Hub nedeni de görünür.
- Yedek varsayılan açıktır; `KATIP_SCIHUB_FALLBACK=0` ile kapatılır. `KATIP_SCIHUB_MIRROR` tek ayna sabitler, `KATIP_SCIHUB_MIRRORS` varsayılanın önüne özel aynalar ekler.
- Sci-Hub/Sci-Net üzerinden gelen PDF'ler telif hakkıyla korunuyor olabilir; künyeyi atıf için doğrulayın.

| Değişken | Etki |
| --- | --- |
| `KATIP_SKIP_SCIDB=1` | Toplu uzlaştırma (`katip_kimlik_uzlastir`) ve `/scrape` sırasında SciDB adımını tamamen atlar (`n/a`) |
| `KATIP_SCIDB_BROWSER=0` | Tarayıcı yedeğini kapatır (varsayılan açıktır; `ECONNRESET` ve kendiliğinden geçen JS challenge yeniden denenir, CAPTCHA asla çözülmez) |
| `KATIP_SCIDB_INTERACTIVE=0` | Elle DDoS-Guard doğrulamasında veya tüm aynalarda `ECONNRESET` sıfırlamasında görünür Chrome penceresi akışını kapatır (varsayılan açık) |
| `KATIP_SCIDB_INTERACTIVE_TIMEOUT_MS` | Görünür pencere bekleme süresi (ms, varsayılan `180000`) |
| `ANNAS_ARCHIVE_MIRROR` | Tek bir resmî `https://` SciDB aynasını sabitler (ör. `https://annas-archive.pk`) |
| `ANNAS_ARCHIVE_MIRRORS` | Resmî havuzun önüne eklenecek özel `https://` ayna listesi (virgül veya boşlukla ayrılmış) |
| `KATIP_SCIHUB_FALLBACK=0` | Sci-Hub/Sci-Net DOI→PDF yedeğini kapatır (varsayılan açık) |
| `KATIP_SCIHUB_MIRROR` | Tek bir `https://` Sci-Hub aynası sabitler (varsayılan `https://sci-hub.ru`) |
| `KATIP_SCIHUB_MIRRORS` | Varsayılan aynanın önüne eklenecek özel Sci-Hub aynaları (virgül veya boşlukla) |
| `KATIP_CHROME_PATH` | Chrome/Edge çalıştırılabilir dosyasının tam yolu (SciDB ve Web Getir ortak) |
| `KATIP_SCIDB_BROWSER_HEADLESS=0` | Tarayıcı yedeği açıkken sessiz `--headless=new` yerine simge durumuna küçültülmüş pencere kullanır (`KATIP_SCIDB_BROWSER_IDLE_MS` varsayılan `15000` ms) |

---

## 4. Çıktı Dizinleri ve Yapılandırma (`~/.katip`)

`/literatur` ve `/derinarastir` DOCX belgelerinde kaynakça, bilimsel tablolar ve PRISMA yer alır. Teknik kapsam ve sorgu günlükleri Markdown ve çalışma kayıtlarındadır.

- `outputs/`: final raporlar, `.provenance.md` yan dosyaları ve DOCX çıktıları (`outputs/<slug>-kaeu.docx` varsayılan; seçili biçime göre `outputs/<slug>-yok-tez.docx`, `outputs/<slug>-dergipark.docx` ve `outputs/<slug>-prisma.png` — `/literatur` ve `/derinarastir` tesliminde varsayılan olarak üretilir ve son yanıtta listelenir; `outputs/.plans/`, `outputs/.drafts/`, `outputs/.tez/` ve `outputs/.library/` ara/tez/kütüphane dosyaları içindir)
- `papers/`: makale biçimli taslaklar
- `notes/`: çalışma notları ve `notes/session-logs/` altında oturum günlükleri (`/gunluk`)
- `experiments/`: deney kodu ve ham çıktılar

```text
~/.katip/
├── .env                      Genel ortam değişkeni yedeği (shell > cwd/.env > ~/.katip/.env)
├── agent/settings.json       Pi varsayılanları ve paketler
├── agent/auth.json           Sağlayıcı kimlik bilgileri
├── agent/models.json         Özel/yerel sağlayıcı tanımları
├── sessions/                 JSONL oturum dökümleri
└── .state/                   Kurulum ve tarayıcı durum kayıtları
```

- `KATIP_HOME`, `.katip` dizininin üst dizinini değiştirir.
- Üst Pi çalışma zamanı telemetrisi her zaman kapalıdır (`PI_TELEMETRY=0`); isteğe bağlı yapılandırma ve tüm API anahtarı değişkenleri için [.env.example](.env.example) dosyasına bakın.
- **DOCX Dışa Aktarma (`docxExport`):** `~/.katip/agent/settings.json` içinde varsayılan olarak `"docxExport": { "format": "kaeu", "autoOnDeliver": true, "profile": "kaeu" }` (`/literatur` ve `/derinarastir` teslimine otomatik uygulanır; `kaeu`, `yok-tez`, `dergipark`, `both`, `all` veya `off` biçimleri ve kalıcı `citationStyle`, `locale`, `blindReview`, `preflight` tercihleri saklanabilir) olarak tutulur; `KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE` ve `KATIP_DOCX_LOCALE` ortam değişkenleriyle geçersiz kılınabilir. Varsayılan **`kaeu`** biçimi doğrudan `outputs/<slug>-kaeu.docx` üretir ve Python gerektirmez; `both` (`yok-tez` + `dergipark`) ve `all` (`kaeu` + `yok-tez` + `dergipark`) biçimleri her eklentiyi ayrı dosya olarak üretir. Yerleşik profiller (`kaeu` — Kırşehir Ahi Evran Üniversitesi Tez Yazım Kılavuzu; takma adlar: `kaeu-sbe`, `ahievran`, `ahi-evran`, `kirsehir` — ile `yok-varsayilan`, `itu`, `odtu`, `hacettepe`) `katip docx profiller` veya `/docx ayar profiller` ile listelenir; `katip docx ayarla`, `/docx ayar` (`kaeu`, `yok-tez`, `dergipark`, `both`, `all`, `off`, `durum`, `profiller`, `profil`, `stil`, `dil`, `otomatik ac|kapat`; `/docx-ayar` gizli geriye dönük takma ad olarak korunur) veya `katip kurulum docx` ile kaydedilir. Terminalde `katip docx uret <slug>` ve oturum içinde `/docx <slug>` komutları `--bicim`, `--profil`, `--stil`, `--dil`, `--on-kontrol`, `--kor-hakem`, `--dogrula`, `--cevrimdisi`, `--kati`, `--rapor <yol>` ve `--tez` bayraklarıyla tam parite sunar; `/docx <slug>` `outputs/<slug>.md` yoksa `papers/<slug>.md` taslaklarını da otomatik keşfedip `--rapor` olmadan bağlar; `--tez` / `thesisMode` manifestteki `profile`/`citationStyle`/`locale` değerlerini miras alır. Ayrıntılar için [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) dosyasına bakın.
- **CSL Atıf Stilleri, DOI Bütünlük ve Tutarlılık Denetimi:** `@citation-js/core` + `@citation-js/plugin-csl` ile çevrimdışı `tr-TR`/`en-US` yerellerinde `apa` (APA 7 yazar-tarih), `isnad` (İSNAD 2. Baskı Metin İçi), `ieee`, `vancouver` (KAEÜ görünüm sırası, 6+ yazarda `ve ark.`/`et al.`) ve `numeric` stilleri `katip kaynak coz|liste --stil`, `katip tez baslat|birlestir --stil` ve `katip docx uret --stil` komutlarında kullanılır. `katip kaynak dogrula [--kutuphane] [--cevrimdisi] [--kati]` (ve tez/DOCX `--dogrula`) Crossref + Retraction Watch CSV önbelleğiyle geri çekilmiş/bulunamayan DOI'leri yakalar; çıktı linter'ı ve `katip tez birlestir` tanımsız/yetim atıfları, karşılıksız `Tablo X`/`Şekil X` göndermelerini ve numaralandırma atlamalarını raporlar.
- **`fetch_content` yapılandırması (`~/.katip/agent/web-search.json`):** `pi-web-access` paketi bu dosyayı `PI_CODING_AGENT_DIR` (KATIP'te `~/.katip/agent`) altından okur. Dosya henüz yoksa `katip kurulum`, mevcut kullanıcı yapılandırmasını ezmeden dosyayı tarayıcı `fetchContent.userAgent` değeri ve `"allowRemoteHostedProviders": false` (isteğe bağlı uzak yedek kapalı) ile oluşturur. Paket varsayılan User-Agent olarak `OpenAI File Downloader, XaiImageApiFetch/1.0` gönderir ve birçok site buna `403` döner. Doğrudan HTTP isteğinin `Accept` başlığı paket içinde sabittir (`text/html,application/xhtml+xml,application/xml;q=0.9,…,*/*;q=0.8`) ve yapılandırılamaz. JS ile çizilen sayfalar ile 403 yanıtlarında Jina Reader (`r.jina.ai`) gibi barındırılan yedekler varsayılan olarak **kapalıdır**: hedef URL üçüncü taraf altyapısına gider, bu yüzden paket açık onay ister. Örnek: [.katip/config/web-search.example.json](.katip/config/web-search.example.json). Elle eklenecek alanlar (mevcut anahtarları koruyun):

  ```json
  {
    "fetchContent": {
      "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    },
    "fetchRouting": {
      "providers": ["http", "jina"],
      "allowRemoteHostedProviders": true
    }
  }
  ```

  `allowRemoteHostedProviders: true` gizlilik ödünüdür: yalnız yerel HTTP başarısız olduğunda URL Jina'ya iletilir; özel/kurum içi adresler SSRF korumasıyla yine engellenir. `katip ara durum` iki ayarın etkin değerini gösterir.

### Gerçek tarayıcı yedeği (Cloudflare/Turnstile)

`fetch_content` yedek sırası şöyledir: doğrudan HTTP → akademik HTML alternatif URL'si (`htmlAltUrl`) → kurtarılabilir `application/octet-stream` PDF sihirli bayt kontrolü (`isRecoverableOctetStream`) → yerel Scrapling HTTP/TLS (`Fetcher.get`, kuruluysa) → yerel Chrome/Edge (CDP) → 2. kademe (Tier-2) resmî akademik API üstveri/özet yedeği.

Tarayıcı adımı (`fetch-content-browser-gate.ts`) SSRF, alan adı politikası, `HTTP 404`/`410`, yerel geri döngü (`127.0.0.1`/`localhost`/`::1`) gibi kurtarılamaz hatalarda asla çalışmaz. Yalnız şu koşullardan biri sağlandığında tetiklenir:
- `wafReason` tespit edilmesi (ham yanıt, `htmlAltUrl` veya Scrapling çıktısında),
- `PDF extraction failed` veya `Invalid PDF structure` hatası,
- `Blocked by Cloudflare` veya `Client Challenge` hatası,
- Belge benzeri yollarda (`.pdf` uzantısı veya `/download/`, `/article-file/`, `/pdf/`, `/epdf/`, `/bitstream/`, `/fulltext/`, `/full-text/` segmentleri) `HTTP 403`, `406` veya `202` yanıtı.

Haricî bir CAPTCHA çözüm servisi veya token taklidi kullanılmaz; ancak yerel `fetch-web-browser.ts` kodu salt pasif değildir: ekran dışı pencerede doğrulama durumunu yoklar, algılanan `.cf-turnstile` / `challenges.cloudflare.com` widget alanına en çok 5 kez otomatik CDP fare tıklaması (`Input.dispatchMouseEvent`) gönderir ve zaman aşımı içinde `cf-turnstile-response` / duvarın kalkmasını bekler. Çerezler kalıcı profilde saklanır.

Yedek hem **PDF** hem **HTML** kurtarır ve iki indirme yolunu birlikte kullanır:
- **PDF — tarayıcı içi akışlı `fetch()`:** Hedef kökünü (`/`) ısıttıktan sonra `credentials: "include"` ile yanıt gövdesini akış hâlinde okur, ilk 5 baytta `%PDF-` sihirli baytlarını doğrular (uyumsuz veya aşırı büyük akışı erken iptal eder) ve en fazla **256 MiB** sınırına kadar parçalı base64 aktarır. Doğrulama geçildiğinde (`challengePassed`) ilk yol olarak denenir; ayrıca PDF görünümlü yanıtlarda veya Node HTML doğrulama sayfası döndüğünde yedek olarak çalışır.
- **PDF — çerez kapsamlı Node HTTP indirmesi:** Tarayıcıdan alınan çerezler ve `navigator.userAgent` ile `fetchPdfByMagicBytes` çalıştırır (`KATIP_FETCH_BROWSER_MAX_PDF_MB` sınırı, `%PDF-` doğrulaması). Çapraz kaynak (konak/port) ve HTTPS→HTTP yönlendirmelerinde `Cookie` başlığı büyük/küçük harf duyarsız temizlenir. Doğrulama geçilmediğinde ilk yol, tarayıcı içi `fetch()` başarısız olduğunda yedek yoldur.
- **HTML kurtarma:** Çerez kapsamlı Node HTML indirmesi (varsayılan 2 MB sınırı) ve işlenmiş DOM anlık görüntüsü (en fazla 5 MiB UTF-8) karşılaştırılır; 2xx dışı durumlar, ham HTML/Markdown WAF kalıpları ve SSRF ihlalleri (fail-closed, akademik API'ye düşmeden) reddedilir.

| Değişken | Varsayılan | Etki |
| --- | --- | --- |
| `KATIP_FETCH_BROWSER` | `1` | `0` yedeği tamamen kapatır (`NODE_TEST_CONTEXT` altında da kapalıdır) |
| `KATIP_FETCH_BROWSER_HEADLESS` | `0` | `0` = ekran dışı pencere; `1` = `--headless=new` (bazı doğrulama sayfalarında başarısız olabilir) |
| `KATIP_FETCH_BROWSER_PROFILE` | `~/.katip/.state/fetch-browser/profile` | Kalıcı profil dizini (`~` genişletilir; varsayılan `KATIP_HOME` altındadır) |
| `KATIP_FETCH_BROWSER_PORT` | `0` | CDP portu; yalnızca `127.0.0.1` (loopback) üzerine bağlanır. `0`, `9222` ve `1`–`65535` dışı/geçersiz değerler yok sayılır ve rastgele boş bir `127.0.0.1` portu seçilir |
| `KATIP_FETCH_BROWSER_TIMEOUT_MS` | `60000` | Doğrulama/indirme zaman aşımı bütçesi (ms); `5000`–`180000` aralığına kırpılır |
| `KATIP_FETCH_BROWSER_MAX_PDF_MB` | `25` | En büyük PDF boyutu (MB); `1`–`1024` aralığına kırpılır (tarayıcı içi akışlı `fetch()` 256 MiB ile sınırlıdır) |
| `KATIP_CHROME_PATH` | otomatik | SciDB ile ortak Chrome/Edge yolu; `PUPPETEER_EXECUTABLE_PATH` diğer adı da tanınır |
| `KATIP_CHROME_NO_SANDBOX` | `0` | `1` yapılırsa Chrome'a `--no-sandbox` eklenir; **işletim sistemi sandbox korumasını devre dışı bırakır**, yalnızca bunu gerektiren kısıtlı kapsayıcı ortamlarında kullanın |

Başarısızlık veya zaman aşımı durumunda yedek başarı taklidi yapmaz; diğer URL'ler işlenmeye devam eder ve `fetch-web-browser.ts` ilgili URL için HTTP durum kodu eklemeden kesin hata metnini (`details.urlErrors` içinde) döndürür: doğrulama geçilemezse `"Cloudflare doğrulaması tarayıcıda geçilemedi."`, doğrulama sonrası indirme yeniden doğrulama duvarı dönerse `"Cloudflare doğrulaması tarayıcıda geçildi ama indirme yine doğrulama duvarı döndü."`, süre dolarsa `"Tarayıcı isteği zaman aşımına uğradı."` (`"İstek iptal edildi."` haricî iptalde; `"HTTP <durum> döndü."` yalnızca Node HTML isteği 2xx dışı yanıt verdiğinde). Chrome bulunamazsa durum `katip ara durum` ve `katip tani` çıktısındaki durum satırında gösterilir.

Varsayılan ekran dışı pencere konumu (`--window-position=-32000,-32000`) yalnızca Windows'a özgü değildir; `KATIP_FETCH_BROWSER_HEADLESS=0` iken **tüm platformlarda** uygulanır (Windows'ta ayrıca `windowsHide: true` ile başlatılır). Linux'ta pencereli mod için X sunucusu gerekir; `DISPLAY` yoksa Xvfb varsa `/tmp/.X<n>-lock` ve `/tmp/.X11-unix/X<n>` kontrol edilerek `:99` ve üzerinden boş bir ekran **dinamik olarak** seçilir (sabit `:99` değil, erken çıkışta 3 denemeye kadar); Xvfb yoksa kurun veya `KATIP_FETCH_BROWSER_HEADLESS=1` ayarlayın. Profil varsayılan olarak `KATIP_HOME` altında saklanır.

---

## 5. Tanı ve Geliştirici Kontrolleri

```bash
katip durum
katip tani                 # Retraction Watch yerel önbelleği, YAML profiller ve CSL XML bütünlüğü dâhil
katip arastirma liste      # Çalışma alanındaki araştırma koşularını özetler
katip model liste
katip ara durum
```

Kod veya istem değişikliklerinden sonra çalıştırılacak kontroller için [README.md](README.md) ve [AGENTS.md](AGENTS.md) dosyalarına bakın.
