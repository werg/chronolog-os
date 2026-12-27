// SPDX-License-Identifier: MIT
//! `std::fs` for the shell's own commands: what they make gets the mode that a script's `umask` leaves
//! of it. The runtime gives a new file 644 and a directory 755, which is right until a script says else.
pub use std::fs::*;
use std::cell::Cell;
use std::io;
use std::path::{Path, PathBuf};

/// What a program begins with.
const USUAL: u32 = 0o022;

thread_local! {
    static MASK: Cell<Option<u32>> = const { Cell::new(None) };
}

/// The mask of the script whose command runs, None where it has set none.
pub fn set_umask(mask: Option<u32>) { MASK.set(mask); }

/// What the mask leaves of a mode.
pub fn masked(mode: u32) -> u32 { mode & !MASK.get().unwrap_or(USUAL) }

fn made<T>(path: &Path, mode: u32, make: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
    let new = MASK.get().is_some() && !path.exists();
    let made = make()?;
    if new { let _ = crate::access::set_mode(&path.to_string_lossy(), masked(mode)); }
    Ok(made)
}

pub fn write(path: impl AsRef<Path>, data: impl AsRef<[u8]>) -> io::Result<()> {
    made(path.as_ref(), 0o666, || std::fs::write(&path, data))
}

pub fn create(path: impl AsRef<Path>) -> io::Result<File> { made(path.as_ref(), 0o666, || File::create(&path)) }

/// Open the file as `how` says, which may make it.
pub fn open(how: &OpenOptions, path: impl AsRef<Path>) -> io::Result<File> { made(path.as_ref(), 0o666, || how.open(&path)) }

pub fn create_dir(path: impl AsRef<Path>) -> io::Result<()> { made(path.as_ref(), 0o777, || std::fs::create_dir(&path)) }

pub fn create_dir_all(path: impl AsRef<Path>) -> io::Result<()> {
    if MASK.get().is_none() { return std::fs::create_dir_all(path); }
    let missing: Vec<PathBuf> = path.as_ref().ancestors().take_while(|dir| !dir.as_os_str().is_empty() && !dir.exists()).map(Path::to_path_buf).collect();
    missing.iter().rev().try_for_each(create_dir)
}
