//! `diff`: two files or two directories, line by line, as GNU's prints them.
use crate::coreutils::{reason, resolve_path, seconds, Given};
use crate::glob::Glob;
use crate::input::Input;
use crate::text::date_text;
use crate::zone::Zone;
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::ops::Range;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const FLAGS: &str = "uqsrNaibwBZp";

struct Diff<'a> {
    given: &'a Given<'a>,
    /// The options as they were given, for the line that names two files of a directory.
    words: String,
    context: usize,
    unified: bool,
    labels: Vec<&'a str>,
    left_out: Vec<Glob>,
    cwd: &'a str,
    zone: Zone,
    stdin: &'a Input,
}

/// A change: the lines that go and the lines that come in their place.
type Change = (Range<usize>, Range<usize>);

struct Side {
    data: Vec<u8>,
    at: Duration,
}

pub fn diff(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("diff", args, FLAGS, "UxL", stderr) else { return 2 };
    let [old, new] = given.names.as_slice() else {
        let _ = writeln!(stderr, "diff: expected two files");
        return 2;
    };
    let Some(context) = given.value('U').map_or(Some(3), |n| n.parse().ok()) else {
        let _ = writeln!(stderr, "diff: invalid context length");
        return 2;
    };
    let mut operands = &given.names[..];
    let mut words: Vec<&str> = args.iter().rev().filter(|arg| match operands.split_last() {
        Some((last, before)) if last == *arg => {
            operands = before;
            false
        }
        _ => *arg != "--",
    }).map(String::as_str).collect();
    words.reverse();
    let valued = |letter| given.all().filter(move |(c, _)| *c == letter).map(|(_, value)| value);
    let diff = Diff {
        words: words.iter().map(|word| format!("{} ", quoted(word))).collect(),
        context,
        unified: ['u', 'U', 'p'].iter().any(|c| given.has(*c)),
        labels: valued('L').collect(),
        left_out: valued('x').map(Glob::new).collect(),
        zone: Zone::of(env),
        given: &given,
        cwd,
        stdin,
    };
    let is_dir = |name: &str| name != "-" && Path::new(&resolve_path(cwd, name)).is_dir();
    // A directory and a file: the file of that name in it
    let within = |dir: &str, file: &str| join(dir, file.trim_end_matches('/').rsplit('/').next().unwrap_or(file));
    match (is_dir(old), is_dir(new)) {
        (true, true) => diff.directories(old, new, stdout, stderr),
        (true, false) if new != "-" => diff.files(&within(old, new), new, false, stdout, stderr),
        (false, true) if old != "-" => diff.files(old, &within(new, old), false, stdout, stderr),
        (false, false) => diff.files(old, new, false, stdout, stderr),
        _ => {
            let _ = writeln!(stderr, "diff: cannot compare '-' to a directory");
            2
        }
    }
}

fn join(dir: &str, name: &str) -> String {
    format!("{dir}{}{name}", if dir.ends_with('/') { "" } else { "/" })
}

fn quoted(word: &str) -> Cow<'_, str> {
    let plain = |c: char| c.is_alphanumeric() || "_-./=,:+@%^".contains(c);
    if !word.is_empty() && word.chars().all(plain) { word.into() } else { format!("'{}'", word.replace('\'', r"'\''")).into() }
}

