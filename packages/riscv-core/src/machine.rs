//! `AnyMachine`: one host-facing API over every deterministic guest ISA.
//!
//! Profile bytes (shared by the WASI frame, the `--daemon` pipe-Jet, and the TS bindings):
//! - `1` = `rv64gc-lp64d`, `2` = `rv32ima-soft`, `3` = `aarch64` (ARMv8.0-A + LSE + CRC32)

use crate::arm64::snapshot::{restore_arm64_snapshot, serialize_arm64_snapshot, ARM64_SNAP_MAGIC};
use crate::arm64::Arm64Machine;
use crate::cpu::{GuestProfile, RiscvMachine, StopReason};
use crate::fdt::{build_linux_dtb, FdtConfig};
use crate::memory::{PagedMemory, RAM_BASE};
use crate::snapshot::{restore_device_snapshot, serialize_device_snapshot};
use crate::virtio::{VirtioMmio9p, VirtioMmioGpu};

pub const PROFILE_RV64GC: u8 = 1;
pub const PROFILE_RV32IMA: u8 = 2;
pub const PROFILE_AARCH64: u8 = 3;

pub enum AnyMachine {
    Riscv(Box<RiscvMachine>),
    Arm64(Box<Arm64Machine>),
}

impl AnyMachine {
    pub fn new(profile: u8, ram_size: u64, vmgenid: [u8; 16], rng_seed: u64) -> Self {
        match profile {
            PROFILE_AARCH64 => AnyMachine::Arm64(Box::new(Arm64Machine::new(ram_size, vmgenid, rng_seed))),
            PROFILE_RV32IMA => {
                AnyMachine::Riscv(Box::new(RiscvMachine::new(GuestProfile::Rv32imaSoft, ram_size, vmgenid, rng_seed)))
            }
            _ => AnyMachine::Riscv(Box::new(RiscvMachine::new(GuestProfile::Rv64gcLp64d, ram_size, vmgenid, rng_seed))),
        }
    }

