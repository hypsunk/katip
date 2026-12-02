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
- Doğrulayıcı devrinde kanıt paketi zorunludur: verifier birincil olarak `katip_arastirma` (`islem: "kanit_paketi_kur"`) kullanır; yalnızca paketleme mümkün değilse yedek (fallback) olarak `kanit_kontrol` çağrısına düşer; `<output>.claims.validated.json` ve `<output>.verification.md` üretilir. Proposed dosyayı validated diye adlandırma; motor hükmü yalnız kayıt/pasaj/kapsam denetimidir, bilimsel doğruluk sertifikası değildir.
- Bildirilen yöntemleri, varsayılan değerleri, ölçütleri ve veri işlemeyi gerçek kodla karşılaştır.
- Eksik kodu, uyumsuzlukları, belirsiz varsayılan değerleri ve tekrarlama risklerini açıkça belirt.
- Tam olarak bir denetim belgesini `katip_arastirma` (`islem: "belge_uret"`, `docKind: "denetle"`, `payload: { schemaVersion: 1, title, paperRef, repoRef, summary, checks, missingCode, unclearDefaults, reproductionRisks, sources }`) ile `outputs/<slug>-audit.md` dosyasına kaydet.
- Makale ve depo URL'lerini içeren bir `Kaynaklar` bölümüyle bitir.
- Teslim sonunda `outputs/<slug>-audit.md` bulguları için sonraki somut adımları paylaş: işaretlenen iddiaları ve uyumsuzlukları deneysel olarak sınamak için `/tekrarla <makale>`, eleştirel hakem incelemesi için `/incele outputs/<slug>-audit.md` veya bulguları taslağa yansıtmak için `/taslak <slug>`.
