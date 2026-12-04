---
name: docker
description: Araştırma kodunu tekrarlama, deney ve ölçüm için yalıtılmış Docker kapsayıcılarında çalıştır. Kullanıcı Docker ortamını seçtiğinde veya kodu yalıtılmış bir ortamda çalıştırmak istediğinde kullan.
allowed-tools: Bash(docker:*)
---

# Docker Çalışma Ortamı

KATIP ana makinede kalırken araştırma kodunu Docker kapsayıcılarında çalıştır; proje dizinini `/workspace` olarak bağlayıp sonuçları ana makineye yaz.

Dil: Aksi istenmedikçe Türkçe yaz; özgün başlık, yazar, alıntı ve kimlikleri koru.

- **Ne zaman:** `/tekrarla` veya `/deney` ortam seçiminde Docker seçildiğinde, güvenilmeyen depo kodu çalıştırılırken ya da sistem durumunu değiştiren paket kurulumlarında.
- **Tek seferlik vs. yinelemeli:** Tek koşuda `docker run --rm -v "$(pwd)":/workspace -w /workspace <imaj> ...` kullan; `/deney` gibi yinelemeli döngülerde paketleri korumak için adlandırılmış kapsayıcı (`docker create` / `start` / `exec`) aç ve iş bitince `docker stop && docker rm` ile temizle.
- **Yalıtım ve GPU:** Ağı kapatmak için `--network none` ekle; `--gpus all` için ana makinede NVIDIA Container Toolkit gerekir. Node.js projelerinde KATIP ile uyumlu olarak `node:22` tercih et.
