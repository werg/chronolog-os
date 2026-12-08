FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl make autoconf automake bc bison flex \
    gcc libc6-dev bzip2 \
    gcc-riscv64-linux-gnu binutils-riscv64-linux-gnu libc6-dev-riscv64-cross \
    gcc-riscv64-unknown-elf \
    gcc-aarch64-linux-gnu binutils-aarch64-linux-gnu libc6-dev-arm64-cross \
    qemu-user \
    libssl-dev libelf-dev cpio gzip xz-utils python3 \
    opensbi device-tree-compiler \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /work
