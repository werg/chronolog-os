//! The allocator of the OS's Wasm programs, which have one thread and end soon. A small block comes from a list of
//! free ones of its size, which takes about ten instructions; wasi-libc's takes a hundred. All others are the
//! system's. Rust says a block's size when it frees it, so nothing is kept beside a block.
//!
//! What was freed is for blocks of the same size, until the program ends.
#![no_std]

extern crate std;

use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ptr::null_mut;
use std::alloc::System;

/// The sizes, in units of 16 bytes: four between a power of two and the next.
const SIZES: [u8; 20] = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64];
const LARGEST: usize = 64 * 16;
/// How much is taken from the system at a time for blocks of one size.
const RUN: usize = 4096;

/// For a number of units the first size that has room for them.
const CLASS_OF: [u8; 65] = {
    let mut table = [0; 65];
    let (mut units, mut class) = (0, 0);
    while units < table.len() {
        if units > SIZES[class] as usize {
            class += 1;
        }
        table[units] = class as u8;
        units += 1;
    }
    table
};

/// The free blocks of one size: those given back, each of which holds the next one's address, and the
/// rest of the newest run.
#[derive(Clone, Copy)]
struct Class {
    freed: *mut u8,
    fresh: *mut u8,
    end: *mut u8,
}

/// Whether programs for this target have one thread: wasm32-wasip1's have.
const ONE_THREAD: bool = cfg!(all(target_family = "wasm", not(target_feature = "atomics")));

/// Where programs have threads (`ALONE` is false) every block is the system's.
pub struct Heap<const ALONE: bool = ONE_THREAD>(UnsafeCell<[Class; SIZES.len()]>);

// SAFETY: nothing here is used by two threads.
unsafe impl<const ALONE: bool> Sync for Heap<ALONE> {}

impl<const ALONE: bool> Heap<ALONE> {
    #[allow(clippy::new_without_default)]
    pub const fn new() -> Self {
        Self(UnsafeCell::new([Class { freed: null_mut(), fresh: null_mut(), end: null_mut() }; SIZES.len()]))
    }
}

fn class_of<const ALONE: bool>(layout: Layout) -> Option<usize> {
    (ALONE && layout.size() <= LARGEST && layout.align() <= 16).then(|| CLASS_OF[layout.size().div_ceil(16)] as usize)
}

// SAFETY: a block is in one list or in use, and has its class's size, which is at least the layout's. A run
// begins at a multiple of 16, and so do its blocks.
unsafe impl<const ALONE: bool> GlobalAlloc for Heap<ALONE> {
    #[inline]
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let Some(index) = class_of::<ALONE>(layout) else { return System.alloc(layout) };
        let class = &mut (*self.0.get())[index];
        let block = class.freed;
        if !block.is_null() {
            class.freed = *block.cast();
            return block;
        }
        if class.fresh == class.end {
            return more(class, index);
        }
        let block = class.fresh;
        class.fresh = block.add(SIZES[index] as usize * 16);
        block
    }

    #[inline]
    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let Some(index) = class_of::<ALONE>(layout) else { return System.dealloc(block, layout) };
        let class = &mut (*self.0.get())[index];
        *block.cast() = class.freed;
        class.freed = block;
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if class_of::<ALONE>(layout).is_none() {
            return System.alloc_zeroed(layout);
        }
        let block = self.alloc(layout);
        if !block.is_null() {
            block.write_bytes(0, layout.size());
        }
        block
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let wanted = Layout::from_size_align_unchecked(size, layout.align());
        match (class_of::<ALONE>(layout), class_of::<ALONE>(wanted)) {
            (None, None) => return System.realloc(block, layout, size),
            (had, has) if had == has => return block,
            _ => {}
        }
        let moved = self.alloc(wanted);
        if !moved.is_null() {
            moved.copy_from_nonoverlapping(block, layout.size().min(size));
            self.dealloc(block, layout);
        }
        moved
    }
}

/// The first block of a new run.
#[cold]
#[inline(never)]
unsafe fn more(class: &mut Class, index: usize) -> *mut u8 {
    let size = SIZES[index] as usize * 16;
    let run = System.alloc(Layout::from_size_align_unchecked(RUN, 16));
    if !run.is_null() {
        class.fresh = run.add(size);
        class.end = run.add(RUN / size * size);
    }
    run
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    #[test]
    fn blocks_keep_their_bytes_whatever_is_allocated_freed_and_resized_beside_them() {
        let heap = Heap::<true>::new();
        let check = |(block, layout, value): &(*mut u8, Layout, u8), n: usize| unsafe {
            assert_eq!(block.align_offset(layout.align()), 0);
            assert!((0..n).all(|i| *block.add(i) == *value));
        };
        let (mut at, mut x) = (Vec::new(), 77u32);
        for turn in 0..200_000 {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            let size = if x & 7 != 0 { (x >> 8) as usize % 1100 } else { (x >> 8) as usize % 9000 } + 1;
            let layout = Layout::from_size_align(size, 1 << (x >> 5 & 7)).unwrap();
            let index = if at.len() < 500 {
                let block = unsafe { if x & 8 == 0 { heap.alloc(layout) } else { heap.alloc_zeroed(layout) } };
                if x & 8 != 0 {
                    check(&(block, layout, 0), size);
                }
                at.push((block, layout, 0));
                at.len() - 1
            } else {
                let index = (x >> 4) as usize % at.len();
                check(&at[index], at[index].1.size());
                let (block, had, value) = at[index];
                if x & 16 == 0 {
                    unsafe { heap.dealloc(block, had) };
                    at.swap_remove(index);
                    continue;
                }
                let block = unsafe { heap.realloc(block, had, size) };
                at[index] = (block, Layout::from_size_align(size, had.align()).unwrap(), value);
                check(&at[index], had.size().min(size));
                index
            };
            at[index].2 = turn as u8;
            let (block, layout, value) = at[index];
            unsafe { block.write_bytes(value, layout.size()) };
        }
        for block in at {
            check(&block, block.1.size());
            unsafe { heap.dealloc(block.0, block.1) };
        }
    }

    #[test]
    fn a_freed_block_is_the_next_of_its_size() {
        let heap = Heap::<true>::new();
        let layout = |size| Layout::from_size_align(size, 8).unwrap();
        unsafe {
            let first = heap.alloc(layout(100));
            assert_eq!(heap.realloc(first, layout(100), 112), first);
            heap.dealloc(first, layout(112));
            assert_ne!(heap.alloc(layout(113)), first);
            assert_eq!(heap.alloc(layout(97)), first);
        }
    }
}
