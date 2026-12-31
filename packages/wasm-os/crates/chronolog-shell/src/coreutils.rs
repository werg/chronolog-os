//! In-process POSIX coreutils builtins for `chronolog-shell`.
//!
//! Zero process spawn overhead: every core utility runs directly inside the shell Wasm
//! instance over WASI `/mnt`, `/pkg`, `/tmp` and in-memory pipeline buffers.

use crate::input::Input;
use chronolog_proc_sdk::{lookup_users, UserLookup};
use crate::access;
use crate::links;
pub use crate::format::{escapes, Escapes};
pub use crate::glob::Glob;
use crate::shell::ProcessIdentity;
use chronolog_proc_sdk as sdk;
use crate::support::unsupported;
use crate::zone::Zone;
use std::borrow::Cow;
use sha2::Digest;
use std::collections::BTreeMap;
use crate::files as fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

pub fn resolve_path(cwd: &str, p: &str) -> String {
    let mut stack: Vec<&str> = Vec::new();
    let mut cap = 0usize;
    let parts = if p.starts_with('/') { [p, ""] } else { [cwd, p] };
    for part in parts {
        for seg in part.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                if let Some(prev) = stack.pop() {
                    cap -= prev.len() + 1;
                }
            } else {
                cap += seg.len() + 1;
                stack.push(seg);
            }
        }
    }
    if stack.is_empty() {
        return "/".to_string();
    }
    let mut out = String::with_capacity(cap);
    for seg in stack {
        out.push('/');
        out.push_str(seg);
    }
    out
}

pub fn try_run(
    cmd: &str,
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    identity: &ProcessIdentity,
    stdin: &Input,
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> Option<i32> {
    let args = &crate::support::short_options(cmd, args);
    let rc = match cmd {
        "echo" => cmd_echo(args, stdout),
        "printf" => crate::format::printf(args, env, stdout, stderr),
        "pwd" => {
            let physical = args.iter().rfind(|a| matches!(a.as_str(), "-P" | "-L")).is_some_and(|a| a == "-P");
            let real = if physical { crate::access::real_path(cwd).filter(|real| !real.is_empty()) } else { None };
            let _ = writeln!(stdout, "{}", real.as_deref().unwrap_or(cwd));
            0
        }
        "true" | ":" => 0,
        "false" => 1,
        "cat" => cmd_cat(args, cwd, env, identity, stdin, stdout, stderr),
        "ls" => cmd_ls(args, cwd, env, stdout, stderr),
        "ll" => {
            let mut next = Vec::with_capacity(args.len() + 1);
            next.push("-la".to_string());
            next.extend_from_slice(args);
            cmd_ls(&next, cwd, env, stdout, stderr)
        }
        "la" => {
            let mut next = Vec::with_capacity(args.len() + 1);
            next.push("-a".to_string());
            next.extend_from_slice(args);
            cmd_ls(&next, cwd, env, stdout, stderr)
        }
        "help" => cmd_help(env, stdout),
        "mkdir" => cmd_mkdir(args, cwd, stdout, stderr),
        "rm" => cmd_rm(args, cwd, stdout, stderr),
        "rmdir" => cmd_rmdir(args, cwd, stdout, stderr),
        "touch" => cmd_touch(args, cwd, env, stderr),
        "cp" => cmd_cp(args, cwd, stdout, stderr),
        "mv" => cmd_mv(args, cwd, stdout, stderr),
        "head" => crate::text::ends(cmd, args, cwd, stdin, stdout, stderr),
        "tail" => crate::text::ends(cmd, args, cwd, stdin, stdout, stderr),
        "wc" => cmd_wc(args, cwd, stdin, stdout, stderr),
        "grep" => crate::text::grep(args, cwd, stdin, stdout, stderr),
        "egrep" | "fgrep" => {
            let kind = if cmd == "egrep" { "-E" } else { "-F" };
            let args: Vec<String> = std::iter::once(kind.to_string()).chain(args.iter().cloned()).collect();
            crate::text::grep(&args, cwd, stdin, stdout, stderr)
        }
        "rg" => crate::text::rg(args, cwd, stdin, stdout, stderr),
        "sort" => crate::text::sort(args, cwd, stdin, stdout, stderr),
        "uniq" => crate::text::uniq(args, cwd, stdin, stdout, stderr),
        "tr" => crate::text::tr(args, stdin, stdout, stderr),
        "paste" => crate::text::paste(args, cwd, stdin, stdout, stderr),
        "tac" | "nl" => crate::text::lines(cmd, args, cwd, stdin, stdout, stderr),
        "cut" => crate::text::cut(args, cwd, stdin, stdout, stderr),
        "tee" => cmd_tee(args, cwd, stdin, stdout, stderr),
        "stat" => cmd_stat(args, cwd, env, stdout, stderr),
        "uname" => cmd_uname(args, stdout, stderr),
        "whoami" => {
            let _ = writeln!(stdout, "{}", access_names(identity).0);
            0
        }
        "id" => cmd_id(args, identity, stdout, stderr),
        "groups" => {
            let _ = writeln!(stdout, "users");
            0
        }
        "who" | "w" => cmd_who(identity, stdout),
        "mktemp" => cmd_mktemp(args, cwd, env, stdout, stderr),
        "readlink" => cmd_readlink(args, cwd, stdout, stderr),
        "env" => {
            for (k, v) in env {
                let _ = writeln!(stdout, "{k}={v}");
            }
            0
        }
        "test" | "[" => cmd_test(cmd, args, cwd, stderr),
        // The shell starts what this asks for
        "tar" => crate::archive::tar(args, cwd, env, stdin, stdout, stderr, &mut |name, _, _| Err(unsupported(format!("it needs {name}")))),
        "gzip" | "gunzip" | "zcat" | "zstd" | "unzstd" | "zstdcat" =>
            crate::archive::run(cmd, args, cwd, stdin, stdout, stderr),
        "cmp" | "comm" => crate::compare::run(cmd, args, cwd, stdin, stdout, stderr),
        "realpath" => cmd_realpath(args, cwd, stdout, stderr),
        "diff" => crate::diff::diff(args, cwd, env, stdin, stdout, stderr),
        "patch" => crate::patch::patch(args, cwd, stdin, stdout, stderr),
        "md5sum" | "sha1sum" | "sha224sum" | "sha256sum" | "sha384sum" | "sha512sum" => cmd_hashsum(cmd, args, cwd, stdin, stdout, stderr),
        "base64" => cmd_base64(args, cwd, stdin, stdout, stderr),
        "sleep" => 0, // cposix/v1: logical no-op inside single-shot reducer
        "basename" => cmd_basename(args, stdout, stderr),
        "dirname" => cmd_dirname(args, stdout, stderr),
        "seq" => crate::text::seq(args, stdout, stderr),
        "rev" => cmd_rev(args, cwd, stdin, stdout, stderr),
        "sed" => crate::sed::run(args, cwd, stdin, stdout, stderr),
        "jq" => crate::jq::run(args, cwd, stdin, stdout, stderr),
        "date" => crate::text::date(args, cwd, env, stdout, stderr),
        "which" => cmd_which(args, env, stdout),
        "chmod" => cmd_chmod(args, cwd, stderr),
        "ln" => cmd_ln(args, cwd, stdout, stderr),
        "file" => cmd_file(args, cwd, stdout, stderr),
        "dd" => cmd_dd(args, cwd, stdin, stdout, stderr),
        _ => return crate::unix::run(cmd, args, cwd, env, identity, stdin, stdout, stderr)
            .or_else(|| crate::textfiles::run(cmd, args, cwd, env, stdin, stdout, stderr)),
    };
    Some(rc)
}

fn cmd_echo(args: &[String], stdout: &mut Vec<u8>) -> i32 {
    let mut newline = true;
    let mut interpret_esc = false;
    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "-n" => {
                newline = false;
                idx += 1;
            }
            "-e" => {
                interpret_esc = true;
                idx += 1;
            }
            "-E" => {
                interpret_esc = false;
                idx += 1;
            }
            "-ne" | "-en" => {
                newline = false;
                interpret_esc = true;
                idx += 1;
            }
            _ => break,
        }
    }
    for (j, arg) in args[idx..].iter().enumerate() {
        if j > 0 {
            stdout.push(b' ');
        }
        if interpret_esc {
            let (text, stop) = escapes(arg, Escapes::Echo);
            stdout.extend(text);
            if stop { return 0; }
        } else {
            stdout.extend_from_slice(arg.as_bytes());
        }
    }
    if newline {
        stdout.push(b'\n');
    }
    0
}

pub fn read_inputs<'a>(files: &[String], cwd: &str, stdin: &'a Input, stderr: &mut Vec<u8>, cmd: &str) -> Result<Cow<'a, [u8]>, i32> {
    if files.is_empty() {
        return Ok(Cow::Borrowed(&**stdin));
    }
    let mut out = Vec::new();
    for f in files {
        if f == "-" {
            out.extend_from_slice(stdin);
            stdin.settle();
        } else {
            let p = resolve_path(cwd, f);
            match fs::read(&p) {
                Ok(b) => out.extend_from_slice(&b),
                Err(e) => {
                    let _ = writeln!(stderr, "{cmd}: {f}: {}", if Path::new(&p).is_dir() { "Is a directory".into() } else { reason(&e) });
                    return Err(1);
                }
            }
        }
    }
    Ok(Cow::Owned(out))
}

/// Where `configure` scripts look, by `CONFIG_SITE`, for what is said of a system: which it is, as
/// their `config.guess` does not know this one.
pub const CONFIG_SITE: &str = "/etc/config.site";

/// The text of a file that every script finds, though no drive has it.
pub fn system_text(abs: &str) -> Option<&'static str> {
    (abs == CONFIG_SITE).then_some(include_str!("../../chronolog-pkg-build/src/cc/config.site"))
}

pub fn read_virtual_file(abs: &str, cwd: &str, env: &BTreeMap<String, String>, identity: &ProcessIdentity) -> Option<Vec<u8>> {
    match abs {
        CONFIG_SITE => system_text(abs).map(Into::into),
        "/etc/passwd" => {
            let mut out = String::from("root:x:0:0:root:/root:/bin/sh\n");
            for (user, uid) in list_users(identity) {
                out.push_str(&format!("{user}:x:{uid}:1000:{user}:/mnt/home/{user}:/bin/sh\n"));
            }
            Some(out.into_bytes())
        }
        "/etc/group" => {
            let members = list_users(identity).into_iter().map(|(user, _)| user).collect::<Vec<_>>();
            Some(format!("wheel:x:10:root\nusers:x:1000:{}\n", members.join(",")).into_bytes())
        }
        "/proc/self/uid" => Some(format!("{}\n", identity.uid).into_bytes()),
        "/proc/self/user" => Some(format!("{}\n", identity.user).into_bytes()),
        "/proc/self/cwd" => Some(format!("{cwd}\n").into_bytes()),
        "/proc/self/env" => {
            let mut out = String::new();
            for (k, v) in env {
                out.push_str(&format!("{k}={v}\n"));
            }
            Some(out.into_bytes())
        }
        "/proc/users" => {
            let users = list_users(identity).into_iter().map(|(user, uid)| serde_json::json!({"user": user, "uid": uid})).collect::<Vec<_>>();
            Some(format!("{}\n", serde_json::json!(users)).into_bytes())
        }
        "/proc/procs" => {
            let listed = env.get("CHRONOLOG_OS_TOPIC").and_then(|os| crate::processes::list(os, env).ok()).unwrap_or_else(|| serde_json::json!([]));
            Some(format!("{}\n", serde_json::to_string_pretty(&listed).unwrap_or_default()).into_bytes())
        }
        _ if abs.starts_with("/srv/") => {
            let rest = &abs[5..];
            if rest.is_empty() {
                return None;
            }
            let (topic, query) = if let Some(t) = rest.strip_suffix("/describe") {
                (t, serde_json::json!({ "query": "describe", "arguments": {} }))
            } else {
                (rest, serde_json::Value::Null)
            };
            let val = chronolog_proc_sdk::query_topic(topic, &query).ok()?;
            Some(format!("{}\n", serde_json::to_string_pretty(&val).unwrap_or_default()).into_bytes())
        }
        _ => None,
    }
}

/// The options and operands of a builtin; writes what it does not support.
pub struct Given<'a> {
    found: Vec<(char, &'a str)>,
    pub names: Vec<String>,
}

impl<'a> Given<'a> {
    /// `flags` are the letters that stand alone, `values` those that take a value.
    pub fn read(cmd: &str, args: &'a [String], flags: &str, values: &str, stderr: &mut Vec<u8>) -> Option<Self> {
        match crate::text::options(args, flags, values) {
            Ok((found, names)) => Some(Given { found, names }),
            Err(e) => {
                let _ = writeln!(stderr, "{cmd}: {e}");
                None
            }
        }
    }

