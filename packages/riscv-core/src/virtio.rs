//! Standard VirtIO-MMIO v2 (modern split virtqueues) for RV64GC Linux 6.6:
//! - `VirtioMmio9p`  (DeviceID 9,  MMIO `0x1000_1000`, IRQ 1, mount tag `"chronolog"`)
//! - `VirtioMmioRng` (DeviceID 4,  MMIO `0x1000_2000`, IRQ 2, deterministic `vmgenid`/SplitMix64)
//! - `VirtioMmioGpu` (DeviceID 16, MMIO `0x1000_3000`, IRQ 3, 2D BGRA scanout framebuffer for WebGPU)

use std::collections::{BTreeMap, VecDeque};
use crate::devices::VmGenIdAndRng;
use crate::memory::PagedMemory;

pub const VIRTIO_MMIO_9P_BASE: u64 = 0x1000_1000;
pub const VIRTIO_MMIO_RNG_BASE: u64 = 0x1000_2000;
pub const VIRTIO_MMIO_GPU_BASE: u64 = 0x1000_3000;
pub const VIRTIO_MMIO_CONSOLE_BASE: u64 = 0x1000_6000;
pub const VIRTIO_MMIO_VSOCK_BASE: u64 = 0x1000_7000;

pub const IRQ_VIRTIO_MMIO_9P: u32 = 1;
pub const IRQ_VIRTIO_MMIO_RNG: u32 = 2;
pub const IRQ_VIRTIO_MMIO_GPU: u32 = 3;
pub const IRQ_VIRTIO_MMIO_CONSOLE: u32 = 4;
pub const IRQ_VIRTIO_MMIO_VSOCK: u32 = 5;

const VIRTIO_MAGIC: u32 = 0x7472_6976; // "virt"
const VIRTIO_VERSION_MODERN: u32 = 2;
const VIRTIO_VENDOR_ID: u32 = 0x554d_4551; // "QEMU"

const VIRTQ_DESC_F_NEXT: u16 = 1;
const VIRTQ_DESC_F_WRITE: u16 = 2;

const QUEUE_MAX_SIZE: u32 = 64;

#[derive(Clone, Debug)]
pub struct VirtQueue {
    pub num: u32,
    pub ready: bool,
    pub desc_addr: u64,
    pub avail_addr: u64,
    pub used_addr: u64,
    pub last_avail_idx: u16,
}

impl VirtQueue {
    pub fn new() -> Self {
        Self {
            num: QUEUE_MAX_SIZE,
            ready: false,
            desc_addr: 0,
            avail_addr: 0,
            used_addr: 0,
            last_avail_idx: 0,
        }
    }

    pub fn reset(&mut self) {
        self.num = QUEUE_MAX_SIZE;
        self.ready = false;
        self.desc_addr = 0;
        self.avail_addr = 0;
        self.used_addr = 0;
        self.last_avail_idx = 0;
    }

    /// Pop next available descriptor head index if any new entries were posted by the guest.
    pub fn pop_avail(&mut self, mem: &mut PagedMemory) -> Option<u16> {
        if !self.ready || self.num == 0 {
            return None;
        }
        let avail_idx = mem.read_u16(self.avail_addr.wrapping_add(2)).ok()?;
        if avail_idx == self.last_avail_idx {
            return None;
        }
        let ring_slot = (self.last_avail_idx as u64) % (self.num as u64);
        let head = mem.read_u16(self.avail_addr.wrapping_add(4 + ring_slot * 2)).ok()?;
        self.last_avail_idx = self.last_avail_idx.wrapping_add(1);
        Some(head)
    }

    /// Walk descriptor chain starting at `head`, returning `(readable_descs, writable_descs)` as `(addr, len)`.
    pub fn walk_chain(
        &self,
        mem: &mut PagedMemory,
        head: u16,
    ) -> Option<(Vec<(u64, u32)>, Vec<(u64, u32)>)> {
        let mut readable = Vec::new();
        let mut writable = Vec::new();
        let mut idx = head;
        for _ in 0..QUEUE_MAX_SIZE {
            let base = self.desc_addr.wrapping_add((idx as u64) * 16);
            let addr = mem.read_u64(base).ok()?;
            let len = mem.read_u32(base + 8).ok()?;
            let flags = mem.read_u16(base + 12).ok()?;
            let next = mem.read_u16(base + 14).ok()?;
            if (flags & VIRTQ_DESC_F_WRITE) != 0 {
                writable.push((addr, len));
            } else {
                readable.push((addr, len));
            }
            if (flags & VIRTQ_DESC_F_NEXT) == 0 {
                break;
            }
            idx = next;
        }
        Some((readable, writable))
    }

