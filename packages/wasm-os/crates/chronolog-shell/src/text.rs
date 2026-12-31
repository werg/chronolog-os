//! The text tools scripts are built from: grep, sort, uniq, cut, tr, head, tail and date.
use crate::input::Input;
use crate::coreutils::{escapes, read_inputs, resolve_path, Escapes};
use regex::{Regex, RegexBuilder};
use crate::support::unsupported;
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher, RandomState};
use crate::files as fs;
use std::io::{Read, Write};
use crate::zone::Zone;
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

/// Split arguments into options and operands as getopt does: `values` lists the letters that take
/// a value. The error is the option that is not known.
pub fn options<'a>(args: &'a [String], flags: &str, values: &str) -> Result<(Vec<(char, &'a str)>, Vec<String>), String> {
    let (mut found, mut operands) = (Vec::new(), Vec::new());
    let mut i = 0;
    while let Some(arg) = args.get(i) {
        i += 1;
        if arg == "--" {
            operands.extend_from_slice(&args[i..]);
            break;
        }
        if arg.len() < 2 || !arg.starts_with('-') {
            operands.push(arg.clone());
            continue;
        }
        for (at, c) in arg.char_indices().skip(1) {
            if values.contains(c) {
                let rest = &arg[at + c.len_utf8()..];
                if rest.is_empty() { i += 1; }
                let value = if rest.is_empty() { args.get(i - 1).ok_or_else(|| format!("option requires an argument -- '{c}'"))? } else { rest };
                found.push((c, value));
                break;
            }
            if !flags.contains(c) { return Err(unsupported(format!("unsupported option {arg}"))); }
            found.push((c, ""));
        }
    }
    Ok((found, operands))
}

/// A POSIX regular expression as the regex crate writes it. In a basic one `\(`, `\{`, `\|`, `\+`
/// and `\?` are the operators and the bare characters are not.
pub fn regex_of(pattern: &str, extended: bool) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    // Where a `*` has nothing to repeat
    let mut start = true;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        let begins = std::mem::take(&mut start);
        match c {
            '\\' if i < chars.len() => {
                let next = chars[i];
                i += 1;
                match next {
                    '<' | '>' => out.push_str("\\b"),
                    '\'' => out.push_str("\\z"),
                    '`' => out.push_str("\\A"),
                    '(' | '|' if !extended => {
                        out.push(next);
                        start = true;
                    }
                    ')' | '{' | '}' | '+' | '?' if !extended => out.push(next),
                    _ => out.extend(['\\', next]),
                }
            }
            '[' => {
                out.push('[');
                if chars.get(i) == Some(&'^') {
                    out.push('^');
                    i += 1;
                }
                let first = i;
                while let Some(&c) = chars.get(i) {
                    i += 1;
                    match c {
                        ']' if i > first + 1 => break,
                        '[' if chars.get(i) == Some(&':') => {
                            let end = (i..chars.len()).find(|&e| chars[e] == ']').unwrap_or(chars.len() - 1);
                            out.extend(&chars[i - 1..=end]);
                            i = end + 1;
                        }
                        // GNU's tools read `\n`, `\t` and `\]` there too
                        '\\' if matches!(chars.get(i), Some('n' | 't' | 'r' | 's' | 'w' | 'd' | '\\')) => {
                            out.extend(['\\', chars[i]]);
                            i += 1;
                        }
                        '[' | ']' | '\\' | '&' | '~' | '^' => out.extend(['\\', c]),
                        _ => out.push(c),
                    }
                }
                out.push(']');
            }
            '*' if begins && !extended => out.push_str("\\*"),
            '^' => {
                out.push_str(if extended || begins { "^" } else { "\\^" });
                start = true;
            }
            '$' if !extended && i < chars.len() && !(chars[i] == '\\' && matches!(chars.get(i + 1), Some(')' | '|'))) => out.push_str("\\$"),
            '(' | ')' | '{' | '}' | '|' | '+' | '?' if !extended => out.extend(['\\', c]),
            // `{` that begins no count is a character
            '{' if !chars.get(i).is_some_and(char::is_ascii_digit) => out.push_str("\\{"),
            _ => out.push(c),
        }
    }
    out
}

#[derive(Default)]
#[derive(Clone, Copy)]
struct Grep {
    invert: bool,
    count: bool,
    numbers: bool,
    only: bool,
    files_with: bool,
    files_without: bool,
    quiet: bool,
    before: usize,
    after: usize,
    most: Option<usize>,
    /// `-z`: a line ends with a zero byte
    zeros: bool,
    /// `-Z`: a file's name does
    names_end: bool,
}

/// Where a search is in its input.
#[derive(Default)]
struct Sought {
    /// Lines that were looked at, and those that matched.
    line: usize,
    matched: usize,
    /// The next line that is not shown yet, and how far the lines after a match go.
    next: usize,
    until: usize,
    /// The lines that were not shown and may stand before a match.
    held: std::collections::VecDeque<(usize, String)>,
}

impl Grep {
    /// The matching lines of `data`, and how many there are.
    fn search(&self, data: &[u8], name: Option<&str>, regex: &Regex, stdout: &mut Vec<u8>) -> usize {
        let mut sought = Sought::default();
        self.go_on(&mut sought, data, name, regex, stdout);
        self.close(&sought, name, stdout)
    }

    /// Look at the next lines of an input. None for more, or how many bytes were not needed.
    fn go_on(&self, sought: &mut Sought, data: &[u8], name: Option<&str>, regex: &Regex, stdout: &mut Vec<u8>) -> Option<usize> {
        let text = String::from_utf8_lossy(data);
        let show = !self.quiet && !self.count && !self.files_with && !self.files_without;
        let label = |out: &mut Vec<u8>, line: usize, mark: char| {
            if let Some(name) = name { let _ = write!(out, "{name}{}", if self.names_end { '\0' } else { mark }); }
            if self.numbers { let _ = write!(out, "{line}{mark}"); }
        };
        let end = if self.zeros { '\0' } else { '\n' };
        let context = self.before > 0 || self.after > 0;
        let decides = self.quiet || self.files_with || self.files_without;
        // Whether no line after those looked at counts
        let done = |sought: &Sought| decides && sought.matched > 0 || self.most.is_some_and(|most| sought.matched >= most && sought.line >= sought.until);
        let mut at = 0;
        // Where the last line that `-m` counts ends
        let mut full = None;
        for whole in text.split_inclusive(end) {
            if done(sought) { break; }
            at += whole.len();
            let line = whole.strip_suffix(end).unwrap_or(whole);
            let i = sought.line;
            sought.line += 1;
            let hit = self.most.is_none_or(|most| sought.matched < most) && regex.is_match(line) != self.invert;
            if !hit {
                if show && i < sought.until {
                    label(stdout, i + 1, '-');
                    let _ = write!(stdout, "{line}{end}");
                    sought.next = i + 1;
                } else if show && self.before > 0 {
                    if sought.held.len() == self.before { sought.held.pop_front(); }
                    sought.held.push_back((i, line.to_string()));
                }
                continue;
            }
            sought.matched += 1;
            if self.most == Some(sought.matched) { full = Some(at); }
            if !show { continue; }
            if self.only {
                for found in regex.find_iter(line).filter(|m| !m.is_empty() && !self.invert) {
                    label(stdout, i + 1, ':');
                    let _ = write!(stdout, "{}{end}", found.as_str());
                }
                continue;
            }
            if context {
                let from = i.saturating_sub(self.before).max(sought.next);
                if from > sought.next && sought.matched > 1 { let _ = writeln!(stdout, "--"); }
                for (at, line) in sought.held.drain(..).filter(|(at, _)| *at >= from) {
                    label(stdout, at + 1, '-');
                    let _ = write!(stdout, "{line}{end}");
                }
                (sought.next, sought.until) = (i + 1, i + 1 + self.after);
            }
            label(stdout, i + 1, ':');
            let _ = write!(stdout, "{line}{end}");
        }
        // `String::from_utf8_lossy` may be longer than what it was made of
        done(sought).then(|| (text.len() - full.unwrap_or(at)).min(data.len()))
    }

