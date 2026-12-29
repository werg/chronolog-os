//! `git worktree`, on Git's layout: a linked tree has a `.git` file that names its folder under
//! `.git/worktrees`, which holds its HEAD, index, reflog and unfinished merge or rebase.
//! Branches, commits, stashes and configuration are the repository's.

use super::repo::{self, norm_abs, Paths, Repo, RepoMeta};
use super::{note, out, parse, work, Fail, Io, Res};
use crate::{files as fs, links};
use std::io::Write;
use std::path::Path;

const USAGE: &str = "usage: git worktree add [-f] [--detach] [-q] [(-b | -B) <new-branch>] <path> [<commit-ish>]\n   or: git worktree list [--porcelain]\n   or: git worktree prune [-n] [-v]\n   or: git worktree remove [-f] <worktree>";

pub struct Worktree {
    /// Its name under `.git/worktrees`; the main one has none.
    pub name: Option<String>,
    pub path: String,
    pub git_dir: String,
    /// What it has of its own; the rest of this is empty.
    pub own: RepoMeta,
    /// Why `prune` would drop it.
    pub prunable: Option<&'static str>,
}

impl Worktree {
    fn branch(&self) -> Option<&str> {
        self.own.detached.is_none().then_some(self.own.head_ref.as_str())
    }

    /// Checked out here, or being rebased here.
    fn holds(&self, full: &str) -> bool {
        self.branch() == Some(full) || self.own.op["kind"] == "rebase" && self.own.op["head_name"] == full
    }
}

fn admin_dirs(repo: &Repo) -> String {
    format!("{}/worktrees", repo.common)
}

/// The main working tree, then the linked ones by name.
pub fn all(repo: &Repo) -> Vec<Worktree> {
    let main = Worktree {
        name: None,
        path: repo.common.strip_suffix("/.git").filter(|p| !p.is_empty()).unwrap_or("/").to_string(),
        git_dir: repo.common.clone(),
        own: repo.main_own().own(),
        prunable: None,
    };
    let mut names: Vec<String> = fs::read_dir(admin_dirs(repo)).map(|d| d.flatten().filter_map(|e| e.file_name().into_string().ok()).collect()).unwrap_or_default();
    super::sort_names(&mut names);
    let linked = names.into_iter().map(|name| {
        let git_dir = format!("{}/{name}", admin_dirs(repo));
        let link = fs::read_to_string(format!("{git_dir}/gitdir")).ok();
        let path = link.as_deref().map(|l| l.trim_end().strip_suffix("/.git").unwrap_or(l.trim_end()).to_string()).unwrap_or_default();
        let prunable = if link.is_none() {
            Some("gitdir file does not exist")
        } else {
            (!Path::new(&format!("{path}/.git")).exists()).then_some("gitdir file points to non-existent location")
        };
        let own = if git_dir == repo.git_dir { repo.meta.own() } else { repo::read_meta(&git_dir).unwrap_or_else(|_| RepoMeta::new("main")) };
        Worktree { name: Some(name), path, git_dir, own, prunable }
    });
    std::iter::once(main).chain(linked).collect()
}

/// Where a branch is checked out, in this tree or, without `here`, only in another.
pub fn holder(repo: &Repo, full: &str, here: bool) -> Option<String> {
    all(repo).into_iter().find(|w| w.holds(full) && (here || w.git_dir != repo.git_dir)).map(|w| w.path)
}

/// Refuse to take a branch that another tree has.
pub fn claim(repo: &Repo, name: &str) -> Res {
    match holder(repo, &format!("refs/heads/{name}"), false) {
        Some(at) => Err(Fail::fatal(format!("'{name}' is already used by worktree at '{at}'"))),
        None => Ok(()),
    }
}

/// A branch has a new name: the other trees that are on it follow.
pub fn renamed(repo: &mut Repo, from: &str, to: &str) -> Res {
    for mut tree in all(repo) {
        if tree.git_dir == repo.git_dir || tree.branch() != Some(from) { continue; }
        tree.own.head_ref = to.to_string();
        match tree.name {
            Some(_) => repo::write_worktree(&tree.git_dir, &tree.own)?,
            None => repo.main_own_mut().head_ref = to.to_string(),
        }
    }
    Ok(())
}

pub fn worktree(io: &mut Io, args: &[String]) -> Res {
    let Some((verb, rest)) = args.split_first() else {
        return Err(Fail::new(129, format!("error: need a subcommand\n{USAGE}")));
    };
    match verb.as_str() {
        "add" => add(io, rest),
        "list" => list(io, rest),
        "remove" => remove(io, rest),
        "prune" => prune(io, rest),
        "lock" | "unlock" | "move" | "repair" => Err(Fail::usage(format!("git worktree {verb}: this built-in git does not support it"))),
        other => Err(Fail::new(129, format!("error: unknown subcommand: `{other}'\n{USAGE}"))),
    }
}

