//! One line comparison, which patches, statistics, rename detection, blame and merges all use,
//! written out as Git writes it. diffy finds the changed lines; they are then slid to where Git's
//! compaction and indent heuristic put them.

use super::repo::{git_object_sha, Entry, Repo, Tree};
use super::Fail;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

pub fn lines(data: &[u8]) -> Vec<&[u8]> {
    data.split_inclusive(|&b| b == b'\n').collect()
}

pub fn is_binary(data: &[u8]) -> bool {
    data[..data.len().min(8000)].contains(&0)
}

/// Which lines of each side changed.
pub fn changed(old: &[&[u8]], new: &[&[u8]]) -> (Vec<bool>, Vec<bool>) {
    let (a, b) = (old.concat(), new.concat());
    let mut da = vec![false; old.len()];
    let mut db = vec![false; new.len()];
    let patch = diffy::DiffOptions::new().set_context_len(old.len() + new.len() + 1).create_patch_bytes(&a, &b);
    let (mut i, mut j) = (0, 0);
    for hunk in patch.hunks() {
        for line in hunk.lines() {
            match line {
                diffy::Line::Context(_) => { i += 1; j += 1; }
                diffy::Line::Delete(_) => { if i < da.len() { da[i] = true; } i += 1; }
                diffy::Line::Insert(_) => { if j < db.len() { db[j] = true; } j += 1; }
            }
        }
    }
    compact(old, &mut da, &db);
    compact(new, &mut db, &da);
    (da, db)
}

/// A run of changed lines, possibly empty, between two unchanged ones.
#[derive(Clone, Copy)]
struct Group {
    start: usize,
    end: usize,
}

impl Group {
    fn first(flags: &[bool]) -> Group {
        Group { start: 0, end: flags.iter().take_while(|&&f| f).count() }
    }
    fn next(&mut self, flags: &[bool]) -> bool {
        if self.end == flags.len() { return false; }
        self.start = self.end + 1;
        self.end = self.start;
        while self.end < flags.len() && flags[self.end] { self.end += 1; }
        true
    }
    fn previous(&mut self, flags: &[bool]) -> bool {
        if self.start == 0 { return false; }
        self.end = self.start - 1;
        self.start = self.end;
        while self.start > 0 && flags[self.start - 1] { self.start -= 1; }
        true
    }
    fn slide_up(&mut self, lines: &[&[u8]], flags: &mut [bool]) -> bool {
        if self.start == 0 || self.end == self.start || lines[self.start - 1] != lines[self.end - 1] { return false; }
        self.start -= 1;
        flags[self.start] = true;
        self.end -= 1;
        flags[self.end] = false;
        while self.start > 0 && flags[self.start - 1] { self.start -= 1; }
        true
    }
    fn slide_down(&mut self, lines: &[&[u8]], flags: &mut [bool]) -> bool {
        if self.end >= lines.len() || self.end == self.start || lines[self.start] != lines[self.end] { return false; }
        flags[self.start] = false;
        self.start += 1;
        flags[self.end] = true;
        self.end += 1;
        while self.end < flags.len() && flags[self.end] { self.end += 1; }
        true
    }
}

fn compact(lines: &[&[u8]], flags: &mut [bool], other: &[bool]) {
    let mut g = Group::first(flags);
    let mut go = Group::first(other);
    loop {
        if g.end != g.start {
            let (mut size, mut earliest_end, mut matching);
            loop {
                size = g.end - g.start;
                matching = None;
                while g.slide_up(lines, flags) { go.previous(other); }
                earliest_end = g.end;
                if go.end > go.start { matching = Some(g.end); }
                while g.slide_down(lines, flags) {
                    go.next(other);
                    if go.end > go.start { matching = Some(g.end); }
                }
                if size == g.end - g.start { break; }
            }
            if g.end != earliest_end {
                if matching.is_some() {
                    while go.end == go.start {
                        if !g.slide_up(lines, flags) { break; }
                        go.previous(other);
                    }
                } else {
                    let mut shift = earliest_end.max(g.end.saturating_sub(size + 1)).max(g.end.saturating_sub(100));
                    let mut best: Option<(usize, (i64, i64))> = None;
                    while shift <= g.end {
                        let (mut indent, mut penalty) = score_split(lines, shift);
                        let second = score_split(lines, shift - size);
                        indent += second.0;
                        penalty += second.1;
                        let better = best.is_none_or(|(_, (i, p))| 60 * ((indent > i) as i64 - (indent < i) as i64) + (penalty - p) <= 0);
                        if better { best = Some((shift, (indent, penalty))); }
                        shift += 1;
                    }
                    if let Some((best, _)) = best {
                        while g.end > best {
                            if !g.slide_up(lines, flags) { break; }
                            go.previous(other);
                        }
                    }
                }
            }
        }
        if !g.next(flags) { break; }
        go.next(other);
    }
}

