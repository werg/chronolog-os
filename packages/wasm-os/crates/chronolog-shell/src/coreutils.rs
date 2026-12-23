//! In-process POSIX coreutils builtins for `chronolog-shell`.
//!
//! Zero process spawn overhead: every core utility runs directly inside the shell Wasm
//! instance over WASI `/mnt`, `/pkg`, `/tmp` and in-memory pipeline buffers.

use chronolog_proc_sdk::{lookup_users, UserLookup};
use crate::access;
use crate::shell::ProcessIdentity;
use chronolog_proc_sdk as sdk;
use regex::{Regex, RegexBuilder};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn resolve_path(cwd: &str, p: &str) -> String {
    let raw = if p.starts_with('/') {
        p.to_string()
    } else if cwd == "/" {
        format!("/{p}")
    } else {
        format!("{cwd}/{p}")
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop();
        } else {
            stack.push(seg);
        }
    }
    if stack.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", stack.join("/"))
    }
}

pub fn try_run(
    cmd: &str,
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    identity: &ProcessIdentity,
    stdin: &[u8],
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> Option<i32> {
    let rc = match cmd {
        "echo" => cmd_echo(args, stdout),
        "printf" => cmd_printf(args, stdout, stderr),
        "pwd" => {
            let _ = writeln!(stdout, "{cwd}");
            0
        }
        "true" | ":" => 0,
        "false" => 1,
        "cat" => cmd_cat(args, cwd, env, identity, stdin, stdout, stderr),
        "ls" => cmd_ls(args, cwd, stdout, stderr),
        "ll" => {
            let mut next = Vec::with_capacity(args.len() + 1);
            next.push("-la".to_string());
            next.extend_from_slice(args);
            cmd_ls(&next, cwd, stdout, stderr)
        }
        "la" => {
            let mut next = Vec::with_capacity(args.len() + 1);
            next.push("-a".to_string());
            next.extend_from_slice(args);
            cmd_ls(&next, cwd, stdout, stderr)
        }
        "help" => cmd_help(env, stdout),
        "mkdir" => cmd_mkdir(args, cwd, stderr),
        "rm" => cmd_rm(args, cwd, stderr),
        "rmdir" => cmd_rmdir(args, cwd, stderr),
        "touch" => cmd_touch(args, cwd, stderr),
        "cp" => cmd_cp(args, cwd, stderr),
        "mv" => cmd_mv(args, cwd, stderr),
        "head" => cmd_head(args, cwd, stdin, stdout, stderr),
        "tail" => cmd_tail(args, cwd, stdin, stdout, stderr),
        "wc" => cmd_wc(args, cwd, stdin, stdout, stderr),
        "grep" => cmd_grep(args, cwd, stdin, stdout, stderr),
        "rg" => cmd_rg(args, cwd, stdin, stdout, stderr),
        "awk" => crate::awk::run(args, cwd, stdin, stdout, stderr),
        "sort" => cmd_sort(args, cwd, stdin, stdout, stderr),
        "uniq" => cmd_uniq(args, cwd, stdin, stdout, stderr),
        "tr" => cmd_tr(args, stdin, stdout, stderr),
        "cut" => cmd_cut(args, cwd, stdin, stdout, stderr),
        "tee" => cmd_tee(args, cwd, stdin, stdout, stderr),
        "find" => cmd_find(args, cwd, stdout, stderr),
        "stat" => cmd_stat(args, cwd, stdout, stderr),
        "uname" => cmd_uname(args, stdout),
        "whoami" => {
            let _ = writeln!(stdout, "{}", current_user(identity).0);
            0
        }
        "id" => cmd_id(args, identity, stdout, stderr),
        "groups" => {
            let _ = writeln!(stdout, "users");
            0
        }
        "who" | "w" => cmd_who(identity, stdout),
        "mktemp" => cmd_mktemp(args, cwd, stdout, stderr),
        "readlink" => cmd_readlink(args, cwd, stdout, stderr),
        "env" => {
            for (k, v) in env {
                let _ = writeln!(stdout, "{k}={v}");
            }
            0
        }
        "test" | "[" => cmd_test(cmd, args, cwd, stderr),
        "tar" | "gzip" | "gunzip" | "zcat" | "zstd" | "unzstd" | "zstdcat" =>
            crate::archive::run(cmd, args, cwd, stdin, stdout, stderr),
        "cmp" | "comm" => crate::compare::run(cmd, args, cwd, stdin, stdout, stderr),
        "realpath" => {
            let missing = args.first().is_some_and(|a| a == "-m");
            let mut status = 0;
            let names = &args[usize::from(missing)..];
            if names.is_empty() {
                let _ = writeln!(stderr, "realpath: missing operand");
                status = 1;
            }
            for name in names {
                let path = resolve_path(cwd, name);
                if missing || Path::new(&path).exists() {
                    let _ = writeln!(stdout, "{path}");
                } else {
                    let _ = writeln!(stderr, "realpath: {name}: no such file or directory");
                    status = 1;
                }
            }
            status
        }
        "diff" => cmd_diff(args, cwd, stdin, stdout, stderr),
        "patch" => crate::patch::patch(args, cwd, stdin, stderr),
        "sha256sum" => cmd_hashsum(true, args, cwd, stdin, stdout, stderr),
        "sha1sum" => cmd_hashsum(false, args, cwd, stdin, stdout, stderr),
        "base64" => cmd_base64(args, cwd, stdin, stdout, stderr),
        "sleep" => 0, // cposix/v1: logical no-op inside single-shot reducer
        "basename" => cmd_basename(args, stdout, stderr),
        "dirname" => cmd_dirname(args, stdout, stderr),
        "seq" => cmd_seq(args, stdout, stderr),
        "rev" => cmd_rev(args, cwd, stdin, stdout, stderr),
        "sed" => cmd_sed(args, cwd, stdin, stdout, stderr),
        "jq" => cmd_jq(args, cwd, stdin, stdout, stderr),
        "date" => cmd_date(stdout),
        "which" => cmd_which(args, env, stdout),
        "chmod" => cmd_chmod(args, cwd, stderr),
        "ln" => cmd_ln(args, cwd, stderr),
        "file" => cmd_file(args, cwd, stdout, stderr),
        "dd" => cmd_dd(args, cwd, stdin, stdout, stderr),
        _ => return None,
    };
    Some(rc)
}

fn unescape(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            match bytes[i] {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'\\' => out.push(b'\\'),
                b'0' => out.push(0),
                other => {
                    out.push(b'\\');
                    out.push(other);
                }
            }
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    out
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
            stdout.extend_from_slice(&unescape(arg));
        } else {
            stdout.extend_from_slice(arg.as_bytes());
        }
    }
    if newline {
        stdout.push(b'\n');
    }
    0
}

fn cmd_printf(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    if args.is_empty() {
        let _ = writeln!(stderr, "printf: usage: printf format [arguments]");
        return 2;
    }
    let fmt = args[0].as_bytes();
    let mut arg_idx = 1;
    let mut last_arg = arg_idx;
    let mut i = 0;
    while i < fmt.len() {
        if fmt[i] == b'\\' && i + 1 < fmt.len() {
            i += 1;
            match fmt[i] {
                b'n' => stdout.push(b'\n'),
                b't' => stdout.push(b'\t'),
                b'r' => stdout.push(b'\r'),
                b'\\' => stdout.push(b'\\'),
                b'0'..=b'7' => {
                    let mut val: u8 = 0;
                    let mut digits = 0;
                    let start_zero = fmt[i] == b'0';
                    if start_zero {
                        i += 1;
                    }
                    while i < fmt.len() && digits < 3 && (b'0'..=b'7').contains(&fmt[i]) {
                        val = val.wrapping_mul(8).wrapping_add(fmt[i] - b'0');
                        i += 1;
                        digits += 1;
                    }
                    stdout.push(val);
                    continue;
                }
                other => {
                    stdout.push(b'\\');
                    stdout.push(other);
                }
            }
            i += 1;
        } else if fmt[i] == b'%' && i + 1 < fmt.len() {
            i += 1;
            match fmt[i] {
                b'%' => stdout.push(b'%'),
                b's' => {
                    if let Some(a) = args.get(arg_idx) {
                        stdout.extend_from_slice(a.as_bytes());
                    }
                    arg_idx += 1;
                }
                b'd' | b'i' => {
                    let n: i64 = args.get(arg_idx).and_then(|s| s.parse().ok()).unwrap_or(0);
                    let _ = write!(stdout, "{n}");
                    arg_idx += 1;
                }
                b'x' => {
                    let n: u64 = args.get(arg_idx).and_then(|s| s.parse().ok()).unwrap_or(0);
                    let _ = write!(stdout, "{n:x}");
                    arg_idx += 1;
                }
                other => {
                    stdout.push(b'%');
                    stdout.push(other);
                }
            }
            i += 1;
        } else {
            stdout.push(fmt[i]);
            i += 1;
        }
        // POSIX printf reuses the format until all arguments are consumed.
        if i == fmt.len() && arg_idx != last_arg && arg_idx < args.len() {
            i = 0;
            last_arg = arg_idx;
        }
    }
    0
}

