//! Remotes: a `chronolog/source` topic, or another repository on the drive.

use super::repo::{commit_of, norm_abs, Commit, Repo};
use super::sequence::{self, MergeHow};
use super::{history, note, out, parse, work, Fail, Io, Res};
use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use crate::files as fs;
use std::io::Write;
use std::path::Path;

fn short(sha: &str) -> &str {
    &sha[..7.min(sha.len())]
}

fn topic_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let stripped = ["chronolog::", "chronolog://", "tendril::", "tendril://"].iter()
        .find_map(|p| trimmed.strip_prefix(p))
        .unwrap_or(trimmed)
        .trim_start_matches('/');
    if stripped.is_empty() || stripped == "self" { "source".to_string() } else { stripped.to_string() }
}

/// The folder of a remote that is a repository on the drive.
fn local_path(base: &str, url: &str) -> Option<String> {
    if url.contains("::") || url.contains("://") { return None; }
    let path = norm_abs(base, url.strip_suffix("/.git").unwrap_or(url));
    Path::new(&format!("{}/.git/chronolog.json", path.trim_end_matches('/'))).is_file().then_some(path)
}

enum Remote {
    Local(Box<Repo>),
    Topic(String),
}

impl Remote {
    fn open(io: &Io, base: &str, url: &str) -> Result<Remote, Fail> {
        // An unset variable in quotes names nothing, not the folder or a topic
        if url.is_empty() {
            return Err(Fail::fatal("The empty string is not a valid path"));
        }
        if let Some(path) = local_path(base, url) {
            return Ok(Remote::Local(Box::new(Repo::open(&path, io.ctx.clone())?)));
        }
        if url.starts_with(['/', '.']) {
            return Err(Fail::fatal(format!("'{url}' does not appear to be a git repository")));
        }
        Ok(Remote::Topic(topic_from_url(url)))
    }

    /// Its refs by name, and the branch a clone checks out.
    fn refs(&self) -> Result<(BTreeMap<String, String>, String), Fail> {
        match self {
            Remote::Local(repo) => {
                let refs = super::map_of(repo.meta.branches.iter().filter(|(n, _)| !n.starts_with("refs/remotes/")).map(|(n, s)| (n.clone(), s.clone())));
                Ok((refs, repo.branch().unwrap_or_else(|| "main".into())))
            }
            Remote::Topic(topic) => {
                let value = sdk::query_source(topic, &json!({ "kind": "refs" }))?;
                let refs = value["refs"].as_array().map(|a| super::map_of(a.iter().filter_map(|r| Some((r["name"].as_str()?.to_string(), r["sha"].as_str()?.to_string()))))).unwrap_or_default();
                Ok((refs, value["defaultBranch"].as_str().unwrap_or("main").to_string()))
            }
        }
    }

    /// Bring the history of `tip`, and its files, into `into`.
    fn fetch(&self, into: &mut Repo, tip: &str) -> Res {
        match self {
            Remote::Local(from) => {
                let cache = from.full(".git/cas");
                if let Ok(entries) = fs::read_dir(&cache) {
                    let _ = fs::create_dir_all(into.full(".git/cas"));
                    for entry in entries.flatten() {
                        let to = into.full(&format!(".git/cas/{}", entry.file_name().to_string_lossy()));
                        if !Path::new(&to).exists() {
                            fs::copy(entry.path(), &to).map_err(|e| Fail::fatal(format!("could not copy objects: {e}")))?;
                        }
                    }
                }
                if let Some(raw) = from.meta.tags.get(tip) { into.meta.tags.insert(tip.to_string(), raw.clone()); }
                for sha in history::reachable(from, &[tip.to_string()]) {
                    if let Some(c) = from.meta.commits.get(&sha) {
                        if from.meta.partial.contains(&sha) && !into.meta.commits.contains_key(&sha) { into.meta.partial.insert(sha.clone()); }
                        into.meta.commits.entry(sha).or_insert_with(|| c.clone());
                    }
                }
            }
            Remote::Topic(topic) => {
                if into.meta.commits.contains_key(tip) { return Ok(()); }
                let log = sdk::query_source(topic, &json!({ "kind": "log", "ref": tip, "limit": 64 }))?;
                for c in log["commits"].as_array().into_iter().flatten() {
                    let commit: Commit = commit_of(c["sha"].as_str().unwrap_or(""), c);
                    // Only the tip's files are brought, and history only so far back
                    if commit.sha != tip && !into.meta.commits.contains_key(&commit.sha) { into.meta.partial.insert(commit.sha.clone()); }
                    into.meta.commits.insert(commit.sha.clone(), commit);
                }
                if into.meta.commits.contains_key(tip) { into.materialize(tip)?; }
            }
        }
        Ok(())
    }
}