    /// Peek next available descriptor head at `avail_cursor` without mutating queue state.
    pub fn peek_avail(&self, mem: &mut PagedMemory, avail_cursor: u16) -> Option<u16> {
        if !self.ready || self.num == 0 {
            return None;
        }
        let avail_idx = mem.read_u16(self.avail_addr.wrapping_add(2)).ok()?;
        if avail_idx == avail_cursor {
            return None;
        }
        let ring_slot = (avail_cursor as u64) % (self.num as u64);
        mem.read_u16(self.avail_addr.wrapping_add(4 + ring_slot * 2)).ok()
    }

    /// Touch the used-ring pages for an upcoming `push_used` without mutating RAM or queue state.
    pub fn probe_push_used(&self, mem: &mut PagedMemory, used_delta: u16) -> bool {
        if !self.ready || self.num == 0 {
            return false;
        }
        let Ok(used_idx) = mem.read_u16(self.used_addr.wrapping_add(2)) else {
            return false;
        };
        let slot = (used_idx.wrapping_add(used_delta) as u64) % (self.num as u64);
        let elem = self.used_addr.wrapping_add(4 + slot * 8);
        if mem.touch_range(elem, 8).is_err() {
            return false;
        }
        mem.touch_range(self.used_addr.wrapping_add(2), 2).is_ok()
    }

    /// Push completed `(head, total_written)` into the used ring.
    pub fn push_used(&mut self, mem: &mut PagedMemory, head: u16, written: u32) -> bool {
        if !self.ready || self.num == 0 {
            return false;
        }
        let Ok(used_idx) = mem.read_u16(self.used_addr.wrapping_add(2)) else {
            return false;
        };
        let slot = (used_idx as u64) % (self.num as u64);
        let elem = self.used_addr.wrapping_add(4 + slot * 8);
        if mem.write_u32(elem, head as u32).is_err() { return false; }
        if mem.write_u32(elem + 4, written).is_err() { return false; }
        mem.write_u16(self.used_addr.wrapping_add(2), used_idx.wrapping_add(1)).is_ok()
    }
}

/// Shared VirtIO-MMIO v2 transport register state.
#[derive(Clone, Debug)]
pub struct VirtioMmioTransport {
    pub device_id: u32,
    pub device_features: u64,
    pub driver_features: u64,
    pub device_features_sel: u32,
    pub driver_features_sel: u32,
    pub queue_sel: u32,
    pub queues: Vec<VirtQueue>,
    pub interrupt_status: u32,
    pub status: u32,
    pub config_generation: u32,
    pub config: Vec<u8>,
}

impl VirtioMmioTransport {
    pub fn new(device_id: u32, device_features: u64, num_queues: usize, config: Vec<u8>) -> Self {
        Self {
            device_id,
            device_features: device_features | (1u64 << 32), // VIRTIO_F_VERSION_1
            driver_features: 0,
            device_features_sel: 0,
            driver_features_sel: 0,
            queue_sel: 0,
            queues: (0..num_queues).map(|_| VirtQueue::new()).collect(),
            interrupt_status: 0,
            status: 0,
            config_generation: 0,
            config,
        }
    }

    pub fn read(&self, offset: u64, size: usize) -> u64 {
        if offset >= 0x100 {
            let cfg_off = (offset - 0x100) as usize;
            let mut val = 0u64;
            for i in 0..size.min(8) {
                let b = self.config.get(cfg_off + i).copied().unwrap_or(0) as u64;
                val |= b << (i * 8);
            }
            return val;
        }
        let v: u32 = match offset {
            0x000 => VIRTIO_MAGIC,
            0x004 => VIRTIO_VERSION_MODERN,
            0x008 => self.device_id,
            0x00c => VIRTIO_VENDOR_ID,
            0x010 => {
                if self.device_features_sel == 0 {
                    self.device_features as u32
                } else if self.device_features_sel == 1 {
                    (self.device_features >> 32) as u32
                } else {
                    0
                }
            }
            0x034 => if (self.queue_sel as usize) < self.queues.len() { QUEUE_MAX_SIZE } else { 0 },
            0x044 => self.queues.get(self.queue_sel as usize).map_or(0, |q| if q.ready { 1 } else { 0 }),
            0x060 => self.interrupt_status,
            0x070 => self.status,
            // SHMLenLow/High + SHMBaseLow/High: no shared memory regions. Linux reads a length of
            // all ones as "absent"; 0 would be a zero-length region at 0 that virtio-gpu cannot reserve.
            0x0b0 | 0x0b4 | 0x0b8 | 0x0bc => u32::MAX,
            0x0fc => self.config_generation,
            _ => 0,
        };
        v as u64
    }