fn indent_of(line: &[u8]) -> Option<i64> {
    let mut indent = 0;
    for &c in line {
        match c {
            b' ' => indent += 1,
            b'\t' => indent += 8 - indent % 8,
            b'\n' | b'\r' | 0x0b | 0x0c => {}
            _ => return Some(indent),
        }
        if indent >= 200 { return Some(200); }
    }
    None
}

/// How good a place to split before line `at` is, as Git's indent heuristic weighs it: the
/// indentation there and a penalty.
fn score_split(lines: &[&[u8]], at: usize) -> (i64, i64) {
    let end_of_file = at >= lines.len();
    let indent = lines.get(at).and_then(|l| indent_of(l));
    let (mut pre_blank, mut pre_indent) = (0, None);
    for line in lines[..at].iter().rev() {
        pre_indent = indent_of(line);
        if pre_indent.is_some() { break; }
        pre_blank += 1;
        if pre_blank == 20 { pre_indent = Some(0); break; }
    }
    let (mut post_blank, mut post_indent) = (0, None);
    for line in lines.iter().skip(at + 1) {
        post_indent = indent_of(line);
        if post_indent.is_some() { break; }
        post_blank += 1;
        if post_blank == 20 { post_indent = Some(0); break; }
    }
    let mut penalty = 0;
    if pre_indent.is_none() && pre_blank == 0 { penalty += 1; }
    if end_of_file { penalty += 21; }
    let post = if indent.is_none() { 1 + post_blank } else { 0 };
    let total = pre_blank + post;
    penalty += -30 * total + 6 * post;
    let indent = indent.or(post_indent);
    let blanks = total != 0;
    if let (Some(i), Some(pre)) = (indent, pre_indent) {
        if i > pre {
            penalty += if blanks { 10 } else { -4 };
        } else if i < pre {
            if post_indent.is_some_and(|p| p > i) {
                penalty += if blanks { 17 } else { 24 };
            } else {
                penalty += if blanks { 17 } else { 23 };
            }
        }
    }
    (indent.unwrap_or(-1), penalty)
}

/// A run of lines that one side replaces: where it starts and ends on each side.
#[derive(Clone, Copy)]
pub struct Region {
    pub old: (usize, usize),
    pub new: (usize, usize),
}

pub fn regions(old: &[&[u8]], new: &[&[u8]]) -> Vec<Region> {
    let (da, db) = changed(old, new);
    let mut out = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < da.len() || j < db.len() {
        if (i < da.len() && da[i]) || (j < db.len() && db[j]) {
            let (si, sj) = (i, j);
            while i < da.len() && da[i] { i += 1; }
            while j < db.len() && db[j] { j += 1; }
            out.push(Region { old: (si, i), new: (sj, j) });
        } else {
            i += 1;
            j += 1;
        }
    }
    out
}

