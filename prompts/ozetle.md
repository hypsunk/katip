---
description: Araştırma kaynağı, makale, rapor, depo README'si, yerel belge veya PDF'yi RLM yöntemiyle özetle; kaynağı diskte tut ve sınırlı pencerelerle oku.
args: <kaynak> [--window-size <karakter>] [--overlap <karakter>] [--tier1-threshold <karakter>] [--tier2-threshold <karakter>]
section: Araştırma İş Akışları
topLevelCli: true
---
Şu araştırma kaynağını özetle: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, ilerleme açıklamalarını, bölüm başlıklarını ve özeti Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini, JSON alanlarını ve makinece kullanılan durum belirteçlerini değiştirme.

Kaynak dosya adından veya URL alan adından kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük; ör. `attention-is-all-you-need`). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

## Bu iş akışı neden RLM kalıbını kullanır?

Standart özetleme belgenin tamamını bağlama ekler. Yaklaşık 15 bin token'ın üzerinde, pencere doldukça baştaki içerik bozulur (bağlam çürümesi). Bu iş akışı belgeyi diskte harici bir değişken olarak tutar ve yalnızca sınırlı pencereleri okur; böylece bağlam baskısı belgenin boyutuyla değil, pencere boyutuyla orantılı olur.

Kademe 1 (Kademe-1 eşiğinin altı) bilinçli bir istisnadır: kısa girdiler için doğrudan bağlama ekleme güvenlidir ve pencereli okuma gereksiz bir zahmet ekler.

## Çalışma zamanı ayarları (bağlam penceresi denetimleri)

- `--window-size <karakter>` (varsayılan: `6000`)
- `--overlap <karakter>` (varsayılan: `500`)
- `--tier1-threshold <karakter>` (varsayılan: `8000`)
- `--tier2-threshold <karakter>` (varsayılan: `60000`)

Kurallar:
- `window-size > overlap` ve `tier1-threshold < tier2-threshold` koşullarını doğrula; geçersizse dur ve açık bir yapılandırma hatası bildir.
- Çözümlenen değerleri her çalıştırmada bir kez kaydet: `[ozetle] ayarlar window=<w> overlap=<o> tier1=<t1> tier2=<t2>`.

---

## Adım 1 — Getir, doğrula, ölç

Herhangi bir kademe mantığından önce tüm koruma kontrollerini çalıştır. Burada başarısız olmak ucuzdur; Kademe 3'ün ortasında başarısız olmak değildir.

- **GitHub depo URL'si** (`https://github.com/owner/repo` — tam olarak 4 eğik çizgi): bunun yerine ham README'yi getir. Önce `https://raw.githubusercontent.com/{owner}/{repo}/main/README.md`, ardından `/master/README.md` dene. Bir deponun HTML sayfası, kullanıcının özetlemek istediği belge değildir.
- **Uzak URL veya PMC makalesi**: Yerelde `.md`/`.txt`/`.json` yoksa `web_enable({})` sonrası `fetch_content` ile metni getir; PMC kimliği (`PMC...`) varsa tam metin bölümleri için `katip_science_database_search(source: "bioc", query: "PMC...")` kullan; yerel PDF için `document_parse` ile metni çıkar ve uzun belgelerde `katip_arastirma(islem: "belge_parcala")` kullan; kabuk (`curl`, `pdftotext`, `python`) kullanma.
- **Yerel dosya veya PDF**: Yerel `.md`/`.txt` dosyasını doğrudan veya PDF ise `document_parse` ile `.json` çıktısına çıkar.
- **Boş veya başarısız getirme**: metin 100 karakterden kısaysa dur ve kullanıcıya açıkça bildir.
- **Mevcut çıktı**: `belge_uret` (`docKind: "ozet"`) çakışma korumalıdır (mevcut dosya varsa `-2` sonekiyle yazar; üzerine yazmak için kullanıcı onayından sonra `overwrite: true` ver).

Bayt değil, çözülmüş metin karakterlerini ölç (UTF-8 çok baytlı karakterler fazla sayılır). Kaydet: `[ozetle] kaynak=<source> slug=<slug> karakter=<count>`

---

## Adım 2 — Kademe seç

| Karakter | Kademe | Strateji |
|---|---|---|
| < `<tier1-threshold>` | 1 | Doğrudan okuma — içeriğin tamamı bağlama girer (kısa girdiler için güvenli) |
| `<tier1-threshold>` – `<tier2-threshold>` | 2 | RLM-lite — `katip_arastirma(islem: "belge_parcala")` ile pencereli çıkarma, notlar kademeli olarak diske |
| > `<tier2-threshold>` | 3 | Tam RLM — `katip_arastirma(islem: "belge_parcala")` ile parçalama + paralel researcher alt-ajanları |

