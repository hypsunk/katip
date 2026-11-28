#!/bin/sh

set -eu

SOURCE_DIR="${KATIP_SOURCE_DIR:-}"
LINK_PREFIX="${KATIP_INSTALL_PREFIX:-}"

usage() {
  printf '%s\n' \
    'Kullanım: sh install.sh [--source YOL] [--prefix YOL]' \
    'KATIP, yerel @hypsunk/katip kaynak deposundan npm install/build/link ile kurulur.' \
    'Önce depoyu edinin: git clone https://github.com/hypsunk/katip.git' \
    '--prefix, npm global bağlantısı için yazılabilir bir dizin seçer.'
}

fail() {
  printf 'KATIP: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source | --prefix)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 için bir yol belirtin."
      case "$1" in
        --source) SOURCE_DIR="$2" ;;
        --prefix) LINK_PREFIX="$2" ;;
      esac
      shift 2
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "Bilinmeyen seçenek: $1"
      ;;
  esac
done

command -v node >/dev/null 2>&1 || fail 'Node.js gereklidir: https://nodejs.org'
command -v npm >/dev/null 2>&1 || fail 'npm gereklidir; Node.js kurulumu ile birlikte gelir.'

if [ -z "$SOURCE_DIR" ]; then
  script_root="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)"
  if [ -f "$script_root/package.json" ]; then
    SOURCE_DIR="$script_root"
  else
    SOURCE_DIR="$PWD"
  fi
fi
[ -d "$SOURCE_DIR" ] || fail "Kaynak dizini bulunamadı: $SOURCE_DIR"
SOURCE_DIR="$(CDPATH= cd -- "$SOURCE_DIR" && pwd -P)"
[ -f "$SOURCE_DIR/package.json" ] || fail 'Kaynak deposunu --source ile belirtin; package.json bulunamadı.'

node --input-type=module - "$SOURCE_DIR" <<'NODE'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const pkg = JSON.parse(readFileSync(join(process.argv[2], 'package.json'), 'utf8'));
if (pkg.name !== '@hypsunk/katip' || pkg.bin?.katip !== 'bin/katip.js') {
  throw new Error('Kaynak, @hypsunk/katip paketi ve katip çalıştırıcısı içermelidir.');
}
NODE
node "$SOURCE_DIR/scripts/check-node-version.mjs"

if [ -n "$LINK_PREFIX" ]; then
  mkdir -p "$LINK_PREFIX"
  LINK_PREFIX="$(CDPATH= cd -- "$LINK_PREFIX" && pwd -P)"
fi

cd -- "$SOURCE_DIR"
printf '==> KATIP bağımlılıkları kuruluyor: %s\n' "$SOURCE_DIR"
npm install --no-audit --no-fund
printf '%s\n' '==> KATIP derleniyor'
npm run build
printf '%s\n' '==> katip komutu yerel kaynak deposuna bağlanıyor'
if [ -n "$LINK_PREFIX" ]; then
  npm_config_prefix="$LINK_PREFIX" npm link --no-audit --no-fund
  prefix="$LINK_PREFIX"
else
  npm link --no-audit --no-fund
  prefix="$(npm prefix -g)"
fi

printf '\n%s\n' 'KATIP yerel kaynaktan kuruldu. Kaynak dizinini silmeyin veya taşımayın.'
printf 'npm bağlantı dizini: %s/bin\n' "$prefix"
printf '%s\n' 'Bu dizin PATH içinde değilse kabuğunuzun PATH ayarına ekleyin.'
printf '%s\n' 'Başlangıç: katip kurulum' 'Yardım: katip yardim'
