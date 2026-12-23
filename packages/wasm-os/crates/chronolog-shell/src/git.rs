//! Chronolog-native Rust Git client running directly over `chronolog_proc` host imports
//! (`source_query`, `source_push`, `cas_get`, `cas_put`, `sha1`) and `/mnt` or `/tmp` VFS.
//!
//! Wire-compatible with `chronolog/source` (`chronolog-source/v3`) and `git-remote-chronolog`
//! (`chronolog-source-tree/v2`), with ZERO `.git/objects` loose-file churn, ZERO zlib
//! compression overhead, and ZERO subprocesses!

use crate::input::Input;
use crate::access;
use chronolog_proc_sdk::{self as sdk, content_list};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SOURCE_TREE_FORMAT: &str = "chronolog-source-tree/v2";
const REPO_META_FILE: &str = ".git/chronolog.json";

#[derive(Clone)]
struct StagedEntry {
    mode: String,
    sha: String,
    cas_hash: String,
    bytes: usize,
}

#[derive(Clone)]
struct LocalCommit {
    sha: String,
    raw_b64: String,
    tree_sha: String,
    tree_ref: Value,
    files: u64,
    bytes: u64,
    parents: Vec<String>,
    author: String,
    message: String,
    committed_at: u64,
}

struct RepoMeta {
    head_ref: String, // e.g. "refs/heads/main"
    branches: BTreeMap<String, String>,
    remotes: BTreeMap<String, String>,
    config: BTreeMap<String, String>,
    index: BTreeMap<String, StagedEntry>,
    commits: BTreeMap<String, LocalCommit>,
}

impl RepoMeta {
    fn new(default_branch: &str) -> Self {
        Self {
            head_ref: format!("refs/heads/{default_branch}"),
            branches: BTreeMap::new(),
            remotes: BTreeMap::new(),
            config: BTreeMap::new(),
            index: BTreeMap::new(),
            commits: BTreeMap::new(),
        }
    }

    fn head_sha(&self) -> Option<String> {
        self.branches.get(&self.head_ref).cloned()
    }

    fn current_branch_short(&self) -> String {
        self.head_ref
            .strip_prefix("refs/heads/")
            .unwrap_or(&self.head_ref)
            .to_string()
    }

