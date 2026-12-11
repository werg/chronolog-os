//! Deterministic MMIO devices for Linux-on-Chronolog:
//! - SiFive Test Finisher (`0x0010_0000`): clean guest shutdown/exit code
//! - CLINT (`0x0200_0000`): `msip`, deterministic `mtime`, `mtimecmp` (timer interrupts + WFI wakeup)
//! - PLIC (`0x0c00_0000`): deterministic priority/enable/claim/complete interrupt controller
//! - NS16550A UART (`0x1000_0000`): deterministic console TX output + RX FIFO input
//! - VMGENID + Deterministic RNG MMIO (`0x1000_4000`): 16-byte fork generation ID + deterministic SplitMix64 stream
//! - VirtIO-9P Mailbox (`0x1000_2000`): deterministic request/response ring for `virtio-9p` host bridge

use std::collections::VecDeque;

pub const TEST_FINISHER_BASE: u64 = 0x0010_0000;
pub const CLINT_BASE: u64 = 0x0200_0000;
pub const PLIC_BASE: u64 = 0x0c00_0000;
pub const UART_BASE: u64 = 0x1000_0000;
pub const VMGENID_BASE: u64 = 0x1000_4000;
pub const VIRTIO_9P_BASE: u64 = 0x1000_5000;

pub const IRQ_UART: u32 = 10;
pub const IRQ_VIRTIO_9P: u32 = 11;
pub const IRQ_VMGENID: u32 = 12;

#[derive(Clone, Debug)]
pub struct Clint {
    pub msip: u32,
    pub mtimecmp: u64,
    pub mtime: u64,
}

impl Clint {
    pub fn new() -> Self {
        Self {
            msip: 0,
            mtimecmp: u64::MAX,
            mtime: 0,
        }
    }

    pub fn timer_pending(&self) -> bool {
        self.mtime >= self.mtimecmp
    }

    pub fn read(&self, offset: u64) -> u64 {
        match offset {
            0x0000 => self.msip as u64,
            0x4000 => self.mtimecmp,
            0x4004 => self.mtimecmp >> 32,
            0xbff8 => self.mtime,
            0xbffc => self.mtime >> 32,
            _ => 0,
        }
    }

    pub fn write(&mut self, offset: u64, val: u64, size: usize) {
        match offset {
            0x0000 => self.msip = (val as u32) & 1,
            0x4000 => {
                if size == 8 {
                    self.mtimecmp = val;
                } else {
                    self.mtimecmp = (self.mtimecmp & 0xffff_ffff_0000_0000) | (val & 0xffff_ffff);
                }
            }
            0x4004 => {
                self.mtimecmp = (self.mtimecmp & 0x0000_0000_ffff_ffff) | ((val & 0xffff_ffff) << 32);
            }
            0xbff8 => {
                if size == 8 {
                    self.mtime = val;
                } else {
                    self.mtime = (self.mtime & 0xffff_ffff_0000_0000) | (val & 0xffff_ffff);
                }
            }
            0xbffc => {
                self.mtime = (self.mtime & 0x0000_0000_ffff_ffff) | ((val & 0xffff_ffff) << 32);
            }
            _ => {}
        }
    }
}

#[derive(Clone, Debug)]
pub struct Plic {
    pub priorities: [u32; 32],
    pub pending: u32,
    pub enable_m: u32,
    pub enable_s: u32,
    pub threshold_m: u32,
    pub threshold_s: u32,
    pub claimed: u32,
}

impl Plic {
    pub fn new() -> Self {
        Self {
            priorities: [1; 32],
            pending: 0,
            enable_m: 0,
            enable_s: 0,
            threshold_m: 0,
            threshold_s: 0,
            claimed: 0,
        }
    }

    pub fn raise(&mut self, irq: u32) {
        if irq > 0 && irq < 32 {
            self.pending |= 1u32 << irq;
        }
    }

    #[inline]
    pub fn highest_pending(&self, enable: u32, threshold: u32) -> u32 {
        let mut active = (self.pending & enable & !self.claimed) & !1u32;
        if active == 0 {
            return 0;
        }
        let mut best_irq = 0u32;
        let mut best_prio = threshold;
        while active != 0 {
            let irq = active.trailing_zeros();
            active &= active - 1;
            let prio = self.priorities[irq as usize];
            if prio > best_prio {
                best_prio = prio;
                best_irq = irq;
            }
        }
        best_irq
    }

    pub fn m_ext_pending(&self) -> bool {
        self.highest_pending(self.enable_m, self.threshold_m) != 0
    }

    pub fn s_ext_pending(&self) -> bool {
        self.highest_pending(self.enable_s, self.threshold_s) != 0
    }

    pub fn read(&mut self, offset: u64) -> u32 {
        match offset {
            0x0000..=0x007c => self.priorities[(offset / 4) as usize],
            0x1000 => self.pending,
            0x2000 => self.enable_m,
            0x2080 => self.enable_s,
            0x200000 => self.threshold_m,
            0x200004 => {
                let irq = self.highest_pending(self.enable_m, self.threshold_m);
                if irq != 0 {
                    self.pending &= !(1u32 << irq);
                    self.claimed |= 1u32 << irq;
                }
                irq
            }
            0x201000 => self.threshold_s,
            0x201004 => {
                let irq = self.highest_pending(self.enable_s, self.threshold_s);
                if irq != 0 {
                    self.pending &= !(1u32 << irq);
                    self.claimed |= 1u32 << irq;
                }
                irq
            }
            _ => 0,
        }
    }

