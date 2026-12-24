// SPDX-License-Identifier: MIT
//! The small commands that say something about the system, or work on a number, a name or a list.
//! What describes the machine is one value on every device.
use crate::coreutils::{access_names, read_inputs, reason, resolve_path, source, Given};
use crate::input::Input;
use crate::links;
use crate::shell::ProcessIdentity;
use crate::support::unsupported;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;

/// What `uname -n` and `hostname` say.
pub const HOSTNAME: &str = "chronolog-wasm";
/// What `uname -m` and `arch` say.
pub const MACHINE: &str = "wasm32-wasip1";
/// A run's programs run one at a time.
pub const PROCESSORS: u32 = 1;

pub fn run(cmd: &str, args: &[String], cwd: &str, env: &BTreeMap<String, String>, identity: &ProcessIdentity, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Option<i32> {
    Some(match cmd {
        "nproc" => nproc(args, stdout, stderr),
        "getconf" => getconf(args, stdout, stderr),
        "hostname" => hostname(args, stdout, stderr),
        "logname" => {
            let _ = writeln!(stdout, "{}", access_names(identity).0);
            0
        }
        "arch" => {
            let Some(_) = Given::read(cmd, args, "", "", stderr) else { return Some(1) };
            let _ = writeln!(stdout, "{MACHINE}");
            0
        }
        // No command here has a terminal
        "tty" => {
            let Some(given) = Given::read(cmd, args, "s", "", stderr) else { return Some(2) };
            if !given.has('s') { let _ = writeln!(stdout, "not a tty"); }
            1
        }
        "stty" => {
            let _ = writeln!(stderr, "stty: 'standard input': Inappropriate ioctl for device");
            1
        }
        // What is written is kept when the run ends; there is no sooner
        "sync" => 0,
        "locale" => locale(args, env, stdout, stderr),
        "tput" => tput(args, env, stdout, stderr),
        "factor" => factor(args, stdin, stdout, stderr),
        "numfmt" => numfmt(args, stdin, stdout, stderr),
        "tsort" => tsort(args, cwd, stdin, stdout, stderr),
        "pathchk" => pathchk(args, stderr),
        "cksum" => cksum(args, cwd, stdin, stdout, stderr),
        "envsubst" => envsubst(args, env, stdin, stdout, stderr),
        "link" | "unlink" => link(cmd, args, cwd, stderr),
        "chown" | "chgrp" => chown(cmd, args, cwd, identity, stderr),
        "truncate" => truncate(args, cwd, stderr),
        "install" => install(args, cwd, identity, stdout, stderr),
        "du" => du(args, cwd, stdout, stderr),
        // Left out of the command table: there is nothing true to do
        "mkfifo" => {
            let _ = writeln!(stderr, "mkfifo: not supported: a named pipe needs two processes running at once, and here one runs at a time; use a file");
            1
        }
        "uptime" => {
            let _ = writeln!(stderr, "uptime: not supported: no boot time or load that all devices agree on");
            1
        }
        "df" => {
            let _ = writeln!(stderr, "df: {}", unsupported("not supported: a drive has no fixed size to report; `du -sh` tells what its files take"));
            1
        }
        "free" => {
            let _ = writeln!(stderr, "free: not supported: no memory figures that all devices agree on");
            1
        }
        _ => return None,
    })
}

fn nproc(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    for arg in args {
        let ignore = arg.strip_prefix("--ignore=");
        if arg != "--all" && ignore.is_none_or(|n| n.parse::<u32>().is_err()) {
            let _ = writeln!(stderr, "nproc: {}", unsupported(format!("unsupported option {arg}")));
            return 1;
        }
    }
    // `--ignore` never leaves fewer than one
    let _ = writeln!(stdout, "{PROCESSORS}");
    0
}

fn getconf(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(name) = args.first() else {
        let _ = writeln!(stderr, "Usage: getconf variable_name [pathname]");
        return 2;
    };
    // The limits of wasm32 and wasi-libc, and of the runtime (argument bytes, descriptors)
    let value = match name.as_str() {
        "_NPROCESSORS_ONLN" | "_NPROCESSORS_CONF" | "NPROCESSORS_ONLN" | "NPROCESSORS_CONF" => PROCESSORS.to_string(),
        "PAGESIZE" | "PAGE_SIZE" => "65536".into(),
        "CHAR_BIT" => "8".into(),
        "INT_MAX" | "LONG_MAX" | "SSIZE_MAX" => i32::MAX.to_string(),
        "INT_MIN" | "LONG_MIN" => i32::MIN.to_string(),
        "UINT_MAX" | "ULONG_MAX" => u32::MAX.to_string(),
        "LONG_BIT" | "WORD_BIT" => "32".into(),
        "ARG_MAX" => (2 * 1024 * 1024).to_string(),
        "OPEN_MAX" => "1024".into(),
        "LINE_MAX" => "2048".into(),
        "PATH_MAX" => "4096".into(),
        "NAME_MAX" => "255".into(),
        "_POSIX_VERSION" | "_POSIX2_VERSION" => "200809".into(),
        "PATH" => "/pkg:/bin".into(),
        _ => {
            let _ = writeln!(stderr, "getconf: Unrecognized variable `{name}'");
            return 2;
        }
    };
    let _ = writeln!(stdout, "{value}");
    0
}

fn hostname(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("hostname", args, "sf", "", stderr) else { return 1 };
    if !given.names.is_empty() {
        let _ = writeln!(stderr, "hostname: you must be root to change the host name");
        return 1;
    }
    let _ = writeln!(stdout, "{HOSTNAME}");
    0
}

/// Text is UTF-8 everywhere here, and there is no other language.
fn locale(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let set = |name: &str| env.get(name).filter(|v| !v.is_empty());
    match args.first().map(String::as_str) {
        Some("-a" | "--all-locales") => {
            let _ = writeln!(stdout, "C\nC.UTF-8\nPOSIX");
        }
        Some("charmap") => {
            let chosen = set("LC_ALL").or_else(|| set("LC_CTYPE")).or_else(|| set("LANG")).map_or("C", String::as_str).to_ascii_uppercase();
            let _ = writeln!(stdout, "{}", if chosen.contains("UTF-8") || chosen.contains("UTF8") { "UTF-8" } else { "ANSI_X3.4-1968" });
        }
        None => {
            let all = set("LC_ALL");
            let lang = env.get("LANG").map_or("", String::as_str);
            let _ = writeln!(stdout, "LANG={lang}\nLANGUAGE={}", env.get("LANGUAGE").map_or("", String::as_str));
            for name in ["CTYPE", "NUMERIC", "TIME", "COLLATE", "MONETARY", "MESSAGES", "PAPER", "NAME", "ADDRESS", "TELEPHONE", "MEASUREMENT", "IDENTIFICATION"] {
                let name = format!("LC_{name}");
                // Quoted where it was not set itself
                match set(&name).filter(|_| all.is_none()) {
                    Some(own) => { let _ = writeln!(stdout, "{name}={own}"); }
                    None => {
                        let from = all.map_or(if lang.is_empty() { "POSIX" } else { lang }, String::as_str);
                        let _ = writeln!(stdout, "{name}=\"{from}\"");
                    }
                }
            }
            let _ = writeln!(stdout, "LC_ALL={}", all.map_or("", String::as_str));
        }
        Some(other) => {
            let _ = writeln!(stderr, "locale: {}", unsupported(format!("unsupported operand {other}")));
            return 1;
        }
    }
    0
}

/// The capabilities build scripts ask for, as xterm and its like have them.
fn tput(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut args = args.iter().map(String::as_str).peekable();
    let mut term = env.get("TERM").map(String::as_str).filter(|t| !t.is_empty());
    while let Some(arg) = args.peek().copied().filter(|a| a.starts_with('-')) {
        args.next();
        match arg.strip_prefix("-T") {
            Some("") => term = args.next(),
            Some(name) => term = Some(name),
            None => {
                let _ = writeln!(stderr, "tput: {}", unsupported(format!("unsupported option {arg}")));
                return 2;
            }
        }
    }
    let Some(term) = term else {
        let _ = writeln!(stderr, "tput: No value for $TERM and no -T specified");
        return 2;
    };
    let kind = term.split(['-', '.']).next().unwrap_or(term);
    let full = matches!(kind, "xterm" | "screen" | "tmux" | "rxvt");
    if !full && kind != "dumb" {
        let _ = writeln!(stderr, "tput: {}", unsupported(format!("unknown terminal \"{term}\"")));
        return 3;
    }
    let Some(name) = args.next() else {
        let _ = writeln!(stderr, "usage: tput [-T type] capname [parameters]");
        return 2;
    };
    let numbers: Vec<u32> = args.filter_map(|a| a.parse().ok()).collect();
    let number = |i: usize| numbers.get(i).copied().unwrap_or(0);
    let size = |name: &str, usual: u32| env.get(name).and_then(|v| v.parse::<u32>().ok()).unwrap_or(usual);
    let many = term.ends_with("256color");
    let color = |base: u32| {
        let n = number(0);
        match n {
            _ if !many || n < 8 => format!("\x1b[{base}{n}m"),
            8..16 => format!("\x1b[{}{}m", base + 6, n - 8),
            _ => format!("\x1b[{base}8;5;{n}m"),
        }
    };
    let text = match name {
        "cols" => format!("{}\n", size("COLUMNS", 80)),
        "lines" => format!("{}\n", size("LINES", 24)),
        "colors" => format!("{}\n", if !full { -1 } else if many { 256 } else { 8 }),
        // A terminal without the capability
        _ if !full => return 1,
        "setaf" => color(3),
        // 10n for the bright ones
        "setab" if many && (8..16).contains(&number(0)) => format!("\x1b[10{}m", number(0) - 8),
        "setab" => color(4),
        "sgr0" => if matches!(kind, "screen" | "tmux") { "\x1b[m\x0f".into() } else { "\x1b(B\x1b[m".into() },
        "bold" => "\x1b[1m".into(),
        "dim" => "\x1b[2m".into(),
        "sitm" => "\x1b[3m".into(),
        "ritm" => "\x1b[23m".into(),
        "smul" => "\x1b[4m".into(),
        "rmul" => "\x1b[24m".into(),
        "rev" | "smso" => "\x1b[7m".into(),
        "rmso" => "\x1b[27m".into(),
        "op" => "\x1b[39;49m".into(),
        "el" => "\x1b[K".into(),
        "clear" => "\x1b[H\x1b[2J\x1b[3J".into(),
        "cup" => format!("\x1b[{};{}H", number(0) + 1, number(1) + 1),
        "civis" => "\x1b[?25l".into(),
        "cnorm" => "\x1b[?12l\x1b[?25h".into(),
        _ => {
            let _ = writeln!(stderr, "tput: {}", unsupported(format!("unsupported capability '{name}'")));
            return 4;
        }
    };
    stdout.extend(text.bytes());
    0
}

fn times(a: u64, b: u64, m: u64) -> u64 {
    (u128::from(a) * u128::from(b) % u128::from(m)) as u64
}

fn is_prime(n: u64) -> bool {
    const BASES: [u64; 12] = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37];
    if n < 2 { return false; }
    if let Some(p) = BASES.iter().find(|p| n % **p == 0) { return n == *p; }
    let twos = (n - 1).trailing_zeros();
    // Miller and Rabin: these bases decide every 64-bit number
    BASES.iter().all(|&a| {
        let (mut x, mut base, mut power) = (1, a, (n - 1) >> twos);
        while power > 0 {
            if power & 1 == 1 { x = times(x, base, n); }
            base = times(base, base, n);
            power >>= 1;
        }
        x == 1 || x == n - 1 || (1..twos).any(|_| { x = times(x, x, n); x == n - 1 })
    })
}

