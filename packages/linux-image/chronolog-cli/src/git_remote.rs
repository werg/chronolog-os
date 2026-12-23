//! `git-remote-chronolog`: Git remote helper speaking the standard remote-helper protocol over
//! `/mnt/chronolog/source/{query,blob,put-blob,push}`.
//!
//! Invoked by Git when cloning, fetching, or pushing a `chronolog::source` (or `chronolog://source`)
//! remote inside a shared machine's command. Every read goes through the machine host's `LogPort`
//! (recorded in the command's read set); every push stages a `chronolog/source` `push` command that
//! applies atomically with the VM command in the same fact (`writes: ['source']`).

use crate::{content_list, fail, rpc_json, Res};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

const SOURCE_TREE_FORMAT: &str = "chronolog-source-tree/v2";

// --- base64 ----------------------------------------------------------------------------------

const B64_ENC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ENC[((n >> 18) & 63) as usize] as char);
        out.push(B64_ENC[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64_ENC[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_ENC[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn b64_decode(s: &str) -> Res<Vec<u8>> {
    let bytes = s.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err(fail("git:bad_base64", "invalid base64 length"));
    }
    let val = |b: u8| -> Res<u32> {
        match b {
            b'A'..=b'Z' => Ok((b - b'A') as u32),
            b'a'..=b'z' => Ok((b - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((b - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            b'=' => Ok(0),
            _ => Err(fail("git:bad_base64", "invalid base64 byte")),
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = val(chunk[2])?;
        let d = val(chunk[3])?;
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xff) as u8);
        if chunk[2] != b'=' {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if chunk[3] != b'=' {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

// --- SHA-1 & hex -----------------------------------------------------------------------------

fn sha1_bytes(data: &[u8]) -> [u8; 20] {
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut h: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    let mut w = [0u32; 80];
    for block in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[i * 4], block[i * 4 + 1], block[i * 4 + 2], block[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdcu32),
                _ => (b ^ c ^ d, 0xca62c1d6u32),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

fn hex_decode(s: &str) -> Res<Vec<u8>> {
    if s.len() % 2 != 0 {
        return Err(fail("git:bad_hex", "odd hex length"));
    }
    let nibble = |b: u8| -> Res<u8> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            b'A'..=b'F' => Ok(b - b'A' + 10),
            _ => Err(fail("git:bad_hex", "invalid hex char")),
        }
    };
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for i in (0..bytes.len()).step_by(2) {
        out.push((nibble(bytes[i])? << 4) | nibble(bytes[i + 1])?);
    }
    Ok(out)
}

fn git_object_sha(kind: &str, body: &[u8]) -> String {
    let mut full = format!("{kind} {}\0", body.len()).into_bytes();
    full.extend_from_slice(body);
    hex_encode(&sha1_bytes(&full))
}

// --- Zero-dependency RFC 1950 zlib stored-block writer for loose Git objects -----------------

fn zlib_store(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 6 + (data.len() / 65535 + 1) * 5);
    out.push(0x78);
    out.push(0x01);
    if data.is_empty() {
        out.extend_from_slice(&[0x01, 0x00, 0x00, 0xff, 0xff]);
    } else {
        let mut offset = 0;
        while offset < data.len() {
            let chunk_len = (data.len() - offset).min(65535);
            let is_final = offset + chunk_len == data.len();
            out.push(if is_final { 0x01 } else { 0x00 });
            let len_u16 = chunk_len as u16;
            out.extend_from_slice(&len_u16.to_le_bytes());
            out.extend_from_slice(&(!len_u16).to_le_bytes());
            out.extend_from_slice(&data[offset..offset + chunk_len]);
            offset += chunk_len;
        }
    }
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in data {
        s1 = (s1 + b as u32) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    out.extend_from_slice(&((s2 << 16) | s1).to_be_bytes());
    out
}

fn git_objects_dir() -> Res<PathBuf> {
    if let Ok(dir) = env::var("GIT_OBJECT_DIRECTORY") {
        if !dir.is_empty() {
            return Ok(PathBuf::from(dir));
        }
    }
    if let Ok(dir) = env::var("GIT_DIR") {
        if !dir.is_empty() {
            return Ok(PathBuf::from(dir).join("objects"));
        }
    }
    let out = Command::new("git")
        .args(["rev-parse", "--git-path", "objects"])
        .output()
        .map_err(|e| fail("git:io", format!("git rev-parse: {e}")))?;
    if !out.status.success() {
        return Err(fail("git:no_repo", "could not locate git objects directory"));
    }
    Ok(PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()))
}

fn write_loose_object(objects_dir: &PathBuf, kind: &str, body: &[u8]) -> Res<String> {
    let mut full = format!("{kind} {}\0", body.len()).into_bytes();
    full.extend_from_slice(body);
    let sha = hex_encode(&sha1_bytes(&full));
    let dir = objects_dir.join(&sha[..2]);
    let path = dir.join(&sha[2..]);
    if path.exists() {
        return Ok(sha);
    }
    fs::create_dir_all(&dir).map_err(|e| fail("git:io", format!("mkdir {}: {e}", dir.display())))?;
    let tmp = dir.join(format!(".tmp-chronolog-{sha}"));
    fs::write(&tmp, zlib_store(&full)).map_err(|e| fail("git:io", format!("write {}: {e}", tmp.display())))?;
    let _ = fs::rename(&tmp, &path);
    Ok(sha)
}

// --- Git tree encoding/decoding --------------------------------------------------------------

struct TreeEntry {
    name: String,
    mode: String,
    sha: String,
}

fn tree_sort_key(e: &TreeEntry) -> String {
    if e.mode == "40000" {
        format!("{}/", e.name)
    } else {
        e.name.clone()
    }
}

fn encode_git_tree(entries: &[TreeEntry]) -> Res<Vec<u8>> {
    let mut sorted: Vec<&TreeEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| tree_sort_key(a).as_bytes().cmp(tree_sort_key(b).as_bytes()));
    let mut out = Vec::new();
    for e in sorted {
        out.extend_from_slice(e.mode.as_bytes());
        out.push(b' ');
        out.extend_from_slice(e.name.as_bytes());
        out.push(0);
        out.extend_from_slice(&hex_decode(&e.sha)?);
    }
    Ok(out)
}

fn decode_git_tree(body: &[u8]) -> Res<Vec<TreeEntry>> {
    let mut entries = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let space = body[i..].iter().position(|&b| b == b' ').ok_or_else(|| fail("git:bad_tree", "malformed tree"))? + i;
        let nul = body[space + 1..].iter().position(|&b| b == 0).ok_or_else(|| fail("git:bad_tree", "malformed tree"))? + space + 1;
        if nul + 21 > body.len() {
            return Err(fail("git:bad_tree", "truncated tree entry"));
        }
        let mode = String::from_utf8_lossy(&body[i..space]).to_string();
        let name = String::from_utf8(body[space + 1..nul].to_vec()).map_err(|_| fail("git:bad_tree", "non-UTF8 tree name"))?;
        let sha = hex_encode(&body[nul + 1..nul + 21]);
        entries.push(TreeEntry { name, mode, sha });
        i = nul + 21;
    }
    Ok(entries)
}

// --- RPC helpers to /mnt/chronolog/source/* --------------------------------------------------

fn topic_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let stripped = trimmed
        .strip_prefix("chronolog::")
        .or_else(|| trimmed.strip_prefix("chronolog://"))
        .unwrap_or(trimmed);
    let stripped = stripped.trim_start_matches('/');
    if stripped.is_empty() {
        "source".to_string()
    } else {
        stripped.to_string()
    }
}

fn source_query(topic: &str, query: Value) -> Res<Value> {
    let (ans, _) = rpc_json("source/query", &json!({ "topic": topic, "query": query }))?;
    Ok(ans["value"].clone())
}

/// A node's bytes and the hashes it links.
fn source_get_node(hash: &str) -> Res<(Vec<u8>, Vec<String>)> {
    let (ans, _) = rpc_json("source/blob", &json!({ "hash": hash }))?;
    let b64 = ans["bytesB64"].as_str().ok_or_else(|| fail("source:bad_blob", "missing bytesB64"))?;
    let links = ans["links"].as_array().ok_or_else(|| fail("source:bad_blob", "missing links"))?;
    Ok((b64_decode(b64)?, links.iter().filter_map(|l| l.as_str().map(str::to_string)).collect()))
}

fn source_get_blob(hash: &str) -> Res<Vec<u8>> {
    Ok(source_get_node(hash)?.0)
}

/// The text of the directory `tree_ref`, a content list, and all that the list links.
fn source_get_tree(tree_ref: &Value) -> Res<(Vec<u8>, HashSet<String>)> {
    let bad = || fail("source:bad_tree", "the directory is no content list");
    let root = content_list::hash_of(tree_ref).ok_or_else(bad)?;
    let mut linked = HashSet::new();
    let mut text = None;
    let mut nodes = vec![root.to_string()];
    while let Some(hash) = nodes.pop() {
        let (bytes, links) = source_get_node(&hash)?;
        let node = content_list::parse(&bytes).ok_or_else(bad)?;
        linked.extend(links);
        if hash == root {
            text = node.text;
        }
        if !node.groups.iter().all(|group| linked.contains(group)) {
            return Err(bad());
        }
        nodes.extend(node.groups);
    }
    let (_, text) = text.filter(|(_, hash)| linked.contains(hash)).ok_or_else(bad)?;
    Ok((source_get_blob(&text)?, linked))
}

fn source_put_blob(bytes: &[u8], links: &[String]) -> Res<String> {
    let (ans, _) = rpc_json("source/put-blob", &json!({ "bytesB64": b64_encode(bytes), "links": links }))?;
    ans["hash"].as_str().map(str::to_string).ok_or_else(|| fail("source:bad_put", "missing hash"))
}

// --- fetch -----------------------------------------------------------------------------------

fn fetch_source_tree(
    objects_dir: &PathBuf,
    expected_sha: &str,
    tree_ref: &Value,
    seen_trees: &mut HashSet<String>,
) -> Res<()> {
    if seen_trees.contains(expected_sha) {
        return Ok(());
    }
    let (raw_json, linked) = source_get_tree(tree_ref)?;
    let lost = |name: &str| fail("source:bad_tree", format!("the directory names {name}, which its list does not link"));
    let parsed: Value = serde_json::from_slice(&raw_json).map_err(|_| fail("source:bad_tree", "tree is not JSON"))?;
    if parsed["format"].as_str() != Some(SOURCE_TREE_FORMAT) {
        return Err(fail("source:bad_tree", "unexpected source tree format"));
    }
    let raw_entries = parsed["entries"].as_array().ok_or_else(|| fail("source:bad_tree", "entries not array"))?;
    let mut git_entries = Vec::with_capacity(raw_entries.len());
    for item in raw_entries {
        let arr = item.as_array().ok_or_else(|| fail("source:bad_tree", "entry not array"))?;
        if arr.len() < 4 {
            return Err(fail("source:bad_tree", "short tree entry"));
        }
        let name = arr[0].as_str().ok_or_else(|| fail("source:bad_tree", "bad name"))?.to_string();
        let mode = arr[1].as_str().ok_or_else(|| fail("source:bad_tree", "bad mode"))?.to_string();
        let sha = arr[2].as_str().ok_or_else(|| fail("source:bad_tree", "bad sha"))?.to_string();
        let child_ref = &arr[3];
        if mode == "40000" {
            if !content_list::hash_of(child_ref).is_some_and(|hash| linked.contains(hash)) {
                return Err(lost(&name));
            }
            fetch_source_tree(objects_dir, &sha, child_ref, seen_trees)?;
        } else if mode != "160000" {
            let child_hash = child_ref["hash"].as_str().ok_or_else(|| fail("source:bad_blob_ref", "blob ref missing hash"))?;
            if !linked.contains(child_hash) {
                return Err(lost(&name));
            }
            let blob_bytes = source_get_blob(child_hash)?;
            let got = write_loose_object(objects_dir, "blob", &blob_bytes)?;
            if got != sha {
                return Err(fail("source:hash_mismatch", format!("blob {name} expected {sha}, got {got}")));
            }
        }
        git_entries.push(TreeEntry { name, mode, sha });
    }
    let tree_body = encode_git_tree(&git_entries)?;
    let got_sha = write_loose_object(objects_dir, "tree", &tree_body)?;
    if got_sha != expected_sha {
        return Err(fail("source:hash_mismatch", format!("tree expected {expected_sha}, got {got_sha}")));
    }
    seen_trees.insert(expected_sha.to_string());
    Ok(())
}

fn do_fetch(topic: &str, wants: &[String]) -> Res<()> {
    let objects_dir = git_objects_dir()?;
    let mut seen_commits = HashSet::new();
    let mut seen_trees = HashSet::new();
    let mut queue: Vec<String> = wants.to_vec();

    while !queue.is_empty() {
        let batch: Vec<String> = queue
            .drain(..)
            .filter(|s| !seen_commits.contains(s))
            .take(64)
            .collect();
        if batch.is_empty() {
            break;
        }
        let res = source_query(topic, json!({ "kind": "commits", "shas": batch }))?;
        let commits = res["commits"].as_array().cloned().unwrap_or_default();
        let mut found_shas = HashSet::new();
        for c in commits {
            let sha = match c["sha"].as_str() {
                Some(s) => s.to_string(),
                None => continue,
            };
            found_shas.insert(sha.clone());
            if !seen_commits.insert(sha.clone()) {
                continue;
            }
            let raw = b64_decode(c["raw"].as_str().unwrap_or(""))?;
            let got = write_loose_object(&objects_dir, "commit", &raw)?;
            if got != sha {
                return Err(fail("source:hash_mismatch", format!("commit expected {sha}, got {got}")));
            }
            if let Some(tree_sha) = c["treeSha"].as_str() {
                fetch_source_tree(&objects_dir, tree_sha, &c["treeRef"], &mut seen_trees)?;
            }
            if let Some(parents) = c["parents"].as_array() {
                for p in parents {
                    if let Some(ps) = p.as_str() {
                        if !seen_commits.contains(ps) {
                            queue.push(ps.to_string());
                        }
                    }
                }
            }
        }
        let missing: Vec<String> = batch.into_iter().filter(|s| !found_shas.contains(s)).collect();
        if !missing.is_empty() {
            let tag_res = source_query(topic, json!({ "kind": "tags", "shas": missing }))?;
            for t in tag_res["tags"].as_array().cloned().unwrap_or_default() {
                if let (Some(sha), Some(raw_b64)) = (t["sha"].as_str(), t["raw"].as_str()) {
                    let raw = b64_decode(raw_b64)?;
                    let _ = write_loose_object(&objects_dir, "tag", &raw)?;
                    seen_commits.insert(sha.to_string());
                    if let Some(target) = t["targetSha"].as_str() {
                        if !seen_commits.contains(target) {
                            queue.push(target.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

// --- push ------------------------------------------------------------------------------------

struct CatFile {
    stdin: std::process::ChildStdin,
    stdout: BufReader<std::process::ChildStdout>,
    _child: std::process::Child,
}

impl CatFile {
    fn spawn() -> Res<Self> {
        let mut child = Command::new("git")
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| fail("git:io", format!("git cat-file: {e}")))?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Ok(Self { stdin, stdout, _child: child })
    }

    fn read_object(&mut self, sha: &str) -> Res<(String, Vec<u8>)> {
        writeln!(self.stdin, "{sha}").map_err(|e| fail("git:io", e.to_string()))?;
        self.stdin.flush().map_err(|e| fail("git:io", e.to_string()))?;
        let mut header = String::new();
        self.stdout.read_line(&mut header).map_err(|e| fail("git:io", e.to_string()))?;
        let parts: Vec<&str> = header.trim_end().split(' ').collect();
        if parts.len() < 3 || parts[1] == "missing" {
            return Err(fail("git:missing_object", format!("missing git object {sha}")));
        }
        let kind = parts[1].to_string();
        let size: usize = parts[2].parse().map_err(|_| fail("git:bad_header", format!("bad size in {header}")))?;
        let mut body = vec![0u8; size];
        self.stdout.read_exact(&mut body).map_err(|e| fail("git:io", e.to_string()))?;
        let mut nl = [0u8; 1];
        self.stdout.read_exact(&mut nl).map_err(|e| fail("git:io", e.to_string()))?;
        Ok((kind, body))
    }
}

#[derive(Clone)]
struct StoredTree {
    /// The root node of the directory's content list.
    list: String,
    files: u64,
    total_bytes: u64,
}

fn upload_tree(
    cat: &mut CatFile,
    tree_sha: &str,
    tree_cache: &mut HashMap<String, StoredTree>,
    blob_cache: &mut HashMap<String, (String, usize)>,
) -> Res<StoredTree> {
    if let Some(cached) = tree_cache.get(tree_sha) {
        return Ok(cached.clone());
    }
    let (kind, body) = cat.read_object(tree_sha)?;
    if kind != "tree" {
        return Err(fail("git:not_tree", format!("{tree_sha} is {kind}, not tree")));
    }
    let entries = decode_git_tree(&body)?;
    let mut json_entries = Vec::with_capacity(entries.len());
    let mut links = Vec::new();
    let mut files = 0u64;
    let mut total_bytes = 0u64;

    for e in entries {
        if e.mode == "40000" {
            let sub = upload_tree(cat, &e.sha, tree_cache, blob_cache)?;
            links.push(sub.list.clone());
            files += sub.files;
            total_bytes += sub.total_bytes;
            json_entries.push(json!([e.name, e.mode, e.sha, content_list::cas_ref(&sub.list)]));
        } else if e.mode == "160000" {
            json_entries.push(json!([e.name, e.mode, e.sha, Value::Null]));
        } else {
            let (blob_hash, blob_len) = if let Some(hit) = blob_cache.get(&e.sha) {
                hit.clone()
            } else {
                let (_, blob_bytes) = cat.read_object(&e.sha)?;
                let h = source_put_blob(&blob_bytes, &[])?;
                let pair = (h, blob_bytes.len());
                blob_cache.insert(e.sha.clone(), pair.clone());
                pair
            };
            links.push(blob_hash.clone());
            files += 1;
            total_bytes += blob_len as u64;
            let ref_obj = json!({
                "profile": "chronolog-blob-v2",
                "visibility": "public",
                "hash": blob_hash,
                "bytes": blob_len,
                "mediaType": "application/octet-stream",
            });
            json_entries.push(json!([e.name, e.mode, e.sha, ref_obj]));
        }
    }
    let doc = json!({ "format": SOURCE_TREE_FORMAT, "entries": json_entries });
    let doc_bytes = doc.to_string().into_bytes();
    let text = source_put_blob(&doc_bytes, &[])?;
    let list = content_list::store(&json!(content_list::cas_ref(&text)).to_string(), &text, &links, &mut source_put_blob)?;
    let stored = StoredTree { list, files, total_bytes };
    tree_cache.insert(tree_sha.to_string(), stored.clone());
    Ok(stored)
}

fn parse_commit_tree_sha(raw: &[u8]) -> Res<String> {
    let text = String::from_utf8_lossy(raw);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("tree ") {
            return Ok(rest.trim().to_string());
        }
        if line.is_empty() {
            break;
        }
    }
    Err(fail("git:bad_commit", "commit missing tree header"))
}

fn do_push_spec(topic: &str, spec: &str, remote_refs: &HashMap<String, String>) -> (String, Result<(), String>) {
    let (force, rest) = match spec.strip_prefix('+') {
        Some(r) => (true, r),
        None => (false, spec),
    };
    let Some((src, dst)) = rest.split_once(':') else {
        return (spec.to_string(), Err("invalid push refspec".into()));
    };
    let dst = dst.to_string();
    let expected_old = remote_refs.get(&dst).cloned();
    if src.is_empty() {
        let res = rpc_json(
            "source/push",
            &json!({
                "topic": topic,
                "action": "deleteRef",
                "ref": dst,
                "expectedOldSha": expected_old,
            }),
        );
        return match res {
            Ok(_) => (dst, Ok(())),
            Err(f) => (dst, Err(format!("{} [{}]", f.message, f.code))),
        };
    }

    let rev_out = match Command::new("git").args(["rev-parse", "--verify", src]).output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => return (dst, Err(format!("cannot resolve {src}"))),
    };

    let mut rev_list_args = vec!["rev-list".to_string(), "--reverse".to_string(), rev_out.clone()];
    for sha in remote_refs.values() {
        rev_list_args.push(format!("^{sha}"));
    }
    let list_out = match Command::new("git").args(&rev_list_args).output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        _ => {
            // Remote sha may not exist locally (e.g. non-ff); fall back to listing all reachable commits
            match Command::new("git").args(["rev-list", "--reverse", &rev_out]).output() {
                Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
                _ => return (dst, Err(format!("git rev-list failed for {src}"))),
            }
        }
    };
    let all_shas: Vec<String> = list_out.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();

    // Ask source which commits it already holds so we only upload new ones
    let present: HashSet<String> = if all_shas.is_empty() {
        HashSet::new()
    } else {
        match source_query(topic, json!({ "kind": "has", "shas": all_shas })) {
            Ok(v) => v["present"]
                .as_array()
                .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
            Err(f) => return (dst, Err(format!("{} [{}]", f.message, f.code))),
        }
    };
    let to_upload: Vec<String> = all_shas.into_iter().filter(|s| !present.contains(s)).collect();

    let mut cat = match CatFile::spawn() {
        Ok(c) => c,
        Err(f) => return (dst, Err(f.message)),
    };
    let mut tree_cache = HashMap::new();
    let mut blob_cache = HashMap::new();
    let mut commit_items = Vec::with_capacity(to_upload.len());

    for sha in to_upload {
        let (kind, raw) = match cat.read_object(&sha) {
            Ok(x) => x,
            Err(f) => return (dst, Err(f.message)),
        };
        if kind != "commit" {
            continue;
        }
        let check = git_object_sha("commit", &raw);
        if check != sha {
            return (dst, Err(format!("commit hash mismatch {sha}")));
        }
        let tree_sha = match parse_commit_tree_sha(&raw) {
            Ok(t) => t,
            Err(f) => return (dst, Err(f.message)),
        };
        let stored = match upload_tree(&mut cat, &tree_sha, &mut tree_cache, &mut blob_cache) {
            Ok(s) => s,
            Err(f) => return (dst, Err(f.message)),
        };
        commit_items.push(json!({
            "sha": sha,
            "raw": b64_encode(&raw),
            "files": stored.files,
            "bytes": stored.total_bytes,
            "treeRef": content_list::cas_ref(&stored.list),
        }));
    }

    let push_req = json!({
        "topic": topic,
        "action": "push",
        "ref": dst,
        "expectedOldSha": expected_old,
        "newSha": rev_out,
        "commits": commit_items,
        "force": force,
    });
    match rpc_json("source/push", &push_req) {
        Ok(_) => (dst, Ok(())),
        Err(f) => (dst, Err(format!("{} [{}]", f.message, f.code))),
    }
}

// --- remote-helper protocol loop -------------------------------------------------------------

pub fn cmd_git_remote(args: &[String]) -> Res<u8> {
    let url = args.get(1).or_else(|| args.first()).map(String::as_str).unwrap_or("source");
    let topic = topic_from_url(url);
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    let mut lines = stdin.lock().lines();
    let mut remote_refs: HashMap<String, String> = HashMap::new();

    while let Some(Ok(line)) = lines.next() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "capabilities" {
            let _ = writeln!(stdout, "fetch");
            let _ = writeln!(stdout, "push");
            let _ = writeln!(stdout);
            let _ = stdout.flush();
        } else if trimmed == "list" || trimmed == "list for-push" {
            remote_refs.clear();
            let mut cursor: Option<String> = None;
            let mut default_branch = "main".to_string();
            loop {
                let mut q = json!({ "kind": "refs", "limit": 256 });
                if let Some(c) = &cursor {
                    q["cursor"] = json!(c);
                }
                let res = source_query(&topic, q)?;
                if let Some(db) = res["defaultBranch"].as_str() {
                    default_branch = db.to_string();
                }
                for r in res["refs"].as_array().cloned().unwrap_or_default() {
                    if let (Some(name), Some(sha)) = (r["name"].as_str(), r["sha"].as_str()) {
                        remote_refs.insert(name.to_string(), sha.to_string());
                        let _ = writeln!(stdout, "{sha} {name}");
                    }
                }
                match res["cursor"].as_str() {
                    Some(c) if !c.is_empty() => cursor = Some(c.to_string()),
                    _ => break,
                }
            }
            let head_ref = format!("refs/heads/{default_branch}");
            if remote_refs.contains_key(&head_ref) {
                let _ = writeln!(stdout, "@{head_ref} HEAD");
            }
            let _ = writeln!(stdout);
            let _ = stdout.flush();
        } else if let Some(rest) = trimmed.strip_prefix("fetch ") {
            let mut wants = Vec::new();
            if let Some(sha) = rest.split_whitespace().next() {
                wants.push(sha.to_string());
            }
            while let Some(Ok(next_line)) = lines.next() {
                let nt = next_line.trim();
                if nt.is_empty() {
                    break;
                }
                if let Some(r) = nt.strip_prefix("fetch ") {
                    if let Some(sha) = r.split_whitespace().next() {
                        wants.push(sha.to_string());
                    }
                }
            }
            do_fetch(&topic, &wants)?;
            let _ = writeln!(stdout);
            let _ = stdout.flush();
        } else if let Some(first_spec) = trimmed.strip_prefix("push ") {
            let mut specs = vec![first_spec.to_string()];
            while let Some(Ok(next_line)) = lines.next() {
                let nt = next_line.trim();
                if nt.is_empty() {
                    break;
                }
                if let Some(s) = nt.strip_prefix("push ") {
                    specs.push(s.to_string());
                }
            }
            for spec in specs {
                let (dst, outcome) = do_push_spec(&topic, &spec, &remote_refs);
                match outcome {
                    Ok(()) => {
                        let _ = writeln!(stdout, "ok {dst}");
                    }
                    Err(msg) => {
                        let _ = writeln!(stdout, "error {dst} {msg}");
                    }
                }
            }
            let _ = writeln!(stdout);
            let _ = stdout.flush();
        } else if trimmed.starts_with("option ") {
            let _ = writeln!(stdout, "unsupported");
            let _ = stdout.flush();
        }
    }
    Ok(0)
}
