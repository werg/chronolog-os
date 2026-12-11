//! Deterministic AArch64 machine (`GuestProfile::Arm64` / `aarch64-lp64`).
//!
//! - ARMv8.0-A A64 + FP/AdvSIMD + LSE atomics + CRC32, EL0/EL1 only (Linux boots directly at EL1h)
//! - VMSAv8-64 stage-1 MMU (4 KiB granule, TTBR0/TTBR1, TBI, AF faults, hierarchical APTable/XNTable)
//!   with a direct-mapped software TLB + 1-entry fetch page cache
//! - GICv2 (distributor + CPU interface), ARM generic timer (virtual + physical) driven by the
//!   retired-instruction counter (bit-identical wall-clock-free time), PSCI 1.0 over `HVC #0`
//! - Shares every platform device with the RISC-V machine: NS16550A UART, VirtIO-MMIO v2
//!   (9p / rng / gpu / console / vsock), vmgenid + SplitMix64 RNG, test finisher, 64 KiB
//!   `MerklePageFile`-aligned `PagedMemory` (RAM at `0x8000_0000`).
//!
//! Every architectural result is computed in software from guest state only (no host FP
//! environment, no host time, canonical ARM NaN rules), so native and `wasm32-wasip1` builds
//! produce bit-identical `ram_digest`s and snapshots.

pub mod fdt;
pub mod gic;
mod dcache;
mod exec;
#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
mod jit;
mod simd;
mod softfp;
pub mod snapshot;

use crate::cpu::{FastTlbEntry, StopReason};
use crate::devices::{Uart16550, VmGenIdAndRng, IRQ_UART, IRQ_VMGENID, TEST_FINISHER_BASE, UART_BASE, VMGENID_BASE};
use crate::memory::{PagedMemory, RAM_BASE};
use crate::virtio::{
    VirtioMmio9p, VirtioMmioConsole, VirtioMmioGpu, VirtioMmioRng, VirtioMmioVsock,
    IRQ_VIRTIO_MMIO_9P, IRQ_VIRTIO_MMIO_CONSOLE, IRQ_VIRTIO_MMIO_GPU, IRQ_VIRTIO_MMIO_RNG,
    IRQ_VIRTIO_MMIO_VSOCK, VIRTIO_MMIO_9P_BASE, VIRTIO_MMIO_CONSOLE_BASE, VIRTIO_MMIO_GPU_BASE,
    VIRTIO_MMIO_RNG_BASE, VIRTIO_MMIO_VSOCK_BASE,
};
use gic::{Gic, GICC_BASE, GICD_BASE, PPI_PTIMER, PPI_VTIMER};

/// Generic timer frequency (matches the RISC-V `timebase-frequency`: 1 tick per retired instruction).
pub const CNTFRQ: u64 = 10_000_000;

// ---- Exception classes ----
pub(crate) const EC_UNKNOWN: u32 = 0x00;
pub(crate) const EC_WFX: u32 = 0x01;
pub(crate) const EC_FP_ACCESS: u32 = 0x07;
pub(crate) const EC_SVC64: u32 = 0x15;
pub(crate) const EC_SYS64: u32 = 0x18;
pub(crate) const EC_IABT_LOW: u32 = 0x20;
pub(crate) const EC_PC_ALIGN: u32 = 0x22;
pub(crate) const EC_DABT_LOW: u32 = 0x24;
pub(crate) const EC_BRK64: u32 = 0x3c;
const ESR_IL: u32 = 1 << 25;

/// Synchronous exception descriptor propagated out of instruction execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Exc {
    pub esr: u32,
    pub far: u64,
    /// bit0: FAR valid, bit1: preferred return address is the next instruction
    pub flags: u8,
}

impl Exc {
    #[inline]
    pub(crate) fn undef() -> Self {
        Exc { esr: (EC_UNKNOWN << 26) | ESR_IL, far: 0, flags: 0 }
    }
    #[inline]
    pub(crate) fn with_ec(ec: u32, iss: u32) -> Self {
        Exc { esr: (ec << 26) | ESR_IL | (iss & 0x1ff_ffff), far: 0, flags: 0 }
    }
    #[inline]
    pub(crate) fn next(ec: u32, iss: u32) -> Self {
        Exc { esr: (ec << 26) | ESR_IL | (iss & 0x1ff_ffff), far: 0, flags: 2 }
    }
    #[inline]
    pub(crate) fn dabt(va: u64, fsc: u32, write: bool) -> Self {
        Exc { esr: (EC_DABT_LOW << 26) | ESR_IL | ((write as u32) << 6) | fsc, far: va, flags: 1 }
    }
    #[inline]
    pub(crate) fn iabt(va: u64, fsc: u32) -> Self {
        Exc { esr: (EC_IABT_LOW << 26) | ESR_IL | fsc, far: va, flags: 1 }
    }
}

pub(crate) type R<T> = Result<T, Exc>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Acc {
    Read = 0,
    Write = 1,
    Exec = 2,
}

// TLB permission bits
const P_R1: u8 = 1;
const P_W1: u8 = 2;
const P_X1: u8 = 4;
const P_R0: u8 = 8;
const P_W0: u8 = 16;
const P_X0: u8 = 32;

const TLB_SIZE: usize = 2048;

/// Software TLB entry. `rd`/`wr` cache host pointers to the 4 KiB guest page inside `PagedMemory`
/// (null = MMIO / not resident yet), each validated by the `PagedMemory::write_epoch` it was taken at:
/// pages are only ever replaced by `set_page` (epoch bump), and `wr` was taken through
/// `subpage_ptr_write`, which marked the page dirty for the current dirty/digest epoch.
#[derive(Clone, Copy, Debug)]
struct TlbEntry {
    vpn: u64,
    ppn: u64,
    gen: u32,
    perms: u8,
    rd_epoch: u32,
    wr_epoch: u32,
    rd: *const u8,
    wr: *mut u8,
}

impl Default for TlbEntry {
    fn default() -> Self {
        TlbEntry {
            vpn: 0,
            ppn: 0,
            gen: 0,
            perms: 0,
            rd_epoch: 0,
            wr_epoch: 0,
            rd: core::ptr::null(),
            wr: core::ptr::null_mut(),
        }
    }
}

#[inline(always)]
unsafe fn host_load(p: *const u8, size: usize) -> u64 {
    match size {
        1 => *p as u64,
        2 => u16::from_le(core::ptr::read_unaligned(p as *const u16)) as u64,
        4 => u32::from_le(core::ptr::read_unaligned(p as *const u32)) as u64,
        _ => u64::from_le(core::ptr::read_unaligned(p as *const u64)),
    }
}

#[inline(always)]
unsafe fn host_store(p: *mut u8, size: usize, v: u64) {
    match size {
        1 => *p = v as u8,
        2 => core::ptr::write_unaligned(p as *mut u16, (v as u16).to_le()),
        4 => core::ptr::write_unaligned(p as *mut u32, (v as u32).to_le()),
        _ => core::ptr::write_unaligned(p as *mut u64, v.to_le()),
    }
}


// No `Clone`: TLB entries hold host pointers into this machine's own RAM pages.
#[derive(Debug)]
pub struct Arm64Machine {
    /// x0..x30, x[31] = *current* stack pointer, x[32] = zero register (always 0)
    pub x: [u64; 33],
    pub pc: u64,
    /// N Z C V in bits 31..28
    pub nzcv: u32,
    /// D A I F in bits 9..6
    pub daif: u32,
    pub el: u8,
    pub spsel: bool,
    pub sp_el0: u64,
    pub sp_el1: u64,
    pub v: [u128; 32],
    pub fpcr: u32,
    pub fpsr: u32,

    // EL1 system registers
    pub sctlr: u64,
    pub actlr: u64,
    pub cpacr: u64,
    pub ttbr0: u64,
    pub ttbr1: u64,
    pub tcr: u64,
    pub mair: u64,
    pub amair: u64,
    pub vbar: u64,
    pub elr: u64,
    pub spsr: u64,
    pub esr: u64,
    pub far: u64,
    pub par: u64,
    pub afsr0: u64,
    pub afsr1: u64,
    pub contextidr: u64,
    pub tpidr_el1: u64,
    pub tpidr_el0: u64,
    pub tpidrro_el0: u64,
    pub csselr: u64,
    pub mdscr: u64,
    pub oslsr: u64,

