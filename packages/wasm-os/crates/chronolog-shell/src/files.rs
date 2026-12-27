// SPDX-License-Identifier: MIT
//! `std::fs` for the shell's own commands, and the mask of modes: what they make, and the programs they start, get what a
//! script's `umask` leaves. The process has one, a subshell without a process of its own another.
pub use std::fs::*;
use std::cell::Cell;

thread_local! {
    static MASK: Cell<Option<u32>> = const { Cell::new(None) };
}

/// The process's mask.
pub fn umask() -> u32 {
    MASK.get().unwrap_or_else(|| {
        let mask = system(None);
        MASK.set(Some(mask));
        mask
    })
}

/// The mask of the script whose command runs.
pub fn set_umask(mask: u32) { if umask() != mask { system(Some(mask)); MASK.set(Some(mask)); } }

/// What the mask leaves of a mode.
pub fn masked(mode: u32) -> u32 { mode & !umask() }

#[cfg(target_arch = "wasm32")]
use chronolog_proc_sdk::umask as system;

/// Each test's thread has one of its own.
#[cfg(not(target_arch = "wasm32"))]
fn system(next: Option<u32>) -> u32 {
    // SAFETY: neither call touches memory
    unsafe {
        libc::unshare(libc::CLONE_FS);
        let before = libc::umask(next.unwrap_or(0o022));
        if next.is_none() { libc::umask(before); }
        before
    }
}