    fn to_json_bytes(&self) -> Result<Vec<u8>, String> {
        let mut out = Vec::with_capacity(
            256 + self.index.len() * 160 + self.commits.len() * 512,
        );
        let write_str = |out: &mut Vec<u8>, s: &str| -> Result<(), String> {
            serde_json::to_writer(&mut *out, s).map_err(|e| e.to_string())
        };
        let write_str_map = |out: &mut Vec<u8>, m: &BTreeMap<String, String>| -> Result<(), String> {
            out.push(b'{');
            for (i, (k, v)) in m.iter().enumerate() {
                if i > 0 { out.push(b','); }
                serde_json::to_writer(&mut *out, k).map_err(|e| e.to_string())?;
                out.push(b':');
                serde_json::to_writer(&mut *out, v).map_err(|e| e.to_string())?;
            }
            out.push(b'}');
            Ok(())
        };
        out.extend_from_slice(br#"{"branches":"#);
        write_str_map(&mut out, &self.branches)?;
        out.extend_from_slice(br#","commits":{"#);
        for (i, (sha, c)) in self.commits.iter().enumerate() {
            if i > 0 { out.push(b','); }
            write_str(&mut out, sha)?;
            out.extend_from_slice(br#":{"author":"#);
            write_str(&mut out, &c.author)?;
            let _ = write!(&mut out, r#","bytes":{},"committedAt":{},"files":{},"message":"#, c.bytes, c.committed_at, c.files);
            write_str(&mut out, &c.message)?;
            out.extend_from_slice(br#","parents":["#);
            for (pi, p) in c.parents.iter().enumerate() {
                if pi > 0 { out.push(b','); }
                write_str(&mut out, p)?;
            }
            out.extend_from_slice(br#"],"raw":"#);
            write_str(&mut out, &c.raw_b64)?;
            out.extend_from_slice(br#","sha":"#);
            write_str(&mut out, &c.sha)?;
            out.extend_from_slice(br#","treeRef":"#);
            serde_json::to_writer(&mut out, &c.tree_ref).map_err(|e| e.to_string())?;
            out.extend_from_slice(br#","treeSha":"#);
            write_str(&mut out, &c.tree_sha)?;
            out.push(b'}');
        }
        out.extend_from_slice(br#"},"config":"#);
        write_str_map(&mut out, &self.config)?;
        out.extend_from_slice(br#","format":"chronolog-git-repo/v1","headRef":"#);
        write_str(&mut out, &self.head_ref)?;
        out.extend_from_slice(br#","index":{"#);
        for (i, (path, e)) in self.index.iter().enumerate() {
            if i > 0 { out.push(b','); }
            write_str(&mut out, path)?;
            let _ = write!(&mut out, r#":{{"bytes":{},"casHash":"#, e.bytes);
            write_str(&mut out, &e.cas_hash)?;
            out.extend_from_slice(br#","mode":"#);
            write_str(&mut out, &e.mode)?;
            out.extend_from_slice(br#","sha":"#);
            write_str(&mut out, &e.sha)?;
            out.push(b'}');
        }
        out.extend_from_slice(br#"},"remotes":"#);
        write_str_map(&mut out, &self.remotes)?;
        out.push(b'}');
        Ok(out)
    }

    fn from_json(v: &Value) -> Result<Self, String> {
        let head_ref = v
            .get("headRef")
            .and_then(Value::as_str)
            .unwrap_or("refs/heads/main")
            .to_string();
        let mut branches = BTreeMap::new();
        if let Some(obj) = v.get("branches").and_then(Value::as_object) {
            for (k, val) in obj {
                if let Some(s) = val.as_str() {
                    branches.insert(k.clone(), s.to_string());
                }
            }
        }
        let mut remotes = BTreeMap::new();
        if let Some(obj) = v.get("remotes").and_then(Value::as_object) {
            for (k, val) in obj {
                if let Some(s) = val.as_str() {
                    remotes.insert(k.clone(), s.to_string());
                }
            }
        }
        let mut config = BTreeMap::new();
        if let Some(obj) = v.get("config").and_then(Value::as_object) {
            for (k, val) in obj {
                if let Some(s) = val.as_str() {
                    config.insert(k.clone(), s.to_string());
                }
            }
        }
        let mut index = BTreeMap::new();
        if let Some(obj) = v.get("index").and_then(Value::as_object) {
            for (path, val) in obj {
                index.insert(
                    path.clone(),
                    StagedEntry {
                        mode: val.get("mode").and_then(Value::as_str).unwrap_or("100644").to_string(),
                        sha: val.get("sha").and_then(Value::as_str).unwrap_or("").to_string(),
                        cas_hash: val.get("casHash").and_then(Value::as_str).unwrap_or("").to_string(),
                        bytes: val.get("bytes").and_then(Value::as_u64).unwrap_or(0) as usize,
                    },
                );
            }
        }
        let mut commits = BTreeMap::new();
        if let Some(obj) = v.get("commits").and_then(Value::as_object) {
            for (sha, val) in obj {
                let parents = val
                    .get("parents")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                commits.insert(
                    sha.clone(),
                    LocalCommit {
                        sha: val.get("sha").and_then(Value::as_str).unwrap_or(sha).to_string(),
                        raw_b64: val.get("raw").and_then(Value::as_str).unwrap_or("").to_string(),
                        tree_sha: val.get("treeSha").and_then(Value::as_str).unwrap_or("").to_string(),
                        tree_ref: val.get("treeRef").cloned().unwrap_or(Value::Null),
                        files: val.get("files").and_then(Value::as_u64).unwrap_or(0),
                        bytes: val.get("bytes").and_then(Value::as_u64).unwrap_or(0),
                        parents,
                        author: val.get("author").and_then(Value::as_str).unwrap_or("").to_string(),
                        message: val.get("message").and_then(Value::as_str).unwrap_or("").to_string(),
                        committed_at: val.get("committedAt").and_then(Value::as_u64).unwrap_or(0),
                    },
                );
            }
        }
        Ok(Self {
            head_ref,
            branches,
            remotes,
            config,
            index,
            commits,
        })
    }
}

fn norm_abs(cwd: &str, p: &str) -> String {
    let raw = if p.starts_with('/') {
        p.to_string()
    } else if cwd == "/" {
        format!("/{p}")
    } else {
        format!("{cwd}/{p}")
    };
    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop();
        } else {
            stack.push(seg);
        }
    }
    if stack.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", stack.join("/"))
    }
}

fn find_repo_root(cwd: &str) -> Option<String> {
    let mut cur = norm_abs(cwd, ".");
    loop {
        let meta = if cur == "/" {
            format!("/{REPO_META_FILE}")
        } else {
            format!("{cur}/{REPO_META_FILE}")
        };
        if Path::new(&meta).exists() {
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

fn load_repo(root: &str) -> Result<RepoMeta, String> {
    let meta_path = format!("{root}/{REPO_META_FILE}");
    let bytes = fs::read(&meta_path).map_err(|e| format!("not a git repository ({meta_path}): {e}"))?;
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| format!("corrupt git metadata: {e}"))?;
    RepoMeta::from_json(&val)
}

fn save_repo(root: &str, meta: &RepoMeta) -> Result<(), String> {
    let git_dir = format!("{root}/.git");
    fs::create_dir_all(&git_dir).map_err(|e| format!("mkdir {git_dir}: {e}"))?;
    let meta_path = format!("{root}/{REPO_META_FILE}");
    let bytes = meta.to_json_bytes()?;
    fs::write(&meta_path, bytes).map_err(|e| format!("write {meta_path}: {e}"))?;
    Ok(())
}

fn git_object_sha(kind: &str, body: &[u8]) -> String {
    let mut full = Vec::with_capacity(kind.len() + 24 + body.len());
    let _ = write!(&mut full, "{kind} {}\0", body.len());
    full.extend_from_slice(body);
    sdk::sha1_hex(&full)
}

fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    let bytes = s.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err("git:bad_hex".to_string());
    }
    let nib = |b: u8| -> Result<u8, String> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            b'A'..=b'F' => Ok(b - b'A' + 10),
            _ => Err("git:bad_hex".to_string()),
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for i in (0..bytes.len()).step_by(2) {
        out.push((nib(bytes[i])? << 4) | nib(bytes[i + 1])?);
    }
    Ok(out)
}

fn topic_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let stripped = trimmed
        .strip_prefix("chronolog::")
        .or_else(|| trimmed.strip_prefix("chronolog://"))
        .or_else(|| trimmed.strip_prefix("tendril::"))
        .or_else(|| trimmed.strip_prefix("tendril://"))
        .unwrap_or(trimmed)
        .trim_start_matches('/');
    if stripped.is_empty() || stripped == "self" {
        "source".to_string()
    } else {
        stripped.to_string()
    }
}

// --- Tree builder (canonical Git SHA-1 + chronolog-source-tree/v2 CAS DAG) ----------------------

#[derive(Default)]
struct DirNode {
    dirs: BTreeMap<String, DirNode>,
    files: BTreeMap<String, StagedEntry>,
}

struct BuiltTree {
    git_sha: String,
    /// The root node of the directory's content list.
    list: String,
    files: u64,
    total_bytes: u64,
}

fn cas_cache_path(root: &str, hash: &str) -> String {
    format!("{root}/.git/cas/{hash}")
}

fn cache_cas_local(root: &str, hash: &str, bytes: &[u8]) {
    let path = cas_cache_path(root, hash);
    if !Path::new(&path).is_file() {
        let _ = fs::create_dir_all(format!("{root}/.git/cas"));
        let _ = fs::write(&path, bytes);
    }
}

fn read_cas_local(root: &str, hash: &str) -> Result<Vec<u8>, String> {
    if let Ok(bytes) = sdk::cas_read(hash) {
        cache_cas_local(root, hash, &bytes);
        return Ok(bytes);
    }
    fs::read(cas_cache_path(root, hash)).map_err(|_| format!("git: missing local object {hash}"))
}

/// The root node of the directory `tree_ref`, a content list.
fn list_root(tree_ref: &Value) -> Result<&str, String> {
    content_list::hash_of(tree_ref).ok_or_else(|| "source:tree_not_a_list".to_string())
}

/// The text of the directory `tree_ref`. What its list does not link is not admitted, so it cannot be read.
fn read_tree_text(root: &str, tree_ref: &Value) -> Result<Vec<u8>, String> {
    let list = content_list::parse(&read_cas_local(root, list_root(tree_ref)?)?).ok_or_else(|| "source:bad_tree_list".to_string())?;
    let mut groups = list.groups;
    while let Some(hash) = groups.pop() {
        // A repository of an earlier run has its files in `.git/cas`, where no node has to admit them
        if let Ok(bytes) = sdk::cas_read(&hash) {
            groups.extend(content_list::parse(&bytes).ok_or_else(|| "source:bad_tree_list".to_string())?.groups);
        }
    }
    let (_, text) = list.text.ok_or_else(|| "source:bad_tree_list".to_string())?;
    read_cas_local(root, &text)
}

fn re_admit_tree(root: &str, expected_sha: &str, tree_ref: &Value) -> Result<(), String> {
    let node = list_root(tree_ref)?;
    if sdk::cas_read(node).is_ok() {
        return Ok(());
    }
    let missing = |hash: &str| format!("git push: missing local tree object {hash}");
    let (text_ref, text_hash) = fs::read(cas_cache_path(root, node)).ok()
        .and_then(|bytes| content_list::parse(&bytes)?.text).ok_or_else(|| missing(node))?;
    let raw_json = fs::read(cas_cache_path(root, &text_hash)).map_err(|_| missing(&text_hash))?;
    let parsed: Value = serde_json::from_slice(&raw_json).map_err(|e| format!("source:bad_tree_json:{e}"))?;
    let arr = parsed.get("entries").and_then(Value::as_array)
        .ok_or_else(|| "source:bad_tree_entries".to_string())?;
    let mut links: Vec<String> = Vec::new();
    let mut verify_body: Vec<(String, bool, String, String)> = Vec::with_capacity(arr.len());
    for item in arr {
        let tuple = item.as_array().ok_or_else(|| "source:bad_entry".to_string())?;
        if tuple.len() < 4 { return Err("source:short_entry".to_string()); }
        let name = tuple[0].as_str().ok_or_else(|| "source:bad_name".to_string())?.to_string();
        let mode = tuple[1].as_str().ok_or_else(|| "source:bad_mode".to_string())?.to_string();
        let sha = tuple[2].as_str().ok_or_else(|| "source:bad_sha".to_string())?.to_string();
        let child_ref = &tuple[3];
        if mode == "40000" {
            re_admit_tree(root, &sha, child_ref)?;
            links.push(list_root(child_ref)?.to_string());
            verify_body.push((name, true, mode, sha));
        } else {
            let child_hash = child_ref.get("hash").and_then(Value::as_str)
                .ok_or_else(|| "source:child_missing_hash".to_string())?.to_string();
            if sdk::cas_read(&child_hash).is_err() {
                let blob = fs::read(cas_cache_path(root, &child_hash))
                    .map_err(|_| format!("git push: missing local blob {child_hash}"))?;
                if git_object_sha("blob", &blob) != sha {
                    return Err(format!("git push: blob SHA mismatch for {name}"));
                }
                if sdk::cas_write(&blob, &[])? != child_hash {
                    return Err(format!("git push: blob CAS hash mismatch for {name}"));
                }
            }
            links.push(child_hash);
            verify_body.push((name, false, mode, sha));
        }
    }
    verify_body.sort_by(|a, b| {
        let ka = if a.1 { format!("{}/", a.0) } else { a.0.clone() };
        let kb = if b.1 { format!("{}/", b.0) } else { b.0.clone() };
        ka.as_bytes().cmp(kb.as_bytes())
    });
    let mut git_body = Vec::new();
    for (name, _, mode, sha) in verify_body {
        git_body.extend_from_slice(mode.as_bytes());
        git_body.push(b' ');
        git_body.extend_from_slice(name.as_bytes());
        git_body.push(0);
        git_body.extend_from_slice(&hex_decode(&sha)?);
    }
    if !expected_sha.is_empty() && git_object_sha("tree", &git_body) != expected_sha {
        return Err("git push: tree SHA mismatch".to_string());
    }
    if sdk::cas_write(&raw_json, &[])? != text_hash || content_list::store(&text_ref, &text_hash, &links, &mut sdk::cas_write)? != node {
        return Err("git push: tree CAS hash mismatch".to_string());
    }
    Ok(())
}

fn build_source_tree(repo_root: &str, dir: &DirNode) -> Result<BuiltTree, String> {
    struct Entry {
        name: String,
        is_dir: bool,
        mode: String,
        git_sha: String,
        ref_obj: Value,
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut links: Vec<String> = Vec::new();
    let mut files = 0u64;
    let mut total_bytes = 0u64;

    for (name, f) in &dir.files {
        links.push(f.cas_hash.clone());
        files += 1;
        total_bytes += f.bytes as u64;
        entries.push(Entry {
            name: name.clone(),
            is_dir: false,
            mode: f.mode.clone(),
            git_sha: f.sha.clone(),
            ref_obj: json!({
                "profile": "chronolog-blob-v2",
                "visibility": "public",
                "hash": f.cas_hash,
                "bytes": f.bytes,
                "mediaType": "application/octet-stream",
            }),
        });
    }
    for (name, sub) in &dir.dirs {
        let built = build_source_tree(repo_root, sub)?;
        links.push(built.list.clone());
        files += built.files;
        total_bytes += built.total_bytes;
        entries.push(Entry {
            name: name.clone(),
            is_dir: true,
            mode: "40000".to_string(),
            git_sha: built.git_sha,
            ref_obj: json!(content_list::cas_ref(&built.list)),
        });
    }

    // Exact Git tree sort rule: directories compare with a trailing '/'
    entries.sort_by(|a, b| {
        let ka = a.name.as_bytes().iter().copied().chain(a.is_dir.then_some(b'/'));
        let kb = b.name.as_bytes().iter().copied().chain(b.is_dir.then_some(b'/'));
        ka.cmp(kb)
    });

    let mut git_body = Vec::new();
    let mut json_entries = Vec::with_capacity(entries.len());
    for e in &entries {
        git_body.extend_from_slice(e.mode.as_bytes());
        git_body.push(b' ');
        git_body.extend_from_slice(e.name.as_bytes());
        git_body.push(0);
        git_body.extend_from_slice(&hex_decode(&e.git_sha)?);
        json_entries.push(json!([e.name, e.mode, e.git_sha, e.ref_obj]));
    }
    let git_sha = git_object_sha("tree", &git_body);
    let doc = json!({ "format": SOURCE_TREE_FORMAT, "entries": json_entries });
    let doc_bytes = doc.to_string().into_bytes();
    let text = sdk::cas_write(&doc_bytes, &[])?;
    cache_cas_local(repo_root, &text, &doc_bytes);
    let mut root = Vec::new();
    let list = content_list::store(&json!(content_list::cas_ref(&text)).to_string(), &text, &links, &mut |bytes, links| {
        root = bytes.to_vec();
        sdk::cas_write(bytes, links)
    })?;
    cache_cas_local(repo_root, &list, &root);
    Ok(BuiltTree {
        git_sha,
        list,
        files,
        total_bytes,
    })
}

fn build_root_tree(repo_root: &str, index: &BTreeMap<String, StagedEntry>) -> Result<BuiltTree, String> {
    let mut root = DirNode::default();
    for (rel_path, entry) in index {
        let parts: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
        if parts.is_empty() {
            continue;
        }
        let mut cur = &mut root;
        for &dir_seg in &parts[..parts.len() - 1] {
            cur = cur.dirs.entry(dir_seg.to_string()).or_default();
        }
        cur.files.insert(parts[parts.len() - 1].to_string(), entry.clone());
    }
    match build_source_tree(repo_root, &root) {
        Err(e) if e == "cas_put:unadmitted_link" || e == "chronolog_proc:unauthorized_or_undeclared" => {
            for (rel, entry) in index {
                let bytes = staged_bytes(repo_root, rel, entry)?;
                let h = sdk::cas_write(&bytes, &[])?;
                if h != entry.cas_hash {
                    return Err(format!("{rel}: index CAS hash mismatch"));
                }
                cache_cas_local(repo_root, &h, &bytes);
            }
            build_source_tree(repo_root, &root)
        }
        res => res,
    }
}

fn collect_worktree_files(root: &str, rel_prefix: &str, out: &mut BTreeSet<String>) -> Result<(), String> {
    let full_dir = if rel_prefix.is_empty() {
        root.to_string()
    } else {
        format!("{root}/{rel_prefix}")
    };
    let entries = fs::read_dir(&full_dir).map_err(|e| format!("read_dir {full_dir}: {e}"))?;
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if name == ".git" {
                continue;
            }
            names.push(name.to_string());
        }
    }
    names.sort();
    for name in names {
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let full = format!("{root}/{rel}");
        if let Ok(md) = fs::metadata(&full) {
            if md.is_dir() {
                collect_worktree_files(root, &rel, out)?;
            } else {
                out.insert(rel);
            }
        }
    }
    Ok(())
}

fn read_tree_to_map(
    repo_root: &str,
    expected_sha: &str,
    tree_ref: &Value,
    prefix: &str,
    out_files: &mut BTreeMap<String, (StagedEntry, Vec<u8>)>,
) -> Result<(), String> {
    let raw_json = read_tree_text(repo_root, tree_ref)?;
    let parsed: Value = serde_json::from_slice(&raw_json).map_err(|e| format!("source:bad_tree_json:{e}"))?;
    if parsed.get("format").and_then(Value::as_str) != Some(SOURCE_TREE_FORMAT) {
        return Err("source:unexpected_tree_format".to_string());
    }
    let arr = parsed
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| "source:bad_tree_entries".to_string())?;

    let mut verify_body: Vec<(String, bool, String, String)> = Vec::with_capacity(arr.len());
    for item in arr {
        let tuple = item.as_array().ok_or_else(|| "source:bad_entry".to_string())?;
        if tuple.len() < 4 {
            return Err("source:short_entry".to_string());
        }
        let name = tuple[0].as_str().ok_or_else(|| "source:bad_name".to_string())?.to_string();
        let mode = tuple[1].as_str().ok_or_else(|| "source:bad_mode".to_string())?.to_string();
        let sha = tuple[2].as_str().ok_or_else(|| "source:bad_sha".to_string())?.to_string();
        let child_ref = &tuple[3];
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        if mode == "40000" {
            read_tree_to_map(repo_root, &sha, child_ref, &rel, out_files)?;
            verify_body.push((name, true, mode, sha));
        } else {
            let blob_hash = child_ref
                .get("hash")
                .and_then(Value::as_str)
                .ok_or_else(|| "source:blob_missing_hash".to_string())?
                .to_string();
            let blob_bytes = read_cas_local(repo_root, &blob_hash)?;
            let got = git_object_sha("blob", &blob_bytes);
            if got != sha {
                return Err(format!("source:blob_hash_mismatch:{rel}:expected={sha}:got={got}"));
            }
            let entry = StagedEntry {
                mode: mode.clone(),
                sha: sha.clone(),
                cas_hash: blob_hash,
                bytes: blob_bytes.len(),
            };
            out_files.insert(rel, (entry, blob_bytes));
            verify_body.push((name, false, mode, sha));
        }
    }
    verify_body.sort_by(|a, b| {
        let ka = if a.1 { format!("{}/", a.0) } else { a.0.clone() };
        let kb = if b.1 { format!("{}/", b.0) } else { b.0.clone() };
        ka.as_bytes().cmp(kb.as_bytes())
    });
    let mut git_body = Vec::new();
    for (name, _, mode, sha) in verify_body {
        git_body.extend_from_slice(mode.as_bytes());
        git_body.push(b' ');
        git_body.extend_from_slice(name.as_bytes());
        git_body.push(0);
        git_body.extend_from_slice(&hex_decode(&sha)?);
    }
    let got_tree = git_object_sha("tree", &git_body);
    if !expected_sha.is_empty() && got_tree != expected_sha {
        return Err(format!("source:tree_hash_mismatch:expected={expected_sha}:got={got_tree}"));
    }
    Ok(())
}

fn parse_commit_meta(raw: &[u8]) -> (String, String, u64) {
    let text = String::from_utf8_lossy(raw);
    let mut author = String::new();
    let mut committed_at = 0u64;
    let mut message = String::new();
    if let Some((hdr, msg)) = text.split_once("\n\n") {
        message = msg.trim_end_matches('\n').to_string();
        for line in hdr.lines() {
            if let Some(a) = line.strip_prefix("author ") {
                author = a.to_string();
            } else if let Some(c) = line.strip_prefix("committer ") {
                let parts: Vec<&str> = c.split_whitespace().collect();
                if parts.len() >= 2 {
                    committed_at = parts[parts.len() - 2].parse().unwrap_or(0);
                }
            }
        }
    }
    (author, message, committed_at)
}

pub fn run(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin: &Input,
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> i32 {
    let mut effective_cwd = cwd.to_string();
    let mut effective_env: Option<BTreeMap<String, String>> = None;
    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "-C" if idx + 1 < args.len() => {
                effective_cwd = norm_abs(&effective_cwd, &args[idx + 1]);
                idx += 2;
            }
            "-c" if idx + 1 < args.len() => {
                if let Some((k, v)) = args[idx + 1].split_once('=') {
                    let map = effective_env.get_or_insert_with(|| env.clone());
                    match k.trim() {
                        "user.name" => { map.insert("GIT_AUTHOR_NAME".to_string(), v.to_string()); }
                        "user.email" => { map.insert("GIT_AUTHOR_EMAIL".to_string(), v.to_string()); }
                        _ => {}
                    }
                }
                idx += 2;
            }
            _ => break,
        }
    }
    let sub_args = &args[idx..];
    let cwd = effective_cwd.as_str();
    let env = effective_env.as_ref().unwrap_or(env);
    if sub_args.is_empty() || sub_args[0] == "--help" || sub_args[0] == "-h" {
        let _ = writeln!(
            stdout,
            "usage: git [-C <path>] [-c <name>=<value>] <init|clone|config|remote|status|add|rm|mv|commit|log|diff|apply|branch|checkout|switch|restore|reset|merge|stash|tag|clean|blame|rev-parse|show|ls-files|ls-remote|push|pull|fetch> [args...]"
        );
        return 0;
    }
    let res = match sub_args[0].as_str() {
        "init" => cmd_init(&sub_args[1..], cwd, stdout),
        "clone" => cmd_clone(&sub_args[1..], cwd, stdout),
        "config" => cmd_config(&sub_args[1..], cwd, stdout),
        "remote" => cmd_remote(&sub_args[1..], cwd, stdout),
        "status" => cmd_status(&sub_args[1..], cwd, stdout),
        "add" => cmd_add(&sub_args[1..], cwd),
        "rm" => cmd_rm(&sub_args[1..], cwd, stdout),
        "mv" => cmd_mv(&sub_args[1..], cwd),
        "commit" => cmd_commit(&sub_args[1..], cwd, env, stdout),
        "log" => cmd_log(&sub_args[1..], cwd, stdout),
        "diff" => cmd_diff(&sub_args[1..], cwd, stdout),
        "apply" => crate::patch::apply(&sub_args[1..], cwd, stdin, true).map_err(|e| format!("git apply: {e}")),
        "branch" => cmd_branch(&sub_args[1..], cwd, stdout),
        "checkout" => cmd_checkout(&sub_args[1..], cwd, stdout),
        "switch" => cmd_switch(&sub_args[1..], cwd, stdout),
        "restore" => cmd_restore(&sub_args[1..], cwd),
        "reset" => cmd_reset(&sub_args[1..], cwd, stdout),
        "merge" => cmd_merge(&sub_args[1..], cwd, env, stdout),
        "stash" => cmd_stash(&sub_args[1..], cwd, stdout),
        "tag" => cmd_tag(&sub_args[1..], cwd, stdout),
        "clean" => cmd_clean(&sub_args[1..], cwd, stdout),
        "blame" => cmd_blame(&sub_args[1..], cwd, stdout),
        "rev-parse" => cmd_rev_parse(&sub_args[1..], cwd, stdout),
        "show" => cmd_show(&sub_args[1..], cwd, stdout),
        "ls-files" => cmd_ls_files(cwd, stdout),
        "ls-remote" => cmd_ls_remote(&sub_args[1..], cwd, stdout),
        "push" => cmd_push(&sub_args[1..], cwd, stdout),
        "pull" => cmd_pull(&sub_args[1..], cwd, stdout),
        "fetch" => cmd_fetch(&sub_args[1..], cwd, stdout),
        other => Err(format!("git: '{other}' is not a git command")),
    };
    match res {
        Ok(()) => 0,
        Err(msg) => {
            let _ = writeln!(stderr, "{msg}");
            1
        }
    }
}

fn cmd_init(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let mut branch = "main".to_string();
    let mut target_dir = cwd.to_string();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-b" | "--initial-branch" if i + 1 < args.len() => {
                branch = args[i + 1].clone();
                i += 2;
            }
            s if s.starts_with('-') => i += 1,
            dir => {
                target_dir = norm_abs(cwd, dir);
                i += 1;
            }
        }
    }
    fs::create_dir_all(&target_dir).map_err(|e| format!("git init: mkdir {target_dir}: {e}"))?;
    let meta = RepoMeta::new(&branch);
    save_repo(&target_dir, &meta)?;
    let _ = writeln!(stdout, "Initialized empty Chronolog Git repository in {target_dir}/.git/");
    Ok(())
}

fn cmd_config(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let filtered: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if filtered.len() == 1 {
        if let Some(v) = meta.config.get(filtered[0]) {
            let _ = writeln!(stdout, "{v}");
        }
        return Ok(());
    }
    if filtered.len() >= 2 {
        meta.config.insert(filtered[0].clone(), filtered[1].clone());
        save_repo(&root, &meta)?;
        return Ok(());
    }
    Err("usage: git config <key> [value]".to_string())
}

fn cmd_remote(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    if args.is_empty() || args[0] == "-v" {
        for (name, url) in &meta.remotes {
            if args.first().map(String::as_str) == Some("-v") {
                let _ = writeln!(stdout, "{name}\t{url} (fetch)");
                let _ = writeln!(stdout, "{name}\t{url} (push)");
            } else {
                let _ = writeln!(stdout, "{name}");
            }
        }
        return Ok(());
    }
    match args[0].as_str() {
        "add" if args.len() >= 3 => {
            meta.remotes.insert(args[1].clone(), args[2].clone());
            save_repo(&root, &meta)?;
            Ok(())
        }
        "set-url" if args.len() >= 3 => {
            meta.remotes.insert(args[1].clone(), args[2].clone());
            save_repo(&root, &meta)?;
            Ok(())
        }
        "remove" | "rm" if args.len() >= 2 => {
            meta.remotes.remove(&args[1]);
            save_repo(&root, &meta)?;
            Ok(())
        }
        _ => Err("usage: git remote [add <name> <url> | -v]".to_string()),
    }
}

// CAS admission is invocation-scoped. Preserve the staged bytes in the same
// demand-paged VFS as the working tree so a later invocation can reconstruct
// the exact base without granting ambient access to arbitrary CAS refs.
// One slot per path, replaced on re-stage, with VFS chunk deduplication.
fn index_path(root: &str, rel: &str) -> String {
    format!("{root}/.git/index/{}", sdk::sha256_hex(rel.as_bytes()))
}

fn stage_bytes(root: &str, rel: &str, bytes: &[u8]) -> Result<(), String> {
    let path = index_path(root, rel);
    fs::create_dir_all(format!("{root}/.git/index")).map_err(|e| e.to_string())?;
    fs::write(path, bytes).map_err(|e| format!("index {rel}: {e}"))
}

fn staged_bytes(root: &str, rel: &str, entry: &StagedEntry) -> Result<Vec<u8>, String> {
    let bytes = sdk::cas_read(&entry.cas_hash).or_else(|_| {
        fs::read(index_path(root, rel)).map_err(|_| format!("{rel}: missing index data, run git add"))
    })?;
    if bytes.len() != entry.bytes || git_object_sha("blob", &bytes) != entry.sha {
        return Err(format!("{rel}: index blob mismatch"));
    }
    Ok(bytes)
}

fn cmd_add(args: &[String], cwd: &str) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    if args.is_empty() {
        return Err("Nothing specified, nothing added.".to_string());
    }
    let mut to_stage = BTreeSet::new();
    for raw in args {
        if raw == "-A" || raw == "--all" || raw == "." {
            collect_worktree_files(&root, "", &mut to_stage)?;
            // Drop stale staging data when a tracked path is deleted.
            meta.index.retain(|k, _| {
                if to_stage.contains(k) { return true; }
                let _ = fs::remove_file(index_path(&root, k));
                false
            });
        } else if raw.starts_with('-') {
            continue;
        } else {
            let abs = norm_abs(cwd, raw);
            let rel = abs
                .strip_prefix(&format!("{root}/"))
                .ok_or_else(|| format!("fatal: '{raw}' is outside repository"))?
                .to_string();
            let md = fs::metadata(&abs).map_err(|_| format!("fatal: pathspec '{raw}' did not match any files"))?;
            if md.is_dir() {
                collect_worktree_files(&root, &rel, &mut to_stage)?;
            } else {
                to_stage.insert(rel);
            }
        }
    }
    if !to_stage.is_empty() {
        fs::create_dir_all(format!("{root}/.git/index")).map_err(|e| e.to_string())?;
    }
    for rel in to_stage {
        let full = format!("{root}/{rel}");
        let bytes = fs::read(&full).map_err(|e| format!("git add: read {full}: {e}"))?;
        let sha = git_object_sha("blob", &bytes);
        let cas_hash = sdk::cas_write(&bytes, &[])?;
        cache_cas_local(&root, &cas_hash, &bytes);
        let idx_path = index_path(&root, &rel);
        if !meta.index.get(&rel).is_some_and(|e| e.sha == sha)
            || !Path::new(&idx_path).is_file()
        {
            fs::write(&idx_path, &bytes).map_err(|e| format!("index {rel}: {e}"))?;
        }
        meta.index.insert(
            rel,
            StagedEntry {
                mode: git_mode(&full, &bytes),
                sha,
                cas_hash,
                bytes: bytes.len(),
            },
        );
    }
    save_repo(&root, &meta)?;
    Ok(())
}

fn parse_git_date(raw: Option<&String>) -> (u64, String) {
    if let Some(s) = raw {
        let parts: Vec<&str> = s.split_whitespace().collect();
        if let Some(ts) = parts.first().and_then(|t| t.parse::<u64>().ok()) {
            let tz = parts.get(1).copied().unwrap_or("+0000").to_string();
            return (ts, tz);
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (ts, "+0000".to_string())
}

fn cmd_commit(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdout: &mut Vec<u8>,
) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let mut message: Option<String> = None;
    let mut stage_all = false;
    let mut amend = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-m" | "--message" if i + 1 < args.len() => {
                message = Some(args[i + 1].clone());
                i += 2;
            }
            "-a" | "--all" => {
                stage_all = true;
                i += 1;
            }
            "--amend" => {
                amend = true;
                i += 1;
            }
            "-am" if i + 1 < args.len() => {
                stage_all = true;
                message = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let msg = match message {
        Some(m) => m,
        None if amend => meta.head_sha().and_then(|s| meta.commits.get(&s)).map(|c| c.message.clone())
            .ok_or_else(|| "fatal: nothing to amend".to_string())?,
        None => return Err("error: commit message required (-m <msg>)".to_string()),
    };
    if stage_all {
        let keys: Vec<String> = meta.index.keys().cloned().collect();
        for rel in keys {
            let full = format!("{root}/{rel}");
            if let Ok(bytes) = fs::read(&full) {
                let sha = git_object_sha("blob", &bytes);
                if meta
                    .index
                    .get(&rel)
                    .is_some_and(|prev| prev.bytes == bytes.len() && prev.sha == sha)
                {
                    continue;
                }
                let cas_hash = sdk::cas_write(&bytes, &[])?;
        cache_cas_local(&root, &cas_hash, &bytes);
                stage_bytes(&root, &rel, &bytes)?;
                meta.index.insert(
                    rel,
                    StagedEntry {
                        mode: git_mode(&full, &bytes),
                        sha,
                        cas_hash,
                        bytes: bytes.len(),
                    },
                );
            }
        }
    }

    // Same-invocation add + commit can build directly. If an earlier
    // invocation staged the index, build_root_tree re-admits verified VFS copies.
    let built = build_root_tree(&root, &meta.index)?;
    let parents: Vec<String> = if amend {
        meta.head_sha().and_then(|s| meta.commits.get(&s)).map(|c| c.parents.clone()).unwrap_or_default()
    } else {
        meta.head_sha().into_iter().collect()
    };

    let author_name = env
        .get("GIT_AUTHOR_NAME")
        .or_else(|| meta.config.get("user.name"))
        .or_else(|| env.get("USER"))
        .cloned()
        .unwrap_or_else(|| "Chronolog User".to_string());
    let author_email = env
        .get("GIT_AUTHOR_EMAIL")
        .or_else(|| meta.config.get("user.email"))
        .cloned()
        .unwrap_or_else(|| "user@chronolog.local".to_string());
    let (author_ts, author_tz) = parse_git_date(env.get("GIT_AUTHOR_DATE"));
    let (commit_ts, commit_tz) = parse_git_date(env.get("GIT_COMMITTER_DATE").or_else(|| env.get("GIT_AUTHOR_DATE")));

    let mut body = format!("tree {}\n", built.git_sha);
    for p in &parents {
        body.push_str(&format!("parent {p}\n"));
    }
    let author_line = format!("{author_name} <{author_email}> {author_ts} {author_tz}");
    let committer_line = format!("{author_name} <{author_email}> {commit_ts} {commit_tz}");
    body.push_str(&format!("author {author_line}\n"));
    body.push_str(&format!("committer {committer_line}\n"));
    body.push('\n');
    body.push_str(&msg);
    if !msg.ends_with('\n') {
        body.push('\n');
    }

    let raw_bytes = body.as_bytes();
    let commit_sha = git_object_sha("commit", raw_bytes);
    let tree_ref = json!(content_list::cas_ref(&built.list));
    let commit = LocalCommit {
        sha: commit_sha.clone(),
        raw_b64: sdk::b64_encode(raw_bytes),
        tree_sha: built.git_sha,
        tree_ref,
        files: built.files,
        bytes: built.total_bytes,
        parents,
        author: author_line,
        message: msg.clone(),
        committed_at: commit_ts,
    };
    meta.commits.insert(commit_sha.clone(), commit);
    meta.branches.insert(meta.head_ref.clone(), commit_sha.clone());
    save_repo(&root, &meta)?;

    let short = &commit_sha[..7];
    let branch = meta.current_branch_short();
    let _ = writeln!(stdout, "[{branch} {short}] {msg}");
    Ok(())
}

fn resolve_rev(meta: &RepoMeta, spec: &str) -> Option<String> {
    let (base, steps) = if let Some((b, n)) = spec.split_once('~') {
        (b, n.parse::<usize>().ok().unwrap_or(1))
    } else if spec.ends_with('^') {
        let count = spec.chars().rev().take_while(|&c| c == '^').count();
        (&spec[..spec.len() - count], count)
    } else {
        (spec, 0)
    };
    let mut cur = if base == "HEAD" {
        meta.head_sha()?
    } else if let Some(s) = meta.branches.get(&format!("refs/heads/{base}")) {
        s.clone()
    } else if let Some(s) = meta.branches.get(&format!("refs/tags/{base}")) {
        s.clone()
    } else if let Some(s) = meta.branches.get(&format!("refs/remotes/{base}")) {
        s.clone()
    } else if let Some(s) = meta.branches.get(base) {
        s.clone()
    } else if meta.commits.contains_key(base) {
        base.to_string()
    } else if base.len() >= 4 && base.bytes().all(|b| b.is_ascii_hexdigit()) {
        let hits: Vec<&String> = meta.commits.keys().filter(|k| k.starts_with(base)).collect();
        if hits.len() == 1 { hits[0].clone() } else { return None }
    } else {
        return None;
    };
    for _ in 0..steps {
        cur = meta.commits.get(&cur)?.parents.first()?.clone();
    }
    Some(cur)
}

fn head_tree_map(root: &str, meta: &RepoMeta) -> Result<BTreeMap<String, (StagedEntry, Vec<u8>)>, String> {
    let mut files = BTreeMap::new();
    if let Some(sha) = meta.head_sha() {
        if let Some(c) = meta.commits.get(&sha) {
            read_tree_to_map(root, &c.tree_sha, &c.tree_ref, "", &mut files)?;
        }
    }
    Ok(files)
}

/// Write a file of a tree; an executable one is made so where modes can be changed.
fn write_checked_out(full: &str, bytes: &[u8], mode: &str) -> std::io::Result<()> {
    fs::write(full, bytes)?;
    if mode == "100755" { let _ = access::set_mode(full, 0o755); }
    Ok(())
}

/// The mode Git records for a file. Only one that looks like a program is asked for its own.
fn git_mode(full: &str, bytes: &[u8]) -> String {
    let runs = access::looks_executable(bytes) && access::access(full).is_ok_and(|bits| bits & access::EXECUTE != 0);
    if runs { "100755" } else { "100644" }.to_string()
}

fn checkout_tree_files(root: &str, meta: &mut RepoMeta, files: BTreeMap<String, (StagedEntry, Vec<u8>)>, remove_missing: bool) -> Result<(), String> {
    let prev_index = std::mem::take(&mut meta.index);
    if remove_missing {
        for old_rel in prev_index.keys() {
            if !files.contains_key(old_rel) {
                let _ = fs::remove_file(format!("{root}/{old_rel}"));
                let _ = fs::remove_file(index_path(root, old_rel));
            }
        }
    }
    for (rel, (entry, bytes)) in files {
        let full = format!("{root}/{rel}");
        let unchanged = prev_index
            .get(&rel)
            .is_some_and(|p| p.sha == entry.sha && p.bytes == entry.bytes)
            && fs::read(&full).ok().as_deref() == Some(bytes.as_slice());
        if !unchanged {
            if let Some(parent) = Path::new(&full).parent() {
                let _ = fs::create_dir_all(parent);
            }
            write_checked_out(&full, &bytes, &entry.mode).map_err(|e| format!("write {full}: {e}"))?;
            stage_bytes(root, &rel, &bytes)?;
        }
        meta.index.insert(rel, entry);
    }
    Ok(())
}

fn cmd_status(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let short = args.iter().any(|a| matches!(a.as_str(), "-s" | "--short" | "--porcelain"));

    let head_files = head_tree_map(&root, &meta).unwrap_or_default();
    let mut worktree = BTreeSet::new();
    collect_worktree_files(&root, "", &mut worktree)?;

    let mut staged_changes: Vec<(char, String)> = Vec::new();
    for (rel, st) in &meta.index {
        match head_files.get(rel) {
            None => staged_changes.push(('A', rel.clone())),
            Some((he, _)) if he.sha != st.sha => staged_changes.push(('M', rel.clone())),
            _ => {}
        }
    }
    for rel in head_files.keys() {
        if !meta.index.contains_key(rel) {
            staged_changes.push(('D', rel.clone()));
        }
    }

    let mut modified = Vec::new();
    let mut untracked = Vec::new();
    for rel in &worktree {
        match meta.index.get(rel) {
            Some(st) => {
                let bytes = fs::read(format!("{root}/{rel}")).map_err(|e| format!("{rel}: {e}"))?;
                if bytes.len() != st.bytes || git_object_sha("blob", &bytes) != st.sha {
                    modified.push(rel.clone());
                }
            }
            None => untracked.push(rel.clone()),
        }
    }
    let deleted: Vec<String> = meta.index.keys().filter(|k| !worktree.contains(*k)).cloned().collect();

    if short {
        let mut all: BTreeMap<String, (char, char)> = BTreeMap::new();
        for (ch, p) in &staged_changes { all.entry(p.clone()).or_insert((' ', ' ')).0 = *ch; }
        for p in &modified { all.entry(p.clone()).or_insert((' ', ' ')).1 = 'M'; }
        for p in &deleted { all.entry(p.clone()).or_insert((' ', ' ')).1 = 'D'; }
        for p in &untracked { all.insert(p.clone(), ('?', '?')); }
        for (p, (x, y)) in all {
            let _ = writeln!(stdout, "{x}{y} {p}");
        }
        return Ok(());
    }

    let _ = writeln!(stdout, "On branch {}", meta.current_branch_short());
    if staged_changes.is_empty() && modified.is_empty() && deleted.is_empty() && untracked.is_empty() {
        let _ = writeln!(stdout, "nothing to commit, working tree clean");
    } else {
        if !staged_changes.is_empty() {
            let _ = writeln!(stdout, "Changes to be committed:");
            for (ch, p) in staged_changes {
                let label = match ch { 'A' => "new file:  ", 'D' => "deleted:   ", _ => "modified:  " };
                let _ = writeln!(stdout, "\t{label} {p}");
            }
        }
        if !modified.is_empty() || !deleted.is_empty() {
            let _ = writeln!(stdout, "Changes not staged for commit:");
            for p in modified {
                let _ = writeln!(stdout, "\tmodified:   {p}");
            }
            for p in deleted {
                let _ = writeln!(stdout, "\tdeleted:    {p}");
            }
        }
        if !untracked.is_empty() {
            let _ = writeln!(stdout, "Untracked files:");
            for p in untracked {
                let _ = writeln!(stdout, "\t{p}");
            }
        }
    }
    Ok(())
}

fn cmd_log(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let oneline = args.iter().any(|a| a == "--oneline");
    let mut cur = meta.head_sha();
    let mut count = 0;
    while let Some(sha) = cur {
        let Some(c) = meta.commits.get(&sha) else { break };
        if oneline {
            let first_line = c.message.lines().next().unwrap_or("");
            let _ = writeln!(stdout, "{} {first_line}", &c.sha[..7]);
        } else {
            let _ = writeln!(stdout, "commit {}", c.sha);
            let _ = writeln!(stdout, "Author: {}", c.author);
            let _ = writeln!(stdout, "\n    {}\n", c.message.trim());
        }
        cur = c.parents.first().cloned();
        count += 1;
        if count >= 64 {
            break;
        }
    }
    Ok(())
}

pub fn index_reader(cwd: &str) -> Result<impl Fn(&Path) -> Result<String, String>, String> {
    let root = find_repo_root(cwd).ok_or("not a git repository")?;
    let meta = load_repo(&root)?;
    Ok(move |path: &Path| {
        let name = path.strip_prefix(&root).ok().and_then(Path::to_str).ok_or("outside repository")?;
        let entry = meta.index.get(name).ok_or_else(|| format!("{name}: not in index"))?;
        let bytes = staged_bytes(&root, name, entry)?;
        String::from_utf8(bytes).map_err(|_| format!("{name}: invalid UTF-8"))
    })
}

fn emit_pair_diff(rel: &str, old: Option<&[u8]>, new: Option<&[u8]>, stat_only: bool, stdout: &mut Vec<u8>) {
    let a_bytes = old.unwrap_or(&[]);
    let b_bytes = new.unwrap_or(&[]);
    if old.is_some() && new.is_some() && a_bytes == b_bytes { return; }
    if stat_only {
        let add = if old.is_none() { b_bytes.split(|&b| b == b'\n').count() } else { b_bytes.len().saturating_sub(a_bytes.len()) / 20 + 1 };
        let _ = writeln!(stdout, " {rel} | {add} +");
        return;
    }
    let a = format!("a/{rel}");
    let b = format!("b/{rel}");
    let _ = writeln!(stdout, "diff --git {a} {b}");
    if old.is_none() { let _ = writeln!(stdout, "new file mode 100644"); }
    if new.is_none() { let _ = writeln!(stdout, "deleted file mode 100644"); }
    if a_bytes.contains(&0) || b_bytes.contains(&0) {
        let _ = writeln!(stdout, "Binary files {a} and {b} differ");
    } else {
        crate::patch::diff(if old.is_none() { "/dev/null" } else { &a }, if new.is_none() { "/dev/null" } else { &b }, a_bytes, b_bytes, stdout);
    }
}

fn cmd_diff(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let staged = args.iter().any(|a| a == "--staged" || a == "--cached");
    let stat_only = args.iter().any(|a| a == "--stat");
    let pos: Vec<&str> = args.iter().filter(|a| !a.starts_with('-')).map(String::as_str).collect();

    if let Some((left_ref, right_ref)) = pos.first().and_then(|s| s.split_once("..")).or_else(|| if pos.len() >= 2 { Some((pos[0], pos[1])) } else { None }) {
        let l_sha = resolve_rev(&meta, left_ref).ok_or_else(|| format!("fatal: unknown revision '{left_ref}'"))?;
        let r_sha = resolve_rev(&meta, right_ref).ok_or_else(|| format!("fatal: unknown revision '{right_ref}'"))?;
        let (mut l_files, mut r_files) = (BTreeMap::new(), BTreeMap::new());
        if let Some(c) = meta.commits.get(&l_sha) { read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut l_files)?; }
        if let Some(c) = meta.commits.get(&r_sha) { read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut r_files)?; }
        let keys: BTreeSet<String> = l_files.keys().chain(r_files.keys()).cloned().collect();
        for k in keys {
            emit_pair_diff(&k, l_files.get(&k).map(|x| x.1.as_slice()), r_files.get(&k).map(|x| x.1.as_slice()), stat_only, stdout);
        }
        return Ok(());
    }
    if staged {
        let head_files = head_tree_map(&root, &meta)?;
        let keys: BTreeSet<String> = head_files.keys().chain(meta.index.keys()).cloned().collect();
        for rel in keys {
            let old = head_files.get(&rel).map(|x| x.1.as_slice());
            let new_buf = match meta.index.get(&rel) {
                Some(st) => Some(staged_bytes(&root, &rel, st)?),
                None => None,
            };
            emit_pair_diff(&rel, old, new_buf.as_deref(), stat_only, stdout);
        }
        return Ok(());
    }
    // Read only tracked files, one at a time.
    for (rel, st) in &meta.index {
        let path = crate::patch::target(Path::new(&root), crate::patch::relative(rel, 0)?)?;
        let (bytes, deleted) = match fs::read(path) {
            Ok(bytes) => (bytes, false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), true),
            Err(e) => return Err(format!("{rel}: {e}")),
        };
        if !deleted && bytes.len() == st.bytes && git_object_sha("blob", &bytes) == st.sha {
            continue;
        }
        let old = staged_bytes(&root, rel, st)?;
        emit_pair_diff(rel, Some(&old), if deleted { None } else { Some(&bytes) }, stat_only, stdout);
    }
    Ok(())
}

fn cmd_branch(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    if args.is_empty() {
        let cur = meta.head_ref.clone();
        let heads: Vec<&String> = meta.branches.keys().filter(|r| r.starts_with("refs/heads/")).collect();
        if heads.is_empty() {
            let _ = writeln!(stdout, "* {}", meta.current_branch_short());
        } else {
            for r in heads {
                let short = r.strip_prefix("refs/heads/").unwrap_or(r);
                let mark = if *r == cur { "* " } else { "  " };
                let _ = writeln!(stdout, "{mark}{short}");
            }
        }
        return Ok(());
    }
    if matches!(args[0].as_str(), "-d" | "-D") && args.len() >= 2 {
        let full = format!("refs/heads/{}", args[1]);
        if full == meta.head_ref { return Err(format!("error: Cannot delete branch '{}' checked out", args[1])); }
        let old = meta.branches.remove(&full).ok_or_else(|| format!("error: branch '{}' not found", args[1]))?;
        save_repo(&root, &meta)?;
        let _ = writeln!(stdout, "Deleted branch {} (was {})", args[1], &old[..7.min(old.len())]);
        return Ok(());
    }
    let name = &args[0];
    let sha = meta.head_sha().ok_or_else(|| "fatal: not a valid object name: 'HEAD'".to_string())?;
    meta.branches.insert(format!("refs/heads/{name}"), sha);
    save_repo(&root, &meta)?;
    Ok(())
}

fn cmd_switch(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let mapped: Vec<String> = args.iter().map(|a| if a == "-c" || a == "--create" { "-b".to_string() } else { a.clone() }).collect();
    cmd_checkout(&mapped, cwd, stdout)
}

fn cmd_rm(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let cached = args.iter().any(|a| a == "--cached");
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if paths.is_empty() { return Err("usage: git rm [--cached] <file>...".to_string()); }
    for raw in paths {
        let abs = norm_abs(cwd, raw);
        let rel = abs.strip_prefix(&format!("{root}/")).ok_or_else(|| format!("fatal: '{raw}' is outside repository"))?.to_string();
        if meta.index.remove(&rel).is_none() {
            return Err(format!("fatal: pathspec '{raw}' did not match any files"));
        }
        let _ = fs::remove_file(index_path(&root, &rel));
        if !cached { let _ = fs::remove_file(&abs); }
        let _ = writeln!(stdout, "rm '{rel}'");
    }
    save_repo(&root, &meta)?;
    Ok(())
}

fn cmd_mv(args: &[String], cwd: &str) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let pos: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if pos.len() < 2 { return Err("usage: git mv <source> <destination>".to_string()); }
    let src_abs = norm_abs(cwd, pos[0]);
    let dst_abs = norm_abs(cwd, pos[1]);
    let src_rel = src_abs.strip_prefix(&format!("{root}/")).ok_or("outside repo")?.to_string();
    let dst_rel = dst_abs.strip_prefix(&format!("{root}/")).ok_or("outside repo")?.to_string();
    let bytes = fs::read(&src_abs).map_err(|e| format!("git mv: {e}"))?;
    if let Some(p) = Path::new(&dst_abs).parent() { let _ = fs::create_dir_all(p); }
    fs::write(&dst_abs, &bytes).map_err(|e| format!("git mv: {e}"))?;
    let _ = fs::remove_file(&src_abs);
    if let Some(entry) = meta.index.remove(&src_rel) {
        let _ = fs::remove_file(index_path(&root, &src_rel));
        stage_bytes(&root, &dst_rel, &bytes)?;
        meta.index.insert(dst_rel, entry);
    }
    save_repo(&root, &meta)?;
    Ok(())
}

fn cmd_restore(args: &[String], cwd: &str) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let staged = args.iter().any(|a| a == "--staged" || a == "-S");
    let paths: Vec<&String> = args.iter().filter(|a| !a.starts_with('-')).collect();
    if paths.is_empty() { return Err("usage: git restore [--staged] <file>...".to_string()); }
    let head_files = if staged { head_tree_map(&root, &meta)? } else { BTreeMap::new() };
    for raw in paths {
        let abs = norm_abs(cwd, raw);
        let rel = abs.strip_prefix(&format!("{root}/")).ok_or("outside repo")?.to_string();
        if staged {
            if let Some((entry, bytes)) = head_files.get(&rel) {
                stage_bytes(&root, &rel, bytes)?;
                meta.index.insert(rel, entry.clone());
            } else {
                meta.index.remove(&rel);
                let _ = fs::remove_file(index_path(&root, &rel));
            }
        } else {
            let entry = meta.index.get(&rel).ok_or_else(|| format!("error: pathspec '{raw}' did not match any file(s)"))?;
            let bytes = staged_bytes(&root, &rel, entry)?;
            if let Some(p) = Path::new(&abs).parent() { let _ = fs::create_dir_all(p); }
            fs::write(&abs, &bytes).map_err(|e| format!("git restore: {e}"))?;
        }
    }
    if staged { save_repo(&root, &meta)?; }
    Ok(())
}

fn cmd_reset(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let hard = args.iter().any(|a| a == "--hard");
    let soft = args.iter().any(|a| a == "--soft");
    let target = args.iter().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("HEAD");
    let sha = resolve_rev(&meta, target).ok_or_else(|| format!("fatal: ambiguous argument '{target}'"))?;
    let commit = meta.commits.get(&sha).cloned().ok_or_else(|| format!("fatal: missing commit {sha}"))?;
    meta.branches.insert(meta.head_ref.clone(), sha.clone());
    if !soft {
        let mut files = BTreeMap::new();
        read_tree_to_map(&root, &commit.tree_sha, &commit.tree_ref, "", &mut files)?;
        if hard {
            checkout_tree_files(&root, &mut meta, files, true)?;
        } else {
            meta.index.clear();
            for (rel, (entry, bytes)) in files {
                stage_bytes(&root, &rel, &bytes)?;
                meta.index.insert(rel, entry);
            }
        }
    }
    save_repo(&root, &meta)?;
    let _ = writeln!(stdout, "HEAD is now at {} {}", &sha[..7.min(sha.len())], commit.message.lines().next().unwrap_or(""));
    Ok(())
}

fn cmd_tag(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    if args.is_empty() {
        for r in meta.branches.keys() {
            if let Some(t) = r.strip_prefix("refs/tags/") { let _ = writeln!(stdout, "{t}"); }
        }
        return Ok(());
    }
    if args[0] == "-d" && args.len() >= 2 {
        let key = format!("refs/tags/{}", args[1]);
        meta.branches.remove(&key).ok_or_else(|| format!("error: tag '{}' not found", args[1]))?;
        save_repo(&root, &meta)?;
        let _ = writeln!(stdout, "Deleted tag '{}'", args[1]);
        return Ok(());
    }
    let name = &args[0];
    let rev = args.get(1).map(String::as_str).unwrap_or("HEAD");
    let sha = resolve_rev(&meta, rev).ok_or_else(|| format!("fatal: not a valid object name: '{rev}'"))?;
    meta.branches.insert(format!("refs/tags/{name}"), sha);
    save_repo(&root, &meta)?;
    Ok(())
}

fn cmd_clean(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let dry = args.iter().any(|a| a.starts_with('-') && a.contains('n'));
    let force = args.iter().any(|a| a.starts_with('-') && a.contains('f'));
    if !dry && !force { return Err("fatal: clean requires -f or -n".to_string()); }
    let mut worktree = BTreeSet::new();
    collect_worktree_files(&root, "", &mut worktree)?;
    for rel in worktree {
        if meta.index.contains_key(&rel) { continue; }
        if dry {
            let _ = writeln!(stdout, "Would remove {rel}");
        } else {
            let _ = fs::remove_file(format!("{root}/{rel}"));
            let _ = writeln!(stdout, "Removing {rel}");
        }
    }
    Ok(())
}

fn cmd_stash(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let stash_file = format!("{root}/.git/stashes.json");
    let mut stashes: Vec<Value> = fs::read(&stash_file).ok()
        .and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let sub = args.first().map(String::as_str).unwrap_or("push");
    match sub {
        "list" => {
            for (i, s) in stashes.iter().enumerate() {
                let msg = s.get("message").and_then(Value::as_str).unwrap_or("WIP");
                let _ = writeln!(stdout, "stash@{{{i}}}: {msg}");
            }
            Ok(())
        }
        "push" | "save" => {
            let msg = args.iter().position(|a| a == "-m").and_then(|i| args.get(i + 1)).cloned()
                .unwrap_or_else(|| format!("WIP on {}", meta.current_branch_short()));
            let mut entries = serde_json::Map::new();
            for (rel, st) in &meta.index {
                let full = format!("{root}/{rel}");
                if let Ok(bytes) = fs::read(&full) {
                    if bytes.len() != st.bytes || git_object_sha("blob", &bytes) != st.sha {
                        entries.insert(rel.clone(), json!(sdk::b64_encode(&bytes)));
                    }
                }
            }
            if entries.is_empty() {
                let _ = writeln!(stdout, "No local changes to save");
                return Ok(());
            }
            stashes.insert(0, json!({ "message": msg, "files": entries }));
            fs::write(&stash_file, serde_json::to_vec(&stashes).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            for (rel, st) in &meta.index {
                if entries.contains_key(rel) {
                    let bytes = staged_bytes(&root, rel, st)?;
                    fs::write(format!("{root}/{rel}"), bytes).map_err(|e| e.to_string())?;
                }
            }
            let _ = writeln!(stdout, "Saved working directory state: {msg}");
            Ok(())
        }
        "pop" | "apply" => {
            if stashes.is_empty() { return Err("error: No stash entries found.".to_string()); }
            let entry = if sub == "pop" { stashes.remove(0) } else { stashes[0].clone() };
            if let Some(files) = entry.get("files").and_then(Value::as_object) {
                for (rel, val) in files {
                    if let Some(b64) = val.as_str() {
                        let bytes = sdk::b64_decode(b64)?;
                        let full = format!("{root}/{rel}");
                        if let Some(p) = Path::new(&full).parent() { let _ = fs::create_dir_all(p); }
                        fs::write(&full, bytes).map_err(|e| e.to_string())?;
                    }
                }
            }
            if sub == "pop" {
                fs::write(&stash_file, serde_json::to_vec(&stashes).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            }
            let _ = writeln!(stdout, "Applied stash@{{0}}");
            Ok(())
        }
        "drop" => {
            if stashes.is_empty() { return Err("error: No stash entries found.".to_string()); }
            stashes.remove(0);
            fs::write(&stash_file, serde_json::to_vec(&stashes).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            let _ = writeln!(stdout, "Dropped stash@{{0}}");
            Ok(())
        }
        _ => Err(format!("usage: git stash [push|pop|apply|list|drop] (got '{sub}')")),
    }
}

fn cmd_merge(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let no_ff = args.iter().any(|a| a == "--no-ff");
    let custom_msg = args.iter().position(|a| a == "-m").and_then(|i| args.get(i + 1)).cloned();
    let target = args.iter().find(|a| !a.starts_with('-') && custom_msg.as_deref() != Some(a.as_str()))
        .ok_or_else(|| "usage: git merge [--no-ff] [-m <msg>] <branch>".to_string())?;
    let other_sha = resolve_rev(&meta, target).ok_or_else(|| format!("merge: {target} - not something we can merge"))?;
    let head_sha = meta.head_sha().ok_or_else(|| "fatal: no HEAD commit".to_string())?;
    if head_sha == other_sha {
        let _ = writeln!(stdout, "Already up to date.");
        return Ok(());
    }
    let head_anc: BTreeSet<String> = collect_ancestry_oldest_first(&meta, &head_sha).into_iter().collect();
    if head_anc.contains(&other_sha) {
        let _ = writeln!(stdout, "Already up to date.");
        return Ok(());
    }
    let other_anc = collect_ancestry_oldest_first(&meta, &other_sha);
    let other_set: BTreeSet<String> = other_anc.iter().cloned().collect();
    if !no_ff && other_set.contains(&head_sha) {
        let c = meta.commits.get(&other_sha).cloned().ok_or("missing commit")?;
        let mut files = BTreeMap::new();
        read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut files)?;
        checkout_tree_files(&root, &mut meta, files, true)?;
        meta.branches.insert(meta.head_ref.clone(), other_sha.clone());
        save_repo(&root, &meta)?;
        let _ = writeln!(stdout, "Fast-forward {}..{}", &head_sha[..7], &other_sha[..7]);
        return Ok(());
    }
    // 3-way merge over CAS trees using latest common ancestor
    let base_sha = other_anc.iter().rev().find(|s| head_anc.contains(*s)).cloned();
    let (mut base_files, mut ours_files, mut theirs_files) = (BTreeMap::new(), BTreeMap::new(), BTreeMap::new());
    if let Some(ref b) = base_sha {
        if let Some(c) = meta.commits.get(b) { read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut base_files)?; }
    }
    if let Some(c) = meta.commits.get(&head_sha) { read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut ours_files)?; }
    if let Some(c) = meta.commits.get(&other_sha) { read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut theirs_files)?; }
    let all_keys: BTreeSet<String> = base_files.keys().chain(ours_files.keys()).chain(theirs_files.keys()).cloned().collect();
    let mut merged = BTreeMap::new();
    let mut conflicts = Vec::new();
    for rel in all_keys {
        let b = base_files.get(&rel).map(|x| x.1.as_slice());
        let o = ours_files.get(&rel);
        let t = theirs_files.get(&rel);
        let ob = o.map(|x| x.1.as_slice());
        let tb = t.map(|x| x.1.as_slice());
        if ob == tb {
            if let Some(v) = o { merged.insert(rel, v.clone()); }
        } else if ob == b {
            if let Some(v) = t { merged.insert(rel, v.clone()); }
        } else if tb == b {
            if let Some(v) = o { merged.insert(rel, v.clone()); }
        } else {
            conflicts.push(rel.clone());
            let mut buf = Vec::new();
            buf.extend_from_slice(b"<<<<<<< HEAD\n");
            if let Some(bytes) = ob { buf.extend_from_slice(bytes); if !bytes.ends_with(b"\n") { buf.push(b'\n'); } }
            buf.extend_from_slice(b"=======\n");
            if let Some(bytes) = tb { buf.extend_from_slice(bytes); if !bytes.ends_with(b"\n") { buf.push(b'\n'); } }
            buf.extend_from_slice(format!(">>>>>>> {target}\n").as_bytes());
            let full = format!("{root}/{rel}");
            if let Some(p) = Path::new(&full).parent() { let _ = fs::create_dir_all(p); }
            fs::write(&full, &buf).map_err(|e| e.to_string())?;
        }
    }
    if !conflicts.is_empty() {
        return Err(format!("CONFLICT (content): Merge conflict in {}", conflicts.join(", ")));
    }
    checkout_tree_files(&root, &mut meta, merged, true)?;
    let built = build_root_tree(&root, &meta.index)?;
    let author_name = env.get("GIT_AUTHOR_NAME").or_else(|| meta.config.get("user.name")).or_else(|| env.get("USER")).cloned().unwrap_or_else(|| "Chronolog User".to_string());
    let author_email = env.get("GIT_AUTHOR_EMAIL").or_else(|| meta.config.get("user.email")).cloned().unwrap_or_else(|| "user@chronolog.local".to_string());
    let (ts, tz) = parse_git_date(env.get("GIT_AUTHOR_DATE"));
    let msg = custom_msg.unwrap_or_else(|| format!("Merge branch '{target}'"));
    let author_line = format!("{author_name} <{author_email}> {ts} {tz}");
    let body = format!("tree {}\nparent {head_sha}\nparent {other_sha}\nauthor {author_line}\ncommitter {author_line}\n\n{msg}\n", built.git_sha);
    let sha = git_object_sha("commit", body.as_bytes());
    let tree_ref = json!(content_list::cas_ref(&built.list));
    meta.commits.insert(sha.clone(), LocalCommit {
        sha: sha.clone(), raw_b64: sdk::b64_encode(body.as_bytes()), tree_sha: built.git_sha, tree_ref,
        files: built.files, bytes: built.total_bytes,
        parents: vec![head_sha, other_sha], author: author_line, message: msg, committed_at: ts,
    });
    meta.branches.insert(meta.head_ref.clone(), sha.clone());
    save_repo(&root, &meta)?;
    let _ = writeln!(stdout, "Merge made by three-way strategy ({})", &sha[..7]);
    Ok(())
}

