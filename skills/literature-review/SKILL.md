---
name: literature-review
description: Altı kipli literatür taraması yap. Kullanıcı bir alanın haritasını (konu), hızlı ama izlenebilir bir inceleme (hizli), "neler var?" kapsam taraması (kapsam), etkililik/kanıt hükmü veren sistemli derleme (sistemli), yazar/laboratuvar/kurum külliyatı (kulliyat) veya önceki taramanın güncellemesini (guncelle) istediğinde kullan; kip `kip:<ad>` ile seçilir.
---

# Literatür Taraması

KATIP'in `/literatur` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru. Dosya yollarını, araç/API adlarını ve `Verification: PASS`, `PASS WITH NOTES`, `BLOCKED`, `N/A` belirteçlerini değiştirme.

## Kip seçimi

Kip `kip:<ad>` ile verilir: `/literatur kip:sistemli "konu"`, kabukta `katip literatur kip:sistemli "konu"`. Kip yazılmazsa girdi yazar, laboratuvar, ekip, kurum sayfası veya yazar profili gibi görünüyorsa `kulliyat`, aksi hâlde `konu` çalışır.

| Kip | Eş adlar | İş | Asgari raporlama |
| --- | --- | --- | --- |
| `konu` (varsayılan) | `tarama`, `harita` | Alan haritası; uzlaşı, ayrışma ve boşluk | İzlenebilir arama + kar topu |
| `hizli` | `hizli-tarama`, `rapid` | Karar için hızlı ama izlenebilir kanıt | Kısayol tablosu + kanıt tablosu |
| `kapsam` | `scoping`, `kapsam-taramasi` | "Neler var?"; kavram ve kanıt türü haritası | PCC + çizelge + PRISMA-ScR sayıları |
| `sistemli` | `sistematik`, `systematic` | Etkililik/kanıt hükmü; tek, yanıtlanabilir soru | Protokol + PRISMA 2020/S + risk değerlendirmesi |
| `kulliyat` | `yazar`, `lab`, `corpus` | Yazar, laboratuvar veya kurumun yayın gidişatı | Kimlik + yayın günlüğü + gidişat haritası |
| `guncelle` | `update`, `tazele` | Önceki taramayı tarih kesitinden tazeleme | Delta tablosu + değişen hükümler |

Yalnızca hızlı bir alaka listesi ve eşik üstü özet isteniyorsa bu iş akışını başlatma; `/arastir` kullan. `guncelle` için `outputs/<slug>.md` ve `outputs/<slug>.provenance.md` yoksa kullanıcıyı bekletme: `konu` kipine düş ve bunu raporda ve kaynak kökeninde yaz.

Raporlama omurgası: `konu` SANRA, `hizli` PRISMA 2020 uyarlaması, `kapsam` PRISMA-ScR akışı ve kontrol maddeleri, `sistemli` PRISMA 2020 + PRISMA-S + PRISMA-P kullanır.

## Ortak zorunlu adımlar

