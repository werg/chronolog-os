//! Complete deterministic machine snapshot format (`chronolog-rv-snap/v1`).
//!
//! Captures EVERY architectural register, CSR, privilege mode, LR/SC reservation,
//! CLINT (`msip`, `mtime`, `mtimecmp`), PLIC, UART FIFOs, VirtIO-9P mailbox state,
//! `vmgenid`, and deterministic PRNG counter. RAM lives in `MerklePageFile` (64 KiB pages)
//! so snapshots serialize only ~2 KiB of device/CPU state + dirty RAM page indices!

use crate::cpu::{GuestProfile, PrivMode, RiscvMachine};

const SNAP_MAGIC: &[u8; 8] = b"CRVSNP02";

fn push_u8(out: &mut Vec<u8>, v: u8) { out.push(v); }
fn push_u32(out: &mut Vec<u8>, v: u32) { out.extend_from_slice(&v.to_le_bytes()); }
fn push_u64(out: &mut Vec<u8>, v: u64) { out.extend_from_slice(&v.to_le_bytes()); }
fn push_bytes(out: &mut Vec<u8>, b: &[u8]) {
    push_u32(out, b.len() as u32);
    out.extend_from_slice(b);
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self { Self { buf, pos: 0 } }
    fn take(&mut self, n: usize) -> Result<&'a [u8], &'static str> {
        if self.pos + n > self.buf.len() { return Err("SNAP_TRUNCATED"); }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, &'static str> { Ok(self.take(1)?[0]) }
    fn u32(&mut self) -> Result<u32, &'static str> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    fn u64(&mut self) -> Result<u64, &'static str> { Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap())) }
    fn bytes(&mut self) -> Result<&'a [u8], &'static str> {
        let len = self.u32()? as usize;
        self.take(len)
    }
}

pub fn serialize_device_snapshot(m: &RiscvMachine) -> Vec<u8> {
    let mut out = Vec::with_capacity(2048);
    out.extend_from_slice(SNAP_MAGIC);
    push_u8(&mut out, m.profile as u8);
    push_u64(&mut out, m.mem.ram_size);
    push_u64(&mut out, m.pc);
    push_u8(&mut out, m.mode as u8);
    for &r in &m.x { push_u64(&mut out, r); }
    for &fr in &m.f { push_u64(&mut out, fr); }
    push_u32(&mut out, m.fcsr);
    push_u64(&mut out, m.mstatus);
    push_u64(&mut out, m.medeleg);
    push_u64(&mut out, m.mideleg);
    push_u64(&mut out, m.mie);
    push_u64(&mut out, m.mtvec);
    push_u64(&mut out, m.mscratch);
    push_u64(&mut out, m.mepc);
    push_u64(&mut out, m.mcause);
    push_u64(&mut out, m.mtval);
    push_u64(&mut out, m.mip);
    push_u64(&mut out, m.stvec);
    push_u64(&mut out, m.sscratch);
    push_u64(&mut out, m.sepc);
    push_u64(&mut out, m.scause);
    push_u64(&mut out, m.stval);
    push_u64(&mut out, m.satp);
    push_u64(&mut out, m.mcounteren);
    push_u64(&mut out, m.scounteren);
    push_u64(&mut out, m.menvcfg);
    push_u64(&mut out, m.senvcfg);
    push_u64(&mut out, m.mcountinhibit);
    push_u64(&mut out, m.stimecmp);
    push_u64(&mut out, m.mcycle);
    push_u64(&mut out, m.minstret);
    match m.reservation {
        Some(a) => { push_u8(&mut out, 1); push_u64(&mut out, a); }
        None => { push_u8(&mut out, 0); push_u64(&mut out, 0); }
    }
    match m.halted {
        Some(c) => { push_u8(&mut out, 1); push_u32(&mut out, c as u32); }
        None => { push_u8(&mut out, 0); push_u32(&mut out, 0); }
    }
    push_u8(&mut out, if m.wfi { 1 } else { 0 });

    // CLINT
    push_u32(&mut out, m.clint.msip);
    push_u64(&mut out, m.clint.mtimecmp);
    push_u64(&mut out, m.clint.mtime);

    // PLIC
    for &p in &m.plic.priorities { push_u32(&mut out, p); }
    push_u32(&mut out, m.plic.pending);
    push_u32(&mut out, m.plic.enable_m);
    push_u32(&mut out, m.plic.enable_s);
    push_u32(&mut out, m.plic.threshold_m);
    push_u32(&mut out, m.plic.threshold_s);
    push_u32(&mut out, m.plic.claimed);

    // UART
    let rx_vec: Vec<u8> = m.uart.rx.iter().copied().collect();
    push_bytes(&mut out, &rx_vec);
    push_bytes(&mut out, &m.uart.tx);
    push_u8(&mut out, m.uart.ier);
    push_u8(&mut out, m.uart.lcr);
    push_u8(&mut out, m.uart.mcr);
    push_u8(&mut out, m.uart.scr);

    // VirtIO-9P mailbox
    push_u64(&mut out, m.virtio9p.req_addr);
    push_u32(&mut out, m.virtio9p.req_len);
    push_u64(&mut out, m.virtio9p.resp_addr);
    push_u32(&mut out, m.virtio9p.resp_len);
    push_u32(&mut out, m.virtio9p.status);
    push_u8(&mut out, if m.virtio9p.pending_request { 1 } else { 0 });

    // VMGENID + RNG
    out.extend_from_slice(&m.vmgenid.vmgenid);
    push_u64(&mut out, m.vmgenid.rng_state);
    push_u64(&mut out, m.vmgenid.fork_generation);

    out
}

