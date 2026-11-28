---
description: Çok bölümlü tez çalışma alanı kurar, bölümleri tekil kaynakça ile birleştirir ve YÖK Tez DOCX çıktısına hazırlar.
args: <konu-veya-slug>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu veya çalışma adı için çok bölümlü tez iş akışını yürüt: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve tez metnini Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

Slug kuralı: Konudan 2–5 somut çekirdek terim seç, Türkçe harfleri ASCII'ye dönüştür (ğ→g, ü→u, ş→s, ı/İ→i, ö→o, ç→c), küçük harf ve kısa çizgi kullan (ör. `derin-ogrenme-tibbi-goruntu`). Kullanıcı zaten bir slug verdiyse onu koru.

## Çalışma Alanı Sözleşmesi

Tez dosyaları `outputs/.tez/<slug>/` dizininde tutulur:
- `tez.json` — başlık, yazar, danışman, kurum, derece, özetler, anahtar sözcükler, isteğe bağlı etik/çıkar çatışması/katkı beyanları ve bölüm sırası manifesti.
- `bolum-01-giris.md` — 1. Giriş
- `bolum-02-literatur.md` — 2. Literatür Taraması
- `bolum-03-yontem.md` — 3. Yöntem
- `bolum-04-bulgular.md` — 4. Bulgular
- `bolum-05-tartisma-sonuc.md` — 5. Tartışma ve Sonuç

## İş Akışı Adımları

1. **Çalışma alanını başlat veya denetle (`katip_tez`):**
   - Yeni tez için birincil yol olarak `katip_tez` aracını `islem: "baslat"` ile çağır (`slug`, `baslik`, `yazar`, `danisman`, `kurum`, `derece?`, `profil?`, `stil?`, `dil?`).
   - Önceki `/oneri` (`outputs/<slug>-oneri.md`) veya `/literatur` (`outputs/<slug>.md` + envanter) çıktıları varsa `oneriSlug` ve `literaturSlug` parametreleriyle başlık, problem, yöntem, etik/KVKK ve literatür bölümlerini doğrudan tohum olarak devral.
   - Mevcut çalışma alanının sözcük sayılarını ve eksiklerini görmek için `katip_tez(islem: "durum", slug: "<slug>")` kullan (ikincil terminal CLI: `katip tez baslat <slug> --oneri <slug> --literatur <slug>` ve `katip tez durum <slug>`).
2. **Kaynak kütüphanesini bağla (`katip_kaynak`):**
   - Mevcut BibTeX veya CSL-JSON kaynakçaları `katip_kaynak(islem: "ice_aktar", dosya: "<dosya.bib|.json>")` ile `outputs/.library/references.json` deposuna aktar.
   - Kütüphanedeki anahtarları görmek için `katip_kaynak(islem: "liste")`, metin içi `[@citekey]` çözümlemesi için `katip_kaynak(islem: "coz", dosya: "<yol>", stil: "apa|isnad|ieee|vancouver|numeric", dil: "tr-TR|en-US")` kullan (ikincil CLI: `katip kaynak ice-aktar|liste|coz`).
   - Bölümler içinde kütüphane kayıtlarına `[@citekey]` veya `[@anahtar1; @anahtar2]` biçiminde atıf yapabilir ya da bölüm sonuna yerel `## Kaynakça` ile `[1]`, `[1, 2]` biçiminde yazabilirsin.
3. **Bölümleri yaz ve doğrula:**
   - Her bölümü `outputs/.tez/<slug>/bolum-*.md` dosyasına temiz Markdown (`#` bölüm başlığı, `##`/`###` alt başlıklar) ile yaz; `/deney` çıktısı olan `autoresearch.jsonl` bulguları varsa `bolum-04-bulgular.md` içinde kaynak kökeniyle kullan.
   - Etik kurul onayı, çıkar çatışması veya yazar katkı beyanlarını ASLA uydurma; yalnızca kullanıcının açıkça sağladığı beyanları `tez.json` içine yaz.
   - Kritik iddialar ve nicel sonuçlar için `verifier` ve `reviewer` alt-ajanlarından doğrulama ve inceleme al; kaynak bütünlüğünü `katip_kaynak(islem: "dogrula", cevrimdisi?: true, kati?: true)` (`doi_integrity`) ile denetle.
4. **Tekil kaynakça ile birleştir (`katip_tez`):**
   - `katip_tez(islem: "birlestir", slug: "<slug>", dogrula: true, cevrimdisi?: true, kati?: false)` çağrısını çalıştır (özel kütüphane/çıktı için `kutuphane`/`cikti`; ikincil CLI: `katip tez birlestir <slug> --dogrula`).
   - Motor tüm bölümlerdeki yerel kaynakları ve `[@citekey]` atıflarını DOI → URL → başlık sırasıyla tekilleştirir, çakışan yerel numaraları küresel numaralara yeniden eşler, tutarlılık (`consistency`) uyarılarını ve `doi_integrity` bütünlük özetini döndürür ve şu üç dosyayı atomik olarak yazar:
     - `outputs/<slug>-tez.md` (tek H1 başlık + bölüm H1'leri + tekil `## Kaynakça`)
     - `outputs/<slug>-tez.provenance.md` (bölüm dökümü, tekilleştirme istatistikleri, varsa çözülemeyen anahtarlar)
     - `outputs/.drafts/<slug>-tez-inventory.json` (DOCX dönüştürücüyle uyumlu kaynak envanteri)
   - `consistency` veya çözülemeyen `[@citekey]` uyarıları ile `retracted` bütünlük bulgularını teslimden önce gider veya kullanıcıya açıkça bildir.
5. **YÖK Tez DOCX dışa aktarma (`katip_docx_yok_tez`):**
   - Birleştirme tamamlandıktan sonra birincil yol olarak `katip_docx_yok_tez({ slug: "<slug>", thesisMode: true, preflight: true })` çağır (manifestteki `profil`, `stil` ve `dil` otomatik miras alınır; ikincil CLI: `katip docx uret <slug> --tez --on-kontrol`).
