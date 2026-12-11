//! Chronolog-native Rust Git client running directly over `chronolog_proc` host imports
//! (`source_query`, `source_push`, `cas_get`, `cas_put`, `sha1`) and `/mnt` or `/tmp` VFS.
//!
//! Wire-compatible with `chronolog/source` (`chronolog-source/v2`) and `git-remote-chronolog`
//! (`chronolog-source-tree/v1`), with ZERO `.git/objects` loose-file churn, ZERO zlib
//! compression overhead, and ZERO subprocesses!

use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const SOURCE_TREE_FORMAT: &str = "chronolog-source-tree/v1";
const SOURCE_TREE_MEDIA_TYPE: &str = "application/vnd.chronolog.source-tree+json";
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
    tree_hash: String,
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
            out.extend_from_slice(br#","treeHash":"#);
            write_str(&mut out, &c.tree_hash)?;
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
                        tree_hash: val.get("treeHash").and_then(Value::as_str).unwrap_or("").to_string(),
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
        .unwrap_or(trimmed)
        .trim_start_matches('/');
    if stripped.is_empty() {
        "source".to_string()
    } else {
        stripped.to_string()
    }
}

// --- Tree builder (canonical Git SHA-1 + chronolog-source-tree/v1 CAS DAG) ----------------------

#[derive(Default)]
struct DirNode {
    dirs: BTreeMap<String, DirNode>,
    files: BTreeMap<String, StagedEntry>,
}

struct BuiltTree {
    git_sha: String,
    cas_hash: String,
    json_bytes: usize,
    files: u64,
    total_bytes: u64,
}

