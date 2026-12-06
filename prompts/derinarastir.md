---
description: Çok kaynaklı derin araştırma; plan, paralel araştırmacılar, atıf ve inceleme turları.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için derin araştırma yap: $@

## Adım 0: Araçları aç

Oturumun araç listesinde `web_search`, `fetch_content` veya `source_check` yoksa `web_enable({})` çağır. `subagent` yoksa `subagents_enable({})` çağır. Bu araçlar açılmadan derin araştırma başlatma; açılamıyorsa `Verification: BLOCKED` ile kısmi çıktı üret ve eksik aracı yaz. Araçlar zaten görünüyorsa enable çağrısını tekrarlama.

## Gerekli Çıktılar

Konudan kısa bir `slug` türet: ASCII küçük harf (`ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c`), yalnızca kısa çizgi (`-`), Türkçe/İngilizce dolgu sözcükleri (`ve, ile, için, hakkında, üzerine, the, of, for, in, on, and, a` vb.) yok, 2–5 somut çekirdek terim; bu çalıştırmadaki tüm dosya ve araç çağrılarında birebir aynı `slug` kullanılır.

Her çalıştırma diskte şu dosyaları bırakmalıdır:
- `outputs/.plans/<slug>.md`
- `outputs/.drafts/<slug>-draft.md`
- `outputs/.drafts/<slug>-cited.md`
- `outputs/.drafts/<slug>-evidence-verification.md`
- `outputs/.drafts/<slug>-verification.md`
- `outputs/.drafts/<slug>-provenance.md`
- `outputs/<slug>.md`
- `outputs/<slug>.provenance.md`
- `outputs/<slug>-verification.md`

Taslakları, son çıktıları veya kaynak kökeni dosyalarını aşamaları gelmeden yer tutucu olarak oluşturma. Herhangi bir yetenek başarısız olursa kısıtlı kipte devam et ve yine de engellenmiş veya kısmi bir son çıktı ile kaynak kökeni yan dosyası yaz. Asla yalnızca sohbet çıktısıyla veya yalnızca sohbetteki bir açıklamayla bitirme. Doğrulama hiç yapılamadığında (sıfır doğrulanmış kaynak) veya FATAL çelişki varsa `Verification: BLOCKED` kullan; erişilemeyen tek kaynaklar `unverified` işaretlenir.

## Derinlik sözleşmesi

`/derinarastir` bir tarama değil, doymuşluk (saturation) hedefli derin araştırmadır. Aşağıdaki eşikler pazarlık konusu değildir:

- **En az 3 arama turu**: (1) keşif ve alan haritası, (2) alt sorulara yönelik hedefli arama, (3) çelişki ve doğrulama araması. Her turun sorgularını ve dönen sonuç sayılarını `outputs/.plans/<slug>.md` içindeki doğrulama günlüğüne yaz.
- **En az 4 `researcher` alt-ajanı**. Konu gerçekten darsa 2 alt-ajan kullanılabilir; gerekçesini plana açıkça yaz. 4'ün altına inmenin tek meşru yolu budur.
- **Her alt soru için en az 4 bağımsız kaynak**; toplamda **en az 15 doğrulanmış kaynak**.
- **En az 5 açık erişimli tam metin**: `document_parse` veya `fetch_content` ile gerçekten okunmuş tam metin. Yalnız özet veya arama parçasıyla yetinme.
- **Kanıt matrisi zorunludur**: `alt soru | kaynak | pasaj/konum | iddia | güven | çelişki`. Planda veya araştırma dosyalarında tut.
- **Durma ölçütü ve yakınsama bütçesi**: bilimsel durma ölçütü doymuşluktur (yeni kaynak yeni kanıt üretmiyorsa dur); ancak oturum zaman aşımına düşmeden `draft → verify → review → teslim` aşamalarına ulaşmak için her keşif `researcher` alt-ajanı ~25–35 odaklı araç çağrısı içinde yakınsamalı, `gorev=kimlik-erisim-uzlastir` büyük özel birleştirme betikleri yazmak yerine `katip_kimlik_uzlastir` çıktısı ile çocuk özetlerini doğrudan birleştirerek kısa sürede `evidence` önerisini teslim etmelidir.

## Adım 1: Plan

`outputs/.plans/<slug>.md` dosyasını hemen oluştur. Plan şunları içermelidir:
- Temel sorular
- Gereken kanıtlar
- Ölçek kararı
- Görev çizelgesi
- Arama günlüğü (tur, sorgu metni, sonuç sayısı)
- Doğrulama günlüğü
- Karar günlüğü

Aşama makinesine `plan` commit'ini doğrudan `katip_arastirma` ile kaydet (örnek en küçük şema):
```json
{ "islem": "asama_kaydet", "slug": "<slug>", "stage": "plan", "attempt": 1, "proposal": { "schemaVersion": 1, "stage": "plan", "attempt": 1, "markdown": "<plan özeti ve görev çizelgesi>" } }
```

Plandaki görevlere sorumlu atamadan önce ölçek kararını ver. Konu dar görünse bile `/derinarastir` doğrudan arama kipine düşmez; plan en az 2 `researcher` alt-ajanı ve en az 2 arama turu içermelidir. Yalnız 2 alt-ajan kullanacaksan gerekçesini plana yaz.

