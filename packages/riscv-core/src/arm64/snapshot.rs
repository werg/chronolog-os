//! `CA64SNP1`: complete deterministic AArch64 machine snapshot (CPU + sysregs + GIC + timer +
//! shared platform devices). RAM is carried separately as 64 KiB `MerklePageFile` pages.

use super::Arm64Machine;
use crate::snapshot::{
    push_bytes, push_u32, push_u64, push_u8, push_uart, push_virtio_set, push_vmgenid, read_uart,
    read_virtio_set, read_vmgenid, Reader,
};

pub const ARM64_SNAP_MAGIC: &[u8; 8] = b"CA64SNP1";

pub fn serialize_arm64_snapshot(m: &Arm64Machine) -> Vec<u8> {
    let mut out = Vec::with_capacity(2048);
    out.extend_from_slice(ARM64_SNAP_MAGIC);
    push_u64(&mut out, m.mem.ram_size);
    for &r in &m.x[..32] {
        push_u64(&mut out, r);
    }
    push_u64(&mut out, m.pc);
    push_u32(&mut out, m.nzcv);
    push_u32(&mut out, m.daif);
    push_u8(&mut out, m.el);
    push_u8(&mut out, m.spsel as u8);
    push_u64(&mut out, m.sp_el0);
    push_u64(&mut out, m.sp_el1);
    for &v in &m.v {
        push_u64(&mut out, v as u64);
        push_u64(&mut out, (v >> 64) as u64);
    }
    push_u32(&mut out, m.fpcr);
    push_u32(&mut out, m.fpsr);
    for r in [
        m.sctlr, m.actlr, m.cpacr, m.ttbr0, m.ttbr1, m.tcr, m.mair, m.amair, m.vbar, m.elr, m.spsr, m.esr, m.far,
        m.par, m.afsr0, m.afsr1, m.contextidr, m.tpidr_el1, m.tpidr_el0, m.tpidrro_el0, m.csselr, m.mdscr, m.oslsr,
        m.cnt, m.cntkctl, m.cntv_ctl, m.cntv_cval, m.cntp_ctl, m.cntp_cval, m.instret, m.excl_addr,
    ] {
        push_u64(&mut out, r);
    }
    match m.halted {
        Some(c) => {
            push_u8(&mut out, 1);
            push_u32(&mut out, c as u32);
        }
        None => {
            push_u8(&mut out, 0);
            push_u32(&mut out, 0);
        }
    }
    push_u8(&mut out, m.wfi as u8);
    // GIC
    let g = &m.gic;
    push_u32(&mut out, g.dist_ctlr);
    push_u32(&mut out, g.cpu_ctlr);
    push_u32(&mut out, g.pmr);
    push_u32(&mut out, g.bpr);
    push_u64(&mut out, g.enabled);
    push_u64(&mut out, g.pending);
    push_u64(&mut out, g.level);
    push_u64(&mut out, g.active);
    push_bytes(&mut out, &g.priority);
    push_bytes(&mut out, &g.targets);
    for &c in &g.cfg {
        push_u32(&mut out, c);
    }
    push_u32(&mut out, g.active_stack.len() as u32);
    for &i in &g.active_stack {
        push_u32(&mut out, i);
    }
    push_uart(&mut out, &m.uart);
    push_virtio_set(
        &mut out,
        &m.virtio_mmio_9p,
        &m.virtio_mmio_rng,
        &m.virtio_mmio_gpu,
        &m.virtio_mmio_console,
        &m.virtio_mmio_vsock,
    );
    push_vmgenid(&mut out, &m.vmgenid);
    out
}

pub fn restore_arm64_snapshot(bytes: &[u8]) -> Result<Arm64Machine, &'static str> {
    let mut r = Reader::new(bytes);
    if r.take(8)? != ARM64_SNAP_MAGIC {
        return Err("SNAP_BAD_MAGIC");
    }
    let ram_size = r.u64()?;
    let mut m = Arm64Machine::new(ram_size, [0; 16], 0);
    for i in 0..32 {
        m.x[i] = r.u64()?;
    }
    m.x[32] = 0;
    m.pc = r.u64()?;
    m.nzcv = r.u32()?;
    m.daif = r.u32()?;
    m.el = r.u8()?;
    m.spsel = r.u8()? != 0;
    m.sp_el0 = r.u64()?;
    m.sp_el1 = r.u64()?;
    for i in 0..32 {
        let lo = r.u64()? as u128;
        let hi = r.u64()? as u128;
        m.v[i] = lo | (hi << 64);
    }
    m.fpcr = r.u32()?;
    m.fpsr = r.u32()?;
    let mut regs = [0u64; 31];
    for reg in regs.iter_mut() {
        *reg = r.u64()?;
    }
    [
        m.sctlr, m.actlr, m.cpacr, m.ttbr0, m.ttbr1, m.tcr, m.mair, m.amair, m.vbar, m.elr, m.spsr, m.esr, m.far,
        m.par, m.afsr0, m.afsr1, m.contextidr, m.tpidr_el1, m.tpidr_el0, m.tpidrro_el0, m.csselr, m.mdscr, m.oslsr,
        m.cnt, m.cntkctl, m.cntv_ctl, m.cntv_cval, m.cntp_ctl, m.cntp_cval, m.instret, m.excl_addr,
    ] = regs;
    let has_halt = r.u8()?;
    let code = r.u32()? as i32;
    m.halted = if has_halt != 0 { Some(code) } else { None };
    m.wfi = r.u8()? != 0;
    m.gic.dist_ctlr = r.u32()?;
    m.gic.cpu_ctlr = r.u32()?;
    m.gic.pmr = r.u32()?;
    m.gic.bpr = r.u32()?;
    m.gic.enabled = r.u64()?;
    m.gic.pending = r.u64()?;
    m.gic.level = r.u64()?;
    m.gic.active = r.u64()?;
    let pr = r.bytes()?;
    m.gic.priority.copy_from_slice(pr.get(..super::gic::NUM_IRQS).ok_or("SNAP_GIC")?);
    let tg = r.bytes()?;
    m.gic.targets.copy_from_slice(tg.get(..super::gic::NUM_IRQS).ok_or("SNAP_GIC")?);
    for c in m.gic.cfg.iter_mut() {
        *c = r.u32()?;
    }
    let n = r.u32()? as usize;
    m.gic.active_stack = (0..n).map(|_| r.u32()).collect::<Result<Vec<_>, _>>()?;
    read_uart(&mut r, &mut m.uart)?;
    read_virtio_set(
        &mut r,
        &mut m.virtio_mmio_9p,
        &mut m.virtio_mmio_rng,
        &mut m.virtio_mmio_gpu,
        &mut m.virtio_mmio_console,
        &mut m.virtio_mmio_vsock,
    )?;
    read_vmgenid(&mut r, &mut m.vmgenid)?;
    m.sync_timer_lines();
    Ok(m)
}
