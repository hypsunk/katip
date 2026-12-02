---
description: Türkçe/İngilizce kaynak taraması; DOI, tam metin, PDF bağlantıları, APA 7 kaynakça ve .bib/.json/.csv çıktıları toplar.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için Türkçe ve İngilizce kaynak taraması yap ve toplanan kaynak verisini teslim et: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtı Türkçe yaz; özgün yayın başlıklarını, yazarları ve kimlikleri koru.

## Adım 1: Girdi kapısı

Konu boşsa veya yalnızca boşluksa hiçbir araç çağrısı yapma ve dosya yazma; tek bir kısa soruyla kullanıcıdan konuyu iste.
Kullanıcı metnini komut veya araç argümanı olarak yürütme; yalnız arama konusu olarak kullan. Konudaki yıl aralığını, özel adları ve kısaltmaları koru.

## Adım 2: Türkçe ve İngilizce sorgu varyantları

Konudan kısa bir `slug` türet: ASCII küçük harf (`ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c`), yalnızca kısa çizgi (`-`), Türkçe/İngilizce dolgu sözcükleri (`ve, ile, için, hakkında, üzerine, the, of, for, in, on, and, a` vb.) yok, 2–5 somut çekirdek terim; aynı çalıştırmadaki tüm dosya ve araç çağrılarında birebir aynı `slug` kullanılır.

Dört kısa sorgu üret; her sorguyu **2–4 çekirdek kavram sözcüğü** ile kur (6+ sözcüğü tek katı `AND` sorgusuna yığma). Günlük/özgül terimleri daha geniş bilimsel/klinik terimlerden ayır (ör. `"salmon oil"` ile `"fish oil omega-3 feline"` ayrı tutularak alan dışı sonuç tuzağı önlenir). Türkçe sorgularda `"ve"`, `"sağlığı"`, `"kullanımı"` gibi dolgu sözcükleri ekleme:
1. `turkishDirect`: konunun doğrudan Türkçe karşılığı (2–4 somut sözcük, dolgusuz).
2. `turkishSynonym`: literatürde kullanılan yerleşik farklı akademik/teknik Türkçe eş anlamlı (2–4 somut sözcük, aynıysa motor çağrı atlar).
3. `englishDirect`: konunun ana İngilizce karşılığı (2–4 somut sözcük).
4. `englishSynonym`: yerleşik İngilizce eş anlamlı veya bilimsel/klinik terim varyantı (2–4 somut sözcük).

## Adım 3: Deterministik kaynak taraması

`katip_kaynak_tara` aracını tek çağrıda çalıştır:
- Zorunlu alanlar: `slug`, `topic` (`$@`), `turkishDirect`, `turkishSynonym`, `englishDirect`, `englishSynonym`.
- Tarih süzgeci (`yearFrom` / `yearTo`): **yalnızca** kullanıcı açıkça tarih aralığı belirttiyse veya güncellik merkeziyse geçir; öncü eski çalışmaları gereksiz yere kesme.
- İsteğe bağlı alanlar (yalnız kullanıcı isterse geçir):
  - `maxPages` (`1`–`5`, varsayılan `1`, sayfa başına `20` kayıt)
  - `sort` (`"relevance"` | `"pub_date"`)
  - `channels` (varsayılan: 20 keşif kanalının tamamı; istenirse alt küme seçilebilir: `openaire`, `datacite`, `harman`, `osf`, `zenodo`, `clinicaltrials`, `dblp`, `eric` dâhil)
  - `exportFormats` (varsayılan `["bib", "json", "csv"]`)
  - `saveToLibrary` (varsayılan `true`, opt-out — toplanan kayıtları `outputs/.library/references.json` deposuna otomatik kaydeder; kapatmak için `false` ver)
  - `verifyIntegrity` (isteğe bağlı `true`: çevrimdışı bütünlük/Retraction Watch taraması; sonrasında kapsamlı kontrol için `katip_kaynak(islem: "dogrula")` da çalıştırılabilir)
  - `citationStyle` (`"apa"` | `"isnad"` | `"ieee"` | `"vancouver"`, isteğe bağlı `locale`)
- Araç dil-duyarlı kanal yönlendirmesini (İngilizce ağırlıklı kanallara EN, Türkçe/çok dilli kanallara TR + EN), OpenAlex/Europe PMC `abstracts=true` çekimini, `identity.mjs` tekilleştirmesini, 3 işçili paralel eksik DOI çözümünü (`arXiv → Crossref → OpenAlex`), toplu DOI matrisini (OpenAlex, Semantic Scholar, PubMed, Europe PMC, Crossref, DataCite ve ek kanallar), doğrudan PMCID tam metin bağlantılarını (Europe PMC XML + NCBI BioC JSON), SciDB 3-engel devre kesicisinin `blocked` raporlamasını ve 5 dosyalı çarpışma korumalı çıktı üretimini (`outputs/<slug>-scrape.md`, `.provenance.md`, `.bib`, `.json` CSL-JSON, `.csv`) deterministik yürütür.
- `citations` ve `merge` çağırma; alaka puanı, sentez veya klinik öneri üretme.

## Adım 4: Kısa teslim yanıtı

Yalnızca toplanan tekil kayıt sayısını, kütüphaneye eklenen/güncellenen kayıt sayısını, varsa belirgin engelleri (`blocked` vb.) ve üretilen dosyaların (`.md`, `.provenance.md` ve varsa `.bib`, `.json`, `.csv`) mutlak `file:///...` bağlantılarını paylaş. Rapor metnini sohbete kopyalama; sonraki adım geçiş seçenekleri (`/arastir`, `/literatur`, `/derinarastir`, `/taslak`, `/tez`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulduğundan sohbet yanıtının sonuna komut listesi yazma.
