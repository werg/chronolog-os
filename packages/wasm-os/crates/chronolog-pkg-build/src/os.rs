//! Starting programs, and the modes of files, which WASI has no calls for.

use std::collections::BTreeMap;
use std::fs::File;
use std::path::Path;

#[cfg(target_os = "wasi")]
mod sys {
    use super::*;
    use std::os::fd::AsRawFd;

    #[link(wasm_import_module = "wasi_ext")]
    extern "C" {
        fn posix_spawn(path: *const u8, path_len: usize, argv: *const u8, argv_len: usize, actions: *const [usize; 3], count: usize, pid: *mut i32) -> i32;
        fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
        fn fd_stat(fd: i32, out: *mut u8) -> i32;
        fn fd_chmod(fd: i32, mode: u32) -> i32;
    }

    pub fn run(path: &str, argv: &str, env: &str, dir: &str, output: To<'_>, fuel: Option<u64>) -> Result<i32, i32> {
        // dup2(from, to), then the environment, the directory and the most fuel it may use, in two words
        let mut actions = match output {
            To::File(file) => vec![[1, file.as_raw_fd() as usize, 1], [1, file.as_raw_fd() as usize, 2]],
            To::Output => vec![[1, 1, 2]],
            To::Both => vec![],
        };
        actions.extend([[3, env.as_ptr() as usize, env.len()], [4, dir.as_ptr() as usize, dir.len()]]);
        actions.extend(fuel.map(|fuel| [5, fuel as u32 as usize, (fuel >> 32) as usize]));
        let (mut pid, mut status) = (0, 0);
        // SAFETY: the pointers and lengths are those of live values; the host writes four bytes to the
        // last argument of each call that has one to write to.
        unsafe {
            match posix_spawn(path.as_ptr(), path.len(), argv.as_ptr(), argv.len(), actions.as_ptr(), actions.len(), &mut pid) {
                0 => {}
                error => return Err(error),
            }
            match waitpid(pid, &mut status, 0) {
                0 => Ok(status),
                error => Err(error),
            }
        }
    }

    pub fn mode(file: &File) -> Result<u32, i32> {
        let mut stat = [0u8; 68]; // a Preview 1 filestat, then the permissions
        // SAFETY: the host writes 68 bytes.
        match unsafe { fd_stat(file.as_raw_fd(), stat.as_mut_ptr()) } {
            0 => Ok(u32::from_le_bytes(stat[64..].try_into().unwrap())),
            error => Err(error),
        }
    }

    pub fn chmod(file: &File, mode: u32) -> Result<(), i32> {
        // SAFETY: no memory is passed.
        match unsafe { fd_chmod(file.as_raw_fd(), mode) } {
            0 => Ok(()),
            error => Err(error),
        }
    }

    pub fn symlink(target: &str, link: &Path) -> std::io::Result<()> {
        let text = |s: &str| std::ffi::CString::new(s).map_err(std::io::Error::other);
        let (target, link) = (text(target)?, text(&link.to_string_lossy())?);
        // SAFETY: both are C strings that live through the call.
        if unsafe { libc::symlink(target.as_ptr(), link.as_ptr()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
    }
}

/// The tests' own system, which has no `posix_spawn` of the sandbox.
#[cfg(not(target_os = "wasi"))]
mod sys {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    pub fn run(_path: &str, _argv: &str, _env: &str, _dir: &str, _output: To<'_>, _fuel: Option<u64>) -> Result<i32, i32> {
        Err(52) // ENOSYS
    }
    pub fn mode(file: &File) -> Result<u32, i32> {
        file.metadata().map(|m| m.permissions().mode() & 0o777).map_err(|_| 29)
    }
    pub fn chmod(file: &File, mode: u32) -> Result<(), i32> {
        file.set_permissions(PermissionsExt::from_mode(mode)).map_err(|_| 29)
    }
    pub fn symlink(target: &str, link: &Path) -> std::io::Result<()> {
        std::os::unix::fs::symlink(target, link)
    }
}

/// Where a program's output and errors go.
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
pub enum To<'a> {
    File(&'a File),
    /// Both to this run's output.
    Output,
    /// Each to this run's own.
    Both,
}

/// The exit status of a program that used all the fuel it was given: SIGXCPU.
pub const OUT_OF_FUEL: i32 = 128 + 24;

/// Runs the program at `path` until it ends. What it writes goes to `output`, or where this run's
/// output goes. Its exit status is as a shell gives it.
pub fn run(path: &str, args: &[String], env: &BTreeMap<String, String>, dir: &str, output: Option<&File>) -> Result<i32, String> {
    run_within(path, args, env, dir, output.map_or(To::Output, To::File), None)
}

/// As `run`, with at most `fuel` for it and all it starts.
pub fn run_within(path: &str, args: &[String], env: &BTreeMap<String, String>, dir: &str, output: To<'_>, fuel: Option<u64>) -> Result<i32, String> {
    let argv: String = std::iter::once(path).chain(args.iter().map(String::as_str)).flat_map(|a| [a, "\0"]).collect();
    let env: String = env.iter().flat_map(|(k, v)| [k, "=", v, "\0"]).collect();
    match sys::run(path, &argv, &env, dir, output, fuel) {
        Ok(status) if status & 0x7f != 0 => Ok(128 + (status & 0x7f)),
        Ok(status) => Ok(status >> 8 & 0xff),
        Err(44) => Err(format!("{path} is not a program of this sandbox")),
        Err(error) => Err(format!("{path} did not start (error {error})")),
    }
}

pub fn is_executable(path: &Path) -> bool {
    File::open(path).ok().and_then(|file| sys::mode(&file).ok()).is_some_and(|mode| mode & 0o111 != 0)
}

pub fn make_executable(path: &Path) -> Result<(), String> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    sys::chmod(&file, 0o755).map_err(|error| format!("{} cannot be made executable (error {error})", path.display()))
}

/// The age of every file in Nix's store.
pub fn make_old(path: &Path) -> std::io::Result<()> {
    let second = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1);
    File::options().write(true).open(path)?.set_modified(second)
}

pub fn symlink(target: &str, link: &Path) -> Result<(), String> {
    sys::symlink(target, link).map_err(|e| format!("{}: {e}", link.display()))
}
