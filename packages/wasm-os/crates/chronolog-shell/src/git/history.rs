//! Commands that read history: log, show, rev-list, blame, grep, describe, bisect and the like.

use super::diff::{self, Format};
use super::graph::Graph;
use super::repo::{self, same, signature, zone_seconds, Commit, Repo, Signature, Tree};
use super::{note, out, parse, work, Exec, Fail, Io, Opts, Res};
use crate::text::{date_text, regex_of};
use crate::zone::Zone;
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet};
use std::io::Write;

fn short(sha: &str) -> &str {
    &sha[..7.min(sha.len())]
}

// --- The commit graph --------------------------------------------------------------------------

pub fn reachable(repo: &Repo, tips: &[String]) -> HashSet<String> {
    let mut seen = HashSet::new();
    let mut todo: Vec<String> = tips.iter().map(|t| repo.peel(t)).collect();
    while let Some(sha) = todo.pop() {
        if let Some(commit) = repo.meta.commits.get(&sha) {
            if seen.insert(sha) { todo.extend(commit.parents.iter().cloned()); }
        }
    }
    seen
}

pub fn ahead_behind(repo: &Repo, a: &str, b: &str) -> (usize, usize) {
    let (x, y) = (reachable(repo, &[a.to_string()]), reachable(repo, &[b.to_string()]));
    (x.difference(&y).count(), y.difference(&x).count())
}

fn date_of(repo: &Repo, sha: &str) -> u64 {
    repo.meta.commits.get(sha).map_or(0, |c| c.committed_at)
}

/// The best common ancestors, newest first.
pub fn merge_bases(repo: &Repo, a: &str, b: &str) -> Vec<String> {
    let theirs = reachable(repo, &[b.to_string()]);
    let common: Vec<String> = reachable(repo, &[a.to_string()]).into_iter().filter(|s| theirs.contains(s)).collect();
    let parents: Vec<String> = common.iter().filter_map(|s| repo.meta.commits.get(s)).flat_map(|c| c.parents.clone()).collect();
    let below = reachable(repo, &parents);
    let mut best: Vec<String> = common.into_iter().filter(|s| !below.contains(s)).collect();
    best.sort_by(|x, y| date_of(repo, y).cmp(&date_of(repo, x)).then(x.cmp(y)));
    best
}

#[derive(Default)]
pub struct Walk {
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub first_parent: bool,
    pub topo: bool,
    pub paths: Vec<String>,
}

/// The commits of a walk, newest first, each with the parents it has among them.
pub fn walk(repo: &Repo, w: &Walk) -> Result<Vec<(String, Vec<String>)>, Fail> {
    let excluded = reachable(repo, &w.exclude);
    let paths = repo.paths(&w.paths)?;
    let differs = |a: Option<&Tree>, b: &Tree| -> bool {
        let empty = Tree::new();
        let a = a.unwrap_or(&empty);
        a.keys().chain(b.keys()).any(|p| paths.matches(p) && !same(a.get(p), b.get(p)))
    };
    let mut queue = BinaryHeap::new();
    let mut seen = HashSet::new();
    let mut order = 0usize;
    let push = |queue: &mut BinaryHeap<(u64, std::cmp::Reverse<usize>, String)>, seen: &mut HashSet<String>, order: &mut usize, sha: String| {
        if seen.insert(sha.clone()) {
            *order += 1;
            queue.push((date_of(repo, &sha), std::cmp::Reverse(*order), sha));
        }
    };
    for tip in &w.include {
        push(&mut queue, &mut seen, &mut order, repo.peel(tip));
    }
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    // Commits that change nothing under the paths, and what stands in for them
    let mut skipped: HashMap<String, Option<String>> = HashMap::new();
    while let Some((_, _, sha)) = queue.pop() {
        if excluded.contains(&sha) { continue; }
        let Some(commit) = repo.meta.commits.get(&sha) else { continue };
        let mut parents = commit.parents.clone();
        if w.first_parent { parents.truncate(1); }
        let mut show = true;
        if !paths.is_empty() {
            let tree = repo.tree(&sha)?;
            if parents.is_empty() {
                show = differs(None, &tree);
                if !show { skipped.insert(sha.clone(), None); }
            } else {
                // A commit that leaves the paths as one parent has them is followed to that parent only
                for p in &parents {
                    if repo.meta.commits.contains_key(p) && !differs(Some(&*repo.tree(p)?), &tree) {
                        show = false;
                        skipped.insert(sha.clone(), Some(p.clone()));
                        parents = vec![p.clone()];
                        break;
                    }
                }
            }
        }
        for p in &parents {
            push(&mut queue, &mut seen, &mut order, p.clone());
        }
        if show { out.push((sha, parents)); }
    }
    let chosen: HashSet<String> = out.iter().map(|c| c.0.clone()).collect();
    for (_, parents) in &mut out {
        let rewritten = parents.iter().filter_map(|p| {
            let mut at = p.clone();
            while let Some(next) = skipped.get(&at) { at = next.clone()?; }
            chosen.contains(&at).then_some(at)
        });
        let mut unique: Vec<String> = Vec::new();
        for p in rewritten { if !unique.contains(&p) { unique.push(p); } }
        *parents = unique;
    }
    if w.topo { out = topological(out); }
    Ok(out)
}

/// No parent before all its children, and a merged line of history kept together.
fn topological(commits: Vec<(String, Vec<String>)>) -> Vec<(String, Vec<String>)> {
    let at: HashMap<String, usize> = commits.iter().enumerate().map(|(i, c)| (c.0.clone(), i)).collect();
    let mut children = vec![0usize; commits.len()];
    for (_, parents) in &commits {
        for p in parents { if let Some(&i) = at.get(p) { children[i] += 1; } }
    }
    let mut stack: Vec<usize> = (0..commits.len()).rev().filter(|&i| children[i] == 0).collect();
    let mut order = Vec::with_capacity(commits.len());
    while let Some(i) = stack.pop() {
        order.push(i);
        for p in &commits[i].1 {
            if let Some(&p) = at.get(p) {
                children[p] -= 1;
                if children[p] == 0 { stack.push(p); }
            }
        }
    }
    let mut commits: Vec<Option<(String, Vec<String>)>> = commits.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| commits[i].take()).collect()
}

/// Read `a`, `^a`, `a..b` and `a...b`; what names no commit is a path.
pub fn revisions(repo: &Repo, o: &Opts, w: &mut Walk) -> Res {
    for arg in &o.args {
        if let Some((a, b)) = arg.split_once("...").or_else(|| arg.split_once("..")) {
            let resolve = |s: &str| repo.resolve(if s.is_empty() { "HEAD" } else { s });
            if let (Some(x), Some(y)) = (resolve(a), resolve(b)) {
                if arg.contains("...") {
                    w.exclude.extend(merge_bases(repo, &x, &y));
                    w.include.extend([x, y]);
                } else {
                    w.exclude.push(x);
                    w.include.push(y);
                }
                continue;
            }
        }
        if let Some(sha) = arg.strip_prefix('^').and_then(|a| repo.resolve(a)) {
            w.exclude.push(sha);
        } else if let Some(sha) = repo.resolve(arg) {
            w.include.push(sha);
        } else if !o.dashdash && (std::path::Path::new(&repo::norm_abs(&repo.ctx.cwd, arg)).exists() || repo.paths(std::slice::from_ref(arg)).is_ok_and(|p| repo.meta.index.keys().any(|k| p.matches(k)))) {
            w.paths.push(arg.clone());
        } else {
            return Err(repo.require(arg).err().unwrap_or_else(|| Fail::silent(128)));
        }
    }
    w.paths.extend(o.paths.clone());
    Ok(())
}

fn every_ref(repo: &Repo) -> Vec<String> {
    repo.meta.branches.values().map(|s| repo.peel(s)).chain(repo.head()).collect()
}

// --- How a commit is written -------------------------------------------------------------------

/// A time in one of `--date`'s forms, `local` and `<form>-local` among them: on the clocks of
/// `here`, not on the writer's.
fn date_here(who: &Signature, mode: &str, here: &Zone) -> String {
    let (form, tail) = match mode.strip_prefix("format-local:") {
        Some(tail) => ("format:", tail),
        None if mode == "local" => ("default", ""),
        None => match mode.strip_suffix("-local") {
            Some(form) => (form, ""),
            None => return date(who, mode),
        },
    };
    let at = here.at(who.at);
    let (sign, offset) = if at.offset < 0 { ('-', -at.offset) } else { ('+', at.offset) };
    let zone = format!("{sign}{:02}{:02}", offset / 3600, offset / 60 % 60);
    let shown = date(&Signature { name: who.name.clone(), email: who.email.clone(), at: who.at, zone: zone.clone() }, &format!("{form}{}", tail.replace("%Z", &at.name)));
    // The default form leaves out the zone that the reader knows
    match shown.strip_suffix(&format!(" {zone}")) {
        Some(short) if form == "default" => short.to_string(),
        _ => shown,
    }
}

