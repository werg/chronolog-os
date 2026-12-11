//! Complete deterministic machine snapshot format (`chronolog-rv-snap/v1`).
//!
//! Captures EVERY architectural register, CSR, privilege mode, LR/SC reservation,
//! CLINT (`msip`, `mtime`, `mtimecmp`), PLIC, UART FIFOs, VirtIO-9P mailbox state,
//! `vmgenid`, and deterministic PRNG counter. RAM lives in `MerklePageFile` (64 KiB pages)
//! so snapshots serialize only ~2 KiB of device/CPU state + dirty RAM page indices!

use crate::cpu::{GuestProfile, PrivMode, RiscvMachine};
use crate::devices::{Uart16550, VmGenIdAndRng};
use crate::virtio::{
    Inflight9pRequest, VirtioGpuResource2d, VirtioMmio9p, VirtioMmioConsole, VirtioMmioGpu, VirtioMmioRng,
    VirtioMmioTransport, VirtioMmioVsock,
};

const SNAP_MAGIC: &[u8; 8] = b"CRVSNP05";

fn push_virtio_transport(out: &mut Vec<u8>, t: &VirtioMmioTransport) {
    push_u64(out, t.driver_features);
    push_u32(out, t.device_features_sel);
    push_u32(out, t.driver_features_sel);
    push_u32(out, t.queue_sel);
    push_u32(out, t.interrupt_status);
    push_u32(out, t.status);
    push_u32(out, t.config_generation);
    push_u32(out, t.queues.len() as u32);
    for q in &t.queues {
        push_u32(out, q.num);
        push_u8(out, if q.ready { 1 } else { 0 });
        push_u64(out, q.desc_addr);
        push_u64(out, q.avail_addr);
        push_u64(out, q.used_addr);
        push_u32(out, q.last_avail_idx as u32);
    }
}

fn read_virtio_transport(r: &mut Reader<'_>, t: &mut VirtioMmioTransport) -> Result<(), &'static str> {
    t.driver_features = r.u64()?;
    t.device_features_sel = r.u32()?;
    t.driver_features_sel = r.u32()?;
    t.queue_sel = r.u32()?;
    t.interrupt_status = r.u32()?;
    t.status = r.u32()?;
    t.config_generation = r.u32()?;
    let nq = r.u32()? as usize;
    for i in 0..nq {
        let num = r.u32()?;
        let ready = r.u8()? != 0;
        let desc_addr = r.u64()?;
        let avail_addr = r.u64()?;
        let used_addr = r.u64()?;
        let last_avail_idx = r.u32()? as u16;
        if let Some(q) = t.queues.get_mut(i) {
            q.num = num;
            q.ready = ready;
            q.desc_addr = desc_addr;
            q.avail_addr = avail_addr;
            q.used_addr = used_addr;
            q.last_avail_idx = last_avail_idx;
        }
    }
    Ok(())
}

pub(crate) fn push_u8(out: &mut Vec<u8>, v: u8) { out.push(v); }
pub(crate) fn push_u32(out: &mut Vec<u8>, v: u32) { out.extend_from_slice(&v.to_le_bytes()); }
pub(crate) fn push_u64(out: &mut Vec<u8>, v: u64) { out.extend_from_slice(&v.to_le_bytes()); }
pub(crate) fn push_bytes(out: &mut Vec<u8>, b: &[u8]) {
    push_u32(out, b.len() as u32);
    out.extend_from_slice(b);
}

pub(crate) struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self { Self { buf, pos: 0 } }
    pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8], &'static str> {
        if self.pos + n > self.buf.len() { return Err("SNAP_TRUNCATED"); }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    pub(crate) fn u8(&mut self) -> Result<u8, &'static str> { Ok(self.take(1)?[0]) }
    pub(crate) fn u32(&mut self) -> Result<u32, &'static str> { Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap())) }
    pub(crate) fn u64(&mut self) -> Result<u64, &'static str> { Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap())) }
    pub(crate) fn bytes(&mut self) -> Result<&'a [u8], &'static str> {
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
    for &c in &m.pmpcfg { push_u64(&mut out, c); }
    for &a in &m.pmpaddr { push_u64(&mut out, a); }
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

    push_uart(&mut out, &m.uart);
    push_virtio_set(&mut out, &m.virtio_mmio_9p, &m.virtio_mmio_rng, &m.virtio_mmio_gpu, &m.virtio_mmio_console, &m.virtio_mmio_vsock);

    // VirtIO-9P mailbox
    push_u64(&mut out, m.virtio9p.req_addr);
    push_u32(&mut out, m.virtio9p.req_len);
    push_u64(&mut out, m.virtio9p.resp_addr);
    push_u32(&mut out, m.virtio9p.resp_len);
    push_u32(&mut out, m.virtio9p.status);
    push_u8(&mut out, if m.virtio9p.pending_request { 1 } else { 0 });

    push_vmgenid(&mut out, &m.vmgenid);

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
    for i in 0..4 { m.pmpcfg[i] = r.u64()?; }
    for i in 0..16 { m.pmpaddr[i] = r.u64()?; }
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

    read_uart(&mut r, &mut m.uart)?;
    read_virtio_set(&mut r, &mut m.virtio_mmio_9p, &mut m.virtio_mmio_rng, &mut m.virtio_mmio_gpu, &mut m.virtio_mmio_console, &mut m.virtio_mmio_vsock)?;

    m.virtio9p.req_addr = r.u64()?;
    m.virtio9p.req_len = r.u32()?;
    m.virtio9p.resp_addr = r.u64()?;
    m.virtio9p.resp_len = r.u32()?;
    m.virtio9p.status = r.u32()?;
    m.virtio9p.pending_request = r.u8()? != 0;

    read_vmgenid(&mut r, &mut m.vmgenid)?;

    Ok(m)
}