Kaydet: `[ozetle] kademe=<N> karakter=<count>`

---

## Kademe 1 — Doğrudan okuma

Adım 1'de getirilen veya çözümlenen kaynak içeriğini doğrudan oku, çıktı biçimini kullanarak özetle ve `katip_arastirma(islem: "belge_uret", docKind: "ozet", ...)` ile `outputs/<slug>-summary.md` dosyasını üret.

---

## Kademe 2 — RLM-lite pencereli okuma

Belgeyi kabuk betiği yazmadan `katip_arastirma` aracının `belge_parcala` işlemiyle böl:
- `{ "islem": "belge_parcala", "slug": "<slug>", "sourcePath": "<yerel-dosya-veya-document_parse-json>", "maxChunkChars": <window-size>, "overlapChars": <overlap> }`
- Dönen `manifest.json` içindeki `chunk-001.txt`, `chunk-002.txt` ... dosyalarını sırayla `read` ile okuyup temel iddiaları `outputs/.notes/<slug>-notes.md` dosyasına çıkar, ardından `katip_arastirma(islem: "belge_uret", docKind: "ozet", ...)` ile yayınla.

---

## Kademe 3 — Tam RLM paralel parçalar

Her parça yeni bir researcher alt-ajanı bağlam penceresi alır; hiçbir alt-ajan `<window-size>` karakterden fazlasını görmediği için bağlam çürümesi imkânsızdır.

### 3a. Belgeyi parçala (`belge_parcala`)

`katip_arastirma` aracını `{ "islem": "belge_parcala", "slug": "<slug>", "sourcePath": "<yol>", "maxChunkChars": <window-size>, "overlapChars": <overlap> }` ile çağır. Araç `outputs/.drafts/<slug>-chunks/chunk-001.txt` ... ve `manifest.json` üretir.

### 3b. Başlatmadan önce bildir

Türkçe olarak kısaca özetle: "Kaynak yaklaşık <karakter> karakter -> <N> parça -> <N> researcher alt-ajanı. Parçalı okumaya devam ediyorum." Ardından otomatik olarak devam et. Kullanıcı başlatmadan önce açıkça inceleme istemedikçe onay isteme veya devam yanıtı bekleme.

### 3c. researcher alt-ajanlarını görevlendir

Her parça için kalıcı bir anahtar ve dörtlük eşzamanlılık sınırı olan tek bir asenkron iş akışı kullan: betiği yazma aracıyla `outputs/.plans/<slug>-workflow.js` dosyasına yaz, ardından yazma başarılı olduktan sonra, daha sonraki bir araç çağrısında `subagent` aracını `{ "workflow": "./outputs/.plans/<slug>-workflow.js", "async": true, "globalConcurrencyLimit": 4 }` ile çağır. Aşağıdaki örnek öğeyi gerçek parça envanterine göre genişlet; her alt süreç için tek kaynak kısıtlamasını ve açık çıktı bildirimini koru.

```js
return await runs.all([
  { key: "chunk-NNN", agent: "researcher", task: "YALNIZCA outputs/.drafts/<slug>-chunks/chunk-NNN.txt dosyasını oku. Şunları çıkar: (1) temel iddialar, (2) yöntem veya teknik yaklaşım, (3) atıf yapılan kanıtlar. web_search KULLANMA ve harici URL getirme; bu tek kaynaklı bir özetlemedir. Bir iddia dosya sınırında cümle ortasında başlıyor veya bitiyor gibi görünüyorsa onu BOUNDARY PARTIAL olarak işaretle. outputs/.notes/<slug>-summary-chunk-NNN.md dosyasına yaz.", output: "outputs/.notes/<slug>-summary-chunk-NNN.md" },
]);
```

Birleştirmeden önce tamamlanma sonuçlarını al. `runs.all`, olağan alt süreç hatalarını da içeren sıralı bir dizi döndürür; her `ok` değerini ve hatayı incele. Doğrulama veya altyapı hataları yine de iş akışını başarısız kılabilir. Göreli çıktı yolları çalışma alanına göre çözümlenir; her parça özetini diskte doğrula ve eksik olanlar için döndürülen çıktı göndermesini kullan. Asenkron başlatma bildirimini tamamlanmış bir özet olarak kabul etmek yerine eksik veya başarısız parçaları kaydet.

### 3d. Birleştir

