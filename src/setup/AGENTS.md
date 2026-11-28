# src/setup — Kurulum, doktor ve yapılandırma sihirbazı

8 dosya; ilk açılış, sağlayıcı/araştırma anahtarları, DOCX ve önizleme ayarları. CLI'nin ilk deneyim yüzeyi olduğu için ayrı dosya.

## GENEL BAKIŞ

Etkileşimli 6 bölümlü kurulumu, `katip tani/durum` denetimini ve istekli yapılandırma bölümlerini yönetir.

## BÖLÜMLER

6 bölüm (`model`, `research`, `alpha`, `packages`, `preview`, `docx`); çalışma sırası `research → model → alpha → packages → preview → docx`.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Sihirbaz akışı | `setup.ts` | `runSetup`, `hasCompletedSetup` |
| Doktor/durum | `doctor.ts` | `runDoctor`, `runStatus` |
| Prompt ilkelleri | `prompts.ts` | `promptSelect`, `promptConfirm`, ... |
| Sağlayıcı kurulumu | `model-providers.ts` | model girişi/anahtarı |
| Araştırma anahtarları | `research.ts`, `research-fields.ts` | `.env` alanları |
| DOCX ayarı | `docx.ts` | biçim + otomatik üretim (`katip kurulum docx`) |
| Önizleme bağımlılıkları | `preview.ts` | pandoc/tarayıcı |

## KURALLAR

- İlk açılış marker'ı `setup.json`; kullanıcı başına bir kez, proje başına değil.
- Etkileşimsiz terminalde açık komutları yazdır ve çık; sihirbazı zorla açma.
- Araştırma anahtarlarını proje `.env` dosyasına yazarken ilgisiz baytları koru.
- Tüm kullanıcı metinleri Türkçe; `@clack/prompts` sarmalayıcıları `prompts.ts` içinde.
- `noModelMessage` gibi yönlendirmeleri tek yerde tut.

## YASAKLAR

- `process.exit()` çağırma; sayısal kod döndür.
- Prompt mantığını doğrudan `@clack/prompts` ile tekrar yazma.
- `src/setup/` modülünü deterministik çekirdeklerden (`scripts/lib/research/`) veya saf alan katmanlarından import etme.

## TESTLER

`tests/setup-command.test.ts`, `doctor.test.ts`, `first-run.test.ts`, `setup-theme.test.ts`, `model-preset-providers.test.ts`.
