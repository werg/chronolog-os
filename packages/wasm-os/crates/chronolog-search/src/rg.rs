//! `rg.wasm` (`/pkg/rg`): deterministic `.gitignore`-aware fast regex code search for Chronolog `wasi-proc-v3`.

mod ignore;

use ignore::{glob_to_regex, walk_root, WalkOptions};
use regex::{Regex, RegexBuilder};
use serde_json::json;
use std::env;
use std::fs;
use std::io::{self, Read, Write};

struct GlobFilter {
    negated: bool,
    re: Regex,
}

fn matches_globs(globs: &[GlobFilter], rel_path: &str) -> bool {
    if globs.is_empty() {
        return true;
    }
    let has_pos = globs.iter().any(|g| !g.negated);
    let mut matched = !has_pos;
    for g in globs {
        if g.re.is_match(rel_path) {
            matched = !g.negated;
        }
    }
    matched
}

fn search_bytes(
    re: &Regex,
    data: &[u8],
    path_label: Option<&str>,
    invert: bool,
    count_only: bool,
    files_with_matches: bool,
    line_numbers: bool,
    json_mode: bool,
    before: usize,
    after: usize,
    out: &mut impl Write,
) -> usize {
    // Skip binary files containing NUL bytes in first 8 KiB
    let sample = &data[..data.len().min(8192)];
    if sample.contains(&0) {
        return 0;
    }
    let text = String::from_utf8_lossy(data);
    let lines: Vec<&str> = text.lines().collect();
    let mut match_indices = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let is_match = re.is_match(line);
        if if invert { !is_match } else { is_match } {
            match_indices.push(idx);
        }
    }
    let count = match_indices.len();
    if count == 0 {
        return 0;
    }
    if files_with_matches {
        if let Some(p) = path_label {
            let _ = writeln!(out, "{p}");
        }
        return count;
    }
    if count_only {
        if let Some(p) = path_label {
            let _ = writeln!(out, "{p}:{count}");
        } else {
            let _ = writeln!(out, "{count}");
        }
        return count;
    }
    if json_mode {
        for idx in match_indices {
            let line = lines[idx];
            let submatches: Vec<_> = if invert {
                Vec::new()
            } else {
                re.find_iter(line)
                    .map(|m| json!({ "match": { "text": m.as_str() }, "start": m.start(), "end": m.end() }))
                    .collect()
            };
            let ev = json!({
                "type": "match",
                "data": {
                    "path": { "text": path_label.unwrap_or("<stdin>") },
                    "lines": { "text": format!("{line}\n") },
                    "line_number": idx + 1,
                    "submatches": submatches
                }
            });
            let _ = writeln!(out, "{ev}");
        }
        return count;
    }

    let mut printed = vec![false; lines.len()];
    let mut is_match_line = vec![false; lines.len()];
    for &idx in &match_indices {
        is_match_line[idx] = true;
        let lo = idx.saturating_sub(before);
        let hi = (idx + after + 1).min(lines.len());
        for slot in &mut printed[lo..hi] {
            *slot = true;
        }
    }
    let mut prev_printed: Option<usize> = None;
    for (idx, line) in lines.iter().enumerate() {
        if !printed[idx] {
            continue;
        }
        if (before > 0 || after > 0) && prev_printed.is_some_and(|p| idx > p + 1) {
            let _ = writeln!(out, "--");
        }
        let sep = if is_match_line[idx] { ':' } else { '-' };
        match (path_label, line_numbers) {
            (Some(p), true) => {
                let _ = writeln!(out, "{p}{sep}{}{sep}{line}", idx + 1);
            }
            (Some(p), false) => {
                let _ = writeln!(out, "{p}{sep}{line}");
            }
            (None, true) => {
                let _ = writeln!(out, "{}{sep}{line}", idx + 1);
            }
            (None, false) => {
                let _ = writeln!(out, "{line}");
            }
        }
        prev_printed = Some(idx);
    }
    count
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut ignore_case = false;
    let mut fixed_strings = false;
    let mut word_regexp = false;
    let mut invert = false;
    let mut count_only = false;
    let mut files_with_matches = false;
    let mut files_only = false;
    let mut line_numbers = true;
    let mut with_filename: Option<bool> = None;
    let mut json_mode = false;
    let mut hidden = false;
    let mut no_ignore = false;
    let mut before: usize = 0;
    let mut after: usize = 0;
    let mut max_depth: Option<usize> = None;
    let mut globs: Vec<GlobFilter> = Vec::new();
    let mut pattern: Option<String> = None;
    let mut paths: Vec<String> = Vec::new();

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
                    println!("usage: rg [OPTIONS] PATTERN [PATH...]");
                    return;
                }
                "-i" | "--ignore-case" => ignore_case = true,
                "-F" | "--fixed-strings" => fixed_strings = true,
                "-w" | "--word-regexp" => word_regexp = true,
                "-v" | "--invert-match" => invert = true,
                "-c" | "--count" => count_only = true,
                "-l" | "--files-with-matches" => files_with_matches = true,
                "--files" => files_only = true,
                "-n" | "--line-number" => line_numbers = true,
                "-N" | "--no-line-number" => line_numbers = false,
                "-H" | "--with-filename" => with_filename = Some(true),
                "--no-filename" => with_filename = Some(false),
                "--json" => json_mode = true,
                "--hidden" | "-." => hidden = true,
                "--no-ignore" => no_ignore = true,
                "-e" | "--regexp" if i + 1 < args.len() => {
                    i += 1;
                    pattern = Some(args[i].clone());
                }
                "-g" | "--glob" if i + 1 < args.len() => {
                    i += 1;
                    let raw = &args[i];
                    let (negated, pat) = match raw.strip_prefix('!') {
                        Some(rest) => (true, rest),
                        None => (false, raw.as_str()),
                    };
                    if let Some(re) = glob_to_regex(pat, pat.starts_with('/')) {
                        globs.push(GlobFilter { negated, re });
                    }
                }
                "-C" | "--context" if i + 1 < args.len() => {
                    i += 1;
                    let n = args[i].parse::<usize>().unwrap_or(0);
                    before = n;
                    after = n;
                }
                "-A" | "--after-context" if i + 1 < args.len() => {
                    i += 1;
                    after = args[i].parse::<usize>().unwrap_or(0);
                }
                "-B" | "--before-context" if i + 1 < args.len() => {
                    i += 1;
                    before = args[i].parse::<usize>().unwrap_or(0);
                }
                "--max-depth" if i + 1 < args.len() => {
                    i += 1;
                    max_depth = args[i].parse::<usize>().ok();
                }
                other if !other.starts_with("--") => {
                    for ch in other[1..].chars() {
                        match ch {
                            'i' => ignore_case = true,
                            'F' => fixed_strings = true,
                            'w' => word_regexp = true,
                            'v' => invert = true,
                            'c' => count_only = true,
                            'l' => files_with_matches = true,
                            'n' => line_numbers = true,
                            'N' => line_numbers = false,
                            'H' => with_filename = Some(true),
                            '.' => hidden = true,
                            _ => {}
                        }
                    }
                }
                other => {
                    eprintln!("rg: unknown flag {other}");
                    std::process::exit(2);
                }
            }
            i += 1;
            continue;
        }
        if !files_only && pattern.is_none() {
            pattern = Some(a.clone());
        } else {
            paths.push(a.clone());
        }
        i += 1;
    }

    let walk_opts = WalkOptions {
        hidden,
        no_ignore,
        max_depth,
    };
    let mut stdout = io::stdout().lock();

    if files_only {
        if paths.is_empty() {
            paths.push(".".to_string());
        }
        let mut count = 0;
        for root in &paths {
            for ent in walk_root(root, &walk_opts) {
                if !ent.is_dir && matches_globs(&globs, &ent.rel_path) {
                    let _ = writeln!(stdout, "{}", ent.display_path);
                    count += 1;
                }
            }
        }
        std::process::exit(if count > 0 { 0 } else { 1 });
    }

    let Some(raw_pat) = pattern else {
        eprintln!("rg: missing search pattern");
        std::process::exit(2);
    };
    let mut pat_str = if fixed_strings {
        regex::escape(&raw_pat)
    } else {
        raw_pat
    };
    if word_regexp {
        pat_str = format!(r"\b(?:{pat_str})\b");
    }
    let re = match RegexBuilder::new(&pat_str).case_insensitive(ignore_case).build() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("rg: invalid regex: {e}");
            std::process::exit(2);
        }
    };

    // If explicitly `-` or no paths and stdin has data, search stdin
    if paths.len() == 1 && paths[0] == "-" {
        let mut buf = Vec::new();
        let _ = io::stdin().read_to_end(&mut buf);
        let hits = search_bytes(
            &re, &buf, None, invert, count_only, files_with_matches, line_numbers, json_mode, before, after, &mut stdout,
        );
        std::process::exit(if hits > 0 { 0 } else { 1 });
    }
    if paths.is_empty() {
        let mut stdin_buf = Vec::new();
        let _ = io::stdin().read_to_end(&mut stdin_buf);
        if !stdin_buf.is_empty() {
            let hits = search_bytes(
                &re, &stdin_buf, None, invert, count_only, files_with_matches, line_numbers, json_mode, before, after, &mut stdout,
            );
            std::process::exit(if hits > 0 { 0 } else { 1 });
        }
        paths.push(".".to_string());
    }

    let mut files = Vec::new();
    for root in &paths {
        for ent in walk_root(root, &walk_opts) {
            if !ent.is_dir && matches_globs(&globs, &ent.rel_path) {
                files.push(ent);
            }
        }
    }
    let show_file = with_filename.unwrap_or(files.len() > 1 || paths.iter().any(|p| p == "."));
    let mut total_hits = 0usize;
    for ent in files {
        let Ok(bytes) = fs::read(&ent.abs_path) else {
            continue;
        };
        let label = if show_file || files_with_matches || json_mode {
            Some(ent.display_path.as_str())
        } else {
            None
        };
        total_hits += search_bytes(
            &re, &bytes, label, invert, count_only, files_with_matches, line_numbers, json_mode, before, after, &mut stdout,
        );
    }
    std::process::exit(if total_hits > 0 { 0 } else { 1 });
}
