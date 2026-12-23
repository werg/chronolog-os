//! Unified diffs shared by diff, git diff, patch and git apply.
use crate::input::Input;
use crate::coreutils::resolve_path;
use diffy::patch_set::{FileMode, FileOperation, ParseOptions, PatchSet};
use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

pub fn diff(old_name: &str, new_name: &str, old: &[u8], new: &[u8], out: &mut Vec<u8>) {
    let mut options = diffy::DiffOptions::new();
    options
        .set_original_filename(old_name.to_owned())
        .set_modified_filename(new_name.to_owned());
    let patch = options.create_patch_bytes(old, new);
    let _ = diffy::PatchFormatter::new().write_patch_into(&patch, out);
}

/// `diff -u` with so many lines of context.
pub fn unified(old_name: &str, new_name: &str, old: &[u8], new: &[u8], context: usize, out: &mut Vec<u8>) {
    let patch = diffy::DiffOptions::new().set_context_len(context).create_patch_bytes(old, new);
    // The formatter quotes a name with a tab in it, and these end in one and a time
    let mut text = Vec::new();
    let _ = diffy::PatchFormatter::new().write_patch_into(&patch, &mut text);
    let hunks = text.windows(4).position(|w| w == b"\n@@ ").map_or(0, |at| at + 1);
    let _ = writeln!(out, "--- {old_name}\n+++ {new_name}");
    out.extend_from_slice(&text[hunks..]);
}

/// `diff` without options: `2c2`, then the lines that go and the lines that come.
pub fn normal(old: &[u8], new: &[u8], out: &mut Vec<u8>) {
    let patch = diffy::DiffOptions::new().set_context_len(0).create_patch_bytes(old, new);
    let (mut a, mut b) = (0, 0);
    for hunk in patch.hunks() {
        let (gone, come): (Vec<&[u8]>, Vec<&[u8]>) = hunk.lines().iter().fold((Vec::new(), Vec::new()), |(mut gone, mut come), line| {
            match line {
                diffy::Line::Delete(text) => gone.push(*text),
                diffy::Line::Insert(text) => come.push(*text),
                diffy::Line::Context(_) => {}
            }
            (gone, come)
        });
        // Between two hunks as many lines are the same on both sides. An empty side's range names
        // the line before it or the one after, so the other side places both
        if gone.is_empty() {
            let start = hunk.new_range().start();
            (a, b) = (a + start - 1 - b, start - 1);
        } else {
            let start = hunk.old_range().start();
            (a, b) = (start - 1, b + start - 1 - a);
        }
        let range = |from: usize, n: usize| if n < 2 { (from + n).to_string() } else { format!("{},{}", from + 1, from + n) };
        let kind = if gone.is_empty() { 'a' } else if come.is_empty() { 'd' } else { 'c' };
        let _ = writeln!(out, "{}{kind}{}", range(a, gone.len()), range(b, come.len()));
        for (mark, lines) in [("< ", &gone), ("> ", &come)] {
            if mark == "> " && kind == 'c' { out.extend_from_slice(b"---\n"); }
            for line in lines {
                out.extend_from_slice(mark.as_bytes());
                out.extend_from_slice(line);
                if !line.ends_with(b"\n") { out.extend_from_slice(b"\n\\ No newline at end of file\n"); }
            }
        }
        (a, b) = (a + gone.len(), b + come.len());
    }
}

// Strip only after checking the raw header. Never permit a patch header or
// archive member to redirect a write through an ancestor or the repository index.
pub fn relative(name: &str, strip: usize) -> Result<&str, String> {
    if name
        .split('/')
        .any(|p| p.is_empty() || p == ".." || p.eq_ignore_ascii_case(".git"))
        || name.contains(['\\', '\0', '\r', '\n'])
    {
        return Err(format!("unsafe path: {name:?}"));
    }
    let mut path = name;
    for _ in 0..strip {
        path = path
            .split_once('/')
            .ok_or_else(|| format!("cannot strip {name:?}"))?
            .1;
    }
    while let Some(rest) = path.strip_prefix("./") {
        path = rest;
    }
    if path.split('/').any(|p| p == ".") {
        return Err(format!("ambiguous path: {path:?}"));
    }
    Ok(path)
}

pub fn target(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let mut path = root.to_owned();
    for part in relative.split('/') {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_symlink() => return Err(format!("refusing symlink: {relative}")),
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(format!("{relative}: {e}")),
            _ => {}
        }
    }
    Ok(path)
}

#[derive(Default)]
struct Options<'a> {
    check: bool,
    reverse: bool,
    three_way: bool,
    strip: usize,
    input: Option<&'a str>,
    file: Option<&'a str>,
}

fn options(args: &[String], git: bool) -> Result<Options<'_>, String> {
    let mut opts = Options {
        strip: usize::from(git),
        ..Options::default()
    };
    let mut args = args.iter().map(String::as_str);
    let mut positional = false;
    while let Some(s) = args.next() {
        if !positional {
            match s {
                "--" => {
                    positional = true;
                    continue;
                }
                "--check" | "--dry-run" => {
                    opts.check = true;
                    continue;
                }
                "--reverse" | "-R" => {
                    opts.reverse = true;
                    continue;
                }
                "--3way" | "-3" if git => {
                    opts.three_way = true;
                    continue;
                }
                "-u" | "--unified" if !git => continue,
                "-i" | "--input" if !git && opts.input.is_none() => {
                    opts.input = Some(args.next().ok_or("expected input file")?);
                    continue;
                }
                s if s.starts_with("-p") => {
                    let n = if s.len() == 2 {
                        args.next().ok_or("expected strip count")?
                    } else {
                        &s[2..]
                    };
                    opts.strip = n.parse().map_err(|_| "invalid strip count")?;
                    continue;
                }
                s if s.starts_with('-') && s != "-" => {
                    return Err(crate::support::unsupported(format!("unsupported option {s}")))
                }
                _ => {}
            }
        }
        if !git && opts.file.is_none() {
            opts.file = Some(s);
        } else if opts.input.is_none() {
            opts.input = Some(s);
        } else {
            return Err("too many operands".into());
        }
    }
    Ok(opts)
}

