---
description: Bir konudaki kaynakları karşılaştır; uzlaşı, görüş ayrılığı ve güven düzeyini kanıta dayalı bir matriste göster.
args: <konu>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu konu için kaynakları karşılaştır: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, tablo ve bölüm başlıklarını, raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

Karşılaştırma konusundan kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

Gereksinimler:
- Başlamadan önce karşılaştırma planını ana hatlarıyla çıkar: hangi kaynaklar karşılaştırılacak, hangi boyutlar değerlendirilecek, beklenen çıktı yapısı ne olacak. Planı `outputs/.plans/<slug>.md` dosyasına yaz. Planı kullanıcıya kısaca özetle ve hemen devam et. Kullanıcı açıkça plan incelemesi istemedikçe onay isteme veya devam yanıtı bekleme.
- Çalışma alanında aynı konuyla ilgili önceki `/ozetle` (`outputs/<slug>-summary.md`) veya `/arastir` (`outputs/<slug>-hizli.md`) çıktıları varsa önce bunları birincil girdi olarak tüket; eksik kalan kaynaklar için ek tarama yap.
- Karşılaştırma kümesi genişse kaynak malzeme toplamak için `researcher` alt-ajanını, kaynakları doğrulamak ve son matrise metin içi atıf eklemek için `verifier` alt-ajanını kullan.
- Doğrulayıcı devrinde kanıt paketi zorunludur: verifier önce `katip_arastirma(islem: "kaynak_hazirla", documentPath: "outputs/<slug>-comparison.md", standalone: true)` ile kaynak makbuzlarından geçerli `snapshotId` kimliklerini çıkarır (etkin koşu varsa `slug` geçilir), ardından zorunlu `evidenceJudgment` nesnesi (veya `evidenceJudgmentPath` dosyası: `{ schemaVersion: 1, claims: [{ id, text, critical }], evidence: [{ claimId, snapshotId, quotes, assessment, verdict, rationale }] }`) ile `katip_arastirma(islem: "kanit_paketi_kur", ...)` çağırır (`evidenceJudgment` / `evidenceJudgmentPath` olmadan doğrudan `kanit_paketi_kur` çağırma). Yalnızca paketleme mümkün değilse yedek (fallback) olarak `kaynak_hazirla` → `pasaj_bul` → `.claims.proposed.json` → `kanit_kontrol` zincirine düşer; `<output>.claims.validated.json` ve `<output>.verification.md` üretilir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
- Tam olarak bir karşılaştırmayı `katip_arastirma` aracının `islem: "belge_uret"`, `docKind: "karsilastir"` çağrısıyla (yapılandırılmış `payload: { schemaVersion: 1, title, topic, matrix: [{ source, claim, evidenceType, caveats, confidence }], consensus, disagreements, uncertainties, diagramMermaid?, sources: [{ title, url, authors?, year?, doi?, venue? }] }`) `outputs/<slug>-comparison.md` dosyasına kaydet (motor `sources` kayıtlarını otomatik kütüphaneye ekler).
- Kullanılan her kaynağın doğrudan URL'sini içeren bir `Kaynaklar` bölümüyle bitir ve karşılaştırılan birincil kaynakların tam künyelerini varsayılan olarak `katip_kaynak(islem: "ekle")` aracıyla ortak kütüphaneye (`outputs/.library/references.json`) kaydet.
- Teslim sonrası geçiş seçenekleri (`/taslak <slug>`, `/tez <slug>`, `/docx <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur; sohbet yanıtının sonuna ayrıca komut listesi yazma.