fn read_inputs<'a>(files: &[String], cwd: &str, stdin: &'a [u8], stderr: &mut Vec<u8>, cmd: &str) -> Result<Cow<'a, [u8]>, i32> {
    if files.is_empty() {
        return Ok(Cow::Borrowed(stdin));
    }
    let mut out = Vec::new();
    for f in files {
        if f == "-" {
            out.extend_from_slice(stdin);
        } else {
            let p = resolve_path(cwd, f);
            match fs::read(&p) {
                Ok(b) => out.extend_from_slice(&b),
                Err(e) => {
                    let _ = writeln!(stderr, "{cmd}: {f}: {e}");
                    return Err(1);
                }
            }
        }
    }
    Ok(Cow::Owned(out))
}

pub fn read_virtual_file(abs: &str, cwd: &str, env: &BTreeMap<String, String>, identity: &ProcessIdentity) -> Option<Vec<u8>> {
    match abs {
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
            let q = serde_json::json!({ "query": "tree", "arguments": {} });
            let body = chronolog_proc_sdk::query_topic("procs", &q)
                .map(|v| serde_json::to_string_pretty(&v).unwrap_or_else(|_| "[]".into()))
                .unwrap_or_else(|_| "[]".into());
            Some(format!("{body}\n").into_bytes())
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

fn cmd_cat(args: &[String], cwd: &str, env: &BTreeMap<String, String>, identity: &ProcessIdentity, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut number = false;
    let mut files = Vec::new();
    for a in args {
        if a == "-n" {
            number = true;
        } else {
            files.push(a.clone());
        }
    }
    if !number && files.is_empty() {
        stdout.extend_from_slice(stdin);
        return 0;
    }
    if !number {
        for f in &files {
            if f == "-" {
                stdout.extend_from_slice(stdin);
            } else {
                let p = resolve_path(cwd, f);
                if let Some(v) = read_virtual_file(&p, cwd, env, identity) {
                    stdout.extend_from_slice(&v);
                } else {
                    match fs::read(&p) {
                        Ok(b) => stdout.extend_from_slice(&b),
                        Err(e) => {
                            let _ = writeln!(stderr, "cat: {f}: {e}");
                            return 1;
                        }
                    }
                }
            }
        }
        return 0;
    }
    let data: Cow<'_, [u8]> = if files.is_empty() {
        Cow::Borrowed(stdin)
    } else {
        let mut out = Vec::new();
        for f in &files {
            if f == "-" {
                out.extend_from_slice(stdin);
            } else {
                let p = resolve_path(cwd, f);
                if let Some(v) = read_virtual_file(&p, cwd, env, identity) {
                    out.extend_from_slice(&v);
                } else {
                    match fs::read(&p) {
                        Ok(b) => out.extend_from_slice(&b),
                        Err(e) => {
                            let _ = writeln!(stderr, "cat: {f}: {e}");
                            return 1;
                        }
                    }
                }
            }
        }
        Cow::Owned(out)
    };
    for (idx, line) in String::from_utf8_lossy(&data).lines().enumerate() {
        let _ = writeln!(stdout, "{:6}\t{line}", idx + 1);
    }
    0
}

fn cmd_ls(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut show_all = false;
    let mut long = false;
    let mut paths = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 {
            for ch in a[1..].chars() {
                match ch {
                    'a' | 'A' => show_all = true,
                    'l' => long = true,
                    '1' => {}
                    _ => {}
                }
            }
        } else {
            paths.push(a.clone());
        }
    }
    if paths.is_empty() {
        paths.push(".".to_string());
    }
    let multi = paths.len() > 1;
    let mut rc = 0;
    for (idx, raw) in paths.iter().enumerate() {
        let abs = resolve_path(cwd, raw);
        let Ok(md) = fs::metadata(&abs) else {
            let _ = writeln!(stderr, "ls: cannot access '{raw}': No such file or directory");
            rc = 2;
            continue;
        };
        if !md.is_dir() {
            if long {
                let _ = writeln!(stdout, "-rw-r--r-- 1 chronolog chronolog {:>8} {raw}", md.len());
            } else {
                let _ = writeln!(stdout, "{raw}");
            }
            continue;
        }
        if multi {
            if idx > 0 {
                let _ = writeln!(stdout);
            }
            let _ = writeln!(stdout, "{raw}:");
        }
        let Ok(rd) = fs::read_dir(&abs) else {
            let _ = writeln!(stderr, "ls: cannot open directory '{raw}'");
            rc = 2;
            continue;
        };
        let mut items: Vec<(String, bool, u64)> = Vec::new();
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !show_all && name.starts_with('.') {
                continue;
            }
            let (is_dir, len) = if long {
                let child_path = if abs == "/" { format!("/{name}") } else { format!("{abs}/{name}") };
                fs::metadata(&child_path)
                    .map(|m| (m.is_dir(), m.len()))
                    .unwrap_or((false, 0))
            } else {
                (false, 0)
            };
            items.push((name, is_dir, len));
        }
        items.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, is_dir, len) in items {
            if long {
                let mode = if is_dir { "drwxr-xr-x" } else { "-rw-r--r--" };
                let _ = writeln!(stdout, "{mode} 1 chronolog chronolog {len:>8} {name}");
            } else {
                let _ = writeln!(stdout, "{name}");
            }
        }
    }
    rc
}

fn cmd_mkdir(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut parents = false;
    let mut dirs = Vec::new();
    for a in args {
        if a == "-p" {
            parents = true;
        } else if !a.starts_with('-') {
            dirs.push(a.clone());
        }
    }
    let mut rc = 0;
    for d in dirs {
        let abs = resolve_path(cwd, &d);
        let r = if parents { fs::create_dir_all(&abs) } else { fs::create_dir(&abs) };
        if let Err(e) = r {
            let _ = writeln!(stderr, "mkdir: cannot create directory '{d}': {e}");
            rc = 1;
        }
    }
    rc
}

fn remove_recursive(path: &str) -> std::io::Result<()> {
    let md = fs::metadata(path)?;
    if md.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let child = if path == "/" { format!("/{name}") } else { format!("{path}/{name}") };
            remove_recursive(&child)?;
        }
        fs::remove_dir(path)
    } else {
        fs::remove_file(path)
    }
}

fn cmd_rm(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut recursive = false;
    let mut force = false;
    let mut targets = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'r' | 'R' => recursive = true,
                    'f' => force = true,
                    _ => {}
                }
            }
        } else {
            targets.push(a.clone());
        }
    }
    let mut rc = 0;
    for t in targets {
        let abs = resolve_path(cwd, &t);
        let r = if recursive { remove_recursive(&abs) } else { fs::remove_file(&abs) };
        if let Err(e) = r {
            if !force {
                let _ = writeln!(stderr, "rm: cannot remove '{t}': {e}");
                rc = 1;
            }
        }
    }
    rc
}

fn cmd_rmdir(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut rc = 0;
    for a in args {
        if a.starts_with('-') {
            continue;
        }
        let abs = resolve_path(cwd, a);
        if let Err(e) = fs::remove_dir(&abs) {
            let _ = writeln!(stderr, "rmdir: failed to remove '{a}': {e}");
            rc = 1;
        }
    }
    rc
}

fn cmd_touch(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut rc = 0;
    for a in args {
        if a.starts_with('-') {
            continue;
        }
        let abs = resolve_path(cwd, a);
        if !Path::new(&abs).exists() {
            if let Err(e) = fs::write(&abs, b"") {
                let _ = writeln!(stderr, "touch: cannot touch '{a}': {e}");
                rc = 1;
            }
        }
    }
    rc
}

