# KATIP DOCX Dışa Aktarma Kılavuzu

Üç bağımsız biçim eklentisi desteklenir: **KAEÜ Tez** (`kaeu`, varsayılan), **YÖK Tez** (`yok-tez`) ve **DergiPark / TR Dizin** (`dergipark`). Biçimler asla tek `.docx`'te birleştirilmez; teknik kapsam ve erişim günlükleri Markdown raporunda kalır.

## Kullanım
- `katip docx durum` · `katip docx profiller`
- `katip docx ayarla <off|kaeu|yok-tez|dergipark|both|all> [--otomatik|--elle] [--profil <id|yol>] [--stil <stil>] [--dil <tr-TR|en-US>]` (`/docx ayar`)
- `katip docx uret <slug> [--bicim <bicim>] [--profil <id|yol>] [--stil <stil>] [--dil <dil>] [--rapor <yol> | --tez] [--on-kontrol] [--kor-hakem] [--dogrula] [--cevrimdisi] [--kati] [--cikti <dizin>]` (`/docx`)
- Ortam geçersiz kılmaları: `KATIP_DOCX_{FORMAT,PROFILE,STYLE,LOCALE}`.

## Python Önkoşulları (Yalnızca `dergipark` Eklentisi)
- `kaeu` ve `yok-tez` eklentileri saf Node.js ile çalışır; Python gerektirmez.
- Yalnızca `dergipark` (ve PRISMA PNG) için: `pip install python-docx lxml matplotlib`.

## Doğrulama ve Sorun Giderme
- Dışa aktarma salt okunurdur; kaynak `.md`/`.provenance.md` değiştirilmez, `Verification: BLOCKED` uyarıları gizlenmez.
- Sorunda `katip docx durum`, `KATIP_DOCX_*` değişkenleri ve Windows Store `python.exe` takma adını kontrol edin.