    /// What is said once the input has ended, and how many lines matched.
    fn close(&self, sought: &Sought, name: Option<&str>, stdout: &mut Vec<u8>) -> usize {
        let matched = sought.matched;
        if self.quiet { return matched; }
        if (self.files_with && matched > 0) || (self.files_without && matched == 0) {
            let _ = write!(stdout, "{}{}", name.unwrap_or("(standard input)"), if self.names_end { '\0' } else { '\n' });
        } else if self.count {
            if let Some(name) = name { let _ = write!(stdout, "{name}{}", if self.names_end { '\0' } else { ':' }); }
            let _ = writeln!(stdout, "{matched}");
        }
        matched
    }
}

/// The files below a directory that a search reads.
struct Choice {
    include: Vec<crate::glob::Glob>,
    exclude: Vec<crate::glob::Glob>,
    /// Directories.
    skipped: Vec<crate::glob::Glob>,
}

impl Choice {
    /// `below`: found in a directory, not named.
    fn search(&self, shown: &str, path: &str, below: bool, out: &mut Vec<(String, String)>) {
        let Ok(meta) = fs::metadata(path) else { return };
        // A FIFO is read only where it is named
        if below && !(meta.is_dir() || meta.is_file()) { return; }
        let any = |globs: &[crate::glob::Glob], name: &str| globs.iter().any(|glob| glob.matches(name));
        if !meta.is_dir() {
            let name = path.rsplit('/').next().unwrap_or(path);
            if (self.include.is_empty() || any(&self.include, name)) && !any(&self.exclude, name) { out.push((shown.to_string(), path.to_string())); }
            return;
        }
        let Ok(entries) = fs::read_dir(path) else { return };
        let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in &names {
            let under = |base: &str| if base.is_empty() { name.clone() } else { format!("{}/{name}", base.trim_end_matches('/')) };
            let path = under(path);
            if any(&self.skipped, name) && fs::metadata(&path).is_ok_and(|m| m.is_dir()) { continue; }
            self.search(&under(shown), &path, true, out);
        }
    }
}

pub fn grep(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    fn failed(stderr: &mut Vec<u8>, message: &str) -> i32 {
        let _ = writeln!(stderr, "grep: {message}");
        2
    }
    let (mut include, mut exclude, mut skipped) = (Vec::new(), Vec::new(), Vec::new());
    let mut plain = Vec::new();
    for arg in args {
        match arg.split_once('=') {
            Some(("--include", glob)) => include.push(crate::glob::Glob::new(glob)),
            Some(("--exclude", glob)) => exclude.push(crate::glob::Glob::new(glob)),
            Some(("--exclude-dir", glob)) => skipped.push(crate::glob::Glob::new(glob.trim_end_matches('/'))),
            _ => plain.push(arg.clone()),
        }
    }
    let (found, mut operands) = match options(&plain, "ivcnqFEGPolLrRwxshHaIUzZ0123456789", "efABCm") {
        Ok(parsed) => parsed,
        Err(e) => return failed(stderr, &e),
    };
    let has = |flag: char| found.iter().any(|(c, _)| *c == flag);
    let number = |flags: &str| found.iter().rev().find(|(c, _)| flags.contains(*c)).map(|(_, v)| v.parse::<usize>());
    let mut patterns: Vec<String> = Vec::new();
    for (flag, value) in &found {
        match flag {
            'e' => patterns.extend(value.split('\n').map(str::to_string)),
            'f' => match read_inputs(&[value.to_string()], cwd, stdin, &mut Vec::new(), "grep") {
                Ok(bytes) => patterns.extend(String::from_utf8_lossy(&bytes).lines().map(str::to_string)),
                Err(_) => return failed(stderr, &format!("{value}: No such file or directory")),
            },
            _ => {}
        }
    }
    if !has('e') && !has('f') {
        if operands.is_empty() { return failed(stderr, "missing pattern"); }
        patterns = operands.remove(0).split('\n').map(str::to_string).collect();
    }
    let extended = has('E') || has('P');
    let mut pattern = patterns.iter().map(|p| if has('F') { regex::escape(p) } else if has('P') { p.clone() } else { regex_of(p, extended) })
        .collect::<Vec<_>>().join("|");
    if has('w') { pattern = format!(r"\b(?:{pattern})\b"); }
    if has('x') { pattern = format!("^(?:{pattern})$"); }
    let regex = match RegexBuilder::new(if patterns.is_empty() { "[^\\s\\S]" } else { &pattern }).case_insensitive(has('i')).dot_matches_new_line(has('z')).build() {
        Ok(regex) => regex,
        Err(e) => return failed(stderr, &unsupported(format!("invalid regular expression: {e}"))),
    };
    let (Ok(before), Ok(after), Ok(most)) = (number("BC").unwrap_or(Ok(0)), number("AC").unwrap_or(Ok(0)), number("m").transpose()) else {
        return failed(stderr, "invalid number of lines");
    };
    let search = Grep {
        invert: has('v'), count: has('c'), numbers: has('n'), only: has('o'), files_with: has('l'), files_without: has('L'),
        quiet: has('q'), before, after, most, zeros: has('z'), names_end: has('Z'),
    };
    let recursive = has('r') || has('R');
    // Of a file that is no text only whether it matches is said
    let silent = Grep { quiet: true, ..search };
    let shows = !(search.quiet || search.count || search.files_with || search.files_without);
    let find = |data: &[u8], name: Option<&str>, label: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>| {
        if has('a') || has('z') || !(shows || has('I')) || !data.contains(&0) { return search.search(data, name, &regex, stdout); }
        let matched = if has('I') { 0 } else { silent.search(data, None, &regex, stdout) };
        if matched > 0 { let _ = writeln!(stderr, "grep: {label}: binary file matches"); }
        matched
    };
    if operands.is_empty() && !recursive {
        // What is no text is told of once, and then only counted
        let (mut sought, mut binary) = (Sought::default(), false);
        let checks = !has('a') && !has('z') && (shows || has('I'));
        crate::stream::lines(stdin, if has('z') { 0 } else { b'\n' }, stdout, &mut |data, stdout| {
            binary |= checks && data.contains(&0);
            if !binary { return search.go_on(&mut sought, data, None, &regex, stdout); }
            if has('I') { return Some(0); }
            let before = sought.matched;
            let left = silent.go_on(&mut sought, data, None, &regex, stdout);
            if sought.matched > before {
                let _ = writeln!(stderr, "grep: (standard input): binary file matches");
                return Some(0);
            }
            left
        });
        let matched = if binary { sought.matched } else { search.close(&sought, None, stdout) };
        return i32::from(matched == 0);
    }
    // Without a directory it is this one, and names are bare
    if operands.is_empty() { operands.push("".into()); }
    let choice = Choice { include, exclude, skipped };
    let mut files = Vec::new();
    let mut rc = 0;
    let mut names = operands.len() > 1 || recursive;
    for operand in operands {
        let path = resolve_path(cwd, &operand);
        match fs::metadata(&path) {
            _ if operand == "-" => files.push((operand, path)),
            Ok(_) if recursive => choice.search(&operand, &path, false, &mut files),
            Ok(meta) if meta.is_dir() => rc = if has('s') { 2 } else { failed(stderr, &format!("{operand}: Is a directory")) },
            Ok(_) => files.push((operand, path)),
            Err(_) => rc = if has('s') { 2 } else { failed(stderr, &format!("{operand}: No such file or directory")) },
        }
    }
    names = (names || has('H')) && !has('h');
    let lists = search.files_with || search.files_without;
    let mut total = 0;
    for (name, path) in files {
        let bytes = if name == "-" { Ok(stdin.to_vec()) } else { fs::read(&path) };
        match bytes {
            Ok(bytes) => total += find(&bytes, (names || lists).then_some(name.as_str()), &name, stdout, stderr),
            Err(e) => rc = failed(stderr, &format!("{name}: {e}")),
        }
    }
    // A match decides `-q` whatever else failed
    if total > 0 && (rc == 0 || search.quiet) { 0 } else if rc > 0 { rc } else { 1 }
}

