//! `rg`: rg.wasm and the shell's built-in are this one function, and print as ripgrep does when its
//! output is not a terminal.
use super::ignore::{glob_to_regex, parse_gitignore_rule, resolve_path, walk, WalkEntry, WalkOptions};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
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
    color: bool,
    vimgrep: bool,
    trim: bool,
    /// Paths end in a NUL byte.
    null: bool,
    /// Longer lines are not printed; 0 is no limit.
    longest: usize,
    stats: bool,
    /// Walks go by path already.
    order: Order,
    with_name: Option<bool>,
    before: Option<usize>,
    after: Option<usize>,
    context: usize,
    most: Option<usize>,
    patterns: Vec<String>,
    walk: WalkOptions,
}

#[derive(Clone, Copy, PartialEq)]
enum Order {
    Path,
    PathReversed,
    /// By when a file was written, or read; the newest first with `newest`.
    Time { read: bool, newest: bool },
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
    ('M', "max-columns"), ('p', "pretty"), ('0', "null"), ('j', "threads"),
];
const VALUED: &[&str] = &[
    "regexp", "after-context", "before-context", "context", "max-count", "glob", "max-depth", "type", "type-not",
    "file", "replace", "iglob", "sort", "sortr", "color", "maxdepth", "max-columns", "threads",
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
            "follow" => self.walk.follow = true,
            // Each takes back what the flag without `no-` asked for, or the one with it
            "no-follow" => self.walk.follow = false,
            "no-hidden" => self.walk.hidden = false,
            "ignore" | "ignore-vcs" => self.walk.no_ignore = false,
            "ignore-parent" => self.walk.no_ignore_parent = false,
            "no-fixed-strings" => self.fixed = false,
            "no-invert-match" => self.invert = false,
            "no-multiline" => self.multiline = false,
            "no-multiline-dotall" => self.dotall = false,
            "no-binary" => self.binary = false,
            "no-text" => self.text = false,
            "no-trim" => self.trim = false,
            "no-stats" => self.stats = false,
            "messages" => self.messages = true,
            "no-json" => if self.mode == Mode::Json { self.mode = Mode::Lines },
            // What these ask for is what happens anyway
            "no-config" | "no-sort-files" | "no-pre" | "no-encoding" | "no-search-zip" | "no-pcre2" => {}
            "threads" => {
                number()?;
            }
            "sort-files" => self.order = Order::Path,
            "sort" | "sortr" if value == "path" => self.order = if name == "sortr" { Order::PathReversed } else { Order::Path },
            "sort" | "sortr" if value == "modified" || value == "accessed" => self.order = Order::Time { read: value == "accessed", newest: name == "sortr" },
            "sort" | "sortr" if value == "none" => {}
            "color" if value == "never" || value == "auto" => self.color = false,
            "color" if value == "always" || value == "ansi" => self.color = true,
            "sort" | "sortr" | "color" => return Ok(Some(Stop::Unsupported(format!("unsupported value '{value}' for {shown}")))),
            "pretty" => (self.color, self.heading, self.numbers) = (true, true, Some(true)),
            "vimgrep" => self.vimgrep = true,
            "trim" => self.trim = true,
            "null" => self.null = true,
            "max-columns" => self.longest = number()?,
            "stats" => self.stats = true,
            // Of the rules that version control brings, only .gitignore is read
            "no-ignore-vcs" => self.walk.no_ignore = true,
            "no-ignore-parent" => self.walk.no_ignore_parent = true,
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
        color: false, vimgrep: false, trim: false, null: false, longest: 0, stats: false, order: Order::Path,
        with_name: None, before: None, after: None, context: 0, most: None, patterns: Vec::new(),
        walk: WalkOptions {
            hidden: false, no_ignore: false, no_ignore_parent: false, follow: false, max_depth: None,
            globs: Vec::new(), types: Vec::new(),
        },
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

/// What `--stats` counts, and `--json` tells of each file and of all.
#[derive(Default)]
struct Stats {
    matches: usize,
    lines: usize,
    matched: usize,
    files: usize,
    printed: usize,
    searched: usize,
}

impl Stats {
    fn json(&self, searches: usize) -> Value {
        json!({
            "elapsed": elapsed(), "searches": searches, "searches_with_match": self.matched,
            "bytes_searched": self.searched, "bytes_printed": self.printed, "matched_lines": self.lines, "matches": self.matches,
        })
    }
}

/// A run has no clock of its own, so that it can be run again with the same bytes.
fn elapsed() -> Value {
    json!({ "secs": 0, "nanos": 0, "human": "0.000000s" })
}

/// Counts what is written through it.
struct Counted<'a> {
    to: &'a mut dyn Write,
    bytes: usize,
}

