<p align="right">
  <strong>Türkçe</strong> | <a href="README.en.md">English</a>
</p>

<p align="center">
  <img src="assets/banner.jpg" alt="KATIP ana görseli — parlayan turkuaz ve altın yörünge atıf düğümleri üzerinde fırçalanmış altın dolma kalem ucu ve pusula amblemi, yanında koyu terminal penceresi ve doğrulanmış PRISMA akış kartı" width="100%" />
</p>

<h1 align="center">KATIP</h1>

<p align="center">
  <strong><a href="https://github.com/earendil-works/pi">Pi</a> çalışma zamanı üzerinde çalışan, kanıta dayalı açık kaynak yapay zekâ akademik araştırma CLI'ı.</strong><br />
  <strong>38 akademik kaynak</strong>, <strong>gerçek CSL kaynakça ve DOI/halüsinasyon/ISSN doğrulaması</strong>, <strong>çok bölümlü tez çalışma alanı</strong> ve <strong>KAEÜ / YÖK Tez / DergiPark uyumlu Microsoft Word (<code>.docx</code>)</strong> üretimini Türkçe arayüz ve 29 <code>/</code> komutuyla tek terminal ortamında birleştirir.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@hypsunk/katip"><img src="https://img.shields.io/badge/npm-%40hypsunk%2Fkatip-18181b?style=flat-square&logo=npm" alt="npm paketi @hypsunk/katip" /></a>
  <a href="https://github.com/hypsunk/katip/releases/tag/v1.1.1"><img src="https://img.shields.io/badge/s%C3%BCr%C3%BCm-1.1.1-f59e0b?style=flat-square" alt="Sürüm 1.1.1" /></a>
  <a href="https://github.com/hypsunk/katip/actions/workflows/e2e.yml"><img src="https://img.shields.io/github/actions/workflow/status/hypsunk/katip/e2e.yml?branch=main&style=flat-square&label=CI" alt="GitHub Actions CI" /></a>
  <a href=".nvmrc"><img src="https://img.shields.io/badge/node-%3E%3D22.22.0-16a34a?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.22.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/lisans-MIT-64748b?style=flat-square" alt="MIT Lisansı" /></a>
  <a href="https://github.com/earendil-works/pi"><img src="https://img.shields.io/badge/runtime-Pi-2563eb?style=flat-square" alt="Pi çalışma zamanı" /></a>
  <a href="#38-akademik-kaynak"><img src="https://img.shields.io/badge/kaynak-38-0f766e?style=flat-square" alt="38 akademik kaynak" /></a>
  <a href="#komut-referansı"><img src="https://img.shields.io/badge/komut-29%20%2Fslash-334155?style=flat-square" alt="29 slash komutu" /></a>
</p>

<p align="center">
  <a href="#genel-bakış">Genel Bakış</a> ·
  <a href="#v111-yenilikleri">Yenilikler</a> ·
  <a href="#nasıl-çalışır">Nasıl Çalışır?</a> ·
  <a href="#38-akademik-kaynak">Kaynaklar</a> ·
  <a href="#docx-dışa-aktarma-ve-atıf-bütünlüğü">DOCX &amp; CSL</a> ·
  <a href="#kurulum-ve-yapılandırma">Kurulum</a> ·
  <a href="#komut-referansı">Komutlar</a> ·
  <a href="#klavye-kısayolları">Kısayollar</a> ·
  <a href="#sorun-giderme">Sorun Giderme</a> ·
  <a href="#proje-yapısı-ve-geliştirme">Geliştirme</a>
</p>

---

## Genel Bakış

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-hero-light.svg" />
    <img src="assets/katip-hero-dark.svg" alt="38 kaynak, 29 slash komutu, 15 beceri, 3 alt-ajan ve DOCX dışa aktarmayı özetleyen KATIP v1.1.1 mimari kartı" width="100%" />
  </picture>
</p>

---

## v1.1.1 Yenilikleri

Kaynak bağımsızlığı denetimi ve çürütme odaklı inceleme sürümü **v1.1.1**, kanıt paketine kaynak kökeni beyanı ekler ve `reviewer` ajanına ana bulguları çürütme görevi verir:

- **Kaynak bağımsızlığı denetimi (`scripts/lib/research/{evidence,schemas,bundle-builder}.mjs`, `extensions/research-tools/engine/research-engine-schemas.ts`, `.katip/agents/verifier.md`):** `kanit_paketi_kur` artık isteğe bağlı `origins: [{ sourceId, originId, basis }]` listesini kabul eder. Bir iddiayı destekleyen kaynakların tamamı (en az iki kaynak) aynı beyan edilmiş kökene dayanıyorsa motor bloklamayan `W_SINGLE_ORIGIN_SUPPORT` notunu yazar ve aksi hâlde geçen doğrulama hükmü `PASS WITH NOTES` olur; `.verification.md` içinde "Kaynak bağımsızlığı" bölümü kaynak–köken–dayanak tablosunu gösterir. Kökenleri ajan beyan eder, motor tahmin etmez; `origins` verilmediğinde çıktı değişmez.
- **Çürütme odaklı inceleme (`.katip/agents/reviewer.md`):** `reviewer` her ana bulgu için en güçlü alternatif açıklamayı ve sonucu değiştirecek koşulu yazar; belgede ele alınmayan, sonucu maddi olarak etkileyen kanıta dayalı bir alternatif `MAJOR`, `FATAL` ise yalnız mevcut kanıt ana sonucu geçersiz kıldığında verilir (tek başına varsayımsal alternatif yetmez).

## v1.1.0 Yenilikleri

TLA-ts (`0.0.24`) biçimsel doğrulama ve sertleştirme sürümü **v1.1.0**, `src/` altındaki **71/71** TypeScript dosyasının tamamında tespit edilen **23 doğrulanmış ihlalin tamamını** (`#1–#23`) kapatır ve Pi `SettingsManager` kilidiyle uyumlu ortak süreçler-arası kilit/atomik yazma altyapısını getirir:

