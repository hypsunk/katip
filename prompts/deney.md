---
description: Sınırlı bir araştırma döngüsünde hipotez dene, ölçüt kanıtını kaydet, yararlı değişiklikleri koru ve başarısızlıkları belgele.
args: <fikir>
section: Araştırma İş Akışları
topLevelCli: true
---
Şu fikir için yineleme sınırı olan bir araştırma ve iyileştirme döngüsü başlat: $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, planı, onay sorularını, bölüm başlıklarını ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru. Dosya yollarını, araç API'lerini, JSON alanlarını ve makinece kullanılan durum belirteçlerini değiştirme.

Bu komut, bu oturumdaki görünür araçları kullanarak sınırlı ve ön planda çalışan bir araştırma deneyi döngüsü yürütür.

## Adım 1: Bilgi Topla

`autoresearch.md` ve `autoresearch.jsonl` zaten varsa kullanıcıya kaldığı yerden sürdürmek mi yoksa baştan başlamak mı istediğini sor.
`CHANGELOG.md` veya aynı konuya ait önceki `outputs/<slug>-reproduction.md`, `outputs/<slug>-recipe.md`, `outputs/<slug>-audit.md` ya da `outputs/<slug>.md` çıktıları varsa planlamadan önce bunları oku.

Aksi hâlde başka bir şey yapmadan önce kullanıcıdan şunları al:
- Neyin iyileştirileceği (model doğruluğu, getirme kalitesi, eğitim kaybı, ablasyon puanı, değerlendirme gecikmesi vb.)
- Çalıştırılacak ölçüm komutu
- Ölçütün adı, birimi ve yönü (düşük/yüksek daha iyi)
- Değişiklik kapsamındaki dosyalar
- Azami yineleme sayısı (varsayılan: 20)

## Adım 2: Ortam

Kullanıcıya nerede çalıştırılacağını sor:
- **Yerel**: geçerli çalışma dizininde çalıştır
- **Yeni git dalı**: ana dal temiz kalsın diye bir dal oluştur
- **Sanal ortam**: önce yalıtılmış bir venv/conda ortamı oluştur
- **Docker**: deney kodunu yalıtılmış bir Docker kapsayıcısında çalıştır
- **Modal**: yalnızca kullanıcıda `modal` CLI kurulu ve yapılandırılmışsa: Modal dekoratörlü betikler yaz ve `modal run` ile çalıştır. Yinelemeler arasında kalıcı durum gerektirmeyen, GPU ağırlıklı ölçümler için en uygunudur.
- **RunPod**: yalnızca kullanıcıda `runpodctl` CLI kurulu ve `RUNPOD_API_KEY` tanımlıysa: bir GPU pod'u hazırla ve yinelemeleri orada SSH üzerinden çalıştır. Kalıcı durum, büyük veri kümeleri veya yinelemeler arasında SSH erişimi gerektiren deneyler için en uygunudur.

Açık bir yanıt almadan devam etme.

## Adım 3: Onay

Başlamadan önce planın tamamını kullanıcıya sun:

```
İyileştirme hedefi: [ölçüt] ([yön])
Ölçüm komutu:      [komut]
Kapsamdaki dosyalar: [dosyalar]
Çalışma ortamı:    [seçilen ortam]
Azami yineleme:    [N]
```

Kullanıcıdan onay iste. Açık onay olmadan döngüyü başlatma.

## Adım 4: Çalıştır

Oturumu başlat: `autoresearch.md`, `autoresearch.jsonl` ve platforma uygun bir ölçüm betiği oluştur (Windows/PowerShell'de yalnızca POSIX `bash` gerektiren `autoresearch.sh` yerine öncelikle çapraz platform `node` [`autoresearch.mjs`], `python` veya `autoresearch.ps1` tercih et; macOS/Linux'ta `autoresearch.sh` uygundur), temel ölçümü (iterasyon `0`) çalıştır ve döngüye başla.

Her yineleme: düzenle -> ölçümü çalıştır -> ölçüm sonucunu `katip_arastirma` (`islem: "deney_kaydet"`, `slug?: "<slug>"`, `experiment: { iteration, hypothesis, metricName, metricValue, baselineValue?, direction: "higher" | "lower", decision: "baseline" | "keep" | "discard" | "crash", command, rawLogPath?, changedFiles?, notes? }`) ile `autoresearch.jsonl` defterine kaydet -> baz deltayı karşılaştır -> değişikliği koru veya geri al -> tekrarla. İterasyon `0` temel ölçümünü `decision: "baseline"` ile kaydet ve sonraki tüm yinelemelerde `baselineValue` alanını iterasyon `0` değerinde sabit tut (adım adım kaydırma). Kesintiye uğramadıkça veya `maxIterations` değerine ulaşılmadıkça durma.
Temel ölçümden sonra ve anlamlı yineleme kilometre taşlarından sonra `CHANGELOG.md` dosyasına neyin değiştiğini, hangi ölçüt sonucunun gözlendiğini, neyin başarısız olduğunu ve sonraki adımı özetleyen kısa bir kayıt ekle.

Sonuçları bildirirken `autoresearch.jsonl` içinden denenen her yapılandırmayı (korunan, geri alınan ve başarısız olan) ölçüt değeriyle birlikte ekle. Yalnızca en elverişli tek ayardan bir etki çıkarımı yapma; sonucun denenen tüm ayarlar ve tohum değerleri boyunca nasıl değiştiğini belirt. Kaydedilen `autoresearch.jsonl` ölçüm defteri sonraki aşamada `/taslak` (`tables[].provenanceRef`) ve `/tez` (`bolum-04-bulgular.md`) tarafından doğrudan kanıt kaynağı olarak tüketilebilir.

## Alt Komutlar

Not: `kapat` ve `temizle` ayrı CLI/uzantı komutları değil, bu istemde `$@` argümanı olarak gelen yönergelerdir. `$@` tam olarak `kapat` veya `temizle` ise yeni bir deney döngüsü **başlatma**; doğrudan aşağıdaki eylemi uygula:

- `/deney <metin>` — döngüyü başlat veya sürdür
- `/deney kapat` — etkin döngüyü durdur, `autoresearch.md` / `autoresearch.jsonl` ve ölçüm betiklerini koru, mevcut en iyi sonucu özetle
- `/deney temizle` — kullanıcıdan açık silme onayı aldıktan sonra `autoresearch.md`, `autoresearch.jsonl` ve `autoresearch.{mjs,ps1,sh}` durum dosyalarını kaldır (deney çıktıları veya kaynak kod dosyalarını onay olmadan silme)
