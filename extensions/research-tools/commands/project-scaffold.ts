export function buildProjectAgentsTemplate(): string {
	return `# KATIP Proje Rehberi

Bu dosya başlangıçta otomatik okunur. KATIP için projenin kalıcı belleğidir.

## Proje Özeti
- Araştırma sorusunu, hedef çıktıyı, hedef yayın yerini ve temel veri kümelerini veya kıyaslamaları buraya yazın.

## Yapay Zekâ Araştırma Bağlamı
- Problem tanımı:
- Temel hipotez:
- En yakın önceki çalışmalar:
- Gerekli temel yöntemler:
- Gerekli ablasyon deneyleri:
- Birincil ölçütler:
- Veri kümeleri / kıyaslamalar:

## Temel Kurallar
- \`Data/Raw/\` veya eşdeğer ham veri klasörlerindeki verileri değiştirmeyin.
- Önce okuyun, sonra işlem yapın: değişiklik yapmadan önce proje yapısını ve mevcut notları inceleyin.
- Kalıcı çıktıları \`notes/\`, \`outputs/\`, \`experiments/\` ve \`papers/\` altında tutun.
- Güçlü iddiaları kaynaklara dayandırın. Son metinlere doğrudan URL'ler ekleyin.

## Güncel Durum
- Bu bölümü projenin son durumu, bilinen sorunlar ve sonraki adımlarla değiştirin.

## Görev Kaydı
- Somut görevleri kimlik, sorumlu, durum ve çıktı yolu ile takip edin.
- Görevleri \`yapılacak\`, \`sürüyor\`, \`tamamlandı\`, \`engellendi\` veya \`yerini başka göreve bıraktı\` olarak işaretleyin.
- Görevleri sessizce birleştirmeyin veya atlamayın; kararı buraya kaydedin.

## Doğrulama Koşulları
- Teslimden önce geçmesi gereken kontrolleri listeleyin.
- Her kritik iddia, şekil veya ölçüt için nasıl doğrulanacağını ve ham çıktının nerede bulunduğunu kaydedin.
- İlgili kontrol gerçekten çalıştırılmadıkça \`doğrulandı\`, \`teyit edildi\` veya \`yeniden üretildi\` gibi ifadeler kullanmayın.

## Dürüstlük İlkesi
- Doğrudan gözlemleri çıkarımlardan ayırın.
- Belirsiz bir durum varsa bunu açıkça belirtin.
- Bir sonuç beklenenden daha kusursuz görünüyorsa son çıktıya eklemeden önce yeniden kontrol edilmesi gerektiğini varsayın.

## Oturum Günlüğü
- Anlamlı oturumların sonunda \`/gunluk\` ile \`notes/session-logs/\` içine kalıcı bir oturum notu yazın.

## İncelemeye Hazırlık
- Bilinen hakem kaygıları:
- Eksik deneyler:
- Eksik yazım veya çerçeveleme çalışmaları:
`;
}

export function buildSessionLogsReadme(): string {
	return `# Oturum Günlükleri

Her anlamlı KATIP oturumu için \`/gunluk\` ile kalıcı bir not yazın.

Önerilen içerik:
- yapılan işler
- en güçlü bulgular
- yazılan çıktılar
- çözülmemiş sorular
- sonraki adımlar
`;
}