    pub fn has(&self, flag: char) -> bool {
        self.found.iter().any(|(c, _)| *c == flag)
    }

    /// The options with their values, as given.
    pub fn all(&self) -> impl Iterator<Item = (char, &'a str)> + '_ {
        self.found.iter().copied()
    }

    pub fn value(&self, flag: char) -> Option<&'a str> {
        self.found.iter().rev().find(|(c, _)| *c == flag).map(|(_, v)| *v)
    }
}

/// Why it failed, in the words other systems use.
pub fn reason(e: &std::io::Error) -> String {
    let text = e.to_string();
    text.split(" (os error").next().unwrap_or(&text).to_string()
}

fn cmd_cat(args: &[String], cwd: &str, env: &BTreeMap<String, String>, identity: &ProcessIdentity, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(mut given) = Given::read("cat", args, "nubsvetAET", "", stderr) else { return 1 };
    let mut rc = 0;
    let mut read = Vec::new();
    if given.names.is_empty() { given.names.push("-".into()); }
    let changes = "nbsvetAET".chars().any(|flag| given.has(flag));
    // An input that is still coming goes out piece by piece, after what is named before it
    let any_live = given.names.iter().any(|f| {
        if f == "-" { return stdin.live(); }
        let p = resolve_path(cwd, f);
        matches!(fs::open_fd_input(&p), Some(Ok(ref inp)) if inp.live())
    });
    if any_live {
        let mut shown = Shown::default();
        for f in &given.names {
            let p = if f == "-" { None } else { Some(resolve_path(cwd, f)) };
            let fd_res = p.as_deref().and_then(fs::open_fd_input);
            if let Some(Err(e)) = fd_res {
                let _ = writeln!(stderr, "cat: {f}: {}", reason(&e));
                rc = 1;
                continue;
            }
            let stream_in: Option<&Input> = if f == "-" {
                Some(stdin)
            } else if let Some(Ok(ref inp)) = fd_res {
                Some(inp)
            } else {
                None
            };
            if let Some(inp) = stream_in {
                if !changes {
                    crate::stream::pieces(inp, stdout, &mut |piece, stdout| {
                        stdout.extend_from_slice(piece);
                        None
                    });
                } else {
                    crate::stream::lines(inp, b'\n', stdout, &mut |data, stdout| {
                        shown.show(&given, data, stdout);
                        None
                    });
                }
                inp.settle();
            } else {
                let p = p.as_deref().unwrap_or("");
                match read_virtual_file(p, cwd, env, identity).map_or_else(|| fs::read(p), Ok) {
                    Ok(data) if changes => shown.show(&given, &data, stdout),
                    Ok(mut data) => stdout.append(&mut data),
                    Err(e) => {
                        let _ = writeln!(stderr, "cat: {f}: {}", if Path::new(p).is_dir() { "Is a directory".into() } else { reason(&e) });
                        rc = 1;
                    }
                }
            }
        }
        return rc;
    }
    let out = if changes { &mut read } else { &mut *stdout };
    for f in &given.names {
        if f == "-" {
            out.extend_from_slice(stdin);
            stdin.settle();
            continue;
        }
        let p = resolve_path(cwd, f);
        if let Some(v) = read_virtual_file(&p, cwd, env, identity) {
            out.extend_from_slice(&v);
            continue;
        }
        if let Some(res) = fs::open_fd_input(&p) {
            match res {
                Ok(inp) => {
                    out.extend_from_slice(&inp);
                    inp.settle();
                }
                Err(e) => {
                    let _ = writeln!(stderr, "cat: {f}: {}", reason(&e));
                    rc = 1;
                }
            }
            continue;
        }
        if out.is_empty() {
            match fs::read(&p) {
                Ok(b) => *out = b,
                Err(_) if Path::new(&p).is_dir() => {
                    let _ = writeln!(stderr, "cat: {f}: Is a directory");
                    rc = 1;
                }
                Err(e) => {
                    let _ = writeln!(stderr, "cat: {f}: {}", reason(&e));
                    rc = 1;
                }
            }
        } else {
            match fs::File::open(&p).and_then(|mut file| file.read_to_end(out)) {
                Ok(_) => {}
                Err(_) if Path::new(&p).is_dir() => {
                    let _ = writeln!(stderr, "cat: {f}: Is a directory");
                    rc = 1;
                }
                Err(e) => {
                    let _ = writeln!(stderr, "cat: {f}: {}", reason(&e));
                    rc = 1;
                }
            }
        }
    }
    if changes { Shown::default().show(&given, &read, stdout); }
    rc
}

/// What `cat` is asked to add to its input: numbers, and signs for what is not seen.
#[derive(Default)]
struct Shown {
    number: usize,
    /// The line before was empty.
    empty: bool,
}

impl Shown {
    fn show(&mut self, given: &Given, data: &[u8], stdout: &mut Vec<u8>) {
        let any = |flags: &str| flags.chars().any(|flag| given.has(flag));
        let (signs, ends, tabs) = (any("vAet"), any("EAe"), any("TAt"));
        for line in data.split_inclusive(|b| *b == b'\n') {
            let blank = line == b"\n";
            if blank && self.empty && given.has('s') { continue; }
            self.empty = blank;
            if given.has('b') && !blank || given.has('n') && !given.has('b') {
                self.number += 1;
                let _ = write!(stdout, "{:6}\t", self.number);
            }
            for &b in line {
                match b {
                    b'\n' => stdout.extend_from_slice(if ends { b"$\n" } else { b"\n" }),
                    b'\t' => stdout.extend_from_slice(if tabs { b"^I" } else { b"\t" }),
                    _ if !signs => stdout.push(b),
                    _ => {
                        let low = b & 0x7f;
                        if b >= 0x80 { stdout.extend_from_slice(b"M-"); }
                        match low { 0..=31 => stdout.extend([b'^', low + 64]), 127 => stdout.extend_from_slice(b"^?"), _ => stdout.push(low) }
                    }
                }
            }
        }
    }
}

/// `1.5K`: rounded up, with one digit after the point below ten.
fn human(size: u64) -> String {
    if size < 1024 { return size.to_string(); }
    let (mut unit, mut n) = (0, size as f64);
    while n >= 1024.0 && unit < 6 {
        n /= 1024.0;
        unit += 1;
    }
    let tenths = (n * 10.0).ceil() / 10.0;
    let text = if tenths < 10.0 { format!("{tenths:.1}") } else { format!("{:.0}", n.ceil()) };
    format!("{text}{}", ["", "K", "M", "G", "T", "P", "E"][unit])
}

pub fn seconds(meta: &fs::Metadata) -> std::time::Duration {
    meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).unwrap_or_default()
}

