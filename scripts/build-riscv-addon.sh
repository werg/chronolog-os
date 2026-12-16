#!/usr/bin/env bash
set -euo pipefail

# Node supplies the N-API symbols when the addon loads.
case "$(uname -s)" in
  Linux) suffix=so ;;
  Darwin)
    suffix=dylib
    export RUSTFLAGS="${RUSTFLAGS:-} -C link-arg=-undefined -C link-arg=dynamic_lookup"
    ;;
  *) echo "Unsupported RISC-V addon host" >&2; exit 1 ;;
esac
jet=packages/riscv-core/jet
cargo build --locked --release --manifest-path "$jet/Cargo.toml" --target-dir "$jet/target"
cp "$jet/target/release/libchronolog_riscv_jet.$suffix" "$jet/target/release/chronolog_riscv_jet.node"
