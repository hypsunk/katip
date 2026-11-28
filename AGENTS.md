# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-28 · **Branch:** main

## GENEL BAKIŞ
KATIP (`@hypsunk/katip` 0.6.6-dev001), Pi üzerinde çalışan Türkçe arayüzlü bir yapay zekâ araştırma CLI'ıdır. Node >=22.22, ESM/NodeNext, strict TypeScript; 15 skill, 15 istem iş akışı ve iki Pi uzantısı içerir.

## YAPI
```text
bin/katip.js          # Node/Pi kontrolleri → dist/index.js
src/                  # CLI, model, Pi köprüsü, kurulum, DOCX
extensions/           # research-tools (28 kaynak) + docx-export
scripts/              # build/install/check + araştırma lib'i
prompts/ skills/ .katip/ metadata/ tests/
outputs/ papers/ notes/ experiments/   # üretilen, git dışı
```

## NEREYE BAKILIR
| Görev | Konum | Not |
|-------|-------|-----|
| CLI yönlendirme | `src/cli.ts`, `src/cli-args.ts` | `main()`; sonlu `arastirma` dalı |
| Pi başlatma | `src/pi/launch.ts`, `src/pi/runtime.ts` | `.katip/SYSTEM.md` ile spawn |
| Model/sağlayıcı | `src/model/`, `src/setup/model-providers.ts` | `createModelRuntime`; Magpie/Evren |
| Araştırma motoru | `scripts/lib/research/index.mjs`, `src/commands/research.ts` | model çağırmaz |
| Pi araştırma araçları | `extensions/research-tools.ts` + alt dizinler | 28 akademik kaynak |
| DOCX | `src/docx/`, `extensions/docx-export/` | KAEÜ Tez + YÖK Tez + DergiPark |
| Komut kataloğu | `metadata/commands.mjs` | CLI değişiminde güncelle |
| Ajan istemleri | `.katip/SYSTEM.md`, `.katip/agents/*.md` | alt-ajanların tek kaynağı |
| Testler | `tests/*.test.ts` | node:test, seri |

## KOD HARİTASI
Sembol/refs tablosu ve modül sınırları: `src/AGENTS.md`; öne çıkanlar: `main` (34), `createModelRuntime` (31), `buildPiEnv` (22), `scienceDatabaseSearch` (115).

## KURALLAR
- Kod kuralları ve modül sınırları: `src/AGENTS.md`.
- Depo çıktı/adlandırma/kaynak kuralları: aşağıdaki **Ajanlar sözleşmesi**.
- `dist/` elle düzenlenmez; `npm run build` üretir.
- **Sürümleme Kuralı (Dev / Ön Sürüm Önergesi):**
  - Küçük/artımlı her kod, CI, betik, yapılandırma veya doküman değişikliğinde sürüm numarası `X.Y.(Z+1)-devNNN` biçiminde 3 haneli sıfır dolgulu dev sayacıyla 1 artırılır (`0.6.5-dev001` → `0.6.5-dev002` → … → `0.6.5-dev999`).
  - Neden `-devNNN`: SemVer 2.0.0 ve npm, salt sayısal ön eklerde başındaki sıfırları (`0.6.4-001` veya `0.6.4-dev.001`) geçersiz sayıp reddeder; `-dev001` tek alfasayısal belirteç olduğu için %100 geçerlidir ve bir sonraki yama numarası (`0.6.5-dev001 > 0.6.4`) npm sürüm sıralamasını korur.
  - Kararlı sürüme geçileceğinde (yalnızca kullanıcı istediğinde) `-devNNN` soneki kaldırılır (`0.6.5`), sonraki küçük değişiklikte `0.6.6-dev001` başlatılır.
  - Sürüm artırılırken `package.json`, `package-lock.json` (`npm install --package-lock-only`), `AGENTS.md` ve `README.md` sürüm rozeti/üst bilgisi birlikte senkronize edilir. Dev sürüm npm'e basılacaksa `--tag dev` (veya `--tag next`) kullanılmalıdır.

## KOMUTLAR
```bash
npm run dev | build | typecheck | test
npm run architecture:check
node scripts/check-pi-rpc.mjs
```

## NOTLAR
- Sembol referans sayımları `rg -w` ile alınmıştır.
- `extensions/**` çalışma zamanı paylaşımları için derlenmiş `dist/**` çıktısını import eder (`package.json.files` `src/` göndermez; `tsconfig.build.json` `.d.ts` üretir). Tarball'ı `npm pack --dry-run --ignore-scripts --json` + `check-pi-rpc.mjs` ile doğrula.

---

## Ajanlar sözleşmesi

`AGENTS.md`, bu depoda çalışan ajanlar için depo düzeyindeki sözleşmedir.

