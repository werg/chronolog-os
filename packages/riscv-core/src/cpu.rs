//! Deterministic RISC-V CPU core supporting both:
//! - `GuestProfile::Rv64gcLp64d` (RV64IMACFD + Zicsr + Zifencei + M/S/U + Sv39 MMU)
//! - `GuestProfile::Rv32imaSoft` (RV32IMA + Zicsr + M/S/U micro-profile)

use crate::devices::{
    Clint, Plic, Uart16550, Virtio9pMailbox, VmGenIdAndRng,
    CLINT_BASE, IRQ_UART, IRQ_VIRTIO_9P, IRQ_VMGENID, PLIC_BASE,
    TEST_FINISHER_BASE, UART_BASE, VIRTIO_9P_BASE, VMGENID_BASE,
};
use crate::memory::{PagedMemory, RAM_BASE};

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
    /// Clean poweroff via SiFive test finisher or EBREAK halt.
    Halted { exit_code: i32 },
    /// Unhandled fatal trap.
    FatalTrap { cause: u64, tval: u64, pc: u64 },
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
const CSR_SSCRATCH: u16 = 0x140;
const CSR_SEPC: u16 = 0x141;
const CSR_SCAUSE: u16 = 0x142;
const CSR_STVAL: u16 = 0x143;
const CSR_SIP: u16 = 0x144;
const CSR_SATP: u16 = 0x180;
const CSR_MSTATUS: u16 = 0x300;
const CSR_MISA: u16 = 0x301;
const CSR_MEDELEG: u16 = 0x302;
const CSR_MIDELEG: u16 = 0x303;
const CSR_MIE: u16 = 0x304;
const CSR_MTVEC: u16 = 0x305;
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
const CSR_MHARTID: u16 = 0xf14;

const SSTATUS_MASK: u64 = 0x0000_0003_000d_e122;
const SIP_MASK: u64 = 0x222;
const CANONICAL_F32_NAN: u32 = 0x7fc0_0000;
const CANONICAL_F64_NAN: u64 = 0x7ff8_0000_0000_0000;

#[inline]
fn sext(val: u64, bits: u32) -> u64 {
    let shift = 64 - bits;
    ((val << shift) as i64 >> shift) as u64
}

#[inline]
fn canon_f64(v: f64) -> u64 {
    if v.is_nan() { CANONICAL_F64_NAN } else { v.to_bits() }
}

#[inline]
fn canon_f32(v: f32) -> u64 {
    let bits = if v.is_nan() { CANONICAL_F32_NAN } else { v.to_bits() };
    // NaN-boxing for RV64D
    0xffff_ffff_0000_0000u64 | (bits as u64)
}