fn cmd_blame(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let raw = args.iter().find(|a| !a.starts_with('-')).ok_or_else(|| "usage: git blame <file>".to_string())?;
    let abs = norm_abs(cwd, raw);
    let rel = abs.strip_prefix(&format!("{root}/")).ok_or("outside repo")?.to_string();
    let head = meta.head_sha().ok_or_else(|| "fatal: no HEAD commit".to_string())?;
    let chain = collect_ancestry_oldest_first(&meta, &head);
    let mut history: Vec<(String, String, u64, Vec<String>)> = Vec::new();
    for sha in chain {
        let Some(c) = meta.commits.get(&sha) else { continue };
        let mut files = BTreeMap::new();
        if read_tree_to_map(&root, &c.tree_sha, &c.tree_ref, "", &mut files).is_ok() {
            if let Some((_, bytes)) = files.get(&rel) {
                let text = String::from_utf8_lossy(bytes);
                let lines: Vec<String> = text.lines().map(str::to_string).collect();
                let author = c.author.split('<').next().unwrap_or("unknown").trim().to_string();
                history.push((sha, author, c.committed_at, lines));
            }
        }
    }
    let current = history.last().ok_or_else(|| format!("fatal: no such path '{rel}' in HEAD"))?;
    for (idx, line) in current.3.iter().enumerate() {
        let mut attr = (&current.0, &current.1, current.2);
        for (sha, author, ts, lines) in history.iter().rev() {
            if lines.iter().any(|l| l == line) { attr = (sha, author, *ts); } else { break; }
        }
        let _ = writeln!(stdout, "{} ({:<16} {} {:>3}) {}", &attr.0[..7], attr.1, attr.2, idx + 1, line);
    }
    Ok(())
}

