---
description: Tüm kaynaklarda hızlı tarama yapar, en alakalı 3–6 makalenin tam metnini okuyup soruyu akıcı Türkçe ile sentezler ve açıklar.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için hızlı kaynak taraması, tam metin okuma ve açıklayıcı sentez yap: $@

Bu komut `/derinarastir` iş akışının tek turlu, okuma ve sentez odaklı hızlı araştırma sürümüdür. Plan dosyası, onay kapısı, alt ajan ve taslak/atıf/inceleme turu yoktur. Mekanik keşif, Türkçe 3'lü sorgu, DOI/arXiv/SciDB/Unpaywall/Integrity uzlaştırması, kapsam/sorgu tabloları ve `outputs/<slug>-hizli.md` + `outputs/<slug>-hizli.provenance.md` dosyalarının yazımı motor tarafından yapılır; bu dosyaları kendin oluşturma.

## 5 Adımlı Akış

1. **Slug ve sorgu varyantları üret:**
   - Konudan kısa bir `slug` türet: ASCII küçük harf (`ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c`), yalnızca kısa çizgi (`-`), Türkçe/İngilizce dolgu sözcükleri (`ve, ile, için, hakkında, üzerine, the, of, for, in, on, and, a` vb.) yok, 2–5 somut çekirdek terim; aynı çalıştırmadaki tüm dosya ve araç çağrılarında birebir aynı `slug` kullanılır.
   - Her sorguyu **2–4 çekirdek kavram sözcüğü** ile kur; 6+ sözcüğü tek bir katı `AND` sorgusuna yığmaktan kaçın (yüksek `0/0` boş dönüş riski yaratır). Kısaltmaları ve özel adları koru.
   - Günlük/özgül terimleri daha geniş bilimsel/klinik terimlerden ayır (ör. su ürünleri/yem tuzağına düşmemek için `"salmon oil"` ile `"fish oil omega-3 feline"` veya `"omega-3 cats skin coat"` varyantlarını ayrı sorgular hâlinde ver).
   - Şu alanları üret:
     - `englishQuery`: ana İngilizce kavram sorgusu (2–4 çekirdek terim).
     - `extraEnglishQueries`: birbirini tamamlayan 1–2 ek İngilizce sorgu varyantı (ör. eş anlamlı, klinik/bilimsel terim veya alt odak; `katip_kesif_yurut` şemasında en fazla 2 öğe).
     - `turkishDirect`: doğrudan Türkçe karşılık (2–4 somut sözcük; `"ve"`, `"sağlığı"`, `"kullanımı"`, `"etkisi"` gibi dolgu sözcükleri ekleme).
     - `turkishSynonym`: literatürde yerleşik farklı akademik/teknik Türkçe eş anlamlı (2–4 somut sözcük, dolgusuz).

2. **Toplu keşif ve paralel web aramasını çalıştır (`katip_kesif_yurut` + `web_search`):**
   - Aynı `slug` için daha önce `/scrape` ile üretilmiş `outputs/<slug>-scrape.json` (veya `--tohum <slug>` ile belirtilen tohum) varsa `katip_kesif_yurut` mevcut kayıtları otomatik tohum olarak devralır; sıfırdan taramak yerine eksik kanalları ve güncel web sonuçlarını tamamla.
   - İlk keşif turunda `katip_kesif_yurut` (`{ slug, topic, englishQuery, extraEnglishQueries, turkishDirect, turkishSynonym, domainHint? }`) ile 2–3 sorguluk `web_search` çağrısını **koşulsuz olarak aynı anda (paralel)** çalıştır; bilgisayar bilimleri, yapay zekâ veya makine öğrenmesi (`CS/AI/ML`) konularında oturumda `alpha_search` varsa onu da aynı turda paralel çalıştır. Web aramasından çıkan önemli sayfaları `fetch_content` ile aç.
   - `domainHint` isteğe bağlıdır: varsayılan `"auto"` dar uzmanlık silolarını (`dblp`, `eric`, `clinicaltrials`, `osf`) konuya göre otomatik seçer; konu açıkça belirli bir alana aitse `"biomed"`, `"cs"`, `"education"`, `"social"` veya `"engineering"` geçebilir, tüm 20 kanalı zorlamak gerektiğinde `"general"` kullanabilirsin.
   - `yearFrom` / `yearTo` alanlarını **yalnızca** kullanıcı açıkça tarih aralığı istediyse veya konunun doğası gereği güncellik merkeziyse geçir; öncü eski çalışmaları gereksiz yere kesme. Araç konu kanallarını (global dizinler, açık erişim, ön baskılar, alan depoları ve 4 Türkçe kanal: `trdizin`, `yoktez`, `dergipark`, `harman` için EN + 2 TR sorgusu) paralel tarayıp alaka sırasına göre tekilleştirir.

