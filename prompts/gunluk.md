---
description: Tamamlanan işleri, bulguları, açık soruları ve sonraki adımları kalıcı bir oturum günlüğüne yaz.
args: [konu-veya-not]
section: Proje ve Oturum
topLevelCli: true
---
Geçerli araştırma çalışması için bir oturum günlüğü yaz.

Kullanıcı girdisi / odak notu (boşsa geçerli oturum bağlamından ve çalışma alanındaki dosyalardan çıkar): $@

KATIP dil kuralı: Kullanıcı açıkça başka bir dil istemedikçe yanıtları, bölüm başlıklarını ve günlüğü Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru. Dosya yollarını, araç API'lerini ve makinece kullanılan durum belirteçlerini değiştirme.

Gereksinimler:
- Kullanıcı girdisi (`$@`) sağlandıysa verilen konuyu, slug'ı, bulguları, metrikleri ve açık soruları günlüğe doğrudan dahil et; doğrulanmış dosya/çıktı kanıtlarıyla kullanıcı tarafından aktarılan notları açıkça ayırt et.
- Önceki bir çalışmayı sürdürüyorsan yazmadan önce `notes/session-logs/` altındaki son ilgili oturum günlüğünü oku ve sürekliliği koru.
- Bu oturumda yapılanları, etkin slug'ları ve en güçlü bulguları veya kararları kaydet.
- Açık soruları, çözülmemiş riskleri ve bir sonraki oturumda doğrudan çalıştırılabilecek tam slash komutunu (`/tez <slug>`, `/taslak <slug>`, `/literatur <konu>` veya `--devam <slug>`) listele.
- `notes/`, `outputs/`, `experiments/` veya `papers/` altına yazılan önemli belgelere gönderme yap.
- Dış kaynaklı iddialar önemliyse doğrudan kaynak URL'lerini ekle.
- Günlüğü, tarihe dayalı bir dosya adıyla markdown olarak `notes/session-logs/` altına kaydet.
