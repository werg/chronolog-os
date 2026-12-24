// SPDX-License-Identifier: MIT
//! A file's mode: what `chmod` sets, and what `test -x`, `ls -l` and `./script` ask.
//!
//! WASI's own file status carries no mode and WASI cannot change one. So the shell starts a small
//! program that reads modes (modes.wat), and leaves the changes to the OS: it stages each for the
//! drive, where they apply after the files this run writes, and keeps them in `/tmp` for the rest
//! of the run, which this shell and those it starts see.
use crate::coreutils::resolve_path;
use std::fs;
use std::io::{self, Read};
use std::sync::atomic::{AtomicBool, Ordering};

pub const READ: i32 = 4;
pub const WRITE: i32 = 2;
pub const EXECUTE: i32 = 1;

/// Links followed before a path counts as a loop.
const MAX_LINKS: u32 = 40;

/// The bits of `READ`, `WRITE` and `EXECUTE` that anyone has on the file at the absolute `path`;
/// none for a missing file. The mount and the host still authorize the actual access.
pub fn access(path: &str) -> Result<i32, String> {
    let mode = modes(&[path.to_string()])?[0].unwrap_or(0);
    Ok([(0o444, READ), (0o222, WRITE), (0o111, EXECUTE)].iter().filter(|(bits, _)| mode & bits != 0).map(|(_, bit)| bit).sum())
}

/// The permission bits of each absolute path, None for a missing file. One program start at most.
pub fn modes(paths: &[String]) -> Result<Vec<Option<u32>>, String> {
    let mut found = vec![None; paths.len()];
    let mut ask = Vec::new();
    for (i, path) in paths.iter().enumerate() {
        let Some((path, is_dir)) = follow(path) else { continue };
        if path == "/pkg" || path.starts_with("/pkg/") {
            // Packages are read-only and keep no modes: what the shell runs from there is executable
            let runs = is_dir || is_program(&path).map_err(|e| e.to_string())?;
            found[i] = Some(if runs { 0o555 } else { 0o444 });
        } else if path.contains("/node_modules/.bin/") {
            // npm's commands: a job installs them, and a job can set no mode
            found[i] = Some(0o755);
        } else {
            ask.push((i, path));
        }
    }
    let (at, paths): (Vec<usize>, Vec<String>) = ask.into_iter().unzip();
    for (i, mode) in at.into_iter().zip(system::modes(&paths)?) { found[i] = mode; }
    Ok(found)
}

/// Give the file at the absolute `path` its mode; false when only this program and those it starts
/// will see it, because a resident program has no way to change the drive's modes.
pub fn set_mode(path: &str, mode: u32) -> Result<bool, String> {
    let (path, _) = follow(path).ok_or("No such file or directory")?;
    if !["/mnt/", "/tmp/"].iter().any(|root| path.starts_with(root)) && cfg!(target_os = "wasi") {
        return Err("Read-only file system".into());
    }
    system::set_mode(&path, mode)
}

/// A file or directory moved: a mode this run set goes with it.
pub fn moved(from: &str, to: &str) {
    system::moved(from, Some(to));
}

/// A file or directory is gone: a new one in its place begins with the usual mode.
pub fn forget(path: &str) {
    system::moved(path, None);
}

/// Whether this shell has started a program.
static STARTED: AtomicBool = AtomicBool::new(false);

/// Told wherever a program is started: it may remove files that this shell does not hear of.
pub fn program_started() {
    STARTED.store(true, Ordering::Relaxed);
}

/// Before the shell ends: a mode set on a file that another program removed since is not applied.
pub fn settle() {
    if STARTED.load(Ordering::Relaxed) {
        system::settle();
    }
}

