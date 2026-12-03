---
description: Bir araştırma belgesini olası itirazlar, önem dereceleri ve somut bir düzeltme planıyla eleştir.
args: <belge>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu yapay zekâ araştırma belgesini incele: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Aşağıdaki bölüm adları biçim örneğidir; dosya yollarını, araç API'lerini ve `Verification: BLOCKED`, FATAL/MAJOR/MINOR gibi durum belirteçlerini değiştirme.

İncelenen belgenin adından kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

Onay isteme. Kullanıcı önce planı incelemek istediğini açıkça belirtmedikçe planı kullanıcıya kısaca özetle ve hemen devam et.

Gerekli çıktılar:
- Plan: `outputs/.plans/<slug>-review-plan.md`
- Kanıt notları: `outputs/.drafts/<slug>-review-evidence.md`
- Son inceleme: `outputs/<slug>-review.md`

İş akışı:
1. `outputs/.plans`, `outputs/.drafts` ve `outputs` dizinlerini oluştur.
2. `outputs/.plans/<slug>-review-plan.md` dosyasını şunlarla yaz:
   - belge tanımlayıcısı ve kaynak türü (arXiv kimliği, URL, yerel dosya, PDF, Markdown vb.)
   - inceleme ölçütleri: yenilik, deneysel titizlik, temel karşılaştırmalar, tekrarlanabilirlik, iddiaların geçerliliği, şekiller/tablolar, ölçütler, ilgili çalışmalar, yazım kalitesi
   - iddialar, şekiller, bildirilen ölçütler, veri/kod erişilebilirliği ve bağlantılı belgeler için gereken doğrulama kontrolleri
3. Hemen devam et. Planlamadan sonra bitirme.
4. Belgeyi incele:
   - Yerel dosyaları doğrudan oku veya ayrıştır.
   - PDF'ler için mevcut PDF/belge ayrıştırma araçlarını kullan; uzun PDF veya `document_parse` çıktıları tek `read` sınırını aşıyorsa `katip_arastirma(islem: "belge_parcala", sourcePath: "<yol>")` ile bölümlere ayırarak oku. PDF ayrıştırma başarısız olursa mevcut herhangi bir yedek çıkarma yöntemini kullan, hatayı kaydet ve yine de engellenmiş veya kısmi bir inceleme belgesi üret.
   - arXiv kimlikleri veya URL'ler için makaleyi/kaynağı doğrudan getir ve URL'yi kaydet; atıf yapılan DOI/kaynakların geri çekme ve bütünlük durumunu `katip_kaynak(islem: "dogrula")` (`doi_integrity`) veya `katip_science_database_search(source: "integrity")` ile denetle.
   - Bağlantılı kodu, veri kümelerini, ek materyali veya atıfları erişilebilir olduklarında ve incelemeyi somut biçimde etkilediklerinde incele.
5. Son incelemeyi yazmadan önce kanıt notlarını `outputs/.drafts/<slug>-review-evidence.md` dosyasına yaz. Alıntılanan/yeniden ifade edilen iddiaları, gözlenen yöntemleri, bildirilen ölçütleri, temel karşılaştırmaları, tekrarlanabilirlikle ilgili olguları ve incelenen her kaynak yolunu veya URL'yi ekle.
6. `researcher` ve `reviewer` alt-ajanlarını yalnızca `subagent` aracı mevcutsa ve belge iş bölümünden yarar sağlayacak kadar büyükse kullan. Alt-ajanlar mevcut değilse, başarısız olursa veya yalnızca ek yük getirecekse incelemeyi ana ajan olarak doğrudan yap. Asla yalnızca bir alt-ajan başlatıldığını söyleme; ya aracı çağır ya da işe kendin devam et.
7. Tam olarak bir son inceleme belgesini `katip_arastirma` aracının `islem: "belge_uret"`, `docKind: "incele"`, `slug: "<slug>"` çağrısıyla `outputs/<slug>-review.md` dosyasına yaz. Tam `payload` şeması (`additionalProperties: false`; `strengths` nesne değil düz `string[]` dizisidir):
   `{ schemaVersion: 1, title, documentRef, date?, verificationStatus?: "PASS" | "PASS WITH NOTES" | "BLOCKED", blockedReason?, overallAssessment, strengths: string[], criticalIssues: [{ id, text, section?, quote? }], majorIssues: [{ id, text, section?, quote? }], minorIssues: [{ id, text, section?, quote? }], reproducibility, recommendation, sources: [{ title, url, authors?, year?, doi?, venue? }] }`.
8. Belge ayrıştırılamıyorsa veya kritik kanıta erişilemiyorsa yine de `belge_uret` (`verificationStatus: "BLOCKED"`, `blockedReason`) ile `outputs/<slug>-review.md` dosyasını yaz; engellenen kontrolleri makalenin gerçek zayıflıklarından ayır.
9. Yanıt vermeden önce `outputs/<slug>-review.md` dosyasının diskte var olduğunu doğrula. Yoksa hata nedenini içeren engellenmiş bir inceleme belgesi olarak hemen oluştur.
10. Teslim sonrası `outputs/<slug>-review.md` bulgularının sonraki döngüye devri (`/taslak <slug>`, `/tez <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur; sohbet yanıtının sonuna ayrıca komut listesi yazma.

Asla yalnızca planlamadan oluşan bir sohbetle bitirme. Asla bundan sonra ne yapılacağını sorma. `outputs/<slug>-review.md` var olmadıkça incelemenin tamamlandığını asla söyleme.
