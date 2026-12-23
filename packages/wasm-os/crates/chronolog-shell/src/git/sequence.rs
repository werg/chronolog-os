//! Commands that replay changes: merge, rebase, cherry-pick, revert and stash. They share one
//! three-way merge of trees, and the state of a command that stopped at a conflict.

use super::diff::{self, Format};
use super::repo::{same, signature, Entry, Repo, Tree};
use super::{history, note, out, parse, work, Fail, Io, Opts, Res};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

fn short(sha: &str) -> &str {
    &sha[..7.min(sha.len())]
}

struct Conflict {
    stages: [Option<Entry>; 3],
    /// What the working tree gets.
    work: Entry,
}

pub struct Merged {
    /// Every path that merged, and ours at the ones that did not.
    files: Tree,
    conflicts: BTreeMap<String, Conflict>,
    /// What to say about each path that needed work.
    notes: Vec<String>,
}

/// Where a side renamed a file that the other side knows under its old name, give it the new one.
fn follow_renames(repo: &Repo, side: &Tree, base: &mut Tree, other: &mut Tree) -> Res {
    for change in diff::between(repo, base, side, &|_| true)? {
        if change.status != 'R' || other.contains_key(&change.path) || base.contains_key(&change.path) { continue; }
        if let (Some(b), Some(o)) = (base.get(&change.old_path).cloned(), other.remove(&change.old_path)) {
            base.remove(&change.old_path);
            base.insert(change.path.clone(), b);
            other.insert(change.path, o);
        }
    }
    Ok(())
}

pub fn merge_trees(repo: &Repo, base: &Tree, ours: &Tree, theirs: &Tree, labels: (&str, &str)) -> Result<Merged, Fail> {
    let (mut base, mut ours, mut theirs) = (base.clone(), ours.clone(), theirs.clone());
    let (o0, t0) = (ours.clone(), theirs.clone());
    follow_renames(repo, &t0, &mut base, &mut ours)?;
    follow_renames(repo, &o0, &mut base, &mut theirs)?;
    let mut merged = Merged { files: Tree::new(), conflicts: BTreeMap::new(), notes: Vec::new() };
    let paths: BTreeSet<&String> = super::set_of(base.keys().chain(ours.keys()).chain(theirs.keys()));
    for path in paths {
        let (b, o, t) = (base.get(path), ours.get(path), theirs.get(path));
        let taken = if same(o, t) || same(t, b) {
            o
        } else if same(o, b) {
            t
        } else if let (Some(o), Some(t)) = (o, t) {
            let read = |e: Option<&Entry>| e.map(|e| repo.blob(e)).transpose().map(Option::unwrap_or_default);
            let (old, mine, other) = (read(b)?, read(Some(o))?, read(Some(t))?);
            let mode = if b.is_some_and(|b| b.mode == o.mode) { &t.mode } else { &o.mode };
            merged.notes.push(format!("Auto-merging {path}"));
            let binary = diff::is_binary(&mine) || diff::is_binary(&other);
            let (text, conflict) = if binary { (mine, true) } else { diff::merge3(&old, &mine, &other, labels.0, labels.1) };
            let entry = repo.write_blob(&text, mode)?;
            if conflict {
                let kind = if b.is_none() { "add/add" } else if binary { "binary" } else { "content" };
                merged.notes.push(format!("CONFLICT ({kind}): Merge conflict in {path}"));
                merged.files.insert(path.clone(), o.clone());
                merged.conflicts.insert(path.clone(), Conflict { stages: [b.cloned(), Some(o.clone()), Some(t.clone())], work: entry });
            } else {
                merged.files.insert(path.clone(), entry);
            }
            continue;
        } else {
            let (kept, gone, there) = if let Some(o) = o { (o, labels.1, labels.0) } else if let Some(t) = t { (t, labels.0, labels.1) } else { continue };
            merged.notes.push(format!("CONFLICT (modify/delete): {path} deleted in {gone} and modified in {there}.  Version {there} of {path} left in tree."));
            if let Some(o) = o { merged.files.insert(path.clone(), o.clone()); }
            merged.conflicts.insert(path.clone(), Conflict { stages: [b.cloned(), o.cloned(), t.cloned()], work: kept.clone() });
            continue;
        };
        if let Some(e) = taken { merged.files.insert(path.clone(), e.clone()); }
    }
    Ok(merged)
}