/// The hunks of a unified diff, without file headers.
pub fn hunks(a: &[u8], b: &[u8], context: usize, out: &mut Vec<u8>) {
    let (old, new) = (lines(a), lines(b));
    let regions = regions(&old, &new);
    let line = |out: &mut Vec<u8>, mark: u8, text: &[u8]| {
        out.push(mark);
        out.extend_from_slice(text);
        if !text.ends_with(b"\n") { out.extend_from_slice(b"\n\\ No newline at end of file\n"); }
    };
    let mut at = 0;
    while at < regions.len() {
        let mut end = at + 1;
        while end < regions.len() && regions[end].old.0 - regions[end - 1].old.1 <= 2 * context { end += 1; }
        let (first, last) = (regions[at], regions[end - 1]);
        let old_start = first.old.0.saturating_sub(context);
        let new_start = first.new.0 - (first.old.0 - old_start);
        let old_end = (last.old.1 + context).min(old.len());
        let new_end = last.new.1 + (old_end - last.old.1);
        let range = |from: usize, to: usize| match to - from {
            1 => (from + 1).to_string(),
            0 => format!("{from},0"),
            n => format!("{},{n}", from + 1),
        };
        let _ = write!(out, "@@ -{} +{} @@", range(old_start, old_end), range(new_start, new_end));
        let heading = old[..old_start].iter().rev().find(|l| l.first().is_some_and(|&c| c.is_ascii_alphabetic() || c == b'_' || c == b'$'));
        if let Some(heading) = heading {
            out.push(b' ');
            out.extend_from_slice(heading[..heading.len().min(80)].trim_ascii_end());
        }
        out.push(b'\n');
        let mut i = old_start;
        for r in &regions[at..end] {
            for text in &old[i..r.old.0] { line(out, b' ', text); }
            for text in &old[r.old.0..r.old.1] { line(out, b'-', text); }
            for text in &new[r.new.0..r.new.1] { line(out, b'+', text); }
            i = r.old.1;
        }
        for text in &old[i..old_end] { line(out, b' ', text); }
        at = end;
    }
}

// --- Changes between two sets of files ---------------------------------------------------------

#[derive(Clone)]
pub struct Side {
    pub mode: String,
    pub sha: String,
    pub data: Vec<u8>,
}

#[derive(Clone)]
pub struct Change {
    /// `A`, `D`, `M` or `R`
    pub status: char,
    /// How alike the two names of a rename are, in percent.
    pub score: u32,
    pub old_path: String,
    pub path: String,
    pub old: Option<Side>,
    pub new: Option<Side>,
}

impl Change {
    pub fn new(path: &str, old: Option<Side>, new: Option<Side>) -> Change {
        let status = match (&old, &new) {
            (None, _) => 'A',
            (_, None) => 'D',
            _ => 'M',
        };
        Change { status, score: 0, old_path: path.to_string(), path: path.to_string(), old, new }
    }

    pub fn counts(&self) -> (usize, usize, bool) {
        let a = self.old.as_ref().map_or(&[][..], |s| &s.data);
        let b = self.new.as_ref().map_or(&[][..], |s| &s.data);
        if is_binary(a) || is_binary(b) {
            return (b.len(), a.len(), true);
        }
        if a == b {
            return (0, 0, false);
        }
        let (da, db) = changed(&lines(a), &lines(b));
        (db.iter().filter(|&&f| f).count(), da.iter().filter(|&&f| f).count(), false)
    }
}

pub fn side(repo: &Repo, entry: &Entry) -> Result<Side, Fail> {
    Ok(Side { mode: entry.mode.clone(), sha: entry.sha.clone(), data: repo.blob(entry)? })
}

pub fn work_side(repo: &Repo, path: &str) -> Result<Option<Side>, Fail> {
    Ok(repo.work_file(path)?.map(|(mode, data)| Side { sha: git_object_sha("blob", &data), mode, data }))
}

pub fn between(repo: &Repo, old: &Tree, new: &Tree, keep: &dyn Fn(&str) -> bool) -> Result<Vec<Change>, Fail> {
    let paths: BTreeSet<&String> = super::set_of(old.keys().chain(new.keys()));
    let mut out = Vec::new();
    for path in paths {
        let (a, b) = (old.get(path), new.get(path));
        if super::repo::same(a, b) || !keep(path) { continue; }
        let load = |e: Option<&Entry>| e.map(|e| side(repo, e)).transpose();
        out.push(Change::new(path, load(a)?, load(b)?));
    }
    renames(&mut out);
    Ok(out)
}

