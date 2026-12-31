// SPDX-License-Identifier: MIT
//! `std::fs` for the shell's own commands, and the mask of modes: what they make, and the programs they start, get what a
//! script's `umask` leaves. The process has one, a subshell without a process of its own another.
pub use std::fs::*;
use crate::input::Input;
use std::cell::{Cell, RefCell};
use std::path::Path;
use std::rc::Rc;

type FdLookup = Rc<dyn Fn(u8) -> std::io::Result<Rc<Input>>>;

thread_local! {
    static MASK: Cell<Option<u32>> = const { Cell::new(None) };
    static FD_LOOKUP: RefCell<Option<FdLookup>> = const { RefCell::new(None) };
}

pub struct FdScope(Option<FdLookup>);

impl Drop for FdScope {
    fn drop(&mut self) {
        FD_LOOKUP.with(|slot| *slot.borrow_mut() = self.0.take());
    }
}

pub fn with_fd_lookup(lookup: FdLookup) -> FdScope {
    let prev = FD_LOOKUP.with(|slot| slot.borrow_mut().replace(lookup));
    FdScope(prev)
}

pub fn parse_dev_fd(path: &Path) -> Option<u8> {
    let s = path.to_str()?;
    s.strip_prefix("/dev/fd/").or_else(|| s.strip_prefix("/proc/self/fd/"))?.parse().ok()
}

/// Resolve a `/dev/fd/<n>` or `/proc/self/fd/<n>` path to its shell `Input` (or an error such as
/// `EBADF` for a closed or write-only descriptor). Returns `None` when `path` is not a descriptor
/// path or no shell descriptor scope is active.
pub fn open_fd_input<P: AsRef<Path>>(path: P) -> Option<std::io::Result<Rc<Input>>> {
    let fd = parse_dev_fd(path.as_ref())?;
    FD_LOOKUP.with(|slot| slot.borrow().as_ref().map(|f| f(fd)))
}

pub fn read<P: AsRef<Path>>(path: P) -> std::io::Result<Vec<u8>> {
    if let Some(res) = open_fd_input(path.as_ref()) {
        let input = res?;
        let bytes = input.to_vec();
        input.settle();
        return Ok(bytes);
    }
    std::fs::read(path)
}

pub fn read_to_string<P: AsRef<Path>>(path: P) -> std::io::Result<String> {
    if let Some(res) = open_fd_input(path.as_ref()) {
        let input = res?;
        let bytes = input.to_vec();
        input.settle();
        return String::from_utf8(bytes).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
    }
    std::fs::read_to_string(path)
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