impl Write for Counted<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let written = self.to.write(data)?;
        self.bytes += written;
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.to.flush()
    }
}

/// `text` in the colors of `code`, as ripgrep writes them.
fn paint(color: bool, code: &str, text: &str) -> String {
    match (color, code) {
        (false, _) => text.to_string(),
        (true, "") => format!("\x1b[0m{text}\x1b[0m"),
        (true, "match") => format!("\x1b[0m\x1b[1m\x1b[31m{text}\x1b[0m"),
        (true, code) => format!("\x1b[0m\x1b[{code}m{text}\x1b[0m"),
    }
}

const PATH: &str = "35";
const LINE: &str = "32";

impl Options {
    fn path(&self, name: &str) -> String {
        paint(self.color, PATH, name)
    }

    /// What follows a path: `mark`, or the NUL of `--null`.
    fn after_path(&self, mark: char) -> char {
        if self.null { '\0' } else { mark }
    }
}

struct Search<'a> {
    options: &'a Options,
    regex: Regex,
    /// Whether a group of lines was printed, which the next is then set apart from.
    grouped: bool,
    /// Over every file searched.
    all: Stats,
    /// Over the files that matched, which is what `--json` sums.
    told: Stats,
    /// The lines before those of the piece that is searched, of an input that comes in pieces.
    base: usize,
    /// `-m`: how many more lines may match in it.
    most: Option<usize>,
}

/// The lines that match, the places in each line that do, and how many matches and matching lines.
struct Hits {
    at: Vec<usize>,
    spans: Vec<Vec<(usize, usize)>>,
    matches: usize,
}

