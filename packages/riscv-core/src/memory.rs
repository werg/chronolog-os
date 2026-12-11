//! 64 KiB demand-paged sparse physical memory matching Chronolog's `MerklePageFile`.
//!
//! Optimized for high-throughput Linux execution while remaining 100% deterministic:
//! - Flat O(1) direct-indexed `Vec<Option<Box<[u8; PAGE_SIZE]>>>` page table (zero BTreeMap lookups!)
//! - Flat O(1) `dirty_bits` bitmap + `dirty_list` (sorted on export for deterministic Merkle commits)
//! - Inline zero-loop fast paths for aligned/intra-page `u8`/`u16`/`u32`/`u64` loads, stores, and fetches
//! - On `wasm32-wasip1`, attaches directly to Chronolog's `chronolog_pages` (`MerklePageFile`) host imports.

pub const RAM_BASE: u64 = 0x8000_0000;
/// RAM's page in the emulator: allocation, dirty tracking and the unit RAM moves in.
pub const PAGE_SIZE: usize = 65_536;
/// The leaf of the `chronolog_pages` file RAM is committed to: RAM moves in `PAGE_SIZE` pages, but is
/// stored as 4 KiB leaves, so a page whose few words changed adds only the pieces that changed.
pub const MERKLE_PAGE_SIZE: usize = 4096;
pub const PAGE_SHIFT: u32 = 16;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "chronolog_pages")]
extern "C" {
    #[link_name = "open"]
    fn chronolog_pages_open(slot_index: i32, page_size: i32) -> i32;
    #[link_name = "read"]
    fn chronolog_pages_read(handle: i32, offset: i32, dest_ptr: *mut u8, length: i32) -> i32;
    #[link_name = "write"]
    fn chronolog_pages_write(handle: i32, offset: i32, src_ptr: *const u8, length: i32) -> i32;
    #[link_name = "commit"]
    fn chronolog_pages_commit(handle: i32, out_hash_ptr: *mut u8) -> i32;
    #[link_name = "close"]
    fn chronolog_pages_close(handle: i32) -> i32;
}

/// Native host callbacks mirroring `chronolog_pages` imports so the Cranelift JIT jet uses the
/// exact same `MerklePageFile` demand-paging, `PAGE_MISSING`, and fuel metering as `reactor.wasm`.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy, Debug)]
pub struct NativePagesHost {
    pub ctx: *mut core::ffi::c_void,
    pub read: unsafe extern "C" fn(ctx: *mut core::ffi::c_void, offset: i32, dest_ptr: *mut u8, length: i32) -> i32,
    pub write: unsafe extern "C" fn(ctx: *mut core::ffi::c_void, offset: i32, src_ptr: *const u8, length: i32) -> i32,
    pub commit: unsafe extern "C" fn(ctx: *mut core::ffi::c_void, out_hash_ptr: *mut u8) -> i32,
}

#[derive(Clone, Debug)]
pub struct PagedMemory {
    pub ram_size: u64,
    pages: Vec<Option<Box<[u8; PAGE_SIZE]>>>,
    dirty_bits: Vec<bool>,
    dirty_list: Vec<u32>,
    page_digests: Vec<u64>,
    digest_dirty_bits: Vec<bool>,
    digest_dirty_list: Vec<u32>,
    allocated_count: usize,
    /// Bumped whenever dirty bits are cleared or pages are replaced, so cached TLB host pointers re-mark dirty safely.
    pub write_epoch: u32,
    pub replace_epoch: u32,
    /// Optional `chronolog_pages` host handle (active on `wasm32`, or `Some(1)` when `native_pages` is attached).
    pages_handle: Option<i32>,
    #[cfg(not(target_arch = "wasm32"))]
    native_pages: Option<NativePagesHost>,
    /// A page the host did not hold when an access needed it (`chronolog_pages_read` answered
    /// `PAGE_MISSING`). The access failed without changing anything; the machine stops so the host
    /// can fetch the page and resume. The host clears it before each call.
    pub missing: Option<u32>,
    /// Probing: accesses load the pages they need (failing on a missing one) but writes change
    /// nothing. A device operation runs once like this on a copy of its device before it runs for
    /// real, so a missing page stops it before it has changed anything.
    pub probing: bool,
}