fn cmd_checkout(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let (create, target) = if args.first().map(String::as_str) == Some("-b") && args.len() >= 2 {
        (true, args[1].as_str())
    } else if !args.is_empty() {
        (false, args[0].as_str())
    } else {
        return Err("usage: git checkout [-b] <branch>".to_string());
    };
    let full_ref = format!("refs/heads/{target}");
    if create {
        if let Some(sha) = meta.head_sha() {
            meta.branches.insert(full_ref.clone(), sha);
        }
        meta.head_ref = full_ref;
        save_repo(&root, &meta)?;
        let _ = writeln!(stdout, "Switched to a new branch '{target}'");
        return Ok(());
    }
    let sha = meta
        .branches
        .get(&full_ref)
        .cloned()
        .ok_or_else(|| format!("error: pathspec '{target}' did not match any branch"))?;
    let commit = meta
        .commits
        .get(&sha)
        .cloned()
        .ok_or_else(|| format!("fatal: missing commit {sha}"))?;
    let mut files = BTreeMap::new();
    read_tree_to_map(&root, &commit.tree_sha, &commit.tree_ref, "", &mut files)?;
    let prev_index = std::mem::take(&mut meta.index);
    for (rel, (entry, bytes)) in files {
        let full = format!("{root}/{rel}");
        let unchanged = prev_index
            .get(&rel)
            .is_some_and(|p| p.sha == entry.sha && p.bytes == entry.bytes)
            && fs::read(&full).ok().as_deref() == Some(bytes.as_slice());
        if !unchanged {
            if let Some(parent) = Path::new(&full).parent() {
                let _ = fs::create_dir_all(parent);
            }
            write_checked_out(&full, &bytes, &entry.mode).map_err(|e| format!("checkout write {full}: {e}"))?;
            stage_bytes(&root, &rel, &bytes)?;
        }
        meta.index.insert(rel, entry);
    }
    meta.head_ref = full_ref;
    save_repo(&root, &meta)?;
    let _ = writeln!(stdout, "Switched to branch '{target}'");
    Ok(())
}