/// What the working tree changes against `base`, for the files that the index tracks.
pub fn against_work(repo: &Repo, base: &Tree, keep: &dyn Fn(&str) -> bool) -> Result<Vec<Change>, Fail> {
    let paths: BTreeSet<&String> = super::set_of(base.keys().chain(repo.meta.index.keys()));
    let mut out = Vec::new();
    for path in paths {
        if !keep(path) { continue; }
        let work = if repo.meta.index.contains_key(path) { work_side(repo, path)? } else { None };
        match (base.get(path), work) {
            (Some(e), Some(w)) if e.sha == w.sha && e.mode == w.mode => {}
            (None, None) => {}
            (e, w) => out.push(Change::new(path, e.map(|e| side(repo, e)).transpose()?, w)),
        }
    }
    Ok(out)
}

/// Pair removed files with added ones: the same bytes first, then those at least half alike.
pub fn renames(changes: &mut Vec<Change>) {
    let added: Vec<usize> = (0..changes.len()).filter(|&i| changes[i].status == 'A').collect();
    let removed: Vec<usize> = (0..changes.len()).filter(|&i| changes[i].status == 'D').collect();
    if added.is_empty() || removed.is_empty() || added.len() * removed.len() > 10_000 {
        return;
    }
    let base = |p: &str| p.rsplit('/').next().unwrap_or(p).to_string();
    let mut pairs: Vec<(u32, bool, usize, usize)> = Vec::new();
    for &d in &removed {
        let Some(old) = &changes[d].old else { continue };
        for &a in &added {
            let Some(new) = &changes[a].new else { continue };
            let score = if old.sha == new.sha {
                100
            } else {
                let larger = old.data.len().max(new.data.len());
                let smaller = old.data.len().min(new.data.len());
                if smaller * 2 < larger || is_binary(&old.data) || is_binary(&new.data) { continue; }
                let (from, to) = (lines(&old.data), lines(&new.data));
                let (da, _) = changed(&from, &to);
                let kept: usize = from.iter().zip(&da).filter(|(_, &c)| !c).map(|(l, _)| l.len()).sum();
                (kept * 100 / larger.max(1)) as u32
            };
            if score >= 50 {
                pairs.push((score, base(&changes[d].path) == base(&changes[a].path), d, a));
            }
        }
    }
    pairs.sort_by(|x, y| (y.0, y.1).cmp(&(x.0, x.1)).then(x.3.cmp(&y.3)));
    let mut used = BTreeSet::new();
    let mut merged: BTreeMap<usize, (usize, u32)> = BTreeMap::new();
    for (score, _, d, a) in pairs {
        if !used.contains(&d) && !used.contains(&a) {
            used.insert(d);
            used.insert(a);
            merged.insert(a, (d, score));
        }
    }
    for (&a, &(d, score)) in &merged {
        let (old, old_path) = (changes[d].old.clone(), changes[d].path.clone());
        let change = &mut changes[a];
        (change.status, change.score, change.old, change.old_path) = ('R', score, old, old_path);
    }
    let gone: BTreeSet<usize> = super::set_of(merged.values().map(|&(d, _)| d));
    let mut i = 0;
    changes.retain(|_| { i += 1; !gone.contains(&(i - 1)) });
}

