#!/usr/bin/env bash
set -euo pipefail

# Build a full-featured upstream Alpine 3.21 riscv64 Linux initramfs with:
#   bash, python3, git, sqlite3, jq, curl, ca-certificates, busybox, musl
#   + /usr/local/bin/chronolog Plan 9 guest CLI (/mnt/chronolog/*)
# Zero qemu-user emulation needed: uses Alpine's native `apk --arch "$ARCH" --root`.

# Usage: build-alpine-rootfs.sh [out_dir]   (env ARCH=riscv64|aarch64, default riscv64)
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="${1:-$SCRIPT_DIR/../../artifacts/linux}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
ARCH="${ARCH:-riscv64}"
case "$ARCH" in
  riscv64|aarch64) ;;
  arm64) ARCH=aarch64 ;;
  *) echo "unsupported ARCH=$ARCH (riscv64|aarch64)"; exit 2 ;;
esac

echo "[1/2] Assembling full Alpine 3.21 $ARCH rootfs (python3, git, sqlite, bash, jq, curl, chronolog-execd)..."
docker run --rm -e ARCH="$ARCH" -v "$OUT_DIR:/out" -v "$SCRIPT_DIR/src:/src:ro" alpine:3.21 sh -c '
set -euo pipefail
ROOT=/tmp/alpine-$ARCH
mkdir -p "$ROOT/etc/apk" "$ROOT/proc" "$ROOT/sys" "$ROOT/dev" "$ROOT/tmp" "$ROOT/mnt" "$ROOT/root" "$ROOT/usr/local/bin"

apk --arch "$ARCH" --root "$ROOT" --initdb --no-scripts --allow-untrusted \
  -X https://dl-cdn.alpinelinux.org/alpine/v3.21/main \
  -X https://dl-cdn.alpinelinux.org/alpine/v3.21/community \
  add alpine-baselayout busybox musl bash python3 git sqlite jq curl ca-certificates-bundle

# Trim bulky non-runtime docs/pycache to keep fast boot & compact CAS pages while preserving 100% full tools
rm -rf "$ROOT/usr/share/doc" "$ROOT/usr/share/man" "$ROOT/var/cache/apk"/* "$ROOT/usr/lib/python3"*/test "$ROOT/usr/lib/python3"*/ensurepip

# Install Plan 9 /mnt/chronolog guest CLI
cat << "CLI_EOF" > "$ROOT/usr/local/bin/chronolog"
#!/bin/sh
set -e
BASE="${CHRONOLOG_MOUNT:-/mnt}/chronolog"
cmd="${1:-help}"
shift || true
case "$cmd" in
  utc)
    cat "$BASE/utc"
    ;;
  sync-clock)
    EPOCH="$(cut -d" " -f1 "$BASE/utc")"
    date -u -s "@$EPOCH" >/dev/null 2>&1 || true
    echo "synced_utc=$EPOCH"
    ;;
  intent)
    cat "$BASE/intent"
    ;;
  sign)
    MSG="$1"
    PURPOSE="${2:-guest-cli}"
    python3 -c "import json,sys; p=sys.argv[1]; f=open(p,\"r+b\",buffering=0); f.write(json.dumps({\"message\":sys.argv[2],\"purpose\":sys.argv[3]}).encode()); f.seek(0); sys.stdout.write(f.read().decode())" "$BASE/secrets/sign" "$MSG" "$PURPOSE"
    ;;
  effect)
    DEST="$1"
    PAYLOAD="${2:-null}"
    python3 -c "import json,sys; p=sys.argv[1]; f=open(p,\"r+b\",buffering=0); f.write(json.dumps({\"destination\":sys.argv[2],\"payload\":json.loads(sys.argv[3])}).encode()); f.seek(0); sys.stdout.write(f.read().decode())" "$BASE/effects/submit" "$DEST" "$PAYLOAD"
    ;;
  query)
    TOPIC="$1"
    QJSON="${2:-null}"
    python3 -c "import json,sys; p=sys.argv[1]; f=open(p,\"r+b\",buffering=0); f.write(json.dumps({\"topic\":sys.argv[2],\"query\":json.loads(sys.argv[3])}).encode()); f.seek(0); sys.stdout.write(f.read().decode())" "$BASE/log/query" "$TOPIC" "$QJSON"
    ;;
  who)
    python3 -c "import glob,json,time