Pi alt-ajanlarının davranışı burada **tanımlanmaz**. Paketle gelen Pi alt-ajanlarının tek doğru kaynağı, KATIP Pi paketi aracılığıyla yüklenen `.katip/agents/*.md` dosyalarıdır. `researcher`, `reviewer` veya `verifier` ajanlarının davranışını değiştirmen gerekiyorsa bu istemleri burada çoğaltmak yerine `.katip/agents/` altındaki ilgili dosyayı düzenle.
## Pi alt-ajanları

KATIP, paketle birlikte gelen üç araştırma alt-ajanı sunar:

- `researcher`
- `reviewer`
- `verifier`

Bunlar `.katip/agents/` altında tanımlanır ve Pi'nin `subagent` aracıyla çağrılır.
## Bu dosyaya neler girer?

Bu dosyayı ajanlar arası depo kurallarına odaklı tut:

- çıktı konumları ve dosya adlandırma beklentileri
- uzun süren işler için çalışma alanı düzeyinde süreklilik beklentileri
- kaynak kökeni ve doğrulama gereksinimleri
- ana ajan ile alt-ajanlar arasındaki devir kuralları

Tüm ajanlar için geçerli, depo genelinde bir kısıt olmadıkça ajana özgü istem metnini burada **yineleme**.
## Özellik kapsamı

KATIP sade ama güçlü kalmalıdır. O bir yapay zekâ araştırmacısıdır; komşu verimlilik iş akışlarının bir derlemesi değildir.

Her yeni özellik, uygulanmadan önce varlık nedenini kanıtlamalıdır. Bir özelliği yalnızca en az bir temel araştırma işini doğrudan iyileştiriyorsa koru veya ekle:

- ilgili makaleleri, kodu, veri kümelerini veya önceki çalışmaları keşfetmek
- makale içeriğini okumak, çıkarmak ve anlamak
- kanıtları, yöntemleri, tekrarlanabilirliği veya atıf yapısını sıralamak
- iddiaları kaynaklara, koda, verilere veya deneylere karşı doğrulamak
- tekrarlamaları ve araştırma deneylerini planlamak veya yürütmek
- araştırmayı denetlenebilir belgeler hâlinde sentezlemek
- görselleştirme bir araştırma kararını değiştiriyorsa araştırma yapısını görselleştirmek
- araştırma döngüsünün hızını, gözlemlenebilirliğini, kaynak kökenini veya güvenilirliğini artırmak

Komşu ürün alanlarını varsayılan olarak reddet. Fon, teklif, satış, yönetim, genel yazım ve proje yönetimi iş akışları, kullanıcı bunları belirli ve etkin bir araştırma çalıştırmasının desteği olarak açıkça kapsama almadıkça KATIP'e ait değildir.

Bir komut, istem, araç, uzantı, pano, belge sayfası veya sürüm notu öğesi eklemeden önce hizmet ettiği temel araştırma işini ve onu barındırabilecek mevcut en küçük yüzeyi belirt. Değeri somut ve test edilebilir değilse ekleme.
## Pi çalışma zamanı değişiklikleri

- KATIP, Pi'yi sarmalar. Telemetriyi, araçları, uzantıları, çalışma zamanı paket kurulumunu, model/istem devrini veya alt süreç ortam değişkenlerini değiştirmeden önce kurulu Pi paket sürümünü, `node_modules/@earendil-works/pi-coding-agent/docs/` dizinini ve eşleşen çalışma zamanı kaynağını oku.
- Yerel bir Pi uzantısı veya araç ara katmanı yazmadan önce mevcut bir Pi uzantısı ya da eklentisi için Pi paket belgelerini, ayrıca npm/GitHub'ı ara; KATIP'e ait bir uygulama eklemeden önce mevcut paketi kullan, yamala veya neden yetersiz kaldığını kaydet.
- Gerçek Pi başlatma yolu doğrulanana kadar üst CLI bağlantısını eksik say: `src/pi/launch.ts`, `src/pi/runtime.ts`, paketin `pi` manifestosu, ayar uzlaştırıcısının yazdığı `packages` kayıtları ve bu paketlerin yüklediği her uzantıyı kontrol et. `node scripts/check-pi-rpc.mjs`, CLI'ı RPC kipinde başlatır ve nelerin yüklendiğini kontrol eder.
- Gözlemlenebilirlik değişikliklerinde oturum/ajan/araç yaşam döngüsü kapsamını Pi'nin içinde doğrula; istemleri, araç argümanlarını, makale metnini ve dosya yollarını yayımlanan telemetrinin dışında tut.
## Belge uyumu

- Kullanıcının göreceği değişikliklerde iş, herkese açık belgelerin uyumunu da kapsar: değişen komutu, kurulum akışını, aracı veya çalışma zamanı durumunu anlatıyorlarsa `README.md`, `REHBER-TR.md`, `RELEASES.md` ve `metadata/commands.mjs` dosyalarını güncelle. `CHANGELOG.md` ve plan dosyaları yalnızca iç takip araçlarıdır.
## Çıktı kuralları