/// `chronolog_pages_read`'s answer for a page the host does not hold yet.
pub const PAGE_MISSING: i32 = -2;

#[inline]
fn hash_page_64k(page: &[u8; PAGE_SIZE]) -> u64 {
    let mut non_zero = 0u64;
    let mut h: u64 = 0xcbf29ce484222325;
    for chunk in page.chunks_exact(8) {
        let w = u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3],
            chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        non_zero |= w;
        h ^= w;
        h = h.wrapping_mul(0x100000001b3);
    }
    if non_zero == 0 {
        0
    } else if h == 0 {
        1
    } else {
        h
    }
}

impl PagedMemory {
    pub fn new(ram_size: u64) -> Self {
        let num_pages = ((ram_size + (PAGE_SIZE as u64 - 1)) / (PAGE_SIZE as u64)) as usize;
        Self {
            ram_size,
            pages: vec![None; num_pages],
            dirty_bits: vec![false; num_pages],
            dirty_list: Vec::new(),
            page_digests: vec![0; num_pages],
            digest_dirty_bits: vec![false; num_pages],
            digest_dirty_list: Vec::new(),
            allocated_count: 0,
            write_epoch: 1,
            replace_epoch: 1,
            pages_handle: None,
            #[cfg(not(target_arch = "wasm32"))]
            native_pages: None,
            missing: None,
            probing: false,
        }
    }

    #[inline(always)]
    fn mark_digest_dirty(&mut self, p_idx: usize) {
        if !self.digest_dirty_bits[p_idx] {
            self.digest_dirty_bits[p_idx] = true;
            self.digest_dirty_list.push(p_idx as u32);
        }
    }

    #[inline(always)]
    fn mark_dirty(&mut self, p_idx: usize) {
        if !self.dirty_bits[p_idx] {
            self.dirty_bits[p_idx] = true;
            self.dirty_list.push(p_idx as u32);
        }
        self.mark_digest_dirty(p_idx);
    }