rows=[json.load(open(p)) for p in sorted(glob.glob(\"/run/chronolog/sessions/*\"))]
for r in rows: print(\"%-16s %-12s %s %s\" % (r[\"user\"], r[\"tty\"].replace(\"/dev/\",\"\"), time.strftime(\"%H:%M\", time.gmtime(r[\"since\"])), r.get(\"from\") or \"\"))"
    ;;
  *)
    echo "Usage: chronolog <utc|sync-clock|intent|who|sign <msg> [purpose]|effect <dest> <json>|query <topic> <json>>"
    exit 1
    ;;
esac
CLI_EOF
chmod +x "$ROOT/usr/local/bin/chronolog"

# Install chronolog-execd (copied cleanly from /src/chronolog-execd.py — zero shell quoting!)
cp /src/chronolog-execd.py "$ROOT/usr/local/bin/chronolog-execd"
chmod +x "$ROOT/usr/local/bin/chronolog-execd"

# Ensure /bin/sh symlink exists (since --no-scripts skips busybox post-install trigger)
ln -sf /bin/busybox "$ROOT/bin/sh"
for app in mount umount mkdir rmdir ls cat cp mv rm ln chmod chown date hostname echo pwd sleep grep sed awk cut head tail wc tr sort uniq touch stat uname ps kill true false env clear id whoami ifconfig ip nohup stty setsid; do
  [ -e "$ROOT/bin/$app" ] || ln -sf /bin/busybox "$ROOT/bin/$app"
done

cat << "INIT_EOF" > "$ROOT/init"
#!/bin/sh
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export HOME=/root
export TERM=xterm-256color
export SSH_AUTH_SOCK=/run/chronolog-ssh-agent.sock
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
mkdir -p /dev/pts /tmp /mnt /run
mount -t devpts devpts /dev/pts 2>/dev/null || true
chmod 1777 /tmp
hostname chronolog-alpine
printf "127.0.0.1 localhost.localdomain localhost chronolog-alpine\n" > /etc/hosts
printf "nameserver 192.0.2.1\noptions timeout:1 attempts:1\n" > /etc/resolv.conf
# Bring up loopback 127.0.0.1 so guest HTTP/LSP/MCP servers can bind localhost cleanly
ifconfig lo 127.0.0.1 up 2>/dev/null || true
# Auto-mount Chronolog 9P2000.L Prolly VFS + /chronolog control plane if present
mount -t 9p -o trans=virtio,version=9p2000.L,cache=none chronolog /mnt 2>/dev/null || true
if [ -f /mnt/chronolog/utc ]; then
  EPOCH="$(cut -d" " -f1 /mnt/chronolog/utc)"
  date -u -s "@$EPOCH" >/dev/null 2>&1 || true
fi
# Start chronolog-execd (AF_VSOCK port 2000 + /run/chronolog-ssh-agent.sock proxy) in background
if [ -x /usr/local/bin/chronolog-execd ]; then
  /usr/local/bin/chronolog-execd >/tmp/execd.log 2>&1 &
fi
echo ""
echo "CHRONOLOG_ALPINE_READY"
exec /bin/bash --norc --noprofile
INIT_EOF
chmod +x "$ROOT/init"

cd "$ROOT"
# Pack uncompressed cpio so guest Linux skips in-VM gunzip (~600M cycles saved -> ~5s full Alpine cold boot!)
find . -print0 | cpio --null -ov --format=newc 2>/dev/null > /out/alpine-$ARCH-initramfs.cpio
ls -lh /out/alpine-$ARCH-initramfs.cpio
'
echo "[2/2] Done: $OUT_DIR/alpine-$ARCH-initramfs.cpio"
