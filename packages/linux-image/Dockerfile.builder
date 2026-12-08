FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl make autoconf automake bc bison flex \
    gcc-riscv64-linux-gnu binutils-riscv64-linux-gnu \
    gcc-riscv64-unknown-elf \
    libssl-dev libelf-dev cpio gzip xz-utils python3 \
    opensbi device-tree-compiler \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /work