#[derive(Clone, Debug)]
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
    pub mcycle: u64,
    pub minstret: u64,
    pub reservation: Option<u64>,
    pub halted: Option<i32>,
    pub wfi: bool,
    pub mem: PagedMemory,
    pub clint: Clint,
    pub plic: Plic,
    pub uart: Uart16550,
    pub virtio9p: Virtio9pMailbox,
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
            mcycle: 0,
            minstret: 0,
            reservation: None,
            halted: None,
            wfi: false,
            mem: PagedMemory::new(ram_size),
            clint: Clint::new(),
            plic: Plic::new(),
            uart: Uart16550::new(),
            virtio9p: Virtio9pMailbox::new(),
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

    /// Push console stdin bytes into UART RX FIFO and raise `IRQ_UART`.
    pub fn push_uart_input(&mut self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.uart.push_input(bytes);
            if (self.uart.ier & 1) != 0 {
                self.plic.raise(IRQ_UART);
            }
            self.wfi = false;
        }
    }

    /// Drain UART TX bytes produced since last drain.
    pub fn drain_uart_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.uart.tx)
    }

    /// Translate virtual address through Sv39 3-level page table (when S/U mode and satp.MODE == 8).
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
                if need_a || need_d {
                    let mut new_pte = pte | 64;
                    if matches!(kind, AccessKind::Store) {
                        new_pte |= 128;
                    }
                    let _ = self.mem.write_u64(pte_addr, new_pte);
                }
                let page_mask = (1u64 << (12 + level * 9)) - 1;
                let paddr = ((ppn_all << 12) & !page_mask) | (vaddr & page_mask);
                return Ok(paddr);
            }
            a = ((pte >> 10) & 0x0000_0fff_ffff_ffff) << 12;
        }
        Err((pf_cause, vaddr))
    }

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
        if paddr >= CLINT_BASE && paddr < CLINT_BASE + 0x10000 {
            return Ok(self.clint.read(paddr - CLINT_BASE));
        }
        if paddr >= PLIC_BASE && paddr < PLIC_BASE + 0x400000 {
            return Ok(self.plic.read(paddr - PLIC_BASE) as u64);
        }
        if paddr >= UART_BASE && paddr < UART_BASE + 0x100 {
            return Ok(self.uart.read(paddr - UART_BASE) as u64);
        }
        if paddr >= VIRTIO_9P_BASE && paddr < VIRTIO_9P_BASE + 0x1000 {
            return Ok(self.virtio9p.read_u64(paddr - VIRTIO_9P_BASE));
        }
        if paddr >= VMGENID_BASE && paddr < VMGENID_BASE + 0x100 {
            return Ok(self.vmgenid.read_u64(paddr - VMGENID_BASE));
        }
        Err(())
    }

    fn bus_write(&mut self, paddr: u64, size: usize, val: u64) -> Result<(), ()> {
        if self.mem.in_ram(paddr, size as u64) {
            return match size {
                1 => self.mem.write_u8(paddr, val as u8),
                2 => self.mem.write_u16(paddr, val as u16),
                4 => self.mem.write_u32(paddr, val as u32),
                8 => self.mem.write_u64(paddr, val),
                _ => Err(()),
            };
        }
        if paddr == TEST_FINISHER_BASE {
            let code = (val & 0xffff) as u32;
            if code == 0x5555 {
                self.halted = Some(0);
                return Ok(());
            } else if code == 0x3333 {
                self.halted = Some(((val >> 16) as u16) as i32);
                return Ok(());
            }
            return Ok(());
        }
        if paddr >= CLINT_BASE && paddr < CLINT_BASE + 0x10000 {
            self.clint.write(paddr - CLINT_BASE, val, size);
            return Ok(());
        }
        if paddr >= PLIC_BASE && paddr < PLIC_BASE + 0x400000 {
            self.plic.write(paddr - PLIC_BASE, val as u32);
            return Ok(());
        }
        if paddr >= UART_BASE && paddr < UART_BASE + 0x100 {
            self.uart.write(paddr - UART_BASE, val as u8);
            return Ok(());
        }
        if paddr >= VIRTIO_9P_BASE && paddr < VIRTIO_9P_BASE + 0x1000 {
            self.virtio9p.write_u64(paddr - VIRTIO_9P_BASE, val);
            return Ok(());
        }
        Err(())
    }

    fn load(&mut self, vaddr: u64, size: usize) -> Result<u64, (u64, u64)> {
        let paddr = self.translate(vaddr, AccessKind::Load)?;
        self.bus_read(paddr, size).map_err(|_| (5u64, vaddr))
    }

    fn store(&mut self, vaddr: u64, size: usize, val: u64) -> Result<(), (u64, u64)> {
        let paddr = self.translate(vaddr, AccessKind::Store)?;
        self.bus_write(paddr, size, val).map_err(|_| (7u64, vaddr))
    }

    fn effective_mip(&self) -> u64 {
        let mut ip = self.mip;
        if self.clint.msip != 0 { ip |= 1 << 3; } else { ip &= !(1 << 3); }
        if self.clint.timer_pending() { ip |= 1 << 7; } else { ip &= !(1 << 7); }
        if self.plic.m_ext_pending() { ip |= 1 << 11; } else { ip &= !(1 << 11); }
        if self.plic.s_ext_pending() { ip |= 1 << 9; } else { ip &= !(1 << 9); }
        ip
    }

    fn read_csr(&self, addr: u16) -> u64 {
        match addr {
            CSR_FFLAGS => (self.fcsr & 0x1f) as u64,
            CSR_FRM => ((self.fcsr >> 5) & 0x7) as u64,
            CSR_FCSR => self.fcsr as u64,
            CSR_SSTATUS => self.mstatus & SSTATUS_MASK,
            CSR_SIE => self.mie & self.mideleg,
            CSR_STVEC => self.stvec,
            CSR_SSCRATCH => self.sscratch,
            CSR_SEPC => self.sepc,
            CSR_SCAUSE => self.scause,
            CSR_STVAL => self.stval,
            CSR_SIP => self.effective_mip() & self.mideleg,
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
            CSR_MSCRATCH => self.mscratch,
            CSR_MEPC => self.mepc,
            CSR_MCAUSE => self.mcause,
            CSR_MTVAL => self.mtval,
            CSR_MIP => self.effective_mip(),
            CSR_MCYCLE | CSR_CYCLE => self.mcycle,
            CSR_TIME => self.clint.mtime,
            CSR_MINSTRET | CSR_INSTRET => self.minstret,
            CSR_MHARTID => 0,
            _ => 0,
        }
    }

    fn write_csr(&mut self, addr: u16, val: u64) {
        match addr {
            CSR_FFLAGS => self.fcsr = (self.fcsr & !0x1f) | ((val as u32) & 0x1f),
            CSR_FRM => self.fcsr = (self.fcsr & !0xe0) | (((val as u32) & 0x7) << 5),
            CSR_FCSR => self.fcsr = (val as u32) & 0xff,
            CSR_SSTATUS => self.mstatus = (self.mstatus & !SSTATUS_MASK) | (val & SSTATUS_MASK),
            CSR_SIE => self.mie = (self.mie & !self.mideleg) | (val & self.mideleg),
            CSR_STVEC => self.stvec = val,
            CSR_SSCRATCH => self.sscratch = val,
            CSR_SEPC => self.sepc = val & !1,
            CSR_SCAUSE => self.scause = val,
            CSR_STVAL => self.stval = val,
            CSR_SIP => self.mip = (self.mip & !(self.mideleg & SIP_MASK)) | (val & self.mideleg & SIP_MASK),
            CSR_SATP => self.satp = val,
            CSR_MSTATUS => self.mstatus = val,
            CSR_MEDELEG => self.medeleg = val,
            CSR_MIDELEG => self.mideleg = val,
            CSR_MIE => self.mie = val,
            CSR_MTVEC => self.mtvec = val,
            CSR_MSCRATCH => self.mscratch = val,
            CSR_MEPC => self.mepc = val & !1,
            CSR_MCAUSE => self.mcause = val,
            CSR_MTVAL => self.mtval = val,
            CSR_MIP => self.mip = (self.mip & !SIP_MASK) | (val & SIP_MASK),
            CSR_MCYCLE => self.mcycle = val,
            CSR_MINSTRET => self.minstret = val,
            _ => {}
        }
    }

    fn take_trap(&mut self, cause: u64, tval: u64, is_interrupt: bool) {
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

    /// Execute up to `max_cycles` deterministic instructions, returning an explicit `StopReason`.
    pub fn step(&mut self, max_cycles: u64) -> StopReason {
        for _ in 0..max_cycles {
            if let Some(code) = self.halted {
                return StopReason::Halted { exit_code: code };
            }
            if self.virtio9p.pending_request {
                return StopReason::Virtio9pRequest {
                    req_addr: self.virtio9p.req_addr,
                    req_len: self.virtio9p.req_len,
                    resp_addr: self.virtio9p.resp_addr,
                };
            }
            if self.check_interrupts() {
                continue;
            }
            if self.wfi {
                let wake_at_mtime = if self.clint.mtimecmp != u64::MAX {
                    Some(self.clint.mtimecmp)
                } else {
                    None
                };
                return StopReason::WfiWait { wake_at_mtime };
            }

            let fetch_pc = self.pc;
            let paddr = match self.translate(fetch_pc, AccessKind::Fetch) {
                Ok(p) => p,
                Err((cause, tval)) => {
                    self.take_trap(cause, tval, false);
                    continue;
                }
            };
            let half = match self.bus_read(paddr, 2) {
                Ok(v) => v as u16,
                Err(_) => {
                    self.take_trap(1, fetch_pc, false);
                    continue;
                }
            };
            let (inst, inst_len): (u32, u64) = if (half & 0x3) != 0x3 {
                if self.is_rv32() {
                    self.take_trap(2, half as u64, false);
                    continue;
                }
                match expand_rvc(half) {
                    Some(expanded) => (expanded, 2),
                    None => {
                        self.take_trap(2, half as u64, false);
                        continue;
                    }
                }
            } else {
                let hi_paddr = match self.translate(fetch_pc.wrapping_add(2), AccessKind::Fetch) {
                    Ok(p) => p,
                    Err((cause, tval)) => {
                        self.take_trap(cause, tval, false);
                        continue;
                    }
                };
                let hi = match self.bus_read(hi_paddr, 2) {
                    Ok(v) => v as u16,
                    Err(_) => {
                        self.take_trap(1, fetch_pc.wrapping_add(2), false);
                        continue;
                    }
                };
                (((hi as u32) << 16) | (half as u32), 4)
            };

            self.mcycle = self.mcycle.wrapping_add(1);
            self.minstret = self.minstret.wrapping_add(1);
            self.clint.mtime = self.clint.mtime.wrapping_add(1);

            if let Err((cause, tval)) = self.exec_inst(inst, inst_len) {
                self.take_trap(cause, tval, false);
            }
            self.x[0] = 0;

            if let Some(code) = self.halted {
                return StopReason::Halted { exit_code: code };
            }
            if self.virtio9p.pending_request {
                return StopReason::Virtio9pRequest {
                    req_addr: self.virtio9p.req_addr,
                    req_len: self.virtio9p.req_len,
                    resp_addr: self.virtio9p.resp_addr,
                };
            }
            if self.wfi {
                let wake_at_mtime = if self.clint.mtimecmp != u64::MAX {
                    Some(self.clint.mtimecmp)
                } else {
                    None
                };
                return StopReason::WfiWait { wake_at_mtime };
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
                            self.mstatus &= !(3 << 11);
                            self.pc = self.mepc;
                        }
                        0x1020_0073 => {
                            // SRET
                            let spie = (self.mstatus >> 5) & 1;
                            self.mstatus = (self.mstatus & !(1 << 1)) | (spie << 1);
                            self.mstatus |= 1 << 5;
                            let spp = ((self.mstatus >> 8) & 1) as u8;
                            self.mode = if spp == 1 { PrivMode::Supervisor } else { PrivMode::User };
                            self.mstatus &= !(1 << 8);
                            self.pc = self.sepc;
                        }
                        0x1050_0073 => {
                            // WFI: park CPU until an interrupt or logical mtime advance
                            self.wfi = true;
                            self.pc = next_pc;
                        }
                        _ if funct7 == 0x09 => {
                            // SFENCE.VMA (no-op without TLB cache; strictly coherent!)
                            self.pc = next_pc;
                        }
                        _ => return Err((2, inst as u64)),
                    }
                } else {
                    let csr = ((inst >> 20) & 0xfff) as u16;
                    let old = self.read_csr(csr);
                    let zimm = rs1 as u64;
                    let src = self.x[rs1];
                    match funct3 {
                        1 => { self.write_x(rd, old); self.write_csr(csr, src); } // CSRRW
                        2 => { self.write_x(rd, old); if rs1 != 0 { self.write_csr(csr, old | src); } } // CSRRS
                        3 => { self.write_x(rd, old); if rs1 != 0 { self.write_csr(csr, old & !src); } } // CSRRC
                        5 => { self.write_x(rd, old); self.write_csr(csr, zimm); } // CSRRWI
                        6 => { self.write_x(rd, old); if rs1 != 0 { self.write_csr(csr, old | zimm); } } // CSRRSI
                        7 => { self.write_x(rd, old); if rs1 != 0 { self.write_csr(csr, old & !zimm); } } // CSRRCI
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

    fn exec_fp(&mut self, inst: u32, rd: usize, rs1: usize, rs2: usize, funct3: u32, funct7: u32) -> Result<(), (u64, u64)> {
        let f1_s = f32::from_bits(self.f[rs1] as u32);
        let f2_s = f32::from_bits(self.f[rs2] as u32);
        let f1_d = f64::from_bits(self.f[rs1]);
        let f2_d = f64::from_bits(self.f[rs2]);
        match funct7 {
            0x00 => self.f[rd] = canon_f32(f1_s + f2_s),
            0x04 => self.f[rd] = canon_f32(f1_s - f2_s),
            0x08 => self.f[rd] = canon_f32(f1_s * f2_s),
            0x0c => self.f[rd] = canon_f32(f1_s / f2_s),
            0x2c => self.f[rd] = canon_f32(f1_s.sqrt()),
            0x01 => self.f[rd] = canon_f64(f1_d + f2_d),
            0x05 => self.f[rd] = canon_f64(f1_d - f2_d),
            0x09 => self.f[rd] = canon_f64(f1_d * f2_d),
            0x0d => self.f[rd] = canon_f64(f1_d / f2_d),
            0x2d => self.f[rd] = canon_f64(f1_d.sqrt()),
            0x20 => self.f[rd] = canon_f32(f1_d as f32), // FCVT.S.D
            0x21 => self.f[rd] = canon_f64(f1_s as f64), // FCVT.D.S
            0x60 => {
                // FCVT.{W,WU,L,LU}.S
                let v = match rs2 {
                    0 => sext((f1_s as i32) as u64, 32),
                    1 => sext((f1_s as u32) as u64, 32),
                    2 => (f1_s as i64) as u64,
                    3 => f1_s as u64,
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, v);
            }
            0x61 => {
                // FCVT.{W,WU,L,LU}.D
                let v = match rs2 {
                    0 => sext((f1_d as i32) as u64, 32),
                    1 => sext((f1_d as u32) as u64, 32),
                    2 => (f1_d as i64) as u64,
                    3 => f1_d as u64,
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, v);
            }
            0x68 => {
                // FCVT.S.{W,WU,L,LU}
                self.f[rd] = match rs2 {
                    0 => canon_f32((self.x[rs1] as i32) as f32),
                    1 => canon_f32((self.x[rs1] as u32) as f32),
                    2 => canon_f32((self.x[rs1] as i64) as f32),
                    3 => canon_f32(self.x[rs1] as f32),
                    _ => return Err((2, inst as u64)),
                };
            }
            0x69 => {
                // FCVT.D.{W,WU,L,LU}
                self.f[rd] = match rs2 {
                    0 => canon_f64((self.x[rs1] as i32) as f64),
                    1 => canon_f64((self.x[rs1] as u32) as f64),
                    2 => canon_f64((self.x[rs1] as i64) as f64),
                    3 => canon_f64(self.x[rs1] as f64),
                    _ => return Err((2, inst as u64)),
                };
            }
            0x70 if funct3 == 0 => self.write_x(rd, sext(self.f[rs1] & 0xffff_ffff, 32)), // FMV.X.W
            0x71 if funct3 == 0 => self.write_x(rd, self.f[rs1]), // FMV.X.D
            0x78 if funct3 == 0 => self.f[rd] = 0xffff_ffff_0000_0000 | (self.x[rs1] & 0xffff_ffff), // FMV.W.X
            0x79 if funct3 == 0 => self.f[rd] = self.x[rs1], // FMV.D.X
            0x50 => {
                let b = match funct3 {
                    2 => f1_s == f2_s,
                    1 => f1_s < f2_s,
                    0 => f1_s <= f2_s,
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, if b { 1 } else { 0 });
            }
            0x51 => {
                let b = match funct3 {
                    2 => f1_d == f2_d,
                    1 => f1_d < f2_d,
                    0 => f1_d <= f2_d,
                    _ => return Err((2, inst as u64)),
                };
                self.write_x(rd, if b { 1 } else { 0 });
            }
            _ => return Err((2, inst as u64)),
        }
        Ok(())
    }
}

/// Expand standard 16-bit RV64C compressed instructions to their 32-bit RV64 equivalents.
fn expand_rvc(c: u16) -> Option<u32> {
    let op = c & 0x3;
    let f3 = (c >> 13) & 0x7;
    let rdp = 8 + (((c >> 2) & 0x7) as u32);
    let rs1p = 8 + (((c >> 7) & 0x7) as u32);
    match (op, f3) {
        // C.ADDI4SPN
        (0, 0) => {
            let imm = (((c >> 6) & 1) << 2)
                | (((c >> 5) & 1) << 3)
                | (((c >> 11) & 3) << 4)
                | (((c >> 7) & 0xf) << 6);
            if imm == 0 { return None; }
            Some(((imm as u32) << 20) | (2 << 15) | (rdp << 7) | 0x13)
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
        // C.SW
        (0, 6) => {
            let imm = (((c >> 6) & 1) << 2) | (((c >> 10) & 7) << 3) | (((c >> 5) & 1) << 6);
            Some((((imm as u32) >> 5) << 25) | (rdp << 20) | (rs1p << 15) | (2 << 12) | (((imm as u32) & 0x1f) << 7) | 0x23)
        }
        // C.SD
        (0, 7) => {
            let imm = (((c >> 10) & 7) << 3) | (((c >> 5) & 3) << 6);
            Some((((imm as u32) >> 5) << 25) | (rdp << 20) | (rs1p << 15) | (3 << 12) | (((imm as u32) & 0x1f) << 7) | 0x23)
        }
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
        _ => None,
    }
}
