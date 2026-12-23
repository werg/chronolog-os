#!/usr/bin/env bash
# A build script with functions, colours and a summary
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-dist}"
log() { printf '[%s] %s\n' "$1" "${*:2}"; }
die() { log error "$@" >&2; exit 1; }
mkdir -p src "$OUT"
for name in main util "with space"; do
  printf 'export const name = "%s"\n' "$name" > "src/$name.js"
done
count=0
for f in src/*.js; do
  base="$(basename "$f" .js)"
  sed "s/export const/const/" "$f" > "$OUT/${base// /-}.js"
  count=$((count + 1))
done
log info "built $count files into $OUT"
[ "$count" -eq 3 ] || die "expected 3"
ls "$OUT"
cat "$OUT/with-space.js"