pub fn patch(args: &[String], cwd: &str, stdin: &Input, stderr: &mut Vec<u8>) -> i32 {
    match apply(args, cwd, stdin, false) {
        Ok(()) => 0,
        Err(e) => {
            let _ = writeln!(stderr, "patch: {e}");
            1
        }
    }
}

pub fn apply(args: &[String], cwd: &str, stdin: &Input, git: bool) -> Result<(), String> {
    let opts = options(args, git)?;
    let input;
    let data = match opts.input {
        None | Some("-") => std::str::from_utf8(stdin).map_err(|_| "expected a UTF-8 patch")?,
        Some(path) => {
            input =
                fs::read_to_string(resolve_path(cwd, path)).map_err(|e| format!("{path}: {e}"))?;
            &input
        }
    };

    let parser = if data.lines().any(|s| s.starts_with("diff --git ")) {
        ParseOptions::gitdiff()
    } else {
        ParseOptions::unidiff()
    };
    let mut changes: BTreeMap<PathBuf, Option<String>> = BTreeMap::new();
    let mut index = None;
    for entry in PatchSet::parse(data, parser) {
        let entry = entry.map_err(|e| format!("bad patch: {e}"))?;
        if entry
            .old_mode()
            .into_iter()
            .chain(entry.new_mode())
            .any(|mode| !matches!(mode, FileMode::Regular))
        {
            return Err("only regular files supported".into());
        }
        let f = match entry.operation() {
            FileOperation::Create(path) | FileOperation::Delete(path) => {
                relative(path, opts.strip)?
            }
            FileOperation::Modify { original, modified } => {
                let a = relative(original, opts.strip)?;
                let b = relative(modified, opts.strip)?;
                if git && a != b {
                    return Err("renames not supported".into());
                }
                a
            }
            _ => return Err("copies and renames not supported".into()),
        };
        let name = if let Some(file) = opts.file {
            relative(file, 0)?
        } else {
            f
        };
        let path = target(Path::new(cwd), name)?;
        if changes.contains_key(&path)
            || path.ancestors().skip(1).any(|p| changes.contains_key(p))
            || changes
                .range(path.clone()..)
                .next()
                .is_some_and(|(p, _)| p.starts_with(&path))
        {
            return Err(format!("overlapping patch targets: {name}"));
        }
        let raw = entry
            .patch()
            .as_text()
            .ok_or("binary patches not supported")?;
        let reversed;
        let patch = if opts.reverse {
            reversed = raw.reverse();
            &reversed
        } else {
            raw
        };
        let op = entry.operation();
        let (create, delete) = if opts.reverse {
            (op.is_delete(), op.is_create())
        } else {
            (op.is_create(), op.is_delete())
        };
        if !create && !delete && patch.hunks().is_empty() {
            return Err(format!("{name}: no hunks"));
        }
        let old = if create {
            if path.try_exists().map_err(|e| format!("{name}: {e}"))? {
                return Err(format!("{name}: file already exists"));
            }
            String::new()
        } else {
            fs::read_to_string(&path).map_err(|e| format!("{name}: {e}"))?
        };
        // Apply exact context at its nearest offset. For --3way, construct
        // theirs against the indexed CAS blob and merge with working changes.
        let new = if opts.three_way && !create && !delete {
            if index.is_none() {
                index = Some(crate::git::index_reader(cwd)?);
            }
            let base = index.as_ref().unwrap()(&path)?;
            let theirs = diffy::apply(&base, patch).map_err(|e| format!("{name}: index: {e}"))?;
            diffy::merge(&base, &old, &theirs).map_err(|_| format!("{name}: merge conflict"))?
        } else {
            diffy::apply(&old, patch).map_err(|e| format!("{name}: {e}"))?
        };
        if delete && !new.is_empty() {
            return Err(format!("{name}: deletion leaves content"));
        }
        changes.insert(path, (!delete).then_some(new));
    }
    // Defer every write until the last file has passed validation and merge.
    if opts.check {
        return Ok(());
    }
    for (path, content) in changes {
        let result = if let Some(data) = content {
            fs::create_dir_all(path.parent().unwrap()).and_then(|_| fs::write(&path, data))
        } else {
            fs::remove_file(&path)
        };
        result.map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traversal_and_metadata_are_rejected_before_stripping() {
        for s in [
            "../src",
            "/etc/passwd",
            "a/../x",
            "a/.git/config",
            "a//x",
            "a/./../x",
            "a/.git",
        ] {
            assert!(relative(s, 1).is_err(), "{s}");
        }
        assert_eq!(relative("a/src/file", 1).unwrap(), "src/file");
        assert!(relative("file", 1).is_err());
    }

    #[test]
    fn repeated_lines_roundtrip_with_missing_final_newline() {
        let old = "one\none\nthree";
        let new = "one\nthree\none\n";
        let mut bytes = Vec::new();
        diff("a/f", "b/f", old.as_bytes(), new.as_bytes(), &mut bytes);
        let patch = diffy::Patch::from_str(std::str::from_utf8(&bytes).unwrap()).unwrap();
        assert_eq!(diffy::apply(old, &patch).unwrap(), new);
        assert_eq!(diffy::apply(new, &patch.reverse()).unwrap(), old);
    }
}
