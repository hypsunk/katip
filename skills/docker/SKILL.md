---
name: docker
description: Araştırma kodunu tekrarlama, deney ve ölçüm için yalıtılmış Docker kapsayıcılarında çalıştır. Kullanıcı Docker ortamını seçtiğinde veya kodu yalıtılmış bir ortamda çalıştırmak istediğinde kullan.
allowed-tools: Bash(docker:*)
---

# Docker Çalışma Ortamı

KATIP ana makinede kalırken araştırma kodunu Docker kapsayıcılarında çalıştır. Kapsayıcı proje dosyalarına erişir, komutları çalıştırır ve sonuçlar bağlı dizine yazılır.

Kullanıcı açıkça başka bir dil istemedikçe yanıtları ve raporları Türkçe yaz. Kaynak/yayın başlıklarını, yazar adlarını, doğrudan alıntıları ve teknik kimlikleri özgün biçimleriyle koru.

## Ne Zaman Kullanılır?

- Kullanıcı `/tekrarla` veya `/deney` iş akışında Docker ortamını seçtiğinde
- Bir makalenin deposundaki güvenilmeyen kodu çalıştırırken
- Paket kuran veya sistem durumunu değiştiren deneylerde
- Kullanıcı KATIP araştırma kodunu yalıtılmış bir ortamda çalıştırmak istediğinde

## Nasıl Çalışır?

1. Araştırma koduna uygun temel imajı oluştur veya indir
2. Proje dizinini kapsayıcıya bağla
3. Deney komutlarını kapsayıcının içinde çalıştır
4. Sonuçları bağlı dizine yaz

## Kapsayıcıda Komut Çalıştırma

En yaygın durum olan Python araştırma kodu için:

```bash
docker run --rm -v "$(pwd)":/workspace -w /workspace python:3.11 bash -c "
  pip install -r requirements.txt &&
  python train.py
"
```

Dockerfile içeren projeler için:

```bash
docker build -t katip-experiment .
docker run --rm -v "$(pwd)/results":/workspace/results katip-experiment
```

GPU işleri için:

```bash
docker run --rm --gpus all -v "$(pwd)":/workspace -w /workspace pytorch/pytorch:latest bash -c "
  pip install -r requirements.txt &&
  python train.py
"
```

## Temel İmaj Seçimi

| Araştırma türü | Temel imaj |
| --- | --- |
| Python ML/DL | `pytorch/pytorch:latest` veya `tensorflow/tensorflow:latest-gpu` |
| Genel Python | `python:3.11` |
| Node.js | `node:20` |
| R / istatistik | `rocker/r-ver:4` |
| Julia | `julia:1.10` |
| Birden çok dil | `ubuntu:24.04` ve elle paket kurulumu |

## Kalıcı Kapsayıcılar

`/deney` gibi yinelemeli deneylerde `--rm` yerine adlandırılmış kapsayıcı oluştur. Deneye uygun, açıklayıcı bir ad seç:

```bash
docker create --name <ad> -v "$(pwd)":/workspace -w /workspace python:3.11 tail -f /dev/null
docker start <ad>
docker exec <ad> bash -c "pip install -r requirements.txt"
docker exec <ad> bash -c "python train.py"
```

Böylece kurulan paketler yinelemeler arasında korunur. İş bitince temizlemek için:

```bash
docker stop <ad> && docker rm <ad>
```

## Notlar

- Bağlı çalışma dizini sonuçları otomatik olarak ana makineye taşır
- Kapsayıcıların ağı varsayılan olarak açıktır; ağı kapatmak için `--network none` ekle
- GPU erişimi için Docker'ın NVIDIA Container Toolkit ile yapılandırılmış olması gerekir
