# Linux-on-Chronolog (`chronolog-os`)

An external, third-party proof-of-concept deterministic P2P CRDT OS built **purely on public `@chronolog/*` packages** — zero internal Chronolog imports, zero native C/C++ Node bindings, and zero LGPL dependencies.

## Architecture

- **`packages/riscv-core`** (MIT/Apache-2.0 Rust, zero external crates):
  - Deterministic `RV64GC / LP64D` (RV64IMACFD + Zicsr + Zifencei + M/S/U privilege + Sv39 3-level MMU) and optional `rv32ima-soft` micro-profile behind one `MachineAbi`.
  - 64 KiB demand-paged sparse RAM aligned with Chronolog's `MerklePageFile`, deterministic CLINT (`mtime`/`mtimecmp` + `WFI` timer wakeup), PLIC, NS16550A UART, VirtIO-9P mailbox, and `vmgenid` + deterministic SplitMix64 RNG MMIO.
  - Compiles BOTH to a **97 KiB canonical `wasm32-wasip1`** binary (executed inside `@chronolog/materializer`'s `runWasiProcess` / `wasi-proc-v1`) AND an optional **Native Rust Jet** registered in `@chronolog/kernel`'s `JetRegistry` with `verifyJetEquivalence()` differential auditing.
- **`packages/virtio-9p`**:
  - Real `9P2000.L` binary wire protocol bridge over `chronolog/vfs` + immutable `SnapshotHandle`, enforcing `cache=none` / `qid.version` coherence, automatic `basedOnReads` stale-read detection (`vfs:stale_read`), and read-only declarative **"micro-Nix" CAS package layers** (`/nix/store/<hash>-<name>`).
- **`packages/linux-image`**:
  - ELF64/ELF32 loader, reproducible RISC-V guest builders, and `flake.nix` cross-compilation recipe (`nixpkgs.pkgsCross.riscv64-musl`) for stock `RV64GC` Linux + BusyBox rootfs.
- **`packages/os-runtime`**:
  - `ChronologOsRuntime` orchestrating `chronolog/vfs`, `chronolog/proc`, `createLiveRuntime` anchored PTYs, `createWakeScheduler` durable `WFI` timer wakes, `IncrementalDatalogViews` OS capabilities, confidentiality label join (`A ∩ B`), and unified `SignedFact` claims.
- **`packages/web-desktop`**:
  - Browser / Tendriller-compatible interactive terminal, VFS inspector, and micro-Nix layer viewer over `createLiveRuntime`.

## Running Tests & Benchmarks

```sh
npm run test:riscv
npm test
npm run bench
```