    // Generic timer
    pub cnt: u64,
    pub cntkctl: u64,
    pub cntv_ctl: u64,
    pub cntv_cval: u64,
    pub cntp_ctl: u64,
    pub cntp_cval: u64,

    pub instret: u64,
    /// Exclusive monitor physical address (`u64::MAX` = open)
    pub excl_addr: u64,
    pub halted: Option<i32>,
    pub wfi: bool,

    tlb: Box<[TlbEntry; TLB_SIZE]>,
    fast_tlb_read: Box<[FastTlbEntry; TLB_SIZE]>,
    fast_tlb_write: Box<[FastTlbEntry; TLB_SIZE]>,
    exec_page_bits: Vec<u64>,
    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
    jit: Option<jit::Arm64JitEngine>,
    /// Decoded-instruction cache (derived state: never serialized, validated by instruction word).
    dcache: Box<[dcache::DEntry; dcache::DC_SIZE]>,
    /// Set when an instruction went through the generic `exec` path (which may change translation,
    /// exception level, memory epoch or interrupt state): ends the current same-page run.
    fast_break: bool,
    tlb_gen: u32,
    fetch_vpn: u64,
    fetch_ppn: u64,
    fetch_gen: u32,
    fetch_el: u8,
    fetch_host: *const u8,
    fetch_epoch: u32,
    irq_check_needed: bool,
    need_stop_check: bool,
    next_timer_deadline: u64,


    pub mem: PagedMemory,
    pub gic: Gic,
    pub uart: Uart16550,
    pub virtio_mmio_9p: VirtioMmio9p,
    pub virtio_mmio_rng: VirtioMmioRng,
    pub virtio_mmio_gpu: VirtioMmioGpu,
    pub virtio_mmio_console: VirtioMmioConsole,
    pub virtio_mmio_vsock: VirtioMmioVsock,
    pub vmgenid: VmGenIdAndRng,
    /// Debug: log undefined encodings to stderr (native only, never affects guest state).
    pub trace_undef: bool,
}

#[inline(always)]
pub(crate) fn sext(v: u64, bits: u32) -> u64 {
    let s = 64 - bits;
    (((v << s) as i64) >> s) as u64
}

impl Arm64Machine {
    pub fn new(ram_size: u64, vmgenid: [u8; 16], rng_seed: u64) -> Self {
        Self {
            x: [0; 33],
            pc: RAM_BASE,
            nzcv: 0,
            daif: 0xf << 6,
            el: 1,
            spsel: true,
            sp_el0: 0,
            sp_el1: 0,
            v: [0; 32],
            fpcr: 0,
            fpsr: 0,
            sctlr: 0x30d0_0800, // RES1 bits, MMU/caches off
            actlr: 0,
            cpacr: 0,
            ttbr0: 0,
            ttbr1: 0,
            tcr: 0,
            mair: 0,
            amair: 0,
            vbar: 0,
            elr: 0,
            spsr: 0,
            esr: 0,
            far: 0,
            par: 0,
            afsr0: 0,
            afsr1: 0,
            contextidr: 0,
            tpidr_el1: 0,
            tpidr_el0: 0,
            tpidrro_el0: 0,
            csselr: 0,
            mdscr: 0,
            oslsr: 0x8,
            cnt: 0,
            cntkctl: 0,
            cntv_ctl: 0,
            cntv_cval: 0,
            cntp_ctl: 0,
            cntp_cval: 0,
            instret: 0,
            excl_addr: u64::MAX,
            halted: None,
            wfi: false,
            tlb: Box::new([TlbEntry::default(); TLB_SIZE]),
            fast_tlb_read: Box::new([FastTlbEntry::default(); TLB_SIZE]),
            fast_tlb_write: Box::new([FastTlbEntry::default(); TLB_SIZE]),
            exec_page_bits: vec![0u64; ((ram_size as usize) >> 12).div_ceil(64)],
            #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
            jit: None,
            dcache: vec![dcache::DEntry::EMPTY; dcache::DC_SIZE].into_boxed_slice().try_into().expect("DC_SIZE"),
            fast_break: false,
            tlb_gen: 1,
            fetch_vpn: u64::MAX,
            fetch_ppn: 0,
            fetch_gen: 0,
            fetch_el: 0xff,
            fetch_host: core::ptr::null(),
            fetch_epoch: 0,
            irq_check_needed: true,
            need_stop_check: false,
            next_timer_deadline: u64::MAX,
            mem: PagedMemory::new(ram_size),
            gic: Gic::new(),
            uart: Uart16550::new(),
            virtio_mmio_9p: VirtioMmio9p::new("chronolog"),
            virtio_mmio_rng: VirtioMmioRng::new(),
            virtio_mmio_gpu: VirtioMmioGpu::new(1024, 768),
            virtio_mmio_console: VirtioMmioConsole::new(96, 28),
            virtio_mmio_vsock: VirtioMmioVsock::new(3),
            vmgenid: VmGenIdAndRng::new(vmgenid, rng_seed),
            trace_undef: false,
        }
    }

    // ------------------------------------------------------------------------------------------
    // Host-facing API (mirrors `RiscvMachine`)
    // ------------------------------------------------------------------------------------------

    #[inline]
    fn raise_spi(&mut self, irq: u32) {
        self.gic.raise_spi(irq);
        self.irq_check_needed = true;
    }

    pub fn activate_fork(&mut self, new_vmgenid: [u8; 16], new_rng_seed: u64) {
        self.vmgenid.activate_fork(new_vmgenid, new_rng_seed);
        self.raise_spi(IRQ_VMGENID);
        self.wfi = false;
    }

    /// Advance the generic-timer counter (CNTVCT/CNTPCT) — the ARM analogue of `mtime`.
    pub fn advance_mtime_to(&mut self, target: u64) {
        if target > self.cnt {
            self.cnt = target;
        }
        self.sync_timer_lines();
        if self.gic.irq_signal() {
            self.wfi = false;
        }
        self.irq_check_needed = true;
    }

    pub fn mtime(&self) -> u64 {
        self.cnt
    }

    pub fn complete_virtio_mmio_9p(&mut self, resp_bytes: &[u8]) -> Result<(), ()> {
        if self.virtio_mmio_9p.complete(&mut self.mem, resp_bytes) {
            self.raise_spi(IRQ_VIRTIO_MMIO_9P);
            self.wfi = false;
            Ok(())
        } else {
            Err(())
        }
    }