impl Search<'_> {
    /// With `-U` a match may cover several lines.
    fn hits(&self, text: &str, lines: &[&str]) -> Hits {
        let options = self.options;
        let most = self.most.unwrap_or(usize::MAX);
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
        let at: Vec<usize> = (0..lines.len()).filter(|&i| matched[i] != options.invert).take(most).collect();
        let places = options.only || options.column || options.vimgrep || options.color || options.longest > 0
            || options.stats || matches!(options.mode, Mode::CountMatches | Mode::Json);
        if !options.multiline && !options.invert && places {
            for &i in &at {
                spans[i] = self.regex.find_iter(lines[i]).map(|m| (m.start(), m.end())).collect();
                matches += spans[i].len();
            }
        }
        if options.invert {
            matches = 0;
        }
        Hits { at, spans, matches }
    }

    /// Searches one file and says whether there is something to tell of it: a match, or with
    /// `--files-without-match` none.
    fn file(&mut self, data: &[u8], name: Option<&str>, origin: Origin, out: &mut Counted) -> bool {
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
        self.all.files += 1;
        if stopped.is_some() && !options.binary && (counting || options.mode == Mode::Without) {
            return false;
        }
        // `--binary` goes on beyond the NUL
        let text = String::from_utf8_lossy(if options.binary && stopped.is_some() { all } else { data });
        // A line keeps the `\r` before its end, as ripgrep's do
        let lines: Vec<&str> = text.split_inclusive('\n').map(|line| line.strip_suffix('\n').unwrap_or(line)).collect();
        let start = |i: usize| lines[i].as_ptr() as usize - text.as_ptr() as usize;
        let end = |i: usize| (start(i) + lines[i].len() + 1).min(text.len());
        let hits = self.hits(&text, &lines);
        let searched = match hits.at.last() {
            Some(&last) if self.most == Some(hits.at.len()) => end(last),
            _ => text.len(),
        };
        self.all.searched += searched;
        let label = name.unwrap_or("<stdin>");
        if options.mode == Mode::Without {
            if hits.at.is_empty() && !options.quiet {
                let _ = write!(out, "{}{}", options.path(label), options.after_path('\n'));
            }
            return hits.at.is_empty();
        }
        if hits.at.is_empty() {
            return false;
        }
        self.all.matched += 1;
        self.all.lines += hits.at.len();
        self.all.matches += hits.matches;
        if options.quiet {
            // `--json` still sums up what was found
            self.told.matched += 1;
            self.told.lines += hits.at.len();
            self.told.matches += hits.matches;
            self.told.searched += searched;
            return true;
        }
        match options.mode {
            Mode::Files => {
                let _ = write!(out, "{}{}", options.path(label), options.after_path('\n'));
                true
            }
            Mode::Count | Mode::CountMatches => {
                let matches = !options.invert
                    && (options.mode == Mode::CountMatches || options.only || options.multiline);
                if let Some(name) = name {
                    let _ = write!(out, "{}{}", options.path(name), options.after_path(':'));
                }
                let _ = writeln!(out, "{}", if matches { hits.matches } else { hits.at.len() });
                true
            }
            Mode::Json => {
                self.json(&lines, &text, &hits, label, nul, searched, out);
                true
            }
            _ => {
                let before_printing = out.bytes;
                // With `--binary` a match beyond the NUL is told of too
                let beyond = stopped.is_some() && options.binary;
                self.lines(&lines, &text, &hits, name, origin, nul, beyond, stopped, out);
                self.all.printed += out.bytes - before_printing;
                true
            }
        }
    }

    /// The lines around those that match.
    fn shown(&self, hits: &Hits, lines: usize) -> Vec<usize> {
        let before = self.options.before.unwrap_or(self.options.context);
        let after = self.options.after.unwrap_or(self.options.context);
        let mut shown = Vec::new();
        let mut next = 0;
        for &i in &hits.at {
            let from = i.saturating_sub(before).max(next);
            next = (i + after + 1).min(lines).max(next);
            shown.extend(from..next);
        }
        shown
    }

    #[allow(clippy::too_many_arguments)]
    fn json(&mut self, lines: &[&str], text: &str, hits: &Hits, label: &str, nul: Option<usize>, searched: usize, out: &mut Counted) {
        let path = json!({ "text": label });
        let first = out.bytes;
        let _ = writeln!(out, "{}", json!({ "type": "begin", "data": { "path": path } }));
        for i in self.shown(hits, lines.len()) {
            let line = lines[i];
            let start = line.as_ptr() as usize - text.as_ptr() as usize;
            let end = if text.as_bytes().get(start + line.len()) == Some(&b'\n') { "\n" } else { "" };
            let hit = hits.at.binary_search(&i).is_ok();
            let found: Vec<_> = hits.spans[i].iter().filter(|_| hit && !self.options.invert)
                .map(|&(from, to)| json!({ "match": { "text": &line[from..to] }, "start": from, "end": to }))
                .collect();
            let _ = writeln!(out, "{}", json!({
                "type": if hit { "match" } else { "context" },
                "data": { "path": path, "lines": { "text": format!("{line}{end}") }, "line_number": i + 1, "absolute_offset": start, "submatches": found }
            }));
        }
        let stats = Stats { matches: hits.matches, lines: hits.at.len(), matched: 1, files: 1, printed: out.bytes - first, searched };
        let _ = writeln!(out, "{}", json!({
            "type": "end",
            "data": { "path": path, "binary_offset": nul, "stats": stats.json(1) }
        }));
        let told = &mut self.told;
        told.matches += stats.matches;
        told.lines += stats.lines;
        told.matched += 1;
        told.printed += stats.printed;
        told.searched += stats.searched;
    }

    #[allow(clippy::too_many_arguments)]
    fn lines(
        &mut self, lines: &[&str], text: &str, hits: &Hits, name: Option<&str>, origin: Origin, nul: Option<usize>,
        beyond: bool, stopped: Option<usize>, out: &mut Counted,
    ) {
        let options = self.options;
        let found = origin == Origin::Walked;
        let mut shown = self.shown(hits, lines.len());
        let binary = nul.filter(|&at| !found && (at < PIECE || shown.iter().any(|&i| lines[i].contains('\0'))));
        let binary = binary.or(nul.filter(|_| beyond));
        if let Some(at) = binary {
            // The lines read before the piece with the NUL are shown ahead of the report
            let read = if found || origin == Origin::Input { at / PIECE * PIECE } else { 0 };
            shown.retain(|&i| lines[i].as_ptr() as usize - text.as_ptr() as usize + lines[i].len() < read);
        }
        let heading = name.filter(|_| options.heading);
        let numbers = options.numbers.unwrap_or(options.column || options.vimgrep);
        let context = options.before.unwrap_or(options.context) + options.after.unwrap_or(options.context) > 0;
        let mut last: Option<usize> = None;
        if let Some(name) = heading.filter(|_| !shown.is_empty()) {
            if self.grouped {
                let _ = writeln!(out);
            }
            let _ = write!(out, "{}{}", options.path(name), options.after_path('\n'));
        }
        for &i in &shown {
            if context && last.map_or(self.grouped && heading.is_none(), |last| i > last + 1) {
                let _ = writeln!(out, "--");
            }
            last = Some(i);
            let hit = hits.at.binary_search(&i).is_ok();
            let mark = if hit { ':' } else { '-' };
            let prefix = |column: Option<usize>| {
                let mut prefix = String::new();
                if let Some(name) = name.filter(|_| heading.is_none()) {
                    prefix.push_str(&options.path(name));
                    prefix.push(options.after_path(mark));
                }
                if numbers {
                    prefix.push_str(&paint(options.color, LINE, &(self.base + i + 1).to_string()));
                    prefix.push(mark);
                }
                if let Some(column) = column.filter(|_| options.column || options.vimgrep) {
                    prefix.push_str(&paint(options.color, "", &(column + 1).to_string()));
                    prefix.push(mark);
                }
                prefix
            };
            let line = lines[i];
            let start = line.as_ptr() as usize - text.as_ptr() as usize;
            let terminator = usize::from(text.as_bytes().get(start + line.len()) == Some(&b'\n'));
            let spans = &hits.spans[i];
            let matching = hit && !options.invert;
            let too_long = |length: usize| options.longest > 0 && length + terminator > options.longest;
            let omitted = || {
                if !hit {
                    "[Omitted long context line]".to_string()
                } else if options.column || options.vimgrep || options.color || options.only {
                    format!("[Omitted long line with {} matches]", spans.len())
                } else {
                    "[Omitted long matching line]".to_string()
                }
            };
            let replace = options.replace.as_deref().filter(|_| matching);
            // The whole line as it is shown
            let whole = || {
                let mut written = String::new();
                if let Some(with) = replace {
                    let mut at = 0;
                    for found in self.regex.captures_iter(line) {
                        let all = found.get(0).map_or(at..at, |m| m.range());
                        let mut part = String::new();
                        found.expand(with, &mut part);
                        written.push_str(&line[at..all.start]);
                        written.push_str(&paint(options.color, "match", &part));
                        at = all.end;
                    }
                    written.push_str(&line[at..]);
                } else if options.color && matching {
                    let mut at = 0;
                    for &(from, to) in spans.iter().filter(|(from, to)| from < to) {
                        written.push_str(&line[at..from]);
                        written.push_str(&paint(true, "match", &line[from..to]));
                        at = to;
                    }
                    written.push_str(&line[at..]);
                } else {
                    written.push_str(line);
                }
                if options.trim {
                    written = written.trim_start_matches(|c: char| c.is_ascii_whitespace()).to_string();
                }
                if too_long(written.len()) { omitted() } else { written }
            };
            let part = |from: usize, to: usize| {
                let part = &line[from..to];
                let part = match replace {
                    Some(with) => self.regex.replace(part, with),
                    None => part.into(),
                };
                if too_long(part.len()) { omitted() } else { paint(options.color, "match", &part) }
            };
            if matching && options.vimgrep {
                // A row for each match
                for &(from, to) in spans {
                    let row = if options.only { part(from, to) } else { whole() };
                    let _ = writeln!(out, "{}{row}", prefix(Some(from)));
                }
            } else if matching && options.only {
                for &(from, to) in spans.iter().filter(|(from, to)| from < to) {
                    let _ = writeln!(out, "{}{}", prefix(Some(from)), part(from, to));
                }
            } else {
                let column = spans.first().filter(|_| hit).map(|span| span.0);
                let _ = writeln!(out, "{}{}", prefix(column), whole());
            }
        }
        self.grouped |= !shown.is_empty();
        if let Some(at) = binary {
            if let Some(name) = name {
                let _ = write!(out, "{}: ", options.path(name));
            }
            let _ = writeln!(out, "binary file matches (found \"\\0\" byte around offset {at})");
            self.grouped = true;
        } else if let Some(at) = stopped {
            if let Some(name) = name {
                let _ = write!(out, "{}: ", options.path(name));
            }
            let _ = writeln!(out, "WARNING: stopped searching binary file after match (found \"\\0\" byte around offset {at})");
        }
    }

    /// Searches, or with `--files` names, one file the walk found. False when it could not be read.
    fn entry(&mut self, entry: &WalkEntry, origin: Origin, names: bool, out: &mut Counted, matched: &mut bool) -> io::Result<()> {
        let options = self.options;
        if options.list {
            *matched = true;
            if !options.quiet {
                let _ = write!(out, "{}{}", options.path(&entry.display_path), options.after_path('\n'));
            }
            return Ok(());
        }
        let data = fs::read(&entry.abs_path)?;
        let listed = matches!(options.mode, Mode::Files | Mode::Without | Mode::Json);
        let name = (names || listed).then_some(entry.display_path.as_str());
        *matched |= self.file(&data, name, origin, out);
        Ok(())
    }
}