/// `name` as `ls -Q` shows it: a C string.
fn in_quotes(name: &str) -> String {
    let mut out = String::from('"');
    for c in name.chars() {
        match c {
            '"' | '\\' => out.extend(['\\', c]),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            c if c.is_ascii_control() => out.push_str(&format!("\\{:03o}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A name as GNU `ls` writes it at a terminal: as a shell reads it back.
fn shell_quoted(name: &str) -> String {
    let special = name.chars().any(|c| c.is_control() || " '\"$`\\!*?[=^|&;()<>".contains(c));
    if !special && !name.starts_with(['#', '~']) && name != "{" && name != "}" { return name.into(); }
    if name.contains('\'') && !name.chars().any(|c| c.is_control() || "\"$`\\".contains(c)) { return format!("\"{name}\""); }
    let mut out = String::from("'");
    // Inside `$'...'`, where control characters are written
    let mut escaping = false;
    for c in name.chars() {
        if c.is_control() {
            if !std::mem::replace(&mut escaping, true) { out += "'$'"; }
            match c {
                '\x07' => out += "\\a",
                '\x08' => out += "\\b",
                '\x0c' => out += "\\f",
                '\n' => out += "\\n",
                '\r' => out += "\\r",
                '\t' => out += "\\t",
                '\x0b' => out += "\\v",
                c => out += &format!("\\{:03o}", c as u32),
            }
            continue;
        }
        if std::mem::take(&mut escaping) { out += "''"; }
        if c == '\'' { out += "'\\''"; } else { out.push(c); }
    }
    out.push('\'');
    out
}

/// The entries of `ls`, down the columns or `across`, in as many columns as take less than `width`.
fn in_columns(cells: &[(String, usize)], width: usize, across: bool, tab: usize, out: &mut Vec<u8>) {
    let count = cells.len();
    // The narrowest entry takes three columns
    let most = (width / 3).max(1).min(count);
    let fits = |columns: usize| {
        let rows = count.div_ceil(columns);
        let mut widths = vec![0; columns];
        for (at, (_, long)) in cells.iter().enumerate() {
            let column = if across { at % columns } else { at / rows };
            widths[column] = widths[column].max(long + if column + 1 == columns { 0 } else { 2 });
        }
        (widths.iter().sum::<usize>() < width).then_some((rows, widths))
    };
    let (rows, widths) = (2..=most).rev().find_map(fits).unwrap_or_else(|| (count, vec![0]));
    let columns = widths.len();
    for row in 0..rows {
        let (mut at, mut column, mut index) = (0, 0, if across { row * columns } else { row });
        while index < count {
            let (text, long) = &cells[index];
            out.extend_from_slice(text.as_bytes());
            index += if across { 1 } else { rows };
            column += 1;
            if column >= columns || index >= count { break; }
            // To the next column, by tabs where they get there
            let (mut from, to) = (at + long, at + widths[column - 1]);
            while from < to {
                if tab != 0 && to / tab > (from + 1) / tab {
                    out.push(b'\t');
                    from += tab - from % tab;
                } else {
                    out.push(b' ');
                    from += 1;
                }
            }
            at = to;
        }
        out.push(b'\n');
    }
}

/// What `ls --color` paints names with: its defaults, and what LS_COLORS says instead.
struct Colors<'a> {
    kinds: [&'a str; 4],
    endings: Vec<(&'a str, &'a str)>,
}

impl<'a> Colors<'a> {
    fn of(set: &'a str) -> Self {
        let mut colors = Self { kinds: ["01;34", "01;36", "40;33", "01;32"], endings: Vec::new() };
        for (key, value) in set.split(':').filter_map(|entry| entry.split_once('=')) {
            if let Some(at) = ["di", "ln", "pi", "ex"].iter().position(|k| *k == key) { colors.kinds[at] = value; }
            if let Some(ending) = key.strip_prefix('*') { colors.endings.push((ending, value)); }
        }
        colors
    }

    fn code(&self, name: &str, directory: bool, link: bool, fifo: bool, runs: bool) -> Option<&'a str> {
        let [directories, links, fifos, programs] = self.kinds;
        let code = if link { links } else if directory { directories } else if fifo { fifos } else if runs { programs }
            else { self.endings.iter().rev().find(|(ending, _)| name.ends_with(ending))?.1 };
        (!code.is_empty() && code != "0").then_some(code)
    }
}

fn cmd_ls(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    use std::fmt::Write as _;
    let Some(given) = Given::read("ls", args, "aAldtSrRFph1iLmQskgoUCxN\x01", "wT\x02", stderr) else { return 2 };
    // -g and -o are -l without the owner or the group
    let has = |flag: char| given.has(flag) || flag == 'l' && (given.has('g') || given.has('o'));
    let mut names = given.names.clone();
    if names.is_empty() { names.push(".".into()); }
    let terminal = crate::support::terminal();
    // The last of -C, -x, -m, -1 and -l says how, except that -1 leaves -l as it is
    let mut format = if terminal.is_some() { 'C' } else { '1' };
    for (flag, _) in given.all() {
        let flag = if matches!(flag, 'g' | 'o') { 'l' } else { flag };
        if matches!(flag, 'C' | 'x' | 'm' | 'l') || flag == '1' && format != 'l' { format = flag; }
    }
    let long_fmt = format == 'l';
    let number = |flag: char| given.value(flag).and_then(|v| v.parse::<usize>().ok());
    // -w, else the terminal's, else COLUMNS; 0 is no end
    let width = number('w').or(terminal.filter(|&w| w > 0)).or_else(|| env.get("COLUMNS").and_then(|v| v.parse().ok())).unwrap_or(80);
    let width = if width == 0 { usize::MAX } else { width };
    let tab = number('T').or_else(|| env.get("TABSIZE").and_then(|v| v.parse().ok())).unwrap_or(8);
    // The last `--color` counts; alone it means always
    let color = given.all().filter(|(flag, _)| matches!(flag, '\x01' | '\x02')).last().is_some_and(|(flag, when)| {
        flag == '\x01' || matches!(when, "always" | "yes" | "force") || matches!(when, "auto" | "tty" | "if-tty") && terminal.is_some()
    });
    let needs_meta = long_fmt || has('F') || has('p') || has('t') || has('S') || has('s') || has('R') || color;
    let colors = color.then(|| Colors::of(env.get("LS_COLORS").map_or("", String::as_str)));
    // At a terminal a name that a shell would read as something else is quoted
    let quoting = terminal.is_some() && !given.has('N') && !given.has('Q');
    let mut colored = false;
    let zone = long_fmt.then(|| Zone::of(env));
    type Entry = (String, String, Option<fs::Metadata>);
    let sort = |items: &mut Vec<Entry>| {
        if has('U') { return; }
        items.sort_by(|a, b| a.0.cmp(&b.0));
        if has('t') { items.sort_by_key(|i| std::cmp::Reverse(i.2.as_ref().and_then(|m| m.modified().ok()))); }
        if has('S') { items.sort_by_key(|i| std::cmp::Reverse(i.2.as_ref().map_or(0, |meta| crate::links::size(meta, &i.1)))); }
        if has('r') { items.reverse(); }
    };
    let now = if long_fmt {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
    } else {
        0
    };
    let mut show = |items: &[Entry], total: bool, stdout: &mut Vec<u8>| {
        let commas = format == 'm';
        // Fast path for plain `ls` / `ls -a` / `ls -A` / `ls -1` / `ls -r` / `ls -U`
        if format == '1' && !quoting && colors.is_none() && !has('i') && !has('s') && !has('Q') && !has('F') && !has('p') {
            for (name, _, _) in items {
                stdout.extend_from_slice(name.as_bytes());
                stdout.push(b'\n');
            }
            return;
        }
        let modes = if long_fmt || has('F') || colors.is_some() { access::modes(&items.iter().map(|i| i.1.clone()).collect::<Vec<_>>()) } else { Vec::new() };
        let size = |meta: &fs::Metadata, path: &str| {
            let bytes = crate::links::size(meta, path);
            if has('h') { human(bytes) } else { bytes.to_string() }
        };
        let size_width = if long_fmt { items.iter().filter_map(|i| i.2.as_ref().map(|m| size(m, &i.1).len())).max().unwrap_or(0) } else { 0 };
        let blocks = |meta: &fs::Metadata| if has('h') { human(meta.len().div_ceil(512) * 512) } else { meta.len().div_ceil(1024).to_string() };
        let room = if has('s') && !commas { items.iter().filter_map(|i| i.2.as_ref()).map(|m| blocks(m).len()).max().unwrap_or(0) } else { 0 };
        let owner = match (given.has('g'), given.has('o')) { (true, true) => "", (false, false) => "chronolog chronolog ", _ => "chronolog " };
        let mut column = 0;
        // Where one name is quoted, the others stand one column in, to line up with it
        let padded = quoting && !commas && format != '1' && items.iter().any(|(name, _, _)| shell_quoted(name) != *name);
        let inode = |path: &str| crate::links::identity(&access::real_path(path).filter(|_| has('L')).unwrap_or_else(|| path.to_string())).map_or("?".into(), |(_, number)| number.to_string());
        let inodes = if has('i') && !commas { items.iter().map(|i| inode(&i.1).len()).max().unwrap_or(0) } else { 0 };
        // The entries of a layout in columns, each with the room it takes
        let mut cells: Vec<(String, usize)> = Vec::new();
        if (long_fmt || has('s')) && total {
            let halves: u64 = items.iter().filter_map(|i| i.2.as_ref()).map(|m| m.len().div_ceil(512)).sum();
            let _ = writeln!(stdout, "total {}", if has('h') { human(halves * 512) } else { halves.div_ceil(2).to_string() });
        }
        for (i, (name, path, meta)) in items.iter().enumerate() {
            let is_dir = meta.as_ref().is_some_and(fs::Metadata::is_dir);
            let link = if (long_fmt || has('F') || colors.is_some()) && !(has('L') && Path::new(path).exists()) { fs::read_link(path).ok() } else { None };
            let mode = if link.is_some() { 0o777 } else { modes.get(i).copied().flatten().unwrap_or(if is_dir { 0o755 } else { 0o644 }) };
            let is_fifo = link.is_none() && meta.as_ref().is_some_and(|meta| access::is_fifo(meta, path));
            let mark = if link.is_some() { if has('F') && !long_fmt { "@" } else { "" } } else if is_dir && (has('F') || has('p')) { "/" } else if has('F') && is_fifo { "|" } else if has('F') && mode & 0o111 != 0 { "*" } else { "" };
            let mut line = String::new();
            if has('i') { let _ = write!(line, "{:>inodes$} ", inode(path)); }
            if has('s') {
                if let Some(meta) = meta.as_ref() {
                    let _ = if commas { write!(line, "{} ", blocks(meta)) } else { write!(line, "{:>room$} ", blocks(meta)) };
                }
            }
            let quoted = |name: &str| if has('Q') { in_quotes(name) } else if quoting { shell_quoted(name) } else { name.to_string() };
            let bare = quoted(name);
            let pad = if padded && bare == *name { " " } else { "" };
            let color = colors.as_ref().and_then(|colors| colors.code(&bare, is_dir, link.is_some(), is_fifo, mode & 0o111 != 0));
            let mut painted = bare.clone();
            if let Some(code) = color {
                // Once, before the first
                let reset = if std::mem::replace(&mut colored, true) { "" } else { "\x1b[0m" };
                painted = format!("{reset}\x1b[{code}m{bare}\x1b[0m");
            }
            let name = format!("{pad}{painted}");
            // What the name, its mark and what stands before them take on the screen
            let long = line.len() + pad.len() + bare.chars().map(crate::editor::width).sum::<usize>() + mark.len();
            if long_fmt {
                let meta = meta.as_ref().expect("metadata loaded for -l");
                let kind = if link.is_some() { 'l' } else if meta.is_dir() { 'd' } else if is_fifo { 'p' } else { '-' };
                let leads = link.map(|to| format!(" -> {}", quoted(&to.to_string_lossy()))).unwrap_or_default();
                let at = seconds(meta).as_secs() as i64;
                // Half a year back the year says more than the hour
                let format = if at > now - 15_778_476 && at <= now { "%b %e %R" } else { "%b %e  %Y" };
                let _ = writeln!(stdout, "{line}{kind}{} 1 {owner}{:>size_width$} {} {name}{mark}{leads}", mode_text(mode), size(meta, path), crate::text::date_text(format, at, 0, zone.as_ref().expect("zone loaded for -l")));
            } else if commas {
                let _ = write!(line, "{name}{mark}");
                // A line holds less than the width
                if i > 0 {
                    let fits = column + long + 2 < width;
                    let _ = write!(stdout, "{}", if fits { ", " } else { ",\n" });
                    column = if fits { column + 2 } else { 0 };
                }
                column += long;
                let _ = write!(stdout, "{line}");
            } else if format == '1' {
                let _ = writeln!(stdout, "{line}{name}{mark}");
            } else {
                cells.push((format!("{line}{name}{mark}"), long));
            }
        }
        if !cells.is_empty() { in_columns(&cells, width, format == 'x', tab, stdout); }
        if commas && !items.is_empty() { let _ = writeln!(stdout); }
    };
    let mut rc = 0;
    let (mut files, mut dirs) = (Vec::new(), Vec::new());
    let several = names.len() > 1;
    for name in names {
        let path = resolve_path(cwd, &name);
        // With -l a link is shown, not what it leads to
        let meta = if (long_fmt || has('d')) && !has('L') { fs::symlink_metadata(&path) } else { fs::metadata(&path).or_else(|_| fs::symlink_metadata(&path)) };
        match meta {
            Ok(meta) if meta.is_dir() && !has('d') => dirs.push((name, path, Some(meta))),
            Ok(meta) => files.push((name, path, Some(meta))),
            Err(_) => {
                let _ = writeln!(stderr, "ls: cannot access '{name}': No such file or directory");
                rc = 2;
            }
        }
    }
    sort(&mut files);
    sort(&mut dirs);
    show(&files, false, stdout);
    let mut first = files.is_empty();
    let mut next = 0;
    while next < dirs.len() {
        let (name, path, own) = dirs[next].clone();
        next += 1;
        if several || has('R') {
            if !std::mem::take(&mut first) { let _ = writeln!(stdout); }
            let _ = writeln!(stdout, "{}:", if quoting { shell_quoted(&name) } else { name.clone() });
        }
        let Ok(entries) = fs::read_dir(&path) else {
            let _ = writeln!(stderr, "ls: cannot open directory '{name}'");
            rc = 2;
            continue;
        };
        let mut items = Vec::new();
        let base = path.trim_end_matches('/');
        if has('a') {
            let above = base.rsplit_once('/').map_or("/", |(dir, _)| if dir.is_empty() { "/" } else { dir }).to_string();
            let above_meta = if needs_meta { fs::metadata(&above).ok().or_else(|| own.clone()) } else { None };
            items.extend([(".".to_string(), path.clone(), own), ("..".to_string(), above, above_meta)]);
        }
        for entry in entries.flatten() {
            let child = entry.file_name().to_string_lossy().into_owned();
            if child.starts_with('.') && !has('a') && !has('A') { continue; }
            if !needs_meta && !has('i') {
                items.push((child, String::new(), None));
                continue;
            }
            let at = format!("{base}/{child}");
            // A link that leads nowhere is still an entry
            let meta = if needs_meta {
                let Ok(meta) = (if long_fmt && !has('L') { fs::symlink_metadata(&at) } else { fs::metadata(&at).or_else(|_| fs::symlink_metadata(&at)) }) else { continue };
                Some(meta)
            } else {
                None
            };
            items.push((child, at, meta));
        }
        sort(&mut items);
        show(&items, true, stdout);
        if has('R') {
            let below = items.into_iter().filter(|(child, at, _)| child != "." && child != ".." && fs::symlink_metadata(at).is_ok_and(|m| m.is_dir()));
            dirs.splice(next..next, below.map(|(child, at, meta)| (format!("{}/{child}", name.trim_end_matches('/')), at, meta)));
        }
    }
    rc
}

fn cmd_mkdir(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("mkdir", args, "pv", "m", stderr) else { return 1 };
    let mode = match given.value('m').map(|spec| (spec, new_mode(spec, 0o777, true))) {
        Some((spec, None)) => {
            let _ = writeln!(stderr, "mkdir: invalid mode '{spec}'");
            return 1;
        }
        found => found.and_then(|(_, mode)| mode),
    };
    if given.names.is_empty() {
        let _ = writeln!(stderr, "mkdir: missing operand");
        return 1;
    }
    let mut rc = 0;
    for d in &given.names {
        let abs = resolve_path(cwd, d);
        // With -p, every directory on the way
        let mut missing: Vec<&str> = Vec::new();
        if given.has('p') {
            let mut shown = d.trim_end_matches('/');
            while !shown.is_empty() && !Path::new(&resolve_path(cwd, shown)).exists() {
                missing.push(shown);
                shown = shown.rsplit_once('/').map_or("", |(dir, _)| dir.trim_end_matches('/'));
            }
        } else {
            missing.push(d);
        }
        let made = if given.has('p') { fs::create_dir_all(&abs) } else { fs::create_dir(&abs) };
        match made {
            Ok(()) => {
                if given.has('v') {
                    for name in missing.iter().rev() { let _ = writeln!(stdout, "mkdir: created directory '{name}'"); }
                }
                if let Some(mode) = mode.filter(|_| !missing.is_empty()) {
                    if let Err(e) = access::set_mode(&abs, mode) {
                        let _ = writeln!(stderr, "mkdir: cannot set permissions of '{d}': {e}");
                        rc = 1;
                    }
                }
            }
            Err(e) => {
                let _ = writeln!(stderr, "mkdir: cannot create directory '{d}': {}", reason(&e));
                rc = 1;
            }
        }
    }
    rc
}

fn remove_recursive(path: &str) -> std::io::Result<()> {
    remove_shown(path, path, &mut None)
}

/// Remove `path` with all below it, telling each as `rm -v` does.
fn remove_shown(path: &str, name: &str, told: &mut Option<&mut Vec<u8>>) -> std::io::Result<()> {
    // A link goes, not what it leads to
    let is_dir = fs::symlink_metadata(path)?.is_dir();
    if is_dir {
        for entry in fs::read_dir(path)? {
            let child = entry?.file_name().to_string_lossy().into_owned();
            let below = |base: &str| format!("{}/{child}", base.trim_end_matches('/'));
            remove_shown(&below(path), &below(name), told)?;
        }
        fs::remove_dir(path)?;
    } else {
        fs::remove_file(path)?;
    }
    if let Some(out) = told { let _ = writeln!(out, "removed {}'{name}'", if is_dir { "directory " } else { "" }); }
    Ok(())
}

fn cmd_rm(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("rm", args, "rRfdv", "", stderr) else { return 1 };
    let (recursive, force) = (given.has('r') || given.has('R'), given.has('f'));
    if given.names.is_empty() && !force {
        let _ = writeln!(stderr, "rm: missing operand");
        return 1;
    }
    let mut told = given.has('v').then_some(stdout);
    let mut rc = 0;
    for t in &given.names {
        let abs = resolve_path(cwd, t);
        let is_dir = fs::symlink_metadata(&abs).is_ok_and(|m| m.is_dir());
        if is_dir && !recursive && !given.has('d') {
            let _ = writeln!(stderr, "rm: cannot remove '{t}': Is a directory");
            rc = 1;
            continue;
        }
        let removed = if is_dir && !recursive {
            fs::remove_dir(&abs).map(|()| if let Some(out) = &mut told { let _ = writeln!(out, "removed directory '{t}'"); })
        } else {
            remove_shown(&abs, t, &mut told)
        };
        if let Err(e) = removed {
            if !force || e.kind() != std::io::ErrorKind::NotFound {
                let _ = writeln!(stderr, "rm: cannot remove '{t}': {}", reason(&e));
                rc = 1;
            }
        }
    }
    rc
}

fn cmd_rmdir(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("rmdir", args, "pvI", "", stderr) else { return 1 };
    let mut rc = 0;
    for a in &given.names {
        let mut name = a.trim_end_matches('/');
        while !name.is_empty() {
            if given.has('v') { let _ = writeln!(stdout, "rmdir: removing directory, '{name}'"); }
            let path = resolve_path(cwd, name);
            if let Err(e) = fs::remove_dir(&path) {
                if given.has('I') && fs::read_dir(&path).is_ok_and(|mut entries| entries.next().is_some()) { break; }
                let _ = writeln!(stderr, "rmdir: failed to remove '{name}': {}", reason(&e));
                rc = 1;
                break;
            }
            name = if given.has('p') { name.rsplit_once('/').map_or("", |(dir, _)| dir) } else { "" };
        }
    }
    rc
}

/// `touch [-c] [-r file | -d time] file...`: a file has one time here, so -a and -m are the same.
fn cmd_touch(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("touch", args, "camh", "rdt", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "touch: {message}");
        1
    };
    let time = if let Some(file) = given.value('r') {
        match fs::metadata(resolve_path(cwd, file)).and_then(|m| m.modified()) {
            Ok(time) => time,
            Err(e) => return fail(format!("failed to get attributes of '{file}': {}", reason(&e))),
        }
    } else if let Some(text) = given.value('d') {
        match crate::text::time_of(text, &Zone::of(env)) {
            Some(time) => time,
            None => return fail(unsupported(format!("invalid date format '{text}'"))),
        }
    } else if let Some(stamp) = given.value('t') {
        // [[CC]YY]MMDDhhmm[.ss]
        let (digits, seconds) = stamp.split_once('.').unwrap_or((stamp, "00"));
        let year = match digits.len() {
            8 => crate::text::date_text("%Y", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64, 0, &Zone::of(env)),
            10 => format!("{}{}", if digits < "69" { 20 } else { 19 }, digits.get(..2).unwrap_or_default()),
            _ => digits.get(..digits.len().saturating_sub(8)).unwrap_or_default().into(),
        };
        let rest = digits.get(digits.len().saturating_sub(8)..).unwrap_or_default();
        let whole = rest.len() == 8 && year.len() == 4 && digits.bytes().chain(seconds.bytes()).all(|b| b.is_ascii_digit());
        let text = whole.then(|| format!("{year}-{}-{} {}:{}:{seconds}", &rest[..2], &rest[2..4], &rest[4..6], &rest[6..]));
        match text.and_then(|text| crate::text::time_of(&text, &Zone::of(env))) {
            Some(time) => time,
            None => return fail(format!("invalid date format '{stamp}'")),
        }
    } else {
        std::time::SystemTime::now()
    };
    let mut rc = 0;
    for a in &given.names {
        let abs = resolve_path(cwd, a);
        let new = !Path::new(&abs).exists();
        if new && given.has('c') { continue; }
        let made = if new { fs::write(&abs, b"") } else { Ok(()) };
        // A new file has the time it is made at
        let set = |()| if new && given.value('r').or(given.value('d')).or(given.value('t')).is_none() { Ok(()) } else { links::set_time(&abs, time) };
        if let Err(e) = made.and_then(set) { rc = fail(format!("cannot touch '{a}': {}", reason(&e))); }
    }
    rc
}

/// What `cp` does besides copying the bytes.
#[derive(Clone, Copy, Default)]
struct Copying {
    /// What is there already stays as it is.
    keep: bool,
    /// But for what is older.
    newer: bool,
    /// A link is copied as one.
    links: bool,
    /// A FIFO is made anew. Otherwise what comes through it is copied.
    fifos: bool,
    times: bool,
    /// All of a file's mode, not only that it is executable.
    modes: bool,
}

/// Copy `src` with all below it. Each file whose mode may matter is added to `done`.
fn copy_recursive(src: &str, dst: &str, how: Copying, done: &mut Vec<access::Copied>) -> std::io::Result<()> {
    let md = if how.links { fs::symlink_metadata(src)? } else { fs::metadata(src)? };
    if md.is_symlink() {
        return if how.keep && links::is_there(dst) { Ok(()) } else { links::copy_link(src, dst) };
    }
    let new = !Path::new(dst).exists();
    if md.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            copy_recursive(&format!("{src}/{name}"), &format!("{dst}/{name}"), how, done)?;
        }
        if new || how.modes { done.push(access::Copied { from: src.into(), to: dst.into(), new }); }
    } else if how.keep && !new || how.newer && fs::metadata(dst).and_then(|there| there.modified()).is_ok_and(|there| md.modified().is_ok_and(|time| time <= there)) {
        return Ok(());
    } else if how.fifos && access::is_fifo(&md, src) {
        // A new one, as the content of a FIFO is what another program writes
        if links::is_there(dst) { fs::remove_file(dst)?; }
        access::make_fifo(dst, fs::masked(access::modes(&[src.into()])[0].unwrap_or(0o666)))?;
    } else {
        let data = fs::read(src)?;
        fs::write(dst, &data)?;
        if new || how.modes || access::looks_executable(&data) { done.push(access::Copied { from: src.into(), to: dst.into(), new }); }
    }
    if how.times { links::set_time(dst, md.modified()?)?; }
    Ok(())
}

/// A copy, which is executable when that is.
fn copy_file(src: &str, dst: &str) -> std::io::Result<()> {
    let mut done = Vec::new();
    copy_recursive(src, dst, Copying::default(), &mut done)?;
    let _ = access::copied(&done, false);
    Ok(())
}

/// Where `cp`, `mv` and `ln` put each source, with the names they show: into the directory that
/// `-t` or the last operand names, or at that operand.
pub fn destinations(cmd: &str, given: &Given, cwd: &str, stderr: &mut Vec<u8>) -> Option<Vec<(String, String)>> {
    let mut names = given.names.clone();
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "{cmd}: {message}");
        None
    };
    let to = match given.value('t') {
        Some(dir) => dir.to_string(),
        None if names.is_empty() => return fail("missing file operand".into()),
        None if names.len() == 1 && cmd == "ln" => ".".into(),
        None if names.len() == 1 => return fail(format!("missing destination file operand after '{}'", names[0])),
        None => names.pop().unwrap_or_default(),
    };
    let is_dir = !given.has('T') && Path::new(&resolve_path(cwd, &to)).is_dir();
    if !is_dir && (names.len() > 1 || given.value('t').is_some()) { return fail(format!("target '{to}' is not a directory")); }
    Some(names.into_iter().map(|from| {
        // `cp -r a/. b` copies what is in `a`
        let inside = from == "." || from.ends_with("/.");
        let base = from.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
        let at = if is_dir && !inside { format!("{}/{base}", to.trim_end_matches('/')) } else { to.clone() };
        (from, at)
    }).collect())
}