fn cmd_rev_parse(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    if args.iter().any(|a| a == "--abbrev-ref") {
        let _ = writeln!(stdout, "{}", meta.current_branch_short());
        return Ok(());
    }
    if args.iter().any(|a| a == "--show-toplevel") {
        let _ = writeln!(stdout, "{root}");
        return Ok(());
    }
    let target = args.iter().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("HEAD");
    let sha = resolve_rev(&meta, target)
        .ok_or_else(|| format!("fatal: ambiguous argument '{target}': unknown revision"))?;
    let _ = writeln!(stdout, "{sha}");
    Ok(())
}

fn cmd_show(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let target = args.first().map(String::as_str).unwrap_or("HEAD");
    if let Some((rev, path)) = target.split_once(':') {
        let sha = resolve_rev(&meta, if rev.is_empty() { "HEAD" } else { rev }).ok_or("fatal: bad revision")?;
        let commit = meta.commits.get(&sha).ok_or("fatal: unknown commit")?;
        let mut files = BTreeMap::new();
        read_tree_to_map(&root, &commit.tree_sha, &commit.tree_ref, "", &mut files)?;
        let (_, bytes) = files.get(path).ok_or_else(|| format!("fatal: path '{path}' does not exist in '{rev}'"))?;
        stdout.extend_from_slice(bytes);
        return Ok(());
    }
    let sha = resolve_rev(&meta, target).ok_or_else(|| "fatal: bad revision".to_string())?;
    let commit = meta.commits.get(&sha).ok_or_else(|| format!("fatal: unknown commit {sha}"))?;
    let raw = sdk::b64_decode(&commit.raw_b64)?;
    stdout.extend_from_slice(&raw);
    Ok(())
}

