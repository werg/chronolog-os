#!/usr/bin/env bash
set -euo pipefail

OUT=/out
mkdir -p "$OUT"

echo "[1/3] Copying OpenSBI fw_jump.bin..."
cp /usr/lib/riscv64-linux-gnu/opensbi/generic/fw_jump.bin "$OUT/fw_jump.bin"
ls -lh "$OUT/fw_jump.bin"

echo "[2/3] Building static RV64GC BusyBox + initramfs..."
# Alpine jobs supply their own initrd and need only the firmware and kernel.
if [ "${SKIP_BUSYBOX:-0}" != 1 ] && [ ! -f "$OUT/initramfs.cpio.gz" ]; then
  mkdir -p /tmp/bb && cd /tmp/bb
  curl -fsSL https://busybox.net/downloads/busybox-1.36.1.tar.bz2 | tar xjf -
  cd busybox-1.36.1
  make ARCH=riscv CROSS_COMPILE=riscv64-linux-gnu- defconfig
  sed -i 's/# CONFIG_STATIC is not set/CONFIG_STATIC=y/' .config
  sed -i 's/CONFIG_TC=y/# CONFIG_TC is not set/' .config
  sed -i 's/CONFIG_SHA1_HWACCEL=y/# CONFIG_SHA1_HWACCEL is not set/' .config
  sed -i 's/CONFIG_SHA256_HWACCEL=y/# CONFIG_SHA256_HWACCEL is not set/' .config
  make -j"$(nproc)" ARCH=riscv CROSS_COMPILE=riscv64-linux-gnu- CONFIG_PREFIX=/tmp/rootfs install
  cd /tmp/rootfs
  mkdir -p proc sys dev etc mnt tmp root
  cat << 'EOF' > init
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev 2>/dev/null || true
hostname chronolog-os
echo ""
echo "CHRONOLOG_LINUX_READY"
exec /bin/sh
EOF
  chmod +x init
  find . -print0 | cpio --null -ov --format=newc 2>/dev/null | gzip -9 > "$OUT/initramfs.cpio.gz"
  ls -lh "$OUT/initramfs.cpio.gz"
fi

echo "[3/3] Building minimal fast-boot RV64GC Linux 6.6 LTS Image..."
if [ ! -f "$OUT/Image" ] || [ "${FORCE:-0}" = "1" ]; then
  mkdir -p /tmp/linux && cd /tmp/linux
  curl -fsSL --retry 3 https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-6.6.75.tar.xz -o linux-6.6.75.tar.xz
  echo "f7dfb1fa9716ba139d0b4c8161535816d400dea21d5943f513448429b1790290  linux-6.6.75.tar.xz" | sha256sum -c -
  tar xJf linux-6.6.75.tar.xz
  cd linux-6.6.75
  make ARCH=riscv CROSS_COMPILE=riscv64-linux-gnu- allnoconfig
  cat << 'EOF' > /tmp/chronolog.config