/// A time in one of `--date`'s forms.
pub fn date(who: &Signature, mode: &str) -> String {
    let local = who.at + zone_seconds(&who.zone);
    let zone = who.zone.as_str();
    let with = |f: &str| date_text(f, local, 0, &Zone::utc());
    match mode {
        "iso" | "iso8601" => format!("{} {zone}", with("%F %T")),
        "iso-strict" | "iso8601-strict" => {
            let colon = format!("{}:{}", &zone[..3.min(zone.len())], &zone[3.min(zone.len())..]);
            format!("{}{}", with("%FT%T"), if zone == "+0000" { "Z".to_string() } else { colon })
        }
        "short" => with("%F"),
        "rfc" | "rfc2822" => format!("{} {zone}", with("%a, %-d %b %Y %T")),
        "unix" => who.at.to_string(),
        "raw" => format!("{} {zone}", who.at),
        "relative" => relative(repo::now() - who.at),
        other => match other.strip_prefix("format:") {
            Some(f) => date_text(&f.replace("%z", zone), local, 0, &Zone::utc()),
            None => format!("{} {zone}", with("%a %b %-d %T %Y")),
        },
    }
}

fn relative(diff: i64) -> String {
    let ago = |n: i64, unit: &str| format!("{n} {unit}{} ago", if n == 1 { "" } else { "s" });
    if diff < 0 { return "in the future".into(); }
    if diff < 90 { return ago(diff, "second"); }
    let minutes = (diff + 30) / 60;
    if minutes < 90 { return ago(minutes, "minute"); }
    let hours = (minutes + 30) / 60;
    if hours < 36 { return ago(hours, "hour"); }
    let days = (hours + 12) / 24;
    if days < 14 { return ago(days, "day"); }
    if days < 70 { return ago((days + 3) / 7, "week"); }
    if days < 365 { return ago((days + 15) / 30, "month"); }
    if days < 1825 {
        let months = (days * 12 * 2 + 365) / (365 * 2);
        let (years, months) = (months / 12, months % 12);
        if months > 0 {
            let years = format!("{years} year{}", if years == 1 { "" } else { "s" });
            return format!("{years}, {}", ago(months, "month"));
        }
        return ago(years, "year");
    }
    ago((days + 183) / 365, "year")
}

/// What each commit is called by refs.
fn decorations(repo: &Repo) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let current = repo.branch();
    for (full, sha) in repo.meta.branches.iter().rev() {
        let name = if let Some(t) = full.strip_prefix("refs/tags/") {
            format!("tag: {t}")
        } else if let Some(b) = full.strip_prefix("refs/heads/") {
            if Some(b) == current.as_deref() { continue; }
            b.to_string()
        } else {
            full.strip_prefix("refs/remotes/").unwrap_or(full).to_string()
        };
        out.entry(repo.peel(sha)).or_default().push(name);
    }
    if let Some(head) = repo.head() {
        let name = current.map_or_else(|| "HEAD".to_string(), |b| format!("HEAD -> {b}"));
        out.entry(head).or_default().insert(0, name);
    }
    out
}

struct Pretty<'a> {
    name: &'a str,
    custom: Option<String>,
    abbrev: bool,
    date: String,
    zone: Zone,
    decorate: HashMap<String, Vec<String>>,
}

