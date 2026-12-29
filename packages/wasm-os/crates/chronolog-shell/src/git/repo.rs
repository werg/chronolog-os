//! The repository: its metadata file, objects, refs, revisions, configuration and working tree.

use super::host;
use super::{Fail, Res};
use crate::access;
use crate::ignore;
use chronolog_proc_sdk::{self as sdk, content_list};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use crate::files as fs;
use std::io::Write;
use std::path::Path;
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const SOURCE_TREE_FORMAT: &str = "chronolog-source-tree/v2";
const META_NAME: &str = "chronolog.json";
/// Reflog entries kept.
const REFLOG_LIMIT: usize = 500;

#[derive(Clone, PartialEq)]
pub struct Entry {
    pub mode: String,
    pub sha: String,
    pub cas_hash: String,
    pub bytes: usize,
}

/// The files of a commit or of the index, by path from the top of the repository.
pub type Tree = BTreeMap<String, Entry>;

/// The same file with the same mode.
pub fn same(a: Option<&Entry>, b: Option<&Entry>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => a.sha == b.sha && a.mode == b.mode,
        _ => false,
    }
}

#[derive(Clone)]
pub struct Commit {
    pub sha: String,
    pub raw_b64: String,
    pub tree_sha: String,
    pub tree_ref: Value,
    pub files: u64,
    pub bytes: u64,
    pub parents: Vec<String>,
    pub author: String,
    pub message: String,
    pub committed_at: u64,
}

impl Commit {
    /// The message as stored, with its final newline.
    pub fn full_message(&self) -> String {
        let raw = sdk::b64_decode(&self.raw_b64).unwrap_or_default();
        let text = String::from_utf8_lossy(&raw);
        text.split_once("\n\n").map_or_else(|| format!("{}\n", self.message), |(_, m)| m.to_string())
    }

    /// The first paragraph on one line, as `%s` has it.
    pub fn subject(&self) -> String {
        subject_of(&self.message)
    }

    pub fn body(&self) -> String {
        let message = self.full_message();
        message.split_once("\n\n").map_or_else(String::new, |(_, b)| b.trim_start_matches('\n').to_string())
    }

    pub fn committer(&self) -> String {
        let raw = sdk::b64_decode(&self.raw_b64).unwrap_or_default();
        let text = String::from_utf8_lossy(&raw);
        text.lines().take_while(|l| !l.is_empty()).find_map(|l| l.strip_prefix("committer ")).unwrap_or(&self.author).to_string()
    }

    pub fn raw(&self) -> Vec<u8> {
        sdk::b64_decode(&self.raw_b64).unwrap_or_default()
    }
}

pub fn subject_of(message: &str) -> String {
    message.trim_start_matches('\n').lines().take_while(|l| !l.trim().is_empty()).collect::<Vec<_>>().join(" ")
}

/// `Name <email> seconds zone`
pub struct Signature {
    pub name: String,
    pub email: String,
    pub at: i64,
    pub zone: String,
}

pub fn signature(line: &str) -> Signature {
    let (name, rest) = line.split_once(" <").unwrap_or((line, ""));
    let (email, time) = rest.split_once('>').unwrap_or((rest, ""));
    let mut time = time.split_whitespace();
    Signature {
        name: name.to_string(),
        email: email.to_string(),
        at: time.next().and_then(|t| t.parse().ok()).unwrap_or(0),
        zone: time.next().unwrap_or("+0000").to_string(),
    }
}

pub struct RepoMeta {
    pub head_ref: String, // e.g. "refs/heads/main"
    /// The commit that HEAD names when it is on no branch.
    pub detached: Option<String>,
    pub branches: BTreeMap<String, String>,
    pub remotes: BTreeMap<String, String>,
    pub config: BTreeMap<String, String>,
    pub index: Tree,
    /// Base, ours and theirs of each path that a merge left to be resolved.
    pub unmerged: BTreeMap<String, [Option<Entry>; 3]>,
    pub commits: BTreeMap<String, Commit>,
    /// Commits of a source topic whose files and parents this repository need not hold.
    pub partial: BTreeSet<String>,
    /// Annotated tag objects by their id.
    pub tags: BTreeMap<String, String>,
    /// Where HEAD has been, oldest first: commit and reason.
    pub reflog: Vec<(String, String)>,
    /// Newest first: the stash commit and its message.
    pub stashes: Vec<(String, String)>,
    pub orig_head: Option<String>,
    /// A merge, rebase, cherry-pick, revert or bisect that has not ended.
    pub op: Value,
}

fn entry_json(e: &Entry) -> Value {
    json!({ "bytes": e.bytes, "casHash": e.cas_hash, "mode": e.mode, "sha": e.sha })
}

fn entry_of(val: &Value) -> Entry {
    Entry {
        mode: val.get("mode").and_then(Value::as_str).unwrap_or("100644").to_string(),
        sha: val.get("sha").and_then(Value::as_str).unwrap_or("").to_string(),
        cas_hash: val.get("casHash").and_then(Value::as_str).unwrap_or("").to_string(),
        bytes: val.get("bytes").and_then(Value::as_u64).unwrap_or(0) as usize,
    }
}

fn strings(v: &Value, key: &str) -> BTreeMap<String, String> {
    v.get(key)
        .and_then(Value::as_object)
        .map(|o| super::map_of(o.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))))
        .unwrap_or_default()
}

fn pairs(v: &Value, key: &str) -> Vec<(String, String)> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|p| Some((p.get(0)?.as_str()?.to_string(), p.get(1)?.as_str()?.to_string()))).collect())
        .unwrap_or_default()
}

/// A commit as the source topic sends it and as the metadata file holds it.
pub fn commit_of(sha: &str, val: &Value) -> Commit {
    let text = |k: &str| val.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let number = |k: &str| val.get(k).and_then(Value::as_u64).unwrap_or(0);
    let raw_b64 = text("raw");
    let (mut author, mut message, mut committed_at) = (text("author"), text("message"), number("committedAt"));
    if author.is_empty() {
        let raw = sdk::b64_decode(&raw_b64).unwrap_or_default();
        let raw = String::from_utf8_lossy(&raw);
        if let Some((headers, body)) = raw.split_once("\n\n") {
            message = body.trim_end_matches('\n').to_string();
            for line in headers.lines() {
                if let Some(a) = line.strip_prefix("author ") {
                    author = a.to_string();
                } else if let Some(c) = line.strip_prefix("committer ") {
                    committed_at = signature(c).at.max(0) as u64;
                }
            }
        }
    }
    let parents = val
        .get("parents")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    Commit {
        sha: val.get("sha").and_then(Value::as_str).unwrap_or(sha).to_string(),
        raw_b64,
        tree_sha: text("treeSha"),
        tree_ref: val.get("treeRef").cloned().unwrap_or(Value::Null),
        files: number("files"),
        bytes: number("bytes"),
        parents,
        author,
        message,
        committed_at,
    }
}

impl RepoMeta {
    pub fn new(default_branch: &str) -> Self {
        Self {
            head_ref: format!("refs/heads/{default_branch}"),
            detached: None,
            branches: BTreeMap::new(),
            remotes: BTreeMap::new(),
            config: BTreeMap::new(),
            index: BTreeMap::new(),
            unmerged: BTreeMap::new(),
            commits: BTreeMap::new(),
            partial: BTreeSet::new(),
            tags: BTreeMap::new(),
            reflog: Vec::new(),
            stashes: Vec::new(),
            orig_head: None,
            op: Value::Null,
        }
    }

