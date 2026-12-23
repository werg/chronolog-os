//! `rg`: rg.wasm and the shell's built-in are this one function, and print as ripgrep does when its
//! output is not a terminal.
use super::ignore::{parse_gitignore_rule, resolve_path, walk, WalkOptions};
use regex::{Regex, RegexBuilder};
use serde_json::json;
use std::fs;
use std::io::{self, Read, Write};

/// What this `rg` does not do, though another might. Nothing has been read or written then.
pub enum Stop {
    Help,
    Unsupported(String),
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Lines,
    Count,
    Files,
}

#[derive(Clone, Copy)]
enum Case {
    Exact,
    Ignore,
    Smart,
}

struct Options {
    mode: Mode,
    case: Case,
    fixed: bool,
    word: bool,
    invert: bool,
    numbers: bool,
    only: bool,
    quiet: bool,
    json: bool,
    list: bool,
    with_name: Option<bool>,
    before: Option<usize>,
    after: Option<usize>,
    context: usize,
    most: Option<usize>,
    patterns: Vec<String>,
    walk: WalkOptions,
}

/// Short letters and the long name each stands for.
const SHORT: &[(char, &str)] = &[
    ('i', "ignore-case"), ('s', "case-sensitive"), ('S', "smart-case"), ('F', "fixed-strings"),
    ('w', "word-regexp"), ('v', "invert-match"), ('c', "count"), ('l', "files-with-matches"),
    ('n', "line-number"), ('N', "no-line-number"), ('o', "only-matching"), ('q', "quiet"),
    ('H', "with-filename"), ('I', "no-filename"), ('.', "hidden"), ('h', "help"), ('e', "regexp"),
    ('A', "after-context"), ('B', "before-context"), ('C', "context"), ('m', "max-count"),
    ('g', "glob"), ('d', "max-depth"),
];
const VALUED: &[&str] = &["regexp", "after-context", "before-context", "context", "max-count", "glob", "max-depth"];

/// A mistake in the arguments: it is told, and the exit status is 2.
struct Mistake(String);

impl Options {
    fn set(&mut self, name: &str, value: &str, shown: &str) -> Result<Option<Stop>, Mistake> {
        let number = || {
            value.parse::<usize>().map_err(|e| Mistake(format!("error parsing flag {shown}: value is not a valid number: {e}")))
        };
        match name {
            "ignore-case" => self.case = Case::Ignore,
            "case-sensitive" => self.case = Case::Exact,
            "smart-case" => self.case = Case::Smart,
            "fixed-strings" => self.fixed = true,
            "word-regexp" => self.word = true,
            "invert-match" => self.invert = true,
            "count" => self.mode = Mode::Count,
            "files-with-matches" => self.mode = Mode::Files,
            "line-number" => self.numbers = true,
            "no-line-number" => self.numbers = false,
            "only-matching" => self.only = true,
            "quiet" => self.quiet = true,
            "with-filename" => self.with_name = Some(true),
            "no-filename" => self.with_name = Some(false),
            "hidden" => self.walk.hidden = true,
            "no-ignore" => self.walk.no_ignore = true,
            "json" => self.json = true,
            "files" => self.list = true,
            "help" => return Ok(Some(Stop::Help)),
            "regexp" => self.patterns.push(value.to_string()),
            "after-context" => self.after = Some(number()?),
            "before-context" => self.before = Some(number()?),
            "context" => self.context = number()?,
            "max-count" => self.most = Some(number()?),
            "max-depth" => self.walk.max_depth = Some(number()?),
            "glob" => self.walk.globs.push(parse_gitignore_rule(value).ok_or_else(|| Mistake(format!("error parsing glob '{value}'")))?),
            _ => return Ok(Some(Stop::Unsupported(format!("unrecognized flag {shown}")))),
        }
        Ok(None)
    }
}

