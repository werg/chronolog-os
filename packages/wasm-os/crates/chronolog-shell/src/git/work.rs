//! Commands on the index, the working tree and the refs.

use super::diff::{self, Change, Format};
use super::repo::{self, clean_message, config_key, norm_abs, same, signature, Context, Entry, Paths, Repo, RepoMeta, Tree};
use super::{history, note, out, parse, worktree, Fail, Io, Res};
use std::collections::{BTreeMap, BTreeSet};
use crate::files as fs;
use std::io::Write;
use std::path::Path;

fn short(sha: &str) -> &str {
    &sha[..7.min(sha.len())]
}

pub fn init(io: &mut Io, args: &[String]) -> Res {
    let o = parse("init", "q|quiet b|initial-branch=", args)?;
    let target = o.all().first().map_or_else(|| io.ctx.cwd.clone(), |d| norm_abs(&io.ctx.cwd, d));
    fs::create_dir_all(&target).map_err(|e| Fail::fatal(format!("cannot mkdir {target}: {e}")))?;
    let top = target.trim_end_matches('/');
    let existing = repo::git_dirs(&target).map(|dirs| dirs.0);
    if existing.is_none() {
        let configured = Repo::create(&target, io.ctx.clone(), RepoMeta::new("main")).config("init.defaultBranch");
        let branch = o.value("initial-branch").map(str::to_string).or(configured).unwrap_or_else(|| "main".into());
        check_ref_name(&branch)?;
        Repo::create(&target, io.ctx.clone(), RepoMeta::new(&branch)).save()?;
    } else if let Some(branch) = o.value("initial-branch") {
        note!(io, "warning: re-init: ignored --initial-branch={branch}");
    }
    if !o.has("quiet") {
        match existing {
            Some(git_dir) => out!(io, "Reinitialized existing Git repository in {git_dir}/"),
            None => out!(io, "Initialized empty Git repository in {top}/.git/"),
        }
    }
    Ok(())
}

pub fn config(io: &mut Io, args: &[String]) -> Res {
    let o = parse("config", "global local get get-all unset add l|list", args)?;
    let mut words = o.all();
    let global = o.has("global");
    // `git config get key` and friends are the newer spelling
    let verb = words.first().filter(|w| matches!(w.as_str(), "get" | "set" | "unset" | "list")).cloned();
    if verb.is_some() { words.remove(0); }
    let list = o.has("list") || verb.as_deref() == Some("list");
    let unset = o.has("unset") || verb.as_deref() == Some("unset");
    let reading = !list && !unset && (words.len() == 1 || o.has("get") || o.has("get-all") || verb.as_deref() == Some("get"));
    let writing = !list && !reading;
    let mut repo = match io.ctx.repo() {
        Ok(repo) => Some(repo),
        Err(e) if o.has("local") || (writing && !global) => return Err(e),
        Err(_) => None,
    };
    let local: Vec<(String, String)> = repo.as_ref().map(|r| r.meta.config.clone().into_iter().collect()).unwrap_or_default();
    let visible: Vec<(String, String)> = match (global, o.has("local")) {
        (true, _) => io.ctx.global_config(),
        (_, true) => local,
        _ => io.ctx.global_config().into_iter().chain(local).chain(io.ctx.overrides.clone()).collect(),
    };
    if list {
        for (k, v) in visible { out!(io, "{}={v}", config_key(&k)); }
        return Ok(());
    }
    let Some(key) = words.first().cloned() else {
        return Err(Fail::usage("usage: git config [--global] <name> [<value>]"));
    };
    let wanted = config_key(&key);
    if reading {
        let found: Vec<&String> = visible.iter().filter(|(k, _)| config_key(k) == wanted).map(|(_, v)| v).collect();
        let Some(last) = found.last() else { return Err(Fail::silent(1)) };
        if o.has("get-all") {
            for v in &found { out!(io, "{v}"); }
        } else {
            out!(io, "{last}");
        }
        return Ok(());
    }
    if !key.contains('.') {
        return Err(Fail::new(2, format!("error: key does not contain a section: {key}")));
    }
    if words.len() > 2 {
        return Err(Fail::usage("too many arguments"));
    }
    let value = if unset { None } else { Some(words.get(1).cloned().ok_or_else(|| Fail::usage("missing value"))?) };
    if global {
        let mut entries = io.ctx.global_config();
        let had = entries.iter().any(|(k, _)| config_key(k) == wanted);
        if !o.has("add") { entries.retain(|(k, _)| config_key(k) != wanted); }
        match value {
            Some(v) => entries.push((key, v)),
            None if !had => return Err(Fail::silent(5)),
            None => {}
        }
        return io.ctx.write_global_config(&entries);
    }
    let repo = repo.as_mut().ok_or_else(|| Fail::fatal("not in a git directory"))?;
    let had = repo.meta.config.keys().any(|k| config_key(k) == wanted);
    repo.meta.config.retain(|k, _| config_key(k) != wanted);
    match value {
        Some(v) => { repo.meta.config.insert(wanted, v); }
        None if !had => return Err(Fail::silent(5)),
        None => {}
    }
    repo.save()
}

// --- Status ------------------------------------------------------------------------------------

