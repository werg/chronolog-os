//! `install`, and the small commands of GNU's coreutils that build scripts call beside it.
use crate::coreutils::{destinations, new_mode, read_inputs, reason, resolve_path, Given};
use crate::support::unsupported;
use crate::{access, links};
use crate::input::Input;
use std::fs;
use std::io::Write;
use std::path::Path;

pub fn run(cmd: &str, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let done = match cmd {
        "install" => return install(args, cwd, stdout, stderr),
        "unlink" => unlink(args, cwd),
        "truncate" => truncate(args, cwd, stderr),
        "expand" => return expand(args, cwd, stdin, stdout, stderr),
        "fold" => return fold(args, cwd, stdin, stdout, stderr),
        // A process has one core, and what it writes is there for the next one
        "nproc" if args.is_empty() || args == ["--all"] => {
            let _ = writeln!(stdout, "1");
            Ok(())
        }
        "sync" if args.iter().all(|a| !a.starts_with('-')) => Ok(()),
        _ => Err(unsupported(format!("unsupported option {}", args[0]))),
    };
    match done {
        Ok(()) => 0,
        Err(e) => {
            let _ = writeln!(stderr, "{cmd}: {e}");
            1
        }
    }
}

/// `install [-CDpTv] [-m mode] [-t dir] file... to` and `install -d dir...`. Files get the mode
/// 755, whatever theirs is, and are new ones: a link at the place is replaced, not followed.
fn install(args: &[String], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("install", args, "cCdDpTv", "mt", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "install: {message}");
        1
    };
    let spec = given.value('m').unwrap_or("755");
    let Some(mode) = new_mode(spec, 0, given.has('d')) else { return fail(format!("invalid mode '{spec}'")) };
    if given.names.is_empty() { return fail("missing file operand".into()); }
    let mut rc = 0;
    if given.has('d') {
        for name in &given.names {
            let path = resolve_path(cwd, name);
            let new = !Path::new(&path).is_dir();
            let made = fs::create_dir_all(&path).map_err(|e| format!("cannot create directory '{name}': {}", reason(&e)))
                .and_then(|()| access::set_mode(&path, mode).map_err(|e| format!("cannot change permissions of '{name}': {e}")));
            match made {
                Ok(_) if new && given.has('v') => { let _ = writeln!(stdout, "install: creating directory '{name}'"); }
                Ok(_) => {}
                Err(e) => rc = fail(e),
            }
        }
        return rc;
    }
    if given.has('D') {
        // The directories above the new file, or the one that -t names
        let dir = match given.value('t') {
            Some(dir) => Some(dir),
            None if given.names.len() == 2 => given.names[1].rsplit_once('/').map(|(dir, _)| dir),
            None => None,
        };
        if let Some(dir) = dir.filter(|dir| !dir.is_empty()) {
            if let Err(e) = fs::create_dir_all(resolve_path(cwd, dir)) { return fail(format!("cannot create directory '{dir}': {}", reason(&e))); }
        }
    }
    let Some(pairs) = destinations("install", &given, cwd, stderr) else { return 1 };
    for (from, to) in pairs {
        let (src, dst) = (resolve_path(cwd, &from), resolve_path(cwd, &to));
        let mut fail = |message: String| {
            let _ = writeln!(stderr, "install: {message}");
            rc = 1;
        };
        let (meta, data) = match fs::metadata(&src) {
            Ok(meta) if meta.is_dir() => {
                fail(format!("omitting directory '{from}'"));
                continue;
            }
            Err(e) => {
                fail(format!("cannot stat '{from}': {}", reason(&e)));
                continue;
            }
            Ok(meta) => match fs::read(&src) {
                Ok(data) => (meta, data),
                Err(e) => {
                    fail(format!("cannot open '{from}' for reading: {}", reason(&e)));
                    continue;
                }
            },
        };
        if to.ends_with('/') {
            fail(format!("cannot create regular file '{to}': Not a directory"));
            continue;
        }
        if links::resolved(&src) == links::resolved(&dst) && !fs::symlink_metadata(&dst).is_ok_and(|m| m.is_symlink()) {
            fail(format!("'{from}' and '{to}' are the same file"));
            continue;
        }
        // -C: what is there already with the same bytes keeps its time
        let same = given.has('C') && fs::symlink_metadata(&dst).is_ok_and(|m| m.is_file()) && fs::read(&dst).is_ok_and(|old| old == data);
        let written = if same { Ok(()) } else {
            let removed = if links::is_there(&dst) { fs::remove_file(&dst) } else { Ok(()) };
            removed.and_then(|()| fs::write(&dst, &data))
                .and_then(|()| if given.has('p') { links::set_time(&dst, meta.modified()?) } else { Ok(()) })
        };
        if let Err(e) = written {
            fail(format!("cannot create regular file '{to}': {}", reason(&e)));
        } else if let Err(e) = access::set_mode(&dst, mode) {
            fail(format!("setting permissions for '{to}': {e}"));
        } else if given.has('v') && !same {
            let _ = writeln!(stdout, "'{from}' -> '{to}'");
        }
    }
    rc
}