    pub fn push_uart_input(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.uart.push_input(bytes);
            if self.uart.irq_pending() {
                self.raise_spi(IRQ_UART);
            }
            self.wfi = false;
        }
    }

    pub fn drain_uart_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.uart.tx)
    }

    pub fn push_console_input(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.virtio_mmio_console.push_rx(bytes);
            if self.virtio_mmio_console.deliver_rx(&mut self.mem) {
                self.raise_spi(IRQ_VIRTIO_MMIO_CONSOLE);
            }
            self.wfi = false;
        }
    }

    pub fn resize_console(&mut self, cols: u16, rows: u16) {
        self.virtio_mmio_console.resize(cols, rows);
        self.raise_spi(IRQ_VIRTIO_MMIO_CONSOLE);
        self.wfi = false;
    }

    pub fn drain_console_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.virtio_mmio_console.tx_buf)
    }

    pub fn push_vsock_rx(&mut self, packet: Vec<u8>) {
        self.virtio_mmio_vsock.push_rx_packet(packet);
        if self.virtio_mmio_vsock.deliver_rx(&mut self.mem) {
            self.raise_spi(IRQ_VIRTIO_MMIO_VSOCK);
        }
        self.wfi = false;
    }

    pub fn drain_vsock_tx(&mut self) -> Vec<Vec<u8>> {
        self.virtio_mmio_vsock.tx_packets.drain(..).collect()
    }

    /// Load an arm64 Linux `Image` + optional initrd, generate the DTB, and set the boot CPU state
    /// (EL1h, MMU off, DAIF masked, x0 = DTB) per Documentation/arch/arm64/booting.rst.
    pub fn boot_linux(&mut self, image: &[u8], initrd: &[u8], bootargs: &str) -> Result<(), &'static str> {
        if image.len() < 64 || &image[56..60] != b"ARM\x64" {
            return Err("ARM64_IMAGE_BAD_MAGIC");
        }
        let text_offset = u64::from_le_bytes(image[8..16].try_into().unwrap());
        let image_size = u64::from_le_bytes(image[16..24].try_into().unwrap()).max(image.len() as u64);
        let kernel_addr = RAM_BASE + text_offset;
        self.mem.load_bytes(kernel_addr, image).map_err(|_| "ARM64_IMAGE_LOAD")?;
        let ram_end = RAM_BASE + self.mem.ram_size;
        let dtb_addr = ram_end - 0x0020_0000;
        // initrd: 2 MiB aligned, above the kernel's full image_size (incl. BSS) + 16 MiB slack
        let initrd_range = if !initrd.is_empty() {
            let start = (kernel_addr + image_size + 0x0100_0000 + 0x1f_ffff) & !0x1f_ffff;
            if start + initrd.len() as u64 > dtb_addr {
                return Err("ARM64_INITRD_DOES_NOT_FIT");
            }
            self.mem.load_bytes(start, initrd).map_err(|_| "ARM64_INITRD_LOAD")?;
            Some((start, start + initrd.len() as u64))
        } else {
            None
        };
        let dtb = fdt::build_arm64_dtb(&fdt::Arm64FdtConfig { ram_size: self.mem.ram_size, bootargs, initrd_range });
        self.mem.load_bytes(dtb_addr, &dtb).map_err(|_| "ARM64_DTB_LOAD")?;
        self.x = [0; 33];
        self.x[0] = dtb_addr;
        self.pc = kernel_addr;
        self.el = 1;
        self.spsel = true;
        self.daif = 0xf << 6;
        self.flush_tlb();
        Ok(())
    }

    // ------------------------------------------------------------------------------------------
    // PSTATE / SP banking / exceptions
    // ------------------------------------------------------------------------------------------

    #[inline]
    pub(crate) fn pstate_bits(&self) -> u64 {
        (self.nzcv as u64) | (self.daif as u64) | ((self.el as u64) << 2) | (self.spsel as u64)
    }

    #[inline]
    fn uses_sp_el0(&self) -> bool {
        self.el == 0 || !self.spsel
    }

    #[inline]
    fn save_sp(&mut self) {
        if self.uses_sp_el0() {
            self.sp_el0 = self.x[31];
        } else {
            self.sp_el1 = self.x[31];
        }
    }

    #[inline]
    fn load_sp(&mut self) {
        self.x[31] = if self.uses_sp_el0() { self.sp_el0 } else { self.sp_el1 };
    }

    pub(crate) fn read_sp_el0(&self) -> u64 {
        if self.uses_sp_el0() { self.x[31] } else { self.sp_el0 }
    }

    pub(crate) fn write_sp_el0(&mut self, v: u64) {
        if self.uses_sp_el0() { self.x[31] = v } else { self.sp_el0 = v }
    }

    pub(crate) fn set_spsel(&mut self, sel: bool) {
        self.save_sp();
        self.spsel = sel;
        self.load_sp();
    }

    /// Take an exception to EL1 (`vec_off`: 0 = sync, 0x80 = IRQ, 0x100 = FIQ, 0x180 = SError).
    fn take_exception(&mut self, mut esr: u32, far: Option<u64>, elr: u64, vec_off: u64) {
        let base = if self.el == 0 {
            0x400
        } else if self.spsel {
            0x200
        } else {
            0
        };
        // Abort exception classes: "lower EL" (0x20/0x24) vs "current EL" (0x21/0x25)
        let ec = esr >> 26;
        if self.el == 1 && (ec == EC_IABT_LOW || ec == EC_DABT_LOW) {
            esr += 1 << 26;
        }
        self.spsr = self.pstate_bits();
        self.save_sp();
        self.el = 1;
        self.spsel = true;
        self.load_sp();
        self.daif = 0xf << 6;
        self.elr = elr;
        if vec_off == 0 {
            self.esr = esr as u64;
            if let Some(f) = far {
                self.far = f;
            }
        }
        self.excl_addr = u64::MAX;
        self.pc = self.vbar.wrapping_add(base + vec_off);
        self.wfi = false;
        self.irq_check_needed = true;
    }

    pub(crate) fn raise_sync(&mut self, e: Exc, inst_pc: u64) {
        let elr = if (e.flags & 2) != 0 { inst_pc.wrapping_add(4) } else { inst_pc };
        let far = if (e.flags & 1) != 0 { Some(e.far) } else { None };
        self.take_exception(e.esr, far, elr, 0);
    }

    pub(crate) fn exception_return(&mut self) -> R<()> {
        if self.el == 0 {
            return Err(Exc::undef());
        }
        let spsr = self.spsr;
        let new_el = ((spsr >> 2) & 3) as u8;
        if (spsr & 0x10) != 0 || new_el > 1 {
            // Illegal return (AArch32 / EL2+): mark PSTATE.IL behaviour as an UNDEFINED trap
            return Err(Exc::with_ec(0x0e, 0));
        }
        self.save_sp();
        self.nzcv = (spsr as u32) & 0xf000_0000;
        self.daif = (spsr as u32) & 0x3c0;
        self.el = new_el;
        self.spsel = (spsr & 1) != 0;
        self.load_sp();
        self.pc = self.elr;
        self.excl_addr = u64::MAX;
        self.irq_check_needed = true;
        Ok(())
    }

    // ------------------------------------------------------------------------------------------
    // Generic timer + interrupts
    // ------------------------------------------------------------------------------------------

    #[inline]
    fn timer_fires(ctl: u64, cval: u64, cnt: u64) -> bool {
        (ctl & 1) != 0 && cnt >= cval
    }

    /// Recompute the timer PPI line levels and the next counter deadline.
    pub(crate) fn sync_timer_lines(&mut self) {
        let v_fire = Self::timer_fires(self.cntv_ctl, self.cntv_cval, self.cnt);
        let p_fire = Self::timer_fires(self.cntp_ctl, self.cntp_cval, self.cnt);
        self.gic.set_ppi_level(PPI_VTIMER, v_fire && (self.cntv_ctl & 2) == 0);
        self.gic.set_ppi_level(PPI_PTIMER, p_fire && (self.cntp_ctl & 2) == 0);
        let mut dl = u64::MAX;
        if (self.cntv_ctl & 3) == 1 && !v_fire {
            dl = dl.min(self.cntv_cval);
        }
        if (self.cntp_ctl & 3) == 1 && !p_fire {
            dl = dl.min(self.cntp_cval);
        }
        self.next_timer_deadline = dl;
    }

    fn next_timer_wake(&self) -> Option<u64> {
        let mut w: Option<u64> = None;
        for (ctl, cval) in [(self.cntv_ctl, self.cntv_cval), (self.cntp_ctl, self.cntp_cval)] {
            if (ctl & 3) == 1 {
                w = Some(w.map_or(cval, |x: u64| x.min(cval)));
            }
        }
        w
    }

    // ------------------------------------------------------------------------------------------
    // MMU
    // ------------------------------------------------------------------------------------------

    #[inline(always)]
    pub(crate) fn fast_tag(&self) -> u64 {
        ((self.mem.write_epoch as u64) << 32)
            | (((self.tlb_gen & 0x00ff_ffff) as u64) << 8)
            | ((self.el as u64) << 2)
            | ((self.mmu_on() as u64) << 1)
            | 1
    }

    #[inline(always)]
    fn is_exec_page(&self, paddr: u64) -> bool {
        if paddr >= RAM_BASE {
            let pfn = ((paddr - RAM_BASE) >> 12) as usize;
            let word = pfn >> 6;
            if word < self.exec_page_bits.len() {
                return (self.exec_page_bits[word] & (1u64 << (pfn & 63))) != 0;
            }
        }
        false
    }

    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
    #[inline(always)]
    fn mark_exec_page(&mut self, paddr: u64) {
        if paddr >= RAM_BASE {
            let pfn = ((paddr - RAM_BASE) >> 12) as usize;
            let word = pfn >> 6;
            if word < self.exec_page_bits.len() {
                let mask = 1u64 << (pfn & 63);
                if (self.exec_page_bits[word] & mask) == 0 {
                    self.exec_page_bits[word] |= mask;
                    self.mem.write_epoch = self.mem.write_epoch.wrapping_add(1);
                }
            }
        }
    }

    #[cold]
    fn invalidate_jit(&mut self) {
        self.exec_page_bits.fill(0);
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        if let Some(ref mut j) = self.jit {
            j.invalidate_code();
        }
    }

    #[inline]
    pub fn flush_tlb(&mut self) {
        self.tlb_gen = self.tlb_gen.wrapping_add(1);
        if (self.tlb_gen & 0x00ff_ffff) == 0 {
            self.tlb.fill(TlbEntry::default());
            self.fast_tlb_read.fill(FastTlbEntry::default());
            self.fast_tlb_write.fill(FastTlbEntry::default());
            self.tlb_gen = 1;
        }
        self.fetch_gen = 0;
    }

    pub(crate) fn flush_tlb_va(&mut self, va: u64) {
        let vpn = va >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        if self.tlb[slot].vpn == vpn {
            self.tlb[slot].gen = 0;
        }
        if self.fast_tlb_read[slot].vpn == vpn {
            self.fast_tlb_read[slot].tag = 0;
        }
        if self.fast_tlb_write[slot].vpn == vpn {
            self.fast_tlb_write[slot].tag = 0;
        }
        self.fetch_gen = 0;
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        if let Some(ref mut j) = self.jit {
            j.invalidate_chain();
        }
    }

    #[inline(always)]
    fn mmu_on(&self) -> bool {
        (self.sctlr & 1) != 0
    }

    /// Strip the top byte when TBI applies (data accesses only).
    #[inline(always)]
    fn tbi_strip(&self, va: u64) -> u64 {
        let tbi = if (va >> 55) & 1 != 0 { (self.tcr >> 38) & 1 } else { (self.tcr >> 37) & 1 };
        if tbi != 0 {
            sext(va, 56)
        } else {
            va
        }
    }

    /// Translate `va` for an access by exception level `el` (`unpriv` LDTR/STTR use EL0 permissions).
    #[inline(always)]
    pub(crate) fn translate(&mut self, va: u64, acc: Acc, el: u8) -> R<u64> {
        if !self.mmu_on() {
            return Ok(va);
        }
        let va = if acc == Acc::Exec { va } else { self.tbi_strip(va) };
        let vpn = va >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        let need = perm_bit(acc, el);
        let e = &self.tlb[slot];
        if e.gen == self.tlb_gen && e.vpn == vpn && (e.perms & need) != 0 {
            return Ok((e.ppn << 12) | (va & 0xfff));
        }
        self.translate_slow(va, acc, el)
    }

    #[cold]
    #[inline(never)]
    fn translate_slow(&mut self, va: u64, acc: Acc, el: u8) -> R<u64> {
        let (pa_page, perms) = self.walk(va, acc)?;
        let need = perm_bit(acc, el);
        if (perms & need) == 0 {
            // Permission fault: level reported as 3 (Linux only inspects the fault type)
            return Err(fault(va, acc, 0x0c | 3));
        }
        let vpn = va >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        self.tlb[slot] = TlbEntry { vpn, ppn: pa_page >> 12, gen: self.tlb_gen, perms, ..TlbEntry::default() };
        Ok(pa_page | (va & 0xfff))
    }

    /// Full VMSAv8-64 stage-1 walk (4 KiB granule). Returns (4 KiB-aligned PA, permission bits).
    pub(crate) fn walk(&mut self, va: u64, acc: Acc) -> R<(u64, u8)> {
        let upper = (va >> 55) & 1 != 0;
        let (txsz, ttbr, epd) = if upper {
            ((self.tcr >> 16) & 0x3f, self.ttbr1, (self.tcr >> 23) & 1)
        } else {
            (self.tcr & 0x3f, self.ttbr0, (self.tcr >> 7) & 1)
        };
        let txsz = txsz.clamp(16, 39);
        let inputsize = 64 - txsz as u32;
        // Range check: bits [63:inputsize] must all equal bit 55 (already TBI-stripped)
        let top = va >> inputsize;
        let ok = if upper { top == (u64::MAX >> inputsize) } else { top == 0 };
        if !ok || epd != 0 {
            return Err(fault(va, acc, 0x04));
        }
        let mut level: u32 = if inputsize > 39 { 0 } else if inputsize > 30 { 1 } else { 2 };
        let mut table = ttbr & 0x0000_ffff_ffff_f000;
        let mut ap_table = 0u64;
        let mut uxn_table = false;
        let mut pxn_table = false;
        loop {
            let shift = 12 + 9 * (3 - level);
            let bits_here = (inputsize - shift).min(9);
            let idx = (va >> shift) & ((1u64 << bits_here) - 1);
            let desc_addr = table + idx * 8;
            let desc = match self.mem.read_u64(desc_addr) {
                Ok(d) if self.mem.in_ram(desc_addr, 8) => d,
                _ => return Err(fault(va, acc, 0x14 | level)),
            };
            if (desc & 1) == 0 {
                return Err(fault(va, acc, 0x04 | level));
            }
            let is_table = (desc & 2) != 0;
            if level < 3 && is_table {
                ap_table |= (desc >> 61) & 3;
                uxn_table |= (desc >> 60) & 1 != 0;
                pxn_table |= (desc >> 59) & 1 != 0;
                table = desc & 0x0000_ffff_ffff_f000;
                level += 1;
                continue;
            }
            if (level == 3 && !is_table) || level == 0 {
                return Err(fault(va, acc, 0x04 | level));
            }
            // Leaf (block at L1/L2, page at L3)
            if (desc & (1 << 10)) == 0 {
                return Err(fault(va, acc, 0x08 | level));
            }
            let mut ap = (desc >> 6) & 3;
            if (ap_table & 1) != 0 {
                ap &= !1; // no EL0 access
            }
            if (ap_table & 2) != 0 {
                ap |= 2; // read-only
            }
            let uxn = (desc >> 54) & 1 != 0 || uxn_table;
            let pxn = (desc >> 53) & 1 != 0 || pxn_table;
            let el0_r = (ap & 1) != 0;
            let el0_w = ap == 1;
            let el1_w = (ap & 2) == 0;
            let wxn = (self.sctlr >> 19) & 1 != 0;
            let mut perms = P_R1;
            if el1_w {
                perms |= P_W1;
            }
            if !pxn && !el0_w && !(wxn && el1_w) {
                perms |= P_X1;
            }
            if el0_r {
                perms |= P_R0;
            }
            if el0_w {
                perms |= P_W0;
            }
            if !uxn && !(wxn && el0_w) {
                perms |= P_X0;
            }
            let block_bits = 12 + 9 * (3 - level);
            let oa = desc & 0x0000_ffff_ffff_f000 & !((1u64 << block_bits) - 1);
            let pa_page = oa | (va & ((1u64 << block_bits) - 1) & !0xfff);
            return Ok((pa_page, perms));
        }
    }

    /// AT S1E{0,1}{R,W}: translate and set PAR_EL1.
    pub(crate) fn address_translate(&mut self, va: u64, write: bool, el: u8) {
        let acc = if write { Acc::Write } else { Acc::Read };
        if !self.mmu_on() {
            self.par = va & 0x0000_ffff_ffff_f000;
            return;
        }
        let sva = self.tbi_strip(va);
        match self.walk(sva, acc) {
            Ok((pa, perms)) if (perms & perm_bit(acc, el)) != 0 => {
                self.par = (pa & 0x0000_ffff_ffff_f000) | (0xffu64 << 56);
            }
            Ok(_) => {
                self.par = 1 | ((0x0c | 3) << 1);
            }
            Err(e) => {
                self.par = 1 | (((e.esr & 0x3f) as u64) << 1);
            }
        }
    }

    // ------------------------------------------------------------------------------------------
    // Physical bus
    // ------------------------------------------------------------------------------------------

    #[inline(always)]
    pub(crate) fn bus_read(&mut self, pa: u64, size: usize) -> Result<u64, ()> {
        let rel = pa.wrapping_sub(RAM_BASE);
        if rel < self.mem.ram_size {
            return match size {
                1 => self.mem.read_u8(pa).map(|v| v as u64),
                2 => self.mem.read_u16(pa).map(|v| v as u64),
                4 => self.mem.read_u32(pa).map(|v| v as u64),
                _ => self.mem.read_u64(pa),
            };
        }
        self.bus_read_mmio(pa, size)
    }

    #[inline(always)]
    pub(crate) fn bus_write(&mut self, pa: u64, size: usize, val: u64) -> Result<(), ()> {
        let rel = pa.wrapping_sub(RAM_BASE);
        if rel < self.mem.ram_size {
            if self.is_exec_page(pa) {
                self.invalidate_jit();
            }
            return match size {
                1 => self.mem.write_u8(pa, val as u8),
                2 => self.mem.write_u16(pa, val as u16),
                4 => self.mem.write_u32(pa, val as u32),
                _ => self.mem.write_u64(pa, val),
            };
        }
        self.bus_write_mmio(pa, size, val)
    }

    /// Host-side bulk RAM load.
    pub fn load_bytes(&mut self, addr: u64, data: &[u8]) -> Result<(), ()> {
        self.mem.load_bytes(addr, data)
    }

    pub fn set_page(&mut self, page_index: u32, data: &[u8; crate::memory::PAGE_SIZE]) {
        self.mem.set_page(page_index, data);
    }

    #[cold]
    fn bus_read_mmio(&mut self, pa: u64, size: usize) -> Result<u64, ()> {
        if (GICD_BASE..GICD_BASE + 0x1_0000).contains(&pa) {
            return Ok(self.gic.dist_read(pa - GICD_BASE, size) as u64);
        }
        if (GICC_BASE..GICC_BASE + 0x1_0000).contains(&pa) {
            let v = self.gic.cpu_read(pa - GICC_BASE);
            self.irq_check_needed = true;
            return Ok(v as u64);
        }
        if (UART_BASE..UART_BASE + 0x100).contains(&pa) {
            let v = self.uart.read(pa - UART_BASE) as u64;
            if self.uart.irq_pending() {
                self.gic.raise_spi(IRQ_UART);
            }
            self.irq_check_needed = true;
            return Ok(v);
        }
        if (VIRTIO_MMIO_9P_BASE..VIRTIO_MMIO_9P_BASE + 0x1000).contains(&pa) {
            return Ok(self.virtio_mmio_9p.transport.read(pa - VIRTIO_MMIO_9P_BASE, size));
        }
        if (VIRTIO_MMIO_RNG_BASE..VIRTIO_MMIO_RNG_BASE + 0x1000).contains(&pa) {
            return Ok(self.virtio_mmio_rng.transport.read(pa - VIRTIO_MMIO_RNG_BASE, size));
        }
        if (VIRTIO_MMIO_GPU_BASE..VIRTIO_MMIO_GPU_BASE + 0x1000).contains(&pa) {
            return Ok(self.virtio_mmio_gpu.transport.read(pa - VIRTIO_MMIO_GPU_BASE, size));
        }
        if (VIRTIO_MMIO_CONSOLE_BASE..VIRTIO_MMIO_CONSOLE_BASE + 0x1000).contains(&pa) {
            return Ok(self.virtio_mmio_console.transport.read(pa - VIRTIO_MMIO_CONSOLE_BASE, size));
        }
        if (VIRTIO_MMIO_VSOCK_BASE..VIRTIO_MMIO_VSOCK_BASE + 0x1000).contains(&pa) {
            return Ok(self.virtio_mmio_vsock.transport.read(pa - VIRTIO_MMIO_VSOCK_BASE, size));
        }
        if (VMGENID_BASE..VMGENID_BASE + 0x100).contains(&pa) {
            return Ok(self.vmgenid.read_u64(pa - VMGENID_BASE));
        }
        if (TEST_FINISHER_BASE..TEST_FINISHER_BASE + 0x1000).contains(&pa) {
            return Ok(0);
        }
        Err(())
    }

    #[cold]
    fn bus_write_mmio(&mut self, pa: u64, size: usize, val: u64) -> Result<(), ()> {
        self.irq_check_needed = true;
        if pa == TEST_FINISHER_BASE {
            let code = (val & 0xffff) as u32;
            if code == 0x5555 {
                self.halted = Some(0);
                self.need_stop_check = true;
            } else if code == 0x3333 {
                self.halted = Some(((val >> 16) as u16) as i32);
                self.need_stop_check = true;
            }
            return Ok(());
        }
        if (GICD_BASE..GICD_BASE + 0x1_0000).contains(&pa) {
            self.gic.dist_write(pa - GICD_BASE, size, val as u32);
            return Ok(());
        }
        if (GICC_BASE..GICC_BASE + 0x1_0000).contains(&pa) {
            self.gic.cpu_write(pa - GICC_BASE, val as u32);
            return Ok(());
        }
        if (UART_BASE..UART_BASE + 0x100).contains(&pa) {
            self.uart.write(pa - UART_BASE, val as u8);
            if self.uart.irq_pending() {
                self.gic.raise_spi(IRQ_UART);
            }
            return Ok(());
        }
        if (VIRTIO_MMIO_9P_BASE..VIRTIO_MMIO_9P_BASE + 0x1000).contains(&pa) {
            if self.virtio_mmio_9p.transport.write(pa - VIRTIO_MMIO_9P_BASE, val).is_some()
                && self.virtio_mmio_9p.notify(&mut self.mem)
            {
                self.need_stop_check = true;
            }
            return Ok(());
        }
        if (VIRTIO_MMIO_RNG_BASE..VIRTIO_MMIO_RNG_BASE + 0x1000).contains(&pa) {
            if self.virtio_mmio_rng.transport.write(pa - VIRTIO_MMIO_RNG_BASE, val).is_some()
                && self.virtio_mmio_rng.notify(&mut self.mem, &mut self.vmgenid)
            {
                self.gic.raise_spi(IRQ_VIRTIO_MMIO_RNG);
            }
            return Ok(());
        }
        if (VIRTIO_MMIO_GPU_BASE..VIRTIO_MMIO_GPU_BASE + 0x1000).contains(&pa) {
            if let Some(q) = self.virtio_mmio_gpu.transport.write(pa - VIRTIO_MMIO_GPU_BASE, val) {
                if self.virtio_mmio_gpu.notify(&mut self.mem, q) {
                    self.gic.raise_spi(IRQ_VIRTIO_MMIO_GPU);
                }
            }
            return Ok(());
        }
        if (VIRTIO_MMIO_CONSOLE_BASE..VIRTIO_MMIO_CONSOLE_BASE + 0x1000).contains(&pa) {
            if let Some(q) = self.virtio_mmio_console.transport.write(pa - VIRTIO_MMIO_CONSOLE_BASE, val) {
                if self.virtio_mmio_console.notify(&mut self.mem, q) {
                    self.gic.raise_spi(IRQ_VIRTIO_MMIO_CONSOLE);
                }
            }
            return Ok(());
        }
        if (VIRTIO_MMIO_VSOCK_BASE..VIRTIO_MMIO_VSOCK_BASE + 0x1000).contains(&pa) {
            if let Some(q) = self.virtio_mmio_vsock.transport.write(pa - VIRTIO_MMIO_VSOCK_BASE, val) {
                let (raised, got_tx) = self.virtio_mmio_vsock.notify(&mut self.mem, q);
                if raised {
                    self.gic.raise_spi(IRQ_VIRTIO_MMIO_VSOCK);
                }
                if got_tx {
                    self.need_stop_check = true;
                }
            }
            return Ok(());
        }
        let _ = size;
        Err(())
    }

    // ------------------------------------------------------------------------------------------
    // Virtual memory access helpers (used by exec/simd)
    // ------------------------------------------------------------------------------------------

    #[inline(always)]
    pub(crate) fn vread(&mut self, va: u64, size: usize, el: u8) -> R<u64> {
        if (va & 0xfff) as usize + size <= 0x1000 && el == self.el {
            let vpn = va >> 12;
            let ent = self.fast_tlb_read[(vpn as usize) & (TLB_SIZE - 1)];
            if ent.vpn == vpn && ent.tag == self.fast_tag() {
                return Ok(unsafe { host_load((ent.host_ptr as *const u8).add((va & 0xfff) as usize), size) });
            }
            return self.vread_slow(va, size, el);
        }
        if (va & 0xfff) as usize + size <= 0x1000 {
            return self.vread_slow(va, size, el);
        }
        self.vread_cross(va, size, el)
    }

    #[inline(never)]
    fn vread_slow(&mut self, va: u64, size: usize, el: u8) -> R<u64> {
        let pa = self.translate(va, Acc::Read, el)?;
        let v = self.bus_read(pa, size).map_err(|_| Exc::dabt(va, 0x10, false))?;
        if el == self.el && pa.wrapping_sub(RAM_BASE) < self.mem.ram_size {
            if let Some(ptr) = self.mem.subpage_ptr_read(pa) {
                if self.mmu_on() {
                    let tva = self.tbi_strip(va);
                    let vpn = tva >> 12;
                    let slot = (vpn as usize) & (TLB_SIZE - 1);
                    let epoch = self.mem.write_epoch;
                    let e = &mut self.tlb[slot];
                    if e.vpn == vpn && e.gen == self.tlb_gen {
                        e.rd = ptr;
                        e.rd_epoch = epoch;
                        if tva == va {
                            self.fast_tlb_read[slot] = FastTlbEntry {
                                vpn,
                                tag: self.fast_tag(),
                                host_ptr: ptr as *mut u8,
                                _pad: 0,
                            };
                        }
                    }
                } else {
                    let vpn = va >> 12;
                    let slot = (vpn as usize) & (TLB_SIZE - 1);
                    self.fast_tlb_read[slot] = FastTlbEntry {
                        vpn,
                        tag: self.fast_tag(),
                        host_ptr: ptr as *mut u8,
                        _pad: 0,
                    };
                }
            }
        }
        Ok(v)
    }

    #[cold]
    fn vread_cross(&mut self, va: u64, size: usize, el: u8) -> R<u64> {
        let mut out = 0u64;
        for i in 0..size {
            let a = va.wrapping_add(i as u64);
            let pa = self.translate(a, Acc::Read, el)?;
            let b = self.bus_read(pa, 1).map_err(|_| Exc::dabt(a, 0x10, false))?;
            out |= (b & 0xff) << (8 * i);
        }
        Ok(out)
    }

    #[inline(always)]
    pub(crate) fn vwrite(&mut self, va: u64, size: usize, val: u64, el: u8) -> R<()> {
        if (va & 0xfff) as usize + size <= 0x1000 && el == self.el {
            let vpn = va >> 12;
            let ent = self.fast_tlb_write[(vpn as usize) & (TLB_SIZE - 1)];
            if ent.vpn == vpn && ent.tag == self.fast_tag() {
                unsafe { host_store(ent.host_ptr.add((va & 0xfff) as usize), size, val) };
                return Ok(());
            }
            return self.vwrite_slow(va, size, val, el);
        }
        if (va & 0xfff) as usize + size <= 0x1000 {
            return self.vwrite_slow(va, size, val, el);
        }
        self.vwrite_cross(va, size, val, el)
    }

    #[inline(never)]
    fn vwrite_slow(&mut self, va: u64, size: usize, val: u64, el: u8) -> R<()> {
        let pa = self.translate(va, Acc::Write, el)?;
        self.bus_write(pa, size, val).map_err(|_| Exc::dabt(va, 0x10, true))?;
        if el == self.el && pa.wrapping_sub(RAM_BASE) < self.mem.ram_size && !self.is_exec_page(pa) {
            if let Some(ptr) = self.mem.subpage_ptr_write(pa) {
                let tag = self.fast_tag();
                if self.mmu_on() {
                    let tva = self.tbi_strip(va);
                    let vpn = tva >> 12;
                    let slot = (vpn as usize) & (TLB_SIZE - 1);
                    let epoch = self.mem.write_epoch;
                    let e = &mut self.tlb[slot];
                    if e.vpn == vpn && e.gen == self.tlb_gen {
                        e.wr = ptr;
                        e.wr_epoch = epoch;
                        e.rd = ptr;
                        e.rd_epoch = epoch;
                        if tva == va {
                            let fe = FastTlbEntry { vpn, tag, host_ptr: ptr, _pad: 0 };
                            self.fast_tlb_write[slot] = fe;
                            self.fast_tlb_read[slot] = fe;
                        }
                    }
                } else {
                    let vpn = va >> 12;
                    let slot = (vpn as usize) & (TLB_SIZE - 1);
                    let fe = FastTlbEntry { vpn, tag, host_ptr: ptr, _pad: 0 };
                    self.fast_tlb_write[slot] = fe;
                    self.fast_tlb_read[slot] = fe;
                }
            }
        }
        Ok(())
    }

    #[cold]
    fn vwrite_cross(&mut self, va: u64, size: usize, val: u64, el: u8) -> R<()> {
        let mut pas = [0u64; 8];
        for i in 0..size {
            pas[i] = self.translate(va.wrapping_add(i as u64), Acc::Write, el)?;
        }
        for i in 0..size {
            self.bus_write(pas[i], 1, (val >> (8 * i)) & 0xff)
                .map_err(|_| Exc::dabt(va.wrapping_add(i as u64), 0x10, true))?;
        }
        Ok(())
    }

    /// Check that a whole range is writable before a multi-part store mutates anything.
    #[inline]
    pub(crate) fn probe_write(&mut self, va: u64, len: usize, el: u8) -> R<()> {
        self.translate(va, Acc::Write, el)?;
        let last = va.wrapping_add(len as u64 - 1);
        if (last >> 12) != (va >> 12) {
            self.translate(last, Acc::Write, el)?;
        }
        Ok(())
    }

    // ------------------------------------------------------------------------------------------
    // Fetch + decode cache + main loop
    // ------------------------------------------------------------------------------------------

    #[inline(always)]
    fn fetch(&mut self, pc: u64) -> R<u32> {
        let vpn = pc >> 12;
        if self.fetch_gen == self.tlb_gen
            && self.fetch_vpn == vpn
            && self.fetch_el == self.el
            && self.fetch_epoch == self.mem.write_epoch
            && !self.fetch_host.is_null()
        {
            // SAFETY: page pointer taken this write_epoch (pages are only replaced with an epoch bump).
            return Ok(unsafe { host_load(self.fetch_host.add((pc & 0xfff) as usize), 4) } as u32);
        }
        self.fetch_slow(pc)
    }

    #[cold]
    #[inline(never)]
    fn fetch_slow(&mut self, pc: u64) -> R<u32> {
        let vpn = pc >> 12;
        let ppn = if self.fetch_gen == self.tlb_gen && self.fetch_vpn == vpn && self.fetch_el == self.el {
            self.fetch_ppn
        } else {
            self.fetch_miss(pc)?
        };
        let pa = (ppn << 12) | (pc & 0xfff);
        self.fetch_host = self.mem.subpage_ptr_read(pa).unwrap_or(core::ptr::null());
        self.fetch_epoch = self.mem.write_epoch;
        match self.mem.read_u32(pa) {
            Ok(w) if pa.wrapping_sub(RAM_BASE) < self.mem.ram_size => Ok(w),
            _ => Err(Exc::iabt(pc, 0x10)),
        }
    }

    #[cold]
    #[inline(never)]
    fn fetch_miss(&mut self, pc: u64) -> R<u64> {
        if (pc & 3) != 0 {
            return Err(Exc { esr: (EC_PC_ALIGN << 26) | ESR_IL, far: pc, flags: 1 });
        }
        let el = self.el;
        let pa = self.translate(pc, Acc::Exec, el).map_err(|e| {
            // Convert data-abort shaped translation faults into instruction aborts
            Exc::iabt(pc, e.esr & 0x3f)
        })?;
        self.fetch_vpn = pc >> 12;
        self.fetch_ppn = pa >> 12;
        self.fetch_gen = self.tlb_gen;
        self.fetch_el = el;
        Ok(pa >> 12)
    }

    #[inline]
    fn pre_stop(&self) -> Option<StopReason> {
        if let Some(code) = self.halted {
            return Some(StopReason::Halted { exit_code: code });
        }
        if let Some(ref req) = self.virtio_mmio_9p.inflight {
            return Some(StopReason::VirtioMmio9p { req_len: req.request_bytes.len() as u32 });
        }
        if !self.virtio_mmio_vsock.tx_packets.is_empty() {
            return Some(StopReason::VirtioMmioVsock { pending_tx: self.virtio_mmio_vsock.tx_packets.len() as u32 });
        }
        None
    }

    /// Execute up to `max_insns` instructions deterministically.
    pub fn step(&mut self, max_insns: u64) -> StopReason {
        self.irq_check_needed = true;
        self.need_stop_check = false;
        if let Some(s) = self.pre_stop() {
            return s;
        }
        let mut budget = max_insns;
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        let mut try_jit_pc: u64 = u64::MAX;
        while budget > 0 {
            if self.irq_check_needed || self.cnt >= self.next_timer_deadline {
                self.irq_check_needed = false;
                self.sync_timer_lines();
                if self.gic.irq_signal() {
                    self.wfi = false;
                    if (self.daif & (1 << 7)) == 0 {
                        let pc = self.pc;
                        self.take_exception(0, None, pc, 0x80);
                        budget -= 1;
                        continue;
                    }
                }
            }
            if self.wfi {
                return StopReason::WfiWait { wake_at_mtime: self.next_timer_wake() };
            }
            let pc = self.pc;
            let inst = match self.fetch(pc) {
                Ok(w) => w,
                Err(e) => {
                    self.raise_sync(e, pc);
                    budget -= 1;
                    continue;
                }
            };
            // Same-page run: execute `inst` and the instructions that follow it on this code page
            // straight from the host page, re-validating nothing per instruction. A run ends when
            // control leaves the page, any instruction takes the generic `exec` path or faults
            // (only those can change translation, EL, the memory epoch or interrupt state), a
            // device needs the host, or the budget / next timer deadline is reached. Interrupt
            // checks therefore happen at exactly the instruction boundaries of a one-by-one loop.
            let limit = budget.min(self.next_timer_deadline.saturating_sub(self.cnt)).max(1);
            let page = pc & !0xfff;
            let host = if self.fetch_vpn == pc >> 12
                && self.fetch_gen == self.tlb_gen
                && self.fetch_el == self.el
                && self.fetch_epoch == self.mem.write_epoch
            {
                self.fetch_host
            } else {
                core::ptr::null()
            };

            #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
            if !host.is_null() && limit >= 2 {
                let fast_tag = self.fast_tag();
                let mut jit_fn = self.jit.as_ref().and_then(|j| j.lookup_chain(pc, fast_tag, limit));
                if jit_fn.is_none() {
                    let paddr = (self.fetch_ppn << 12) | (pc & 0xfff);
                    let el = self.el;
                    let existing = self.jit.as_ref().and_then(|j| j.lookup(pc, paddr, el));
                    let jit_entry = match existing {
                        Some(slot) if slot != u32::MAX => self.jit.as_ref().and_then(|j| j.get(slot)),
                        None if pc == try_jit_pc => {
                            try_jit_pc = u64::MAX;
                            let region = self.collect_superblock(pc, host);
                            let eng = self.jit.get_or_insert_with(jit::Arm64JitEngine::new);
                            if eng.is_enabled() && !region.is_empty() {
                                let slot = eng.compile_superblock(&region, paddr, el);
                                let entry = eng.get(slot);
                                if entry.is_some() {
                                    self.mark_exec_page(paddr);
                                }
                                entry
                            } else {
                                None
                            }
                        }
                        _ => None,
                    };
                    if let Some((f, entry_len)) = jit_entry {
                        let tag = self.fast_tag();
                        if let Some(ref mut eng) = self.jit {
                            eng.insert_chain(pc, tag, entry_len, f);
                        }
                        if limit >= entry_len as u64 {
                            jit_fn = Some(f);
                        }
                    }
                }
                if pc == try_jit_pc {
                    try_jit_pc = u64::MAX;
                }
                if let Some(mut cur_fn) = jit_fn {
                    let chain_tag = self.fast_tag();
                    let machine_ptr = self as *mut Arm64Machine;
                    let mut st = jit::Arm64JitState {
                        x_ptr: unsafe { (*machine_ptr).x.as_mut_ptr() },
                        pc: unsafe { (*machine_ptr).pc },
                        nzcv: unsafe { (*machine_ptr).nzcv as u64 },
                        fast_read_tlb: unsafe { (*machine_ptr).fast_tlb_read.as_ptr() },
                        fast_write_tlb: unsafe { (*machine_ptr).fast_tlb_write.as_ptr() },
                        fast_tag: chain_tag,
                        machine_ptr: machine_ptr as *mut core::ffi::c_void,
                    };
                    let mut total_exec = 0u64;
                    let mut jit_budget = limit;
                    let mut did_bail;
                    // Tight inner JIT-to-JIT chaining loop: stays in native code across consecutive
                    // compiled superblocks with O(1) L1-friendly chain lookup!
                    loop {
                        let raw_ret = unsafe { cur_fn(&mut st, jit_budget) };
                        did_bail = (raw_ret & (1u64 << 63)) != 0;
                        let executed = raw_ret & !(1u64 << 63);
                        total_exec += executed;
                        jit_budget -= executed;
                        if did_bail || jit_budget < 2 {
                            break;
                        }
                        if let Some(nf) = self
                            .jit
                            .as_ref()
                            .and_then(|j| j.lookup_chain(st.pc, chain_tag, jit_budget))
                        {
                            cur_fn = nf;
                            continue;
                        }
                        break;
                    }
                    self.pc = st.pc;
                    self.nzcv = st.nzcv as u32;
                    if total_exec > 0 {
                        self.cnt = self.cnt.wrapping_add(total_exec);
                        self.instret = self.instret.wrapping_add(total_exec);
                        budget -= total_exec;
                    }
                    if !did_bail {
                        continue;
                    }
                    if budget == 0 {
                        break;
                    }
                    // Bailed on a specific instruction at `self.pc`: execute it once via canonical path
                    let bpc = self.pc;
                    let binst = match self.fetch(bpc) {
                        Ok(w) => w,
                        Err(e) => {
                            self.raise_sync(e, bpc);
                            budget -= 1;
                            continue;
                        }
                    };
                    self.cnt = self.cnt.wrapping_add(1);
                    self.instret = self.instret.wrapping_add(1);
                    if let Err(e) = self.exec(binst, bpc) {
                        self.raise_sync(e, bpc);
                    }
                    budget -= 1;
                    if self.need_stop_check {
                        self.need_stop_check = false;
                        if let Some(s) = self.pre_stop() {
                            return s;
                        }
                        if self.wfi {
                            self.irq_check_needed = true;
                        }
                    }
                    continue;
                }
            }

            let (mut pc, mut inst, mut n, mut synced) = (pc, inst, 0u64, 0u64);
            #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
            let mut back_edges: u32 = 0;
            let dcache_ptr = self.dcache.as_ptr();
            loop {
                n += 1;
                let slot = ((pc >> 2) as usize) & (dcache::DC_SIZE - 1);
                if self.dcache[slot].word != inst {
                    self.dcache[slot] = dcache::decode(inst);
                }
                // SAFETY: `self.dcache` is a heap-allocated `Box<[DEntry; DC_SIZE]>` whose
                // address never moves and `exec_decoded` does not mutate `self.dcache`.
                let d = unsafe { &*dcache_ptr.add(slot) };
                if matches!(d.op, dcache::Op::Slow) {
                    let delta = n - synced;
                    self.cnt = self.cnt.wrapping_add(delta);
                    self.instret = self.instret.wrapping_add(delta);
                    synced = n;
                }
                if let Err(e) = self.exec_decoded(d, inst, pc) {
                    let delta = n - synced;
                    if delta != 0 {
                        self.cnt = self.cnt.wrapping_add(delta);
                        self.instret = self.instret.wrapping_add(delta);
                        synced = n;
                    }
                    if self.trace_undef && (e.esr >> 26) == EC_UNKNOWN {
                        #[cfg(not(target_arch = "wasm32"))]
                        eprintln!("[arm64] UNDEF inst={inst:08x} pc={pc:016x} el={}", self.el);
                    }
                    self.raise_sync(e, pc);
                    break;
                }
                if self.fast_break || self.need_stop_check || n >= limit || host.is_null() {
                    break;
                }
                let npc = self.pc;
                if (npc & !0xfff) != page || (npc & 3) != 0 {
                    break;
                }
                #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
                if npc <= pc {
                    back_edges += 1;
                    if back_edges == 256 {
                        try_jit_pc = npc;
                        break;
                    }
                }
                pc = npc;
                // SAFETY: `host` is this page's pointer, validated above for the current TLB
                // generation, EL and memory epoch, none of which a fast-path instruction changes.
                inst = unsafe { host_load(host.add((pc & 0xfff) as usize), 4) } as u32;
            }
            let delta = n - synced;
            if delta != 0 {
                self.cnt = self.cnt.wrapping_add(delta);
                self.instret = self.instret.wrapping_add(delta);
            }
            self.fast_break = false;
            budget -= n;
            if self.need_stop_check {
                self.need_stop_check = false;
                if let Some(s) = self.pre_stop() {
                    return s;
                }
                if self.wfi {
                    // WFI parked with no pending IRQ
                    self.irq_check_needed = true;
                }
            }
        }
        StopReason::CycleBudgetExhausted
    }

    // ------------------------------------------------------------------------------------------
    // PSCI (SMCCC over HVC #0 / SMC #0)
    // ------------------------------------------------------------------------------------------

    pub(crate) fn psci_call(&mut self) {
        let fid = self.x[0] as u32;
        let ret: i64 = match fid {
            0x8400_0000 => 0x0001_0000, // PSCI_VERSION -> 1.0
            0x8400_0008 => {
                // SYSTEM_OFF
                self.halted = Some(0);
                self.need_stop_check = true;
                0
            }
            0x8400_0009 => {
                // SYSTEM_RESET
                self.halted = Some(0x7777);
                self.need_stop_check = true;
                0
            }
            0x8400_000a => {
                // PSCI_FEATURES
                match self.x[1] as u32 {
                    0x8400_0000 | 0x8400_0008 | 0x8400_0009 | 0x8400_000a | 0x8400_0006 => 0,
                    _ => -1,
                }
            }
            0x8400_0006 => 2,                   // MIGRATE_INFO_TYPE: trusted OS not present
            0xc400_0003 | 0x8400_0003 => -2,    // CPU_ON: invalid parameters (uniprocessor)
            0x8400_0004 | 0xc400_0004 => 0,     // AFFINITY_INFO: ON
            _ => -1,                            // NOT_SUPPORTED
        };
        self.x[0] = ret as u64;
    }

    pub(crate) fn wfi_insn(&mut self) {
        self.sync_timer_lines();
        if !self.gic.irq_signal() {
            self.wfi = true;
            self.need_stop_check = true;
        }
    }

    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
    fn collect_superblock(&self, entry_pc: u64, host_page: *const u8) -> Vec<jit::Arm64RegionBlock> {
        use std::collections::{HashSet, VecDeque};
        let start_vpn = entry_pc >> 12;
        let mut seen = HashSet::with_capacity(jit::MAX_SUPERBLOCK_BLOCKS);
        let mut queue = VecDeque::with_capacity(jit::MAX_SUPERBLOCK_BLOCKS);
        let mut out = Vec::with_capacity(jit::MAX_SUPERBLOCK_BLOCKS);
        seen.insert(entry_pc);
        queue.push_back(entry_pc);

        while let Some(blk_pc) = queue.pop_front() {
            if out.len() >= jit::MAX_SUPERBLOCK_BLOCKS {
                break;
            }
            if (blk_pc & 3) != 0 || (blk_pc >> 12) != start_vpn {
                continue;
            }
            let mut ops = Vec::with_capacity(16);
            let mut cur_pc = blk_pc;
            let mut succs: [Option<u64>; 2] = [None, None];
            while ops.len() < jit::MAX_BLOCK_INSNS && (cur_pc >> 12) == start_vpn {
                let word = unsafe { host_load(host_page.add((cur_pc & 0xfff) as usize), 4) } as u32;
                let d = dcache::decode(word);
                if !jit::is_jittable_op(&d) {
                    break;
                }
                let term = jit::is_terminator(d.op);
                ops.push(d);
                if term {
                    match d.op {
                        dcache::Op::B => {
                            succs[0] = Some(cur_pc.wrapping_add(d.imm));
                        }
                        dcache::Op::BCond | dcache::Op::Cbz | dcache::Op::Tbz => {
                            succs[0] = Some(cur_pc.wrapping_add(d.imm));
                            succs[1] = Some(cur_pc.wrapping_add(4));
                        }
                        _ => {}
                    }
                    break;
                }
                cur_pc = cur_pc.wrapping_add(4);
            }
            if ops.is_empty() {
                continue;
            }
            out.push(jit::Arm64RegionBlock { pc: blk_pc, ops });
            for s in succs.into_iter().flatten() {
                if (s >> 12) == start_vpn
                    && seen.len() < jit::MAX_SUPERBLOCK_BLOCKS
                    && seen.insert(s)
                {
                    queue.push_back(s);
                }
            }
        }
        out
    }
}