    /// Write a transport register; returns `Some(queue_index)` if the guest wrote `QueueNotify` (`0x050`).
    pub fn write(&mut self, offset: u64, val: u64) -> Option<u32> {
        let v = val as u32;
        match offset {
            0x014 => self.device_features_sel = v,
            0x020 => {
                if self.driver_features_sel == 0 {
                    self.driver_features = (self.driver_features & 0xffff_ffff_0000_0000) | (v as u64);
                } else if self.driver_features_sel == 1 {
                    self.driver_features = (self.driver_features & 0x0000_0000_ffff_ffff) | ((v as u64) << 32);
                }
            }
            0x024 => self.driver_features_sel = v,
            0x030 => self.queue_sel = v,
            0x038 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) { q.num = v.min(QUEUE_MAX_SIZE); },
            0x044 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) { q.ready = v != 0; },
            0x050 => return Some(v),
            0x064 => self.interrupt_status &= !v,
            0x070 => {
                self.status = v;
                if v == 0 {
                    self.interrupt_status = 0;
                    for q in &mut self.queues {
                        q.reset();
                    }
                }
            }
            0x080 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.desc_addr = (q.desc_addr & 0xffff_ffff_0000_0000) | (v as u64);
            },
            0x084 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.desc_addr = (q.desc_addr & 0x0000_0000_ffff_ffff) | ((v as u64) << 32);
            },
            0x090 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.avail_addr = (q.avail_addr & 0xffff_ffff_0000_0000) | (v as u64);
            },
            0x094 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.avail_addr = (q.avail_addr & 0x0000_0000_ffff_ffff) | ((v as u64) << 32);
            },
            0x0a0 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.used_addr = (q.used_addr & 0xffff_ffff_0000_0000) | (v as u64);
            },
            0x0a4 => if let Some(q) = self.queues.get_mut(self.queue_sel as usize) {
                q.used_addr = (q.used_addr & 0x0000_0000_ffff_ffff) | ((v as u64) << 32);
            },
            _ => {}
        }
        None
    }
}

/// Standard VirtIO-9P (DeviceID 9) with mount tag `"chronolog"`.
#[derive(Clone, Debug)]
pub struct VirtioMmio9p {
    pub transport: VirtioMmioTransport,
    /// Active in-flight 9P2000.L request awaiting host `Virtio9pVfsBridge` reply.
    pub inflight: Option<Inflight9pRequest>,
}

#[derive(Clone, Debug)]
pub struct Inflight9pRequest {
    pub head: u16,
    pub request_bytes: Vec<u8>,
    pub resp_descs: Vec<(u64, u32)>,
}

impl VirtioMmio9p {
    pub fn new(tag: &str) -> Self {
        let mut cfg = Vec::with_capacity(2 + tag.len());
        cfg.extend_from_slice(&(tag.len() as u16).to_le_bytes());
        cfg.extend_from_slice(tag.as_bytes());
        // Feature bit 0 = VIRTIO_9P_F_MOUNT_TAG
        Self {
            transport: VirtioMmioTransport::new(9, 1, 1, cfg),
            inflight: None,
        }
    }

    /// Touch every guest RAM page `notify` will read without cloning device state or copying bytes.
    pub fn probe_notify(&self, mem: &mut PagedMemory) {
        if self.inflight.is_some() {
            return;
        }
        let Some(q) = self.transport.queues.first() else { return; };
        let Some(head) = q.peek_avail(mem, q.last_avail_idx) else { return; };
        let Some((readable, _writable)) = q.walk_chain(mem, head) else { return; };
        for (addr, len) in readable {
            let _ = mem.touch_range(addr, len as usize);
        }
    }

    /// Touch every guest RAM page `complete` will write without cloning device state.
    pub fn probe_complete(&self, mem: &mut PagedMemory, resp_len: usize) {
        let Some(req) = self.inflight.as_ref() else { return; };
        let mut off = 0usize;
        for &(addr, len) in &req.resp_descs {
            if off >= resp_len { break; }
            let take = (len as usize).min(resp_len - off);
            if mem.touch_range(addr, take).is_err() {
                return;
            }
            off += take;
        }
        if let Some(q) = self.transport.queues.first() {
            q.probe_push_used(mem, 0);
        }
    }

    pub fn notify(&mut self, mem: &mut PagedMemory) -> bool {
        if self.inflight.is_some() {
            return true;
        }
        let Some(q) = self.transport.queues.get_mut(0) else { return false; };
        let Some(head) = q.pop_avail(mem) else { return false; };
        let Some((readable, writable)) = q.walk_chain(mem, head) else { return false; };
        let total_len: usize = readable.iter().map(|&(_, l)| l as usize).sum();
        let mut req = Vec::with_capacity(total_len);
        for (addr, len) in readable {
            let old = req.len();
            req.resize(old + len as usize, 0);
            if mem.read_bytes(addr, &mut req[old..]).is_err() {
                req.truncate(old);
            }
        }
        self.inflight = Some(Inflight9pRequest {
            head,
            request_bytes: req,
            resp_descs: writable,
        });
        true
    }