pub(crate) fn push_uart(out: &mut Vec<u8>, uart: &Uart16550) {
    // UART
    let rx_vec: Vec<u8> = uart.rx.iter().copied().collect();
    push_bytes(out, &rx_vec);
    push_bytes(out, &uart.tx);
    push_u8(out, uart.ier);
    push_u8(out, uart.lcr);
    push_u8(out, uart.mcr);
    push_u8(out, uart.scr);
    push_u8(out, if uart.thre_ip { 1 } else { 0 });

}

pub(crate) fn push_virtio_set(
    out: &mut Vec<u8>,
    p9: &VirtioMmio9p,
    rng: &VirtioMmioRng,
    gpu: &VirtioMmioGpu,
    con: &VirtioMmioConsole,
    vsock: &VirtioMmioVsock,
) {
    // Standard VirtIO-MMIO v2 transports (9p, rng, gpu)
    push_virtio_transport(out, &p9.transport);
    match &p9.inflight {
        Some(req) => {
            push_u8(out, 1);
            push_u32(out, req.head as u32);
            push_bytes(out, &req.request_bytes);
            push_u32(out, req.resp_descs.len() as u32);
            for &(addr, len) in &req.resp_descs {
                push_u64(out, addr);
                push_u32(out, len);
            }
        }
        None => push_u8(out, 0),
    }
    push_virtio_transport(out, &rng.transport);
    push_virtio_transport(out, &gpu.transport);
    push_u32(out, gpu.width);
    push_u32(out, gpu.height);
    push_u32(out, gpu.scanout_resource_id);
    push_u64(out, gpu.frame_seq);
    if gpu.frame_seq == 0
        && gpu.resources.is_empty()
        && (gpu.framebuffer.is_empty() || {
            let chunks = gpu.framebuffer.chunks_exact(8);
            let rem = chunks.remainder();
            chunks.into_iter().all(|c| u64::from_ne_bytes(c.try_into().unwrap()) == 0)
                && rem.iter().all(|&b| b == 0)
        })
    {
        push_bytes(out, &[]);
    } else {
        push_bytes(out, &gpu.framebuffer);
    }
    push_u32(out, gpu.resources.len() as u32);
    for (&res_id, res) in &gpu.resources {
        push_u32(out, res_id);
        push_u32(out, res.width);
        push_u32(out, res.height);
        push_bytes(out, &res.pixels);
        push_u32(out, res.backing.len() as u32);
        for &(addr, len) in &res.backing {
            push_u64(out, addr);
            push_u32(out, len);
        }
    }

    // VirtIO-Console (`hvc0`) + VirtIO-Vsock (`AF_VSOCK`)
    push_virtio_transport(out, &con.transport);
    push_u32(out, con.cols as u32);
    push_u32(out, con.rows as u32);
    let con_rx: Vec<u8> = con.rx_buf.iter().copied().collect();
    push_bytes(out, &con_rx);
    push_bytes(out, &con.tx_buf);

    push_virtio_transport(out, &vsock.transport);
    push_u64(out, vsock.guest_cid);
    push_u32(out, vsock.rx_packets.len() as u32);
    for pkt in &vsock.rx_packets {
        push_bytes(out, pkt);
    }
    push_u32(out, vsock.tx_packets.len() as u32);
    for pkt in &vsock.tx_packets {
        push_bytes(out, pkt);
    }

}