fn copy_recursive(src: &str, dst: &str) -> std::io::Result<()> {
    let md = fs::metadata(src)?;
    if md.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            copy_recursive(&format!("{src}/{name}"), &format!("{dst}/{name}"))?;
        }
        Ok(())
    } else {
        let data = fs::read(src)?;
        fs::write(dst, &data)
    }
}

fn cmd_cp(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut recursive = false;
    let mut paths = Vec::new();
    for a in args {
        if a == "-r" || a == "-R" || a == "-a" {
            recursive = true;
        } else if !a.starts_with('-') {
            paths.push(a.clone());
        }
    }
    if paths.len() < 2 {
        let _ = writeln!(stderr, "cp: missing file operand");
        return 1;
    }
    let dst_raw = paths.pop().unwrap();
    let dst_abs = resolve_path(cwd, &dst_raw);
    let dst_is_dir = fs::metadata(&dst_abs).map(|m| m.is_dir()).unwrap_or(false);
    let mut rc = 0;
    for src_raw in paths {
        let src_abs = resolve_path(cwd, &src_raw);
        let target = if dst_is_dir {
            let base = src_abs.rsplit('/').next().unwrap_or(&src_raw);
            format!("{dst_abs}/{base}")
        } else {
            dst_abs.clone()
        };
        let r = if recursive {
            copy_recursive(&src_abs, &target)
        } else {
            fs::read(&src_abs).and_then(|b| fs::write(&target, &b))
        };
        if let Err(e) = r {
            let _ = writeln!(stderr, "cp: {src_raw} -> {dst_raw}: {e}");
            rc = 1;
        }
    }
    rc
}

fn cmd_mv(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let paths: Vec<String> = args.iter().filter(|a| !a.starts_with('-')).cloned().collect();
    if paths.len() < 2 {
        let _ = writeln!(stderr, "mv: missing file operand");
        return 1;
    }
    let dst_raw = &paths[paths.len() - 1];
    let dst_abs = resolve_path(cwd, dst_raw);
    let dst_is_dir = fs::metadata(&dst_abs).map(|m| m.is_dir()).unwrap_or(false);
    let mut rc = 0;
    for src_raw in &paths[..paths.len() - 1] {
        let src_abs = resolve_path(cwd, src_raw);
        let target = if dst_is_dir {
            let base = src_abs.rsplit('/').next().unwrap_or(src_raw);
            format!("{dst_abs}/{base}")
        } else {
            dst_abs.clone()
        };
        if fs::rename(&src_abs, &target).is_err() {
            if let Err(e) = copy_recursive(&src_abs, &target).and_then(|()| remove_recursive(&src_abs)) {
                let _ = writeln!(stderr, "mv: {src_raw} -> {dst_raw}: {e}");
                rc = 1;
            }
        }
    }
    rc
}

fn parse_n_flag(args: &[String], default: usize) -> (usize, Vec<String>) {
    let mut n = default;
    let mut files = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "-n" && i + 1 < args.len() {
            n = args[i + 1].parse().unwrap_or(default);
            i += 2;
        } else if let Some(rest) = args[i].strip_prefix("-n") {
            n = rest.parse().unwrap_or(default);
            i += 1;
        } else if let Some(rest) = args[i].strip_prefix('-') {
            if let Ok(parsed) = rest.parse::<usize>() {
                n = parsed;
            }
            i += 1;
        } else {
            files.push(args[i].clone());
            i += 1;
        }
    }
    (n, files)
}

fn cmd_head(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (n, files) = parse_n_flag(args, 10);
    let data = match read_inputs(&files, cwd, stdin, stderr, "head") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    if n == 0 {
        return 0;
    }
    let mut end = data.len();
    let mut seen = 0usize;
    for (idx, &b) in data.iter().enumerate() {
        if b == b'\n' {
            seen += 1;
            if seen == n {
                end = idx + 1;
                break;
            }
        }
    }
    for line in String::from_utf8_lossy(&data[..end]).lines().take(n) {
        stdout.extend_from_slice(line.as_bytes());
        stdout.push(b'\n');
    }
    0
}

fn cmd_tail(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (n, files) = parse_n_flag(args, 10);
    let data = match read_inputs(&files, cwd, stdin, stderr, "tail") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    if n == 0 || data.is_empty() {
        return 0;
    }
    // Strip one optional trailing newline (matches str::lines() behavior), then find n lines from end.
    let trimmed = data.strip_suffix(b"\n").unwrap_or(&data);
    let mut start = 0usize;
    let mut count = 0usize;
    for idx in (0..trimmed.len()).rev() {
        if trimmed[idx] == b'\n' {
            count += 1;
            if count == n {
                start = idx + 1;
                break;
            }
        }
    }
    for line in String::from_utf8_lossy(&data[start..]).lines() {
        stdout.extend_from_slice(line.as_bytes());
        stdout.push(b'\n');
    }
    0
}

fn cmd_wc(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (mut show_l, mut show_w, mut show_c) = (false, false, false);
    let mut files = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'l' => show_l = true,
                    'w' => show_w = true,
                    'c' | 'm' => show_c = true,
                    _ => {}
                }
            }
        } else {
            files.push(a.clone());
        }
    }
    if !show_l && !show_w && !show_c {
        show_l = true;
        show_w = true;
        show_c = true;
    }
    let format_counts = |l: usize, w: usize, c: usize, label: Option<&str>| {
        let mut parts = Vec::new();
        if show_l { parts.push(l.to_string()); }
        if show_w { parts.push(w.to_string()); }
        if show_c { parts.push(c.to_string()); }
        match label {
            Some(name) => format!("{} {name}", parts.join(" ")),
            None => parts.join(" "),
        }
    };
    let count_bytes = |data: &[u8]| {
        let l = data.iter().filter(|&&b| b == b'\n').count();
        let w = String::from_utf8_lossy(data).split_whitespace().count();
        let c = data.len();
        (l, w, c)
    };
    if files.is_empty() {
        let (l, w, c) = count_bytes(stdin);
        let _ = writeln!(stdout, "{}", format_counts(l, w, c, None));
        return 0;
    }
    let (mut tot_l, mut tot_w, mut tot_c) = (0usize, 0usize, 0usize);
    let mut rc = 0;
    for f in &files {
        let data = if f == "-" {
            stdin.to_vec()
        } else {
            let p = resolve_path(cwd, f);
            match std::fs::read(&p) {
                Ok(b) => b,
                Err(e) => {
                    let _ = writeln!(stderr, "wc: {f}: {e}");
                    rc = 1;
                    continue;
                }
            }
        };
        let (l, w, c) = count_bytes(&data);
        tot_l += l;
        tot_w += w;
        tot_c += c;
        let _ = writeln!(stdout, "{}", format_counts(l, w, c, Some(f)));
    }
    if files.len() > 1 {
        let _ = writeln!(stdout, "{}", format_counts(tot_l, tot_w, tot_c, Some("total")));
    }
    rc
}

enum GrepMatcher<'a> {
    Regex(Regex),
    FixedExact(&'a str),
    FixedAsciiCI(Vec<u8>),
    FixedUnicodeCI(String),
}

impl<'a> GrepMatcher<'a> {
    fn build(pattern: &'a str, fixed: bool, ignore_case: bool, stderr: &mut Vec<u8>) -> Result<Self, i32> {
        if !fixed {
            match RegexBuilder::new(pattern).case_insensitive(ignore_case).build() {
                Ok(r) => Ok(Self::Regex(r)),
                Err(e) => {
                    let _ = writeln!(stderr, "grep: invalid regex '{pattern}': {e}");
                    Err(2)
                }
            }
        } else if !ignore_case {
            Ok(Self::FixedExact(pattern))
        } else if pattern.is_ascii() {
            Ok(Self::FixedAsciiCI(pattern.as_bytes().iter().map(u8::to_ascii_lowercase).collect()))
        } else {
            Ok(Self::FixedUnicodeCI(pattern.to_lowercase()))
        }
    }

    #[inline]
    fn is_match(&self, line: &str) -> bool {
        match self {
            Self::Regex(r) => r.is_match(line),
            Self::FixedExact(pat) => line.contains(pat),
            Self::FixedAsciiCI(needle) => {
                if needle.is_empty() {
                    return true;
                }
                let hay = line.as_bytes();
                if hay.len() < needle.len() {
                    return false;
                }
                let first = needle[0];
                let limit = hay.len() - needle.len();
                let mut i = 0;
                while i <= limit {
                    if hay[i].to_ascii_lowercase() == first
                        && hay[i..i + needle.len()].eq_ignore_ascii_case(needle)
                    {
                        return true;
                    }
                    i += 1;
                }
                false
            }
            Self::FixedUnicodeCI(pat_lower) => line.to_lowercase().contains(pat_lower),
        }
    }
}

