//! `find`: it runs commands of this shell for `-exec`, so it is part of it.
use super::Shell;
use crate::coreutils::{resolve_path, Glob};
use std::fs;
use std::io::Write;

enum Rule {
    Name(Glob, bool),
    Path(Glob),
    Kind(Vec<char>),
    Size(std::cmp::Ordering, u64, u64),
    Empty,
    Newer(std::time::SystemTime),
    Executable,
    Print(char),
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

struct Parser<'a> {
    args: &'a [String],
    at: usize,
    cwd: &'a str,
    acts: bool,
    batches: usize,
    min: usize,
    max: usize,
    depth_first: bool,
}

/// What a walk leaves for its end.
struct Walk {
    batches: Vec<Vec<String>>,
    rc: i32,
    prune: bool,
    quit: bool,
}

struct Item<'a> {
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
            "-type" => Rule::Kind(self.next(&option)?.chars().filter(|c| *c != ',').collect()),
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
            "-executable" => Rule::Executable,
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

impl Shell {
    pub(super) fn find(&mut self, args: &[String], stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let split = args.iter().position(|a| (a.len() > 1 && a.starts_with('-')) || matches!(a.as_str(), "(" | "!")).unwrap_or(args.len());
        let cwd = self.cwd.clone();
        let mut parser = Parser { args: &args[split..], at: 0, cwd: &cwd, acts: false, batches: 0, min: 0, max: usize::MAX, depth_first: false };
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
        let mut walk = Walk { batches: vec![Vec::new(); parser.batches], rc: 0, prune: false, quit: false };
        let limits = (parser.min, parser.max, parser.depth_first);
        for start in starts {
            let path = resolve_path(&cwd, start);
            if fs::symlink_metadata(&path).is_err() {
                let _ = writeln!(stderr, "find: '{start}': No such file or directory");
                walk.rc = 1;
                continue;
            }
            self.walk(start, &path, 0, limits, &rule, &mut walk, stdin, stdout, stderr);
        }
        self.run_batches(&rule, &mut walk, stdin, stdout, stderr);
        walk.rc
    }

    #[allow(clippy::too_many_arguments)]
    fn walk(&mut self, shown: &str, path: &str, depth: usize, limits: (usize, usize, bool), rule: &Rule, walk: &mut Walk, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let (min, max, depth_first) = limits;
        let Ok(meta) = fs::symlink_metadata(path) else { return };
        let item = Item { shown, path, meta: &meta };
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
            for name in names {
                if walk.quit || self.exit_requested.is_some() { return; }
                let below = |base: &str| if base.ends_with('/') { format!("{base}{name}") } else { format!("{base}/{name}") };
                self.walk(&below(shown), &below(path), depth + 1, limits, rule, walk, stdin, stdout, stderr);
            }
        }
        if depth_first && depth >= min && !walk.quit { self.holds(rule, &item, walk, stdin, stdout, stderr); }
    }

    fn holds(&mut self, rule: &Rule, item: &Item, walk: &mut Walk, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> bool {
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
            Rule::Kind(kinds) => {
                let kind = item.meta.file_type();
                kinds.contains(&if kind.is_dir() { 'd' } else if kind.is_symlink() { 'l' } else if kind.is_file() { 'f' } else { 'c' })
            }
            Rule::Size(order, n, unit) => item.meta.len().div_ceil(*unit).cmp(n) == *order,
            Rule::Empty if item.meta.is_dir() => fs::read_dir(item.path).is_ok_and(|mut d| d.next().is_none()),
            Rule::Empty => item.meta.len() == 0,
            Rule::Newer(time) => item.meta.modified().is_ok_and(|t| t > *time),
            Rule::Executable => crate::access::access(item.path).is_ok_and(|bits| bits & crate::access::EXECUTE != 0),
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
                    Ok(()) => crate::access::forget(item.path),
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
    fn run_batches(&mut self, rule: &Rule, walk: &mut Walk, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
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