impl<'a> Pretty<'a> {
    fn new(repo: &Repo, o: &'a Opts) -> Result<Pretty<'a>, Fail> {
        let oneline = o.has("oneline");
        let chosen = o.value("pretty").or_else(|| o.value("format"));
        let (name, custom) = match chosen {
            None => (if oneline { "oneline" } else { "medium" }, None),
            Some(name @ ("oneline" | "short" | "medium" | "full" | "fuller")) => (name, None),
            Some(other) => {
                if let Some(f) = other.strip_prefix("format:") {
                    ("format", Some(f.to_string()))
                } else if let Some(f) = other.strip_prefix("tformat:") {
                    ("tformat", Some(f.to_string()))
                } else if other.contains('%') || other.is_empty() {
                    ("tformat", Some(other.to_string()))
                } else {
                    return Err(Fail::fatal(format!("invalid --pretty format: {other}")));
                }
            }
        };
        let decorated = o.has("decorate") || custom.as_ref().is_some_and(|f| f.contains("%d") || f.contains("%D"));
        Ok(Pretty {
            name,
            custom,
            abbrev: (oneline || o.has("abbrev-commit")) && !o.has("no-abbrev-commit"),
            date: o.value("date").unwrap_or("default").to_string(),
            zone: Zone::of(&repo.ctx.env),
            decorate: if decorated && !o.has("no-decorate") { decorations(repo) } else { HashMap::new() },
        })
    }

    /// The text of one commit, ending without a newline.
    fn commit(&self, commit: &Commit) -> String {
        if let Some(custom) = &self.custom {
            return self.expand(custom, commit);
        }
        let id = if self.abbrev { short(&commit.sha) } else { &commit.sha };
        let refs = self.decorate.get(&commit.sha).map_or_else(String::new, |r| format!(" ({})", r.join(", ")));
        if self.name == "oneline" {
            return format!("{id}{refs} {}", commit.subject());
        }
        let mut out = format!("commit {id}{refs}\n");
        if commit.parents.len() > 1 {
            out.push_str(&format!("Merge: {}\n", commit.parents.iter().map(|p| short(p)).collect::<Vec<_>>().join(" ")));
        }
        let who = |s: &Signature| format!("{} <{}>", s.name, s.email);
        let (author, committer) = (signature(&commit.author), signature(&commit.committer()));
        match self.name {
            "short" => out.push_str(&format!("Author: {}\n", who(&author))),
            "full" => out.push_str(&format!("Author: {}\nCommit: {}\n", who(&author), who(&committer))),
            "fuller" => out.push_str(&format!(
                "Author:     {}\nAuthorDate: {}\nCommit:     {}\nCommitDate: {}\n",
                who(&author), date_here(&author, &self.date, &self.zone), who(&committer), date_here(&committer, &self.date, &self.zone)
            )),
            _ => out.push_str(&format!("Author: {}\nDate:   {}\n", who(&author), date_here(&author, &self.date, &self.zone))),
        }
        out.push('\n');
        let message = commit.full_message();
        if self.name == "short" {
            out.push_str(&format!("    {}", commit.subject()));
        } else {
            out.push_str(&message.trim_end().lines().map(|l| format!("    {l}")).collect::<Vec<_>>().join("\n"));
        }
        out
    }

    fn expand(&self, format: &str, commit: &Commit) -> String {
        let (author, committer) = (signature(&commit.author), signature(&commit.committer()));
        let mut out = String::new();
        let mut rest = format;
        while let Some(at) = rest.find('%') {
            out.push_str(&rest[..at]);
            rest = &rest[at + 1..];
            let mut chars = rest.chars();
            let Some(c) = chars.next() else { out.push('%'); break };
            let mut used = c.len_utf8();
            match c {
                'H' => out.push_str(&commit.sha),
                'h' => out.push_str(short(&commit.sha)),
                'T' => out.push_str(&commit.tree_sha),
                't' => out.push_str(short(&commit.tree_sha)),
                'P' => out.push_str(&commit.parents.join(" ")),
                'p' => out.push_str(&commit.parents.iter().map(|p| short(p)).collect::<Vec<_>>().join(" ")),
                's' => out.push_str(&commit.subject()),
                'b' => out.push_str(&commit.body()),
                'B' => out.push_str(&commit.full_message()),
                'n' => out.push('\n'),
                '%' => out.push('%'),
                'd' | 'D' => {
                    if let Some(refs) = self.decorate.get(&commit.sha) {
                        if c == 'd' { out.push_str(&format!(" ({})", refs.join(", "))); } else { out.push_str(&refs.join(", ")); }
                    }
                }
                'a' | 'c' => {
                    let who = if c == 'a' { &author } else { &committer };
                    let kind = chars.next().unwrap_or(' ');
                    used += kind.len_utf8();
                    match kind {
                        'n' | 'N' => out.push_str(&who.name),
                        'e' | 'E' => out.push_str(&who.email),
                        'l' => out.push_str(who.email.split('@').next().unwrap_or("")),
                        'd' => out.push_str(&date_here(who, &self.date, &self.zone)),
                        'D' => out.push_str(&date(who, "rfc")),
                        'r' => out.push_str(&date(who, "relative")),
                        't' => out.push_str(&who.at.to_string()),
                        'i' => out.push_str(&date(who, "iso")),
                        'I' => out.push_str(&date(who, "iso-strict")),
                        's' => out.push_str(&date(who, "short")),
                        _ => { out.push('%'); out.push(c); used -= kind.len_utf8(); }
                    }
                }
                // Colours: nothing here is coloured
                'C' => {
                    let tail = &rest[1..];
                    used += if tail.starts_with('(') {
                        tail.find(')').map_or(0, |i| i + 1)
                    } else {
                        ["reset", "red", "green", "blue"].iter().find(|n| tail.starts_with(**n)).map_or(0, |n| n.len())
                    };
                }
                'x' => {
                    match rest.get(1..3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                        Some(b) => { out.push(b as char); used += 2; }
                        None => out.push_str("%x"),
                    }
                }
                other => { out.push('%'); out.push(other); }
            }
            rest = &rest[used..];
        }
        out.push_str(rest);
        out
    }
}

pub fn changes_of(repo: &Repo, sha: &str, keep: &dyn Fn(&str) -> bool) -> Result<Vec<diff::Change>, Fail> {
    let parent = repo.commit(sha)?.parents.first().cloned();
    let before = match parent {
        Some(p) => repo.tree(&p)?,
        None => Default::default(),
    };
    diff::between(repo, &before, &*repo.tree(sha)?, keep)
}

// --- log and show ------------------------------------------------------------------------------

const LOG_OPTIONS: &str = "p|patch u|patch U|unified= stat numstat shortstat name-only name-status summary no-color color=? no-ext-diff M|find-renames=? n|max-count= skip= oneline pretty=? format= graph all decorate=? no-decorate reverse author= committer= grep= i|regexp-ignore-case since= after= until= before= follow merges no-merges first-parent abbrev-commit no-abbrev-commit date= topo-order date-order s|no-patch";

fn when(text: &str) -> Result<i64, Fail> {
    let text = text.trim();
    let now = repo::now();
    let words: Vec<&str> = text.split([' ', '.']).filter(|w| !w.is_empty()).collect();
    let unit = |w: &str| Some(match w.trim_end_matches('s') { "second" => 1, "minute" => 60, "hour" => 3600, "day" => 86_400, "week" => 604_800, "month" => 2_592_000, "year" => 31_536_000, _ => return None });
    match words.as_slice() {
        ["yesterday"] => Ok(now - 86_400),
        ["now"] => Ok(now),
        [n, u] | [n, u, "ago"] if n.parse::<i64>().is_ok() && unit(u).is_some() => Ok(now - n.parse::<i64>().unwrap_or(0) * unit(u).unwrap_or(0)),
        _ => repo::parse_date(text).map(|d| d.0).ok_or_else(|| Fail::fatal(format!("invalid date '{text}'"))),
    }
}

pub fn log(io: &mut Io, args: &[String]) -> Res {
    let o = parse("log", LOG_OPTIONS, args)?;
    let repo = io.ctx.repo()?;
    let mut w = Walk { first_parent: o.has("first-parent"), topo: o.has("topo-order") || o.has("graph"), ..Walk::default() };
    revisions(&repo, &o, &mut w)?;
    if o.has("all") {
        w.include.extend(every_ref(&repo));
    } else if w.include.is_empty() {
        match repo.head() {
            Some(head) => w.include.push(head),
            None => return Err(Fail::fatal(format!("your current branch '{}' does not have any commits yet", repo.branch().unwrap_or_default()))),
        }
    }
    show_log(io, &repo, &o, w)
}

fn show_log(io: &mut Io, repo: &Repo, o: &Opts, mut w: Walk) -> Res {
    if o.has("graph") && o.has("reverse") {
        return Err(Fail::fatal("options '--graph' and '--reverse' cannot be used together"));
    }
    let pretty = Pretty::new(repo, o)?;
    let follow = o.has("follow");
    let mut followed = if follow {
        match w.paths.as_slice() {
            [one] => Some(repo.rel(one)?),
            _ => return Err(Fail::fatal("--follow requires exactly one pathspec")),
        }
    } else {
        None
    };
    if follow { w.paths.clear(); }
    let commits = walk(repo, &w)?;
    let paths = repo.paths(&w.paths)?;
    let pattern = |text: &str| RegexBuilder::new(&regex_of(text, false)).case_insensitive(o.has("regexp-ignore-case")).multi_line(true).build()
        .map_err(|_| Fail::fatal(format!("invalid regular expression: {text}")));
    let authors: Vec<Regex> = o.values("author").into_iter().map(pattern).collect::<Result<_, _>>()?;
    let committers: Vec<Regex> = o.values("committer").into_iter().map(pattern).collect::<Result<_, _>>()?;
    let greps: Vec<Regex> = o.values("grep").into_iter().map(pattern).collect::<Result<_, _>>()?;
    let since = o.value("since").or_else(|| o.value("after")).map(when).transpose()?;
    let until = o.value("until").or_else(|| o.value("before")).map(when).transpose()?;
    let max: usize = match o.value("max-count") {
        Some(n) => n.parse().map_err(|_| Fail::fatal(format!("'{n}': not an integer")))?,
        None => usize::MAX,
    };
    let mut skip: usize = o.value("skip").and_then(|n| n.parse().ok()).unwrap_or(0);
    let mut chosen: Vec<(String, Vec<String>, Vec<diff::Change>)> = Vec::new();
    let mut format = Format::of(o)?;
    if o.has("no-patch") { format = Format { context: 3, ..Format::default() }; }
    for (sha, parents) in commits {
        if chosen.len() >= max { break; }
        let commit = repo.commit(&sha)?;
        let merge = commit.parents.len() > 1;
        if (o.has("merges") && !merge) || (o.has("no-merges") && merge)
            || since.is_some_and(|t| (commit.committed_at as i64) < t)
            || until.is_some_and(|t| (commit.committed_at as i64) > t)
            || !authors.is_empty() && !authors.iter().any(|r| r.is_match(&commit.author))
            || !committers.is_empty() && !committers.iter().any(|r| r.is_match(&commit.committer()))
            || !greps.is_empty() && !greps.iter().any(|r| r.is_match(&commit.message))
        {
            continue;
        }
        let mut changes = Vec::new();
        if let Some(path) = followed.clone() {
            let all = changes_of(repo, &sha, &|_| true)?;
            let Some(change) = all.into_iter().find(|c| c.path == path) else { continue };
            if change.status == 'R' { followed = Some(change.old_path.clone()); }
            changes = vec![change];
        } else if format.any() && !merge {
            changes = changes_of(repo, &sha, &|p| paths.matches(p))?;
        }
        if skip > 0 {
            skip -= 1;
            continue;
        }
        chosen.push((sha, parents, changes));
    }
    if o.has("reverse") { chosen.reverse(); }
    let shown: HashSet<String> = chosen.iter().map(|c| c.0.clone()).collect();
    let mut graph = o.has("graph").then(Graph::new);
    let separator = pretty.name == "format";
    for (i, (sha, parents, changes)) in chosen.iter().enumerate() {
        let commit = repo.commit(sha)?;
        let mut text = pretty.commit(commit);
        let mut tail = Vec::new();
        if format.any() { format.write(changes, &mut tail); }
        if !tail.is_empty() {
            let blank = pretty.name != "oneline" && !text.is_empty();
            if !text.is_empty() { text.push('\n'); }
            if blank { text.push('\n'); }
            text.push_str(String::from_utf8_lossy(&tail).trim_end_matches('\n'));
        }
        if let Some(g) = &mut graph {
            let parents: Vec<String> = parents.iter().filter(|p| shown.contains(*p)).cloned().collect();
            g.update(sha, &parents);
        }
        // Between entries of the named forms, and of `format:`, stands a line
        if i > 0 && !matches!(pretty.name, "oneline" | "tformat") {
            match &graph {
                Some(g) if !separator => out!(io, "{}", g.padding()),
                _ => io.out.push(b'\n'),
            }
        }
        match &mut graph {
            None => {
                io.out.extend_from_slice(text.as_bytes());
                if !separator && (!text.is_empty() || pretty.name != "tformat" || !format.any()) { io.out.push(b'\n'); }
            }
            Some(g) => {
                let mut lines = text.split('\n');
                let first = lines.next().unwrap_or("");
                loop {
                    let (prefix, is_commit) = g.line();
                    if is_commit {
                        let _ = write!(io.out, "{prefix}{first}");
                        break;
                    }
                    out!(io, "{prefix}");
                }
                for line in lines {
                    let _ = write!(io.out, "\n{}{line}", g.line().0);
                }
                while !g.finished() {
                    let _ = write!(io.out, "\n{}", g.line().0);
                }
                if !separator || i + 1 < chosen.len() { io.out.push(b'\n'); }
            }
        }
    }
    Ok(())
}

/// An object of any kind.
enum Object {
    Commit(String),
    Tag(String),
    Tree(String, Value),
    Blob(repo::Entry),
}

fn tree_ref_of(repo: &Repo, sha: &str) -> Result<Object, Fail> {
    let commit = repo.commit(sha)?;
    Ok(Object::Tree(commit.tree_sha.clone(), commit.tree_ref.clone()))
}

/// The folder or file at `path` of a tree.
fn descend(repo: &Repo, mut object: Object, path: &str) -> Result<Option<Object>, Fail> {
    for name in path.split('/').filter(|p| !p.is_empty()) {
        let Object::Tree(sha, tree_ref) = object else { return Ok(None) };
        let Some((_, mode, child, child_ref)) = repo.tree_level(&sha, &tree_ref)?.into_iter().find(|e| e.0 == name) else { return Ok(None) };
        object = if mode == "40000" {
            Object::Tree(child, child_ref)
        } else {
            Object::Blob(repo::Entry {
                mode,
                sha: child,
                cas_hash: child_ref["hash"].as_str().unwrap_or("").to_string(),
                bytes: child_ref["bytes"].as_u64().unwrap_or(0) as usize,
            })
        };
    }
    Ok(Some(object))
}

/// Search the trees of all commits for an object by its id.
fn find_in_trees(repo: &Repo, wanted: &str, sha: &str, tree_ref: &Value, seen: &mut HashSet<String>) -> Result<Option<Object>, Fail> {
    if sha.starts_with(wanted) { return Ok(Some(Object::Tree(sha.to_string(), tree_ref.clone()))); }
    if !seen.insert(sha.to_string()) { return Ok(None); }
    for (_, mode, child, child_ref) in repo.tree_level(sha, tree_ref)? {
        if mode == "40000" {
            if let Some(found) = find_in_trees(repo, wanted, &child, &child_ref, seen)? { return Ok(Some(found)); }
        } else if child.starts_with(wanted) {
            return descend(repo, Object::Tree(sha.to_string(), tree_ref.clone()), "").map(|_| Some(Object::Blob(repo::Entry {
                mode,
                sha: child,
                cas_hash: child_ref["hash"].as_str().unwrap_or("").to_string(),
                bytes: child_ref["bytes"].as_u64().unwrap_or(0) as usize,
            })));
        }
    }
    Ok(None)
}

fn object(repo: &Repo, spec: &str) -> Result<Object, Fail> {
    let bad = || Fail::fatal(format!("Not a valid object name {spec}"));
    if let Some((rev, path)) = spec.split_once(':') {
        let shown = if rev.is_empty() { "HEAD" } else { rev };
        let path = match path.strip_prefix("./") {
            Some(rest) => format!("{}{rest}", repo.prefix()),
            None => path.to_string(),
        };
        let missing = || Fail::fatal(format!("path '{path}' does not exist in '{shown}'"));
        if rev.is_empty() {
            return repo.meta.index.get(&path).map(|e| Object::Blob(e.clone())).ok_or_else(|| Fail::fatal(format!("path '{path}' does not exist in the index")));
        }
        let sha = repo.resolve(rev).ok_or_else(|| Fail::fatal(format!("invalid object name '{rev}'.")))?;
        return descend(repo, tree_ref_of(repo, &sha)?, &path)?.ok_or_else(missing);
    }
    if let Some(rev) = spec.strip_suffix("^{tree}") {
        return tree_ref_of(repo, &repo.resolve(rev).ok_or_else(bad)?);
    }
    if let Some(sha) = repo.resolve_object(spec) {
        return Ok(if repo.meta.tags.contains_key(&sha) { Object::Tag(sha) } else { Object::Commit(sha) });
    }
    if spec.len() >= 4 && spec.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut seen = HashSet::new();
        for commit in repo.meta.commits.values() {
            if let Some(found) = find_in_trees(repo, spec, &commit.tree_sha, &commit.tree_ref, &mut seen)? { return Ok(found); }
        }
        if let Some(entry) = repo.meta.index.values().find(|e| e.sha.starts_with(spec)) {
            return Ok(Object::Blob(entry.clone()));
        }
    }
    Err(bad())
}