fn grep_search_bytes(
    data: &[u8],
    prefix: Option<&str>,
    pattern: &str,
    matcher: &GrepMatcher<'_>,
    invert: bool,
    count_only: bool,
    line_num: bool,
    only_matching: bool,
    files_with_matches: bool,
    quiet: bool,
    stdout: &mut Vec<u8>,
) -> usize {
    let text = String::from_utf8_lossy(data);
    let mut matched = 0usize;
    for (idx, line) in text.lines().enumerate() {
        let hit = matcher.is_match(line);
        let ok = if invert { !hit } else { hit };
        if ok {
            matched += 1;
            if files_with_matches {
                if !quiet {
                    if let Some(p) = prefix {
                        let _ = writeln!(stdout, "{p}");
                    }
                }
                return matched;
            }
            if !quiet && !count_only {
                if only_matching {
                    if let GrepMatcher::Regex(r) = matcher {
                        for m in r.find_iter(line) {
                            if let Some(p) = prefix { let _ = write!(stdout, "{p}:"); }
                            if line_num { let _ = write!(stdout, "{}:", idx + 1); }
                            let _ = writeln!(stdout, "{}", m.as_str());
                        }
                    } else {
                        if let Some(p) = prefix { let _ = write!(stdout, "{p}:"); }
                        if line_num { let _ = write!(stdout, "{}:", idx + 1); }
                        let _ = writeln!(stdout, "{pattern}");
                    }
                } else {
                    if let Some(p) = prefix { let _ = write!(stdout, "{p}:"); }
                    if line_num { let _ = write!(stdout, "{}:", idx + 1); }
                    let _ = writeln!(stdout, "{line}");
                }
            }
        }
    }
    if count_only && !quiet {
        if let Some(p) = prefix { let _ = write!(stdout, "{p}:"); }
        let _ = writeln!(stdout, "{matched}");
    }
    matched
}

fn collect_search_files(display: &str, abs: &str, skip_git: bool, out: &mut Vec<(String, String)>) {
    let Ok(md) = fs::metadata(abs) else { return };
    if md.is_dir() {
        if let Ok(rd) = fs::read_dir(abs) {
            let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            for n in names {
                if skip_git && n == ".git" { continue; }
                let nd = if display == "." { n.clone() } else if display == "/" { format!("/{n}") } else { format!("{display}/{n}") };
                let na = if abs == "/" { format!("/{n}") } else { format!("{abs}/{n}") };
                collect_search_files(&nd, &na, skip_git, out);
            }
        }
    } else {
        out.push((display.to_string(), abs.to_string()));
    }
}

fn cmd_grep(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut ignore_case = false;
    let mut invert = false;
    let mut count_only = false;
    let mut line_num = false;
    let mut quiet = false;
    let mut fixed = false;
    let mut only_matching = false;
    let mut files_with_matches = false;
    let mut recursive = false;
    let mut positional = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "-e" && i + 1 < args.len() {
            positional.insert(0, args[i + 1].clone());
            i += 2;
            continue;
        }
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'i' => ignore_case = true,
                    'v' => invert = true,
                    'c' => count_only = true,
                    'n' => line_num = true,
                    'q' => quiet = true,
                    'F' => fixed = true,
                    'E' => fixed = false,
                    'o' => only_matching = true,
                    'l' => files_with_matches = true,
                    'r' | 'R' => recursive = true,
                    _ => {}
                }
            }
        } else {
            positional.push(a.clone());
        }
        i += 1;
    }
    if positional.is_empty() {
        let _ = writeln!(stderr, "grep: missing pattern");
        return 2;
    }
    let pattern = positional.remove(0);
    let matcher = match GrepMatcher::build(&pattern, fixed, ignore_case, stderr) {
        Ok(m) => m,
        Err(rc) => return rc,
    };
    if positional.is_empty() && !recursive {
        let n = grep_search_bytes(stdin, None, &pattern, &matcher, invert, count_only, line_num, only_matching, files_with_matches, quiet, stdout);
        return if n > 0 { 0 } else { 1 };
    }
    let targets = if positional.is_empty() { vec![".".to_string()] } else { positional };
    let mut files: Vec<(String, String)> = Vec::new();
    for t in &targets {
        let abs = resolve_path(cwd, t);
        if recursive {
            collect_search_files(t, &abs, false, &mut files);
        } else {
            files.push((t.clone(), abs));
        }
    }
    let multi = files.len() > 1 || recursive;
    let mut total = 0usize;
    for (disp, abs) in files {
        match fs::read(&abs) {
            Ok(bytes) => {
                let pfx = if multi || files_with_matches { Some(disp.as_str()) } else { None };
                total += grep_search_bytes(&bytes, pfx, &pattern, &matcher, invert, count_only, line_num, only_matching, files_with_matches, quiet, stdout);
            }
            Err(e) => {
                let _ = writeln!(stderr, "grep: {disp}: {e}");
                return 2;
            }
        }
    }
    if total > 0 { 0 } else { 1 }
}

fn cmd_rg(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut ignore_case = false;
    let mut fixed = false;
    let mut files_only = false;
    let mut count_only = false;
    let mut positional = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'i' => ignore_case = true,
                    'F' => fixed = true,
                    'l' => files_only = true,
                    'c' => count_only = true,
                    _ => {}
                }
            }
        } else {
            positional.push(a.clone());
        }
    }
    if positional.is_empty() {
        let _ = writeln!(stderr, "rg: missing pattern");
        return 2;
    }
    let pattern = positional.remove(0);
    let matcher = match GrepMatcher::build(&pattern, fixed, ignore_case, stderr) {
        Ok(m) => m,
        Err(rc) => return rc,
    };
    if positional.is_empty() && !stdin.is_empty() {
        let n = grep_search_bytes(stdin, None, &pattern, &matcher, false, count_only, true, false, files_only, false, stdout);
        return if n > 0 { 0 } else { 1 };
    }
    let roots = if positional.is_empty() { vec![".".to_string()] } else { positional };
    let mut files = Vec::new();
    for r in roots {
        let abs = resolve_path(cwd, &r);
        collect_search_files(&r, &abs, true, &mut files);
    }
    let mut total = 0usize;
    for (disp, abs) in files {
        if let Ok(bytes) = fs::read(&abs) {
            total += grep_search_bytes(&bytes, Some(&disp), &pattern, &matcher, false, count_only, true, false, files_only, false, stdout);
        }
    }
    if total > 0 { 0 } else { 1 }
}

fn cmd_sort(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut reverse = false;
    let mut numeric = false;
    let mut unique = false;
    let mut files = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'r' => reverse = true,
                    'n' => numeric = true,
                    'u' => unique = true,
                    _ => {}
                }
            }
        } else {
            files.push(a.clone());
        }
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, "sort") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    let text = String::from_utf8_lossy(&data);
    let mut lines: Vec<&str> = text.lines().collect();
    if numeric {
        let mut keyed: Vec<(f64, &str)> = lines
            .into_iter()
            .map(|l| (l.trim().parse::<f64>().unwrap_or(0.0), l))
            .collect();
        keyed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.1.cmp(b.1)));
        lines = keyed.into_iter().map(|(_, l)| l).collect();
    } else {
        lines.sort();
    }
    if reverse {
        lines.reverse();
    }
    if unique {
        lines.dedup();
    }
    for l in lines {
        stdout.extend_from_slice(l.as_bytes());
        stdout.push(b'\n');
    }
    0
}

fn cmd_uniq(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut count = false;
    let mut files = Vec::new();
    for a in args {
        if a == "-c" {
            count = true;
        } else if !a.starts_with('-') {
            files.push(a.clone());
        }
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, "uniq") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    let text = String::from_utf8_lossy(&data);
    let mut prev: Option<&str> = None;
    let mut run_len = 0usize;
    let flush = |out: &mut Vec<u8>, p: Option<&str>, n: usize| {
        if let Some(line) = p {
            if count {
                let _ = writeln!(out, "{n:>7} {line}");
            } else {
                let _ = writeln!(out, "{line}");
            }
        }
    };
    for line in text.lines() {
        if prev == Some(line) {
            run_len += 1;
        } else {
            flush(stdout, prev, run_len);
            prev = Some(line);
            run_len = 1;
        }
    }
    flush(stdout, prev, run_len);
    0
}