pub fn rg(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let ran = if stdin.live() {
        crate::search::run(args, cwd, &mut Coming { input: stdin, begun: Vec::new() }, true, &mut Live(stdout), stderr)
    } else {
        crate::search::run(args, cwd, &mut stdin.reader(), false, stdout, stderr)
    };
    match ran {
        Ok(code) => code,
        Err(stop) => {
            let message = match stop {
                crate::search::Stop::Help => "unsupported option --help".to_string(),
                crate::search::Stop::Unsupported(message) => message,
            };
            let _ = writeln!(stderr, "rg: {}", unsupported(message));
            2
        }
    }
}

/// A live input as `rg` reads it: what has come, and nothing is waited for beyond that.
struct Coming<'a> {
    input: &'a Input,
    begun: Vec<u8>,
}

impl Read for Coming<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.begun.is_empty() { self.input.piece(&mut self.begun); }
        let read = self.begun.as_slice().read(out)?;
        self.begun.drain(..read);
        Ok(read)
    }
}

/// Output that goes out when it is flushed, as far as it leads somewhere.
struct Live<'a>(&'a mut Vec<u8>);

impl Write for Live<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        crate::stream::emit(self.0);
        Ok(())
    }
}

/// How a key, or the whole line, compares.
#[derive(Clone, Copy, Default)]
struct Order {
    numeric: bool,
    general: bool,
    month: bool,
    /// Only blanks, letters and digits count.
    words: bool,
    human: bool,
    version: bool,
    fold: bool,
    /// Blanks at the start do not count.
    blanks: bool,
    reverse: bool,
    /// By chance, and what is equal together: what the keys are mixed with.
    chance: Option<u64>,
}

impl Order {
    fn set(&mut self, flag: char) -> bool {
        match flag {
            'n' => self.numeric = true,
            'g' => self.general = true,
            'M' => self.month = true,
            'd' => self.words = true,
            'h' => self.human = true,
            'V' => self.version = true,
            'f' => self.fold = true,
            'r' => self.reverse = true,
            'b' => self.blanks = true,
            'R' => self.chance = Some(RandomState::new().hash_one(0)),
            _ => return false,
        }
        true
    }

    fn compare(self, a: &str, b: &str) -> Ordering {
        let (a, b) = if self.blanks { (a.trim_start(), b.trim_start()) } else { (a, b) };
        let order = if let Some(chance) = self.chance {
            let mixed = BuildHasherDefault::<DefaultHasher>::default();
            mixed.hash_one((chance, a)).cmp(&mixed.hash_one((chance, b)))
        } else if self.general {
            // What is no number comes first
            let value = |s: &str| {
                let s = s.trim_start();
                (1..=s.len()).rev().filter(|&end| s.is_char_boundary(end)).find_map(|end| s[..end].parse::<f64>().ok()).unwrap_or(f64::NEG_INFINITY)
            };
            value(a).total_cmp(&value(b))
        } else if self.month {
            const NAMES: [&str; 12] = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
            let value = |s: &str| s.trim_start().get(..3).and_then(|s| NAMES.iter().position(|name| s.eq_ignore_ascii_case(name)));
            value(a).cmp(&value(b))
        } else if self.words {
            let kept = |s: &str| s.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).map(|c| if self.fold { c.to_ascii_uppercase() } else { c }).collect::<String>();
            kept(a).cmp(&kept(b))
        } else if self.numeric || self.human {
            let value = |s: &str| {
                let s = s.trim_start();
                let sign = usize::from(s.starts_with('-'));
                let len = sign + s[sign..].bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
                let unit = s[len..].chars().next().filter(|_| self.human).and_then(|c| "KMGTPE".find(c.to_ascii_uppercase())).map_or(0, |i| i as i32 + 1);
                s[..len].parse::<f64>().unwrap_or(0.0) * 1024f64.powi(unit)
            };
            value(a).total_cmp(&value(b))
        } else if self.version {
            versions(a, b)
        } else if self.fold {
            a.to_uppercase().cmp(&b.to_uppercase())
        } else {
            a.cmp(b)
        };
        if self.reverse { order.reverse() } else { order }
    }
}

/// Numbers inside the text compare as numbers.
fn versions(mut a: &str, mut b: &str) -> Ordering {
    loop {
        let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
        let (na, nb) = (digits(a), digits(b));
        if na > 0 && nb > 0 {
            let (x, y) = (a[..na].trim_start_matches('0'), b[..nb].trim_start_matches('0'));
            let order = x.len().cmp(&y.len()).then_with(|| x.cmp(y));
            if order != Ordering::Equal { return order; }
            (a, b) = (&a[na..], &b[nb..]);
            continue;
        }
        match (a.chars().next(), b.chars().next()) {
            (Some(x), Some(y)) if x == y => (a, b) = (&a[x.len_utf8()..], &b[y.len_utf8()..]),
            (x, y) => return x.cmp(&y),
        }
    }
}

struct Key {
    from: (usize, usize),
    to: Option<(usize, usize)>,
    order: Option<Order>,
}

impl Key {
    /// `2`, `2,2n`, `1.3,1.5`
    fn parse(text: &str) -> Option<Self> {
        let mut order = Order::default();
        let mut flagged = false;
        let mut place = |part: &str| {
            let flags = part.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
            for flag in flags.chars() {
                if !order.set(flag) { return None; }
                flagged = true;
            }
            let (field, at) = part[..part.len() - flags.len()].split_once('.').unwrap_or((&part[..part.len() - flags.len()], "0"));
            Some((field.parse::<usize>().ok()?, at.parse::<usize>().ok()?))
        };
        let (from, to) = match text.split_once(',') {
            Some((from, to)) => (place(from)?, Some(place(to)?)),
            None => (place(text)?, None),
        };
        (from.0 > 0).then_some(Key { from, to, order: flagged.then_some(order) })
    }