    /// Scatter host 9P2000.L reply bytes into guest descriptors and raise IRQ.
    pub fn complete(&mut self, mem: &mut PagedMemory, resp_bytes: &[u8]) -> bool {
        let Some(req) = self.inflight.take() else { return false; };
        let mut off = 0usize;
        for (addr, len) in req.resp_descs {
            if off >= resp_bytes.len() { break; }
            let take = (len as usize).min(resp_bytes.len() - off);
            if mem.load_bytes(addr, &resp_bytes[off..off + take]).is_err() {
                return false;
            }
            off += take;
        }
        if let Some(q) = self.transport.queues.get_mut(0) {
            q.push_used(mem, req.head, off as u32);
        }
        self.transport.interrupt_status |= 1;
        true
    }
}

/// Standard VirtIO-RNG (DeviceID 4) backed by deterministic `VmGenIdAndRng` SplitMix64.
#[derive(Clone, Debug)]
pub struct VirtioMmioRng {
    pub transport: VirtioMmioTransport,
}

impl VirtioMmioRng {
    pub fn new() -> Self {
        Self {
            transport: VirtioMmioTransport::new(4, 0, 1, Vec::new()),
        }
    }

    /// Touch every guest RAM page `notify` will read/write without cloning RNG or allocating buffers.
    pub fn probe_notify(&self, mem: &mut PagedMemory) {
        let Some(q) = self.transport.queues.first() else { return; };
        let mut cursor = q.last_avail_idx;
        let mut used_delta = 0u16;
        while let Some(head) = q.peek_avail(mem, cursor) {
            cursor = cursor.wrapping_add(1);
            let Some((_r, writable)) = q.walk_chain(mem, head) else { break; };
            for (addr, len) in writable {
                let _ = mem.touch_range(addr, len as usize);
            }
            q.probe_push_used(mem, used_delta);
            used_delta = used_delta.wrapping_add(1);
        }
    }

    pub fn notify(&mut self, mem: &mut PagedMemory, rng: &mut VmGenIdAndRng) -> bool {
        let mut raised = false;
        let Some(q) = self.transport.queues.get_mut(0) else { return false; };
        while let Some(head) = q.pop_avail(mem) {
            let Some((_r, writable)) = q.walk_chain(mem, head) else { break; };
            let mut total = 0u32;
            for (addr, len) in writable {
                let mut buf = vec![0u8; len as usize];
                let mut i = 0;
                while i < buf.len() {
                    let word = rng.next_u64().to_le_bytes();
                    let take = 8.min(buf.len() - i);
                    buf[i..i + take].copy_from_slice(&word[..take]);
                    i += take;
                }
                let _ = mem.load_bytes(addr, &buf);
                total += len;
            }
            q.push_used(mem, head, total);
            raised = true;
        }
        if raised {
            self.transport.interrupt_status |= 1;
        }
        raised
    }
}

/// Standard VirtIO-GPU 2D (DeviceID 16) framebuffer scanout for WebGPU streaming.
#[derive(Clone, Debug)]
pub struct VirtioGpuResource2d {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub backing: Vec<(u64, u32)>,
}

#[derive(Clone, Debug)]
pub struct VirtioMmioGpu {
    pub transport: VirtioMmioTransport,
    pub width: u32,
    pub height: u32,
    pub scanout_resource_id: u32,
    pub resources: BTreeMap<u32, VirtioGpuResource2d>,
    pub framebuffer: Vec<u8>,
    pub frame_seq: u64,
}

impl VirtioMmioGpu {
    pub fn new(width: u32, height: u32) -> Self {
        // virtio_gpu_config: events_read(u32), events_clear(u32), num_scanouts(u32), num_capsets(u32)
        let mut cfg = Vec::with_capacity(16);
        cfg.extend_from_slice(&0u32.to_le_bytes());
        cfg.extend_from_slice(&0u32.to_le_bytes());
        cfg.extend_from_slice(&1u32.to_le_bytes());
        cfg.extend_from_slice(&0u32.to_le_bytes());
        Self {
            transport: VirtioMmioTransport::new(16, 0, 2, cfg),
            width,
            height,
            scanout_resource_id: 0,
            resources: BTreeMap::new(),
            framebuffer: Vec::new(),
            frame_seq: 0,
        }
    }