3. **Kimlik, erişim ve bütünlüğü uzlaştır (`katip_kimlik_uzlastir`):**
   - `katip_kimlik_uzlastir` aracını `{ slug, extraRecords? }` ile çağır (`web_search` veya `alpha_search` sonuçlarından akademik çalışma çıktıysa `extraRecords` içinde ekle).
   - Araç alaka sırasıyla düzenlenmiş tekil kayıtlar için Crossref/OpenAlex künye çözümünü, DOI için arXiv/SciDB/Unpaywall sorgusunu ve toplu `integrity` denetimini tamamlayıp sana `R1..Rn` kayıtlarını (varsa `studyDesign`, `isPreprint`, `oaStatus`, `oaLandingUrl`) ve `fullTextUrl`, `pmcid`, `openAccessPdf`, `scidbPdf` erişim bağlantılarını döndürür.
   - Kanal durum ve rollerini son yanıtta karıştırma: API/hız sınırı (`429`) hataları `error`, eksik yapılandırma (ör. `UNPAYWALL_EMAIL` yok), ağ/altyapı engeli veya devre kesici atlamaları `blocked` olarak raporlanır; `arxiv` yalnızca DOI→arXiv kimlik eşlemesidir (`biorxiv`/`medrxiv` ön baskı taramasından ayrıdır), `scidb` ise bir ön baskı kanalı değil, açık erişim bağlantısı bulunmayan kayıtlar için isteğe bağlı kapalı erişim PDF yedek kanalıdır.