- Araştırma çıktıları `outputs/` altına gider.
- Makale biçimli taslaklar `papers/` altına gider.
- Oturum günlükleri `notes/` altına gider.
- Çalışma alanı düzeyindeki laboratuvar defteri `CHANGELOG.md` dosyasındadır.
- Uzun süren iş akışlarının plan belgeleri `outputs/.plans/` altına gider.
- Ara araştırma belgeleri alt-ajanlar tarafından diske yazılır ve ana ajan tarafından okunur. Kullanıcı açıkça istemedikçe yanıt içinde döndürülmez.
- Uzun süren iş akışları plan belgesini durağan bir taslak değil, dışsallaştırılmış bir çalışma belleği olarak ele almalıdır. Çalıştırma ilerledikçe görev durumunu ve doğrulama durumunu orada güncel tut.
- Uzun süren veya sürdürülebilir iş akışları `CHANGELOG.md` dosyasını da kronolojik laboratuvar defteri olarak ele almalıdır: neyin değiştiği, neyin başarısız olduğu, neyin doğrulandığı ve sonra ne yapılması gerektiği.
- Önemsiz, tek seferlik işler için `CHANGELOG.md` oluşturma veya güncelleme.
## Dosya adlandırma

Belge üreten her iş akışı konudan kısa bir **slug** türetmelidir (küçük harf, kısa çizgili, dolgu sözcüğü olmayan, ≤5 sözcük; ör. `cloud-sandbox-pricing`). Tek bir çalıştırmadaki tüm dosyalar bu slug'ı önek olarak kullanır:

- Plan: `outputs/.plans/<slug>.md`
- Ara araştırma: `<slug>-research-web.md`, `<slug>-research-papers.md` vb.
- Taslak: `outputs/.drafts/<slug>-draft.md`
- Atıflı özet: `<slug>-brief.md`
- Doğrulama: `<slug>-verification.md` (inceleme raporu) veya `<belge-yolu>.verification.md` (kanıt paketi doğrulama çıktısı)
- Son çıktı: `outputs/<slug>.md` veya `papers/<slug>.md`
- Kaynak kökeni: `<slug>.provenance.md` (son çıktının yanında)

`research.md`, `draft.md`, `brief.md` veya `summary.md` gibi genel adları asla kullanma. Eşzamanlı çalıştırmalar çakışmamalıdır.
## Çalışma alanı değişiklik günlüğü

- `CHANGELOG.md` sürüm notları değil, yerel ve izlenmeyen (git tarafından yok sayılan) bir laboratuvar defteridir. Sürüm notları `RELEASES.md` dosyasındadır.
- `CHANGELOG.md` varsa kapsamlı bir işe devam etmeden önce oku.
- Anlamlı ilerlemeden, başarısız yaklaşımlardan, önemli doğrulama sonuçlarından veya yeni engellerden sonra kısa kayıtlar ekle.
- Her kayıt etkin slug'ı veya hedefi belirtmeli ve önerilen sonraki adımla bitmelidir.
- Doğrulama durumunu dürüstçe işaretle; `verified`, `unverified`, `blocked` veya `inferred` gibi etiketleri yalnızca dayanak kanıtla örtüşüyorlarsa kullan.
## Kaynak kökeni ve doğrulama

- `/arastir`, `/derinarastir` ve `/literatur` komutlarının her çıktısı bir `.provenance.md` yan dosyası içermelidir.
- Kaynak kökeni yan dosyaları kaynak dökümünü ve doğrulama durumunu kaydetmelidir.
- Kaynak doğrulama ve atıf temizliği, teslimden sonraki gelişigüzel düzenlemelere değil, `verifier` aşamasına aittir.
- İş akışı gerektiriyorsa doğrulama turları teslimden önce yapılmalıdır.
- Bir iş akışı `verified`, `confirmed` veya `checked` sözcüklerini kullanıyorsa dayanak belge gerçekte neyin ve nasıl kontrol edildiğini kaydetmelidir.
- Nicel veya kodla desteklenen çıktılarda son iddiayı destekleyen ham çıktı yollarını, betikleri veya günlükleri sakla. Yalnızca cilalı özetlere güvenme.
- Eksik kontrollerin üstünü asla örtme. Dürüst durum buysa işi `blocked`, `unverified` veya `inferred` olarak işaretle.

## Delegasyon kuralları

- Ana ajan planlar, görev dağıtır, sentezler ve teslim eder.
- İş anlamlı biçimde bölünebiliyorsa alt-ajan kullan; önemsiz işler için alt-ajan başlatma.
- Büyük ara sonuçları üst bağlama dökmek yerine dosya tabanlı devirleri tercih et.
- Görevlerin tamamlanma durumunu uzlaştırmak ana ajanın sorumluluğundadır. Alt-ajanlar atanan görevleri sessizce atlayamaz; atlanan veya birleştirilen görevler plan belgesine kaydedilmelidir.
- Kritik iddialar için sentezden sonra en az bir karşıt doğrulama turu iste. Ölümcül sorunları teslimden önce düzelt veya açıkça belirt.
