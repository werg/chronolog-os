//! `xxd` and `hexdump`.
use crate::coreutils::{reason, resolve_path, Given};
use crate::input::Input;
use crate::support::unsupported;
use crate::files as fs;
use std::io::Write;

/// A count as both take it: `16`, `0x10`, and `2k` for hexdump.
fn number(text: &str) -> Option<usize> {
    let (text, times) = match text.char_indices().last()? {
        (at, 'k') => (&text[..at], 1 << 10),
        (at, 'm') => (&text[..at], 1 << 20),
        _ => (text, 1),
    };
    let n = match text.strip_prefix("0x") { Some(hex) => usize::from_str_radix(hex, 16), None => text.parse() }.ok()?;
    n.checked_mul(times)
}

fn shown(b: u8) -> char { if (0x20..0x7f).contains(&b) { b as char } else { '.' } }

pub fn xxd(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("xxd", args, "pruib", "lscg", stderr) else { return 1 };
    let count = |letter| match given.value(letter) { None => Some(None), Some(text) => number(text).map(Some) };
    let (Some(length), Some(skip), Some(columns), Some(group)) = (count('l'), count('s'), count('c'), count('g')) else {
        let _ = writeln!(stderr, "xxd: {}", unsupported("a count it does not take"));
        return 1;
    };
    let name = given.names.first().map_or("-", String::as_str);
    let data = if name == "-" { Ok(stdin.to_vec()) } else { fs::read(resolve_path(cwd, name)) };
    let data = match data {
        Ok(data) => data,
        Err(e) => {
            let _ = writeln!(stderr, "xxd: {name}: {}", reason(&e));
            return 2;
        }
    };
    let mut out = Vec::new();
    if given.has('r') {
        back(&data, given.has('p'), &mut out);
    } else {
        let from = skip.unwrap_or(0).min(data.len());
        let data = &data[from..from + length.unwrap_or(usize::MAX).min(data.len() - from)];
        let hex = |b: u8| if given.has('u') { format!("{b:02X}") } else { format!("{b:02x}") };
        if given.has('i') {
            let plain: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            if name != "-" { let _ = writeln!(out, "unsigned char {}{plain}[] = {{", if plain.starts_with(|c: char| c.is_ascii_digit()) { "__" } else { "" }); }
            let width = columns.filter(|n| *n > 0).unwrap_or(12);
            let lines: Vec<String> = data.chunks(width).map(|line| format!("  {}", line.iter().map(|b| format!("0x{}", hex(*b))).collect::<Vec<_>>().join(", "))).collect();
            if !lines.is_empty() { let _ = writeln!(out, "{}", lines.join(",\n")); }
            if name != "-" { let _ = writeln!(out, "}};\nunsigned int {plain}_len = {};", data.len()); }
        } else if given.has('p') {
            let width = match columns { None => 30, Some(0) => usize::MAX, Some(n) => n };
            for line in data.chunks(width) { let _ = writeln!(out, "{}", line.iter().map(|b| hex(*b)).collect::<String>()); }
        } else {
            let bits = given.has('b');
            let width = columns.filter(|n| *n > 0).unwrap_or(if bits { 6 } else { 16 });
            let group = match group { None => if bits { 1 } else { 2 }, Some(0) => width, Some(n) => n };
            let digits = if bits { 8 } else { 2 };
            let whole = width * digits + width.div_ceil(group);
            for (i, line) in data.chunks(width).enumerate() {
                let mut text = String::new();
                for part in line.chunks(group) {
                    for b in part { if bits { text += &format!("{b:08b}"); } else { text += &hex(*b); } }
                    text.push(' ');
                }
                let _ = writeln!(out, "{:08x}: {text:<whole$} {}", from + i * width, line.iter().map(|b| shown(*b)).collect::<String>());
            }
        }
    }
    match given.names.get(1) {
        Some(file) => if let Err(e) = fs::write(resolve_path(cwd, file), &out) {
            let _ = writeln!(stderr, "xxd: {file}: {}", reason(&e));
            return 3;
        },
        None => stdout.extend(out),
    }
    0
}

/// `xxd -r`: the bytes that its output tells of, each line's at its place.
fn back(text: &[u8], plain: bool, out: &mut Vec<u8>) {
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    if plain {
        let digits: Vec<u8> = text.iter().filter_map(|b| digit(*b)).collect();
        out.extend(digits.chunks_exact(2).map(|two| two[0] << 4 | two[1]));
        return;
    }
    for line in text.split(|b| *b == b'\n') {
        let Some(colon) = line.iter().position(|b| *b == b':') else { continue };
        let Some(at) = std::str::from_utf8(&line[..colon]).ok().and_then(|at| usize::from_str_radix(at.trim(), 16).ok()) else { continue };
        // The text beside the bytes comes after two blanks
        let rest = &line[colon + 1..];
        let rest = rest.strip_prefix(b" ").unwrap_or(rest);
        let end = rest.windows(2).position(|two| two == b"  ").unwrap_or(rest.len());
        let digits: Vec<u8> = rest[..end].iter().filter_map(|b| digit(*b)).collect();
        if out.len() < at { out.resize(at, 0); }
        out.truncate(at);
        out.extend(digits.chunks_exact(2).map(|two| two[0] << 4 | two[1]));
    }
}

pub fn hexdump(canonical: bool, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("hexdump", args, "Cvx", "ns", stderr) else { return 1 };
    let count = |letter| match given.value(letter) { None => Some(None), Some(text) => number(text).map(Some) };
    let (Some(length), Some(skip)) = (count('n'), count('s')) else {
        let _ = writeln!(stderr, "hexdump: {}", unsupported("a count it does not take"));
        return 1;
    };
    let (mut data, mut rc) = (Vec::new(), 0);
    if given.names.is_empty() { data.extend_from_slice(stdin); }
    for name in &given.names {
        match fs::read(resolve_path(cwd, name)) {
            Ok(more) => data.extend(more),
            Err(e) => {
                let _ = writeln!(stderr, "hexdump: {name}: {}", reason(&e));
                rc = 1;
            }
        }
    }
    let from = skip.unwrap_or(0).min(data.len());
    let data = &data[from..from + length.unwrap_or(usize::MAX).min(data.len() - from)];
    let canonical = canonical || given.has('C');
    let place = |at: usize| if canonical { format!("{at:08x}") } else { format!("{at:07x}") };
    let mut last: Option<&[u8]> = None;
    let mut same = false;
    for (i, line) in data.chunks(16).enumerate() {
        // Lines that say the same again are one `*`
        if last == Some(line) && !given.has('v') {
            if !same { stdout.extend_from_slice(b"*\n"); }
            same = true;
            continue;
        }
        (last, same) = (Some(line), false);
        let mut text = place(from + i * 16);
        if canonical {
            for at in 0..16 {
                if at % 8 == 0 { text.push(' '); }
                text += &line.get(at).map_or("   ".into(), |b| format!(" {b:02x}"));
            }
            text += &format!("  |{}|", line.iter().map(|b| shown(*b)).collect::<String>());
        } else {
            let gap = if given.has('x') { "    " } else { " " };
            for two in line.chunks(2) { text += &format!("{gap}{:02x}{:02x}", two.get(1).unwrap_or(&0), two[0]); }
            text = format!("{text:<width$}", width = 7 + 8 * (gap.len() + 4));
        }
        let _ = writeln!(stdout, "{text}");
    }
    if !data.is_empty() { let _ = writeln!(stdout, "{}", place(from + data.len())); }
    rc
}
