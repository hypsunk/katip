---
description: Literatür taraması; konu haritalama, hızlı inceleme, kapsam taraması, sistemli derleme, yazar/laboratuvar külliyatı ve güncelleme kipleri.
args: <konu-laboratuvar-veya-yazar> [kip:<konu|hizli|kapsam|sistemli|kulliyat|guncelle>]
section: Araştırma İş Akışları
topLevelCli: true
---
Şu girdi için literatür taraması yap: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları, dergi adlarını ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini, JSON alanlarını ve `Verification: PASS`, `PASS WITH NOTES`, `BLOCKED`, `N/A` gibi makinece kullanılan belirteçleri değiştirme.

Konudan kısa bir `slug` türet: ASCII küçük harf (`ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c`), yalnızca kısa çizgi (`-`), Türkçe/İngilizce dolgu sözcükleri (`ve, ile, için, hakkında, üzerine, the, of, for, in, on, and, a` vb.) yok, 2–5 somut çekirdek terim. Bu çalıştırmadaki tüm dosyalar ve araç çağrıları için birebir aynı `slug` kullanılır.

## Kip seçimi

Girdide `kip:<ad>` varsa onu kip olarak ayır. Kabul edilen kipler ve eş adları:

| Kip | Eş adlar | Ne zaman | Asgari raporlama |
| --- | --- | --- | --- |
| `konu` (varsayılan) | `tarama`, `harita` | Alan haritası; uzlaşı, ayrışma ve boşluk | İzlenebilir arama + kar topu |
| `hizli` | `hizli-tarama`, `rapid` | Karar için hızlı ama izlenebilir kanıt | Kısayol tablosu + kanıt tablosu |
| `kapsam` | `scoping`, `kapsam-taramasi` | "Neler var?", kavram ve kanıt türü haritası | PCC + çizelge + PRISMA-ScR sayıları |
| `sistemli` | `sistematik`, `systematic` | Etkililik/kanıt hükmü; tek, yanıtlanabilir soru | Protokol + PRISMA 2020/S + risk değerlendirmesi |
| `kulliyat` | `yazar`, `lab`, `corpus` | Yazar, laboratuvar veya kurumun yayın gidişatı | Kimlik + yayın günlüğü + gidişat haritası |
| `guncelle` | `update`, `tazele` | Önceki taramayı tarih kesitinden tazeleme | Delta tablosu + değişen hükümler |

Kurallar:
- `kip:` yoksa: girdi bir kişi, laboratuvar, ekip, kurum sayfası veya yazar profili gibi görünüyorsa `kulliyat`; aksi hâlde `konu`.
- Yalnızca hızlı bir alaka listesi ve eşik üstü özet isteniyorsa `/arastir` kullan; bu iş akışını başlatma.
- `sistemli` ve `kapsam` kiplerinde kullanıcı istemeden klinik tanı/tedavi önerisi verme; kanıt türlerini (kılavuz, sistematik derleme, RCT, gözlemsel çalışma, ön baskı) ayır ve korunan hasta bilgisi isteme.
- `guncelle` için `outputs/<slug>.md` ve `outputs/<slug>.provenance.md` ara. Yoksa kullanıcıyı bekletme: `konu` kipine düş, bunu raporda ve kaynak kökeninde açıkça yaz.

## Ortak yürütme