fn add(io: &mut Io, args: &[String]) -> Res {
    let o = parse("worktree add", "b= B= d|detach f|force q|quiet", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let (arg, start) = match words.as_slice() {
        [path] => (path, None),
        [path, start] => (path, Some(start.as_str())),
        _ => return Err(Fail::new(129, USAGE)),
    };
    let (detach, force, quiet, reset) = (o.has("detach"), o.has("force"), o.has("quiet"), o.has("B"));
    if usize::from(o.has("b")) + usize::from(reset) + usize::from(detach) > 1 {
        return Err(Fail::fatal("options '-b', '-B', and '--detach' cannot be used together"));
    }
    let dest = norm_abs(&io.ctx.cwd, arg);
    let dest = links::resolved(&dest).unwrap_or(dest);
    let base = dest.rsplit('/').next().unwrap_or_default().to_string();
    let exists = |repo: &Repo, name: &str| repo.meta.branches.contains_key(&format!("refs/heads/{name}"));
    let resolve = |repo: &Repo, spec: &str| repo.resolve(spec).ok_or_else(|| Fail::fatal(format!("invalid reference: {spec}")));
    let tracking = |repo: &Repo, name: &str| {
        let mut hits = repo.meta.branches.keys().filter_map(|full| full.strip_prefix("refs/remotes/")).filter(|far| far.split_once('/').is_some_and(|(_, b)| b == name));
        hits.next().filter(|_| hits.next().is_none()).map(str::to_string)
    };
    // The branch the new tree is on, the commit it starts at, whether the branch is made, and what it follows
    let mut upstream = None;
    let (branch, sha, made) = if let Some(name) = o.value("B").or_else(|| o.value("b")) {
        let start = start.unwrap_or("HEAD");
        upstream = repo.meta.branches.contains_key(&format!("refs/remotes/{start}")).then(|| start.to_string());
        (Some(name.to_string()), resolve(&repo, start)?, true)
    } else if let Some(start) = start {
        if !detach && exists(&repo, start) {
            (Some(start.to_string()), resolve(&repo, start)?, false)
        } else if let Some(sha) = repo.resolve(start) {
            (None, sha, false)
        } else {
            upstream = tracking(&repo, start).filter(|_| !detach);
            let far = upstream.clone().ok_or_else(|| Fail::fatal(format!("invalid reference: {start}")))?;
            (Some(start.to_string()), resolve(&repo, &far)?, true)
        }
    } else if detach {
        (None, resolve(&repo, "HEAD")?, false)
    } else if exists(&repo, &base) {
        (Some(base.clone()), resolve(&repo, &base)?, false)
    } else {
        (Some(base.clone()), resolve(&repo, "HEAD")?, true)
    };
    if made {
        work::check_ref_name(branch.as_deref().unwrap_or_default())?;
    }
    let short = sha[..7.min(sha.len())].to_string();
    if !quiet {
        match &branch {
            Some(name) if made && reset && exists(&repo, name) => {
                let was = &repo.meta.branches[&format!("refs/heads/{name}")];
                note!(io, "Preparing worktree (resetting branch '{name}'; was at {})", &was[..7.min(was.len())]);
            }
            Some(name) if made => note!(io, "Preparing worktree (new branch '{name}')"),
            Some(name) => note!(io, "Preparing worktree (checking out '{name}')"),
            None => note!(io, "Preparing worktree (detached HEAD {short})"),
        }
    }
    if Path::new(&dest).exists() && !fs::read_dir(&dest).is_ok_and(|mut d| d.next().is_none()) {
        return Err(Fail::fatal(format!("'{arg}' already exists")));
    }
    let registered = all(&repo).into_iter().find(|w| w.name.is_some() && w.path == dest);
    if let Some(old) = registered {
        if !force {
            return Err(Fail::fatal(format!("'{arg}' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear")));
        }
        let _ = fs::remove_dir_all(&old.git_dir);
    }
    if let Some(name) = &branch {
        let full = format!("refs/heads/{name}");
        if made && !reset && exists(&repo, name) {
            return Err(Fail::new(255, format!("fatal: a branch named '{name}' already exists")));
        }
        if let Some(at) = holder(&repo, &full, true).filter(|_| !force) {
            return Err(Fail::fatal(format!("'{name}' is already used by worktree at '{at}'")));
        }
        if made {
            repo.meta.branches.insert(full, sha.clone());
            if let Some((remote, theirs)) = upstream.as_deref().and_then(|far| far.split_once('/')) {
                work::set_upstream(&mut repo, name, remote, theirs);
                if !quiet { out!(io, "branch '{name}' set up to track '{remote}/{theirs}'."); }
            }
            repo.save()?;
        }
    }
    let mut id = base.clone();
    let mut n = 0;
    while Path::new(&format!("{}/{id}", admin_dirs(&repo))).exists() {
        n += 1;
        id = format!("{base}{n}");
    }
    let git_dir = format!("{}/{id}", admin_dirs(&repo));
    let write = |path: String, text: String| fs::write(&path, text).map_err(|e| Fail::fatal(format!("could not write {path}: {e}")));
    for dir in [&dest, &git_dir] {
        fs::create_dir_all(dir).map_err(|e| Fail::fatal(format!("could not create directory of '{dir}': {e}")))?;
    }
    write(format!("{dest}/.git"), format!("gitdir: {git_dir}\n"))?;
    write(format!("{git_dir}/gitdir"), format!("{dest}/.git\n"))?;
    write(format!("{git_dir}/commondir"), "../..\n".to_string())?;
    let mut own = RepoMeta::new("main");
    match &branch {
        Some(name) => own.head_ref = format!("refs/heads/{name}"),
        None => own.detached = Some(sha.clone()),
    }
    repo::write_worktree(&git_dir, &own)?;
    let mut tree = Repo::open(&dest, io.ctx.clone())?;
    let files = tree.tree(&sha)?;
    tree.force_tree(&files)?;
    tree.log_head(&sha, "reset: moving to HEAD");
    tree.save()?;
    if !quiet {
        out!(io, "HEAD is now at {short} {}", tree.commit(&sha)?.subject());
    }
    Ok(())
}

fn list(io: &mut Io, args: &[String]) -> Res {
    let o = parse("worktree list", "porcelain", args)?;
    let repo = io.ctx.repo()?;
    let trees = all(&repo);
    let width = trees.iter().map(|w| w.path.chars().count()).max().unwrap_or(0);
    for tree in &trees {
        let sha = tree.own.detached.clone().or_else(|| repo.meta.branches.get(&tree.own.head_ref).cloned()).unwrap_or_else(|| "0".repeat(40));
        if o.has("porcelain") {
            out!(io, "worktree {}\nHEAD {sha}", tree.path);
            match tree.branch() {
                Some(branch) => out!(io, "branch {branch}"),
                None => out!(io, "detached"),
            }
            if let Some(why) = tree.prunable { out!(io, "prunable {why}"); }
            out!(io, "");
        } else {
            let on = tree.branch().map_or_else(|| "(detached HEAD)".to_string(), |b| format!("[{}]", b.trim_start_matches("refs/heads/")));
            let mark = if tree.prunable.is_some() { " prunable" } else { "" };
            out!(io, "{:<width$} {} {on}{mark}", tree.path, &sha[..7.min(sha.len())]);
        }
    }
    Ok(())
}

/// Forget a linked tree.
fn forget(repo: &Repo, git_dir: &str) -> Res {
    fs::remove_dir_all(git_dir).map_err(|e| Fail::fatal(format!("failed to delete '{git_dir}': {e}")))?;
    // The folder of them goes with the last
    let _ = fs::remove_dir(admin_dirs(repo));
    Ok(())
}

fn remove(io: &mut Io, args: &[String]) -> Res {
    let o = parse("worktree remove", "f|force", args)?;
    let repo = io.ctx.repo()?;
    let words = o.all();
    let [arg] = words.as_slice() else { return Err(Fail::new(129, USAGE)) };
    let mut trees = all(&repo);
    // The end of a path names a tree where only one ends so
    let ends: Vec<usize> = (0..trees.len()).filter(|&i| trees[i].path == *arg || trees[i].path.ends_with(&format!("/{arg}"))).collect();
    let at = match ends.as_slice() {
        [one] => Some(*one),
        _ => {
            let path = norm_abs(&io.ctx.cwd, arg);
            let path = links::resolved(&path).unwrap_or(path);
            trees.iter().position(|w| w.path == path)
        }
    };
    let tree = trees.swap_remove(at.ok_or_else(|| Fail::fatal(format!("'{arg}' is not a working tree")))?);
    if tree.name.is_none() {
        return Err(Fail::fatal(format!("'{arg}' is a main working tree")));
    }
    // Only a folder that says it is this tree is taken away
    if repo::linked_git_dir(&tree.path).as_ref() == Some(&tree.git_dir) {
        if !o.has("force") {
            let s = work::status(&Repo::open(&tree.path, io.ctx.clone())?, true, &Paths::all())?;
            if !(s.staged.is_empty() && s.unstaged.is_empty() && s.unmerged.is_empty() && s.untracked.is_empty()) {
                return Err(Fail::fatal(format!("'{arg}' contains modified or untracked files, use --force to delete it")));
            }
        }
        fs::remove_dir_all(&tree.path).map_err(|e| Fail::fatal(format!("failed to delete '{}': {e}", tree.path)))?;
    }
    forget(&repo, &tree.git_dir)
}

fn prune(io: &mut Io, args: &[String]) -> Res {
    let o = parse("worktree prune", "n|dry-run v|verbose", args)?;
    let repo = io.ctx.repo()?;
    for tree in all(&repo) {
        let (Some(name), Some(why)) = (&tree.name, tree.prunable) else { continue };
        if o.has("dry-run") || o.has("verbose") { note!(io, "Removing worktrees/{name}: {why}"); }
        if !o.has("dry-run") { forget(&repo, &tree.git_dir)?; }
    }
    Ok(())
}