/// Append what `from` has now to `into`; false at its end.
fn read_some(from: &mut dyn Read, into: &mut Vec<u8>) -> bool {
    let mut piece = [0; 16_384];
    loop {
        match from.read(&mut piece) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            read => {
                let read = read.unwrap_or(0);
                into.extend_from_slice(&piece[..read]);
                return read > 0;
            }
        }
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
/// `live`: the input is still coming, and is searched as it does where the options allow it.
pub fn run(args: &[String], cwd: &str, stdin: &mut dyn Read, live: bool, out: &mut dyn Write, err: &mut dyn Write) -> Result<i32, Stop> {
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
    if options.multiline && options.vimgrep {
        return Err(Stop::Unsupported("unsupported flag --vimgrep with --multiline".into()));
    }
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
    let mut search = Search { options: &options, regex, grouped: false, all: Stats::default(), told: Stats::default(), base: 0, most: options.most };
    let mut out = Counted { to: out, bytes: 0 };

    let bare = operands.is_empty();
    // Lines alone can be told of as they come; what counts them, or shows those around, waits for all
    let streams = live && !input_read && !options.list && !options.multiline && !options.stats && options.mode == Mode::Lines
        && options.before.unwrap_or(options.context) == 0 && options.after.unwrap_or(options.context) == 0
        && (bare || operands == ["-"]);
    if bare {
        if !options.list && !input_read {
            // Of pieces the first tells whether anything comes
            if streams { read_some(stdin, &mut input); } else { let _ = stdin.read_to_end(&mut input); }
        }
        operands.push(if input.is_empty() { "." } else { "-" }.to_string());
    } else if operands.iter().any(|path| path == "-") && !streams {
        let _ = stdin.read_to_end(&mut input);
    }
    // Lines are shown with their file's name unless one file is all that was asked for
    let names = options.with_name.unwrap_or_else(|| {
        options.vimgrep || operands.len() > 1
            || operands.iter().any(|path| path != "-" && fs::metadata(resolve_path(cwd, path)).is_ok_and(|m| m.is_dir()))
    });
    let (mut matched, mut failed) = (false, false);
    let tell = |message: String, err: &mut dyn Write| {
        if options.messages {
            let _ = writeln!(err, "{message}");
        }
    };
    // What another order holds back until every path is known
    let mut later: Vec<(WalkEntry, Origin)> = Vec::new();
    for operand in &operands {
        if operand == "-" && streams {
            let mut ended = bare && input.is_empty();
            loop {
                let whole = if ended { input.len() } else { input.iter().rposition(|&b| b == b'\n').map_or(0, |at| at + 1) };
                if whole > 0 {
                    let before = search.all.lines;
                    matched |= search.file(&input[..whole], names.then_some("<stdin>"), Origin::Input, &mut out);
                    search.most = search.most.map(|most| most.saturating_sub(search.all.lines - before));
                    search.base += input[..whole].iter().filter(|&&b| b == b'\n').count();
                    input.drain(..whole);
                    let _ = out.flush();
                }
                if ended || options.quiet && matched || search.most == Some(0) { break; }
                ended = !read_some(stdin, &mut input);
            }
        } else if operand == "-" && !options.list {
            let name = names || matches!(options.mode, Mode::Files | Mode::Without);
            matched |= search.file(&input, name.then_some("<stdin>"), Origin::Input, &mut out);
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
                    tell(explain(operand, &e), err);
                    failed = true;
                    continue;
                }
            };
            for entry in walk(&abs, if operand == "." && !bare { "./" } else { operand }, cwd, &options.walk) {
                // What is found without a path to look in is shown bare, and told of with `./`
                let told = |path: &str| {
                    if bare { format!("./{path}") } else { path.to_string() }
                };
                if let Some(above) = &entry.loop_to {
                    let above = if above == "./" { above.clone() } else { told(above) };
                    tell(format!("rg: File system loop found: {} points to an ancestor {above}", told(&entry.display_path)), err);
                    failed = true;
                } else if entry.is_dir || (entry.is_link && !options.walk.follow) {
                } else if options.order != Order::Path {
                    later.push((entry, origin));
                } else if let Err(e) = search.entry(&entry, origin, names, &mut out, &mut matched) {
                    tell(explain(&told(&entry.display_path), &e), err);
                    failed = true;
                }
                if options.quiet && matched {
                    break;
                }
            }
        }
        // A match settles `-q`, whatever else would fail
        if options.quiet && matched {
            break;
        }
    }
    match options.order {
        Order::Path => {}
        Order::PathReversed => later.sort_by(|(a, _), (b, _)| b.display_path.split('/').cmp(a.display_path.split('/'))),
        Order::Time { read, newest } => {
            let time = |entry: &WalkEntry| fs::metadata(&entry.abs_path).and_then(|meta| if read { meta.accessed() } else { meta.modified() }).ok();
            let mut timed: Vec<_> = later.into_iter().map(|item| (time(&item.0), item)).collect();
            // Those of one time stay in the order of their paths
            timed.sort_by(|(a, _), (b, _)| if newest { b.cmp(a) } else { a.cmp(b) });
            later = timed.into_iter().map(|(_, item)| item).collect();
        }
    }
    for (entry, origin) in &later {
        if options.quiet && matched {
            break;
        }
        if let Err(e) = search.entry(entry, *origin, names, &mut out, &mut matched) {
            tell(explain(&entry.display_path, &e), err);
            failed = true;
        }
    }
    if options.mode == Mode::Json && !options.list {
        let _ = writeln!(out, "{}", json!({ "type": "summary", "data": { "elapsed_total": elapsed(), "stats": search.told.json(search.told.matched) } }));
    } else if options.stats && !options.list {
        let all = &search.all;
        let _ = write!(
            out,
            "\n{} matches\n{} matched lines\n{} files contained matches\n{} files searched\n{} bytes printed\n{} bytes searched\n0.000000 seconds spent searching\n0.000000 seconds\n",
            all.matches, all.lines, all.matched, all.files, all.printed, all.searched,
        );
    }
    if options.quiet && matched {
        return Ok(0);
    }
    Ok(if failed { 2 } else { i32::from(!matched) })
}
