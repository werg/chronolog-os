//! `chronolog-shell`: Chronolog-native Wasm userspace binary targeting `wasi-proc-v3`.
//!
//! Invocation modes:
//!   ["sh", "-c", "<script>", ...]   -> evaluate POSIX/bash script
//!   ["sh", "<file>", ...]           -> evaluate script file
//!   ["<cmd>", "arg1", ...]          -> direct argv dispatch (e.g. ["git", "status"], ["ls", "/mnt"])
//!   ["sh"] or []                    -> evaluate script from stdin

mod archive;
mod awk;
mod chronolog_cli;
mod compare;
mod coreutils;
mod git;
mod patch;
mod pkg;
mod shell;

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
        let prog = args[0].rsplit('/').next().unwrap_or(&args[0]);
        if matches!(prog, "sh" | "bash" | "chronolog-shell") {
            if args.len() >= 3 && args[1] == "-c" {
                // POSIX sh -c script [arg0 [arg1 ...]]: args[3] is $0, args[4..] are $1, $2, ...
                sh.arg0 = args.get(3).cloned().unwrap_or_else(|| prog.into());
                sh.pos_args = if args.len() > 4 { args[4..].to_vec() } else { Vec::new() };
                sh.run_script(&args[2], &stdin_bytes, &mut stdout_buf, &mut stderr_buf)
            } else if args.len() >= 2 && !args[1].starts_with('-') {
                let abs = coreutils::resolve_path(&sh.cwd, &args[1]);
                match fs::read_to_string(&abs) {
                    Ok(script) => {
                        sh.arg0 = args[1].clone();
                        sh.pos_args = args[2..].to_vec();
                        sh.run_script(&script, &stdin_bytes, &mut stdout_buf, &mut stderr_buf)
                    }
                    Err(e) => {
                        let _ = writeln!(stderr_buf, "sh: {}: {e}", args[1]);
                        127
                    }
                }
            } else {
                let script = String::from_utf8_lossy(&stdin_bytes).into_owned();
                sh.run_script(&script, &[], &mut stdout_buf, &mut stderr_buf)
            }
        } else {
            // Direct multicall / argv invocation (e.g. ["git", "status"], ["ls", "-l", "/mnt"])
            sh.dispatch(prog, &args[1..], &stdin_bytes, &mut stdout_buf, &mut stderr_buf)
        }
    };

    let _ = fs::write("/tmp/.chronolog_cwd", sh.cwd.as_bytes());
    let _ = io::stdout().write_all(&stdout_buf);
    let _ = io::stderr().write_all(&stderr_buf);
    std::process::exit(code);
}
