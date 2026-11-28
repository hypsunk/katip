# extensions/research-tools — Pi araştırma uzantısı

96 dosya (`shared.ts` + 5 alt dizin); deponun en büyük alt sistemi. `extensions/research-tools.ts` girişi tüm araçları, komutları ve TUI bileşenlerini kaydettiği için ayrı dosya.

## GENEL BAKIŞ

Pi'ye 29 akademik kaynak, araştırma motoru, kanal defteri, batch keşif/tarama ve KATIP TUI'sini ekler. Model çağırmayan araçlar deterministik `scripts/lib/research/` ile çalışır.

## YAPI

```text
extensions/research-tools.ts   # giriş; kayıt sırası önemli
shared.ts                      # APP_ROOT, KATIP_VERSION
commands/                      # /yardim, /baslat, /ciktilar, /arastirma, /arama, /kurulum (7 dosya)
databases/                     # 29 kaynak adaptörü + dispatch/http/pacing (38 dosya)
engine/                        # research run/stage/receipt/bundle + batch-* (25 dosya)
providers/                     # alpha, discovery, huggingface, magpie, docx-fallback (6 dosya)
ui/                            # header, statusline, editor, panel, renderer, filtre (20 dosya)
```

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Kayıt | `../research-tools.ts` | araç/komut kayıt sırası |
| Kaynak arama | `databases/science-databases.ts` | `scienceDatabaseSearch` |
| Kaynak adaptörü | `databases/science-database-*.ts` | her kaynak tek dosya |
| HTTP/pacing | `databases/science-database-http.ts`, `request-pacer.ts`, `ncbi-rate-limit.ts` | |
| Araştırma koşusu | `engine/research-run.ts`, `research-engine.ts` | aşama/kapı |
| Batch | `engine/batch-*.ts` | discovery, scrape, reconcile |
| Kanal defteri | `engine/channel-ledger.ts` | makbuzlar |
| UI | `ui/*` | TUI ve renderer |
| alpha/HF | `providers/alpha.ts`, `providers/huggingface.ts` | |
| PubMed onarımı | `databases/fetch-content-pubmed.ts` | motordan önce kayıt |

## KURALLAR

- Yeni araç/komut eklerken `../research-tools.ts` içine kaydı ekle; kayıt sırası görünür davranışı değiştirebilir.
- Çalışma zamanı paylaşımları için derlenmiş `../../../dist/...js` import et (`../../../src/` importu yasak; tarball `src/` içermez).
- Kullanıcıya görünen metin Türkçe; araç adları, JSON alanları ve durum belirteçleri İngilizce kalır.
- Her kaynak adaptörü ortak HTTP/pacing katmanını kullanır; doğrudan `fetch` ile rate-limit'i atlama.
- Testlerde gerçek ağ yok: `fetch` stub'ları veya yerel mock sunucular kullanılır; kaynak host'ları `ALL_KNOWN_ACADEMIC_HOSTS` ile sınırlıdır.
- `metadata/commands.mjs` komut açıklamalarının kaynağıdır; yeni komut/araç oraya da işlenir.

## YASAKLAR

- Aynı aracı iki kez kaydetme; `session_start` içinde oturum başına bir kez kurulan UI sarmalayıcılarını çoğaltma.
- `scripts/lib/research/` motorunu model çağrılarıyla kirletme; orası deterministik kalır.
- `python` çağırma; platforma göre çözümlenmiş yürütülebilir kullan.
- Kaynak eklerken test ve `channelCoverage` beklentilerini atlama.

## TESTLER

`tests/science-database-*.test.ts`, `tests/research-*.test.ts`, `tests/header.test.ts`, `tests/help-command.test.ts`, `tests/help-commands.test.ts`, `tests/research-extension.test.ts`.
