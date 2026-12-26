// SPDX-License-Identifier: MIT
//! A file's mode: what `chmod` sets, and what `test -x`, `ls -l` and `./script` ask.
//!
//! WASI's own file status carries no mode and WASI cannot change one, so both are `wasi_ext` calls. The
//! runtime keeps the modes, on the drive as elsewhere, and every program of a run sees them.
use crate::coreutils::resolve_path;
use std::fs;
use std::io::{self, Read};

pub const READ: i32 = 4;
pub const WRITE: i32 = 2;
pub const EXECUTE: i32 = 1;

/// Links followed before a path counts as a loop.
const MAX_LINKS: u32 = 40;

/// The bits of `READ`, `WRITE` and `EXECUTE` that anyone has on the file at the absolute `path`;
/// none for a missing file. The mount and the host still authorize the actual access.
pub fn access(path: &str) -> i32 {
    let mode = modes(&[path.to_string()])[0].unwrap_or(0);
    [(0o444, READ), (0o222, WRITE), (0o111, EXECUTE)].iter().filter(|(bits, _)| mode & bits != 0).map(|(_, bit)| bit).sum()
}

/// The permission bits of each absolute path, None for a missing file.
pub fn modes(paths: &[String]) -> Vec<Option<u32>> {
    paths.iter().map(|path| {
        let (path, is_dir) = follow(path)?;
        if path == "/pkg" || path.starts_with("/pkg/") {
            // Packages are read-only and keep no modes: what the shell runs from there is executable
            return Some(if is_dir || is_program(&path).unwrap_or(false) { 0o555 } else { 0o444 });
        }
        // npm's commands: a job installs them, and a job can set no mode
        if path.contains("/node_modules/.bin/") { return Some(0o755); }
        system::mode(&path)
    }).collect()
}

/// Give the file at the absolute `path` its mode.
pub fn set_mode(path: &str, mode: u32) -> Result<(), String> {
    system::set_mode(&follow(path).ok_or("No such file or directory")?.0, mode)
}

/// Give copies the modes of the files they were made from: all of a mode, or only that a file is
/// executable.
pub fn copied(pairs: &[(String, String)], all: bool) -> Result<(), String> {
    for (from, to) in pairs {
        let &[Some(from), Some(old)] = &modes(&[from.clone(), to.clone()])[..] else { continue };
        let new = if all { from } else if old & 0o111 == 0 { old | (from & 0o111) } else { old };
        if new != old { set_mode(to, new)?; }
    }
    Ok(())
}

/// A Wasm program or a `#!` script.
pub fn looks_executable(head: &[u8]) -> bool {
    head.starts_with(b"\0asm") || head.starts_with(b"#!")
}

fn is_program(path: &str) -> io::Result<bool> {
    let mut head = Vec::new();
    fs::File::open(path)?.take(4).read_to_end(&mut head)?;
    Ok(looks_executable(&head))
}

/// The path behind links, and whether it is a directory. The system reports a link itself, whose
/// mode says nothing about the file behind it.
fn follow(path: &str) -> Option<(String, bool)> {
    let mut target = path.to_string();
    for _ in 0..=MAX_LINKS {
        let meta = fs::symlink_metadata(&target).ok()?;
        if !meta.is_symlink() { return Some((target, meta.is_dir())); }
        let to = fs::read_link(&target).ok()?;
        target = resolve_path(&resolve_path(&target, ".."), &to.to_string_lossy());
    }
    None
}

/// `path` without links, in its directories either. None where one leads nowhere.
pub fn real_path(path: &str) -> Option<String> {
    path.split('/').filter(|part| !part.is_empty())
        .try_fold(String::new(), |dir, part| Some(follow(&format!("{}/{part}", dir.trim_end_matches('/')))?.0))
}

#[cfg(target_os = "wasi")]
mod system {
    use chronolog_proc_sdk::ERRNO_ROFS;

    #[link(wasm_import_module = "wasi_ext")]
    extern "C" {
        fn path_stat(dir: i32, follow: i32, path: *const u8, len: usize, out: *mut u8) -> i32;
        fn path_chmod(dir: i32, path: *const u8, len: usize, mode: u32) -> i32;
    }

    /// Descriptor 3 is `/`.
    const ROOT: i32 = 3;
    /// A `filestat`, whose first words are 64 bits wide, and the mode after it.
    #[repr(C, align(8))]
    struct Stat { filestat: [u8; 64], mode: u32 }

    pub fn mode(path: &str) -> Option<u32> {
        let mut stat = Stat { filestat: [0; 64], mode: 0 };
        // SAFETY: the call reads the path and writes the 68 bytes of a `Stat`
        let errno = unsafe { path_stat(ROOT, 1, path.as_ptr(), path.len(), (&raw mut stat).cast()) };
        (errno == 0).then_some(stat.mode & 0o7777)
    }

    pub fn set_mode(path: &str, mode: u32) -> Result<(), String> {
        // It has no set-user-ID, set-group-ID or sticky bit
        if mode > 0o777 { return Err("Operation not supported".into()); }
        // SAFETY: the call reads the path
        match unsafe { path_chmod(ROOT, path.as_ptr(), path.len(), mode) } {
            0 => Ok(()),
            ERRNO_ROFS => Err("Read-only file system".into()),
            errno => Err(format!("errno:{errno}")),
        }
    }
}

/// Where the shell's own tests run.
#[cfg(not(target_os = "wasi"))]
mod system {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    pub fn mode(path: &str) -> Option<u32> {
        fs::metadata(path).ok().map(|m| m.permissions().mode() & 0o7777)
    }

    pub fn set_mode(path: &str, mode: u32) -> Result<(), String> {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())
    }
}
