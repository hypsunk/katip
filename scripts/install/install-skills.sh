#!/bin/sh

set -eu

SOURCE_DIR="${KATIP_SOURCE_DIR:-}"
SCOPE="${KATIP_SKILLS_SCOPE:-codex}"
TARGET_DIR="${KATIP_SKILLS_DIR:-}"

usage() {
  printf '%s\n' \
    'Kullanım: sh install-skills.sh [--source YOL] [--codex|--user|--repo|--opencode] [--dir YOL]' \
    'KATIP becerilerini ve Türkçe araştırma komutlarını yerel kaynak deposundan kopyalar.' \
    'Kaynak deposu: https://github.com/hypsunk/katip'
}

fail() {
  printf 'KATIP: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source | --dir)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 için bir yol belirtin."
      case "$1" in
        --source) SOURCE_DIR="$2" ;;
        --dir) TARGET_DIR="$2" ;;
      esac
      shift 2
      ;;
    --repo) SCOPE="repo"; shift ;;
    --opencode) SCOPE="opencode"; shift ;;
    --codex | --user) SCOPE="codex"; shift ;;
    --help | -h) usage; exit 0 ;;
    *) usage >&2; fail "Bilinmeyen seçenek: $1" ;;
  esac
done

case "$SCOPE" in
  repo | Repo) SCOPE="repo" ;;
  opencode | OpenCode) SCOPE="opencode" ;;
  codex | Codex | user | User) SCOPE="codex" ;;
  *) fail 'Kapsam codex, user, repo veya opencode olmalıdır.' ;;
esac

if [ -z "$SOURCE_DIR" ]; then
  script_root="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
  if [ -d "$script_root/skills" ] && [ -d "$script_root/prompts" ]; then
    SOURCE_DIR="$script_root"
  else
    SOURCE_DIR="$PWD"
  fi
fi
[ -d "$SOURCE_DIR" ] || fail "Kaynak dizini bulunamadı: $SOURCE_DIR"
source_root="$(CDPATH= cd -- "$SOURCE_DIR" && pwd -P)"
for directory in skills prompts; do
  [ -d "$source_root/$directory" ] || fail "Kaynak dizininde $directory bulunamadı: $source_root"
done
skills_source="$(CDPATH= cd -- "$source_root/skills" && pwd -P)"
prompts_source="$(CDPATH= cd -- "$source_root/prompts" && pwd -P)"
for file in AGENTS.md; do
  [ -f "$source_root/$file" ] || fail "Kaynak dizininde $file bulunamadı: $source_root"
done

if [ -z "$TARGET_DIR" ]; then
  case "$SCOPE" in
    repo) TARGET_DIR="$PWD/.agents/skills/katip" ;;
    opencode) TARGET_DIR="$PWD/.opencode/skills/katip" ;;
    codex) TARGET_DIR="${CODEX_HOME:-$HOME/.codex}/skills/katip" ;;
  esac
fi
[ ! -L "$TARGET_DIR" ] || fail 'Hedef sembolik bağlantı olamaz; ayrı bir KATIP beceri dizini seçin.'
mkdir -p -- "$(dirname -- "$TARGET_DIR")"
install_parent="$(CDPATH= cd -- "$(dirname -- "$TARGET_DIR")" && pwd -P)"
install_dir="$install_parent/$(basename -- "$TARGET_DIR")"
if [ -d "$install_dir" ]; then
  install_dir="$(CDPATH= cd -- "$install_dir" && pwd -P)"
fi
[ "$install_dir" != "/" ] || fail 'Kök dizin hedef olamaz; ayrı bir KATIP beceri dizini seçin.'
target_boundary="${install_dir%/}/"
for resource in "$skills_source" "$prompts_source"; do
  resource_boundary="${resource%/}/"
  case "$resource_boundary" in "$target_boundary"*) fail 'Hedef, kaynak dosyalarının kendisi veya üst dizini olamaz.' ;; esac
  case "$target_boundary" in "$resource_boundary"*) fail 'Hedef, kaynak beceri veya komut dizininin içinde olamaz.' ;; esac
done

# Önce bütün dosyaları hazırlayın; başarısız kopyalama mevcut kurulumu değiştirmez.
tmp_dir="$(mktemp -d "$install_parent/.katip-skills-XXXXXX")"
had_previous=0
cleanup() {
  if [ "$had_previous" = "1" ] && [ ! -e "$install_dir" ] && [ -e "$tmp_dir/previous" ]; then
    mv -- "$tmp_dir/previous" "$install_dir"
  fi
  rm -rf -- "$tmp_dir"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -- "$tmp_dir/next"
cp -R -- "$skills_source/." "$tmp_dir/next/"
mkdir -p -- "$tmp_dir/next/prompts"
cp -R -- "$prompts_source/." "$tmp_dir/next/prompts/"
cp -- "$source_root/AGENTS.md" "$tmp_dir/next/"
if [ -e "$install_dir" ]; then
  mv -- "$install_dir" "$tmp_dir/previous"
  had_previous=1
fi
mv -- "$tmp_dir/next" "$install_dir"
printf 'KATIP becerileri yerel kaynaktan kuruldu: %s\n' "$install_dir"
printf '%s\n' 'Türkçe komut şablonları: prompts/ (ör. /literatur ve /derinarastir).'