#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
pub(crate) unsafe extern "C" fn arm64_jit_refill_read(
    machine_ptr: *mut core::ffi::c_void,
    va: u64,
) -> *const u8 {
    let m = unsafe { &mut *(machine_ptr as *mut Arm64Machine) };
    let el = m.el;
    let pa = match m.translate(va, Acc::Read, el) {
        Ok(p) => p,
        Err(_) => {
            m.mem.missing = None;
            return core::ptr::null();
        }
    };
    let page_pa = pa & !0xfff;
    if !m.mem.in_ram(page_pa, 0x1000) {
        return core::ptr::null();
    }
    let ptr = match m.mem.subpage_ptr_read(page_pa) {
        Some(p) => p,
        None => {
            if m.mem.paged() {
                if m.mem.read_u8(page_pa).is_err() {
                    m.mem.missing = None;
                    return core::ptr::null();
                }
                match m.mem.subpage_ptr_read(page_pa) {
                    Some(p) => p,
                    None => return core::ptr::null(),
                }
            } else {
                return core::ptr::null();
            }
        }
    };
    let tag = m.fast_tag();
    if m.mmu_on() {
        let tva = m.tbi_strip(va);
        let vpn = tva >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        let epoch = m.mem.write_epoch;
        let e = &mut m.tlb[slot];
        if e.vpn == vpn && e.gen == m.tlb_gen {
            e.rd = ptr;
            e.rd_epoch = epoch;
            if tva == va {
                m.fast_tlb_read[slot] = FastTlbEntry {
                    vpn,
                    tag,
                    host_ptr: ptr as *mut u8,
                    _pad: 0,
                };
            }
        }
    } else {
        let vpn = va >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        m.fast_tlb_read[slot] = FastTlbEntry {
            vpn,
            tag,
            host_ptr: ptr as *mut u8,
            _pad: 0,
        };
    }
    ptr
}

