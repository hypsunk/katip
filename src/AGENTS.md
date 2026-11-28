# src — Uygulama kaynağı

Bu dosya 60 kaynak dosyası ve 10 alt dizin nedeniyle oluşturuldu. Kök sözleşmesini tekrarlamaz; yalnız `src/` iç yapısını ve kod kurallarını anlatır.

## GENEL BAKIŞ

KATIP CLI'ının TypeScript çekirdeği: Pi alt sürecini başlatır, model/sağlayıcı ve kurulum akışlarını yönetir, kaynak/tez/DOCX komutlarını çalıştırır. `src/index.ts` derlenmiş giriştir; gerçek yönlendirme `src/cli.ts` içindedir.

## YAPI

```text
index.ts        # dist girişi; Node sürümü + cli.js
cli.ts          # tek CLI yönlendirici; main()
cli-args.ts     # tek strict argüman ayrıştırıcı
bootstrap/      # ilk açılış ajan dizini
commands/       # model çağırmayan CLI işleyicileri (arastirma, docx, kaynak, tez)
config/         # KATIP_HOME yolları, .env, JSON
docx/           # DOCX IR, YAML profilleri, ön kontrol + YÖK Tez/DergiPark motorları
model/          # model kataloğu, sağlayıcılar, auth, katman
pi/             # Pi başlatma, ortam (PI_TELEMETRY=0), paketler, ayarlar
search/         # yalnız web arama CLI durumu; asıl ayar pi/web-access.ts
setup/          # 6 bölümlü kurulum sihirbazı, doktor, araştırma/DOCX ayarı
system/         # çalıştırılabilirler, Node sürümü, URL, güncelleme
ui/             # terminal, splash, tema çıktısı
```

## AKIŞ

1. `bin/katip.js` → `dist/index.js` → `src/index.ts` → `main()`.
2. `main()` önce `katip arastirma` sonlu dalını çalıştırır (`commands/research.ts`); Pi ve ayar başlatmaz.
3. Diğer komutlar `runMain()` içinde yönetilir; sohbet `pi/launch.ts` üzerinden Pi'yi spawn eder.
4. `metadata/commands.mjs` CLI yardımı ve komut listesinin tek kaynağıdır.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Yeni CLI komutu | `cli.ts` + `metadata/commands.mjs` | komut işleyicisini `commands/` altına ayır |
| Sonlu araştırma/kaynak/tez komutları | `commands/{research,references,thesis}.ts` | `scripts/lib/research/` motorunu çağırır |
| Pi başlatma/ortam | `pi/launch.ts`, `pi/runtime.ts`, `pi/settings.ts` | spawn, argüman ve `PI_TELEMETRY=0` |
| Model/sağlayıcı | `model/registry.ts`, `model/catalog.ts`, `model/commands.ts` | ortak çalışma zamanı |
| Kurulum/doktor | `setup/setup.ts`, `setup/doctor.ts`, `setup/prompts.ts` | etkileşimli akışlar |
| DOCX | `docx/registry.ts`, `docx/settings.ts`, `docx/profiles.ts`, `docx/plugins/` | YÖK Tez + DergiPark |
| Yollar/.env | `config/paths.ts`, `config/env-file.ts` | tek yol kaynağı |

## KURALLAR

- ESM/NodeNext: `.ts` içinden göreli import `.js` ile biter.
- Kullanıcıya görünen metin Türkçe; tanımlayıcı ve dosya adları İngilizce.
- `typebox` kullan; `@sinclair/typebox` yasak.
- Komut işleyicileri sayısal çıkış kodu döndürür; `process.exit()` yok (yalnız `index.ts` üst seviye catch).
- Yol türetmesi `src/config/paths.ts` üzerinden; env önceliği shell > cwd `.env` > `~/.katip/.env`.
- `tsconfig.json` src+extensions+tests tip denetler; `tsconfig.build.json` `src/` → `dist/` (`.js` + `.d.ts`) derler.

## YASAKLAR

- İkinci bir argüman ayrıştırıcı ekleme; `cli-args.ts` tek.
- Saf alan katmanları (`check-architecture.mjs` içinde ayrılan gelecek alan dizinleri) `cli*`, `commands/`, `setup/`, `ui/` import edemez.
- 1200 satırı aşan dosya `architecture:check`i düşürür (`cli.ts` istisna); 800 satır uyarı.
- `dist/` elle düzenlenmez.

## KOMUTLAR

```bash
npm run typecheck
npm test
npm run architecture:check
node scripts/check-pi-rpc.mjs
```
