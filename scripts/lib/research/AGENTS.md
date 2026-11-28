# scripts/lib/research — Deterministik araştırma motoru

61 kök dosya (30 `.mjs` + 31 `.d.mts`, tür-yalnız `types.d.mts` dâhil) + `csl/` altında 6 CSL stil/yerel dosyası (toplam 67 dosya); model çağırmayan araştırma kayıt/doğrulama/atıf/tez/yayın motoru. `katip arastirma`, `katip kaynak`, `katip tez` ve Pi uzantısı ortak kullanır.

## GENEL BAKIŞ

Araştırma koşularını, aşama kapılarını, kanal makbuzlarını, kanıt paketlerini, CSL atıf biçimlendirmesini, DOI bütünlük denetimini, çok bölümlü tez birleştirmeyi ve yayın manifestlerini dosya tabanlı yönetir. Model çağırmaz.

## YAPI

```text
index.mjs                   # ortak giriş; tüm dışa aktarımlar
store / lock / workspace    # koşu durumu, aşamalar, kilit, güvenli yazım
evidence / coverage         # kanıt paketi, kanal kapsamı
channel-ledger / inventory  # kanal makbuzları, kayıt envanteri ve kimlik (identity)
publication / profiles      # yayın manifesti/snapshot, literatür profilleri
systematic-gates            # sistemli derleme PRISMA/RoB2/GRADE kapıları
reference-library           # kalıcı BibTeX/CSL-JSON kütüphanesi
csl-formatter               # çevrimdışı APA 7, İSNAD, IEEE, Vancouver, numeric CSL motoru
doi-integrity               # Crossref + Retraction Watch DOI bütünlük doğrulaması
consistency-check           # atıf/tablo/şekil tutarlılık denetimi
thesis-assembler            # çok bölümlü tez birleştirme
render* / bundle-builder    # rapor (render, render-quick-scan, render-scrape, render-auxiliary, render-auxiliary-extra), export-scrape ve paket üretimi
schemas / quick-scan-schema / synthesis-schema / normalize-json
output-linter               # rapor dil/placeholder denetimi
types.d.mts                 # paylaşılan tür bildirimleri
```

## NEREYE BAKILIR

| Görev | Konum |
|-------|-------|
| Dışa aktarım yüzeyi | `index.mjs` |
| Koşu durumu | `store.mjs`, `lock.mjs`, `workspace.mjs` |
| Kanıt ve bütünlük doğrulama | `evidence.mjs`, `coverage.mjs`, `doi-integrity.mjs`, `consistency-check.mjs` |
| Kanal makbuzları | `channel-ledger.mjs`, `inventory.mjs`, `identity.mjs` |
| Kaynak kütüphanesi ve CSL | `reference-library.mjs`, `csl-formatter.mjs`, `thesis-assembler.mjs` |
| Yayın ve render | `publication.mjs`, `render.mjs`, `render-quick-scan.mjs`, `render-scrape.mjs`, `render-auxiliary.mjs`, `render-auxiliary-extra.{mjs,d.mts}` |
| Sistemli derleme ve lint | `systematic-gates.mjs`, `profiles.mjs`, `output-linter.mjs` |
| Şemalar | `schemas.mjs`, `quick-scan-schema.mjs`, `synthesis-schema.mjs`, `types.d.mts` |

## KURALLAR

- Düz ESM; tip bildirimleri `.d.mts` el ile güncellenir (`render-auxiliary-extra.d.mts` dâhil her `.mjs` için eşleşen `.d.mts` bulunur).
- Girdi/çıktı yolları çalışma alanına göre; dışına yazma.
- `TODO` yalnız `TODO: run experiment` biçiminde; `TBD` ve `[konu]/[tarih]/[slug]` yasak.
- Deterministik kal: saat/dosya sırası dışında rastgelelik yok.
- `index.mjs` dışa aktarım yüzeyini bozmadan iç modülleri böl.

## YASAKLAR

- Pi/model kodu import etme; motor model çağırmaz.
- `src/` veya `extensions/` modüllerini import etme (bağımlılık yönü ters).
- `.d.mts` olmadan yeni `.mjs` dışa aktarımı ekleme.
- Kullanıcıya görünen durum belirteçlerini değiştirme (`verified`, `blocked`, `unverified`).

## TESTLER

`tests/research-store.test.ts`, `research-evidence.test.ts`, `research-publication.test.ts`, `research-output-linter.test.ts`, `archive-reproducibility.test.ts`, `csl-formatter.test.ts`, `doi-integrity.test.ts`, `thesis-assembler.test.ts`.