1. **Plan/protokol** — `hizli` dışındaki kiplerde `outputs/.plans/<slug>.md` yaz: soru ve kapsam, kip, dahil/hariç ölçütleri, kavram blokları, kaynaklar, tarama kuralı, sentez yöntemi, durdurma ölçütü ve doğrulama günlüğü. `sistemli` için PICO/PICOS, veri kalemleri, risk değerlendirmesi ve kesinlik yöntemi de eklenir; protokolde olmayan analiz `post hoc` işaretlenir; `guncelle` için önceki dosyalardan kesit tarihi, sorgular ve ölçütler çıkarılır. Planı birkaç satırda özetle ve aynı turda devam et.
2. **Arama stratejisi** — Ana ajan ilk geniş keşfi bir kez yapar. Alt görevler devredilen envanter ve `queryLog` üzerinden eksik hedefli sorguları yürütür. 3-6 kavram bloğu kur; her blok için Türkçe ve İngilizce eş anlamlılar, kısaltmalar, yazım varyantları ve kontrollü sözlük terimlerini yaz. Blok içinde `OR`, bloklar arasında `AND`; `NOT` yalnızca gerekçesiyle. Her blok en az iki ifadeyle, en az iki bağımsız dizinde çalışır; `sistemli` için en az dört dizin. `konu`, `hizli`, `kapsam` ve `sistemli` kiplerinde Türkçe literatür ayrı blok olarak taranır; `kulliyat` ve `guncelle` önceki kapsamı izler.
3. **Arama günlüğü** — Her çağrı için tur, tarih, kaynak/platform, tam sorgu, sınırlar, toplam eşleşme (`totalCount`), dönen kayıt (`returned`), tekilleştirme sonrası, taranan, dahil ve not satırını tut. Sorguyu sonradan yeniden kurma; çalıştırıldığı hâliyle kaydet. Araç sınırları: `offset + limit ≤ 100`, `citations` ≤100, `integrity` ≤20 DOI, `merge` ≤5 kaynak. Sınıra takıldığında "ilk N kayıt tarandı" yaz.
4. **Tekilleştirme** — DOI (küçük harf, önek/tırnak temizliği) → arXiv kimliği (sürüm eki atılır) → PMID/PMCID → normalize başlık + ilk yazar + yıl. Ön baskı ile hakemli sürümü birleştirme; iki kayıt tutup yayımlanmış DOI ile ilişkilendir. Öncesi/sonrası sayıyı ve kullanılan anahtarı yaz.
5. **Tarama** — Ölçütleri aramadan önce yaz; başlık/özette cömert ol, şüpheli kaydı tam metne taşı. Her dışlama için tek kod kullan: `E1` duplicate, `E2` kapsam/PICO dışı, `E3` yanlış tasarım, `E4` yanlış popülasyon, `E5` yanlış müdahale/maruziyet, `E6` yanlış karşılaştırıcı, `E7` yanlış sonuç, `E8` ampirik değil, `E9` tam metin erişilemedi, `E10` dil, `E11` geri çekilmiş (ifade endişesi yalnızca protokol dışlıyorsa), `E12` veri kullanılamaz, `E13` aynı çalışmanın ikincil raporu, `E14` tarih aralığı dışı. `sistemli` için 6-8 makaleyle pilot, iki geçiş ve tam metin kararlarının en az %20'sinin `reviewer` ile bağımsız kontrolü yapılır.
6. **Kar topu** — 3-5 tohum makale seç. Geriye `openalex_references:W...`, ileriye `citations` (`DOI:`/`ARXIV:`/`PMID:`). Kesik yanıtta "tam atıf grafiği taranmadı" yaz. En çok iki tur; iki ardışık turda yeni dahil kayıt yoksa dur. `konu` ve `sistemli` için zorunlu.
7. **Bütünlük** — Sentezden ve teslimden önce `katip_kimlik_uzlastir` ile elde edilen DOI bütünlük sonuçlarını kontrol et. Eksik veya güncelliği yetersiz kayıtlar için `integrity` kullan. `retracted` kaydı kanıt olarak kullanma; `expression_of_concern` kullanılırsa açık uyarı ver; `corrected` kaydın düzeltilmiş sürümünü kullan; `clean` ile `unknown` ayrı raporlanır.
8. **Kalite değerlendirmesi** — Tasarıma göre araç seç: RCT → RoB 2, randomize olmayan müdahale → ROBINS-I, derleme → AMSTAR 2, diğer tasarımlar → JBI, ML/tahmin modeli → PROBAST + TRIPOD+AI. Toplam "kalite puanı" üretme; alan kararlarını gerekçelendir. Yapılmayan kipte yapılmadığını yaz.
9. **Sentez** — Uzlaşı, görüş ayrılığı ve açık soruları ayrı ver; kanıtı tasarım ve kaliteye göre ağırlıklandır, oy sayımı yapma. Etki büyüklüğü/güven aralığı varsa aynen aktar, yoksa sayı uydurma; çıkarımı `[çıkarım]` işaretle. `sistemli` için GRADE ve SoF tablosu üret; meta-analiz yalnızca uygunsa ve hesaplanmadıysa "meta-analiz yapılmadı" yaz.
10. **Doğrulama** — Metin içi `[1]` atıfları ve DOI/URL'li kaynakça kullan; her kritik iddiayı en az bir, tercihen iki bağımsız kaynağa bağla. `citations.contexts` "anılan atıf"tır, destek iddiası değildir. `verifier` alt ajanına atıfları ve URL/DOI açılışını, `reviewer` alt ajanına desteksiz iddiaları `FATAL`/`MAJOR`/`MINOR` olarak denetlettir; teslimden önce `FATAL` sorunları düzelt.
11. **Teslim** — Raporu ve kaynak kökenini diske yaz, dosyaların var olduğunu doğrula. Yalnızca sohbet yanıtında durma; son yanıtta kip, dosya yolları, en önemli 3-5 bulgu, doyma/durdurma durumu ve engellenen kontroller yer alır.

## Çıktılar

| Dosya | Ne zaman |
| --- | --- |
| `outputs/<slug>.md` | Her kipte rapor |
| `outputs/<slug>.provenance.md` | Her kipte kaynak kökeni |
| `outputs/<slug>-guncel.md`, `outputs/<slug>-guncel.provenance.md` | `guncelle` kipinde; önceki dosyalar korunur |
| `outputs/.plans/<slug>.md` | `hizli` dışındaki kiplerde plan/protokol; `guncelle` için `outputs/.plans/<slug>-guncel.md` |
| `outputs/.drafts/<slug>-screening.md` | `sistemli` ve `kapsam` için arama-tarama günlüğü |
| `notes/<slug>-publications.md` | `kulliyat` için yayın günlüğü |

Kaynak kökeni şu alanları taşır: tarih, komut (kip), soru/kapsam, protokol, arama günlüğü, tekilleştirme, tarama, kalite değerlendirmesi, bütünlük, doyma/durdurma, kabul ve reddedilen kaynaklar, `Verification`, rapor yolu ve varsa önceki sürüm.

## Verification

- `PASS`: planlanan kaynakların tamamı yanıt verdi, kritik URL/DOI'ler açıldı ve künye iddiayla eşleşti, sayılar günlükle izlenebilir, gerekli kalite ve bütünlük kontrolleri yapıldı.
- `PASS WITH NOTES`: bir kaynak kısmen yanıtladı, tam metin okunamadı, tek değerlendirici veya örnek doğrulama kullanıldı ya da otomasyon payı var; eksikler yazılır.
- `BLOCKED`: yeterli kaynak yanıt vermedi veya zorunlu çıktı üretilemedi; kısmi çıktı yine yazılır ve eksik kontroller listelenir.

Kullanılan ajanlar: `researcher`, `verifier`, `reviewer`

## Doğrulama devri

Doğrulayıcı devrinde kanıt paketi zorunludur: `verifier` alt-ajanı birincil yol olarak `katip_arastirma(islem: "kanit_paketi_kur")` aracını çağırır; motor kaynak snapshot'larını kurar, alıntıları konumlandırır ve `<belge>.claims.proposed.json`, `<belge>.claims.validated.json` ile `<belge>.verification.md` dosyalarını üretir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