fn build_source_tree(dir: &DirNode) -> Result<BuiltTree, String> {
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
        let built = build_source_tree(sub)?;
        links.push(built.cas_hash.clone());
        files += built.files;
        total_bytes += built.total_bytes;
        entries.push(Entry {
            name: name.clone(),
            is_dir: true,
            mode: "40000".to_string(),
            git_sha: built.git_sha,
            ref_obj: json!({
                "profile": "chronolog-blob-v2",
                "visibility": "public",
                "hash": built.cas_hash,
                "bytes": built.json_bytes,
                "mediaType": SOURCE_TREE_MEDIA_TYPE,
            }),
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
    links.sort();
    links.dedup();
    let cas_hash = sdk::cas_write(&doc_bytes, &links)?;
    Ok(BuiltTree {
        git_sha,
        cas_hash,
        json_bytes: doc_bytes.len(),
        files,
        total_bytes,
    })
}

fn build_root_tree(index: &BTreeMap<String, StagedEntry>) -> Result<BuiltTree, String> {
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
    build_source_tree(&root)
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
    expected_sha: &str,
    tree_ref: &Value,
    prefix: &str,
    out_files: &mut BTreeMap<String, (StagedEntry, Vec<u8>)>,
) -> Result<(), String> {
    let cas_hash = tree_ref
        .get("hash")
        .and_then(Value::as_str)
        .ok_or_else(|| "source:treeRef_missing_hash".to_string())?;
    let raw_json = sdk::cas_read(cas_hash)?;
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
            read_tree_to_map(&sha, child_ref, &rel, out_files)?;
            verify_body.push((name, true, mode, sha));
        } else {
            let blob_hash = child_ref
                .get("hash")
                .and_then(Value::as_str)
                .ok_or_else(|| "source:blob_missing_hash".to_string())?
                .to_string();
            let blob_bytes = sdk::cas_read(&blob_hash)?;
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
    stdin: &[u8],
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> i32 {
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        let _ = writeln!(
            stdout,
            "usage: git <init|config|remote|status|add|commit|log|diff|apply|branch|checkout|rev-parse|show|ls-files|push|clone|pull> [args...]"
        );
        return 0;
    }
    let res = match args[0].as_str() {
        "init" => cmd_init(&args[1..], cwd, stdout),
        "clone" => cmd_clone(&args[1..], cwd, stdout),
        "config" => cmd_config(&args[1..], cwd, stdout),
        "remote" => cmd_remote(&args[1..], cwd, stdout),
        "status" => cmd_status(cwd, stdout),
        "add" => cmd_add(&args[1..], cwd),
        "commit" => cmd_commit(&args[1..], cwd, env, stdout),
        "log" => cmd_log(&args[1..], cwd, stdout),
        "diff" => cmd_diff(cwd, stdout),
        "apply" => crate::patch::apply(&args[1..], cwd, stdin, true).map_err(|e| format!("git apply: {e}")),
        "branch" => cmd_branch(&args[1..], cwd, stdout),
        "checkout" => cmd_checkout(&args[1..], cwd, stdout),
        "rev-parse" => cmd_rev_parse(&args[1..], cwd, stdout),
        "show" => cmd_show(&args[1..], cwd, stdout),
        "ls-files" => cmd_ls_files(cwd, stdout),
        "push" => cmd_push(&args[1..], cwd, stdout),
        "pull" | "fetch" => cmd_pull(&args[1..], cwd, stdout),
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
        let idx_path = index_path(&root, &rel);
        if !meta.index.get(&rel).is_some_and(|e| e.sha == sha)
            || !Path::new(&idx_path).is_file()
        {
            fs::write(&idx_path, &bytes).map_err(|e| format!("index {rel}: {e}"))?;
        }
        meta.index.insert(
            rel,
            StagedEntry {
                mode: "100644".to_string(),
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
            "-am" if i + 1 < args.len() => {
                stage_all = true;
                message = Some(args[i + 1].clone());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let msg = message.ok_or_else(|| "error: commit message required (-m <msg>)".to_string())?;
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
                stage_bytes(&root, &rel, &bytes)?;
                meta.index.insert(
                    rel,
                    StagedEntry {
                        mode: "100644".to_string(),
                        sha,
                        cas_hash,
                        bytes: bytes.len(),
                    },
                );
            }
        }
    }

    // Same-invocation add + commit can build directly. If an earlier
    // invocation staged the index, re-admit only verified VFS copies.
    let built = match build_root_tree(&meta.index) {
        Err(e) if e == "cas_put:unadmitted_link" => {
            for (rel, entry) in &meta.index {
                let bytes = staged_bytes(&root, rel, entry)?;
                if sdk::cas_write(&bytes, &[])? != entry.cas_hash {
                    return Err(format!("{rel}: index CAS hash mismatch"));
                }
            }
            build_root_tree(&meta.index)?
        }
        result => result?,
    };
    let parents: Vec<String> = meta.head_sha().into_iter().collect();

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
    let tree_ref = json!({
        "profile": "chronolog-blob-v2",
        "visibility": "public",
        "hash": built.cas_hash,
        "bytes": built.json_bytes,
        "mediaType": SOURCE_TREE_MEDIA_TYPE,
    });
    let commit = LocalCommit {
        sha: commit_sha.clone(),
        raw_b64: sdk::b64_encode(raw_bytes),
        tree_sha: built.git_sha,
        tree_ref,
        tree_hash: built.cas_hash,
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

fn cmd_status(cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let _ = writeln!(stdout, "On branch {}", meta.current_branch_short());

    let mut worktree = BTreeSet::new();
    collect_worktree_files(&root, "", &mut worktree)?;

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
    let deleted: Vec<String> = meta
        .index
        .keys()
        .filter(|k| !worktree.contains(*k))
        .cloned()
        .collect();

    if modified.is_empty() && deleted.is_empty() && untracked.is_empty() {
        let _ = writeln!(stdout, "nothing to commit, working tree clean");
    } else {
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

fn cmd_diff(cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    // Read only tracked files, one at a time. Untracked files may be large
    // and should not force CAS fetches on a demand-paged worktree.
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
        let a = format!("a/{rel}");
        let b = format!("b/{rel}");
        let _ = writeln!(stdout, "diff --git {a} {b}");
        if deleted {
            let _ = writeln!(stdout, "deleted file mode {}", st.mode);
            if old.is_empty() { continue; }
        }
        if old.contains(&0) || bytes.contains(&0) {
            let _ = writeln!(stdout, "Binary files {a} and {b} differ");
        } else {
            crate::patch::diff(&a, if deleted { "/dev/null" } else { &b }, &old, &bytes, stdout);
        }
    }
    Ok(())
}

fn cmd_branch(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let mut meta = load_repo(&root)?;
    if args.is_empty() {
        let cur = meta.head_ref.clone();
        if meta.branches.is_empty() {
            let _ = writeln!(stdout, "* {}", meta.current_branch_short());
        } else {
            for r in meta.branches.keys() {
                let short = r.strip_prefix("refs/heads/").unwrap_or(r);
                let mark = if *r == cur { "* " } else { "  " };
                let _ = writeln!(stdout, "{mark}{short}");
            }
        }
        return Ok(());
    }
    let name = &args[0];
    let sha = meta.head_sha().ok_or_else(|| "fatal: not a valid object name: 'HEAD'".to_string())?;
    meta.branches.insert(format!("refs/heads/{name}"), sha);
    save_repo(&root, &meta)?;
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
    read_tree_to_map(&commit.tree_sha, &commit.tree_ref, "", &mut files)?;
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
            fs::write(&full, &bytes).map_err(|e| format!("checkout write {full}: {e}"))?;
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
    let target = args.iter().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("HEAD");
    let sha = if target == "HEAD" {
        meta.head_sha()
    } else if let Some(s) = meta.branches.get(&format!("refs/heads/{target}")) {
        Some(s.clone())
    } else if let Some(s) = meta.branches.get(target) {
        Some(s.clone())
    } else if meta.commits.contains_key(target) {
        Some(target.to_string())
    } else {
        None
    };
    let sha = sha.ok_or_else(|| format!("fatal: ambiguous argument '{target}': unknown revision"))?;
    let _ = writeln!(stdout, "{sha}");
    Ok(())
}

fn cmd_show(args: &[String], cwd: &str, stdout: &mut Vec<u8>) -> Result<(), String> {
    let root = find_repo_root(cwd).ok_or_else(|| "fatal: not a git repository".to_string())?;
    let meta = load_repo(&root)?;
    let target = args.first().map(String::as_str).unwrap_or("HEAD");
    let sha = if target == "HEAD" {
        meta.head_sha()
    } else {
        Some(target.to_string())
    }
    .ok_or_else(|| "fatal: bad revision".to_string())?;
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
        commit_items.push(json!({
            "sha": c.sha,
            "raw": c.raw_b64,
            "treeRef": c.tree_ref,
            "treeHash": c.tree_hash,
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
                        tree_hash: c.get("treeHash").and_then(Value::as_str).unwrap_or("").to_string(),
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
            read_tree_to_map(&tip_commit.tree_sha, &tip_commit.tree_ref, "", &mut files)?;
            for (rel, (entry, bytes)) in files {
                let full = format!("{dest}/{rel}");
                if let Some(parent) = Path::new(&full).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                fs::write(&full, &bytes).map_err(|e| format!("git clone: write {full}: {e}"))?;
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
                    tree_hash: c.get("treeHash").and_then(Value::as_str).unwrap_or("").to_string(),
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
        read_tree_to_map(&tip_commit.tree_sha, &tip_commit.tree_ref, "", &mut files)?;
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
                fs::write(&full, &bytes).map_err(|e| format!("git pull: write {full}: {e}"))?;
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