#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
pub(crate) unsafe extern "C" fn arm64_jit_refill_write(
    machine_ptr: *mut core::ffi::c_void,
    va: u64,
) -> *mut u8 {
    let m = unsafe { &mut *(machine_ptr as *mut Arm64Machine) };
    let el = m.el;
    let pa = match m.translate(va, Acc::Write, el) {
        Ok(p) => p,
        Err(_) => {
            m.mem.missing = None;
            return core::ptr::null_mut();
        }
    };
    let page_pa = pa & !0xfff;
    if !m.mem.in_ram(page_pa, 0x1000) || m.is_exec_page(page_pa) {
        return core::ptr::null_mut();
    }
    let Some(ptr) = m.mem.subpage_ptr_write(page_pa) else {
        m.mem.missing = None;
        return core::ptr::null_mut();
    };
    let tag = m.fast_tag();
    if m.mmu_on() {
        let tva = m.tbi_strip(va);
        let vpn = tva >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        let epoch = m.mem.write_epoch;
        let e = &mut m.tlb[slot];
        if e.vpn == vpn && e.gen == m.tlb_gen {
            e.wr = ptr;
            e.wr_epoch = epoch;
            e.rd = ptr;
            e.rd_epoch = epoch;
            if tva == va {
                let fe = FastTlbEntry { vpn, tag, host_ptr: ptr, _pad: 0 };
                m.fast_tlb_write[slot] = fe;
                m.fast_tlb_read[slot] = fe;
            }
        }
    } else {
        let vpn = va >> 12;
        let slot = (vpn as usize) & (TLB_SIZE - 1);
        let fe = FastTlbEntry { vpn, tag, host_ptr: ptr, _pad: 0 };
        m.fast_tlb_write[slot] = fe;
        m.fast_tlb_read[slot] = fe;
    }
    ptr
}

#[inline(always)]
fn perm_bit(acc: Acc, el: u8) -> u8 {
    let base = match acc {
        Acc::Read => P_R1,
        Acc::Write => P_W1,
        Acc::Exec => P_X1,
    };
    if el == 0 { base << 3 } else { base }
}

#[inline]
fn fault(va: u64, acc: Acc, fsc: u32) -> Exc {
    match acc {
        Acc::Exec => Exc::iabt(va, fsc),
        Acc::Write => Exc::dabt(va, fsc, true),
        Acc::Read => Exc::dabt(va, fsc, false),
    }
}

#[cfg(test)]
mod tests;