- **Ortak kilit, atomik yazma ve `.env`/önbellek (`src/config/{file-lock,json-file,env-file}.ts` — `#2–#5`):** Boş `<resolve(targetPath)>.lock` dizini kullanan `withFileLockSync` (`proper-lockfile` uyumlu, ölü-PID `.owner` yan dosyası, reentrancy, Windows `EPERM`/`EACCES`/`EBUSY` retry), `writeFileAtomicallySync` (`openSync("wx")`, `fsyncSync`, POSIX izin koruma, `615 ms` rename retry) ve `updateJsonFileSync` eklendi; `syncGlobalEnvKeys` ve `saveProjectEnv` kilit + CAS doğrulamasıyla korundu, `readValidatedFallbackEnvCached` ham metin karşılaştırmasıyla bayat önbellek ve `source`/`values` uyuşmazlığını kapattı.
- **Yetki, URL, izin listesi ve alt-ajan temizliği (`src/cli.ts`, `src/system/open-url.ts`, `src/pi/{settings-fast,subagents-cleanup}.ts`, `src/model/catalog.ts` — `#1`, `#6`, `#8`, `#14`):** `hasValidModelAfterSetup` ile yetkisiz TTY Pi açılışı engellendi; `sanitizeHttpUrl` kontrol karakterlerini ve `http:`/`https:` dışı şemaları reddeder; `stripThinkingSuffix` düşünme eklerini Pro/allowlist denetiminden önce temizler; `releaseCorruptAllNullSubagentMarkers` `BigIntStats`, `O_NOFOLLOW`, atomik karantina ve `isPidAlive` sonrası tam `verifySnapshot` ile TOCTOU pencerelerini kapattı.
- **JSON ayar yarışları (`src/pi/{ui-settings,web-access,settings}.ts`, `src/search/commands.ts`, `src/model/{models-json,service-tier,evren}.ts`, `src/docx/settings.ts` — `#7`, `#9–#13`, `#15–#17`, `#23`):** `ui-settings`, `web-access` (`0o600`), arama sağlayıcısı RMW, `settings.json`, `subagentDefaults`, kimlik bilgisi CAS, `models.json` (`0o600`), `service-tier`, arka plan Evren yenilemesi (`onlyMissing: true`, `expectedBaseUrl`) ve DOCX ayarları ortak kilitle serileştirildi; kayıp güncelleme ve bozuk JSON yazımları giderildi.
- **Katı DOCX ön-kontrolü ve ZIP sertleştirmesi (`src/commands/docx.ts`, `src/docx/{types,registry,zip-fast}.ts`, `src/docx/plugins/**` — `#18–#22`):** `--on-kontrol --kati` başarısızlığında `.docx`/PNG diske yazılmaz (`preflightStrict`, katı olmayan mod korunur); `zip-fast.ts` kontrol karakterlerini (`0x00–0x1f`, `0x7f`) ve yinelenen fallback girdilerini reddeder, ZIP64 EOCD'ye öncelik verir ve `patchZipEntriesFast` içinde `MAX_ZIP_ENTRIES` (`65.535`) ile birleşik bellek bütçesini uygular.
- **Doğrulama:** `npm run build` (`98` dosya / `1.879,9 KB`), `npm run typecheck` (`0`), `npm run architecture:check` (`571` dosya, `0` ihlal), `node scripts/check-pi-rpc.mjs` (`79` komut), `node scripts/npm-audit.mjs` (`0` açık) ve `npm test` (**`2.001` geçti, `0` hata, `3` atlandı** / `2.004` test, `116` suite).

## v1.0.9 Yenilikleri

Derin denetim, güvenlik sertleştirme ve rastgele (fuzz) test sürümü **v1.0.9**, 24 `HIGH` bulguyu ve 4 yeni deterministik seed'li fuzz paketinin yakaladığı ek hataları kapatır, `npm audit` açıklarını `0`'a indirir ve tam test paketini **1.978/1.981 geçti (`0` hata)** ile geçirir:

- **Araştırma motoru, kanıt ve bütünlük (`research-*.ts`, `batch-*.ts`, `fetch-content-pubmed.ts`, `scidb-browser-guards.ts`, `scripts/lib/research/*.mjs`):** 4 engine aracında `isBlockedCanonicalWrite` (symlink/junction/case ve `*-engine` kök koruması), `before_agent_start` canlı `binding` yenileme, `batch-reconcile`/`batch-scrape` tam `AbortSignal` yayılımı, PubMed `tool_result` auth/domain-policy denetimi, ayrıştırılmış CDP/fetch/download/traversal korumaları (`scidb-browser-guards.ts`), `does_not_address` kanıt doğrulaması, `!item.doi` Retraction Watch + rank downgrade koruması, tek kanonik `inventory-biblio.mjs` integrity enum/rank birliği, IEEE `[N]` ve aralık/kod/fence linter uyumu, sentetik `ref-N`/`arxivId` birleştirme korumaları, `author-identity.mjs` subsumed initial temizliği, `normalize-json.mjs` `Object.hasOwn` güvenliği ve `quick-scan-schema.mjs` `RETRACTED`/`ÇELİŞKİLİ` düzeltmesi.
- **DOCX, ZIP, Türkçe ve akademik DB adaptörleri (`src/docx/**`, `extensions/docx-export/**`, `science-database-*.ts`, `overlay-picker.ts`, `research-inspector.ts`):** Çelişen DOI/PMID/arXiv koruması, TS + Python (`render_dergipark.py`) Türkçe `İ`/`ı` ve NFD `i\u0307` katlaması, KAEÜ `thesisMeta`/`derece`/`kurum` ve bağımsız `## SONUÇ` bölümlemesi, kör-hakem `etikBeyani`/`cikarCatismasi`/`telifFormu`/`konu`/`slug` redaksiyonu, `kaeu.ts`/`dergipark.ts` `integrityReport` + snapshot/restore, `Tablo 4.1` ondalık koruması ve `key: "4.1"`, `computeColumnWidths` tam-toplam dağılımı, `zip-fast.ts` LFH/CD byte eşitliği + 128-bayt CP437 çözümü, `ooxml.ts` XML escaping + self-closing `<w:rPr/>` + yorum maskeleme, DataCite/ERIC/Zenodo implicit-OR ve dengesiz parantez koruması (surrogate filtresiyle), OpenAlex exact/BioC `limit: 100`, DBLP yıl filtresi SPARQL-first + örnekleme bildirimi, PubMed/Europe PMC `<pmc-articleset>` unwrap + 0-bölüm `not_retrieved` ve TUI Öklid modulo `wrapSelectionIndex`.
- **Tedarik zinciri sıfır açık ve arayüz/çekirdek sertleştirmesi (`package.json`, `package-lock.json`, `src/{cli-args,config/env-file,model/catalog}.ts`, `extensions/research-tools/ui/*.ts`):** `overrides` içine `"semver": ">=7.8.6"` ve `"pi-web-access": { "linkedom": "^0.18.15" }` eklenerek (`css-what` `8.1.0`, `ALLOWED_ADVISORIES` boş) `npm audit --omit=dev` **`0` güvenlik açığına** indirildi; `local-links.ts` UNC/control-char/uzantı engeli, `markdown-polish.ts` fence eşleşmesi, `builtin-tool-renderers.ts` aralık/çıkış/Windows `grep` düzeltmeleri, `header.ts` ayırıcı sınırı, `env-file.ts` çok satırlı boşluklu `=` ve enjeksiyon koruması, `catalog.ts` geçişli strict-weak-ordering + `snapshotDate` + GPT standart `terra` önceliği ve `cli-args.ts` `--` sonlandırıcı koruması eklendi.
- **Doğrulama ve fuzz testleri:** 9 faz regresyon testi + 4 deterministik seed'li fuzz paketi (`tests/fuzz-{docx-zip,research-lib,db-engine,ui-core}.test.ts`) eklendi; `npm run build` (`98` dosya / `1.879,9 KB`), `npm run typecheck` (`0`), `npm run architecture:check` (`567` dosya, `0` ihlal), `node scripts/check-pi-rpc.mjs` (`79` komut), `node scripts/npm-audit.mjs` (`0` açık) ve `npm test` (**`1.978` geçti, `0` hata, `3` atlandı** / `1.981` test, `116` suite).

## v1.0.8 Yenilikleri

Kararlı bakım ve CI/CD sertleştirme sürümü **v1.0.8**, Linux `fs-lock` inode-yeniden-kullanım yarış koşulunu giderir, paylaşılan CI koşucularındaki ZIP DEFLATE regresyon zamanlama sınırını kararlılaştırır, `publish-npm.yml` yayın boru hattını sertleştirir ve GitHub Release ile npm sürüm eşitliğini (`v1.0.8` / `@hypsunk/katip@1.0.8`) sağlar:

- **POSIX `fs-lock` dizin tanıtıcısı (fd) sabitleme (`extensions/research-tools/databases/fs-lock.ts`, `tests/fs-lock.test.ts`):** Linux `ext4`/`tmpfs` üzerinde kilit kalp atışı (`runBeat`) sırasında oluşan TOCTOU inode yeniden kullanım yarış koşulu, POSIX platformlarında kilit dizininde `O_RDONLY` `FileHandle` tutulup `nlink > 0n` ve fd tabanlı `utimes` (`futimens`) doğrulamasıyla kapatıldı (Windows yol tabanlı semantiği korunur).
- **ZIP DEFLATE anti-DoS test kararlılığı (`tests/zip-xml-audit-regressions.test.ts`):** Paylaşılan Ubuntu/macOS CI koşucularında 50 MB tampon ayrımı sonrası GC/zamanlama sapmalarına takılan `< 5 ms` sınırı gerçekçi anti-DoS tavanına çekildi; `src/docx/zip-fast.ts` içindeki `ERR_BUFFER_TOO_LARGE` erken kesme garantisi korunur.
- **`publish-npm.yml` idempotency ve `E409` teşhisi (`.github/workflows/publish-npm.yml`):** npm 12+ `npm view ... --json` JSON dizisi çıktısı için sürüm eşleştirme düzeltildi ve npm'in eşzamansız aşamalı yayın penceresinde oluşan `E409` çakışmaları için `$GITHUB_STEP_SUMMARY` teşhis bildirimi eklendi.
- **Sürüm ve yayın eşitliği:** Git etiketi (`v1.0.8`), GitHub Release (`v1.0.8`) ve OIDC Trusted Publishing ile yayımlanan npm paketi (`@hypsunk/katip@1.0.8`) tek sürümde hizalandı.

## v1.0.7 Yenilikleri

Kararlı bakım sürümü **v1.0.7**, SciDB kanalında DDoS-Guard/Turnstile öncesinde oluşan ağ/TLS sıfırlamalarını (`ECONNRESET`) görünür doğrulama penceresine bağlar:

- **Tüm aynalarda `ECONNRESET` → görünür pencere (`extensions/research-tools/databases/science-database-scidb.ts`, `scidb-browser-interactive.ts`):** Ön yoklama veya HTTP turu tüm resmî aynaların DDoS-Guard'a ulaşamadan sıfırlandığını gösterdiğinde KATIP, başsız tarayıcı denemeleri bütçeyi tüketmeden önce kalıcı profilde görünür Chrome penceresini açar; kullanıcı sistem geneli VPN/proxy açıp sayfayı yenileyebilir, gerçek sayfa otomatik algılanınca çerezler yakalanır ve aynı koşu sürer. Manuel CAPTCHA yine asla otomatik çözülmez; pencere bir süreçte bir kez açılır.
- **Batch bütçesi ve hata teşhisi (`batch-reconcile-access.ts`, `batch-reconcile-scidb-budget.ts`):** İnteraktif clearance ek süresi 15 sn'den 90 sn'ye çıkarıldı; Sci-Hub fallback'i 6 sn ile sınırlandı ve her DOI'ye 8 sn'lik Sci-Hub payı eklendi (sıcak DOI 8 → 16 sn, soğuk ilk DOI 280 → 288 sn, aşama bütçesi DOI sayısı × 8 sn; açık bütçeler korunur). Pencere kapanır veya zaman aşımına uğrarsa altyapı hatası `pencere kapatıldı`/`zaman aşımı` nedeniyle raporlanır.
- **Sci-Hub/Sci-Net DOI→PDF yedeği (`science-database-scihub.ts`, `science-database-scidb.ts`):** SciDB DOI çözümünde önce `sci-hub.ru` denenir; `sci-net.xyz` yönlendirmesi izlenir ve sayfadaki PDF iframe'i mutlak HTTPS adresine çözülüp `pdfUrl` olarak döndürülür. PDF yoksa/CAPTCHA gelirse SciDB yolu çalışır. Varsayılan açık; `KATIP_SCIHUB_FALLBACK=0` kapatır, `KATIP_SCIHUB_MIRROR`/`KATIP_SCIHUB_MIRRORS` ayna seçimini yönetir.
- **Belge ve doğrulama (`README.md`, `README.en.md`, `REHBER-TR.md`, `.env.example`, `tests/science-database-scihub.test.ts`, `tests/scidb-interactive-clearance.test.ts`):** Ağ sıfırlamasında pencere, VPN/proxy yönlendirmesi, `ERR_CONNECTION_RESET` ve Sci-Hub yedeği belgelendi; 7 Sci-Hub + 4 bütçe + 3 pencere regresyon testi eklendi (`npm run typecheck` 0 hata; Sci-Hub 7/7; bütçe 4/4; SciDB/interactive 9/9; SciDB + reconcile 104/104; toplam 115/115; canlı `sci-hub.ru` → `sci-net.xyz` çözümü ~1,2 sn).

## v1.0.6 Yenilikleri

Kararlı bakım, tedarik zinciri sertleştirme ve derin 4 kulvarlı denetim sürümü **v1.0.6**, Pi `1.8.0` yükseltmesiyle tüm yerel güvenlik açıklarını sıfırlar, copyleft/bakımsız bağımlılıkları saf MIT / `node:fs` uygulamalarıyla değiştirir ve CSL, ZIP/OOXML, dosya kilidi ile Pi `1.8.0` kataloğundaki P0/P1/P2 bulgularını kapatır:

- **Pi `1.8.0`, sıfır CVE bağımlılık güncellemesi ve fail-closed denetim (`package.json`, `package-lock.json`, `scripts/npm-audit.mjs`):** `@earendil-works/pi-*` (`1.4.0 → 1.8.0`), `fast-xml-parser` (`5.12.1`), `undici` (`^8.14.1`), `docx` (`^9.16.2`), `yaml` (`2.9.1`), `@clack/prompts` (`^1.9.0`), `pi-subagents` (`0.90.0`), `pi-web-access` (`0.48.0`) ve kilit dosyası tazelendi (`overrides.minimatch >=11.0.10`); eski Pi `1.4.0` `undici` istisnası kaldırıldı ve `scripts/npm-audit.mjs` doğrudan `npm-cli.js` çağrısı (`DEP0190` yok, 16 MiB tampon) ile fail-closed duruma getirildi (**`0` yerel CVE**, yayımlanan alt akış grafiğinde **`0` Kritik/Yüksek/Orta**).
- **Sıfır copyleft çalışma zamanı, saf JS MIT CSL ve sertleştirilmiş ZIP/OOXML (`src/docx/{zip-fast,ooxml}.ts`, `scripts/lib/research/csl-{formatter,renderers,utils}.mjs`, `science-database-dergipark.ts`):** `jszip` sıfır bağımlılıklı MIT `fflate` (`^0.8.4`) yedeğiyle değiştirildi ve girdi düzeyinde ZIP64, sınırlı yerel `node:zlib` inflate bomb koruması, LFH şifreli bayrak / EOCD / prototip güvenliği, ECMA-376 boş `<w:updateFields/>` + `w:val="on"` ve DergiPark OAI `htmlEntities` desteği eklendi. `@citation-js/*` ve `citeproc` (`CPAL/AGPL`) kaldırılarak APA 7, İSNAD 2, IEEE, numeric ve Vancouver için doğrusal `O(n)` HTML temizleyicili, Türkçe harf/kimlik katlamalı (`İ`/`I`), editör/çevirmen/durum yayılımlı, İSNAD çevrimiçi-ilk `(YYYY)`, APA 7 küme ayrıştırma, Pandoc `[-@key]` ve `render-scrape` `2024a`/`2024b` düzeltmeli saf JavaScript MIT CSL biçimlendirici eklendi (**`3 → 0` copyleft/izin-dışı lisans**, doğrudan çalışma zamanı bağımlılığı **`13 → 10`**).
- **Saf `node:fs` atomik dosya kilidi (`extensions/research-tools/databases/fs-lock.ts`):** 5+ yıldır bakımsız `proper-lockfile` (`@types/proper-lockfile` dâhil) kaldırılarak atomik `mkdir` + `.recover` bayat kilit kurtarma, salt-okunur `ino` benimseme koruması, `onCompromised` yalıtımı, `EBUSY`/`EPERM` dürüstlüğü, monotonik saat sapması yedeği, `unref()` kalp atışı, `AbortSignal` iptali ve eşzamanlı `release()` yarış güvenliği sunan saf `node:fs` kilidiyle değiştirildi.
- **Pi `1.8.0` katalog, Pro izin listesi, web arama sağlayıcıları ve TUI uyumu (`src/model/catalog.ts`, `src/pi/{settings-fast,web-access}.ts`, `extensions/research-tools/ui/overlay-picker.ts`):** `google` / `google-vertex` Gemini ailesi önceliği (`deep-research-max-preview` üstünde), açık ağırlıklı `pro` modelleri (`kimi-k3.1-pro`, `mimo-v2.6-pro`, `deepseek-v4-pro-0813`) için eşzamanlı izin listesi, Pi `1.8.0` öneri tablosu (`opencode-go`, `minimax-cn`, `zai`, `xai`, `moonshotai`, `sol > astra > cyber`, `42/42` sağlayıcı etiketi, `qwen-token-plan-individual-cn` hızlı yol), `pi-web-access@0.48.0` 8 yeni web arama sağlayıcısı (`cloudflare`, `searchapi`, `outcrawl`, `sofya`, `cloro`, `autom`, `specstream`, `tabstack`), `overlay-picker` odak yenilemesi ve Pi `1.6+` `Component.render(): readonly string[]` / `pi-schema` sözleşmeleri hizalandı.
- **Doğrulama anlık görüntüsü:** `1.861` geçti / `0` hata / `3` atlandı (`1.864` test / `110` suite), `549` kaynak dosyası (`0` mimari ihlal), `79` Pi RPC komutu (`stderr` boş), `0` audit açığı.