Planı yazdıktan sonra birkaç satırda özetle ve aynı turda bir sonraki araç çağrısıyla hemen devam et; bir turu asla yalnızca bundan sonra ne yapacağını duyuran bir mesajla bitirme. Yalnızca kullanıcı önce planı incelemek istediğini açıkça belirttiyse onay için dur; o zaman `Bu derin araştırma planıyla devam edeyim mi? Devam etmek için "evet" yazın veya değiştirmemi istediğiniz noktaları belirtin.` diye sor ve kullanıcı değişiklik isterse yeniden sormadan önce `outputs/.plans/<slug>.md` dosyasını güncelle.

## Adım 2: Ölçek

`/derinarastir` için doğrudan arama veya "dar konu" kısayolu YOKTUR. Basit görünen bir konu bile en az 2 `researcher` alt-ajanı ve en az 2 arama turuyla işlenir; derinlik sözleşmesindeki 4 alt-ajan ve 3 tur hedefi geçerlidir. Tek istisna, konunun gerçekten dar olduğunu planda kanıtlamandır. Lite tarama gerekiyorsa kullanıcı `/arastir` kullanmalıdır; bu iş akışında kapsamı daraltarak hız kazanma yolu yoktur.

Alt-ajanları iş bölümüne göre ölçekle:
- Dar ama gerçek bir soru: en az 2 `researcher` alt-ajanı; gerekçe planda
- Karşılaştırmalı veya çok yönlü konu: 4 `researcher` alt-ajanı
- Karmaşık, çok alanlı araştırma: 4-6 `researcher` alt-ajanı

Her alt soru ayrı bir alt-ajan görevi olacak kadar somut olmalıdır; alt soruları tek bir "her şeyi ara" görevinde birleştirme.

## Adım 3: Kanıt Topla

Özetleri, HTML sayfalarını, resmî belgeleri ve makale üstverisini tercih et. Tam metni yalnızca sonuçların dayandığı makaleler için oku; derin çalıştırmada bu en az 5 açık erişimli tam metindir.

### Kaynak kanalı taraması (zorunlu)

`/derinarastir` yalnız `web_search` veya model bilgisiyle araştırma yapamaz. İlk geniş keşfin tek sahibi ana ajandır. `katip_kesif_yurut` ile 20 varsayılan konu kanalına göre bir geniş tur çalıştır. `researcher` alt ajanları paylaşılan envanteri okur ve kendi alt sorularında yalnız eksik veya hedefli sorgular ile çelişki kontrollerini yapar.

