//! Which files a search reads: .gitignore rules, hidden names and `-g` globs, as ripgrep has them.
//! `rg.wasm`, `fd.wasm` and the shell's own `rg` share this file.
use regex::Regex;
use std::fs;
use std::path::Path;

#[derive(Clone)]
pub struct GlobRule {
    pub negated: bool,
    pub dir_only: bool,
    pub re: Regex,
}

/// None when the pattern cannot be read, as with a `[` or `{` that nothing ends.
pub fn glob_to_regex(pat: &str, anchored: bool) -> Option<Regex> {
    let mut out = String::from(if anchored { "^" } else { "(?:^|/)" });
    let chars: Vec<char> = pat.chars().collect();
    let literal = |out: &mut String, c: char| out.push_str(&regex::escape(c.encode_utf8(&mut [0; 4])));
    let (mut i, mut braces) = (0, 0usize);
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        match c {
            '*' if chars.get(i) == Some(&'*') => {
                if chars.get(i + 1) == Some(&'/') {
                    out.push_str("(?:.*/)?");
                    i += 2;
                } else {
                    out.push_str(".*");
                    i += 1;
                }
            }
            '*' => out.push_str("[^/]*"),
            '?' => out.push_str("[^/]"),
            '[' => i = class_to_regex(&chars, i, &mut out)?,
            '{' => {
                braces += 1;
                out.push_str("(?:");
            }
            '}' if braces > 0 => {
                braces -= 1;
                out.push(')');
            }
            ',' if braces > 0 => out.push('|'),
            '\\' if i < chars.len() => {
                literal(&mut out, chars[i]);
                i += 1;
            }
            c => literal(&mut out, c),
        }
    }
    out.push('$');
    Regex::new(&out).ok()
}

/// Writes the set whose `[` is before `i` and returns where the pattern goes on.
fn class_to_regex(chars: &[char], mut i: usize, out: &mut String) -> Option<usize> {
    out.push('[');
    if matches!(chars.get(i), Some('!' | '^')) {
        out.push_str("^/");
        i += 1;
    }
    let first = i;
    loop {
        let c = *chars.get(i)?;
        i += 1;
        match c {
            ']' if i - 1 > first => break,
            // A named class such as `[:digit:]`
            '[' if chars.get(i) == Some(&':') => {
                let end = (i + 1..chars.len()).find(|&e| chars[e] == ']')?;
                out.extend(&chars[i - 1..=end]);
                i = end + 1;
            }
            '\\' => {
                out.extend(['\\', '\\']);
            }
            '[' | ']' | '&' | '~' | '^' => out.extend(['\\', c]),
            _ => out.push(c),
        }
    }
    out.push(']');
    Some(i)
}

pub fn parse_gitignore_rule(raw_line: &str) -> Option<GlobRule> {
    let mut line = raw_line.trim_end_matches(&['\r', '\n'][..]);
    // Spaces at the end count only after a backslash
    while line.ends_with(' ') && !line.ends_with("\\ ") {
        line = &line[..line.len() - 1];
    }
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let (negated, rest) = if let Some(s) = line.strip_prefix('!') {
        (true, s)
    } else {
        (false, line)
    };
    let (dir_only, rest) = if let Some(s) = rest.strip_suffix('/') {
        (true, s)
    } else {
        (false, rest)
    };
    let (anchored, pat) = if let Some(s) = rest.strip_prefix('/') {
        (true, s)
    } else {
        (rest.contains('/'), rest)
    };
    if pat.is_empty() {
        return None;
    }
    let re = glob_to_regex(pat, anchored)?;
    Some(GlobRule {
        negated,
        dir_only,
        re,
    })
}

/// A rule and the directory its .gitignore is in, without a slash at the end.
pub type Scoped = (String, GlobRule);

pub fn load_gitignore(dir: &str) -> Vec<Scoped> {
    let scope = dir.trim_end_matches('/');
    let Ok(text) = fs::read_to_string(format!("{scope}/.gitignore")) else {
        return Vec::new();
    };
    text.lines()
        .filter_map(parse_gitignore_rule)
        .map(|rule| (scope.to_string(), rule))
        .collect()
}

/// What the rules say of a path: Some(true) that it is left out, Some(false) that a `!` rule takes
/// it back, and None that none holds it.
pub fn is_ignored(rules: &[Scoped], abs_path: &str, is_dir: bool) -> Option<bool> {
    let mut ignored = None;
    for (scope, rule) in rules {
        if rule.dir_only && !is_dir {
            continue;
        }
        let Some(target) = abs_path.strip_prefix(scope.as_str()).and_then(|s| s.strip_prefix('/')) else {
            continue;
        };
        if rule.re.is_match(target) {
            ignored = Some(!rule.negated);
        }
    }
    ignored
}