fn cmd_cp(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("cp", args, "rRafpnvTdPLHuK", "tM", stderr) else { return 1 };
    let recursive = given.has('r') || given.has('R') || given.has('a');
    // `--preserve=list`; the rest of what a list may name does not exist here
    let kept = |what: &str| given.has('a') || given.has('p') || given.value('M').is_some_and(|list| list.split(',').any(|part| part == what || part == "all"));
    let how = Copying {
        keep: given.has('n'),
        newer: given.has('u'),
        links: !given.has('L') && (recursive || given.has('d') || given.has('P')),
        fifos: recursive,
        times: kept("timestamps"),
        modes: kept("mode"),
    };
    let mut done = Vec::new();
    let Some(pairs) = destinations("cp", &given, cwd, stderr) else { return 1 };
    let mut rc = 0;
    for (from, mut to) in pairs {
        if given.has('K') {
            // --parents: with the directories its name has
            let target = given.value('t').or(given.names.last().map(String::as_str)).unwrap_or(".");
            to = format!("{}/{}", target.trim_end_matches('/'), from.trim_start_matches('/'));
            if let Some((above, _)) = resolve_path(cwd, &to).rsplit_once('/') { let _ = fs::create_dir_all(above); }
        }
        let (src, dst) = (resolve_path(cwd, &from), resolve_path(cwd, &to));
        let mut fail = |message: String| {
            let _ = writeln!(stderr, "cp: {message}");
            rc = 1;
        };
        let of_link = how.links && !given.has('H');
        let Ok(meta) = (if of_link { fs::symlink_metadata(&src) } else { fs::metadata(&src) }) else {
            fail(format!("cannot stat '{from}': No such file or directory"));
            continue;
        };
        if meta.is_dir() && !recursive {
            fail(format!("-r not specified; omitting directory '{from}'"));
            continue;
        }
        if src == dst && !meta.is_dir() {
            fail(format!("'{from}' and '{to}' are the same file"));
            continue;
        }
        if meta.is_dir() && format!("{dst}/").starts_with(&format!("{}/", src.trim_end_matches('/'))) {
            fail(format!("cannot copy a directory, '{from}', into itself, '{to}'"));
            continue;
        }
        if given.has('n') && Path::new(&dst).exists() && !meta.is_dir() { continue; }
        // -H: what the command itself names is followed
        let src = if of_link { src } else { links::resolved(&src).unwrap_or(src) };
        if let Err(e) = copy_recursive(&src, &dst, how, &mut done) {
            fail(format!("cannot copy '{from}' to '{to}': {}", reason(&e)));
        } else if given.has('v') {
            let _ = writeln!(stdout, "'{from}' -> '{to}'");
        }
    }
    // Where modes cannot be changed the files are still copied
    let _ = access::copied(&done, how.modes);
    rc
}

fn cmd_mv(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("mv", args, "fnvT", "t", stderr) else { return 1 };
    let Some(pairs) = destinations("mv", &given, cwd, stderr) else { return 1 };
    let mut copied = Vec::new();
    let mut rc = 0;
    for (from, to) in pairs {
        let (src, dst) = (resolve_path(cwd, &from), resolve_path(cwd, &to));
        let mut fail = |message: String| {
            let _ = writeln!(stderr, "mv: {message}");
            rc = 1;
        };
        let Ok(meta) = fs::symlink_metadata(&src) else {
            fail(format!("cannot stat '{from}': No such file or directory"));
            continue;
        };
        if src == dst {
            fail(format!("'{from}' and '{to}' are the same file"));
            continue;
        }
        if meta.is_dir() && dst.starts_with(&format!("{src}/")) {
            fail(format!("cannot move '{from}' to a subdirectory of itself, '{to}'"));
            continue;
        }
        if given.has('n') && Path::new(&dst).exists() { continue; }
        if fs::rename(&src, &dst).is_ok() {
            // Its mode went with it
        } else if let Err(e) = copy_recursive(&src, &dst, Copying { links: true, times: true, modes: true, ..Copying::default() }, &mut copied)
            .and_then(|()| access::copied(&copied, true).map_err(std::io::Error::other)).and_then(|()| remove_recursive(&src)) {
            fail(format!("cannot move '{from}' to '{to}': {}", reason(&e)));
            continue;
        }
        if given.has('v') { let _ = writeln!(stdout, "renamed '{from}' -> '{to}'"); }
    }
    rc
}

