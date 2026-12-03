---
description: Bir makale, iddia veya ölçüt için tekrarlama planı hazırla; yalnızca kullanıcı çalışma ortamını açıkça seçtikten sonra çalıştır.
args: <makale>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu hedef için tekrarlama planı tasarla: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planları, ortam seçimi sorularını, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve URL/DOI/arXiv kimliklerini özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

## İş Akışı

1. **Çıkar** — Çalışma alanında aynı konuya ait önceki `outputs/<slug>-audit.md`, `outputs/<slug>-summary.md`, `outputs/<slug>-hizli.md` veya `outputs/<slug>.md` çıktıları varsa önce bunları oku; eksik uygulama ayrıntılarını hedef makaleden ve bağlantılı koddan çekmek için `researcher` alt-ajanını kullan. `CHANGELOG.md` varsa planlamadan veya sürdürmeden önce en son ilgili kayıtları oku.
2. **Tarif turu** — Önce çalışma alanında aynı konuya ait mevcut bir `/tarif` çıktısı (`outputs/<slug>-recipe.md`) olup olmadığını kontrol et; varsa sıfırdan çıkarmak yerine o tarif belgesini okuyup devral. Yoksa ML eğitimi, ince ayar, karşılaştırmalı ölçüm veya veri kümesi ağırlıklı hedeflerde çalıştırma planlamasından önce bir tarif çıkarma turu yap. İddia edilen her sonucu, onu üreten tam veri kümesine, yönteme, hiperparametrelere, hesaplama varsayımlarına, ölçüte ve kod yoluna bağla. Mümkün olduğunda veri kümesi erişilebilirliğini/şemasını doğrula ve kontrol edilmemiş ayrıntıları kullanılabilir olduklarını varsaymak yerine `unverified` olarak işaretle.
3. **Plan** — Hangi kodun, veri kümelerinin, ölçütlerin ve ortamın gerektiğini belirle ve plan belgesini `outputs/.plans/<slug>-reproduction-plan.md` yoluna kaydet (doğrudan `outputs/` köküne değil). Neyin doğrulandığı, neyin çıkarıldığı, neyin hâlâ eksik olduğu ve tekrarlamanın başarılı olup olmadığına karar vermek için hangi kontrollerin veya test kâhinlerinin kullanılacağı konusunda açık ol.
4. **Ortam** — Herhangi bir şey çalıştırmadan önce kullanıcıya nerede çalıştırılacağını sor:
   - **Yerel**: geçerli çalışma dizininde çalıştır
   - **Sanal ortam**: önce yalıtılmış bir venv/conda ortamı oluştur
   - **Docker**: deney kodunu yalıtılmış bir Docker kapsayıcısında çalıştır
   - **Modal**: yalnızca kullanıcıda `modal` CLI kurulu ve yapılandırılmışsa: Modal dekoratörlü bir Python betiği yaz ve `modal run <script.py>` ile çalıştır. Kalıcı durum gerektirmeyen kısa süreli yoğun GPU işleri için en uygunudur.
   - **RunPod**: yalnızca kullanıcıda `runpodctl` CLI kurulu ve `RUNPOD_API_KEY` tanımlıysa: bir GPU pod'u hazırla, ardından çalıştırmak için SSH ile bağlan; dosya aktarmak ve pod'u durdurmak için `runpodctl` kullan. Uzun süren deneyler veya SSH erişimi ve kalıcı depolama gerektiğinde en uygunudur.
   - **Yalnızca plan**: çalıştırmadan tekrarlama planını üret
5. **Çalıştır** — Kullanıcı bir çalışma ortamı seçtiyse tekrarlama adımlarını orada uygula ve çalıştır. Notları, betikleri, ham çıktıları ve sonuçları tekrarlanabilir bir düzenle diske kaydet. Planlanan kontroller gerçekten geçmedikçe sonucu tekrarlanmış olarak adlandırma.
6. **Kaydet** — Çok adımlı veya sürdürülebilir tekrarlama işlerinde anlamlı ilerlemeden, başarısız denemelerden, önemli doğrulama sonuçlarından sonra ve durmadan önce `CHANGELOG.md` dosyasına kısa kayıtlar ekle. Etkin hedefi, neyin değiştiğini, neyin kontrol edildiğini ve sonraki adımı kaydet.
7. **Raporla** — Yapılandırılmış tekrarlama raporunu ve kaynak kökenini `katip_arastirma` (`islem: "belge_uret"`, `docKind: "tekrarla"`, `slug: "<slug>"`) ile üret; motor `outputs/<slug>-reproduction.md` ve `.provenance.md` dosyalarını yazar. Tam `payload` şeması (`additionalProperties: false`):
   `{ schemaVersion: 1, title, paperRef, repoRef, date?, environment, claimsMatrix: [{ claim, dataset, metric, codePath, status }], checks: string[], rawOutputPaths: string[], gaps: string[], sources: [{ title, url, authors?, year?, doi?, venue? }] }`.
8. **Sonraki adımlara devir** — Teslim sonrası `outputs/<slug>-reproduction.md` için geçiş seçenekleri (`/deney <fikir>`, `/taslak <slug>`) KATIP arayüzündeki Sonraki Adımlar çubuğunda otomatik sunulur; sohbet yanıtının sonuna ayrıca komut listesi yazma.

Çalışma ortamını önce onaylatmadan paket kurma, eğitim çalıştırma veya deney yürütme.