pub fn restore_device_snapshot(bytes: &[u8]) -> Result<RiscvMachine, &'static str> {
    let mut r = Reader::new(bytes);
    if r.take(8)? != SNAP_MAGIC {
        return Err("SNAP_BAD_MAGIC");
    }
    let profile = match r.u8()? {
        1 => GuestProfile::Rv64gcLp64d,
        2 => GuestProfile::Rv32imaSoft,
        _ => return Err("SNAP_BAD_PROFILE"),
    };
    let ram_size = r.u64()?;
    let mut m = RiscvMachine::new(profile, ram_size, [0; 16], 0);
    m.pc = r.u64()?;
    m.mode = PrivMode::from_u8(r.u8()?);
    for i in 0..32 { m.x[i] = r.u64()?; }
    for i in 0..32 { m.f[i] = r.u64()?; }
    m.fcsr = r.u32()?;
    m.mstatus = r.u64()?;
    m.medeleg = r.u64()?;
    m.mideleg = r.u64()?;
    m.mie = r.u64()?;
    m.mtvec = r.u64()?;
    m.mscratch = r.u64()?;
    m.mepc = r.u64()?;
    m.mcause = r.u64()?;
    m.mtval = r.u64()?;
    m.mip = r.u64()?;
    m.stvec = r.u64()?;
    m.sscratch = r.u64()?;
    m.sepc = r.u64()?;
    m.scause = r.u64()?;
    m.stval = r.u64()?;
    m.satp = r.u64()?;
    m.mcounteren = r.u64()?;
    m.scounteren = r.u64()?;
    m.menvcfg = r.u64()?;
    m.senvcfg = r.u64()?;
    m.mcountinhibit = r.u64()?;
    m.stimecmp = r.u64()?;
    m.mcycle = r.u64()?;
    m.minstret = r.u64()?;
    let has_res = r.u8()?;
    let res_val = r.u64()?;
    m.reservation = if has_res != 0 { Some(res_val) } else { None };
    let has_halt = r.u8()?;
    let halt_val = r.u32()? as i32;
    m.halted = if has_halt != 0 { Some(halt_val) } else { None };
    m.wfi = r.u8()? != 0;

    m.clint.msip = r.u32()?;
    m.clint.mtimecmp = r.u64()?;
    m.clint.mtime = r.u64()?;

    for i in 0..32 { m.plic.priorities[i] = r.u32()?; }
    m.plic.pending = r.u32()?;
    m.plic.enable_m = r.u32()?;
    m.plic.enable_s = r.u32()?;
    m.plic.threshold_m = r.u32()?;
    m.plic.threshold_s = r.u32()?;
    m.plic.claimed = r.u32()?;

    m.uart.rx = r.bytes()?.iter().copied().collect();
    m.uart.tx = r.bytes()?.to_vec();
    m.uart.ier = r.u8()?;
    m.uart.lcr = r.u8()?;
    m.uart.mcr = r.u8()?;
    m.uart.scr = r.u8()?;

    m.virtio9p.req_addr = r.u64()?;
    m.virtio9p.req_len = r.u32()?;
    m.virtio9p.resp_addr = r.u64()?;
    m.virtio9p.resp_len = r.u32()?;
    m.virtio9p.status = r.u32()?;
    m.virtio9p.pending_request = r.u8()? != 0;

    m.vmgenid.vmgenid.copy_from_slice(r.take(16)?);
    m.vmgenid.rng_state = r.u64()?;
    m.vmgenid.fork_generation = r.u64()?;

    Ok(m)
}