/// The options and the other arguments, or why there is nothing to run.
fn parse(args: &[String]) -> Result<Result<(Options, Vec<String>), Stop>, Mistake> {
    let mut options = Options {
        mode: Mode::Lines, case: Case::Exact, fixed: false, word: false, invert: false, numbers: false,
        only: false, quiet: false, json: false, list: false, with_name: None, before: None, after: None,
        context: 0, most: None, patterns: Vec::new(),
        walk: WalkOptions { hidden: false, no_ignore: false, max_depth: None, globs: Vec::new() },
    };
    let mut operands = Vec::new();
    let mut rest = args.iter();
    let missing = |shown: &str| Mistake(format!("missing value for flag {shown}: missing argument for option '{shown}'"));
    while let Some(arg) = rest.next() {
        if arg == "--" {
            operands.extend(rest.by_ref().cloned());
        } else if let Some(long) = arg.strip_prefix("--") {
            let (name, attached) = match long.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (long, None),
            };
            let shown = format!("--{name}");
            let value = if VALUED.contains(&name) {
                match attached {
                    Some(value) => value,
                    None => rest.next().ok_or_else(|| missing(&shown))?,
                }
            } else if attached.is_some() {
                return Ok(Err(Stop::Unsupported(format!("unrecognized flag {arg}"))));
            } else {
                ""
            };
            if let Some(stop) = options.set(name, value, &shown)? {
                return Ok(Err(stop));
            }
        } else if arg.len() > 1 && arg.starts_with('-') {
            for (at, letter) in arg.char_indices().skip(1) {
                let shown = format!("-{letter}");
                let Some(&(_, name)) = SHORT.iter().find(|(short, _)| *short == letter) else {
                    return Ok(Err(Stop::Unsupported(format!("unrecognized flag {shown}"))));
                };
                let valued = VALUED.contains(&name);
                let value = if !valued {
                    ""
                } else {
                    match &arg[at + letter.len_utf8()..] {
                        "" => rest.next().ok_or_else(|| missing(&shown))?,
                        attached => attached,
                    }
                };
                if let Some(stop) = options.set(name, value, &shown)? {
                    return Ok(Err(stop));
                }
                if valued {
                    break;
                }
            }
        } else {
            operands.push(arg.clone());
        }
    }
    Ok(Ok((options, operands)))
}

/// Where the text searched comes from, which decides what is done with a NUL byte in it.
#[derive(Clone, Copy, PartialEq)]
enum Origin {
    /// Named by the caller: it is searched, and a match in it is only reported.
    Named,
    /// Found in a folder: searching stops at the NUL.
    Walked,
}

/// ripgrep reads in pieces of this size, and looks for a NUL in each.
const PIECE: usize = 64 * 1024;

struct Search<'a> {
    options: &'a Options,
    regex: Regex,
    /// Whether a group of lines was printed, which the next is then set apart from.
    grouped: bool,
}

impl Search<'_> {
    /// Searches one file and says whether it matched.
    fn file(&mut self, data: &[u8], name: Option<&str>, origin: Origin, out: &mut dyn Write) -> bool {
        let options = self.options;
        let nul = data.iter().position(|&b| b == 0);
        // A walked file is searched up to the piece that holds its first NUL
        let stopped = nul.filter(|_| origin == Origin::Walked);
        let data = match stopped {
            Some(at) => {
                let piece = at / PIECE * PIECE;
                &data[..data[..piece].iter().rposition(|&b| b == b'\n').map_or(0, |end| end + 1)]
            }
            None => data,
        };
        if stopped.is_some() && options.mode == Mode::Count {
            return false;
        }
        let text = String::from_utf8_lossy(data);
        let lines: Vec<&str> = text.lines().collect();
        let most = options.most.unwrap_or(usize::MAX);
        let hits: Vec<usize> = (0..lines.len())
            .filter(|&i| self.regex.is_match(lines[i]) != options.invert)
            .take(most)
            .collect();
        if hits.is_empty() {
            return false;
        }
        if options.quiet {
            return true;
        }
        let label = name.unwrap_or("<stdin>");
        match options.mode {
            Mode::Files => {
                let _ = writeln!(out, "{label}");
                return true;
            }
            Mode::Count => {
                let count = if options.only && !options.invert {
                    hits.iter().map(|&i| self.regex.find_iter(lines[i]).count()).sum()
                } else {
                    hits.len()
                };
                if let Some(name) = name {
                    let _ = write!(out, "{name}:");
                }
                let _ = writeln!(out, "{count}");
                return true;
            }
            Mode::Lines => {}
        }
        if options.json {
            for i in hits {
                let line = lines[i];
                let found: Vec<_> = self.regex.find_iter(line).filter(|_| !options.invert)
                    .map(|m| json!({ "match": { "text": m.as_str() }, "start": m.start(), "end": m.end() }))
                    .collect();
                let _ = writeln!(out, "{}", json!({
                    "type": "match",
                    "data": { "path": { "text": label }, "lines": { "text": format!("{line}\n") }, "line_number": i + 1, "submatches": found }
                }));
            }
            return true;
        }

        let before = options.before.unwrap_or(options.context);
        let after = options.after.unwrap_or(options.context);
        let mut shown = Vec::new();
        let mut next = 0;
        for &i in &hits {
            let from = i.saturating_sub(before).max(next);
            next = (i + after + 1).min(lines.len()).max(next);
            shown.extend(from..next);
        }
        if let (Some(at), Origin::Named) = (nul, origin) {
            if at < PIECE || shown.iter().any(|&i| lines[i].contains('\0')) {
                if let Some(name) = name {
                    let _ = write!(out, "{name}: ");
                }
                let _ = writeln!(out, "binary file matches (found \"\\0\" byte around offset {at})");
                return true;
            }
        }
        let mut last: Option<usize> = None;
        for i in shown {
            if before + after > 0 && last.map_or(self.grouped, |last| i > last + 1) {
                let _ = writeln!(out, "--");
            }
            last = Some(i);
            let hit = hits.binary_search(&i).is_ok();
            let mark = if hit { ':' } else { '-' };
            let mut label = String::new();
            if let Some(name) = name {
                label.push_str(name);
                label.push(mark);
            }
            if options.numbers {
                label.push_str(&(i + 1).to_string());
                label.push(mark);
            }
            if hit && options.only && !options.invert {
                for found in self.regex.find_iter(lines[i]).filter(|m| !m.is_empty()) {
                    let _ = writeln!(out, "{label}{}", found.as_str());
                }
            } else {
                let _ = writeln!(out, "{label}{}", lines[i]);
            }
        }
        self.grouped = true;
        if let Some(at) = stopped {
            if let Some(name) = name {
                let _ = write!(out, "{name}: ");
            }
            let _ = writeln!(out, "WARNING: stopped searching binary file after match (found \"\\0\" byte around offset {at})");
        }
        true
    }
}

