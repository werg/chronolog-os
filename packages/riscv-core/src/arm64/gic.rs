//! Deterministic single-CPU GICv2 (distributor at `0x0800_0000`, CPU interface at `0x0801_0000`).
//!
//! 64 interrupt IDs: SGIs 0..15 (accepted, never generated), PPIs 16..31 (generic-timer lines are
//! level inputs), SPIs 32..63 (platform devices, latched on `raise_spi`). Priority, PMR, running
//! priority, enable/pending/active state and IAR/EOIR handshakes follow the GICv2 spec closely
//! enough for Linux's `irq-gic.c` (EOImode 0).

pub const GICD_BASE: u64 = 0x0800_0000;
pub const GICC_BASE: u64 = 0x0801_0000;
pub const NUM_IRQS: usize = 64;
pub const SPI_BASE: u32 = 32;
pub const PPI_VTIMER: u32 = 27;
pub const PPI_PTIMER: u32 = 30;
const SPURIOUS: u32 = 1023;

#[derive(Clone, Debug)]
pub struct Gic {
    pub dist_ctlr: u32,
    pub cpu_ctlr: u32,
    pub pmr: u32,
    pub bpr: u32,
    pub enabled: u64,
    /// Latched pending state (edge / software-pended / SPI raises)
    pub pending: u64,
    /// Live level of level-sensitive inputs (timer PPIs)
    pub level: u64,
    pub active: u64,
    pub priority: [u8; NUM_IRQS],
    pub targets: [u8; NUM_IRQS],
    pub cfg: [u32; NUM_IRQS / 16],
    /// Stack of active interrupt IDs (preemption order) for running-priority computation
    pub active_stack: Vec<u32>,
}

impl Default for Gic {
    fn default() -> Self {
        Self::new()
    }
}

impl Gic {
    pub fn new() -> Self {
        Self {
            dist_ctlr: 0,
            cpu_ctlr: 0,
            pmr: 0,
            bpr: 2,
            enabled: 0xffff, // SGIs always enabled
            pending: 0,
            level: 0,
            active: 0,
            priority: [0; NUM_IRQS],
            targets: [1; NUM_IRQS],
            cfg: [0xaaaa_aaaa, 0, 0, 0],
            active_stack: Vec::new(),
        }
    }

    #[inline]
    pub fn raise_spi(&mut self, irq: u32) {
        let id = SPI_BASE + irq;
        if (id as usize) < NUM_IRQS {
            self.pending |= 1u64 << id;
        }
    }

    #[inline]
    pub fn set_ppi_level(&mut self, id: u32, high: bool) {
        if high {
            self.level |= 1u64 << id;
        } else {
            self.level &= !(1u64 << id);
        }
    }

    #[inline]
    fn running_priority(&self) -> u32 {
        self.active_stack.iter().map(|&i| self.priority[i as usize] as u32).min().unwrap_or(0x100)
    }

    /// Highest-priority pending+enabled+inactive interrupt that beats PMR and running priority.
    #[inline]
    fn highest_pending(&self) -> Option<u32> {
        let cand = (self.pending | self.level) & self.enabled & !self.active;
        if cand == 0 {
            return None;
        }
        let mut best: Option<(u32, u32)> = None;
        let mut bits = cand;
        while bits != 0 {
            let id = bits.trailing_zeros();
            bits &= bits - 1;
            let p = self.priority[id as usize] as u32;
            if best.map_or(true, |(_, bp)| p < bp) {
                best = Some((id, p));
            }
        }
        let (id, p) = best?;
        if p < self.pmr && p < self.running_priority() {
            Some(id)
        } else {
            None
        }
    }

    /// Is the IRQ line to the CPU asserted?
    #[inline]
    pub fn irq_signal(&self) -> bool {
        if (self.dist_ctlr & 1) == 0 || (self.cpu_ctlr & 1) == 0 {
            return false;
        }
        if ((self.pending | self.level) & self.enabled & !self.active) == 0 {
            return false;
        }
        self.highest_pending().is_some()
    }

    fn acknowledge(&mut self) -> u32 {
        if (self.dist_ctlr & 1) == 0 || (self.cpu_ctlr & 1) == 0 {
            return SPURIOUS;
        }
        match self.highest_pending() {
            Some(id) => {
                self.pending &= !(1u64 << id);
                self.active |= 1u64 << id;
                self.active_stack.push(id);
                id
            }
            None => SPURIOUS,
        }
    }

    fn end_of_interrupt(&mut self, id: u32) {
        if (id as usize) < NUM_IRQS {
            self.active &= !(1u64 << id);
            if let Some(pos) = self.active_stack.iter().rposition(|&i| i == id) {
                self.active_stack.remove(pos);
            }
        }
    }