Zorunlu asgari tarama (konuya uygulanabilenler):
- Genel/akademik: `semanticscholar`, `openalex`, `crossref`
- Açık erişim: `doaj`, `core`
- Biyomedikal: `pubmed`, `europepmc`, `medrxiv`, `biorxiv`
- Türkçe: `trdizin`, `yoktez`, `dergipark`, `harman` — her birinde İngilizce kavram sorgusu, doğrudan Türkçe karşılık ve yerleşik Türkçe eş anlamlı varyant ayrı çağrılarla
- Genişletilmiş konu/veri kaynakları (konuya uygun olanlar): `bioc`, `openaire`, `datacite`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar`
- Tekilleştirme: `merge` (`sources` ile en az 3 dizin)
- Kanıt katmanı: `integrity` (DOI listesi), `citations` (kritik atıf iddiası)
- Web/resmî: `web_search` + en iyi sonuçlarda `fetch_content`; varsa `alpha_search`
- `iascholar` kalıcı kimlikten arşiv ve korunmuş açık metin bağlantısı çözer. Uygun kimlik varsa hedefli erişim için kullanılır.
- Kimlik/erişim: `arxiv` (arXiv kimliği veya DOI; DOI önce arXiv kimliğine çözülür), `scidb` (yalnız DOI), `unpaywall` (yalnız DOI; `UNPAYWALL_EMAIL` yoksa gerekçeli `blocked`). Bu üçü konu taraması sayılmaz; DOI/arXiv kimliği bulunan her tekil çalışma için ayrı çağrı yapılır.

Kurallar:
- Her researcher kendi sorusuyla ilgili kanal kapsamını ana turun makbuzları ve kendi hedefli sorgularıyla belgeler. Koşu genelinde en az **5 konu kanalı** ve **8 farklı kanal** denenmiş olmalıdır. Resmî belgeler ve gri literatür için `web_search` kullan.
- Uygulanamayan kanal `n/a` ve gerekçeyle işaretlenir (ör. DOI ve arXiv kimliği yok); sessizce atlanmaz.
- Kanal kapsamı tablosu zorunlu temel olarak 18 `katip_science_database_search` kanalının **tamamını** (semanticscholar, openalex, crossref, pubmed, europepmc, medrxiv, biorxiv, trdizin, yoktez, dergipark, doaj, core, unpaywall, merge, integrity, citations, arxiv, scidb) ve ek olarak taranan genişletilmiş kaynakları (`bioc`, `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar` ve uygun olduğunda `chemrxiv`, `eartharxiv`, `psyarxiv`, `socarxiv`, `lens`, `dimensions`, `orcid`, `cited_by`, `journal_check` — 38 kayıtlı akademik kaynak / 20 varsayılan konu kanalı), `web_search` ve varsa `alpha_search` kanallarını listeler. Uygulanamayan kanal `n/a` ve gerekçesiyle yazılır.
- Kimlik keşfinden sonra `arxiv` için `n/a: başlangıç isteminde ID yok` gerekçesi tek başına yeterli değildir: DOI varsa önce arXiv DOI çözümü denenir ve `n/a` gerekçesi ancak gerçek deneme sonucunu yazar ("DOI→arXiv eşlemesi bulunamadı"). `arxiv` modu bir **kimlik çözücüsüdür**: arXiv deposu yalnız ön baskı barındırsa da bu mod DOI'den arXiv kimliği getirir, bu yüzden "klinik/biyomedikal alan" gerekçesiyle atlanmaz. `not_found` yalnız eşleme bulunamadığını belirtir, arXiv sürümünün yokluğunu kanıtlamaz. Aynı şekilde `unpaywall` ve `scidb` için DOI varken "erişim gerekmiyor" yazılmaz; her DOI en az bir kez denenir.
- Her kanal için `kanal | sorgu | durum | dönen kayıt | kullanılan kayıt` satırı yazılır.
- `merge` ile aynı makale tek kayda indirilir; `integrity` ile geri çekme denetlenir; `citations` olmadan kritik atıf iddiası kurulmaz.
- Model belleği, önceki eğitim bilgisi veya yalnız başlık/özet tahmini kanıt sayılmaz. Her olgusal iddia bir araç çıktısına veya tam metin pasajına bağlanır.
- Bir kanal hata verirse durma ve kalan kanallarla devam et; durumları karıştırma: HTTP/API hatası, hız sınırı (`429`) veya zaman aşımı `error`; erişim/altyapı engeli, eksik yapılandırma (ör. `UNPAYWALL_EMAIL` yok) veya devre kesici atlaması `blocked` olarak gerekçesiyle tabloya yazılır. Kanal rollerini de ayır: `arxiv` bir DOI→arXiv kimlik çözümleyicisidir (`biorxiv`/`medrxiv` ön baskı konu taramasından ayrıdır); `scidb` ise ön baskı kanalı değil, açık erişim bağlantısı olmayan kayıtlar için isteğe bağlı kapalı erişim PDF yedek kanalıdır.

Görev dağıtmadan önce ana ajan geniş turun `queryLog` kayıtlarından ön tarama sayılarını alıp plana yazar ve `web_search` ile resmî kılavuzları tarar. Hangi kanal ve kavramların tamamlanacağına bu sonuçlarla karar verir.

### İki fazlı kanıt sözleşmesi

Kanıt toplama tek turda bitmez: keşif ile kimlik/erişim tamamlaması ayrı sorumlulardadır.

**Faz 1 — Keşif (deterministik 20 kanallı tarama ve keşif araştırmacıları):**

- Ana ajan evidence kapısı `run` verince ve bu koşunun geniş turu henüz tamamlanmadıysa `katip_kesif_yurut` aracını bir kez çalıştırır. `--devam` sırasında önce aynı koşunun envanterini ve `queryLog` kayıtlarını kontrol eder. DOAJ ve CORE konu aramasında açıkça yer alır; Unpaywall konu girdisiyle çağrılmaz, yalnız DOI ile çalışır.
- **Tohum envanter devri ve iş akışı seçimi:** Aynı `slug` (veya `--tohum <slug>`) için daha önceki `/arastir` (`outputs/.drafts/<slug>-inventory.json`) veya `/scrape` (`outputs/<slug>-scrape.json`) çıktısı varsa sıfırdan taramak yerine bu kayıtları tohum olarak devral ve yalnızca eksik kanalları / yeni alt soruları tamamla. Paralel yürütme için iki yoldan **tekini** seç (ikisini karıştırma): (1) yerleşik adlandırılmış `katip.research.v1` iş akışı (`phase: "pre_draft"` ile `plan → evidence`, ana ajanda `draft`, ardından `phase: "post_draft"` ile `verify → review`; `runs.host` desteklidir), veya (2) aşağıdaki dosya tabanlı `./outputs/.plans/<slug>-workflow.js` betiği (yalnız keşif + uzlaştırma alt-ajanları; `runs.host` yoktur, commit'i ana ajan `katip_arastirma` ile yapar). Her iki yolda da `draft` sentezi her zaman ana ajanda kalır.
- **Uzun PDF ve PMC tam metin okuma:** `fetch_content` ile indirilen PDF metinleri makbuzlara otomatik aktarılır; uzun yerel belgeleri veya `document_parse` çıktılarını `bash` üzerinden `grep` ile taramak yerine `katip_arastirma(islem: "belge_parcala", sourcePath: "<yol>")` ile parçalayarak oku, `get_search_content` `findText` çağrılarını kısa tut (`limit: 2000`) ve biyomedikal tam metin erişiminde `katip_science_database_search` üzerinde `source: "bioc"` kullan.
- `katip_kesif_yurut` ve `katip_science_database_search` sorgularında her sorguyu **2–4 çekirdek kavram sözcüğü** ile kur; 6+ sözcüğü tek bir katı `AND` sorgusuna yığma. Günlük/özgül terimleri daha geniş bilimsel/klinik terimlerden ayır (ör. `"salmon oil"` ile `"fish oil omega-3 feline"` ayrı tutulur). `katip_kesif_yurut` çağrısında `englishQuery` yanında `extraEnglishQueries` (1–2 tamamlayıcı İngilizce varyant) kullan; `turkishDirect` ve farklı akademik `turkishSynonym` alanlarını `"ve"`, `"sağlığı"`, `"kullanımı"` gibi dolgu sözcükleri olmadan 2–4 somut sözcükle kur. `yearFrom`/`yearTo` yalnızca kullanıcı tarih aralığı istediğinde veya güncellik merkeziyse geçilir.
- TR Dizin, YÖK Tez, DergiPark ve ULAKBİM Harman'ın dördü de koşu genelinde taranır. Her ilgili kavram için İngilizce metin, doğrudan Türkçe karşılık ve yerleşik Türkçe eş anlamlı varyant ayrı gerçek çağrıdır; aynılaşan Türkçe varyant ikinci kez çağrılmaz. Yıl/erişim süzgeçleri ve özel ad/kısaltmalar korunur; çeviriyi model üretir. İlk sorgu boş dönse de varyantlar yapılır.
- Aynı kanal–sorgu–filtre–sayfa bileşimini birden çok araştırmacıya atama. Başarılı ve boş dönen gerçek sorgular `queryLog` üzerinden devredilir; eşleşen çağrı tekrarlanmaz. Geçici hata ve engeller için gerekçeli yeniden deneme yapılabilir.
- Her keşif çocuğu kendi çıktısında iki şeyi ayrı tutar: (a) bütün keşfedilen makalelerin **envanteri** (özgün başlık, bilinen yazar/yıl, DOI/URL/arXiv/PMID ve geldiği kaynak/sorgu; alıntısız adaylar da burada kalır), (b) gerçekten okunmuş pasajlardan oluşan **kanıt tablosu**. Envanterde bulunmak doğrulanmış kanıt olmak değildir.
- Keşif çocukları erişilebilir tam metinleri okuyabilir; küresel DOI erişim taramasını kendileri başlatmaz ve ortak evidence önerisini yazmaz. Kanal kapsamı tablosunda bu kanalları "koşu düzeyinde kimlik/erişim sahibine devredildi" diye not ederler; bu bir başarılı çağrı beyanı değildir.

**Faz 2 — Tek kimlik/erişim sahibi:**

- Paralel keşif sonuçları geldikten sonra tek bir `researcher` görevini `gorev=kimlik-erisim-uzlastir` etiketiyle çalıştır. Bu yeni bir ajan rolü değildir, ek keşif araştırmacısı sayılmaz ve keşif kotaları ona uygulanmaz.
- Bu görev birincil olarak `katip_kimlik_uzlastir` ile bütün tekil makalelerin kimlik (`arXiv → Crossref → OpenAlex`) ve erişim (`arxiv`, `scidb`, `unpaywall`, `integrity`) tamamlamasını deterministik çalıştırır, envanteri tekilleştirir ve evidence önerisinin tek yazarıdır. Tam davranış `.katip/agents/researcher.md` içindeki aynı etiketli alt sözleşmededir.
- Evidence commit'ini yalnız bu görev `ready` döndürdükten sonra çalıştır. Görev `failed` dönerse veya sonucu okunamazsa commit etme; eksik kalan gerçek kapsamı mevcut kanal kapıları değerlendirir.

Alt-ajanlar zorunludur:
- Önce her researcher için `outputs/.plans/<slug>-T1.md` gibi bir görev özeti yaz. Özete ayrılan alt soruyu, `outputs/.drafts/<slug>-inventory.json` yolunu, `queryLog` devrini ve yalnız o göreve verilen yeni sorguları ekle. Adlandırılmış workflow ve dosya tabanlı workflow aynı görev özetini kullanır.
- `subagent` araç çağrısı JSON'unu küçük ve geçerli tut.
- Çok paragraflı talimatları `subagent` JSON'unun içine koyma.
- Yalnızca desteklenen `subagent` anahtarlarını kullan. Araç şeması açıkça sunmadıkça `artifacts` gibi ek anahtarlar ekleme.
- Paralel kanıt toplama için `await runs.all(...)` döndüren bir iş akışı betiğini yazma aracıyla `outputs/.plans/<slug>-workflow.js` dosyasına yaz. Yazma başarılı olduktan sonra, daha sonraki bir araç çağrısında (yazmayla paralel olarak değil) `subagent` aracını `workflow: "./outputs/.plans/<slug>-workflow.js"`, `async: true` ve `globalConcurrencyLimit: 4` ile çağır. Her öğenin benzersiz ve kalıcı bir `key` değerine, ayrıca ajanına, kısa görevine ve çıktı yoluna ihtiyacı vardır. Betik metnini araç çağrısının içinde gönderme.
- Sıralı sonuç dizisini oku ve her alt sürecin `ok` değerini, hatasını ve döndürdüğü çıktı/belge yollarını kaydet. Olağan alt süreç hataları `runs.all` tarafından toplanır; doğrulama veya altyapı hataları yine de iş akışını başarısız kılabilir. Her çıktının var olduğunu varsayma.
- Her `T` görevinde kanalları adıyla listele (ör. `pubmed, europepmc, semanticscholar, openalex, crossref, trdizin, yoktez, dergipark, web_search`); "makale araması" gibi genel ifade kullanma.
- Bir PDF ayrıştırıcı veya makale getirme başarısız olursa researcher üstveri, özetler ve web kaynaklarıyla devam etmeli ve PDF ayrıştırmayı engellenmiş olarak işaretlemelidir.

Örnek biçim: `outputs/.plans/<slug>-workflow.js` şunu içerir

```js
const discovery = await runs.all([
  { key: "guidelines", agent: "researcher", task: "outputs/.plans/<slug>-T1.md dosyasını ve devredilen inventory/queryLog kayıtlarını oku. Hedefli kanallar: web_search, pubmed, europepmc, semanticscholar, openalex, crossref, doaj, core. outputs/.drafts/<slug>-research-guidelines.md dosyasını yaz.", output: "outputs/.drafts/<slug>-research-guidelines.md" },
  { key: "trials", agent: "researcher", task: "outputs/.plans/<slug>-T2.md dosyasını ve devredilen inventory/queryLog kayıtlarını oku. Hedefli kanallar: web_search, pubmed, semanticscholar, openalex, crossref, medrxiv, biorxiv, doaj, core. outputs/.drafts/<slug>-research-trials.md dosyasını yaz.", output: "outputs/.drafts/<slug>-research-trials.md" },
  { key: "turkiye", agent: "researcher", task: "outputs/.plans/<slug>-T3.md dosyasını ve devredilen inventory/queryLog kayıtlarını oku. Hedefli kanallar: web_search, trdizin, yoktez, dergipark, harman, crossref, openalex. Her kavram için İngilizce + Türkçe karşılık + Türkçe eş anlamlı varyantı ayrı çağır. outputs/.drafts/<slug>-research-turkiye.md dosyasını yaz.", output: "outputs/.drafts/<slug>-research-turkiye.md" },
]);
if (!discovery || discovery.some((child) => !child || child.ok === false)) throw new Error("keşif alt-ajanları başarısız");
const discoveryKeys = ["guidelines", "trials", "turkiye"];
const references = discovery.map((child, index) => ({
  key: discoveryKeys[index],
  outputReference: child.outputReference ?? null,
  outputArtifactPath: child.outputArtifactPath ?? null,
  outputPathMapping: child.outputPathMapping ?? null,
  artifactPaths: child.artifactPaths ?? null,
}));
return await runs.run("evidence-reconcile-a1", {
  agent: "researcher",
  task: "run=<slug> attempt=1 workflow=derinarastir gorev=kimlik-erisim-uzlastir. Tek yazar olduğun evidence önerisi: outputs/.drafts/<slug>-evidence-a1.proposed.json. Öneriyi yeniden yazıp geri okuyarak doğrula. Alt-ajan referansları: " + JSON.stringify(references),
  output: "outputs/.drafts/<slug>-reconcile-a1.manifest.json",
  outputMode: "file-only",
  outputSchema: { type: "object", properties: { status: { type: "string", enum: ["ready", "failed"] }, reason: { type: "string" } }, required: ["status", "reason"], additionalProperties: false },
});
```

ve `subagent` çağrısı şudur:

```json
{ "workflow": "./outputs/.plans/<slug>-workflow.js", "async": true, "globalConcurrencyLimit": 4 }
```

Ham dosya workflow'unda `runs.host` yoktur: kurulu `pi-subagents` bu yetkiyi yalnız adlandırılmış `katip.research.v1` kaynağına verir. Bu yüzden dosya workflow'u yalnız keşif ve uzlaştırmayı çalıştırır. Asenkron başlatma sonrasında `bg_wait` çağırma veya döngüsel yoklama yapma; yerel tamamlanma bildirimi gelene kadar kontrolü iade et ve kısa "no activity" göründüğünde çıktı dosyasını diskte kontrol etmeden çalışan alt-ajanı erken `interrupt` etme. Ana ajan tamamlanma sonucunu ve `structuredOutput.status: "ready"` değerini aldıktan sonra evidence commit'ini **birincil olarak `katip_arastirma` aracıyla** kaydeder (CLI yalnızca yedek yoldur):

```json
{ "islem": "asama_kaydet", "slug": "<slug>", "stage": "evidence", "attempt": 1, "proposalPath": "outputs/.drafts/<slug>-evidence-a1.proposed.json" }
```

Yedek CLI eşdeğeri: `katip arastirma asama <slug> evidence <attempt> kaydet`.

`structuredOutput.status` `ready` değilse commit etme: eksik veya bozuk öneri motor tarafından reddedilir ve state `evidence` aşamasında kalır.

En küçük geçerli `evidence` commit önerisi şeması (`outputs/.drafts/<slug>-evidence-a<attempt>.proposed.json`):
```json
{
  "schemaVersion": 1,
  "stage": "evidence",
  "attempt": 1,
  "markdown": "<tam uzlaştırma metni: aday envanteri, kanıt pasajları, kapsam tablosu ve sorgu günlüğü>",
  "channelCoverage": [
    { "channel": "openalex", "status": "ok", "query": "...", "results": 25, "used": 8 },
    { "channel": "unpaywall", "status": "blocked", "reason": "UNPAYWALL_EMAIL tanımlı değil" }
  ]
}
```

Başlattıktan sonra bağımsız işlere devam et, ardından sentezden önce tamamlanma sonuçlarını al. Göreli çıktı yolları çalışma alanına göre çözümlenir; dolayısıyla her alt süreç bildirdiği yola yazar. Her dosyayı diskte doğrula ve eksik olanlar için döndürülen çıktı göndermesini kullan. Kanıt toplamadan sonra plan çizelgesini ve doğrulama günlüğünü güncelle. Araştırma başarısız olduysa tam olarak neyin başarısız olduğunu kaydet ve engellenmiş veya kısmi bir taslakla devam et.

Her researcher çıktısı için asgari derinlik kapısı:
- En az 6 numaralı kayıt (kanıt tablosu satırı)
- En az 2 tam metin pasajı: birebir alıntı (en fazla 300 karakter) ve konum (sayfa, bölüm veya paragraf)
- Kanal kapsamı tablosu: en az 5 `katip_science_database_search` kanalı + `web_search`; uygulanamayanlar `n/a` gerekçeli
- Çelişen kaynaklar ayrı satırda; sessizce düşürülmüş değil

Bu eşikleri karşılamayan çıktıyı kabul etme; aynı görevi daha dar bir alt soruyla yeniden çalıştır. Erişilemeyen tam metinleri `blocked` olarak açıkça kaydet; sessizce atlama.

Evidence aşaması commit'ine `channelCoverage` dizisini ekle. Her öğe `{ channel, status, query, results, used, reason }` alanlarını taşır; `status` değeri `ok`, `empty`, `error`, `blocked` veya `n/a` olur. Dizi zorunlu temel olarak 18 `katip_science_database_search` kanalının tamamını ve `web_search` kaydını içerir; ek olarak taranan genişletilmiş 11 kaynağı (`bioc`, `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar` — 38 kayıtlı akademik kaynak / 20 varsayılan konu kanalı) da açıkça dahil eder. En az 5 farklı konu kanalı ve toplamda en az 8 kanal denenmiş olmalıdır; `n/a` ve `blocked` kanallar gerekçe taşır.

Commit'ten önce `katip_arastirma` aracını `{"islem":"kanal_durum","slug":"<slug>"}` ile çağır (veya `katip arastirma kanal_durum <slug>` çalıştır) ve beyan edeceğin her `ok` kanalın makbuzda görünmesini sağla. Makbuzu olmayan kanalı kendin `katip_science_database_search` ile ara; hâlâ yoksa `n/a` veya `error` yaz. Motor `channelCoverage` ile gerçek makbuzları `teslim` öncesi eşleştirir; eksik beyan `E_CHANNEL_COVERAGE`, makbuzsuz beyan `E_CHANNEL_RECEIPTS` ile durur.

## Adım 4: Taslak

Raporu kendin yaz. Sentezi devretme.

Sentez yalnızca araştırma dosyalarındaki araç çıktılarına ve tam metin pasajlarına dayanır; modelin önceki bilgisinden yeni olgu, sayı, kaynak veya karşılaştırma ekleme.

Sentez kaynağı `outputs/.plans/<slug>.state.json` içindeki `artifacts.evidence` yolundaki **commit edilmiş evidence dosyasıdır**; `markdown` alanını kullan. Değişebilir `outputs/.drafts/<slug>-evidence-a<attempt>.proposed.json` dosyasına, manifest'e veya tahmini not yoluna dayanma. Commit edilmiş kayıt `markdown` alanını taşımıyorsa bu eksik devri `unverified` olarak işaretle; evidence kapısını arkadan yeniden çalıştırma.

`outputs/.drafts/<slug>-draft.md` dosyasına kaydet (birincil yol: yapılandırılmış `synthesis` JSON nesnesini `katip_arastirma` aracının `islem: "rapor_uret"` çağrısına vererek taslak ve draft commit önerisini deterministik ürettir).

Şunları ekle:
- Yönetici özeti: 3 paragraf (kapsam ve yöntem; ana bulgular; sınırlar ve güven düzeyi)
- Soruya/temaya göre düzenlenmiş bulgular; her ana bölüm en az 3 ayrı kanıtla desteklenen iddia içerir, tek paragraflık bölüm yoktur
- İlaç, sınıf veya cihaz bölümlerinde karşılaştırma tablosu: `sınıf/ürün | mekanizma | kanıt düzeyi | kilit çalışma | kaynakta varsa doz | Türkiye ruhsat/geri ödeme durumu`
- Kanıta dayalı çekinceler, görüş birliği ve çelişkiler (ayrı alt bölüm)
- Kapsam tablosu (18 temel bilim kanalı + genişletilmiş 11 kaynak [`bioc`, `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar`] — 38 kayıtlı akademik kaynak / 20 varsayılan konu kanalı + `web_search`, varsa `alpha_search`) ve `aşama | görev/tur | kaynak | gerçek sorgu/DOI/ID | durum | dönen | kullanılan | gerekçe` sorgu günlüğü; ikisi de commit edilmiş evidence `markdown`'ından türetilir
- Kanıt boşlukları (ayrı alt bölüm; boşluğu silme, işaretle)
- "Hangi yeni kanıt yanıtı değiştirir" alt bölümü (hangi bulgu hangi yönde değişirse)
- Açık sorular
- Uydurulmuş kaynak, sonuç, şekil, karşılaştırmalı ölçüm, görsel, grafik veya tablo olmamalı

Bölümü sığdırmak için sıkıştırma yapma: eksik kanıt varsa bölümü kısaltmak yerine kanıt boşluğu olarak yaz. Bir bölümü yalnızca tek kaynağa dayandırıyorsan bunu açıkça belirt.

Atıftan önce taslağı tara:
- Her kritik iddia, sayı, şekil, tablo veya karşılaştırmalı ölçüm bir kaynak URL'sine, araştırma notuna, ham çıktı yoluna veya komut/betik çıktısına dayanmalıdır.
- Desteksiz iddiaları çıkar veya düzeyini düşür.
- Çıkarımları çıkarım olarak işaretle.

## Adım 5: Atıf

Taslak oluştuktan sonra `verifier` ajanını çalıştır. Bu adım zorunludur ve herhangi bir reviewer çalışmadan önce tamamlanmalıdır. `verifier` ve `reviewer` ajanlarını aynı paralel `subagent` çağrısında çalıştırma.

Şu biçimi kullan:

```json
{
  "agent": "verifier",
  "async": true,
  "task": "Araştırma dosyalarını kaynak malzeme olarak kullanarak outputs/.drafts/<slug>-draft.md dosyasına metin içi atıflar ekle. Kaynak malzemenin aslı outputs/.plans/<slug>.state.json içindeki artifacts.evidence yolundaki commit edilmiş evidence dosyasıdır; markdown alanını kullan. Kaynaklar listesindeki her URL'yi fetch_content ile yeniden getir. Atıflı belgenin tamamını outputs/.drafts/<slug>-cited.md dosyasına yaz.",
  "output": "outputs/.drafts/<slug>-cited.md"
}
```

İncelemeden önce yalnızca asenkron başlatma bildirimini değil, verifier'ın tamamlanma sonucunu bekle. `outputs/.drafts/<slug>-cited.md` dosyasının var olduğunu diskte doğrula. Eksikse atıflı dosyayı bulmak için döndürülen çıktı göndermesini kullan ve oraya kopyala.

Aşama kapısı ve commit hem `katip_arastirma` (`asama_once`, `asama_kaydet`, `teslim`, `revize`) üzerinden hem de kabukta `katip arastirma asama <slug> <asama> <attempt> once|kaydet` ile çalıştırılabilir. `baslat` yalnız yeni workflow başlatır; `--devam` koşusunda kullanma.

Doğrulayıcı devrinde kanıt paketi zorunludur: `katip_arastirma` aracının `islem: "kanit_paketi_kur"` çağrısı kullanılır, ardından `rapor_uret(validatedBundlePath, autoRevalidate: true)` tek çağrıda atıflı belgeyi üretip `verify-a<attempt>.proposed.json` önerisini hazırlar. Reviewer turunda ise `katip_arastirma(islem: "inceleme_kaydet")` ile inceleme raporu (`outputs/.drafts/<slug>-verification.md`) ve `review-a<attempt>.proposed.json` deterministik kaydedilir (`candidateDigest` isteğe bağlıdır ve commit edilmiş `draft` özetine otomatik bağlanır; `cited.md` özetini geçmek yerine boş bırak). Motor hükmü yalnız kayıt/pasaj/kapsam denetimidir; bilimsel doğruluk sertifikası değildir.

Doğrulayıcı ayrıca şunları yapar:
- Kaynaklar listesindeki HER URL'yi `fetch_content` ile yeniden getirir; web URL'lerini atlamaz ve PubMed/DOI kayıtlarıyla yetinmez.
- Bu getirmeleri `kanit_paketi_kur` (birincil yol; yalnızca paketleme mümkün değilse yedek olarak `kaynak_hazirla`) çağrısından ÖNCE tamamlar; **10'dan az snapshot ile doğrulama commit'i yazmaz**.
- Erişilemeyen kaynakları `unverified` olarak işaretler; erişilemeyen kaynak tek başına `Verification: BLOCKED` nedeni değildir.
- Kanal çeşitliliğini denetler: en az 5 farklı veri tabanı kanalı ve kanal kapsamı tablosu yoksa **FATAL** bulgu yazar; kanal denendi ama hata/boş döndüyse MAJOR olarak kaydeder.
- `katip_arastirma` aracının `kanal_durum` işlemiyle gerçek makbuzları okur. Beyan edeceği bir `ok` kanalın makbuzu yoksa o kanalı `katip_science_database_search` ile kendisi çalıştırır; hâlâ makbuz yoksa `n/a` yazar.
- `kanit_paketi_kur` (birincil) veya yedek `kaynak_hazirla`, `<cited>.claims.proposed.json` iskeletini `documentDigest`, `sources` ve `snapshots` hazır olarak yazar. Ajan bu dosyayı düzenler, sıfırdan yazmaz; `claims` en az bir iddia içermelidir. Boş claims `E_CLAIMS_EMPTY`, eksik zorunlu alan `E_SCHEMA` ile reddedilir.
- `Verification: BLOCKED` yalnızca (a) sıfır doğrulanmış kaynak veya (b) FATAL çelişki varsa kullanılır.
- Verify commit'inin `markdown` alanına **tam atıflı belgeyi** veya `outputs/.drafts/<slug>-cited.md` gibi çalışma alanına göreli belge yolunu yazar. Kısa kanıt doğrulama notu ayrı dosyaya (`outputs/.drafts/<slug>-evidence-verification.md`) gider; `-verification.md` inceleme raporunundur. Motor, aday dosyası yoksa ve `markdown` draft'ın en az %60'ı değilse yayını `E_PUBLISH_INPUT` ile reddeder.

## Adım 6: İnceleme

Yalnızca `outputs/.drafts/<slug>-cited.md` var olduktan sonra `reviewer` ajanını bu dosya üzerinde çalıştır.

Şu biçimi kullan:

```json
{
  "agent": "reviewer",
  "async": true,
  "task": "outputs/.drafts/<slug>-cited.md dosyasını doğrula. Kaynak malzemenin aslı outputs/.plans/<slug>.state.json içindeki artifacts.evidence yolundaki commit edilmiş evidence dosyasıdır; markdown alanını kullan. Her alt sorunun kaynak ve pasajla eşleşip eşleşmediğini denetle. Desteksiz iddiaları, mantık boşluklarını, tek kaynağa dayanan kritik iddiaları ve abartılı güveni işaretle. İncelemeyi katip_arastirma(islem: 'inceleme_kaydet') ile kaydet; candidateDigest isteğe bağlıdır ve motor tarafından commit edilmiş draft özetine otomatik bağlanır — cited.md özetini elle geçmek yerine candidateDigest alanını boş bırak. Bu bir hakem değerlendirmesi değil, doğrulama turudur.",
  "output": "outputs/.drafts/<slug>-verification.md"
}
```

Devam etmeden önce incelemenin tamamlanma sonucunu al ve döndürdüğü çıktıyı bul. reviewer FATAL sorunlar işaretlerse teslimden önce bunları düzelt. Yeni attempt için önce `katip arastirma durum <slug>` ile review commit özetini al, sonra `katip arastirma revize <slug> <review-digest> "<gerekçe>"` çalıştır; ardından draft → verify → review zincirini yeniden işle. MAJOR sorunları Açık Sorular bölümünde belirt. MINOR sorunları kabul et.

reviewer düzeltmelerini uygularken çok sayıda değiştirme içeren tek ve dev bir `edit` araç çağrısı yapma. Küçük, yerel düzenlemeleri yalnızca 1-3 basit düzeltme için kullan. Bölüm veya tablo yeniden yazımlarında ya da 3'ten fazla esaslı düzeltmede bunun yerine atıflı taslağı oku ve düzeltilmiş dosyanın tamamını `outputs/.drafts/<slug>-revised.md` olarak yaz.

Son aday, doğrulanmış atıflı belgedir. Reviewer düzeltmelerini uygularken `outputs/.drafts/<slug>-revised.md` yazabilirsin; ancak `teslim` verify commit'indeki doğrulanmış metni yayınlar. Belgeyi değiştiren bir düzeltme yaptıysan yayından önce yeni bir doğrulama turu çalıştırman gerekir.

## Adım 7: Teslim

Son adayı elle kopyalama. Yayını `katip_arastirma(islem: "teslim", slug: "<slug>")` veya `katip arastirma teslim <slug>` ile motor yapar. Motor, verify commit'indeki tam atıflı doğrulanmış belgeyi `outputs/<slug>.md`, inceleme/doğrulama raporunu `outputs/<slug>-verification.md`, kaynak kökenini `outputs/<slug>.provenance.md` olarak atomik yayınlar, doğrulanmış kaynakları varsayılan olarak (`saveToLibrary !== false`, opt-out) `outputs/.library/references.json` deposuna ekler ve `docxExport` ayarında `autoOnDeliver` açıksa etkin kullanıcı ayarlarına göre otomatik DOCX çıktısı (`docxWritten`) üretir (kullanıcı açıkça ek veya farklı bir profil istemedikçe `teslim` sonrasında `katip_docx_kaeu` vb. araçları elle yeniden çağırma). `outputs/` veya `papers/` altındaki final hedefleri doğrudan yazma. Manuel/özel DOCX için `/docx <slug>` (`--profil`, `--stil`, `--kor-hakem`, `--on-kontrol`), sonraki aşamalar için `/tez` veya `/taslak` kullanılabilir.

Ajan kaynak kökeni taslağını `outputs/.drafts/<slug>-provenance.md` dosyasına yaz; motor bu içeriği `## Motor kaydı` bölümüyle birlikte yayınlar:

```markdown
# Kaynak Kökeni: [konu]

- **Tarih:** [tarih]
- **Turlar:** [araştırma turu sayısı]
- **İncelenen kaynaklar:** [sayı ve/veya liste]
- **Kabul edilen kaynaklar:** [sayı ve/veya liste]
- **Reddedilen kaynaklar:** [ölü, doğrulanamayan veya çıkarılan]
- **Verification:** [PASS / PASS WITH NOTES / BLOCKED]
- **Plan:** outputs/.plans/<slug>.md
- **Araştırma dosyaları:** [kullanılan dosyalar]
```

Köken dosyasına iki tablo da eklenir: (a) 18 temel bilim kanalı + genişletilmiş 11 kaynak (`bioc`, `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `opencitations`, `dblp`, `eric`, `iascholar`; 38 kayıtlı akademik kaynak / 20 varsayılan konu kanalı) + `web_search` (varsa `alpha_search`) için tek satırlık kapsam; (b) `aşama (keşif/kimlik/erişim) | görev/tur | kaynak | gerçek sorgu/DOI/ID | durum | dönen | kullanılan | gerekçe` sorgu günlüğü. Bu tablolar `outputs/.plans/<slug>.state.json` içindeki `artifacts.evidence` yolundaki commit edilmiş evidence `markdown`'ından türetilir; çağrı sayısı, dönen kayıt ve tekil çalışma sayısı birbirinin yerine kullanılmaz.

Yanıt vermeden önce tüm gerekli çıktıların diskte var olduğunu doğrula. Doğrulama tamamlanamadıysa `Verification: BLOCKED` veya `PASS WITH NOTES` ayarla ve eksik kontrolleri listele.

Son yanıt kısa olmalıdır: son dosyaya, kaynak kökeni dosyasına ve engellenen kontrollere bağlantı ver. Bağlantılar mutlak `file:///...` URL'leri olmalıdır; `outputs/...` gibi göreli yollar Pi tarafından çözümlenmez ve "This link is invalid" hatası verir.