/// The rules of the folders above `abs`, up to the one that holds `.git`: none outside a
/// repository, or when `abs` is the top of one.
fn parent_rules(abs: &str) -> Vec<Scoped> {
    let holds_git = |dir: &str| fs::metadata(format!("{}/.git", dir.trim_end_matches('/'))).is_ok();
    let mut dirs = Vec::new();
    let mut dir = abs;
    while !holds_git(dir) {
        if dir == "/" {
            return Vec::new();
        }
        dir = match dir.rsplit_once('/') {
            Some(("", _)) | None => "/",
            Some((parent, _)) => parent,
        };
        dirs.push(dir);
    }
    dirs.into_iter().rev().flat_map(load_gitignore).collect()
}

/// What the `-g` globs say about an entry: the last that matches wins, and `!` leaves it out.
/// They overrule the .gitignore files and hidden names. With a glob that takes files in, a file
/// that none matches is left out, while a folder that none matches goes by the other rules.
fn overridden(globs: &[GlobRule], target: &str, is_dir: bool) -> Option<bool> {
    let hit = globs.iter().rev().find(|g| (is_dir || !g.dir_only) && g.re.is_match(target));
    match hit {
        Some(glob) => Some(!glob.negated),
        None if !is_dir && globs.iter().any(|g| !g.negated) => Some(false),
        None => None,
    }
}

/// `p` as an absolute path without `.` and `..`, seen from `cwd`.
pub fn resolve_path(cwd: &str, p: &str) -> String {
    let joined = if p.starts_with('/') { p.to_string() } else { format!("{cwd}/{p}") };
    let mut parts: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    format!("/{}", parts.join("/"))
}

pub struct WalkOptions {
    pub hidden: bool,
    pub no_ignore: bool,
    /// Leave the .gitignore files above the searched folder unread.
    pub no_ignore_parent: bool,
    /// Go where symbolic links lead.
    pub follow: bool,
    pub max_depth: Option<usize>,
    /// `-g` patterns, read as .gitignore rules: here a plain one takes in and `!` leaves out.
    pub globs: Vec<GlobRule>,
    /// `-t` and `-T` in the order given: whether it leaves out, and the file names of the type.
    pub types: Vec<(bool, Vec<Regex>)>,
}

#[allow(dead_code)]
pub struct WalkEntry {
    pub abs_path: String,
    pub display_path: String,
    pub rel_path: String,
    pub is_dir: bool,
    /// A symbolic link that is not followed, or one that leads nowhere.
    pub is_link: bool,
    /// A link back to a folder it is in, shown as given here; it is not entered.
    pub loop_to: Option<String>,
}

/// What `-t` and `-T` say about a file: the last that holds its name wins, and with a `-t` a file
/// of no named type is left out. They take hidden names in, but not ignored ones.
fn typed(types: &[(bool, Vec<Regex>)], name: &str) -> Option<bool> {
    match types.iter().rev().find(|(_, names)| names.iter().any(|re| re.is_match(name))) {
        Some((not, _)) => Some(!not),
        None if types.iter().any(|(not, _)| !not) => Some(false),
        None => None,
    }
}

/// Where the link at `path` leads, through any links after it.
fn destination(path: &str) -> String {
    let mut at = path.to_string();
    // As many as the system follows before it calls it a loop
    for _ in 0..40 {
        let Ok(to) = fs::read_link(&at) else { break };
        let above = resolve_path(&at, "..");
        at = resolve_path(&above, &to.to_string_lossy());
    }
    at
}