/// A divisor of the odd composite `n` (Pollard's rho).
fn divisor(n: u64) -> u64 {
    for c in 1.. {
        let step = |x: u64| ((u128::from(times(x, x, n)) + c) % u128::from(n)) as u64;
        let (mut x, mut y, mut d) = (2, 2, 1);
        while d == 1 {
            x = step(x);
            y = step(step(y));
            let (mut a, mut b) = (x.abs_diff(y), n);
            while a != 0 { (a, b) = (b % a, a); }
            d = b;
        }
        if d != n { return d; }
    }
    n
}

fn primes(n: u64, out: &mut Vec<u64>) {
    if n < 2 { return; }
    if n % 2 == 0 {
        out.push(2);
        return primes(n / 2, out);
    }
    if is_prime(n) { return out.push(n); }
    let d = divisor(n);
    primes(d, out);
    primes(n / d, out);
}

fn factor(args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("factor", args, "", "", stderr) else { return 1 };
    let text = if given.names.is_empty() { String::from_utf8_lossy(stdin).into_owned() } else { given.names.join(" ") };
    let mut rc = 0;
    for word in text.split_whitespace() {
        let digits = word.strip_prefix('+').unwrap_or(word);
        let Ok(n) = digits.parse::<u64>() else {
            let why = if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                unsupported(format!("'{word}' is too large: the largest is {}", u64::MAX))
            } else {
                format!("'{word}' is not a valid positive integer")
            };
            let _ = writeln!(stderr, "factor: {why}");
            rc = 1;
            continue;
        };
        let mut found = Vec::new();
        primes(n, &mut found);
        found.sort_unstable();
        let _ = writeln!(stdout, "{n}:{}", found.iter().map(|p| format!(" {p}")).collect::<String>());
    }
    rc
}

