#!/usr/bin/env bash
set -euo pipefail

# Build a full-featured upstream Alpine 3.21 riscv64 Linux initramfs with:
#   bash, python3, git, sqlite3, jq, curl, ca-certificates, busybox, musl
#   + /usr/local/bin/chronolog guest CLI and `import chronolog` (SQL, queries, signing over /mnt/chronolog/*)
# Zero qemu-user emulation needed: uses Alpine's native `apk --arch "$ARCH" --root`.

# Usage: build-alpine-rootfs.sh [out_dir]   (env ARCH=riscv64|aarch64, default riscv64;
#        VARIANT=desktop adds the shared X11 desktop: Xorg on /dev/fb0, twm, xterm, xclock, xeyes,
#        written as alpine-$ARCH-desktop-initramfs.cpio)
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
VARIANT="${VARIANT:-}"
case "$VARIANT" in
  ""|desktop) ;;
  *) echo "unsupported VARIANT=$VARIANT (desktop)"; exit 2 ;;
esac
CPIO_NAME="alpine-$ARCH${VARIANT:+-$VARIANT}-initramfs.cpio"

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
docker run --rm -e ARCH="$ARCH" -e VARIANT="$VARIANT" -e CPIO_NAME="$CPIO_NAME" -v "$OUT_DIR:/out" -v "$SCRIPT_DIR/src:/src:ro" -v "$CLI_BIN:/cli/chronolog:ro" alpine:3.21 sh -c '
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

if [ "$VARIANT" = desktop ]; then
  apk --arch "$ARCH" --root "$ROOT" --no-scripts --allow-untrusted \
    -X https://dl-cdn.alpinelinux.org/alpine/v3.21/main \
    -X https://dl-cdn.alpinelinux.org/alpine/v3.21/community \
    add xorg-server xf86-video-fbdev xf86-input-evdev xterm twm xeyes xclock xsetroot xhost xrdb xsel \
      xauth tigervnc font-dejavu font-misc-misc font-cursor-misc
  # Neither X server renders with Mesa: drop the GL drivers they drag in (libLLVM alone is 133 MB) and
  # the modules that would load them (glamor, glx, modesetting); Xvnc gets a stub libGL instead.
  # Perl only serves the TigerVNC `vncserver` wrapper, unused here.
  sh /src/desktop/make-gl-stub.sh "$ROOT"
  rm -rf "$ROOT"/usr/lib/libLLVM* "$ROOT"/usr/lib/libgallium* "$ROOT/usr/lib/gallium-pipe" "$ROOT/usr/lib/dri" \
    "$ROOT"/usr/lib/libgbm* "$ROOT"/usr/lib/libEGL* "$ROOT"/usr/lib/libglapi* \
    "$ROOT/usr/share/perl5" "$ROOT/usr/lib/perl5" "$ROOT"/usr/bin/perl* "$ROOT/usr/bin/vncserver" \
    "$ROOT/usr/bin/x0vncserver" "$ROOT/usr/libexec/vncserver" "$ROOT/usr/libexec/vncsession-start" \
    "$ROOT/usr/lib/xorg/modules/libglamoregl.so" "$ROOT/usr/lib/xorg/modules/extensions/libglx.so" \
    "$ROOT/usr/lib/xorg/modules/drivers/modesetting_drv.so" "$ROOT/usr/lib/xorg/modules/input/inputtest_drv.so" \
    "$ROOT/usr/share/doc" "$ROOT/usr/share/man" "$ROOT/var/cache/apk"/*
  # Font indexes are text and the fontconfig cache is the same little-endian 64-bit format on every
  # target, so the tools of this (host-arch) container write them: --no-scripts skipped the package
  # triggers, and without a cache every Xft client (xclock, xterm -fa) spends minutes indexing fonts.
  find "$ROOT/usr/share/fonts/dejavu" -name "*.ttf" ! -name DejaVuSans.ttf ! -name DejaVuSans-Bold.ttf \
    ! -name "DejaVuSansMono*.ttf" -delete
  # The CJK bitmaps are what xterm finds when it probes for a double-width font for misc-fixed, and
  # loading one (thousands of glyphs) stalls the X server for minutes on the emulated CPU.
  rm -f "$ROOT"/usr/share/fonts/misc/12x13ja.pcf.gz "$ROOT"/usr/share/fonts/misc/18x18ja.pcf.gz \
    "$ROOT"/usr/share/fonts/misc/18x18ko.pcf.gz "$ROOT"/usr/share/fonts/misc/k14.pcf.gz
  apk add --no-cache fontconfig mkfontscale >/dev/null
  for d in "$ROOT"/usr/share/fonts/*/; do mkfontscale "$d"; mkfontdir "$d"; done
  # A cache entry is valid only while its directory mtime matches to the nanosecond, and newc cpio
  # keeps whole seconds: pin the font tree to a whole-second time first.
  find "$ROOT/usr/share/fonts" -exec touch -h -d "2000-01-01 00:00:00" {} +
  fc-cache --sysroot "$ROOT" -f
  mkdir -p "$ROOT/etc/X11"
  cp /src/desktop/xorg.conf /src/desktop/twmrc /src/desktop/Xresources "$ROOT/etc/X11/"
  cp /src/desktop/chronolog-desktop /src/desktop/chronolog-session "$ROOT/usr/local/bin/"
  chmod 0755 "$ROOT/usr/local/bin/chronolog-desktop" "$ROOT/usr/local/bin/chronolog-session"
fi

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
# Desktop variant: bring up the shared X display once execd has shared the GPU and created input devices
if [ -x /usr/local/bin/chronolog-desktop ]; then
  /usr/local/bin/chronolog-desktop >/tmp/desktop.log 2>&1 &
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