pub fn show(io: &mut Io, args: &[String]) -> Res {
    let o = parse("show", LOG_OPTIONS, args)?;
    let repo = io.ctx.repo()?;
    let mut specs = o.args.clone();
    if specs.is_empty() { specs.push("HEAD".into()); }
    let paths = repo.paths(&o.paths)?;
    for spec in &specs {
        match object(&repo, spec)? {
            Object::Blob(entry) => io.out.extend_from_slice(&repo.blob(&entry)?),
            Object::Tree(sha, tree_ref) => {
                out!(io, "tree {spec}\n");
                for (name, mode, _, _) in repo.tree_level(&sha, &tree_ref)? {
                    out!(io, "{name}{}", if mode == "40000" { "/" } else { "" });
                }
            }
            found => {
                let sha = match &found {
                    Object::Tag(id) => {
                        let raw = repo.meta.tags[id].clone();
                        let (headers, message) = raw.split_once("\n\n").unwrap_or((&raw, ""));
                        let field = |name: &str| headers.lines().find_map(|l| l.strip_prefix(name)).unwrap_or("");
                        let tagger = signature(field("tagger "));
                        out!(io, "tag {}\nTagger: {} <{}>\nDate:   {}\n\n{message}", field("tag "), tagger.name, tagger.email, date_here(&tagger, o.value("date").unwrap_or("default"), &Zone::of(&repo.ctx.env)));
                        repo.peel(id)
                    }
                    Object::Commit(sha) => sha.clone(),
                    _ => continue,
                };
                let commit = repo.commit(&sha)?;
                let pretty = Pretty::new(&repo, &o)?;
                let mut format = Format::of(&o)?;
                if o.has("no-patch") {
                    format = Format { context: 3, ..Format::default() };
                } else if !format.any() {
                    format.patch = true;
                }
                let text = pretty.commit(commit);
                io.out.extend_from_slice(text.as_bytes());
                if pretty.name != "format" && !(text.is_empty() && pretty.name == "tformat") { io.out.push(b'\n'); }
                if commit.parents.len() > 1 {
                    // A merge's combined diff is empty when nothing was resolved by hand
                    if format.patch && pretty.name != "oneline" { io.out.push(b'\n'); }
                } else {
                    let mut tail = Vec::new();
                    format.write(&changes_of(&repo, &sha, &|p| paths.matches(p))?, &mut tail);
                    if !tail.is_empty() {
                        if pretty.name != "oneline" && !text.is_empty() { io.out.push(b'\n'); }
                        io.out.extend(tail);
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn ls_tree(io: &mut Io, args: &[String]) -> Res {
    let o = parse("ls-tree", "r d t name-only name-status full-name full-tree", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    let Some((spec, paths)) = words.split_first() else { return Err(Fail::usage("usage: git ls-tree [<options>] <tree-ish> [<path>...]")) };
    let (sha, tree_ref) = match object(&repo, spec)? {
        Object::Tree(sha, tree_ref) => (sha, tree_ref),
        Object::Commit(sha) => (repo.commit(&sha)?.tree_sha.clone(), repo.commit(&sha)?.tree_ref.clone()),
        Object::Tag(id) => {
            let commit = repo.commit(&repo.peel(&id))?;
            (commit.tree_sha.clone(), commit.tree_ref.clone())
        }
        Object::Blob(_) => return Err(Fail::fatal("not a tree object")),
    };
    // From a folder below the top, git lists that folder
    let prefix = if o.has("full-tree") { String::new() } else { repo.prefix() };
    let mut wanted = Vec::new();
    for path in paths {
        let rel = if o.has("full-tree") { path.to_string() } else { repo.rel(path)? };
        let slash = if path.ends_with('/') && !rel.is_empty() && !rel.ends_with('/') { "/" } else { "" };
        wanted.push(format!("{rel}{slash}"));
    }
    if wanted.is_empty() { wanted.push(prefix.clone()); }
    let strip = if o.has("full-name") { "" } else { prefix.as_str() };
    list_tree(&repo, &o, &sha, &tree_ref, "", &wanted, strip, io.out)
}

#[allow(clippy::too_many_arguments)]
fn list_tree(repo: &Repo, o: &Opts, sha: &str, tree_ref: &Value, folder: &str, wanted: &[String], strip: &str, out: &mut Vec<u8>) -> Res {
    for (name, mode, child, child_ref) in repo.tree_level(sha, tree_ref)? {
        let path = format!("{folder}{name}");
        let below = format!("{path}/");
        let is_folder = mode == "40000";
        let matched = wanted.iter().any(|w| w.is_empty() || *w == path || (w.ends_with('/') && path.starts_with(w.as_str())) || path.starts_with(&format!("{w}/")));
        // A path that goes on below this folder, `lib/` as much as `lib/a.js`
        let through = is_folder && !matched && wanted.iter().any(|w| w.starts_with(&below));
        let enter = through || is_folder && matched && o.has("r");
        let show = !through && matched && if is_folder { !o.has("r") || o.has("t") || o.has("d") } else { !o.has("d") };
        if show {
            let shown = diff::quote(path.strip_prefix(strip).unwrap_or(&path));
            if o.has("name-only") || o.has("name-status") {
                let _ = writeln!(out, "{shown}");
            } else {
                let _ = writeln!(out, "{mode:0>6} {} {child}\t{shown}", if is_folder { "tree" } else { "blob" });
            }
        }
        if enter { list_tree(repo, o, &child, &child_ref, &below, wanted, strip, out)?; }
    }
    Ok(())
}

pub fn symbolic_ref(io: &mut Io, args: &[String]) -> Res {
    let o = parse("symbolic-ref", "q|quiet short", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    match words.as_slice() {
        [name] => {
            if name != "HEAD" || repo.meta.detached.is_some() {
                return Err(if o.has("quiet") { Fail::silent(1) } else { Fail::fatal(format!("ref {name} is not a symbolic ref")) });
            }
            let full = repo.meta.head_ref.clone();
            let shown = if o.has("short") { full.trim_start_matches("refs/heads/") } else { &full };
            out!(io, "{shown}");
            Ok(())
        }
        [name, target] if name == "HEAD" => {
            if !target.starts_with("refs/heads/") {
                return Err(Fail::fatal("Refusing to point HEAD outside of refs/heads/"));
            }
            repo.meta.head_ref = target.clone();
            repo.meta.detached = None;
            Ok(repo.save()?)
        }
        _ => Err(Fail::usage("usage: git symbolic-ref [-q] [--short] HEAD [refs/heads/<branch>]")),
    }
}

pub fn cat_file(io: &mut Io, args: &[String]) -> Res {
    let o = parse("cat-file", "p t s e", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    let (kind, spec) = match words.as_slice() {
        [spec] => (None, spec),
        [kind, spec] => (Some(kind.as_str()), spec),
        _ => return Err(Fail::usage("usage: git cat-file (-p|-t|-s|-e|<type>) <object>")),
    };
    let mut found = object(&repo, spec);
    if o.has("e") {
        return found.map(|_| ()).map_err(|_| Fail::silent(1));
    }
    // `cat-file commit v1` and `cat-file tree HEAD` go on to the object of that type
    if let Ok(Object::Tag(id)) = &found {
        if matches!(kind, Some("commit" | "tree")) { found = Ok(Object::Commit(repo.peel(id))); }
    }
    if let (Some("tree"), Ok(Object::Commit(sha))) = (kind, &found) {
        found = tree_ref_of(&repo, sha);
    }
    let found = found?;
    let (name, body): (&str, Vec<u8>) = match &found {
        Object::Commit(sha) => ("commit", repo.commit(sha)?.raw()),
        Object::Tag(id) => ("tag", repo.meta.tags[id].clone().into_bytes()),
        Object::Blob(entry) => ("blob", repo.blob(entry)?),
        Object::Tree(sha, tree_ref) => {
            let entries = repo.tree_level(sha, tree_ref)?;
            let size: usize = entries.iter().map(|e| e.1.len() + e.0.len() + 22).sum();
            if o.has("s") {
                out!(io, "{size}");
                return Ok(());
            }
            let text: String = entries.iter().map(|(name, mode, sha, _)| {
                let kind = if mode == "40000" { "tree" } else { "blob" };
                format!("{mode:0>6} {kind} {sha}\t{}\n", diff::quote(name))
            }).collect();
            ("tree", text.into_bytes())
        }
    };
    if kind.is_some_and(|k| k != name) {
        return Err(Fail::fatal(format!("git cat-file {spec}: bad file")));
    }
    if o.has("t") {
        out!(io, "{name}");
    } else if o.has("s") {
        out!(io, "{}", body.len());
    } else if o.has("p") || kind.is_some() {
        io.out.extend(body);
    } else {
        return Err(Fail::usage("usage: git cat-file (-p|-t|-s|-e|<type>) <object>"));
    }
    Ok(())
}

pub fn reflog(io: &mut Io, args: &[String]) -> Res {
    let o = parse("reflog", "n|max-count= no-decorate no-color", args)?;
    let repo = io.ctx.repo()?;
    let mut words = o.all();
    if words.first().is_some_and(|w| w == "show") { words.remove(0); }
    if let Some(other) = words.first().filter(|w| *w != "HEAD" && Some(w.as_str()) != repo.branch().as_deref()) {
        return Err(Fail::usage(format!("only the reflog of HEAD is kept, not of '{other}'")));
    }
    let max = o.value("max-count").and_then(|n| n.parse().ok()).unwrap_or(usize::MAX);
    let name = words.first().map_or("HEAD", String::as_str);
    for (i, (sha, why)) in repo.meta.reflog.iter().rev().enumerate().take(max) {
        out!(io, "{} {name}@{{{i}}}: {why}", short(sha));
    }
    Ok(())
}

pub fn rev_list(io: &mut Io, args: &[String]) -> Res {
    let o = parse("rev-list", "n|max-count= count all reverse first-parent no-merges merges topo-order date-order left-right", args)?;
    let repo = io.ctx.repo()?;
    let mut w = Walk { first_parent: o.has("first-parent"), topo: o.has("topo-order"), ..Walk::default() };
    revisions(&repo, &o, &mut w)?;
    if o.has("all") { w.include.extend(every_ref(&repo)); }
    if w.include.is_empty() {
        return Err(Fail::usage("usage: git rev-list [<options>] <commit>... [--] [<path>...]"));
    }
    let max = o.value("max-count").and_then(|n| n.parse().ok()).unwrap_or(usize::MAX);
    let mut commits: Vec<String> = walk(&repo, &w)?.into_iter().map(|c| c.0)
        .filter(|sha| {
            let merge = repo.meta.commits.get(sha).is_some_and(|c| c.parents.len() > 1);
            !(o.has("merges") && !merge || o.has("no-merges") && merge)
        })
        .take(max)
        .collect();
    if o.has("reverse") { commits.reverse(); }
    let left = o.has("left-right").then(|| w.include.first().map(|a| reachable(&repo, std::slice::from_ref(a))).unwrap_or_default());
    if o.has("count") {
        match &left {
            Some(left) => {
                let l = commits.iter().filter(|c| left.contains(*c)).count();
                out!(io, "{l}\t{}", commits.len() - l);
            }
            None => out!(io, "{}", commits.len()),
        }
    } else {
        for c in commits {
            let mark = left.as_ref().map_or("", |l| if l.contains(&c) { "<" } else { ">" });
            out!(io, "{mark}{c}");
        }
    }
    Ok(())
}

pub fn rev_parse(io: &mut Io, args: &[String]) -> Res {
    let o = parse("rev-parse", "abbrev-ref symbolic-full-name short=? show-toplevel git-dir git-common-dir is-inside-work-tree is-inside-git-dir is-bare-repository show-prefix show-cdup verify q|quiet", args)?;
    if o.has("is-inside-work-tree") && io.ctx.repo().is_err() {
        return io.ctx.repo().map(|_| ());
    }
    let repo = io.ctx.repo()?;
    if o.has("verify") && o.args.len() != 1 {
        return Err(if o.has("quiet") { Fail::silent(1) } else { Fail::fatal("Needed a single revision") });
    }
    // Questions about the repository are answered in the order asked
    for arg in args {
        match arg.as_str() {
            "--show-toplevel" => out!(io, "{}", repo.root),
            "--git-dir" | "--git-common-dir" => {
                let dir = if arg == "--git-dir" { &repo.git_dir } else { &repo.common };
                // Git names the main tree's from where it is asked for the common one, and at its top
                let main = repo.git_dir == repo.common;
                if main && (repo.ctx.cwd == repo.root || arg == "--git-common-dir") { out!(io, "{}.git", "../".repeat(repo.prefix().matches('/').count())); } else { out!(io, "{dir}"); }
            }
            "--is-inside-work-tree" => out!(io, "true"),
            "--is-inside-git-dir" | "--is-bare-repository" => out!(io, "false"),
            "--show-prefix" => out!(io, "{}", repo.prefix()),
            "--show-cdup" => out!(io, "{}", "../".repeat(repo.prefix().matches('/').count())),
            a if a.starts_with('-') => {}
            spec => {
                let full = |name: &str| if name == "HEAD" { repo.branch().map(|_| repo.meta.head_ref.clone()) } else { repo.ref_named(name) };
                if o.has("abbrev-ref") || o.has("symbolic-full-name") {
                    repo.require(spec)?;
                    match full(spec) {
                        Some(name) if o.has("symbolic-full-name") => out!(io, "{name}"),
                        Some(name) => out!(io, "{}", ["refs/heads/", "refs/tags/", "refs/remotes/"].iter().find_map(|p| name.strip_prefix(p)).unwrap_or(&name)),
                        None => out!(io, "{}", if spec == "HEAD" { "HEAD" } else { "" }),
                    }
                    continue;
                }
                let found = if spec.contains(':') || spec.ends_with("^{tree}") {
                    match object(&repo, spec) {
                        Ok(Object::Blob(e)) => Some(e.sha),
                        Ok(Object::Tree(sha, _)) => Some(sha),
                        Ok(Object::Commit(sha) | Object::Tag(sha)) => Some(sha),
                        Err(_) => None,
                    }
                } else {
                    repo.resolve_object(spec)
                };
                let Some(sha) = found else {
                    return Err(if o.has("verify") {
                        if o.has("quiet") { Fail::silent(1) } else { Fail::fatal("Needed a single revision") }
                    } else {
                        out!(io, "{spec}");
                        repo.require(spec).err().unwrap_or_else(|| Fail::silent(128))
                    });
                };
                if o.has("short") {
                    let n = o.value("short").and_then(|n| n.parse().ok()).unwrap_or(7).clamp(4, 40);
                    out!(io, "{}", &sha[..n]);
                } else {
                    out!(io, "{sha}");
                }
            }
        }
    }
    Ok(())
}

pub fn merge_base_command(io: &mut Io, args: &[String]) -> Res {
    let o = parse("merge-base", "a|all is-ancestor", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    if words.len() != 2 {
        return Err(Fail::usage("usage: git merge-base [--all | --is-ancestor] <commit> <commit>"));
    }
    let resolve = |w: &str| repo.resolve(w).ok_or_else(|| Fail::fatal(format!("Not a valid object name {w}")));
    let (a, b) = (resolve(&words[0])?, resolve(&words[1])?);
    if o.has("is-ancestor") {
        return if reachable(&repo, &[b]).contains(&a) { Ok(()) } else { Err(Fail::silent(1)) };
    }
    let bases = merge_bases(&repo, &a, &b);
    if bases.is_empty() { return Err(Fail::silent(1)); }
    for base in bases.iter().take(if o.has("all") { usize::MAX } else { 1 }) {
        out!(io, "{base}");
    }
    Ok(())
}

pub fn describe(io: &mut Io, args: &[String]) -> Res {
    let o = parse("describe", "tags always long abbrev= exact-match dirty=? match=", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    if o.has("dirty") && !words.is_empty() {
        return Err(Fail::fatal("options '--dirty' and commit-ishes cannot be used together"));
    }
    let target = match words.first() {
        Some(w) => repo.resolve(w).ok_or_else(|| Fail::fatal(format!("Not a valid object name {w}")))?,
        None => repo.head().ok_or_else(|| Fail::fatal("Not a valid object name HEAD"))?,
    };
    let pattern = o.value("match").map(|m| crate::ignore::glob_to_regex(&m.replace('*', "**"), true));
    let ancestors = reachable(&repo, std::slice::from_ref(&target));
    // How far each name is behind, the closest and then the newest first
    let mut best: Option<(usize, std::cmp::Reverse<u64>, String)> = None;
    let mut lightweight = false;
    for (full, sha) in &repo.meta.branches {
        let Some(name) = full.strip_prefix("refs/tags/") else { continue };
        if pattern.as_ref().is_some_and(|p| !p.as_ref().is_some_and(|re| re.is_match(name))) { continue; }
        let commit = repo.peel(sha);
        if !ancestors.contains(&commit) { continue; }
        let annotated = repo.meta.tags.contains_key(sha);
        if !annotated && !o.has("tags") {
            lightweight = true;
            continue;
        }
        let behind = ancestors.len() - reachable(&repo, std::slice::from_ref(&commit)).len();
        let candidate = (behind, std::cmp::Reverse(date_of(&repo, &commit)), name.to_string());
        if best.as_ref().is_none_or(|b| candidate < *b) { best = Some(candidate); }
    }
    let abbrev: usize = o.value("abbrev").and_then(|n| n.parse().ok()).unwrap_or(7);
    let mut suffix = String::new();
    if o.has("dirty") {
        let dirty = !diff::against_work(&repo, &*repo.head_tree()?, &|_| true)?.is_empty();
        if dirty { suffix = o.value("dirty").unwrap_or("-dirty").to_string(); }
    }
    match best {
        Some((behind, _, name)) => {
            if o.has("exact-match") && behind > 0 {
                return Err(Fail::fatal(format!("no tag exactly matches '{target}'")));
            }
            let long = if o.has("long") || (behind > 0 && abbrev > 0) { format!("-{behind}-g{}", &target[..abbrev.clamp(4, 40)]) } else { String::new() };
            out!(io, "{name}{long}{suffix}");
        }
        None if o.has("always") => out!(io, "{}{suffix}", &target[..if abbrev == 0 { 7 } else { abbrev.clamp(4, 40) }]),
        None if lightweight => return Err(Fail::fatal(format!("No annotated tags can describe '{target}'.\nHowever, there were unannotated tags: try --tags."))),
        None => return Err(Fail::fatal("No names found, cannot describe anything.")),
    }
    Ok(())
}

pub fn shortlog(io: &mut Io, args: &[String]) -> Res {
    let o = parse("shortlog", "s|summary n|numbered e|email all no-merges", args)?;
    let repo = io.ctx.repo()?;
    let mut w = Walk::default();
    revisions(&repo, &o, &mut w)?;
    if o.has("all") { w.include.extend(every_ref(&repo)); }
    if w.include.is_empty() { w.include.extend(repo.head()); }
    let mut by: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (sha, _) in walk(&repo, &w)? {
        let commit = repo.commit(&sha)?;
        if o.has("no-merges") && commit.parents.len() > 1 { continue; }
        let who = signature(&commit.author);
        let name = if o.has("email") { format!("{} <{}>", who.name, who.email) } else { who.name };
        by.entry(name).or_default().push(commit.subject());
    }
    let mut rows: Vec<(String, Vec<String>)> = by.into_iter().collect();
    if o.has("numbered") { rows.sort_by_key(|r| std::cmp::Reverse(r.1.len())); }
    for (name, subjects) in rows {
        if o.has("summary") {
            out!(io, "{:>6}\t{name}", subjects.len());
        } else {
            out!(io, "{name} ({}):", subjects.len());
            for s in subjects.iter().rev() { out!(io, "      {s}"); }
            io.out.push(b'\n');
        }
    }
    Ok(())
}

pub fn blame(io: &mut Io, args: &[String]) -> Res {
    let o = parse("blame", "s L= l e|show-email", args)?;
    let repo = io.ctx.repo()?;
    let mut words = o.all();
    let Some(file) = words.pop() else { return Err(Fail::usage("usage: git blame [<options>] [<rev>] [--] <file>")) };
    let mut file = file;
    let mut rev = words.pop();
    // `blame <file> <rev>` as well as `blame <rev> <file>`
    if rev.as_ref().is_some_and(|r| repo.resolve(r).is_none() && repo.resolve(&file).is_some()) {
        file = rev.replace(file).unwrap_or_default();
    }
    let rel = repo.rel(&file)?;
    let start = match &rev {
        Some(r) => repo.require(r)?,
        None => repo.head().ok_or_else(|| Fail::fatal("no such ref: HEAD"))?,
    };
    let at_start = repo.tree(&start)?.get(&rel).map(|e| repo.blob(e)).transpose()?;
    let data = match &rev {
        Some(r) => at_start.clone().ok_or_else(|| Fail::fatal(format!("no such path {rel} in {r}")))?,
        None => {
            let work = repo.work_file(&rel)?.map(|w| w.1);
            work.filter(|_| repo.meta.index.contains_key(&rel)).ok_or_else(|| Fail::fatal(format!("no such path '{rel}' in HEAD")))?
        }
    };
    let text = diff::lines(&data);
    // For each line: the commit and file it comes from, and its number there
    let mut origin: Vec<(Option<String>, String, usize)> = (0..text.len()).map(|i| (None, rel.clone(), i)).collect();
    // Lines still to be traced, by the commit that has them: final line, line there
    let mut pending: HashMap<String, (String, Vec<(usize, usize)>)> = HashMap::new();
    let mut queue: BinaryHeap<(u64, String)> = BinaryHeap::new();
    let pass = |new: &[u8], old: &[u8], lines: &[(usize, usize)]| -> (Vec<(usize, usize)>, Vec<(usize, usize)>) {
        let (a, b) = (diff::lines(old), diff::lines(new));
        let regions = diff::regions(&a, &b);
        let (mut moved, mut kept) = (Vec::new(), Vec::new());
        for &(line, at) in lines {
            let mut shift = 0isize;
            let mut changed = false;
            for r in &regions {
                if at >= r.new.1 {
                    shift = r.old.1 as isize - r.new.1 as isize;
                } else {
                    changed = at >= r.new.0;
                    break;
                }
            }
            if changed { kept.push((line, at)); } else { moved.push((line, (at as isize + shift) as usize)); }
        }
        (moved, kept)
    };
    let all: Vec<(usize, usize)> = (0..text.len()).map(|i| (i, i)).collect();
    let seed = match &at_start {
        Some(committed) => pass(&data, committed, &all).0,
        None => Vec::new(),
    };
    if !seed.is_empty() {
        queue.push((date_of(&repo, &start), start.clone()));
        pending.insert(start.clone(), (rel.clone(), seed));
    }
    while let Some((_, sha)) = queue.pop() {
        let Some((path, mut lines)) = pending.remove(&sha) else { continue };
        let commit = repo.commit(&sha)?;
        let entry = repo.tree(&sha)?.get(&path).cloned().ok_or_else(|| Fail::fatal(format!("lost {path} at {sha}")))?;
        let content = repo.blob(&entry)?;
        for parent in &commit.parents {
            if lines.is_empty() { break; }
            let tree = repo.tree(parent)?;
            let (from, old) = match tree.get(&path) {
                Some(e) => (path.clone(), repo.blob(e)?),
                None => {
                    let renamed = diff::between(&repo, &tree, &*repo.tree(&sha)?, &|_| true)?.into_iter().find(|c| c.status == 'R' && c.path == path);
                    match renamed {
                        Some(c) => (c.old_path, c.old.map(|s| s.data).unwrap_or_default()),
                        None => continue,
                    }
                }
            };
            let (moved, kept) = pass(&content, &old, &lines);
            lines = kept;
            if moved.is_empty() { continue; }
            for &(line, at) in &moved { origin[line].2 = at; }
            match pending.get_mut(parent) {
                Some((_, waiting)) => waiting.extend(moved),
                None => {
                    queue.push((date_of(&repo, parent), parent.clone()));
                    pending.insert(parent.clone(), (from, moved));
                }
            }
        }
        for (line, at) in lines {
            origin[line] = (Some(sha.clone()), path.clone(), at);
        }
    }
    let (mut first, mut last) = (1, text.len());
    if let Some(range) = o.value("L") {
        let (a, b) = range.split_once(',').unwrap_or((range, ""));
        let bad = || Fail::fatal(format!("-L argument not understood: {range}"));
        first = a.parse().map_err(|_| bad())?;
        if let Some(n) = b.strip_prefix('+') {
            last = (first + n.parse::<usize>().map_err(|_| bad())?).saturating_sub(1).min(last);
        } else if !b.is_empty() {
            last = b.parse::<usize>().map_err(|_| bad())?.min(last);
        }
        if first > text.len() || first == 0 {
            return Err(Fail::fatal(format!("file {rel} has only {} lines", text.len())));
        }
    }
    let shown_lines = &origin[first - 1..last];
    let who: Vec<Signature> = shown_lines.iter().map(|(sha, _, _)| match sha {
        Some(sha) => {
            let c = repo.meta.commits.get(sha).map(|c| c.author.clone()).unwrap_or_default();
            signature(&c)
        }
        None => Signature { name: "Not Committed Yet".into(), email: "not.committed.yet".into(), at: repo::now(), zone: "+0000".into() },
    }).collect();
    let name = |s: &Signature| if o.has("e") { format!("<{}>", s.email) } else { s.name.clone() };
    let width = who.iter().map(|s| name(s).chars().count()).max().unwrap_or(0);
    let digits = last.to_string().len();
    let renamed = shown_lines.iter().any(|o| o.1 != rel);
    let path_width = shown_lines.iter().map(|o| o.1.len()).max().unwrap_or(0);
    for (k, ((sha, path, _), author)) in shown_lines.iter().zip(&who).enumerate() {
        let abbrev = if o.has("l") { 40 } else { 8 };
        let id = match sha {
            Some(sha) if repo.meta.commits.get(sha).is_some_and(|c| c.parents.is_empty()) => format!("^{}", &sha[..abbrev.min(39)]).chars().take(abbrev).collect(),
            Some(sha) => sha[..abbrev].to_string(),
            None => "0".repeat(abbrev),
        };
        let file = if renamed { format!(" {path:<path_width$}") } else { String::new() };
        let number = first + k;
        let line = String::from_utf8_lossy(text[number - 1]);
        let line = line.strip_suffix('\n').unwrap_or(&line);
        if o.has("s") {
            out!(io, "{id}{file} {number:>digits$}) {line}");
        } else {
            out!(io, "{id}{file} ({:<width$} {} {number:>digits$}) {line}", name(author), date(author, "iso"));
        }
    }
    Ok(())
}

pub fn grep(io: &mut Io, args: &[String]) -> Res {
    let o = parse("grep", "n|line-number i|ignore-case l|files-with-matches name-only L|files-without-match c|count w|word-regexp E|extended-regexp G|basic-regexp F|fixed-strings P|perl-regexp e= q|quiet h H I cached untracked v|invert-match no-color color=?", args)?;
    let repo = io.ctx.repo()?;
    let mut args = o.args.clone();
    let mut patterns: Vec<String> = o.values("e").into_iter().map(str::to_string).collect();
    if patterns.is_empty() {
        if args.is_empty() { return Err(Fail::fatal("no pattern given")); }
        patterns.push(args.remove(0));
    }
    let extended = o.has("extended-regexp") || o.has("perl-regexp");
    let joined = patterns.iter().map(|p| {
        let p = if o.has("fixed-strings") { regex::escape(p) } else if o.has("perl-regexp") { p.clone() } else { regex_of(p, extended) };
        format!("(?:{p})")
    }).collect::<Vec<_>>().join("|");
    let joined = if o.has("word-regexp") { format!(r"\b(?:{joined})\b") } else { joined };
    let regex = RegexBuilder::new(&joined).case_insensitive(o.has("ignore-case")).build()
        .map_err(|e| Fail::fatal(format!("bad regex: {e}")))?;
    let mut revs = Vec::new();
    while let Some(sha) = args.first().and_then(|a| repo.resolve(a)) {
        revs.push((args.remove(0), sha));
    }
    let words: Vec<String> = args.into_iter().chain(o.paths.clone()).collect();
    let paths = if words.is_empty() { repo.paths(std::slice::from_ref(&repo.ctx.cwd))? } else { repo.paths(&words)? };
    let mut found = false;
    let search = |io: &mut Io, label: &str, data: &[u8], found: &mut bool| {
        let binary = diff::is_binary(data);
        if binary && o.has("I") { return; }
        let mut hits = 0;
        for (number, line) in diff::lines(data).into_iter().enumerate() {
            let line = String::from_utf8_lossy(line.strip_suffix(b"\n").unwrap_or(line));
            if regex.is_match(&line) == o.has("invert-match") { continue; }
            hits += 1;
            if o.has("quiet") || o.has("files-with-matches") || o.has("name-only") || o.has("files-without-match") { break; }
            if o.has("count") { continue; }
            if binary {
                out!(io, "Binary file {label} matches");
                break;
            }
            let name = if o.has("h") { String::new() } else { format!("{label}:") };
            if o.has("line-number") { out!(io, "{name}{}:{line}", number + 1); } else { out!(io, "{name}{line}"); }
        }
        let listed = o.has("files-with-matches") || o.has("name-only");
        if o.has("files-without-match") {
            if hits == 0 { *found = true; out!(io, "{label}"); }
            return;
        }
        if hits == 0 { return; }
        *found = true;
        if o.has("quiet") {} else if listed { out!(io, "{label}"); } else if o.has("count") { out!(io, "{label}:{hits}"); }
    };
    if revs.is_empty() {
        let mut files: BTreeSet<String> = super::set_of(repo.meta.index.keys().filter(|p| paths.matches(p)).cloned());
        if o.has("untracked") {
            files.extend(repo.untracked(false).0.into_iter().filter(|p| paths.matches(p)));
        }
        for rel in files {
            let data = if o.has("cached") {
                repo.meta.index.get(&rel).map(|e| repo.blob(e)).transpose()?
            } else {
                repo.work_file(&rel)?.map(|w| w.1)
            };
            if let Some(data) = data { search(io, &diff::quote(&repo.shown(&rel)), &data, &mut found); }
        }
    }
    for (name, sha) in &revs {
        for (rel, entry) in repo.tree(sha)?.iter().filter(|(p, _)| paths.matches(p)) {
            search(io, &format!("{name}:{}", repo.shown(rel)), &repo.blob(entry)?, &mut found);
        }
    }
    if found { Ok(()) } else { Err(Fail::silent(1)) }
}

// --- bisect ------------------------------------------------------------------------------------

fn bisect_goods(op: &Value) -> Vec<String> {
    op["good"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// Check out the commit that halves what is left, or say which commit is the first bad one.
/// Returns true when nothing is left to test.
fn bisect_next(io: &mut Io, repo: &mut Repo) -> Result<bool, Fail> {
    let op = repo.meta.op.clone();
    let goods = bisect_goods(&op);
    let Some(bad) = op["bad"].as_str().map(str::to_string) else {
        match goods.len() {
            0 => out!(io, "status: waiting for both good and bad commits"),
            n => out!(io, "status: waiting for bad commit, {n} good commit{} known", if n == 1 { "" } else { "s" }),
        }
        return Ok(false);
    };
    if goods.is_empty() {
        out!(io, "status: waiting for good commit(s), bad commit known");
        return Ok(false);
    }
    let skipped: HashSet<String> = op["skip"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let good = reachable(repo, &goods);
    if good.contains(&bad) {
        return Err(Fail::new(1, format!("{bad} was both good and bad")));
    }
    let candidates: Vec<String> = walk(repo, &Walk { include: vec![bad.clone()], exclude: goods, ..Walk::default() })?.into_iter().map(|c| c.0).collect();
    let set: HashSet<&String> = candidates.iter().collect();
    let all = candidates.len();
    let mut best: Option<(usize, usize, String)> = None;
    for sha in candidates.iter().filter(|s| **s != bad && !skipped.contains(*s)) {
        let weight = reachable(repo, std::slice::from_ref(sha)).iter().filter(|s| set.contains(s)).count();
        let value = weight.min(all - weight);
        if best.as_ref().is_none_or(|b| value > b.0) { best = Some((value, weight, sha.clone())); }
        if value == all / 2 { break; }
    }
    let Some((_, weight, pick)) = best else {
        if candidates.iter().any(|s| *s != bad) {
            out!(io, "There are only 'skip'ped commits left to test.\nThe first bad commit could be any of:");
            for c in &candidates { out!(io, "{c}"); }
            out!(io, "We cannot bisect more!");
            return Err(Fail::silent(2));
        }
        out!(io, "{bad} is the first bad commit");
        let commit = repo.commit(&bad)?;
        let author = signature(&commit.author);
        out!(io, "commit {bad}\nAuthor: {} <{}>\nDate:   {}\n", author.name, author.email, date(&author, "default"));
        for line in commit.full_message().trim_end().lines() { out!(io, "    {line}"); }
        io.out.push(b'\n');
        let changes = changes_of(repo, &bad, &|_| true)?;
        diff::stat(&changes, 80, io.out);
        diff::summary(&changes, io.out);
        return Ok(true);
    };
    let left = all - weight - 1;
    let log = (usize::BITS - 1 - all.leading_zeros()) as usize;
    let exp = 1usize << log;
    let steps = if exp < 3 * (all - exp) { log } else { log.saturating_sub(1) };
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    out!(io, "Bisecting: {left} revision{} left to test after this (roughly {steps} step{})", plural(left), plural(steps));
    let from = repo.head().unwrap_or_default();
    let to = repo.tree(&pick)?;
    repo.switch_tree(&*repo.tree(&from)?, &to, "checkout")?;
    repo.meta.detached = Some(pick.clone());
    repo.log_head(&pick, &format!("checkout: moving from {} to {pick}", short(&from)));
    out!(io, "[{pick}] {}", repo.commit(&pick)?.subject());
    Ok(false)
}

fn bisect_mark(repo: &mut Repo, term: &str, revs: &[String]) -> Res {
    if repo.meta.op["kind"] != "bisect" {
        return Err(Fail::new(1, "You need to start by \"git bisect start\""));
    }
    let mut shas = Vec::new();
    for rev in revs {
        shas.push(repo.resolve(rev).ok_or_else(|| Fail::fatal(format!("Bad rev input: {rev}")))?);
    }
    if shas.is_empty() {
        shas.push(repo.head().ok_or_else(|| Fail::fatal("Bad rev input: HEAD"))?);
    }
    if term == "bad" {
        if shas.len() > 1 { return Err(Fail::fatal("'git bisect bad' can take only one argument.")); }
        repo.meta.op["bad"] = json!(shas[0]);
        return Ok(());
    }
    let key = if term == "good" { "good" } else { "skip" };
    let mut list: Vec<Value> = repo.meta.op[key].as_array().cloned().unwrap_or_default();
    list.extend(shas.into_iter().map(Value::String));
    repo.meta.op[key] = Value::Array(list);
    Ok(())
}

pub fn bisect(io: &mut Io, args: &[String], exec: Option<&mut Exec>) -> Res {
    let mut repo = io.ctx.repo()?;
    let Some((sub, rest)) = args.split_first() else {
        return Err(Fail::usage("usage: git bisect [start|bad|good|skip|reset|run]"));
    };
    match sub.as_str() {
        "start" => {
            let revs: Vec<&String> = rest.iter().filter(|a| !matches!(a.as_str(), "-q" | "--")).collect();
            if let Some(bad) = revs.iter().find(|a| a.starts_with('-')) {
                return Err(Fail::usage(format!("'{bad}' is not a valid commit")));
            }
            if !matches!(repo.meta.op["kind"].as_str(), None | Some("bisect")) {
                return Err(Fail::fatal("finish the merge or rebase in progress first"));
            }
            let orig = repo.meta.op["orig"].as_str().map(str::to_string).or_else(|| repo.branch()).or_else(|| repo.head()).unwrap_or_default();
            repo.meta.op = json!({ "kind": "bisect", "orig": orig });
            if let Some((bad, goods)) = revs.split_first() {
                bisect_mark(&mut repo, "bad", &[(*bad).clone()])?;
                if !goods.is_empty() {
                    bisect_mark(&mut repo, "good", &goods.iter().map(|g| (*g).clone()).collect::<Vec<_>>())?;
                }
            }
            bisect_next(io, &mut repo)?;
            repo.save()
        }
        "bad" | "new" | "good" | "old" | "skip" => {
            let term = match sub.as_str() { "new" => "bad", "old" => "good", other => other };
            bisect_mark(&mut repo, term, rest)?;
            bisect_next(io, &mut repo)?;
            repo.save()
        }
        "reset" => {
            if let Some(bad) = rest.iter().find(|a| a.starts_with('-') && a.len() > 1) {
                return Err(Fail::new(1, format!("error: '{bad}' is not a valid commit")));
            }
            if repo.meta.op["kind"] != "bisect" {
                out!(io, "We are not bisecting.");
                return Ok(());
            }
            let target = rest.first().cloned().unwrap_or_else(|| repo.meta.op["orig"].as_str().unwrap_or("HEAD").to_string());
            repo.meta.op = Value::Null;
            work::switch_to(io, &mut repo, work::Switch { start: target, create: None, detach: false, force: false, quiet: false })
        }
        "run" => {
            let exec = exec.ok_or_else(|| Fail::fatal("git bisect run works only from the shell"))?;
            if rest.is_empty() { return Err(Fail::usage("git bisect run requires a command")); }
            if repo.meta.op["kind"] != "bisect" || repo.meta.op["bad"].is_null() || bisect_goods(&repo.meta.op).is_empty() {
                return Err(Fail::new(1, "error: bisect run needs both a good and a bad commit first"));
            }
            loop {
                note!(io, "running  '{}'", rest.join("' '"));
                let code = exec(rest, io.out, io.err);
                let term = match code {
                    0 => "good",
                    125 => "skip",
                    1..=127 => "bad",
                    _ => return Err(Fail::new(128, format!("error: bisect run failed: exit code {code} from '{}' is < 0 or >= 128", rest.join(" ")))),
                };
                // The command may have run Git itself
                repo = io.ctx.repo()?;
                bisect_mark(&mut repo, term, &[])?;
                let done = bisect_next(io, &mut repo)?;
                repo.save()?;
                if done {
                    out!(io, "bisect found first bad commit");
                    return Ok(());
                }
            }
        }
        other => Err(Fail::usage(format!("unknown subcommand: git bisect {other}"))),
    }
}