fn explain(path: &str, error: &io::Error) -> String {
    // WASI numbers its errors otherwise
    let why = match error.kind() {
        io::ErrorKind::NotFound => "No such file or directory (os error 2)".to_string(),
        _ => error.to_string(),
    };
    format!("rg: {path}: IO error for operation on {path}: {why}")
}

/// Runs `rg` with `args` in `cwd`, and returns its exit status.
pub fn run(args: &[String], cwd: &str, stdin: &mut dyn Read, out: &mut dyn Write, err: &mut dyn Write) -> Result<i32, Stop> {
    let fail = |message: &str, err: &mut dyn Write| {
        let _ = writeln!(err, "rg: {message}");
        Ok(2)
    };
    let (mut options, mut operands) = match parse(args) {
        Ok(parsed) => parsed?,
        Err(Mistake(message)) => return fail(&message, err),
    };
    let mut patterns = std::mem::take(&mut options.patterns);
    if patterns.is_empty() && !options.list {
        if operands.is_empty() {
            return fail("ripgrep requires at least one pattern to execute a search", err);
        }
        patterns.push(operands.remove(0));
    }
    let mut pattern = patterns.iter().map(|p| if options.fixed { regex::escape(p) } else { p.clone() }).collect::<Vec<_>>().join("|");
    if options.word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    let ignore_case = match options.case {
        Case::Exact => false,
        Case::Ignore => true,
        Case::Smart => !pattern.chars().any(char::is_uppercase),
    };
    let regex = RegexBuilder::new(&pattern).case_insensitive(ignore_case).build()
        .map_err(|e| Stop::Unsupported(format!("invalid regex '{pattern}': {e}")))?;
    let mut search = Search { options: &options, regex, grouped: false };

    let mut input = Vec::new();
    if operands.is_empty() {
        if !options.list {
            let _ = stdin.read_to_end(&mut input);
        }
        operands.push(if input.is_empty() { "." } else { "-" }.to_string());
    } else if operands.iter().any(|path| path == "-") {
        let _ = stdin.read_to_end(&mut input);
    }
    // Lines are shown with their file's name unless one file is all that was asked for
    let names = options.with_name.unwrap_or_else(|| {
        operands.len() > 1 || operands.iter().any(|path| path != "-" && fs::metadata(resolve_path(cwd, path)).is_ok_and(|m| m.is_dir()))
    });
    let (mut matched, mut failed) = (false, false);
    for operand in &operands {
        if operand == "-" && !options.list {
            matched |= search.file(&input, names.then_some("<stdin>"), Origin::Named, out);
        } else {
            let abs = resolve_path(cwd, operand);
            let meta = match fs::metadata(&abs) {
                // The empty path is not the folder it would be read as
                _ if operand.is_empty() => Err(io::Error::from(io::ErrorKind::NotFound)),
                meta => meta,
            };
            let origin = match meta {
                Ok(meta) if meta.is_dir() => Origin::Walked,
                Ok(_) => Origin::Named,
                Err(e) => {
                    let _ = writeln!(err, "{}", explain(operand, &e));
                    failed = true;
                    continue;
                }
            };
            for entry in walk(&abs, operand, cwd, &options.walk).into_iter().filter(|e| !e.is_dir) {
                if options.list {
                    matched = true;
                    if !options.quiet {
                        let _ = writeln!(out, "{}", entry.display_path);
                    }
                    continue;
                }
                match fs::read(&entry.abs_path) {
                    Ok(data) => {
                        let listed = options.mode == Mode::Files || options.json;
                        let name = (names || listed).then_some(entry.display_path.as_str());
                        matched |= search.file(&data, name, origin, out);
                    }
                    Err(e) => {
                        let _ = writeln!(err, "{}", explain(&entry.display_path, &e));
                        failed = true;
                    }
                }
                if options.quiet && matched {
                    break;
                }
            }
        }
        // A match settles `-q`, whatever else would fail
        if options.quiet && matched {
            return Ok(0);
        }
    }
    Ok(if failed { 2 } else { i32::from(!matched) })
}