pub struct Status {
    pub staged: Vec<Change>,
    pub unstaged: Vec<Change>,
    /// Path and the two letters that say what each side did.
    pub unmerged: Vec<(String, &'static str)>,
    pub untracked: Vec<String>,
    pub ignored: Vec<String>,
}

pub fn status(repo: &Repo, collapse: bool, paths: &Paths) -> Result<Status, Fail> {
    let head = repo.head_tree()?;
    let keep = |p: &str| paths.matches(p) && !repo.meta.unmerged.contains_key(p);
    let staged = diff::between(repo, &head, &repo.meta.index, &keep)?;
    let unstaged = diff::against_work(repo, &repo.meta.index, &keep)?;
    let unmerged = repo.meta.unmerged.iter().filter(|(p, _)| paths.matches(p)).map(|(p, [base, ours, theirs])| {
        let code = match (base.is_some(), ours.is_some(), theirs.is_some()) {
            (false, true, true) => "AA",
            (true, true, false) => "UD",
            (true, false, true) => "DU",
            (false, true, false) => "AU",
            (false, false, true) => "UA",
            (true, false, false) => "DD",
            _ => "UU",
        };
        (p.clone(), code)
    }).collect();
    let (mut untracked, mut ignored) = repo.untracked(collapse);
    let under = |p: &String| paths.matches(p.trim_end_matches('/'));
    untracked.retain(under);
    ignored.retain(under);
    Ok(Status { staged, unstaged, unmerged, untracked, ignored })
}

/// The remote branch that a branch follows, and how far the two are apart.
fn upstream(repo: &Repo, branch: &str) -> Option<(String, usize, usize)> {
    let remote = repo.config(&format!("branch.{branch}.remote"))?;
    let merge = repo.config(&format!("branch.{branch}.merge"))?;
    let name = format!("{remote}/{}", merge.strip_prefix("refs/heads/").unwrap_or(&merge));
    let theirs = repo.meta.branches.get(&format!("refs/remotes/{name}"))?;
    let ours = repo.head()?;
    let (ahead, behind) = history::ahead_behind(repo, &ours, theirs);
    Some((name, ahead, behind))
}

pub fn status_command(io: &mut Io, args: &[String]) -> Res {
    let o = parse("status", "s|short porcelain=? long b|branch u|untracked-files=? ignored", args)?;
    let repo = io.ctx.repo()?;
    if o.value("porcelain").is_some_and(|v| v != "v1" && v != "1") {
        return Err(Fail::usage("only --porcelain=v1 is supported"));
    }
    let untracked = o.value("untracked-files").unwrap_or(if o.has("untracked-files") { "all" } else { "normal" });
    let mut s = status(&repo, untracked != "all", &repo.paths(&o.all())?)?;
    if untracked == "no" { s.untracked.clear(); }
    if !o.has("ignored") { s.ignored.clear(); }
    let porcelain = o.has("porcelain");
    if !(o.has("short") || porcelain) {
        long_status(&repo, &s, o.value("untracked-files") == Some("no"), io.out);
        return Ok(());
    }
    let shown = |p: &str| {
        let p = if porcelain { p.to_string() } else { repo.shown(p) };
        let quoted = diff::quote(&p);
        if quoted == p && p.contains(' ') { format!("\"{p}\"") } else { quoted }
    };
    if o.has("branch") {
        match repo.branch() {
            None => out!(io, "## HEAD (no branch)"),
            Some(b) if repo.head().is_none() => out!(io, "## No commits yet on {b}"),
            Some(b) => {
                let tail = upstream(&repo, &b).map_or_else(String::new, |(name, ahead, behind)| {
                    let apart = match (ahead, behind) {
                        (0, 0) => String::new(),
                        (a, 0) => format!(" [ahead {a}]"),
                        (0, b) => format!(" [behind {b}]"),
                        (a, b) => format!(" [ahead {a}, behind {b}]"),
                    };
                    format!("...{name}{apart}")
                });
                out!(io, "## {b}{tail}");
            }
        }
    }
    let mut rows: BTreeMap<String, (char, char, Option<String>)> = BTreeMap::new();
    for c in &s.staged {
        let row = rows.entry(c.path.clone()).or_insert((' ', ' ', None));
        row.0 = c.status;
        if c.status == 'R' { row.2 = Some(c.old_path.clone()); }
    }
    for c in &s.unstaged { rows.entry(c.path.clone()).or_insert((' ', ' ', None)).1 = c.status; }
    for (p, code) in &s.unmerged {
        let mut letters = code.chars();
        rows.insert(p.clone(), (letters.next().unwrap_or('U'), letters.next().unwrap_or('U'), None));
    }
    for (path, (x, y, from)) in rows {
        match from {
            Some(from) => out!(io, "{x}{y} {} -> {}", shown(&from), shown(&path)),
            None => out!(io, "{x}{y} {}", shown(&path)),
        }
    }
    for p in &s.untracked { out!(io, "?? {}", shown(p)); }
    for p in &s.ignored { out!(io, "!! {}", shown(p)); }
    Ok(())
}

pub fn long_status(repo: &Repo, s: &Status, hidden: bool, out: &mut Vec<u8>) {
    let shown = |p: &str| diff::quote(&repo.shown(p));
    let op = &repo.meta.op;
    let kind = op["kind"].as_str().unwrap_or("");
    let at = |key: &str| short(op[key].as_str().unwrap_or("")).to_string();
    if kind == "rebase" {
        let _ = writeln!(out, "interactive rebase in progress; onto {}", at("onto"));
        let list = |key: &str| -> Vec<String> {
            op[key].as_array().into_iter().flatten().filter_map(|v| v.as_str()).map(|sha| {
                format!("   pick {} # {}", short(sha), repo.meta.commits.get(sha).map(|c| c.subject()).unwrap_or_default())
            }).collect()
        };
        let plural = |n: usize| if n == 1 { "" } else { "s" };
        let done = list("done");
        let _ = writeln!(out, "Last command{} done ({} command{} done):", plural(done.len()), done.len(), plural(done.len()));
        for line in &done[done.len().saturating_sub(2)..] { let _ = writeln!(out, "{line}"); }
        let todo = list("todo");
        if todo.is_empty() {
            let _ = writeln!(out, "No commands remaining.");
        } else {
            let _ = writeln!(out, "Next command{} to do ({} remaining command{}):", plural(todo.len()), todo.len(), plural(todo.len()));
            for line in todo.iter().take(2) { let _ = writeln!(out, "{line}"); }
            let _ = writeln!(out, "  (use \"git rebase --edit-todo\" to view and edit)");
        }
        let _ = writeln!(out, "You are currently rebasing branch '{}' on '{}'.", op["head_name"].as_str().unwrap_or("").trim_start_matches("refs/heads/"), at("onto"));
        let hint = if s.unmerged.is_empty() { "  (all conflicts fixed: run \"git rebase --continue\")" } else {
            "  (fix conflicts and then run \"git rebase --continue\")\n  (use \"git rebase --skip\" to skip this patch)\n  (use \"git rebase --abort\" to check out the original branch)"
        };
        let _ = writeln!(out, "{hint}\n");
    } else {
        match (repo.branch(), repo.head()) {
            (Some(b), head) => {
                let _ = writeln!(out, "On branch {b}");
                if let Some((name, ahead, behind)) = head.and_then(|_| upstream(repo, &b)) {
                    let commits = |n| if n == 1 { "commit" } else { "commits" };
                    let _ = match (ahead, behind) {
                        (0, 0) => writeln!(out, "Your branch is up to date with '{name}'.\n"),
                        (a, 0) => writeln!(out, "Your branch is ahead of '{name}' by {a} {}.\n  (use \"git push\" to publish your local commits)\n", commits(a)),
                        (0, b) => writeln!(out, "Your branch is behind '{name}' by {b} {}, and can be fast-forwarded.\n  (use \"git pull\" to update your local branch)\n", commits(b)),
                        (a, b) => writeln!(out, "Your branch and '{name}' have diverged,\nand have {a} and {b} different commits each, respectively.\n  (use \"git pull\" if you want to integrate the remote branch with yours)\n"),
                    };
                }
            }
            (None, head) => { let _ = writeln!(out, "HEAD detached at {}", short(head.as_deref().unwrap_or(""))); }
        }
        if repo.head().is_none() {
            let _ = writeln!(out, "\nNo commits yet\n");
        }
        if kind == "merge" {
            let _ = writeln!(out, "{}\n", if s.unmerged.is_empty() {
                "All conflicts fixed but you are still merging.\n  (use \"git commit\" to conclude merge)"
            } else {
                "You have unmerged paths.\n  (fix conflicts and run \"git commit\")\n  (use \"git merge --abort\" to abort the merge)"
            });
        } else if kind == "cherry-pick" || kind == "revert" {
            let doing = if kind == "revert" { "reverting" } else { "cherry-picking" };
            let _ = writeln!(out, "You are currently {doing} commit {}.\n  (fix conflicts and run \"git {kind} --continue\")\n  (use \"git {kind} --skip\" to skip this patch)\n  (use \"git {kind} --abort\" to cancel the {kind} operation)\n", at("current"));
        }
    }
    let unstage = if repo.head().is_none() { "git rm --cached <file>..." } else { "git restore --staged <file>..." };
    let label = |c: &Change| match c.status { 'A' => "new file:", 'D' => "deleted:", 'R' => "renamed:", _ => "modified:" };
    let line = |out: &mut Vec<u8>, c: &Change| {
        let name = if c.status == 'R' { format!("{} -> {}", shown(&c.old_path), shown(&c.path)) } else { shown(&c.path) };
        let _ = writeln!(out, "\t{:<12}{name}", label(c));
    };
    if !s.staged.is_empty() {
        let _ = writeln!(out, "Changes to be committed:");
        if !matches!(kind, "merge" | "cherry-pick") { let _ = writeln!(out, "  (use \"{unstage}\" to unstage)"); }
        for c in &s.staged { line(out, c); }
        out.push(b'\n');
    }
    if !s.unmerged.is_empty() {
        let _ = writeln!(out, "Unmerged paths:");
        if !matches!(kind, "merge" | "cherry-pick") { let _ = writeln!(out, "  (use \"git restore --staged <file>...\" to unstage)"); }
        let gone = s.unmerged.iter().any(|u| u.1.contains('D'));
        let _ = writeln!(out, "  (use \"git {} <file>...\" {} mark resolution)", if gone { "add/rm" } else { "add" }, if gone { "as appropriate to" } else { "to" });
        for (p, code) in &s.unmerged {
            let what = match *code {
                "AA" => "both added:",
                "UD" => "deleted by them:",
                "DU" => "deleted by us:",
                "AU" => "added by us:",
                "UA" => "added by them:",
                "DD" => "both deleted:",
                _ => "both modified:",
            };
            let _ = writeln!(out, "\t{what:<17}{}", shown(p));
        }
        out.push(b'\n');
    }
    if !s.unstaged.is_empty() {
        let gone = s.unstaged.iter().any(|c| c.status == 'D');
        let _ = writeln!(out, "Changes not staged for commit:\n  (use \"git {} <file>...\" to update what will be committed)", if gone { "add/rm" } else { "add" });
        let _ = writeln!(out, "  (use \"git restore <file>...\" to discard changes in working directory)");
        for c in &s.unstaged { line(out, c); }
        out.push(b'\n');
    }
    if !s.untracked.is_empty() {
        let _ = writeln!(out, "Untracked files:\n  (use \"git add <file>...\" to include in what will be committed)");
        for p in &s.untracked { let _ = writeln!(out, "\t{}", shown(p)); }
        out.push(b'\n');
    }
    if !s.ignored.is_empty() {
        let _ = writeln!(out, "Ignored files:\n  (use \"git add -f <file>...\" to include in what will be committed)");
        for p in &s.ignored { let _ = writeln!(out, "\t{}", shown(p)); }
        out.push(b'\n');
    }
    if hidden {
        let _ = writeln!(out, "Untracked files not listed (use -u option to show untracked files)");
    }
    if s.staged.is_empty() {
        let last = if !s.unstaged.is_empty() || !s.unmerged.is_empty() {
            "no changes added to commit (use \"git add\" and/or \"git commit -a\")"
        } else if !s.untracked.is_empty() {
            "nothing added to commit but untracked files present (use \"git add\" to track)"
        } else if repo.head().is_none() {
            "nothing to commit (create/copy files and use \"git add\" to track)"
        } else {
            "nothing to commit, working tree clean"
        };
        if !(hidden && s.unstaged.is_empty() && s.unmerged.is_empty()) {
            let _ = writeln!(out, "{last}");
        }
    }
}

// --- Index -------------------------------------------------------------------------------------

/// Record the working tree's file at `rel`, or its absence, in the index.
pub fn stage(repo: &mut Repo, rel: &str) -> Res {
    match repo.work_file(rel)? {
        Some((mode, bytes)) => {
            let entry = repo.write_blob(&bytes, &mode)?;
            repo.meta.index.insert(rel.to_string(), entry);
        }
        None => { repo.meta.index.remove(rel); }
    }
    repo.meta.unmerged.remove(rel);
    Ok(())
}

pub fn add(io: &mut Io, args: &[String]) -> Res {
    let o = parse("add", "A|all u|update f|force n|dry-run v|verbose", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let everything = o.has("all") || o.has("update");
    if words.is_empty() && !everything {
        note!(io, "Nothing specified, nothing added.\nhint: Maybe you wanted to say 'git add .'?");
        return Ok(());
    }
    let paths = repo.paths(&words)?;
    let tracked: BTreeSet<String> = super::set_of(repo.meta.index.keys().chain(repo.meta.unmerged.keys()).cloned());
    let (untracked, ignored) = repo.untracked(false);
    let mut chosen: BTreeSet<String> = super::set_of(tracked.iter().filter(|p| paths.matches(p)).cloned());
    if !o.has("update") {
        chosen.extend(untracked.iter().filter(|p| paths.matches(p)).cloned());
    }
    let mut refused = Vec::new();
    for (raw, rel) in words.iter().map(|w| Ok::<_, Fail>((w, repo.rel(w)?))).collect::<Result<Vec<_>, _>>()? {
        let full = if rel.is_empty() { repo.root.clone() } else { repo.full(&rel) };
        let one = repo.paths(std::slice::from_ref(raw))?;
        let exists = Path::new(&full).exists();
        if !exists && !tracked.iter().any(|p| one.matches(p)) && !chosen.iter().any(|p| one.matches(p)) {
            return Err(Fail::fatal(format!("pathspec '{raw}' did not match any files")));
        }
        let left_out = ignored.iter().find(|i| {
            let i = i.trim_end_matches('/');
            rel == i || rel.starts_with(&format!("{i}/"))
        });
        if let Some(i) = left_out.filter(|_| !tracked.contains(&rel)) {
            if o.has("force") {
                if Path::new(&full).is_dir() {
                    collect(&repo, &rel, &mut chosen);
                } else {
                    chosen.insert(rel.clone());
                }
            } else {
                refused.push(i.trim_end_matches('/').to_string());
            }
        } else if o.has("force") {
            for i in ignored.iter().filter(|i| one.matches(i.trim_end_matches('/'))) {
                match i.strip_suffix('/') {
                    Some(dir) => collect(&repo, dir, &mut chosen),
                    None => { chosen.insert(i.clone()); }
                }
            }
        }
    }
    for rel in chosen {
        let before = repo.meta.index.get(&rel).cloned();
        let file = repo.work_file(&rel)?;
        let changed = repo.meta.unmerged.contains_key(&rel) || match (&before, &file) {
            (Some(e), Some((mode, bytes))) => e.mode != *mode || e.sha != repo::git_object_sha("blob", bytes),
            (None, None) => false,
            _ => true,
        };
        if !changed { continue; }
        if o.has("dry-run") || o.has("verbose") {
            out!(io, "{} '{rel}'", if file.is_some() { "add" } else { "remove" });
        }
        if !o.has("dry-run") { stage(&mut repo, &rel)?; }
    }
    repo.save()?;
    if !refused.is_empty() {
        return Err(Fail::new(1, format!("The following paths are ignored by one of your .gitignore files:\n{}\nhint: Use -f if you really want to add them.", refused.join("\n"))));
    }
    Ok(())
}

/// Every file under a folder.
fn collect(repo: &Repo, dir: &str, out: &mut BTreeSet<String>) {
    let full = if dir.is_empty() { repo.root.clone() } else { repo.full(dir) };
    let Ok(entries) = fs::read_dir(full) else { return };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
        if name == ".git" { continue; }
        let rel = if dir.is_empty() { name } else { format!("{dir}/{name}") };
        if fs::metadata(repo.full(&rel)).is_ok_and(|m| m.is_dir()) {
            collect(repo, &rel, out);
        } else {
            out.insert(rel);
        }
    }
}

pub fn rm(io: &mut Io, args: &[String]) -> Res {
    let o = parse("rm", "r f|force q|quiet cached n|dry-run", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    if words.is_empty() {
        return Err(Fail::fatal("No pathspec was given. Which files should I remove?"));
    }
    let head = repo.head_tree()?;
    let mut chosen = BTreeSet::new();
    for raw in &words {
        let one = repo.paths(std::slice::from_ref(raw))?;
        let rel = repo.rel(raw)?;
        let hits: Vec<String> = repo.meta.index.keys().filter(|p| one.matches(p)).cloned().collect();
        if hits.is_empty() {
            return Err(Fail::fatal(format!("pathspec '{raw}' did not match any files")));
        }
        if !o.has("r") && !repo.meta.index.contains_key(&rel) && hits.iter().any(|h| h.starts_with(&format!("{rel}/")) || rel.is_empty()) {
            return Err(Fail::fatal(format!("not removing '{raw}' recursively without -r")));
        }
        chosen.extend(hits);
    }
    if !o.has("force") {
        let (mut staged, mut local, mut both) = (Vec::new(), Vec::new(), Vec::new());
        for rel in &chosen {
            let entry = &repo.meta.index[rel];
            let index_differs = !same(head.get(rel), Some(entry));
            let work_differs = repo.work_file(rel)?.is_some() && !repo.work_is(rel, entry)?;
            match (index_differs, work_differs) {
                (true, true) => both.push(rel.clone()),
                (true, false) if !o.has("cached") => staged.push(rel.clone()),
                (false, true) if !o.has("cached") => local.push(rel.clone()),
                _ => {}
            }
        }
        let mut message = Vec::new();
        for (files, what, advice) in [
            (both, "staged content different from both the\nfile and the HEAD:", "(use -f to force removal)"),
            (staged, "changes staged in the index:", "(use --cached to keep the file, or -f to force removal)"),
            (local, "local modifications:", "(use --cached to keep the file, or -f to force removal)"),
        ] {
            if files.is_empty() { continue; }
            let subject = if files.len() == 1 { "file has" } else { "files have" };
            message.push(format!("error: the following {subject} {what}\n{}{advice}", files.iter().map(|f| format!("    {f}\n")).collect::<String>()));
        }
        if !message.is_empty() {
            return Err(Fail::new(1, message.join("\n")));
        }
    }
    for rel in &chosen {
        if !o.has("quiet") { out!(io, "rm '{rel}'"); }
        if o.has("dry-run") { continue; }
        repo.meta.index.remove(rel);
        repo.meta.unmerged.remove(rel);
        if !o.has("cached") { repo.remove_file(rel); }
    }
    repo.save()
}

pub fn mv(io: &mut Io, args: &[String]) -> Res {
    let o = parse("mv", "f|force n|dry-run v|verbose k", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let Some((target, sources)) = words.split_last().filter(|(_, s)| !s.is_empty()) else {
        return Err(Fail::usage("usage: git mv [<options>] <source>... <destination>"));
    };
    let into = repo.rel(target)?;
    let into_dir = into.is_empty() || Path::new(&repo.full(&into)).is_dir();
    if sources.len() > 1 && !into_dir {
        return Err(Fail::fatal(format!("destination '{target}' is not a directory")));
    }
    for source in sources {
        let from = repo.rel(source)?;
        let name = from.rsplit('/').next().unwrap_or(&from);
        let to = if !into_dir { into.clone() } else if into.is_empty() { name.to_string() } else { format!("{into}/{name}") };
        let bad = |what: &str| Fail::fatal(format!("{what}, source={from}, destination={to}"));
        let exists = Path::new(&repo.full(&from)).exists();
        let under = format!("{from}/");
        let files: Vec<(String, Entry)> = repo.meta.index.iter()
            .filter(|(p, _)| **p == from || p.starts_with(&under))
            .map(|(p, e)| (p.clone(), e.clone()))
            .collect();
        if !exists { return Err(bad("bad source")); }
        if files.is_empty() { return Err(bad("not under version control")); }
        if Path::new(&repo.full(&to)).exists() && !o.has("force") { return Err(bad("destination exists")); }
        if o.has("dry-run") || o.has("verbose") { out!(io, "Renaming {from} to {to}"); }
        if o.has("dry-run") { continue; }
        if let Some((parent, _)) = to.rsplit_once('/') {
            if !Path::new(&repo.full(parent)).is_dir() { return Err(bad("destination directory does not exist")); }
        }
        fs::rename(repo.full(&from), repo.full(&to)).map_err(|e| Fail::fatal(format!("renaming '{from}' failed: {e}")))?;
        for (path, entry) in files {
            repo.meta.index.remove(&path);
            repo.meta.index.insert(format!("{to}{}", &path[from.len()..]), entry);
        }
    }
    repo.save()
}

// --- Commit ------------------------------------------------------------------------------------

/// `[main abc1234] subject` and what changed.
pub fn commit_report(repo: &Repo, sha: &str, amended: bool, io: &mut Io) -> Res {
    let commit = repo.commit(sha)?;
    let branch = repo.branch().unwrap_or_else(|| "detached HEAD".into());
    let root = if commit.parents.is_empty() && !amended { " (root-commit)" } else { "" };
    out!(io, "[{branch}{root} {}] {}", short(sha), commit.subject());
    let (author, committer) = (signature(&commit.author), signature(&commit.committer()));
    if author.name != committer.name || author.email != committer.email {
        out!(io, " Author: {} <{}>", author.name, author.email);
    }
    if amended || author.at != committer.at {
        out!(io, " Date: {}", history::date(&author, "default"));
    }
    if commit.parents.len() > 1 {
        return Ok(());
    }
    let before = match commit.parents.first() {
        Some(p) => repo.tree(p)?,
        None => Default::default(),
    };
    let changes = diff::between(repo, &before, &*repo.tree(sha)?, &|_| true)?;
    diff::shortstat(&changes, io.out);
    diff::summary(&changes, io.out);
    Ok(())
}

pub fn commit(io: &mut Io, args: &[String]) -> Res {
    let o = parse("commit", "m|message= F|file= a|all amend no-edit q|quiet allow-empty allow-empty-message author= date= s|signoff n|no-verify no-gpg-sign reset-author", args)?;
    let mut repo = io.ctx.repo()?;
    if !o.all().is_empty() {
        return Err(Fail::usage("committing only some paths is not supported; use git add, then git commit"));
    }
    if o.has("all") {
        // A conflicted file that is still here is taken as resolved
        let tracked: Vec<String> = repo.meta.index.keys().chain(repo.meta.unmerged.keys()).cloned().collect();
        for rel in tracked {
            let same = repo.meta.index.get(&rel).is_some_and(|e| repo.work_is(&rel, e).unwrap_or(false));
            if !same || repo.meta.unmerged.contains_key(&rel) { stage(&mut repo, &rel)?; }
        }
    }
    if !repo.meta.unmerged.is_empty() {
        for p in repo.meta.unmerged.keys() { out!(io, "U\t{p}"); }
        return Err(Fail::new(128, "error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use 'git add/rm <file>'\nhint: as appropriate to mark resolution and make a commit.\nfatal: Exiting because of an unresolved conflict."));
    }
    let op = repo.meta.op.clone();
    let kind = op["kind"].as_str().unwrap_or("");
    let amend = o.has("amend");
    let head = repo.head();
    let previous = match &head {
        Some(sha) if amend => Some(repo.commit(sha)?.clone()),
        None if amend => return Err(Fail::fatal("You have nothing to amend.")),
        _ => None,
    };
    if amend && kind == "merge" {
        return Err(Fail::fatal("You are in the middle of a merge -- cannot amend."));
    }
    let given = o.values("message");
    let mut message = if !given.is_empty() {
        given.join("\n\n")
    } else if let Some(path) = o.value("file") {
        if path == "-" {
            String::from_utf8_lossy(io.stdin).into_owned()
        } else {
            fs::read_to_string(norm_abs(&io.ctx.cwd, path)).map_err(|e| Fail::fatal(format!("could not read log file '{path}': {e}")))?
        }
    } else if let Some(previous) = &previous {
        previous.full_message()
    } else if let Some(saved) = op["message"].as_str() {
        saved.to_string()
    } else {
        return Err(Fail::new(1, "error: there is no editor here; pass the message with -m or -F\nAborting commit due to empty commit message."));
    };
    message = clean_message(&message);
    if message.is_empty() && !o.has("allow-empty-message") {
        return Err(Fail::new(1, "Aborting commit due to empty commit message."));
    }
    let parents: Vec<String> = match &previous {
        Some(p) => p.parents.clone(),
        None => head.iter().cloned()
            .chain(op["current"].as_str().filter(|_| kind == "merge").map(str::to_string))
            .collect(),
    };
    let base = match parents.first() {
        Some(p) => repo.tree(p)?,
        None => Default::default(),
    };
    let unchanged = base.len() == repo.meta.index.len() && base.iter().all(|(p, e)| same(Some(e), repo.meta.index.get(p)));
    if unchanged && !o.has("allow-empty") && parents.len() < 2 {
        let s = status(&repo, true, &Paths::all())?;
        long_status(&repo, &s, false, io.out);
        return Err(Fail::silent(1));
    }
    let committer = repo.identity("COMMITTER")?;
    let mut author = repo.identity("AUTHOR")?;
    let original = previous.as_ref().map(|p| p.author.clone())
        .or_else(|| if kind == "cherry-pick" || kind == "rebase" { op["current"].as_str().and_then(|s| repo.meta.commits.get(s)).map(|c| c.author.clone()) } else { None });
    if let Some(original) = original.filter(|_| !o.has("reset-author")) {
        author = original;
    }
    let mut who = signature(&author);
    if let Some(given) = o.value("author") {
        let parsed = signature(given);
        if parsed.email.is_empty() {
            return Err(Fail::fatal(format!("--author '{given}' is not 'Name <email>' and matches no existing author")));
        }
        (who.name, who.email) = (parsed.name, parsed.email);
    }
    if let Some(date) = o.value("date") {
        (who.at, who.zone) = repo::parse_date(date).ok_or_else(|| Fail::fatal(format!("invalid date format: {date}")))?;
    }
    author = format!("{} <{}> {} {}", who.name, who.email, who.at, who.zone);
    if o.has("signoff") {
        let by = signature(&committer);
        let line = format!("Signed-off-by: {} <{}>", by.name, by.email);
        if !message.contains(&line) {
            let gap = if message.trim_end().lines().last().is_some_and(|l| l.starts_with("Signed-off-by: ")) { "" } else { "\n" };
            message = format!("{message}{gap}{line}\n");
        }
    }
    let files = repo.meta.index.clone();
    let initial = parents.is_empty();
    let merging = parents.len() > 1;
    let sha = repo.write_commit(&files, parents, author, committer, &message)?;
    let how = if amend { " (amend)" } else if initial { " (initial)" } else if merging { " (merge)" } else if kind == "cherry-pick" { " (cherry-pick)" } else { "" };
    let subject = repo.commit(&sha)?.subject();
    repo.set_head(&sha, &format!("commit{how}: {subject}"));
    // A sequence with more to do goes on at `--continue`
    if matches!(kind, "merge" | "cherry-pick" | "revert") && op["todo"].as_array().is_none_or(|t| t.is_empty()) {
        repo.meta.op = serde_json::Value::Null;
    }
    repo.save()?;
    if !o.has("quiet") {
        commit_report(&repo, &sha, amend || kind == "cherry-pick", io)?;
    }
    Ok(())
}

// --- Diff --------------------------------------------------------------------------------------

pub const DIFF_OPTIONS: &str = "p|patch u|patch U|unified= stat numstat shortstat name-only name-status summary no-color color=? no-ext-diff M|find-renames=?";

pub fn diff_command(io: &mut Io, args: &[String]) -> Res {
    let o = parse("diff", "p|patch u|patch U|unified= stat numstat shortstat name-only name-status summary no-color color=? no-ext-diff M|find-renames=? cached staged exit-code q|quiet R", args)?;
    let repo = io.ctx.repo()?;
    let mut revs = Vec::new();
    let mut words = o.paths.clone();
    for arg in &o.args {
        // Before `--`, what names a commit is one and what names a file is a path
        let range = arg.contains("..") && !arg.starts_with("..") && !arg.contains('/') || arg.split("..").all(|s| s.is_empty() || repo.resolve(s).is_some()) && arg.contains("..");
        if range || repo.resolve(arg).is_some() || (arg.contains(':') && repo.resolve_object(arg.split(':').next().unwrap_or("")).is_some()) {
            revs.push(arg.clone());
        } else if o.dashdash || (!Path::new(&norm_abs(&io.ctx.cwd, arg)).exists() && !repo.meta.index.keys().any(|k| repo.paths(std::slice::from_ref(arg)).is_ok_and(|p| p.matches(k)))) {
            return Err(Fail::fatal(format!("ambiguous argument '{arg}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'")));
        } else {
            words.push(arg.clone());
        }
    }
    let paths = repo.paths(&words)?;
    let keep = |p: &str| paths.matches(p);
    let cached = o.has("cached") || o.has("staged");
    let mut sides: Vec<String> = Vec::new();
    if revs.len() == 1 && revs[0].contains("..") {
        let spec = &revs[0];
        let (dots, (a, b)) = match spec.split_once("...") {
            Some(pair) => (true, pair),
            None => (false, spec.split_once("..").unwrap_or((spec, ""))),
        };
        let a = repo.require(if a.is_empty() { "HEAD" } else { a })?;
        let b = repo.require(if b.is_empty() { "HEAD" } else { b })?;
        let a = if dots { history::merge_bases(&repo, &a, &b).first().cloned().ok_or_else(|| Fail::fatal(format!("{spec}: no merge base")))? } else { a };
        sides = vec![a, b];
    } else {
        for r in &revs { sides.push(repo.require(r)?); }
    }
    let mut changes = match (sides.as_slice(), cached) {
        ([a, b], _) => diff::between(&repo, &*repo.tree(a)?, &*repo.tree(b)?, &keep)?,
        ([a], true) => diff::between(&repo, &*repo.tree(a)?, &repo.meta.index, &keep)?,
        ([], true) => diff::between(&repo, &*repo.head_tree()?, &repo.meta.index, &keep)?,
        ([a], false) => {
            let mut c = diff::against_work(&repo, &*repo.tree(a)?, &keep)?;
            diff::renames(&mut c);
            c
        }
        ([], false) => diff::against_work(&repo, &repo.meta.index, &|p| keep(p) && !repo.meta.unmerged.contains_key(p))?,
        _ => return Err(Fail::usage("too many revisions")),
    };
    if o.has("R") {
        changes = changes.into_iter().map(|c| {
            let mut back = Change::new(&c.path, c.new, c.old);
            if c.status == 'R' { (back.status, back.score, back.old_path, back.path) = ('R', c.score, c.path, c.old_path); }
            back
        }).collect();
    }
    let mut format = Format::of(&o)?;
    if !format.any() { format.patch = true; }
    let unmerged: Vec<&String> = repo.meta.unmerged.keys().filter(|p| keep(p) && sides.is_empty()).collect();
    if !o.has("quiet") {
        for p in &unmerged {
            if format.name_status {
                out!(io, "U\t{p}");
            } else if format.name_only {
                out!(io, "{p}");
            } else if format.stat {
                out!(io, " {p} | Unmerged");
                if let (Some(ours), Some(work)) = (&repo.meta.unmerged[*p][1], diff::work_side(&repo, p)?) {
                    changes.push(Change::new(p, Some(diff::side(&repo, ours)?), Some(work)));
                }
            } else if let ([_, Some(ours), Some(theirs)], Some(work), false) = (&repo.meta.unmerged[*p], repo.work_file(p)?, cached) {
                diff::combined(p, &diff::side(&repo, ours)?, &diff::side(&repo, theirs)?, &work.1, io.out);
            } else {
                out!(io, "* Unmerged path {p}");
            }
        }
        format.write(&changes, io.out);
    }
    if (o.has("exit-code") || o.has("quiet")) && (!changes.is_empty() || !unmerged.is_empty()) {
        return Err(Fail::silent(1));
    }
    Ok(())
}

// --- Branches and HEAD -------------------------------------------------------------------------

pub fn check_ref_name(name: &str) -> Res {
    let bad = name.is_empty() || name.starts_with(['-', '/']) || name.ends_with(['/', '.']) || name.ends_with(".lock")
        || name.contains("..") || name.contains("//") || name.contains("@{") || name == "HEAD"
        || name.split('/').any(|p| p.starts_with('.'))
        || name.chars().any(|c| c.is_control() || " ~^:?*[\\".contains(c));
    if bad { Err(Fail::fatal(format!("'{name}' is not a valid branch name"))) } else { Ok(()) }
}

pub fn branch(io: &mut Io, args: &[String]) -> Res {
    let o = parse("branch", "a|all r|remotes v|verbose q|quiet d|delete D f|force m|move M c|copy show-current l|list contains= merged=? no-merged=? u|set-upstream-to= sort= format=", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let quiet = o.has("quiet");
    if o.has("show-current") {
        if let Some(b) = repo.branch() { out!(io, "{b}"); }
        return Ok(());
    }
    if o.has("sort") || o.has("format") {
        return Err(Fail::usage("--sort and --format are not supported"));
    }
    if o.has("delete") || o.has("D") {
        let force = o.has("D") || o.has("force");
        if words.is_empty() { return Err(Fail::fatal("branch name required")); }
        let prefix = if o.has("remotes") { "refs/remotes/" } else { "refs/heads/" };
        let mut failed = false;
        for name in &words {
            let full = format!("{prefix}{name}");
            let Some(sha) = repo.meta.branches.get(&full).cloned() else {
                note!(io, "error: branch '{name}' not found");
                failed = true;
                continue;
            };
            if let Some(at) = worktree::holder(&repo, &full, true) {
                note!(io, "error: cannot delete branch '{name}' used by worktree at '{at}'");
                failed = true;
                continue;
            }
            let merged = repo.head().is_some_and(|head| history::reachable(&repo, &[head]).contains(&sha));
            if !force && !merged && prefix == "refs/heads/" {
                note!(io, "error: the branch '{name}' is not fully merged\nhint: If you are sure you want to delete it, run 'git branch -D {name}'");
                failed = true;
                continue;
            }
            repo.meta.branches.remove(&full);
            if !quiet { out!(io, "Deleted {}branch {name} (was {}).", if o.has("remotes") { "remote-tracking " } else { "" }, short(&sha)); }
        }
        repo.save()?;
        return if failed { Err(Fail::silent(1)) } else { Ok(()) };
    }
    if o.has("move") || o.has("M") || o.has("copy") {
        let force = o.has("M") || o.has("force");
        let (from, to) = match words.as_slice() {
            [to] => (repo.branch().ok_or_else(|| Fail::fatal("cannot rename the current branch while not on any."))?, to.clone()),
            [from, to] => (from.clone(), to.clone()),
            _ => return Err(Fail::fatal("too many arguments for a rename operation")),
        };
        check_ref_name(&to)?;
        let (a, b) = (format!("refs/heads/{from}"), format!("refs/heads/{to}"));
        if repo.meta.branches.contains_key(&b) && !force && a != b {
            return Err(Fail::fatal(format!("a branch named '{to}' already exists")));
        }
        let current = repo.meta.detached.is_none() && repo.meta.head_ref == a;
        let sha = repo.meta.branches.get(&a).cloned();
        if sha.is_none() && !current { return Err(Fail::fatal(format!("no branch named '{from}'"))); }
        if let Some(at) = worktree::holder(&repo, &b, false).filter(|_| a != b) {
            return Err(Fail::fatal(format!("cannot force update the branch '{to}' used by worktree at '{at}'")));
        }
        if !o.has("copy") {
            repo.meta.branches.remove(&a);
            if current { repo.meta.head_ref = b.clone(); }
            worktree::renamed(&mut repo, &a, &b)?;
        }
        if let Some(sha) = sha { repo.meta.branches.insert(b, sha); }
        return repo.save();
    }
    if let Some(up) = o.value("set-upstream-to") {
        let name = words.first().cloned().or_else(|| repo.branch()).ok_or_else(|| Fail::fatal("could not set upstream of HEAD when it does not point to any branch."))?;
        let (remote, theirs) = up.split_once('/').ok_or_else(|| Fail::fatal(format!("the requested upstream branch '{up}' does not exist")))?;
        if !repo.meta.branches.contains_key(&format!("refs/remotes/{up}")) {
            return Err(Fail::fatal(format!("the requested upstream branch '{up}' does not exist")));
        }
        set_upstream(&mut repo, &name, remote, theirs);
        repo.save()?;
        if !quiet { out!(io, "branch '{name}' set up to track '{up}'."); }
        return Ok(());
    }
    let listing = words.is_empty() || o.has("list") || o.has("contains") || o.has("merged") || o.has("no-merged");
    if !listing {
        let name = &words[0];
        check_ref_name(name)?;
        let from = words.get(1).map_or("HEAD", String::as_str);
        let sha = repo.resolve(from).ok_or_else(|| Fail::fatal(format!("not a valid object name: '{}'", if from == "HEAD" { repo.branch().unwrap_or_else(|| "HEAD".into()) } else { from.to_string() })))?;
        let full = format!("refs/heads/{name}");
        if repo.meta.branches.contains_key(&full) && !o.has("force") {
            return Err(Fail::fatal(format!("a branch named '{name}' already exists")));
        }
        if let Some(at) = worktree::holder(&repo, &full, true) {
            return Err(Fail::fatal(format!("cannot force update the branch '{name}' used by worktree at '{at}'")));
        }
        repo.meta.branches.insert(full, sha);
        return repo.save();
    }
    let head = repo.head();
    let want = |o_name: &str| -> Result<Option<String>, Fail> {
        if !o.has(o_name) { return Ok(None); }
        Ok(Some(repo.require(o.value(o_name).unwrap_or("HEAD"))?))
    };
    let (contains, merged, unmerged) = (want("contains")?, want("merged")?, want("no-merged")?);
    let mut rows: Vec<(bool, String, Option<String>)> = Vec::new();
    for (full, sha) in &repo.meta.branches {
        let name = if let Some(local) = full.strip_prefix("refs/heads/") {
            if o.has("remotes") { continue; }
            local.to_string()
        } else if let Some(far) = full.strip_prefix("refs/remotes/") {
            if o.has("remotes") { far.to_string() } else if o.has("all") { format!("remotes/{far}") } else { continue }
        } else {
            continue;
        };
        if !words.is_empty() && !words.iter().any(|w| crate::ignore::glob_to_regex(w, true).is_some_and(|re| re.is_match(&name))) { continue; }
        if contains.as_ref().is_some_and(|c| !history::reachable(&repo, std::slice::from_ref(sha)).contains(c)) { continue; }
        if let Some(m) = merged.as_ref().or(unmerged.as_ref()) {
            if history::reachable(&repo, std::slice::from_ref(m)).contains(sha) != merged.is_some() { continue; }
        }
        let current = repo.meta.detached.is_none() && *full == repo.meta.head_ref;
        rows.push((current, name, Some(sha.clone())));
    }
    if o.has("all") || o.has("remotes") {
        for (key, head) in &repo.meta.config {
            let Some(remote) = key.strip_prefix("remote.").and_then(|k| k.strip_suffix(".head")) else { continue };
            let prefix = if o.has("all") { "remotes/" } else { "" };
            if repo.meta.branches.contains_key(&format!("refs/remotes/{remote}/{head}")) {
                rows.push((false, format!("{prefix}{remote}/HEAD -> {remote}/{head}"), None));
            }
        }
    }
    // Local branches come before remote ones
    rows.sort_by(|a, b| (a.1.starts_with("remotes/"), &a.1).cmp(&(b.1.starts_with("remotes/"), &b.1)));
    if repo.meta.detached.is_some() && !o.has("remotes") {
        let at = head.as_deref().unwrap_or("");
        let what = if repo.meta.op["kind"] == "rebase" {
            format!("(no branch, rebasing {})", repo.meta.op["head_name"].as_str().unwrap_or("").trim_start_matches("refs/heads/"))
        } else {
            format!("(HEAD detached at {})", short(at))
        };
        rows.insert(0, (true, what, head.clone()));
    }
    let width = rows.iter().map(|r| r.1.len()).max().unwrap_or(0);
    let elsewhere: Vec<String> = worktree::all(&repo).into_iter()
        .filter(|w| w.git_dir != repo.git_dir && w.own.detached.is_none() && !o.has("remotes"))
        .map(|w| w.own.head_ref.trim_start_matches("refs/heads/").to_string())
        .collect();
    for (current, name, sha) in rows {
        let mark = if current { '*' } else if elsewhere.contains(&name) { '+' } else { ' ' };
        match sha.filter(|_| o.has("verbose")) {
            Some(sha) => out!(io, "{mark} {name:<width$} {} {}", short(&sha), repo.commit(&sha)?.subject()),
            None => out!(io, "{mark} {name}"),
        }
    }
    Ok(())
}

pub fn set_upstream(repo: &mut Repo, branch: &str, remote: &str, theirs: &str) {
    repo.meta.config.insert(format!("branch.{branch}.remote"), remote.to_string());
    repo.meta.config.insert(format!("branch.{branch}.merge"), format!("refs/heads/{theirs}"));
}

/// Where HEAD goes.
pub struct Switch {
    /// A commit, a branch or a tag.
    pub start: String,
    /// The new branch, and whether it may exist already.
    pub create: Option<(String, bool)>,
    pub detach: bool,
    pub force: bool,
    pub quiet: bool,
}

pub fn switch_to(io: &mut Io, repo: &mut Repo, s: Switch) -> Res {
    if !repo.meta.unmerged.is_empty() && !s.force {
        let files = repo.meta.unmerged.keys().map(|p| format!("{p}: needs merge\n")).collect::<String>();
        return Err(Fail::new(1, format!("{files}error: you need to resolve your current index first")));
    }
    let from_branch = repo.branch();
    let from_head = repo.head();
    let local = format!("refs/heads/{}", s.start);
    let on_branch = s.create.is_none() && !s.detach && repo.meta.branches.contains_key(&local);
    let target = if s.start == "HEAD" {
        from_head.clone()
    } else {
        Some(repo.resolve(&s.start).ok_or_else(|| Fail::fatal(format!("invalid reference: {}", s.start)))?)
    };
    if let Some((name, force)) = &s.create {
        check_ref_name(name)?;
        if repo.meta.branches.contains_key(&format!("refs/heads/{name}")) && !force {
            return Err(Fail::fatal(format!("a branch named '{name}' already exists")));
        }
    }
    match &s.create {
        Some((name, _)) => worktree::claim(repo, name)?,
        None if on_branch => worktree::claim(repo, &s.start)?,
        None => {}
    }
    if let Some(sha) = &target {
        let to = repo.tree(sha)?;
        if s.force {
            repo.force_tree(&to)?;
        } else {
            let from = repo.head_tree()?;
            repo.switch_tree(&from, &to, "checkout")?;
        }
    }
    if s.force { repo.meta.op = serde_json::Value::Null; }
    let left_for = if on_branch { repo.meta.branches.get(&local).cloned() } else { target.clone() };
    if let (None, Some(left), Some(sha)) = (&from_branch, &from_head, &left_for) {
        if left != sha && !s.quiet {
            note!(io, "Previous HEAD position was {} {}", short(left), repo.commit(left)?.subject());
        }
    }
    let was = from_branch.clone().or_else(|| from_head.clone()).unwrap_or_default();
    let now = if on_branch || s.create.is_some() {
        let name = s.create.as_ref().map_or(s.start.clone(), |c| c.0.clone());
        let full = format!("refs/heads/{name}");
        let existed = repo.meta.branches.contains_key(&full);
        if s.create.is_some() {
            if let Some(sha) = &target { repo.meta.branches.insert(full.clone(), sha.clone()); }
        }
        let same_branch = from_branch.as_deref() == Some(name.as_str());
        repo.meta.head_ref = full;
        repo.meta.detached = None;
        if !s.quiet {
            match &s.create {
                Some(_) if existed && same_branch => note!(io, "Reset branch '{name}'"),
                Some(_) if existed => note!(io, "Switched to and reset branch '{name}'"),
                Some(_) => note!(io, "Switched to a new branch '{name}'"),
                None if same_branch => note!(io, "Already on '{name}'"),
                None => note!(io, "Switched to branch '{name}'"),
            }
        }
        name
    } else {
        let sha = target.clone().ok_or_else(|| Fail::fatal("you are on a branch yet to be born"))?;
        repo.meta.detached = Some(sha.clone());
        if !s.quiet {
            note!(io, "HEAD is now at {} {}", short(&sha), repo.commit(&sha)?.subject());
        }
        s.start.clone()
    };
    if let Some(sha) = repo.head() {
        repo.log_head(&sha, &format!("checkout: moving from {was} to {now}"));
    }
    if !s.quiet {
        for c in diff::against_work(repo, &*repo.head_tree()?, &|_| true)? {
            out!(io, "{}\t{}", c.status, c.path);
        }
    }
    repo.save()
}

/// The branch or commit that HEAD was on before, for `-`.
fn previous(repo: &Repo) -> Result<String, Fail> {
    repo.meta.reflog.iter().rev()
        .find_map(|(_, why)| why.strip_prefix("checkout: moving from ").and_then(|w| w.split_once(" to ")).map(|w| w.0.to_string()))
        .ok_or_else(|| Fail::new(1, "error: pathspec '-' did not match any file(s) known to git"))
}

/// A branch that only a remote has: create it here, following that one.
fn from_remote(io: &mut Io, repo: &mut Repo, name: &str, quiet: bool) -> Result<bool, Fail> {
    let hits: Vec<(String, String)> = repo.meta.branches.iter()
        .filter_map(|(full, sha)| {
            let (remote, branch) = full.strip_prefix("refs/remotes/")?.split_once('/')?;
            (branch == name).then(|| (remote.to_string(), sha.clone()))
        })
        .collect();
    let [(remote, sha)] = hits.as_slice() else { return Ok(false) };
    set_upstream(repo, name, remote, name);
    if !quiet { out!(io, "branch '{name}' set up to track '{remote}/{name}'."); }
    switch_to(io, repo, Switch { start: sha.clone(), create: Some((name.to_string(), false)), detach: false, force: false, quiet })?;
    Ok(true)
}

pub fn checkout(io: &mut Io, args: &[String]) -> Res {
    let o = parse("checkout", "b= B= f|force q|quiet detach t|track", args)?;
    let mut repo = io.ctx.repo()?;
    let quiet = o.has("quiet");
    if let Some(name) = o.value("B").or_else(|| o.value("b")) {
        let start = o.args.first().cloned().unwrap_or_else(|| "HEAD".into());
        let tracked = start.split_once('/').filter(|_| repo.meta.branches.contains_key(&format!("refs/remotes/{start}")));
        if let Some((remote, theirs)) = tracked {
            set_upstream(&mut repo, name, remote, theirs);
            if !quiet { out!(io, "branch '{name}' set up to track '{start}'."); }
        }
        let create = Some((name.to_string(), o.has("B")));
        return switch_to(io, &mut repo, Switch { start, create, detach: false, force: o.has("force"), quiet });
    }
    let mut args = o.args.clone();
    // `checkout [<commit>] -- <paths>` and `checkout <path>`
    let rev = if o.dashdash {
        if args.len() > 1 { return Err(Fail::fatal("only one reference expected")); }
        args.pop()
    } else {
        match args.first().map(String::as_str) {
            None => None,
            Some(first) if first == "-" || repo.resolve(first).is_some() || args.len() == 1 && !Path::new(&norm_abs(&io.ctx.cwd, first)).exists() && !tracked(&repo, first) => Some(args.remove(0)),
            _ => None,
        }
    };
    let words: Vec<String> = args.into_iter().chain(o.paths.clone()).collect();
    if !words.is_empty() {
        let source = match &rev {
            Some(rev) => Some(repo.require(rev)?),
            None => None,
        };
        let tree = match &source {
            Some(sha) => repo.tree(sha)?,
            None => std::rc::Rc::new(repo.meta.index.clone()),
        };
        // Git counts the paths only for a terminal
        restore_paths(&mut repo, &words, &tree, source.is_some(), true)?;
        return repo.save();
    }
    let Some(mut target) = rev else {
        if o.has("detach") {
            return switch_to(io, &mut repo, Switch { start: "HEAD".into(), create: None, detach: true, force: false, quiet });
        }
        return Ok(());
    };
    if target == "-" { target = previous(&repo)?; }
    if repo.resolve(&target).is_none() && !repo.meta.branches.contains_key(&format!("refs/heads/{target}")) {
        if Some(&target) == repo.branch().as_ref() {
            if !quiet { note!(io, "Already on '{target}'"); }
            return Ok(());
        }
        if from_remote(io, &mut repo, &target, quiet)? { return Ok(()); }
        return Err(Fail::new(1, format!("error: pathspec '{target}' did not match any file(s) known to git")));
    }
    let detach = o.has("detach");
    switch_to(io, &mut repo, Switch { start: target, create: None, detach, force: o.has("force"), quiet })
}

fn tracked(repo: &Repo, arg: &str) -> bool {
    repo.paths(&[arg.to_string()]).is_ok_and(|p| repo.meta.index.keys().any(|k| p.matches(k)))
}

pub fn switch(io: &mut Io, args: &[String]) -> Res {
    let o = parse("switch", "c|create= C|force-create= d|detach f|force discard-changes q|quiet", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let quiet = o.has("quiet");
    let force = o.has("force") || o.has("discard-changes");
    if let Some(name) = o.value("force-create").or_else(|| o.value("create")) {
        let start = words.first().cloned().unwrap_or_else(|| "HEAD".into());
        let create = Some((name.to_string(), o.has("force-create")));
        return switch_to(io, &mut repo, Switch { start, create, detach: false, force, quiet });
    }
    let [target] = words.as_slice() else {
        return Err(Fail::fatal(if words.is_empty() { "missing branch or commit argument" } else { "only one reference expected" }));
    };
    let target = if target == "-" { previous(&repo)? } else { target.clone() };
    let is_branch = repo.meta.branches.contains_key(&format!("refs/heads/{target}")) || Some(&target) == repo.branch().as_ref();
    if !is_branch && !o.has("detach") {
        if from_remote(io, &mut repo, &target, quiet)? { return Ok(()); }
        return Err(if repo.resolve(&target).is_some() {
            Fail::fatal(format!("a branch is expected, got commit '{target}'\nhint: If you want to detach HEAD at the commit, try again with the --detach option."))
        } else {
            Fail::fatal(format!("invalid reference: {target}"))
        });
    }
    if repo.head().is_none() {
        return Err(Fail::fatal(format!("invalid reference: {target}")));
    }
    switch_to(io, &mut repo, Switch { start: target, create: None, detach: o.has("detach"), force, quiet })
}

/// Bring the named paths back from `source`: into the index, the working tree or both.
fn restore_paths(repo: &mut Repo, words: &[String], source: &Tree, to_index: bool, to_work: bool) -> Res {
    let paths = repo.paths(words)?;
    let candidates: BTreeSet<String> = super::set_of(source.keys().chain(repo.meta.index.keys()).chain(repo.meta.unmerged.keys()).cloned());
    if let Some(bad) = paths.unmatched(candidates.iter()) {
        return Err(Fail::new(1, format!("error: pathspec '{}' did not match any file(s) known to git", repo.shown(bad))));
    }
    for rel in candidates.iter().filter(|p| paths.matches(p)) {
        if to_work && !to_index && repo.meta.unmerged.contains_key(rel) {
            return Err(Fail::new(1, format!("error: path '{rel}' is unmerged")));
        }
        match source.get(rel) {
            Some(entry) => {
                if to_work {
                    let bytes = repo.blob(entry)?;
                    repo.write_file(rel, &bytes, &entry.mode)?;
                }
                if to_index {
                    repo.meta.index.insert(rel.clone(), entry.clone());
                }
            }
            None => {
                if to_index && repo.meta.index.remove(rel).is_some() && to_work {
                    repo.remove_file(rel);
                }
            }
        }
        if to_index { repo.meta.unmerged.remove(rel); }
    }
    Ok(())
}

pub fn restore(io: &mut Io, args: &[String]) -> Res {
    let o = parse("restore", "s|source= S|staged W|worktree q|quiet", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    if words.is_empty() {
        return Err(Fail::fatal("you must specify path(s) to restore"));
    }
    let staged = o.has("staged");
    let work = o.has("worktree") || !staged;
    let tree = match o.value("source") {
        Some(rev) => repo.tree(&repo.require(rev)?)?,
        None if staged => repo.head_tree()?,
        None => std::rc::Rc::new(repo.meta.index.clone()),
    };
    // Without the index as a target, a tracked file that the source lacks is removed
    if work && !staged && o.has("source") {
        let paths = repo.paths(&words)?;
        let gone: Vec<String> = repo.meta.index.keys().filter(|p| paths.matches(p) && !tree.contains_key(*p)).cloned().collect();
        for rel in gone { repo.remove_file(&rel); }
    }
    restore_paths(&mut repo, &words, &tree, staged, work)?;
    repo.save()
}

pub fn reset(io: &mut Io, args: &[String]) -> Res {
    let o = parse("reset", "soft mixed hard keep q|quiet", args)?;
    let mut repo = io.ctx.repo()?;
    if o.has("keep") {
        return Err(Fail::usage("--keep is not supported"));
    }
    let mode = o.last(&["soft", "mixed", "hard"]);
    let quiet = o.has("quiet");
    let mut args = o.args.clone();
    let rev = match args.first() {
        Some(first) if o.dashdash || repo.resolve(first).is_some() => Some(args.remove(0)),
        Some(first) if !Path::new(&norm_abs(&io.ctx.cwd, first)).exists() && !tracked(&repo, first) => return Err(repo.require(first).err().unwrap_or_else(|| Fail::silent(128))),
        _ => None,
    };
    let words: Vec<String> = args.into_iter().chain(o.paths.clone()).collect();
    let target = match &rev {
        Some(rev) => Some(repo.require(rev)?),
        None => repo.head(),
    };
    let tree = match &target {
        Some(sha) => repo.tree(sha)?,
        None => Default::default(),
    };
    if !words.is_empty() {
        if let Some(mode) = mode.filter(|m| *m != "mixed") {
            return Err(Fail::fatal(format!("Cannot do {mode} reset with paths.")));
        }
        let paths = repo.paths(&words)?;
        let chosen: BTreeSet<String> = super::set_of(tree.keys().chain(repo.meta.index.keys()).chain(repo.meta.unmerged.keys()).filter(|p| paths.matches(p)).cloned());
        for rel in chosen {
            match tree.get(&rel) {
                Some(e) => { repo.meta.index.insert(rel.clone(), e.clone()); }
                None => { repo.meta.index.remove(&rel); }
            }
            repo.meta.unmerged.remove(&rel);
        }
    } else {
        let mode = mode.unwrap_or("mixed");
        if mode == "soft" && (!repo.meta.unmerged.is_empty() || repo.meta.op["kind"] == "merge") {
            return Err(Fail::fatal("Cannot do a soft reset in the middle of a merge."));
        }
        match mode {
            "hard" => repo.force_tree(&tree)?,
            "mixed" => {
                repo.meta.index = (*tree).clone();
                repo.meta.unmerged.clear();
            }
            _ => {}
        }
        if let Some(sha) = &target {
            repo.meta.orig_head = repo.head();
            repo.set_head(sha, &format!("reset: moving to {}", rev.as_deref().unwrap_or("HEAD")));
        }
        if mode != "soft" && repo.meta.op["kind"] != "rebase" && repo.meta.op["kind"] != "bisect" {
            repo.meta.op = serde_json::Value::Null;
        }
        if mode == "hard" {
            if let Some(sha) = target.as_ref().filter(|_| !quiet) {
                out!(io, "HEAD is now at {} {}", short(sha), repo.commit(sha)?.subject());
            }
        }
        if mode != "mixed" { return repo.save(); }
    }
    repo.save()?;
    if !quiet {
        let changes = diff::against_work(&repo, &repo.meta.index, &|_| true)?;
        if !changes.is_empty() {
            out!(io, "Unstaged changes after reset:");
            for c in changes { out!(io, "{}\t{}", c.status, c.path); }
        }
    }
    Ok(())
}

pub fn tag(io: &mut Io, args: &[String]) -> Res {
    let o = parse("tag", "a|annotate m|message= F|file= f|force d|delete l|list n=? contains= points-at=", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    if o.has("delete") {
        let mut failed = false;
        for name in &words {
            match repo.meta.branches.remove(&format!("refs/tags/{name}")) {
                Some(sha) => out!(io, "Deleted tag '{name}' (was {})", short(&sha)),
                None => { note!(io, "error: tag '{name}' not found."); failed = true; }
            }
        }
        repo.save()?;
        return if failed { Err(Fail::silent(1)) } else { Ok(()) };
    }
    let annotate = o.has("annotate") || o.has("message") || o.has("file");
    if words.is_empty() && annotate {
        return Err(Fail::usage("tag name required"));
    }
    if words.is_empty() || o.has("list") || o.has("n") || o.has("contains") || o.has("points-at") {
        let contains = o.value("contains").map(|r| repo.require(r)).transpose()?;
        let points = o.value("points-at").map(|r| repo.require(r)).transpose()?;
        for (full, sha) in &repo.meta.branches {
            let Some(name) = full.strip_prefix("refs/tags/") else { continue };
            if !words.is_empty() && !words.iter().any(|w| crate::ignore::glob_to_regex(&w.replace('*', "**"), true).is_some_and(|re| re.is_match(name))) { continue; }
            let commit = repo.peel(sha);
            if contains.as_ref().is_some_and(|c| !history::reachable(&repo, std::slice::from_ref(&commit)).contains(c)) { continue; }
            if points.as_ref().is_some_and(|p| *p != commit) { continue; }
            if !o.has("n") {
                out!(io, "{name}");
                continue;
            }
            let count: usize = o.value("n").and_then(|n| n.parse().ok()).unwrap_or(1);
            let message = match repo.meta.tags.get(sha) {
                Some(raw) => raw.split_once("\n\n").map_or("", |m| m.1).to_string(),
                None => repo.meta.commits.get(&commit).map(|c| c.full_message()).unwrap_or_default(),
            };
            let shown: Vec<&str> = message.trim_end().lines().take(count).collect();
            out!(io, "{name:<15} {}", shown.join("\n    "));
        }
        return Ok(());
    }
    let name = &words[0];
    check_ref_name(name).map_err(|_| Fail::fatal(format!("'{name}' is not a valid tag name.")))?;
    let rev = words.get(1).map_or("HEAD", String::as_str);
    let sha = repo.resolve_object(rev).ok_or_else(|| Fail::fatal(format!("Failed to resolve '{rev}' as a valid ref.")))?;
    let full = format!("refs/tags/{name}");
    let old = repo.meta.branches.get(&full).cloned();
    if old.is_some() && !o.has("force") {
        return Err(Fail::fatal(format!("tag '{name}' already exists")));
    }
    let target = if annotate {
        let message = if o.has("message") {
            o.values("message").join("\n\n")
        } else if let Some(path) = o.value("file") {
            fs::read_to_string(norm_abs(&io.ctx.cwd, path)).map_err(|e| Fail::fatal(format!("could not open or read '{path}': {e}")))?
        } else {
            return Err(Fail::fatal("there is no editor here; pass the message with -m or -F"));
        };
        let tagger = repo.identity("COMMITTER")?;
        let raw = format!("object {sha}\ntype commit\ntag {name}\ntagger {tagger}\n\n{}", clean_message(&message));
        let id = repo::git_object_sha("tag", raw.as_bytes());
        repo.meta.tags.insert(id.clone(), raw);
        id
    } else {
        sha
    };
    repo.meta.branches.insert(full, target);
    repo.save()?;
    if let Some(old) = old { out!(io, "Updated tag '{name}' (was {})", short(&old)); }
    Ok(())
}

pub fn clean(io: &mut Io, args: &[String]) -> Res {
    let o = parse("clean", "f|force n|dry-run d x X q|quiet", args)?;
    let repo = io.ctx.repo()?;
    let dry = o.has("dry-run");
    if !dry && !o.has("force") {
        return Err(Fail::fatal("clean.requireForce is true and neither -n nor -f given: refusing to clean"));
    }
    let words = o.all();
    // Without paths, what lies under the folder the command runs in
    let paths = if words.is_empty() { repo.paths(std::slice::from_ref(&io.ctx.cwd))? } else { repo.paths(&words)? };
    let (untracked, ignored) = repo.untracked(true);
    let mut chosen: Vec<String> = if o.has("X") { ignored } else if o.has("x") { untracked.into_iter().chain(ignored).collect() } else { untracked };
    super::sort_names(&mut chosen);
    for rel in chosen {
        let dir = rel.ends_with('/');
        if (dir && !o.has("d")) || !paths.matches(rel.trim_end_matches('/')) { continue; }
        // Another working tree, or a folder that holds one, stays
        let at = repo.full(&rel);
        if dir && (repo::linked_git_dir(&at).is_some() || worktree::all(&repo).iter().any(|w| w.path.starts_with(&at))) { continue; }
        if !o.has("quiet") {
            out!(io, "{} {}", if dry { "Would remove" } else { "Removing" }, repo.shown(&rel));
        }
        if dry { continue; }
        if dir {
            let _ = fs::remove_dir_all(repo.full(rel.trim_end_matches('/')));
        } else {
            let _ = fs::remove_file(repo.full(&rel));
        }
    }
    Ok(())
}

pub fn ls_files(io: &mut Io, args: &[String]) -> Res {
    let o = parse("ls-files", "c|cached s|stage o|others m|modified d|deleted u|unmerged i|ignored exclude-standard error-unmatch z", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    let paths = if words.is_empty() { repo.paths(std::slice::from_ref(&io.ctx.cwd))? } else { repo.paths(&words)? };
    let end = if o.has("z") { '\0' } else { '\n' };
    let mut print = |line: String| { let _ = write!(io.out, "{line}{end}"); };
    let shown = |p: &str| if o.has("z") { repo.shown(p) } else { diff::quote(&repo.shown(p)) };
    if o.has("others") {
        let (untracked, ignored) = repo.untracked(false);
        let list = match (o.has("ignored"), o.has("exclude-standard")) {
            (true, true) => ignored,
            (false, true) => untracked,
            _ => super::set_of(untracked.into_iter().chain(ignored)).into_iter().collect(),
        };
        for p in list.iter().filter(|p| paths.matches(p.trim_end_matches('/'))) { print(shown(p)); }
    }
    let wants_tracked = o.has("cached") || o.has("stage") || !(o.has("others") || o.has("modified") || o.has("deleted") || o.has("unmerged"));
    let all: BTreeSet<&String> = super::set_of(repo.meta.index.keys().chain(repo.meta.unmerged.keys()));
    for &p in all.iter().filter(|p| paths.matches(p)) {
        if let Some(stages) = repo.meta.unmerged.get(p) {
            if o.has("stage") || o.has("unmerged") {
                for (n, e) in stages.iter().enumerate() {
                    if let Some(e) = e { print(format!("{} {} {}\t{}", e.mode, e.sha, n + 1, shown(p))); }
                }
            } else if wants_tracked {
                for _ in stages.iter().flatten() { print(shown(p)); }
            }
            continue;
        }
        let entry = &repo.meta.index[p];
        if o.has("stage") {
            print(format!("{} {} 0\t{}", entry.mode, entry.sha, shown(p)));
        } else if wants_tracked {
            print(shown(p));
        }
        if o.has("modified") || o.has("deleted") {
            let gone = repo.work_file(p)?.is_none();
            if o.has("deleted") && gone { print(shown(p)); }
            if o.has("modified") && !repo.work_is(p, entry)? { print(shown(p)); }
        }
    }
    if o.has("error-unmatch") {
        if let Some(bad) = paths.unmatched(all.iter().copied()) {
            return Err(Fail::new(1, format!("error: pathspec '{bad}' did not match any file(s) known to git\nDid you forget to 'git add'?")));
        }
    }
    Ok(())
}

pub fn check_ignore(io: &mut Io, args: &[String]) -> Res {
    let o = parse("check-ignore", "v|verbose q|quiet no-index n|non-matching", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    if words.is_empty() {
        return Err(Fail::fatal("no path specified"));
    }
    let mut any = false;
    for word in &words {
        let rel = repo.rel(word)?;
        let found = if repo.meta.index.contains_key(&rel) && !o.has("no-index") { None } else { rule_for(&repo, &rel) };
        // A `!` rule is named by -v, though the path is then not ignored
        let ignored = found.as_ref().is_some_and(|f| !f.2.starts_with('!'));
        any |= ignored || (o.has("verbose") && found.is_some());
        if o.has("quiet") { continue; }
        match found {
            Some((source, line, pattern)) if o.has("verbose") => out!(io, "{source}:{line}:{pattern}\t{word}"),
            Some(_) if ignored => out!(io, "{word}"),
            _ if o.has("non-matching") && o.has("verbose") => out!(io, "::\t{word}"),
            _ => {}
        }
    }
    if any { Ok(()) } else { Err(Fail::silent(1)) }
}

/// The rule that decides about a path: its file, line and pattern. A folder's rule holds for all
/// that is inside.
fn rule_for(repo: &Repo, rel: &str) -> Option<(String, usize, String)> {
    let parts: Vec<&str> = rel.split('/').collect();
    let read = |file: &str, scope: &str| -> Vec<(String, usize, String, crate::ignore::Scoped)> {
        let text = fs::read_to_string(norm_abs(&repo.root, file)).unwrap_or_default();
        text.lines().enumerate()
            .filter_map(|(i, line)| crate::ignore::parse_gitignore_rule(line).map(|r| (file.to_string(), i + 1, line.to_string(), (scope.to_string(), r))))
            .collect()
    };
    let top = repo.root.trim_end_matches('/').to_string();
    // Named from the top of the tree where it lies there
    let exclude = format!("{}/info/exclude", repo.common);
    let mut rules = read(exclude.strip_prefix(&format!("{top}/")).unwrap_or(&exclude), &top);
    let mut dir = String::new();
    for (i, part) in parts.iter().enumerate() {
        let scope = if dir.is_empty() { top.clone() } else { repo.full(dir.trim_end_matches('/')) };
        rules.extend(read(&format!("{dir}.gitignore"), &scope));
        let here = format!("{dir}{part}");
        let is_dir = i + 1 < parts.len() || Path::new(&repo.full(&here)).is_dir();
        let hit = rules.iter().rev().find(|r| crate::ignore::is_ignored(std::slice::from_ref(&r.3), &repo.full(&here), is_dir).is_some());
        if let Some((file, line, pattern, _)) = hit {
            if i + 1 == parts.len() || !pattern.starts_with('!') {
                return Some((file.clone(), *line, pattern.clone()));
            }
        }
        dir = format!("{here}/");
    }
    None
}

/// A context as `git init` and `git clone` need one before there is a repository.
pub fn fresh(ctx: &Context, root: &str, branch: &str) -> Repo {
    Repo::create(root, ctx.clone(), RepoMeta::new(branch))
}
