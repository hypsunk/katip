# scripts — Kurulum, denetim ve paketleme yardımcıları

83 dosya, 2 alt dizin (`install/` 4 dosya; `lib/` 4 kök dosya + `lib/research/` 61 kök dosya + `lib/research/csl/` 6 CSL/yerel dosyası; kök `scripts/` 8 dosya). `scripts/lib/research/` ayrı bir alt bilgi tabanına sahiptir; bu dosya kök betikleri ve install/paketleme akışını anlatır.

## GENEL BAKIŞ

Node ESM betikleri: kurulum, mimari/Node/Pi/RPC denetimleri, paket bütçesi, yerel paketleme, `npm audit` ve SciDB çerezi.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Mimari denetimi | `check-architecture.mjs` | 800 uyarı / 1200 hata; domain import sınırları |
| Node sürümü | `check-node-version.mjs` | `preinstall`; >=22.22 |
| Pi RPC | `check-pi-rpc.mjs` | `bin/katip.js --mode rpc`; komut kaydı |
| Paket bütçesi | `verify-package-budget.mjs` | 2 MiB / 8 MiB / 1000 dosya |
| Yerel paket | `build-native-bundle.mjs` | `dist/release/` arşivleri (`__pycache__`, `.omc/.omo/.senpi`, alt `AGENTS.md` hariç) |
| Prepack temizliği | `clean-publish-artifacts.mjs` | `dist/` siler |
| npm audit | `npm-audit.mjs` | undici allowlist |
| SciDB çerezi | `scidb-cookie.mjs` | değeri yazdırmaz |
| Kurulum | `install/install.{sh,ps1}` | kaynak/prefix |
| Skill kopyalama | `install/install-skills.{sh,ps1}` | codex/user/repo/opencode |
| Alt süreç / arşiv | `lib/child-process-command.{mjs,d.mts}`, `lib/deterministic-archive.{mjs,d.mts}` | Windows kabuk ve deterministik arşiv yardımcıları |
| Araştırma lib'i | `lib/research/` | ayrı `AGENTS.md` |

## KURALLAR

- Betikler Node ESM `.mjs`; paylaşılan lib'lerde `.d.mts` el ile korunur.
- Windows uyumu için `lib/child-process-command.mjs` kullan; doğrudan `cmd /c` varsayma.
- Sır yazdırma yok; `scidb-cookie` yalnız durum bildirir.
- CI bu betikleri üç işletim sisteminde çalıştırır; `npm test` kapsamaz.

## YASAKLAR

- Aynı mantığı `src/` içine kopyalama; araştırma motoru `scripts/lib/research/` tek kaynak.
- `package.json.files` dışında kalan bir dizini yayınlanmış varsayma.
- Sürüm notlarını `CHANGELOG.md`'ye yazma; sürüm notu `RELEASES.md`.

## KOMUTLAR

```bash
node scripts/check-architecture.mjs
node scripts/check-pi-rpc.mjs
node scripts/verify-package-budget.mjs <pack.json> <tarball>
npm run build:native-bundle
npm run scidb:cookie
```