fn cmd_ls_files(cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    for path in meta.index.keys() {
        let _ = writeln!(stdout, "{path}");
    }
    Ok(())
}

fn collect_ancestry_oldest_first(meta: &RepoMeta, tip: &str) -> Vec<String> {
    let mut visited = BTreeSet::new();
    let mut order = Vec::new();
    fn dfs(meta: &RepoMeta, sha: &str, visited: &mut BTreeSet<String>, order: &mut Vec<String>) {
        if !visited.insert(sha.to_string()) {
            return;
        }
        if let Some(c) = meta.commits.get(sha) {
            for p in &c.parents {
                dfs(meta, p, visited, order);
            }
            order.push(sha.to_string());
        }
    }
    dfs(meta, tip, &mut visited, &mut order);
    order
}

fn cmd_push(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let mut force = false;
    let mut positional: Vec<&str> = Vec::new();
    for a in args {
        if a == "-f" || a == "--force" {
            force = true;
        } else if !a.starts_with('-') {
            positional.push(a.as_str());
        }
    }
    let remote_arg = positional.first().copied().unwrap_or("origin");
    let url = meta
        .remotes
        .get(remote_arg)
        .map(String::as_str)
        .unwrap_or(remote_arg);
    let topic = topic_from_url(url);

    let branch_short = positional
        .get(1)
        .copied()
        .map(str::to_string)
        .unwrap_or_else(|| meta.current_branch_short());
    let ref_name = if branch_short.starts_with("refs/") {
        branch_short.clone()
    } else {
        format!("refs/heads/{branch_short}")
    };
    let tip_sha = meta
        .branches
        .get(&ref_name)
        .or_else(|| meta.head_sha().as_ref().and_then(|s| meta.branches.values().find(|v| *v == s)))
        .cloned()
        .ok_or_else(|| format!("error: src refspec {branch_short} does not match any"))?;

    // Check current remote ref & which commits remote already holds
    let refs_val = sdk::query_source(&topic, &json!({ "kind": "refs" }))?;
    let mut remote_refs: HashMap<String, String> = HashMap::new();
    if let Some(arr) = refs_val.get("refs").and_then(Value::as_array) {
        for r in arr {
            if let (Some(n), Some(s)) = (r.get("name").and_then(Value::as_str), r.get("sha").and_then(Value::as_str)) {
                remote_refs.insert(n.to_string(), s.to_string());
            }
        }
    }
    let expected_old = remote_refs.get(&ref_name).cloned();
    let chain = collect_ancestry_oldest_first(&meta, &tip_sha);
    let present: BTreeSet<String> = if chain.is_empty() {
        BTreeSet::new()
    } else {
        let has_val = sdk::query_source(&topic, &json!({ "kind": "has", "shas": chain }))?;
        has_val
            .get("present")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    };

    let mut commit_items = Vec::new();
    for sha in chain {
        if present.contains(&sha) {
            continue;
        }
        let Some(c) = meta.commits.get(&sha) else { continue };
        re_admit_tree(&root, &c.tree_sha, &c.tree_ref)?;
        commit_items.push(json!({
            "sha": c.sha,
            "raw": c.raw_b64,
            "treeRef": c.tree_ref,
            "files": c.files,
            "bytes": c.bytes,
        }));
    }

    let mut push_req = json!({
        "commits": commit_items,
        "ref": ref_name,
        "newSha": tip_sha,
        "force": force,
    });
    if let Some(old) = expected_old {
        push_req["expectedOldSha"] = json!(old);
    }
    sdk::push_source(&topic, &push_req)?;
    let _ = writeln!(stdout, "To chronolog::{topic}");
    let _ = writeln!(stdout, "   -> {ref_name} ({})", &tip_sha[..7]);
    Ok(())
}

