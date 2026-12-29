//! `find`: it runs commands of this shell for `-exec`, so it is part of it.
use crate::input::Input;
use std::rc::Rc;
use super::Shell;
use crate::coreutils::{resolve_path, Glob};
use crate::{access, links};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;

enum Rule {
    Name(Glob, bool),
    Path(Glob),
    /// The whole path, as the walk shows it.
    Regex(regex::Regex),
    Kind(Vec<char>),
    /// `-xtype`: of what a link leads to, and of the link where that is nothing.
    KindBehind(Vec<char>),
    Size(std::cmp::Ordering, u64, u64),
    Empty,
    Newer(std::time::SystemTime),
    Executable,
    /// `-perm`: the bits, and whether all of them, any of them or no others must be set.
    Permissions(char, u32),
    Print(char),
    Format(Vec<Piece>),
    Prune,
    Delete,
    Quit,
    /// A command for each path, or (`+`) one for all of them at the end.
    Exec { command: Vec<String>, at: usize, all: bool },
    True,
    Not(Box<Rule>),
    And(Box<Rule>, Box<Rule>),
    Or(Box<Rule>, Box<Rule>),
}

/// A part of what `-printf` writes: text, or what a letter after `%` stands for.
enum Piece {
    Text(Vec<u8>),
    Of(char),
}

/// `-printf`'s format; the error is the letter that is not known.
fn pieces(format: &str) -> Result<Vec<Piece>, String> {
    let mut found = Vec::new();
    let mut parts = format.split('%');
    let text = |part: &str| Piece::Text(crate::coreutils::escapes(part, crate::coreutils::Escapes::Quotes).0);
    found.push(text(parts.next().unwrap_or_default()));
    while let Some(part) = parts.next() {
        let Some(letter) = part.chars().next() else {
            // `%%`
            found.extend([Piece::Text(b"%".to_vec()), text(parts.next().unwrap_or_default())]);
            continue;
        };
        let rest = if letter == 'T' { part.strip_prefix("T@") } else { part.get(1..).filter(|_| "pPHfhsdmylDi".contains(letter)) };
        let Some(rest) = rest else { return Err(format!("unknown directive '%{part}' of -printf")) };
        found.extend([Piece::Of(letter), text(rest)]);
    }
    Ok(found)
}

struct Parser<'a> {
    args: &'a [String],
    at: usize,
    cwd: &'a str,
    acts: bool,
    batches: usize,
    min: usize,
    max: usize,
    depth_first: bool,
    modes: bool,
    regextype: String,
}

/// What a walk leaves for its end.
struct Walk {
    batches: Vec<Vec<String>>,
    rc: i32,
    prune: bool,
    quit: bool,
    /// The modes of the entries of the directories walked, where a rule asks for them: reading
    /// them starts a program, once for each directory.
    modes: Option<BTreeMap<String, u32>>,
}

struct Item<'a> {
    /// The operand below which it is.
    start: &'a str,
    depth: usize,
    shown: &'a str,
    path: &'a str,
    meta: &'a fs::Metadata,
}