    fn of<'a>(&self, line: &'a str, separator: Option<char>) -> &'a str {
        // Each field's start and end; without a separator the blanks before a field are its own
        let mut fields = Vec::new();
        let mut start = 0;
        if let Some(separator) = separator {
            for part in line.split(separator) {
                fields.push((start, start + part.len()));
                start += part.len() + separator.len_utf8();
            }
        } else {
            while start < line.len() {
                let blank = line[start..].find(|c: char| !c.is_whitespace()).map_or(line.len(), |n| start + n);
                let end = line[blank..].find(char::is_whitespace).map_or(line.len(), |n| blank + n);
                fields.push((start, end));
                start = end;
            }
        }
        let offset = |from: usize, chars: usize| line[from..].char_indices().nth(chars).map_or(line.len(), |(n, _)| from + n);
        let from = fields.get(self.from.0 - 1).map_or(line.len(), |f| offset(f.0, self.from.1.saturating_sub(1)));
        let to = match self.to {
            Some((field, at)) if field > 0 => fields.get(field - 1).map_or(line.len(), |f| if at == 0 { f.1 } else { offset(f.0, at) }),
            _ => line.len(),
        };
        &line[from..to.max(from)]
    }
}

pub fn sort(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "sort: {message}");
        2
    };
    let (found, files) = match options(args, "ngrufhVsbcCzMdmR", "kto") {
        Ok(parsed) => parsed,
        Err(e) => return fail(&e),
    };
    let has = |flag: char| found.iter().any(|(c, _)| *c == flag);
    let mut order = Order::default();
    let (mut keys, mut separator, mut output) = (Vec::new(), None, None);
    for (flag, value) in &found {
        match flag {
            'k' => match Key::parse(value) {
                Some(key) => keys.push(key),
                None => return fail(&format!("invalid key '{value}'")),
            },
            't' => separator = String::from_utf8_lossy(&escapes(value, Escapes::Quotes).0).chars().next(),
            'o' => output = Some(resolve_path(cwd, value)),
            _ => { order.set(*flag); }
        }
    }
    let mut unread = Vec::new();
    let data = match read_inputs(&files, cwd, stdin, &mut unread, "sort") {
        Ok(data) => data,
        Err(_) => return fail(String::from_utf8_lossy(&unread).trim_end().trim_start_matches("sort: ")),
    };
    let text = String::from_utf8_lossy(&data);
    let end = if has('z') { '\0' } else { '\n' };
    let mut lines: Vec<&str> = text.split_terminator(end).collect();
    let by_keys = |a: &&str, b: &&str| {
        if keys.is_empty() { return order.compare(a, b); }
        keys.iter().map(|key| key.order.unwrap_or(order).compare(key.of(a, separator), key.of(b, separator)))
            .find(|o| *o != Ordering::Equal).unwrap_or(Ordering::Equal)
    };
    // Lines whose keys are equal compare whole, but with -u and -s
    let last = |a: &&str, b: &&str| if has('u') || has('s') { Ordering::Equal } else if order.reverse { b.cmp(a) } else { a.cmp(b) };
    let compare = |a: &&str, b: &&str| by_keys(a, b).then_with(|| last(a, b));
    if has('c') || has('C') {
        // With -u, equal ones are out of order too
        let wrong = |order| order == Ordering::Greater || order == Ordering::Equal && has('u');
        return match lines.windows(2).enumerate().find(|(_, pair)| wrong(compare(&pair[0], &pair[1]))) {
            Some((at, pair)) => {
                if has('c') { fail(&format!("{}:{}: disorder: {}", files.first().map_or("-", |f| f.as_str()), at + 2, pair[1])); }
                1
            }
            None => 0,
        };
    }
    lines.sort_by(compare);
    if has('u') { lines.dedup_by(|a, b| by_keys(a, b) == Ordering::Equal); }
    let mut sorted = String::with_capacity(text.len() + 1);
    for line in lines {
        sorted.push_str(line);
        sorted.push(end);
    }
    match output {
        Some(path) => fs::write(&path, sorted).map_or_else(|e| fail(&format!("{path}: {e}")), |()| 0),
        None => {
            stdout.extend(sorted.bytes());
            0
        }
    }
}

pub fn uniq(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (found, files) = match options(args, "cduiDz", "fsw") {
        Ok(parsed) => parsed,
        Err(e) => {
            let _ = writeln!(stderr, "uniq: {e}");
            return 1;
        }
    };
    let has = |flag: char| found.iter().any(|(c, _)| *c == flag);
    let mut sizes = [0, 0, usize::MAX];
    for (flag, value) in found.iter().filter(|(c, _)| "fsw".contains(*c)) {
        let Ok(size) = value.parse() else {
            let _ = writeln!(stderr, "uniq: {value}: invalid number");
            return 1;
        };
        sizes["fsw".find(*flag).unwrap_or(0)] = size;
    }
    // What of a line is compared: not its first fields and characters, and only so many after those
    let part = |line: &str| {
        let mut rest = line;
        for _ in 0..sizes[0] {
            let field = rest.trim_start_matches([' ', '\t']);
            rest = &field[field.find([' ', '\t']).unwrap_or(field.len())..];
        }
        let kept: String = rest.chars().skip(sizes[1]).take(sizes[2]).collect();
        if has('i') { kept.to_lowercase() } else { kept }
    };
    let end = if has('z') { '\0' } else { '\n' };
    let show = |out: &mut Vec<u8>, line: &str, count: usize| {
        if has('d') && count < 2 || has('u') && count > 1 { return; }
        let _ = if has('c') { write!(out, "{count:>7} {line}{end}") } else { write!(out, "{line}{end}") };
    };
    let whole = !has('i') && sizes == [0, 0, usize::MAX];
    // The first line of the group that is open, and how many it has
    let mut group: Option<(String, usize)> = None;
    let mut each = |data: &[u8], out: &mut Vec<u8>| {
        for line in String::from_utf8_lossy(data).split_terminator(end) {
            match &mut group {
                Some((first, count)) if if whole { first == line } else { part(first) == part(line) } => {
                    // -D: all of them
                    if has('D') {
                        if *count == 1 { show(out, first, 2); }
                        show(out, line, 2);
                    }
                    *count += 1;
                }
                _ => {
                    let new = Some((line.to_string(), 1));
                    if let Some((first, count)) = std::mem::replace(&mut group, new) {
                        if !has('D') { show(out, &first, count); }
                    }
                }
            }
        }
        None
    };
    let mut out = Vec::new();
    let streams = files.len() < 2 && crate::stream::takes(stdin, &files);
    if streams {
        crate::stream::lines(stdin, end as u8, stdout, &mut each);
    } else {
        match read_inputs(&files[..files.len().min(1)], cwd, stdin, stderr, "uniq") {
            Ok(data) => { each(&data, &mut out); }
            Err(rc) => return rc,
        }
    }
    if let Some((first, count)) = group.filter(|_| !has('D')) { show(if streams { &mut *stdout } else { &mut out }, &first, count); }
    let Some(to) = files.get(1) else {
        stdout.extend(out);
        return 0;
    };
    fs::write(resolve_path(cwd, to), out).map_or_else(|e| { let _ = writeln!(stderr, "uniq: {to}: {e}"); 1 }, |()| 0)
}

