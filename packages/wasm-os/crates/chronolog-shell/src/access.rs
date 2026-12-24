// SPDX-License-Identifier: MIT
//! A file's mode: what `chmod` sets, and what `test -x`, `ls -l` and `./script` ask.
//!
//! WASI's own file status carries no mode and WASI cannot change one. So the shell starts a small
//! program that reads modes (modes.wat). Where the runtime keeps modes (a command of an OS), another
//! sets those outside the drive (chmod.wat), and every program of the run sees them. The drive's are
//! left to the OS: the shell stages each, to apply after the files this run writes, and keeps it in
//! `/tmp` for the rest of the run, which this shell and those it starts see. So are all of them in a
//! program that keeps running, whose runtime has no modes to set.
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
    set_modes(&[(path.to_string(), mode)]).remove(0)
}

/// `set_mode` for each of the files, with one program start for up to a thousand of them.
pub fn set_modes(files: &[(String, u32)]) -> Vec<Result<bool, String>> {
    let mut done: Vec<Result<bool, String>> = files.iter().map(|_| Err("No such file or directory".into())).collect();
    let (at, there): (Vec<usize>, Vec<(String, u32)>) = files.iter().enumerate()
        .filter_map(|(i, (path, mode))| Some((i, (follow(path)?.0, *mode)))).unzip();
    for (i, result) in at.into_iter().zip(system::set_modes(&there)) { done[i] = result; }
    done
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
    let mut changes = Vec::new();
    for ((_, to), found) in pairs.iter().zip(modes(&paths)?.chunks_exact(2)) {
        let (Some(from), Some(old)) = (found[0], found[1]) else { continue };
        let new = if all { from } else if old & 0o111 == 0 { old | (from & 0o111) } else { old };
        if new != old { changes.push((to.clone(), new)); }
    }
    set_modes(&changes).into_iter().try_for_each(|set| set.map(|_| ()))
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

    const READ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/modes.wasm"));
    const SET: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/chmod.wasm"));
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

    /// Whether the runtime keeps modes. Where it does, a program finds its own descriptors under
    /// `/dev/fd`, and 3 is always `/`.
    fn keeps_modes() -> bool {
        static KEEPS: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *KEEPS.get_or_init(|| fs::symlink_metadata("/dev/fd/3").is_ok())
    }

    /// The number `program` answers for each argument.
    fn ask(program: &[u8], args: &[String]) -> Result<Vec<u32>, String> {
        fs::write(FILE, program).map_err(|e| e.to_string())?;
        let ran = sdk::spawn_path(FILE, args, &Default::default(), "/", sdk::Stdin::Bytes(b""));
        let _ = fs::remove_file(FILE);
        match ran {
            Ok(res) if res.exit_code == 0 && res.stdout.len() == args.len() * 4 =>
                Ok(res.stdout.chunks_exact(4).map(|n| u32::from_le_bytes([n[0], n[1], n[2], n[3]])).collect()),
            Ok(res) => Err(format!("the program for modes ended with {}", res.exit_code)),
            Err(e) if e == format!("errno:{}", sdk::ERRNO_AGAIN) => Err("this command has started too many programs".into()),
            Err(e) => Err(e),
        }
    }

    pub fn modes(paths: &[String]) -> Result<Vec<Option<u32>>, String> {
        let table = table();
        let mut found: Vec<Option<u32>> = paths.iter().map(|p| table.get(p).copied().or((p == "/").then_some(0o555))).collect();
        let left: Vec<usize> = (0..paths.len()).filter(|&i| found[i].is_none()).collect();
        for batch in left.chunks(BATCH) {
            let args: Vec<String> = batch.iter().map(|&i| paths[i].clone()).collect();
            for (&i, mode) in batch.iter().zip(ask(READ, &args)?) {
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

    pub fn set_modes(files: &[(String, u32)]) -> Vec<Result<bool, String>> {
        let mut done: Vec<Result<bool, String>> = files.iter().map(|_| Err("Read-only file system".into())).collect();
        let on_drive = |path: &str| path.starts_with("/mnt/");
        let (own, set): (Vec<usize>, Vec<usize>) = (0..files.len()).partition(|&i| on_drive(&files[i].0) || !keeps_modes());
        for batch in set.chunks(BATCH) {
            // It has no set-user-ID, set-group-ID or sticky bit
            let (batch, more): (Vec<usize>, Vec<usize>) = batch.iter().copied().partition(|&i| files[i].1 <= 0o777);
            for i in more { done[i] = Err("Operation not supported".into()); }
            if batch.is_empty() { continue; }
            let args: Vec<String> = batch.iter().map(|&i| format!("{:03o}{}", files[i].1, files[i].0)).collect();
            match ask(SET, &args) {
                Ok(answers) => for (&i, errno) in batch.iter().zip(answers) {
                    done[i] = match errno as i32 {
                        0 => Ok(true),
                        sdk::ERRNO_ROFS => Err("Read-only file system".into()),
                        errno => Err(format!("errno:{errno}")),
                    };
                },
                Err(e) => for i in batch { done[i] = Err(e.clone()); },
            }
        }
        let own: Vec<usize> = own.into_iter().filter(|&i| on_drive(&files[i].0) || files[i].0.starts_with("/tmp/")).collect();
        if own.is_empty() { return done; }
        let mut table = table();
        for &i in &own { table.insert(files[i].0.clone(), files[i].1); }
        let saved = save(&table);
        for i in own { done[i] = saved.clone().map(|()| stage(&files[i].0, Some(files[i].1))); }
        done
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
            let entries: Vec<(String, u32)> = entries.into_iter().map(|(path, mode)| (format!("{to}{}", &path[from.len()..]), mode)).collect();
            let _ = save(&table);
            set_modes(&entries);
            return;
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

    pub fn set_modes(files: &[(String, u32)]) -> Vec<Result<bool, String>> {
        files.iter().map(|(path, mode)| fs::set_permissions(path, fs::Permissions::from_mode(*mode)).map_err(|e| e.to_string()).map(|()| true)).collect()
    }

    pub fn moved(_from: &str, _to: Option<&str>) {}
    pub fn settle() {}
}