    pub fn notify(&mut self, mem: &mut PagedMemory, queue_idx: u32) -> bool {
        let mut raised = false;
        let qi = queue_idx as usize;
        loop {
            let popped = {
                let Some(q) = self.transport.queues.get_mut(qi) else { break; };
                let Some(head) = q.pop_avail(mem) else { break; };
                let Some((readable, writable)) = q.walk_chain(mem, head) else { break; };
                (head, readable, writable)
            };
            let (head, readable, writable) = popped;
            let total_len: usize = readable.iter().map(|&(_, l)| l as usize).sum();
            let mut req = Vec::with_capacity(total_len);
            for (addr, len) in readable {
                let old = req.len();
                req.resize(old + len as usize, 0);
                if mem.read_bytes(addr, &mut req[old..]).is_err() {
                    req.truncate(old);
                }
            }
            let resp = self.handle_ctrl_cmd(mem, &req);
            let mut off = 0usize;
            for (addr, len) in writable {
                if off >= resp.len() { break; }
                let take = (len as usize).min(resp.len() - off);
                let _ = mem.load_bytes(addr, &resp[off..off + take]);
                off += take;
            }
            if let Some(q) = self.transport.queues.get_mut(qi) {
                q.push_used(mem, head, off as u32);
            }
            raised = true;
        }
        if raised {
            self.transport.interrupt_status |= 1;
        }
        raised
    }

    fn handle_ctrl_cmd(&mut self, mem: &mut PagedMemory, req: &[u8]) -> Vec<u8> {
        const OK_NODATA: u32 = 0x1100;
        const OK_DISPLAY_INFO: u32 = 0x1101;
        if req.len() < 24 {
            return vec![0u8; 24];
        }
        let cmd_type = u32::from_le_bytes(req[0..4].try_into().unwrap());
        let u32_at = |o: usize| -> u32 {
            req.get(o..o + 4).map_or(0, |s| u32::from_le_bytes(s.try_into().unwrap()))
        };
        let u64_at = |o: usize| -> u64 {
            req.get(o..o + 8).map_or(0, |s| u64::from_le_bytes(s.try_into().unwrap()))
        };

        match cmd_type {
            // VIRTIO_GPU_CMD_GET_DISPLAY_INFO (0x0100)
            0x0100 => {
                let mut out = vec![0u8; 24 + 16 * 24];
                out[0..4].copy_from_slice(&OK_DISPLAY_INFO.to_le_bytes());
                // pmodes[0]: rect {x=0, y=0, w, h}, enabled=1, flags=0
                out[24 + 8..24 + 12].copy_from_slice(&self.width.to_le_bytes());
                out[24 + 12..24 + 16].copy_from_slice(&self.height.to_le_bytes());
                out[24 + 16..24 + 20].copy_from_slice(&1u32.to_le_bytes());
                return out;
            }
            // VIRTIO_GPU_CMD_RESOURCE_CREATE_2D (0x0101)
            0x0101 => {
                let res_id = u32_at(24);
                let w = u32_at(32).min(4096);
                let h = u32_at(36).min(4096);
                self.resources.insert(res_id, VirtioGpuResource2d {
                    width: w,
                    height: h,
                    pixels: vec![0u8; (w * h * 4) as usize],
                    backing: Vec::new(),
                });
            }
            // VIRTIO_GPU_CMD_RESOURCE_UNREF (0x0102)
            0x0102 => {
                self.resources.remove(&u32_at(24));
            }
            // VIRTIO_GPU_CMD_SET_SCANOUT (0x0103)
            0x0103 => {
                self.scanout_resource_id = u32_at(44);
            }
            // VIRTIO_GPU_CMD_RESOURCE_FLUSH (0x0104)
            0x0104 => {
                let res_id = u32_at(40);
                if res_id == self.scanout_resource_id {
                    if let Some(res) = self.resources.get(&res_id) {
                        self.width = res.width;
                        self.height = res.height;
                        self.framebuffer = res.pixels.clone();
                        self.frame_seq = self.frame_seq.wrapping_add(1);
                    }
                }
            }
            // VIRTIO_GPU_CMD_TRANSFER_TO_HOST_2D (0x0105)
            0x0105 => {
                let res_id = u32_at(48);
                if let Some(res) = self.resources.get_mut(&res_id) {
                    let mut off = 0usize;
                    for &(addr, len) in &res.backing {
                        if off >= res.pixels.len() { break; }
                        let take = (len as usize).min(res.pixels.len() - off);
                        let _ = mem.read_bytes(addr, &mut res.pixels[off..off + take]);
                        off += take;
                    }
                }
            }
            // VIRTIO_GPU_CMD_RESOURCE_ATTACH_BACKING (0x0106)
            0x0106 => {
                let res_id = u32_at(24);
                let nr_entries = u32_at(28) as usize;
                if let Some(res) = self.resources.get_mut(&res_id) {
                    res.backing.clear();
                    for i in 0..nr_entries {
                        let base = 32 + i * 16;
                        if base + 12 <= req.len() {
                            res.backing.push((u64_at(base), u32_at(base + 8)));
                        }
                    }
                }
            }
            // VIRTIO_GPU_CMD_RESOURCE_DETACH_BACKING (0x0107)
            0x0107 => {
                if let Some(res) = self.resources.get_mut(&u32_at(24)) {
                    res.backing.clear();
                }
            }
            _ => {}
        }
        let mut out = vec![0u8; 24];
        out[0..4].copy_from_slice(&OK_NODATA.to_le_bytes());
        out
    }
}