impl Parser<'_> {
    fn next(&mut self, option: &str) -> Result<String, String> {
        let value = self.args.get(self.at).cloned().ok_or_else(|| format!("missing argument to '{option}'"))?;
        self.at += 1;
        Ok(value)
    }

    fn or(&mut self) -> Result<Rule, String> {
        let mut rule = self.and()?;
        while matches!(self.args.get(self.at).map(String::as_str), Some("-o" | "-or")) {
            self.at += 1;
            rule = Rule::Or(Box::new(rule), Box::new(self.and()?));
        }
        Ok(rule)
    }

    fn and(&mut self) -> Result<Rule, String> {
        let mut rule = self.one()?;
        loop {
            match self.args.get(self.at).map(String::as_str) {
                None | Some("-o" | "-or" | ")") => return Ok(rule),
                Some("-a" | "-and") => self.at += 1,
                Some(_) => {}
            }
            rule = Rule::And(Box::new(rule), Box::new(self.one()?));
        }
    }

    fn one(&mut self) -> Result<Rule, String> {
        let option = self.next("find")?;
        let count = |v: String| v.parse::<usize>().map_err(|_| format!("{option}: expected a number, got '{v}'"));
        Ok(match option.as_str() {
            "!" | "-not" => Rule::Not(Box::new(self.one()?)),
            "(" => {
                let rule = self.or()?;
                if self.next("(")? != ")" { return Err("expected ')'".into()); }
                rule
            }
            "-name" => Rule::Name(Glob::new(&self.next(&option)?), false),
            "-iname" => Rule::Name(Glob::new(&self.next(&option)?.to_lowercase()), true),
            "-path" | "-wholename" => Rule::Path(Glob::new(&self.next(&option)?)),
            "-regex" | "-iregex" => {
                let pattern = self.next(&option)?;
                let extended = matches!(self.regextype.as_str(), "posix-extended" | "posix-egrep" | "egrep" | "posix-awk" | "awk");
                // Emacs's, the usual ones, are basic ones whose `+` and `?` need no backslash
                let pattern = if self.regextype == "emacs" { plus_and_mark(&pattern) } else { pattern };
                let whole = format!("^(?:{})$", crate::text::regex_of(&pattern, extended));
                let regex = regex::RegexBuilder::new(&whole).case_insensitive(option == "-iregex").dot_matches_new_line(true).build();
                Rule::Regex(regex.map_err(|_| format!("invalid regular expression '{pattern}'"))?)
            }
            "-regextype" => {
                self.regextype = self.next(&option)?;
                if !["emacs", "posix-basic", "sed", "grep", "posix-extended", "posix-egrep", "egrep", "posix-awk", "awk"].contains(&self.regextype.as_str()) {
                    return Err(crate::support::unsupported(format!("unknown regular expression type '{}'", self.regextype)));
                }
                Rule::True
            }
            "-perm" => {
                self.modes = true;
                let text = self.next(&option)?;
                let how = text.chars().next().filter(|c| matches!(c, '-' | '/')).unwrap_or('=');
                match u32::from_str_radix(text.trim_start_matches(['-', '/']), 8) {
                    Ok(bits) if bits <= 0o7777 => Rule::Permissions(how, bits),
                    _ => return Err(crate::support::unsupported(format!("unsupported mode '{text}'"))),
                }
            }
            "-printf" => {
                self.acts = true;
                let pieces = pieces(&self.next(&option)?).map_err(crate::support::unsupported)?;
                self.modes |= pieces.iter().any(|piece| matches!(piece, Piece::Of('m')));
                Rule::Format(pieces)
            }
            "-type" => Rule::Kind(self.next(&option)?.chars().filter(|c| *c != ',').collect()),
            "-xtype" => Rule::KindBehind(self.next(&option)?.chars().filter(|c| *c != ',').collect()),
            "-maxdepth" => {
                let n = self.next(&option)?;
                self.max = count(n)?;
                Rule::True
            }
            "-mindepth" => {
                let n = self.next(&option)?;
                self.min = count(n)?;
                Rule::True
            }
            "-size" => {
                let text = self.next(&option)?;
                let (order, rest) = match text.chars().next() {
                    Some('+') => (std::cmp::Ordering::Greater, &text[1..]),
                    Some('-') => (std::cmp::Ordering::Less, &text[1..]),
                    _ => (std::cmp::Ordering::Equal, text.as_str()),
                };
                let digits = rest.trim_end_matches(|c: char| c.is_ascii_alphabetic());
                let unit = match &rest[digits.len()..] { "" | "b" => 512, "c" => 1, "w" => 2, "k" => 1 << 10, "M" => 1 << 20, "G" => 1 << 30, _ => 0 };
                match digits.parse() {
                    Ok(n) if unit > 0 => Rule::Size(order, n, unit),
                    _ => return Err(format!("invalid -size '{text}'")),
                }
            }
            "-empty" => Rule::Empty,
            "-newer" => {
                let file = self.next(&option)?;
                Rule::Newer(fs::metadata(resolve_path(self.cwd, &file)).and_then(|m| m.modified()).map_err(|_| format!("'{file}': No such file or directory"))?)
            }
            "-executable" => {
                self.modes = true;
                Rule::Executable
            }
            "-true" => Rule::True,
            "-depth" => {
                self.depth_first = true;
                Rule::True
            }
            "-prune" => Rule::Prune,
            "-print" | "-print0" | "-delete" | "-quit" | "-exec" | "-execdir" => {
                self.acts |= option != "-quit";
                match option.as_str() {
                    "-print" => Rule::Print('\n'),
                    "-print0" => Rule::Print('\0'),
                    "-quit" => Rule::Quit,
                    "-delete" => {
                        self.depth_first = true;
                        Rule::Delete
                    }
                    _ => {
                        let mut command = Vec::new();
                        let all = loop {
                            match self.next("-exec")?.as_str() {
                                ";" => break false,
                                "+" if command.last().is_some_and(|c| c == "{}") => break true,
                                part => command.push(part.to_string()),
                            }
                        };
                        if command.is_empty() { return Err("missing argument to '-exec'".into()); }
                        self.batches += 1;
                        Rule::Exec { command, at: self.batches - 1, all }
                    }
                }
            }
            _ => return Err(crate::support::unsupported(format!("unknown predicate '{option}'"))),
        })
    }
}