/// Bring a merge's result into the index and working tree, which have `ours`. Refuses before
/// anything changes where a local change would be lost.
fn check_out(repo: &mut Repo, ours: &Tree, merged: &Merged, verb: &str) -> Res {
    let staged: Vec<&String> = ours.keys().chain(repo.meta.index.keys()).filter(|p| !same(ours.get(*p), repo.meta.index.get(*p))).collect();
    if !staged.is_empty() {
        let list: String = super::set_of(staged.iter()).iter().map(|f| format!("\t{f}\n")).collect();
        return Err(Fail::new(1, format!("error: Your local changes to the following files would be overwritten by {verb}:\n{list}Please commit your changes or stash them before you {verb}.\nAborting")));
    }
    let mut dirty = Vec::new();
    for path in merged.conflicts.keys() {
        if let Some(e) = ours.get(path) {
            if repo.work_file(path)?.is_some() && !repo.work_is(path, e)? { dirty.push(format!("\t{path}\n")); }
        }
    }
    if !dirty.is_empty() {
        return Err(Fail::new(1, format!("error: Your local changes to the following files would be overwritten by {verb}:\n{}Please commit your changes or stash them before you {verb}.\nAborting", dirty.concat())));
    }
    repo.switch_tree(ours, &merged.files, verb)?;
    for (path, c) in &merged.conflicts {
        let bytes = repo.blob(&c.work)?;
        repo.write_file(path, &bytes, &c.work.mode)?;
        repo.meta.index.remove(path);
        repo.meta.unmerged.insert(path.clone(), c.stages.clone());
    }
    Ok(())
}

/// Give up what a stopped command did: the index and the files it touched are those of `to`, and
/// other local changes stay.
pub fn reset_to(repo: &mut Repo, to: &Tree) -> Res {
    let mut paths: BTreeSet<String> = super::set_of(repo.meta.unmerged.keys().cloned());
    paths.extend(to.keys().chain(repo.meta.index.keys()).filter(|p| !same(to.get(*p), repo.meta.index.get(*p))).cloned());
    for path in paths {
        repo.meta.unmerged.remove(&path);
        match to.get(&path) {
            Some(e) => {
                let bytes = repo.blob(e)?;
                repo.write_file(&path, &bytes, &e.mode)?;
                repo.meta.index.insert(path, e.clone());
            }
            None => {
                repo.meta.index.remove(&path);
                repo.remove_file(&path);
            }
        }
    }
    Ok(())
}

fn say_notes(io: &mut Io, notes: &[String]) {
    for n in notes { out!(io, "{n}"); }
}

// --- merge -------------------------------------------------------------------------------------

/// What a merge was asked to do.
#[derive(Default)]
pub struct MergeHow {
    pub no_ff: bool,
    pub ff_only: bool,
    pub squash: bool,
    pub no_commit: bool,
    pub quiet: bool,
    pub unrelated: bool,
    pub message: Option<String>,
}

fn stat_report(repo: &Repo, from: &Tree, to: &Tree, io: &mut Io) -> Res {
    let changes = diff::between(repo, from, to, &|_| true)?;
    Format { stat: true, summary: true, ..Format::default() }.write(&changes, io.out);
    Ok(())
}

/// Merge the commit `other`, named `name` on the command line, into HEAD.
pub fn merge_commit(io: &mut Io, repo: &mut Repo, other: &str, name: &str, how: MergeHow) -> Res {
    if !repo.meta.unmerged.is_empty() {
        return Err(Fail::new(128, "error: Merging is not possible because you have unmerged files.\nfatal: Exiting because of an unresolved conflict."));
    }
    if repo.meta.op["kind"] == "merge" {
        return Err(Fail::fatal("You have not concluded your merge (MERGE_HEAD exists).\nPlease, commit your changes before you merge."));
    }
    let Some(head) = repo.head() else {
        let tree = repo.tree(other)?;
        repo.switch_tree(&Tree::new(), &tree, "merge")?;
        repo.set_head(other, &format!("merge {name}: Fast-forward"));
        return repo.save();
    };
    let bases = history::merge_bases(repo, &head, other);
    if bases.first().map(String::as_str) == Some(other) {
        if !how.quiet { out!(io, "Already up to date."); }
        return Ok(());
    }
    let forward = bases.first() == Some(&head);
    let ours = repo.head_tree()?;
    let theirs = repo.tree(other)?;
    if forward && !how.no_ff && !how.squash {
        repo.switch_tree(&ours, &theirs, "merge")?;
        repo.meta.orig_head = Some(head.clone());
        repo.set_head(other, &format!("merge {name}: Fast-forward"));
        repo.save()?;
        if !how.quiet {
            out!(io, "Updating {}..{}\nFast-forward", short(&head), short(other));
            stat_report(repo, &ours, &theirs, io)?;
        }
        return Ok(());
    }
    if how.ff_only {
        return Err(Fail::fatal("Not possible to fast-forward, aborting."));
    }
    if bases.is_empty() && !how.unrelated {
        return Err(Fail::fatal("refusing to merge unrelated histories"));
    }
    let base = match bases.first() {
        Some(b) => repo.tree(b)?,
        None => Default::default(),
    };
    let merged = merge_trees(repo, &base, &ours, &theirs, ("HEAD", name))?;
    check_out(repo, &ours, &merged, "merge")?;
    let message = how.message.clone().unwrap_or_else(|| {
        let what = if repo.meta.branches.contains_key(&format!("refs/heads/{name}")) {
            format!("branch '{name}'")
        } else if repo.meta.branches.contains_key(&format!("refs/remotes/{name}")) {
            format!("remote-tracking branch '{name}'")
        } else if repo.meta.branches.contains_key(&format!("refs/tags/{name}")) {
            format!("tag '{name}'")
        } else {
            format!("commit '{name}'")
        };
        let into = repo.branch().filter(|b| b != "main" && b != "master").map_or_else(String::new, |b| format!(" into {b}"));
        format!("Merge {what}{into}")
    });
    let message = super::repo::clean_message(&message);
    repo.meta.orig_head = Some(head.clone());
    if !how.quiet { say_notes(io, &merged.notes); }
    if !how.squash {
        repo.meta.op = json!({ "kind": "merge", "current": other, "orig_head": head, "message": message });
    }
    if !merged.conflicts.is_empty() {
        if how.squash { repo.meta.op = json!({ "kind": "squash", "message": message }); }
        repo.save()?;
        if !how.quiet { out!(io, "Automatic merge failed; fix conflicts and then commit the result."); }
        return Err(Fail::silent(1));
    }
    if how.squash {
        repo.meta.op = json!({ "kind": "squash", "message": message });
        repo.save()?;
        note!(io, "Automatic merge went well; stopped before committing as requested");
        if !how.quiet { out!(io, "Squash commit -- not updating HEAD"); }
        return Ok(());
    }
    if how.no_commit {
        repo.save()?;
        note!(io, "Automatic merge went well; stopped before committing as requested");
        return Ok(());
    }
    let (author, committer) = (repo.identity("AUTHOR")?, repo.identity("COMMITTER")?);
    let files = repo.meta.index.clone();
    let sha = repo.write_commit(&files, vec![head, other.to_string()], author, committer, &message)?;
    repo.meta.op = Value::Null;
    repo.set_head(&sha, &format!("merge {name}: Merge made by the 'ort' strategy."));
    repo.save()?;
    if !how.quiet {
        out!(io, "Merge made by the 'ort' strategy.");
        stat_report(repo, &ours, &*repo.tree(&sha)?, io)?;
    }
    Ok(())
}