/// Standard VirtIO-Console (DeviceID 3) with bulk DMA `hvc0` I/O and `VIRTIO_CONSOLE_F_SIZE` (`SIGWINCH`!).
#[derive(Clone, Debug)]
pub struct VirtioMmioConsole {
    pub transport: VirtioMmioTransport,
    pub cols: u16,
    pub rows: u16,
    pub rx_buf: VecDeque<u8>,
    pub tx_buf: Vec<u8>,
}

impl VirtioMmioConsole {
    pub fn new(cols: u16, rows: u16) -> Self {
        let mut cfg = vec![0u8; 4];
        cfg[0..2].copy_from_slice(&cols.to_le_bytes());
        cfg[2..4].copy_from_slice(&rows.to_le_bytes());
        // Feature bit 0 = VIRTIO_CONSOLE_F_SIZE
        Self {
            transport: VirtioMmioTransport::new(3, 1, 2, cfg),
            cols,
            rows,
            rx_buf: VecDeque::new(),
            tx_buf: Vec::new(),
        }
    }

    pub fn push_rx(&mut self, bytes: &[u8]) {
        self.rx_buf.extend(bytes);
    }

    /// Update terminal geometry and raise a VirtIO config-change interrupt (`SIGWINCH` in Linux!).
    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.cols = cols;
        self.rows = rows;
        if self.transport.config.len() < 4 {
            self.transport.config.resize(4, 0);
        }
        self.transport.config[0..2].copy_from_slice(&cols.to_le_bytes());
        self.transport.config[2..4].copy_from_slice(&rows.to_le_bytes());
        self.transport.config_generation = self.transport.config_generation.wrapping_add(1);
        self.transport.interrupt_status |= 2; // VIRTIO_MMIO_INT_CONFIG
    }

    /// Touch every guest RAM page `deliver_rx` will read/write without cloning `rx_buf`/`tx_buf`.
    pub fn probe_deliver_rx(&self, mem: &mut PagedMemory, extra_rx: usize) {
        let Some(q) = self.transport.queues.first() else { return; };
        let mut rem = self.rx_buf.len() + extra_rx;
        let mut cursor = q.last_avail_idx;
        let mut used_delta = 0u16;
        while rem > 0 {
            let Some(head) = q.peek_avail(mem, cursor) else { break; };
            cursor = cursor.wrapping_add(1);
            let Some((_r, writable)) = q.walk_chain(mem, head) else { break; };
            for (addr, len) in writable {
                if rem == 0 { break; }
                let take = (len as usize).min(rem);
                let _ = mem.touch_range(addr, take);
                rem -= take;
            }
            q.probe_push_used(mem, used_delta);
            used_delta = used_delta.wrapping_add(1);
        }
    }

    /// Touch every guest RAM page `notify` will access without cloning console queues.
    pub fn probe_notify(&self, mem: &mut PagedMemory, queue_idx: u32) {
        match queue_idx {
            0 => self.probe_deliver_rx(mem, 0),
            1 => {
                let Some(q) = self.transport.queues.get(1) else { return; };
                let mut cursor = q.last_avail_idx;
                let mut used_delta = 0u16;
                while let Some(head) = q.peek_avail(mem, cursor) {
                    cursor = cursor.wrapping_add(1);
                    let Some((readable, _w)) = q.walk_chain(mem, head) else { break; };
                    for (addr, len) in readable {
                        let _ = mem.touch_range(addr, len as usize);
                    }
                    q.probe_push_used(mem, used_delta);
                    used_delta = used_delta.wrapping_add(1);
                }
            }
            _ => {}
        }
    }

    /// Flush queued host -> guest bytes into available `receiveq` (queue 0) descriptors.
    pub fn deliver_rx(&mut self, mem: &mut PagedMemory) -> bool {
        let mut raised = false;
        let Some(q) = self.transport.queues.get_mut(0) else { return false; };
        while !self.rx_buf.is_empty() {
            let Some(head) = q.pop_avail(mem) else { break; };
            let Some((_r, writable)) = q.walk_chain(mem, head) else { break; };
            let mut total = 0u32;
            for (addr, len) in writable {
                if self.rx_buf.is_empty() { break; }
                let take = (len as usize).min(self.rx_buf.len());
                let mut chunk = Vec::with_capacity(take);
                for _ in 0..take {
                    if let Some(b) = self.rx_buf.pop_front() {
                        chunk.push(b);
                    }
                }
                let _ = mem.load_bytes(addr, &chunk);
                total += chunk.len() as u32;
            }
            q.push_used(mem, head, total);
            raised = true;
        }
        if raised {
            self.transport.interrupt_status |= 1;
        }
        raised
    }

    pub fn notify(&mut self, mem: &mut PagedMemory, queue_idx: u32) -> bool {
        match queue_idx {
            0 => self.deliver_rx(mem),
            1 => {
                let mut raised = false;
                let Some(q) = self.transport.queues.get_mut(1) else { return false; };
                while let Some(head) = q.pop_avail(mem) {
                    let Some((readable, _w)) = q.walk_chain(mem, head) else { break; };
                    for (addr, len) in readable {
                        let old = self.tx_buf.len();
                        self.tx_buf.resize(old + len as usize, 0);
                        if mem.read_bytes(addr, &mut self.tx_buf[old..]).is_err() {
                            self.tx_buf.truncate(old);
                        }
                    }
                    q.push_used(mem, head, 0);
                    raised = true;
                }
                if raised {
                    self.transport.interrupt_status |= 1;
                }
                raised
            }
            _ => false,
        }
    }
}

