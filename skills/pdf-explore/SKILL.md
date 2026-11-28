---
name: pdf-explore
description: Bilimsel PDF'leri ayrıştır, parçala, yöntem/tablo/şekil kanıtlarını çıkar ve çapraz kontrol yap. Görev bir veya birden çok PDF'nin farklı bölümlerindeki verilere dayanıyorsa kullan.
---

# PDF İncelemesi

Tam belge özeti için kanonik `/ozetle`, yapılandırılmış eleştirel değerlendirme için `/incele` iş akışını çalıştır.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve notları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

Hedefli PDF çıkarma adımları:
1. Yerel PDF metnini `document_parse` ile çıkar; araç çalışırken kabuktan `pdftotext` veya özel Python betiği yazma.
2. Uzun belgeleri bağlam çürümesini önlemek için `katip_arastirma(islem: "belge_parcala")` ile sınırlı pencerelere böl ve ilgili parçaları oku.
3. Tablo değerlerini, şekil etiketlerini, erişim numaralarını ve alıntıları sayfa/bölüm bilgisine bağla; yöntem, şekil açıklamaları ve eklerle çapraz kontrol et.
4. Çıkarılan notları ve kaynak kökeni kayıtlarını `outputs/` veya `notes/` altına kaydet.