fn cmd_clone(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let positional: Vec<&str> = args.iter().filter(|a| !a.starts_with('-')).map(String::as_str).collect();
    if positional.is_empty() {
        return Err("usage: git clone <chronolog::source> [directory]".to_string());
    }
    let url = positional[0];
    let topic = topic_from_url(url);
    let dest = if positional.len() >= 2 {
        norm_abs(cwd, positional[1])
    } else {
        norm_abs(cwd, topic.rsplit('/').next().unwrap_or("repo"))
    };
    fs::create_dir_all(&dest).map_err(|e| format!("git clone: mkdir {dest}: {e}"))?;

    let refs_val = sdk::query_source(&topic, &json!({ "kind": "refs" }))?;
    let default_branch = refs_val
        .get("defaultBranch")
        .and_then(Value::as_str)
        .unwrap_or("main")
        .to_string();
    let mut meta = RepoMeta::new(&default_branch);
    meta.remotes.insert("origin".to_string(), format!("chronolog::{topic}"));

    if let Some(arr) = refs_val.get("refs").and_then(Value::as_array) {
        for r in arr {
            if let (Some(n), Some(s)) = (r.get("name").and_then(Value::as_str), r.get("sha").and_then(Value::as_str)) {
                meta.branches.insert(n.to_string(), s.to_string());
            }
        }
    }

    let head_sha = meta.head_sha();
    if let Some(tip) = head_sha {
        // Fetch commit history from source topic
        let log_val = sdk::query_source(&topic, &json!({ "kind": "log", "ref": tip, "limit": 64 }))?;
        if let Some(commits_arr) = log_val.get("commits").and_then(Value::as_array) {
            for c in commits_arr {
                let sha = c.get("sha").and_then(Value::as_str).unwrap_or("").to_string();
                let raw_b64 = c.get("raw").and_then(Value::as_str).unwrap_or("").to_string();
                let raw_bytes = sdk::b64_decode(&raw_b64).unwrap_or_default();
                let (author, message, committed_at) = parse_commit_meta(&raw_bytes);
                let parents = c
                    .get("parents")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                meta.commits.insert(
                    sha.clone(),
                    LocalCommit {
                        sha,
                        raw_b64,
                        tree_sha: c.get("treeSha").and_then(Value::as_str).unwrap_or("").to_string(),
                        tree_ref: c.get("treeRef").cloned().unwrap_or(Value::Null),
                        files: c.get("files").and_then(Value::as_u64).unwrap_or(0),
                        bytes: c.get("bytes").and_then(Value::as_u64).unwrap_or(0),
                        parents,
                        author,
                        message,
                        committed_at,
                    },
                );
            }
        }
        // Checkout tip tree directly from CAS into dest!
        if let Some(tip_commit) = meta.commits.get(&tip).cloned() {
            let mut files = BTreeMap::new();
            read_tree_to_map(&dest, &tip_commit.tree_sha, &tip_commit.tree_ref, "", &mut files)?;
            for (rel, (entry, bytes)) in files {
                let full = format!("{dest}/{rel}");
                if let Some(parent) = Path::new(&full).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                write_checked_out(&full, &bytes, &entry.mode).map_err(|e| format!("git clone: write {full}: {e}"))?;
                stage_bytes(&dest, &rel, &bytes)?;
                meta.index.insert(rel, entry);
            }
        }
    }

    save_repo(&dest, &meta)?;
    let _ = writeln!(stdout, "Cloned chronolog::{topic} into {dest}");
    Ok(())
}

