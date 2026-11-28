# src/docx — DOCX üretimi ve eklentileri

16 dosya (10 kök `.ts` + `plugins/` içinde 4 `.ts` ve 2 `README.md`); birinci sınıf KAEÜ Tez (`kaeu`, varsayılan), YÖK Tez (`yok-tez`) ve DergiPark (`dergipark`) çıktıları, üniversite YAML profilleri, Vancouver/APA/İSNAD/IEEE CSL stilleri, Word `SEQ`/`REF` çapraz referansları ve DergiPark ön kontrolü.

## GENEL BAKIŞ

KATIP çalışma alanını (`outputs/<slug>.md`, `-hizli.md`, `-tez.md`, `inventory.json`) ortak `DocxIr` yapısına çevirir, seçilen eklentiyle `.docx` üretir, OOXML alanlarını/yer imlerini doğrular.

## AKIŞ

`parseKatipWorkspace` (veya `quick-scan-adapter.ts`) → `profiles.ts` + `figures.ts` → `exportLiteraturDocx` (`registry.ts`) → eklenti (`kaeu` saf Node.js `kaeu.ts`; `yok-tez` saf Node.js `docx` — `kaeu.ts` veya genel YÖK `index.ts`; `dergipark` Python + `matplotlib`) → `preflight.ts` (isteğe bağlı `--on-kontrol`/`--kor-hakem`) → `postProcessDocx`/`validateDocx` (`ooxml.ts`, `ooxml-fields.ts`) → `outputs/<slug>-*.docx`.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Workspace ayrıştırma | `parser.ts` | `parseKatipWorkspace` |
| Hızlı tarama uyarlama | `quick-scan-adapter.ts` | `-hizli.md` → `DocxIr` |
| Dışa aktarma orkestratörü | `registry.ts` | `exportLiteraturDocx`, `detectDocxEngines` |
| Ayar | `settings.ts` | varsayılan `kaeu` + `autoOnDeliver:true` + `profile:"kaeu"` |
| YAML profilleri | `profiles.ts` | `kaeu` (varsayılan), `yok-varsayilan`, `itu`, `odtu`, `hacettepe`, özel `.yaml` |
| Şekil/tablo numaralama | `figures.ts` | tekil TS numaralama (`katip_tablo_N`, `katip_sekil_N`) |
| OOXML alanları/doğrulama | `ooxml.ts`, `ooxml-fields.ts` | Word `SEQ`/`REF`/bookmark, `postProcessDocx`, `validateDocx` |
| YÖK Tez & DergiPark ön kontrol/kör hakem | `preflight.ts` | `runYokTezPreflight`, ISO 7064 ORCID, beyanlar, `core.xml`/`app.xml` temizliği |
| Tipler | `types.ts` | `DocxExportFormat`, `DocxExportSettings`, `DocxPluginId`, `DocxIr` |
| KAEÜ & YÖK Tez | `plugins/yok-tez/{index.ts,kaeu.ts,helpers.ts}` | saf Node.js (`docx` + `jszip`, Python yok); `kaeu` eklentisi ve `templateMode === "kaeu"` → `kaeu.ts` |
| DergiPark | `plugins/dergipark/index.ts` | Python renderer (`python-docx` + `lxml` + `matplotlib`) |

## KURALLAR

- Biçim, profil, stil ve dil env ile ezilebilir: `KATIP_DOCX_FORMAT`, `KATIP_DOCX_PROFILE`, `KATIP_DOCX_STYLE`, `KATIP_DOCX_LOCALE`; kalıcı ayar `settings.json` `docxExport` (`{ format, autoOnDeliver, profile, citationStyle?, locale?, blindReview?, preflight? }`).
- Her eklenti kendi dosyasını üretir; `both` iki, `all` üç ayrı dosya üretir.
- `kaeu` ve `yok-tez` Python gerektirmez; DergiPark Python çalışma zamanını `checkDergiparkRuntime` ile doğrula, yoksa `off`/KAEÜ/YÖK'e düş.
- Kullanıcıya görünen etiketler Türkçe; dosya adları `<slug>-kaeu.docx`, `<slug>-yok-tez.docx`, `<slug>-dergipark.docx`, `<slug>-dergipark-kor-hakem.docx`.

## YASAKLAR

- Eklenti mantığını `extensions/docx-export/` içinde ikinci kez yazma; kaynak `src/docx/`.
- Python'u sabit `python` diye çağırma; platforma göre yürütülebilir çözümleme kullan.
- `outputs/` (veya açık `--cikti` hedefi) dışına yazma.

## NOT

`src/docx/plugins/dergipark/index.ts` Python betiğini `extensions/docx-export/plugins/dergipark/render_dergipark.py` altından çözer; paketleme kontrolünde bu yolun tarball'da bulunduğunu doğrula.

## TESTLER

`tests/docx-*.test.ts`, `tests/literatur-docx-lab.test.ts`, `tests/cli-faz1-faz2-commands.test.ts`.
