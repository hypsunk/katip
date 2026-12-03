---
description: Bir makalenin iddialarını herkese açık koduyla karşılaştır; uyumsuzlukları, eksikleri ve tekrarlanabilirlik risklerini belirle.
args: <makale-veya-depo>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu makale ve kod deposunu denetle: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

Denetim hedefinden kısa bir slug türet (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük). Bu çalıştırmadaki tüm dosyalar için bu slug'ı kullan.

Gereksinimler:
- Başlamadan önce denetim planını ana hatlarıyla çıkar: hangi makale, hangi depo, hangi iddialar kontrol edilecek. Planı `outputs/.plans/<slug>.md` dosyasına yaz. Planı kullanıcıya kısaca özetle ve hemen devam et. Kullanıcı açıkça plan incelemesi istemedikçe onay isteme veya devam yanıtı bekleme.
- Denetim basit değilse kanıt toplamak için `researcher` alt-ajanını, kaynakları doğrulamak ve metin içi atıf eklemek için `verifier` alt-ajanını kullan.
- Doğrulayıcı devrinde kanıt paketi zorunludur: çalışma alanı içindeki yerel kod ve belge dosyalarını doğrudan `read` ile oku (motor kısıtlı yerel `read` makbuzlarını snapshot kaynağı olarak destekler). **ASLA** yerel dosyalar için `fetch_content("file://...")` çağırma, düz metin/kod dosyalarını (`.txt`, `.md`, `.py`, `.js`, `.ts`, `.json`) `document_parse` ile ayrıştırmaya çalışma veya geçici yerel HTTP sunucusu (`127.0.0.1`, `localhost`, `lvh.me`) başlatma. Verifier birincil olarak `kaynak_hazirla` → `katip_arastirma` (`islem: "kanit_paketi_kur"`, `evidenceJudgment` / `evidenceJudgmentPath` ile) kullanır; yalnızca paketleme mümkün değilse yedek (fallback) olarak `kanit_kontrol` çağrısına düşer; `<output>.claims.validated.json` ve `<output>.verification.md` üretilir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
- Bildirilen yöntemleri, varsayılan değerleri, ölçütleri ve veri işlemeyi gerçek kodla karşılaştır.
- Eksik kodu, uyumsuzlukları, belirsiz varsayılan değerleri ve tekrarlama risklerini açıkça belirt.
- Tam olarak bir denetim belgesini `katip_arastirma` (`islem: "belge_uret"`, `docKind: "denetle"`, `slug: "<slug>"`) ile `outputs/<slug>-audit.md` dosyasına kaydet. Tam `payload` şeması (`additionalProperties: false`; `summary` içine yinelenen `## Özet` başlığı koyma):
  `{ schemaVersion: 1, title, paperRef, repoRef, date?, summary, checks: [{ claim, reported, actualCode, status: "uyumlu" | "uyumsuz" | "eksik" | "belirsiz", risk }], missingCode: string[], unclearDefaults: string[], reproductionRisks: string[], sources: [{ title, url, authors?, year?, doi?, venue? }] }`.
- Makale ve depo URL'lerini içeren bir `Kaynaklar` bölümüyle bitir.
- Teslim sonrası `outputs/<slug>-audit.md` için geçiş seçenekleri (`/tekrarla <makale>`, `/incele outputs/<slug>-audit.md`, `/taslak <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur; sohbet yanıtının sonuna ayrıca komut listesi yazma.
