#!/usr/bin/env bash
set -euo pipefail

# Build a full-featured upstream Alpine 3.21 riscv64 Linux initramfs with:
#   bash, python3, git, sqlite3, jq, curl, ca-certificates, busybox, musl
#   + /usr/local/bin/chronolog guest CLI and `import chronolog` (SQL, queries, signing over /mnt/chronolog/*)
# Zero qemu-user emulation needed: uses Alpine's native `apk --arch "$ARCH" --root`.

# Usage: build-alpine-rootfs.sh [out_dir]   (env ARCH=riscv64|aarch64, default riscv64)
# The machine is headless: it only ever runs as a shared machine's commands, in derivations.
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
CPIO_NAME="alpine-$ARCH-initramfs.cpio"

# The guest `chronolog` command: a static musl binary (chronolog-cli/), built on the host with
# Rust's self-contained musl and rust-lld, so no cross C toolchain is needed.
CLI_TARGET="${ARCH/riscv64/riscv64gc}-unknown-linux-musl"
echo "[0/2] Building the guest chronolog command for $CLI_TARGET..."
CARGO="${CARGO:-$(command -v "$HOME/.cargo/bin/cargo" || command -v cargo)}"
PATH="$(dirname "$CARGO"):$PATH" rustup target add "$CLI_TARGET" >/dev/null
# From the crate's directory: its .cargo/config.toml (the rust-lld linker) applies only there
(cd "$SCRIPT_DIR/chronolog-cli" && PATH="$(dirname "$CARGO"):$PATH" "$CARGO" build --release --quiet --target "$CLI_TARGET")
CLI_BIN="$SCRIPT_DIR/chronolog-cli/target/$CLI_TARGET/release/chronolog"

echo "[1/2] Assembling full Alpine 3.21 $ARCH rootfs (python3, git, sqlite, bash, jq, curl, chronolog-execd)..."
docker run --rm -e ARCH="$ARCH" -e CPIO_NAME="$CPIO_NAME" -v "$OUT_DIR:/out" -v "$SCRIPT_DIR/src:/src:ro" -v "$CLI_BIN:/cli/chronolog:ro" alpine:3.21 sh -c '
set -euo pipefail
ROOT=/tmp/alpine-$ARCH
mkdir -p "$ROOT/etc/apk" "$ROOT/proc" "$ROOT/sys" "$ROOT/dev" "$ROOT/tmp" "$ROOT/mnt" "$ROOT/root" "$ROOT/usr/local/bin"

apk --arch "$ARCH" --root "$ROOT" --initdb --no-scripts --allow-untrusted \
  -X https://dl-cdn.alpinelinux.org/alpine/v3.21/main \
  -X https://dl-cdn.alpinelinux.org/alpine/v3.21/community \
  add alpine-baselayout busybox musl bash python3 git sqlite jq curl ca-certificates-bundle

# Trim bulky non-runtime docs/pycache to keep fast boot & compact CAS pages while preserving 100% full tools
rm -rf "$ROOT/usr/share/doc" "$ROOT/usr/share/man" "$ROOT/var/cache/apk"/* "$ROOT/usr/lib/python3"*/test "$ROOT/usr/lib/python3"*/ensurepip

# Guest `chronolog` command (static binary: ~90 ms a call even emulated), its readline SQL shell and
# the `chronolog` Python module, all over the /mnt/chronolog control files
install -D -m 0755 /cli/chronolog "$ROOT/usr/local/bin/chronolog"
install -D -m 0755 /src/chronolog-sql-shell.sh "$ROOT/usr/local/libexec/chronolog-sql-shell"
PYSITE="$(ls -d "$ROOT"/usr/lib/python3.*/site-packages | head -n1)"
cp /src/chronolog.py "$PYSITE/chronolog.py"

# Install chronolog-execd (copied cleanly from /src/chronolog-execd.py — zero shell quoting!)
cp /src/chronolog-execd.py "$ROOT/usr/local/bin/chronolog-execd"
chmod +x "$ROOT/usr/local/bin/chronolog-execd"

# Ensure /bin/sh symlink exists (since --no-scripts skips busybox post-install trigger)
ln -sf /bin/busybox "$ROOT/bin/sh"
for app in mount umount mkdir rmdir ls cat cp mv rm ln chmod chown date hostname echo pwd sleep grep sed awk cut head tail wc tr sort uniq touch stat uname ps kill true false env clear id whoami ifconfig ip nohup stty setsid seq; do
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
find . -print0 | cpio --null -ov --format=newc 2>/dev/null > "/out/$CPIO_NAME"
ls -lh "/out/$CPIO_NAME"
'
echo "[2/2] Done: $OUT_DIR/$CPIO_NAME"