/// `numfmt --from=UNIT --to=UNIT`, on operands or on the first field of each line.
fn numfmt(args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (mut from, mut to, mut suffix, mut round, mut padding, mut header) = ("none", "none", "", "from-zero", 0i64, 0);
    let mut numbers = Vec::new();
    for arg in args {
        let (name, value) = arg.split_once('=').unwrap_or((arg, ""));
        match name {
            "--from" if matches!(value, "none" | "auto" | "si" | "iec" | "iec-i") => from = value,
            "--to" if matches!(value, "none" | "si" | "iec" | "iec-i") => to = value,
            "--suffix" => suffix = value,
            "--round" if matches!(value, "up" | "down" | "from-zero" | "towards-zero" | "nearest") => round = value,
            "--padding" if value.parse::<i64>().is_ok() => padding = value.parse().unwrap_or(0),
            "--header" => header = value.parse().unwrap_or(1),
            "--" => {}
            _ if arg.starts_with('-') && !arg[1..].starts_with(|c: char| c.is_ascii_digit()) => {
                let _ = writeln!(stderr, "numfmt: {}", unsupported(format!("unsupported option {arg}")));
                return 1;
            }
            _ => numbers.push(arg.clone()),
        }
    }
    let rounded = |x: f64| match round {
        "up" => x.ceil(),
        "down" => x.floor(),
        "towards-zero" => x.trunc(),
        "nearest" => x.round(),
        _ => x.abs().ceil().copysign(x),
    };
    let convert = |word: &str| -> Result<String, String> {
        let body = word.strip_suffix(suffix).unwrap_or(word);
        let end = body.find(|c: char| !c.is_ascii_digit() && !matches!(c, '.' | '-')).unwrap_or(body.len());
        let (digits, unit) = body.split_at(end);
        let mut value: f64 = digits.parse().map_err(|_| format!("invalid number: '{word}'"))?;
        if !unit.is_empty() {
            let mut letters = unit.chars();
            let letter = letters.next().unwrap_or(' ');
            let binary = letters.as_str() == "i";
            let power = "KMGTPE".find(letter.to_ascii_uppercase()).map(|i| i as i32 + 1);
            let base = match (from, binary, letters.as_str()) {
                ("si", false, "") | ("auto", false, "") => 1000.0,
                ("iec", false, "") | ("iec-i", true, _) | ("auto", true, _) => 1024.0,
                ("none", ..) => return Err(format!("rejecting suffix in input: '{word}' (consider using --from)")),
                _ => return Err(format!("invalid suffix in input: '{word}'")),
            };
            value *= f64::powi(base, power.ok_or_else(|| format!("invalid suffix in input: '{word}'"))?);
        }
        let text = if to == "none" {
            // As many places as were given
            let places = if unit.is_empty() { digits.split_once('.').map_or(0, |(_, d)| d.len()) } else { 0 };
            if places == 0 { format!("{}", rounded(value)) } else { format!("{value:.places$}") }
        } else {
            let base: f64 = if to == "si" { 1000.0 } else { 1024.0 };
            let (mut power, mut scaled) = (0, value);
            while scaled.abs() >= base && power < 6 {
                scaled /= base;
                power += 1;
            }
            // One digit after the point below ten
            let one = |x: f64| rounded(x * 10.0) / 10.0;
            let mut shown = if power == 0 { rounded(scaled) } else if scaled.abs() < 10.0 { one(scaled) } else { rounded(scaled) };
            if shown.abs() >= base && power < 6 {
                shown = one(shown / base);
                power += 1;
            }
            let number = if power > 0 && shown.abs() < 10.0 { format!("{shown:.1}") } else { format!("{shown}") };
            let letter = match power {
                0 => "",
                1 if to == "si" => "k",
                _ => &"KMGTPE"[power - 1..power],
            };
            format!("{number}{letter}{}", if to == "iec-i" && power > 0 { "i" } else { "" })
        };
        let text = format!("{text}{suffix}");
        let width = padding.unsigned_abs() as usize;
        Ok(if padding < 0 { format!("{text:<width$}") } else { format!("{text:>width$}") })
    };
    let mut one = |line: &str, stdout: &mut Vec<u8>| -> bool {
        let start = line.len() - line.trim_start().len();
        let end = line[start..].find(char::is_whitespace).map_or(line.len(), |i| start + i);
        match convert(&line[start..end]) {
            Ok(text) => {
                let _ = writeln!(stdout, "{text}{}", &line[end..]);
                true
            }
            Err(e) => {
                let _ = writeln!(stderr, "numfmt: {e}");
                false
            }
        }
    };
    if numbers.is_empty() {
        for (i, line) in String::from_utf8_lossy(stdin).lines().enumerate() {
            if i < header {
                let _ = writeln!(stdout, "{line}");
            } else if !one(line, stdout) {
                return 2;
            }
        }
    } else if !numbers.iter().all(|n| one(n, stdout)) {
        return 2;
    }
    0
}