    pub fn write(&mut self, offset: u64, val: u32) {
        match offset {
            0x0000..=0x007c => self.priorities[(offset / 4) as usize] = val,
            0x2000 => self.enable_m = val,
            0x2080 => self.enable_s = val,
            0x200000 => self.threshold_m = val,
            0x200004 => {
                if val > 0 && val < 32 {
                    self.claimed &= !(1u32 << val);
                }
            }
            0x201000 => self.threshold_s = val,
            0x201004 => {
                if val > 0 && val < 32 {
                    self.claimed &= !(1u32 << val);
                }
            }
            _ => {}
        }
    }
}

#[derive(Clone, Debug)]
pub struct Uart16550 {
    pub rx: VecDeque<u8>,
    pub tx: Vec<u8>,
    pub ier: u8,
    pub lcr: u8,
    pub mcr: u8,
    pub scr: u8,
    pub thre_ip: bool,
}

impl Uart16550 {
    pub fn new() -> Self {
        Self {
            rx: VecDeque::new(),
            tx: Vec::new(),
            ier: 0,
            lcr: 0,
            mcr: 0,
            scr: 0,
            thre_ip: false,
        }
    }

    pub fn push_input(&mut self, bytes: &[u8]) {
        self.rx.extend(bytes);
    }

    pub fn irq_pending(&self) -> bool {
        ((self.ier & 1) != 0 && !self.rx.is_empty()) || ((self.ier & 2) != 0 && self.thre_ip)
    }

    pub fn read(&mut self, offset: u64) -> u8 {
        match offset {
            0 => self.rx.pop_front().unwrap_or(0),
            1 => self.ier,
            2 => {
                if !self.rx.is_empty() && (self.ier & 1) != 0 {
                    0x04 // Received Data Available
                } else if self.thre_ip && (self.ier & 2) != 0 {
                    self.thre_ip = false;
                    0x02 // Transmitter Holding Register Empty
                } else {
                    0x01 // No interrupt pending
                }
            }
            3 => self.lcr,
            4 => self.mcr,
            // LSR: bit 0 = data ready, bit 5 = THR empty, bit 6 = TEMT
            5 => 0x60 | if !self.rx.is_empty() { 0x01 } else { 0x00 },
            6 => 0xb0, // MSR: DCD | DSR | CTS
            7 => self.scr,
            _ => 0,
        }
    }

    pub fn write(&mut self, offset: u64, val: u8) {
        match offset {
            0 => {
                if (self.lcr & 0x80) == 0 {
                    self.tx.push(val);
                    self.thre_ip = true;
                }
            }
            1 => {
                if (self.lcr & 0x80) == 0 {
                    if (val & 2) != 0 {
                        self.thre_ip = true;
                    }
                    self.ier = val;
                }
            }
            3 => self.lcr = val,
            4 => self.mcr = val,
            7 => self.scr = val,
            _ => {}
        }
    }
}

/// Deterministic `vmgenid` + PRNG MMIO device (supports secret-free golden snapshots & fork re-seeding).
#[derive(Clone, Debug)]
pub struct VmGenIdAndRng {
    pub vmgenid: [u8; 16],
    pub rng_state: u64,
    pub fork_generation: u64,
}

impl VmGenIdAndRng {
    pub fn new(vmgenid: [u8; 16], seed: u64) -> Self {
        Self {
            vmgenid,
            rng_state: seed,
            fork_generation: 0,
        }
    }

    pub fn activate_fork(&mut self, new_vmgenid: [u8; 16], new_seed: u64) {
        self.vmgenid = new_vmgenid;
        self.rng_state = new_seed;
        self.fork_generation = self.fork_generation.wrapping_add(1);
    }

    pub fn next_u64(&mut self) -> u64 {
        // Canonical deterministic SplitMix64 (zero host entropy!)
        self.rng_state = self.rng_state.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.rng_state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    pub fn read_u64(&mut self, offset: u64) -> u64 {
        match offset {
            0x00 => u64::from_le_bytes(self.vmgenid[0..8].try_into().unwrap()),
            0x08 => u64::from_le_bytes(self.vmgenid[8..16].try_into().unwrap()),
            0x10 => self.fork_generation,
            0x18 => self.next_u64(),
            _ => 0,
        }
    }
}

/// Minimal deterministic VirtIO-9P mailbox (guest writes req_addr/req_len & rings doorbell;
/// machine yields `StopReason::Virtio9pRequest` so the host `virtio-9p` bridge answers against `chronolog/vfs`!).
#[derive(Clone, Debug)]
pub struct Virtio9pMailbox {
    pub req_addr: u64,
    pub req_len: u32,
    pub resp_addr: u64,
    pub resp_len: u32,
    pub status: u32,
    pub pending_request: bool,
}

impl Virtio9pMailbox {
    pub fn new() -> Self {
        Self {
            req_addr: 0,
            req_len: 0,
            resp_addr: 0,
            resp_len: 0,
            status: 0,
            pending_request: false,
        }
    }

    pub fn read_u64(&self, offset: u64) -> u64 {
        match offset {
            0x00 => 0x7472_6976, // VirtIO magic "virt"
            0x04 => 2,           // Version 2
            0x08 => 9,           // Device ID 9 (9P transport)
            0x10 => self.req_addr,
            0x18 => self.req_len as u64,
            0x20 => self.resp_addr,
            0x28 => self.resp_len as u64,
            0x30 => self.status as u64,
            _ => 0,
        }
    }

    pub fn write_u64(&mut self, offset: u64, val: u64) {
        match offset {
            0x10 => self.req_addr = val,
            0x18 => self.req_len = val as u32,
            0x20 => self.resp_addr = val,
            0x28 => self.resp_len = val as u32,
            0x30 => {
                // Writing 1 to doorbell submits a 9P2000.L request
                if val == 1 {
                    self.status = 1;
                    self.pending_request = true;
                }
            }
            _ => {}
        }
    }
}