pub fn remote(io: &mut Io, args: &[String]) -> Res {
    let o = parse("remote", "v|verbose push", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let missing = |name: &str| Fail::new(2, format!("error: No such remote: '{name}'"));
    match words.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => {
            for (name, url) in &repo.meta.remotes {
                if o.has("verbose") { out!(io, "{name}\t{url} (fetch)\n{name}\t{url} (push)"); } else { out!(io, "{name}"); }
            }
            return Ok(());
        }
        ["add", name, url] => {
            if repo.meta.remotes.contains_key(*name) {
                return Err(Fail::new(3, format!("error: remote {name} already exists.")));
            }
            repo.meta.remotes.insert(name.to_string(), url.to_string());
        }
        ["set-url", name, url] => {
            *repo.meta.remotes.get_mut(*name).ok_or_else(|| missing(name))? = url.to_string();
        }
        ["get-url", name] => {
            out!(io, "{}", repo.meta.remotes.get(*name).ok_or_else(|| missing(name))?);
            return Ok(());
        }
        ["remove" | "rm", name] => {
            repo.meta.remotes.remove(*name).ok_or_else(|| missing(name))?;
            let prefix = format!("refs/remotes/{name}/");
            repo.meta.branches.retain(|r, _| !r.starts_with(&prefix));
        }
        ["rename", from, to] => {
            let url = repo.meta.remotes.remove(*from).ok_or_else(|| missing(from))?;
            repo.meta.remotes.insert(to.to_string(), url);
            let prefix = format!("refs/remotes/{from}/");
            let moved: Vec<(String, String)> = repo.meta.branches.iter().filter(|(r, _)| r.starts_with(&prefix)).map(|(r, s)| (r.clone(), s.clone())).collect();
            for (name, sha) in moved {
                repo.meta.branches.remove(&name);
                repo.meta.branches.insert(format!("refs/remotes/{to}/{}", &name[prefix.len()..]), sha);
            }
        }
        _ => return Err(Fail::usage("usage: git remote [-v | add <name> <url> | set-url <name> <url> | get-url <name> | remove <name> | rename <old> <new>]")),
    }
    repo.save()
}

pub fn clone(io: &mut Io, args: &[String]) -> Res {
    let o = parse("clone", "q|quiet b|branch=", args)?;
    let words = o.all();
    let (url, dir) = match words.as_slice() {
        [url] => (url, None),
        [url, dir] => (url, Some(dir)),
        _ => return Err(Fail::fatal("You must specify a repository to clone.")),
    };
    let cwd = io.ctx.cwd.clone();
    let remote = Remote::open(io, &cwd, url)?;
    let stored = match &remote {
        Remote::Local(repo) => repo.root.clone(),
        Remote::Topic(topic) => format!("chronolog::{topic}"),
    };
    let default_name = stored.trim_start_matches("chronolog::").rsplit('/').next().unwrap_or("repo").to_string();
    let shown = dir.cloned().unwrap_or(default_name);
    let dest = norm_abs(&cwd, &shown);
    if fs::read_dir(&dest).is_ok_and(|mut d| d.next().is_some()) {
        return Err(Fail::fatal(format!("destination path '{shown}' already exists and is not an empty directory.")));
    }
    if !o.has("quiet") { note!(io, "Cloning into '{shown}'..."); }
    let (refs, default_branch) = remote.refs()?;
    let branch = o.value("branch").map(str::to_string).unwrap_or(default_branch);
    if o.has("branch") && !refs.contains_key(&format!("refs/heads/{branch}")) {
        return Err(Fail::fatal(format!("Remote branch {branch} not found in upstream origin")));
    }
    fs::create_dir_all(&dest).map_err(|e| Fail::fatal(format!("could not create work tree dir '{shown}': {e}")))?;
    let mut repo = work::fresh(&io.ctx, &dest, &branch);
    repo.meta.remotes.insert("origin".into(), stored);
    for (name, sha) in &refs {
        remote.fetch(&mut repo, sha)?;
        match name.strip_prefix("refs/heads/") {
            Some(b) => repo.meta.branches.insert(format!("refs/remotes/origin/{b}"), sha.clone()),
            None => repo.meta.branches.insert(name.clone(), sha.clone()),
        };
    }
    if let Some(tip) = refs.get(&format!("refs/heads/{branch}")) {
        let tree = repo.tree(tip)?;
        repo.force_tree(&tree)?;
        repo.set_head(tip, &format!("clone: from {url}"));
        work::set_upstream(&mut repo, &branch, "origin", &branch);
        repo.meta.config.insert("remote.origin.head".into(), branch.clone());
    } else if !o.has("quiet") {
        note!(io, "warning: You appear to have cloned an empty repository.");
    }
    repo.save()?;
    if !o.has("quiet") { note!(io, "done."); }
    Ok(())
}

