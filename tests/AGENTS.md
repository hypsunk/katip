# tests — Node test paketi

160 dosya: 155 kök `*.test.ts`, `isolate-tmpdir.ts` ve `fixtures/` (4 dosya). Kök glob yalnız `tests/*.test.ts` çalıştırır; alt dizinler ayrı `AGENTS.md` gerektirmez.

## GENEL BAKIŞ

Node yerleşik `node:test` + `tsx`; seri çalışır, her koşuya özel geçici TMPDIR ve `PI_TELEMETRY=0` ile izole edilir.

## KOMUTLAR

```bash
npm test
node --import tsx --import ./tests/isolate-tmpdir.ts --test --test-concurrency=1 tests/<ad>.test.ts
node --import tsx --import ./tests/isolate-tmpdir.ts --test --test-concurrency=1 tests/science-database-*.test.ts
```

## YAPI

| Yol | Kapsam |
|-----|--------|
| `tests/*.test.ts` | Birim/entegrasyon: araştırma motoru, 28 bilim kaynağı, scrape/batch, CSL/tez/DOI bütünlüğü, DOCX, env/Pi/TUI/paketleme |
| `tests/fixtures/` | Kanal kapsamı/makbuz fabrikaları, kayıtlı Semantic Scholar JSON, ikili DOCX |

## KURALLAR

- `node:assert/strict`, düz `test()` çağrıları; jest/vitest/mocha ekleme.
- Ağ yok: `fetch` stub'ları veya yerel mock sunucular; gerçek API anahtarı kullanma.
- Geçici dizinler `mkdtempSync(tmpdir(), ...)`; temizliği `isolate-tmpdir.ts` yapar.
- Her test `afterEach` içinde env ve `globalThis.fetch`'i geri yükler.
- Göreli import'lar `.js` sonekli (ör. `./fixtures/research-channel-coverage.js`).
- Platforma özel testleri `process.platform === "win32"` ile atla; sessizce yanlış sonuç verme.

## YASAKLAR

- Alt dizinlere `*.test.ts` koyma; kök glob (`tests/*.test.ts`) yakalamaz.
- Gerçek ağ/anahtar/LLM çağrısı yapma; `PI_OFFLINE=1` ve `PI_TELEMETRY=0` beklentisini bozma.
- Test sırasını veya paylaşılan global durumu varsayma; `--test-concurrency=1` olsa da dosyalar arası bağımlılık kurma.
- `dist/` veya kullanıcı home'unu yazma; yalnız geçici kök.

## NOTLAR

- `.github/workflows/e2e.yml` adı yanıltıcı: `npm test` + typecheck + architecture + installer/RPC kontrollerini çalıştırır.