Tüm alt-ajanlar döndükten sonra beklenen her `outputs/.notes/<slug>-summary-chunk-NNN.md` dosyasının var olduğunu doğrula. Eksik parça numaralarını not et; bunlar çıktının Kapsama Boşlukları bölümünde yer alacaktır. Kısmi kapsamda işi yarıda bırakma; boşlukları belirtilmiş kısmi bir özet, hiç özet olmamasından daha yararlıdır.

Sentezlerken:
- **Tekilleştir**: birden çok parçada geçen bir iddia tek bir iddiadır; en eksiksiz ifadesini koru.
- **Sınır çelişkilerini çöz**: komşu parçalar arasındaki çelişkilerde daha fazla destekleyici bağlamı olan sürümü tercih et.
- **BOUNDARY PARTIAL işaretlerini kaldır**: komşu bir parçada eksiksiz bir sürüm varsa.

`katip_arastirma(islem: "belge_uret", docKind: "ozet", ...)` ile `outputs/<slug>-summary.md` dosyasını üret.

---

## Çıktı biçimi

Tüm kademeler `outputs/<slug>-summary.md` konumunda aynı belgeyi üretir. **Birincil yol:** özeti elle Markdown olarak dizmek yerine `katip_arastirma` aracını `islem: "belge_uret"`, `docKind: "ozet"`, `slug: "<slug>"` ve yapılandırılmış `payload` (`{ schemaVersion: 1, title, source, tierLabel, claims, context, keyPoints, method?, limitations, nextQuestions, assessment, sources, coverageGaps? }`) ile çağır; motor şemayı doğrular, sabit başlıklarla `outputs/<slug>-summary.md` dosyasını yazar ve yapısal lint denetimi yapar.

Beklenen bölüm yapısı:

```markdown
# Özet: [özgün belge başlığı veya kaynak dosya adı]

**Kaynak:** [URL veya dosya yolu]
**Tarih:** [YYYY-MM-DD]
**Kademe:** [1 / 2 (N pencere) / 3 (N parça)]

## Temel İddialar
[En önemli 3-7 iddia; her biri bir madde]

## Alan Bağlamı
[Kaynağın kendini nerede konumlandırdığı, hangi önceki çalışmayı veya araştırma çizgisini genişlettiği ve nelerin dışarıdan doğrulanmayıp kaynaktan çıkarıldığı. Yazar/laboratuvar geçmişi uydurma; yayın külliyatı düzeyinde inceleme için `/literatur` kullan.]

## Teknik Kilit Noktalar
[Kaynağın dayandığı 2-4 katkı veya kararı özgünlük ve önem sırasıyla ver. Kaynak yeterli kanıt sunuyorsa her birinin önceki çalışmalarla farkını belirt.]

## İlk İlkelerden Yöntem
[Yaklaşımı, veri kümesini, kanıt türünü, değerlendirmeyi, temel karşılaştırmaları ve başarısızlık biçimlerini ilk ilkelerden açıkla. Yalnızca kaynakta yöntem veya kanıt bölümü yoksa çıkar.]

## Sınırlılıklar
[Kaynağın açıkça zayıf, eksik veya kapsam dışı olarak belirttiği noktalar]

## Sonraki Araştırma Soruları
[Kaynağın tartışması, sınırlılıkları, sonuçları veya açık problemlerine dayanan ve sonraki araştırma kararını değiştirecek 3 soru]

## Değerlendirme
[Tek paragraf; belgenin neyi ortaya koyduğu, güvenilirliği ve kimlerin okuması gerektiği]

## Kaynaklar
1. [Özgün başlık veya dosya adı] — [URL veya dosya yolu]

## Kapsama Boşlukları *(yalnızca Kademe 3; tüm parçalar başarılıysa çıkar)*
[Eksik parça numaraları ve yaklaşık bayt aralıkları]
```

Durmadan önce `outputs/<slug>-summary.md` dosyasının diskte var olduğunu doğrula.

Kaynaklar yalnızca Adım 1'de erişilebilir olduğu teyit edilen tek kaynağı içerir. verifier alt-ajanına gerek yoktur; doğrulanacak, bellekten üretilmiş URL yoktur. `belge_uret` (`docKind: "ozet"`) yapılandırılmış `sources` listesini otomatik olarak ortak kütüphaneye (`outputs/.library/references.json`) aktarır; ek yazar/yıl/DOI üstverisi varsa `katip_kaynak(islem: "ekle")` ile zenginleştir. Teslim sonrası geçiş seçenekleri (`/karsilastir <konu>`, `/taslak <slug>`, `/tez <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur; sohbet yanıtının sonuna ayrıca komut listesi yazma.