/// The characters a set of `tr` names, and where its `[c*]` is with the `c`, which the other set's
/// length says how often to repeat. None when a class in it has no name `tr` knows, or it is otherwise no set.
fn tr_set(text: &str) -> Option<(Vec<char>, Option<(usize, char)>)> {
    let text = String::from_utf8_lossy(&escapes(text, Escapes::Printf).0).into_owned();
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut fill = None;
    let mut i = 0;
    while i < chars.len() {
        // `[c*n]`, n in octal if it begins with 0, and `[c*]`
        if chars[i] == '[' && chars.get(i + 2) == Some(&'*') {
            let digits = chars.get(i + 3..)?.iter().take_while(|c| c.is_ascii_digit()).count();
            if chars.get(i + 3 + digits) == Some(&']') {
                let number: String = chars[i + 3..i + 3 + digits].iter().collect();
                let times = if number.is_empty() { 0 } else { usize::from_str_radix(&number, if number.starts_with('0') { 8 } else { 10 }).ok()? };
                if times > 1 << 16 { return None; }
                if times == 0 && fill.replace((out.len(), chars[i + 1])).is_some() { return None; }
                out.extend(std::iter::repeat(chars[i + 1]).take(times));
                i += 4 + digits;
                continue;
            }
        }
        if chars[i] == '[' && chars.get(i + 1) == Some(&':') {
            if let Some(end) = (i + 2..chars.len()).find(|&e| chars[e] == ':' && chars.get(e + 1) == Some(&']')) {
                let name: String = chars[i..=end + 1].iter().collect();
                let class = crate::glob::Glob::new(&format!("[{name}]"));
                let members: Vec<char> = (0..128u8).map(char::from).filter(|c| class.matches(&c.to_string())).collect();
                if members.is_empty() { return None; }
                out.extend(members);
                i = end + 2;
                continue;
            }
        }
        if chars.get(i + 1) == Some(&'-') && i + 2 < chars.len() {
            if chars[i] > chars[i + 2] { return None; }
            out.extend(chars[i]..=chars[i + 2]);
            i += 3;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    Some((out, fill))
}

pub fn tr(args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    // Sets may begin with a dash, so only the first arguments are options
    let split = args.iter().position(|a| a.len() < 2 || !a.starts_with('-') || !a[1..].chars().all(|c| "dscCt".contains(c))).unwrap_or(args.len());
    let flags: String = args[..split].concat();
    let has = |flag: char| flags.contains(flag);
    let names = &args[split + usize::from(args.get(split).is_some_and(|a| a == "--"))..];
    if let Some(option) = args.get(split).filter(|a| a.len() > 1 && a.starts_with('-') && *a != "--") {
        let _ = writeln!(stderr, "tr: {}", unsupported(format!("unsupported option {option}")));
        return 1;
    }
    let mut sets: Vec<Vec<char>> = Vec::new();
    for name in names {
        match tr_set(name) {
            // The first set has no `[c*]`; in the second it is as often as the first is longer, once at least
            Some((mut set, fill)) if fill.is_none() || sets.len() == 1 => {
                if let Some((at, c)) = fill {
                    let times = sets[0].len().saturating_sub(set.len()).max(1);
                    set.splice(at..at, std::iter::repeat(c).take(times));
                }
                sets.push(set);
            }
            _ => {
                let _ = writeln!(stderr, "tr: invalid set '{name}'");
                return 1;
            }
        }
    }
    let translates = !has('d') && sets.len() == 2;
    if sets.is_empty() || sets.len() > 2 || (sets.len() == 1 && !has('d') && !has('s')) || (translates && sets[1].is_empty()) {
        let _ = writeln!(stderr, "tr: expected two sets of characters, or -d or -s and one");
        return 1;
    }
    let complement = has('c') || has('C');
    if has('t') && translates {
        let len = sets[1].len();
        sets[0].truncate(len);
    }
    let first: BTreeSet<char> = sets[0].iter().copied().collect();
    let place = |c: char| if complement { (!first.contains(&c)).then_some(usize::MAX) } else { sets[0].iter().position(|x| *x == c) };
    let change = |c: char| -> Option<char> {
        let Some(at) = place(c) else { return Some(c) };
        if has('d') { return None; }
        if translates { Some(*sets[1].get(at).or(sets[1].last()).unwrap_or(&c)) } else { Some(c) }
    };
    let ascii: Vec<Option<char>> = (0..128u8).map(|b| change(char::from(b))).collect();
    let squeezed: BTreeSet<char> = if has('s') { sets[sets.len() - 1].iter().copied().collect() } else { BTreeSet::new() };
    // With one set, `-cs` squeezes what is not in it
    let squeezes = |c: char| has('s') && (squeezed.contains(&c) != (complement && sets.len() == 1));
    let mut before = None;
    // A character that a piece ends in the middle of
    let mut begun = Vec::new();
    let live = stdin.live();
    crate::stream::pieces(stdin, stdout, &mut |piece, stdout| {
        // Text of ASCII alone, as most is: a byte for each byte
        if !has('s') && begun.is_empty() && piece.is_ascii() && ascii.iter().flatten().all(char::is_ascii) {
            if ascii.iter().all(Option::is_some) {
                let table: Vec<u8> = ascii.iter().flatten().map(|c| *c as u8).collect();
                stdout.extend(piece.iter().map(|b| table[usize::from(*b)]));
            } else {
                stdout.extend(piece.iter().filter_map(|b| ascii[usize::from(*b)]).map(|c| c as u8));
            }
            return None;
        }
        let mut data = std::mem::take(&mut begun);
        data.extend_from_slice(piece);
        if live {
            // The last character may not be all there
            if let Err(e) = std::str::from_utf8(&data) {
                if e.error_len().is_none() { begun = data.split_off(e.valid_up_to()); }
            }
        }
        let mut buf = [0; 4];
        for c in String::from_utf8_lossy(&data).chars() {
            let to = if c.is_ascii() { ascii[c as usize] } else { change(c) };
            let Some(to) = to else { continue };
            if before == Some(to) && squeezes(to) { continue; }
            before = Some(to);
            stdout.extend(to.encode_utf8(&mut buf).bytes());
        }
        None
    });
    stdout.extend_from_slice(String::from_utf8_lossy(&begun).as_bytes());
    0
}

/// `1,3-5,7-` as ranges, the first is 1.
fn ranges(text: &str) -> Option<Vec<(usize, usize)>> {
    text.split(',').map(|part| {
        let (from, to) = part.split_once('-').unwrap_or((part, part));
        let from = if from.is_empty() { 1 } else { from.parse().ok()? };
        let to = if to.is_empty() { usize::MAX } else { to.parse().ok()? };
        (from > 0 && to >= from && part != "-").then_some((from, to))
    }).collect()
}

pub fn cut(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "cut: {message}");
        1
    };
    let (found, files) = match options(args, "snCz", "dfcbO") {
        Ok(parsed) => parsed,
        Err(e) => return fail(&e),
    };
    let value = |flags: &str| found.iter().rev().find(|(c, _)| flags.contains(*c));
    let joined = value("O").map(|(_, v)| v.to_string());
    let complement = value("C").is_some();
    let delimiter = value("d").and_then(|(_, v)| v.chars().next()).unwrap_or('\t');
    let Some((kind, list)) = value("fcb") else { return fail("you must specify a list of bytes, characters, or fields") };
    let Some(ranges) = ranges(list) else { return fail(&format!("invalid list '{list}'")) };
    let holds = |i: usize| ranges.iter().any(|(from, to)| (*from..=*to).contains(&i)) != complement;
    let only_delimited = found.iter().any(|(c, _)| *c == 's');
    let join = joined.unwrap_or_else(|| delimiter.to_string());
    let end = if value("z").is_some() { '\0' } else { '\n' };
    let mut each = |data: &[u8], stdout: &mut Vec<u8>| {
        for line in String::from_utf8_lossy(data).split_terminator(end) {
            let line = if end == '\n' { line.strip_suffix('\r').unwrap_or(line) } else { line };
            if *kind != 'f' {
                let kept: String = line.chars().enumerate().filter(|(i, _)| holds(i + 1)).map(|(_, c)| c).collect();
                let _ = write!(stdout, "{kept}{end}");
            } else if line.contains(delimiter) {
                let kept: Vec<&str> = line.split(delimiter).enumerate().filter(|(i, _)| holds(i + 1)).map(|(_, f)| f).collect();
                let _ = write!(stdout, "{}{end}", kept.join(&join));
            } else if !only_delimited {
                let _ = write!(stdout, "{line}{end}");
            }
        }
        None
    };
    if crate::stream::takes(stdin, &files) {
        crate::stream::lines(stdin, end as u8, stdout, &mut each);
        return 0;
    }
    match read_inputs(&files, cwd, stdin, stderr, "cut") {
        Ok(data) => { each(&data, stdout); 0 }
        Err(rc) => rc,
    }
}