/// `a+` as `a\\+`, outside of `[...]`.
fn plus_and_mark(pattern: &str) -> String {
    let (mut out, mut in_set) = (String::new(), false);
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if !in_set => {
                match chars.next() {
                    // `\\+` is the character here
                    Some(c @ ('+' | '?')) => out.push(c),
                    next => {
                        out.push(c);
                        out.extend(next);
                    }
                }
                continue;
            }
            '+' | '?' if !in_set => out.push('\\'),
            '[' => in_set = true,
            ']' => in_set = false,
            _ => {}
        }
        out.push(c);
    }
    out
}

impl Walk {
    /// Read the modes of `paths`, where a rule asks for modes.
    fn ask(&mut self, paths: &[String]) {
        let Some(known) = &mut self.modes else { return };
        let found = access::modes(paths);
        known.extend(paths.iter().zip(found).filter_map(|(path, mode)| Some((path.clone(), mode?))));
    }

    fn mode(&self, path: &str) -> u32 {
        self.modes.as_ref().and_then(|modes| modes.get(path)).copied().unwrap_or(0)
    }
}

fn kind_of(meta: &fs::Metadata, path: &str) -> char {
    let kind = meta.file_type();
    if kind.is_dir() { 'd' } else if kind.is_symlink() { 'l' } else if kind.is_file() { 'f' } else if crate::access::is_fifo(meta, path) { 'p' } else { 'c' }
}

/// What `-printf` writes for `%letter`.
fn described(item: &Item, letter: char, walk: &Walk) -> String {
    let below = item.shown.strip_prefix(item.start).unwrap_or(item.shown).trim_start_matches('/');
    let identity = || links::identity(item.path).unwrap_or_default();
    match letter {
        'p' => item.shown.into(),
        'P' => below.into(),
        'H' => item.start.into(),
        'f' => item.shown.trim_end_matches('/').rsplit('/').next().unwrap_or(item.shown).into(),
        'h' => item.shown.rsplit_once('/').map_or(".", |(dir, _)| dir).into(),
        's' => links::size(item.meta, item.path).to_string(),
        'd' => item.depth.to_string(),
        'm' => format!("{:o}", if item.meta.is_symlink() { 0o777 } else { walk.mode(item.path) }),
        'y' => kind_of(item.meta, item.path).into(),
        'l' => fs::read_link(item.path).map(|to| to.display().to_string()).unwrap_or_default(),
        'D' => identity().0.to_string(),
        'i' => identity().1.to_string(),
        _ => {
            let at = item.meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).unwrap_or_default();
            // As find writes it, with ten digits
            format!("{}.{:09}0", at.as_secs(), at.subsec_nanos())
        }
    }
}