pub fn merge(io: &mut Io, args: &[String]) -> Res {
    let o = parse("merge", "no-ff ff ff-only m|message= no-edit q|quiet abort continue quit squash no-commit stat no-verify allow-unrelated-histories", args)?;
    let mut repo = io.ctx.repo()?;
    if o.has("abort") || o.has("quit") {
        if repo.meta.op["kind"] != "merge" {
            return Err(Fail::fatal("There is no merge to abort (MERGE_HEAD missing)."));
        }
        if o.has("abort") {
            let head = repo.head_tree()?;
            reset_to(&mut repo, &head)?;
        }
        repo.meta.op = Value::Null;
        return repo.save();
    }
    if o.has("continue") {
        if repo.meta.op["kind"] != "merge" {
            return Err(Fail::fatal("There is no merge in progress (MERGE_HEAD missing)."));
        }
        return work::commit(io, &[]);
    }
    let words = o.all();
    let [name] = words.as_slice() else {
        return Err(Fail::usage(if words.is_empty() { "usage: git merge [<options>] <commit>" } else { "merging more than one commit at once is not supported" }));
    };
    let other = repo.resolve(name).ok_or_else(|| Fail::new(1, format!("merge: {name} - not something we can merge")))?;
    let how = MergeHow {
        no_ff: o.has("no-ff"),
        ff_only: o.has("ff-only"),
        squash: o.has("squash"),
        no_commit: o.has("no-commit"),
        quiet: o.has("quiet"),
        unrelated: o.has("allow-unrelated-histories"),
        message: o.has("message").then(|| o.values("message").join("\n\n")),
    };
    merge_commit(io, &mut repo, &other, name, how)
}

// --- cherry-pick, revert and rebase ------------------------------------------------------------