fn expand_tr_set(s: &str) -> Vec<char> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if i + 2 < chars.len() && chars[i + 1] == '-' {
            let start = chars[i] as u32;
            let end = chars[i + 2] as u32;
            if start <= end {
                for c in start..=end {
                    if let Some(ch) = char::from_u32(c) {
                        out.push(ch);
                    }
                }
            }
            i += 3;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn cmd_tr(args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut delete = false;
    let mut sets = Vec::new();
    for a in args {
        if a == "-d" {
            delete = true;
        } else {
            sets.push(a.clone());
        }
    }
    if sets.is_empty() {
        let _ = writeln!(stderr, "tr: missing operand");
        return 1;
    }
    let s1 = expand_tr_set(&sets[0]);
    if delete {
        if s1.iter().all(|c| c.is_ascii()) && stdin.is_ascii() {
            let mut del = [false; 128];
            for c in s1 {
                del[c as usize] = true;
            }
            stdout.reserve(stdin.len());
            for &b in stdin {
                if !del[b as usize] {
                    stdout.push(b);
                }
            }
            return 0;
        }
        let text = String::from_utf8_lossy(stdin);
        let del: BTreeSet<char> = s1.into_iter().collect();
        let mut buf = [0u8; 4];
        for ch in text.chars() {
            if !del.contains(&ch) {
                stdout.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
            }
        }
        return 0;
    }
    let s2 = sets.get(1).map(|s| expand_tr_set(s)).unwrap_or_default();
    if s2.is_empty() {
        stdout.extend_from_slice(stdin);
        return 0;
    }
    if s1.iter().all(|c| c.is_ascii()) && s2.iter().all(|c| c.is_ascii()) && stdin.is_ascii() {
        let mut lut: [u8; 128] = std::array::from_fn(|i| i as u8);
        let last = *s2.last().unwrap() as u8;
        // Iterate in reverse so first occurrence in s1 wins (matching iter().position())
        for (idx, &c) in s1.iter().enumerate().rev() {
            lut[c as usize] = s2.get(idx).map_or(last, |&r| r as u8);
        }
        stdout.reserve(stdin.len());
        for &b in stdin {
            stdout.push(lut[b as usize]);
        }
        return 0;
    }
    let text = String::from_utf8_lossy(stdin);
    let mut buf = [0u8; 4];
    for ch in text.chars() {
        let out_ch = if let Some(pos) = s1.iter().position(|&c| c == ch) {
            s2.get(pos).copied().unwrap_or(*s2.last().unwrap())
        } else {
            ch
        };
        stdout.extend_from_slice(out_ch.encode_utf8(&mut buf).as_bytes());
    }
    0
}

fn cmd_cut(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut delim = '\t';
    let mut fields: Vec<usize> = Vec::new();
    let mut files = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "-d" && i + 1 < args.len() {
            delim = args[i + 1].chars().next().unwrap_or('\t');
            i += 2;
        } else if let Some(rest) = args[i].strip_prefix("-d") {
            delim = rest.chars().next().unwrap_or('\t');
            i += 1;
        } else if args[i] == "-f" && i + 1 < args.len() {
            for p in args[i + 1].split(',') {
                if let Ok(n) = p.parse::<usize>() {
                    if n > 0 { fields.push(n - 1); }
                }
            }
            i += 2;
        } else if let Some(rest) = args[i].strip_prefix("-f") {
            for p in rest.split(',') {
                if let Ok(n) = p.parse::<usize>() {
                    if n > 0 { fields.push(n - 1); }
                }
            }
            i += 1;
        } else {
            files.push(args[i].clone());
            i += 1;
        }
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, "cut") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    let mut delim_buf = [0u8; 4];
    let delim_bytes = delim.encode_utf8(&mut delim_buf).as_bytes();
    let mut parts: Vec<&str> = Vec::new();
    for line in String::from_utf8_lossy(&data).lines() {
        parts.clear();
        parts.extend(line.split(delim));
        let mut first = true;
        for &idx in &fields {
            if let Some(val) = parts.get(idx) {
                if !first {
                    stdout.extend_from_slice(delim_bytes);
                }
                first = false;
                stdout.extend_from_slice(val.as_bytes());
            }
        }
        stdout.push(b'\n');
    }
    0
}

fn cmd_tee(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut append = false;
    let mut files = Vec::new();
    for a in args {
        if a == "-a" {
            append = true;
        } else {
            files.push(a.clone());
        }
    }
    stdout.extend_from_slice(stdin);
    let mut rc = 0;
    for f in files {
        let abs = resolve_path(cwd, &f);
        let r = if append {
            fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&abs)
                .and_then(|mut file| file.write_all(stdin))
        } else {
            fs::write(&abs, stdin)
        };
        if let Err(e) = r {
            let _ = writeln!(stderr, "tee: {f}: {e}");
            rc = 1;
        }
    }
    rc
}

