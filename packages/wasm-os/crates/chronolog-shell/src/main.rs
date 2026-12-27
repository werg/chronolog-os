//! `chronolog-shell`: Chronolog-native Wasm userspace binary targeting `wasi-proc-v3`.
//!
//! Invocation modes:
//!   ["sh", "-c", "<script>", ...]   -> evaluate POSIX/bash script
//!   ["sh", "-e", "<file>", ...]     -> evaluate script file, with options as for `set`
//!   ["<cmd>", "arg1", ...]          -> direct argv dispatch (e.g. ["git", "status"], ["ls", "/mnt"])
//!   ["sh"] or []                    -> evaluate script from stdin; at a terminal, commands as they are typed

mod access;
mod archive;
mod awk;
mod chronolog_cli;
mod compare;
mod coreutils;
mod dates;
mod diff;
mod editor;
mod stty;
mod expr;
mod files;
mod format;
mod git;
mod glob;
mod hex;
mod input;
/// The search programs' walk, so that the built-in `rg` leaves out what they do.
#[path = "../../chronolog-search/src/ignore.rs"]
mod ignore;
mod jq;
mod links;
mod patch;
mod pkg;
mod pkg_build;
mod processes;
/// `rg` itself, the same as in `rg.wasm`.
#[path = "../../chronolog-search/src/search.rs"]
mod search;
mod sed;
mod shell;
mod stream;
mod support;
mod text;
mod textfiles;
mod unix;
mod zone;

use std::collections::BTreeMap;
use std::env;
use std::io::{self, Write};

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

/// A signal from the terminal, at any point of the program.
#[cfg(target_arch = "wasm32")]
#[no_mangle]
extern "C" fn raise(signal: i32) -> i32 {
    chronolog_proc_sdk::signal_came(signal);
    0
}

/// The directory this shell begins in, by the name in `PWD` where that is one of it. A run begins in `/` whatever its session was in, so
/// its first program goes where `PWD` says.
fn directory(named: Option<&str>) -> String {
    use chronolog_proc_sdk as sdk;
    let named = named.filter(|path| path.starts_with('/'));
    if sdk::process_ids().is_none_or(|[_, parent]| parent == 0) && sdk::directory() == "/" {
        let to = named.unwrap_or("/mnt");
        if sdk::change_directory(to).is_ok() { return to.into(); }
    }
    let own = sdk::directory();
    named.filter(|path| access::real_path(path).is_some_and(|real| real == own || real.is_empty() && own == "/")).map_or(own.clone(), String::from)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut env_map: BTreeMap<String, String> = env::vars().collect();
    // `/mnt/tools/bash`, a copy of this program: another one started that file, so its name is this
    // program's. From the host, the same words ask for the file to be run.
    let this_file = env_map.remove(shell::STARTED_AS).is_some_and(|name| Some(&name) == args.first());
    let cwd = directory(env_map.get("PWD").map(String::as_str));
    env_map.insert("PWD".to_string(), cwd.clone());
    env_map.entry("HOME".to_string()).or_insert_with(|| "/mnt".to_string());
    env_map.entry("CONFIG_SITE".to_string()).or_insert_with(|| coreutils::CONFIG_SITE.to_string());
    env_map.entry("PATH".to_string()).or_insert_with(|| "/pkg:/bin".to_string());

    let stdin = input::Input::own();
    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();

    let mut sh = shell::Shell::new(cwd, env_map, Vec::new());
    sh.owns(&stdout_buf, &stderr_buf);

    let code = if args.is_empty() && std::io::IsTerminal::is_terminal(&std::io::stdin()) {
        sh.invoke(&[], &stdin, &mut stdout_buf, &mut stderr_buf)
    } else if args.is_empty() {
        let script = String::from_utf8_lossy(&stdin).into_owned();
        stdin.settle();
        sh.reads_input = true;
        sh.run_script(&script, &input::Input::none(), &mut stdout_buf, &mut stderr_buf)
    } else {
        // A program of a directory (`/mnt/build.sh`) keeps its path; `/bin/ls` is the shell's own
        let own = args[0].rsplit_once('/').is_none_or(|(dir, _)| matches!(dir, "" | "/bin" | "/usr/bin"));
        let prog = if own { args[0].rsplit('/').next().unwrap_or(&args[0]) } else { args[0].as_str() };
        // `/mnt/tools/ls`, a copy of `/bin/ls`
        let copy = args[0].rsplit('/').next().filter(|name| this_file && support::is_shell_name(name) && !sh.is_own_shell(name));
        // Whoever started this program as `sh` wants this one; `bash` may be a package
        if let Some(name) = copy {
            sh.stands_for = Some(name.into());
            sh.start(name, &args[1..], &stdin, &mut stdout_buf, &mut stderr_buf)
        } else if this_file || matches!(args[0].as_str(), "sh" | "chronolog-shell") || sh.is_own_shell(prog) {
            sh.arg0 = prog.into();
            sh.invoke(&args[1..], &stdin, &mut stdout_buf, &mut stderr_buf)
        } else {
            // Direct multicall / argv invocation (e.g. ["git", "status"], ["ls", "-l", "/mnt"])
            sh.start(prog, &args[1..], &stdin, &mut stdout_buf, &mut stderr_buf)
        }
    };

    stdin.give_back();
    // Where a run ends is where the session goes on
    let _ = chronolog_proc_sdk::change_directory(&sh.cwd);
    let _ = io::stdout().write_all(&stdout_buf);
    let _ = io::stderr().write_all(&stderr_buf);
    std::process::exit(code);
}
