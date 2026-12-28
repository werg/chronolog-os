//! `ld.so --argv0 ARGV0 FILE ARGS…`: what the kernel starts for a Linux executable (docs/WASI_PROCESSES.md in Chronolog, "An ELF file").
//! Machine code doesn't run here. A program that `bun build --compile` made carries its JavaScript in the section `.bun`, which our Bun
//! runs. Of others the OS may have its own build under the same name, as of `rg`, which npm packages bring along.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};

pub const EXIT_CANNOT_EXEC: i32 = 126;

fn number(bytes: &[u8], at: usize, len: usize) -> u64 {
    bytes[at..at + len].iter().rev().fold(0, |sum, &byte| sum << 8 | u64::from(byte))
}

/// These files have 100 MB and more, so only what is asked for is read.
fn read_at(file: &mut (impl Read + Seek), at: u64, len: u64) -> io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(at))?;
    let mut out = Vec::new();
    file.take(len).read_to_end(&mut out)?;
    if out.len() as u64 == len { Ok(out) } else { Err(io::ErrorKind::UnexpectedEof.into()) }
}

/// The processor that an ELF file with this head is for.
fn processor(head: &[u8]) -> &'static str {
    let machine = if head[5] == 2 { u64::from(head[18]) << 8 | u64::from(head[19]) } else { number(head, 18, 2) };
    match machine {
        0x03 => "x86 (32-bit)",
        0x28 => "ARM (32-bit)",
        0x3e => "x86-64",
        0xb7 => "ARM64",
        0xf3 => "RISC-V",
        _ => "an unknown processor",
    }
}

/// Whether it has the section `.bun`. What is in there is for Bun to judge.
fn is_of_bun(file: &mut (impl Read + Seek)) -> io::Result<bool> {
    let head = read_at(file, 0, 64)?;
    // 64 bits, little endian: Bun makes no others
    if head[4] != 2 || head[5] != 1 { return Ok(false); }
    let (table, size, count, names) = (number(&head, 0x28, 8), number(&head, 0x3a, 2), number(&head, 0x3c, 2), number(&head, 0x3e, 2));
    if size < 64 || names >= count { return Ok(false); }
    let sections = read_at(file, table, size * count)?;
    let names = &sections[(names * size) as usize..];
    let (at, len) = (number(names, 24, 8), number(names, 32, 8).min(1 << 20));
    let names = read_at(file, at, len)?;
    Ok(sections.chunks_exact(size as usize).any(|section| names.get(number(section, 0, 4) as usize..).is_some_and(|name| name.starts_with(b".bun\0"))))
}

/// What runs in place of the file: a path and its arguments.
fn stand_in(file: &mut (impl Read + Seek), path: &str, argv0: &str, args: &[String], has: impl Fn(&str) -> bool) -> Result<(String, Vec<String>), String> {
    let head = read_at(file, 0, 20).ok().filter(|head| head.starts_with(b"\x7fELF")).ok_or("not a Linux executable")?;
    let with = |first: &[&str]| first.iter().map(|arg| arg.to_string()).chain(args.iter().cloned()).collect();
    // One file can be many programs, by the name it is started under. Claude Code starts itself as `rg`
    let own = |name: &str| Some(format!("/bin/{}", name.rsplit('/').next().unwrap_or(name))).filter(|own| own != path && has(own));
    let base = path.rsplit('/').next();
    if let Some(other) = Some(argv0).filter(|name| name.rsplit('/').next() != base).and_then(own) { return Ok((other, with(&[argv0]))); }
    if is_of_bun(file).unwrap_or(false) {
        return if has("/bin/bun") { Ok(("/bin/bun".into(), with(&[argv0, "--chronolog-standalone", path]))) } else { Err("made with Bun, which this OS doesn't have".into()) };
    }
    if let Some(own) = own(path) { return Ok((own, with(&[argv0]))); }
    Err(format!("a Linux program for {}, which can't run here", processor(&head)))
}

