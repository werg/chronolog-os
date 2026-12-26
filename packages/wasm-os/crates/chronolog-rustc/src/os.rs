//! Process spawning (`wasi_ext.posix_spawn` on WASI, `std::process::Command` on host).

#[cfg(target_os = "wasi")]
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub fn current_dir() -> PathBuf {
    #[cfg(target_os = "wasi")]
    {
        if let Ok(p) = std::env::var("PWD") {
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
        PathBuf::from("/mnt")
    }
    #[cfg(not(target_os = "wasi"))]
    {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    }
}

pub fn resolve_path(p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        current_dir().join(p)
    }
}

#[cfg(target_os = "wasi")]
pub fn run(path: &str, args: &[String], cwd: &str) -> Result<i32, String> {
    #[link(wasm_import_module = "wasi_ext")]
    extern "C" {
        fn posix_spawn(
            path: *const u8,
            path_len: usize,
            argv: *const u8,
            argv_len: usize,
            actions: *const [usize; 3],
            count: usize,
            pid: *mut i32,
        ) -> i32;
        fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
    }
    let mut argv = String::new();
    for a in args {
        argv.push_str(a);
        argv.push('\0');
    }
    let mut env_map: BTreeMap<String, String> = std::env::vars().collect();
    env_map.insert("PWD".to_string(), cwd.to_string());
    let mut env = String::new();
    for (k, v) in &env_map {
        env.push_str(k);
        env.push('=');
        env.push_str(v);
        env.push('\0');
    }
    let actions: [[usize; 3]; 2] = [
        [3, env.as_ptr() as usize, env.len()],
        [4, cwd.as_ptr() as usize, cwd.len()],
    ];
    let (mut pid, mut status) = (0i32, 0i32);
    unsafe {
        let rc = posix_spawn(
            path.as_ptr(),
            path.len(),
            argv.as_ptr(),
            argv.len(),
            actions.as_ptr(),
            actions.len(),
            &mut pid,
        );
        if rc != 0 {
            return Err(format!("failed to spawn `{path}` (errno {rc})"));
        }
        let wrc = waitpid(pid, &mut status, 0);
        if wrc != 0 {
            return Err(format!("waitpid failed for `{path}` (errno {wrc})"));
        }
    }
    let sig = status & 0x7f;
    if sig != 0 {
        Ok(128 + sig)
    } else {
        Ok((status >> 8) & 0xff)
    }
}

#[cfg(not(target_os = "wasi"))]
pub fn run(path: &str, args: &[String], cwd: &str) -> Result<i32, String> {
    let status = std::process::Command::new(path)
        .args(args.iter().skip(1))
        .current_dir(cwd)
        .status()
        .map_err(|e| format!("failed to run `{path}`: {e}"))?;
    Ok(status.code().unwrap_or(1))
}

#[allow(dead_code)]
pub fn file_exists(path: &str) -> bool {
    std::fs::metadata(path).is_ok()
}

pub fn find_c_compiler() -> Option<(&'static str, bool)> {
    #[cfg(target_os = "wasi")]
    {
        for &(p, is_cc) in &[("/pkg/cc", true), ("/bin/cc", true), ("/pkg/wcc", false), ("/bin/wcc", false)] {
            if file_exists(p) {
                return Some((p, is_cc));
            }
        }
        None
    }
    #[cfg(not(target_os = "wasi"))]
    {
        Some(("cc", true))
    }
}