fn cmd_wc(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("wc", args, "lwmcL", "", stderr) else { return 1 };
    let files = &given.names;
    let shown: Vec<usize> = match "lwmcL".chars().enumerate().filter(|(_, c)| given.has(*c)).map(|(i, _)| i).collect::<Vec<_>>() {
        none if none.is_empty() => vec![0, 1, 3],
        some => some,
    };
    // Several numbers stand in columns, as wide as the largest needs
    let known: u64 = files.iter().filter_map(|f| fs::metadata(resolve_path(cwd, f)).ok()).map(|m| m.len()).sum();
    let width = if shown.len() == 1 && files.len() < 2 { 1 } else if files.is_empty() || files.iter().any(|f| f == "-") { 7 } else { known.to_string().len() };
    let mut line = |counts: [usize; 5], label: Option<&str>| {
        let mut parts: Vec<String> = shown.iter().map(|i| format!("{:>width$}", counts[*i])).collect();
        parts.extend(label.map(str::to_string));
        let _ = writeln!(stdout, "{}", parts.join(" "));
    };
    let count = |data: &[u8]| {
        // Only what is shown: the text is read as characters for words, characters and the longest line alone
        let text = if shown.iter().any(|i| matches!(i, 1 | 2 | 4)) { String::from_utf8_lossy(data) } else { "".into() };
        let of = |i: usize, number: &dyn Fn() -> usize| if shown.contains(&i) { number() } else { 0 };
        [
            of(0, &|| data.iter().filter(|&&b| b == b'\n').count()),
            of(1, &|| text.split_whitespace().count()),
            of(2, &|| text.chars().count()),
            data.len(),
            of(4, &|| text.lines().map(|line| line.chars().count()).max().unwrap_or(0)),
        ]
    };
    // Of an input that is still coming, counted line by line as it comes
    let come = |out: &mut Vec<u8>| {
        let mut sum = [0; 5];
        crate::stream::lines(stdin, b'\n', out, &mut |data, _| {
            add(&mut sum, count(data));
            None
        });
        sum
    };
    if files.is_empty() {
        let counts = if stdin.live() { come(&mut Vec::new()) } else { count(stdin) };
        line(counts, None);
        return 0;
    }
    let mut total = [0; 5];
    let mut rc = 0;
    for f in files {
        let counts = if f == "-" { if stdin.live() { come(&mut Vec::new()) } else { count(stdin) } } else {
            match fs::read(resolve_path(cwd, f)) {
                Ok(data) => count(&data),
                Err(e) => {
                    let _ = writeln!(stderr, "wc: {f}: {}", reason(&e));
                    rc = 1;
                    continue;
                }
            }
        };
        add(&mut total, counts);
        line(counts, Some(f));
    }
    if files.len() > 1 { line(total, Some("total")); }
    rc
}

/// Of `wc`'s numbers all are sums but the last, the longest line.
fn add(total: &mut [usize; 5], counts: [usize; 5]) {
    let longest = total[4].max(counts[4]);
    for (sum, n) in total.iter_mut().zip(counts) { *sum += n; }
    total[4] = longest;
}

fn cmd_tee(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("tee", args, "ai", "", stderr) else { return 1 };
    // They are there, and whoever waits at a FIFO goes on, before anything is read
    let files: Vec<_> = given.names.iter().map(|f| {
        let abs = resolve_path(cwd, f);
        (f, access::open_fifo(&abs, false, true).and_then(|fifo| match fifo {
            Some(file) => Ok(file),
            None => fs::OpenOptions::new().create(true).write(true).append(given.has('a')).truncate(!given.has('a')).open(&abs),
        }))
    }).collect();
    let mut rc = 0;
    let mut files: Vec<_> = files.into_iter().filter_map(|(f, file)| file.map_err(|e| {
        let _ = writeln!(stderr, "tee: {f}: {}", reason(&e));
        rc = 1;
    }).ok().map(|file| (f, Some(file)))).collect();
    crate::stream::pieces(stdin, stdout, &mut |piece, stdout| {
        stdout.extend_from_slice(piece);
        for (f, open) in &mut files {
            if let Some(Err(e)) = open.as_mut().map(|file| file.write_all(piece)) {
                let _ = writeln!(stderr, "tee: {f}: {}", reason(&e));
                rc = 1;
                *open = None;
            }
        }
        None
    });
    rc
}

/// `stat [-L] [-c format | --printf format]`, with the format's `%n`, `%s`, `%a`, `%A`, `%F`, `%Y` and `%y`.
fn cmd_stat(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("stat", args, "L", "cp", stderr) else { return 1 };
    // `--printf` has escapes, and ends no line itself
    let printed = given.value('p').map(|format| String::from_utf8_lossy(&escapes(format, Escapes::Quotes).0).into_owned());
    let (format, files) = (printed.as_deref().or(given.value('c')), &given.names);
    let mut letters = format.unwrap_or_default().split('%').skip(1).map(|part| part.chars().next());
    if let Some(Some(letter)) = letters.find(|c| c.is_some_and(|c| !"nsaAFYyXZfhugUG%".contains(c))) {
        let _ = writeln!(stderr, "stat: {}", unsupported(format!("unsupported format %{letter}")));
        return 1;
    }
    let mut rc = 0;
    for name in files {
        let path = resolve_path(cwd, name);
        let meta = match if given.has('L') { fs::metadata(&path) } else { fs::symlink_metadata(&path) } {
            Ok(meta) => meta,
            Err(_) => {
                let _ = writeln!(stderr, "stat: cannot stat '{name}': No such file or directory");
                rc = 1;
                continue;
            }
        };
        let is_fifo = access::is_fifo(&meta, &path);
        let size = crate::links::size(&meta, &path);
        let kind = if meta.is_symlink() { "symbolic link" } else if meta.is_dir() { "directory" } else if is_fifo { "fifo" } else if size == 0 { "regular empty file" } else { "regular file" };
        let Some(format) = format else {
            let _ = writeln!(stdout, "  File: {name}\n  Size: {size}\tType: {kind}");
            continue;
        };
        let mode = if meta.is_symlink() { 0o777 } else if format.contains(['a', 'A', 'f']) {
            access::modes(std::slice::from_ref(&path))[0].unwrap_or(0)
        } else { 0 };
        let mut chars = format.chars();
        while let Some(c) = chars.next() {
            if c != '%' {
                let _ = write!(stdout, "{c}");
                continue;
            }
            let _ = match chars.next() {
                Some('n') => write!(stdout, "{name}"),
                Some('s') => write!(stdout, "{size}"),
                Some('a') => write!(stdout, "{mode:o}"),
                Some('A') => write!(stdout, "{}{}", if meta.is_symlink() { 'l' } else if meta.is_dir() { 'd' } else if is_fifo { 'p' } else { '-' }, mode_text(mode)),
                Some('F') => write!(stdout, "{kind}"),
                // A file has one time, one name and one owner
                Some('Y' | 'X' | 'Z') => write!(stdout, "{}", seconds(&meta).as_secs()),
                Some('f') => write!(stdout, "{:x}", mode | if meta.is_symlink() { 0o120_000 } else if meta.is_dir() { 0o040_000 } else if is_fifo { 0o010_000 } else { 0o100_000 }),
                Some('h') => write!(stdout, "1"),
                Some('u' | 'g') => write!(stdout, "{}", env.get("UID").map_or("1001", String::as_str)),
                Some('U' | 'G') => write!(stdout, "{}", env.get("USER").map_or("chronolog", String::as_str)),
                Some('y') => write!(stdout, "{}", crate::text::date_text("%F %T.%N %z", seconds(&meta).as_secs() as i64, seconds(&meta).subsec_nanos(), &Zone::of(env))),
                Some('%') => write!(stdout, "%"),
                Some(other) => write!(stdout, "%{other}"),
                None => write!(stdout, "%"),
            };
        }
        if printed.is_none() { stdout.push(b'\n'); }
    }
    rc
}

/// `rwxr-xr-x`
pub fn mode_text(mode: u32) -> String {
    (0..9).map(|bit| if mode >> (8 - bit) & 1 == 1 { ['r', 'w', 'x'][bit % 3] } else { '-' }).collect()
}

fn cmd_uname(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("uname", args, "asnrvmo", "", stderr) else { return 1 };
    // Scripts ask which commands and files they may count on, and those are a Linux system's; the
    // machine is what a program's own `uname` says
    let known = [('s', "Linux"), ('n', crate::unix::HOSTNAME), ('r', "1.0.0"), ('v', "Chronolog OS"), ('m', crate::unix::MACHINE), ('o', "GNU/Linux")];
    let shown: Vec<&str> = known.iter().filter(|(c, _)| given.has('a') || given.has(*c) || (given.found.is_empty() && *c == 's')).map(|(_, text)| *text).collect();
    let _ = writeln!(stdout, "{}", shown.join(" "));
    0
}

/// `test` with the arguments of a shell that has looked at them.
pub fn dispatch_test(cmd: &str, args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    cmd_test(cmd, args, cwd, stderr)
}

/// `test`'s and `[[`'s operators on one word.
pub fn test_unary(op: &str, value: &str, cwd: &str) -> Result<bool, String> {
    let path = || resolve_path(cwd, value);
    let is = |check: fn(&fs::Metadata) -> bool| !value.is_empty() && fs::metadata(path()).is_ok_and(|m| check(&m));
    Ok(match op {
        "-z" => value.is_empty(),
        "-n" => !value.is_empty(),
        "-e" | "-a" | "-f" | "-r" | "-s" if system_text(value).is_some() => true,
        // Every file is its reader's own
        "-e" | "-a" | "-O" | "-G" => is(|_| true),
        "-f" => is(|m| m.is_file()),
        "-d" => is(|m| m.is_dir()),
        "-s" => is(|m| m.len() > 0),
        "-L" | "-h" => fs::symlink_metadata(path()).is_ok_and(|m| m.is_symlink()),
        "-p" => !value.is_empty() && fs::metadata(path()).is_ok_and(|m| access::is_fifo(&m, &path())),
        // No sockets, devices or terminal
        "-S" | "-b" | "-c" | "-t" | "-g" | "-u" | "-k" => false,
        "-r" | "-w" | "-x" => {
            let wanted = match op {
                "-r" => access::READ,
                "-w" => access::WRITE,
                _ => access::EXECUTE,
            };
            !value.is_empty() && access::access(&path()) & wanted != 0
        }
        _ => return Err(format!("{op}: unary operator expected")),
    })
}

/// The operators between two words, but for `[[`'s patterns.
pub fn test_binary(a: &str, op: &str, b: &str, cwd: &str) -> Result<bool, String> {
    let changed = |name: &str| fs::metadata(resolve_path(cwd, name)).and_then(|m| m.modified()).ok();
    Ok(match op {
        "=" | "==" => a == b,
        "!=" => a != b,
        "<" => a < b,
        ">" => a > b,
        // A file that is not there is older than any
        "-nt" => changed(a) > changed(b),
        "-ot" => changed(a) < changed(b),
        "-ef" => links::resolved(&resolve_path(cwd, a)).is_some_and(|a| Path::new(&a).exists() && Some(a) == links::resolved(&resolve_path(cwd, b))),
        "-eq" | "-ne" | "-lt" | "-le" | "-gt" | "-ge" => {
            let number = |s: &str| s.trim().parse::<i64>().map_err(|_| format!("{s}: integer expected"));
            compare(op, number(a)?, number(b)?)
        }
        _ => return Err(format!("{op}: binary operator expected")),
    })
}

pub fn compare(op: &str, a: i64, b: i64) -> bool {
    match op {
        "-eq" => a == b,
        "-ne" => a != b,
        "-lt" => a < b,
        "-le" => a <= b,
        "-gt" => a > b,
        _ => a >= b,
    }
}

fn cmd_test(cmd: &str, args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let args = match (cmd, args.split_last()) {
        ("[", Some((last, args))) if last == "]" => args,
        ("[", _) => {
            let _ = writeln!(stderr, "[: missing ']'");
            return 2;
        }
        _ => args,
    };
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match test(&words, cwd) {
        Ok(result) => i32::from(!result),
        Err(e) => {
            let _ = writeln!(stderr, "{cmd}: {e}");
            2
        }
    }
}

/// How many words there are decides what they mean, as POSIX has it; `-a`, `-o` and parentheses
/// only count where nothing else fits.
fn test(words: &[&str], cwd: &str) -> Result<bool, String> {
    const BINARY: [&str; 14] = ["=", "==", "!=", "<", ">", "-nt", "-ot", "-ef", "-eq", "-ne", "-lt", "-le", "-gt", "-ge"];
    match words {
        [] => return Ok(false),
        [one] => return Ok(!one.is_empty()),
        ["!", one] => return Ok(one.is_empty()),
        [op, value] => return test_unary(op, value, cwd),
        [a, op, b] if BINARY.contains(op) => return test_binary(a, op, b, cwd),
        ["!", rest @ ..] if rest.len() < 4 => return Ok(!test(rest, cwd)?),
        _ => {}
    }
    for (op, or) in [("-o", true), ("-a", false)] {
        let mut depth = 0;
        for (i, word) in words.iter().enumerate() {
            match *word {
                "(" => depth += 1,
                ")" => depth -= 1,
                // Not the word an operator compares
                word if word == op && depth == 0 && i > 0 && i + 1 < words.len() && !BINARY.contains(&words[i - 1]) => {
                    let (left, right) = (test(&words[..i], cwd)?, test(&words[i + 1..], cwd)?);
                    return Ok(if or { left || right } else { left && right });
                }
                _ => {}
            }
        }
    }
    match words {
        ["!", rest @ ..] => Ok(!test(rest, cwd)?),
        ["(", rest @ .., ")"] => test(rest, cwd),
        [_, op, _] => Err(format!("{op}: binary operator expected")),
        _ => Err("too many arguments".into()),
    }
}