4. **En alakalı makaleleri gerçekten oku:**
   - İlk elemenin ardından konuya en doğrudan yanıt veren, `integrity !== "retracted"` (`retracted` olmayan) ve `fullTextUrl` / `pmcid` / `openAccessPdf` / `scidbPdf` üzerinden erişilebilen **en iyi 3–6 çalışmayı** seç.
   - Seçilen bu çalışmaları paralel araç çağrılarıyla **gerçekten oku**:
     - `fetch_content` + `read`: PDF URL'leri (`openAccessPdf`, `scidbPdf` vb.), arXiv HTML, açık erişim web sayfası veya PMC sayfası için (`fetch_content` PDF bağlantısını geçici bir `.md` dosyasına çıkarıp yolunu döndürdüğünde o dosyayı `read` ile oku).
     - `document_parse`: **yalnızca yerel disk üzerindeki PDF dosyaları** için kullan; uzak URL'lere `document_parse` verme.
     - `alpha_get_paper({ paper: "<arxivId>", fullText: true })`: arXiv makalelerinin tam metni için (oturumda `alpha_get_paper` varsa).
     - `katip_science_database_search`: PMC tam metni için `{ source: "europepmc", query: "fulltext:PMC..." }` veya `{ source: "bioc", query: "PMC..." }`.
     - `katip_arastirma` (`{ islem: "belge_parcala", sourcePath: "<yol>" }`): çıkarılmış PDF `.md` (`fetch_content` PDF'leri makbuzlara otomatik aktarılır) veya `document_parse` çıktısı tek `read` sınırını aştığında metni `bash` üzerinden `grep` ile taramak yerine bölümlere ayırıp ilgili parçaları oku; `get_search_content` `findText` çağrılarını kısa tut (`limit: 2000`).
   - Okuduğun her çalışmadan yöntem, örneklem/bağlam, temel nicel ve nitel bulgular, etki yönü, geçerlilik koşulları ve yazarların belirttiği sınırlılıkları çıkar; motor oturum makbuzlarından doğrulanmış tam metin kimliklerini otomatik türettiği için `readFullTextIds` isteğe bağlıdır.
   - Tam metnine erişilemeyen kayıtlarda dürüstçe yalnız özet ve üstveriye dayan (`"readingDepth": "abstract_only"`); kesinlikle sayı, p-değeri, örneklem veya bulgu uydurma.

5. **Puanla, derin sentezle ve yayınla (`katip_arastirma` → `hizli_yayinla`):**
   - Dönen aday `R1..Rn` kayıtlarına başlık, özet, okunan tam metin ve üstveri üzerinden 0–100 alaka puanı ver: Konu örtüşmesi (0–30) + Yöntem/veri (0–25) + Doğrudan katkı (0–30) + Bağlam/güncellik (0–15). Büyük envanterlerde alakasız kuyruk kayıtlarını tek tek puanlamak yerine üst adayları puanlayıp `unscoredPolicy: "exclude_below_threshold"` geçebilirsin.
   - Birincil eşik **85**'tir: puanı `>= 85` olan ve `integrity !== "retracted"` kayıtları senteze dâhil et. Eşik üstü (`>= 85`) geçerli çalışma sayısı **3'ten az** kalırsa, puanlanmış ve `integrity !== "retracted"` olan **70–84** aralığındaki çalışmalar **Destekleyici Bağlam (70–84)** katmanı olarak raporda sunulur.
   - Üslup kuralı: Çeviri kokan edilgen İngilizce kalıplarından, `"Lite tarama"` gibi yarı-İngilizce ifadelerden ve şablon dilden kesinlikle kaçın; anlaşılır, öğretici ve bilimsel Türkçe kullan.
   - `katip_arastirma` aracını `{ "islem": "hizli_yayinla", "slug": "<slug>", "judgment": { ... }, "overwrite"?: true, "saveToLibrary"?: true, "exportFormats"?: ["bib", "json"] }` ile çağır (`saveToLibrary` varsayılan olarak açıktır — eşik üstü kabul edilen kaynakları `outputs/.library/references.json` kitaplığına otomatik kaydeder; kapatmak için `saveToLibrary: false` geçilir. `exportFormats` ise isteğe bağlı `.bib` / CSL-JSON üretir; `judgment` içinde `schemaVersion: 1`, `title`, `question`, `scores`, `unscoredPolicy` ile birlikte şu zengin sentez alanlarını doldur):
     - `directAnswerBlocks`: Her biri `{ text, recordIds }` taşıyan 2–4 Türkçe yanıt paragrafı. `directAnswerBlocks`, `themes` ve `takeaways` içindeki `recordIds` dizileri **yalnızca `>= 85` puanlı ve geri çekilmemiş** kayıtları içerebilir (`< 85` destekleyici kayıtları buralara koyma); ayrıca anlatı metninde ham `R1..Rn` kodları kullanma (motor `#1`, `#2` numaralarını otomatik ekler). Dayanak yoksa bu alanı boş bırakıp sınırlamayı yaz.
     - `themes`: 2–5 ana tema (`heading`, `explanation`, `recordIds`, `evidenceStrength`: `"güçlü" | "orta" | "sınırlı" | "çelişkili"`).
     - `summaries`: `[{ recordId, summary, readingDepth, studyDesign?, effectDirection?, methodology, sampleOrSetting, keyFindings, caveat }]` — her eşik üstü kayıt için `summary` alanında 4–6 cümlelik açıklayıcı Türkçe özet, `keyFindings` dizisi (`claims` alanı yoktur).
     - `takeaways`: En fazla 8 çıkarım (`text`, `recordIds`, `singleSource?`, `weakEvidence?`, `evidenceLevel`: `"güçlü" | "orta" | "sınırlı" | "çelişkili"`).
     - `practicalGuidance`: Uygulamaya veya karar almaya yönelik somut çıkarımlar.
     - `openQuestions`: Literatürdeki açık kalan sorular ve araştırma boşlukları.
     - `limitations`: `R1..Rn` iç kodları yerine yazar-yıl adıyla yazılmış yöntemsel ve kapsamsal sınırlılıklar.
     - `webNotes`: Varsa web aramasından elde edilen güncel/tamamlayıcı notlar.
     - `readFullTextIds` *(isteğe bağlı)*: Motor, oturum makbuzlarından doğrulanmış tam metin kimliklerini otomatik türetir (Adım 4 ile aynı kural); yalnızca ek belirtme gerekirse (ör. makbuzsuz çağrıda) Adım 4'te tam metnini gerçekten okuduğun kayıt kimliklerini ver. Oturum makbuzlarıyla doğrulanamayan tam metin beyanları `abstract_only` düzeyine düşürülür.
   - Mevcut çıktı varsa motor varsayılan olarak (`overwrite: false`) otomatik `-2` sonekiyle korur; mevcut bir raporu düzeltip/güncelleyip `-2` soneki üretmeden üzerine yeniden yayınlamak için `overwrite: true` geç. `hizli_yayinla` şema veya envanter doğrulama hatası dönerse motor gönderdiğin yükü `outputs/.drafts/<slug>-hizli_yayinla.pending.json` dosyasına kaydeder — tüm JSON'ı baştan yazmak yerine yalnızca hatalı alanı `edit` ile düzeltip aracı `judgmentPath` ile yeniden çağır.

## Son Yanıt (Sohbet Çıktısı)

Kullanıcıya yalnızca başlık listesi vermek **YASAKTIR**. Yayın başarılı olduğunda 4 parçalı açıklayıcı Türkçe yanıt ver:

1. **Soruya Doğrudan Yanıt:** Okunan makalelere dayalı 2–3 akıcı paragrafla konuyu ve kanıtların ne gösterdiğini açıkla.
2. **Okunan Çalışmalardan Öne Çıkan Bulgular ve Çıkarımlar:** Tematik veya maddeli biçimde somut bulgular, koşullar ve yazar-yıl dayanakları (hangi bulguların tam metinden, hangilerinin yalnızca özetten geldiğini dürüstçe ayırarak).
3. **Dikkat Edilmesi Gerekenler ve Sınırlılıklar:** Kanıt gücü, çalışmalar arası çelişkiler ve kapsam kısıtları.
4. **Rapor ve Kaynak Kökeni:** Aracın döndürdüğü `outputs/<slug>-hizli.md` ve `outputs/<slug>-hizli.provenance.md` dosyalarının mutlak `file:///...` bağlantılarını ver (ham kapsam veya günlük tablolarını sohbete kopyalama). Sona `/docx <slug>`, `/derinarastir <slug>` veya `/literatur <slug>` gibi sonraki adım komut önerileri yazma; KATIP arayüzü bunları düzenleyicinin üstündeki Sonraki Adımlar çubuğunda otomatik gösterir.
