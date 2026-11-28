# src/model — Model kataloğu ve sağlayıcılar

10 dosya; model kimlikleri, sağlayıcı kaydı, öneri seçimi ve `katip model` komutları. `src/` içinde 20 dosya tarafından import edildiği için ayrı dosya.

## GENEL BAKIŞ

Pi'nin model çalışma zamanını sarar; Magpie ve Evren gibi özel sağlayıcıları CLI ile Pi uzantısı arasında paylaşılan tanımdan kaydeder.

## NEREYE BAKILIR

| Görev | Konum | Not |
|-------|-------|-----|
| Çalışma zamanı | `registry.ts` | `createModelRuntime`; `allowModelNetwork:false` |
| Katalog/öneri | `catalog.ts` | araştırma modeli öncelikleri, pro sınıfı |
| CLI komutları | `commands.ts` | `katip model liste\|giris\|cikis\|sec\|katman` |
| Magpie | `magpie.ts` | loopback `127.0.0.1:3425/v1`; iki yerde kayıt |
| Evren | `evren.ts` | canlı `/v1/models`; yetenek yenileme |
| models.json | `models-json.ts` | `auth.json` yanında yazılır |
| API-key sağlayıcıları | `api-key-providers.ts`, `custom-provider-setup.ts` | ön ayarlar |
| Hizmet katmanı | `service-tier.ts` | OpenAI `service_tier` |
| Terminal auth | `terminal-auth.ts` | OAuth/API anahtarı akışı |

## KURALLAR

- Özel sağlayıcıyı hem Pi uzantısında hem CLI çalışma zamanında kaydet; tanımı tek yerde tut (`magpie.ts` gibi).
- `createModelRuntime` ağa çıkmaz; canlı katalog yalnız `configureMagpieProvider()`/`evren.ts` içinde.
- `models.json` `auth.json` ile aynı dizinde; kullanıcı kaydını elle düzenlemeyi varsayma.
- Kullanıcıya görünen hata mesajları Türkçe; model kimlikleri özgün kalır.

## YASAKLAR

- Sabit/eski model kimliği gömme; Evren için canlı `/v1/models` kullan.
- `models.json` içine sır yazma; anahtarlar Pi auth deposunda.
- Pro modelini geniş regex ile "premium" sayma; `NON_PREMIUM_PRO_MODEL_IDS` istisnası dar kalmalı.

## TESTLER

`tests/model-*.test.ts`, `catalog-snapshot.test.ts`, `evren.test.ts`, `models-json.test.ts`.