fn sum<D: sha2::Digest>(input: &Input) -> Vec<u8> {
    let mut digest = D::new();
    crate::stream::pieces(input, &mut Vec::new(), &mut |piece, _| {
        digest.update(piece);
        None
    });
    digest.finalize().to_vec()
}

fn cmd_hashsum(cmd: &str, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(mut given) = Given::read(cmd, args, "cbtqSgz", "", stderr) else { return 1 };
    let hex = |sum: &[u8]| sum.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let hash = |data: &[u8]| match cmd {
        "sha1sum" => sdk::sha1_hex(data),
        "sha256sum" => sdk::sha256_hex(data),
        "md5sum" => hex(&md5::Md5::digest(data)),
        "sha224sum" => hex(&sha2::Sha224::digest(data)),
        "sha384sum" => hex(&sha2::Sha384::digest(data)),
        _ => hex(&sha2::Sha512::digest(data)),
    };
    let read = |name: &str| if name == "-" { Ok(stdin.to_vec()) } else { fs::read(resolve_path(cwd, name)) };
    // The sum of an input that is still coming, taken piece by piece; SHA-1 has none here that goes on
    let streamed = || match cmd {
        "sha256sum" => Some(hex(&sum::<sha2::Sha256>(stdin))),
        "md5sum" => Some(hex(&sum::<md5::Md5>(stdin))),
        "sha224sum" => Some(hex(&sum::<sha2::Sha224>(stdin))),
        "sha384sum" => Some(hex(&sum::<sha2::Sha384>(stdin))),
        "sha512sum" => Some(hex(&sum::<sha2::Sha512>(stdin))),
        _ => None,
    };
    if given.names.is_empty() { given.names.push("-".into()); }
    let tag = cmd.trim_end_matches("sum").to_uppercase();
    let mut rc = 0;
    if !given.has('c') {
        for f in &given.names {
            // Only a sum of the input may read it: what comes after in the script reads the same one
            let found = match if f == "-" && stdin.live() { streamed() } else { None } {
                Some(sum) => Ok(sum),
                None => read(f).map(|bytes| hash(&bytes)),
            };
            match found {
                Ok(sum) => {
                    let end = if given.has('z') { '\0' } else { '\n' };
                    let _ = if given.has('g') { write!(stdout, "{tag} ({f}) = {sum}{end}") }
                        else { write!(stdout, "{sum} {}{f}{end}", if given.has('b') { '*' } else { ' ' }) };
                }
                Err(e) => {
                    let _ = writeln!(stderr, "{cmd}: {f}: {}", reason(&e));
                    rc = 1;
                }
            }
        }
        return rc;
    }
    let digits = hash(b"").len();
    for list in &given.names {
        let text = match read(list) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(e) => {
                let _ = writeln!(stderr, "{cmd}: {list}: {}", reason(&e));
                rc = 1;
                continue;
            }
        };
        let (mut read_any, mut malformed, mut unread, mut wrong) = (false, 0, 0, 0);
        for line in text.lines().filter(|l| !l.is_empty()) {
            let entry = line.split_once(' ').filter(|(sum, _)| sum.len() == digits && sum.bytes().all(|b| b.is_ascii_hexdigit()));
            // Also `SHA256 (name) = sum`
            let tagged = line.strip_prefix(&tag).and_then(|rest| rest.strip_prefix(" (")?.rsplit_once(") = ")).map(|(name, sum)| (sum, name));
            let Some((sum, name)) = tagged.or(entry.and_then(|(sum, name)| Some((sum, name.strip_prefix([' ', '*'])?)))) else {
                malformed += 1;
                continue;
            };
            read_any = true;
            let result = match read(name) {
                Ok(bytes) if hash(&bytes).eq_ignore_ascii_case(sum) => "OK",
                Ok(_) => {
                    wrong += 1;
                    "FAILED"
                }
                Err(e) => {
                    let _ = writeln!(stderr, "{cmd}: {name}: {}", reason(&e));
                    unread += 1;
                    "FAILED open or read"
                }
            };
            if !given.has('S') && !(given.has('q') && result == "OK") { let _ = writeln!(stdout, "{name}: {result}"); }
        }
        if !read_any {
            let _ = writeln!(stderr, "{cmd}: {list}: no properly formatted checksum lines found");
            rc = 1;
            continue;
        }
        if wrong + unread > 0 { rc = 1; }
        if given.has('S') { continue; }
        for (n, one, many) in [(malformed, "line is improperly formatted", "lines are improperly formatted"),
            (unread, "listed file could not be read", "listed files could not be read"), (wrong, "computed checksum did NOT match", "computed checksums did NOT match")] {
            if n > 0 { let _ = writeln!(stderr, "{cmd}: WARNING: {n} {}", if n == 1 { one } else { many }); }
        }
    }
    rc
}

fn cmd_base64(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("base64", args, "di", "w", stderr) else { return 1 };
    let Some(width) = given.value('w').map_or(Some(76), |n| n.parse::<usize>().ok()) else {
        let _ = writeln!(stderr, "base64: invalid wrap size");
        return 1;
    };
    if !given.has('d') && crate::stream::takes(stdin, &given.names) {
        // Three bytes make four characters: what is over waits for the next piece
        let (mut held, mut column) = (Vec::new(), 0);
        let mut put = |bytes: &[u8], stdout: &mut Vec<u8>| {
            for c in sdk::b64_encode(bytes).bytes() {
                stdout.push(c);
                column += 1;
                if column == width {
                    stdout.push(b'\n');
                    column = 0;
                }
            }
        };
        crate::stream::pieces(stdin, stdout, &mut |piece, stdout| {
            held.extend_from_slice(piece);
            let whole = held.len() / 3 * 3;
            put(&held[..whole], stdout);
            held.drain(..whole);
            None
        });
        put(&held, stdout);
        if width != 0 && column != 0 { stdout.push(b'\n'); }
        return 0;
    }
    let data = match read_inputs(&given.names, cwd, stdin, stderr, "base64") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    if !given.has('d') {
        let text = sdk::b64_encode(&data);
        if width == 0 {
            stdout.extend(text.bytes());
        } else {
            for line in text.as_bytes().chunks(width) {
                stdout.extend_from_slice(line);
                stdout.push(b'\n');
            }
        }
        return 0;
    }
    let mut text = String::from_utf8_lossy(&data).into_owned();
    if given.has('i') { text.retain(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')); }
    match sdk::b64_decode(&text) {
        Ok(raw) => {
            stdout.extend_from_slice(&raw);
            0
        }
        Err(_) => {
            let _ = writeln!(stderr, "base64: invalid input");
            1
        }
    }
}

fn cmd_basename(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("basename", args, "a", "s", stderr) else { return 1 };
    let (names, suffix) = match (given.names.as_slice(), given.value('s')) {
        ([], _) => {
            let _ = writeln!(stderr, "basename: missing operand");
            return 1;
        }
        (names, Some(suffix)) => (names, suffix),
        (names, None) if given.has('a') => (names, ""),
        ([_], None) => (&given.names[..], ""),
        ([_, suffix], None) => (&given.names[..1], suffix.as_str()),
        ([_, _, extra, ..], None) => {
            let _ = writeln!(stderr, "basename: extra operand '{extra}'");
            return 1;
        }
    };
    for path in names {
        let trimmed = path.trim_end_matches('/');
        let base = if trimmed.is_empty() && !path.is_empty() { "/" } else { trimmed.rsplit('/').next().unwrap_or(trimmed) };
        let _ = writeln!(stdout, "{}", base.strip_suffix(suffix).filter(|rest| !rest.is_empty()).unwrap_or(base));
    }
    0
}

fn cmd_dirname(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("dirname", args, "", "", stderr) else { return 1 };
    if given.names.is_empty() {
        let _ = writeln!(stderr, "dirname: missing operand");
        return 1;
    }
    for path in &given.names {
        let trimmed = path.trim_end_matches('/');
        let dir = match trimmed.rfind('/') {
            _ if trimmed.is_empty() && !path.is_empty() => "/",
            Some(at) => Some(trimmed[..at].trim_end_matches('/')).filter(|dir| !dir.is_empty()).unwrap_or("/"),
            None => ".",
        };
        let _ = writeln!(stdout, "{dir}");
    }
    0
}

fn cmd_rev(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("rev", args, "", "", stderr) else { return 1 };
    let mut each = |data: &[u8], stdout: &mut Vec<u8>| {
        for line in String::from_utf8_lossy(data).lines() {
            let rev: String = line.chars().rev().collect();
            let _ = writeln!(stdout, "{rev}");
        }
        None
    };
    if crate::stream::takes(stdin, &given.names) {
        crate::stream::lines(stdin, b'\n', stdout, &mut each);
        return 0;
    }
    match read_inputs(&given.names, cwd, stdin, stderr, "rev") {
        Ok(data) => { each(&data, stdout); 0 }
        Err(rc) => rc,
    }
}

fn account_fields(user: &serde_json::Value) -> Option<(String, i32)> {
    Some((user.get("user")?.as_str()?.to_owned(), user.get("uid")?.as_i64()?.try_into().ok()?))
}

/// The name and number of who runs this.
pub fn access_names(identity: &ProcessIdentity) -> (String, i32) {
    let uid = identity.uid.parse().unwrap_or(1001);
    lookup_users(UserLookup::Uid(uid)).ok().as_ref().and_then(account_fields)
        .unwrap_or_else(|| (identity.user.clone(), uid))
}

fn list_users(identity: &ProcessIdentity) -> Vec<(String, i32)> {
    let value = lookup_users(UserLookup::All).ok();
    if let Some(users) = value.as_ref().and_then(serde_json::Value::as_array).filter(|users| !users.is_empty()) {
        return users.iter().filter_map(account_fields).collect();
    }
    vec![(identity.user.clone(), identity.uid.parse().unwrap_or(1001))]
}

fn cmd_id(args: &[String], identity: &ProcessIdentity, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("id", args, "ugGn", "", stderr) else { return 1 };
    let account = if let Some(operand) = given.names.first() {
        if matches!(operand.as_str(), "root" | "0") {
            Some(("root".into(), 0))
        } else {
            let selector = operand.parse::<i32>().map(UserLookup::Uid).unwrap_or(UserLookup::Name(operand));
            lookup_users(selector).ok().as_ref().and_then(account_fields)
        }
    } else {
        Some(access_names(identity))
    };
    let Some((user, uid)) = account else {
        let _ = writeln!(stderr, "id: no such user");
        return 1;
    };
    let (gid, group) = if uid == 0 { (0, "root") } else { (1000, "users") };
    let _ = match (given.has('u'), given.has('g') || given.has('G'), given.has('n')) {
        (true, _, false) => writeln!(stdout, "{uid}"),
        (true, _, true) => writeln!(stdout, "{user}"),
        (_, true, false) => writeln!(stdout, "{gid}"),
        (_, true, true) => writeln!(stdout, "{group}"),
        (_, _, true) => {
            let _ = writeln!(stderr, "id: -n needs -u, -g or -G");
            return 1;
        }
        _ => writeln!(stdout, "uid={uid}({user}) gid={gid}({group}) groups={gid}({group})"),
    };
    0
}

fn cmd_who(identity: &ProcessIdentity, stdout: &mut Vec<u8>) -> i32 {
    for (user, uid) in list_users(identity) {
        let _ = writeln!(stdout, "{user:<16} uid={uid:<6} pts/0");
    }
    0
}

fn cmd_mktemp(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("mktemp", args, "dqut", "pS", stderr) else { return 1 };
    let template = given.names.first().map_or("tmp.XXXXXXXXXX", String::as_str).to_string() + given.value('S').unwrap_or_default();
    // The last row of X is filled in; what comes after it stays
    let end = template.rfind('X').map_or(0, |at| at + 1);
    let stem = template[..end].trim_end_matches('X');
    let (width, ending) = (end - stem.len(), &template[end..]);
    if width < 3 || ending.contains('/') {
        let _ = writeln!(stderr, "mktemp: too few X's in template '{template}'");
        return 1;
    }
    // A template is a path from here, but without one or with -p or -t it is a name in that directory
    let dir = match given.value('p') {
        Some(dir) if !dir.is_empty() => dir.trim_end_matches('/').to_string() + "/",
        None if !given.names.is_empty() && !given.has('t') => String::new(),
        _ => env.get("TMPDIR").filter(|dir| !dir.is_empty()).map_or("/tmp", String::as_str).trim_end_matches('/').to_string() + "/",
    };
    for n in 1..=999u32 {
        let name = format!("{dir}{stem}{n:0width$}{ending}");
        let path = resolve_path(cwd, &name);
        if Path::new(&path).exists() { continue; }
        let made = if given.has('u') { Ok(()) } else if given.has('d') { fs::create_dir(&path) } else { fs::write(&path, b"") };
        return match made {
            Ok(()) => {
                let _ = writeln!(stdout, "{name}");
                0
            }
            Err(e) => {
                if !given.has('q') { let _ = writeln!(stderr, "mktemp: {name}: {}", reason(&e)); }
                1
            }
        };
    }
    let _ = writeln!(stderr, "mktemp: could not create temp entry");
    1
}

fn cmd_readlink(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("readlink", args, "femn", "", stderr) else { return 1 };
    if given.names.is_empty() {
        let _ = writeln!(stderr, "readlink: missing operand");
        return 1;
    }
    let mut rc = 0;
    let end = if given.has('n') && given.names.len() == 1 { "" } else { "\n" };
    for t in &given.names {
        let abs = resolve_path(cwd, t);
        let shown = if given.has('m') || given.has('f') || given.has('e') {
            links::resolved(&abs).filter(|path| given.has('m') || given.has('f') && above_exists(path) || Path::new(path).exists())
        } else {
            fs::read_link(&abs).ok().map(|to| to.display().to_string())
        };
        match shown {
            Some(path) => { let _ = write!(stdout, "{path}{end}"); }
            None => rc = 1,
        }
    }
    rc
}

/// Whether the directory that `path` is in exists.
fn above_exists(path: &str) -> bool {
    Path::new(path).parent().is_none_or(Path::exists)
}

/// The way from the directory `from` to `to`.
fn relative_path(from: &str, to: &str) -> String {
    let parts = |path: &str| path.split('/').filter(|part| !part.is_empty()).map(str::to_string).collect::<Vec<_>>();
    let (from, to) = (parts(from), parts(to));
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let way: Vec<&str> = from[shared..].iter().map(|_| "..").chain(to[shared..].iter().map(String::as_str)).collect();
    if way.is_empty() { ".".into() } else { way.join("/") }
}

fn cmd_realpath(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("realpath", args, "emsqz", "RB", stderr) else { return 1 };
    if given.names.is_empty() {
        let _ = writeln!(stderr, "realpath: missing operand");
        return 1;
    }
    let mut rc = 0;
    for name in &given.names {
        let path = resolve_path(cwd, name);
        let path = if given.has('s') { path } else { links::resolved(&path).unwrap_or(path) };
        if given.has('m') || Path::new(&path).exists() || (!given.has('e') && above_exists(&path)) {
            let real = |dir: &str| { let dir = resolve_path(cwd, dir); links::resolved(&dir).unwrap_or(dir) };
            // --relative-base: only what is below it is said from there
            let base = given.value('B').map(real);
            let inside = base.as_ref().is_none_or(|base| Path::new(&path).starts_with(base));
            let from = given.value('R').map(real).or(base).filter(|_| inside);
            let _ = write!(stdout, "{}{}", from.map_or(path.clone(), |from| relative_path(&from, &path)), if given.has('z') { '\0' } else { '\n' });
        } else {
            let _ = writeln!(stderr, "realpath: {name}: No such file or directory");
            rc = 1;
        }
    }
    rc
}

/// `chmod`'s new mode for a file that has `old`; None when `spec` is no mode.
pub fn new_mode(spec: &str, old: u32, is_dir: bool) -> Option<u32> {
    if spec.starts_with(|c: char| c.is_ascii_digit()) {
        return u32::from_str_radix(spec, 8).ok().filter(|mode| *mode <= 0o7777);
    }
    let mut mode = old;
    for clause in spec.split(',') {
        let who_len = clause.bytes().take_while(|b| b"ugoa".contains(b)).count();
        let (who, mut rest) = clause.split_at(who_len);
        let mut mask = 0;
        for c in who.chars() {
            mask |= match c { 'u' => 0o4700, 'g' => 0o2070, 'o' => 0o1007, _ => 0o7777 };
        }
        if who.is_empty() { mask = fs::masked(0o7777); }
        if rest.is_empty() { return None; }
        while let Some(op) = rest.chars().next() {
            if !matches!(op, '+' | '-' | '=') { return None; }
            rest = &rest[1..];
            let len = rest.bytes().take_while(|b| !b"+-=".contains(b)).count();
            let mut bits = 0;
            for c in rest[..len].chars() {
                bits |= match c {
                    'r' => 0o444,
                    'w' => 0o222,
                    'x' => 0o111,
                    'X' if is_dir || mode & 0o111 != 0 => 0o111,
                    'X' => 0,
                    's' => 0o6000,
                    't' => 0o1000,
                    'u' => (mode >> 6 & 7) * 0o111,
                    'g' => (mode >> 3 & 7) * 0o111,
                    'o' => (mode & 7) * 0o111,
                    _ => return None,
                };
            }
            rest = &rest[len..];
            bits &= mask;
            mode = match op {
                '+' => mode | bits,
                '-' => mode & !bits,
                _ => mode & !(if who.is_empty() { 0o777 } else { mask & 0o777 }) | bits,
            };
        }
    }
    Some(mode)
}

fn cmd_chmod(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let (mut recursive, mut quiet) = (false, false);
    let mut spec: Option<&str> = None;
    let mut names: Vec<String> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "-R" | "--recursive" => recursive = true,
            "-f" | "--silent" | "--quiet" => quiet = true,
            "--" => {}
            "-v" | "-c" => {
                let _ = writeln!(stderr, "chmod: {}", unsupported(format!("unsupported option {arg}")));
                return 1;
            }
            _ if arg.starts_with("--") => {
                let _ = writeln!(stderr, "chmod: {}", unsupported(format!("unsupported option {arg}")));
                return 1;
            }
            _ if spec.is_none() => spec = Some(arg),
            _ => names.push(arg.clone()),
        }
    }
    let Some(spec) = spec.filter(|_| !names.is_empty()) else {
        let _ = writeln!(stderr, "chmod: missing operand");
        return 1;
    };
    if new_mode(spec, 0, false).is_none() {
        let _ = writeln!(stderr, "chmod: invalid mode: '{spec}'");
        return 1;
    }
    let mut rc = 0;
    let mut files: Vec<(String, String)> = Vec::new();
    for name in names {
        let path = resolve_path(cwd, &name);
        if !Path::new(&path).exists() {
            if !quiet { let _ = writeln!(stderr, "chmod: cannot access '{name}': No such file or directory"); }
            rc = 1;
            continue;
        }
        if recursive { below(&name, &path, &mut files); }
        files.push((name, path));
    }
    // Octal says all of it; only the letters need the mode that was
    let old = if spec.starts_with(|c: char| c.is_ascii_digit()) { vec![Some(0); files.len()] } else {
        access::modes(&files.iter().map(|(_, path)| path.clone()).collect::<Vec<_>>())
    };
    for ((name, path), old) in files.iter().zip(old) {
        let mode = new_mode(spec, old.unwrap_or(0), Path::new(path).is_dir()).unwrap_or(0);
        if let Err(e) = access::set_mode(path, mode) {
            if !quiet { let _ = writeln!(stderr, "chmod: changing permissions of '{name}': {e}"); }
            rc = 1;
        }
    }
    rc
}