/// A file's name in that line: as in C where it is not plain.
fn named(name: &str) -> Cow<'_, str> {
    if !name.contains(|c: char| c.is_ascii_whitespace() || c.is_ascii_control() || matches!(c, '"' | '\\')) { return name.into(); }
    let mut out = String::from("\"");
    for c in name.chars() {
        match c {
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '"' | '\\' => out.extend(['\\', c]),
            c if c.is_ascii_control() => out.push_str(&format!("\\{:03o}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out.into()
}

fn kind(meta: &fs::Metadata, path: &str) -> &'static str {
    if meta.is_dir() { "directory" }
    else if meta.is_file() { if meta.len() == 0 { "regular empty file" } else { "regular file" } }
    else if crate::access::is_fifo(meta, path) { "fifo" }
    else { "special file" }
}

/// The lines of a text, each with its end.
fn lines(data: &[u8]) -> Vec<&[u8]> { data.split_inclusive(|b| *b == b'\n').collect() }

impl Diff<'_> {
    fn directories(&self, old: &str, new: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let mut status = 0;
        let mut names = [BTreeSet::new(), BTreeSet::new()];
        for (dir, names) in [old, new].into_iter().zip(&mut names) {
            let path = resolve_path(self.cwd, dir);
            match fs::read_dir(&path) {
                Ok(entries) => names.extend(entries.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .filter(|name| !self.left_out.iter().any(|glob| glob.matches(name)))),
                // With -N a directory that is not there is an empty one
                Err(e) if self.given.has('N') && e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    let _ = writeln!(stderr, "diff: {dir}: {}", reason(&e));
                    status = 2;
                }
            }
        }
        if status != 0 { return status; }
        for name in names[0].union(&names[1]) {
            let (a, b) = (join(old, name), join(new, name));
            let absent = [!names[0].contains(name), !names[1].contains(name)];
            if absent != [false; 2] && !self.given.has('N') {
                let _ = writeln!(stdout, "Only in {}: {name}", if absent[0] { new } else { old });
                status = status.max(1);
                continue;
            }
            let mut metas = [None, None];
            for ((name, absent), meta) in [&a, &b].into_iter().zip(absent).zip(&mut metas) {
                if absent { continue; }
                match fs::metadata(resolve_path(self.cwd, name)) {
                    Ok(found) => *meta = Some(found),
                    Err(e) => {
                        let _ = writeln!(stderr, "diff: {name}: {}", reason(&e));
                        status = 2;
                    }
                }
            }
            let is = |test: fn(&fs::Metadata) -> bool| metas.iter().flatten().all(test);
            if metas.iter().zip(absent).any(|(meta, absent)| meta.is_none() && !absent) { continue; }
            status = status.max(if is(fs::Metadata::is_dir) {
                if self.given.has('r') {
                    self.directories(&a, &b, stdout, stderr)
                } else {
                    let _ = writeln!(stdout, "Common subdirectories: {a} and {b}");
                    0
                }
            } else if is(fs::Metadata::is_file) {
                // Of another size, so not the same: `-q` asks for no more
                if let (true, [Some(x), Some(y)]) = (self.given.has('q') && !self.ignores(), &metas) {
                    if x.len() != y.len() {
                        let _ = writeln!(stdout, "Files {a} and {b} differ");
                        status = status.max(1);
                        continue;
                    }
                }
                self.files(&a, &b, true, stdout, stderr)
            } else {
                let is = |meta: &Option<fs::Metadata>, name| meta.as_ref().map_or("regular empty file", |meta| kind(meta, &resolve_path(self.cwd, name)));
                let (x, y) = (is(&metas[0], &a), is(&metas[1], &b));
                let _ = writeln!(stdout, "File {a} is a {x} while file {b} is a {y}");
                1
            });
        }
        status
    }

    /// Whether lines that differ may count as the same.
    fn ignores(&self) -> bool { "ibwBZ".chars().any(|flag| self.given.has(flag)) }

    fn read(&self, name: &str, stderr: &mut Vec<u8>) -> Option<Side> {
        if name == "-" {
            return Some(Side { data: self.stdin.to_vec(), at: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default() });
        }
        let path = resolve_path(self.cwd, name);
        match fs::read(&path).and_then(|data| Ok(Side { data, at: seconds(&fs::metadata(&path)?) })) {
            Ok(side) => Some(side),
            Err(e) if self.given.has('N') && e.kind() == std::io::ErrorKind::NotFound => Some(Side { data: Vec::new(), at: Duration::ZERO }),
            Err(e) => {
                let _ = writeln!(stderr, "diff: {name}: {}", reason(&e));
                None
            }
        }
    }

    fn files(&self, old: &str, new: &str, listed: bool, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (Some(a), Some(b)) = (self.read(old, stderr), self.read(new, stderr)) else { return 2 };
        let same = a.data == b.data;
        let binary = !self.given.has('a') && (a.data.contains(&0) || b.data.contains(&0));
        let (x, y) = (lines(&a.data), lines(&b.data));
        // `-q` needs the changes only where some of them do not count
        let changes = if same || binary || self.given.has('q') && !self.ignores() { Vec::new() } else { self.changes(&a.data, &b.data, &x, &y) };
        if same || !binary && changes.is_empty() && self.ignores() {
            if self.given.has('s') { let _ = writeln!(stdout, "Files {old} and {new} are identical"); }
            return 0;
        }
        if self.given.has('q') || binary {
            let _ = writeln!(stdout, "{} {old} and {new} differ", if self.given.has('q') { "Files" } else { "Binary files" });
            return 1;
        }
        if listed { let _ = writeln!(stdout, "diff {}{} {}", self.words, named(old), named(new)); }
        if self.unified {
            let label = |i: usize, name: &str, at: Duration| self.labels.get(i).map_or_else(
                || format!("{name}\t{}", date_text("%F %T.%N %z", at.as_secs() as i64, at.subsec_nanos(), &self.zone)), |label| label.to_string());
            let _ = writeln!(stdout, "--- {}\n+++ {}", label(0, old, a.at), label(1, new, b.at));
            self.hunks(&x, &y, &changes, stdout);
        } else {
            normal(&x, &y, &changes, stdout);
        }
        1
    }

    /// What of a line counts.
    fn counts(&self, line: &[u8]) -> Vec<u8> {
        let has = |flag| self.given.has(flag);
        let mut key: Vec<u8> = if has('w') {
            line.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect()
        } else if has('b') {
            let mut key = Vec::with_capacity(line.len());
            for &b in line.trim_ascii_end() {
                if !b.is_ascii_whitespace() { key.push(b); } else if key.last() != Some(&b' ') { key.push(b' '); }
            }
            key
        } else if has('Z') {
            line.trim_ascii_end().to_vec()
        } else {
            line.to_vec()
        };
        if ['w', 'b', 'Z'].into_iter().any(has) { key.push(b'\n'); }
        if has('i') { key.make_ascii_lowercase(); }
        key
    }

    fn changes(&self, a: &[u8], b: &[u8], x: &[&[u8]], y: &[&[u8]]) -> Vec<Change> {
        let key = |data, lines: &[&[u8]]| if self.ignores() { Cow::Owned(lines.iter().flat_map(|line| self.counts(line)).collect::<Vec<u8>>()) } else { Cow::Borrowed(data) };
        let (a, b) = (key(a, x), key(b, y));
        let patch = diffy::DiffOptions::new().set_context_len(0).create_patch_bytes(&a, &b);
        let (mut at, mut to) = (0, 0);
        let mut changes = Vec::new();
        for hunk in patch.hunks() {
            let gone = hunk.lines().iter().filter(|line| matches!(line, diffy::Line::Delete(_))).count();
            let come = hunk.lines().iter().filter(|line| matches!(line, diffy::Line::Insert(_))).count();
            // Between two hunks as many lines are the same on both sides. An empty side's range names
            // the line before it or the one after, so the other side places both
            if gone == 0 {
                let start = hunk.new_range().start() - 1;
                (at, to) = (at + start - to, start);
            } else {
                let start = hunk.old_range().start() - 1;
                (at, to) = (start, to + start - at);
            }
            changes.push((at..at + gone, to..to + come));
            (at, to) = (at + gone, to + come);
        }
        if self.given.has('B') {
            let blank = |line: &&[u8]| self.counts(line) == b"\n";
            changes.retain(|(gone, come)| !(x[gone.clone()].iter().all(blank) && y[come.clone()].iter().all(blank)));
        }
        changes
    }

    fn hunks(&self, x: &[&[u8]], y: &[&[u8]], changes: &[Change], out: &mut Vec<u8>) {
        let mut rest = changes;
        while let Some((first, _)) = rest.split_first() {
            // Changes that so few lines part are in one hunk
            let many = 1 + rest.windows(2).take_while(|two| two[1].0.start - two[0].0.end <= 2 * self.context).count();
            let (these, others) = rest.split_at(many);
            rest = others;
            let last = &these[many - 1];
            let before = self.context.min(first.0.start).min(first.1.start);
            let after = self.context.min(x.len() - last.0.end).min(y.len() - last.1.end);
            let (a, b) = (first.0.start - before..last.0.end + after, first.1.start - before..last.1.end + after);
            let range = |r: &Range<usize>| match r.len() {
                0 => format!("{},0", r.start),
                1 => (r.start + 1).to_string(),
                n => format!("{},{n}", r.start + 1),
            };
            let _ = write!(out, "@@ -{} +{} @@", range(&a), range(&b));
            let heads = |line: &&&[u8]| line.first().is_some_and(|b| b.is_ascii_alphabetic() || b"_$".contains(b));
            if let Some(line) = self.given.has('p').then(|| x[..a.start].iter().rev().find(heads)).flatten() {
                out.push(b' ');
                out.extend_from_slice(line.trim_ascii_end()[..].get(..40).unwrap_or(line.trim_ascii_end()).trim_ascii_end());
            }
            out.push(b'\n');
            let mut at = a.start;
            for (gone, come) in these {
                write_lines(b" ", &x[at..gone.start], out);
                write_lines(b"-", &x[gone.clone()], out);
                write_lines(b"+", &y[come.clone()], out);
                at = gone.end;
            }
            write_lines(b" ", &x[at..a.end], out);
        }
    }
}

fn write_lines(mark: &[u8], lines: &[&[u8]], out: &mut Vec<u8>) {
    for line in lines {
        out.extend_from_slice(mark);
        out.extend_from_slice(line);
        if !line.ends_with(b"\n") { out.extend_from_slice(b"\n\\ No newline at end of file\n"); }
    }
}

/// Without options: `2c2`, then the lines that go and the lines that come.
fn normal(x: &[&[u8]], y: &[&[u8]], changes: &[Change], out: &mut Vec<u8>) {
    let range = |r: &Range<usize>| if r.len() < 2 { r.end.to_string() } else { format!("{},{}", r.start + 1, r.end) };
    for (gone, come) in changes {
        let kind = if gone.is_empty() { 'a' } else if come.is_empty() { 'd' } else { 'c' };
        let _ = writeln!(out, "{}{kind}{}", range(gone), range(come));
        write_lines(b"< ", &x[gone.clone()], out);
        if kind == 'c' { out.extend_from_slice(b"---\n"); }
        write_lines(b"> ", &y[come.clone()], out);
    }
}