    /// Attach this RAM instance to `chronolog_pages` slot `slot_index` (`-1` for fresh empty file).
    #[cfg(target_arch = "wasm32")]
    pub fn attach_chronolog_pages(&mut self, slot_index: i32) -> Result<i32, &'static str> {
        let h = unsafe { chronolog_pages_open(slot_index, MERKLE_PAGE_SIZE as i32) };
        if h <= 0 {
            return Err("CHRONOLOG_PAGES_OPEN_FAILED");
        }
        self.pages_handle = Some(h);
        Ok(h)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn attach_chronolog_pages(&mut self, _slot_index: i32) -> Result<i32, &'static str> {
        Err("CHRONOLOG_PAGES_WASM_ONLY")
    }

    /// Attach a native `chronolog_pages` callback host (used by the Cranelift JIT N-API jet).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn attach_native_pages(&mut self, host: NativePagesHost) {
        self.native_pages = Some(host);
        self.pages_handle = Some(1);
    }

    /// Update the per-call context pointer for `native_pages` callbacks.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn set_native_pages_ctx(&mut self, ctx: *mut core::ffi::c_void) {
        if let Some(ref mut host) = self.native_pages {
            host.ctx = ctx;
        }
    }

    /// Flush only dirty 64 KiB pages into `chronolog_pages` and return the 64-byte Merkle root hex.
    #[cfg(target_arch = "wasm32")]
    pub fn commit_chronolog_pages(&mut self) -> Result<Option<[u8; 64]>, &'static str> {
        let Some(h) = self.pages_handle else {
            return Ok(None);
        };
        let dirty = self.dirty_page_indices();
        for p_idx in dirty {
            if let Some(page) = self.pages.get(p_idx as usize).and_then(|o| o.as_deref()) {
                let offset = (p_idx as i32)
                    .checked_mul(PAGE_SIZE as i32)
                    .ok_or("PAGE_OFFSET_OVERFLOW")?;
                let rc = unsafe {
                    chronolog_pages_write(h, offset, page.as_ptr(), PAGE_SIZE as i32)
                };
                if rc < 0 {
                    return Err("CHRONOLOG_PAGES_WRITE_FAILED");
                }
            }
        }
        let mut root_buf = [0u8; 64];
        let len = unsafe { chronolog_pages_commit(h, root_buf.as_mut_ptr()) };
        if len != 64 {
            return Err("CHRONOLOG_PAGES_COMMIT_FAILED");
        }
        self.clear_dirty();
        let _ = unsafe { chronolog_pages_close(h) };
        self.pages_handle = None;
        Ok(Some(root_buf))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn commit_chronolog_pages(&mut self) -> Result<Option<[u8; 64]>, &'static str> {
        let Some(host) = self.native_pages else {
            return Ok(None);
        };
        let dirty = self.dirty_page_indices();
        for p_idx in dirty {
            if let Some(page) = self.pages.get(p_idx as usize).and_then(|o| o.as_deref()) {
                let offset = (p_idx as i32)
                    .checked_mul(PAGE_SIZE as i32)
                    .ok_or("PAGE_OFFSET_OVERFLOW")?;
                let rc = unsafe { (host.write)(host.ctx, offset, page.as_ptr(), PAGE_SIZE as i32) };
                if rc < 0 {
                    return Err("CHRONOLOG_PAGES_WRITE_FAILED");
                }
            }
        }
        let mut root_buf = [0u8; 64];
        let len = unsafe { (host.commit)(host.ctx, root_buf.as_mut_ptr()) };
        if len != 64 {
            return Err("CHRONOLOG_PAGES_COMMIT_FAILED");
        }
        self.clear_dirty();
        self.pages_handle = None;
        self.native_pages = None;
        Ok(Some(root_buf))
    }

    #[inline(always)]
    pub fn in_ram(&self, addr: u64, len: u64) -> bool {
        addr >= RAM_BASE
            && addr
                .checked_add(len)
                .map_or(false, |end| end <= RAM_BASE + self.ram_size)
    }

    /// Ensure page `p_idx` is loaded in memory (demand-fetching from `chronolog_pages` if attached).
    /// `None`: the host does not hold the page yet (`missing` names it).
    #[inline]
    fn ensure_page_loaded(&mut self, p_idx: usize) -> Option<&mut [u8; PAGE_SIZE]> {
        if self.pages[p_idx].is_none() && !self.allocate_page_cold(p_idx) {
            return None;
        }
        self.pages[p_idx].as_deref_mut()
    }

    /// Whether RAM pages come from the host (`chronolog_pages`), so an access may find one missing.
    #[inline]
    pub fn paged(&self) -> bool {
        self.pages_handle.is_some()
    }

    #[cold]
    fn allocate_page_cold(&mut self, p_idx: usize) -> bool {
        #[allow(unused_mut)]
        let mut buf = Box::new([0u8; PAGE_SIZE]);
        #[cfg(target_arch = "wasm32")]
        if let Some(h) = self.pages_handle {
            if let Some(offset) = (p_idx as i32).checked_mul(PAGE_SIZE as i32) {
                let rc = unsafe {
                    chronolog_pages_read(h, offset, buf.as_mut_ptr(), PAGE_SIZE as i32)
                };
                if rc == PAGE_MISSING {
                    self.missing = Some(p_idx as u32);
                    return false;
                }
                if rc < 0 {
                    buf.fill(0);
                }
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(host) = self.native_pages {
            if let Some(offset) = (p_idx as i32).checked_mul(PAGE_SIZE as i32) {
                let rc = unsafe { (host.read)(host.ctx, offset, buf.as_mut_ptr(), PAGE_SIZE as i32) };
                if rc == PAGE_MISSING {
                    self.missing = Some(p_idx as u32);
                    return false;
                }
                if rc < 0 {
                    buf.fill(0);
                }
            }
        }
        self.pages[p_idx] = Some(buf);
        self.allocated_count += 1;
        self.mark_digest_dirty(p_idx);
        true
    }

    pub fn load_bytes(&mut self, addr: u64, data: &[u8]) -> Result<(), ()> {
        if !self.in_ram(addr, data.len() as u64) {
            return Err(());
        }
        let start = (addr - RAM_BASE) as usize;
        if !data.is_empty() {
            // Every page first: a missing one fails the write before any byte of it lands
            for p_idx in (start >> PAGE_SHIFT)..=((start + data.len() - 1) >> PAGE_SHIFT) {
                self.ensure_page_loaded(p_idx).ok_or(())?;
            }
        }
        if self.probing {
            return Ok(());
        }
        let mut off = start;
        let mut rem = data;
        while !rem.is_empty() {
            let p_idx = off >> PAGE_SHIFT;
            let p_off = off & (PAGE_SIZE - 1);
            let take = (PAGE_SIZE - p_off).min(rem.len());
            let page = self.ensure_page_loaded(p_idx).ok_or(())?;
            page[p_off..p_off + take].copy_from_slice(&rem[..take]);
            self.mark_dirty(p_idx);
            off += take;
            rem = &rem[take..];
        }
        Ok(())
    }

    pub fn read_bytes(&mut self, addr: u64, out: &mut [u8]) -> Result<(), ()> {
        if !self.in_ram(addr, out.len() as u64) {
            return Err(());
        }
        let mut off = (addr - RAM_BASE) as usize;
        let mut dst = out;
        while !dst.is_empty() {
            let p_idx = off >> PAGE_SHIFT;
            let p_off = off & (PAGE_SIZE - 1);
            let take = (PAGE_SIZE - p_off).min(dst.len());
            if let Some(page) = self.pages[p_idx].as_deref() {
                dst[..take].copy_from_slice(&page[p_off..p_off + take]);
            } else if self.pages_handle.is_some() {
                let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                dst[..take].copy_from_slice(&page[p_off..p_off + take]);
            } else {
                dst[..take].fill(0);
            }
            off += take;
            dst = &mut dst[take..];
        }
        Ok(())
    }

    #[inline(always)]
    pub fn read_u8(&mut self, addr: u64) -> Result<u8, ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel >= self.ram_size {
            return Err(());
        }
        let p_idx = (rel as usize) >> PAGE_SHIFT;
        let p_off = (rel as usize) & (PAGE_SIZE - 1);
        if let Some(page) = self.pages[p_idx].as_deref() {
            Ok(page[p_off])
        } else if self.pages_handle.is_some() {
            Ok(self.ensure_page_loaded(p_idx).ok_or(())?[p_off])
        } else {
            Ok(0)
        }
    }

    #[inline(always)]
    pub fn read_u16(&mut self, addr: u64) -> Result<u16, ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 2 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 2 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                if let Some(page) = self.pages[p_idx].as_deref() {
                    return Ok(u16::from_le_bytes([page[p_off], page[p_off + 1]]));
                } else if self.pages_handle.is_some() {
                    let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                    return Ok(u16::from_le_bytes([page[p_off], page[p_off + 1]]));
                } else {
                    return Ok(0);
                }
            }
        }
        let mut b = [0u8; 2];
        self.read_bytes(addr, &mut b)?;
        Ok(u16::from_le_bytes(b))
    }

    #[inline(always)]
    pub fn read_u32(&mut self, addr: u64) -> Result<u32, ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 4 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 4 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                if let Some(page) = self.pages[p_idx].as_deref() {
                    return Ok(u32::from_le_bytes(page[p_off..p_off + 4].try_into().unwrap()));
                } else if self.pages_handle.is_some() {
                    let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                    return Ok(u32::from_le_bytes(page[p_off..p_off + 4].try_into().unwrap()));
                } else {
                    return Ok(0);
                }
            }
        }
        let mut b = [0u8; 4];
        self.read_bytes(addr, &mut b)?;
        Ok(u32::from_le_bytes(b))
    }

    #[inline(always)]
    pub fn read_u64(&mut self, addr: u64) -> Result<u64, ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 8 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 8 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                if let Some(page) = self.pages[p_idx].as_deref() {
                    return Ok(u64::from_le_bytes(page[p_off..p_off + 8].try_into().unwrap()));
                } else if self.pages_handle.is_some() {
                    let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                    return Ok(u64::from_le_bytes(page[p_off..p_off + 8].try_into().unwrap()));
                } else {
                    return Ok(0);
                }
            }
        }
        let mut b = [0u8; 8];
        self.read_bytes(addr, &mut b)?;
        Ok(u64::from_le_bytes(b))
    }

    #[inline(always)]
    pub fn write_u8(&mut self, addr: u64, val: u8) -> Result<(), ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel >= self.ram_size {
            return Err(());
        }
        let p_idx = (rel as usize) >> PAGE_SHIFT;
        let p_off = (rel as usize) & (PAGE_SIZE - 1);
        let probing = self.probing;
        let page = self.ensure_page_loaded(p_idx).ok_or(())?;
        if probing {
            return Ok(());
        }
        page[p_off] = val;
        self.mark_dirty(p_idx);
        Ok(())
    }

    #[inline(always)]
    pub fn write_u16(&mut self, addr: u64, val: u16) -> Result<(), ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 2 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 2 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                let probing = self.probing;
                let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                if probing {
                    return Ok(());
                }
                page[p_off..p_off + 2].copy_from_slice(&val.to_le_bytes());
                self.mark_dirty(p_idx);
                return Ok(());
            }
        }
        self.load_bytes(addr, &val.to_le_bytes())
    }

    #[inline(always)]
    pub fn write_u32(&mut self, addr: u64, val: u32) -> Result<(), ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 4 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 4 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                let probing = self.probing;
                let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                if probing {
                    return Ok(());
                }
                page[p_off..p_off + 4].copy_from_slice(&val.to_le_bytes());
                self.mark_dirty(p_idx);
                return Ok(());
            }
        }
        self.load_bytes(addr, &val.to_le_bytes())
    }

    #[inline(always)]
    pub fn write_u64(&mut self, addr: u64, val: u64) -> Result<(), ()> {
        let rel = addr.wrapping_sub(RAM_BASE);
        if rel + 8 <= self.ram_size {
            let p_off = (rel as usize) & (PAGE_SIZE - 1);
            if p_off <= PAGE_SIZE - 8 {
                let p_idx = (rel as usize) >> PAGE_SHIFT;
                let probing = self.probing;
                let page = self.ensure_page_loaded(p_idx).ok_or(())?;
                if probing {
                    return Ok(());
                }
                page[p_off..p_off + 8].copy_from_slice(&val.to_le_bytes());
                self.mark_dirty(p_idx);
                return Ok(());
            }
        }
        self.load_bytes(addr, &val.to_le_bytes())
    }

    pub fn dirty_page_indices(&self) -> Vec<u32> {
        let mut out = self.dirty_list.clone();
        out.sort_unstable();
        out
    }

    pub fn clear_dirty(&mut self) {
        for &idx in &self.dirty_list {
            self.dirty_bits[idx as usize] = false;
        }
        self.dirty_list.clear();
        self.write_epoch = self.write_epoch.wrapping_add(1);
    }

    /// Return a direct pointer to the 4 KiB subpage containing `paddr` if resident in RAM.
    #[inline(always)]
    pub fn subpage_ptr_read(&self, paddr: u64) -> Option<*const u8> {
        if paddr < RAM_BASE {
            return None;
        }
        let off = (paddr - RAM_BASE) as usize;
        if off >= self.ram_size as usize {
            return None;
        }
        let p_idx = off >> PAGE_SHIFT;
        let sub_off = (off & (PAGE_SIZE - 1)) & !0xfffusize;
        self.pages.get(p_idx)?.as_deref().map(|p| unsafe { p.as_ptr().add(sub_off) })
    }

    /// Ensure the 64 KiB RAM page containing `paddr` is allocated and marked dirty, returning a
    /// direct mutable pointer to its 4 KiB subpage.
    #[inline(always)]
    pub fn subpage_ptr_write(&mut self, paddr: u64) -> Option<*mut u8> {
        if paddr < RAM_BASE {
            return None;
        }
        let off = (paddr - RAM_BASE) as usize;
        if off >= self.ram_size as usize {
            return None;
        }
        let p_idx = off >> PAGE_SHIFT;
        if p_idx >= self.pages.len() {
            return None;
        }
        // Demand-load like every other write path: with `chronolog_pages` attached (canonical WASM
        // resuming from a `ramRoot`), a non-resident page holds committed data, not zeros. Zero-filling
        // here wiped the whole 64 KiB page on the first fast-path store after a stateless resume.
        self.ensure_page_loaded(p_idx)?;
        self.mark_dirty(p_idx);
        let sub_off = (off & (PAGE_SIZE - 1)) & !0xfffusize;
        self.pages[p_idx].as_deref_mut().map(|p| unsafe { p.as_mut_ptr().add(sub_off) })
    }

    pub fn page(&self, page_index: u32) -> Option<&[u8; PAGE_SIZE]> {
        self.pages.get(page_index as usize).and_then(|o| o.as_deref())
    }

    pub fn set_page(&mut self, page_index: u32, data: &[u8; PAGE_SIZE]) {
        let idx = page_index as usize;
        if idx >= self.pages.len() {
            return;
        }
        if self.pages[idx].is_none() {
            self.allocated_count += 1;
        }
        let mut buf = Box::new([0u8; PAGE_SIZE]);
        buf.copy_from_slice(data);
        self.pages[idx] = Some(buf);
        self.mark_digest_dirty(idx);
        self.write_epoch = self.write_epoch.wrapping_add(1);
        self.replace_epoch = self.replace_epoch.wrapping_add(1);
    }

    pub fn allocated_page_count(&self) -> usize {
        self.allocated_count
    }

    /// Return sorted indices of all resident non-zero 64 KiB RAM pages.
    pub fn non_zero_page_indices(&self) -> Vec<u32> {
        let mut out = Vec::with_capacity(self.allocated_count);
        for (idx, slot) in self.pages.iter().enumerate() {
            if let Some(page) = slot.as_deref() {
                let mut nz = false;
                for chunk in page.chunks_exact(8) {
                    if u64::from_le_bytes([
                        chunk[0], chunk[1], chunk[2], chunk[3],
                        chunk[4], chunk[5], chunk[6], chunk[7],
                    ]) != 0
                    {
                        nz = true;
                        break;
                    }
                }
                if nz {
                    out.push(idx as u32);
                }
            }
        }
        out
    }

    /// Incremental O(dirty pages) deterministic 64-bit commitment over all non-zero resident RAM pages.
    pub fn ram_digest(&mut self) -> u64 {
        for &p_idx in &self.digest_dirty_list {
            let idx = p_idx as usize;
            self.digest_dirty_bits[idx] = false;
            self.page_digests[idx] = match self.pages[idx].as_deref() {
                Some(page) => hash_page_64k(page),
                None => 0,
            };
        }
        if !self.digest_dirty_list.is_empty() {
            // Cached TLB host write pointers only mark digest-dirty on fill: force a refill so writes
            // after this digest are tracked again.
            self.write_epoch = self.write_epoch.wrapping_add(1);
        }
        self.digest_dirty_list.clear();
        let mut h: u64 = 0xcbf29ce484222325;
        for (idx, &pd) in self.page_digests.iter().enumerate() {
            if pd == 0 {
                continue;
            }
            h ^= idx as u64;
            h = h.wrapping_mul(0x100000001b3);
            h ^= pd;
            h = h.wrapping_mul(0x100000001b3);
        }
        h
    }
}