fn tsort(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("tsort", args, "", "", stderr) else { return 1 };
    if let Some(extra) = given.names.get(1) {
        let _ = writeln!(stderr, "tsort: extra operand '{extra}'");
        return 1;
    }
    let data = match read_inputs(&given.names, cwd, stdin, stderr, "tsort") {
        Ok(data) => String::from_utf8_lossy(&data).into_owned(),
        Err(rc) => return rc,
    };
    let name = given.names.first().map_or("-", String::as_str);
    let words: Vec<&str> = data.split_whitespace().collect();
    if words.len() % 2 == 1 {
        let _ = writeln!(stderr, "tsort: {name}: input contains an odd number of tokens");
        return 1;
    }
    // By name: how many come before it, and those after it, the last said first
    let mut items: BTreeMap<&str, (usize, Vec<&str>)> = BTreeMap::new();
    for pair in words.chunks(2) {
        items.entry(pair[0]).or_default();
        items.entry(pair[1]).or_default();
        if pair[0] != pair[1] {
            items.get_mut(pair[1]).expect("entered").0 += 1;
            items.get_mut(pair[0]).expect("entered").1.insert(0, pair[1]);
        }
    }
    let mut ready: std::collections::VecDeque<&str> = items.iter().filter(|(_, item)| item.0 == 0).map(|(name, _)| *name).collect();
    let mut rc = 0;
    while !items.is_empty() {
        let Some(next) = ready.pop_front() else {
            // Every item left has one before it: follow those until one comes back
            let before = |of: &str| items.iter().find(|(_, item)| item.1.contains(&of)).map(|(name, _)| *name);
            let mut path = vec![*items.keys().next().expect("not empty")];
            while let Some(earlier) = before(path[path.len() - 1]) {
                if let Some(at) = path.iter().position(|p| *p == earlier) {
                    path.drain(..at);
                    break;
                }
                path.push(earlier);
            }
            let _ = writeln!(stderr, "tsort: {name}: input contains a loop:");
            // Forwards from the first of it
            for item in path[..1].iter().chain(path[1..].iter().rev()) { let _ = writeln!(stderr, "tsort: {item}"); }
            rc = 1;
            // Cut the loop before the first of it
            let (first, last) = (path[0], path[path.len() - 1]);
            let earlier = if path.len() > 1 { path[1] } else { last };
            let after = &mut items.get_mut(earlier).expect("in the loop").1;
            if let Some(at) = after.iter().position(|p| *p == first) { after.remove(at); }
            let item = items.get_mut(first).expect("in the loop");
            item.0 -= 1;
            if item.0 == 0 { ready.push_back(first); }
            continue;
        };
        let Some((_, after)) = items.remove(next) else { continue };
        let _ = writeln!(stdout, "{next}");
        for later in after {
            let item = items.get_mut(later).expect("not yet written");
            item.0 -= 1;
            if item.0 == 0 { ready.push_back(later); }
        }
    }
    rc
}

