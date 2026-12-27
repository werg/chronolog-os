//! The commands about processes: those that run another one, locks, limits and `yes`.
use crate::input::Input;
use super::{sdk, Shell};
use crate::coreutils::resolve_path;
use crate::support::{endless, unsupported};
use crate::files as fs;
use std::io::Write;
use std::rc::Rc;

/// Those that are programs elsewhere.
pub(super) const PROCESS_COMMANDS: [&str; 8] = ["flock", "nice", "nohup", "pgrep", "pkill", "ps", "setsid", "yes"];

/// The files `flock` holds around the command that runs, a line each: `x` or `s`, then the path.
/// Exported, so that every process the command starts sees them and none after it does.
const LOCKS: &str = "CHRONOLOG_LOCKS";

/// What `yes` writes into a pipe before it ends.
const YES_BYTES: usize = 1 << 20;

/// A limit `ulimit` tells: its letter, what bash calls it, and its value. A run has no other.
const LIMITS: [(char, &str, &str); 8] = [
    ('c', "core file size              (blocks, -c)", "0"),
    ('d', "data seg size               (kbytes, -d)", "unlimited"),
    ('f', "file size                   (blocks, -f)", "unlimited"),
    ('m', "max memory size             (kbytes, -m)", "unlimited"),
    ('n', "open files                          (-n)", "1024"),
    ('t', "cpu time                   (seconds, -t)", "unlimited"),
    ('u', "max user processes                  (-u)", "unlimited"),
    ('v', "virtual memory              (kbytes, -v)", "unlimited"),
];

impl Shell {
    /// `nohup`, whose command ignores a hangup, and `setsid` and `nice`, whose command just runs.
    pub(super) fn run_as(&mut self, cmd: &str, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut at = 0;
        while let Some(flag) = args.get(at).filter(|a| a.starts_with('-') && a.len() > 1) {
            at += 1;
            match (cmd, flag.as_str()) {
                (_, "--") => break,
                // `-w` waits, which every command does
                ("setsid", "-w" | "--wait" | "-f" | "--fork" | "-c" | "--ctty") => {}
                ("nice", "-n" | "--adjustment") => at += 1,
                ("nice", f) if f.trim_start_matches("--adjustment=").trim_start_matches("-n").trim_start_matches('-').parse::<i32>().is_ok() => {}
                _ => {
                    let _ = writeln!(stderr, "{cmd}: {}", unsupported(format!("unsupported option {flag}")));
                    return 125;
                }
            }
        }
        let Some(command) = args.get(at) else {
            // `nice` alone tells the niceness
            if cmd == "nice" {
                let _ = writeln!(stdout, "0");
                return 0;
            }
            let _ = writeln!(stderr, "{cmd}: missing operand");
            return 125;
        };
        // As a process of its own
        let mut child = self.child_of_rest();
        child.env = self.exported();
        child.beside = self.beside.take();
        if cmd == "nohup" { Rc::make_mut(&mut child.traps).insert(1, String::new()); }
        child.dispatch(command, &args[at + 1..], stdin, stdout, stderr)
    }

