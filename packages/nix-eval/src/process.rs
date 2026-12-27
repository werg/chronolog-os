// SPDX-License-Identifier: LGPL-2.1-or-later
//! Running another program of this OS: it has this run's drive, environment and streams, spends its
//! fuel, and has ended when `run` returns.

use crate::{Failure, Outcome};
use std::io::Write;

const SHELL: &str = "/pkg/sh";

#[cfg(target_arch = "wasm32")]
mod os {
    #[link(wasm_import_module = "wasi_ext")]
    extern "C" {
        fn posix_spawn(path: *const u8, path_len: usize, argv: *const u8, argv_len: usize, actions: *const [i32; 3], count: usize, pid: *mut i32) -> i32;
        fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
        fn proc_getcwd(path: *mut u8, room: usize, len: *mut u32) -> i32;
    }

    /// The directory this program is in; `/` where that one is gone.
    pub fn directory() -> String {
        let (mut path, mut len) = (vec![0; 4096], 0);
        // SAFETY: the host writes at most the room given, and four bytes to `len`
        let error = unsafe { proc_getcwd(path.as_mut_ptr(), path.len(), &mut len) };
        path.truncate(len as usize);
        String::from_utf8(path).ok().filter(|_| error == 0).unwrap_or_else(|| "/".to_owned())
    }

    /// The child's wait status, or the WASI error number of the call that failed.
    pub fn run(path: &str, argv: &str, actions: &[[i32; 3]]) -> Result<i32, i32> {
        let (mut pid, mut status) = (0, 0);
        // SAFETY: the pointers and lengths are those of live values, which the host reads and, for the
        // last argument of each call, writes four bytes to.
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
}

#[cfg(not(target_arch = "wasm32"))]
mod os {
    pub fn directory() -> String {
        std::env::current_dir().map_or_else(|_| "/".to_owned(), |dir| dir.to_string_lossy().into_owned())
    }

    pub fn run(_path: &str, _argv: &str, _actions: &[[i32; 3]]) -> Result<i32, i32> {
        Err(52) // ENOSYS
    }
}

pub use os::directory;

/// Where a child's standard output goes.
pub enum Output {
    Same,
    /// To standard error: what it says is about the command, not the command's answer.
    Error,
}

/// Runs `/pkg/<name>` or the program file `name`, and returns its exit status as a shell gives it.
pub fn run(name: &str, args: &[String], output: Output) -> Outcome<i32> {
    let path = if name.starts_with('/') { name.to_owned() } else { format!("/pkg/{name}") };
    let name = path.rsplit('/').next().unwrap_or(&path);
    if args.iter().any(|a| a.contains('\0')) {
        return Err(Failure::new("an argument holds a NUL character"));
    }
    let argv: String = std::iter::once(name).chain(args.iter().map(String::as_str)).flat_map(|a| [a, "\0"]).collect();
    let _ = std::io::stdout().flush();
    let actions: &[[i32; 3]] = match output {
        Output::Same => &[],
        Output::Error => &[[1, 2, 1]], // dup2(2, 1)
    };
    match os::run(&path, &argv, actions) {
        Ok(status) if status & 0x7f != 0 => Ok(128 + (status & 0x7f)),
        Ok(status) => Ok(status >> 8 & 0xff),
        Err(44) => Err(Failure { status: 127, ..Failure::new(format!("'{name}' is not a program of this OS")) }),
        Err(error) => Err(Failure::new(format!("'{name}' did not start (error {error})"))),
    }
}

/// Runs `script` in this OS's shell with `args` as `"$@"`: what only the shell has, such as `pkg`.
pub fn shell(script: &str, args: &[String], output: Output) -> Outcome<i32> {
    let head = ["-c", script, "sh"].map(str::to_owned);
    run(SHELL, &[&head, args].concat(), output)
}