fn pathchk(args: &[String], stderr: &mut Vec<u8>) -> i32 {
    let portable = args.iter().any(|a| a == "--portability");
    let kept: Vec<String> = args.iter().filter(|a| *a != "--portability").cloned().collect();
    let Some(given) = Given::read("pathchk", &kept, "pP", "", stderr) else { return 1 };
    if given.names.is_empty() {
        let _ = writeln!(stderr, "pathchk: missing operand");
        return 1;
    }
    let (posix, extra) = (portable || given.has('p'), portable || given.has('P'));
    let (path_max, name_max) = if posix { (256, 14) } else { (4096, 255) };
    let mut rc = 0;
    for name in &given.names {
        let odd = name.chars().find(|c| !(c.is_ascii_alphanumeric() || "._-/".contains(*c)));
        let why = if extra && name.is_empty() {
            Some("empty file name".to_string())
        } else if extra && name.split('/').any(|part| part.starts_with('-')) {
            Some(format!("leading '-' in a component of file name '{name}'"))
        } else if let Some(c) = odd.filter(|_| posix) {
            Some(format!("non-portable character '{c}' in file name '{name}'"))
        } else if name.len() >= path_max {
            Some(format!("limit {} exceeded by length {} of file name '{name}'", path_max - 1, name.len()))
        } else {
            name.split('/').find(|part| part.len() > name_max)
                .map(|part| format!("limit {name_max} exceeded by length {} of file name component '{part}'", part.len()))
        };
        if let Some(why) = why {
            let _ = writeln!(stderr, "pathchk: {why}");
            rc = 1;
        }
    }
    rc
}

/// POSIX's checksum: a CRC of the bytes and then of their number.
fn cksum(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("cksum", args, "", "", stderr) else { return 1 };
    let step = |mut crc: u32, byte: u8| {
        crc ^= u32::from(byte) << 24;
        for _ in 0..8 { crc = (crc << 1) ^ if crc & 0x8000_0000 != 0 { 0x04c1_1db7 } else { 0 }; }
        crc
    };
    let table: Vec<u32> = (0..=255).map(|byte| step(0, byte)).collect();
    let add = |crc: u32, byte: u8| (crc << 8) ^ table[usize::from((crc >> 24) as u8 ^ byte)];
    let named = !given.names.is_empty();
    let names = if named { given.names.clone() } else { vec!["-".to_string()] };
    let mut rc = 0;
    for name in names {
        let data = match read_inputs(std::slice::from_ref(&name), cwd, stdin, stderr, "cksum") {
            Ok(data) => data,
            Err(code) => {
                rc = code;
                continue;
            }
        };
        let mut crc = data.iter().fold(0, |crc, &b| add(crc, b));
        let mut length = data.len();
        while length > 0 {
            crc = add(crc, length as u8);
            length >>= 8;
        }
        let _ = writeln!(stdout, "{} {}{}", !crc, data.len(), if named { format!(" {name}") } else { String::new() });
    }
    rc
}