pub fn run(args: &[String]) -> i32 {
    let [flag, argv0, path, args @ ..] = args else { return usage() };
    if flag != "--argv0" { return usage(); }
    let has = |path: &str| File::open(path).is_ok_and(|mut file| read_at(&mut file, 0, 4).is_ok_and(|head| head != b"\x7fELF"));
    let why = match File::open(path).map_err(|e| e.to_string()).and_then(|mut file| stand_in(&mut file, path, argv0, args, has)) {
        Ok((program, argv)) => format!("{program} didn't start: {}", chronolog_proc_sdk::exec(&program, &argv)),
        Err(why) => why,
    };
    eprintln!("{path}: {why}");
    EXIT_CANNOT_EXEC
}
fn usage() -> i32 {
    eprintln!("Usage: ld.so --argv0 ARGV0 FILE [ARG...]");
    EXIT_CANNOT_EXEC
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn elf(sections: &[&str]) -> Vec<u8> {
        let mut out = vec![0u8; 64];
        out[..7].copy_from_slice(b"\x7fELF\x02\x01\x01");
        out[18] = 0x3e;
        let (mut names, mut headers) = (vec![0u8], vec![0u8; 64]);
        for name in sections {
            let mut header = [0u8; 64];
            header[..4].copy_from_slice(&(names.len() as u32).to_le_bytes());
            headers.extend_from_slice(&header);
            names.extend_from_slice(name.as_bytes());
            names.push(0);
        }
        let mut header = [0u8; 64];
        header[24..32].copy_from_slice(&64u64.to_le_bytes());
        header[32..40].copy_from_slice(&(names.len() as u64).to_le_bytes());
        headers.extend_from_slice(&header);
        let (at, count) = ((64 + names.len()) as u64, (headers.len() / 64) as u16);
        out.extend_from_slice(&names);
        out.extend_from_slice(&headers);
        out[0x28..0x30].copy_from_slice(&at.to_le_bytes());
        out[0x3a..0x40].copy_from_slice(&[[64, 0], count.to_le_bytes(), (count - 1).to_le_bytes()].concat());
        out
    }
    fn of(file: &[u8], path: &str, has: &[&str]) -> Result<(String, Vec<String>), String> {
        stand_in(&mut Cursor::new(file), path, "name", &["-x".into()], |path| has.contains(&path))
    }
    fn starts(program: &str, argv: &[&str]) -> Result<(String, Vec<String>), String> { Ok((program.into(), argv.iter().map(|arg| arg.to_string()).collect())) }

    #[test]
    fn starts_bun_for_what_it_made() {
        let file = elf(&[".text", ".bun"]);
        assert_eq!(of(&file, "/w/claude", &["/bin/bun", "/bin/claude"]), starts("/bin/bun", &["name", "--chronolog-standalone", "/w/claude", "-x"]));
        assert!(of(&file, "/w/claude", &[]).unwrap_err().contains("Bun"));
    }

    #[test]
    fn starts_what_the_file_is_called_as() {
        let file = elf(&[".text", ".bun"]);
        let start = |argv0: &str, has: &[&str]| stand_in(&mut Cursor::new(&file), "/w/claude", argv0, &["-x".into()], |path| has.contains(&path));
        assert_eq!(start("rg", &["/bin/bun", "/bin/rg"]), starts("/bin/rg", &["rg", "-x"]));
        // Under its own name, or one that the OS has nothing for, it is itself
        assert_eq!(start("claude", &["/bin/bun", "/bin/claude"]), starts("/bin/bun", &["claude", "--chronolog-standalone", "/w/claude", "-x"]));
        assert_eq!(start("other", &["/bin/bun"]), starts("/bin/bun", &["other", "--chronolog-standalone", "/w/claude", "-x"]));
    }

    #[test]
    fn starts_the_build_of_the_os_or_says_for_whom_it_is() {
        let file = elf(&[".text"]);
        assert_eq!(of(&file, "/w/node_modules/r/rg", &["/bin/rg"]), starts("/bin/rg", &["name", "-x"]));
        for (path, has) in [("/w/tool", &["/bin/rg"][..]), ("/bin/rg", &["/bin/rg"])] { assert!(of(&file, path, has).unwrap_err().contains("x86-64")); }
        assert_eq!(of(b"#!/bin/sh and more than twenty bytes", "/w/rg", &["/bin/rg"]).unwrap_err(), "not a Linux executable");
        // Cut off before its sections
        assert!(of(&file[..60], "/w/tool", &[]).unwrap_err().contains("x86-64"));
    }
}