1. **Plan/protokol** — `hizli` dışındaki kiplerde `outputs/.plans/<slug>.md` (`guncelle` için `outputs/.plans/<slug>-guncel.md`) yaz. İçerik: soru ve kapsam, kip, dahil/hariç ölçütleri, kavram blokları, kaynaklar, tarama kuralı, sentez yöntemi, durdurma ölçütü, görev çizelgesi ve doğrulama günlüğü. `sistemli` için ayrıca PICO/PICOS (uygun değilse gerekçeli soru çerçevesi), veri kalemleri, risk değerlendirmesi ve kesinlik yöntemi. `guncelle` için önceki dosyalardan kesit tarihini, sorguları ve ölçütleri çıkar. Planı birkaç satırda özetle ve aynı turda araç çağrısıyla devam et; yalnızca kullanıcı açıkça plan incelemesi istediyse onay bekle.
2. **Arama stratejisi** — Sorudan 3-6 kavram bloğu kur. Her blok için Türkçe ve İngilizce eş anlamlılar, kısaltmalar, yazım varyantları ve varsa kontrollü sözlük terimlerini yaz. Blok içinde `OR`, bloklar arasında `AND` kullan; `NOT` yalnızca gerekçesiyle ve elenen kayıtlar kontrol edilerek kullanılır. Her blok en az iki farklı ifadeyle çalıştırılır. PICO/PCC öğelerinin tamamını ayrı blok yapmak zorunlu değildir; sonuç ve karşılaştırıcı çoğu zaman başlık/özet düzeyinde güvenilir indekslenmez, bu yüzden blok sayısını gerekçelendir. Keyfî tarih sınırı koyma: `konu` ve `hizli` için son 10 yıla öncelik ver, daha eski öncü çalışmaları kar topuyla ekle; `sistemli` ve `kapsam` için sınır yalnızca soru gerektiriyorsa ve gerekçesiyle kullanılır. Dil sınırı koyma; erişilebilen diğer dillerdeki kayıtları da dahil et, zorunlu bir sınır varsa gerekçelendir ve uygunluk ölçütünde de tartış.
3. **Kaynak kapsamı** — Aynı `slug` için daha önceki `/arastir` (`outputs/.drafts/<slug>-inventory.json`) veya `/scrape` (`outputs/<slug>-scrape.json`) tohum envanteri varsa sıfırdan taramak yerine mevcut kayıtları devralıp eksik kanalları tamamla. Kapsamlı çoklu kanal keşfi için birincil deterministik yol olarak `katip_kesif_yurut` (20 konu kanalını paralel tarar) ve kimlik/erişim uzlaştırması için `katip_kimlik_uzlastir` kullanılabilir; tekil veya hedefli sorgular için aşağıdaki matristen konuya uyanları seçip `katip_science_database_search` ile çalıştır. Uzun PDF/tam metin okumalarda `katip_arastirma(islem: "belge_parcala", sourcePath: "<yol>")`, biyomedikal tam metin erişiminde `source: "bioc"` kullan. `katip_kesif_yurut` ve `katip_science_database_search` çağrılarında her sorguyu **2–4 çekirdek kavram sözcüğü** ile kur (6+ sözcüğü tek katı `AND` sorgusuna yığma); `katip_kesif_yurut` içinde `extraEnglishQueries` (1–2 tamamlayıcı İngilizce varyant) kullan, günlük/özgül terimleri geniş bilimsel/klinik terimlerden ayır (ör. `"salmon oil"` vs `"fish oil omega-3 feline"`), `turkishDirect` ve farklı akademik `turkishSynonym` için `"ve"`, `"sağlığı"`, `"kullanımı"` gibi dolgu sözcükleri olmadan 2–4 somut sözcük ver ve `yearFrom`/`yearTo` yalnızca kullanıcı tarih aralığı istediğinde veya güncellik merkeziyse geçir. Her kavram bloğunu en az iki bağımsız dizinde çalıştır; `sistemli` için en az dört bağımsız dizin kullan. `konu`, `hizli`, `kapsam` ve `sistemli` kiplerinde Türkçe literatürü ayrı bir blok olarak tara ve sonucu "Türkçe literatür" başlığı altında görünür tut; `kulliyat` ve `guncelle` kiplerinde önceki kapsamı izle.