/// `paste [-s] [-d list]`
pub fn paste(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (found, mut files) = match options(args, "s", "d") {
        Ok(parsed) => parsed,
        Err(e) => {
            let _ = writeln!(stderr, "paste: {e}");
            return 1;
        }
    };
    let marks = found.iter().rev().find(|(c, _)| *c == 'd').map_or("\t".into(), |(_, v)| String::from_utf8_lossy(&escapes(v, Escapes::Quotes).0).into_owned());
    let marks: Vec<char> = marks.chars().collect();
    if files.is_empty() { files.push("-".into()); }
    // Lines of a live input alone, so many side by side: a row is written once it has them
    if !found.iter().any(|(c, _)| *c == 's') && files.iter().all(|f| f == "-") && stdin.live() {
        let mut column = 0;
        let row_end = |column: usize, out: &mut Vec<u8>| {
            for i in column..files.len() {
                if let Some(mark) = (i > 0 && !marks.is_empty()).then(|| marks[(i - 1) % marks.len()]) { let _ = write!(out, "{mark}"); }
            }
            out.push(b'\n');
        };
        crate::stream::lines(stdin, b'\n', stdout, &mut |data, out| {
            for line in String::from_utf8_lossy(data).lines() {
                if let Some(mark) = (column > 0 && !marks.is_empty()).then(|| marks[(column - 1) % marks.len()]) { let _ = write!(out, "{mark}"); }
                let _ = write!(out, "{line}");
                column += 1;
                if column == files.len() {
                    out.push(b'\n');
                    column = 0;
                }
            }
            None
        });
        if column > 0 { row_end(column, stdout); }
        return 0;
    }
    let mut texts = Vec::new();
    // Each `-` takes its turn of the input's lines
    let dashes = files.iter().filter(|f| *f == "-").count();
    let mut dash = 0;
    for file in &files {
        let data = match read_inputs(std::slice::from_ref(file), cwd, stdin, stderr, "paste") {
            Ok(data) => String::from_utf8_lossy(&data).into_owned(),
            Err(rc) => return rc,
        };
        let mut lines: Vec<String> = data.lines().map(str::to_string).collect();
        if file == "-" && dashes > 1 {
            lines = lines.into_iter().skip(dash).step_by(dashes).collect();
            dash += 1;
        }
        texts.push(lines);
    }
    let rows: Vec<Vec<&str>> = if found.iter().any(|(c, _)| *c == 's') {
        texts.iter().map(|lines| lines.iter().map(String::as_str).collect()).collect()
    } else {
        let most = texts.iter().map(Vec::len).max().unwrap_or(0);
        (0..most).map(|i| texts.iter().map(|lines| lines.get(i).map_or("", String::as_str)).collect()).collect()
    };
    for row in rows {
        for (i, cell) in row.iter().enumerate() {
            if let Some(mark) = (i > 0 && !marks.is_empty()).then(|| marks[(i - 1) % marks.len()]) { let _ = write!(stdout, "{mark}"); }
            let _ = write!(stdout, "{cell}");
        }
        stdout.push(b'\n');
    }
    0
}

/// `tac`, and `nl [-b a|t|n] [-w width] [-s separator] [-v first] [-i step] [-n ln|rn|rz]`.
pub fn lines(cmd: &str, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "{cmd}: {message}");
        1
    };
    let (found, files) = match options(args, "", if cmd == "nl" { "bwsvin" } else { "" }) {
        Ok(parsed) => parsed,
        Err(e) => return fail(&e),
    };
    let value = |flag: char, usual: &'static str| found.iter().rev().find(|(c, _)| *c == flag).map_or(usual, |(_, v)| *v);
    let (body, form) = (value('b', "t"), value('n', "rn"));
    let (Ok(width), Ok(mut n), Ok(step)) = (value('w', "6").parse::<usize>(), value('v', "1").parse::<i64>(), value('i', "1").parse::<i64>()) else {
        return fail("invalid number");
    };
    if !matches!(body, "a" | "t" | "n") { return fail(&unsupported("unsupported numbering")); }
    if !matches!(form, "ln" | "rn" | "rz") { return fail(&format!("invalid line numbering format: '{form}'")); }
    let (width, separator) = (width.clamp(1, 1024), String::from_utf8_lossy(&escapes(value('s', "\t"), Escapes::Quotes).0).into_owned());
    let mut each = |data: &[u8], stdout: &mut Vec<u8>| {
        for line in String::from_utf8_lossy(data).lines() {
            if body == "n" || line.is_empty() && body != "a" {
                let _ = writeln!(stdout, "{:len$}{line}", "", len = width + separator.chars().count());
                continue;
            }
            let _ = match form {
                "ln" => writeln!(stdout, "{n:<width$}{separator}{line}"),
                "rn" => writeln!(stdout, "{n:>width$}{separator}{line}"),
                _ => writeln!(stdout, "{n:0>width$}{separator}{line}"),
            };
            n = n.saturating_add(step);
        }
        None
    };
    if cmd == "nl" && crate::stream::takes(stdin, &files) {
        crate::stream::lines(stdin, b'\n', stdout, &mut each);
        return 0;
    }
    let data = match read_inputs(&files, cwd, stdin, stderr, cmd) {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    if cmd == "tac" {
        // A last line without its end is joined to the one before it
        for line in String::from_utf8_lossy(&data).split_inclusive('\n').rev() { stdout.extend(line.bytes()); }
        return 0;
    }
    each(&data, stdout);
    0
}