/// Everything in the directory `path`, shown as in `name`; not what links lead to.
fn below(name: &str, path: &str, out: &mut Vec<(String, String)>) {
    if !fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) { return; }
    let Ok(entries) = fs::read_dir(path) else { return };
    let mut children: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    children.sort();
    for child in children {
        let (name, path) = (format!("{}/{child}", name.trim_end_matches('/')), format!("{}/{child}", path.trim_end_matches('/')));
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) { continue; }
        below(&name, &path, out);
        out.push((name, path));
    }
}

/// `ln [-sfnrvT]`. Without -s it would be a second name of one file, which the file system does not
/// have: that becomes a copy, and is said.
fn cmd_ln(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("ln", args, "sfnvTr", "t", stderr) else { return 1 };
    // -n: a link to a directory is what to replace, not where to put the new one
    let last = given.names.last().map(|to| resolve_path(cwd, to)).unwrap_or_default();
    let replaces = given.has('n') && given.names.len() == 2 && fs::symlink_metadata(&last).is_ok_and(|m| m.is_symlink());
    let pairs = if replaces { Some(vec![(given.names[0].clone(), given.names[1].clone())]) } else { destinations("ln", &given, cwd, stderr) };
    let Some(pairs) = pairs else { return 1 };
    let mut rc = 0;
    for (from, to) in pairs {
        let (src, dst) = (resolve_path(cwd, &from), resolve_path(cwd, &to));
        let mut fail = |message: String| {
            let _ = writeln!(stderr, "ln: {message}");
            rc = 1;
        };
        if !given.has('s') {
            match fs::metadata(&src) {
                Err(_) => {
                    fail(format!("failed to access '{from}': No such file or directory"));
                    continue;
                }
                Ok(meta) if meta.is_dir() => {
                    fail(format!("{from}: hard link not allowed for directory"));
                    continue;
                }
                Ok(_) => {}
            }
        }
        let kind = if given.has('s') { "symbolic link" } else { "hard link" };
        if links::is_there(&dst) {
            if !given.has('f') {
                fail(format!("failed to create {kind} '{to}': File exists"));
                continue;
            }
            if src == dst {
                fail(format!("'{from}' and '{to}' are the same file"));
                continue;
            }
            if let Err(e) = fs::remove_file(&dst) {
                fail(format!("cannot remove '{to}': {}", reason(&e)));
                continue;
            }
        }
        let says = if given.has('r') {
            let real = |path: &str| links::resolved(path).unwrap_or_else(|| path.to_string());
            links::relative(&real(links::directory(&dst)), &real(&src))
        } else {
            from.clone()
        };
        let made = if given.has('s') { links::symlink(&says, &dst) } else { copy_file(&src, &dst) };
        if let Err(e) = made {
            fail(format!("failed to create {kind} '{to}': {}", reason(&e)));
        } else {
            // Who asked for a second name of one file is told that there are two files now
            if !given.has('s') {
                let _ = writeln!(stderr, "ln: warning: the file system has no hard links, so '{to}' is a copy of '{from}'");
            }
            if given.has('v') {
                let _ = writeln!(stdout, "'{to}' {} '{says}'", if given.has('s') { "->" } else { "=>" });
            }
        }
    }
    rc
}

fn cmd_file(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("file", args, "b", "", stderr) else { return 1 };
    let paths = &given.names;
    if paths.is_empty() {
        let _ = writeln!(stderr, "Usage: file <path>...");
        return 1;
    }
    let mut rc = 0;
    for p in paths {
        let full = resolve_path(cwd, p);
        let path = Path::new(&full);
        if !path.exists() {
            let _ = writeln!(stdout, "{p}: cannot open (No such file or directory)");
            rc = 1;
            continue;
        }
        if path.is_dir() {
            let _ = writeln!(stdout, "{p}: directory");
            continue;
        }
        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(e) => {
                let _ = writeln!(stdout, "{p}: error ({e})");
                rc = 1;
                continue;
            }
        };
        let desc = if bytes.is_empty() {
            "empty"
        } else if bytes.starts_with(b"\x00asm") {
            "WebAssembly (wasm) binary module"
        } else if bytes.starts_with(b"\x7fELF") {
            "ELF executable"
        } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "PNG image data"
        } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            "JPEG image data"
        } else if bytes.starts_with(&[0x1f, 0x8b]) {
            "gzip compressed data"
        } else if bytes.starts_with(b"PK\x03\x04") {
            "Zip archive data"
        } else if bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
            "Zstandard compressed data"
        } else if let Ok(text) = std::str::from_utf8(&bytes) {
            let t = text.trim_start();
            if t.starts_with("#!") {
                "script text executable"
            } else if (t.starts_with('{') || t.starts_with('[')) && serde_json::from_str::<serde_json::Value>(t).is_ok() {
                "JSON data"
            } else {
                "UTF-8 Unicode text"
            }
        } else {
            "data"
        };
        let _ = if given.has('b') { writeln!(stdout, "{desc}") } else { writeln!(stdout, "{p}: {desc}") };
    }
    rc
}

pub fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() { return None; }
    let (num, mult) = if let Some(n) = s.strip_suffix("GiB").or_else(|| s.strip_suffix('G')) { (n, 1024 * 1024 * 1024) }
        else if let Some(n) = s.strip_suffix("GB") { (n, 1_000_000_000) }
        else if let Some(n) = s.strip_suffix("MiB").or_else(|| s.strip_suffix('M')) { (n, 1024 * 1024) }
        else if let Some(n) = s.strip_suffix("MB") { (n, 1_000_000) }
        else if let Some(n) = s.strip_suffix("KiB").or_else(|| s.strip_suffix('K')).or_else(|| s.strip_suffix('k')) { (n, 1024) }
        else if let Some(n) = s.strip_suffix("kB") { (n, 1000) }
        else if let Some(n) = s.strip_suffix('b') { (n, 512) }
        else if let Some(n) = s.strip_suffix('c') { (n, 1) }
        else { (s, 1) };
    num.parse::<u64>().ok()?.checked_mul(mult)
}