/// Give copies the modes of the files they were made from: all of a mode, or only that a file is
/// executable. One program start at most.
pub fn copied(pairs: &[(String, String)], all: bool) -> Result<(), String> {
    if pairs.is_empty() { return Ok(()); }
    let paths: Vec<String> = pairs.iter().flat_map(|(from, to)| [from.clone(), to.clone()]).collect();
    for ((_, to), found) in pairs.iter().zip(modes(&paths)?.chunks_exact(2)) {
        let (Some(from), Some(old)) = (found[0], found[1]) else { continue };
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
    use chronolog_proc_sdk as sdk;
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;

    const PROGRAM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/modes.wasm"));
    // `/tmp` is the run's own and is gone with it
    const FILE: &str = "/tmp/.chronolog_modes.wasm";
    const TABLE: &str = "/tmp/.chronolog_modes";
    /// What the OS takes for a change of the drive itself: it cannot be a topic's name.
    const DRIVE: &str = "/mnt";
    /// Paths one start asks for.
    const BATCH: usize = 1_000;

    /// The modes set in this run.
    fn table() -> BTreeMap<String, u32> {
        fs::read(TABLE).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    fn save(table: &BTreeMap<String, u32>) -> Result<(), String> {
        fs::write(TABLE, serde_json::to_vec(table).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
    }

    pub fn modes(paths: &[String]) -> Result<Vec<Option<u32>>, String> {
        let table = table();
        let mut found: Vec<Option<u32>> = paths.iter().map(|p| table.get(p).copied().or((p == "/").then_some(0o555))).collect();
        let ask: Vec<usize> = (0..paths.len()).filter(|&i| found[i].is_none()).collect();
        for batch in ask.chunks(BATCH) {
            let args: Vec<String> = batch.iter().map(|&i| paths[i].clone()).collect();
            fs::write(FILE, PROGRAM).map_err(|e| e.to_string())?;
            let ran = sdk::spawn_path(FILE, &args, &Default::default(), "/", b"");
            let _ = fs::remove_file(FILE);
            let out = match ran {
                Ok(res) if res.exit_code == 0 && res.stdout.len() == args.len() * 4 => res.stdout,
                Ok(res) => return Err(format!("the mode lookup ended with {}", res.exit_code)),
                Err(e) if e == format!("errno:{}", sdk::ERRNO_AGAIN) => return Err("this command has started too many programs".into()),
                Err(e) => return Err(e),
            };
            for (&i, mode) in batch.iter().zip(out.chunks_exact(4)) {
                let mode = u32::from_le_bytes([mode[0], mode[1], mode[2], mode[3]]);
                found[i] = (mode != u32::MAX).then_some(mode & 0o7777);
            }
        }
        Ok(found)
    }

    /// The last change staged for a path counts; without a mode, none applies to it. False when
    /// this program may not stage any.
    fn stage(path: &str, mode: Option<u32>) -> bool {
        let Some(path) = path.strip_prefix(DRIVE) else { return true };
        sdk::stage_topic_write(DRIVE, "chmod", &serde_json::json!({ "path": path, "mode": mode })).is_ok()
    }

    pub fn set_mode(path: &str, mode: u32) -> Result<bool, String> {
        let kept = stage(path, Some(mode));
        let mut table = table();
        table.insert(path.to_string(), mode);
        save(&table).map(|()| kept)
    }

    pub fn moved(from: &str, to: Option<&str>) {
        if !Path::new(TABLE).exists() { return; }
        let mut table = table();
        let inside = |path: &str, dir: &str| path.strip_prefix(dir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        let entries: Vec<(String, u32)> = table.iter().filter(|(p, _)| inside(p, from)).map(|(p, m)| (p.clone(), *m)).collect();
        // What stood where it went is gone as well
        let gone: Vec<String> = table.keys().filter(|p| inside(p, from) || to.is_some_and(|to| inside(p, to))).cloned().collect();
        for path in gone {
            stage(&path, None);
            table.remove(&path);
        }
        if let Some(to) = to {
            for (path, mode) in entries {
                let path = format!("{to}{}", &path[from.len()..]);
                stage(&path, Some(mode));
                table.insert(path, mode);
            }
        }
        let _ = save(&table);
    }

    pub fn settle() {
        if !Path::new(TABLE).exists() { return; }
        let mut table = table();
        let gone: Vec<String> = table.keys().filter(|p| fs::symlink_metadata(p).is_err()).cloned().collect();
        for path in &gone {
            stage(path, None);
            table.remove(path);
        }
        if !gone.is_empty() { let _ = save(&table); }
    }
}

/// Where the shell's own tests run.
#[cfg(not(target_os = "wasi"))]
mod system {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    pub fn modes(paths: &[String]) -> Result<Vec<Option<u32>>, String> {
        Ok(paths.iter().map(|p| fs::metadata(p).ok().map(|m| m.permissions().mode() & 0o7777)).collect())
    }

    pub fn set_mode(path: &str, mode: u32) -> Result<bool, String> {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string()).map(|()| true)
    }

    pub fn moved(_from: &str, _to: Option<&str>) {}
    pub fn settle() {}
}