pub fn glob_match(pattern: &str, text: &str) -> bool {
    if pattern.is_ascii() && text.is_ascii() {
        let p = pattern.as_bytes();
        let t = text.as_bytes();
        let (mut pi, mut ti) = (0, 0);
        let (mut star_p, mut star_t) = (None, 0);
        while ti < t.len() {
            if pi < p.len() && (p[pi] == b'?' || p[pi] == t[ti]) {
                pi += 1;
                ti += 1;
            } else if pi < p.len() && p[pi] == b'*' {
                star_p = Some(pi);
                star_t = ti;
                pi += 1;
            } else if let Some(sp) = star_p {
                pi = sp + 1;
                star_t += 1;
                ti = star_t;
            } else {
                return false;
            }
        }
        while pi < p.len() && p[pi] == b'*' {
            pi += 1;
        }
        return pi == p.len();
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0, 0);
    let (mut star_p, mut star_t) = (None, 0);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn walk_find(
    display_path: &str,
    abs_path: &str,
    name_pat: Option<&str>,
    want_type: Option<char>,
    stdout: &mut Vec<u8>,
) {
    let Ok(md) = fs::metadata(abs_path) else { return };
    let is_dir = md.is_dir();
    let type_ok = match want_type {
        Some('d') => is_dir,
        Some('f') => !is_dir,
        _ => true,
    };
    let base = display_path.rsplit('/').next().unwrap_or(display_path);
    let name_ok = match name_pat {
        Some(pat) => glob_match(pat, base),
        None => true,
    };
    if type_ok && name_ok {
        let _ = writeln!(stdout, "{display_path}");
    }
    if is_dir {
        if let Ok(rd) = fs::read_dir(abs_path) {
            let mut names: Vec<String> = rd
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            for n in names {
                let next_disp = if display_path == "/" {
                    format!("/{n}")
                } else {
                    format!("{display_path}/{n}")
                };
                let next_abs = if abs_path == "/" {
                    format!("/{n}")
                } else {
                    format!("{abs_path}/{n}")
                };
                walk_find(&next_disp, &next_abs, name_pat, want_type, stdout);
            }
        }
    }
}

fn cmd_find(args: &[String], cwd: &str, stdout: &mut Vec<u8>, _stderr: &mut Vec<u8>) -> i32 {
    let mut start = ".".to_string();
    let mut name_pat: Option<String> = None;
    let mut want_type: Option<char> = None;
    let mut i = 0;
    if i < args.len() && !args[i].starts_with('-') {
        start = args[i].clone();
        i += 1;
    }
    while i < args.len() {
        match args[i].as_str() {
            "-name" if i + 1 < args.len() => {
                name_pat = Some(args[i + 1].clone());
                i += 2;
            }
            "-type" if i + 1 < args.len() => {
                want_type = args[i + 1].chars().next();
                i += 2;
            }
            _ => i += 1,
        }
    }
    let abs = resolve_path(cwd, &start);
    walk_find(&start, &abs, name_pat.as_deref(), want_type, stdout);
    0
}

fn cmd_stat(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut rc = 0;
    for a in args {
        if a.starts_with('-') { continue; }
        let abs = resolve_path(cwd, a);
        match fs::metadata(&abs) {
            Ok(md) => {
                let kind = if md.is_dir() { "directory" } else { "regular file" };
                let _ = writeln!(stdout, "  File: {a}\n  Size: {}\tType: {kind}", md.len());
            }
            Err(e) => {
                let _ = writeln!(stderr, "stat: cannot stat '{a}': {e}");
                rc = 1;
            }
        }
    }
    rc
}

fn cmd_uname(args: &[String], stdout: &mut Vec<u8>) -> i32 {
    let all = args.iter().any(|a| a == "-a");
    if all {
        let _ = writeln!(stdout, "ChronologOS chronolog-wasm 1.0.0 cposix/v1 wasm32-wasip1");
    } else {
        let _ = writeln!(stdout, "ChronologOS");
    }
    0
}

fn cmd_test(cmd: &str, args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut slice = args;
    if cmd == "[" {
        if slice.last().map(String::as_str) != Some("]") {
            let _ = writeln!(stderr, "[: missing ']'");
            return 2;
        }
        slice = &slice[..slice.len() - 1];
    }
    if slice.is_empty() {
        return 1;
    }
    if slice[0] == "!" {
        return match cmd_test("test", &slice[1..], cwd, stderr) {
            0 => 1,
            1 => 0,
            error => error,
        };
    }
    if slice.len() == 1 {
        return if !slice[0].is_empty() { 0 } else { 1 };
    }
    if slice.len() == 2 {
        let op = slice[0].as_str();
        let val = &slice[1];
        let ok = match op {
            "-z" => val.is_empty(),
            "-n" => !val.is_empty(),
            "-e" => fs::metadata(resolve_path(cwd, val)).is_ok(),
            "-f" => fs::metadata(resolve_path(cwd, val)).map(|m| m.is_file()).unwrap_or(false),
            "-d" => fs::metadata(resolve_path(cwd, val)).map(|m| m.is_dir()).unwrap_or(false),
            "-s" => fs::metadata(resolve_path(cwd, val)).map(|m| m.len() > 0).unwrap_or(false),
            "-r" | "-w" | "-x" => {
                let wanted = match op {
                    "-r" => access::READ,
                    "-w" => access::WRITE,
                    _ => access::EXECUTE,
                };
                match access::access(&resolve_path(cwd, val)) {
                    Ok(bits) => bits & wanted != 0,
                    Err(e) => {
                        let _ = writeln!(stderr, "{cmd}: {val}: cannot read its permissions: {e}");
                        return 2;
                    }
                }
            }
            _ => false,
        };
        return if ok { 0 } else { 1 };
    }
    if slice.len() == 3 {
        let (a, op, b) = (&slice[0], slice[1].as_str(), &slice[2]);
        let ok = match op {
            "=" | "==" => a == b,
            "!=" => a != b,
            "-eq" => a.parse::<i64>().ok() == b.parse::<i64>().ok(),
            "-ne" => a.parse::<i64>().ok() != b.parse::<i64>().ok(),
            "-lt" => a.parse::<i64>().unwrap_or(0) < b.parse::<i64>().unwrap_or(0),
            "-le" => a.parse::<i64>().unwrap_or(0) <= b.parse::<i64>().unwrap_or(0),
            "-gt" => a.parse::<i64>().unwrap_or(0) > b.parse::<i64>().unwrap_or(0),
            "-ge" => a.parse::<i64>().unwrap_or(0) >= b.parse::<i64>().unwrap_or(0),
            _ => false,
        };
        return if ok { 0 } else { 1 };
    }
    2
}

fn cmd_diff(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut files = Vec::new();
    let mut opts = true;
    for arg in args {
        match arg.as_str() {
            "--" if opts => opts = false,
            "-u" | "--unified" if opts => continue,
            flag if opts && flag.starts_with('-') && flag != "-" => {
                let _ = writeln!(stderr, "diff: unsupported option {flag}");
                return 2;
            }
            path => files.push(path),
        }
    }
    let [old, new] = files.as_slice() else {
        let _ = writeln!(stderr, "usage: diff [-u] [--] old new");
        return 2;
    };
    let mut read = |path: &str| {
        if path == "-" {
            return Some(stdin.to_vec());
        }
        fs::read(resolve_path(cwd, path)).map_err(|e| {
            let _ = writeln!(stderr, "diff: {path}: {e}");
        }).ok()
    };
    let Some(a) = read(old) else { return 2; };
    let Some(b) = read(new) else { return 2; };
    if a == b { return 0; }
    crate::patch::diff(old, new, &a, &b, stdout);
    1
}

fn cmd_hashsum(is_sha256: bool, args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let files: Vec<String> = args.iter().filter(|a| !a.starts_with('-')).cloned().collect();
    if files.is_empty() {
        let hex = if is_sha256 { sdk::sha256_hex(stdin) } else { sdk::sha1_hex(stdin) };
        let _ = writeln!(stdout, "{hex}  -");
        return 0;
    }
    let mut rc = 0;
    for f in files {
        let abs = resolve_path(cwd, &f);
        match fs::read(&abs) {
            Ok(bytes) => {
                let hex = if is_sha256 { sdk::sha256_hex(&bytes) } else { sdk::sha1_hex(&bytes) };
                let _ = writeln!(stdout, "{hex}  {f}");
            }
            Err(e) => {
                let _ = writeln!(stderr, "hashsum: {f}: {e}");
                rc = 1;
            }
        }
    }
    rc
}

fn cmd_base64(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut decode = false;
    let mut files = Vec::new();
    for a in args {
        if a == "-d" || a == "--decode" {
            decode = true;
        } else if !a.starts_with('-') {
            files.push(a.clone());
        }
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, "base64") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    if decode {
        match sdk::b64_decode(&String::from_utf8_lossy(&data)) {
            Ok(raw) => {
                stdout.extend_from_slice(&raw);
                0
            }
            Err(e) => {
                let _ = writeln!(stderr, "base64: {e}");
                1
            }
        }
    } else {
        let _ = writeln!(stdout, "{}", sdk::b64_encode(&data));
        0
    }
}

fn cmd_basename(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(path) = args.first() else {
        let _ = writeln!(stderr, "basename: missing operand");
        return 1;
    };
    let trimmed = path.trim_end_matches('/');
    let mut base = trimmed.rsplit('/').next().unwrap_or(trimmed);
    if let Some(suf) = args.get(1) {
        if let Some(stripped) = base.strip_suffix(suf.as_str()) {
            base = stripped;
        }
    }
    let _ = writeln!(stdout, "{base}");
    0
}

fn cmd_dirname(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(path) = args.first() else {
        let _ = writeln!(stderr, "dirname: missing operand");
        return 1;
    };
    let trimmed = path.trim_end_matches('/');
    let dir = match trimmed.rfind('/') {
        Some(0) => "/",
        Some(i) => &trimmed[..i],
        None => ".",
    };
    let _ = writeln!(stdout, "{dir}");
    0
}

fn cmd_seq(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (start, step, end): (i64, i64, i64) = match args.len() {
        1 => (1, 1, args[0].parse().unwrap_or(0)),
        2 => (args[0].parse().unwrap_or(1), 1, args[1].parse().unwrap_or(0)),
        3 => (
            args[0].parse().unwrap_or(1),
            args[1].parse().unwrap_or(1),
            args[2].parse().unwrap_or(0),
        ),
        _ => {
            let _ = writeln!(stderr, "seq: usage: seq [first [incr]] last");
            return 1;
        }
    };
    if step == 0 {
        return 1;
    }
    let mut cur = start;
    let mut count = 0;
    while (step > 0 && cur <= end) || (step < 0 && cur >= end) {
        let _ = writeln!(stdout, "{cur}");
        cur += step;
        count += 1;
        if count > 100_000 {
            break;
        }
    }
    0
}

fn cmd_rev(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let data = match read_inputs(args, cwd, stdin, stderr, "rev") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    for line in String::from_utf8_lossy(&data).lines() {
        let rev: String = line.chars().rev().collect();
        let _ = writeln!(stdout, "{rev}");
    }
    0
}

fn cmd_sed(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut expr = None;
    let mut files = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "-e" && i + 1 < args.len() {
            expr = Some(args[i + 1].clone());
            i += 2;
        } else if expr.is_none() && !args[i].starts_with('-') {
            expr = Some(args[i].clone());
            i += 1;
        } else {
            files.push(args[i].clone());
            i += 1;
        }
    }
    let Some(script) = expr else {
        let _ = writeln!(stderr, "sed: missing expression");
        return 1;
    };
    let data = match read_inputs(&files, cwd, stdin, stderr, "sed") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    let text = String::from_utf8_lossy(&data);
    if let Some(rest) = script.strip_prefix('s') {
        let Some(delim) = rest.chars().next() else { return 1 };
        let parts: Vec<&str> = rest[delim.len_utf8()..].split(delim).collect();
        if parts.len() >= 2 {
            let from = parts[0];
            let to = parts[1];
            let flags = parts.get(2).copied().unwrap_or("");
            let global = flags.contains('g');
            let icase = flags.contains('i');
            let re = RegexBuilder::new(from).case_insensitive(icase).build().ok();
            for line in text.lines() {
                let replaced = if let Some(ref r) = re {
                    if global {
                        r.replace_all(line, to).into_owned()
                    } else {
                        r.replace(line, to).into_owned()
                    }
                } else if global {
                    line.replace(from, to)
                } else {
                    line.replacen(from, to, 1)
                };
                let _ = writeln!(stdout, "{replaced}");
            }
            return 0;
        }
    }
    stdout.extend_from_slice(&data);
    0
}