/// `virtio_vsock_hdr`: src_cid u64, dst_cid u64, src_port, dst_port, len u32 @24, type u16, op u16 @30, ...
const VSOCK_HDR_LEN: usize = 44;
const VSOCK_OP_RW: u16 = 5;

fn vsock_op(pkt: &[u8]) -> Option<u16> {
    pkt.get(30..32).map(|b| u16::from_le_bytes([b[0], b[1]]))
}

fn set_vsock_len(pkt: &mut [u8], len: u32) {
    pkt[24..28].copy_from_slice(&len.to_le_bytes());
}

/// Standard VirtIO-Vsock (DeviceID 19, Guest CID 3 <-> Host CID 2) packet transport for Linux `AF_VSOCK`.
/// Carries raw 44-byte `virtio_vsock_hdr` + payload packets between guest `txq(1)`/`rxq(0)` and host `VsockHostMux`.
#[derive(Clone, Debug)]
pub struct VirtioMmioVsock {
    pub transport: VirtioMmioTransport,
    pub guest_cid: u64,
    pub rx_packets: VecDeque<Vec<u8>>,
    pub tx_packets: VecDeque<Vec<u8>>,
}

impl VirtioMmioVsock {
    pub fn new(guest_cid: u64) -> Self {
        let cfg = guest_cid.to_le_bytes().to_vec();
        // 3 queues: 0=rx, 1=tx, 2=event
        Self {
            transport: VirtioMmioTransport::new(19, 0, 3, cfg),
            guest_cid,
            rx_packets: VecDeque::new(),
            tx_packets: VecDeque::new(),
        }
    }

    /// Queue a host -> guest `virtio_vsock_hdr` + payload packet; RW payloads may be any size.
    pub fn push_rx_packet(&mut self, packet: Vec<u8>) {
        self.rx_packets.push_back(packet);
    }

    /// Touch every guest RAM page `deliver_rx` will read/write without cloning packet queues.
    pub fn probe_deliver_rx(&self, mem: &mut PagedMemory, extra_pkt: Option<&[u8]>) {
        let Some(q) = self.transport.queues.first() else { return; };
        let mut cursor = q.last_avail_idx;
        let mut used_delta = 0u16;
        for pkt in self.rx_packets.iter().map(|v| v.as_slice()).chain(extra_pkt) {
            let is_rw = vsock_op(pkt) == Some(VSOCK_OP_RW);
            let mut rem_len = pkt.len();
            loop {
                let Some(head) = q.peek_avail(mem, cursor) else { return; };
                cursor = cursor.wrapping_add(1);
                let Some((_r, writable)) = q.walk_chain(mem, head) else { return; };
                let capacity: usize = writable.iter().map(|&(_, len)| len as usize).sum();
                let (send_len, next_rem) = if rem_len > capacity && capacity > VSOCK_HDR_LEN && is_rw {
                    let take = capacity - VSOCK_HDR_LEN;
                    (VSOCK_HDR_LEN + take, rem_len - take)
                } else {
                    (rem_len, 0)
                };
                let mut off = 0usize;
                for (addr, len) in writable {
                    if off >= send_len { break; }
                    let take = (len as usize).min(send_len - off);
                    let _ = mem.touch_range(addr, take);
                    off += take;
                }
                q.probe_push_used(mem, used_delta);
                used_delta = used_delta.wrapping_add(1);
                if next_rem == 0 {
                    break;
                }
                rem_len = next_rem;
            }
        }
    }