/// `seq [-s text] [-w] [first [step]] last`
pub fn seq(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (mut separator, mut wide, mut format) = ("\n".to_string(), false, None);
    let mut i = 0;
    while let Some(arg) = args.get(i).filter(|a| a.starts_with('-') && !a[1..].starts_with(|c: char| c.is_ascii_digit() || c == '.')) {
        i += 1;
        if arg == "-w" { wide = true; } else if let Some(text) = arg.strip_prefix("-s") {
            separator = if text.is_empty() { i += 1; args.get(i - 1).cloned().unwrap_or_default() } else { text.into() };
        } else if let Some(text) = arg.strip_prefix("-f") {
            format = Some(if text.is_empty() { i += 1; args.get(i - 1).cloned().unwrap_or_default() } else { text.to_string() });
        } else {
            let _ = writeln!(stderr, "seq: {}", unsupported(format!("unsupported option {arg}")));
            return 1;
        }
    }
    let numbers = args.get(i..).unwrap_or_default();
    let parsed: Option<Vec<f64>> = numbers.iter().map(|n| n.parse::<f64>().ok().filter(|n| n.is_finite())).collect();
    let (first, step, last) = match parsed.as_deref() {
        Some([last]) => (1.0, 1.0, *last),
        Some([first, last]) => (*first, 1.0, *last),
        Some([first, step, last]) if *step != 0.0 => (*first, *step, *last),
        _ => {
            let _ = writeln!(stderr, "seq: usage: seq [-s text] [-w] [first [step]] last");
            return 1;
        }
    };
    let places = numbers[..numbers.len().max(2) - 1].iter().map(|n| n.split_once('.').map_or(0, |(_, d)| d.len())).max().unwrap_or(0);
    let count = ((last - first) / step + 1e-9).floor();
    if count < 0.0 { return 0; }
    // Whole numbers are written as such: a fraction's digits cost many times as much to find
    let whole = places == 0 && first == first.trunc() && step == step.trunc() && [first, last].iter().all(|n| n.abs() < 1e15);
    let text = |i: f64| if whole { ((first + i * step) as i64).to_string() } else { format!("{:.places$}", first + i * step) };
    let width = if wide { text(0.0).len().max(text(count).len()) } else { 0 };
    let mut i = 0.0;
    while i <= count {
        if i > 0.0 { stdout.extend(separator.bytes()); }
        match &format {
            Some(format) => { crate::format::printf(&[format.clone(), text(i)], &BTreeMap::new(), stdout, stderr); }
            None => { let _ = write!(stdout, "{:0>width$}", text(i)); }
        }
        i += 1.0;
    }
    stdout.push(b'\n');
    0
}

/// `head` and `tail`: `-n N`, `-N`, `-c N`; `head -n -N` leaves the last N out, `tail -n +N` begins at N.
pub fn ends(cmd: &str, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let short: Vec<String> = args.iter().enumerate().map(|(i, a)| match a.strip_prefix('-') {
        // `-3` is `-n3`, but the value of `-n -3` is one
        Some(n) if (i == 0 || !matches!(args[i - 1].as_str(), "-n" | "-c")) && n.starts_with(|c: char| c.is_ascii_digit()) => format!("-n{n}"),
        _ => a.clone(),
    }).collect();
    let (found, files) = match options(&short, "qvfFz", "nc") {
        Ok(parsed) => parsed,
        Err(e) => {
            let _ = writeln!(stderr, "{cmd}: {e}");
            return 1;
        }
    };
    let (unit, count) = found.iter().rev().find(|(c, _)| matches!(c, 'n' | 'c')).copied().unwrap_or(('n', "10"));
    let Ok(n) = count.trim_start_matches(['+', '-']).parse::<usize>() else {
        let _ = writeln!(stderr, "{cmd}: {}", unsupported(format!("invalid number: '{count}'")));
        return 1;
    };
    let (quiet, verbose) = (found.iter().any(|(c, _)| *c == 'q'), found.iter().any(|(c, _)| *c == 'v'));
    let ends_line = if found.iter().any(|(c, _)| *c == 'z') { b'\0' } else { b'\n' };
    let mut rc = 0;
    let inputs = if files.is_empty() { vec!["-".to_string()] } else { files };
    for (i, file) in inputs.iter().enumerate() {
        // `/dev/zero` and `/dev/urandom` have no end
        // Of an input that is still coming, `head` and `tail -n +N` take what they need as it comes
        let counts_from_start = if cmd == "head" { !count.starts_with('-') } else { count.starts_with('+') };
        let fd_res = if file == "-" { None } else { fs::open_fd_input(&resolve_path(cwd, file)) };
        if let Some(Err(e)) = fd_res {
            let _ = writeln!(stderr, "{cmd}: {file}: {}", crate::coreutils::reason(&e));
            rc = 1;
            continue;
        }
        let fd_input: Option<&Input> = if file == "-" {
            Some(stdin)
        } else if let Some(Ok(ref inp)) = fd_res {
            Some(inp)
        } else {
            None
        };
        if let Some(inp) = fd_input.filter(|inp| counts_from_start && inp.live()) {
            if (inputs.len() > 1 || verbose) && !quiet {
                if i > 0 { stdout.push(b'\n'); }
                let _ = writeln!(stdout, "==> {} <==", if file == "-" { "standard input" } else { file });
            }
            // How many lines or bytes are still to be passed or taken
            let mut left = if cmd == "head" { n } else { n.saturating_sub(1) };
            if cmd == "head" && left == 0 { continue; }
            crate::stream::pieces(inp, stdout, &mut |piece, stdout| {
                let end = match unit {
                    'c' => {
                        let taken = left.min(piece.len());
                        left -= taken;
                        taken
                    }
                    _ if left == 0 => 0,
                    _ => piece.iter().position(|&b| {
                        left -= usize::from(b == ends_line);
                        left == 0
                    }).map_or(piece.len(), |at| at + 1),
                };
                if cmd == "tail" {
                    stdout.extend_from_slice(&piece[end..]);
                    return None;
                }
                stdout.extend_from_slice(&piece[..end]);
                (left == 0).then(|| piece.len() - end)
            });
            inp.settle();
            continue;
        }
        let some = if fd_input.is_some() {
            None
        } else {
            crate::coreutils::source(cwd, file).ok().filter(|_| cmd == "head" && unit == 'c' && !count.starts_with('-'))
        };
        let mut first = Vec::new();
        let data: std::borrow::Cow<'_, [u8]> = if let Some(inp) = fd_input {
            std::borrow::Cow::Borrowed(&**inp)
        } else if some.is_some_and(|f| f.take(n as u64).read_to_end(&mut first).is_ok()) {
            first.into()
        } else {
            match read_inputs(std::slice::from_ref(file), cwd, stdin, stderr, cmd) {
                Ok(data) => data,
                Err(code) => {
                    rc = code;
                    continue;
                }
            }
        };
        if (inputs.len() > 1 || verbose) && !quiet {
            if i > 0 { stdout.push(b'\n'); }
            let _ = writeln!(stdout, "==> {} <==", if file == "-" { "standard input" } else { file });
        }
        // Where the n-th line from the start or the end begins
        let from_start = |n: usize| match (unit, n) {
            ('c', n) => n.min(data.len()),
            (_, 0) => 0,
            (_, n) => data.iter().enumerate().filter(|(_, b)| **b == ends_line).nth(n - 1).map_or(data.len(), |(i, _)| i + 1),
        };
        let from_end = |n: usize| match (unit, n) {
            ('c', n) => data.len().saturating_sub(n),
            (_, 0) => data.len(),
            (_, n) => {
                let body = data.strip_suffix(&[ends_line]).unwrap_or(&data);
                body.iter().enumerate().rev().filter(|(_, b)| **b == ends_line).nth(n - 1).map_or(0, |(i, _)| i + 1)
            }
        };
        // `head -n N` stops at its last line; `-n -N` reads to the end to find where that is
        if let Some(inp) = fd_input {
            if cmd == "head" && !count.starts_with('-') { inp.leave(data.len() - from_start(n)); }
        }
        stdout.extend_from_slice(match (cmd, count.chars().next()) {
            ("head", Some('-')) => &data[..from_end(n)],
            ("head", _) => &data[..from_start(n)],
            (_, Some('+')) => &data[from_start(n.saturating_sub(1))..],
            _ => &data[from_end(n)..],
        });
        if let Some(inp) = fd_input {
            inp.settle();
        }
    }
    let follows = cmd == "tail" && found.iter().any(|(c, _)| matches!(c, 'f' | 'F'));
    // What is named by a path goes on: what is written to it from here on is shown
    let followed: Vec<(String, String)> = inputs.iter().filter(|file| follows && *file != "-")
        .map(|file| (file.clone(), resolve_path(cwd, file))).filter(|(_, path)| fs::metadata(path).is_ok_and(|m| m.is_file())).collect();
    if followed.is_empty() { return rc; }
    follow(&followed, (inputs.len() > 1 || verbose) && !quiet, stdout, stderr)
}