fn cmd_jq(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut raw = false;
    let mut filter = ".".to_string();
    let mut files = Vec::new();
    let mut got_filter = false;
    for a in args {
        if a == "-r" || a == "--raw-output" {
            raw = true;
        } else if !got_filter && !a.starts_with('-') {
            filter = a.clone();
            got_filter = true;
        } else if !a.starts_with('-') {
            files.push(a.clone());
        }
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, "jq") {
        Ok(b) => b,
        Err(rc) => return rc,
    };
    let val: Value = match serde_json::from_slice(&data) {
        Ok(v) => v,
        Err(e) => {
            let _ = writeln!(stderr, "jq: parse error: {e}");
            return 4;
        }
    };
    // Simple dot-path / chained index selector (e.g. `.`, `.foo.bar`, `.rows[0][1]`, `.items[0].name`)
    let mut cur = &val;
    let trimmed = filter.trim();
    if trimmed != "." {
        for part in trimmed.trim_start_matches('.').split('.') {
            if part.is_empty() { continue; }
            let mut rem = part;
            if let Some(bracket) = rem.find('[') {
                let key = &rem[..bracket];
                if !key.is_empty() {
                    cur = cur.get(key).unwrap_or(&Value::Null);
                }
                rem = &rem[bracket..];
                while let Some(rest) = rem.strip_prefix('[') {
                    if let Some(end) = rest.find(']') {
                        let idx_str = &rest[..end];
                        if let Ok(idx) = idx_str.parse::<usize>() {
                            cur = cur.get(idx).unwrap_or(&Value::Null);
                        }
                        rem = &rest[end + 1..];
                    } else {
                        break;
                    }
                }
            } else {
                cur = cur.get(part).unwrap_or(&Value::Null);
            }
        }
    }
    if raw {
        if let Some(s) = cur.as_str() {
            let _ = writeln!(stdout, "{s}");
            return 0;
        }
    }
    let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(cur).unwrap_or_default());
    0
}

fn cmd_date(stdout: &mut Vec<u8>) -> i32 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = writeln!(stdout, "{secs}");
    0
}

fn account_fields(user: &serde_json::Value) -> Option<(String, i32)> {
    Some((user.get("user")?.as_str()?.to_owned(), user.get("uid")?.as_i64()?.try_into().ok()?))
}

fn current_user(identity: &ProcessIdentity) -> (String, i32) {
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
    let account = if let Some(operand) = args.iter().find(|arg| !arg.starts_with('-')) {
        if matches!(operand.as_str(), "root" | "0") {
            Some(("root".into(), 0))
        } else {
            let selector = operand.parse::<i32>().map(UserLookup::Uid).unwrap_or(UserLookup::Name(operand));
            lookup_users(selector).ok().as_ref().and_then(account_fields)
        }
    } else {
        Some(current_user(identity))
    };
    let Some((user, uid)) = account else {
        let _ = writeln!(stderr, "id: no such user");
        return 1;
    };
    let (gid, group) = if uid == 0 { (0, "root") } else { (1000, "users") };
    if args.iter().any(|a| a == "-u") {
        let _ = writeln!(stdout, "{uid}");
    } else if args.iter().any(|a| a == "-un") {
        let _ = writeln!(stdout, "{user}");
    } else if args.iter().any(|a| a == "-g") {
        let _ = writeln!(stdout, "{gid}");
    } else {
        let _ = writeln!(stdout, "uid={uid}({user}) gid={gid}({group}) groups={gid}({group})");
    }
    0
}

fn cmd_who(identity: &ProcessIdentity, stdout: &mut Vec<u8>) -> i32 {
    for (user, uid) in list_users(identity) {
        let _ = writeln!(stdout, "{user:<16} uid={uid:<6} pts/0");
    }
    0
}

fn cmd_mktemp(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let is_dir = args.iter().any(|a| a == "-d");
    let template = args.iter().find(|a| !a.starts_with('-')).map(String::as_str);
    let base_dir = if let Some(t) = template {
        if t.contains('/') {
            let abs = resolve_path(cwd, t);
            abs.rsplit_once('/').map(|(d, _)| d.to_string()).unwrap_or_else(|| "/tmp".to_string())
        } else {
            "/tmp".to_string()
        }
    } else {
        "/tmp".to_string()
    };
    let prefix = template
        .and_then(|t| t.rsplit('/').next())
        .map(|s| s.trim_end_matches('X'))
        .filter(|s| !s.is_empty())
        .unwrap_or("tmp.");
    for n in 1..=9999u32 {
        let path = format!("{base_dir}/{prefix}{n:04}");
        if Path::new(&path).exists() {
            continue;
        }
        let res = if is_dir {
            fs::create_dir_all(&path)
        } else {
            fs::write(&path, b"")
        };
        match res {
            Ok(()) => {
                let _ = writeln!(stdout, "{path}");
                return 0;
            }
            Err(e) => {
                let _ = writeln!(stderr, "mktemp: {path}: {e}");
                return 1;
            }
        }
    }
    let _ = writeln!(stderr, "mktemp: could not create temp entry");
    1
}

fn cmd_readlink(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let canon = args.iter().any(|a| a == "-f");
    let targets: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if targets.is_empty() {
        let _ = writeln!(stderr, "readlink: missing operand");
        return 1;
    }
    let mut rc = 0;
    for t in targets {
        let abs = resolve_path(cwd, t);
        if canon {
            let _ = writeln!(stdout, "{abs}");
        } else if let Ok(dest) = fs::read_link(&abs) {
            let _ = writeln!(stdout, "{}", dest.display());
        } else {
            rc = 1;
        }
    }
    rc
}

fn cmd_chmod(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut force = false;
    let mut mode_seen = false;
    let mut paths = Vec::new();
    for a in args {
        if !mode_seen && a.starts_with('-') && a.len() > 1 && !a.chars().skip(1).all(|c| matches!(c, 'r' | 'w' | 'x' | 'X' | 's' | 't' | 'u' | 'g' | 'o' | 'a')) {
            if a == "-f" || a == "--silent" || a == "--quiet" {
                force = true;
            }
            continue;
        }
        if !mode_seen {
            mode_seen = true;
            continue;
        }
        paths.push(a);
    }
    if !mode_seen || paths.is_empty() {
        let _ = writeln!(stderr, "chmod: missing operand");
        return 1;
    }
    let mut rc = 0;
    for p in paths {
        let full = resolve_path(cwd, p);
        if !Path::new(&full).exists() {
            if !force {
                let _ = writeln!(stderr, "chmod: cannot access '{p}': No such file or directory");
                rc = 1;
            }
        }
    }
    rc
}