| Alan | Önce kullan | Not |
| --- | --- | --- |
| Genel CS/ML | `katip_science_database_search` `source:"semanticscholar"` (varsayılan atıf sıralı; güncellik için `sort:"pub_date"`) | Atıf sıralaması yalnızca öncü çalışma bulmak içindir; `sistemli`/`kapsam` taramasında `sort:"relevance"` kullan ve 100 kayıt penceresini yıl bloklarına böl. relevance ucu düz metin arar, Boolean kabul etmez |
| Kavramsal/geniş eşleşme | `source:"openalex"`, `query:"semantic: <soru>"` | `semantic:` en çok 50 sonuç, sıralama yok; kapsamlı tarama için `openalex_search_works:` ve yıl blokları, sayfalama için `offset` kullan |
| Kesin OpenAlex komutları | `openalex_search_works:`, `openalex_get_work:`, `openalex_citations:`, `openalex_references:`, `openalex_search_authors:`, `openalex_get_author:` | Yazar/külliyat ve atıf zinciri için birincil yol |
| Açık erişim | `source:"doaj"`, `source:"core"` | DOAJ ve CORE konu ve DOI araması yapar; CORE anahtarsız çalışır, 401/403/429 alırsa `CORE_API_KEY` gerekir. Bu ikisi konu kanalı sayılır |
| Biyomedikal | `source:"pubmed"` (`[tiab]`, `[mh]`, `[au]`, tarih etiketleri), `source:"europepmc"` | MeSH terimlerini serbest metinle birlikte kullan; `[mh]` hiyerarşiyi açar |
| Ön baskı | `source:"biorxiv"`, `source:"medrxiv"` | Normal konu sorgusu Europe PMC ön baskı indeksinde tarih sınırı olmadan yürür; eski çalışmalar da erişilebilir. Tarihi `date_from=`/`date_to=` (veya `from=`/`to=`), `YYYY-MM-DD..YYYY-MM-DD` ya da `recent_days=` ile daralt. Yalnız `category=`/`recent_count=` native kipleri dönen tek native sayfayla sınırlıdır. Etkin sorguyu ve indeks kökenini (`searchMode`, `provenance.resolvedVia`) kaydet; "60 gün tarandı" yazma. Ön baskıyı hakemli yayınla eşitleme; yayımlanmış DOI varsa ayrıca bağla |
| Türkçe | `source:"trdizin"`, `source:"yoktez"`, `source:"dergipark"`, `source:"harman"` | Her birinde İngilizce kavram sorgusunu, doğrudan Türkçe karşılığını ve yerleşik Türkçe eş anlamlı varyantı ayrı çağrılarla çalıştır. DergiPark konu araması OpenAlex dizini üzerinden yürür; ULAKBİM Harman ulusal açık arşivleri tarar; YÖK Tez en iyi çaba HTML kaynağıdır, sayfa yapısı değişirse bunu kapsam notuna yaz |
| Genişletilmiş konu/veri kaynakları | `source:"openaire"`, `source:"datacite"`, `source:"osf"`, `source:"zenodo"`, `source:"clinicaltrials"`, `source:"dblp"`, `source:"eric"`, `source:"bioc"`, `source:"opencitations"` | Konuya uygun genişletilmiş kanallar (`katip_kesif_yurut` içinde de kapsanır): `openaire`/`zenodo`/`osf`/`datacite` (açık araştırma çıktıları ve veri kümeleri), `clinicaltrials` (klinik çalışmalar), `dblp` (CS/ML), `eric` (eğitim), `bioc` (biyomedikal tam metin), `opencitations` (atıf bağlantıları) |
| DOI/kimlik | `source:"crossref"`, `source:"arxiv"`, `source:"scidb"`, `source:"unpaywall"` | Bunlar konu araması değil, kimlik/erişim çözümüdür; konu taraması sayılmaz. arXiv, DOI verildiğinde önce Semantic Scholar üzerinden arXiv kimliğine çözer. `unpaywall` yalnız DOI alır ve `UNPAYWALL_EMAIL` ister; eksikse kanalı gerekçeli `blocked` yaz |
| Web/gri | `web_search`, `fetch_content` | Kurum/ajans sayfaları, tezler, raporlar, konferans sayfaları; her iddiayı kalıcı URL ile bağla |
| Çok dizinli tekrar | `source:"merge"` (en çok 5 kaynak, sonuç ≤100) | Tekilleştirmeyi kendi DOI/PMID/başlık kontrolünle doğrula; `merge` çıktısına körlemesine güvenme |
| alphaXiv | Varsa `alpha_search` | Oturum yoksa kapsam tablosunda "kullanılamadı" yaz |

Araç sınırları: tek aramada `offset + limit ≤ 100`; Semantic Scholar relevance penceresi 100; `citations` tek çağrıda en çok 100 atıf; `integrity` tek çağrıda en çok 20 DOI. 100'ü aşan kümeleri yıl veya kavram bloklarına böl ve her bloğu ayrı satır olarak günlüğe yaz. Sınıra takıldığında "ilk N kayıt tarandı" yaz; "tümü tarandı" deme. Bir kaynak hata verirse durma; kalanlarla devam et ve hatayı kapsam tablosuna yaz.

Görev devri: Tarama, sentezden önce makale ön elemesini devretmeye değecek kadar genişse `researcher` alt ajanlarını kullan. Her researcher'a `outputs/.drafts/<slug>-research-<konu>.md` çıktı yolu ver ve yalnızca arama/kanıt toplama görevi ver. Protokol, kavram blokları, tekilleştirme, tarama kararları ve sentez ana ajanda kalır. `kulliyat` için kimlik çözümü ana ajanın sorumluluğundadır; yayın günlüğünü sentezden önce `notes/<slug>-publications.md` olarak yaz.

