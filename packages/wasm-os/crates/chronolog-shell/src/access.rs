// SPDX-License-Identifier: MIT
//! What `test -r|-w|-x` ask: a file's permission bits. WASI's own file status carries no mode.
use crate::coreutils::resolve_path;
use std::fs;
use std::io::{self, Read};

pub const READ: i32 = 4;
pub const WRITE: i32 = 2;
pub const EXECUTE: i32 = 1;

/// Links followed before a path counts as a loop.
const MAX_LINKS: u32 = 40;

/// The bits of `READ`, `WRITE` and `EXECUTE` that the file at the absolute `path` has; none for a
/// missing file. The mount and the host still authorize the actual access.
pub fn access(path: &str) -> Result<i32, String> {
    // The system reports a link itself, whose mode says nothing about the file behind it
    let mut target = path.to_string();
    let mut links = 0;
    let meta = loop {
        let Ok(meta) = fs::symlink_metadata(&target) else { return Ok(0) };
        if !meta.is_symlink() { break meta; }
        links += 1;
        let Ok(to) = fs::read_link(&target) else { return Ok(0) };
        if links > MAX_LINKS { return Ok(0); }
        target = resolve_path(&resolve_path(&target, ".."), &to.to_string_lossy());
    };
    let path = target.as_str();
    if path == "/pkg" || path.starts_with("/pkg/") {
        // Packages are read-only and keep no modes: what the shell runs from there is executable.
        let runs = meta.is_dir() || is_program(path).map_err(|e| e.to_string())?;
        return Ok(READ | if runs { EXECUTE } else { 0 });
    }
    mode_bits(path)
}

/// A Wasm program or a `#!` script.
fn is_program(path: &str) -> io::Result<bool> {
    let mut head = Vec::new();
    fs::File::open(path)?.take(4).read_to_end(&mut head)?;
    Ok(head == b"\0asm" || head.starts_with(b"#!"))
}

#[cfg(target_os = "wasi")]
fn mode_bits(path: &str) -> Result<i32, String> {
    use chronolog_proc_sdk as sdk;
    const PROGRAM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/access.wasm"));
    // `/tmp` is the run's own and is gone with it
    const FILE: &str = "/tmp/.chronolog_access.wasm";
    if path == "/" {
        return Ok(READ | EXECUTE);
    }
    fs::write(FILE, PROGRAM).map_err(|e| e.to_string())?;
    let ran = sdk::spawn_path(FILE, &[path.to_string()], &Default::default(), "/", b"");
    let _ = fs::remove_file(FILE);
    match ran {
        Ok(res) if (0..=7).contains(&res.exit_code) => Ok(res.exit_code),
        Ok(res) if res.exit_code == 255 => Ok(0),
        Ok(res) => Err(format!("the mode lookup ended with {}", res.exit_code)),
        Err(e) if e == format!("errno:{}", sdk::ERRNO_AGAIN) => Err("this command has started too many programs".into()),
        Err(e) => Err(e),
    }
}

#[cfg(not(target_os = "wasi"))]
fn mode_bits(path: &str) -> Result<i32, String> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path).map_err(|e| e.to_string())?.permissions().mode();
    Ok([(0o444, READ), (0o222, WRITE), (0o111, EXECUTE)].iter().filter(|(bits, _)| mode & bits != 0).map(|(_, bit)| bit).sum())
}
