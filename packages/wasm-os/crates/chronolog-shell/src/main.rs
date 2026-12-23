//! `chronolog-shell`: Chronolog-native Wasm userspace binary targeting `wasi-proc-v3`.
//!
//! Invocation modes:
//!   ["sh", "-c", "<script>", ...]   -> evaluate POSIX/bash script
//!   ["sh", "-e", "<file>", ...]     -> evaluate script file, with options as for `set`
//!   ["<cmd>", "arg1", ...]          -> direct argv dispatch (e.g. ["git", "status"], ["ls", "/mnt"])
//!   ["sh"] or []                    -> evaluate script from stdin

mod access;
mod archive;
mod awk;
mod chronolog_cli;
mod compare;
mod coreutils;
mod format;
mod git;
mod glob;
/// The search programs' walk, so that the built-in `rg` leaves out what they do.
#[path = "../../chronolog-search/src/ignore.rs"]
mod ignore;
mod jq;
mod patch;
mod pkg;
mod pkg_build;
/// `rg` itself, the same as in `rg.wasm`.
#[path = "../../chronolog-search/src/search.rs"]
mod search;
mod sed;
mod shell;
mod support;
mod text;

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, Read, Write};

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut env_map: BTreeMap<String, String> = env::vars().collect();
    let cwd = env_map
        .get("PWD")
        .cloned()
        .filter(|p| p.starts_with('/'))
        .unwrap_or_else(|| "/mnt".to_string());
    env_map.entry("PWD".to_string()).or_insert_with(|| cwd.clone());
    env_map.entry("HOME".to_string()).or_insert_with(|| "/mnt".to_string());
    env_map.entry("PATH".to_string()).or_insert_with(|| "/pkg:/bin".to_string());

    let mut stdin_bytes = Vec::new();
    let _ = io::stdin().read_to_end(&mut stdin_bytes);
    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();

    let mut sh = shell::Shell::new(cwd, env_map, Vec::new());

    let code = if args.is_empty() {
        let script = String::from_utf8_lossy(&stdin_bytes).into_owned();
        sh.run_script(&script, &[], &mut stdout_buf, &mut stderr_buf)
    } else {
        // A program of a directory (`/mnt/build.sh`) keeps its path; `/bin/ls` is the shell's own
        let own = args[0].rsplit_once('/').is_none_or(|(dir, _)| matches!(dir, "" | "/bin" | "/usr/bin"));
        let prog = if own { args[0].rsplit('/').next().unwrap_or(&args[0]) } else { args[0].as_str() };
        // Whoever started this program as `sh` wants this one; `bash` may be a package
        if matches!(args[0].as_str(), "sh" | "chronolog-shell") || sh.is_own_shell(prog) {
            sh.arg0 = prog.into();
            sh.invoke(&args[1..], &stdin_bytes, &mut stdout_buf, &mut stderr_buf)
        } else {
            // Direct multicall / argv invocation (e.g. ["git", "status"], ["ls", "-l", "/mnt"])
            sh.dispatch(prog, &args[1..], &stdin_bytes, &mut stdout_buf, &mut stderr_buf)
        }
    };

    access::settle();
    let _ = fs::write("/tmp/.chronolog_cwd", sh.cwd.as_bytes());
    let _ = io::stdout().write_all(&stdout_buf);
    let _ = io::stderr().write_all(&stderr_buf);
    std::process::exit(code);
}
