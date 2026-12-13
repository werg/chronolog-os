//! Deterministic RISC-V CPU core supporting both:
//! - `GuestProfile::Rv64gcLp64d` (RV64IMACFD + Zicsr + Zifencei + M/S/U + Sv39 MMU)
//! - `GuestProfile::Rv32imaSoft` (RV32IMA + Zicsr + M/S/U micro-profile)

use crate::bb_cache::{decode_rv64_op, DecodedBlock, OpKind, BB_CACHE_SIZE, MAX_BLOCK_OPS};
use crate::devices::{
    Clint, Plic, Uart16550, Virtio9pMailbox, VmGenIdAndRng,
    CLINT_BASE, IRQ_UART, IRQ_VIRTIO_9P, IRQ_VMGENID, PLIC_BASE,
    TEST_FINISHER_BASE, UART_BASE, VIRTIO_9P_BASE, VMGENID_BASE,
};
use crate::fp::{
    self, canon_f32, canon_f64, is_snan_f32, is_snan_f64, resolve_rm, unbox_f32_bits,
    CANONICAL_F32_NAN, CANONICAL_F64_NAN, FFLAG_NV,
};
use crate::memory::{PagedMemory, RAM_BASE};
use crate::virtio::{
    VirtioMmio9p, VirtioMmioConsole, VirtioMmioGpu, VirtioMmioRng, VirtioMmioVsock,
    IRQ_VIRTIO_MMIO_9P, IRQ_VIRTIO_MMIO_CONSOLE, IRQ_VIRTIO_MMIO_GPU, IRQ_VIRTIO_MMIO_RNG,
    IRQ_VIRTIO_MMIO_VSOCK, VIRTIO_MMIO_9P_BASE, VIRTIO_MMIO_CONSOLE_BASE, VIRTIO_MMIO_GPU_BASE,
    VIRTIO_MMIO_RNG_BASE, VIRTIO_MMIO_VSOCK_BASE,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum GuestProfile {
    Rv64gcLp64d = 1,
    Rv32imaSoft = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PrivMode {
    User = 0,
    Supervisor = 1,
    Machine = 3,
}

impl PrivMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => PrivMode::User,
            1 => PrivMode::Supervisor,
            _ => PrivMode::Machine,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopReason {
    CycleBudgetExhausted,
    /// Guest executed WFI; host scheduler may sleep until `wake_at_mtime` (when `Some`).
    WfiWait { wake_at_mtime: Option<u64> },
    /// Guest submitted a 9P2000.L request in RAM (`req_addr..req_addr+req_len`).
    Virtio9pRequest { req_addr: u64, req_len: u32, resp_addr: u64 },
    /// Linux guest submitted a standard VirtIO-MMIO v2 `virtio-9p` split-virtqueue request.
    VirtioMmio9p { req_len: u32 },
    /// Linux guest transmitted one or more `virtio-vsock` packets for the host `VsockHostMux`.
    VirtioMmioVsock { pending_tx: u32 },
    /// Clean poweroff via SiFive test finisher or EBREAK halt.
    Halted { exit_code: i32 },
    /// Unhandled fatal trap.
    FatalTrap { cause: u64, tval: u64, pc: u64 },
    /// An instruction needed a RAM page the host does not hold yet (`PagedMemory::missing`). It did
    /// not happen: the machine is exactly as before it, its counters included, so the host fetches
    /// the page and `resume`s, and the run is the one an uninterrupted step would have made.
    PageMissing { page: u32 },
}

#[derive(Clone, Copy, Debug)]
enum AccessKind {
    Fetch,
    Load,
    Store,
}

// Standard RISC-V CSR addresses
const CSR_FFLAGS: u16 = 0x001;
const CSR_FRM: u16 = 0x002;
const CSR_FCSR: u16 = 0x003;
const CSR_SSTATUS: u16 = 0x100;
const CSR_SIE: u16 = 0x104;
const CSR_STVEC: u16 = 0x105;
const CSR_SCOUNTEREN: u16 = 0x106;
const CSR_SENVCFG: u16 = 0x10a;
const CSR_SSCRATCH: u16 = 0x140;
const CSR_SEPC: u16 = 0x141;
const CSR_SCAUSE: u16 = 0x142;
const CSR_STVAL: u16 = 0x143;
const CSR_SIP: u16 = 0x144;
const CSR_STIMECMP: u16 = 0x14d;
const CSR_SATP: u16 = 0x180;
const CSR_MSTATUS: u16 = 0x300;
const CSR_MISA: u16 = 0x301;
const CSR_MEDELEG: u16 = 0x302;
const CSR_MIDELEG: u16 = 0x303;
const CSR_MIE: u16 = 0x304;
const CSR_MTVEC: u16 = 0x305;
const CSR_MCOUNTEREN: u16 = 0x306;
const CSR_MENVCFG: u16 = 0x30a;
const CSR_MCOUNTINHIBIT: u16 = 0x320;
const CSR_MSCRATCH: u16 = 0x340;
const CSR_MEPC: u16 = 0x341;
const CSR_MCAUSE: u16 = 0x342;
const CSR_MTVAL: u16 = 0x343;
const CSR_MIP: u16 = 0x344;
const CSR_MCYCLE: u16 = 0xb00;
const CSR_MINSTRET: u16 = 0xb02;
const CSR_CYCLE: u16 = 0xc00;
const CSR_TIME: u16 = 0xc01;
const CSR_INSTRET: u16 = 0xc02;
const CSR_MVENDORID: u16 = 0xf11;
const CSR_MARCHID: u16 = 0xf12;
const CSR_MIMPID: u16 = 0xf13;
const CSR_MHARTID: u16 = 0xf14;
const CSR_MCONFIGPTR: u16 = 0xf15;

pub(crate) const TLB_SIZE: usize = 1024;

/// 32-byte power-of-2 fast-path TLB slot (2 entries per 64-byte cache line; shift `<< 5`, zero multiply!).
/// One single 64-bit `tag` comparison checks `sv39_fast`, `tlb_gen`, `mode`, `perms`, `write_epoch`,
/// `!is_exec_page`, and non-null `host_ptr` ALL AT ONCE!
#[derive(Clone, Copy, Debug)]
#[repr(C)]
pub(crate) struct FastTlbEntry {
    pub(crate) vpn: u64,
    pub(crate) tag: u64,
    pub(crate) host_ptr: *mut u8,
    pub(crate) _pad: u64,
}

impl Default for FastTlbEntry {
    fn default() -> Self {
        Self {
            vpn: 0,
            tag: 0,
            host_ptr: core::ptr::null_mut(),
            _pad: 0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
#[repr(C)]
pub(crate) struct TlbEntry {
    pub(crate) vpn: u64,
    pub(crate) ppn: u64,
    pub(crate) gen: u32,
    pub(crate) write_epoch: u32,
    pub(crate) mode: u8,
    /// Bit 0: fetch, Bit 1: load, Bit 2: store
    pub(crate) perms: u8,
    pub(crate) host_read_ptr: *const u8,
    pub(crate) host_write_ptr: *mut u8,
}

impl Default for TlbEntry {
    fn default() -> Self {
        Self {
            vpn: 0,
            ppn: 0,
            gen: 0,
            write_epoch: 0,
            mode: 0,
            perms: 0,
            host_read_ptr: core::ptr::null(),
            host_write_ptr: core::ptr::null_mut(),
        }
    }
}

const SSTATUS_MASK: u64 = 0x0000_0003_000d_e122;
const SIP_MASK: u64 = 0x222;

#[inline]
fn sext(val: u64, bits: u32) -> u64 {
    let shift = 64 - bits;
    ((val << shift) as i64 >> shift) as u64
}

#[derive(Debug)]
pub struct RiscvMachine {
    pub profile: GuestProfile,
    pub x: [u64; 32],
    pub f: [u64; 32],
    pub pc: u64,
    pub mode: PrivMode,
    pub fcsr: u32,
    pub mstatus: u64,
    pub medeleg: u64,
    pub mideleg: u64,
    pub mie: u64,
    pub mtvec: u64,
    pub mscratch: u64,
    pub mepc: u64,
    pub mcause: u64,
    pub mtval: u64,
    pub mip: u64,
    pub stvec: u64,
    pub sscratch: u64,
    pub sepc: u64,
    pub scause: u64,
    pub stval: u64,
    pub satp: u64,
    pub mcounteren: u64,
    pub scounteren: u64,
    pub menvcfg: u64,
    pub senvcfg: u64,
    pub mcountinhibit: u64,
    pub stimecmp: u64,
    pub pmpcfg: [u64; 4],
    pub pmpaddr: [u64; 16],
    pub mcycle: u64,
    pub minstret: u64,
    pub reservation: Option<u64>,
    pub halted: Option<i32>,
    pub wfi: bool,
    tlb: Box<[TlbEntry; TLB_SIZE]>,
    fast_tlb_read: Box<[FastTlbEntry; TLB_SIZE]>,
    fast_tlb_write: Box<[FastTlbEntry; TLB_SIZE]>,
    tlb_gen: u32,
    bb_cache: Box<[DecodedBlock; BB_CACHE_SIZE]>,
    bb_gen: u32,
    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
    jit: Option<crate::jit::JitEngine>,
    exec_page_bits: Vec<u64>,
    last_mem_replace_epoch: u32,
    icache_vpn: u64,
    icache_paddr_base: u64,
    icache_gen: u32,
    icache_mode: u8,
    icache_satp: u64,
    irq_check_needed: bool,
    need_stop_check: bool,
    next_timer_mtime: u64,
    pub mem: PagedMemory,
    pub clint: Clint,
    pub plic: Plic,
    pub uart: Uart16550,
    pub virtio9p: Virtio9pMailbox,
    pub virtio_mmio_9p: VirtioMmio9p,
    pub virtio_mmio_rng: VirtioMmioRng,
    pub virtio_mmio_gpu: VirtioMmioGpu,
    pub virtio_mmio_console: VirtioMmioConsole,
    pub virtio_mmio_vsock: VirtioMmioVsock,
    pub vmgenid: VmGenIdAndRng,
}

impl RiscvMachine {
    pub fn new(profile: GuestProfile, ram_size: u64, vmgenid: [u8; 16], rng_seed: u64) -> Self {
        Self {
            profile,
            x: [0; 32],
            f: [0; 32],
            pc: RAM_BASE,
            mode: PrivMode::Machine,
            fcsr: 0,
            mstatus: match profile {
                GuestProfile::Rv64gcLp64d => (2u64 << 34) | (2u64 << 32) | (1u64 << 13), // SXL=64, UXL=64, FS=Initial
                GuestProfile::Rv32imaSoft => 0,
            },
            medeleg: 0,
            mideleg: 0,
            mie: 0,
            mtvec: 0,
            mscratch: 0,
            mepc: 0,
            mcause: 0,
            mtval: 0,
            mip: 0,
            stvec: 0,
            sscratch: 0,
            sepc: 0,
            scause: 0,
            stval: 0,
            satp: 0,
            mcounteren: 0,
            scounteren: 0,
            menvcfg: 0,
            senvcfg: 0,
            mcountinhibit: 0,
            stimecmp: u64::MAX,
            pmpcfg: [0; 4],
            pmpaddr: [0; 16],
            mcycle: 0,
            minstret: 0,
            reservation: None,
            halted: None,
            wfi: false,
            tlb: Box::new([TlbEntry::default(); TLB_SIZE]),
            fast_tlb_read: Box::new([FastTlbEntry::default(); TLB_SIZE]),
            fast_tlb_write: Box::new([FastTlbEntry::default(); TLB_SIZE]),
            tlb_gen: 1,
            bb_cache: vec![DecodedBlock::default(); BB_CACHE_SIZE].into_boxed_slice().try_into().unwrap(),
            bb_gen: 1,
            #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
            jit: None,
            exec_page_bits: vec![0u64; (((ram_size + 4095) / 4096 + 63) / 64) as usize],
            last_mem_replace_epoch: 1,
            icache_vpn: u64::MAX,
            icache_paddr_base: 0,
            icache_gen: 0,
            icache_mode: 0xff,
            icache_satp: u64::MAX,
            irq_check_needed: true,
            need_stop_check: false,
            next_timer_mtime: u64::MAX,
            mem: PagedMemory::new(ram_size),
            clint: Clint::new(),
            plic: Plic::new(),
            uart: Uart16550::new(),
            virtio9p: Virtio9pMailbox::new(),
            virtio_mmio_9p: VirtioMmio9p::new("chronolog"),
            virtio_mmio_rng: VirtioMmioRng::new(),
            virtio_mmio_gpu: VirtioMmioGpu::new(1024, 768),
            virtio_mmio_console: VirtioMmioConsole::new(96, 28),
            virtio_mmio_vsock: VirtioMmioVsock::new(3),
            vmgenid: VmGenIdAndRng::new(vmgenid, rng_seed),
        }
    }

    #[inline]
    fn is_rv32(&self) -> bool {
        self.profile == GuestProfile::Rv32imaSoft
    }

    #[inline]
    fn write_x(&mut self, rd: usize, val: u64) {
        if rd != 0 {
            self.x[rd] = if self.is_rv32() { sext(val, 32) } else { val };
        }
    }

    /// Inject fresh `vmgenid` + deterministic RNG seed on fork activation and raise `IRQ_VMGENID`.
    pub fn activate_fork(&mut self, new_vmgenid: [u8; 16], new_rng_seed: u64) {
        self.vmgenid.activate_fork(new_vmgenid, new_rng_seed);
        self.plic.raise(IRQ_VMGENID);
        self.wfi = false;
        self.irq_check_needed = true;
    }

    /// Advance logical CLINT `mtime` (e.g. when waking from a durable `WFI` sleep).
    pub fn advance_mtime_to(&mut self, target_mtime: u64) {
        if target_mtime > self.clint.mtime {
            self.clint.mtime = target_mtime;
        }
        if self.clint.timer_pending() {
            self.wfi = false;
        }
    }

    /// Complete a pending `Virtio9pRequest` after host `virtio-9p` bridge processes it.
    pub fn complete_virtio_9p(&mut self, resp_bytes: &[u8]) -> Result<(), ()> {
        self.mem.load_bytes(self.virtio9p.resp_addr, resp_bytes)?;
        self.virtio9p.resp_len = resp_bytes.len() as u32;
        self.virtio9p.status = 2; // DONE
        self.virtio9p.pending_request = false;
        self.plic.raise(IRQ_VIRTIO_9P);
        self.wfi = false;
        Ok(())
    }

    /// Complete a pending standard VirtIO-MMIO v2 `virtio-9p` request with host reply bytes.
    pub fn complete_virtio_mmio_9p(&mut self, resp_bytes: &[u8]) -> Result<(), ()> {
        // A missing page (`mem.missing`) fails it before anything changed: complete again once held
        if self.mem.paged() {
            self.virtio_mmio_9p.probe_complete(&mut self.mem, resp_bytes.len());
            if self.mem.missing.is_some() {
                return Err(());
            }
        }
        if self.virtio_mmio_9p.complete(&mut self.mem, resp_bytes) {
            self.plic.raise(IRQ_VIRTIO_MMIO_9P);
            self.wfi = false;
            Ok(())
        } else {
            Err(())
        }
    }

    /// Push console stdin bytes into UART RX FIFO and raise `IRQ_UART`.
    pub fn push_uart_input(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.uart.push_input(bytes);
            if self.uart.irq_pending() {
                self.plic.raise(IRQ_UART);
            }
            self.wfi = false;
        }
    }

    /// Drain UART TX bytes produced since last drain.
    pub fn drain_uart_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.uart.tx)
    }

    /// Push input bytes into `virtio-console` (`hvc0`) receiveq and raise IRQ 4.
    pub fn push_console_input(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            // A missing page (`mem.missing`) refuses the input before anything changed
            if self.mem.paged() {
                self.virtio_mmio_console.probe_deliver_rx(&mut self.mem, bytes.len());
                if self.mem.missing.is_some() {
                    return;
                }
            }
            self.virtio_mmio_console.push_rx(bytes);
            if self.virtio_mmio_console.deliver_rx(&mut self.mem) {
                self.plic.raise(IRQ_VIRTIO_MMIO_CONSOLE);
                self.irq_check_needed = true;
            }
            self.wfi = false;
        }
    }

    /// Resize `virtio-console` (`hvc0`) geometry and raise config-change IRQ (`SIGWINCH`!).
    pub fn resize_console(&mut self, cols: u16, rows: u16) {
        self.virtio_mmio_console.resize(cols, rows);
        self.plic.raise(IRQ_VIRTIO_MMIO_CONSOLE);
        self.wfi = false;
        self.irq_check_needed = true;
    }

    /// Drain `virtio-console` (`hvc0`) TX bytes produced since last drain.
    pub fn drain_console_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.virtio_mmio_console.tx_buf)
    }

    /// Deliver one host -> guest `virtio-vsock` packet into `rxq` and raise IRQ 5.
    pub fn push_vsock_rx(&mut self, packet: Vec<u8>) {
        // A missing page (`mem.missing`) refuses the packet before anything changed
        if self.mem.paged() {
            self.virtio_mmio_vsock.probe_deliver_rx(&mut self.mem, Some(&packet));
            if self.mem.missing.is_some() {
                return;
            }
        }
        self.virtio_mmio_vsock.push_rx_packet(packet);
        if self.virtio_mmio_vsock.deliver_rx(&mut self.mem) {
            self.plic.raise(IRQ_VIRTIO_MMIO_VSOCK);
            self.irq_check_needed = true;
        }
        self.wfi = false;
    }

    /// Drain all queued guest -> host `virtio-vsock` TX packets.
    pub fn drain_vsock_tx(&mut self) -> Vec<Vec<u8>> {
        self.virtio_mmio_vsock.tx_packets.drain(..).collect()
    }

    #[inline]
    pub fn flush_tlb(&mut self) {
        self.tlb_gen = self.tlb_gen.wrapping_add(1);
        self.icache_gen = 0;
        if self.tlb_gen == 0 {
            self.tlb.fill(TlbEntry::default());
            self.fast_tlb_read.fill(FastTlbEntry::default());
            self.fast_tlb_write.fill(FastTlbEntry::default());
            self.tlb_gen = 1;
        }
        self.invalidate_bb_cache();
    }

    #[inline(always)]
    fn tlb_mode_bits(&self, eff_mode: PrivMode) -> u8 {
        (eff_mode as u8) | ((((self.mstatus >> 18) & 3) as u8) << 2)
    }

    #[inline(always)]
    fn fast_read_tag(&self) -> u64 {
        if ((self.satp >> 60) & 0xf) == 8 && self.mode != PrivMode::Machine && ((self.mstatus >> 17) & 1) == 0 {
            ((self.tlb_gen as u64) << 8) | (self.tlb_mode_bits(self.mode) as u64)
        } else {
            0
        }
    }

    #[inline(always)]
    fn fast_write_tag(&self) -> u64 {
        if ((self.satp >> 60) & 0xf) == 8 && self.mode != PrivMode::Machine && ((self.mstatus >> 17) & 1) == 0 {
            ((self.mem.write_epoch as u64) << 32)
                | ((self.tlb_gen as u64) << 8)
                | (self.tlb_mode_bits(self.mode) as u64)
        } else {
            0
        }
    }

    #[inline]
    pub fn invalidate_bb_cache(&mut self) {
        self.bb_gen = self.bb_gen.wrapping_add(1);
        if self.bb_gen == 0 {
            for b in self.bb_cache.iter_mut() {
                b.gen = 0;
            }
            self.bb_gen = 1;
        }
    }

    /// Full code-modification invalidation (actual store to an exec page or `FENCE.I`):
    /// clears BOTH `bb_cache`, `exec_page_bits`, AND persistent physical-address JIT lookups.
    #[inline]
    pub fn invalidate_code_and_jit(&mut self) {
        self.invalidate_bb_cache();
        self.exec_page_bits.fill(0);
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        if let Some(ref mut j) = self.jit {
            j.invalidate_code();
        }
    }

    #[inline(always)]
    fn mark_exec_page(&mut self, paddr: u64) {
        if paddr >= RAM_BASE {
            let pfn = ((paddr - RAM_BASE) >> 12) as usize;
            let word = pfn >> 6;
            if word < self.exec_page_bits.len() {
                let mask = 1u64 << (pfn & 63);
                if (self.exec_page_bits[word] & mask) == 0 {
                    self.exec_page_bits[word] |= mask;
                    // Invalidate cached write-TLB pointers ONLY (via write_epoch) so no store
                    // can silently bypass SMC invalidation, while keeping read-TLB, tlb, and icache warm!
                    self.mem.write_epoch = self.mem.write_epoch.wrapping_add(1);
                }
            }
        }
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

    /// Translate virtual address through Sv39 3-level page table with 256-entry Software TLB.
    fn translate(&mut self, vaddr: u64, kind: AccessKind) -> Result<u64, (u64, u64)> {
        if self.is_rv32() {
            return Ok(vaddr & 0xffff_ffff);
        }
        let satp_mode = (self.satp >> 60) & 0xf;
        let eff_mode = if matches!(kind, AccessKind::Load | AccessKind::Store) && ((self.mstatus >> 17) & 1) != 0 {
            PrivMode::from_u8(((self.mstatus >> 11) & 3) as u8)
        } else {
            self.mode
        };
        if eff_mode == PrivMode::Machine || satp_mode == 0 {
            return Ok(vaddr);
        }
        let pf_cause = match kind {
            AccessKind::Fetch => 12u64,
            AccessKind::Load => 13u64,
            AccessKind::Store => 15u64,
        };
        if satp_mode != 8 {
            return Err((pf_cause, vaddr));
        }

        // Fast-path Software TLB lookup
        let vpn_full = vaddr >> 12;
        let mode_bits = self.tlb_mode_bits(eff_mode);
        let perm_bit: u8 = match kind {
            AccessKind::Fetch => 1,
            AccessKind::Load => 2,
            AccessKind::Store => 4,
        };
        let slot = (vpn_full as usize) & (TLB_SIZE - 1);
        let ent = self.tlb[slot];
        if ent.gen == self.tlb_gen && ent.vpn == vpn_full && ent.mode == mode_bits && (ent.perms & perm_bit) != 0 {
            return Ok((ent.ppn << 12) | (vaddr & 0xfff));
        }

        // Sv39 canonical check: bits 63..39 must equal bit 38
        let sign_ext = ((vaddr as i64) << 25 >> 25) as u64;
        if sign_ext != vaddr {
            return Err((pf_cause, vaddr));
        }
        let mut a = (self.satp & 0x0000_0fff_ffff_ffff) << 12;
        let vpn = [
            (vaddr >> 12) & 0x1ff,
            (vaddr >> 21) & 0x1ff,
            (vaddr >> 30) & 0x1ff,
        ];
        let mxr = ((self.mstatus >> 19) & 1) != 0;
        let sum = ((self.mstatus >> 18) & 1) != 0;

        for level in (0..=2).rev() {
            let pte_addr = a + vpn[level] * 8;
            let pte = self.mem.read_u64(pte_addr).map_err(|_| (pf_cause, vaddr))?;
            let v = (pte & 1) != 0;
            let r = (pte & 2) != 0;
            let w = (pte & 4) != 0;
            let x = (pte & 8) != 0;
            if !v || (!r && w) {
                return Err((pf_cause, vaddr));
            }
            if r || x {
                // Leaf PTE
                let u = (pte & 16) != 0;
                if eff_mode == PrivMode::User && !u {
                    return Err((pf_cause, vaddr));
                }
                if eff_mode == PrivMode::Supervisor && u && !sum {
                    return Err((pf_cause, vaddr));
                }
                match kind {
                    AccessKind::Fetch => if !x { return Err((pf_cause, vaddr)); },
                    AccessKind::Load => if !r && !(mxr && x) { return Err((pf_cause, vaddr)); },
                    AccessKind::Store => if !w { return Err((pf_cause, vaddr)); },
                }
                // Superpage alignment check
                let ppn_all = (pte >> 10) & 0x0000_0fff_ffff_ffff;
                if level > 0 && (ppn_all & ((1u64 << (level * 9)) - 1)) != 0 {
                    return Err((pf_cause, vaddr));
                }
                // Update A/D bits deterministically
                let need_a = (pte & 64) == 0;
                let need_d = matches!(kind, AccessKind::Store) && (pte & 128) == 0;
                let mut cur_pte = pte;
                if need_a || need_d {
                    cur_pte |= 64;
                    if matches!(kind, AccessKind::Store) {
                        cur_pte |= 128;
                    }
                    let _ = self.mem.write_u64(pte_addr, cur_pte);
                }
                let page_mask = (1u64 << (12 + level * 9)) - 1;
                let paddr = ((ppn_all << 12) & !page_mask) | (vaddr & page_mask);
                // Populate TLB entry (only cache store permission once D bit is set!)
                let mut perms = 0u8;
                if x { perms |= 1; }
                if r || (mxr && x) { perms |= 2; }
                if w && (cur_pte & 128) != 0 { perms |= 4; }
                let page_paddr = paddr & !0xfff;
                let host_read_ptr = if (perms & 2) != 0 {
                    self.mem.subpage_ptr_read(page_paddr).unwrap_or(core::ptr::null())
                } else {
                    core::ptr::null()
                };
                let host_write_ptr = if (perms & 4) != 0 && !self.is_exec_page(page_paddr) && matches!(kind, AccessKind::Store) {
                    self.mem.subpage_ptr_write(page_paddr).unwrap_or(core::ptr::null_mut())
                } else {
                    core::ptr::null_mut()
                };
                self.tlb[slot] = TlbEntry {
                    vpn: vpn_full,
                    ppn: paddr >> 12,
                    gen: self.tlb_gen,
                    write_epoch: self.mem.write_epoch,
                    mode: mode_bits,
                    perms,
                    host_read_ptr,
                    host_write_ptr,
                };
                if !host_read_ptr.is_null() {
                    self.fast_tlb_read[slot] = FastTlbEntry {
                        vpn: vpn_full,
                        tag: ((self.tlb_gen as u64) << 8) | (mode_bits as u64),
                        host_ptr: host_read_ptr as *mut u8,
                        _pad: 0,
                    };
                }
                if !host_write_ptr.is_null() {
                    self.fast_tlb_write[slot] = FastTlbEntry {
                        vpn: vpn_full,
                        tag: ((self.mem.write_epoch as u64) << 32) | ((self.tlb_gen as u64) << 8) | (mode_bits as u64),
                        host_ptr: host_write_ptr,
                        _pad: 0,
                    };
                }
                return Ok(paddr);
            }
            a = ((pte >> 10) & 0x0000_0fff_ffff_ffff) << 12;
        }
        Err((pf_cause, vaddr))
    }

    #[inline(always)]
    fn bus_read(&mut self, paddr: u64, size: usize) -> Result<u64, ()> {
        if self.mem.in_ram(paddr, size as u64) {
            return match size {
                1 => self.mem.read_u8(paddr).map(|v| v as u64),
                2 => self.mem.read_u16(paddr).map(|v| v as u64),
                4 => self.mem.read_u32(paddr).map(|v| v as u64),
                8 => self.mem.read_u64(paddr),
                _ => Err(()),
            };
        }
        self.bus_read_mmio(paddr, size)
    }

    #[cold]
    fn bus_read_mmio(&mut self, paddr: u64, size: usize) -> Result<u64, ()> {
        if paddr >= CLINT_BASE && paddr < CLINT_BASE + 0x10000 {
            return Ok(self.clint.read(paddr - CLINT_BASE));
        }
        if paddr >= PLIC_BASE && paddr < PLIC_BASE + 0x400000 {
            self.irq_check_needed = true;
            return Ok(self.plic.read(paddr - PLIC_BASE) as u64);
        }
        if paddr >= UART_BASE && paddr < UART_BASE + 0x100 {
            let v = self.uart.read(paddr - UART_BASE) as u64;
            if self.uart.irq_pending() {
                self.plic.raise(IRQ_UART);
            }
            self.irq_check_needed = true;
            return Ok(v);
        }
        if paddr >= VIRTIO_MMIO_9P_BASE && paddr < VIRTIO_MMIO_9P_BASE + 0x1000 {
            return Ok(self.virtio_mmio_9p.transport.read(paddr - VIRTIO_MMIO_9P_BASE, size));
        }
        if paddr >= VIRTIO_MMIO_RNG_BASE && paddr < VIRTIO_MMIO_RNG_BASE + 0x1000 {
            return Ok(self.virtio_mmio_rng.transport.read(paddr - VIRTIO_MMIO_RNG_BASE, size));
        }
        if paddr >= VIRTIO_MMIO_GPU_BASE && paddr < VIRTIO_MMIO_GPU_BASE + 0x1000 {
            return Ok(self.virtio_mmio_gpu.transport.read(paddr - VIRTIO_MMIO_GPU_BASE, size));
        }
        if paddr >= VIRTIO_MMIO_CONSOLE_BASE && paddr < VIRTIO_MMIO_CONSOLE_BASE + 0x1000 {
            return Ok(self.virtio_mmio_console.transport.read(paddr - VIRTIO_MMIO_CONSOLE_BASE, size));
        }
        if paddr >= VIRTIO_MMIO_VSOCK_BASE && paddr < VIRTIO_MMIO_VSOCK_BASE + 0x1000 {
            return Ok(self.virtio_mmio_vsock.transport.read(paddr - VIRTIO_MMIO_VSOCK_BASE, size));
        }
        if paddr >= VIRTIO_9P_BASE && paddr < VIRTIO_9P_BASE + 0x1000 {
            return Ok(self.virtio9p.read_u64(paddr - VIRTIO_9P_BASE));
        }
        if paddr >= VMGENID_BASE && paddr < VMGENID_BASE + 0x100 {
            return Ok(self.vmgenid.read_u64(paddr - VMGENID_BASE));
        }
        Err(())
    }

    #[inline(always)]
    fn bus_write(&mut self, paddr: u64, size: usize, val: u64) -> Result<(), ()> {
        if self.mem.in_ram(paddr, size as u64) {
            if self.is_exec_page(paddr) {
                self.invalidate_code_and_jit();
            }
            return match size {
                1 => self.mem.write_u8(paddr, val as u8),
                2 => self.mem.write_u16(paddr, val as u16),
                4 => self.mem.write_u32(paddr, val as u32),
                8 => self.mem.write_u64(paddr, val),
                _ => Err(()),
            };
        }
        self.bus_write_mmio(paddr, size, val)
    }

    #[cold]
    fn bus_write_mmio(&mut self, paddr: u64, size: usize, val: u64) -> Result<(), ()> {
        self.irq_check_needed = true;
        if paddr == TEST_FINISHER_BASE {
            let code = (val & 0xffff) as u32;
            if code == 0x5555 {
                self.halted = Some(0);
                self.need_stop_check = true;
                return Ok(());
            } else if code == 0x3333 {
                self.halted = Some(((val >> 16) as u16) as i32);
                self.need_stop_check = true;
                return Ok(());
            }
            return Ok(());
        }
        if paddr >= CLINT_BASE && paddr < CLINT_BASE + 0x10000 {
            self.clint.write(paddr - CLINT_BASE, val, size);
            self.next_timer_mtime = self.clint.mtimecmp.min(self.stimecmp);
            return Ok(());
        }
        if paddr >= PLIC_BASE && paddr < PLIC_BASE + 0x400000 {
            self.plic.write(paddr - PLIC_BASE, val as u32);
            return Ok(());
        }
        if paddr >= UART_BASE && paddr < UART_BASE + 0x100 {
            self.uart.write(paddr - UART_BASE, val as u8);
            if self.uart.irq_pending() {
                self.plic.raise(IRQ_UART);
            }
            return Ok(());
        }
        if paddr >= VIRTIO_MMIO_9P_BASE && paddr < VIRTIO_MMIO_9P_BASE + 0x1000 {
            if self.virtio_mmio_9p.transport.write(paddr - VIRTIO_MMIO_9P_BASE, val).is_some() {
                if self.mem.paged() {
                    self.virtio_mmio_9p.probe_notify(&mut self.mem);
                    if self.mem.missing.is_some() {
                        return Err(());
                    }
                }
                if self.virtio_mmio_9p.notify(&mut self.mem) {
                    self.need_stop_check = true;
                }
            }
            return Ok(());
        }
        if paddr >= VIRTIO_MMIO_RNG_BASE && paddr < VIRTIO_MMIO_RNG_BASE + 0x1000 {
            if self.virtio_mmio_rng.transport.write(paddr - VIRTIO_MMIO_RNG_BASE, val).is_some() {
                if self.mem.paged() {
                    self.virtio_mmio_rng.probe_notify(&mut self.mem);
                    if self.mem.missing.is_some() {
                        return Err(());
                    }
                }
                if self.virtio_mmio_rng.notify(&mut self.mem, &mut self.vmgenid) {
                    self.plic.raise(IRQ_VIRTIO_MMIO_RNG);
                }
            }
            return Ok(());
        }
        if paddr >= VIRTIO_MMIO_GPU_BASE && paddr < VIRTIO_MMIO_GPU_BASE + 0x1000 {
            if let Some(qidx) = self.virtio_mmio_gpu.transport.write(paddr - VIRTIO_MMIO_GPU_BASE, val) {
                if self.virtio_mmio_gpu.notify(&mut self.mem, qidx) {
                    self.plic.raise(IRQ_VIRTIO_MMIO_GPU);
                }
            }
            return Ok(());
        }
        if paddr >= VIRTIO_MMIO_CONSOLE_BASE && paddr < VIRTIO_MMIO_CONSOLE_BASE + 0x1000 {
            if let Some(qidx) = self.virtio_mmio_console.transport.write(paddr - VIRTIO_MMIO_CONSOLE_BASE, val) {
                if self.mem.paged() {
                    self.virtio_mmio_console.probe_notify(&mut self.mem, qidx);
                    if self.mem.missing.is_some() {
                        return Err(());
                    }
                }
                if self.virtio_mmio_console.notify(&mut self.mem, qidx) {
                    self.plic.raise(IRQ_VIRTIO_MMIO_CONSOLE);
                }
            }
            return Ok(());
        }
        if paddr >= VIRTIO_MMIO_VSOCK_BASE && paddr < VIRTIO_MMIO_VSOCK_BASE + 0x1000 {
            if let Some(qidx) = self.virtio_mmio_vsock.transport.write(paddr - VIRTIO_MMIO_VSOCK_BASE, val) {
                if self.mem.paged() {
                    self.virtio_mmio_vsock.probe_notify(&mut self.mem, qidx);
                    if self.mem.missing.is_some() {
                        return Err(());
                    }
                }
                let (raised, got_tx) = self.virtio_mmio_vsock.notify(&mut self.mem, qidx);
                if raised {
                    self.plic.raise(IRQ_VIRTIO_MMIO_VSOCK);
                }
                if got_tx {
                    self.need_stop_check = true;
                }
            }
            return Ok(());
        }
        if paddr >= VIRTIO_9P_BASE && paddr < VIRTIO_9P_BASE + 0x1000 {
            self.virtio9p.write_u64(paddr - VIRTIO_9P_BASE, val);
            if self.virtio9p.pending_request {
                self.need_stop_check = true;
            }
            return Ok(());
        }
        Err(())
    }

    #[inline(always)]
    fn load(&mut self, vaddr: u64, size: usize) -> Result<u64, (u64, u64)> {
        let page_off = (vaddr & 0xfff) as usize;
        if page_off + size <= 0x1000 {
            let rtag = self.fast_read_tag();
            if rtag != 0 {
                let vpn = vaddr >> 12;
                let slot = (vpn as usize) & (TLB_SIZE - 1);
                let ent = self.fast_tlb_read[slot];
                if ent.vpn == vpn && ent.tag == rtag {
                    let ptr = unsafe { (ent.host_ptr as *const u8).add(page_off) };
                    let val = unsafe {
                        match size {
                            1 => *ptr as u64,
                            2 => core::ptr::read_unaligned(ptr as *const u16).to_le() as u64,
                            4 => core::ptr::read_unaligned(ptr as *const u32).to_le() as u64,
                            8 => core::ptr::read_unaligned(ptr as *const u64).to_le(),
                            _ => unreachable!(),
                        }
                    };
                    return Ok(val);
                }
            }
            let paddr = self.translate(vaddr, AccessKind::Load)?;
            let val = self.bus_read(paddr, size).map_err(|_| (5u64, vaddr))?;
            if rtag != 0 {
                let vpn = vaddr >> 12;
                let slot = (vpn as usize) & (TLB_SIZE - 1);
                if self.tlb[slot].gen == self.tlb_gen && self.tlb[slot].vpn == vpn {
                    if let Some(p) = self.mem.subpage_ptr_read(paddr & !0xfff) {
                        self.tlb[slot].host_read_ptr = p;
                        self.fast_tlb_read[slot] = FastTlbEntry {
                            vpn,
                            tag: rtag,
                            host_ptr: p as *mut u8,
                            _pad: 0,
                        };
                    }
                }
            }
            return Ok(val);
        }
        // Cross-4KiB-page unaligned load: translate each byte cleanly
        let mut out = 0u64;
        for i in 0..size {
            let paddr = self.translate(vaddr.wrapping_add(i as u64), AccessKind::Load)?;
            let b = self.bus_read(paddr, 1).map_err(|_| (5u64, vaddr.wrapping_add(i as u64)))?;
            out |= (b & 0xff) << (i * 8);
        }
        Ok(out)
    }

    #[inline(always)]
    fn store(&mut self, vaddr: u64, size: usize, val: u64) -> Result<(), (u64, u64)> {
        let page_off = (vaddr & 0xfff) as usize;
        if page_off + size <= 0x1000 {
            let wtag = self.fast_write_tag();
            if wtag != 0 {
                let vpn = vaddr >> 12;
                let slot = (vpn as usize) & (TLB_SIZE - 1);
                let ent = self.fast_tlb_write[slot];
                if ent.vpn == vpn && ent.tag == wtag {
                    let ptr = unsafe { ent.host_ptr.add(page_off) };
                    unsafe {
                        match size {
                            1 => *ptr = val as u8,
                            2 => core::ptr::write_unaligned(ptr as *mut u16, (val as u16).to_le()),
                            4 => core::ptr::write_unaligned(ptr as *mut u32, (val as u32).to_le()),
                            8 => core::ptr::write_unaligned(ptr as *mut u64, val.to_le()),
                            _ => unreachable!(),
                        }
                    }
                    return Ok(());
                }
            }
            let paddr = self.translate(vaddr, AccessKind::Store)?;
            self.bus_write(paddr, size, val).map_err(|_| (7u64, vaddr))?;
            if wtag != 0 {
                let vpn = vaddr >> 12;
                let slot = (vpn as usize) & (TLB_SIZE - 1);
                let page_paddr = paddr & !0xfff;
                if self.tlb[slot].gen == self.tlb_gen && self.tlb[slot].vpn == vpn && !self.is_exec_page(page_paddr) {
                    if let Some(wp) = self.mem.subpage_ptr_write(page_paddr) {
                        self.tlb[slot].host_write_ptr = wp;
                        self.tlb[slot].host_read_ptr = wp as *const u8;
                        self.tlb[slot].write_epoch = self.mem.write_epoch;
                        let rtag = self.fast_read_tag();
                        let new_wtag = self.fast_write_tag();
                        self.fast_tlb_write[slot] = FastTlbEntry {
                            vpn,
                            tag: new_wtag,
                            host_ptr: wp,
                            _pad: 0,
                        };
                        self.fast_tlb_read[slot] = FastTlbEntry {
                            vpn,
                            tag: rtag,
                            host_ptr: wp,
                            _pad: 0,
                        };
                    }
                }
            }
            return Ok(());
        }
        // Cross-4KiB-page unaligned store: verify both pages before mutating to keep traps atomic
        let mut paddrs = [0u64; 8];
        for i in 0..size {
            paddrs[i] = self.translate(vaddr.wrapping_add(i as u64), AccessKind::Store)?;
        }
        for i in 0..size {
            let byte = (val >> (i * 8)) & 0xff;
            self.bus_write(paddrs[i], 1, byte).map_err(|_| (7u64, vaddr.wrapping_add(i as u64)))?;
        }
        Ok(())
    }

    fn effective_mip(&self) -> u64 {
        let mut ip = self.mip;
        if self.clint.msip != 0 { ip |= 1 << 3; } else { ip &= !(1 << 3); }
        if self.clint.timer_pending() { ip |= 1 << 7; } else { ip &= !(1 << 7); }
        // Sstc extension: when menvcfg.STCE (bit 63) is set, stimecmp drives STIP (bit 5) directly
        if ((self.menvcfg >> 63) & 1) != 0 {
            if self.clint.mtime >= self.stimecmp { ip |= 1 << 5; } else { ip &= !(1 << 5); }
        }
        if self.plic.m_ext_pending() { ip |= 1 << 11; } else { ip &= !(1 << 11); }
        // SEIP is logical OR of software-writable mip.SEIP and PLIC supervisor external interrupt
        if self.plic.s_ext_pending() { ip |= 1 << 9; }
        ip
    }

    fn read_csr(&self, addr: u16) -> Result<u64, ()> {
        let v = match addr {
            CSR_FFLAGS => (self.fcsr & 0x1f) as u64,
            CSR_FRM => ((self.fcsr >> 5) & 0x7) as u64,
            CSR_FCSR => self.fcsr as u64,
            CSR_SSTATUS => self.mstatus & SSTATUS_MASK,
            CSR_SIE => self.mie & self.mideleg,
            CSR_STVEC => self.stvec,
            CSR_SCOUNTEREN => self.scounteren,
            CSR_SENVCFG => self.senvcfg,
            CSR_SSCRATCH => self.sscratch,
            CSR_SEPC => self.sepc,
            CSR_SCAUSE => self.scause,
            CSR_STVAL => self.stval,
            CSR_SIP => self.effective_mip() & self.mideleg,
            CSR_STIMECMP => self.stimecmp,
            CSR_SATP => self.satp,
            CSR_MSTATUS => self.mstatus,
            CSR_MISA => match self.profile {
                // RV64IMAFDC + S + U
                GuestProfile::Rv64gcLp64d => (2u64 << 62) | 0x0014_112d,
                // RV32IMA + S + U
                GuestProfile::Rv32imaSoft => (1u64 << 30) | 0x0014_1101,
            },
            CSR_MEDELEG => self.medeleg,
            CSR_MIDELEG => self.mideleg,
            CSR_MIE => self.mie,
            CSR_MTVEC => self.mtvec,
            CSR_MCOUNTEREN => self.mcounteren,
            CSR_MENVCFG => self.menvcfg,
            CSR_MCOUNTINHIBIT => self.mcountinhibit,
            CSR_MSCRATCH => self.mscratch,
            CSR_MEPC => self.mepc,
            CSR_MCAUSE => self.mcause,
            CSR_MTVAL => self.mtval,
            CSR_MIP => self.effective_mip(),
            0x3a0..=0x3a3 => self.pmpcfg[(addr - 0x3a0) as usize],
            0x3b0..=0x3bf => self.pmpaddr[(addr - 0x3b0) as usize],
            CSR_MCYCLE | CSR_CYCLE => self.mcycle,
            CSR_TIME => self.clint.mtime,
            CSR_MINSTRET | CSR_INSTRET => self.minstret,
            CSR_MVENDORID | CSR_MARCHID | CSR_MIMPID | CSR_MHARTID | CSR_MCONFIGPTR => 0,
            _ => return Err(()),
        };
        Ok(v)
    }

    fn write_csr(&mut self, addr: u16, val: u64) -> Result<(), ()> {
        match addr {
            CSR_FFLAGS => self.fcsr = (self.fcsr & !0x1f) | ((val as u32) & 0x1f),
            CSR_FRM => self.fcsr = (self.fcsr & !0xe0) | (((val as u32) & 0x7) << 5),
            CSR_FCSR => self.fcsr = (val as u32) & 0xff,
            CSR_SSTATUS => {
                // SUM/MXR are encoded directly in TLB mode tags, so toggling them never flushes TLB/bb_cache!
                self.mstatus = (self.mstatus & !SSTATUS_MASK) | (val & SSTATUS_MASK);
            }
            CSR_SIE => self.mie = (self.mie & !self.mideleg) | (val & self.mideleg),
            CSR_STVEC => self.stvec = val,
            CSR_SCOUNTEREN => self.scounteren = val,
            CSR_SENVCFG => self.senvcfg = val,
            CSR_SSCRATCH => self.sscratch = val,
            CSR_SEPC => self.sepc = val & !1,
            CSR_SCAUSE => self.scause = val,
            CSR_STVAL => self.stval = val,
            CSR_SIP => self.mip = (self.mip & !(self.mideleg & SIP_MASK)) | (val & self.mideleg & SIP_MASK),
            CSR_STIMECMP => self.stimecmp = val,
            CSR_SATP => {
                // WARL: accept only Bare (0) and Sv39 (8) so Linux auto-detects Sv39 cleanly!
                let mode = (val >> 60) & 0xf;
                if mode == 0 || mode == 8 {
                    if self.satp != val {
                        self.satp = val;
                        self.flush_tlb();
                    }
                }
            }
            CSR_MSTATUS => {
                // MPRV/SUM/MXR are checked directly via TLB tags & translate(), no TLB flush needed.
                self.mstatus = val;
            }
            CSR_MISA => {}
            CSR_MEDELEG => self.medeleg = val,
            CSR_MIDELEG => self.mideleg = val,
            CSR_MIE => self.mie = val,
            CSR_MTVEC => self.mtvec = val,
            CSR_MCOUNTEREN => self.mcounteren = val,
            CSR_MENVCFG => self.menvcfg = val,
            CSR_MCOUNTINHIBIT => self.mcountinhibit = val,
            CSR_MSCRATCH => self.mscratch = val,
            CSR_MEPC => self.mepc = val & !1,
            CSR_MCAUSE => self.mcause = val,
            CSR_MTVAL => self.mtval = val,
            CSR_MIP => self.mip = (self.mip & !SIP_MASK) | (val & SIP_MASK),
            0x3a0..=0x3a3 => self.pmpcfg[(addr - 0x3a0) as usize] = val,
            0x3b0..=0x3bf => self.pmpaddr[(addr - 0x3b0) as usize] = val,
            CSR_MCYCLE => self.mcycle = val,
            CSR_MINSTRET => self.minstret = val,
            _ => return Err(()),
        }
        self.irq_check_needed = true;
        self.next_timer_mtime = self.clint.mtimecmp.min(self.stimecmp);
        Ok(())
    }

    fn take_trap(&mut self, cause: u64, tval: u64, is_interrupt: bool) {
        // An access that failed on a page the host does not hold yet is no fault of the guest's: the
        // instruction stays unexecuted (pc on it) and the step stops (`StopReason::PageMissing`)
        if !is_interrupt && self.mem.missing.is_some() {
            return;
        }
        let deleg = if is_interrupt {
            self.mode != PrivMode::Machine && ((self.mideleg >> cause) & 1) != 0
        } else {
            self.mode != PrivMode::Machine && ((self.medeleg >> cause) & 1) != 0
        };
        let irq_bit = if self.is_rv32() { 1u64 << 31 } else { 1u64 << 63 };
        let full_cause = if is_interrupt { irq_bit | cause } else { cause };
        if deleg {
            self.sepc = self.pc;
            self.scause = full_cause;
            self.stval = tval;
            let sie = (self.mstatus >> 1) & 1;
            self.mstatus = (self.mstatus & !(1 << 5)) | (sie << 5);
            self.mstatus &= !(1 << 1);
            let spp = if self.mode == PrivMode::Supervisor { 1u64 } else { 0u64 };
            self.mstatus = (self.mstatus & !(1 << 8)) | (spp << 8);
            self.mode = PrivMode::Supervisor;
            let base = self.stvec & !3;
            self.pc = if is_interrupt && (self.stvec & 3) == 1 { base + cause * 4 } else { base };
        } else {
            self.mepc = self.pc;
            self.mcause = full_cause;
            self.mtval = tval;
            let mie = (self.mstatus >> 3) & 1;
            self.mstatus = (self.mstatus & !(1 << 7)) | (mie << 7);
            self.mstatus &= !(1 << 3);
            let mpp = self.mode as u64;
            self.mstatus = (self.mstatus & !(3 << 11)) | (mpp << 11);
            self.mode = PrivMode::Machine;
            let base = self.mtvec & !3;
            self.pc = if is_interrupt && (self.mtvec & 3) == 1 { base + cause * 4 } else { base };
        }
        self.wfi = false;
        self.irq_check_needed = true;
    }

    fn check_interrupts(&mut self) -> bool {
        let pending = self.effective_mip() & self.mie;
        if pending == 0 {
            return false;
        }
        let m_global = self.mode != PrivMode::Machine || ((self.mstatus >> 3) & 1) != 0;
        let s_global = match self.mode {
            PrivMode::Machine => false,
            PrivMode::Supervisor => ((self.mstatus >> 1) & 1) != 0,
            PrivMode::User => true,
        };
        // Standard RISC-V interrupt priority order: MEI(11), MSI(3), MTI(7), SEI(9), SSI(1), STI(5)
        for &bit in &[11u64, 3, 7, 9, 1, 5] {
            if (pending & (1 << bit)) != 0 {
                let delegated = ((self.mideleg >> bit) & 1) != 0;
                if !delegated && m_global {
                    self.take_trap(bit, 0, true);
                    return true;
                }
                if delegated && s_global {
                    self.take_trap(bit, 0, true);
                    return true;
                }
            }
        }
        false
    }

    /// Fast-path instruction fetch using 1-entry 4 KiB fetch page cache + single 32-bit RAM read.
    #[inline(always)]
    fn fetch_inst(&mut self, fetch_pc: u64) -> Result<(u32, u64), (u64, u64)> {
        let vpn = fetch_pc >> 12;
        let page_off = fetch_pc & 0xfff;
        let cur_mode_bits = self.tlb_mode_bits(self.mode);
        let paddr = if self.icache_gen == self.tlb_gen
            && self.icache_vpn == vpn
            && self.icache_mode == cur_mode_bits
            && self.icache_satp == self.satp
        {
            self.icache_paddr_base | page_off
        } else {
            let p = self.translate(fetch_pc, AccessKind::Fetch)?;
            self.icache_vpn = vpn;
            self.icache_paddr_base = p & !0xfff;
            self.icache_gen = self.tlb_gen;
            self.icache_mode = cur_mode_bits;
            self.icache_satp = self.satp;
            p
        };

        // Fast path (99.95% of all fetches): intra-4KiB-page RAM fetch reads 32 bits in ONE lookup!
        if page_off <= 0xffc {
            if let Ok(word) = self.mem.read_u32(paddr) {
                if (word & 0x3) == 0x3 {
                    return Ok((word, 4));
                }
                if self.is_rv32() {
                    return Err((2, (word & 0xffff) as u64));
                }
                return match expand_rvc(word as u16) {
                    Some(expanded) => Ok((expanded, 2)),
                    None => Err((2, (word & 0xffff) as u64)),
                };
            }
        }

        // Slow path: page-boundary straddling or non-RAM fetch
        let half = self.bus_read(paddr, 2).map_err(|_| (1u64, fetch_pc))? as u16;
        if (half & 0x3) != 0x3 {
            if self.is_rv32() {
                return Err((2, half as u64));
            }
            return match expand_rvc(half) {
                Some(expanded) => Ok((expanded, 2)),
                None => Err((2, half as u64)),
            };
        }
        let hi_paddr = self.translate(fetch_pc.wrapping_add(2), AccessKind::Fetch)?;
        let hi = self.bus_read(hi_paddr, 2).map_err(|_| (1u64, fetch_pc.wrapping_add(2)))? as u16;
        Ok((((hi as u32) << 16) | (half as u32), 4))
    }

    /// Decode a straight-line basic block starting at `start_pc` (contained within one 4 KiB page)
    /// into `self.bb_cache[slot]`. Returns `len` (0 if the first instruction is non-cacheable or faults).
    fn build_decoded_block(&mut self, start_pc: u64, slot: usize) -> usize {
        if (start_pc & 1) != 0 {
            return 0;
        }
        let start_vpn = start_pc >> 12;
        let paddr_base = match self.translate(start_pc, AccessKind::Fetch) {
            Ok(p) => p & !0xfff,
            Err(_) => return 0,
        };
        if !self.mem.in_ram(paddr_base, 0x1000) {
            return 0;
        }
        self.mark_exec_page(paddr_base);
        let page_ptr = match self.mem.subpage_ptr_read(paddr_base) {
            Some(p) => p,
            None => {
                if self.mem.read_u16(paddr_base | (start_pc & 0xfff)).is_err() {
                    return 0;
                }
                match self.mem.subpage_ptr_read(paddr_base) {
                    Some(p) => p,
                    None => return 0,
                }
            }
        };

        let mut count = 0usize;
        let mut cur_pc = start_pc;
        let blk_ops_ptr = self.bb_cache[slot].ops.as_mut_ptr();

        while count < MAX_BLOCK_OPS {
            if (cur_pc >> 12) != start_vpn {
                break;
            }
            let page_off = (cur_pc & 0xfff) as usize;
            // Read instruction directly from the resident 4 KiB subpage without crossing page boundary
            let (inst, inst_len): (u32, u8) = if page_off <= 0xffc {
                let word = unsafe { core::ptr::read_unaligned(page_ptr.add(page_off) as *const u32).to_le() };
                if (word & 3) == 3 {
                    (word, 4)
                } else {
                    match expand_rvc(word as u16) {
                        Some(exp) => (exp, 2),
                        None => break,
                    }
                }
            } else if page_off == 0xffe {
                let half = unsafe { core::ptr::read_unaligned(page_ptr.add(page_off) as *const u16).to_le() };
                if (half & 3) != 3 {
                    match expand_rvc(half) {
                        Some(exp) => (exp, 2),
                        None => break,
                    }
                } else {
                    // 4-byte instruction straddling page boundary: terminate block before it
                    break;
                }
            } else {
                break;
            };

            let Some(op) = decode_rv64_op(inst, inst_len) else {
                break;
            };
            let is_term = op.kind.is_terminator();
            unsafe {
                *blk_ops_ptr.add(count) = op;
            }
            count += 1;
            cur_pc = cur_pc.wrapping_add(inst_len as u64);
            if is_term {
                break;
            }
        }

        if count == 0 {
            return 0;
        }
        let start_paddr = paddr_base | (start_pc & 0xfff);
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        let cached_jit_slot = match self
            .jit
            .as_ref()
            .and_then(|j| j.lookup_paddr(start_pc, start_paddr, self.mode as u8))
        {
            Some((s, 0, _)) => s,
            Some((s, second_vpn, second_paddr_base)) => {
                let ok = self
                    .translate(second_vpn << 12, AccessKind::Fetch)
                    .ok()
                    .map(|p| p & !0xfff)
                    == Some(second_paddr_base);
                self.mem.missing = None;
                if ok { s } else { 0 }
            }
            None => 0,
        };
        #[cfg(not(all(feature = "jit", not(target_arch = "wasm32"))))]
        let cached_jit_slot = 0u32;

        let blk = &mut self.bb_cache[slot];
        blk.tag_pc = start_pc;
        blk.tag_paddr = start_paddr;
        blk.tag_satp = self.satp;
        blk.tag_mode = self.mode as u8;
        blk.gen = self.bb_gen;
        blk.len = count as u8;
        blk.byte_len = (cur_pc - start_pc) as u16;
        blk.exec_count = 0;
        blk.jit_slot = cached_jit_slot;
        count
    }

    /// Collect a connected superblock of up to `MAX_SUPERBLOCK_BLOCKS` basic blocks across up to
    /// 2 resident 4 KiB pages starting at `entry_pc`. Returns `(blocks, second_vpn, second_paddr_base)`.
    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
    fn collect_superblock(&mut self, entry_pc: u64, entry_paddr: u64) -> (Vec<crate::jit::RegionBlock>, u64, u64) {
        use std::collections::{HashSet, VecDeque};
        let start_vpn = entry_pc >> 12;
        let paddr_base = entry_paddr & !0xfff;
        if !self.mem.in_ram(paddr_base, 0x1000) {
            return (Vec::new(), 0, 0);
        }
        let mut second_vpn: u64 = 0;
        let mut second_paddr_base: u64 = 0;
        let machine_mode = self.mode == PrivMode::Machine;

        let mut seen = HashSet::with_capacity(crate::jit::MAX_SUPERBLOCK_BLOCKS);
        let mut queue = VecDeque::with_capacity(crate::jit::MAX_SUPERBLOCK_BLOCKS);
        let mut out = Vec::with_capacity(crate::jit::MAX_SUPERBLOCK_BLOCKS);
        seen.insert(entry_pc);
        queue.push_back(entry_pc);

        while let Some(blk_pc) = queue.pop_front() {
            if out.len() >= crate::jit::MAX_SUPERBLOCK_BLOCKS {
                break;
            }
            if (blk_pc & 1) != 0 {
                continue;
            }
            let blk_vpn = blk_pc >> 12;
            let mut opens_second_page = false;
            let blk_paddr_base = if blk_vpn == start_vpn {
                paddr_base
            } else if second_vpn != 0 && blk_vpn == second_vpn {
                second_paddr_base
            } else if second_vpn == 0 && blk_vpn != 0 {
                let Ok(p) = self.translate(blk_pc, AccessKind::Fetch) else {
                    self.mem.missing = None;
                    continue;
                };
                let pb = p & !0xfff;
                if !self.mem.in_ram(pb, 0x1000) || self.mem.subpage_ptr_read(pb).is_none() {
                    continue;
                }
                opens_second_page = true;
                pb
            } else {
                continue;
            };

            let mut ops = Vec::with_capacity(16);
            let mut cur_pc = blk_pc;
            let mut succs: [Option<u64>; 2] = [None, None];

            while ops.len() < MAX_BLOCK_OPS && (cur_pc >> 12) == blk_vpn {
                let page_off = cur_pc & 0xfff;
                let paddr = blk_paddr_base | page_off;
                let (inst, inst_len): (u32, u8) = if page_off <= 0xffc {
                    let Ok(word) = self.mem.read_u32(paddr) else { break };
                    if (word & 3) == 3 {
                        (word, 4)
                    } else {
                        match expand_rvc(word as u16) {
                            Some(exp) => (exp, 2),
                            None => break,
                        }
                    }
                } else if page_off == 0xffe {
                    let Ok(half) = self.mem.read_u16(paddr) else { break };
                    if (half & 3) != 3 {
                        match expand_rvc(half) {
                            Some(exp) => (exp, 2),
                            None => break,
                        }
                    } else {
                        break;
                    }
                } else {
                    break;
                };

                let Some(op) = decode_rv64_op(inst, inst_len) else { break };
                if !crate::jit::is_jittable_op(op.kind) {
                    break;
                }
                let is_term = op.kind.is_terminator();
                ops.push(op);
                if is_term {
                    match op.kind {
                        OpKind::Jal => {
                            succs[0] = Some(cur_pc.wrapping_add(op.imm as i64 as u64));
                        }
                        OpKind::Beq | OpKind::Bne | OpKind::Blt | OpKind::Bge | OpKind::Bltu | OpKind::Bgeu => {
                            succs[0] = Some(cur_pc.wrapping_add(op.imm as i64 as u64));
                            succs[1] = Some(cur_pc.wrapping_add(inst_len as u64));
                        }
                        _ => {}
                    }
                    cur_pc = cur_pc.wrapping_add(inst_len as u64);
                    break;
                }
                cur_pc = cur_pc.wrapping_add(inst_len as u64);
            }

            if ops.is_empty() {
                continue;
            }
            // The JIT has no M-mode RAM path, and one memory op makes it refuse the whole region.
            // Leave such a successor out so the branch to it becomes an exit to the interpreter.
            if machine_mode && blk_pc != entry_pc && ops.iter().any(|op| crate::jit::is_ram_access(op.kind)) {
                continue;
            }
            if opens_second_page {
                self.mark_exec_page(blk_paddr_base);
                second_vpn = blk_vpn;
                second_paddr_base = blk_paddr_base;
            }
            let byte_len = cur_pc - blk_pc;
            let ended_at_page = !ops.last().unwrap().kind.is_terminator() && (cur_pc >> 12) != blk_vpn;
            if ended_at_page {
                succs[0] = Some(cur_pc);
            }
            out.push(crate::jit::RegionBlock { pc: blk_pc, ops, byte_len });

            for s in succs.into_iter().flatten() {
                let s_vpn = s >> 12;
                let same_or_second = s_vpn == start_vpn
                    || (second_vpn != 0 && s_vpn == second_vpn)
                    || (second_vpn == 0 && s_vpn != 0 && s_vpn.abs_diff(start_vpn) <= 1);
                if same_or_second && seen.len() < crate::jit::MAX_SUPERBLOCK_BLOCKS && seen.insert(s) {
                    queue.push_back(s);
                }
            }
        }
        (out, second_vpn, second_paddr_base)
    }

    /// Execute a cached decoded basic block at `slot` ZERO-COPY directly from `self.bb_cache`.
    #[inline]
    fn exec_decoded_block(&mut self, slot: usize) -> u64 {
        let blk_ref = &mut self.bb_cache[slot];
        let len = blk_ref.len as usize;
        let base_pc = blk_ref.tag_pc;
        let byte_len = blk_ref.byte_len as u64;
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        {
            blk_ref.exec_count = blk_ref.exec_count.saturating_add(1);
        }
        // Safe: `self.bb_cache` is a heap-allocated `Box<[DecodedBlock; BB_CACHE_SIZE]>` whose
        // address never moves, and `invalidate_bb_cache()` only bumps `self.bb_gen` without overwriting ops!
        let ops_ptr = blk_ref.ops.as_ptr();
        let start_gen = self.bb_gen;
        let mut cur_pc = base_pc;

        for i in 0..len {
            let op = unsafe { *ops_ptr.add(i) };
            let rd = op.rd as usize;
            let rs1 = op.rs1 as usize;
            let rs2 = op.rs2();
            let imm64 = op.imm as i64 as u64;
            let inst_len = op.inst_len();

            match op.kind {
                OpKind::Nop => {}
                OpKind::Lui => {
                    self.x[rd] = imm64;
                    self.x[0] = 0;
                }
                OpKind::Auipc => {
                    self.x[rd] = cur_pc.wrapping_add(imm64);
                    self.x[0] = 0;
                }
                OpKind::Addi => {
                    self.x[rd] = self.x[rs1].wrapping_add(imm64);
                    self.x[0] = 0;
                }
                OpKind::Slli => {
                    self.x[rd] = self.x[rs1].wrapping_shl(op.imm as u32);
                    self.x[0] = 0;
                }
                OpKind::Slti => {
                    self.x[rd] = if (self.x[rs1] as i64) < (op.imm as i64) { 1 } else { 0 };
                    self.x[0] = 0;
                }
                OpKind::Sltiu => {
                    self.x[rd] = if self.x[rs1] < imm64 { 1 } else { 0 };
                    self.x[0] = 0;
                }
                OpKind::Xori => {
                    self.x[rd] = self.x[rs1] ^ imm64;
                    self.x[0] = 0;
                }
                OpKind::Srli => {
                    self.x[rd] = self.x[rs1] >> (op.imm as u32);
                    self.x[0] = 0;
                }
                OpKind::Srai => {
                    self.x[rd] = ((self.x[rs1] as i64) >> (op.imm as u32)) as u64;
                    self.x[0] = 0;
                }
                OpKind::Ori => {
                    self.x[rd] = self.x[rs1] | imm64;
                    self.x[0] = 0;
                }
                OpKind::Andi => {
                    self.x[rd] = self.x[rs1] & imm64;
                    self.x[0] = 0;
                }
                OpKind::Addiw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_add(op.imm as u32) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Slliw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_shl(op.imm as u32) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Srliw => {
                    self.x[rd] = ((self.x[rs1] as u32) >> (op.imm as u32)) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Sraiw => {
                    self.x[rd] = ((self.x[rs1] as i32) >> (op.imm as u32)) as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Add => {
                    self.x[rd] = self.x[rs1].wrapping_add(self.x[rs2]);
                    self.x[0] = 0;
                }
                OpKind::Sub => {
                    self.x[rd] = self.x[rs1].wrapping_sub(self.x[rs2]);
                    self.x[0] = 0;
                }
                OpKind::Sll => {
                    self.x[rd] = self.x[rs1].wrapping_shl((self.x[rs2] as u32) & 0x3f);
                    self.x[0] = 0;
                }
                OpKind::Slt => {
                    self.x[rd] = if (self.x[rs1] as i64) < (self.x[rs2] as i64) { 1 } else { 0 };
                    self.x[0] = 0;
                }
                OpKind::Sltu => {
                    self.x[rd] = if self.x[rs1] < self.x[rs2] { 1 } else { 0 };
                    self.x[0] = 0;
                }
                OpKind::Xor => {
                    self.x[rd] = self.x[rs1] ^ self.x[rs2];
                    self.x[0] = 0;
                }
                OpKind::Srl => {
                    self.x[rd] = self.x[rs1] >> ((self.x[rs2] as u32) & 0x3f);
                    self.x[0] = 0;
                }
                OpKind::Sra => {
                    self.x[rd] = ((self.x[rs1] as i64) >> ((self.x[rs2] as u32) & 0x3f)) as u64;
                    self.x[0] = 0;
                }
                OpKind::Or => {
                    self.x[rd] = self.x[rs1] | self.x[rs2];
                    self.x[0] = 0;
                }
                OpKind::And => {
                    self.x[rd] = self.x[rs1] & self.x[rs2];
                    self.x[0] = 0;
                }
                OpKind::Addw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_add(self.x[rs2] as u32) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Subw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_sub(self.x[rs2] as u32) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Sllw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_shl((self.x[rs2] as u32) & 0x1f) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Srlw => {
                    self.x[rd] = ((self.x[rs1] as u32) >> ((self.x[rs2] as u32) & 0x1f)) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Sraw => {
                    self.x[rd] = ((self.x[rs1] as i32) >> ((self.x[rs2] as u32) & 0x1f)) as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Mul => {
                    self.x[rd] = self.x[rs1].wrapping_mul(self.x[rs2]);
                    self.x[0] = 0;
                }
                OpKind::Mulh => {
                    self.x[rd] = self.exec_muldiv(1, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Mulhsu => {
                    self.x[rd] = self.exec_muldiv(2, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Mulhu => {
                    self.x[rd] = self.exec_muldiv(3, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Div => {
                    self.x[rd] = self.exec_muldiv(4, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Divu => {
                    self.x[rd] = self.exec_muldiv(5, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Rem => {
                    self.x[rd] = self.exec_muldiv(6, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Remu => {
                    self.x[rd] = self.exec_muldiv(7, self.x[rs1], self.x[rs2], false);
                    self.x[0] = 0;
                }
                OpKind::Mulw => {
                    self.x[rd] = (self.x[rs1] as u32).wrapping_mul(self.x[rs2] as u32) as i32 as i64 as u64;
                    self.x[0] = 0;
                }
                OpKind::Divw => {
                    self.x[rd] = self.exec_muldiv(4, self.x[rs1] as u32 as u64, self.x[rs2] as u32 as u64, true);
                    self.x[0] = 0;
                }
                OpKind::Divuw => {
                    self.x[rd] = self.exec_muldiv(5, self.x[rs1] as u32 as u64, self.x[rs2] as u32 as u64, true);
                    self.x[0] = 0;
                }
                OpKind::Remw => {
                    self.x[rd] = self.exec_muldiv(6, self.x[rs1] as u32 as u64, self.x[rs2] as u32 as u64, true);
                    self.x[0] = 0;
                }
                OpKind::Remuw => {
                    self.x[rd] = self.exec_muldiv(7, self.x[rs1] as u32 as u64, self.x[rs2] as u32 as u64, true);
                    self.x[0] = 0;
                }
                OpKind::Lb | OpKind::Lh | OpKind::Lw | OpKind::Ld | OpKind::Lbu | OpKind::Lhu | OpKind::Lwu => {
                    let addr = self.x[rs1].wrapping_add(imm64);
                    let res = match op.kind {
                        OpKind::Lb => self.load(addr, 1).map(|v| (v as i8) as i64 as u64),
                        OpKind::Lh => self.load(addr, 2).map(|v| (v as i16) as i64 as u64),
                        OpKind::Lw => self.load(addr, 4).map(|v| (v as i32) as i64 as u64),
                        OpKind::Ld => self.load(addr, 8),
                        OpKind::Lbu => self.load(addr, 1).map(|v| v & 0xff),
                        OpKind::Lhu => self.load(addr, 2).map(|v| v & 0xffff),
                        OpKind::Lwu => self.load(addr, 4).map(|v| v & 0xffff_ffff),
                        _ => unreachable!(),
                    };
                    match res {
                        Ok(v) => {
                            self.x[rd] = v;
                            self.x[0] = 0;
                            if self.irq_check_needed {
                                self.pc = cur_pc.wrapping_add(inst_len);
                                return (i + 1) as u64;
                            }
                        }
                        Err((cause, tval)) => {
                            self.pc = cur_pc;
                            self.take_trap(cause, tval, false);
                            return (i + 1) as u64;
                        }
                    }
                }
                OpKind::Sb | OpKind::Sh | OpKind::Sw | OpKind::Sd => {
                    let addr = self.x[rs1].wrapping_add(imm64);
                    let val = self.x[rs2];
                    let size = match op.kind {
                        OpKind::Sb => 1,
                        OpKind::Sh => 2,
                        OpKind::Sw => 4,
                        OpKind::Sd => 8,
                        _ => unreachable!(),
                    };
                    match self.store(addr, size, val) {
                        Ok(()) => {
                            if self.need_stop_check || self.irq_check_needed || self.bb_gen != start_gen {
                                self.pc = cur_pc.wrapping_add(inst_len);
                                return (i + 1) as u64;
                            }
                        }
                        Err((cause, tval)) => {
                            self.pc = cur_pc;
                            self.take_trap(cause, tval, false);
                            return (i + 1) as u64;
                        }
                    }
                }
                OpKind::Jal => {
                    let next_pc = cur_pc.wrapping_add(inst_len);
                    self.x[rd] = next_pc;
                    self.x[0] = 0;
                    self.pc = cur_pc.wrapping_add(imm64);
                    return (i + 1) as u64;
                }
                OpKind::Jalr => {
                    let next_pc = cur_pc.wrapping_add(inst_len);
                    let target = self.x[rs1].wrapping_add(imm64) & !1;
                    self.x[rd] = next_pc;
                    self.x[0] = 0;
                    self.pc = target;
                    return (i + 1) as u64;
                }
                OpKind::Beq | OpKind::Bne | OpKind::Blt | OpKind::Bge | OpKind::Bltu | OpKind::Bgeu => {
                    let a = self.x[rs1];
                    let b = self.x[rs2];
                    let taken = match op.kind {
                        OpKind::Beq => a == b,
                        OpKind::Bne => a != b,
                        OpKind::Blt => (a as i64) < (b as i64),
                        OpKind::Bge => (a as i64) >= (b as i64),
                        OpKind::Bltu => a < b,
                        OpKind::Bgeu => a >= b,
                        _ => unreachable!(),
                    };
                    self.pc = if taken {
                        cur_pc.wrapping_add(imm64)
                    } else {
                        cur_pc.wrapping_add(inst_len)
                    };
                    return (i + 1) as u64;
                }
            }
            cur_pc = cur_pc.wrapping_add(inst_len);
        }

        self.pc = base_pc.wrapping_add(byte_len);
        len as u64
    }

    /// Execute up to `max_cycles` deterministic instructions, returning an explicit `StopReason`.
    pub fn step(&mut self, max_cycles: u64) -> StopReason {
        self.irq_check_needed = true;
        self.need_stop_check = false;
        self.next_timer_mtime = self.clint.mtimecmp.min(self.stimecmp);
        if self.mem.replace_epoch != self.last_mem_replace_epoch {
            self.last_mem_replace_epoch = self.mem.replace_epoch;
            self.invalidate_bb_cache();
        }
        self.run(max_cycles)
    }

    /// Continue a step that stopped on `StopReason::PageMissing`, once the host holds the page, for
    /// the cycles that step had left. Unlike `step` it starts nothing new (no interrupt check is
    /// forced), so the two halves run exactly as the one uninterrupted step would have.
    pub fn resume(&mut self, max_cycles: u64) -> StopReason {
        self.mem.missing = None;
        self.run(max_cycles)
    }

    /// Instructions the native JIT retired on this machine. Interpreted instructions are not counted.
    pub fn jit_instructions(&self) -> u64 {
        #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
        return self.jit.as_ref().map_or(0, |j| j.stats_insns);
        #[cfg(not(all(feature = "jit", not(target_arch = "wasm32"))))]
        return 0;
    }

    fn page_missing(&self) -> Option<StopReason> {
        self.mem.missing.map(|page| StopReason::PageMissing { page })
    }

    fn run(&mut self, max_cycles: u64) -> StopReason {

        // Pre-loop boundary checks
        if let Some(code) = self.halted {
            return StopReason::Halted { exit_code: code };
        }
        if let Some(ref req) = self.virtio_mmio_9p.inflight {
            return StopReason::VirtioMmio9p { req_len: req.request_bytes.len() as u32 };
        }
        if !self.virtio_mmio_vsock.tx_packets.is_empty() {
            return StopReason::VirtioMmioVsock { pending_tx: self.virtio_mmio_vsock.tx_packets.len() as u32 };
        }
        if self.virtio9p.pending_request {
            return StopReason::Virtio9pRequest {
                req_addr: self.virtio9p.req_addr,
                req_len: self.virtio9p.req_len,
                resp_addr: self.virtio9p.resp_addr,
            };
        }

        let mut remaining = max_cycles;
        while remaining > 0 {
            if self.irq_check_needed || self.clint.mtime >= self.next_timer_mtime {
                if self.check_interrupts() {
                    continue;
                }
                if (self.effective_mip() & self.mie) == 0 {
                    self.irq_check_needed = false;
                }
            }
            if self.wfi {
                if (self.effective_mip() & self.mie) != 0 {
                    self.wfi = false;
                    self.irq_check_needed = true;
                } else {
                    let wake_at_mtime = self.next_timer_wake();
                    return StopReason::WfiWait { wake_at_mtime };
                }
            }

            // Fast Decoded Basic-Block path (RV64GC, exact cycle/timer budget check!)
            let timer_room = self.next_timer_mtime.saturating_sub(self.clint.mtime);
            if !self.is_rv32() && remaining >= 2 && timer_room >= 2 && !self.irq_check_needed {
                let pc = self.pc;
                let slot = ((pc >> 1) as usize) & (BB_CACHE_SIZE - 1);
                let hit = {
                    let blk = &self.bb_cache[slot];
                    blk.gen == self.bb_gen
                        && blk.tag_pc == pc
                        && blk.tag_satp == self.satp
                        && blk.tag_mode == (self.mode as u8)
                };
                let blk_len = if hit {
                    self.bb_cache[slot].len as usize
                } else {
                    let len = self.build_decoded_block(pc, slot);
                    // A block cut short by a missing page is only shorter: the fetch that needs the
                    // page misses again and stops the step, so the build leaves no miss behind
                    self.mem.missing = None;
                    len
                };
                if blk_len > 0 && remaining >= blk_len as u64 && timer_room >= blk_len as u64 {
                    #[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
                    {
                        let jit_slot = self.bb_cache[slot].jit_slot;
                        let exec_count = self.bb_cache[slot].exec_count;
                        let jit_fn = if jit_slot > 0 && jit_slot < crate::jit::JIT_WAIT_STRAIGHT {
                            self.jit.as_ref().and_then(|j| j.get(jit_slot))
                        } else if (jit_slot == 0 && exec_count >= crate::jit::JIT_COMPILE_THRESHOLD)
                            || (jit_slot == crate::jit::JIT_WAIT_STRAIGHT
                                && exec_count >= crate::jit::JIT_STRAIGHT_THRESHOLD)
                        {
                            let allow_straight = jit_slot == crate::jit::JIT_WAIT_STRAIGHT;
                            let entry_pc = self.bb_cache[slot].tag_pc;
                            let paddr = self.bb_cache[slot].tag_paddr;
                            let mode_u8 = self.bb_cache[slot].tag_mode;
                            let (region, second_vpn, second_paddr_base) = self.collect_superblock(entry_pc, paddr);
                            // A superblock cut short by a missing page is only shorter; clear any speculative miss
                            self.mem.missing = None;
                            let eng = self.jit.get_or_insert_with(crate::jit::JitEngine::new);
                            if eng.is_enabled() && !region.is_empty() {
                                let s = eng.compile_superblock(&region, paddr, second_vpn, second_paddr_base, mode_u8, allow_straight);
                                self.bb_cache[slot].jit_slot = s;
                                eng.get(s)
                            } else {
                                self.bb_cache[slot].jit_slot = u32::MAX;
                                None
                            }
                        } else {
                            None
                        };

                        if let Some(mut cur_fn) = jit_fn {
                            let read_tag = self.fast_read_tag();
                            let write_tag = self.fast_write_tag();
                            let cur_mode = self.mode as u8;
                            let cur_satp = self.satp;
                            let gen_mode = ((self.bb_gen as u64) << 8) | (cur_mode as u64);
                            if let Some(ref mut eng) = self.jit {
                                eng.insert_chain(pc, cur_satp, gen_mode, blk_len as u64, cur_fn);
                            }
                            let mut calls = 0u64;
                            let mut bailed = false;
                            let mut total_exec = 0u64;
                            let mut jit_budget = remaining.min(timer_room);
                            let machine_ptr = self as *mut RiscvMachine;
                            let mut st = crate::jit::JitState {
                                x_ptr: unsafe { (*machine_ptr).x.as_mut_ptr() },
                                pc: unsafe { (*machine_ptr).pc },
                                fast_read_tlb: unsafe { (*machine_ptr).fast_tlb_read.as_ptr() },
                                fast_write_tlb: unsafe { (*machine_ptr).fast_tlb_write.as_ptr() },
                                read_tag,
                                write_tag,
                                machine_ptr: machine_ptr as *mut core::ffi::c_void,
                            };
                            // Tight inner JIT dispatch loop: chains consecutive JIT-compiled blocks
                            // via compact L1-friendly chain cache with ZERO outer-loop overhead!
                            loop {
                                let raw_ret = unsafe { cur_fn(&mut st, jit_budget) };
                                let did_bail = (raw_ret & (1u64 << 63)) != 0;
                                let executed = raw_ret & !(1u64 << 63);
                                calls += 1;
                                total_exec += executed;
                                jit_budget -= executed;
                                if did_bail {
                                    bailed = true;
                                    break;
                                }
                                // 1. Fast L1-cache probe: direct-mapped chain table (no bb_cache / funcs chase!)
                                if let Some(nf) = self
                                    .jit
                                    .as_ref()
                                    .and_then(|j| j.lookup_chain(st.pc, cur_satp, gen_mode, jit_budget))
                                {
                                    cur_fn = nf;
                                    continue;
                                }
                                // 2. Fallback to bb_cache and populate chain table for next transition
                                let next_slot = ((st.pc >> 1) as usize) & (BB_CACHE_SIZE - 1);
                                let next_blk = &self.bb_cache[next_slot];
                                if next_blk.gen == self.bb_gen
                                    && next_blk.tag_pc == st.pc
                                    && next_blk.tag_satp == cur_satp
                                    && next_blk.tag_mode == cur_mode
                                    && next_blk.jit_slot > 0
                                    && next_blk.jit_slot < crate::jit::JIT_WAIT_STRAIGHT
                                    && jit_budget >= next_blk.len as u64
                                {
                                    let nlen = next_blk.len as u64;
                                    let nslot = next_blk.jit_slot;
                                    if let Some(ref mut eng) = self.jit {
                                        if let Some(nf) = eng.get(nslot) {
                                            eng.insert_chain(st.pc, cur_satp, gen_mode, nlen, nf);
                                            cur_fn = nf;
                                            continue;
                                        }
                                    }
                                }
                                break;
                            }
                            self.pc = st.pc;
                            if let Some(ref mut j) = self.jit {
                                j.stats_calls += calls;
                                j.stats_insns += total_exec;
                                j.stats_bails += bailed as u64;
                            }
                            if total_exec > 0 {
                                self.mcycle = self.mcycle.wrapping_add(total_exec);
                                self.minstret = self.minstret.wrapping_add(total_exec);
                                self.clint.mtime = self.clint.mtime.wrapping_add(total_exec);
                                remaining -= total_exec;
                            }
                            if !bailed {
                                continue;
                            }
                            if remaining == 0 {
                                break;
                            }
                        } else {
                            let mut cur_slot = slot;
                            let mut cur_timer_room = timer_room;
                            loop {
                                let mut executed = self.exec_decoded_block(cur_slot);
                                let missing = self.page_missing();
                                if missing.is_some() {
                                    executed -= 1;
                                }
                                self.mcycle = self.mcycle.wrapping_add(executed);
                                self.minstret = self.minstret.wrapping_add(executed);
                                self.clint.mtime = self.clint.mtime.wrapping_add(executed);
                                remaining -= executed;
                                if let Some(stop) = missing {
                                    return stop;
                                }
                                if self.need_stop_check {
                                    self.need_stop_check = false;
                                    if let Some(code) = self.halted {
                                        return StopReason::Halted { exit_code: code };
                                    }
                                    if let Some(ref req) = self.virtio_mmio_9p.inflight {
                                        return StopReason::VirtioMmio9p { req_len: req.request_bytes.len() as u32 };
                                    }
                                    if !self.virtio_mmio_vsock.tx_packets.is_empty() {
                                        return StopReason::VirtioMmioVsock { pending_tx: self.virtio_mmio_vsock.tx_packets.len() as u32 };
                                    }
                                    if self.virtio9p.pending_request {
                                        return StopReason::Virtio9pRequest {
                                            req_addr: self.virtio9p.req_addr,
                                            req_len: self.virtio9p.req_len,
                                            resp_addr: self.virtio9p.resp_addr,
                                        };
                                    }
                                }
                                cur_timer_room = cur_timer_room.saturating_sub(executed);
                                if self.irq_check_needed || remaining < 2 || cur_timer_room < 2 {
                                    break;
                                }
                                let npc = self.pc;
                                let nslot = ((npc >> 1) as usize) & (BB_CACHE_SIZE - 1);
                                let nblk = &self.bb_cache[nslot];
                                let nlen = nblk.len as u64;
                                if nblk.gen == self.bb_gen
                                    && nblk.tag_pc == npc
                                    && nblk.tag_satp == self.satp
                                    && nblk.tag_mode == (self.mode as u8)
                                    && nlen > 0
                                    && remaining >= nlen
                                    && cur_timer_room >= nlen
                                    && (nblk.jit_slot == u32::MAX
                                        || (nblk.jit_slot == 0 && nblk.exec_count < crate::jit::JIT_COMPILE_THRESHOLD)
                                        || (nblk.jit_slot == crate::jit::JIT_WAIT_STRAIGHT
                                            && nblk.exec_count < crate::jit::JIT_STRAIGHT_THRESHOLD))
                                {
                                    cur_slot = nslot;
                                    continue;
                                }
                                break;
                            }
                            continue;
                        }
                    }
                    #[cfg(not(all(feature = "jit", not(target_arch = "wasm32"))))]
                    {
                        let mut cur_slot = slot;
                        let mut cur_timer_room = timer_room;
                        loop {
                            let mut executed = self.exec_decoded_block(cur_slot);
                            let missing = self.page_missing();
                            if missing.is_some() {
                                executed -= 1;
                            }
                            self.mcycle = self.mcycle.wrapping_add(executed);
                            self.minstret = self.minstret.wrapping_add(executed);
                            self.clint.mtime = self.clint.mtime.wrapping_add(executed);
                            remaining -= executed;
                            if let Some(stop) = missing {
                                return stop;
                            }
                            if self.need_stop_check {
                                self.need_stop_check = false;
                                if let Some(code) = self.halted {
                                    return StopReason::Halted { exit_code: code };
                                }
                                if let Some(ref req) = self.virtio_mmio_9p.inflight {
                                    return StopReason::VirtioMmio9p { req_len: req.request_bytes.len() as u32 };
                                }
                                if !self.virtio_mmio_vsock.tx_packets.is_empty() {
                                    return StopReason::VirtioMmioVsock { pending_tx: self.virtio_mmio_vsock.tx_packets.len() as u32 };
                                }
                                if self.virtio9p.pending_request {
                                    return StopReason::Virtio9pRequest {
                                        req_addr: self.virtio9p.req_addr,
                                        req_len: self.virtio9p.req_len,
                                        resp_addr: self.virtio9p.resp_addr,
                                    };
                                }
                            }
                            cur_timer_room = cur_timer_room.saturating_sub(executed);
                            if self.irq_check_needed || remaining < 2 || cur_timer_room < 2 {
                                break;
                            }
                            let npc = self.pc;
                            let nslot = ((npc >> 1) as usize) & (BB_CACHE_SIZE - 1);
                            let nblk = &self.bb_cache[nslot];
                            let nlen = nblk.len as u64;
                            if nblk.gen == self.bb_gen
                                && nblk.tag_pc == npc
                                && nblk.tag_satp == self.satp
                                && nblk.tag_mode == (self.mode as u8)
                                && nlen > 0
                                && remaining >= nlen
                                && cur_timer_room >= nlen
                            {
                                cur_slot = nslot;
                                continue;
                            }
                            break;
                        }
                        continue;
                    }
                }
            }

            let fetch_pc = self.pc;
            let (inst, inst_len) = match self.fetch_inst(fetch_pc) {
                Ok(v) => v,
                Err((cause, tval)) => {
                    if let Some(stop) = self.page_missing() {
                        return stop;
                    }
                    // A fetch fault costs a cycle: a guest whose trap vector itself faults must still
                    // run down its budget instead of spinning the host forever
                    self.mcycle = self.mcycle.wrapping_add(1);
                    self.clint.mtime = self.clint.mtime.wrapping_add(1);
                    remaining -= 1;
                    self.take_trap(cause, tval, false);
                    continue;
                }
            };

            self.mcycle = self.mcycle.wrapping_add(1);
            self.minstret = self.minstret.wrapping_add(1);
            self.clint.mtime = self.clint.mtime.wrapping_add(1);
            remaining -= 1;

            if let Err((cause, tval)) = self.exec_inst(inst, inst_len) {
                self.take_trap(cause, tval, false);
                if let Some(stop) = self.page_missing() {
                    self.mcycle = self.mcycle.wrapping_sub(1);
                    self.minstret = self.minstret.wrapping_sub(1);
                    self.clint.mtime = self.clint.mtime.wrapping_sub(1);
                    self.x[0] = 0;
                    return stop;
                }
            }
            self.x[0] = 0;

            if self.need_stop_check {
                self.need_stop_check = false;
                if let Some(code) = self.halted {
                    return StopReason::Halted { exit_code: code };
                }
                if let Some(ref req) = self.virtio_mmio_9p.inflight {
                    return StopReason::VirtioMmio9p { req_len: req.request_bytes.len() as u32 };
                }
                if !self.virtio_mmio_vsock.tx_packets.is_empty() {
                    return StopReason::VirtioMmioVsock { pending_tx: self.virtio_mmio_vsock.tx_packets.len() as u32 };
                }
                if self.virtio9p.pending_request {
                    return StopReason::Virtio9pRequest {
                        req_addr: self.virtio9p.req_addr,
                        req_len: self.virtio9p.req_len,
                        resp_addr: self.virtio9p.resp_addr,
                    };
                }
                if self.wfi {
                    if (self.effective_mip() & self.mie) != 0 {
                        self.wfi = false;
                        self.irq_check_needed = true;
                    } else {
                        let wake_at_mtime = self.next_timer_wake();
                        return StopReason::WfiWait { wake_at_mtime };
                    }
                }
            }
        }
        StopReason::CycleBudgetExhausted
    }

    fn exec_inst(&mut self, inst: u32, inst_len: u64) -> Result<(), (u64, u64)> {
        let opcode = inst & 0x7f;
        let rd = ((inst >> 7) & 0x1f) as usize;
        let funct3 = (inst >> 12) & 0x7;
        let rs1 = ((inst >> 15) & 0x1f) as usize;
        let rs2 = ((inst >> 20) & 0x1f) as usize;
        let funct7 = (inst >> 25) & 0x7f;
        let next_pc = self.pc.wrapping_add(inst_len);

        match opcode {
            // LUI
            0x37 => {
                let imm = sext((inst & 0xffff_f000) as u64, 32);
                self.write_x(rd, imm);
                self.pc = next_pc;
            }
            // AUIPC
            0x17 => {
                let imm = sext((inst & 0xffff_f000) as u64, 32);
                self.write_x(rd, self.pc.wrapping_add(imm));
                self.pc = next_pc;
            }
            // JAL
            0x6f => {
                let imm = (((inst >> 31) & 1) << 20)
                    | (((inst >> 21) & 0x3ff) << 1)
                    | (((inst >> 20) & 1) << 11)
                    | (((inst >> 12) & 0xff) << 12);
                let off = sext(imm as u64, 21);
                self.write_x(rd, next_pc);
                self.pc = self.pc.wrapping_add(off);
            }
            // JALR
            0x67 => {
                let imm = sext(((inst >> 20) & 0xfff) as u64, 12);
                let target = self.x[rs1].wrapping_add(imm) & !1;
                self.write_x(rd, next_pc);
                self.pc = target;
            }
            // BRANCH
            0x63 => {
                let imm = (((inst >> 31) & 1) << 12)
                    | (((inst >> 25) & 0x3f) << 5)
                    | (((inst >> 8) & 0xf) << 1)
                    | (((inst >> 7) & 1) << 11);
                let off = sext(imm as u64, 13);
                let a = self.x[rs1];
                let b = self.x[rs2];
                let taken = match funct3 {
                    0 => a == b,
                    1 => a != b,
                    4 => (a as i64) < (b as i64),
                    5 => (a as i64) >= (b as i64),
                    6 => if self.is_rv32() { (a as u32) < (b as u32) } else { a < b },
                    7 => if self.is_rv32() { (a as u32) >= (b as u32) } else { a >= b },
                    _ => return Err((2, inst as u64)),
                };
                self.pc = if taken { self.pc.wrapping_add(off) } else { next_pc };
            }
            // LOAD
            0x03 => {
                let imm = sext(((inst >> 20) & 0xfff) as u64, 12);
                let addr = self.x[rs1].wrapping_add(imm);
                let val = match funct3 {
                    0 => sext(self.load(addr, 1)?, 8),
                    1 => sext(self.load(addr, 2)?, 16),
                    2 => sext(self.load(addr, 4)?, 32),
                    3 if !self.is_rv32() => self.load(addr, 8)?,
                    4 => self.load(addr, 1)? & 0xff,
                    5 => self.load(addr, 2)? & 0xffff,
                    6 if !self.is_rv32() => self.load(addr, 4)? & 0xffff_ffff,
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, val);
                self.pc = next_pc;
            }
            // STORE
            0x23 => {
                let imm = (((inst >> 25) & 0x7f) << 5) | ((inst >> 7) & 0x1f);
                let off = sext(imm as u64, 12);
                let addr = self.x[rs1].wrapping_add(off);
                let val = self.x[rs2];
                match funct3 {
                    0 => self.store(addr, 1, val)?,
                    1 => self.store(addr, 2, val)?,
                    2 => self.store(addr, 4, val)?,
                    3 if !self.is_rv32() => self.store(addr, 8, val)?,
                    _ => return Err((2, inst as u64)),
                }
                self.pc = next_pc;
            }
            // OP-IMM
            0x13 => {
                let imm = sext(((inst >> 20) & 0xfff) as u64, 12);
                let a = self.x[rs1];
                let shamt = if self.is_rv32() { (inst >> 20) & 0x1f } else { (inst >> 20) & 0x3f };
                let res = match funct3 {
                    0 => a.wrapping_add(imm),
                    1 => a.wrapping_shl(shamt),
                    2 => if (a as i64) < (imm as i64) { 1 } else { 0 },
                    3 => if self.is_rv32() { if (a as u32) < (imm as u32) { 1 } else { 0 } } else { if a < imm { 1 } else { 0 } },
                    4 => a ^ imm,
                    5 => {
                        let arith = ((inst >> 30) & 1) != 0;
                        if self.is_rv32() {
                            if arith { sext(((a as i32) >> shamt) as u64, 32) } else { sext(((a as u32) >> shamt) as u64, 32) }
                        } else if arith {
                            ((a as i64) >> shamt) as u64
                        } else {
                            a >> shamt
                        }
                    }
                    6 => a | imm,
                    7 => a & imm,
                    _ => unreachable!(),
                };
                self.write_x(rd, res);
                self.pc = next_pc;
            }
            // OP-IMM-32 (RV64)
            0x1b if !self.is_rv32() => {
                let imm = sext(((inst >> 20) & 0xfff) as u64, 12) as u32;
                let a = self.x[rs1] as u32;
                let shamt = (inst >> 20) & 0x1f;
                let res = match funct3 {
                    0 => a.wrapping_add(imm),
                    1 => a.wrapping_shl(shamt),
                    5 => if ((inst >> 30) & 1) != 0 { ((a as i32) >> shamt) as u32 } else { a >> shamt },
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, sext(res as u64, 32));
                self.pc = next_pc;
            }
            // OP (ALU + M extension)
            0x33 => {
                let a = self.x[rs1];
                let b = self.x[rs2];
                let res = if funct7 == 1 {
                    self.exec_muldiv(funct3, a, b, false)
                } else {
                    let shamt = if self.is_rv32() { (b as u32) & 0x1f } else { (b as u32) & 0x3f };
                    match (funct7, funct3) {
                        (0x00, 0) => a.wrapping_add(b),
                        (0x20, 0) => a.wrapping_sub(b),
                        (0x00, 1) => a.wrapping_shl(shamt),
                        (0x00, 2) => if (a as i64) < (b as i64) { 1 } else { 0 },
                        (0x00, 3) => if self.is_rv32() { if (a as u32) < (b as u32) { 1 } else { 0 } } else { if a < b { 1 } else { 0 } },
                        (0x00, 4) => a ^ b,
                        (0x00, 5) => if self.is_rv32() { sext(((a as u32) >> shamt) as u64, 32) } else { a >> shamt },
                        (0x20, 5) => if self.is_rv32() { sext(((a as i32) >> shamt) as u64, 32) } else { ((a as i64) >> shamt) as u64 },
                        (0x00, 6) => a | b,
                        (0x00, 7) => a & b,
                        _ => return Err((2, inst as u64)),
                    }
                };
                self.write_x(rd, res);
                self.pc = next_pc;
            }
            // OP-32 (RV64)
            0x3b if !self.is_rv32() => {
                let a = self.x[rs1] as u32;
                let b = self.x[rs2] as u32;
                let res = if funct7 == 1 {
                    self.exec_muldiv(funct3, a as u64, b as u64, true)
                } else {
                    let shamt = b & 0x1f;
                    let r32 = match (funct7, funct3) {
                        (0x00, 0) => a.wrapping_add(b),
                        (0x20, 0) => a.wrapping_sub(b),
                        (0x00, 1) => a.wrapping_shl(shamt),
                        (0x00, 5) => a >> shamt,
                        (0x20, 5) => ((a as i32) >> shamt) as u32,
                        _ => return Err((2, inst as u64)),
                    };
                    sext(r32 as u64, 32)
                };
                self.write_x(rd, res);
                self.pc = next_pc;
            }
            // MISC-MEM (FENCE / FENCE.I)
            0x0f => {
                if funct3 == 1 {
                    self.invalidate_code_and_jit();
                }
                self.pc = next_pc;
            }
            // AMO (A extension)
            0x2f => {
                let addr = self.x[rs1];
                let amo = inst >> 27;
                let is_64 = funct3 == 3;
                if is_64 && self.is_rv32() {
                    return Err((2, inst as u64));
                }
                let size = if is_64 { 8 } else { 4 };
                match amo {
                    // LR
                    0x02 => {
                        let v = self.load(addr, size)?;
                        self.reservation = Some(addr);
                        self.write_x(rd, if is_64 { v } else { sext(v, 32) });
                    }
                    // SC
                    0x03 => {
                        if self.reservation == Some(addr) {
                            self.store(addr, size, self.x[rs2])?;
                            self.write_x(rd, 0);
                        } else {
                            self.write_x(rd, 1);
                        }
                        self.reservation = None;
                    }
                    _ => {
                        let raw = self.load(addr, size)?;
                        let cur = if is_64 { raw } else { sext(raw, 32) };
                        let rhs = if is_64 { self.x[rs2] } else { sext(self.x[rs2], 32) };
                        let next = match amo {
                            0x01 => rhs, // AMOSWAP
                            0x00 => cur.wrapping_add(rhs), // AMOADD
                            0x04 => cur ^ rhs, // AMOXOR
                            0x0c => cur & rhs, // AMOAND
                            0x08 => cur | rhs, // AMOOR
                            0x10 => if (cur as i64) < (rhs as i64) { cur } else { rhs }, // AMOMIN
                            0x14 => if (cur as i64) > (rhs as i64) { cur } else { rhs }, // AMOMAX
                            0x18 => if is_64 { cur.min(rhs) } else { (cur as u32).min(rhs as u32) as u64 },
                            0x1c => if is_64 { cur.max(rhs) } else { (cur as u32).max(rhs as u32) as u64 },
                            _ => return Err((2, inst as u64)),
                        };
                        self.store(addr, size, next)?;
                        self.write_x(rd, cur);
                    }
                }
                self.pc = next_pc;
            }
            // LOAD-FP (FLW / FLD)
            0x07 if !self.is_rv32() => {
                let imm = sext(((inst >> 20) & 0xfff) as u64, 12);
                let addr = self.x[rs1].wrapping_add(imm);
                match funct3 {
                    2 => {
                        let v = self.load(addr, 4)? as u32;
                        self.f[rd] = 0xffff_ffff_0000_0000u64 | (v as u64);
                    }
                    3 => {
                        self.f[rd] = self.load(addr, 8)?;
                    }
                    _ => return Err((2, inst as u64)),
                }
                self.pc = next_pc;
            }
            // STORE-FP (FSW / FSD)
            0x27 if !self.is_rv32() => {
                let imm = (((inst >> 25) & 0x7f) << 5) | ((inst >> 7) & 0x1f);
                let off = sext(imm as u64, 12);
                let addr = self.x[rs1].wrapping_add(off);
                match funct3 {
                    2 => self.store(addr, 4, self.f[rs2] & 0xffff_ffff)?,
                    3 => self.store(addr, 8, self.f[rs2])?,
                    _ => return Err((2, inst as u64)),
                }
                self.pc = next_pc;
            }
            // FMADD / FMSUB / FNMSUB / FNMADD (RV64FD fused multiply-add with exact fflags)
            0x43 | 0x47 | 0x4b | 0x4f if !self.is_rv32() => {
                let rs3 = ((inst >> 27) & 0x1f) as usize;
                let fmt = (inst >> 25) & 0x3;
                let neg_prod = matches!(opcode, 0x4b | 0x4f);
                let neg_c = matches!(opcode, 0x47 | 0x4f);
                match fmt {
                    0 => {
                        let (res, flags) = fp::fma_f32(
                            unbox_f32_bits(self.f[rs1]),
                            unbox_f32_bits(self.f[rs2]),
                            unbox_f32_bits(self.f[rs3]),
                            neg_prod,
                            neg_c,
                        );
                        self.f[rd] = res;
                        self.fcsr |= flags;
                    }
                    1 => {
                        let (res, flags) = fp::fma_f64(
                            self.f[rs1],
                            self.f[rs2],
                            self.f[rs3],
                            neg_prod,
                            neg_c,
                        );
                        self.f[rd] = res;
                        self.fcsr |= flags;
                    }
                    _ => return Err((2, inst as u64)),
                }
                self.pc = next_pc;
            }
            // OP-FP (RV64FD canonical IEEE-754)
            0x53 if !self.is_rv32() => {
                self.exec_fp(inst, rd, rs1, rs2, funct3, funct7)?;
                self.pc = next_pc;
            }
            // SYSTEM (ECALL, EBREAK, MRET, SRET, WFI, SFENCE.VMA, CSR*)
            0x73 => {
                if funct3 == 0 {
                    match inst {
                        0x0000_0073 => {
                            // ECALL
                            let cause = match self.mode {
                                PrivMode::User => 8,
                                PrivMode::Supervisor => 9,
                                PrivMode::Machine => 11,
                            };
                            return Err((cause, 0));
                        }
                        0x0010_0073 => {
                            // EBREAK
                            if self.mtvec == 0 {
                                self.halted = Some(self.x[10] as i32);
                                self.need_stop_check = true;
                                self.pc = next_pc;
                            } else {
                                return Err((3, self.pc));
                            }
                        }
                        0x3020_0073 => {
                            // MRET
                            let mpie = (self.mstatus >> 7) & 1;
                            self.mstatus = (self.mstatus & !(1 << 3)) | (mpie << 3);
                            self.mstatus |= 1 << 7;
                            let mpp = ((self.mstatus >> 11) & 3) as u8;
                            self.mode = PrivMode::from_u8(mpp);
                            if self.mode != PrivMode::Machine {
                                self.mstatus &= !(1 << 17); // Clear MPRV when leaving M-mode
                            }
                            self.mstatus &= !(3 << 11);
                            self.pc = self.mepc;
                            self.irq_check_needed = true;
                        }
                        0x1020_0073 => {
                            // SRET
                            let spie = (self.mstatus >> 5) & 1;
                            self.mstatus = (self.mstatus & !(1 << 1)) | (spie << 1);
                            self.mstatus |= 1 << 5;
                            let spp = ((self.mstatus >> 8) & 1) as u8;
                            self.mode = if spp == 1 { PrivMode::Supervisor } else { PrivMode::User };
                            self.mstatus &= !(1 << 17); // Clear MPRV on SRET
                            self.mstatus &= !(1 << 8);
                            self.pc = self.sepc;
                            self.irq_check_needed = true;
                        }
                        0x1050_0073 => {
                            // WFI: park CPU until an interrupt or logical mtime advance
                            self.wfi = true;
                            self.need_stop_check = true;
                            self.pc = next_pc;
                        }
                        _ if funct7 == 0x09 => {
                            // SFENCE.VMA: flush software TLB
                            self.flush_tlb();
                            self.pc = next_pc;
                        }
                        _ => return Err((2, inst as u64)),
                    }
                } else {
                    let csr = ((inst >> 20) & 0xfff) as u16;
                    let old = self.read_csr(csr).map_err(|_| (2u64, inst as u64))?;
                    let zimm = rs1 as u64;
                    let src = self.x[rs1];
                    match funct3 {
                        1 => { self.write_csr(csr, src).map_err(|_| (2u64, inst as u64))?; self.write_x(rd, old); } // CSRRW
                        2 => { if rs1 != 0 { self.write_csr(csr, old | src).map_err(|_| (2u64, inst as u64))?; } self.write_x(rd, old); } // CSRRS
                        3 => { if rs1 != 0 { self.write_csr(csr, old & !src).map_err(|_| (2u64, inst as u64))?; } self.write_x(rd, old); } // CSRRC
                        5 => { self.write_csr(csr, zimm).map_err(|_| (2u64, inst as u64))?; self.write_x(rd, old); } // CSRRWI
                        6 => { if rs1 != 0 { self.write_csr(csr, old | zimm).map_err(|_| (2u64, inst as u64))?; } self.write_x(rd, old); } // CSRRSI
                        7 => { if rs1 != 0 { self.write_csr(csr, old & !zimm).map_err(|_| (2u64, inst as u64))?; } self.write_x(rd, old); } // CSRRCI
                        _ => return Err((2, inst as u64)),
                    }
                    self.pc = next_pc;
                }
            }
            _ => return Err((2, inst as u64)),
        }
        Ok(())
    }

    fn exec_muldiv(&self, funct3: u32, a: u64, b: u64, word32: bool) -> u64 {
        if word32 || self.is_rv32() {
            let au = a as u32;
            let bu = b as u32;
            let ai = au as i32;
            let bi = bu as i32;
            let r = match funct3 {
                0 => au.wrapping_mul(bu),
                1 => (((ai as i64) * (bi as i64)) >> 32) as u32,
                2 => (((ai as i64) * (bu as u64 as i64)) >> 32) as u32,
                3 => (((au as u64) * (bu as u64)) >> 32) as u32,
                4 => if bi == 0 { u32::MAX } else if ai == i32::MIN && bi == -1 { ai as u32 } else { (ai / bi) as u32 },
                5 => if bu == 0 { u32::MAX } else { au / bu },
                6 => if bi == 0 { au } else if ai == i32::MIN && bi == -1 { 0 } else { (ai % bi) as u32 },
                7 => if bu == 0 { au } else { au % bu },
                _ => 0,
            };
            return sext(r as u64, 32);
        }
        let ai = a as i64;
        let bi = b as i64;
        match funct3 {
            0 => a.wrapping_mul(b),
            1 => (((ai as i128) * (bi as i128)) >> 64) as u64,
            2 => (((ai as i128) * (b as u128 as i128)) >> 64) as u64,
            3 => (((a as u128) * (b as u128)) >> 64) as u64,
            4 => if bi == 0 { u64::MAX } else if ai == i64::MIN && bi == -1 { a } else { (ai / bi) as u64 },
            5 => if b == 0 { u64::MAX } else { a / b },
            6 => if bi == 0 { a } else if ai == i64::MIN && bi == -1 { 0 } else { (ai % bi) as u64 },
            7 => if b == 0 { a } else { a % b },
            _ => 0,
        }
    }

    fn next_timer_wake(&self) -> Option<u64> {
        let mut wake: Option<u64> = None;
        if self.clint.mtimecmp != u64::MAX {
            wake = Some(self.clint.mtimecmp);
        }
        if ((self.menvcfg >> 63) & 1) != 0 && self.stimecmp != u64::MAX {
            wake = Some(match wake {
                Some(w) => w.min(self.stimecmp),
                None => self.stimecmp,
            });
        }
        wake
    }

    fn exec_fp(&mut self, inst: u32, rd: usize, rs1: usize, rs2: usize, funct3: u32, funct7: u32) -> Result<(), (u64, u64)> {
        let f1_s_bits = unbox_f32_bits(self.f[rs1]);
        let f2_s_bits = unbox_f32_bits(self.f[rs2]);
        let f1_s = f32::from_bits(f1_s_bits);
        let f2_s = f32::from_bits(f2_s_bits);
        let f1_d_bits = self.f[rs1];
        let f2_d_bits = self.f[rs2];
        let f1_d = f64::from_bits(f1_d_bits);
        let f2_d = f64::from_bits(f2_d_bits);
        let rm = resolve_rm(funct3, self.fcsr);
        match funct7 {
            0x00 => { let (r, fl) = fp::fadd_f32(f1_s_bits, f2_s_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x04 => { let (r, fl) = fp::fadd_f32(f1_s_bits, f2_s_bits ^ 0x8000_0000); self.f[rd] = r; self.fcsr |= fl; }
            0x08 => { let (r, fl) = fp::fmul_f32(f1_s_bits, f2_s_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x0c => { let (r, fl) = fp::fdiv_f32(f1_s_bits, f2_s_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x2c => { let (r, fl) = fp::fsqrt_f32(f1_s_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x01 => { let (r, fl) = fp::fadd_f64(f1_d_bits, f2_d_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x05 => { let (r, fl) = fp::fadd_f64(f1_d_bits, f2_d_bits ^ (1u64 << 63)); self.f[rd] = r; self.fcsr |= fl; }
            0x09 => { let (r, fl) = fp::fmul_f64(f1_d_bits, f2_d_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x0d => { let (r, fl) = fp::fdiv_f64(f1_d_bits, f2_d_bits); self.f[rd] = r; self.fcsr |= fl; }
            0x2d => { let (r, fl) = fp::fsqrt_f64(f1_d_bits); self.f[rd] = r; self.fcsr |= fl; }
            // FSGNJ / FSGNJN / FSGNJX (.S)
            0x10 => {
                let sign = match funct3 {
                    0 => f2_s_bits & 0x8000_0000,
                    1 => (!f2_s_bits) & 0x8000_0000,
                    2 => (f1_s_bits ^ f2_s_bits) & 0x8000_0000,
                    _ => return Err((2, inst as u64)),
                };
                self.f[rd] = 0xffff_ffff_0000_0000u64 | (((f1_s_bits & 0x7fff_ffff) | sign) as u64);
            }
            // FSGNJ / FSGNJN / FSGNJX (.D)
            0x11 => {
                let sign = match funct3 {
                    0 => f2_d_bits & (1u64 << 63),
                    1 => (!f2_d_bits) & (1u64 << 63),
                    2 => (f1_d_bits ^ f2_d_bits) & (1u64 << 63),
                    _ => return Err((2, inst as u64)),
                };
                self.f[rd] = (f1_d_bits & !(1u64 << 63)) | sign;
            }
            // FMIN.S / FMAX.S
            0x14 => {
                if is_snan_f32(f1_s_bits) || is_snan_f32(f2_s_bits) {
                    self.fcsr |= FFLAG_NV;
                }
                let res = match funct3 {
                    0 => {
                        if f1_s.is_nan() && f2_s.is_nan() { f32::from_bits(CANONICAL_F32_NAN) }
                        else if f1_s.is_nan() { f2_s }
                        else if f2_s.is_nan() { f1_s }
                        else if f1_s == 0.0 && f2_s == 0.0 {
                            if (f1_s_bits & 0x8000_0000) != 0 { f1_s } else { f2_s }
                        } else if f1_s < f2_s { f1_s } else { f2_s }
                    }
                    1 => {
                        if f1_s.is_nan() && f2_s.is_nan() { f32::from_bits(CANONICAL_F32_NAN) }
                        else if f1_s.is_nan() { f2_s }
                        else if f2_s.is_nan() { f1_s }
                        else if f1_s == 0.0 && f2_s == 0.0 {
                            if (f1_s_bits & 0x8000_0000) == 0 { f1_s } else { f2_s }
                        } else if f1_s > f2_s { f1_s } else { f2_s }
                    }
                    _ => return Err((2, inst as u64)),
                };
                self.f[rd] = canon_f32(res);
            }
            // FMIN.D / FMAX.D
            0x15 => {
                if is_snan_f64(f1_d_bits) || is_snan_f64(f2_d_bits) {
                    self.fcsr |= FFLAG_NV;
                }
                let res = match funct3 {
                    0 => {
                        if f1_d.is_nan() && f2_d.is_nan() { f64::from_bits(CANONICAL_F64_NAN) }
                        else if f1_d.is_nan() { f2_d }
                        else if f2_d.is_nan() { f1_d }
                        else if f1_d == 0.0 && f2_d == 0.0 {
                            if (f1_d_bits & (1u64 << 63)) != 0 { f1_d } else { f2_d }
                        } else if f1_d < f2_d { f1_d } else { f2_d }
                    }
                    1 => {
                        if f1_d.is_nan() && f2_d.is_nan() { f64::from_bits(CANONICAL_F64_NAN) }
                        else if f1_d.is_nan() { f2_d }
                        else if f2_d.is_nan() { f1_d }
                        else if f1_d == 0.0 && f2_d == 0.0 {
                            if (f1_d_bits & (1u64 << 63)) == 0 { f1_d } else { f2_d }
                        } else if f1_d > f2_d { f1_d } else { f2_d }
                    }
                    _ => return Err((2, inst as u64)),
                };
                self.f[rd] = canon_f64(res);
            }
            0x20 => {
                if is_snan_f64(f1_d_bits) { self.fcsr |= FFLAG_NV; }
                let s = f1_d as f32;
                if f1_d.is_finite() && (s.is_infinite() || (s as f64) != f1_d) { self.fcsr |= fp::FFLAG_NX; }
                self.f[rd] = canon_f32(s); // FCVT.S.D
            }
            0x21 => {
                if is_snan_f32(f1_s_bits) { self.fcsr |= FFLAG_NV; }
                self.f[rd] = canon_f64(f1_s as f64); // FCVT.D.S
            }
            0x60 => {
                // FCVT.{W,WU,L,LU}.S with exact rounding mode & fflags
                let snan = is_snan_f32(f1_s_bits);
                let (v, fl) = match rs2 {
                    0 => { let (r, f) = fp::fcvt_to_i32(f1_s as f64, snan, rm); (sext(r as u64, 32), f) }
                    1 => { let (r, f) = fp::fcvt_to_u32(f1_s as f64, snan, rm); (sext(r as u64, 32), f) }
                    2 => { let (r, f) = fp::fcvt_to_i64(f1_s as f64, snan, rm); (r as u64, f) }
                    3 => { let (r, f) = fp::fcvt_to_u64(f1_s as f64, snan, rm); (r, f) }
                    _ => return Err((2, inst as u64)),
                };
                self.fcsr |= fl;
                self.write_x(rd, v);
            }
            0x61 => {
                // FCVT.{W,WU,L,LU}.D with exact rounding mode & fflags
                let snan = is_snan_f64(f1_d_bits);
                let (v, fl) = match rs2 {
                    0 => { let (r, f) = fp::fcvt_to_i32(f1_d, snan, rm); (sext(r as u64, 32), f) }
                    1 => { let (r, f) = fp::fcvt_to_u32(f1_d, snan, rm); (sext(r as u64, 32), f) }
                    2 => { let (r, f) = fp::fcvt_to_i64(f1_d, snan, rm); (r as u64, f) }
                    3 => { let (r, f) = fp::fcvt_to_u64(f1_d, snan, rm); (r, f) }
                    _ => return Err((2, inst as u64)),
                };
                self.fcsr |= fl;
                self.write_x(rd, v);
            }
            0x68 => {
                // FCVT.S.{W,WU,L,LU}
                self.f[rd] = match rs2 {
                    0 => { let r = (self.x[rs1] as i32) as f32; if (r as i64) != (self.x[rs1] as i32 as i64) { self.fcsr |= fp::FFLAG_NX; } canon_f32(r) }
                    1 => { let r = (self.x[rs1] as u32) as f32; if (r as u64) != (self.x[rs1] as u32 as u64) { self.fcsr |= fp::FFLAG_NX; } canon_f32(r) }
                    2 => { let r = (self.x[rs1] as i64) as f32; if (r as i128) != (self.x[rs1] as i64 as i128) { self.fcsr |= fp::FFLAG_NX; } canon_f32(r) }
                    3 => { let r = self.x[rs1] as f32; if (r as u128) != (self.x[rs1] as u128) { self.fcsr |= fp::FFLAG_NX; } canon_f32(r) }
                    _ => return Err((2, inst as u64)),
                };
            }
            0x69 => {
                // FCVT.D.{W,WU,L,LU}
                self.f[rd] = match rs2 {
                    0 => canon_f64((self.x[rs1] as i32) as f64),
                    1 => canon_f64((self.x[rs1] as u32) as f64),
                    2 => { let r = (self.x[rs1] as i64) as f64; if (r as i128) != (self.x[rs1] as i64 as i128) { self.fcsr |= fp::FFLAG_NX; } canon_f64(r) }
                    3 => { let r = self.x[rs1] as f64; if (r as u128) != (self.x[rs1] as u128) { self.fcsr |= fp::FFLAG_NX; } canon_f64(r) }
                    _ => return Err((2, inst as u64)),
                };
            }
            0x70 if funct3 == 0 => self.write_x(rd, sext(self.f[rs1] & 0xffff_ffff, 32)), // FMV.X.W
            0x70 if funct3 == 1 => self.write_x(rd, fclass_f32(f1_s_bits)),               // FCLASS.S
            0x71 if funct3 == 0 => self.write_x(rd, self.f[rs1]),                        // FMV.X.D
            0x71 if funct3 == 1 => self.write_x(rd, fclass_f64(f1_d_bits)),              // FCLASS.D
            0x78 if funct3 == 0 => self.f[rd] = 0xffff_ffff_0000_0000 | (self.x[rs1] & 0xffff_ffff), // FMV.W.X
            0x79 if funct3 == 0 => self.f[rd] = self.x[rs1],                             // FMV.D.X
            0x50 => {
                let b = match funct3 {
                    2 => {
                        if is_snan_f32(f1_s_bits) || is_snan_f32(f2_s_bits) { self.fcsr |= FFLAG_NV; }
                        f1_s == f2_s
                    }
                    1 => {
                        if f1_s.is_nan() || f2_s.is_nan() { self.fcsr |= FFLAG_NV; }
                        f1_s < f2_s
                    }
                    0 => {
                        if f1_s.is_nan() || f2_s.is_nan() { self.fcsr |= FFLAG_NV; }
                        f1_s <= f2_s
                    }
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, if b { 1 } else { 0 });
            }
            0x51 => {
                let b = match funct3 {
                    2 => {
                        if is_snan_f64(f1_d_bits) || is_snan_f64(f2_d_bits) { self.fcsr |= FFLAG_NV; }
                        f1_d == f2_d
                    }
                    1 => {
                        if f1_d.is_nan() || f2_d.is_nan() { self.fcsr |= FFLAG_NV; }
                        f1_d < f2_d
                    }
                    0 => {
                        if f1_d.is_nan() || f2_d.is_nan() { self.fcsr |= FFLAG_NV; }
                        f1_d <= f2_d
                    }
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, if b { 1 } else { 0 });
            }
            _ => return Err((2, inst as u64)),
        }
        Ok(())
    }
}

fn fclass_f32(bits: u32) -> u64 {
    let sign = (bits >> 31) != 0;
    let exp = (bits >> 23) & 0xff;
    let frac = bits & 0x7f_ffff;
    if exp == 0xff {
        if frac == 0 { if sign { 1 << 0 } else { 1 << 7 } }
        else if (frac & 0x40_0000) != 0 { 1 << 9 } // quiet NaN
        else { 1 << 8 } // signaling NaN
    } else if exp == 0 {
        if frac == 0 { if sign { 1 << 3 } else { 1 << 4 } }
        else if sign { 1 << 2 } else { 1 << 5 }
    } else if sign { 1 << 1 } else { 1 << 6 }
}

fn fclass_f64(bits: u64) -> u64 {
    let sign = (bits >> 63) != 0;
    let exp = (bits >> 52) & 0x7ff;
    let frac = bits & 0xf_ffff_ffff_ffff;
    if exp == 0x7ff {
        if frac == 0 { if sign { 1 << 0 } else { 1 << 7 } }
        else if (frac & 0x8_0000_0000_0000) != 0 { 1 << 9 }
        else { 1 << 8 }
    } else if exp == 0 {
        if frac == 0 { if sign { 1 << 3 } else { 1 << 4 } }
        else if sign { 1 << 2 } else { 1 << 5 }
    } else if sign { 1 << 1 } else { 1 << 6 }
}

/// Encode J-type 32-bit RISC-V instruction (`JAL rd, imm`).
#[inline]
fn encode_j(rd: u32, imm: u32) -> u32 {
    let bit20 = (imm >> 20) & 1;
    let bits10_1 = (imm >> 1) & 0x3ff;
    let bit11 = (imm >> 11) & 1;
    let bits19_12 = (imm >> 12) & 0xff;
    (bit20 << 31) | (bits10_1 << 21) | (bit11 << 20) | (bits19_12 << 12) | (rd << 7) | 0x6f
}

/// Encode B-type 32-bit RISC-V branch (`BEQ`/`BNE` rs1, rs2, imm).
#[inline]
fn encode_b(funct3: u32, rs1: u32, rs2: u32, imm: u32) -> u32 {
    let bit12 = (imm >> 12) & 1;
    let bits10_5 = (imm >> 5) & 0x3f;
    let bits4_1 = (imm >> 1) & 0xf;
    let bit11 = (imm >> 11) & 1;
    (bit12 << 31) | (bits10_5 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (bits4_1 << 8) | (bit11 << 7) | 0x63
}

/// Encode S-type 32-bit RISC-V store (`SW`/`SD`/`FSD`).
#[inline]
fn encode_s(opcode: u32, funct3: u32, rs1: u32, rs2: u32, imm: u32) -> u32 {
    (((imm >> 5) & 0x7f) << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | ((imm & 0x1f) << 7) | opcode
}

/// Complete expansion of all 16-bit RV64C compressed instructions to 32-bit RV64 equivalents.
fn expand_rvc(c: u16) -> Option<u32> {
    let op = c & 0x3;
    let f3 = (c >> 13) & 0x7;
    let rdp = 8 + (((c >> 2) & 0x7) as u32);
    let rs1p = 8 + (((c >> 7) & 0x7) as u32);
    let rs2p = rdp;
    match (op, f3) {
        // ---- Quadrant 0 ----
        // C.ADDI4SPN
        (0, 0) => {
            let imm = (((c >> 6) & 1) << 2)
                | (((c >> 5) & 1) << 3)
                | (((c >> 11) & 3) << 4)
                | (((c >> 7) & 0xf) << 6);
            if imm == 0 { return None; }
            Some(((imm as u32) << 20) | (2 << 15) | (rdp << 7) | 0x13)
        }
        // C.FLD
        (0, 1) => {
            let imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
            Some(((imm as u32) << 20) | (rs1p << 15) | (3 << 12) | (rdp << 7) | 0x07)
        }
        // C.LW
        (0, 2) => {
            let imm = (((c >> 6) & 1) << 2) | (((c >> 10) & 7) << 3) | (((c >> 5) & 1) << 6);
            Some(((imm as u32) << 20) | (rs1p << 15) | (2 << 12) | (rdp << 7) | 0x03)
        }
        // C.LD
        (0, 3) => {
            let imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
            Some(((imm as u32) << 20) | (rs1p << 15) | (3 << 12) | (rdp << 7) | 0x03)
        }
        // C.FSD
        (0, 5) => {
            let imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
            Some(encode_s(0x27, 3, rs1p, rs2p, imm as u32))
        }
        // C.SW
        (0, 6) => {
            let imm = (((c >> 6) & 1) << 2) | (((c >> 10) & 7) << 3) | (((c >> 5) & 1) << 6);
            Some(encode_s(0x23, 2, rs1p, rs2p, imm as u32))
        }
        // C.SD
        (0, 7) => {
            let imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
            Some(encode_s(0x23, 3, rs1p, rs2p, imm as u32))
        }

        // ---- Quadrant 1 ----
        // C.NOP / C.ADDI
        (1, 0) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            let imm = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
            let s = (sext(imm as u64, 6) as u32) & 0xfff;
            Some((s << 20) | (rd << 15) | (rd << 7) | 0x13)
        }
        // C.ADDIW
        (1, 1) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            if rd == 0 { return None; }
            let imm = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
            let s = (sext(imm as u64, 6) as u32) & 0xfff;
            Some((s << 20) | (rd << 15) | (rd << 7) | 0x1b)
        }
        // C.LI
        (1, 2) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            let imm = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
            let s = (sext(imm as u64, 6) as u32) & 0xfff;
            Some((s << 20) | (rd << 7) | 0x13)
        }
        // C.ADDI16SP (rd==2) / C.LUI (rd!=0,2)
        (1, 3) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            if rd == 0 { return None; }
            if rd == 2 {
                let imm = (((c >> 6) & 1) << 4)
                    | (((c >> 2) & 1) << 5)
                    | (((c >> 5) & 1) << 6)
                    | (((c >> 3) & 3) << 7)
                    | (((c >> 12) & 1) << 9);
                if imm == 0 { return None; }
                let s = (sext(imm as u64, 10) as u32) & 0xfff;
                Some((s << 20) | (2 << 15) | (2 << 7) | 0x13)
            } else {
                let imm = (((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f);
                if imm == 0 { return None; }
                let s = (sext(imm as u64, 6) as u32) << 12;
                Some((s & 0xffff_f000) | (rd << 7) | 0x37)
            }
        }
        // C.SRLI / C.SRAI / C.ANDI / C.SUB / C.XOR / C.OR / C.AND / C.SUBW / C.ADDW
        (1, 4) => {
            let subop = (c >> 10) & 0x3;
            let shamt = ((((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f)) as u32;
            match subop {
                0 => Some((shamt << 20) | (rs1p << 15) | (5 << 12) | (rs1p << 7) | 0x13), // SRLI
                1 => Some((0x20 << 25) | (shamt << 20) | (rs1p << 15) | (5 << 12) | (rs1p << 7) | 0x13), // SRAI
                2 => {
                    let s = (sext(shamt as u64, 6) as u32) & 0xfff;
                    Some((s << 20) | (rs1p << 15) | (7 << 12) | (rs1p << 7) | 0x13) // ANDI
                }
                3 => {
                    let bit12 = (c >> 12) & 1;
                    let f2 = (c >> 5) & 0x3;
                    match (bit12, f2) {
                        (0, 0) => Some((0x20 << 25) | (rs2p << 20) | (rs1p << 15) | (0 << 12) | (rs1p << 7) | 0x33), // SUB
                        (0, 1) => Some((rs2p << 20) | (rs1p << 15) | (4 << 12) | (rs1p << 7) | 0x33), // XOR
                        (0, 2) => Some((rs2p << 20) | (rs1p << 15) | (6 << 12) | (rs1p << 7) | 0x33), // OR
                        (0, 3) => Some((rs2p << 20) | (rs1p << 15) | (7 << 12) | (rs1p << 7) | 0x33), // AND
                        (1, 0) => Some((0x20 << 25) | (rs2p << 20) | (rs1p << 15) | (0 << 12) | (rs1p << 7) | 0x3b), // SUBW
                        (1, 1) => Some((rs2p << 20) | (rs1p << 15) | (0 << 12) | (rs1p << 7) | 0x3b), // ADDW
                        _ => None,
                    }
                }
                _ => None,
            }
        }
        // C.J
        (1, 5) => {
            let imm = (((c >> 3) & 7) << 1)
                | (((c >> 11) & 1) << 4)
                | (((c >> 2) & 1) << 5)
                | (((c >> 7) & 1) << 6)
                | (((c >> 6) & 1) << 7)
                | (((c >> 9) & 3) << 8)
                | (((c >> 8) & 1) << 10)
                | (((c >> 12) & 1) << 11);
            let s = sext(imm as u64, 12) as u32;
            Some(encode_j(0, s))
        }
        // C.BEQZ / C.BNEZ
        (1, 6) | (1, 7) => {
            let imm = (((c >> 3) & 3) << 1)
                | (((c >> 10) & 3) << 3)
                | (((c >> 2) & 1) << 5)
                | (((c >> 5) & 3) << 6)
                | (((c >> 12) & 1) << 8);
            let s = sext(imm as u64, 9) as u32;
            let bfunct3 = if f3 == 6 { 0 } else { 1 };
            Some(encode_b(bfunct3, rs1p, 0, s))
        }

        // ---- Quadrant 2 ----
        // C.SLLI
        (2, 0) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            let shamt = ((((c >> 12) & 1) << 5) | ((c >> 2) & 0x1f)) as u32;
            Some((shamt << 20) | (rd << 15) | (1 << 12) | (rd << 7) | 0x13)
        }
        // C.FLDSP
        (2, 1) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            let imm = (((c >> 5) & 3) << 3) | (((c >> 12) & 1) << 5) | (((c >> 2) & 7) << 6);
            Some(((imm as u32) << 20) | (2 << 15) | (3 << 12) | (rd << 7) | 0x07)
        }
        // C.LWSP
        (2, 2) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            if rd == 0 { return None; }
            let imm = (((c >> 4) & 7) << 2) | (((c >> 12) & 1) << 5) | (((c >> 2) & 3) << 6);
            Some(((imm as u32) << 20) | (2 << 15) | (2 << 12) | (rd << 7) | 0x03)
        }
        // C.LDSP
        (2, 3) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            if rd == 0 { return None; }
            let imm = (((c >> 5) & 3) << 3) | (((c >> 12) & 1) << 5) | (((c >> 2) & 7) << 6);
            Some(((imm as u32) << 20) | (2 << 15) | (3 << 12) | (rd << 7) | 0x03)
        }
        // C.MV / C.ADD / C.JR / C.JALR / C.EBREAK
        (2, 4) => {
            let rd = ((c >> 7) & 0x1f) as u32;
            let rs2 = ((c >> 2) & 0x1f) as u32;
            let bit12 = (c >> 12) & 1;
            match (bit12, rd, rs2) {
                (0, r, 0) if r != 0 => Some((r << 15) | 0x67), // JR
                (0, r, s) if s != 0 => Some((s << 20) | (r << 7) | 0x33), // MV
                (1, 0, 0) => Some(0x0010_0073), // EBREAK
                (1, r, 0) => Some((r << 15) | (1 << 7) | 0x67), // JALR
                (1, r, s) => Some((s << 20) | (r << 15) | (r << 7) | 0x33), // ADD
                _ => None,
            }
        }
        // C.FSDSP
        (2, 5) => {
            let rs2 = ((c >> 2) & 0x1f) as u32;
            let imm = (((c >> 10) & 7) << 3) | (((c >> 7) & 7) << 6);
            Some(encode_s(0x27, 3, 2, rs2, imm as u32))
        }
        // C.SWSP
        (2, 6) => {
            let rs2 = ((c >> 2) & 0x1f) as u32;
            let imm = (((c >> 9) & 0xf) << 2) | (((c >> 7) & 3) << 6);
            Some(encode_s(0x23, 2, 2, rs2, imm as u32))
        }
        // C.SDSP
        (2, 7) => {
            let rs2 = ((c >> 2) & 0x1f) as u32;
            let imm = (((c >> 10) & 7) << 3) | (((c >> 7) & 7) << 6);
            Some(encode_s(0x23, 3, 2, rs2, imm as u32))
        }
        _ => None,
    }
}

/// Cold C-ABI helper invoked by Cranelift JIT on a read FastTLB miss.
/// Translates `vaddr` via Sv39, demand-loads paged RAM if needed, refills `fast_tlb_read`,
/// and returns the 4 KiB host subpage pointer — or null to bail cleanly to the canonical interpreter
/// (for MMIO, unallocated zero pages, missing host pages, or page faults).
#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
pub(crate) unsafe extern "C" fn rv64_jit_refill_read(
    machine_ptr: *mut core::ffi::c_void,
    vaddr: u64,
) -> *const u8 {
    let m = unsafe { &mut *(machine_ptr as *mut RiscvMachine) };
    let rtag = m.fast_read_tag();
    if rtag == 0 {
        return core::ptr::null();
    }
    let paddr = match m.translate(vaddr, AccessKind::Load) {
        Ok(p) => p,
        Err(_) => {
            m.mem.missing = None;
            return core::ptr::null();
        }
    };
    let page_paddr = paddr & !0xfff;
    if !m.mem.in_ram(page_paddr, 0x1000) {
        return core::ptr::null();
    }
    let ptr = match m.mem.subpage_ptr_read(page_paddr) {
        Some(p) => p,
        None => {
            if m.mem.paged() {
                if m.mem.read_u8(page_paddr).is_err() {
                    m.mem.missing = None;
                    return core::ptr::null();
                }
                match m.mem.subpage_ptr_read(page_paddr) {
                    Some(p) => p,
                    None => return core::ptr::null(),
                }
            } else {
                return core::ptr::null();
            }
        }
    };
    let vpn = vaddr >> 12;
    let slot = (vpn as usize) & (TLB_SIZE - 1);
    if m.tlb[slot].gen == m.tlb_gen && m.tlb[slot].vpn == vpn {
        m.tlb[slot].host_read_ptr = ptr;
        m.fast_tlb_read[slot] = FastTlbEntry {
            vpn,
            tag: rtag,
            host_ptr: ptr as *mut u8,
            _pad: 0,
        };
    }
    ptr
}

/// Cold C-ABI helper invoked by Cranelift JIT on a write FastTLB miss.
/// Translates `vaddr` via Sv39 (setting D bit if needed), rejects MMIO and executable pages,
/// demand-loads & dirties the 64 KiB RAM page, refills `fast_tlb_write` and `fast_tlb_read`,
/// and returns the 4 KiB host subpage pointer — or null to bail cleanly to the canonical interpreter.
#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
pub(crate) unsafe extern "C" fn rv64_jit_refill_write(
    machine_ptr: *mut core::ffi::c_void,
    vaddr: u64,
) -> *mut u8 {
    let m = unsafe { &mut *(machine_ptr as *mut RiscvMachine) };
    let wtag = m.fast_write_tag();
    if wtag == 0 {
        return core::ptr::null_mut();
    }
    let paddr = match m.translate(vaddr, AccessKind::Store) {
        Ok(p) => p,
        Err(_) => {
            m.mem.missing = None;
            return core::ptr::null_mut();
        }
    };
    let page_paddr = paddr & !0xfff;
    if !m.mem.in_ram(page_paddr, 0x1000) || m.is_exec_page(page_paddr) {
        return core::ptr::null_mut();
    }
    let Some(wp) = m.mem.subpage_ptr_write(page_paddr) else {
        m.mem.missing = None;
        return core::ptr::null_mut();
    };
    let vpn = vaddr >> 12;
    let slot = (vpn as usize) & (TLB_SIZE - 1);
    if m.tlb[slot].gen == m.tlb_gen && m.tlb[slot].vpn == vpn {
        m.tlb[slot].host_write_ptr = wp;
        m.tlb[slot].host_read_ptr = wp as *const u8;
        m.tlb[slot].write_epoch = m.mem.write_epoch;
        let rtag = m.fast_read_tag();
        m.fast_tlb_write[slot] = FastTlbEntry {
            vpn,
            tag: wtag,
            host_ptr: wp,
            _pad: 0,
        };
        m.fast_tlb_read[slot] = FastTlbEntry {
            vpn,
            tag: rtag,
            host_ptr: wp,
            _pad: 0,
        };
    }
    wp
}