fn todo_of(op: &Value) -> Vec<String> {
    op["todo"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// Commit what the index holds as the replay of `original`.
fn commit_step(io: &mut Io, repo: &mut Repo, original: &str, kind: &str, message: &str, by_hand: bool) -> Res {
    let parent = repo.head();
    let author = match kind {
        "revert" => repo.identity("AUTHOR")?,
        _ => repo.commit(original)?.author.clone(),
    };
    let committer = repo.identity("COMMITTER")?;
    let files = repo.meta.index.clone();
    let sha = repo.write_commit(&files, parent.into_iter().collect(), author, committer, message)?;
    let subject = repo.commit(&sha)?.subject();
    let how = if kind == "rebase" { "rebase (pick)" } else { kind };
    repo.set_head(&sha, &format!("{how}: {subject}"));
    // A rebase reports only what was resolved by hand
    if (kind != "rebase" || by_hand) && repo.meta.op["quiet"] != true {
        work::commit_report(repo, &sha, kind != "rebase", io)?;
    }
    Ok(())
}

/// Replay the commits that are left. Stops, with the state saved, at the first conflict.
fn run_todo(io: &mut Io, repo: &mut Repo) -> Res {
    let kind = repo.meta.op["kind"].as_str().unwrap_or("").to_string();
    loop {
        let mut todo = todo_of(&repo.meta.op);
        if todo.is_empty() { break; }
        let sha = todo.remove(0);
        repo.meta.op["todo"] = json!(todo);
        let mut done: Vec<Value> = repo.meta.op["done"].as_array().cloned().unwrap_or_default();
        done.push(json!(sha));
        repo.meta.op["done"] = Value::Array(done);
        repo.meta.op["current"] = json!(sha);
        let commit = repo.commit(&sha)?.clone();
        let head = repo.head().ok_or_else(|| Fail::fatal("you do not have the initial commit yet"))?;
        let ours = repo.head_tree()?;
        let no_commit = repo.meta.op["no_commit"] == true;
        // A commit that already sits on HEAD needs no new one
        if kind == "rebase" && commit.parents.first() == Some(&head) {
            let to = repo.tree(&sha)?;
            repo.switch_tree(&ours, &to, "checkout")?;
            repo.set_head(&sha, &format!("rebase (pick): {}", commit.subject()));
            continue;
        }
        let parent = commit.parents.first().map(|p| repo.tree(p)).transpose()?.unwrap_or_default();
        let this = repo.tree(&sha)?;
        let subject = commit.subject();
        let (base, theirs, label) = if kind == "revert" {
            (this.clone(), parent, format!("parent of {} ({subject})", short(&sha)))
        } else {
            (parent, this.clone(), format!("{} ({subject})", short(&sha)))
        };
        let message = if kind == "revert" {
            let title = match subject.strip_prefix("Revert \"").and_then(|s| s.strip_suffix('"')) {
                Some(again) => format!("Reapply \"{again}\""),
                None => format!("Revert \"{subject}\""),
            };
            format!("{title}\n\nThis reverts commit {sha}.\n")
        } else if repo.meta.op["mark"] == true {
            format!("{}\n(cherry picked from commit {sha})\n", commit.full_message())
        } else {
            commit.full_message()
        };
        // With --no-commit each one builds on the index, not on HEAD
        let ours = if no_commit { std::rc::Rc::new(repo.meta.index.clone()) } else { ours };
        let merged = merge_trees(repo, &base, &ours, &theirs, ("HEAD", &label))?;
        check_out(repo, &ours, &merged, if kind == "revert" { "revert" } else { "cherry-pick" })?;
        if repo.meta.op["quiet"] != true { say_notes(io, &merged.notes); }
        if !merged.conflicts.is_empty() {
            repo.meta.op["message"] = json!(message);
            repo.save()?;
            let advice = match kind.as_str() {
                "rebase" => format!("error: could not apply {}... {subject}\nhint: Resolve all conflicts manually, mark them as resolved with\nhint: \"git add/rm <conflicted_files>\", then run \"git rebase --continue\".\nhint: You can instead skip this commit: run \"git rebase --skip\".\nhint: To abort and get back to the state before \"git rebase\", run \"git rebase --abort\".\nCould not apply {}... {subject}", short(&sha), short(&sha)),
                _ => format!("error: could not {} {}... {subject}\nhint: After resolving the conflicts, mark them with\nhint: \"git add/rm <pathspec>\", then run\nhint: \"git {kind} --continue\".\nhint: You can instead skip this commit with \"git {kind} --skip\".\nhint: To abort and get back to the state before \"git {kind}\",\nhint: run \"git {kind} --abort\".", if kind == "revert" { "revert" } else { "apply" }, short(&sha)),
            };
            return Err(Fail::new(1, advice));
        }
        if no_commit { continue; }
        let unchanged = repo.meta.index.len() == ours.len() && ours.iter().all(|(p, e)| same(Some(e), repo.meta.index.get(p)));
        if unchanged {
            if kind == "rebase" {
                note!(io, "dropping {sha} {subject} -- patch contents already upstream");
                continue;
            }
            repo.meta.op["message"] = json!(message);
            repo.save()?;
            let s = work::status(repo, true, &super::repo::Paths::all())?;
            work::long_status(repo, &s, false, io.out);
            return Err(Fail::new(1, format!("The previous {kind} is now empty, possibly due to conflict resolution.\nIf you wish to commit it anyway, use:\n\n    git commit --allow-empty\n\nOtherwise, please use 'git {kind} --skip'")));
        }
        commit_step(io, repo, &sha, &kind, &message, false)?;
    }
    if kind == "rebase" {
        let name = repo.meta.op["head_name"].as_str().unwrap_or("").to_string();
        let quiet = repo.meta.op["quiet"] == true;
        if let (true, Some(sha)) = (name.starts_with("refs/heads/"), repo.meta.detached.clone()) {
            repo.meta.branches.insert(name.clone(), sha.clone());
            repo.meta.head_ref = name.clone();
            repo.meta.detached = None;
            repo.log_head(&sha, &format!("rebase (finish): returning to {name}"));
        }
        if !quiet {
            let what = if name.starts_with("refs/heads/") { name } else { "detached HEAD".into() };
            note!(io, "Successfully rebased and updated {what}.");
        }
    }
    repo.meta.op = Value::Null;
    repo.save()
}

/// `--continue`, `--skip`, `--abort` and `--quit` of a replay.
fn resume(io: &mut Io, repo: &mut Repo, kind: &str, o: &Opts) -> Res {
    if repo.meta.op["kind"] != kind {
        return Err(if kind == "rebase" { Fail::fatal("no rebase in progress") } else { Fail::new(128, format!("error: no cherry-pick or revert in progress\nfatal: {kind} failed")) });
    }
    if o.has("quit") {
        repo.meta.op = Value::Null;
        return repo.save();
    }
    if o.has("abort") {
        let orig = repo.meta.op["orig_head"].as_str().unwrap_or("").to_string();
        let name = repo.meta.op["head_name"].as_str().unwrap_or("").to_string();
        let tree = repo.tree(&orig)?;
        reset_to(repo, &tree)?;
        if kind == "rebase" && name.starts_with("refs/heads/") {
            repo.meta.head_ref = name.clone();
            repo.meta.detached = None;
            repo.log_head(&orig, &format!("rebase (abort): returning to {name}"));
        } else {
            repo.set_head(&orig, &format!("{kind}: abort"));
        }
        repo.meta.op = Value::Null;
        return repo.save();
    }
    if o.has("skip") {
        let head = repo.head_tree()?;
        reset_to(repo, &head)?;
        return run_todo(io, repo);
    }
    if !repo.meta.unmerged.is_empty() {
        let files: String = repo.meta.unmerged.keys().map(|p| format!("{p}: needs merge\n")).collect();
        return Err(Fail::new(1, format!("{files}You must edit all merge conflicts and then\nmark them as resolved using git add")));
    }
    let head = repo.head_tree()?;
    let changed = head.len() != repo.meta.index.len() || head.iter().any(|(p, e)| !same(Some(e), repo.meta.index.get(p)));
    if changed {
        let current = repo.meta.op["current"].as_str().unwrap_or("").to_string();
        let message = repo.meta.op["message"].as_str().unwrap_or("").to_string();
        commit_step(io, repo, &current, kind, &super::repo::clean_message(&message), true)?;
    }
    run_todo(io, repo)
}

fn require_clean(repo: &Repo, what: &str) -> Res {
    if !repo.meta.unmerged.is_empty() {
        return Err(Fail::new(128, format!("error: {what} is not possible because you have unmerged files.\nfatal: Exiting because of an unresolved conflict.")));
    }
    let head = repo.head_tree()?;
    if !diff::against_work(repo, &repo.meta.index, &|_| true)?.is_empty() {
        return Err(Fail::new(1, format!("error: cannot {what}: You have unstaged changes.\nerror: Please commit or stash them.")));
    }
    if head.len() != repo.meta.index.len() || head.iter().any(|(p, e)| !same(Some(e), repo.meta.index.get(p))) {
        return Err(Fail::new(1, format!("error: cannot {what}: Your index contains uncommitted changes.\nerror: Please commit or stash them.")));
    }
    Ok(())
}

pub fn cherry_pick(io: &mut Io, args: &[String], revert: bool) -> Res {
    let kind = if revert { "revert" } else { "cherry-pick" };
    let o = parse(kind, "continue abort skip quit x n|no-commit no-edit", args)?;
    let mut repo = io.ctx.repo()?;
    if o.has("continue") || o.has("abort") || o.has("skip") || o.has("quit") {
        return resume(io, &mut repo, kind, &o);
    }
    if matches!(repo.meta.op["kind"].as_str(), Some("merge" | "rebase" | "cherry-pick" | "revert")) {
        return Err(Fail::new(128, format!("error: another operation is already in progress\nfatal: {kind} failed")));
    }
    let words = o.all();
    if words.is_empty() {
        return Err(Fail::usage(format!("usage: git {kind} <commit>...")));
    }
    let mut todo = Vec::new();
    for word in &words {
        if let Some((a, b)) = word.split_once("..") {
            let (a, b) = (repo.require(a)?, repo.require(if b.is_empty() { "HEAD" } else { b })?);
            let mut range: Vec<String> = history::walk(&repo, &history::Walk { include: vec![b], exclude: vec![a], topo: true, ..Default::default() })?.into_iter().map(|c| c.0).collect();
            if !revert { range.reverse(); }
            todo.extend(range);
        } else {
            todo.push(repo.resolve(word).ok_or_else(|| Fail::fatal(format!("bad revision '{word}'")))?);
        }
    }
    for sha in &todo {
        if repo.commit(sha)?.parents.len() > 1 {
            return Err(Fail::new(128, format!("error: commit {sha} is a merge but no -m option was given.\nfatal: {kind} failed")));
        }
    }
    if !diff::between(&repo, &*repo.head_tree()?, &repo.meta.index, &|_| true)?.is_empty() {
        return Err(Fail::new(128, format!("error: your local changes would be overwritten by {kind}.\nhint: commit your changes or stash them to proceed.\nfatal: {kind} failed")));
    }
    repo.meta.op = json!({
        "kind": kind, "todo": todo, "orig_head": repo.head(),
        "mark": o.has("x"), "no_commit": o.has("no-commit"),
    });
    match run_todo(io, &mut repo) {
        Err(e) if !repo.meta.unmerged.is_empty() || e.message.starts_with("The previous") => Err(e),
        Err(e) => {
            // Refused before anything changed
            repo.meta.op = Value::Null;
            Err(e)
        }
        ok => ok,
    }
}

pub fn rebase(io: &mut Io, args: &[String]) -> Res {
    let o = parse("rebase", "onto= continue abort skip quit q|quiet no-autosquash no-stat no-verify", args)?;
    let mut repo = io.ctx.repo()?;
    if o.has("continue") || o.has("abort") || o.has("skip") || o.has("quit") {
        return resume(io, &mut repo, "rebase", &o);
    }
    if repo.meta.op["kind"] == "rebase" {
        return Err(Fail::fatal("It seems that there is already a rebase-merge directory, and\nI wonder if you are in the middle of another rebase.  If that is the\ncase, please try\n\tgit rebase (--continue | --abort | --skip)"));
    }
    require_clean(&repo, "rebase")?;
    let words = o.all();
    if words.len() > 2 {
        return Err(Fail::usage("usage: git rebase [--onto <newbase>] [<upstream> [<branch>]]"));
    }
    let upstream = match words.first() {
        Some(w) => w.clone(),
        None => {
            let branch = repo.branch().unwrap_or_default();
            let remote = repo.config(&format!("branch.{branch}.remote"));
            let merge = repo.config(&format!("branch.{branch}.merge"));
            match (remote, merge) {
                (Some(r), Some(m)) => format!("{r}/{}", m.trim_start_matches("refs/heads/")),
                _ => return Err(Fail::new(1, "There is no tracking information for the current branch.\nPlease specify which branch you want to rebase against.")),
            }
        }
    };
    let upstream_sha = repo.resolve(&upstream).ok_or_else(|| Fail::fatal(format!("invalid upstream '{upstream}'")))?;
    let onto = match o.value("onto") {
        Some(rev) => repo.resolve(rev).ok_or_else(|| Fail::fatal(format!("Does not point to a valid commit '{rev}'")))?,
        None => upstream_sha.clone(),
    };
    if let Some(branch) = words.get(1) {
        work::switch_to(io, &mut repo, work::Switch { start: branch.clone(), create: None, detach: false, force: false, quiet: true })?;
    }
    let head = repo.head().ok_or_else(|| Fail::fatal("you do not have the initial commit yet"))?;
    let mut todo: Vec<String> = history::walk(&repo, &history::Walk { include: vec![head.clone()], exclude: vec![upstream_sha], topo: true, ..Default::default() })?
        .into_iter().map(|c| c.0)
        .collect();
    todo.reverse();
    let linear = todo.iter().all(|s| repo.meta.commits.get(s).is_some_and(|c| c.parents.len() < 2));
    let on_it = history::merge_bases(&repo, &onto, &head).first() == Some(&onto);
    let starts_there = todo.first().is_none_or(|s| repo.meta.commits.get(s).is_some_and(|c| c.parents.first() == Some(&onto)));
    if linear && on_it && starts_there && (o.value("onto").is_none() || !todo.is_empty() || head == onto) {
        if !o.has("quiet") {
            match repo.branch() {
                Some(b) => out!(io, "Current branch {b} is up to date."),
                None => out!(io, "HEAD is up to date."),
            }
        }
        return repo.save();
    }
    todo.retain(|s| repo.meta.commits.get(s).is_some_and(|c| c.parents.len() < 2));
    let name = if repo.meta.detached.is_some() { "detached HEAD".to_string() } else { repo.meta.head_ref.clone() };
    let from = repo.head_tree()?;
    let to = repo.tree(&onto)?;
    repo.switch_tree(&from, &to, "checkout")?;
    repo.meta.orig_head = Some(head.clone());
    repo.meta.detached = Some(onto.clone());
    repo.log_head(&onto, &format!("rebase (start): checkout {}", o.value("onto").unwrap_or(&upstream)));
    repo.meta.op = json!({ "kind": "rebase", "todo": todo, "orig_head": head, "head_name": name, "onto": onto, "quiet": o.has("quiet") });
    run_todo(io, &mut repo)
}

// --- stash -------------------------------------------------------------------------------------

fn stash_index(repo: &Repo, args: &[String]) -> Result<usize, Fail> {
    let n = match args.first().map(String::as_str) {
        None => 0,
        Some(a) => a.strip_prefix("stash@{").and_then(|r| r.strip_suffix('}')).unwrap_or(a).parse()
            .map_err(|_| Fail::new(1, format!("error: '{a}' is not a stash-like commit")))?,
    };
    if repo.meta.stashes.is_empty() {
        return Err(Fail::new(1, "No stash entries found."));
    }
    if n >= repo.meta.stashes.len() {
        return Err(Fail::new(1, format!("error: stash@{{{n}}} is not a valid reference")));
    }
    Ok(n)
}

fn drop_stash(io: &mut Io, repo: &mut Repo, n: usize, quiet: bool) {
    let (sha, _) = repo.meta.stashes.remove(n);
    if !quiet { out!(io, "Dropped refs/stash@{{{n}}} ({sha})"); }
}

fn stash_push(io: &mut Io, repo: &mut Repo, args: &[String]) -> Res {
    let o = parse("stash push", "q|quiet m|message= u|include-untracked k|keep-index", args)?;
    if !repo.meta.unmerged.is_empty() {
        let files: String = repo.meta.unmerged.keys().map(|p| format!("{p}: needs merge\n")).collect();
        return Err(Fail::new(1, format!("{files}error: could not write index")));
    }
    let head_sha = repo.head().ok_or_else(|| Fail::fatal("You do not have the initial commit yet"))?;
    let paths = repo.paths(&o.all())?;
    let head = repo.head_tree()?;
    let mut work_tree = repo.meta.index.clone();
    let mut changed: BTreeSet<String> = head.keys().chain(repo.meta.index.keys())
        .filter(|p| paths.matches(p) && !same(head.get(*p), repo.meta.index.get(*p))).cloned().collect();
    for c in diff::against_work(repo, &repo.meta.index, &|p| paths.matches(p))? {
        match &c.new {
            Some(new) => { work_tree.insert(c.path.clone(), repo.write_blob(&new.data, &new.mode)?); }
            None => { work_tree.remove(&c.path); }
        }
        changed.insert(c.path);
    }
    let mut extra = Tree::new();
    if o.has("include-untracked") {
        for path in repo.untracked(false).0.into_iter().filter(|p| paths.matches(p)) {
            if let Some((mode, data)) = repo.work_file(&path)? {
                extra.insert(path, repo.write_blob(&data, &mode)?);
            }
        }
    }
    if changed.is_empty() && extra.is_empty() {
        if !o.has("quiet") { out!(io, "No local changes to save"); }
        return Ok(());
    }
    let branch = repo.branch().unwrap_or_else(|| "(no branch)".into());
    let at = format!("{branch}: {} {}", short(&head_sha), repo.commit(&head_sha)?.subject());
    let title = match o.value("message") {
        Some(m) => format!("On {branch}: {m}"),
        None => format!("WIP on {at}"),
    };
    let (author, committer) = (repo.identity("AUTHOR")?, repo.identity("COMMITTER")?);
    let index = repo.meta.index.clone();
    let staged = repo.write_commit(&index, vec![head_sha.clone()], author.clone(), committer.clone(), &format!("index on {at}\n"))?;
    let mut parents = vec![head_sha, staged];
    if !extra.is_empty() {
        parents.push(repo.write_commit(&extra, Vec::new(), author.clone(), committer.clone(), &format!("untracked files on {at}\n"))?);
    }
    // A message of one's own is stored without a final newline
    let text = if o.value("message").is_some() { title.clone() } else { format!("{title}\n") };
    let sha = repo.write_commit(&work_tree, parents, author, committer, &text)?;
    repo.meta.stashes.insert(0, (sha, title.clone()));
    let keep = o.has("keep-index").then(|| repo.meta.index.clone());
    for path in &changed {
        let to = keep.as_ref().map_or_else(|| head.get(path), |i| i.get(path));
        match to {
            Some(e) => {
                let bytes = repo.blob(e)?;
                repo.write_file(path, &bytes, &e.mode)?;
                repo.meta.index.insert(path.clone(), e.clone());
            }
            None => {
                repo.meta.index.remove(path);
                repo.remove_file(path);
            }
        }
    }
    for path in extra.keys() { repo.remove_file(path); }
    if paths.is_empty() {
        let head_sha = repo.head().unwrap_or_default();
        repo.log_head(&head_sha, "reset: moving to HEAD");
    }
    repo.save()?;
    if !o.has("quiet") { out!(io, "Saved working directory and index state {title}"); }
    Ok(())
}

fn stash_apply(io: &mut Io, repo: &mut Repo, args: &[String], pop: bool) -> Res {
    let o = parse("stash apply", "q|quiet index", args)?;
    let n = stash_index(repo, &o.all())?;
    let sha = repo.meta.stashes[n].0.clone();
    let commit = repo.commit(&sha)?.clone();
    let base_sha = commit.parents.first().cloned().unwrap_or_default();
    let base = repo.tree(&base_sha)?;
    let theirs = repo.tree(&sha)?;
    let ours = repo.meta.index.clone();
    if !repo.meta.unmerged.is_empty() {
        return Err(Fail::new(1, "error: could not write index: you have unmerged files"));
    }
    let merged = merge_trees(repo, &base, &ours, &theirs, ("Updated upstream", "Stashed changes"))?;
    let paths: BTreeSet<&String> = super::set_of(ours.keys().chain(merged.files.keys()).filter(|p| !same(ours.get(*p), merged.files.get(*p))).chain(merged.conflicts.keys()));
    let mut dirty = Vec::new();
    for &path in &paths {
        let clean = match (repo.work_file(path)?, ours.get(path)) {
            (None, _) => true,
            (Some(_), Some(e)) => repo.work_is(path, e)?,
            (Some((_, data)), None) => merged.files.get(path).is_some_and(|e| e.sha == super::repo::git_object_sha("blob", &data)),
        };
        if !clean { dirty.push(format!("\t{path}\n")); }
    }
    if !dirty.is_empty() {
        return Err(Fail::new(1, format!("error: Your local changes to the following files would be overwritten by merge:\n{}Please commit your changes or stash them before you merge.\nAborting\nThe stash entry is kept in case you need it again.", dirty.concat())));
    }
    let untracked = commit.parents.get(2).map(|p| repo.tree(p)).transpose()?.unwrap_or_default();
    for path in untracked.keys() {
        if repo.work_file(path)?.is_some() {
            return Err(Fail::new(1, format!("{path} already exists, no checkout\nerror: could not restore untracked files from stash\nThe stash entry is kept in case you need it again.")));
        }
    }
    let wanted_index = if o.has("index") { commit.parents.get(1).map(|p| repo.tree(p)).transpose()? } else { None };
    for &path in &paths {
        match merged.conflicts.get(path) {
            Some(c) => {
                let bytes = repo.blob(&c.work)?;
                repo.write_file(path, &bytes, &c.work.mode)?;
                repo.meta.index.remove(path);
                repo.meta.unmerged.insert(path.clone(), c.stages.clone());
            }
            None => match merged.files.get(path) {
                Some(e) => {
                    let bytes = repo.blob(e)?;
                    repo.write_file(path, &bytes, &e.mode)?;
                    // A new file stays staged, a change to a tracked one does not
                    if !ours.contains_key(path) { repo.meta.index.insert(path.clone(), e.clone()); }
                }
                None => repo.remove_file(path),
            },
        }
    }
    if let Some(wanted) = wanted_index {
        let staged: Vec<String> = base.keys().chain(wanted.keys()).filter(|p| !same(base.get(*p), wanted.get(*p))).cloned().collect();
        for path in staged {
            match wanted.get(&path) {
                Some(e) => { repo.meta.index.insert(path, e.clone()); }
                None => { repo.meta.index.remove(&path); }
            }
        }
    }
    for (path, e) in untracked.iter() {
        let bytes = repo.blob(e)?;
        repo.write_file(path, &bytes, &e.mode)?;
    }
    let quiet = o.has("quiet");
    if !quiet { say_notes(io, &merged.notes); }
    if !merged.conflicts.is_empty() {
        repo.save()?;
        if !quiet {
            let s = work::status(repo, true, &super::repo::Paths::all())?;
            work::long_status(repo, &s, false, io.out);
        }
        if pop { note!(io, "The stash entry is kept in case you need it again."); }
        return Err(Fail::silent(1));
    }
    if !quiet {
        let s = work::status(repo, true, &super::repo::Paths::all())?;
        work::long_status(repo, &s, false, io.out);
    }
    if pop { drop_stash(io, repo, n, quiet); }
    repo.save()
}

pub fn stash(io: &mut Io, args: &[String]) -> Res {
    let mut repo = io.ctx.repo()?;
    let (sub, rest) = match args.first().map(String::as_str) {
        Some(s) if !s.starts_with('-') => (s, &args[1..]),
        _ => ("push", args),
    };
    match sub {
        "push" => stash_push(io, &mut repo, rest),
        "save" => {
            let o = parse("stash save", "q|quiet u|include-untracked k|keep-index", rest)?;
            let mut argv: Vec<String> = rest.iter().filter(|a| a.starts_with('-')).cloned().collect();
            if !o.args.is_empty() { argv.extend(["-m".to_string(), o.args.join(" ")]); }
            stash_push(io, &mut repo, &argv)
        }
        "pop" => stash_apply(io, &mut repo, rest, true),
        "apply" => stash_apply(io, &mut repo, rest, false),
        "list" => {
            parse("stash list", "", rest)?;
            for (i, (_, title)) in repo.meta.stashes.iter().enumerate() {
                out!(io, "stash@{{{i}}}: {title}");
            }
            Ok(())
        }
        "drop" => {
            let o = parse("stash drop", "q|quiet", rest)?;
            let n = stash_index(&repo, &o.all())?;
            drop_stash(io, &mut repo, n, o.has("quiet"));
            repo.save()
        }
        "clear" => {
            parse("stash clear", "", rest)?;
            repo.meta.stashes.clear();
            repo.save()
        }
        "show" => {
            let o = parse("stash show", work::DIFF_OPTIONS, rest)?;
            let n = stash_index(&repo, &o.all())?;
            let sha = repo.meta.stashes[n].0.clone();
            let mut format = Format::of(&o)?;
            if !format.any() { format.stat = true; }
            format.write(&history::changes_of(&repo, &sha, &|_| true)?, io.out);
            Ok(())
        }
        other => Err(Fail::usage(format!("unknown subcommand: git stash {other}"))),
    }
}

/// Who wrote a commit, for `am`.
pub fn author_of(name: &str, email: &str, at: i64, zone: &str) -> String {
    let parsed = signature(&format!("{name} <{email}> {at} {zone}"));
    format!("{} <{}> {} {}", parsed.name, parsed.email, parsed.at, parsed.zone)
}