/// Each `$name` or `${name}` of `text`, told to `found`: the name and where it stands.
fn variables(text: &[u8], mut found: impl FnMut(&str, usize, usize)) {
    let mut i = 0;
    while i < text.len() {
        if text[i] != b'$' {
            i += 1;
            continue;
        }
        let braced = text.get(i + 1) == Some(&b'{');
        let start = i + 1 + usize::from(braced);
        let mut end = start;
        while end < text.len() && (text[end] == b'_' || text[end].is_ascii_alphabetic() || end > start && text[end].is_ascii_digit()) { end += 1; }
        if end == start || braced && text.get(end) != Some(&b'}') {
            i += 1;
            continue;
        }
        let after = end + usize::from(braced);
        found(&String::from_utf8_lossy(&text[start..end]), i, after);
        i = after;
    }
}

/// gettext's `envsubst [-v] [SHELL-FORMAT]`.
fn envsubst(args: &[String], env: &BTreeMap<String, String>, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("envsubst", args, "v", "", stderr) else { return 1 };
    if given.names.len() > 1 {
        let _ = writeln!(stderr, "envsubst: too many arguments");
        return 1;
    }
    // Only the variables that SHELL-FORMAT names
    let only = given.names.first().map(|format| {
        let mut names = Vec::new();
        variables(format.as_bytes(), |name, _, _| names.push(name.to_string()));
        names
    });
    if given.has('v') {
        let Some(names) = only else {
            let _ = writeln!(stderr, "envsubst: missing arguments");
            return 1;
        };
        for name in names { let _ = writeln!(stdout, "{name}"); }
        return 0;
    }
    let text: &[u8] = stdin;
    let mut done = 0;
    variables(text, |name, start, end| {
        if only.as_ref().is_some_and(|names| !names.iter().any(|n| n == name)) { return; }
        stdout.extend_from_slice(&text[done..start]);
        stdout.extend_from_slice(env.get(name).map_or("", String::as_str).as_bytes());
        done = end;
    });
    stdout.extend_from_slice(&text[done..]);
    0
}

/// `link FILE NAME` and `unlink FILE`. There are no hard links, so `link` copies and says so.
fn link(cmd: &str, args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read(cmd, args, "", "", stderr) else { return 1 };
    let wanted = if cmd == "link" { 2 } else { 1 };
    if given.names.len() != wanted {
        let why = match given.names.get(wanted) {
            Some(extra) => format!("extra operand '{extra}'"),
            None => "missing operand".into(),
        };
        let _ = writeln!(stderr, "{cmd}: {why}");
        return 1;
    }
    let from = resolve_path(cwd, &given.names[0]);
    if cmd == "unlink" {
        if let Err(e) = fs::remove_file(&from) {
            let why = if Path::new(&from).is_dir() { "Is a directory".into() } else { reason(&e) };
            let _ = writeln!(stderr, "unlink: cannot unlink '{}': {why}", given.names[0]);
            return 1;
        }
        crate::access::forget(&from);
        return 0;
    }
    let (name, to) = (&given.names[1], resolve_path(cwd, &given.names[1]));
    let copied = if Path::new(&to).exists() {
        Err("File exists".to_string())
    } else {
        fs::read(&from).and_then(|data| fs::write(&to, data)).map_err(|e| reason(&e))
    };
    if let Err(why) = copied {
        let _ = writeln!(stderr, "link: cannot create link '{name}' to '{}': {why}", given.names[0]);
        return 1;
    }
    let _ = writeln!(stderr, "link: warning: the file system has no hard links, so '{name}' is a copy of '{}'", given.names[0]);
    0
}

/// Whether `owner[:group]` is who runs this: the only owner a file can have here.
fn own(owner: &str, group_only: bool, identity: &ProcessIdentity) -> bool {
    let (user, uid) = access_names(identity);
    let (who, group) = if group_only { ("", owner) } else { owner.split_once([':', '.']).unwrap_or((owner, "")) };
    // `ls -l` calls every file chronolog's
    let is_user = |w: &str| w.is_empty() || w == user || w == uid.to_string() || w == "chronolog";
    let is_group = |g: &str| matches!(g, "" | "users" | "1000" | "chronolog") || g == user;
    is_user(who) && is_group(group)
}

/// `chown` and `chgrp`: to oneself nothing changes, and to another it is not permitted.
fn chown(cmd: &str, args: &[String], cwd: &str, identity: &ProcessIdentity, stderr: &mut Vec<u8>) -> i32 {
    let Some(mut given) = Given::read(cmd, args, "Rhf", "", stderr) else { return 1 };
    if given.names.len() < 2 {
        let _ = writeln!(stderr, "{cmd}: missing operand");
        return 1;
    }
    let owner = given.names.remove(0);
    let allowed = own(&owner, cmd == "chgrp", identity);
    let mut rc = 0;
    for name in &given.names {
        let why = if fs::symlink_metadata(resolve_path(cwd, name)).is_err() {
            format!("cannot access '{name}': No such file or directory")
        } else if !allowed {
            format!("changing {} of '{name}': Operation not permitted", if cmd == "chgrp" { "group" } else { "ownership" })
        } else {
            continue;
        };
        if !given.has('f') { let _ = writeln!(stderr, "{cmd}: {why}"); }
        rc = 1;
    }
    rc
}