    /// Restore from any supported snapshot format (dispatch on the 8-byte magic).
    pub fn restore(snap: &[u8]) -> Result<Self, &'static str> {
        if snap.len() >= 8 && &snap[..8] == ARM64_SNAP_MAGIC {
            Ok(AnyMachine::Arm64(Box::new(restore_arm64_snapshot(snap)?)))
        } else {
            Ok(AnyMachine::Riscv(Box::new(restore_device_snapshot(snap)?)))
        }
    }

    pub fn profile(&self) -> u8 {
        match self {
            AnyMachine::Riscv(m) => m.profile as u8,
            AnyMachine::Arm64(_) => PROFILE_AARCH64,
        }
    }

    pub fn serialize(&self) -> Vec<u8> {
        match self {
            AnyMachine::Riscv(m) => serialize_device_snapshot(m),
            AnyMachine::Arm64(m) => serialize_arm64_snapshot(m),
        }
    }

    #[inline]
    pub fn step(&mut self, max: u64) -> StopReason {
        match self {
            AnyMachine::Riscv(m) => m.step(max),
            AnyMachine::Arm64(m) => m.step(max),
        }
    }

    /// Whether a missing RAM page stops this machine cleanly (`StopReason::PageMissing`, resumable
    /// with `resume`, and a refused device call changing nothing). Otherwise a missing page leaves
    /// the machine unusable: the host starts it again from its checkpoint.
    pub fn resumable(&self) -> bool {
        matches!(self, AnyMachine::Riscv(_))
    }

    /// Continue the step a `StopReason::PageMissing` stopped, for the cycles it had left.
    pub fn resume(&mut self, max: u64) -> StopReason {
        match self {
            AnyMachine::Riscv(m) => m.resume(max),
            AnyMachine::Arm64(m) => m.step(max),
        }
    }

    pub fn mem(&self) -> &PagedMemory {
        match self {
            AnyMachine::Riscv(m) => &m.mem,
            AnyMachine::Arm64(m) => &m.mem,
        }
    }

    pub fn mem_mut(&mut self) -> &mut PagedMemory {
        match self {
            AnyMachine::Riscv(m) => &mut m.mem,
            AnyMachine::Arm64(m) => &mut m.mem,
        }
    }

    /// Retired-instruction counter (`mcycle` on RISC-V).
    pub fn cycles(&self) -> u64 {
        match self {
            AnyMachine::Riscv(m) => m.mcycle,
            AnyMachine::Arm64(m) => m.instret,
        }
    }

    /// Instructions retired by the RV64 native JIT. The ARM64 JIT keeps no counter.
    pub fn jit_instructions(&self) -> Option<u64> {
        match self {
            AnyMachine::Riscv(m) => Some(m.jit_instructions()),
            AnyMachine::Arm64(_) => None,
        }
    }

    /// Deterministic machine time (`mtime` / `CNTVCT`).
    pub fn mtime(&self) -> u64 {
        match self {
            AnyMachine::Riscv(m) => m.clint.mtime,
            AnyMachine::Arm64(m) => m.cnt,
        }
    }

    pub fn advance_mtime_to(&mut self, t: u64) {
        match self {
            AnyMachine::Riscv(m) => m.advance_mtime_to(t),
            AnyMachine::Arm64(m) => m.advance_mtime_to(t),
        }
    }

    pub fn push_uart_input(&mut self, b: &[u8]) {
        match self {
            AnyMachine::Riscv(m) => m.push_uart_input(b),
            AnyMachine::Arm64(m) => m.push_uart_input(b),
        }
    }

    pub fn drain_uart_output(&mut self) -> Vec<u8> {
        match self {
            AnyMachine::Riscv(m) => m.drain_uart_output(),
            AnyMachine::Arm64(m) => m.drain_uart_output(),
        }
    }

    pub fn virtio_mmio_9p(&self) -> &VirtioMmio9p {
        match self {
            AnyMachine::Riscv(m) => &m.virtio_mmio_9p,
            AnyMachine::Arm64(m) => &m.virtio_mmio_9p,
        }
    }

    pub fn gpu(&self) -> &VirtioMmioGpu {
        match self {
            AnyMachine::Riscv(m) => &m.virtio_mmio_gpu,
            AnyMachine::Arm64(m) => &m.virtio_mmio_gpu,
        }
    }

    /// Complete the in-flight 9P request (VirtIO-MMIO, or the legacy RISC-V mailbox).
    pub fn complete_9p(&mut self, resp: &[u8]) -> Result<(), ()> {
        match self {
            AnyMachine::Riscv(m) => {
                if m.virtio_mmio_9p.inflight.is_some() {
                    m.complete_virtio_mmio_9p(resp)
                } else {
                    m.complete_virtio_9p(resp)
                }
            }
            AnyMachine::Arm64(m) => m.complete_virtio_mmio_9p(resp),
        }
    }

    pub fn push_console_input(&mut self, b: &[u8]) {
        match self {
            AnyMachine::Riscv(m) => m.push_console_input(b),
            AnyMachine::Arm64(m) => m.push_console_input(b),
        }
    }

    pub fn resize_console(&mut self, cols: u16, rows: u16) {
        match self {
            AnyMachine::Riscv(m) => m.resize_console(cols, rows),
            AnyMachine::Arm64(m) => m.resize_console(cols, rows),
        }
    }

    pub fn drain_console_output(&mut self) -> Vec<u8> {
        match self {
            AnyMachine::Riscv(m) => m.drain_console_output(),
            AnyMachine::Arm64(m) => m.drain_console_output(),
        }
    }

    pub fn push_vsock_rx(&mut self, p: Vec<u8>) {
        match self {
            AnyMachine::Riscv(m) => m.push_vsock_rx(p),
            AnyMachine::Arm64(m) => m.push_vsock_rx(p),
        }
    }

    pub fn drain_vsock_tx(&mut self) -> Vec<Vec<u8>> {
        match self {
            AnyMachine::Riscv(m) => m.drain_vsock_tx(),
            AnyMachine::Arm64(m) => m.drain_vsock_tx(),
        }
    }

    pub fn activate_fork(&mut self, vmgenid: [u8; 16], seed: u64) {
        match self {
            AnyMachine::Riscv(m) => m.activate_fork(vmgenid, seed),
            AnyMachine::Arm64(m) => m.activate_fork(vmgenid, seed),
        }
    }

    pub fn set_trace(&mut self, on: bool) {
        if let AnyMachine::Arm64(m) = self {
            m.trace_undef = on;
        }
    }

    /// Boot Linux. RISC-V: `fw` = OpenSBI `fw_jump.bin` (required). AArch64: `fw` ignored (boots at EL1).
    pub fn boot_linux(&mut self, fw: &[u8], image: &[u8], initrd: &[u8], bootargs: &str) -> Result<(), &'static str> {
        match self {
            AnyMachine::Arm64(m) => m.boot_linux(image, initrd, bootargs),
            AnyMachine::Riscv(m) => {
                let kernel_addr = RAM_BASE + 0x0020_0000;
                let initrd_addr = RAM_BASE + 0x0300_0000;
                let dtb_addr = RAM_BASE + m.mem.ram_size - 0x0020_0000;
                m.mem.load_bytes(RAM_BASE, fw).map_err(|_| "load fw_jump failed")?;
                m.mem.load_bytes(kernel_addr, image).map_err(|_| "load kernel Image failed")?;
                let initrd_range = if !initrd.is_empty() {
                    m.mem.load_bytes(initrd_addr, initrd).map_err(|_| "load initrd failed")?;
                    Some((initrd_addr, initrd_addr + initrd.len() as u64))
                } else {
                    None
                };
                let dtb = build_linux_dtb(&FdtConfig { ram_size: m.mem.ram_size, bootargs, initrd_range });
                m.mem.load_bytes(dtb_addr, &dtb).map_err(|_| "load dtb failed")?;
                m.pc = RAM_BASE;
                m.x[10] = 0;
                m.x[11] = dtb_addr;
                Ok(())
            }
        }
    }
}
