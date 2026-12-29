//! `git fsck`: every object that the refs, HEAD's reflog, the stashes and the index lead to is
//! there and has its id. Commits and tags are in the metadata file, files and folders in the
//! content store and `.git/cas`; what is said of them is what Git says of its own objects.

use super::repo::{git_object_sha, Entry, Repo};
use super::{note, out, parse, worktree, Fail, Io, Res};
use serde_json::Value;
use std::collections::{BTreeSet, HashSet, VecDeque};
use std::io::Write;

const CORRUPT: i32 = 1;
const UNREACHABLE: i32 = 2;

enum Object {
    Commit,
    Tag,
    Tree(Value),
    Blob(Entry),
}

impl Object {
    fn kind(&self) -> &'static str {
        match self {
            Object::Commit => "commit",
            Object::Tag => "tag",
            Object::Tree(_) => "tree",
            Object::Blob(_) => "blob",
        }
    }
}

struct Link {
    sha: String,
    object: Object,
    /// What names it, where that is another object.
    from: Option<(&'static str, String)>,
}

enum Broken {
    Missing,
    /// What is wrong with what is there.
    Corrupt(String),
}

fn mismatch(actual: &str, at: &str) -> Broken {
    Broken::Corrupt(format!("error: {actual}: hash-path mismatch, found at: {at}"))
}

/// Read an object and check it, and say what it names.
fn read(repo: &Repo, sha: &str, object: &Object) -> Result<Vec<(String, Object)>, Broken> {
    match object {
        Object::Commit => {
            let commit = repo.meta.commits.get(sha).ok_or(Broken::Missing)?;
            let mut header = format!("tree {}\n", commit.tree_sha);
            for parent in &commit.parents {
                header.push_str(&format!("parent {parent}\n"));
            }
            let raw = commit.raw();
            let actual = git_object_sha("commit", &raw);
            if actual != sha || !raw.starts_with(header.as_bytes()) {
                return Err(mismatch(&actual, ".git/chronolog.json"));
            }
            let tree = (commit.tree_sha.clone(), Object::Tree(commit.tree_ref.clone()));
            Ok(std::iter::once(tree).chain(commit.parents.iter().map(|p| (p.clone(), Object::Commit))).collect())
        }
        Object::Tag => {
            let raw = repo.meta.tags.get(sha).ok_or(Broken::Missing)?;
            let actual = git_object_sha("tag", raw.as_bytes());
            if actual != sha {
                return Err(mismatch(&actual, ".git/chronolog.json"));
            }
            let target = raw.lines().find_map(|l| l.strip_prefix("object "));
            Ok(target.map(|t| (t.to_string(), if repo.meta.tags.contains_key(t) { Object::Tag } else { Object::Commit })).into_iter().collect())
        }
        Object::Tree(tree_ref) => {
            let entries = repo.tree_level(sha, tree_ref).map_err(|fail| {
                if fail.message.starts_with("git: missing local object") {
                    return Broken::Missing;
                }
                let at = chronolog_proc_sdk::content_list::hash_of(tree_ref).unwrap_or_default();
                Broken::Corrupt(format!("error: {sha}: object corrupt or missing: .git/cas/{at}"))
            })?;
            // A submodule's commit is in its own repository
            Ok(entries.into_iter().filter(|e| e.1 != "160000").map(|(_, mode, child, at)| {
                if mode == "40000" {
                    return (child, Object::Tree(at));
                }
                let cas_hash = at["hash"].as_str().unwrap_or("").to_string();
                let bytes = at["bytes"].as_u64().unwrap_or(0) as usize;
                (child.clone(), Object::Blob(Entry { mode, sha: child, cas_hash, bytes }))
            }).collect())
        }
        Object::Blob(entry) => {
            let bytes = repo.read_cas(&entry.cas_hash).map_err(|_| Broken::Missing)?;
            let actual = git_object_sha("blob", &bytes);
            if actual != sha {
                return Err(mismatch(&actual, &format!(".git/cas/{}", entry.cas_hash)));
            }
            Ok(Vec::new())
        }
    }
}

pub fn fsck(io: &mut Io, args: &[String]) -> Res {
    let o = parse("fsck", "full no-full strict progress no-progress dangling no-dangling reflogs no-reflogs", args)?;
    if !o.all().is_empty() {
        return Err(Fail::usage("git fsck: naming objects is not supported"));
    }
    let mut repo = io.ctx.repo()?;
    // What is on the drive is what a later command finds
    repo.drive_first = true;
    let reflogs = o.last(&["reflogs", "no-reflogs"]) != Some("no-reflogs");

    let mut code = 0;
    let mut roots: VecDeque<Link> = VecDeque::new();
    // A ref or a reflog entry that names nothing is said here and leads nowhere
    let mut root = |io: &mut Io, sha: &str, name: &str, what: &str, code: &mut i32| {
        let object = if repo.meta.tags.contains_key(sha) {
            Object::Tag
        } else if repo.meta.commits.contains_key(sha) {
            Object::Commit
        } else {
            note!(io, "error: {name}: invalid {what} {sha}");
            *code |= UNREACHABLE;
            return false;
        };
        roots.push_back(Link { sha: sha.to_string(), object, from: None });
        true
    };
    let mut named = false;
    for (name, sha) in &repo.meta.branches {
        named |= root(io, sha, name, "sha1 pointer", &mut code);
    }
    // Each working tree has its own HEAD, reflog and index
    let trees: Vec<(String, _)> = worktree::all(&repo).into_iter().map(|tree| {
        let head = match &tree.name {
            _ if tree.git_dir == repo.git_dir => "HEAD".to_string(),
            Some(name) => format!("worktrees/{name}/HEAD"),
            None => "main-worktree/HEAD".to_string(),
        };
        (head, tree.own)
    }).collect();
    for (head, own) in &trees {
        if let Some(sha) = own.detached.as_ref().or_else(|| repo.meta.branches.get(&own.head_ref)) {
            root(io, sha, head, "sha1 pointer", &mut code);
        }
    }
    for (sha, _) in repo.meta.stashes.iter().take(if reflogs { usize::MAX } else { 1 }) {
        root(io, sha, "refs/stash", "sha1 pointer", &mut code);
    }
    for (head, own) in trees.iter().filter(|_| reflogs) {
        for (sha, _) in &own.reflog {
            root(io, sha, head, "reflog entry", &mut code);
        }
    }
    let staged = trees.iter().flat_map(|(_, own)| own.index.values().chain(own.unmerged.values().flatten().flatten()));
    for entry in staged.filter(|e| e.mode != "160000") {
        roots.push_back(Link { sha: entry.sha.clone(), object: Object::Blob(entry.clone()), from: None });
    }
    if !named {
        note!(io, "notice: No default references");
    }

    // What a partial commit leads to need not be here, so it comes last: an object that a complete
    // one also names is judged as that one's.
    let mut promised: VecDeque<Link> = VecDeque::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut missing: BTreeSet<(String, &'static str)> = BTreeSet::new();
    loop {
        let (link, excused) = match roots.pop_front() {
            Some(link) => (link, false),
            None => match promised.pop_front() {
                Some(link) => (link, true),
                None => break,
            },
        };
        if !seen.insert(link.sha.clone()) { continue; }
        match read(&repo, &link.sha, &link.object) {
            Ok(named) => {
                let kind = link.object.kind();
                let partial = kind == "commit" && repo.meta.partial.contains(&link.sha);
                for (sha, object) in named {
                    // A commit's parents and folder answer for themselves unless it is partial
                    let later = partial || excused && kind != "commit";
                    let queue = if later { &mut promised } else { &mut roots };
                    queue.push_back(Link { sha, object, from: Some((kind, link.sha.clone())) });
                }
            }
            Err(Broken::Missing) if excused => {}
            Err(broken) => {
                let kind = link.object.kind();
                match broken {
                    Broken::Corrupt(message) => {
                        note!(io, "{message}");
                        code |= CORRUPT;
                    }
                    Broken::Missing => {
                        if let Some((from, sha)) = &link.from {
                            out!(io, "broken link from {from:>7} {sha}\n              to {kind:>7} {}", link.sha);
                        }
                    }
                }
                code |= UNREACHABLE;
                missing.insert((link.sha, kind));
            }
        }
    }
    for (sha, kind) in missing {
        out!(io, "missing {kind} {sha}");
    }

    if o.last(&["dangling", "no-dangling"]) != Some("no-dangling") {
        // Of what nothing leads to, the ends: what none of the others names
        let commits = repo.meta.commits.keys().map(|sha| (sha, "commit"));
        let left: BTreeSet<(&String, &str)> = super::set_of(commits.chain(repo.meta.tags.keys().map(|sha| (sha, "tag"))).filter(|(sha, _)| !seen.contains(*sha)));
        let mut within: HashSet<String> = HashSet::new();
        for (sha, kind) in &left {
            let object = if *kind == "tag" { Object::Tag } else { Object::Commit };
            match read(&repo, sha, &object) {
                Ok(named) => within.extend(named.into_iter().map(|n| n.0)),
                Err(Broken::Corrupt(message)) => {
                    note!(io, "{message}");
                    code |= CORRUPT;
                }
                Err(Broken::Missing) => {}
            }
        }
        for (sha, kind) in left.iter().filter(|(sha, _)| !within.contains(*sha)) {
            out!(io, "dangling {kind} {sha}");
        }
    }
    if code == 0 { Ok(()) } else { Err(Fail::silent(code)) }
}