fn cmd_pull(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let remote_arg = args.first().map(String::as_str).unwrap_or("origin");
    let url = meta
        .remotes
        .get(remote_arg)
        .map(String::as_str)
        .unwrap_or("chronolog::source");
    let topic = topic_from_url(url);
    let branch = args
        .get(1)
        .map(String::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| meta.current_branch_short());
    let ref_name = if branch.starts_with("refs/") { branch } else { format!("refs/heads/{branch}") };

    let resolved = sdk::query_source(&topic, &json!({ "kind": "resolve", "ref": ref_name }))?;
    let Some(tip) = resolved.get("sha").and_then(Value::as_str).map(str::to_string) else {
        let _ = writeln!(stdout, "Already up to date.");
        return Ok(());
    };
    let log_val = sdk::query_source(&topic, &json!({ "kind": "log", "ref": tip, "limit": 64 }))?;
    if let Some(commits_arr) = log_val.get("commits").and_then(Value::as_array) {
        for c in commits_arr {
            let sha = c.get("sha").and_then(Value::as_str).unwrap_or("").to_string();
            let raw_b64 = c.get("raw").and_then(Value::as_str).unwrap_or("").to_string();
            let raw_bytes = sdk::b64_decode(&raw_b64).unwrap_or_default();
            let (author, message, committed_at) = parse_commit_meta(&raw_bytes);
            let parents = c
                .get("parents")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            meta.commits.insert(
                sha.clone(),
                LocalCommit {
                    sha,
                    raw_b64,
                    tree_sha: c.get("treeSha").and_then(Value::as_str).unwrap_or("").to_string(),
                    tree_ref: c.get("treeRef").cloned().unwrap_or(Value::Null),
                    files: c.get("files").and_then(Value::as_u64).unwrap_or(0),
                    bytes: c.get("bytes").and_then(Value::as_u64).unwrap_or(0),
                    parents,
                    author,
                    message,
                    committed_at,
                },
            );
        }
    }
    if let Some(tip_commit) = meta.commits.get(&tip).cloned() {
        let mut files = BTreeMap::new();
        read_tree_to_map(&root, &tip_commit.tree_sha, &tip_commit.tree_ref, "", &mut files)?;
        let prev_index = std::mem::take(&mut meta.index);
        for (rel, (entry, bytes)) in files {
            let full = format!("{root}/{rel}");
            let unchanged = prev_index
                .get(&rel)
                .is_some_and(|p| p.sha == entry.sha && p.bytes == entry.bytes)
                && fs::read(&full).ok().as_deref() == Some(bytes.as_slice());
            if !unchanged {
                if let Some(parent) = Path::new(&full).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                write_checked_out(&full, &bytes, &entry.mode).map_err(|e| format!("git pull: write {full}: {e}"))?;
                stage_bytes(&root, &rel, &bytes)?;
            }
            meta.index.insert(rel, entry);
        }
    }
    meta.branches.insert(ref_name, tip.clone());
    save_repo(&root, &meta)?;
    let _ = writeln!(stdout, "Updated to {}", &tip[..7]);
    Ok(())
}

fn cmd_ls_remote(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let remote_arg = args.iter().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("origin");
    let url = find_repo_root(cwd)
        .and_then(|r| load_repo(&r).ok())
        .and_then(|m| m.remotes.get(remote_arg).cloned())
        .unwrap_or_else(|| remote_arg.to_string());
    let topic = topic_from_url(&url);
    let refs_val = sdk::query_source(&topic, &json!({ "kind": "refs" }))?;
    if let Some(arr) = refs_val.get("refs").and_then(Value::as_array) {
        for r in arr {
            if let (Some(n), Some(s)) = (r.get("name").and_then(Value::as_str), r.get("sha").and_then(Value::as_str)) {
                let _ = writeln!(stdout, "{s}\t{n}");
            }
        }
    }
    Ok(())
}

fn cmd_fetch(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    let remote_arg = args.iter().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("origin");
    let url = meta.remotes.get(remote_arg).map(String::as_str).unwrap_or(remote_arg);
    let topic = topic_from_url(url);
    let refs_val = sdk::query_source(&topic, &json!({ "kind": "refs" }))?;
    let mut fetched = 0usize;
    if let Some(arr) = refs_val.get("refs").and_then(Value::as_array) {
        for r in arr {
            let (Some(name), Some(sha)) = (r.get("name").and_then(Value::as_str), r.get("sha").and_then(Value::as_str)) else { continue };
            let local_ref = if let Some(b) = name.strip_prefix("refs/heads/") {
                format!("refs/remotes/{remote_arg}/{b}")
            } else if let Some(c) = name.strip_prefix("refs/conflicts/") {
                format!("refs/remotes/{remote_arg}/conflicts/{c}")
            } else if name.starts_with("refs/tags/") {
                name.to_string()
            } else {
                format!("refs/remotes/{remote_arg}/{name}")
            };
            if !meta.commits.contains_key(sha) {
                if let Ok(log_val) = sdk::query_source(&topic, &json!({ "kind": "log", "ref": sha, "limit": 64 })) {
                    if let Some(commits_arr) = log_val.get("commits").and_then(Value::as_array) {
                        for c in commits_arr {
                            let csha = c.get("sha").and_then(Value::as_str).unwrap_or("").to_string();
                            let raw_b64 = c.get("raw").and_then(Value::as_str).unwrap_or("").to_string();
                            let raw_bytes = sdk::b64_decode(&raw_b64).unwrap_or_default();
                            let (author, message, committed_at) = parse_commit_meta(&raw_bytes);
                            let parents = c.get("parents").and_then(Value::as_array)
                                .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                                .unwrap_or_default();
                            let tree_sha = c.get("treeSha").and_then(Value::as_str).unwrap_or("").to_string();
                            let tree_ref = c.get("treeRef").cloned().unwrap_or(Value::Null);
                            // Cache tip tree blobs locally so subsequent invocations can diff/merge fetched refs.
                            if csha == sha {
                                let mut tmp = BTreeMap::new();
                                let _ = read_tree_to_map(&root, &tree_sha, &tree_ref, "", &mut tmp);
                            }
                            meta.commits.insert(csha.clone(), LocalCommit {
                                sha: csha, raw_b64, tree_sha, tree_ref,
                                files: c.get("files").and_then(Value::as_u64).unwrap_or(0),
                                bytes: c.get("bytes").and_then(Value::as_u64).unwrap_or(0),
                                parents, author, message, committed_at,
                            });
                        }
                    }
                }
            }
            if meta.branches.get(&local_ref).map(String::as_str) != Some(sha) {
                let _ = writeln!(stdout, " * [updated] {name} -> {local_ref} ({})", &sha[..7.min(sha.len())]);
                meta.branches.insert(local_ref, sha.to_string());
                fetched += 1;
            }
        }
    }
    save_repo(&root, &meta)?;
    if fetched == 0 {
        let _ = writeln!(stdout, "Already up to date.");
    }
    Ok(())
}
