//! `rg`: rg.wasm and the shell's built-in are this one function, and print as ripgrep does when its
//! output is not a terminal.
use super::ignore::{glob_to_regex, parse_gitignore_rule, resolve_path, walk, WalkOptions};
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
    CountMatches,
    Files,
    Without,
    Json,
    TypeList,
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
    line: bool,
    invert: bool,
    numbers: Option<bool>,
    column: bool,
    heading: bool,
    only: bool,
    quiet: bool,
    list: bool,
    multiline: bool,
    dotall: bool,
    /// Binary files found in a folder are searched as named ones are.
    binary: bool,
    /// No file is binary.
    text: bool,
    unrestricted: usize,
    messages: bool,
    replace: Option<String>,
    pattern_files: Vec<String>,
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
    ('g', "glob"), ('d', "max-depth"), ('t', "type"), ('T', "type-not"), ('u', "unrestricted"),
    ('x', "line-regexp"), ('f', "file"), ('U', "multiline"), ('r', "replace"), ('a', "text"), ('L', "follow"),
];
const VALUED: &[&str] = &[
    "regexp", "after-context", "before-context", "context", "max-count", "glob", "max-depth", "type", "type-not",
    "file", "replace", "iglob", "sort", "color", "maxdepth",
];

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
            "count-matches" => self.mode = Mode::CountMatches,
            "files-with-matches" => self.mode = Mode::Files,
            "files-without-match" => self.mode = Mode::Without,
            "json" => self.mode = Mode::Json,
            "type-list" => self.mode = Mode::TypeList,
            "line-number" => self.numbers = Some(true),
            "no-line-number" => self.numbers = Some(false),
            "column" => self.column = true,
            "no-column" => self.column = false,
            "heading" => self.heading = true,
            "no-heading" => self.heading = false,
            "only-matching" => self.only = true,
            "quiet" => self.quiet = true,
            "line-regexp" => self.line = true,
            "multiline" => self.multiline = true,
            "multiline-dotall" => self.dotall = true,
            "binary" => self.binary = true,
            "text" => self.text = true,
            "no-messages" => self.messages = false,
            "replace" => self.replace = Some(value.to_string()),
            "file" => self.pattern_files.push(value.to_string()),
            // What these ask for is what happens anyway: links are followed and paths sorted
            "follow" | "no-config" | "sort-files" => {}
            "sort" if value == "path" || value == "none" => {}
            "color" if value == "never" || value == "auto" => {}
            "sort" | "color" => return Ok(Some(Stop::Unsupported(format!("unsupported value '{value}' for {shown}")))),
            "unrestricted" => {
                self.unrestricted += 1;
                match self.unrestricted {
                    1 => self.walk.no_ignore = true,
                    2 => self.walk.hidden = true,
                    3 => self.binary = true,
                    _ => return Err(Mistake(format!("error parsing flag {shown}: flag can only be repeated up to 3 times"))),
                }
            }
            "with-filename" => self.with_name = Some(true),
            "no-filename" => self.with_name = Some(false),
            "hidden" => self.walk.hidden = true,
            "no-ignore" => self.walk.no_ignore = true,
            "files" => self.list = true,
            "help" => return Ok(Some(Stop::Help)),
            "regexp" => self.patterns.push(value.to_string()),
            "after-context" => self.after = Some(number()?),
            "before-context" => self.before = Some(number()?),
            "context" => self.context = number()?,
            "max-count" => self.most = Some(number()?),
            "max-depth" | "maxdepth" => self.walk.max_depth = Some(number()?),
            "glob" | "iglob" => {
                let bad = || Mistake(format!("error parsing glob '{value}'"));
                let mut rule = parse_gitignore_rule(value).ok_or_else(bad)?;
                if name == "iglob" {
                    rule.re = Regex::new(&format!("(?i){}", rule.re.as_str())).map_err(|_| bad())?;
                }
                self.walk.globs.push(rule);
            }
            "type" | "type-not" => self.walk.types.push((name == "type-not", names_of(value)?)),
            _ => return Ok(Some(Stop::Unsupported(format!("unrecognized flag {shown}")))),
        }
        Ok(None)
    }
}

/// ripgrep's table of file types, as `rg --type-list` of 14.1.1 prints it. The `ignore` crate holds
/// the same one, but depending on it makes every program built with it some 200 KB larger.
const TYPES: &str = include_str!("types.txt");

