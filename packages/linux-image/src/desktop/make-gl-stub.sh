#!/bin/sh
# Replace Mesa's libGL in a desktop rootfs ($1) with a stub that only satisfies the loader.
#
# Xvnc and Xvfb compile GLX in and link libGL, and musl binds every symbol at load time, so the
# server will not start without one. But Mesa's libGL pulls in libgallium and LLVM (~150 MB), and
# the per-user displays run with `-extension GLX`, so no GL function is ever called. The stub
# exports the same names as empty functions (and zeroed data), cross-built here on the host arch.
set -eu
ROOT=$1
LIB="$ROOT/usr/lib/libGL.so.1.2.0"
WORK=$(mktemp -d)
apk add --no-cache clang lld binutils >/dev/null

readelf --dyn-syms --wide "$LIB" \
  | awk '$7 != "UND" && $5 != "LOCAL" && ($4 == "FUNC" || $4 == "OBJECT") { sub(/@.*/, "", $8); print $4, $3, $8 }' \
  | sort -u > "$WORK/syms"
while read -r kind size name; do
  case "$size" in
    0x*) size=$((size)) ;;
    *[!0-9]*|"") size=8 ;;
  esac
  [ "$size" -gt 0 ] || size=8
  if [ "$kind" = FUNC ]; then echo "void $name(void) {}"; else echo "char $name[$size];"; fi
done < "$WORK/syms" > "$WORK/glstub.c"

clang --target=riscv64-alpine-linux-musl -march=rv64gc -mabi=lp64d -fPIC -shared -nostdlib -fuse-ld=lld \
  -fno-builtin -w -Wl,-soname,libGL.so.1 -o "$WORK/libGL.so" "$WORK/glstub.c"
cp "$WORK/libGL.so" "$LIB"
echo "libGL stub: $(wc -l < "$WORK/syms") symbols, $(wc -c < "$LIB") bytes"
rm -rf "$WORK"