impl Shell {
    pub(super) fn find(&mut self, args: &[String], stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let split = args.iter().position(|a| (a.len() > 1 && a.starts_with('-')) || matches!(a.as_str(), "(" | "!")).unwrap_or(args.len());
        let cwd = self.cwd.clone();
        let mut parser = Parser { args: &args[split..], at: 0, cwd: &cwd, acts: false, batches: 0, min: 0, max: usize::MAX, depth_first: false, modes: false, regextype: "emacs".into() };
        let parsed = if split == args.len() { Ok(Rule::True) } else { parser.or() };
        let parsed = parsed.and_then(|rule| match parser.args.get(parser.at) {
            Some(extra) => Err(format!("unexpected '{extra}'")),
            None => Ok(rule),
        });
        let rule = match parsed {
            Ok(rule) if parser.acts => rule,
            Ok(rule) => Rule::And(Box::new(rule), Box::new(Rule::Print('\n'))),
            Err(e) => {
                let _ = writeln!(stderr, "find: {e}");
                return 1;
            }
        };
        let default = [".".to_string()];
        let starts = if split == 0 { &default[..] } else { &args[..split] };
        let mut walk = Walk { batches: vec![Vec::new(); parser.batches], rc: 0, prune: false, quit: false, modes: parser.modes.then(BTreeMap::new) };
        let limits = (parser.min, parser.max, parser.depth_first);
        for start in starts {
            let path = resolve_path(&cwd, start);
            if fs::symlink_metadata(&path).is_err() {
                let _ = writeln!(stderr, "find: '{start}': No such file or directory");
                walk.rc = 1;
                continue;
            }
            walk.ask(std::slice::from_ref(&path));
            self.walk(start, start, &path, 0, limits, &rule, &mut walk, stdin, stdout, stderr);
        }
        self.run_batches(&rule, &mut walk, stdin, stdout, stderr);
        walk.rc
    }

    #[allow(clippy::too_many_arguments)]
    fn walk(&mut self, start: &str, shown: &str, path: &str, depth: usize, limits: (usize, usize, bool), rule: &Rule, walk: &mut Walk, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let (min, max, depth_first) = limits;
        let Ok(meta) = fs::symlink_metadata(path) else { return };
        let item = Item { start, depth, shown, path, meta: &meta };
        walk.prune = false;
        if !depth_first && depth >= min { self.holds(rule, &item, walk, stdin, stdout, stderr); }
        if meta.is_dir() && depth < max && !walk.prune {
            let mut names: Vec<String> = match fs::read_dir(path) {
                Ok(entries) => entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect(),
                Err(e) => {
                    let _ = writeln!(stderr, "find: '{shown}': {e}");
                    walk.rc = 1;
                    Vec::new()
                }
            };
            names.sort();
            let below = |base: &str, name: &str| if base.ends_with('/') { format!("{base}{name}") } else { format!("{base}/{name}") };
            walk.ask(&names.iter().map(|name| below(path, name)).collect::<Vec<_>>());
            for name in names {
                if walk.quit || self.exit_requested.is_some() { return; }
                self.walk(start, &below(shown, &name), &below(path, &name), depth + 1, limits, rule, walk, stdin, stdout, stderr);
            }
        }
        if depth_first && depth >= min && !walk.quit { self.holds(rule, &item, walk, stdin, stdout, stderr); }
    }