pub(crate) fn push_vmgenid(out: &mut Vec<u8>, vm: &VmGenIdAndRng) {
    // VMGENID + RNG
    out.extend_from_slice(&vm.vmgenid);
    push_u64(out, vm.rng_state);
    push_u64(out, vm.fork_generation);

}

pub(crate) fn read_uart(r: &mut Reader<'_>, uart: &mut Uart16550) -> Result<(), &'static str> {
    uart.rx = r.bytes()?.iter().copied().collect();
    uart.tx = r.bytes()?.to_vec();
    uart.ier = r.u8()?;
    uart.lcr = r.u8()?;
    uart.mcr = r.u8()?;
    uart.scr = r.u8()?;
    uart.thre_ip = r.u8()? != 0;

    Ok(())
}

pub(crate) fn read_virtio_set(
    r: &mut Reader<'_>,
    p9: &mut VirtioMmio9p,
    rng: &mut VirtioMmioRng,
    gpu: &mut VirtioMmioGpu,
    con: &mut VirtioMmioConsole,
    vsock: &mut VirtioMmioVsock,
) -> Result<(), &'static str> {
    read_virtio_transport(r, &mut p9.transport)?;
    if r.u8()? != 0 {
        let head = r.u32()? as u16;
        let request_bytes = r.bytes()?.to_vec();
        let nd = r.u32()? as usize;
        let mut resp_descs = Vec::with_capacity(nd);
        for _ in 0..nd {
            let addr = r.u64()?;
            let len = r.u32()?;
            resp_descs.push((addr, len));
        }
        p9.inflight = Some(Inflight9pRequest {
            head,
            request_bytes,
            resp_descs,
        });
    } else {
        p9.inflight = None;
    }
    read_virtio_transport(r, &mut rng.transport)?;
    read_virtio_transport(r, &mut gpu.transport)?;
    gpu.width = r.u32()?;
    gpu.height = r.u32()?;
    gpu.scanout_resource_id = r.u32()?;
    gpu.frame_seq = r.u64()?;
    let fb = r.bytes()?;
    gpu.framebuffer = if fb.is_empty() {
        Vec::new()
    } else {
        fb.to_vec()
    };
    let nres = r.u32()? as usize;
    gpu.resources.clear();
    for _ in 0..nres {
        let res_id = r.u32()?;
        let width = r.u32()?;
        let height = r.u32()?;
        let pixels = r.bytes()?.to_vec();
        let nb = r.u32()? as usize;
        let mut backing = Vec::with_capacity(nb);
        for _ in 0..nb {
            let addr = r.u64()?;
            let len = r.u32()?;
            backing.push((addr, len));
        }
        gpu.resources.insert(res_id, VirtioGpuResource2d {
            width,
            height,
            pixels,
            backing,
        });
    }

    read_virtio_transport(r, &mut con.transport)?;
    con.cols = r.u32()? as u16;
    con.rows = r.u32()? as u16;
    if con.transport.config.len() >= 4 {
        con.transport.config[0..2].copy_from_slice(&con.cols.to_le_bytes());
        con.transport.config[2..4].copy_from_slice(&con.rows.to_le_bytes());
    }
    con.rx_buf = r.bytes()?.iter().copied().collect();
    con.tx_buf = r.bytes()?.to_vec();

    read_virtio_transport(r, &mut vsock.transport)?;
    vsock.guest_cid = r.u64()?;
    vsock.transport.config = vsock.guest_cid.to_le_bytes().to_vec();
    let n_vrx = r.u32()? as usize;
    vsock.rx_packets.clear();
    for _ in 0..n_vrx {
        vsock.rx_packets.push_back(r.bytes()?.to_vec());
    }
    let n_vtx = r.u32()? as usize;
    vsock.tx_packets.clear();
    for _ in 0..n_vtx {
        vsock.tx_packets.push_back(r.bytes()?.to_vec());
    }

    Ok(())
}

pub(crate) fn read_vmgenid(r: &mut Reader<'_>, vm: &mut VmGenIdAndRng) -> Result<(), &'static str> {
    vm.vmgenid.copy_from_slice(r.take(16)?);
    vm.rng_state = r.u64()?;
    vm.fork_generation = r.u64()?;

    Ok(())
}
