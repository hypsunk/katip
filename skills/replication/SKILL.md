---
name: replication
description: Bir makale, iddia veya ölçütün tekrarlanmasını planla; yalnızca açık ortam seçiminin ardından çalıştır. Kullanıcı sonuçları tekrarlamak, deney yeniden üretmek, iddiayı deneysel doğrulamak veya tekrarlama paketi hazırlamak istediğinde kullan.
---

# Araştırmayı Tekrarlama

KATIP'in `/tekrarla` iş akışını çalıştır. Slash komutu, bütün iş akışı talimatlarını etkin oturumda açar; kurulu beceri dizininden göreli bir şablon dosyası okumaya çalışma.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Kullanılan ajan: `researcher`

Herhangi bir kod çalıştırmadan önce kullanıcıdan çalışma ortamını seçmesini iste (yerel, sanal ortam, bulut veya yalnızca plan).

Çıktı: tekrarlama planı; kullanıcı çalıştırmayı açıkça seçtiğinde betikler, ham çıktılar ve sonuçlar da diske kaydedilir.