    /// What each working tree has for itself, the rest left empty.
    pub fn own(&self) -> RepoMeta {
        RepoMeta {
            head_ref: self.head_ref.clone(),
            detached: self.detached.clone(),
            index: self.index.clone(),
            unmerged: self.unmerged.clone(),
            reflog: self.reflog.clone(),
            orig_head: self.orig_head.clone(),
            op: self.op.clone(),
            ..RepoMeta::new("main")
        }
    }

    fn swap_own(&mut self, other: &mut RepoMeta) {
        std::mem::swap(&mut self.head_ref, &mut other.head_ref);
        std::mem::swap(&mut self.detached, &mut other.detached);
        std::mem::swap(&mut self.index, &mut other.index);
        std::mem::swap(&mut self.unmerged, &mut other.unmerged);
        std::mem::swap(&mut self.reflog, &mut other.reflog);
        std::mem::swap(&mut self.orig_head, &mut other.orig_head);
        std::mem::swap(&mut self.op, &mut other.op);
    }

    /// The file of these, with a working tree's own part taken from `own`.
    fn to_json_bytes(&self, own: &RepoMeta) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(256 + own.index.len() * 160 + self.commits.len() * 512);
        fn put<T: serde::Serialize + ?Sized>(out: &mut Vec<u8>, v: &T) -> Result<(), String> {
            serde_json::to_writer(out, v).map_err(|e| e.to_string())
        }
        out.extend_from_slice(br#"{"branches":"#);
        put(&mut out, &self.branches)?;
        out.extend_from_slice(br#","commits":{"#);
        for (i, (sha, c)) in self.commits.iter().enumerate() {
            if i > 0 { out.push(b','); }
            put(&mut out, sha)?;
            out.extend_from_slice(br#":{"author":"#);
            put(&mut out, &c.author)?;
            let _ = write!(&mut out, r#","bytes":{},"committedAt":{},"files":{},"message":"#, c.bytes, c.committed_at, c.files);
            put(&mut out, &c.message)?;
            out.extend_from_slice(br#","parents":"#);
            put(&mut out, &c.parents)?;
            out.extend_from_slice(br#","raw":"#);
            put(&mut out, &c.raw_b64)?;
            out.extend_from_slice(br#","sha":"#);
            put(&mut out, &c.sha)?;
            out.extend_from_slice(br#","treeRef":"#);
            put(&mut out, &c.tree_ref)?;
            out.extend_from_slice(br#","treeSha":"#);
            put(&mut out, &c.tree_sha)?;
            out.push(b'}');
        }
        out.extend_from_slice(br#"},"config":"#);
        put(&mut out, &self.config)?;
        out.extend_from_slice(br#","format":"chronolog-git-repo/v1","headRef":"#);
        put(&mut out, &own.head_ref)?;
        out.extend_from_slice(br#","index":{"#);
        for (i, (path, e)) in own.index.iter().enumerate() {
            if i > 0 { out.push(b','); }
            put(&mut out, path)?;
            let _ = write!(&mut out, r#":{{"bytes":{},"casHash":"#, e.bytes);
            put(&mut out, &e.cas_hash)?;
            out.extend_from_slice(br#","mode":"#);
            put(&mut out, &e.mode)?;
            out.extend_from_slice(br#","sha":"#);
            put(&mut out, &e.sha)?;
            out.push(b'}');
        }
        out.extend_from_slice(br#"},"remotes":"#);
        put(&mut out, &self.remotes)?;
        let mut rest = serde_json::Map::new();
        if let Some(sha) = &own.detached { rest.insert("detached".into(), json!(sha)); }
        if !own.unmerged.is_empty() {
            let unmerged: serde_json::Map<String, Value> = own.unmerged.iter()
                .map(|(p, stages)| (p.clone(), Value::Array(stages.iter().map(|s| s.as_ref().map_or(Value::Null, entry_json)).collect())))
                .collect();
            rest.insert("unmerged".into(), Value::Object(unmerged));
        }
        if !self.tags.is_empty() { rest.insert("tags".into(), json!(self.tags)); }
        if !self.partial.is_empty() { rest.insert("partial".into(), json!(self.partial)); }
        if !own.reflog.is_empty() { rest.insert("reflog".into(), json!(own.reflog)); }
        if !self.stashes.is_empty() { rest.insert("stashes".into(), json!(self.stashes)); }
        if let Some(sha) = &own.orig_head { rest.insert("origHead".into(), json!(sha)); }
        if !own.op.is_null() { rest.insert("op".into(), own.op.clone()); }
        for (key, value) in rest {
            out.push(b',');
            put(&mut out, &key)?;
            out.push(b':');
            put(&mut out, &value)?;
        }
        out.push(b'}');
        Ok(out)
    }

    fn from_json(v: &Value) -> Self {
        let index = v.get("index").and_then(Value::as_object)
            .map(|o| super::map_of(o.iter().map(|(p, e)| (p.clone(), entry_of(e)))))
            .unwrap_or_default();
        let unmerged = v.get("unmerged").and_then(Value::as_object)
            .map(|o| super::map_of(o.iter().map(|(p, stages)| {
                let stage = |i: usize| stages.get(i).filter(|s| !s.is_null()).map(entry_of);
                (p.clone(), [stage(0), stage(1), stage(2)])
            })))
            .unwrap_or_default();
        let commits = v.get("commits").and_then(Value::as_object)
            .map(|o| super::map_of(o.iter().map(|(sha, c)| (sha.clone(), commit_of(sha, c)))))
            .unwrap_or_default();
        Self {
            head_ref: v.get("headRef").and_then(Value::as_str).unwrap_or("refs/heads/main").to_string(),
            detached: v.get("detached").and_then(Value::as_str).map(str::to_string),
            branches: strings(v, "branches"),
            remotes: strings(v, "remotes"),
            config: strings(v, "config"),
            index,
            unmerged,
            commits,
            partial: super::set_of(v.get("partial").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string)),
            tags: strings(v, "tags"),
            reflog: pairs(v, "reflog"),
            stashes: pairs(v, "stashes"),
            orig_head: v.get("origHead").and_then(Value::as_str).map(str::to_string),
            op: v.get("op").cloned().unwrap_or(Value::Null),
        }
    }
}

pub fn norm_abs(cwd: &str, p: &str) -> String {
    ignore::resolve_path(cwd, p)
}

/// The folder that the `.git` file of a linked tree names.
pub fn linked_git_dir(root: &str) -> Option<String> {
    let text = fs::read_to_string(format!("{}/.git", root.trim_end_matches('/'))).ok()?;
    Some(norm_abs(root, text.strip_prefix("gitdir: ")?.trim_end()))
}

/// Where the tree at `root` keeps what is its own, and where the repository is.
pub fn git_dirs(root: &str) -> Option<(String, String)> {
    let dot = format!("{}/.git", root.trim_end_matches('/'));
    let (git_dir, common) = match linked_git_dir(root) {
        Some(git_dir) => {
            let common = norm_abs(&git_dir, fs::read_to_string(format!("{git_dir}/commondir")).ok()?.trim_end());
            (git_dir, common)
        }
        None => (dot.clone(), dot),
    };
    Path::new(&format!("{common}/{META_NAME}")).is_file().then_some((git_dir, common))
}

/// The metadata file in `dir`.
pub fn read_meta(dir: &str) -> Result<RepoMeta, Fail> {
    let path = format!("{dir}/{META_NAME}");
    let bytes = fs::read(&path).map_err(|e| Fail::fatal(format!("not a git repository ({path}): {e}")))?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|e| Fail::fatal(format!("corrupt git metadata: {e}")))?;
    Ok(RepoMeta::from_json(&value))
}

fn write_meta(dir: &str, bytes: Vec<u8>) -> Res {
    fs::create_dir_all(dir).map_err(|e| Fail::fatal(format!("mkdir {dir}: {e}")))?;
    let path = format!("{dir}/{META_NAME}");
    fs::write(&path, bytes).map_err(|e| Fail::fatal(format!("write {path}: {e}")))
}

/// Keep what a linked tree has for itself, with HEAD as Git writes it.
pub fn write_worktree(git_dir: &str, own: &RepoMeta) -> Res {
    write_meta(git_dir, RepoMeta::new("main").to_json_bytes(own)?)?;
    let head = own.detached.clone().unwrap_or_else(|| format!("ref: {}", own.head_ref));
    fs::write(format!("{git_dir}/HEAD"), format!("{head}\n")).map_err(|e| Fail::fatal(format!("write {git_dir}/HEAD: {e}")))
}

fn find_repo_root(cwd: &str) -> Option<String> {
    let mut cur = norm_abs(cwd, ".");
    loop {
        if Path::new(&format!("{}/.git/{META_NAME}", cur.trim_end_matches('/'))).exists() || linked_git_dir(&cur).is_some() {
            return Some(cur);
        }
        if cur == "/" {
            return None;
        }
        match cur.rfind('/') {
            Some(0) => cur = "/".to_string(),
            Some(pos) => cur.truncate(pos),
            None => return None,
        }
    }
}

/// What a command runs in: where it was started and with what settings.
#[derive(Clone)]
pub struct Context {
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    /// `-c key=value`
    pub overrides: Vec<(String, String)>,
}

impl Context {
    pub fn repo(&self) -> Result<Repo, Fail> {
        let root = find_repo_root(&self.cwd)
            .ok_or_else(|| Fail::fatal("not a git repository (or any of the parent directories): .git"))?;
        Repo::open(&root, self.clone())
    }

    fn global_config_path(&self) -> Option<String> {
        self.env.get("GIT_CONFIG_GLOBAL").cloned()
            .or_else(|| self.env.get("HOME").map(|h| format!("{}/.gitconfig", h.trim_end_matches('/'))))
    }

    pub fn global_config(&self) -> Vec<(String, String)> {
        let text = self.global_config_path().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
        parse_ini(&text)
    }

    pub fn write_global_config(&self, entries: &[(String, String)]) -> Res {
        let path = self.global_config_path().ok_or_else(|| Fail::fatal("$HOME not set"))?;
        let mut sections: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for (key, value) in entries {
            let (section, name) = key.rsplit_once('.').unwrap_or(("core", key));
            sections.entry(section.to_string()).or_default().push((name.to_string(), value.clone()));
        }
        let mut out = String::new();
        for (section, values) in sections {
            match section.split_once('.') {
                Some((section, sub)) => out.push_str(&format!("[{section} \"{sub}\"]\n")),
                None => out.push_str(&format!("[{section}]\n")),
            }
            for (name, value) in values {
                let quote = value.contains(['#', ';']) || value.starts_with(' ') || value.ends_with(' ');
                let value = value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n");
                out.push_str(&if quote { format!("\t{name} = \"{value}\"\n") } else { format!("\t{name} = {value}\n") });
            }
        }
        fs::write(&path, out).map_err(|e| Fail::fatal(format!("could not write {path}: {e}")))
    }
}

/// A config key as it is looked up: section and name in lower case, a subsection as written.
pub fn config_key(key: &str) -> String {
    match (key.find('.'), key.rfind('.')) {
        (Some(first), Some(last)) if first != last => {
            format!("{}{}{}", key[..first].to_ascii_lowercase(), &key[first..last], key[last..].to_ascii_lowercase())
        }
        _ => key.to_ascii_lowercase(),
    }
}

fn parse_ini(text: &str) -> Vec<(String, String)> {
    let mut section = String::new();
    let mut out = Vec::new();
    for line in text.lines() {
        let mut line = line.trim();
        if line.starts_with('[') {
            let Some(end) = line.find(']') else { continue };
            let head = &line[1..end];
            section = match head.split_once(' ') {
                Some((s, sub)) => format!("{}.{}", s.to_ascii_lowercase(), sub.trim().trim_matches('"')),
                None => head.to_ascii_lowercase(),
            };
            line = line[end + 1..].trim();
        }
        if line.is_empty() || line.starts_with(['#', ';']) {
            continue;
        }
        let (name, raw) = line.split_once('=').unwrap_or((line, "true"));
        let mut value = String::new();
        let (mut quoted, mut keep) = (false, 0);
        let mut chars = raw.trim().chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => quoted = !quoted,
                '\\' => value.push(match chars.next() { Some('n') => '\n', Some('t') => '\t', Some(o) => o, None => break }),
                '#' | ';' if !quoted => break,
                c => value.push(c),
            }
            if quoted || !c.is_whitespace() { keep = value.len(); }
        }
        value.truncate(keep);
        out.push((format!("{section}.{}", name.trim().to_ascii_lowercase()), value));
    }
    out
}

/// The paths named on a command line.
pub struct Paths {
    specs: Vec<(String, Option<regex::Regex>)>,
}

impl Paths {
    pub fn all() -> Self { Paths { specs: Vec::new() } }
    pub fn is_empty(&self) -> bool { self.specs.is_empty() }

    pub fn matches(&self, path: &str) -> bool {
        self.specs.is_empty() || self.specs.iter().any(|(spec, _)| self.one(spec, path))
    }

    fn one(&self, spec: &str, path: &str) -> bool {
        let under = spec.is_empty() || path == spec || path.strip_prefix(spec).is_some_and(|r| r.starts_with('/'));
        under || self.specs.iter().any(|(s, re)| s == spec && re.as_ref().is_some_and(|re| re.is_match(path)))
    }

    /// The first spec that none of `paths` matches.
    pub fn unmatched<'a>(&self, paths: impl Iterator<Item = &'a String> + Clone) -> Option<&str> {
        self.specs.iter().map(|(s, _)| s.as_str()).find(|s| !paths.clone().any(|p| self.one(s, p)))
    }
}

pub struct Repo {
    pub root: String,
    pub ctx: Context,
    pub meta: RepoMeta,
    /// This tree's own folder, and the repository's `.git`; the same in the main tree.
    pub git_dir: String,
    pub common: String,
    /// In a linked tree, what the main one has for itself.
    main_own: Option<Box<RepoMeta>>,
    global: Vec<(String, String)>,
    trees: RefCell<HashMap<String, Rc<Tree>>>,
    /// Read an object's copy in the drive before the content store's.
    pub drive_first: bool,
}

impl Repo {
    pub fn open(root: &str, ctx: Context) -> Result<Repo, Fail> {
        let gone = || Fail::fatal(format!("not a git repository: {}", linked_git_dir(root).unwrap_or_else(|| root.to_string())));
        let (git_dir, common) = git_dirs(root).ok_or_else(gone)?;
        let mut meta = read_meta(&common)?;
        let main_own = if git_dir == common {
            None
        } else {
            let mut own = read_meta(&git_dir)?;
            meta.swap_own(&mut own);
            Some(Box::new(own))
        };
        let global = ctx.global_config();
        Ok(Repo { root: root.to_string(), ctx, meta, git_dir, common, main_own, global, trees: Default::default(), drive_first: false })
    }

    pub fn create(root: &str, ctx: Context, meta: RepoMeta) -> Repo {
        let global = ctx.global_config();
        let dot = format!("{}/.git", root.trim_end_matches('/'));
        Repo { root: root.to_string(), ctx, meta, git_dir: dot.clone(), common: dot, main_own: None, global, trees: Default::default(), drive_first: false }
    }

    /// What the main tree has for itself.
    pub fn main_own(&self) -> &RepoMeta {
        self.main_own.as_deref().unwrap_or(&self.meta)
    }

    pub fn main_own_mut(&mut self) -> &mut RepoMeta {
        self.main_own.as_deref_mut().unwrap_or(&mut self.meta)
    }

    pub fn save(&self) -> Res {
        write_meta(&self.common, self.meta.to_json_bytes(self.main_own())?)?;
        if self.main_own.is_some() {
            write_worktree(&self.git_dir, &self.meta)?;
        }
        Ok(())
    }

    pub fn config(&self, key: &str) -> Option<String> {
        let key = config_key(key);
        let last = |list: &[(String, String)]| list.iter().rev().find(|(k, _)| config_key(k) == key).map(|(_, v)| v.clone());
        last(&self.ctx.overrides)
            .or_else(|| self.meta.config.iter().find(|(k, _)| config_key(k) == key).map(|(_, v)| v.clone()))
            .or_else(|| last(&self.global))
    }

    // --- Paths ---------------------------------------------------------------------------------

    pub fn full(&self, rel: &str) -> String {
        format!("{}/{rel}", self.root.trim_end_matches('/'))
    }

    /// A path of the command line as one from the top of the repository.
    pub fn rel(&self, arg: &str) -> Result<String, Fail> {
        let abs = norm_abs(&self.ctx.cwd, arg);
        if abs == self.root {
            return Ok(String::new());
        }
        abs.strip_prefix(&format!("{}/", self.root.trim_end_matches('/')))
            .map(str::to_string)
            .ok_or_else(|| Fail::fatal(format!("{arg}: '{arg}' is outside repository at '{}'", self.root)))
    }

    /// The folder the command was started in, from the top of the repository, with a final slash.
    pub fn prefix(&self) -> String {
        match self.ctx.cwd.strip_prefix(&format!("{}/", self.root.trim_end_matches('/'))) {
            Some(rest) if !rest.is_empty() => format!("{rest}/"),
            _ => String::new(),
        }
    }

    /// A path of the repository as seen from where the command was started.
    pub fn shown(&self, rel: &str) -> String {
        let prefix = self.prefix();
        if prefix.is_empty() {
            return rel.to_string();
        }
        let from: Vec<&str> = prefix.trim_end_matches('/').split('/').collect();
        let to: Vec<&str> = rel.split('/').collect();
        let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count().min(to.len().saturating_sub(1));
        let mut out = "../".repeat(from.len() - common);
        out.push_str(&to[common..].join("/"));
        if out.is_empty() { "./".into() } else { out }
    }

    pub fn paths(&self, args: &[String]) -> Result<Paths, Fail> {
        let mut specs = Vec::new();
        for arg in args {
            if arg.is_empty() {
                return Err(Fail::fatal("empty string is not a valid pathspec. please use . instead if you meant to match all paths"));
            }
            let arg = arg.strip_prefix(":/").map_or_else(|| arg.clone(), |top| self.full(top));
            let rel = self.rel(&arg)?;
            let glob = rel.contains(['*', '?', '[']).then(|| {
                // A pathspec's `*` goes past slashes
                ignore::glob_to_regex(&rel.replace("**", "*").replace('*', "**"), true)
            }).flatten();
            specs.push((rel, glob));
        }
        Ok(Paths { specs })
    }

    // --- Objects -------------------------------------------------------------------------------

    /// The drive's copies of objects.
    pub fn cas_dir(&self) -> String {
        format!("{}/cas", self.common)
    }

    fn cas_cache_path(&self, hash: &str) -> String {
        format!("{}/{hash}", self.cas_dir())
    }

    pub fn cache_cas(&self, hash: &str, bytes: &[u8]) {
        let path = self.cas_cache_path(hash);
        if !Path::new(&path).is_file() {
            let _ = fs::create_dir_all(self.cas_dir());
            let _ = fs::write(&path, bytes);
        }
    }

    pub fn read_cas(&self, hash: &str) -> Result<Vec<u8>, String> {
        if self.drive_first {
            if let Ok(bytes) = fs::read(self.cas_cache_path(hash)) { return Ok(bytes); }
        }
        if let Ok(bytes) = host::cas_read(hash) {
            self.cache_cas(hash, &bytes);
            return Ok(bytes);
        }
        fs::read(self.cas_cache_path(hash)).map_err(|_| format!("git: missing local object {hash}"))
    }

    /// Keep these bytes as a blob. CAS admission is invocation-scoped, so the same bytes also
    /// stay in the drive, where a later invocation finds them.
    pub fn write_blob(&self, bytes: &[u8], mode: &str) -> Result<Entry, Fail> {
        let sha = git_object_sha("blob", bytes);
        let cas_hash = host::cas_write(bytes, &[])?;
        self.cache_cas(&cas_hash, bytes);
        Ok(Entry { mode: mode.to_string(), sha, cas_hash, bytes: bytes.len() })
    }

    pub fn blob(&self, entry: &Entry) -> Result<Vec<u8>, Fail> {
        let bytes = self.read_cas(&entry.cas_hash)?;
        if bytes.len() != entry.bytes || git_object_sha("blob", &bytes) != entry.sha {
            return Err(Fail::fatal(format!("blob {} is damaged", entry.sha)));
        }
        Ok(bytes)
    }

    /// The text of the folder `tree_ref`. What its list does not link is not admitted, so it cannot be read.
    fn read_tree_text(&self, tree_ref: &Value) -> Result<Vec<u8>, Fail> {
        let bad = || "source:bad_tree_list".to_string();
        let list = content_list::parse(&self.read_cas(list_root(tree_ref)?)?).ok_or_else(bad)?;
        let mut groups = list.groups;
        while let Some(hash) = groups.pop() {
            // A repository of an earlier run has its files in `.git/cas`, where no node has to admit them
            if let Ok(bytes) = host::cas_read(&hash) {
                groups.extend(content_list::parse(&bytes).ok_or_else(bad)?.groups);
            }
        }
        let (_, text) = list.text.ok_or_else(bad)?;
        Ok(self.read_cas(&text)?)
    }

    /// The entries of one folder's tree object: name, mode, id and where it is kept.
    pub fn tree_level(&self, expected_sha: &str, tree_ref: &Value) -> Result<Vec<(String, String, String, Value)>, Fail> {
        let raw_json = self.read_tree_text(tree_ref)?;
        let mut parsed: Value = serde_json::from_slice(&raw_json).map_err(|e| format!("source:bad_tree_json:{e}"))?;
        if parsed.get("format").and_then(Value::as_str) != Some(SOURCE_TREE_FORMAT) {
            return Err("source:unexpected_tree_format".into());
        }
        let Some(Value::Array(items)) = parsed.get_mut("entries").map(Value::take) else {
            return Err("source:bad_tree_entries".into());
        };
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            let Value::Array(mut tuple) = item else { return Err("source:bad_entry".into()) };
            if tuple.len() < 4 {
                return Err("source:short_entry".into());
            }
            let child = tuple.swap_remove(3);
            let text = |v: &Value| v.as_str().map(str::to_string).ok_or("source:bad_entry");
            out.push((text(&tuple[0])?, text(&tuple[1])?, text(&tuple[2])?, child));
        }
        if !expected_sha.is_empty() && tree_object_sha(out.iter().map(|(n, m, s, _)| (n.as_str(), m.as_str(), s.as_str())))? != expected_sha {
            return Err(format!("source:tree_hash_mismatch:expected={expected_sha}").into());
        }
        Ok(out)
    }

    fn walk_tree(&self, sha: &str, tree_ref: &Value, prefix: &str, out: &mut Tree) -> Res {
        for (name, mode, child_sha, child) in self.tree_level(sha, tree_ref)? {
            let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            if mode == "40000" {
                self.walk_tree(&child_sha, &child, &rel, out)?;
            } else {
                let cas_hash = child.get("hash").and_then(Value::as_str).ok_or("source:blob_missing_hash")?.to_string();
                let bytes = child.get("bytes").and_then(Value::as_u64).unwrap_or(0) as usize;
                out.insert(rel, Entry { mode, sha: child_sha, cas_hash, bytes });
            }
        }
        Ok(())
    }

    pub fn commit(&self, sha: &str) -> Result<&Commit, Fail> {
        self.meta.commits.get(sha).ok_or_else(|| Fail::fatal(format!("bad object {sha}")))
    }

    /// The files of a commit.
    pub fn tree(&self, sha: &str) -> Result<Rc<Tree>, Fail> {
        if let Some(tree) = self.trees.borrow().get(sha) {
            return Ok(tree.clone());
        }
        let commit = self.commit(sha)?;
        let mut tree = Tree::new();
        self.walk_tree(&commit.tree_sha, &commit.tree_ref, "", &mut tree)?;
        let tree = Rc::new(tree);
        self.trees.borrow_mut().insert(sha.to_string(), tree.clone());
        Ok(tree)
    }

    pub fn head_tree(&self) -> Result<Rc<Tree>, Fail> {
        match self.head() {
            Some(sha) => self.tree(&sha),
            None => Ok(Rc::new(Tree::new())),
        }
    }

    /// Read every file of a commit, so that a later invocation has them in the drive.
    pub fn materialize(&self, sha: &str) -> Res {
        for entry in self.tree(sha)?.values() {
            self.blob(entry)?;
        }
        Ok(())
    }

    // --- Refs and revisions --------------------------------------------------------------------

    pub fn head(&self) -> Option<String> {
        self.meta.detached.clone().or_else(|| self.meta.branches.get(&self.meta.head_ref).cloned())
    }

    /// The branch HEAD is on, without `refs/heads/`.
    pub fn branch(&self) -> Option<String> {
        if self.meta.detached.is_some() {
            return None;
        }
        Some(self.meta.head_ref.strip_prefix("refs/heads/").unwrap_or(&self.meta.head_ref).to_string())
    }

    pub fn log_head(&mut self, sha: &str, why: &str) {
        self.meta.reflog.push((sha.to_string(), why.to_string()));
        if self.meta.reflog.len() > REFLOG_LIMIT {
            self.meta.reflog.drain(..self.meta.reflog.len() - REFLOG_LIMIT);
        }
    }

    /// Move HEAD, and the branch it is on, to a commit.
    pub fn set_head(&mut self, sha: &str, why: &str) {
        if self.meta.detached.is_some() {
            self.meta.detached = Some(sha.to_string());
        } else {
            self.meta.branches.insert(self.meta.head_ref.clone(), sha.to_string());
        }
        self.log_head(sha, why);
    }

    /// The commit an annotated tag names; any other id itself.
    pub fn peel(&self, sha: &str) -> String {
        match self.meta.tags.get(sha).and_then(|raw| raw.lines().find_map(|l| l.strip_prefix("object "))) {
            Some(object) => self.peel(object),
            None => sha.to_string(),
        }
    }

    /// The full name of the ref that a short one stands for.
    pub fn ref_named(&self, name: &str) -> Option<String> {
        ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"].iter()
            .map(|p| format!("{p}{name}"))
            .find(|full| self.meta.branches.contains_key(full))
            .or_else(|| Some(format!("refs/remotes/{name}/HEAD")).filter(|f| self.meta.branches.contains_key(f)))
    }

    fn base_object(&self, base: &str) -> Option<String> {
        if base == "HEAD" || base == "@" {
            return self.head();
        }
        if base == "ORIG_HEAD" {
            return self.meta.orig_head.clone();
        }
        if let Some(kind) = [("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert"), ("REBASE_HEAD", "rebase")].iter().find(|(n, _)| *n == base) {
            return self.meta.op["current"].as_str().filter(|_| self.meta.op["kind"] == kind.1).map(str::to_string);
        }
        if base == "stash" {
            return self.meta.stashes.first().map(|s| s.0.clone());
        }
        if let Some(full) = self.ref_named(base) {
            return self.meta.branches.get(&full).cloned();
        }
        if self.meta.commits.contains_key(base) || self.meta.tags.contains_key(base) {
            return Some(base.to_string());
        }
        if base.len() >= 4 && base.bytes().all(|b| b.is_ascii_hexdigit()) {
            let mut hits = self.meta.commits.keys().chain(self.meta.tags.keys()).filter(|k| k.starts_with(base));
            return match (hits.next(), hits.next()) {
                (Some(one), None) => Some(one.clone()),
                _ => None,
            };
        }
        None
    }

    /// The id a revision names: `HEAD~2^`, a ref, an id's start, `@{1}`, `stash@{0}`. A tag
    /// object stays one.
    pub fn resolve_object(&self, spec: &str) -> Option<String> {
        let cut = spec.find(['~', '^']).unwrap_or(spec.len());
        let (base, mut steps) = spec.split_at(cut);
        let mut cur = match base.split_once("@{") {
            Some((name, rest)) => {
                let n: usize = rest.strip_suffix('}')?.parse().ok()?;
                match name {
                    "stash" | "refs/stash" => self.meta.stashes.get(n)?.0.clone(),
                    "" | "HEAD" => self.meta.reflog.iter().rev().nth(n)?.0.clone(),
                    name if Some(name) == self.branch().as_deref() => self.meta.reflog.iter().rev().nth(n)?.0.clone(),
                    _ => return None,
                }
            }
            None => self.base_object(base)?,
        };
        while !steps.is_empty() {
            let op = steps.as_bytes()[0];
            steps = &steps[1..];
            if op == b'^' && steps.starts_with('{') {
                let end = steps.find('}')?;
                match &steps[1..end] {
                    "" | "commit" => cur = self.peel(&cur),
                    _ => return None,
                }
                steps = &steps[end + 1..];
                continue;
            }
            let digits = steps.len() - steps.trim_start_matches(|c: char| c.is_ascii_digit()).len();
            let n: usize = if digits == 0 { 1 } else { steps[..digits].parse().ok()? };
            steps = &steps[digits..];
            cur = self.peel(&cur);
            if op == b'~' {
                for _ in 0..n {
                    cur = self.meta.commits.get(&cur)?.parents.first()?.clone();
                }
            } else if n > 0 {
                cur = self.meta.commits.get(&cur)?.parents.get(n - 1)?.clone();
            }
        }
        Some(cur)
    }

    /// The commit a revision names.
    pub fn resolve(&self, spec: &str) -> Option<String> {
        let sha = self.peel(&self.resolve_object(spec)?);
        self.meta.commits.contains_key(&sha).then_some(sha)
    }

    pub fn require(&self, spec: &str) -> Result<String, Fail> {
        self.resolve(spec).ok_or_else(|| Fail::fatal(format!(
            "ambiguous argument '{spec}': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'"
        )))
    }

    // --- Writing commits -----------------------------------------------------------------------

    /// `Name <email> seconds zone` for the author or committer of a new commit.
    pub fn identity(&self, role: &str) -> Result<String, Fail> {
        let env = &self.ctx.env;
        let section = role.to_ascii_lowercase();
        let pick = |what: &str| env.get(&format!("GIT_{role}_{what}")).cloned()
            .or_else(|| self.config(&format!("{section}.{}", what.to_ascii_lowercase())))
            .or_else(|| self.config(&format!("user.{}", what.to_ascii_lowercase())));
        let name = pick("NAME").or_else(|| env.get("USER").cloned()).unwrap_or_else(|| "Chronolog User".to_string());
        let email = pick("EMAIL").or_else(|| env.get("EMAIL").cloned()).unwrap_or_else(|| "user@chronolog.local".to_string());
        let (at, zone) = match env.get(&format!("GIT_{role}_DATE")).filter(|d| !d.is_empty()) {
            Some(date) => parse_date(date).ok_or_else(|| Fail::fatal(format!("invalid date format: {date}")))?,
            // Recorded as the clocks of `TZ` show it
            None => {
                let at = now();
                (at, crate::text::date_text("%z", at, 0, &crate::zone::Zone::of(env)))
            }
        };
        Ok(format!("{name} <{email}> {at} {zone}"))
    }

    /// Store a commit of these files; the caller moves whatever names it.
    pub fn write_commit(&mut self, files: &Tree, parents: Vec<String>, author: String, committer: String, message: &str) -> Result<String, Fail> {
        let built = self.build_tree(files)?;
        let mut body = format!("tree {}\n", built.git_sha);
        for p in &parents {
            body.push_str(&format!("parent {p}\n"));
        }
        body.push_str(&format!("author {author}\ncommitter {committer}\n\n{message}"));
        let sha = git_object_sha("commit", body.as_bytes());
        let tree_ref = json!(content_list::cas_ref(&built.list));
        let committed_at = signature(&committer).at.max(0) as u64;
        self.meta.commits.insert(sha.clone(), Commit {
            sha: sha.clone(),
            raw_b64: sdk::b64_encode(body.as_bytes()),
            tree_sha: built.git_sha,
            tree_ref,
            files: built.files,
            bytes: built.total_bytes,
            parents,
            author,
            message: message.trim_end_matches('\n').to_string(),
            committed_at,
        });
        self.trees.borrow_mut().insert(sha.clone(), Rc::new(files.clone()));
        Ok(sha)
    }

    pub fn build_tree(&self, files: &Tree) -> Result<BuiltTree, Fail> {
        let mut root = DirNode::default();
        for (rel, entry) in files {
            let mut parts = rel.split('/');
            let name = parts.next_back().unwrap_or(rel);
            let mut cur = &mut root;
            for dir in parts {
                cur = cur.dirs.entry(dir.to_string()).or_default();
            }
            cur.files.insert(name.to_string(), entry.clone());
        }
        match self.build_dir(&root) {
            Err(e) if e == "cas_put:unadmitted_link" || e == "chronolog_proc:unauthorized_or_undeclared" => {
                // Bytes staged by an earlier invocation have to be admitted again
                for (rel, entry) in files {
                    let bytes = self.blob(entry)?;
                    if host::cas_write(&bytes, &[])? != entry.cas_hash {
                        return Err(Fail::fatal(format!("{rel}: index CAS hash mismatch")));
                    }
                }
                Ok(self.build_dir(&root)?)
            }
            res => Ok(res?),
        }
    }

    fn build_dir(&self, dir: &DirNode) -> Result<BuiltTree, String> {
        let mut entries: Vec<(String, String, String, Value)> = Vec::new();
        let mut links: Vec<String> = Vec::new();
        let (mut files, mut total_bytes) = (0u64, 0u64);
        for (name, f) in &dir.files {
            links.push(f.cas_hash.clone());
            files += 1;
            total_bytes += f.bytes as u64;
            entries.push((name.clone(), f.mode.clone(), f.sha.clone(), json!({
                "profile": "chronolog-blob-v2",
                "visibility": "public",
                "hash": f.cas_hash,
                "bytes": f.bytes,
                "mediaType": "application/octet-stream",
            })));
        }
        for (name, sub) in &dir.dirs {
            let built = self.build_dir(sub)?;
            links.push(built.list.clone());
            files += built.files;
            total_bytes += built.total_bytes;
            entries.push((name.clone(), "40000".to_string(), built.git_sha, json!(content_list::cas_ref(&built.list))));
        }
        // Git sorts a folder as if its name ended in a slash
        entries.sort_by(|a, b| {
            let key = |e: &(String, String, String, Value)| e.0.bytes().chain((e.1 == "40000").then_some(b'/')).collect::<Vec<u8>>();
            key(a).cmp(&key(b))
        });
        let git_sha = tree_object_sha(entries.iter().map(|(n, m, s, _)| (n.as_str(), m.as_str(), s.as_str())))?;
        let json_entries: Vec<Value> = entries.iter().map(|(n, m, s, r)| json!([n, m, s, r])).collect();
        let doc_bytes = json!({ "format": SOURCE_TREE_FORMAT, "entries": json_entries }).to_string().into_bytes();
        let text = host::cas_write(&doc_bytes, &[])?;
        self.cache_cas(&text, &doc_bytes);
        let mut root = Vec::new();
        let list = content_list::store(&json!(content_list::cas_ref(&text)).to_string(), &text, &links, &mut |bytes, links| {
            root = bytes.to_vec();
            host::cas_write(bytes, links)
        })?;
        self.cache_cas(&list, &root);
        Ok(BuiltTree { git_sha, list, files, total_bytes })
    }

    /// Bring a commit's tree back into the content store before it is pushed.
    pub fn re_admit_tree(&self, expected_sha: &str, tree_ref: &Value) -> Res {
        let node = list_root(tree_ref)?;
        if host::cas_read(node).is_ok() {
            return Ok(());
        }
        let missing = |hash: &str| format!("git push: missing local tree object {hash}");
        let (text_ref, text_hash) = fs::read(self.cas_cache_path(node)).ok()
            .and_then(|bytes| content_list::parse(&bytes)?.text).ok_or_else(|| missing(node))?;
        let raw_json = fs::read(self.cas_cache_path(&text_hash)).map_err(|_| missing(&text_hash))?;
        let mut links = Vec::new();
        for (name, mode, sha, child) in self.tree_level(expected_sha, tree_ref)? {
            if mode == "40000" {
                self.re_admit_tree(&sha, &child)?;
                links.push(list_root(&child)?.to_string());
                continue;
            }
            let child_hash = child.get("hash").and_then(Value::as_str).ok_or("source:child_missing_hash")?.to_string();
            if host::cas_read(&child_hash).is_err() {
                let blob = fs::read(self.cas_cache_path(&child_hash))
                    .map_err(|_| format!("git push: missing local blob {child_hash}"))?;
                if git_object_sha("blob", &blob) != sha {
                    return Err(format!("git push: blob SHA mismatch for {name}").into());
                }
                if host::cas_write(&blob, &[])? != child_hash {
                    return Err(format!("git push: blob CAS hash mismatch for {name}").into());
                }
            }
            links.push(child_hash);
        }
        if host::cas_write(&raw_json, &[])? != text_hash || content_list::store(&text_ref, &text_hash, &links, &mut host::cas_write)? != node {
            return Err("git push: tree CAS hash mismatch".into());
        }
        Ok(())
    }

    // --- Working tree --------------------------------------------------------------------------

    /// The file at a path of the working tree as Git would record it, or None where there is none.
    pub fn work_file(&self, rel: &str) -> Result<Option<(String, Vec<u8>)>, Fail> {
        let full = self.full(rel);
        match fs::metadata(&full) {
            Ok(md) if !md.is_dir() => {
                let bytes = fs::read(&full).map_err(|e| Fail::fatal(format!("{rel}: {e}")))?;
                Ok(Some((git_mode(&full, &bytes), bytes)))
            }
            _ => Ok(None),
        }
    }

    pub fn write_file(&self, rel: &str, bytes: &[u8], mode: &str) -> Res {
        let full = self.full(rel);
        if let Some(parent) = Path::new(&full).parent() {
            let _ = fs::create_dir_all(parent);
        }
        let runs = access::access(&full) & access::EXECUTE != 0;
        fs::write(&full, bytes).map_err(|e| Fail::fatal(format!("unable to write file {rel}: {e}")))?;
        // Git makes the file anew: one that was executable is so no longer
        if (mode == "100755") != runs { let _ = access::set_mode(&full, fs::masked(if runs { 0o666 } else { 0o777 })); }
        Ok(())
    }

    /// Remove a file of the working tree, and the folders that this leaves empty.
    pub fn remove_file(&self, rel: &str) {
        let _ = fs::remove_file(self.full(rel));
        let mut dir = rel;
        while let Some((parent, _)) = dir.rsplit_once('/') {
            if fs::remove_dir(self.full(parent)).is_err() {
                break;
            }
            dir = parent;
        }
    }

    pub fn excludes(&self) -> Vec<ignore::Scoped> {
        let mut rules = Vec::new();
        let top = self.root.trim_end_matches('/').to_string();
        let mut read = |path: String| {
            if let Ok(text) = fs::read_to_string(path) {
                rules.extend(text.lines().filter_map(ignore::parse_gitignore_rule).map(|r| (top.clone(), r)));
            }
        };
        if let Some(path) = self.config("core.excludesfile") {
            let path = match (path.strip_prefix("~/"), self.ctx.env.get("HOME")) {
                (Some(rest), Some(home)) => format!("{home}/{rest}"),
                _ => path,
            };
            read(norm_abs(&self.root, &path));
        }
        read(format!("{}/info/exclude", self.common));
        rules
    }

    /// The files that are neither tracked nor ignored, and the ignored ones. With `collapse` a
    /// folder without a tracked file stands for its files.
    pub fn untracked(&self, collapse: bool) -> (Vec<String>, Vec<String>) {
        let mut tracked_dirs = BTreeSet::new();
        for path in self.meta.index.keys().chain(self.meta.unmerged.keys()) {
            let mut dir = path.as_str();
            while let Some((parent, _)) = dir.rsplit_once('/') {
                if !tracked_dirs.insert(parent.to_string()) { break; }
                dir = parent;
            }
        }
        let (mut untracked, mut ignored) = (Vec::new(), Vec::new());
        let mut rules = self.excludes();
        self.scan("", &mut rules, &tracked_dirs, collapse, &mut untracked, &mut ignored);
        super::sort_names(&mut untracked);
        super::sort_names(&mut ignored);
        (untracked, ignored)
    }

    fn scan(&self, dir: &str, rules: &mut Vec<ignore::Scoped>, tracked_dirs: &BTreeSet<String>, collapse: bool, untracked: &mut Vec<String>, ignored: &mut Vec<String>) {
        let full_dir = if dir.is_empty() { self.root.clone() } else { self.full(dir) };
        let Ok(entries) = fs::read_dir(&full_dir) else { return };
        let mut names: Vec<(String, bool)> = entries.flatten()
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_string();
                let is_dir = fs::metadata(e.path()).ok()?.is_dir();
                Some((name, is_dir))
            })
            .filter(|(name, _)| name != ".git")
            .collect();
        names.sort();
        let outer = rules.len();
        rules.extend(ignore::load_gitignore(&full_dir));
        for (name, is_dir) in names {
            let rel = if dir.is_empty() { name } else { format!("{dir}/{name}") };
            let tracked = self.meta.index.contains_key(&rel) || self.meta.unmerged.contains_key(&rel);
            let is_ignored = ignore::is_ignored(rules, &self.full(&rel), is_dir) == Some(true);
            if is_dir && !tracked_dirs.contains(&rel) && linked_git_dir(&self.full(&rel)).is_some() {
                if !is_ignored { untracked.push(format!("{rel}/")); }
            } else if is_dir {
                if tracked_dirs.contains(&rel) {
                    self.scan(&rel, rules, tracked_dirs, collapse, untracked, ignored);
                } else if is_ignored {
                    ignored.push(format!("{rel}/"));
                } else if collapse {
                    let (mut inside, mut left_out) = (Vec::new(), Vec::new());
                    self.scan(&rel, rules, tracked_dirs, collapse, &mut inside, &mut left_out);
                    if inside.is_empty() {
                        if !left_out.is_empty() { ignored.push(format!("{rel}/")); }
                    } else {
                        untracked.push(format!("{rel}/"));
                        ignored.append(&mut left_out);
                    }
                } else {
                    self.scan(&rel, rules, tracked_dirs, collapse, untracked, ignored);
                }
            } else if !tracked {
                if is_ignored { ignored.push(rel) } else { untracked.push(rel) }
            }
        }
        rules.truncate(outer);
    }

    /// Whether the file of the working tree is this entry's.
    pub fn work_is(&self, rel: &str, entry: &Entry) -> Result<bool, Fail> {
        Ok(self.work_file(rel)?.is_some_and(|(mode, bytes)| mode == entry.mode && bytes.len() == entry.bytes && git_object_sha("blob", &bytes) == entry.sha))
    }

    fn put(&mut self, rel: &str, entry: Option<&Entry>) -> Res {
        match entry {
            Some(entry) => {
                if !self.work_is(rel, entry)? {
                    let bytes = self.blob(entry)?;
                    self.write_file(rel, &bytes, &entry.mode)?;
                }
                self.meta.index.insert(rel.to_string(), entry.clone());
            }
            None => {
                if self.meta.index.remove(rel).is_some() { self.remove_file(rel); }
            }
        }
        Ok(())
    }

    /// Make the index and working tree `to`, throwing local changes away (`reset --hard`).
    pub fn force_tree(&mut self, to: &Tree) -> Res {
        let paths: BTreeSet<String> = super::set_of(self.meta.index.keys().chain(self.meta.unmerged.keys()).chain(to.keys()).cloned());
        let unmerged = std::mem::take(&mut self.meta.unmerged);
        for rel in paths {
            if !to.contains_key(&rel) && unmerged.contains_key(&rel) {
                self.remove_file(&rel);
            }
            self.put(&rel, to.get(&rel))?;
        }
        Ok(())
    }

    /// Go from the tree `from` to the tree `to`, keeping the local changes of files that are the
    /// same in both, and refusing where a change would be lost.
    pub fn switch_tree(&mut self, from: &Tree, to: &Tree, verb: &str) -> Res {
        let paths: BTreeSet<&String> = super::set_of(from.keys().chain(to.keys()).filter(|p| !same(from.get(*p), to.get(*p))));
        let (mut dirty, mut untracked) = (Vec::new(), Vec::new());
        for &rel in &paths {
            match self.meta.index.get(rel) {
                Some(staged) => {
                    let staged_is_known = same(Some(staged), from.get(rel)) || same(Some(staged), to.get(rel));
                    let file = self.work_file(rel)?;
                    let clean = file.as_ref().is_none_or(|(_, b)| {
                        let sha = git_object_sha("blob", b);
                        sha == staged.sha || to.get(rel).is_some_and(|t| t.sha == sha)
                    });
                    if !staged_is_known || !clean { dirty.push(rel.clone()); }
                }
                None => {
                    if let (Some((_, bytes)), Some(t)) = (self.work_file(rel)?, to.get(rel)) {
                        if git_object_sha("blob", &bytes) != t.sha { untracked.push(rel.clone()); }
                    }
                }
            }
        }
        let list = |files: &[String]| files.iter().map(|f| format!("\t{f}\n")).collect::<String>();
        let advice = if verb == "merge" { "merge" } else { "switch branches" };
        if !dirty.is_empty() {
            return Err(Fail::new(1, format!("error: Your local changes to the following files would be overwritten by {verb}:\n{}Please commit your changes or stash them before you {advice}.\nAborting", list(&dirty))));
        }
        if !untracked.is_empty() {
            return Err(Fail::new(1, format!("error: The following untracked working tree files would be overwritten by {verb}:\n{}Please move or remove them before you {advice}.\nAborting", list(&untracked))));
        }
        for rel in paths {
            self.put(rel, to.get(rel))?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct DirNode {
    dirs: BTreeMap<String, DirNode>,
    files: Tree,
}

pub struct BuiltTree {
    pub git_sha: String,
    /// The root node of the folder's content list.
    pub list: String,
    pub files: u64,
    pub total_bytes: u64,
}

/// The root node of the folder `tree_ref`, a content list.
fn list_root(tree_ref: &Value) -> Result<&str, String> {
    content_list::hash_of(tree_ref).ok_or_else(|| "source:tree_not_a_list".to_string())
}

pub fn git_object_sha(kind: &str, body: &[u8]) -> String {
    let mut full = Vec::with_capacity(kind.len() + 24 + body.len());
    let _ = write!(&mut full, "{kind} {}\0", body.len());
    full.extend_from_slice(body);
    host::sha1_hex(&full)
}

fn tree_object_sha<'a>(entries: impl Iterator<Item = (&'a str, &'a str, &'a str)>) -> Result<String, String> {
    let mut entries: Vec<_> = entries.collect();
    entries.sort_by(|a, b| {
        let key = |e: &(&str, &str, &str)| e.0.bytes().chain((e.1 == "40000").then_some(b'/')).collect::<Vec<u8>>();
        key(a).cmp(&key(b))
    });
    let mut body = Vec::new();
    for (name, mode, sha) in entries {
        let _ = write!(&mut body, "{mode} {name}\0");
        if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("git:bad_hex".to_string());
        }
        body.extend((0..40).step_by(2).map(|i| u8::from_str_radix(&sha[i..i + 2], 16).unwrap_or(0)));
    }
    Ok(git_object_sha("tree", &body))
}

/// The mode Git records for a file. Only one that looks like a program is asked for its own.
pub fn git_mode(full: &str, bytes: &[u8]) -> String {
    let runs = access::looks_executable(bytes) && access::access(full) & access::EXECUTE != 0;
    if runs { "100755" } else { "100644" }.to_string()
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// `+0130` as seconds east of UTC.
pub fn zone_seconds(zone: &str) -> i64 {
    let n: i64 = zone.get(1..).and_then(|d| d.parse().ok()).unwrap_or(0);
    let seconds = (n / 100) * 3600 + (n % 100) * 60;
    if zone.starts_with('-') { -seconds } else { seconds }
}

/// The date forms Git takes in `GIT_AUTHOR_DATE` and `--date`: `seconds zone`, `@seconds zone`,
/// ISO 8601 and RFC 2822.
pub fn parse_date(text: &str) -> Option<(i64, String)> {
    let text = text.trim();
    let is_zone = |z: &str| z.len() >= 5 && z.starts_with(['+', '-']) && z[1..].bytes().all(|b| b.is_ascii_digit() || b == b':');
    let mut zone = "+0000".to_string();
    let mut body = text.to_string();
    if let Some((head, tail)) = text.rsplit_once(' ') {
        if is_zone(tail) {
            zone = tail.replace(':', "");
            body = head.to_string();
        } else if tail == "UTC" || tail == "GMT" || tail == "Z" {
            body = head.to_string();
        }
    }
    if let Some(seconds) = body.strip_prefix('@').unwrap_or(&body).parse::<i64>().ok().filter(|_| body.starts_with('@') || body.len() >= 8) {
        return Some((seconds, zone));
    }
    // ISO: the zone may follow the time without a space
    if body.len() > 10 && body.as_bytes()[4] == b'-' {
        if let Some(rest) = body.strip_suffix('Z') {
            body = rest.to_string();
        } else if let Some(at) = body[10..].rfind(['+', '-']).map(|i| i + 10) {
            zone = body[at..].replace(':', "");
            if zone.len() == 3 { zone.push_str("00"); }
            body.truncate(at);
        }
    }
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let words: Vec<&str> = body.split([' ', 'T', ',']).filter(|w| !w.is_empty()).collect();
    let number = |w: &str| w.parse::<i64>().ok();
    let (year, month, day, time) = if let Some(at) = words.iter().position(|w| MONTHS.contains(w)) {
        let month = MONTHS.iter().position(|m| *m == words[at])? as i64 + 1;
        // `7 Apr 2005 22:13:13` or `Thu Apr 7 22:13:13 2005`
        if at > 0 && number(words[at - 1]).is_some() {
            (number(words.get(at + 1)?)?, month, number(words[at - 1])?, words.get(at + 2).copied())
        } else {
            (number(words.get(at + 3)?)?, month, number(words.get(at + 1)?)?, words.get(at + 2).copied())
        }
    } else {
        let date: Vec<i64> = words.first()?.split(['-', '/']).map(number).collect::<Option<_>>()?;
        let [year, month, day] = date[..] else { return None };
        (year, month, day, words.get(1).copied())
    };
    let clock: Vec<i64> = time.unwrap_or("0:0").split('.').next()?.split(':').map(number).collect::<Option<_>>()?;
    let shifted = year - i64::from(month <= 2);
    let era = shifted.div_euclid(400);
    let of_era = shifted.rem_euclid(400);
    let of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
    let seconds = days * 86_400 + clock.first()? * 3600 + clock.get(1).unwrap_or(&0) * 60 + clock.get(2).unwrap_or(&0);
    Some((seconds - zone_seconds(&zone), zone))
}

/// A message as `git commit -m` stores it: no blank lines at either end, one between paragraphs
/// and no space at a line's end.
pub fn clean_message(message: &str) -> String {
    let mut out = String::new();
    let mut blank = false;
    for line in message.lines().map(str::trim_end) {
        if line.is_empty() {
            blank = !out.is_empty();
            continue;
        }
        if std::mem::take(&mut blank) { out.push('\n'); }
        out.push_str(line);
        out.push('\n');
    }
    out
}