4. **Arama günlüğü** — Her çağrı için şu satırı tut: tur, tarih, kaynak/platform, tam sorgu, sınırlar, toplam eşleşme (`totalCount`), dönen kayıt (`returned`), tekilleştirme sonrası, taranan, dahil, not. "Getirilen" ile "dönen"i karıştırma: 2.000 eşleşmenin ilk 100'ü tarandıysa "100 kayıt tarandı; 2.000 eşleşmenin ilk 100'ü" yaz. `sistemli` ve `kapsam` için bu günlüğü `outputs/.drafts/<slug>-screening.md` dosyasına yaz; diğer kiplerde raporun ekinde tablo olarak ver. Sorguyu sonradan yeniden kurma; çalıştırıldığı hâliyle kaydet.
5. **Tekilleştirme** — Sıra: DOI (küçük harf, önek/tırnak temizliği) → arXiv kimliği (sürüm eki atılır) → PMID/PMCID → normalize başlık + ilk yazar + yıl. Başlığı tek başına anahtar yapma; Türkçe `İ/ı` katlamasını yalnızca karşılaştırmada kullan, görünen başlığı koru. Ön baskı ile hakemli sürümü birleştirme; iki kayıt olarak tut ve yayımlanmış DOI ile ilişkilendir. Tekilleştirme öncesi/sonrası sayıyı ve kullanılan anahtarı yaz.
6. **Tarama** — Ölçütleri aramadan önce yaz. Başlık/özette cömert ol; şüpheli kaydı tam metne taşı. Tam metinde her dışlama için tek birincil gerekçe kodu kullan: `E1` duplicate, `E2` kapsam/PICO dışı, `E3` yanlış tasarım, `E4` yanlış popülasyon, `E5` yanlış müdahale/maruziyet, `E6` yanlış karşılaştırıcı, `E7` yanlış sonuç, `E8` ampirik değil, `E9` tam metin erişilemedi, `E10` dil, `E11` geri çekilmiş (ifade endişesi yalnızca protokol dışlıyorsa), `E12` veri kullanılamaz, `E13` aynı çalışmanın ikincil raporu, `E14` tarih aralığı dışı. Kullanılabilir sonuç verisi yok diye çalışmayı dışlama; dahil et ve yalnızca nicel sentez dışı bırakıldığını gerekçelendir.
   - `sistemli`: 6-8 makaleyle pilot kalibrasyon yap; başlık/özette geri çağırmayı öncele, tam metinde ölçütleri sıkı uygula. İkinci geçişi ayrı bir turda yap ve kararları kaydet. Tam metin kararlarının en az %20'sini `reviewer` alt ajanına bağımsız kontrol ettir; uyum farkını yaz. Bağımsız ikinci tarayıcı yoksa bunu tek değerlendirici sınırlaması olarak raporla.
   - `kapsam`: tek geçiş yeterli; çizelgeleme yap, kalite değerlendirmesi yapma.
   - `hizli`: tek geçiş + %20 örnek doğrulama; kısayolları tablolaştır.
   - `konu`/`kulliyat`: alaka önceliklendirmesi yap, yine de dışlama gerekçesini yaz.
