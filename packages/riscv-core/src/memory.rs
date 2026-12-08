//! 64 KiB demand-paged sparse physical memory matching Chronolog's `MerklePageFile`.
//!
//! Tracks exact dirty page indices so snapshots commit ONLY mutated 64 KiB pages.

use std::collections::{BTreeMap, BTreeSet};

pub const RAM_BASE: u64 = 0x8000_0000;
pub const PAGE_SIZE: usize = 65_536; // 64 KiB Merkle page size
pub const PAGE_SHIFT: u32 = 16;

#[derive(Clone, Debug)]
pub struct PagedMemory {
    pub ram_size: u64,
    pages: BTreeMap<u32, Box<[u8; PAGE_SIZE]>>,
    dirty_pages: BTreeSet<u32>,
}

impl PagedMemory {
    pub fn new(ram_size: u64) -> Self {
        Self {
            ram_size,
            pages: BTreeMap::new(),
            dirty_pages: BTreeSet::new(),
        }
    }

    #[inline]
    pub fn in_ram(&self, addr: u64, len: u64) -> bool {
        addr >= RAM_BASE && addr.checked_add(len).map_or(false, |end| end <= RAM_BASE + self.ram_size)
    }

    pub fn load_bytes(&mut self, addr: u64, data: &[u8]) -> Result<(), ()> {
        if !self.in_ram(addr, data.len() as u64) {
            return Err(());
        }
        let mut off = (addr - RAM_BASE) as usize;
        let mut rem = data;
        while !rem.is_empty() {
            let p_idx = (off >> PAGE_SHIFT) as u32;
            let p_off = off & (PAGE_SIZE - 1);
            let take = (PAGE_SIZE - p_off).min(rem.len());
            let page = self.pages.entry(p_idx).or_insert_with(|| Box::new([0u8; PAGE_SIZE]));
            page[p_off..p_off + take].copy_from_slice(&rem[..take]);
            self.dirty_pages.insert(p_idx);
            off += take;
            rem = &rem[take..];
        }
        Ok(())
    }

    pub fn read_bytes(&self, addr: u64, out: &mut [u8]) -> Result<(), ()> {
        if !self.in_ram(addr, out.len() as u64) {
            return Err(());
        }
        let mut off = (addr - RAM_BASE) as usize;
        let mut dst = out;
        while !dst.is_empty() {
            let p_idx = (off >> PAGE_SHIFT) as u32;
            let p_off = off & (PAGE_SIZE - 1);
            let take = (PAGE_SIZE - p_off).min(dst.len());
            if let Some(page) = self.pages.get(&p_idx) {
                dst[..take].copy_from_slice(&page[p_off..p_off + take]);
            } else {
                dst[..take].fill(0);
            }
            off += take;
            dst = &mut dst[take..];
        }
        Ok(())
    }

    #[inline]
    pub fn read_u8(&self, addr: u64) -> Result<u8, ()> {
        let mut b = [0u8; 1];
        self.read_bytes(addr, &mut b)?;
        Ok(b[0])
    }

    #[inline]
    pub fn read_u16(&self, addr: u64) -> Result<u16, ()> {
        let mut b = [0u8; 2];
        self.read_bytes(addr, &mut b)?;
        Ok(u16::from_le_bytes(b))
    }

    #[inline]
    pub fn read_u32(&self, addr: u64) -> Result<u32, ()> {
        let mut b = [0u8; 4];
        self.read_bytes(addr, &mut b)?;
        Ok(u32::from_le_bytes(b))
    }

    #[inline]
    pub fn read_u64(&self, addr: u64) -> Result<u64, ()> {
        let mut b = [0u8; 8];
        self.read_bytes(addr, &mut b)?;
        Ok(u64::from_le_bytes(b))
    }

    #[inline]
    pub fn write_u8(&mut self, addr: u64, val: u8) -> Result<(), ()> {
        self.load_bytes(addr, &[val])
    }

    #[inline]
    pub fn write_u16(&mut self, addr: u64, val: u16) -> Result<(), ()> {
        self.load_bytes(addr, &val.to_le_bytes())
    }

    #[inline]
    pub fn write_u32(&mut self, addr: u64, val: u32) -> Result<(), ()> {
        self.load_bytes(addr, &val.to_le_bytes())
    }

    #[inline]
    pub fn write_u64(&mut self, addr: u64, val: u64) -> Result<(), ()> {
        self.load_bytes(addr, &val.to_le_bytes())
    }

    pub fn dirty_page_indices(&self) -> Vec<u32> {
        self.dirty_pages.iter().copied().collect()
    }

    pub fn clear_dirty(&mut self) {
        self.dirty_pages.clear();
    }

    pub fn page(&self, page_index: u32) -> Option<&[u8; PAGE_SIZE]> {
        self.pages.get(&page_index).map(|b| &**b)
    }

    pub fn set_page(&mut self, page_index: u32, data: &[u8; PAGE_SIZE]) {
        let mut buf = Box::new([0u8; PAGE_SIZE]);
        buf.copy_from_slice(data);
        self.pages.insert(page_index, buf);
    }

    pub fn allocated_page_count(&self) -> usize {
        self.pages.len()
    }

    /// Deterministic FNV-1a + page-index commitment over all non-zero RAM pages (for cross-runner verification).
    pub fn ram_digest(&self) -> u64 {
        let mut h: u64 = 0xcbf29ce484222325;
        for (&idx, page) in &self.pages {
            if page.iter().all(|&b| b == 0) {
                continue;
            }
            h ^= idx as u64;
            h = h.wrapping_mul(0x100000001b3);
            for &b in page.iter() {
                h ^= b as u64;
                h = h.wrapping_mul(0x100000001b3);
            }
        }
        h
    }
}