Tüm sürüm geçmişi için [RELEASES.md](RELEASES.md) dosyasına bakın.

---

## Nasıl Çalışır?

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-pipeline-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-pipeline-light.svg" />
    <img src="assets/katip-pipeline-dark.svg" alt="KATIP uçtan uca araştırma, doğrulama ve yayın hattı diyagramı" width="100%" />
  </picture>
</p>

KATIP, [Pi kodlama ajanını](https://github.com/earendil-works/pi) deterministik araştırma motoruyla sarmalar (doğrulama ve dışa aktarma motoru kendi başına model çağırmaz):

1. **Çok kanallı keşif ve tekilleştirme** — 38 kayıtlı akademik kaynak (20 varsayılan konu kanalı) üzerinden paralel Türkçe + İngilizce tarama yürütür, makinece denetlenebilir makbuzlar yazar (`outputs/.drafts/.katip-receipts.jsonl` ve `channel-ledger.jsonl`), DOI/arXiv/ORCID/Zenodo kavram-DOI kayıtlarını uzlaştırır ve getirme sonrası `yearFrom`/`yearTo` süzgeci uygular.
2. **Aşama kapılı kanıt ve 3 uzman alt-ajan** — Paketle gelen 3 Pi alt-ajanını (`.katip/agents/*.md`) yönetir: `researcher` (paralel kanıt toplama + `gorev=kimlik-erisim-uzlastir`), `verifier` (birebir pasaj konumlandırma, URL yeniden getirme, DOI/geri çekme kontrolü, `.claims.validated.json`) ve `reviewer` (karşıt görüşlü `FATAL`/`MAJOR`/`MINOR` denetimi). Sentez yazımı her zaman ana ajanda kalır.
3. **Deterministik üretim, kaynak kökeni ve linter** — Yapılandırılmış `synthesis` veya yardımcı belge JSON yüklerini denetlenmiş Markdown'a, `.provenance.md` yan dosyalarına, `.verification.md` raporlarına ve tekilleştirilmiş `outputs/.library/references.json` kütüphanesine dönüştürür; atıf sınırlarını, başlık yapısını ve yer tutucu temizliğini denetler (`output-linter.mjs`).
4. **Yayına hazır DOCX ve CSL çıktısı** — Doğrudan **KAEÜ Tez** (`kaeu`), **YÖK Tez** (`yok-tez`) ve **DergiPark / TR Dizin** (`dergipark`) Word belgeleri üretir; gerçek CSL stilleri, Word `SEQ`/`REF` çapraz referansları, PRISMA 2020 şemaları, ön kontrol (`--on-kontrol`), kör hakem temizliği (`--kor-hakem`) ve katı bütünlük kapısı (`--dogrula --kati`) sunar.

---

## 38 Akademik Kaynak

Her olgusal iddia `katip_science_database_search`, `katip_kesif_yurut` (`domainHint: "auto"` yönlendirmeli 20 varsayılan konu kanalı) veya etkileşimli `/arama` üzerinden gerçek akademik API'lerden gelir — model belleğinden kaynak uydurulmaz.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-sources-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-sources-light.svg" />
    <img src="assets/katip-sources-dark.svg" alt="KATIP 38 akademik kaynak ekosistemi ve atıf doğrulama katmanı" width="100%" />
  </picture>
</p>

| Kategori | Sayı | Kayıtlı Kanallar |
| :--- | :---: | :--- |
| **Çekirdek Bibliyografik Dizinler** | 3 | `semanticscholar`, `openalex`, `crossref` |
| **Biyomedikal ve Klinik** | 4 | `pubmed`, `europepmc`, `bioc` *(OA tam metin JSON/XML)*, `clinicaltrials` |
| **Ön Baskı Sunucuları** | 7 | `arxiv`, `biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv` |
| **Türkçe Ulusal Arşivler** | 4 | `trdizin` *(temiz `authorAffiliations`)*, `yoktez`, `dergipark`, `harman` *(ULAKBİM)* |
| **Açık Erişim, Veri ve Depolar** | 7 | `doaj`, `core` *(v3)*, `openaire`, `datacite`, `osf`, `zenodo`, `iascholar` *(Internet Archive / Fatcat v2)* |
| **Alan ve Akademik Graf** | 5 | `dblp` *(CS)*, `eric` *(Eğitim)*, `lens` *(patent/ORCID)*, `dimensions` *(RCR/FCR DOI metrikleri; konu araması anahtarla)*, `orcid` |
| **Erişim ve Tam Metin Çözücüler** | 2 | `unpaywall` *(DOI + `UNPAYWALL_EMAIL`)*, `scidb` *(DOI, isteğe bağlı kapalı erişim PDF yedeği — ön baskı kanalı değil, paralel ayna yoklaması)* |
| **Doğrulama, Atıf ve Birleştirme** | 6 | `citations` *(cümle bağlamı)*, `cited_by` *(4 kaynaklı ileri atıf)*, `opencitations`, `integrity` *(Crossref + DataCite + OpenAlex + Retraction Watch)*, `journal_check` *(ISSN sağlama ve durum)*, `merge` *(ön baskı↔yayın + ORCID tekilleştirme)* |

> Kanalların çoğu **hiçbir API anahtarı olmadan** çalışır (`trdizin`, `dergipark`, `yoktez`, `harman`, `arxiv`, `biorxiv`, `medrxiv`, `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv`, `europepmc`, `doaj`, `bioc`, `clinicaltrials`, `dblp`, `eric`, `iascholar`, `orcid`, `cited_by`, `journal_check`).

---

## DOCX Dışa Aktarma ve Atıf Bütünlüğü

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-docx-csl-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-docx-csl-light.svg" />
    <img src="assets/katip-docx-csl-dark.svg" alt="Çevrimdışı CSL atıf stilleriyle KATIP KAEÜ Tez, YÖK Tez ve DergiPark DOCX stüdyosu" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Üç Bağımsız DOCX Eklentisi (<code>docx-export</code>)</h4>
      <ul>
        <li><strong><code>kaeu</code> (varsayılan):</strong> Birinci sınıf Kırşehir Ahi Evran Üniversitesi Tez Yazım Kılavuzu düzeni (A4 30/25 mm, Times New Roman 12 pt, 1,5 satır, Romen ön kısım, Arapça ana metin, üç çizgili numaralı tablolar, Vancouver kaynakça). Saf Node.js.</li>
        <li><strong><code>yok-tez</code>:</strong> <strong>5 yerleşik üniversite YAML profili</strong> (<code>kaeu</code>, <code>yok-varsayilan</code>, <code>itu</code>, <code>odtu</code>, <code>hacettepe</code>) ve özel çalışma alanı <code>.yaml</code>/<code>.json</code> profilleriyle genel YÖK Tez üreticisi; tez kapak kurumsallaştırma ve canlı bütünlük rozetleri. Saf Node.js.</li>
        <li><strong><code>dergipark</code>:</strong> Dinamik derleme türü başlık şeritleri, kör hakemlik temizliği (<code>--kor-hakem</code>) ve gömülü PRISMA 2020 PNG grafikleriyle TR Dizin / DergiPark makale üreticisi (<code>python-docx</code>, <code>lxml</code>, <code>matplotlib</code>).</li>
      </ul>
      <sub><code>both</code> ve <code>all</code> her eklenti için ayrı bağımsız <code>.docx</code> dosyaları üretir — biçimler asla tek belgede birleştirilmez.</sub>
    </td>
    <td width="50%" valign="top">
      <h4>Çevrimdışı CSL ve Halüsinasyon / Bütünlük Kapıları</h4>
      <ul>
        <li><strong>Ortak referans kütüphanesi:</strong> BibTeX ve CSL-JSON içe aktarma, DOI/arXiv/Zenodo/URL tekilleştirme ve sayfa konumlarını koruyan (<code>[@key, s. 438]</code>) <code>[@citekey]</code> çözümlemeli <code>outputs/.library/references.json</code>.</li>
        <li><strong>5 çevrimdışı CSL stili (<code>tr-TR</code> / <code>en-US</code>):</strong> <code>apa</code> (APA 7; tezlerde <code>[Doktora Tezi, Üniversite]</code>), <code>isnad</code> (İSNAD), <code>ieee</code>, <code>vancouver</code> ve <code>numeric</code>.</li>
        <li><strong>Çoklu kayıt bütünlük kapısı:</strong> Crossref (429/502/503/504 geri çekilmeli) → DataCite → OpenAlex → isteğe bağlı yerel Retraction Watch CSV; geri çekilmiş yayınları, endişe bildirimlerini, düzeltmeleri, çift dilli TR/EN uyumlu DOI üstveri uyuşmazlıklarını, DOI'siz halüsinasyon şüphesini ve dergi/ISSN sorunlarını tespit eder.</li>
        <li><strong>Çok bölümlü tez çalışma alanı:</strong> <code>/oneri</code> ve <code>/literatur</code> çıktılarından tohum aktaran, küresel kaynakçayı tekilleştiren, çapraz referans tutarlılığını ve profili baştan doğrulayan <code>outputs/.tez/&lt;slug&gt;/</code>.</li>
      </ul>
    </td>
  </tr>
</table>

> Ayrıntılı DOCX, YAML profili, `SEQ`/`REF`, `--on-kontrol`, `--kor-hakem` ve `--dogrula` kılavuzu için [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) dosyasına bakın.

---

## Kurulum ve Yapılandırma

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-onboarding-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-onboarding-light.svg" />
    <img src="assets/katip-onboarding-dark.svg" alt="KATIP 3 adımda hızlı başlangıç diyagramı: Kur, Yapılandır, Araştır" width="100%" />
  </picture>
</p>

### Yöntem 1 — npm ile Global Kurulum *(Önerilen)*

```bash
npm install -g @hypsunk/katip
katip
```

### Gereksinimler

| Bileşen | Durum | Açıklama |
| :--- | :---: | :--- |
| **Node.js `>=22.22.0`** | **Zorunlu** | [.nvmrc](.nvmrc) ile sabitlenen önerilen sürüm: **`24.21.0`** (`24.x`). |
| **Git Bash** *(Git for Windows)* | **Yalnızca Windows** | Pi kabuk araçları için [Git for Windows](https://git-scm.com/downloads/win) gerekir. |
| **Python 3** (`python-docx`, `lxml`, `matplotlib`) | *İsteğe bağlı* | **Yalnızca** `dergipark` DOCX eklentisi ve PRISMA 2020 PNG şeması için gerekir (`pip install python-docx lxml matplotlib`). |

> [!TIP]
> **`kaeu` (varsayılan) ve `yok-tez` DOCX dışa aktarma tamamen saf Node.js ile çalışır** — Python, Pandoc, LibreOffice veya LaTeX gerekmez.

### İlk Kurulum Sihirbazı ve Ortam Tanısı

İlk açılışta `katip` **7 bölümlü kurulum sihirbazını** otomatik başlatır (model sağlayıcıları, araştırma erişimi, alphaXiv, paketler, önizleme bağımlılıkları, DOCX dışa aktarma ve görünüm/animasyon). İstediğiniz zaman yeniden çalıştırabilirsiniz:

```bash
katip kurulum           # 7 bölümlü etkileşimli kurulum sihirbazı
katip kurulum docx      # DOCX biçimi, üniversite profili, atıf stili ve otomatik üretim ayarları
katip kurulum onizleme  # İsteğe bağlı önizleme bağımlılıklarını denetle veya kur
katip durum             # Etkin kurulum, model ve sağlayıcı özeti
katip tani              # Ortam tanısı, Retraction Watch önbelleği, 5/5 YAML profili ve CSL XML
katip docx durum        # Etkin DOCX profili, stili ve KAEÜ / YÖK Tez / DergiPark motor durumu
```

### Hızlı Başlangıç Örnekleri

```bash
# 20 kanalda hızlı tarama, 3–6 tam metin okuma ve Türkçe sentez
katip arastir "eğitimde üretken yapay zekâ değerlendirme yöntemleri"

# Sistemli literatür taraması (PRISMA 2020 + RoB2 + GRADE + otomatik DOCX)
katip literatur "klinik karar destek sistemlerinde büyük dil modelleri kip:sistemli"

# BibTeX/CSL-JSON içe aktarma, [@citekey] çözümleme ve katı DOI bütünlük denetimi
katip kaynak ice-aktar kaynaklar.bib
katip kaynak coz outputs/rapor.md --stil isnad --dil tr-TR
katip kaynak dogrula --kati

# Öneri ve literatür çıktılarından çok bölümlü tez başlatma ve birleştirme
katip tez baslat ornek-tez --baslik "Tez Başlığı" --profil kaeu --stil vancouver --oneri ornek-oneri --literatur ornek-lit
katip tez birlestir ornek-tez --dogrula

# Ön kontrollü KAEÜ Tez veya kör hakem DergiPark DOCX dışa aktarma
katip docx uret ornek-tez --tez --bicim kaeu --on-kontrol --dogrula
katip docx uret ornek-lit --bicim dergipark --on-kontrol --kor-hakem --dogrula
```

<details>
  <summary><strong>Yöntem 2 — GitHub Kaynağından Kurulum / Platform Betikleri / Windows <code>baslat.bat</code></strong></summary>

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
  - **Windows (ayrı pencerede başlatma):** `baslat.bat` (son oturum için `baslat.bat devam`)
  - **macOS / Linux (kabuk kurulum betiği):** `sh scripts/install/install.sh`
  - **Global bağlantı olmadan doğrudan çalıştırma:** `npm run dev -- yardim` veya `node bin/katip.js yardim`
</details>

<details>
  <summary><strong>Ortam Değişkenleri (<code>.env</code>) Öncelik Sırası ve İsteğe Bağlı API Anahtarları</strong></summary>

  <br />

  Yapılandırma katı öncelik sırasıyla yüklenir:

  ```text
  kabuk ortamı (shell)  >  çalışma dizini (.env)  >  genel ~/.katip/.env
  ```

  | Değişken | Amaç |
  | :--- | :--- |
  | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY` | Bulut LLM sağlayıcıları (ayrıca yerel/özel ağ geçitleri: Evren, Magpie, LM Studio, LiteLLM, Ollama) |
  | `UNPAYWALL_EMAIL` | `source: "unpaywall"` DOI açık erişim çözümü için gerekir (çıktılara/köken dosyasına yazılmaz) |
  | `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `CORE_API_KEY`, `NCBI_API_KEY`, `CROSSREF_MAILTO`, `DATACITE_MAILTO` | Ana akademik dizinlerde daha yüksek hız sınırı ve polite pool erişimi |
  | `LENS_API_KEY`, `DIMENSIONS_API_KEY`, `HF_TOKEN` | Lens patent araması, Dimensions DSL v2 konu araması ve kapalı Hugging Face veri kümeleri için isteğe bağlı anahtarlar |
  | `OPENAIRE_API_TOKEN`, `ZENODO_TOKEN`, `OSF_TOKEN`, `OPENCITATIONS_TOKEN` | Daha yüksek sayfa tavanı ve hız sınırı için isteğe bağlı taşıyıcı belirteçler |
  | `KATIP_SKIP_SCIDB=1`, `ANNAS_ARCHIVE_MIRROR`, `ANNAS_ARCHIVE_COOKIE`, `KATIP_SCIDB_BROWSER=0`, `KATIP_SCIHUB_FALLBACK=0` | İsteğe bağlı kapalı erişim PDF yedeği (`scidb`) kontrolleri: aşamayı atlama, ayna sabitleme, kullanıcı çerezi (`node scripts/scidb-cookie.mjs`) ve varsayılan açık tarayıcı yedeği (`KATIP_SCIDB_BROWSER=0` kapatır; `ECONNRESET` ve kendiliğinden geçen JS challenge gezinmelerini yeniden dener, elle DDoS-Guard doğrulamasında veya tüm aynalarda `ECONNRESET` sıfırlamasında kalıcı profilde görünür Chrome penceresi açıp doğrulama bitince aynı çalışmaya devam eder — `KATIP_SCIDB_INTERACTIVE=0` kapatır; yedek olarak bir kez `npm run scidb:clearance`, CAPTCHA asla otomatik çözülmez). Sci-Hub/Sci-Net yedeği varsayılan açıktır (`KATIP_SCIHUB_FALLBACK=0` kapatır): DOI önce `sci-hub.ru` → `sci-net.xyz` üzerinden çözülür, bulunamazsa SciDB yolu çalışır. |
  | `KATIP_RETRACTION_WATCH=1` | İsteğe bağlı yerel Retraction Watch CSV indirme/önbellekleme (~67 MB, 7 gün TTL, `~/.katip/cache/`) |
  | `KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE`, `KATIP_DOCX_LOCALE` | `~/.katip/agent/settings.json` içindeki varsayılan DOCX ayarlarını geçersiz kılar |
  | `KATIP_HOME`, `NO_COLOR`, `KATIP_NO_SPLASH`, `KATIP_NO_ANIM` | Veri dizini ve terminal arayüz davranışı geçersiz kılmaları |

  > Telemetri her zaman kapalıdır (`PI_TELEMETRY=0`). Tam şablon için [.env.example](.env.example) dosyasına bakın.
</details>

### Güncelleme ve Kaldırma

**Güncelleme:**
```bash
# Global npm kurulumu
npm install -g @hypsunk/katip@latest

# İsteğe bağlı kurulu Pi paketleri
katip guncelle

# Klonlanmış GitHub deposundan
git pull && npm install && npm run build
```

**Kaldırma:**
```bash
npm uninstall -g @hypsunk/katip
# İsteğe bağlı: yerel yapılandırma, oturum ve önbellekleri temizleyin
rm -rf ~/.katip        # PowerShell: Remove-Item -Recurse -Force "$env:USERPROFILE\.katip"
```

---

## Komut Referansı

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/katip-tui-showcase-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/katip-tui-showcase-light.svg" />
    <img src="assets/katip-tui-showcase-dark.svg" alt="KATIP etkileşimli TUI komut rehberi ve 3 uzman alt-ajan mimarisi (researcher, reviewer, verifier)" width="100%" />
  </picture>
</p>

### Üst Düzey Terminal Komutları

| Komut | Açıklama |
| :--- | :--- |
| `katip` / `katip sohbet [istem]` | Etkileşimli araştırma oturumu başlatır (`-c`/`--continue` son oturumu sürdürür; `-r`/`--resume` listeden seçer) |
| `katip yardim [--tumu]` | Kademeli CLI yardımını gösterir; `--tumu` ile `katip gunluk`, `alpha` ve motor alt komutları dâhil tam kataloğu listeler |
| `katip kurulum [docx\|onizleme]` | 7 bölümlü kurulum sihirbazını çalıştırır (model sağlayıcıları, araştırma erişimi, alphaXiv, paketler, önizleme, DOCX dışa aktarma, görünüm/animasyon) |
| `katip tani` / `katip durum` | Ortam tanısını (Retraction Watch önbelleği, 5 YAML profili, CSL XML, Python/önizleme) çalıştırır veya kurulum özetini gösterir |
| `katip model <liste\|giris\|cikis\|sec\|katman\|yardim>` | Sağlayıcı kimlik bilgilerini (OAuth / API anahtarı), varsayılan araştırma modelini ve hizmet katmanını yönetir |
| `katip arastirma <liste\|durum\|kontrol\|kanal_durum\|kanit\|asama\|revize\|teslim>` | Deterministik aşama kapılı araştırma motoru CLI'ı (model çağırmaz): koşu/makbuz/özet denetimi, aşama commit, revizyon ve teslim + isteğe bağlı DOCX |
| `katip kaynak <ice-aktar\|liste\|coz\|dogrula>` | `outputs/.library/references.json` kütüphanesini yönetir, `[@citekey]` atıflarını çevrimdışı CSL (`apa`, `isnad`, `ieee`, `numeric`, `vancouver`) ile çözer ve DOI/halüsinasyon/ISSN doğrulaması yapar |
| `katip tez <baslat\|birlestir\|durum>` | `outputs/.tez/<slug>/` altında çok bölümlü tez oluşturur (`--oneri`/`--literatur` tohum aktarımı, baştan `--profil` doğrulaması), inceler ve birleştirir |
| `katip docx <durum\|profiller\|ayarla\|uret>` | Yerleşik veya özel YAML profilleriyle `kaeu` (varsayılan), `yok-tez`, `dergipark`, `both` veya `all` `.docx` üretir (`--rapor`, `--tez`, `--on-kontrol`, `--kor-hakem`, `--dogrula`, `--kati`) |
| `katip ara <durum\|ayarla\|temizle>` | Pi web arama sağlayıcısını ve anahtarlarını yönetir |
| `katip paketler <liste\|kur\|kaldir>` | Temel ve isteğe bağlı Pi paketlerini listeler, kurar veya kaldırır |
| `katip guncelle [paket]` | Kurulu isteğe bağlı Pi paketlerini günceller |
| `katip alpha <login\|logout\|status\|search\|get\|ask\|code\|annotate>` | Birlikte gelen alphaXiv CLI'ına aktarır |

### 15 Araştırma ve Yazım İş Akışı `/` Komutu

Oturum içinde `/<komut>`, terminalden doğrudan `katip <komut>` olarak kullanılabilir:

| İş Akışı | Çıktı Yolu | Amaç |
| :--- | :--- | :--- |
| `/arastir <konu>` | `outputs/<slug>-hizli.md` | 20 kanalda hızlı tarama, deterministik sıralama, 3–6 tam metin okuma, matris ve sentez |
| `/derinarastir <konu>` | `outputs/<slug>.md` | Çok turlu paralel araştırma (`researcher`, `verifier`, `reviewer`), kaynak kökeni ve otomatik DOCX |
| `/literatur <konu> [kip:...]` | `outputs/<slug>.md` | 6 kipli literatür taraması (`konu`, `hizli`, `kapsam`, `sistemli`, `kulliyat`, `guncelle`); PRISMA 2020, RoB2 ve GRADE kapıları |
| `/oneri <konu>` | `outputs/<slug>-oneri.md` | Etik Kurul ve KVKK kontrol listeli 11 bölümlü tez/araştırma önerisi (`/tez` alanına tohum aktarılabilir) |
| `/tez <konu-veya-slug>` | `outputs/.tez/<slug>/` | Çok bölümlü tez çalışma alanı ve yazımı; deterministik `/tez panel\|baslat\|durum\|birlestir\|yardim` destekli |
| `/scrape <konu>` | `outputs/<slug>-scrape.*` | Çok kanallı keşif + toplu DOI matrisi ile Markdown, `.bib`, `.json` (CSL-JSON) ve `.csv` dışa aktarımı |
| `/incele <belge>` | `outputs/<slug>-review.md` | `FATAL`/`MAJOR`/`MINOR` bulguları ve düzeltme planıyla yapılandırılmış eleştirel inceleme |
| `/denetle <makale-veya-depo>` | `outputs/<slug>-audit.md` | Kısıtlı yerel `read` makbuzları ve `.claims.validated.json` ile makale–kod iddia denetimi |
| `/tekrarla <makale>` | `outputs/<slug>-reproduction.md` | Tekrarlama planı (`outputs/.plans/<slug>-reproduction-plan.md`) ve onaylı ortamda yürütme |
| `/tarif <gorev-veya-makale>` | `outputs/<slug>-recipe.md` | Hugging Face veri kümesi şema doğrulamalı, kanıt destekli ML eğitim tarifi sıralaması |
| `/karsilastir <konu>` | `outputs/<slug>-comparison.md` | Çok kaynaklı karşılaştırma matrisi (uzlaşı, ayrışma, güven düzeyi, Mermaid diyagramları) |
| `/taslak <konu>` | `papers/<slug>.md` | Çalışma alanı kanıtları, notlar ve deney günlüklerinden akademik makale taslağı |
| `/deney <fikir>` | `autoresearch.jsonl` | `baseline`/`keep`/`discard`/`crash` ölçüt farklarını kaydeden yineleme sınırlı deney döngüsü |
| `/ozetle <kaynak>` | `outputs/<slug>-summary.md` | Pencereli makale/PDF/arXiv-HTML özetleyici (`--window-size`, `--overlap`, kademeli okuma) |
| `/gunluk [konu-veya-not]` | `notes/session-logs/*.md` | Bulguları, açık soruları ve sonraki komutları saklayan kalıcı oturum günlüğü |

<details>
  <summary><strong>14 Oturum İçi Uzantı <code>/</code> Komutu, Birinci Sınıf Pi Araçları ve Sık Kullanılan Bayraklar</strong></summary>

  <br />

  | Uzantı Komutu | Amaç |
  | :--- | :--- |
  | `/yardim [--tumu]` | Gruplu etkileşimli komut seçiciyi açar (`--tumu` gizli Pi/takma ad komutlarını da gösterir) |
  | `/kisayollar` | Türkçe klavye kısayolları kartını gösterir |
  | `/oturum-ozeti` | Oturum çıktılarını, araç sayılarını, canlı giriş/çıkış/`cacheRead`/`cacheWrite` jetonlarını ve maliyeti gösterir |
  | `/baslat` | Araştırma çalışma alanı için `AGENTS.md` ve oturum günlüğü klasörlerini hazırlar |
  | `/ciktilar` | Yerleşik önizleme, sistemde açma ve bağlama duyarlı devir eylemleriyle çıktı gezgini |
  | `/sonraki [1-5\|kapat]` | Deterministik Sonraki Adımlar çubuğu önerilerini çalıştırır veya kapatır (`Alt+1..5`) |
  | `/hizmet-katmani` | Model sağlayıcısının hizmet katmanı tercihini gösterir veya değiştirir |
  | `/araclar [filtre]` | Kayıtlı tüm araştırma araçlarını listeler ve inceler (15 KATIP `[eklenti]` + 7 harici araç) |
  | `/kurulum` | Çalışan oturum içinden etkileşimli yapılandırma akışını açar |
  | `/arama [kaynak] [--sayfa <no>] [--oku <n>] [--kaydet] [sorgu]` | 38 kaynaklı sayfalı arama ve çoklu seçimle `references.json` kaydı |
  | `/arastirma [panel] \| <liste\|durum\|kontrol\|kanal_durum> [slug]` | Modelsiz araştırma koşusu ve makbuz denetçi paneli |
  | `/kaynak [panel] \| <liste\|ice-aktar\|coz\|dogrula> ...` | İki sütunlu kütüphane gezgini ve modelsiz CSL/DOI doğrulayıcı |
  | `/docx <slug\|ayar> ...` | Canlı DOCX dışa aktarma (5 stilli atıf önizlemesi ve 12 çıktı türünün otomatik keşfi) |
  | `/docx-ayar [...]` | `/docx ayar` komutunun geriye dönük takma adı (varsayılan `/` tamamlamasında gizli) |

  - **Birinci sınıf Pi araçları (15 KATIP `[eklenti]` aracı):** `katip_science_database_search`, `katip_kesif_yurut`, `katip_kimlik_uzlastir`, `katip_kaynak_tara`, `katip_arastirma`, `katip_kaynak`, `katip_tez`, `katip_docx_kaeu`, `katip_docx_yok_tez`, `katip_docx_dergipark`, `hf_dataset_info`, `hf_repo_files`, `hf_repo_read_file`, `alpha_annotate_paper`, `alpha_list_annotations` — ayrıca `subagent` (`researcher`, `reviewer`, `verifier`), `web_search`, `fetch_content`, `get_search_content`, `document_parse`, `document_search`, `document_screenshot`.
  - **Sık kullanılan CLI bayrakları:** `--model <saglayici/model>`, `--thinking <off|minimal|low|medium|high|xhigh|max>`, `--devam <slug>`, `--export <oturum.jsonl> [cikti.html]`, `--cwd <yol>`, `--tui-mode <fullscreen|regular>`, `--no-splash`, `--no-anim`, `-p` / `--prompt "<metin>"`, `-c` / `--continue`, `-r` / `--resume`.
</details>

---

## Klavye Kısayolları

Etkileşimli KATIP TUI içinde geçerlidir (istediğiniz zaman `/kisayollar` yazın). macOS'ta `Alt` yerine `Option` (`⌥`) kullanın.

| Kısayol | Kategori | İşlem |
| :---: | :--- | :--- |
| `Alt+1` – `Alt+5` | Hızlı Erişim | **Sonraki Adımlar** çubuğundan 1–5 numaralı adımı çalıştırır (`/sonraki`) |
| `Alt+H` | Hızlı Erişim | `/yardim` komut rehberini düzenleyiciye yerleştirir |
| `Alt+O` | Hızlı Erişim | `/ciktilar` eylem merkezini düzenleyiciye yerleştirir |
| `Alt+R` | Hızlı Erişim | `/arastirma` denetçi panelini düzenleyiciye yerleştirir |
| `Alt+K` | Hızlı Erişim | `/kaynak` referans kütüphanesi panelini düzenleyiciye yerleştirir |
| `Alt+Enter` / `Ctrl+J` | Düzenleyici | İstem düzenleyicisinde yeni satır ekler |
| `Shift+Enter` | Düzenleyici | Ajan çalışırken takip mesajını sıraya alır |
| `Tab` | Düzenleyici | Slash komutu, kip, bayrak, slug veya dosya adını tamamlar |
| `Enter` / `Esc` | Düzenleyici | İstemi gönderir / seçimi onaylar · Çalışan işlemi durdurur veya pencereyi kapatır |
| `Ctrl+O` / `Ctrl+T` | Görünüm | Araç/rapor kartlarını açar-daraltır · Model düşünme sürecini gösterir-gizler |

---

## Sorun Giderme

<details>
  <summary><strong>Node.js sürüm uyumsuzluğu (<code>Node &gt;= 22.22.0</code> gerekir)</strong></summary>

  KATIP **Node.js `>=22.22.0`** (ESM / `NodeNext`) gerektirir. Önerilen LTS sürümü [.nvmrc](.nvmrc) içinde sabitlenmiştir (`24.21.0`). `node -v` ile kontrol edin ve `nvm use` (macOS/Linux) ya da `nvm-windows` / resmî kurulum paketiyle güncelleyin.
</details>

<details>
  <summary><strong>Windows: kabuk komutları başarısız oluyor veya <code>bash</code> bulunamıyor</strong></summary>

  Pi kabuk araçları Windows'ta **Git Bash** gerektirir. [Git for Windows](https://git-scm.com/downloads/win) paketini varsayılan PATH ayarlarıyla kurup `katip tani` ile doğrulayın. Windows'taki Microsoft Store `python3` yer tutucusu (çıkış kodu `49`) gerçek Python yorumlayıcısı değildir; python.org üzerinden Python 3 kurun veya `python` / `py -3` kullanın.
</details>

<details>
  <summary><strong>İsteğe bağlı DergiPark DOCX veya PRISMA 2020 PNG atlanıyor</strong></summary>

  `kaeu` ve `yok-tez` dışa aktarma saf Node.js ile ek kurulum olmadan çalışır. `dergipark` eksik Python paketi bildirirse şunu kurun:
  ```bash
  pip install python-docx lxml matplotlib
  ```
  Ardından `katip docx durum` ve `katip tani` ile doğrulayın.
</details>

<details>
  <summary><strong>API hız sınırları (HTTP 429) veya kapalı Hugging Face veri kümeleri (HTTP 401/403)</strong></summary>

  KATIP üstel geri çekilme ve OpenAlex/DataCite yedeklerini otomatik uygular. Yoğun literatür taramaları veya `/scrape` çalıştırmaları için `~/.katip/.env` dosyasına ücretsiz anahtarlar ekleyin: `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `NCBI_API_KEY`, `CORE_API_KEY`, `CROSSREF_MAILTO` ve `UNPAYWALL_EMAIL`. Kapalı (gated) Hugging Face veri kümeleri için `HF_TOKEN` tanımlayın ve veri kümesi koşullarını Hugging Face üzerinde onaylayın.
</details>

<details>
  <summary><strong><code>dimensions</code> veya <code>unpaywall</code> kanalı <code>blocked</code> görünüyor</strong></summary>

  `unpaywall` kabukta veya `~/.katip/.env` içinde `UNPAYWALL_EMAIL` ister. `dimensions` DOI etki metrikleri anahtarsız çalışır; ancak Dimensions DSL v2 konu/metin araması için `DIMENSIONS_API_KEY` gerekir. `lens` için `LENS_API_KEY` gereklidir. Bkz. [.env.example](.env.example).
</details>

---

## Proje Yapısı ve Geliştirme

<details>
  <summary><strong>Dizin haritası (<code>src/</code>, <code>extensions/</code>, 15 istem, 15 beceri, 3 alt-ajan)</strong></summary>

  <br />

  ```text
  katip/
  ├── bin/katip.js                 # CLI giriş noktası (Node/Pi kontrolleri → dist/index.js)
  ├── src/                         # CLI, kurulum sihirbazı, model yönetimi, Pi köprüsü ve DOCX çekirdeği
  ├── extensions/                  # 2 Pi uzantısı: research-tools/ (38 kaynak) ve docx-export/
  ├── scripts/                     # Derleme/kurulum/denetim betikleri ve deterministik araştırma motoru (.mjs)
  ├── prompts/                     # 15 iş akışı istem şablonu (/arastir .. /gunluk)
  ├── skills/                      # 15 beceri tanımı (SKILL.md)
  ├── .katip/                      # SYSTEM.md, 3 alt-ajan (researcher, reviewer, verifier), temalar
  ├── metadata/                    # Komut kataloğu (commands.mjs) ve 5 yerleşik DOCX YAML profili
  ├── assets/                      # Üst kapak görseli (banner.jpg) ve 12 koyu/açık SVG diyagramı
  ├── docs/                        # Ayrıntılı DOCX dışa aktarma belgeleri
  ├── tests/                       # Birim ve entegrasyon testleri (node:test, 1.864 test / 110 suite)
  └── outputs/ papers/ notes/      # Üretilen çalışma alanı çıktıları (git dışı)
  ```
</details>

`dist/` derleme çıktısıdır; elle düzenlenmez. Kod değişikliklerinden sonra şu kontrolleri çalıştırın:

```bash
npm run dev                        # TypeScript kaynağından doğrudan çalıştır
npm run build                      # src/'yi dist/ altına derle ve uzantıları dist/extensions/ içine paketle
npm run typecheck                  # Katı TypeScript tür denetimi (tsc --noEmit)
npm test                           # Tüm birim ve entegrasyon testleri (node:test)
npm run architecture:check         # Modül sınırlarını ve <= 1.200 satır limitini denetle
node scripts/check-pi-rpc.mjs      # Pi RPC kipinde uzantı ve komut yüklemesini doğrula
npm pack --dry-run                 # npm paket içeriğini ve 2 MiB sürüm bütçesini önizle
```

### Belgeler

| Belge | İçerik |
| :--- | :--- |
| [README.en.md](README.en.md) | İngilizce README sürümü (English README) |
| [REHBER-TR.md](REHBER-TR.md) | Kapsamlı Türkçe kullanım kılavuzu: sağlayıcılar, 38 kaynak, SciDB aynaları ve `~/.katip` yapılandırması |
| [docs/docx-disa-aktarma.md](docs/docx-disa-aktarma.md) | KAEÜ, YÖK Tez ve DergiPark DOCX dışa aktarma kılavuzu (YAML profilleri, CSL, `SEQ`/`REF`, ön kontrol) |
| [RELEASES.md](RELEASES.md) | Tüm sürüm notları ve değişiklik geçmişi |
| [AGENTS.md](AGENTS.md) | Depo ajan sözleşmesi, kaynak kökeni kuralları ve SemVer sürümleme politikası |
| [.env.example](.env.example) | Desteklenen ortam değişkenleri şablonu |

---

## Lisans

[MIT](LICENSE) © [hypsunk](https://github.com/hypsunk) · `https://github.com/hypsunk/katip` · `@hypsunk/katip` · `v1.0.8`