/// `tail -f`: ends only as a signal ends it, or when its reader is gone.
fn follow(files: &[(String, String)], headed: bool, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> ! {
    let length = |path: &str| fs::metadata(path).map_or(0, |m| m.len());
    let mut at: Vec<u64> = files.iter().map(|(_, path)| length(path)).collect();
    let mut last = files.len() - 1;
    loop {
        crate::stream::emit(stdout);
        crate::stream::emit(stderr);
        chronolog_proc_sdk::sleep(1.0, false);
        crate::stream::end_without_reader();
        for (index, (name, path)) in files.iter().enumerate() {
            let length = length(path);
            if length < at[index] {
                let _ = writeln!(stderr, "tail: {name}: file truncated");
                at[index] = 0;
            }
            if length == at[index] { continue; }
            let mut more = Vec::new();
            let read = fs::File::open(path).and_then(|mut file| {
                std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(at[index]))?;
                file.read_to_end(&mut more)
            });
            if read.is_err() { continue; }
            at[index] += more.len() as u64;
            if headed && std::mem::replace(&mut last, index) != index { let _ = write!(stdout, "\n==> {name} <==\n"); }
            stdout.append(&mut more);
        }
    }
}

/// The year, month and day so many days after 1970-01-01.
pub fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day = z.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let rest = day - (365 * year + year / 4 - year / 100);
    let month = (5 * rest + 2) / 153;
    let month_day = rest - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    (year + era * 400 + i64::from(month <= 2), month, month_day)
}

pub fn days_of(year: i64, month: i64, day: i64) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let of_era = year.rem_euclid(400);
    let of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468
}

/// The time that `touch -d` is given.
pub fn time_of(text: &str, zone: &Zone) -> Option<SystemTime> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (seconds, nanos) = crate::dates::moment(text, (now.as_secs() as i64, now.subsec_nanos()), zone)?;
    let whole = std::time::Duration::from_secs(seconds.unsigned_abs());
    let time = if seconds < 0 { UNIX_EPOCH.checked_sub(whole) } else { UNIX_EPOCH.checked_add(whole) }?;
    time.checked_add(std::time::Duration::from_nanos(nanos.into()))
}

pub use crate::dates::shown as date_text;

/// `date`, in the zone `TZ` names: the clock is the time the run was signed at.
pub fn date(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (mut at, mut nanos) = (now.as_secs() as i64, now.subsec_nanos());
    let mut format = "%a %b %e %T %Z %Y".to_string();
    // `-ud text` is `-u -d text`, and the value of a long option may come apart from it
    let args: Vec<String> = args.iter().flat_map(|arg| match arg.strip_prefix("-u") {
        Some(rest) if !rest.is_empty() => vec!["-u".to_string(), format!("-{rest}")],
        _ => vec![match arg.as_str() { "--date" => "-d".into(), "--reference" => "-r".into(), _ => arg.clone() }],
    }).collect();
    let utc = args.iter().any(|a| matches!(a.as_str(), "-u" | "--utc" | "--universal"));
    let zone = if utc { Zone::utc() } else { Zone::of(env) };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        // The value of `-d`, `-r` or their long form, in the same argument or the next
        let value = |long: &str, short: &str| arg.strip_prefix(long).map(str::to_string)
            .or_else(|| arg.strip_prefix(short).map(str::to_string));
        if let Some(text) = arg.strip_prefix('+') {
            format = text.into();
        } else if let Some(mut text) = value("--date=", "-d") {
            if text.is_empty() { text = args.next().cloned().unwrap_or_default(); }
            let Some(moment) = crate::dates::moment(&text, (at, nanos), &zone) else {
                let _ = writeln!(stderr, "date: {}", unsupported(format!("invalid date '{text}'")));
                return 1;
            };
            (at, nanos) = moment;
        } else if let Some(mut name) = value("--reference=", "-r") {
            if name.is_empty() { name = args.next().cloned().unwrap_or_default(); }
            let changed = std::fs::metadata(crate::coreutils::resolve_path(cwd, &name)).and_then(|m| m.modified());
            let changed = match changed {
                Ok(time) => time.duration_since(UNIX_EPOCH).unwrap_or_default(),
                Err(e) => {
                    let _ = writeln!(stderr, "date: {name}: {}", crate::coreutils::reason(&e));
                    return 1;
                }
            };
            (at, nanos) = (changed.as_secs() as i64, changed.subsec_nanos());
        } else if let Some(precision) = arg.strip_prefix("-I").or_else(|| arg.strip_prefix("--iso-8601")) {
            format = match precision.trim_start_matches('=') {
                "" | "date" => "%F",
                "hours" => "%FT%H%:z",
                "minutes" => "%FT%R%:z",
                "seconds" => "%FT%T%:z",
                "ns" => "%FT%T,%N%:z",
                other => {
                    let _ = writeln!(stderr, "date: invalid argument '{other}' for '--iso-8601'");
                    return 1;
                }
            }.into();
        } else if arg == "-R" || arg == "--rfc-email" {
            format = "%a, %d %b %Y %T %z".into();
        } else if !matches!(arg.as_str(), "-u" | "--utc" | "--universal") {
            let _ = writeln!(stderr, "date: {}", unsupported(format!("unsupported option {arg}")));
            return 1;
        }
    }
    let _ = writeln!(stdout, "{}", date_text(&format, at, nanos, &zone));
    0
}