CONFIG_64BIT=y
CONFIG_ARCH_RV64I=y
CONFIG_CMODEL_MEDANY=y
CONFIG_SMP=n
CONFIG_MMU=y
CONFIG_FPU=y
CONFIG_RISCV_ISA_C=y
CONFIG_RISCV_ISA_ZICBOM=n
CONFIG_RISCV_ISA_ZICBOZ=n
CONFIG_RISCV_ISA_SVPBMT=n
CONFIG_RISCV_SBI=y
CONFIG_RISCV_SBI_V01=y
CONFIG_RISCV_TIMER=y
# Tickless idle + hrtimers: an idle guest parks in one WFI until its next real deadline instead of
# waking the (virtual-time) host pump every jiffy; HZ=100 also cuts tick overhead while busy.
CONFIG_NO_HZ_IDLE=y
CONFIG_HIGH_RES_TIMERS=y
CONFIG_HZ_100=y
CONFIG_SIFIVE_PLIC=y
CONFIG_SOC_VIRT=y
CONFIG_NONPORTABLE=y
CONFIG_PRINTK=y
CONFIG_EARLY_PRINTK=y
CONFIG_TTY=y
CONFIG_UNIX98_PTYS=y
CONFIG_SERIAL_8250=y
CONFIG_SERIAL_8250_CONSOLE=y
CONFIG_SERIAL_OF_PLATFORM=y
CONFIG_HVC_DRIVER=y
CONFIG_HVC_RISCV_SBI=y
CONFIG_VIRTIO_CONSOLE=y
CONFIG_BINFMT_ELF=y
CONFIG_BINFMT_SCRIPT=y
CONFIG_BLK_DEV_INITRD=y
CONFIG_INITRAMFS_PRESERVE_MTIME=y
CONFIG_RD_GZIP=y
CONFIG_DEVTMPFS=y
CONFIG_DEVTMPFS_MOUNT=y
CONFIG_TMPFS=y
CONFIG_PROC_FS=y
CONFIG_SYSFS=y
CONFIG_OF=y
CONFIG_OF_EARLY_FLATTREE=y
CONFIG_FUTEX=y
CONFIG_EPOLL=y
CONFIG_SIGNALFD=y
CONFIG_TIMERFD=y
CONFIG_EVENTFD=y
CONFIG_SHMEM=y
CONFIG_AIO=y
CONFIG_ADVISE_SYSCALLS=y
CONFIG_MULTIUSER=y
CONFIG_SYSVIPC=y
CONFIG_POSIX_TIMERS=y
CONFIG_VIRTIO=y
CONFIG_VIRTIO_MENU=y
CONFIG_VIRTIO_MMIO=y
CONFIG_VIRTIO_MMIO_CMDLINE_DEVICES=y
CONFIG_HW_RANDOM=y
CONFIG_HW_RANDOM_VIRTIO=y
CONFIG_NET=y
CONFIG_UNIX=y
CONFIG_INET=y
CONFIG_VSOCKETS=y
CONFIG_VSOCKETS_LOOPBACK=y
CONFIG_VIRTIO_VSOCKETS=y
CONFIG_VIRTIO_VSOCKETS_COMMON=y
CONFIG_NET_9P=y
CONFIG_NET_9P_VIRTIO=y
CONFIG_NETWORK_FILESYSTEMS=y
CONFIG_9P_FS=y
CONFIG_POWER_RESET=y
CONFIG_POWER_RESET_SYSCON=y
CONFIG_POWER_RESET_SYSCON_POWEROFF=y
CONFIG_MFD_SYSCON=y
CONFIG_REGMAP_MMIO=y
CONFIG_VT=y
CONFIG_DRM=y
CONFIG_DRM_VIRTIO_GPU=y
CONFIG_DRM_VIRTIO_GPU_KMS=y
CONFIG_DRM_FBDEV_EMULATION=y
CONFIG_FB=y
CONFIG_FB_DEVICE=y
CONFIG_INPUT=y
CONFIG_INPUT_EVDEV=y
CONFIG_INPUT_MISC=y
CONFIG_INPUT_UINPUT=y
CONFIG_CGROUPS=y
CONFIG_MEMCG=y
CONFIG_CGROUP_PIDS=y
CONFIG_CGROUP_SCHED=y
CONFIG_FAIR_GROUP_SCHED=y
CONFIG_MODULES=n
CONFIG_DEBUG_KERNEL=n
CONFIG_PRINTK_TIME=n
EOF
  KCONFIG_ALLCONFIG=/tmp/chronolog.config make ARCH=riscv CROSS_COMPILE=riscv64-linux-gnu- allnoconfig
  make -j"$(nproc)" ARCH=riscv CROSS_COMPILE=riscv64-linux-gnu- Image
  for opt in VT DRM_VIRTIO_GPU DRM_VIRTIO_GPU_KMS DRM_FBDEV_EMULATION FB_DEVICE INPUT_UINPUT INPUT_EVDEV \
             CGROUPS MEMCG CGROUP_PIDS CGROUP_SCHED FAIR_GROUP_SCHED INITRAMFS_PRESERVE_MTIME; do
    grep -q "^CONFIG_$opt=y" .config || { echo "missing CONFIG_$opt"; exit 1; }
  done
  cp arch/riscv/boot/Image "$OUT/Image"
  ls -lh "$OUT/Image"
fi

echo "ALL LINUX ARTIFACTS BUILT SUCCESSFULLY:"
ls -lh "$OUT"