fn cmd_ln(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> i32 {
    let mut force = false;
    let mut symbolic = false;
    let mut pos = Vec::new();
    for a in args {
        if a.starts_with('-') && a.len() > 1 && pos.is_empty() {
            for ch in a.chars().skip(1) {
                match ch {
                    'f' => force = true,
                    's' => symbolic = true,
                    'n' | 'v' => {}
                    _ => {}
                }
            }
        } else {
            pos.push(a);
        }
    }
    if pos.len() < 2 {
        let _ = writeln!(stderr, "ln: missing file operand");
        return 1;
    }
    let src = resolve_path(cwd, pos[0]);
    let dst_raw = resolve_path(cwd, pos[1]);
    let dst = if Path::new(&dst_raw).is_dir() {
        let base = Path::new(&src).file_name().and_then(|s| s.to_str()).unwrap_or("link");
        format!("{}/{}", dst_raw.trim_end_matches('/'), base)
    } else {
        dst_raw
    };
    if Path::new(&dst).exists() {
        if !force {
            let _ = writeln!(stderr, "ln: failed to create link '{}': File exists", pos[1]);
            return 1;
        }
        let _ = fs::remove_file(&dst);
    }
    if !Path::new(&src).exists() {
        if symbolic {
            // Dangling symbolic target in WASI VFS: record empty placeholder only if target missing fails cleanly.
            let _ = writeln!(stderr, "ln: target '{}' does not exist", pos[0]);
        } else {
            let _ = writeln!(stderr, "ln: failed to access '{}': No such file or directory", pos[0]);
        }
        return 1;
    }
    match fs::read(&src).and_then(|bytes| fs::write(&dst, bytes)) {
        Ok(()) => 0,
        Err(e) => {
            let _ = writeln!(stderr, "ln: {e}");
            1
        }
    }
}

fn cmd_file(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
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
        let _ = writeln!(stdout, "{p}: {desc}");
    }
    rc
}

fn parse_dd_size(s: &str) -> Option<usize> {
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
    num.parse::<usize>().ok()?.checked_mul(mult)
}

fn cmd_dd(args: &[String], cwd: &str, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (mut if_path, mut of_path) = (None::<String>, None::<String>);
    let (mut ibs, mut obs) = (512usize, 512usize);
    let (mut count, mut skip, mut seek) = (None::<usize>, 0usize, 0usize);
    let mut status_none = false;
    for a in args {
        let Some((k, v)) = a.split_once('=') else {
            let _ = writeln!(stderr, "dd: unrecognized operand '{a}'");
            return 1;
        };
        match k {
            "if" => if_path = Some(v.to_string()),
            "of" => of_path = Some(v.to_string()),
            "bs" => {
                let Some(n) = parse_dd_size(v).filter(|&n| n > 0) else { let _ = writeln!(stderr, "dd: invalid bs '{v}'"); return 1; };
                ibs = n; obs = n;
            }
            "ibs" => { let Some(n) = parse_dd_size(v).filter(|&n| n > 0) else { return 1; }; ibs = n; }
            "obs" => { let Some(n) = parse_dd_size(v).filter(|&n| n > 0) else { return 1; }; obs = n; }
            "count" => { let Some(n) = parse_dd_size(v) else { return 1; }; count = Some(n); }
            "skip" => { let Some(n) = parse_dd_size(v) else { return 1; }; skip = n; }
            "seek" => { let Some(n) = parse_dd_size(v) else { return 1; }; seek = n; }
            "status" => status_none = v == "none" || v == "noxfer",
            "conv" | "iflag" | "oflag" => {}
            _ => { let _ = writeln!(stderr, "dd: unrecognized operand '{a}'"); return 1; }
        }
    }
    let want = count.and_then(|c| c.checked_mul(ibs));
    let data: Vec<u8> = match if_path.as_deref() {
        None => {
            let start = skip.saturating_mul(ibs).min(stdin.len());
            let slice = &stdin[start..];
            match want { Some(n) => slice[..n.min(slice.len())].to_vec(), None => slice.to_vec() }
        }
        Some("/dev/zero") => vec![0u8; want.unwrap_or(0).min(16 * 1024 * 1024)],
        Some("/dev/null") => Vec::new(),
        Some("/dev/urandom") | Some("/dev/random") => {
            let n = want.unwrap_or(0).min(16 * 1024 * 1024);
            let mut out = vec![0u8; n];
            let mut st = 0x9e37_79b9_7f4a_7c15u64 ^ (n as u64);
            for b in &mut out {
                st ^= st >> 12; st ^= st << 25; st ^= st >> 27;
                *b = (st.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 56) as u8;
            }
            out
        }
        Some(p) => {
            let abs = resolve_path(cwd, p);
            let raw = match fs::read(&abs) {
                Ok(b) => b,
                Err(e) => { let _ = writeln!(stderr, "dd: failed to open '{p}': {e}"); return 1; }
            };
            let start = skip.saturating_mul(ibs).min(raw.len());
            let slice = &raw[start..];
            match want { Some(n) => slice[..n.min(slice.len())].to_vec(), None => slice.to_vec() }
        }
    };
    let nbytes = data.len();
    if let Some(p) = of_path {
        if p != "/dev/null" {
            let abs = resolve_path(cwd, &p);
            let out_bytes = if seek > 0 {
                let offset = seek.saturating_mul(obs);
                let mut existing = fs::read(&abs).unwrap_or_default();
                if existing.len() < offset + data.len() { existing.resize(offset + data.len(), 0); }
                existing[offset..offset + data.len()].copy_from_slice(&data);
                existing
            } else {
                data
            };
            if let Err(e) = fs::write(&abs, &out_bytes) {
                let _ = writeln!(stderr, "dd: failed to write '{p}': {e}");
                return 1;
            }
        }
    } else {
        stdout.extend_from_slice(&data);
    }
    if !status_none {
        let _ = writeln!(stderr, "{}+{} records in\n{}+{} records out\n{} bytes copied",
            nbytes / ibs, usize::from(nbytes % ibs != 0),
            nbytes / obs, usize::from(nbytes % obs != 0), nbytes);
    }
    0
}

fn cmd_help(env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> i32 {
    let _ = writeln!(stdout, "Chronolog OS shell (Wasm POSIX)");
    let _ = writeln!(stdout, "  Files:    ls, ll, la, cd, pwd, cat, head, tail, mkdir, touch, cp, mv, rm, find, stat, file, chmod, ln, realpath");
    let _ = writeln!(stdout, "  Text:     echo, printf, grep, rg, awk, sed, jq, sort, uniq, wc, cut, tr, diff, patch, tee, xargs");
    let _ = writeln!(stdout, "  Archives: tar, gzip, gunzip, zcat, zstd, base64, sha256sum, sha1sum");
    let _ = writeln!(stdout, "  System:   which, env, whoami, id, date, uname, git, chronolog, pkg, help");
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

fn cmd_which(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> i32 {
    let builtins = [
        "echo", "printf", "pwd", "true", "false", "cat", "ls", "ll", "la", "help", "mkdir", "rm", "rmdir", "touch",
        "cp", "mv", "head", "tail", "wc", "grep", "rg", "awk", "xargs", "sort", "uniq", "tr",
        "cut", "tee", "find", "stat", "uname", "whoami", "id", "groups", "who", "w", "mktemp",
        "readlink", "env", "test", "[", "cmp", "comm", "realpath", "diff", "patch", "sha256sum",
        "sha1sum", "base64", "sleep", "basename", "dirname", "seq", "rev", "sed", "jq", "date",
        "tar", "gzip", "gunzip", "zcat", "zstd", "unzstd", "zstdcat", "which", "chronolog", "pkg", "sudo", "git",
        "chmod", "ln", "file", "dd", "timeout",
        "cd", "export", "unset", "set", "exit", "eval", "return", "local", "source", ".", "shift",
        "read", "trap", "kill", ":",
    ];
    let py_tools = ["pip", "pip3", "pytest"];
    let native_tools = ["npm", "npx", "curl", "wget", "make", "unzip", "zip"];
    let dynamic_pkgs: BTreeMap<String, String> = env
        .get("CHRONOLOG_PACKAGES")
        .and_then(|raw| serde_json::from_str::<BTreeMap<String, String>>(raw).ok())
        .unwrap_or_default();
    let has_py = dynamic_pkgs.contains_key("python3") || Path::new("/pkg/python3").exists();
    let has_tools = dynamic_pkgs.contains_key("chronolog-tools") || Path::new("/pkg/chronolog-tools").exists();
    let mut rc = 0;
    for a in args {
        let pkg_name = a.strip_prefix("/pkg/").unwrap_or(a);
        if dynamic_pkgs.contains_key(pkg_name) || Path::new(&format!("/pkg/{pkg_name}")).exists() {
            let _ = writeln!(stdout, "/pkg/{pkg_name}");
        } else if has_tools && native_tools.contains(&pkg_name) {
            let _ = writeln!(stdout, "/pkg/chronolog-tools/{pkg_name}");
        } else if has_py && py_tools.contains(&pkg_name) {
            let _ = writeln!(stdout, "/pkg/python3/{pkg_name}");
        } else if builtins.contains(&a.as_str()) {
            let _ = writeln!(stdout, "builtin:{a}");
        } else {
            rc = 1;
        }
    }
    rc
}