    fn bitmap_read(bits: u64, word: u64) -> u32 {
        if word < 2 { (bits >> (32 * word)) as u32 } else { 0 }
    }

    pub fn dist_read(&self, off: u64, size: usize) -> u32 {
        match off {
            0x000 => self.dist_ctlr,
            0x004 => ((NUM_IRQS as u32 / 32) - 1) & 0x1f, // ITLinesNumber, CPUNumber = 0
            0x008 => 0x0200_043b,
            0x080..=0x0fc => 0,
            0x100..=0x17c => Self::bitmap_read(self.enabled, (off - 0x100) / 4),
            0x180..=0x1fc => Self::bitmap_read(self.enabled, (off - 0x180) / 4),
            0x200..=0x27c => Self::bitmap_read(self.pending | self.level, (off - 0x200) / 4),
            0x280..=0x2fc => Self::bitmap_read(self.pending | self.level, (off - 0x280) / 4),
            0x300..=0x37c => Self::bitmap_read(self.active, (off - 0x300) / 4),
            0x380..=0x3fc => Self::bitmap_read(self.active, (off - 0x380) / 4),
            0x400..=0x7fb => Self::bytes_read(&self.priority, (off - 0x400) as usize, size),
            0x800..=0xbfb => {
                let base = (off - 0x800) as usize;
                Self::bytes_read(&self.targets, base, size)
            }
            0xc00..=0xcfc => self.cfg.get(((off - 0xc00) / 4) as usize).copied().unwrap_or(0),
            0xfe8 => 0x2b, // ICPIDR2: GICv2
            _ => 0,
        }
    }

    fn bytes_read(arr: &[u8], base: usize, size: usize) -> u32 {
        let mut v = 0u32;
        for i in 0..size.min(4) {
            v |= (arr.get(base + i).copied().unwrap_or(0) as u32) << (8 * i);
        }
        v
    }

    fn bytes_write(arr: &mut [u8], base: usize, size: usize, val: u32) {
        for i in 0..size.min(4) {
            if let Some(b) = arr.get_mut(base + i) {
                *b = (val >> (8 * i)) as u8;
            }
        }
    }

    pub fn dist_write(&mut self, off: u64, size: usize, val: u32) {
        let word = |o: u64| -> u32 { ((o / 4) * 32) as u32 };
        match off {
            0x000 => self.dist_ctlr = val & 1,
            0x100..=0x17c => {
                let sh = word(off - 0x100);
                if sh < 64 {
                    self.enabled |= (val as u64) << sh;
                }
            }
            0x180..=0x1fc => {
                let sh = word(off - 0x180);
                if sh < 64 {
                    self.enabled &= !((val as u64) << sh);
                    self.enabled |= 0xffff;
                }
            }
            0x200..=0x27c => {
                let sh = word(off - 0x200);
                if sh < 64 {
                    self.pending |= (val as u64) << sh;
                }
            }
            0x280..=0x2fc => {
                let sh = word(off - 0x280);
                if sh < 64 {
                    self.pending &= !((val as u64) << sh);
                }
            }
            0x300..=0x37c => {
                let sh = word(off - 0x300);
                if sh < 64 {
                    self.active |= (val as u64) << sh;
                }
            }
            0x380..=0x3fc => {
                let sh = word(off - 0x380);
                if sh < 64 {
                    let clr = (val as u64) << sh;
                    self.active &= !clr;
                    self.active_stack.retain(|&i| (clr >> i) & 1 == 0);
                }
            }
            0x400..=0x7fb => Self::bytes_write(&mut self.priority, (off - 0x400) as usize, size, val),
            0x820..=0xbfb => Self::bytes_write(&mut self.targets, (off - 0x800) as usize, size, val),
            0xc00..=0xcfc => {
                let i = ((off - 0xc00) / 4) as usize;
                if i >= 1 && i < self.cfg.len() {
                    self.cfg[i] = val;
                }
            }
            _ => {}
        }
    }

    pub fn cpu_read(&mut self, off: u64) -> u32 {
        match off {
            0x00 => self.cpu_ctlr,
            0x04 => self.pmr,
            0x08 => self.bpr,
            0x0c => self.acknowledge(),
            0x14 => self.running_priority().min(0xff),
            0x18 => self.highest_pending().unwrap_or(SPURIOUS),
            0xfc => 0x0202_043b,
            _ => 0,
        }
    }

    pub fn cpu_write(&mut self, off: u64, val: u32) {
        match off {
            0x00 => self.cpu_ctlr = val & 0x3ff,
            0x04 => self.pmr = val & 0xff,
            0x08 => self.bpr = val & 7,
            0x10 => self.end_of_interrupt(val & 0x3ff),
            0x1000 => {} // GICC_DIR (EOImode 1 unused)
            _ => {}
        }
    }
}