/// `truncate [-c] -s [+-]SIZE file...` or `-r file`
fn truncate(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("truncate", args, "c", "sr", stderr) else { return 1 };
    let of_file = match given.value('r').map(|name| (name, fs::metadata(resolve_path(cwd, name)))) {
        Some((name, Err(e))) => {
            let _ = writeln!(stderr, "truncate: cannot stat '{name}': {}", reason(&e));
            return 1;
        }
        found => found.and_then(|(_, meta)| meta.ok()).map(|meta| meta.len().to_string()),
    };
    let Some(size) = of_file.as_deref().xor(given.value('s')) else {
        let _ = writeln!(stderr, "truncate: you must specify either '--size' or '--reference'");
        return 1;
    };
    let sign = size.chars().next().filter(|c| matches!(c, '+' | '-'));
    let Some(bytes) = crate::coreutils::parse_size(size.trim_start_matches(['+', '-'])) else {
        let _ = writeln!(stderr, "truncate: {}", unsupported(format!("invalid number: '{size}'")));
        return 1;
    };
    let mut rc = 0;
    for name in &given.names {
        let path = resolve_path(cwd, name);
        if given.has('c') && !Path::new(&path).exists() { continue; }
        let done = fs::OpenOptions::new().write(true).create(true).truncate(false).open(&path).and_then(|file| {
            let old = file.metadata()?.len();
            file.set_len(match sign {
                Some('+') => old.saturating_add(bytes),
                Some(_) => old.saturating_sub(bytes),
                None => bytes,
            })
        });
        if let Err(e) = done {
            let _ = writeln!(stderr, "truncate: cannot open '{name}' for writing: {}", reason(&e));
            rc = 1;
        }
    }
    rc
}

/// `install [-CDpTv] [-m mode] source... target`, `-d directory...`. The files are new ones: a link
/// that is there is replaced, not followed.
fn install(args: &[String], cwd: &str, identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("install", args, "dDpvcCT", "mtog", stderr) else { return 1 };
    let mode = match given.value('m') {
        None => 0o755,
        Some(spec) => match crate::coreutils::new_mode(spec, 0, given.has('d')) {
            Some(mode) => mode,
            None => {
                let _ = writeln!(stderr, "install: invalid mode '{spec}'");
                return 1;
            }
        },
    };
    for (flag, group) in [('o', false), ('g', true)] {
        if let Some(owner) = given.value(flag).filter(|owner| !own(owner, group, identity)) {
            let _ = writeln!(stderr, "install: cannot change owner to '{owner}': Operation not permitted");
            return 1;
        }
    }
    let mut names = given.names.clone();
    let set = |path: &str, name: &str, stderr: &mut Vec<u8>| match crate::access::set_mode(path, mode) {
        Ok(_) => true,
        Err(e) => {
            let _ = writeln!(stderr, "install: cannot set permissions of '{name}': {e}");
            false
        }
    };
    if names.is_empty() {
        let _ = writeln!(stderr, "install: missing file operand");
        return 1;
    }
    let mut rc = 0;
    if given.has('d') {
        for name in &names {
            let path = resolve_path(cwd, name);
            let made = !Path::new(&path).exists();
            if let Err(e) = fs::create_dir_all(&path) {
                let _ = writeln!(stderr, "install: cannot create directory '{name}': {}", reason(&e));
                rc = 1;
                continue;
            }
            if made && given.has('v') { let _ = writeln!(stdout, "install: creating directory '{name}'"); }
            if !set(&path, name, stderr) { rc = 1; }
        }
        return rc;
    }
    let target = match given.value('t') {
        Some(dir) => dir.to_string(),
        None if names.len() > 1 => names.pop().unwrap_or_default(),
        None => {
            let _ = writeln!(stderr, "install: missing destination file operand after '{}'", names[0]);
            return 1;
        }
    };
    let to = resolve_path(cwd, &target);
    // -D makes the directories that lead there
    if given.has('D') {
        let above = if given.value('t').is_some() { to.clone() } else { resolve_path(&to, "..") };
        if let Err(e) = fs::create_dir_all(&above) {
            let _ = writeln!(stderr, "install: cannot create directory '{above}': {}", reason(&e));
            return 1;
        }
    }
    let into = !given.has('T') && Path::new(&to).is_dir();
    if !into && (names.len() > 1 || given.value('t').is_some()) {
        let _ = writeln!(stderr, "install: target '{target}' is not a directory");
        return 1;
    }
    for name in &names {
        let base = name.rsplit('/').next().unwrap_or(name);
        let (shown, path) = if into { (format!("{}/{base}", target.trim_end_matches('/')), format!("{}/{base}", to.trim_end_matches('/'))) } else { (target.clone(), to.clone()) };
        let from = resolve_path(cwd, name);
        if Path::new(&from).is_dir() {
            let _ = writeln!(stderr, "install: omitting directory '{name}'");
            rc = 1;
            continue;
        }
        if !into && target.ends_with('/') {
            let _ = writeln!(stderr, "install: cannot create regular file '{shown}': Not a directory");
            rc = 1;
            continue;
        }
        let is_link = fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink());
        if !is_link && Path::new(&path).exists() && links::resolved(&from) == links::resolved(&path) {
            let _ = writeln!(stderr, "install: '{name}' and '{shown}' are the same file");
            rc = 1;
            continue;
        }
        let mut data = Vec::new();
        let write = |data: &[u8]| {
            // -C: what has these bytes already keeps its time
            if given.has('C') && !is_link && fs::read(&path).is_ok_and(|old| old == data) { return Ok(()); }
            if links::is_there(&path) { fs::remove_file(&path)?; }
            fs::write(&path, data)?;
            if given.has('p') { links::set_time(&path, fs::metadata(&from)?.modified()?)?; }
            Ok(())
        };
        if let Err(e) = source(cwd, name).and_then(|mut f| f.read_to_end(&mut data)) {
            let _ = writeln!(stderr, "install: cannot stat '{name}': {}", reason(&e));
            rc = 1;
        } else if let Err(e) = write(&data) {
            let _ = writeln!(stderr, "install: cannot create regular file '{shown}': {}", reason(&e));
            rc = 1;
        } else {
            if given.has('v') { let _ = writeln!(stdout, "'{name}' -> '{shown}'"); }
            if !set(&path, &shown, stderr) { rc = 1; }
        }
    }
    rc
}