/// What a search of `abs`, written `shown` by the caller, reads. A file that is named is read
/// whatever the rules say. The globs see the paths as shown, from `cwd`.
pub fn walk(abs: &str, shown: &str, cwd: &str, opts: &WalkOptions) -> Vec<WalkEntry> {
    let mut out = Vec::new();
    let Ok(md) = fs::metadata(abs) else {
        return out;
    };
    if !md.is_dir() {
        let name = Path::new(abs)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(shown)
            .to_string();
        out.push(WalkEntry {
            abs_path: abs.to_string(),
            display_path: shown.to_string(),
            rel_path: name,
            is_dir: false,
            is_link: false,
            loop_to: None,
        });
        return out;
    }
    let prefix = if shown == "." {
        String::new()
    } else if shown.ends_with('/') {
        format!("{}/", shown.trim_end_matches('/'))
    } else {
        format!("{shown}/")
    };
    let rules = if opts.no_ignore || opts.no_ignore_parent { Vec::new() } else { parent_rules(abs) };
    let top = if matches!(prefix.as_str(), "" | "./") { "./".to_string() } else { prefix.trim_end_matches('/').to_string() };
    let mut walk = Walk { prefix, cwd: cwd.trim_end_matches('/'), opts, above: vec![(destination(abs), top)] };
    walk.dir(abs.trim_end_matches('/'), "", 1, &rules, &mut out);
    out
}

struct Walk<'a> {
    /// What each path below the root is shown after.
    prefix: String,
    cwd: &'a str,
    opts: &'a WalkOptions,
    /// The folders the walk is in: where each really is, and as it is shown.
    above: Vec<(String, String)>,
}

impl Walk<'_> {
    fn dir(&mut self, abs_dir: &str, rel_dir: &str, depth: usize, above: &[Scoped], out: &mut Vec<WalkEntry>) {
        let opts = self.opts;
        if opts.max_depth.is_some_and(|max| depth > max) {
            return;
        }
        let Ok(rd) = fs::read_dir(if abs_dir.is_empty() { "/" } else { abs_dir }) else {
            return;
        };
        let mut names: Vec<String> = rd
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        names.sort();

        let mut rules = Vec::new();
        if !opts.no_ignore {
            // A repository inside another does not take the outer one's rules
            if !names.iter().any(|name| name == ".git") {
                rules.extend_from_slice(above);
            }
            if names.iter().any(|name| name == ".gitignore") {
                rules.extend(load_gitignore(abs_dir));
            }
        }

        // What can take a hidden name in: a glob, a type, or a `!` rule
        let takes = opts.globs.iter().any(|g| !g.negated)
            || opts.types.iter().any(|(not, _)| !not)
            || rules.iter().any(|(_, rule)| rule.negated);
        for name in names {
            let hidden = !opts.hidden && name.starts_with('.');
            if hidden && !takes {
                continue;
            }
            let child_abs = format!("{abs_dir}/{name}");
            let child_rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            let Ok(mut md) = fs::symlink_metadata(&child_abs) else {
                continue;
            };
            let linked = md.is_symlink();
            let mut is_link = linked;
            if linked && opts.follow {
                if let Ok(target) = fs::metadata(&child_abs) {
                    md = target;
                    is_link = false;
                }
            }
            let is_dir = md.is_dir();
            // Only one that is named is read of FIFOs and the like, for which a read may wait for ever
            if !(is_dir || md.is_file() || md.is_symlink()) { continue; }
            let display = format!("{}{child_rel}", self.prefix);
            let target = display.strip_prefix("./").unwrap_or(&display);
            let target = target
                .strip_prefix(self.cwd)
                .and_then(|s| s.strip_prefix('/'))
                .unwrap_or(target);
            match overridden(&opts.globs, target, is_dir) {
                Some(true) => {}
                Some(false) => continue,
                None => {
                    let ruled = is_ignored(&rules, &child_abs, is_dir);
                    if ruled == Some(true) {
                        continue;
                    }
                    match (!is_dir).then(|| typed(&opts.types, &name)).flatten() {
                        Some(true) => {}
                        Some(false) => continue,
                        None if hidden && ruled.is_none() => continue,
                        None => {}
                    }
                }
            }
            let mut real = String::new();
            let mut loop_to = None;
            if is_dir {
                let parent = &self.above[self.above.len() - 1].0;
                real = if linked { destination(&child_abs) } else { format!("{}/{name}", parent.trim_end_matches('/')) };
                if linked {
                    let holds = |dir: &str| dir == real || dir.starts_with(&format!("{}/", real.trim_end_matches('/')));
                    loop_to = self.above.iter().find(|(dir, _)| holds(dir)).map(|(_, shown)| shown.clone());
                }
            }
            let enter = is_dir && loop_to.is_none();
            out.push(WalkEntry {
                abs_path: child_abs.clone(),
                display_path: display.clone(),
                rel_path: child_rel.clone(),
                is_dir,
                is_link,
                loop_to,
            });
            if enter {
                self.above.push((real, display));
                self.dir(&child_abs, &child_rel, depth + 1, &rules, out);
                self.above.pop();
            }
        }
    }
}