/// `/dev/urandom`: the bytes this run's `random_get` gives.
struct Random;

impl Read for Random {
    #[cfg(target_os = "wasi")]
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        #[link(wasm_import_module = "wasi_snapshot_preview1")]
        extern "C" { fn random_get(buf: *mut u8, len: usize) -> i32; }
        match unsafe { random_get(out.as_mut_ptr(), out.len()) } {
            0 => Ok(out.len()),
            errno => Err(std::io::Error::from_raw_os_error(errno)),
        }
    }
    #[cfg(not(target_os = "wasi"))]
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> { fs::File::open("/dev/urandom")?.read(out) }
}

/// What a command reads of the file `name`; the devices without an end are here, as the OS has no files for them.
pub fn source(cwd: &str, name: &str) -> std::io::Result<Box<dyn Read>> {
    Ok(match name {
        "/dev/zero" => Box::new(std::io::repeat(0)),
        "/dev/urandom" | "/dev/random" => Box::new(Random),
        _ => {
            let path = resolve_path(cwd, name);
            if let Some(res) = fs::open_fd_input(&path) {
                Box::new(res?.into_reader())
            } else {
                Box::new(fs::File::open(path)?)
            }
        }
    })
}

/// How much `dd` holds at a time, whatever its block size.
const DD_CHUNK: u64 = 1 << 20;

fn cmd_dd(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    match dd(args, cwd, stdin, stdout) {
        Ok(report) => { stderr.extend_from_slice(report.as_bytes()); 0 }
        Err(why) => { let _ = writeln!(stderr, "dd: {why}"); 1 }
    }
}

fn dd(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>) -> Result<String, String> {
    let (mut if_path, mut of_path) = (None::<&str>, None::<&str>);
    let (mut ibs, mut obs) = (512u64, 512u64);
    let (mut count, mut skip, mut seek) = (None::<u64>, 0u64, 0u64);
    let (mut status, mut notrunc, mut case) = ("", false, None);
    for a in args {
        let (k, v) = a.split_once('=').ok_or_else(|| format!("unrecognized operand '{a}'"))?;
        let number = || parse_size(v).ok_or_else(|| format!("invalid number: '{v}'"));
        let block = || number().and_then(|n| if n > 0 { Ok(n) } else { Err(format!("invalid number: '{v}'")) });
        match k {
            "if" => if_path = Some(v),
            "of" => of_path = Some(v),
            "bs" => { ibs = block()?; obs = ibs; }
            "ibs" => ibs = block()?,
            "obs" => obs = block()?,
            "count" => count = Some(number()?),
            "skip" => skip = number()?,
            "seek" => seek = number()?,
            "status" if matches!(v, "none" | "noxfer" | "progress") => status = v,
            "conv" if v.split(',').all(|c| matches!(c, "fsync" | "fdatasync" | "notrunc" | "ucase" | "lcase")) => {
                notrunc |= v.split(',').any(|c| c == "notrunc");
                case = v.split(',').find(|c| c.ends_with("case"));
            }
            "iflag" if v == "fullblock" => {}
            _ => return Err(unsupported(format!("unsupported operand {a}")).to_string()),
        }
    }
    let bytes = |blocks: u64, size: u64| blocks.checked_mul(size).ok_or_else(|| format!("{blocks} blocks of {size} bytes are too many"));
    let want = count.map(|c| bytes(c, ibs)).transpose()?;
    let (skip, seek) = (bytes(skip, ibs)?, bytes(seek, obs)?);
    let mut input: Box<dyn Read + '_> = match if_path {
        None => {
            let mut given = stdin.reader();
            std::io::copy(&mut (&mut given).take(skip), &mut std::io::sink()).map_err(|e| format!("error reading 'standard input': {e}"))?;
            Box::new(given)
        }
        Some("/dev/null") => Box::new(std::io::empty()),
        // Neither has an end, and nothing else would stop the copy
        Some(p @ ("/dev/zero" | "/dev/urandom" | "/dev/random")) if want.is_none() => return Err(format!("'{p}' has no end: say how much with count=")),
        Some("/dev/zero") => Box::new(std::io::repeat(0)),
        Some("/dev/urandom" | "/dev/random") => Box::new(Random),
        Some(p) => {
            let mut file = fs::File::open(resolve_path(cwd, p)).map_err(|e| format!("failed to open '{p}': {e}"))?;
            if skip > 0 { file.seek(SeekFrom::Start(skip)).map_err(|e| format!("'{p}': cannot skip: {e}"))?; }
            Box::new(file)
        }
    };
    let mut output = match of_path.filter(|p| *p != "/dev/null") {
        None => None,
        Some(p) => {
            let failed = |e: std::io::Error| format!("failed to open '{p}': {e}");
            let mut file = fs::OpenOptions::new().write(true).create(true).truncate(seek == 0 && !notrunc).open(resolve_path(cwd, p)).map_err(failed)?;
            // As dd: what was there up to the first block written stays, and with conv=notrunc the rest too
            if seek > 0 {
                if !notrunc { file.set_len(seek).map_err(failed)?; }
                file.seek(SeekFrom::Start(seek)).map_err(failed)?;
            }
            Some((p, file))
        }
    };
    let mut buffer = vec![0u8; want.unwrap_or(DD_CHUNK).min(DD_CHUNK) as usize];
    let mut copied = 0u64;
    loop {
        let room = want.map_or(DD_CHUNK, |w| w - copied).min(DD_CHUNK) as usize;
        if room == 0 { break; }
        let read = input.read(&mut buffer[..room]).map_err(|e| format!("error reading '{}': {e}", if_path.unwrap_or("standard input")))?;
        if read == 0 { break; }
        match case { Some("ucase") => buffer[..read].make_ascii_uppercase(), Some(_) => buffer[..read].make_ascii_lowercase(), None => {} }
        if let Some((p, file)) = &mut output {
            file.write_all(&buffer[..read]).map_err(|e| format!("error writing '{p}': {e}"))?;
        } else if of_path.is_none() {
            stdout.try_reserve(read).map_err(|_| format!("error writing 'standard output': memory is full after {copied} bytes"))?;
            stdout.extend_from_slice(&buffer[..read]);
        }
        copied += read as u64;
    }
    if status == "none" { return Ok(String::new()); }
    let records = |size: u64| format!("{}+{}", copied / size, u8::from(copied % size != 0));
    let mut report = format!("{} records in\n{} records out\n", records(ibs), records(obs));
    if status != "noxfer" { report += &format!("{copied} bytes copied\n"); }
    Ok(report)
}

fn cmd_help(env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> i32 {
    let _ = writeln!(stdout, "Chronolog OS shell (Wasm POSIX)");
    let _ = writeln!(stdout, "  Files:    ls, ll, la, cd, pwd, cat, head, tail, mkdir, touch, cp, mv, rm, find, stat, file, chmod, ln, realpath");
    let _ = writeln!(stdout, "  Text:     echo, printf, grep, rg, awk, sed, jq, sort, uniq, wc, cut, tr, diff, patch, tee, xargs");
    let _ = writeln!(stdout, "  Archives: tar, gzip, gunzip, zcat, zstd, base64, cksum, md5sum, sha1sum, sha256sum, sha512sum");
    let _ = writeln!(stdout, "  More:     split, csplit, join, fmt, pr, fold, expand, unexpand, shuf, tsort, factor, numfmt, strings, od, xxd, hexdump, cal, column");
    let _ = writeln!(stdout, "  System:   which, env, whoami, id, date, uname, nproc, getconf, ulimit, flock, ps, du, git, chronolog, pkg, help");
    let dynamic_pkgs: BTreeMap<String, String> = env
        .get("CHRONOLOG_PACKAGES")
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, String>>(raw).ok())
        .unwrap_or_default();
    if !dynamic_pkgs.is_empty() {
        let names: Vec<&str> = dynamic_pkgs.keys().map(String::as_str).collect();
        let _ = writeln!(stdout, "  Packages: {}", names.join(", "));
    }
    let _ = writeln!(stdout, "Tip: `ls /pkg` shows the installed programs, `pkg search <word>` finds more; `<cmd> --help` for usage.");
    0
}

/// The names of the commands that this program has.
pub const COMMANDS: &str = "echo printf pwd true false cat ls ll la help mkdir rm rmdir touch cp mv head tail wc grep rg awk \
    xargs sort uniq tr cut paste tac nl expr tee find stat uname whoami id groups who w mktemp readlink env test [ cmp comm realpath diff \
    patch sha256sum sha1sum base64 sleep basename dirname seq rev sed jq date tar gzip gunzip zcat zstd unzstd zstdcat \
    which chronolog pkg sudo git chmod ln file dd timeout sh bash dash ash cd export unset set exit eval return local source . \
    shift read trap kill : break continue getopts command type let wait mapfile readarray shopt exec umask hash readonly \
    declare typeset alias unalias pushd popd dirs jobs md5sum sha224sum sha384sum sha512sum nproc getconf hostname logname arch tty stty sync \
    locale tput clear reset factor numfmt tsort pathchk cksum envsubst link unlink chown chgrp truncate install split csplit join fmt pr expand unexpand \
    fold strings od xxd hexdump hd shuf cal nohup setsid nice flock ulimit yes pgrep pkill disown bg fg du column ps egrep fgrep mkfifo mknod";

pub fn is_command(name: &str) -> bool { COMMANDS.split_whitespace().any(|b| b == name) }

/// Where a command comes from: its path in `/pkg`, or `builtin:<name>`.
pub fn locate(name: &str, env: &BTreeMap<String, String>) -> Option<String> {
    let packages: BTreeMap<String, String> = env
        .get("CHRONOLOG_PACKAGES")
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, String>>(raw).ok())
        .unwrap_or_default();
    let has = |package: &str| packages.contains_key(package)
        || Path::new(&format!("/pkg/{package}")).exists() && !crate::support::is_shell_name(package);
    let package = name.strip_prefix("/pkg/").unwrap_or(name);
    if has(package) || package != name && crate::support::is_shell_name(package) {
        Some(format!("/pkg/{package}"))
    } else if ["npm", "npx", "curl", "wget", "unzip", "zip"].contains(&package) && has("chronolog-tools") {
        Some(format!("/pkg/chronolog-tools/{package}"))
    } else if ["pip", "pip3", "pytest"].contains(&package) && has("python3") {
        Some(format!("/pkg/python3/{package}"))
    } else {
        is_command(name).then(|| format!("builtin:{name}"))
    }
}

fn cmd_which(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> i32 {
    let mut rc = 0;
    for name in args.iter().filter(|a| *a != "-a") {
        match locate(name, env) {
            Some(at) => { let _ = writeln!(stdout, "{at}"); }
            None => rc = 1,
        }
    }
    rc
}

#[cfg(test)]
mod tests {
    use super::*;

    fn laid(names: &[&str], width: usize, across: bool) -> String {
        let cells: Vec<(String, usize)> = names.iter().map(|name| (name.to_string(), name.len())).collect();
        let mut out = Vec::new();
        in_columns(&cells, width, across, 8, &mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn ls_lays_names_in_columns_as_gnu_does() {
        assert_eq!(laid(&["a", "bb", "ccc", "d", "e"], 80, false), "a  bb  ccc  d  e\n");
        // A line must be shorter than the width, not as long
        assert_eq!(laid(&["aaaa", "bbbb"], 11, false), "aaaa  bbbb\n");
        assert_eq!(laid(&["aaaa", "bbbb"], 10, false), "aaaa\nbbbb\n");
        assert_eq!(laid(&["a", "b", "c", "d", "e"], 8, false), "a  d\nb  e\nc\n");
        assert_eq!(laid(&["a", "b", "c", "d", "e"], 8, true), "a  b\nc  d\ne\n");
        // A tab where it gets to the next column
        assert_eq!(laid(&["abcdefg", "x", "h"], 80, false), "abcdefg  x  h\n");
        assert_eq!(laid(&["a", "bbbbbbbbbbbbbb", "c", "d"], 23, false), "a\t\tc\nbbbbbbbbbbbbbb\td\n");
    }

    #[test]
    fn ls_quotes_what_a_shell_would_read_otherwise() {
        for (name, shown) in [("a b", "'a b'"), ("a*b", "'a*b'"), ("a=b", "'a=b'"), ("#a", "'#a'"), ("{", "'{'"), ("a'", "\"a'\""), ("a'$b", "'a'\\''$b'"),
            ("a\nb", "'a'$'\\n''b'"), ("a#", "a#"), ("a{b", "a{b"), ("a]b", "a]b"), ("a,b+c@d:e%f~", "a,b+c@d:e%f~"), ("é", "é")] {
            assert_eq!(shell_quoted(name), shown, "{name:?}");
        }
    }
}