/// `unlink file`: one name, and no option.
fn unlink(args: &[String], cwd: &str) -> Result<(), String> {
    let args = if args.first().is_some_and(|a| a == "--") { &args[1..] } else { args };
    let [name] = args else { return Err(args.get(1).map_or("missing operand".into(), |extra| format!("extra operand '{extra}'"))) };
    let path = resolve_path(cwd, name);
    fs::remove_file(&path).map_err(|e| format!("cannot unlink '{name}': {}", reason(&e)))?;
    access::forget(&path);
    Ok(())
}

/// `truncate [-c] -s [+-]size[KMG] file...` or `-r file`.
fn truncate(args: &[String], cwd: &str, stderr: &mut Vec<u8>) -> Result<(), String> {
    let Some(given) = Given::read("truncate", args, "c", "sr", stderr) else { return Err("no file was changed".into()) };
    if given.names.is_empty() { return Err("missing file operand".into()); }
    let (sign, size) = match (given.value('s'), given.value('r')) {
        (Some(text), None) => {
            let sign = text.chars().next().filter(|c| matches!(c, '+' | '-'));
            let digits = text.trim_start_matches(['+', '-']);
            let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
            let unit = match &digits[end..] {
                "" => 1,
                "K" | "KiB" => 1 << 10,
                "M" | "MiB" => 1 << 20,
                "G" | "GiB" => 1 << 30,
                _ => return Err(format!("Invalid number: '{text}'")),
            };
            let size = digits[..end].parse::<u64>().ok().and_then(|n| n.checked_mul(unit)).ok_or(format!("Invalid number: '{text}'"))?;
            (sign, size)
        }
        (None, Some(file)) => {
            let meta = fs::metadata(resolve_path(cwd, file)).map_err(|e| format!("cannot stat '{file}': {}", reason(&e)))?;
            (None, meta.len())
        }
        _ => return Err("you must specify either '--size' or '--reference'".into()),
    };
    for name in &given.names {
        let path = resolve_path(cwd, name);
        if given.has('c') && !Path::new(&path).exists() { continue; }
        let changed = fs::OpenOptions::new().write(true).create(true).truncate(false).open(&path).and_then(|file| {
            let old = file.metadata()?.len();
            file.set_len(match sign {
                Some('+') => old.saturating_add(size),
                Some(_) => old.saturating_sub(size),
                None => size,
            })
        });
        changed.map_err(|e| format!("cannot open '{name}' for writing: {}", reason(&e)))?;
    }
    Ok(())
}

/// The number a letter was given, or `usual`; None after a message.
fn count(cmd: &str, given: &Given, letter: char, usual: usize, stderr: &mut Vec<u8>) -> Option<usize> {
    let text = given.value(letter).unwrap_or_default();
    if text.is_empty() { return Some(usual); }
    let number = text.parse().ok().filter(|n| *n > 0);
    if number.is_none() { let _ = writeln!(stderr, "{cmd}: invalid number '{text}'"); }
    number
}

/// `expand [-i] [-t columns] [file...]`: tabs become blanks.
fn expand(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("expand", args, "i", "t", stderr) else { return 1 };
    let Some(width) = count("expand", &given, 't', 8, stderr) else { return 1 };
    let data = match read_inputs(&given.names, cwd, stdin, stderr, "expand") {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    let (mut column, mut before_text) = (0, true);
    for byte in data.iter() {
        match byte {
            b'\t' if before_text || !given.has('i') => {
                let blanks = width - column % width;
                stdout.resize(stdout.len() + blanks, b' ');
                column += blanks;
                continue;
            }
            b'\n' => (column, before_text) = (0, true),
            b'\x08' => column = column.saturating_sub(1),
            _ => {
                before_text &= matches!(byte, b' ' | b'\t');
                column += if *byte == b'\t' { width - column % width } else { 1 };
            }
        }
        stdout.push(*byte);
    }
    0
}

/// `fold [-s] [-w width] [file...]`: long lines are broken, with -s after a blank.
fn fold(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("fold", args, "bs", "w", stderr) else { return 1 };
    let Some(width) = count("fold", &given, 'w', 80, stderr) else { return 1 };
    let data = match read_inputs(&given.names, cwd, stdin, stderr, "fold") {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    if !given.has('b') && data.iter().any(|b| matches!(b, b'\t' | b'\x08' | b'\r') || !b.is_ascii()) {
        let _ = writeln!(stderr, "fold: {}", unsupported("only ASCII text without tabs is folded by columns; -b counts bytes"));
        return 1;
    }
    for line in data.split_inclusive(|b| *b == b'\n') {
        let (mut line, end) = line.strip_suffix(b"\n").map_or((line, &b""[..]), |line| (line, b"\n"));
        while line.len() > width {
            let blank = if given.has('s') { line[..width].iter().rposition(|b| *b == b' ').map(|at| at + 1) } else { None };
            let (first, rest) = line.split_at(blank.unwrap_or(width));
            stdout.extend_from_slice(first);
            stdout.push(b'\n');
            line = rest;
        }
        stdout.extend_from_slice(line);
        stdout.extend_from_slice(end);
    }
    0
}
