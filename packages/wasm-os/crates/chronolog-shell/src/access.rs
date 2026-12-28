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

/// Whether what `meta` describes, at the absolute `path`, is a FIFO.
pub fn is_fifo(meta: &fs::Metadata, path: &str) -> bool {
    !(meta.is_file() || meta.is_dir() || meta.is_symlink()) && system::is_fifo(path)
}

/// The FIFO at the absolute `path`, open once somebody has its other end; None for anything else.
pub fn open_fifo(path: &str, reads: bool, writes: bool) -> io::Result<Option<fs::File>> {
    if !fs::metadata(path).is_ok_and(|meta| is_fifo(&meta, path)) { return Ok(None); }
    let file = fs::OpenOptions::new().read(reads).write(writes).open(path)?;
    if !(reads && writes) { chronolog_proc_sdk::fifo_opened(&file); }
    Ok(Some(file))
}

/// Make a FIFO at the absolute `path`, which no file has yet, with this mode whatever the mask is.
pub fn make_fifo(path: &str, mode: u32) -> io::Result<()> {
    system::make_fifo(path, mode)?;
    if crate::files::masked(mode) == mode { Ok(()) } else { system::set_mode(path, mode).map_err(io::Error::other) }
}

/// A copy whose mode may not be the right one yet.
pub struct Copied {
    pub from: String,
    pub to: String,
    /// Nothing was at `to`
    pub new: bool,
}

/// Give copies the modes of the files they were made from: `all` of it, or what `umask` leaves of it.
/// A file that was there before only becomes executable.
pub fn copied(pairs: &[Copied], all: bool) -> Result<(), String> {
    for Copied { from, to, new } in pairs {
        // Nobody can change a package, but a copy of it
        let mine = if from.starts_with("/pkg/") { 0o200 } else { 0 };
        let &[Some(from), Some(old)] = &modes(&[from.clone(), to.clone()])[..] else { continue };
        let new = if all { from } else if *new { crate::files::masked(from | mine) } else if old & 0o111 == 0 { old | (from & 0o111) } else { old };
        if new != old { set_mode(to, new)?; }
    }
    Ok(())
}

/// A Wasm program, a `#!` script or a Linux executable, which the command `ld.so` starts.
pub fn looks_executable(head: &[u8]) -> bool {
    [&b"\0asm"[..], b"#!", b"\x7fELF"].iter().any(|magic| head.starts_with(magic))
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
        fn path_mkfifo(dir: i32, path: *const u8, len: usize, mode: u32) -> i32;
    }

    /// Descriptor 3 is `/`.
    const ROOT: i32 = 3;
    /// A `filestat`, whose first words are 64 bits wide, and the mode after it.
    #[repr(C, align(8))]
    struct Stat { filestat: [u8; 64], mode: u32 }

    fn stat(path: &str) -> Option<Stat> {
        let mut stat = Stat { filestat: [0; 64], mode: 0 };
        // SAFETY: the call reads the path and writes the 68 bytes of a `Stat`
        let errno = unsafe { path_stat(ROOT, 1, path.as_ptr(), path.len(), (&raw mut stat).cast()) };
        (errno == 0).then_some(stat)
    }

    pub fn mode(path: &str) -> Option<u32> {
        stat(path).map(|stat| stat.mode & 0o7777)
    }

    /// The byte after the two numbers of a `filestat` is the file's type. WASI has none for a FIFO, which is of the unknown one.
    pub fn is_fifo(path: &str) -> bool {
        stat(path).is_some_and(|stat| stat.filestat[16] == 0)
    }

    pub fn make_fifo(path: &str, mode: u32) -> std::io::Result<()> {
        // SAFETY: the call reads the path
        match unsafe { path_mkfifo(ROOT, path.as_ptr(), path.len(), mode) } {
            0 => Ok(()),
            errno => Err(std::io::Error::from_raw_os_error(errno)),
        }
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

    pub fn is_fifo(path: &str) -> bool {
        fs::metadata(path).is_ok_and(|m| std::os::unix::fs::FileTypeExt::is_fifo(&m.file_type()))
    }

    pub fn make_fifo(path: &str, mode: u32) -> std::io::Result<()> {
        extern "C" { fn mkfifo(path: *const std::ffi::c_char, mode: u32) -> i32; }
        let name = std::ffi::CString::new(path)?;
        // SAFETY: the call reads the path
        if unsafe { mkfifo(name.as_ptr(), mode) } != 0 { return Err(std::io::Error::last_os_error()); }
        Ok(())
    }

    pub fn set_mode(path: &str, mode: u32) -> Result<(), String> {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())
    }
}
