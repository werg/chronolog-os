//! `fd.wasm` (`/pkg/fd`): deterministic `.gitignore`-aware file & directory finder for Chronolog `wasi-proc-v3`.

mod ignore;

use ignore::{glob_to_regex, resolve_path, walk, WalkOptions};
use regex::{Regex, RegexBuilder};
use serde_json::json;
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::Path;

fn invalid(flag: &str, value: &str) -> ! {
    eprintln!("fd: invalid value '{value}' for '{flag}'");
    std::process::exit(2);
}

/// `-HI` as `-H -I`, and `-tf` as `-t f`: what `fd` takes written together.
fn separate(args: Vec<String>) -> Vec<String> {
    let mut separate = Vec::new();
    let mut operands = false;
    for arg in args {
        operands |= arg == "--";
        if operands || arg.len() < 3 || !arg.starts_with('-') || arg.starts_with("--") {
            separate.push(arg);
            continue;
        }
        for (at, letter) in arg.char_indices().skip(1) {
            separate.push(format!("-{letter}"));
            let rest = &arg[at + letter.len_utf8()..];
            if "detE".contains(letter) && !rest.is_empty() {
                separate.push(rest.to_string());
                break;
            }
        }
    }
    separate
}

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() {
    let args = separate(env::args().skip(1).collect());
    // The shell answers this for what is typed; a program that starts fd itself asks here
    if let [only] = args.as_slice() {
        if only == "--version" || only == "-V" {
            println!("fd (chronolog-shell)");
            return;
        }
    }
    let mut glob_mode = false;
    let mut full_path = false;
    let mut hidden = false;
    let (mut no_ignore, mut no_ignore_parent, mut follow, mut absolute) = (false, false, false, false);
    let mut json_mode = false;
    let mut ignore_case: Option<bool> = None;
    let mut max_depth: Option<usize> = None;
    let (mut want_file, mut want_dir, mut want_link, mut want_empty) = (false, false, false, false);
    let mut extensions: Vec<String> = Vec::new();
    let mut excludes: Vec<Regex> = Vec::new();
    let mut pattern: Option<String> = None;
    let mut roots: Vec<String> = Vec::new();

    let mut i = 0;
    let mut end_opts = false;
    while i < args.len() {
        let a = &args[i];
        if !end_opts && a == "--" {
            end_opts = true;
            i += 1;
            continue;
        }
        if !end_opts && a.starts_with('-') && a.len() > 1 {
            match a.as_str() {
                "-h" | "--help" => {
                    println!("usage: fd [OPTIONS] [PATTERN] [PATH...]");
                    return;
                }
                "-g" | "--glob" => glob_mode = true,
                "-p" | "--full-path" => full_path = true,
                "-H" | "--hidden" => hidden = true,
                "-I" | "--no-ignore" | "--no-ignore-vcs" => no_ignore = true,
                "--no-ignore-parent" => no_ignore_parent = true,
                "-u" | "--unrestricted" => (hidden, no_ignore) = (true, true),
                "-L" | "--follow" => follow = true,
                "-a" | "--absolute-path" => absolute = true,
                "--json" => json_mode = true,
                "-i" | "--ignore-case" => ignore_case = Some(true),
                "-s" | "--case-sensitive" => ignore_case = Some(false),
                "-d" | "--max-depth" if i + 1 < args.len() => {
                    i += 1;
                    let Ok(depth) = args[i].parse::<usize>() else { invalid(a, &args[i]) };
                    max_depth = Some(depth);
                }
                "-e" | "--extension" if i + 1 < args.len() => {
                    i += 1;
                    extensions.push(args[i].trim_start_matches('.').to_ascii_lowercase());
                }
                "-t" | "--type" if i + 1 < args.len() => {
                    i += 1;
                    match args[i].as_str() {
                        "f" | "file" => want_file = true,
                        "d" | "directory" | "dir" => want_dir = true,
                        "l" | "symlink" => want_link = true,
                        "e" | "empty" => want_empty = true,
                        other => invalid(a, other),
                    }
                }
                "-E" | "--exclude" if i + 1 < args.len() => {
                    i += 1;
                    let pat = args[i].as_str();
                    let Some(re) = glob_to_regex(pat, pat.starts_with('/')) else { invalid(a, pat) };
                    excludes.push(re);
                }
                other => {
                    eprintln!("fd: unexpected argument '{other}' found");
                    std::process::exit(2);
                }
            }
            i += 1;
            continue;
        }
        if pattern.is_none() {
            pattern = Some(a.clone());
        } else {
            roots.push(a.clone());
        }
        i += 1;
    }

    if roots.is_empty() {
        roots.push(".".to_string());
    }

    let matcher: Option<Regex> = if let Some(pat) = &pattern {
        let smart_ci = ignore_case.unwrap_or_else(|| !pat.chars().any(|c| c.is_uppercase()));
        if glob_mode {
            glob_to_regex(pat, pat.starts_with('/'))
        } else {
            match RegexBuilder::new(pat).case_insensitive(smart_ci).build() {
                Ok(r) => Some(r),
                Err(e) => {
                    eprintln!("fd: invalid regex: {e}");
                    std::process::exit(2);
                }
            }
        }
    } else {
        None
    };

    let walk_opts = WalkOptions {
        hidden,
        no_ignore,
        max_depth,
        globs: Vec::new(),
        types: Vec::new(),
        follow,
        no_ignore_parent,
    };
    let mut stdout = io::stdout().lock();
    let mut json_entries = Vec::new();

    let cwd = chronolog_proc_sdk::start_directory("/");
    let mut searched = false;
    for root in &roots {
        let abs = resolve_path(&cwd, root);
        // As fd says it of a path it cannot search; a file that is named is still listed
        if root.is_empty() || fs::metadata(&abs).is_err() {
            eprintln!("[fd error]: Search path \"{root}\" is not a directory.");
            continue;
        }
        searched = true;
        for ent in walk(&abs, root, &cwd, &walk_opts) {
            // A link is of its own kind, whatever it points to
            let link = (want_file || want_dir || want_link || want_empty)
                && fs::symlink_metadata(&ent.abs_path).is_ok_and(|m| m.is_symlink());
            if want_file || want_dir || want_link {
                let wanted = if link { want_link } else if ent.is_dir { want_dir } else { want_file };
                if !wanted {
                    continue;
                }
            }
            if want_empty {
                let empty = if ent.is_dir {
                    fs::read_dir(&ent.abs_path).is_ok_and(|mut entries| entries.next().is_none())
                } else {
                    fs::metadata(&ent.abs_path).is_ok_and(|m| m.len() == 0)
                };
                if link || !empty {
                    continue;
                }
            }
            if excludes.iter().any(|re| re.is_match(&ent.rel_path)) {
                continue;
            }
            if !extensions.is_empty() {
                if ent.is_dir {
                    continue;
                }
                let ext = Path::new(&ent.rel_path)
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if !extensions.contains(&ext) {
                    continue;
                }
            }
            if let Some(re) = &matcher {
                let target = if full_path {
                    ent.rel_path.as_str()
                } else {
                    Path::new(&ent.rel_path)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(&ent.rel_path)
                };
                if !re.is_match(target) {
                    continue;
                }
            }
            if json_mode {
                json_entries.push(json!({
                    "path": if absolute { &ent.abs_path } else { &ent.display_path },
                    "type": if ent.is_dir { "dir" } else { "file" }
                }));
            } else {
                // fd ends a folder's path with a slash
                let slash = if ent.is_dir && fs::symlink_metadata(&ent.abs_path).is_ok_and(|m| m.is_dir()) { "/" } else { "" };
                let _ = writeln!(stdout, "{}{slash}", if absolute { &ent.abs_path } else { &ent.display_path });
            }
        }
    }

    if !searched {
        eprintln!("[fd error]: No valid search paths given.");
        std::process::exit(1);
    }

    if json_mode {
        let _ = writeln!(stdout, "{}", serde_json::to_string(&json_entries).unwrap_or_default());
    }
}
