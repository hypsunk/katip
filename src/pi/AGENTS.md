# src/pi — Pi çalışma zamanı köprüsü

6 dosya; KATIP ile Pi alt süreci arasındaki tek köprü. `src/` içinde yaygın olarak import edildiği için ayrı dosya.

## GENEL BAKIŞ

Pi'yi spawn eder, argüman/ortam üretir (`PI_TELEMETRY=0` dâhil), paket kayıtlarını ve web erişimini yönetir.

## AKIŞ

`launchPiChat` → `ensureKatipCommandShim` + `ensureKatipWorkspaceScaffold` → `runPi` → `spawn(process.execPath, [piCliPath, ...buildPiArgs(options)])`.

`buildPiArgs` `--session-dir`, `--system-prompt .katip/SYSTEM.md`, mode/model/thinking ve istem argümanlarını üretir.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Süreç başlatma | `launch.ts` | `launchPiChat`, `runPi` |
| Argüman/ortam | `runtime.ts` | `buildPiArgs`, `buildPiEnv` (`PI_TELEMETRY=0`), `resolvePiCliPath` |
| Ayar/paket senkronu | `settings.ts` | `ensureKatipSettings`, `reconcileKatipPackages` (eski `pi-btw` temizliği dâhil) |
| Paket ön ayarları | `packages.ts` | isteğe bağlı Pi paketleri |
| Web erişimi | `web-access.ts` | arama sağlayıcısı durumu |
| Pencere | `window.ts` | terminal büyütme |

## KURALLAR

- Pi peer dependency'dir; `BUNDLED_PI_PACKAGES` = `pi-subagents`, `pi-web-access`, `pi-docparser` (3 paket).
- Paketler `settings.json` `packages` alanına yerel yol olarak yazılır; app root önce gelir.
- `/kurulum` terminal devri IPC kanalıyla yapılır; stdin/stdout sohbet protokolüne ayrılmıştır.
- Windows'ta Git Bash `%LOCALAPPDATA%\Programs\Git` altında aranır; PATH'te varsayma.
- Üst Pi telemetrisi `buildPiEnv` içinde koşulsuz olarak `PI_TELEMETRY=0` ile kapatılır; KATIP PostHog telemetrisi kullanmaz.

## YASAKLAR

- `src/pi/` dışında Pi spawn etme; ikinci başlatma yolu açma.
- Pi sürümünü/ortam değişkenlerini değiştirmeden önce kök sözleşmedeki Pi kaynak okuma kuralını atlama.
- `dist/` veya `node_modules` içindeki Pi dosyalarını elle düzenleme.

## TESTLER

`tests/pi-launch.test.ts`, `pi-runtime.test.ts`, `pi-settings.test.ts`, `pi-web-access.test.ts`, `telemetry.test.ts`, `window.test.ts`.