/// The remote a command means when none is named.
fn default_remote(repo: &Repo) -> String {
    repo.branch().and_then(|b| repo.config(&format!("branch.{b}.remote"))).unwrap_or_else(|| "origin".into())
}

pub fn push(io: &mut Io, args: &[String]) -> Res {
    let o = parse("push", "f|force force-with-lease q|quiet u|set-upstream tags d|delete", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let remote_arg = words.first().cloned().unwrap_or_else(|| default_remote(&repo));
    let url = repo.meta.remotes.get(&remote_arg).cloned().unwrap_or_else(|| remote_arg.clone());
    let mut remote = Remote::open(io, &repo.root, &url).map_err(|_| Fail::fatal(format!("'{remote_arg}' does not appear to be a git repository")))?;
    let mut specs: Vec<String> = words.iter().skip(1).cloned().collect();
    if o.has("tags") {
        specs.extend(repo.meta.branches.keys().filter(|r| r.starts_with("refs/tags/")).cloned());
    } else if specs.is_empty() {
        specs.push(repo.branch().ok_or_else(|| Fail::fatal("You are not currently on a branch."))?);
    }
    let (remote_refs, _) = remote.refs()?;
    let quiet = o.has("quiet");
    let mut rejected = false;
    let mut said_to = false;
    for spec in &specs {
        let (spec, plus) = spec.strip_prefix('+').map_or((spec.as_str(), false), |s| (s, true));
        let force = plus || o.has("force") || o.has("force-with-lease");
        let (source, target) = spec.split_once(':').map_or((spec, None), |(a, b)| (a, Some(b)));
        let source = if o.has("delete") { "" } else { source };
        let target = if o.has("delete") { Some(spec) } else { target };
        let full_source = if source == "HEAD" { repo.branch().map(|b| format!("refs/heads/{b}")) } else { repo.ref_named(source) };
        let ref_name = match target {
            Some(t) if t.starts_with("refs/") => t.to_string(),
            Some(t) if full_source.as_deref().is_some_and(|f| f.starts_with("refs/tags/")) => format!("refs/tags/{t}"),
            Some(t) => format!("refs/heads/{t}"),
            None => full_source.clone().ok_or_else(|| Fail::new(1, format!("error: src refspec {source} does not match any\nerror: failed to push some refs to '{url}'")))?,
        };
        let old = remote_refs.get(&ref_name).cloned();
        let name = ref_name.trim_start_matches("refs/heads/").trim_start_matches("refs/tags/").to_string();
        if source.is_empty() {
            let Remote::Local(there) = &mut remote else {
                return Err(Fail::fatal("deleting a ref of a source topic is not supported"));
            };
            there.meta.branches.remove(&ref_name).ok_or_else(|| Fail::new(1, format!("error: unable to delete '{name}': remote ref does not exist")))?;
            there.save()?;
            repo.meta.branches.remove(&format!("refs/remotes/{remote_arg}/{name}"));
            if !quiet { note!(io, "To {url}\n - [deleted]         {name}"); }
            continue;
        }
        let tip = match &full_source {
            Some(full) => repo.meta.branches.get(full).cloned(),
            None => repo.resolve(source),
        }.ok_or_else(|| Fail::new(1, format!("error: src refspec {source} does not match any\nerror: failed to push some refs to '{url}'")))?;
        let commit_tip = repo.peel(&tip);
        let source_name = source.trim_start_matches("refs/heads/").trim_start_matches("refs/tags/");
        if old.as_deref() == Some(tip.as_str()) {
            if !quiet && specs.len() == 1 { note!(io, "Everything up-to-date"); }
        } else {
            let forward = old.as_ref().is_none_or(|old| history::reachable(&repo, std::slice::from_ref(&commit_tip)).contains(old));
            if !forward && !force {
                note!(io, "To {url}\n ! [rejected]        {source_name} -> {name} (non-fast-forward)\nerror: failed to push some refs to '{url}'");
                rejected = true;
                continue;
            }
            match &mut remote {
                Remote::Local(there) => {
                    if there.meta.detached.is_none() && there.meta.head_ref == ref_name && there.meta.branches.contains_key(&ref_name) {
                        note!(io, "To {url}\n ! [remote rejected] {source_name} -> {name} (branch is currently checked out)\nerror: failed to push some refs to '{url}'");
                        rejected = true;
                        continue;
                    }
                    let from = Remote::Local(Box::new(Repo::open(&repo.root, io.ctx.clone())?));
                    from.fetch(there, &tip)?;
                    there.meta.branches.insert(ref_name.clone(), tip.clone());
                    there.save()?;
                }
                Remote::Topic(topic) => push_topic(&repo, topic, &ref_name, &commit_tip, old.as_deref(), force)?,
            }
            if !quiet {
                if !std::mem::replace(&mut said_to, true) { note!(io, "To {url}"); }
                match &old {
                    None => note!(io, " * [new {}]      {source_name} -> {name}", if ref_name.starts_with("refs/tags/") { "tag" } else { "branch" }),
                    Some(old) if forward => note!(io, "   {}..{}  {source_name} -> {name}", short(old), short(&tip)),
                    Some(old) => note!(io, " + {}...{} {source_name} -> {name} (forced update)", short(old), short(&tip)),
                }
            }
        }
        if let Some(branch) = ref_name.strip_prefix("refs/heads/") {
            if repo.meta.remotes.contains_key(&remote_arg) {
                repo.meta.branches.insert(format!("refs/remotes/{remote_arg}/{branch}"), tip.clone());
                if o.has("set-upstream") {
                    let local = full_source.as_deref().and_then(|f| f.strip_prefix("refs/heads/")).unwrap_or(branch).to_string();
                    work::set_upstream(&mut repo, &local, &remote_arg, branch);
                    if !quiet { out!(io, "branch '{local}' set up to track '{remote_arg}/{branch}'."); }
                }
            }
        }
    }
    repo.save()?;
    if rejected { Err(Fail::silent(1)) } else { Ok(()) }
}

fn push_topic(repo: &Repo, topic: &str, ref_name: &str, tip: &str, expected_old: Option<&str>, force: bool) -> Res {
    let mut chain: Vec<String> = history::walk(repo, &history::Walk { include: vec![tip.to_string()], topo: true, ..Default::default() })?.into_iter().map(|c| c.0).collect();
    chain.reverse();
    let present: BTreeSet<String> = sdk::query_source(topic, &json!({ "kind": "has", "shas": chain }))?
        .get("present").and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let mut commits = Vec::new();
    for sha in chain.iter().filter(|s| !present.contains(*s)) {
        let c = repo.commit(sha)?;
        repo.re_admit_tree(&c.tree_sha, &c.tree_ref)?;
        commits.push(json!({ "sha": c.sha, "raw": c.raw_b64, "treeRef": c.tree_ref, "files": c.files, "bytes": c.bytes }));
    }
    let mut request = json!({ "commits": commits, "ref": ref_name, "newSha": tip, "force": force });
    if let Some(old) = expected_old {
        request["expectedOldSha"] = json!(old);
    }
    sdk::push_source(topic, &request)?;
    Ok(())
}

/// Fetch every ref of a remote; returns the lines that say what moved.
fn fetch_from(io: &mut Io, repo: &mut Repo, remote_arg: &str, quiet: bool) -> Res {
    let url = repo.meta.remotes.get(remote_arg).cloned().unwrap_or_else(|| remote_arg.to_string());
    let remote = Remote::open(io, &repo.root, &url).map_err(|_| Fail::fatal(format!("'{remote_arg}' does not appear to be a git repository")))?;
    let (refs, _) = remote.refs()?;
    let mut updated: HashMap<String, String> = HashMap::new();
    for (name, sha) in &refs {
        let local = if let Some(b) = name.strip_prefix("refs/heads/") {
            format!("refs/remotes/{remote_arg}/{b}")
        } else if name.starts_with("refs/tags/") {
            name.clone()
        } else {
            format!("refs/remotes/{remote_arg}/{}", name.trim_start_matches("refs/"))
        };
        remote.fetch(repo, sha)?;
        if repo.meta.branches.get(&local) != Some(sha) {
            repo.meta.branches.insert(local.clone(), sha.clone());
            updated.insert(local, sha.clone());
        }
    }
    if !quiet && !updated.is_empty() {
        note!(io, "From {url}");
        let mut updated: Vec<(String, String)> = updated.into_iter().collect();
        updated.sort();
        for (local, sha) in updated {
            let name = local.trim_start_matches("refs/remotes/").trim_start_matches("refs/tags/");
            note!(io, "   {}  {name}", short(&sha));
        }
    }
    repo.save()
}

pub fn fetch(io: &mut Io, args: &[String]) -> Res {
    let o = parse("fetch", "q|quiet all p|prune t|tags", args)?;
    let mut repo = io.ctx.repo()?;
    let names: Vec<String> = if o.has("all") {
        repo.meta.remotes.keys().cloned().collect()
    } else {
        vec![o.all().first().cloned().unwrap_or_else(|| default_remote(&repo))]
    };
    for name in names {
        if o.has("prune") {
            let prefix = format!("refs/remotes/{name}/");
            repo.meta.branches.retain(|r, _| !r.starts_with(&prefix));
        }
        fetch_from(io, &mut repo, &name, o.has("quiet"))?;
    }
    Ok(())
}

pub fn pull(io: &mut Io, args: &[String]) -> Res {
    let o = parse("pull", "q|quiet r|rebase no-rebase ff ff-only no-ff no-edit", args)?;
    let mut repo = io.ctx.repo()?;
    let words = o.all();
    let remote = words.first().cloned().unwrap_or_else(|| default_remote(&repo));
    let branch = words.get(1).cloned()
        .or_else(|| repo.branch().and_then(|b| repo.config(&format!("branch.{b}.merge"))).map(|m| m.trim_start_matches("refs/heads/").to_string()))
        .or_else(|| repo.branch())
        .ok_or_else(|| Fail::fatal("You are not currently on a branch."))?;
    let quiet = o.has("quiet");
    fetch_from(io, &mut repo, &remote, quiet)?;
    let name = format!("{remote}/{branch}");
    let Some(tip) = repo.meta.branches.get(&format!("refs/remotes/{name}")).cloned() else {
        return Err(Fail::new(1, format!("fatal: couldn't find remote ref {branch}")));
    };
    let rebase = o.has("rebase") || !o.has("no-rebase") && repo.config("pull.rebase").as_deref() == Some("true");
    if rebase && repo.head().is_some() {
        let mut argv = vec![name];
        if quiet { argv.insert(0, "-q".into()); }
        return sequence::rebase(io, &argv);
    }
    let how = MergeHow {
        quiet,
        ff_only: o.has("ff-only"),
        no_ff: o.has("no-ff"),
        message: Some(format!("Merge branch '{branch}' of {}", repo.meta.remotes.get(&remote).unwrap_or(&remote))),
        ..Default::default()
    };
    sequence::merge_commit(io, &mut repo, &tip, &name, how)
}

pub fn ls_remote(io: &mut Io, args: &[String]) -> Res {
    let o = parse("ls-remote", "h|heads t|tags", args)?;
    let repo = io.ctx.repo().ok();
    let remote_arg = o.all().first().cloned().unwrap_or_else(|| "origin".into());
    let url = repo.as_ref().and_then(|r| r.meta.remotes.get(&remote_arg).cloned()).unwrap_or(remote_arg);
    let base = repo.as_ref().map_or_else(|| io.ctx.cwd.clone(), |r| r.root.clone());
    let (refs, default_branch) = Remote::open(io, &base, &url)?.refs()?;
    let wanted = |name: &str| (!o.has("heads") || name.starts_with("refs/heads/")) && (!o.has("tags") || name.starts_with("refs/tags/"));
    if let Some(head) = refs.get(&format!("refs/heads/{default_branch}")).filter(|_| !o.has("heads") && !o.has("tags")) {
        out!(io, "{head}\tHEAD");
    }
    for (name, sha) in refs.iter().filter(|(n, _)| wanted(n)) {
        out!(io, "{sha}\t{name}");
    }
    Ok(())
}