/// What a file or a tree holds: the lengths of its files and links. A drive has no blocks, so this
/// is GNU's `--apparent-size`.
struct Usage {
    all: bool,
    depth: usize,
    unit: char,
}

impl Usage {
    fn size(&self, bytes: u64) -> String {
        match self.unit {
            'b' => bytes.to_string(),
            'm' => bytes.div_ceil(1 << 20).to_string(),
            'h' => {
                if bytes < 1024 { return bytes.to_string(); }
                let (mut value, mut power) = (bytes as f64 / 1024.0, 0);
                // Rounded up, with one decimal below 10
                while value > 1023.0 && power < 5 { (value, power) = (value / 1024.0, power + 1); }
                let suffix = ['K', 'M', 'G', 'T', 'P', 'E'][power];
                let tenths = (value * 10.0).ceil() / 10.0;
                if tenths < 10.0 { format!("{tenths:.1}{suffix}") } else { format!("{:.0}{suffix}", value.ceil()) }
            }
            _ => bytes.div_ceil(1024).to_string(),
        }
    }

    fn walk(&self, path: &Path, shown: &str, depth: usize, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>, rc: &mut i32) -> u64 {
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(e) => {
                let _ = writeln!(stderr, "du: cannot access '{shown}': {}", reason(&e));
                *rc = 1;
                return 0;
            }
        };
        let mut total = 0;
        if meta.is_dir() {
            match fs::read_dir(path) {
                Ok(entries) => {
                    let mut names: Vec<_> = entries.flatten().map(|e| e.file_name()).collect();
                    names.sort();
                    for name in names {
                        let child = format!("{}/{}", shown.trim_end_matches('/'), name.to_string_lossy());
                        total += self.walk(&path.join(&name), &child, depth + 1, stdout, stderr, rc);
                    }
                }
                Err(e) => {
                    let _ = writeln!(stderr, "du: cannot read directory '{shown}': {}", reason(&e));
                    *rc = 1;
                }
            }
        } else {
            total = meta.len();
        }
        if depth == 0 || (depth <= self.depth && (self.all || meta.is_dir())) {
            let _ = writeln!(stdout, "{}\t{shown}", self.size(total));
        }
        total
    }
}

fn du(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("du", args, "sahcbkm", "d", stderr) else { return 1 };
    let depth = match given.value('d').map(str::parse::<usize>) {
        Some(Err(_)) => {
            let _ = writeln!(stderr, "du: invalid maximum depth");
            return 1;
        }
        depth => depth.and_then(Result::ok),
    };
    if given.has('s') && (given.has('a') || depth.is_some_and(|d| d > 0)) {
        let _ = writeln!(stderr, "du: cannot both summarize and show all entries or a depth");
        return 1;
    }
    // The last unit named
    let unit = given.all().map(|(c, _)| c).filter(|c| "hbkm".contains(*c)).last().unwrap_or('k');
    let usage = Usage { all: given.has('a'), depth: if given.has('s') { 0 } else { depth.unwrap_or(usize::MAX) }, unit };
    let names = if given.names.is_empty() { vec![".".to_string()] } else { given.names.clone() };
    let (mut rc, mut total) = (0, 0);
    for name in &names {
        total += usage.walk(Path::new(&resolve_path(cwd, name)), name, 0, stdout, stderr, &mut rc);
    }
    if given.has('c') { let _ = writeln!(stdout, "{}\ttotal", usage.size(total)); }
    rc
}