7. **Kar topu** — 3-5 tohum makale seç (en merkezi, farklı yıl/yayıncı). Geriye zincir: `source:"openalex"`, `query:"openalex_references:W..."`; ileriye zincir: `source:"citations"`, `query:"DOI:..."` (veya `ARXIV:`, `PMID:`). Dönen `records_truncated`/kesik bilgisini kontrol et; kesikse "tam atıf grafiği taranmadı" yaz. En çok iki tur çalıştır; iki ardışık turda yeni dahil kayıt yoksa dur. `konu` ve `sistemli` için zorunlu, `kapsam` için yalnızca kavram netleştirmede isteğe bağlı, `hizli` için tek tur isteğe bağlı.
8. **Bütünlük** — Sentezden önce ve teslimden önce `source:"integrity"` ile DOI'leri en çok 20'lik gruplar hâlinde denetle. `retracted` kaydı kanıt olarak kullanma; `expression_of_concern` kullanılırsa açık uyarı ver; `corrected` kaydın düzeltilmiş sürümünü kullan; `clean` ile `unknown` ayrı raporlanır. Ön baskı/hakemli ayrımını her kayıtta görünür tut.
9. **Kalite değerlendirmesi** — `sistemli` için zorunlu; `konu` için kanıt gücü notu; `kapsam` ve `hizli` için yapılmadığını yaz; `kulliyat` için yöntem sağlamlığı notu; `guncelle` için önceki değerlendirmeyi aynı araçla sürdür.
   - RCT → RoB 2 (sonuç düzeyi, beş alan, ITT/per-protocol hedefi).
   - Randomize olmayan müdahale → ROBINS-I (hedef deneme, 2016'nın yedi alanı; V2 taslaksa not düş).
   - Derleme/şemsiye → AMSTAR 2 (16 madde, yedi kritik alan; toplam skor üretme).
   - Diğer tasarımlar → tasarıma uygun JBI kontrol listesi; madde sayısını uydurma.
   - ML/tahmin modeli → PROBAST + TRIPOD+AI; genel ML/CS için resmî tek bir risk aracı olmadığını belirt.
   - ML/CS ek kontroller: baseline aynı veri bölmesi/ön işleme/hesaplama bütçesiyle ayarlandı mı; ablation ayrı model ailesi olarak ayarlandı mı; veri sızıntısı (zaman, grup, ön işleme, hedef sızıntısı) var mı; çoklu seed/bölme ve belirsizlik raporlandı mı; kod/veri/hesaplama bütçesi açık mı.
   Tablo sütunları: çalışma, tasarım, araç, alan kararları, genel karar, gerekçe. "Kalite puanı" üretme; alan kararlarını gerekçelendir.
10. **Sentez** — Uzlaşı, görüş ayrılığı ve açık soruları ayrı bölümlerde ver. Kanıtı tasarım ve kaliteye göre ağırlıklandır; istatistiksel anlamlılığa dayalı oy sayımı yapma. Birbiriyle uyumlu olmayan sonuçları tek etki tahmininde birleştirme. Etki büyüklüğü, güven aralığı ve örneklem varsa aynen aktar; yoksa sayı uydurma. Nedensel iddiayı ilişki iddiasından ayır; çıkarımı `[çıkarım]` olarak işaretle. Ön baskı bulgusunu hakemli kanıtmış gibi sunma.
    - `sistemli`: Sentez yöntemini protokolde belirle. Meta-analiz yalnızca klinik/yöntembilimsel olarak yeterince benzer çalışmalarda ve veriler eksiksiz çıkarıldıysa yapılır; etki ölçütü, model, heterojenlik, alt grup/meta-regresyon, duyarlılık ve yazılım yazılır. Hesaplanmadıysa "meta-analiz yapılmadı" de; sahte istatistik üretme. Nitel sentezde satır satır kodlama → betimleyici temalar → analitik temalar izini koru. Her önemli sonuç için GRADE high/moderate/low/very low ve SoF tablosu üret; beş düşürme ve üç yükseltme alanını gerekçele.
    - `kapsam`: betimsel harita ve kategori matrisi üret; etkililik veya "en iyi yöntem" hükmü verme.
    - `kulliyat`: 3-5 araştırma hattı ve yönü en çok değiştiren 3-5 makaleyi belirle; sıralamayı özgünlük, yöntem sağlamlığı ve önceki çalışmayla karşıtlığa dayandır, atıf sayısına veya prestije değil.
    - `guncelle`: yalnızca yeni kanıtı ve önceki hükümlerdeki değişimi yaz; önceki metni gerekçesiz yeniden yazma.
11. **Durdurma** — Durdurma gerekçesini yaz: son 20 dahil kayıtta yeni ana tema ≤1; iki kar topu turunda yeni dahil kayıt 0; yeni kavram bloğu/dizin <2 yeni kayıt; en yeni dahil kayıt ≤18 ay. `sistemli` için ayrıca arama geliştirmeyi durdurma ölçütünü ve teslimden önce son 12 ay (tercihen 6 ay) içinde arama tekrarını yaz; yeni çıkan çalışmaları `awaiting classification` olarak işaretle. Sayısal doyma eşiği uydurma; ulaşılamayan kuralı "doymadı" olarak raporla.
12. **Atıf ve doğrulama** — Metin içi `[1]`, `[2]` atıfları ve DOI/URL'li kaynakça kullan. Her kritik iddia en az bir kaynağa, tercihen iki bağımsız kaynağa dayanmalı; tek kaynaklı kritik bulguyu işaretle. `citations` alanındaki `contexts` "anılan atıf"tır, "destekleyen atıf" değildir; kritik iddialarda cümleyi okuyup desteği kendin değerlendir. `verifier` alt ajanına metin içi atıfları eklet/denetlet ve her URL/DOI'nin açıldığını, künyenin iddiayla eşleştiğini kontrol ettir. Ardından `reviewer` alt ajanına desteksiz iddiaları, mantık boşluklarını, tek kaynaklı kritik bulguları, kalite ve ön baskı aşırı iddialarını `FATAL`/`MAJOR`/`MINOR` olarak işaretlet. Teslimden önce `FATAL` sorunları düzelt ve gerekirse doğrulamayı yinele; `MAJOR` sorunları Açık Sorular bölümüne taşı. `verifier` ve `reviewer`ı aynı paralel çağrıda başlatma. Doğrulayıcı devrinde kanıt paketi zorunludur: birincil yol `katip_arastirma` aracının `islem: "kanit_paketi_kur"` çağrısıdır (kompakt `{ claims, evidence }` yargısı → otomatik alıntı konumlandırma + `<output>.claims.proposed.json` + `<output>.claims.validated.json` + `<output>.verification.md`). Sentezi yapılandırılmış JSON ile deterministik raporlamak için `rapor_uret`, inceleme raporunu kaydetmek için `inceleme_kaydet` kullanılır. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
13. **Teslim** — Deterministik keşif/uzlaştırma için `katip_kesif_yurut` + `katip_kimlik_uzlastir`, rapor taslağı ve doğrulama için `katip_arastirma` (`rapor_uret`, `kanit_paketi_kur`, `rapor_uret(autoRevalidate: true)`, `inceleme_kaydet`) ve aşama/yayın için `asama_once`/`asama_kaydet`/`teslim` (veya `katip arastirma teslim <slug>`) kullanılır. Motor `renderResearchReport` + yapısal lint denetimi üzerinden `outputs/<slug>.md` ve `.provenance.md` dosyalarını basar (`literatur` için serbest Markdown yayınlanmaz) ve doğrulanmış kaynakları varsayılan olarak (`saveToLibrary !== false`, opt-out) `outputs/.library/references.json` deposuna kaydeder. `kulliyat` için ayrıca `notes/<slug>-publications.md`, `sistemli`/`kapsam` için `outputs/.drafts/<slug>-screening.md` yazılır. Yanıt vermeden önce dosyaların diskte var olduğunu doğrula.
    - **Varsayılan DOCX dışa aktarma (`/literatur`) ve sonraki adımlar:** `/literatur` için `docxExport` varsayılan olarak etkindir (`{ "format": "both", "autoOnDeliver": true }`); bu nedenle `/docx-ayar` veya `katip docx ayarla` ile kapatılmadıkça (`off` / `otomatik kapat`) ya da `KATIP_DOCX_FORMAT` ortam değişkeniyle değiştirilmedikçe `teslim`, `~/.katip/agent/settings.json` / `KATIP_DOCX_FORMAT` ayarlarına göre otomatik olarak hem `outputs/<slug>-yok-tez.docx` (`katip_docx_yok_tez`) hem de `outputs/<slug>-dergipark.docx` (+ varsa `outputs/<slug>-prisma.png`, `katip_docx_dergipark`) dosyalarını üretir. Özel dışa aktarım için `/docx <slug>` (`--profil`, `--stil`, `--kor-hakem`, `--on-kontrol`), tez bölümüne aktarım için `/tez` (`katip_tez(islem: "baslat", literaturSlug: "<slug>")`) veya makale yazımı için `/taslak` kullanılabilir. `both` durumunda iki araç ayrı ayrı çalıştırılır ve biçimler asla tek dosyada birleştirilmez. DOCX üretimi doğrulanmış içeriği, atıfları veya `Verification` durumunu değiştirmez.

## Kip ayrıntıları

### `konu` (varsayılan)

Anlatı/konu haritalama incelemesidir; sistematik kapsama iddiası kurmaz. Çıktı: yönetici özeti, soru ve kapsam, yöntem (arama blokları, kaynaklar, ölçütler, tarama, tarih), alan haritası (temalar/yaklaşımlar), uzlaşı, tartışmalar, kanıt boşlukları, yöntem karşılaştırma tablosu, sonraki okumalar/deneyler, sınırlamalar, kaynakça ve arama günlüğü eki. Raporlama omurgası SANRA maddelerini karşılasın: konunun önemi, somut amaç/soru, arama betimi, kaynaklandırma, bilimsel akıl yürütme ve verinin uygun sunumu. "Tüm kanıt", "boşluk yok" veya etki büyüklüğü iddiası kurma; seçici aramanın sınırını yaz. Karar/etkililik sorusuysa `sistemli` öner.

### `hizli`

Kısaltılmış ama izlenebilir inceleme. 2-3 ana dizin, tek arama turu, tek tarama geçişi + %20 doğrulama. Biçimsel kalite değerlendirmesi yapılmaz; yalnızca tasarım ve temel riskler için kanıt gücü notu verilir. `## Kısayol ve kapsam` tablosunda hangi adımın nasıl kısaltıldığını, nasıl telafi edildiğini ve neyin iddia edilmediğini yaz. Plan dosyası oluşturma; protokolü raporun içinde tut. PRISMA 2020'nin uyarlanmış maddelerini kısayol tablosuyla birlikte yaz; hangi maddenin nasıl kısaltıldığını belirt. Çıktı: kapsam, arama günlüğü, kanıt tablosu, kısa sentez, sınırlamalar, kaynakça. Tam kapsama veya kesin etki tahmini iddiası kurma.

### `kapsam`

PCC (Population/Participant, Concept, Context) veya soru tipine uygun çerçeve kullan. Geniş arama yap; gri literatürü, tezleri ve ön baskıları ayrı blokta tara. Kalite değerlendirmesi yapma; yapılırsa gerekçesini ve ayrı bölümü yaz. Çıktı: soru ve PCC, dahil/hariç ölçütleri, arama günlüğü, PRISMA-ScR akış sayıları ve kontrol maddeleri (`karşılandı`/`kısmi`/`N/A`), kapsam çizelgesi (yıl, ülke/ortam, tasarım, örneklem, kavram tanımı, yöntem, ana bulgu, sınırlama), kategori matrisi, tematik harita, boşluklar. "Etkililik", "en iyi yöntem" veya kanıt gücü hükmü verme.

### `sistemli`

Protokolü aramadan önce yaz: soru, PICO/PICOS veya gerekçeli çerçeve, dahil/hariç, kaynaklar, arama taslağı, tarama, veri kalemleri, risk değerlendirmesi, sentez, meta-bias ve kesinlik. Protokolde olmayan analizi `post hoc` olarak işaretle ve gerekçelendir. PROSPERO yalnızca sağlık sonuçlu, scoping/literature review olmayan ve veri çıkarımı tamamlanmadan önce kaydedilen derlemeler içindir; diğerlerinde OSF öner. Kayıt otomatik yapılmaz; kayıt numarası/DOI yoksa "kaydedilmedi" yaz ve dış araç gerektiğini belirt. Girdi şemsiye/overview istiyorsa birim yayımlanmış derlemelerdir; AMSTAR 2 ve PRIOR maddelerini kullan, aynı birincil çalışmanın çoklu derlemelerde çift sayılmasını matrisle.

Arama: en az dört bağımsız dizin + Türkçe kaynaklar + gri literatür + atıf zinciri. Her dizin için platform, tam sorgu, sınırlar, son arama tarihi ve kayıt sayısını `## Arama raporu` bölümünde ver. Dil/tarih sınırını keyfî koyma; koyduysan gerekçelendir ve uygunluk ölçütünde de tartış. NOT operatörünü gerekçesiz kullanma. Doğrulanmış filtre kullanırsan performansını yaz; PRESS benzeri bağımsız arama incelemesini "dış araç/insan gerekir" olarak not et.

Tarama: 6-8 makaleyle pilot; iki geçiş; %20 bağımsız kontrol; E1-E14 kodları; `awaiting classification`. Kalite: tasarıma uygun araç; ML/CS için PROBAST + TRIPOD+AI ve ek kontroller. Sentez: SoF + GRADE; meta-analiz yalnızca uygunsa; oy sayımı yok. Raporlama: `## PRISMA 2020 kontrolü` (27 madde; her madde `karşılandı`/`kısmi`/`N/A` + kanıt bölümü), `## Arama raporu` (PRISMA-S'in 16 maddesi), PRISMA-P protokol özeti, PRISMA akış tablosu (records identified → duplicates removed → screened → excluded → sought → not retrieved → assessed → excluded with reasons → studies included → reports of included studies), dışlama kodları, risk tablosu, sentez/SoF, veri/kod erişimi. Kayıt (record), rapor (report) ve çalışma (study) birimlerini karıştırma; bir çalışmanın birden çok raporu olabilir. "PRISMA uyumluyum" iddiasını yalnızca raporlama kapsamında kullan; yürütme kalitesi garantisi gibi sunma. Otomasyon kullanıldıysa akışta ayrı satır aç.

### `kulliyat`

Kimlik çözümü sırası: ORCID → OpenAlex yazar kimliği (`openalex_search_authors:`, `openalex_get_author:`) → makale düzeyinde Semantic Scholar çapraz kontrolü → kurum/kişisel sayfa veya CV. Ad-soyad eşleşmesini tek başına yeterli sayma; Türkçe karakter/transliterasyon, ad değişikliği, kurum değişikliği ve adaşları ayrı raporla. Çakışan kimlikleri birleştirme; iki profil olarak göster ve farkı yaz. `openalex_get_author` örneklemi atıf sıralıdır ve en çok 200 eser döndürür; tam külliyat sayılmaz. Yayın listesini ORCID/CV/kurum sayfasıyla birleştir; eksikleri `notes/<slug>-publications.md` içinde "kaynaklarda yok" satırıyla işaretle. Ön baskı ve hakemli sürümü ayrı kayıt tut, yayımlanmış DOI ile ilişkilendir. 3-5 araştırma hattı, zaman ekseni (`counts_by_year`), konu ve yöntem değişimi; 3-5 dönüm noktası makale (özgünlük, yöntem sağlamlığı, önceki çalışmayla karşıtlık). Dış atıfları `citations` ile kontrol et; prestij/h-index tablosu kurma, "alanın sahibi" türü çıkarım yapma.

### `guncelle`

Önceki `outputs/<slug>.md` ve `.provenance.md` dosyalarını oku; kesit tarihini, kullanılan sorguları, kaynakları ve ölçütleri çıkar. Slug verilmediyse `outputs/` altında başlık/konu eşleşmesi ara; birden çok eşleşme varsa en yeni tarihliyi seç ve nedenini yaz. **Önceki dosyaları ezme:** güncellenmiş raporu `outputs/<slug>-guncel.md`, kaynak kökenini `outputs/<slug>-guncel.provenance.md`, planı `outputs/.plans/<slug>-guncel.md` olarak yaz; önceki sürümün yolunu kaynak kökenine ekle. Aynı sorguları aynı kaynaklarda kesit tarihinden itibaren yeniden çalıştır; yeni kaynak eklemeyi gerekçelendir. Yeni kayıtları aynı tarama ve bütünlük kurallarıyla değerlendir. `## Delta` tablosunda: yeni dahil çalışmalar, önceki hükümü değiştiren kanıt, değişmeyen hükümler, yeni boşluklar. Önceki metni toptan yeniden yazma; değişen bölümü ve gerekçesini göster. Sonraki güncelleme tarihini yaz. "Canlı sistematik inceleme" iddiası kurma; yalnızca "güncelleme" de.

## Kaynak kökeni

`outputs/<slug>.provenance.md` en az şu alanları içermeli:

```markdown
# Kaynak Kökeni: [konu]

- **Tarih:** [tarih]
- **Komut:** /literatur (kip: [kip])
- **Soru/kapsam:** [tek cümle]
- **Protokol/plan:** outputs/.plans/<slug>.md (güncellemede outputs/.plans/<slug>-guncel.md) veya "yok (hizli)"
- **Arama günlüğü:** [kaynak/platform/tam sorgu/sınır/tarih/toplam eşleşme/dönen kayıt satırlarının bulunduğu dosya veya bölüm]
- **Tekilleştirme:** [öncesi] → [sonrası]; kullanılan anahtar: DOI/arXiv/PMID/başlık+ilk yazar+yıl
- **Tarama:** başlık/özet [N], tam metin [M], dışlanan [kod: sayı]
- **Kalite değerlendirmesi:** [araç/lar; yapılmadıysa neden]
- **Bütünlük:** denetlenen DOI [N]; retracted [N], expression_of_concern [N], corrected [N], unknown [N]
- **Doyma/durdurma:** [hangi kural sağlandı, hangisi sağlanmadı]
- **Kabul edilen kaynaklar:** [liste veya sayı]
- **Reddedilen kaynaklar:** [liste veya sayı + gerekçe kodları]
- **Verification:** [PASS / PASS WITH NOTES / BLOCKED]
- **Rapor:** outputs/<slug>.md (güncellemede outputs/<slug>-guncel.md)
- **Önceki sürüm:** [varsa yol]
```

`Verification` yalnızca gerçekten yapılan kontrolleri yansıtsın:
- `PASS`: planlanan kaynakların tamamı yanıt verdi, kritik URL/DOI'ler açıldı ve künye iddiayla eşleşti, sayılar günlükle izlenebilir, gerekli kalite ve bütünlük kontrolleri yapıldı.
- `PASS WITH NOTES`: bir kaynak kısmen yanıtladı, tam metin okunamadı, tek değerlendirici veya örnek doğrulama kullanıldı ya da otomasyon payı var; eksikleri yaz.
- `BLOCKED`: yeterli kaynak yanıt vermedi veya zorunlu çıktı üretilemedi; kısmi çıktıyı yine yaz ve eksik kontrolleri listele.

Son yanıt kısa olsun: rapor ve kaynak kökeni yolları ile birlikte üretilen DOCX dosya yolları (`outputs/<slug>-yok-tez.docx`, `outputs/<slug>-dergipark.docx` ve varsa `outputs/<slug>-prisma.png`), kip, en önemli 3-5 bulgu, doyma/durdurma durumu ve engellenen kontroller. Raporun tamamını sohbete kopyalama.