    /// Touch every guest RAM page `notify` will access without cloning packet queues.
    pub fn probe_notify(&self, mem: &mut PagedMemory, queue_idx: u32) {
        match queue_idx {
            0 => self.probe_deliver_rx(mem, None),
            1 => {
                let Some(q) = self.transport.queues.get(1) else { return; };
                let mut cursor = q.last_avail_idx;
                let mut used_delta = 0u16;
                while let Some(head) = q.peek_avail(mem, cursor) {
                    cursor = cursor.wrapping_add(1);
                    let Some((readable, _w)) = q.walk_chain(mem, head) else { break; };
                    for (addr, len) in readable {
                        let _ = mem.touch_range(addr, len as usize);
                    }
                    q.probe_push_used(mem, used_delta);
                    used_delta = used_delta.wrapping_add(1);
                }
            }
            _ => {}
        }
    }

    /// Deliver queued host -> guest `virtio_vsock_pkt` packets into available `rxq` (queue 0) descriptors.
    pub fn deliver_rx(&mut self, mem: &mut PagedMemory) -> bool {
        let mut raised = false;
        let Some(q) = self.transport.queues.get_mut(0) else { return false; };
        while !self.rx_packets.is_empty() {
            let Some(head) = q.pop_avail(mem) else { break; };
            let Some((_r, writable)) = q.walk_chain(mem, head) else { break; };
            let mut pkt = self.rx_packets.pop_front().unwrap();
            // Linux posts 4 KiB rx buffers; a larger RW packet would arrive truncated under a header
            // claiming its full length, which the guest drops (wedging the stream). Split it instead.
            let capacity: usize = writable.iter().map(|&(_, len)| len as usize).sum();
            if pkt.len() > capacity && capacity > VSOCK_HDR_LEN && vsock_op(&pkt) == Some(VSOCK_OP_RW) {
                let take = capacity - VSOCK_HDR_LEN;
                let mut rest = pkt[..VSOCK_HDR_LEN].to_vec();
                rest.extend_from_slice(&pkt[VSOCK_HDR_LEN + take..]);
                let rest_len = (rest.len() - VSOCK_HDR_LEN) as u32;
                set_vsock_len(&mut rest, rest_len);
                pkt.truncate(VSOCK_HDR_LEN + take);
                set_vsock_len(&mut pkt, take as u32);
                self.rx_packets.push_front(rest);
            }
            let mut off = 0usize;
            for (addr, len) in writable {
                if off >= pkt.len() { break; }
                let take = (len as usize).min(pkt.len() - off);
                let _ = mem.load_bytes(addr, &pkt[off..off + take]);
                off += take;
            }
            q.push_used(mem, head, off as u32);
            raised = true;
        }
        if raised {
            self.transport.interrupt_status |= 1;
        }
        raised
    }

    /// Process guest notification; returns `(raised_irq, received_tx_packet)`.
    pub fn notify(&mut self, mem: &mut PagedMemory, queue_idx: u32) -> (bool, bool) {
        match queue_idx {
            0 => (self.deliver_rx(mem), false),
            1 => {
                let mut raised = false;
                let mut got_tx = false;
                let Some(q) = self.transport.queues.get_mut(1) else { return (false, false); };
                while let Some(head) = q.pop_avail(mem) {
                    let Some((readable, _w)) = q.walk_chain(mem, head) else { break; };
                    let total_len: usize = readable.iter().map(|&(_, l)| l as usize).sum();
                    let mut pkt = Vec::with_capacity(total_len);
                    for (addr, len) in readable {
                        let old = pkt.len();
                        pkt.resize(old + len as usize, 0);
                        if mem.read_bytes(addr, &mut pkt[old..]).is_err() {
                            pkt.truncate(old);
                        }
                    }
                    if !pkt.is_empty() {
                        self.tx_packets.push_back(pkt);
                        got_tx = true;
                    }
                    q.push_used(mem, head, 0);
                    raised = true;
                }
                if raised {
                    self.transport.interrupt_status |= 1;
                }
                (raised, got_tx)
            }
            _ => (false, false),
        }
    }
}