    fn holds(&mut self, rule: &Rule, item: &Item, walk: &mut Walk, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> bool {
        match rule {
            Rule::True => true,
            Rule::Not(rule) => !self.holds(rule, item, walk, stdin, stdout, stderr),
            Rule::And(a, b) => self.holds(a, item, walk, stdin, stdout, stderr) && self.holds(b, item, walk, stdin, stdout, stderr),
            Rule::Or(a, b) => self.holds(a, item, walk, stdin, stdout, stderr) || self.holds(b, item, walk, stdin, stdout, stderr),
            Rule::Name(glob, any_case) => {
                let name = item.shown.trim_end_matches('/').rsplit('/').next().unwrap_or(item.shown);
                if *any_case { glob.matches(&name.to_lowercase()) } else { glob.matches(name) }
            }
            Rule::Path(glob) => glob.matches(item.shown),
            Rule::Regex(regex) => regex.is_match(item.shown),
            Rule::Permissions(how, bits) => {
                let mode = walk.mode(item.path);
                match how {
                    '-' => mode & bits == *bits,
                    '/' => *bits == 0 || mode & bits != 0,
                    _ => mode == *bits,
                }
            }
            Rule::Format(pieces) => {
                for piece in pieces {
                    match piece {
                        Piece::Text(text) => stdout.extend_from_slice(text),
                        Piece::Of(letter) => stdout.extend(described(item, *letter, walk).into_bytes()),
                    }
                }
                true
            }
            Rule::Kind(kinds) => {
                kinds.contains(&kind_of(item.meta, item.path))
            }
            Rule::KindBehind(kinds) => {
                let behind = fs::metadata(item.path);
                kinds.contains(&kind_of(behind.as_ref().unwrap_or(item.meta), item.path))
            }
            Rule::Size(order, n, unit) => links::size(item.meta, item.path).div_ceil(*unit).cmp(n) == *order,
            Rule::Empty if item.meta.is_dir() => fs::read_dir(item.path).is_ok_and(|mut d| d.next().is_none()),
            // Only a file or a folder can be empty
            Rule::Empty => !item.meta.is_symlink() && item.meta.len() == 0,
            Rule::Newer(time) => item.meta.modified().is_ok_and(|t| t > *time),
            Rule::Executable => walk.mode(item.path) & 0o111 != 0,
            Rule::Print(end) => {
                let _ = write!(stdout, "{}{end}", item.shown);
                true
            }
            Rule::Prune => {
                walk.prune = true;
                true
            }
            Rule::Quit => {
                walk.quit = true;
                true
            }
            Rule::Delete => {
                let done = if item.meta.is_dir() { fs::remove_dir(item.path) } else { fs::remove_file(item.path) };
                match done {
                    Ok(()) => {}
                    Err(e) => {
                        let _ = writeln!(stderr, "find: cannot delete '{}': {e}", item.shown);
                        walk.rc = 1;
                        return false;
                    }
                }
                true
            }
            Rule::Exec { at, all: true, .. } => {
                walk.batches[*at].push(item.shown.to_string());
                true
            }
            Rule::Exec { command, .. } => {
                let argv: Vec<String> = command.iter().map(|part| part.replace("{}", item.shown)).collect();
                self.dispatch(&argv[0], &argv[1..], stdin, stdout, stderr) == 0
            }
        }
    }

    /// Run each `-exec ... +` for the paths it collected.
    fn run_batches(&mut self, rule: &Rule, walk: &mut Walk, stdin: &Rc<Input>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        match rule {
            Rule::Not(rule) => self.run_batches(rule, walk, stdin, stdout, stderr),
            Rule::And(a, b) | Rule::Or(a, b) => {
                self.run_batches(a, walk, stdin, stdout, stderr);
                self.run_batches(b, walk, stdin, stdout, stderr);
            }
            Rule::Exec { command, at, all: true } if !walk.batches[*at].is_empty() => {
                let paths = std::mem::take(&mut walk.batches[*at]);
                let args: Vec<String> = command[1..command.len() - 1].iter().cloned().chain(paths).collect();
                if self.dispatch(&command[0], &args, stdin, stdout, stderr) != 0 { walk.rc = 1; }
            }
            _ => {}
        }
    }
}