    /// `flock [-sxnu] [-w secs] [-E code] file command...`, `-c string`, or `flock [options] fd`.
    /// Only a command inside another `flock` can find a lock held: then `-n` and `-w` give up, and
    /// without them the wait would never end. Runs at the same time do not see each other's locks.
    pub(super) fn flock(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut at, mut shared, mut gives_up, mut unlock, mut conflict) = (0, false, false, false, 1);
        while let Some(flag) = args.get(at).filter(|a| a.starts_with('-') && a.len() > 1) {
            at += 1;
            if flag == "--" { break; }
            // One long option, or letters that may stand together: `-sn`
            let options: Vec<(String, Option<String>)> = if let Some(long) = flag.strip_prefix("--") {
                let (name, value) = long.split_once('=').map_or((long, None), |(n, v)| (n, Some(v.to_string())));
                vec![(format!("--{name}"), value)]
            } else {
                let mut found = Vec::new();
                for (i, letter) in flag.char_indices().skip(1) {
                    let rest = &flag[i + letter.len_utf8()..];
                    if matches!(letter, 'w' | 'E') {
                        found.push((format!("-{letter}"), Some(rest.to_string()).filter(|r| !r.is_empty())));
                        break;
                    }
                    found.push((format!("-{letter}"), None));
                }
                found
            };
            for (name, value) in options {
                match name.as_str() {
                    "-s" | "--shared" => shared = true,
                    "-x" | "-e" | "--exclusive" => shared = false,
                    "-n" | "--nb" | "--nonblock" => gives_up = true,
                    "-u" | "--unlock" => unlock = true,
                    "-o" | "--close" | "-F" | "--no-fork" => {}
                    "-w" | "--wait" | "--timeout" | "-E" | "--conflict-exit-code" => {
                        let value = value.or_else(|| { at += 1; args.get(at - 1).cloned() }).unwrap_or_default();
                        if matches!(name.as_str(), "-E" | "--conflict-exit-code") {
                            let Ok(code) = value.parse::<u8>() else {
                                let _ = writeln!(stderr, "flock: invalid exit code: '{value}'");
                                return 64;
                            };
                            conflict = i32::from(code);
                        } else {
                            gives_up = true;
                        }
                    }
                    _ => {
                        let _ = writeln!(stderr, "flock: {}", unsupported(format!("unsupported option {flag}")));
                        return 64;
                    }
                }
            }
        }
        let Some(file) = args.get(at) else {
            let _ = writeln!(stderr, "flock: requires file descriptor, file or directory");
            return 64;
        };
        let rest = &args[at + 1..];
        if rest.is_empty() {
            // A descriptor: nobody else runs, so it is locked at once
            let Ok(fd) = file.parse::<u8>() else {
                let _ = writeln!(stderr, "flock: bad file descriptor: '{file}'");
                return 64;
            };
            if fd > 2 && !self.descriptors.contains_key(&fd) {
                let _ = writeln!(stderr, "flock: {fd}: Bad file descriptor");
                return 65;
            }
            return 0;
        }
        let path = resolve_path(&self.cwd, file);
        if !std::path::Path::new(&path).is_dir() {
            if let Err(e) = fs::OpenOptions::new().create(true).append(true).open(&path) {
                let _ = writeln!(stderr, "flock: cannot open lock file {file}: {}", crate::coreutils::reason(&e));
                return 66;
            }
        }
        let held = self.env.get(LOCKS).cloned().unwrap_or_default();
        let taken = held.lines().any(|line| line.get(2..) == Some(path.as_str()) && !(shared && line.starts_with('s')));
        if taken && !unlock {
            if gives_up { return conflict; }
            let _ = writeln!(stderr, "flock: {file}: the lock is held by the flock around this command, so the wait would never end");
            return 71;
        }
        let command: Vec<String> = match rest {
            [flag, script] if flag == "-c" || flag == "--command" => vec!["sh".into(), "-c".into(), script.clone()],
            _ => rest.to_vec(),
        };
        let mut child = self.child_of_rest();
        child.env = self.exported();
        Rc::make_mut(&mut child.env).insert(LOCKS.into(), format!("{held}{} {path}\n", if shared { 's' } else { 'x' }));
        child.dispatch(&command[0], &command[1..], stdin, stdout, stderr)
    }

    /// `ulimit [-SH] [-a | -cdfmntuv [limit]]`. No limit can be changed, so setting one succeeds
    /// only where it says what is so already.
    pub(super) fn ulimit(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut chosen, mut value, mut all) = (Vec::new(), None, false);
        for arg in args {
            match arg.strip_prefix('-').filter(|f| !f.is_empty()) {
                Some(flags) => {
                    for flag in flags.chars() {
                        match flag {
                            'S' | 'H' => {}
                            'a' => all = true,
                            _ => {
                                let Some(limit) = LIMITS.iter().find(|l| l.0 == flag) else {
                                    let _ = writeln!(stderr, "sh: ulimit: {}", unsupported(format!("-{flag}: there is no such limit here")));
                                    return 2;
                                };
                                chosen.push(limit);
                            }
                        }
                    }
                }
                None => value = Some(arg.as_str()),
            }
        }
        if all {
            for (_, name, value) in LIMITS { let _ = writeln!(stdout, "{name} {value}"); }
            return 0;
        }
        if chosen.is_empty() { chosen.push(&LIMITS[2]); }
        for &&(_, name, current) in &chosen {
            match value {
                None if chosen.len() > 1 => { let _ = writeln!(stdout, "{name} {current}"); }
                None => { let _ = writeln!(stdout, "{current}"); }
                Some(wanted) if wanted == current || matches!(wanted, "hard" | "soft") => {}
                Some(wanted) if wanted != "unlimited" && wanted.parse::<u64>().is_err() => {
                    let _ = writeln!(stderr, "sh: ulimit: {wanted}: invalid number");
                    return 1;
                }
                Some(_) => {
                    let what = name.split("  ").next().unwrap_or(name);
                    let _ = writeln!(stderr, "sh: ulimit: {what}: cannot modify limit: Operation not permitted");
                    return 1;
                }
            }
        }
        0
    }

    /// `yes [word...]`. Where the stages of a pipeline run one after the other it writes 1 MiB
    /// and no more; the pipeline then tells a reader that closed (141) from one that may want more.
    pub(super) fn yes(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let line = format!("{}\n", if args.is_empty() { "y".into() } else { args.join(" ") });
        // In a process of its own it writes until its reader is gone or somebody ends it, as `timeout` does
        if self.ctl.forked.get() && self.ctl.direct.get() {
            let chunk = line.repeat(4096 / line.len() + 1);
            // A reader holds it back; into a file or nothing it would only burn the run's fuel, while no time passes
            let pause = if crate::stream::is_redirected(stdout) { 0.001 } else { 0.0 };
            loop {
                stdout.extend_from_slice(chunk.as_bytes());
                crate::stream::emit(stdout);
                // Collected by somebody: it has to end
                if !stdout.is_empty() { break; }
                sdk::sleep(pause, false);
            }
            stdout.clear();
        }
        if !self.piped {
            let _ = writeln!(stderr, "yes: not supported without a pipe to write to: its output has no end");
            return 1;
        }
        for _ in 0..YES_BYTES.div_ceil(line.len()) { stdout.extend_from_slice(line.as_bytes()); }
        endless();
        1
    }
}