fn types() -> impl Iterator<Item = (&'static str, &'static str)> {
    TYPES.lines().filter_map(|line| line.split_once(": "))
}

/// What the files of a type, or of `all`, are named.
fn names_of(name: &str) -> Result<Vec<Regex>, Mistake> {
    let names: Vec<Regex> = types()
        .filter(|(own, _)| name == "all" || *own == name)
        .flat_map(|(_, globs)| globs.split(", "))
        .filter_map(|glob| glob_to_regex(glob, false))
        .collect();
    if names.is_empty() {
        return Err(Mistake(format!("unrecognized file type: {name}")));
    }
    Ok(names)
}

/// The options and the other arguments, or why there is nothing to run.
fn parse(args: &[String]) -> Result<Result<(Options, Vec<String>), Stop>, Mistake> {
    let mut options = Options {
        mode: Mode::Lines, case: Case::Exact, fixed: false, word: false, line: false, invert: false, numbers: None,
        column: false, heading: false, only: false, quiet: false, list: false, multiline: false, dotall: false,
        binary: false, text: false, unrestricted: 0, messages: true, replace: None, pattern_files: Vec::new(),
        with_name: None, before: None, after: None, context: 0, most: None, patterns: Vec::new(),
        walk: WalkOptions { hidden: false, no_ignore: false, max_depth: None, globs: Vec::new(), types: Vec::new() },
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
    /// Standard input, which is read in pieces as a found file is.
    Input,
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
    /// The lines that match, and for each the places in it that do. With `-U` a match may cover
    /// several lines. The count is of matching lines, or of matches with `-U` and `--count-matches`.
    fn hits(&self, text: &str, lines: &[&str]) -> (Vec<usize>, Vec<Vec<(usize, usize)>>, usize) {
        let options = self.options;
        let most = options.most.unwrap_or(usize::MAX);
        let mut spans = vec![Vec::new(); lines.len()];
        let mut matched = vec![false; lines.len()];
        let mut matches = 0;
        if options.multiline {
            let starts: Vec<usize> = lines.iter().map(|line| line.as_ptr() as usize - text.as_ptr() as usize).collect();
            let line_of = |at: usize| starts.partition_point(|&start| start <= at).saturating_sub(1);
            for found in self.regex.find_iter(text).filter(|m| m.start() < text.len()).take(most) {
                matches += 1;
                for i in line_of(found.start())..=line_of(found.end().saturating_sub(1).max(found.start())) {
                    matched[i] = true;
                    let from = found.start().saturating_sub(starts[i]).min(lines[i].len());
                    let to = (found.end() - starts[i]).min(lines[i].len());
                    spans[i].push((from, to));
                }
            }
        } else {
            for (i, line) in lines.iter().enumerate() {
                matched[i] = self.regex.is_match(line);
            }
        }
        let hits: Vec<usize> = (0..lines.len()).filter(|&i| matched[i] != options.invert).take(most).collect();
        if !options.multiline && !options.invert && (options.only || options.column || options.mode == Mode::CountMatches) {
            for &i in &hits {
                spans[i] = self.regex.find_iter(lines[i]).map(|m| (m.start(), m.end())).collect();
                matches += spans[i].len();
            }
        }
        let counts_matches = !options.invert
            && (options.mode == Mode::CountMatches || options.mode == Mode::Count && (options.only || options.multiline));
        let count = if counts_matches { matches } else { hits.len() };
        (hits, spans, count)
    }

    /// Searches one file and says whether there is something to tell of it: a match, or with
    /// `--files-without-match` none.
    fn file(&mut self, data: &[u8], name: Option<&str>, origin: Origin, out: &mut dyn Write) -> bool {
        let options = self.options;
        let nul = data.iter().position(|&b| b == 0).filter(|_| !options.text);
        // A file found in a folder is searched up to the piece that holds its first NUL
        let found = origin == Origin::Walked;
        let stopped = nul.filter(|_| found);
        let all = data;
        let data = match stopped {
            Some(at) => {
                let piece = at / PIECE * PIECE;
                &data[..data[..piece].iter().rposition(|&b| b == b'\n').map_or(0, |end| end + 1)]
            }
            None => data,
        };
        let counting = matches!(options.mode, Mode::Count | Mode::CountMatches);
        if stopped.is_some() && !options.binary && (counting || options.mode == Mode::Without) {
            return false;
        }
        // `--binary` goes on beyond the NUL
        let text = String::from_utf8_lossy(if options.binary && stopped.is_some() { all } else { data });
        let lines: Vec<&str> = text.lines().collect();
        let (hits, spans, count) = self.hits(&text, &lines);
        let label = name.unwrap_or("<stdin>");
        if options.mode == Mode::Without {
            if hits.is_empty() && !options.quiet {
                let _ = writeln!(out, "{label}");
            }
            return hits.is_empty();
        }
        // With `--binary` a match beyond the NUL is told of too
        let beyond = stopped.is_some() && options.binary && !hits.is_empty();
        if hits.is_empty() {
            return false;
        }
        if options.quiet {
            return true;
        }
        match options.mode {
            Mode::Files => {
                let _ = writeln!(out, "{label}");
                return true;
            }
            Mode::Count | Mode::CountMatches => {
                if let Some(name) = name {
                    let _ = write!(out, "{name}:");
                }
                let _ = writeln!(out, "{count}");
                return true;
            }
            _ => {}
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
        if options.mode == Mode::Json {
            for i in shown {
                let line = lines[i];
                let hit = hits.binary_search(&i).is_ok();
                let found: Vec<_> = self.regex.find_iter(line).filter(|_| hit && !options.invert)
                    .map(|m| json!({ "match": { "text": m.as_str() }, "start": m.start(), "end": m.end() }))
                    .collect();
                let _ = writeln!(out, "{}", json!({
                    "type": if hit { "match" } else { "context" },
                    "data": { "path": { "text": label }, "lines": { "text": format!("{line}\n") }, "line_number": i + 1, "submatches": found }
                }));
            }
            return true;
        }

        let binary = nul.filter(|&at| !found && (at < PIECE || shown.iter().any(|&i| lines[i].contains('\0'))));
        let binary = binary.or(nul.filter(|_| beyond));
        if let Some(at) = binary {
            // The lines read before the piece with the NUL are shown ahead of the report
            let read = if found || origin == Origin::Input { at / PIECE * PIECE } else { 0 };
            let mut end = 0;
            shown.retain(|&i| {
                end = lines[i].as_ptr() as usize - text.as_ptr() as usize + lines[i].len();
                end < read
            });
        }
        let heading = name.filter(|_| options.heading);
        let numbers = options.numbers.unwrap_or(options.column);
        let mut last: Option<usize> = None;
        if !shown.is_empty() {
            if let Some(name) = heading {
                if self.grouped {
                    let _ = writeln!(out);
                }
                let _ = writeln!(out, "{name}");
            }
        }
        for &i in &shown {
            if before + after > 0 && last.map_or(self.grouped && heading.is_none(), |last| i > last + 1) {
                let _ = writeln!(out, "--");
            }
            last = Some(i);
            let hit = hits.binary_search(&i).is_ok();
            let mark = if hit { ':' } else { '-' };
            let prefix = |column: Option<usize>| {
                let mut prefix = String::new();
                if let Some(name) = name.filter(|_| heading.is_none()) {
                    prefix.push_str(name);
                    prefix.push(mark);
                }
                if numbers {
                    prefix.push_str(&(i + 1).to_string());
                    prefix.push(mark);
                }
                if let Some(column) = column.filter(|_| options.column) {
                    prefix.push_str(&(column + 1).to_string());
                    prefix.push(mark);
                }
                prefix
            };
            let line = lines[i];
            let replace = options.replace.as_deref().filter(|_| hit && !options.invert);
            if hit && options.only && !options.invert {
                for &(from, to) in spans[i].iter().filter(|(from, to)| from < to) {
                    let part = &line[from..to];
                    let part = match replace {
                        Some(with) => self.regex.replace(part, with),
                        None => part.into(),
                    };
                    let _ = writeln!(out, "{}{part}", prefix(Some(from)));
                }
            } else {
                let column = spans[i].first().filter(|_| hit).map(|span| span.0);
                let line = match replace {
                    Some(with) => self.regex.replace_all(line, with),
                    None => line.into(),
                };
                let _ = writeln!(out, "{}{line}", prefix(column));
            }
        }
        self.grouped |= !shown.is_empty();
        if let Some(at) = binary {
            if let Some(name) = name {
                let _ = write!(out, "{name}: ");
            }
            let _ = writeln!(out, "binary file matches (found \"\\0\" byte around offset {at})");
            self.grouped = true;
        } else if let Some(at) = stopped {
            if let Some(name) = name {
                let _ = write!(out, "{name}: ");
            }
            let _ = writeln!(out, "WARNING: stopped searching binary file after match (found \"\\0\" byte around offset {at})");
        }
        true
    }
}

fn why(error: &io::Error) -> String {
    // WASI numbers its errors otherwise
    match error.kind() {
        io::ErrorKind::NotFound => "No such file or directory (os error 2)".to_string(),
        _ => error.to_string(),
    }
}

fn explain(path: &str, error: &io::Error) -> String {
    format!("rg: {path}: IO error for operation on {path}: {}", why(error))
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
    if options.mode == Mode::TypeList {
        let _ = out.write_all(TYPES.as_bytes());
        return Ok(0);
    }
    let multiline_with = [(options.replace.is_some(), "--replace"), (options.mode == Mode::Json, "--json")];
    if let Some((_, flag)) = multiline_with.iter().find(|(on, _)| options.multiline && *on) {
        return Err(Stop::Unsupported(format!("unsupported flag {flag} with --multiline")));
    }
    if options.replace.is_some() && options.mode == Mode::Json {
        return Err(Stop::Unsupported("unsupported flag --replace with --json".into()));
    }
    let mut patterns = std::mem::take(&mut options.patterns);
    let mut input = Vec::new();
    let mut input_read = false;
    let given = !patterns.is_empty() || !options.pattern_files.is_empty();
    for file in &options.pattern_files {
        let read = if file == "-" {
            input_read = true;
            let mut text = Vec::new();
            stdin.read_to_end(&mut text).map(|_| text)
        } else {
            fs::read(resolve_path(cwd, file))
        };
        match read {
            Ok(text) => patterns.extend(String::from_utf8_lossy(&text).lines().map(str::to_string)),
            Err(e) => return fail(&format!("{file}: {}", why(&e)), err),
        }
    }
    if !given && !options.list {
        if operands.is_empty() {
            return fail("ripgrep requires at least one pattern to execute a search", err);
        }
        patterns.push(operands.remove(0));
    }
    let newline = |p: &String| p.contains('\n') || !options.fixed && p.replace("\\\\", "").contains("\\n");
    if !options.multiline && patterns.iter().any(newline) {
        return fail("the literal \"\\n\" is not allowed in a regex\n\nConsider enabling multiline mode with the --multiline flag (or -U for short).\nWhen multiline mode is enabled, new line characters can be matched.", err);
    }
    let smart = !patterns.iter().any(|p| {
        let mut chars = p.chars();
        // A letter after a backslash names a class, not itself
        std::iter::from_fn(|| match chars.next()? {
            '\\' if !options.fixed => {
                chars.next();
                Some(false)
            }
            c => Some(c.is_uppercase()),
        })
        .any(|upper| upper)
    });
    let none = patterns.is_empty() && !options.list;
    let mut pattern = patterns.iter().map(|p| if options.fixed { regex::escape(p) } else { p.clone() }).collect::<Vec<_>>().join("|");
    if options.line {
        pattern = format!("^(?:{pattern})$");
    } else if options.word {
        pattern = format!(r"\b{{start-half}}(?:{pattern})\b{{end-half}}");
    }
    if none {
        pattern = r"[^\s\S]".to_string();
    }
    let ignore_case = match options.case {
        Case::Exact => false,
        Case::Ignore => true,
        Case::Smart => smart,
    };
    let regex = RegexBuilder::new(&pattern).case_insensitive(ignore_case)
        .multi_line(options.multiline).dot_matches_new_line(options.dotall).build()
        .map_err(|e| Stop::Unsupported(format!("invalid regex '{pattern}': {e}")))?;
    let mut search = Search { options: &options, regex, grouped: false };

    if operands.is_empty() {
        if !options.list && !input_read {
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
            let name = names || matches!(options.mode, Mode::Files | Mode::Without);
            matched |= search.file(&input, name.then_some("<stdin>"), Origin::Input, out);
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
                    if options.messages {
                        let _ = writeln!(err, "{}", explain(operand, &e));
                    }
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
                        let listed = matches!(options.mode, Mode::Files | Mode::Without | Mode::Json);
                        let name = (names || listed).then_some(entry.display_path.as_str());
                        matched |= search.file(&data, name, origin, out);
                    }
                    Err(e) => {
                        if options.messages {
                            let _ = writeln!(err, "{}", explain(&entry.display_path, &e));
                        }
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