/// A path as Git prints it: quoted when it holds what would not read back.
pub fn quote(path: &str) -> String {
    if !path.chars().any(|c| c.is_control() || c == '"' || c == '\\' || !c.is_ascii()) {
        return path.to_string();
    }
    let mut out = String::from("\"");
    for b in path.bytes() {
        match b {
            b'"' | b'\\' => { out.push('\\'); out.push(b as char); }
            b'\n' => out.push_str("\\n"),
            b'\t' => out.push_str("\\t"),
            0x20..=0x7e => out.push(b as char),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push('"');
    out
}

/// `lib/{a.js => alpha.js}`
pub fn rename_name(old: &str, new: &str) -> String {
    let (a, b) = (old.as_bytes(), new.as_bytes());
    let mut prefix = 0;
    for i in 0..a.len().min(b.len()) {
        if a[i] != b[i] { break; }
        if a[i] == b'/' { prefix = i + 1; }
    }
    let slash = usize::from(prefix > 0);
    let mut suffix = 0;
    let (mut i, mut j) = (a.len(), b.len());
    while i + slash > prefix && j + slash > prefix && i > 0 && j > 0 && a[i - 1] == b[j - 1] {
        i -= 1;
        j -= 1;
        if a[i] == b'/' { suffix = a.len() - i; }
    }
    if prefix == 0 && suffix == 0 {
        return format!("{} => {}", quote(old), quote(new));
    }
    let middle = |s: &str| s[prefix.min(s.len())..(s.len() - suffix).max(prefix)].to_string();
    format!("{}{{{} => {}}}{}", &old[..prefix], middle(old), middle(new), &old[old.len() - suffix..])
}

fn name_of(c: &Change) -> String {
    if c.status == 'R' { rename_name(&c.old_path, &c.path) } else { quote(&c.path) }
}

fn short(sha: &str) -> &str {
    &sha[..7.min(sha.len())]
}

pub fn patch(change: &Change, context: usize, out: &mut Vec<u8>) {
    let a = quote(&format!("a/{}", change.old_path));
    let b = quote(&format!("b/{}", change.path));
    let _ = writeln!(out, "diff --git {a} {b}");
    let zero = "0".repeat(7);
    match (&change.old, &change.new) {
        (None, Some(new)) => { let _ = writeln!(out, "new file mode {}\nindex {zero}..{}", new.mode, short(&new.sha)); }
        (Some(old), None) => { let _ = writeln!(out, "deleted file mode {}\nindex {}..{zero}", old.mode, short(&old.sha)); }
        (Some(old), Some(new)) => {
            if old.mode != new.mode {
                let _ = writeln!(out, "old mode {}\nnew mode {}", old.mode, new.mode);
            }
            if change.status == 'R' {
                let _ = writeln!(out, "similarity index {}%\nrename from {}\nrename to {}", change.score, quote(&change.old_path), quote(&change.path));
            }
            if old.sha == new.sha { return; }
            let mode = if old.mode == new.mode { format!(" {}", new.mode) } else { String::new() };
            let _ = writeln!(out, "index {}..{}{mode}", short(&old.sha), short(&new.sha));
        }
        (None, None) => return,
    }
    let from = change.old.as_ref().map_or(&[][..], |s| &s.data);
    let to = change.new.as_ref().map_or(&[][..], |s| &s.data);
    let a = if change.old.is_some() { a } else { "/dev/null".into() };
    let b = if change.new.is_some() { b } else { "/dev/null".into() };
    if is_binary(from) || is_binary(to) {
        let _ = writeln!(out, "Binary files {a} and {b} differ");
    } else if from != to {
        // A name with a space ends in a tab, so that the name's end can be found
        let tab = |n: &str| if n.contains(' ') { "\t" } else { "" };
        let _ = writeln!(out, "--- {a}{}\n+++ {b}{}", tab(&a), tab(&b));
        hunks(from, to, context, out);
    }
}

fn plural(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

/// ` 2 files changed, 3 insertions(+), 1 deletion(-)`
pub fn shortstat(changes: &[Change], out: &mut Vec<u8>) {
    if changes.is_empty() { return; }
    let (mut add, mut del) = (0, 0);
    for c in changes {
        let (a, d, binary) = c.counts();
        if !binary { add += a; del += d; }
    }
    let _ = write!(out, " {} changed", plural(changes.len(), "file"));
    if add > 0 || del == 0 { let _ = write!(out, ", {}(+)", plural(add, "insertion")); }
    if del > 0 || add == 0 { let _ = write!(out, ", {}(-)", plural(del, "deletion")); }
    out.push(b'\n');
}

/// `--stat` as Git lays it out in 80 columns, or `width` of them.
pub fn stat(changes: &[Change], width: usize, out: &mut Vec<u8>) {
    let rows: Vec<(String, usize, usize, bool)> = changes.iter().map(|c| {
        let (a, d, binary) = c.counts();
        (name_of(c), a, d, binary)
    }).collect();
    let longest = rows.iter().map(|r| r.0.chars().count()).max().unwrap_or(0);
    let max_change = rows.iter().filter(|r| !r.3).map(|r| r.1 + r.2).max().unwrap_or(0);
    let number = max_change.to_string().len().max(if rows.iter().any(|r| r.3) { 3 } else { 0 });
    let width = width.max(16 + 6 + number);
    let (mut name_width, mut graph) = (longest, max_change);
    if name_width + number + 6 + graph > width {
        let limit = (width * 3 / 8).saturating_sub(number + 6).max(6);
        if graph > limit { graph = limit; }
        if name_width > width - number - 6 - graph {
            name_width = width - number - 6 - graph;
        } else {
            graph = width - number - 6 - name_width;
        }
    }
    let scale = |n: usize| if n == 0 { 0 } else { 1 + n * (graph - 1) / max_change };
    for (name, add, del, binary) in &rows {
        let count = name.chars().count();
        let name = if count > name_width {
            let tail: String = name.chars().skip(count - name_width.saturating_sub(3)).collect();
            let tail = tail.find('/').map_or(tail.as_str(), |i| &tail[i..]).to_string();
            format!("...{tail}")
        } else {
            name.clone()
        };
        if *binary {
            let sizes = if *add == 0 && *del == 0 { String::new() } else { format!(" {del} -> {add} bytes") };
            let _ = writeln!(out, " {name:<name_width$} | {:>number$}{sizes}", "Bin");
            continue;
        }
        let (mut plus, mut minus) = (*add, *del);
        if graph <= max_change && plus + minus > 0 {
            let mut total = scale(plus + minus);
            if total < 2 && plus > 0 && minus > 0 { total = 2; }
            if plus < minus {
                plus = scale(plus);
                minus = total - plus;
            } else {
                minus = scale(minus);
                plus = total - minus;
            }
        }
        let gap = if add + del > 0 { " " } else { "" };
        let _ = writeln!(out, " {name:<name_width$} | {:>number$}{gap}{}{}", add + del, "+".repeat(plus), "-".repeat(minus));
    }
    shortstat(changes, out);
}

pub fn numstat(changes: &[Change], out: &mut Vec<u8>) {
    for c in changes {
        let (a, d, binary) = c.counts();
        let name = name_of(c);
        if binary {
            let _ = writeln!(out, "-\t-\t{name}");
        } else {
            let _ = writeln!(out, "{a}\t{d}\t{name}");
        }
    }
}

pub fn names(changes: &[Change], status: bool, out: &mut Vec<u8>) {
    for c in changes {
        if !status {
            let _ = writeln!(out, "{}", quote(&c.path));
        } else if c.status == 'R' {
            let _ = writeln!(out, "R{:03}\t{}\t{}", c.score, quote(&c.old_path), quote(&c.path));
        } else {
            let _ = writeln!(out, "{}\t{}", c.status, quote(&c.path));
        }
    }
}

/// ` create mode 100644 x`, as commit and merge report what came and went.
pub fn summary(changes: &[Change], out: &mut Vec<u8>) {
    for c in changes {
        match c.status {
            'A' => { let _ = writeln!(out, " create mode {} {}", c.new.as_ref().map_or("", |s| &s.mode), quote(&c.path)); }
            'D' => { let _ = writeln!(out, " delete mode {} {}", c.old.as_ref().map_or("", |s| &s.mode), quote(&c.path)); }
            'R' => { let _ = writeln!(out, " rename {} ({}%)", rename_name(&c.old_path, &c.path), c.score); }
            _ => {
                if let (Some(a), Some(b)) = (&c.old, &c.new) {
                    if a.mode != b.mode { let _ = writeln!(out, " mode change {} => {} {}", a.mode, b.mode, quote(&c.path)); }
                }
            }
        }
    }
}

/// Which forms of a diff were asked for.
#[derive(Default, Clone)]
pub struct Format {
    pub patch: bool,
    pub stat: bool,
    pub numstat: bool,
    pub shortstat: bool,
    pub name_only: bool,
    pub name_status: bool,
    pub summary: bool,
    pub context: usize,
}

impl Format {
    pub fn of(opts: &super::Opts) -> Result<Format, Fail> {
        let mut f = Format {
            patch: opts.has("patch"),
            stat: opts.has("stat"),
            numstat: opts.has("numstat"),
            shortstat: opts.has("shortstat"),
            name_only: opts.has("name-only"),
            name_status: opts.has("name-status"),
            summary: opts.has("summary"),
            context: 3,
        };
        if let Some(n) = opts.value("unified") {
            f.context = n.parse().map_err(|_| Fail::usage(format!("-U expects a number, not '{n}'")))?;
            f.patch = true;
        }
        Ok(f)
    }

    pub fn any(&self) -> bool {
        self.patch || self.stat || self.numstat || self.shortstat || self.name_only || self.name_status || self.summary
    }

    pub fn write(&self, changes: &[Change], out: &mut Vec<u8>) {
        if self.name_only || self.name_status {
            names(changes, self.name_status, out);
            return;
        }
        let before = out.len();
        if self.numstat { numstat(changes, out); }
        if self.stat { stat(changes, 80, out); }
        if self.shortstat { shortstat(changes, out); }
        if self.summary { summary(changes, out); }
        if self.patch {
            if out.len() > before && !changes.is_empty() { out.push(b'\n'); }
            for c in changes { patch(c, self.context, out); }
        }
    }
}

/// `git diff` of a conflicted file: what the working tree has against both sides.
pub fn combined(path: &str, ours: &Side, theirs: &Side, work: &[u8], out: &mut Vec<u8>) {
    let name = quote(path);
    let zero = "0".repeat(7);
    let _ = writeln!(out, "diff --cc {name}\nindex {},{}..{zero}\n--- a/{name}\n+++ b/{name}", short(&ours.sha), short(&theirs.sha));
    let result = lines(work);
    // For each line of the result: whether each parent lacks it, and the lines a parent loses before it
    let mut added = vec![[false; 2]; result.len()];
    let mut lost: Vec<Vec<([bool; 2], &[u8])>> = vec![Vec::new(); result.len() + 1];
    let parents = [lines(&ours.data), lines(&theirs.data)];
    for (p, parent) in parents.iter().enumerate() {
        for r in regions(parent, &result) {
            for i in r.new.0..r.new.1 { added[i][p] = true; }
            for &line in &parent[r.old.0..r.old.1] {
                match lost[r.new.0].iter_mut().find(|l| l.1 == line && !l.0[p]) {
                    Some(l) => l.0[p] = true,
                    None => {
                        let mut mark = [false; 2];
                        mark[p] = true;
                        lost[r.new.0].push((mark, line));
                    }
                }
            }
        }
    }
    let changed = |i: usize| !lost[i].is_empty() || added.get(i).is_some_and(|a| a[0] || a[1]);
    let mut at = 0;
    while at <= result.len() {
        if !changed(at) { at += 1; continue; }
        let start = at.saturating_sub(3);
        let mut last = at;
        let mut i = at;
        while i <= result.len() && i <= last + 7 {
            if changed(i) { last = i; }
            i += 1;
        }
        let end = (last + 4).min(result.len());
        // Where the hunk stands in each parent
        let position = |p: usize, upto: usize| {
            (0..upto).filter(|&i| !added[i][p]).count() + lost[..upto].iter().flatten().filter(|l| l.0[p]).count()
        };
        let range = |p: usize| {
            let (from, to) = (position(p, start), position(p, end) + if end == result.len() { lost[end].iter().filter(|l| l.0[p]).count() } else { 0 });
            format!("{},{}", from + 1, to - from)
        };
        let _ = writeln!(out, "@@@ -{} -{} +{},{} @@@", range(0), range(1), start + 1, end - start);
        for i in start..=end {
            if i < end || end == result.len() {
                for (mark, line) in &lost[i] {
                    out.push(if mark[0] { b'-' } else { b' ' });
                    out.push(if mark[1] { b'-' } else { b' ' });
                    out.extend_from_slice(line);
                }
            }
            if i < end {
                out.push(if added[i][0] { b'+' } else { b' ' });
                out.push(if added[i][1] { b'+' } else { b' ' });
                out.extend_from_slice(result[i]);
                if !result[i].ends_with(b"\n") { out.push(b'\n'); }
            }
        }
        at = end + 1;
    }
}

// --- Three-way merge ---------------------------------------------------------------------------

/// Put together what `ours` and `theirs` each did to `base`. Returns the result and whether
/// some places are left with conflict markers.
pub fn merge3(base: &[u8], ours: &[u8], theirs: &[u8], our_label: &str, their_label: &str) -> (Vec<u8>, bool) {
    let (o, a, b) = (lines(base), lines(ours), lines(theirs));
    let (ra, rb) = (regions(&o, &a), regions(&o, &b));
    let mut out = Vec::new();
    let mut conflict = false;
    let (mut i, mut j, mut at) = (0, 0, 0);
    // How far each side's lines are from the base's at the point reached
    let (mut da, mut db) = (0isize, 0isize);
    while i < ra.len() || j < rb.len() {
        let start = match (ra.get(i), rb.get(j)) {
            (Some(x), Some(y)) => x.old.0.min(y.old.0),
            (Some(x), None) => x.old.0,
            (None, Some(y)) => y.old.0,
            (None, None) => break,
        };
        let mut end = start;
        let (first_i, first_j) = (i, j);
        // Changes that overlap or touch are one place
        loop {
            if i < ra.len() && ra[i].old.0 <= end { end = end.max(ra[i].old.1); i += 1; }
            else if j < rb.len() && rb[j].old.0 <= end { end = end.max(rb[j].old.1); j += 1; }
            else { break; }
        }
        let grown = |r: &[Region]| r.iter().map(|r| (r.new.1 - r.new.0) as isize - (r.old.1 - r.old.0) as isize).sum::<isize>();
        let (ga, gb) = (grown(&ra[first_i..i]), grown(&rb[first_j..j]));
        let part_a = &a[(start as isize + da) as usize..(end as isize + da + ga) as usize];
        let part_b = &b[(start as isize + db) as usize..(end as isize + db + gb) as usize];
        out.extend(o[at..start].iter().flat_map(|l| l.iter()));
        if j == first_j || part_a == part_b {
            out.extend(part_a.iter().flat_map(|l| l.iter()));
        } else if i == first_i {
            out.extend(part_b.iter().flat_map(|l| l.iter()));
        } else {
            conflict = true;
            let head = part_a.iter().zip(part_b).take_while(|(x, y)| x == y).count();
            let tail = part_a[head..].iter().rev().zip(part_b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
            let put = |out: &mut Vec<u8>, part: &[&[u8]]| {
                for l in part { out.extend_from_slice(l); }
                if part.last().is_some_and(|l| !l.ends_with(b"\n")) { out.push(b'\n'); }
            };
            put(&mut out, &part_a[..head]);
            let _ = writeln!(out, "<<<<<<< {our_label}");
            put(&mut out, &part_a[head..part_a.len() - tail]);
            out.extend_from_slice(b"=======\n");
            put(&mut out, &part_b[head..part_b.len() - tail]);
            let _ = writeln!(out, ">>>>>>> {their_label}");
            put(&mut out, &part_a[part_a.len() - tail..]);
        }
        at = end;
        da += ga;
        db += gb;
    }
    out.extend(o[at..].iter().flat_map(|l| l.iter()));
    (out, conflict)
}
