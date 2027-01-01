//! `git push https://…`: the objects that the server lacks go to its `git-receive-pack` as one pack.
//!
//! They come from the repository's own folder (crates/chronolog-shell/src/git/repo.rs): commits and tags stand in
//! `.git/chronolog.json`, and what a command of this repository wrote or read is in `.git/cas` by the hash of its
//! content. Anything else may still be in the content store. The pack is written to a file object by object, so that only the largest object is held in memory.

use crate::http::{connect, parse_pkt_lines, pkt_line, split_args, url_in, Upload, HttpFn, OptionOf};
use chronolog_proc_sdk::content_list;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, BufWriter, Read, Seek, Write};
use std::path::{Path, PathBuf};

const NONE: &str = "0000000000000000000000000000000000000000";
/// The longest body that a request may have (chronolog's `MAX_BODY_BYTES`).
const MAX_BODY_BYTES: u64 = 64 * 1024 * 1024;

pub(crate) fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn object_sha(kind: &str, body: &[u8]) -> String {
    let mut hash = Sha1::new();
    hash.update(format!("{kind} {}\0", body.len()));
    hash.update(body);
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The repository that a folder is in.
pub(crate) struct Store {
    common: PathBuf,
    pub meta: Value,
    /// The branch that this working tree is on, if it is on one.
    branch: Option<String>,
}

/// An entry of a folder: its name, mode, id and the hash its content is kept under.
struct TreeEntry {
    name: String,
    mode: String,
    sha: String,
    at: String,
}

impl Store {
    pub fn open(cwd: &Path) -> Result<Store, String> {
        let read = |dir: &Path| -> Result<Value, String> {
            let path = dir.join("chronolog.json");
            let bytes = fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
            serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))
        };
        for dir in cwd.ancestors() {
            let dot = dir.join(".git");
            // A linked tree has a file there that names its own folder, and that one names the repository's
            let git_dir = match fs::read_to_string(&dot).ok().and_then(|text| Some(dir.join(text.strip_prefix("gitdir: ")?.trim_end()))) {
                Some(linked) => linked,
                None if dot.join("chronolog.json").is_file() => dot,
                None => continue,
            };
            let common = fs::read_to_string(git_dir.join("commondir")).map_or_else(|_| git_dir.clone(), |text| git_dir.join(text.trim_end()));
            let (own, meta) = (read(&git_dir)?, read(&common)?);
            let branch = own["detached"].is_null().then(|| own["headRef"].as_str().unwrap_or("refs/heads/main").to_string());
            return Ok(Store { common, meta, branch });
        }
        Err("fatal: not a git repository (or any of the parent directories): .git".to_string())
    }

    pub fn save(&self) -> Result<(), String> {
        let path = self.common.join("chronolog.json");
        let bytes = serde_json::to_vec(&self.meta).map_err(|e| e.to_string())?;
        fs::write(&path, bytes).map_err(|e| format!("{}: {e}", path.display()))
    }

    pub fn has_commit(&self, sha: &str) -> bool { self.meta["commits"].get(sha).is_some() }

    fn branches(&self, name: &str) -> Option<&str> { self.meta["branches"].get(name)?.as_str() }

    fn tag_object(&self, sha: &str) -> Option<&str> { self.meta["tags"].get(sha)?.as_str() }

    /// The commit an annotated tag names; any other id itself.
    fn peel(&self, sha: &str) -> String {
        let mut sha = sha.to_string();
        while let Some(next) = self.tag_object(&sha).and_then(|raw| raw.lines().find_map(|line| line.strip_prefix("object "))) { sha = next.to_string(); }
        sha
    }

    fn parents(&self, sha: &str) -> Vec<String> {
        self.meta["commits"][sha]["parents"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
    }

    fn kept(&self, hash: &str) -> Result<Vec<u8>, String> {
        fs::read(self.common.join("cas").join(hash)).ok().or_else(|| stored(hash)).ok_or_else(|| format!("object {hash} is not in this repository"))
    }

    fn folder(&self, list: &str) -> Result<Vec<TreeEntry>, String> {
        let bad = || format!("folder {list} is damaged");
        let node = content_list::parse(&self.kept(list)?).ok_or_else(bad)?;
        // The content store gives what a node that was read links, and a long list links through its groups
        let mut groups = node.groups;
        while let Some(group) = groups.pop() {
            if let Some(node) = stored(&group).and_then(|bytes| content_list::parse(&bytes)) { groups.extend(node.groups); }
        }
        let (_, text) = node.text.ok_or_else(bad)?;
        let text: Value = serde_json::from_slice(&self.kept(&text)?).map_err(|_| bad())?;
        let mut entries = Vec::new();
        for item in text["entries"].as_array().ok_or_else(bad)? {
            let part = |i: usize| item[i].as_str().map(str::to_string).ok_or_else(bad);
            let (name, mode, sha) = (part(0)?, part(1)?, part(2)?);
            let at = if mode == "40000" { content_list::hash_of(&item[3]) } else { item[3]["hash"].as_str() }.ok_or_else(bad)?.to_string();
            if !is_sha(&sha) { return Err(bad()); }
            entries.push(TreeEntry { name, mode, sha, at });
        }
        // Git's order: a folder's name counts as if a slash followed
        entries.sort_by_cached_key(|e| if e.mode == "40000" { format!("{}/", e.name) } else { e.name.clone() }.into_bytes());
        Ok(entries)
    }

    /// An object as Git has it, which is what its id says.
    fn raw(&self, object: &Object) -> Result<Vec<u8>, String> {
        let raw = match &object.from {
            Place::Commit => {
                let raw = self.meta["commits"][&object.sha]["raw"].as_str().unwrap_or("");
                base64::Engine::decode(&base64::engine::general_purpose::STANDARD, raw).map_err(|e| format!("commit {}: {e}", object.sha))?
            }
            Place::Tag => self.tag_object(&object.sha).unwrap_or("").as_bytes().to_vec(),
            Place::Folder(list) => {
                let mut raw = Vec::new();
                for entry in self.folder(list)? {
                    raw.extend_from_slice(format!("{} {}\0", entry.mode, entry.name).as_bytes());
                    raw.extend((0..40).step_by(2).map(|i| u8::from_str_radix(&entry.sha[i..i + 2], 16).unwrap_or(0)));
                }
                raw
            }
            Place::File(hash) => self.kept(hash)?,
        };
        if object_sha(object.from.kind().1, &raw) != object.sha { return Err(format!("object {} is damaged", object.sha)); }
        Ok(raw)
    }

    /// Whether `old` is `new` or comes before it.
    fn leads_to(&self, old: &str, new: &str) -> bool {
        let (mut seen, mut next) = (BTreeSet::new(), vec![new.to_string()]);
        while let Some(sha) = next.pop() {
            if sha == old { return true; }
            if seen.insert(sha.clone()) { next.extend(self.parents(&sha)); }
        }
        false
    }

    /// The objects that `tips` need and a repository with `theirs` lacks, commits first.
    fn missing(&self, tips: &[String], theirs: &BTreeSet<String>) -> Result<Vec<Object>, String> {
        let mut seen: BTreeSet<String> = BTreeSet::new();
        // With a commit they have all that came before it
        let (mut there, mut next) = (BTreeSet::new(), theirs.iter().map(|sha| self.peel(sha)).collect::<Vec<_>>());
        while let Some(sha) = next.pop() {
            if there.insert(sha.clone()) { next.extend(self.parents(&sha)); }
        }
        let (mut objects, mut commits) = (Vec::new(), Vec::new());
        for tip in tips {
            let mut sha = tip.clone();
            while let Some(raw) = self.tag_object(&sha) {
                let named = raw.lines().find_map(|line| line.strip_prefix("object ")).ok_or_else(|| format!("tag {sha} is damaged"))?.to_string();
                if !theirs.contains(&sha) && seen.insert(sha.clone()) { objects.push(Object { sha, from: Place::Tag }); }
                sha = named;
            }
            next.push(sha);
        }
        while let Some(sha) = next.pop() {
            if there.contains(&sha) {
                // Its files need not go again. Where they are here only in part, more goes than needed
                let _ = self.walk_files(&sha, &mut seen, &mut Vec::new());
                continue;
            }
            if seen.contains(&sha) { continue; }
            if !self.has_commit(&sha) { return Err(format!("the history is not here in full: commit {sha} is missing, and the server does not have it")); }
            next.extend(self.parents(&sha));
            seen.insert(sha.clone());
            commits.push(sha);
        }
        objects.extend(commits.iter().map(|sha| Object { sha: sha.clone(), from: Place::Commit }));
        for sha in &commits { self.walk_files(sha, &mut seen, &mut objects).map_err(|e| format!("commit {sha}: {e}"))?; }
        Ok(objects)
    }

    /// The folders and files of a commit that are not in `seen` yet.
    fn walk_files(&self, commit: &str, seen: &mut BTreeSet<String>, objects: &mut Vec<Object>) -> Result<(), String> {
        let commit = &self.meta["commits"][commit];
        let root = content_list::hash_of(&commit["treeRef"]).ok_or("its files are not here")?;
        let mut next = vec![(commit["treeSha"].as_str().unwrap_or("").to_string(), root.to_string())];
        while let Some((sha, list)) = next.pop() {
            if !seen.insert(sha.clone()) { continue; }
            for entry in self.folder(&list)? {
                match entry.mode.as_str() {
                    "40000" => next.push((entry.sha, entry.at)),
                    // (a submodule's commit is in no repository but its own)
                    "160000" => {}
                    _ => if seen.insert(entry.sha.clone()) { objects.push(Object { sha: entry.sha, from: Place::File(entry.at) }) },
                }
            }
            objects.push(Object { sha, from: Place::Folder(list) });
        }
        Ok(())
    }
}

/// Content from the store of the system, which only a program inside it has.
fn stored(hash: &str) -> Option<Vec<u8>> {
    if cfg!(target_os = "wasi") { chronolog_proc_sdk::cas_read(hash).ok() } else { None }
}

enum Place {
    Commit,
    Tag,
    Folder(String),
    File(String),
}

impl Place {
    /// Its number in a pack, and its name.
    fn kind(&self) -> (u8, &'static str) {
        match self { Place::Commit => (1, "commit"), Place::Folder(_) => (2, "tree"), Place::File(_) => (3, "blob"), Place::Tag => (4, "tag") }
    }
}

struct Object {
    sha: String,
    from: Place,
}

/// Hashes what goes through, and refuses more than a request can carry.
struct Hashed<W> {
    to: W,
    hash: Sha1,
    room: u64,
}

impl<W: Write> Write for Hashed<W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.room = self.room.checked_sub(bytes.len() as u64)
            .ok_or_else(|| io::Error::other("the objects are over 64 MiB, which is more than one request carries; push an earlier commit first"))?;
        self.to.write_all(bytes)?;
        self.hash.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> { self.to.flush() }
}

/// A version 2 pack of `objects`, none of them as a delta.
fn write_pack(store: &Store, objects: &[Object], to: impl Write, room: u64) -> Result<(), String> {
    let count = u32::try_from(objects.len()).map_err(|_| "too many objects")?;
    let told = |e: io::Error| e.to_string();
    let mut to = Hashed { to, hash: Sha1::new(), room: room.saturating_sub(20) };
    to.write_all(b"PACK\0\0\0\x02").map_err(told)?;
    to.write_all(&count.to_be_bytes()).map_err(told)?;
    for object in objects {
        let raw = store.raw(object)?;
        // The kind and the lowest four bits of the length, then seven bits a byte
        let mut size = raw.len();
        let mut byte = object.from.kind().0 << 4 | (size & 15) as u8;
        size >>= 4;
        while size > 0 {
            to.write_all(&[byte | 0x80]).map_err(told)?;
            byte = (size & 0x7f) as u8;
            size >>= 7;
        }
        to.write_all(&[byte]).map_err(told)?;
        let mut packed = ZlibEncoder::new(&mut to, Compression::default());
        packed.write_all(&raw).map_err(told)?;
        packed.finish().map_err(told)?;
    }
    let Hashed { mut to, hash, .. } = to;
    to.write_all(&hash.finalize()).map_err(told)?;
    to.flush().map_err(told)
}

/// What the server says it has before a push.
struct Advertised {
    refs: BTreeMap<String, String>,
    /// Every commit and tag it names, also those of other repositories it can use.
    has: BTreeSet<String>,
    able: Vec<String>,
}

fn advertised(body: &[u8], url: &str) -> Result<Advertised, String> {
    let lines = parse_pkt_lines(body);
    if !lines.first().is_some_and(|line| line.starts_with(b"# service=git-receive-pack")) {
        return Err(format!("{url} does not answer as a Git server"));
    }
    let mut known = Advertised { refs: BTreeMap::new(), has: BTreeSet::new(), able: Vec::new() };
    for (i, line) in lines[1..].iter().enumerate() {
        let line = String::from_utf8_lossy(line);
        let (line, able) = line.trim_end_matches('\n').split_once('\0').unwrap_or((line.trim_end_matches('\n'), ""));
        if i == 0 { known.able = able.split(' ').filter(|word| !word.is_empty()).map(str::to_string).collect(); }
        if let Some(why) = line.strip_prefix("ERR ") { return Err(format!("{url}: {why}")); }
        let Some((sha, name)) = line.split_once(' ').filter(|(sha, _)| is_sha(sha) && *sha != NONE) else { continue };
        known.has.insert(sha.to_string());
        if name.starts_with("refs/") { known.refs.insert(name.to_string(), sha.to_string()); }
    }
    Ok(known)
}

/// A ref to change on the server: `source` as it was asked for, and what it is to name there, nothing to delete it.
struct Change {
    source: String,
    target: String,
    old: Option<String>,
    new: Option<String>,
    /// It is done only because that was asked for.
    forced: bool,
    /// Why it is not done.
    refused: Option<String>,
}

fn short(name: &str) -> &str {
    name.strip_prefix("refs/heads/").or_else(|| name.strip_prefix("refs/tags/")).unwrap_or(name)
}

/// Whether the server and the lines of the protocol take the name.
fn good_ref(name: &str) -> bool {
    name.starts_with("refs/") && !name.ends_with(['/', '.']) && !name.contains("..") && !name.contains("//") && !name.contains("@{")
        && !name.chars().any(|c| c.is_control() || " ~^:?*[\\".contains(c))
}

/// What `text` names here: its full name, where it is a ref, and its id.
fn resolve(store: &Store, text: &str) -> Result<(Option<String>, String), String> {
    let none = || format!("error: src refspec {text} does not match any");
    if text == "HEAD" {
        let branch = store.branch.as_deref().ok_or("error: HEAD is on no branch; name what to push as <commit>:<branch>")?;
        return Ok((Some(branch.to_string()), store.branches(branch).ok_or_else(none)?.to_string()));
    }
    for name in [text.to_string(), format!("refs/{text}"), format!("refs/heads/{text}"), format!("refs/tags/{text}"), format!("refs/remotes/{text}")] {
        if let Some(sha) = store.branches(&name).filter(|_| name.starts_with("refs/")) { return Ok((Some(name), sha.to_string())); }
    }
    if text.len() < 4 || !text.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(none()); }
    let text = text.to_ascii_lowercase();
    let mut found = store.meta["commits"].as_object().into_iter().flatten().map(|(sha, _)| sha).filter(|sha| sha.starts_with(&text));
    match (found.next(), found.next()) {
        (Some(sha), None) => Ok((None, sha.clone())),
        (Some(_), Some(_)) => Err(format!("error: short object ID {text} is ambiguous")),
        _ => Err(none()),
    }
}

fn change(store: &Store, known: &Advertised, spec: &str, force: bool, delete: bool) -> Result<Change, String> {
    let (spec, force) = spec.strip_prefix('+').map_or((spec, force), |spec| (spec, true));
    let (source, target) = match spec.split_once(':') {
        _ if delete => ("", spec),
        Some((_, "")) => return Err(format!("error: invalid refspec '{spec}'")),
        Some(both) => both,
        None => (spec, ""),
    };
    let (name, new) = if source.is_empty() { (None, None) } else { resolve(store, source).map(|(name, sha)| (name, Some(sha)))? };
    // A short name means the ref that is there, or one of the same kind as the source
    let target = match (target, &name) {
        ("", Some(name)) => name.clone(),
        ("", None) => return Err(format!("error: '{source}' is no branch; name where it goes as {source}:<branch>")),
        (target, _) if target.starts_with("refs/") => target.to_string(),
        (target, name) => [format!("refs/heads/{target}"), format!("refs/tags/{target}")].into_iter().find(|name| known.refs.contains_key(name))
            .unwrap_or_else(|| if name.as_ref().is_some_and(|name| name.starts_with("refs/tags/")) { format!("refs/tags/{target}") } else { format!("refs/heads/{target}") }),
    };
    if !good_ref(&target) { return Err(format!("error: '{target}' is no valid name of a ref")); }
    let old = known.refs.get(&target).cloned();
    let refused = match (&old, &new) {
        (Some(old), Some(new)) if old != new => {
            if target.starts_with("refs/tags/") { Some("already exists") }
            else if !store.has_commit(&store.peel(old)) { Some("fetch first") }
            else if !store.leads_to(&store.peel(old), &store.peel(new)) { Some("non-fast-forward") }
            else { None }
        }
        _ => None,
    };
    let forced = force && refused.is_some();
    let refused = match &new {
        None if old.is_none() => Some("remote ref does not exist"),
        Some(new) if target.starts_with("refs/heads/") && store.tag_object(new).is_some() => Some("a branch names a commit, and this is a tag"),
        _ => refused.filter(|_| !force),
    };
    Ok(Change { source: source.to_string(), target, old, new, forced, refused: refused.map(str::to_string) })
}

const PUSH_OPTIONS: &[OptionOf] = &[
    ('f', "force", false), ('d', "delete", false), ('\0', "tags", false), ('\0', "all", false),
    ('q', "quiet", false), ('v', "verbose", false), ('\0', "progress", false), ('\0', "no-progress", false), ('\0', "no-verify", false),
];

/// Pushes, and tells as Git does what became of each ref. The second value is whether all of them are as asked.
pub fn push_with(args: &[String], cwd: &Path, http: &mut HttpFn) -> Result<(String, bool), String> {
    let (mut force, mut delete, mut tags, mut all, mut words) = (false, false, false, false, Vec::new());
    for (option, value) in split_args(args, PUSH_OPTIONS)? {
        match option {
            "" => words.push(value),
            "force" => force = true,
            "delete" => delete = true,
            "tags" => tags = true,
            "all" => all = true,
            _ => {}
        }
    }
    let address = url_in(&words, "usage: git push [--force] [--tags] [--delete] <https://...> [<source>[:<target>]...]")?.clone();
    words.retain(|word| *word != address);
    let store = Store::open(cwd)?;
    if all || tags {
        let refs = store.meta["branches"].as_object().into_iter().flatten().map(|(name, _)| name);
        words.extend(refs.filter(|name| all && name.starts_with("refs/heads/") || tags && name.starts_with("refs/tags/")).cloned());
    } else if words.is_empty() {
        if delete { return Err("fatal: --delete doesn't make sense without any refs".to_string()); }
        words.push("HEAD".to_string());
    }

    let (url, mut headers) = connect(&address, &store.meta["config"]);
    let res = http(&format!("{url}/info/refs?service=git-receive-pack"), "GET", &headers, Upload::none())?;
    res.good(&url)?;
    let known = advertised(&res.body, &url)?;
    let able = |what: &str| known.able.iter().any(|word| word == what);
    if !able("report-status") { return Err(format!("{url} cannot say what becomes of a push")); }
    if known.able.iter().any(|word| word.starts_with("object-format=") && word != "object-format=sha1") {
        return Err(format!("{url} names objects by another hash than SHA-1"));
    }

    let mut changes: Vec<Change> = Vec::new();
    for word in &words {
        let change = change(&store, &known, word, force, delete)?;
        if changes.iter().any(|other| other.target == change.target) { return Err(format!("error: {} is pushed to more than once", change.target)); }
        changes.push(change);
    }
    for change in &mut changes {
        if change.new.is_none() && change.refused.is_none() && !able("delete-refs") { change.refused = Some("the server deletes no refs".to_string()); }
    }
    let sent = |change: &Change| change.refused.is_none() && change.old != change.new;

    if changes.iter().any(sent) {
        let mut commands = Vec::new();
        for change in changes.iter().filter(|change| sent(change)) {
            let able = match (commands.is_empty(), able("object-format=sha1")) { (false, _) => "", (_, true) => "\0report-status object-format=sha1", _ => "\0report-status" };
            let (old, new) = (change.old.as_deref().unwrap_or(NONE), change.new.as_deref().unwrap_or(NONE));
            commands.extend(pkt_line(format!("{old} {new} {}{able}", change.target).as_bytes()));
        }
        commands.extend_from_slice(b"0000");
        let tips: Vec<String> = changes.iter().filter(|change| sent(change)).filter_map(|change| change.new.clone()).collect();
        let mut spool = chronolog_proc_sdk::Spool::new().map_err(|e| e.to_string())?;
        let length = (|| -> io::Result<u64> {
            let file = spool.file_mut();
            file.write_all(&commands)?;
            if !tips.is_empty() {
                let objects = store.missing(&tips, &known.has).map_err(io::Error::other)?;
                write_pack(&store, &objects, BufWriter::new(&mut *file), MAX_BODY_BYTES.saturating_sub(commands.len() as u64)).map_err(io::Error::other)?;
            }
            let length = file.stream_position()?;
            file.rewind()?;
            Ok(length)
        })().map_err(|e| e.to_string())?;
        headers.push(("Content-Type".to_string(), "application/x-git-receive-pack-request".to_string()));
        headers.push(("Accept".to_string(), "application/x-git-receive-pack-result".to_string()));
        let res = http(&format!("{url}/git-receive-pack"), "POST", &headers, Upload { length, body: &mut spool.file_mut().take(length) })?;
        res.good(&url)?;
        // The answer is 200 also for what the server refuses: its report says what became of each ref
        let report: Vec<String> = parse_pkt_lines(&res.body).iter().map(|line| String::from_utf8_lossy(line).trim_end().to_string()).collect();
        let unpacked = report.iter().find_map(|line| line.strip_prefix("unpack "));
        for change in &mut changes {
            if !sent(change) { continue; }
            change.refused = if report.iter().any(|line| line.strip_prefix("ok ") == Some(change.target.as_str())) && unpacked == Some("ok") {
                None
            } else if let Some((_, why)) = report.iter().filter_map(|line| line.strip_prefix("ng ")?.split_once(' ')).find(|(name, _)| *name == change.target) {
                Some(format!("remote: {why}"))
            } else {
                Some("remote: the server did not say what became of it".to_string())
            };
        }
        if let Some(why) = unpacked.filter(|why| *why != "ok") { return Ok((told(&url, &changes, Some(why)), false)); }
    }
    Ok((told(&url, &changes, None), changes.iter().all(|change| change.refused.is_none())))
}

fn told(url: &str, changes: &[Change], unpack: Option<&str>) -> String {
    let mut out = String::new();
    if let Some(why) = unpack { out.push_str(&format!("error: remote unpack failed: {why}\n")); }
    let mut lines = String::new();
    for change in changes {
        let (source, target) = (short(&change.source), short(&change.target));
        let id = |sha: &Option<String>| sha.as_deref().unwrap_or("").get(..7).unwrap_or("").to_string();
        let names = if change.new.is_none() { target.to_string() } else { format!("{source} -> {target}") };
        lines.push_str(&match (&change.refused, &change.old, &change.new) {
            (Some(why), ..) => match why.strip_prefix("remote: ") {
                Some(why) => format!(" ! [remote rejected] {names} ({why})\n"),
                None => format!(" ! [rejected] {names} ({why})\n"),
            },
            (None, old, new) if old == new => continue,
            (None, _, None) => format!(" - [deleted] {names}\n"),
            (None, None, _) if change.target.starts_with("refs/tags/") => format!(" * [new tag] {names}\n"),
            (None, None, _) => format!(" * [new branch] {names}\n"),
            (None, old, new) if change.forced => format!(" + {}...{} {names} (forced update)\n", id(old), id(new)),
            (None, old, new) => format!("   {}..{} {names}\n", id(old), id(new)),
        });
    }
    if lines.is_empty() { return "Everything up-to-date\n".to_string(); }
    out.push_str(&format!("To {url}\n{lines}"));
    if changes.iter().any(|change| change.refused.is_some()) { out.push_str(&format!("error: failed to push some refs to '{url}'\n")); }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::HttpResponse;
    use flate2::read::ZlibDecoder;
    use serde_json::json;
    use std::process::{Command, Stdio};

    fn args(line: &[&str]) -> Vec<String> { line.iter().map(|a| a.to_string()).collect() }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chronolog-tools-push-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("repo/.git/cas")).unwrap();
        dir
    }

    /// A repository as the shell's Git keeps it.
    struct Made { dir: PathBuf, meta: Value }

    impl Made {
        fn new(dir: &Path) -> Made { Made { dir: dir.join("repo"), meta: json!({ "branches": {}, "commits": {}, "tags": {}, "config": {}, "headRef": "refs/heads/main" }) } }

        fn keep(&self, bytes: &[u8]) -> String {
            let hash = format!("{}{}", object_sha("blob", bytes), "0".repeat(24));
            fs::write(self.dir.join(".git/cas").join(&hash), bytes).unwrap();
            hash
        }

        /// The id of a folder and what names its list; `files` are paths with what is in them.
        fn folder(&self, files: &[(&str, &str)]) -> (String, String) {
            let mut entries: BTreeMap<String, Value> = BTreeMap::new();
            let mut raw: BTreeMap<String, Vec<u8>> = BTreeMap::new();
            let mut add = |name: &str, mode: &str, sha: &str, child: Value| {
                entries.insert(name.to_string(), json!([name, mode, sha, child]));
                let mut line = format!("{mode} {name}\0").into_bytes();
                line.extend((0..40).step_by(2).map(|i| u8::from_str_radix(&sha[i..i + 2], 16).unwrap()));
                raw.insert(if mode == "40000" { format!("{name}/") } else { name.to_string() }, line);
            };
            for (path, text) in files {
                match path.split_once('/') {
                    None => add(path, "100644", &object_sha("blob", text.as_bytes()), json!({ "hash": self.keep(text.as_bytes()), "bytes": text.len() })),
                    Some((folder, _)) => {
                        let inner: Vec<(&str, &str)> = files.iter().filter_map(|(path, text)| Some((path.strip_prefix(folder)?.strip_prefix('/')?, *text))).collect();
                        let (sha, list) = self.folder(&inner);
                        add(folder, "40000", &sha, json!(content_list::cas_ref(&list)));
                    }
                }
            }
            let entries: Vec<Value> = entries.into_values().collect();
            let text = self.keep(json!({ "format": "chronolog-source-tree/v2", "entries": entries }).to_string().as_bytes());
            let list = self.keep(json!({ "format": "chronolog-content-list/v1", "text": content_list::cas_ref(&text) }).to_string().as_bytes());
            (object_sha("tree", &raw.into_values().flatten().collect::<Vec<u8>>()), list)
        }

        fn commit(&mut self, files: &[(&str, &str)], parents: &[&str], message: &str) -> String {
            let (tree, list) = self.folder(files);
            let mut raw = format!("tree {tree}\n");
            for parent in parents { raw.push_str(&format!("parent {parent}\n")); }
            raw.push_str(&format!("author A <a@e.test> 1700000000 +0000\ncommitter A <a@e.test> 1700000000 +0000\n\n{message}\n"));
            let sha = object_sha("commit", raw.as_bytes());
            self.meta["commits"][&sha] = json!({ "parents": parents, "raw": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &raw),
                "treeSha": tree, "treeRef": content_list::cas_ref(&list) });
            sha
        }

        fn set(&mut self, name: &str, sha: &str) {
            self.meta["branches"][name] = json!(sha);
            fs::write(self.dir.join(".git/chronolog.json"), self.meta.to_string()).unwrap();
        }
    }

    fn git(dir: &Path, line: &[&str], input: &[u8]) -> Vec<u8> {
        let mut child = Command::new("git").args(line).current_dir(dir).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").env_remove("GIT_DIR")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("these tests need git");
        let mut stdin = child.stdin.take().unwrap();
        let input = input.to_vec();
        let writer = std::thread::spawn(move || { let _ = stdin.write_all(&input); });
        let out = child.wait_with_output().unwrap();
        writer.join().unwrap();
        assert!(out.status.success(), "git {line:?}: {}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    }

    fn answer(status: u16, body: Vec<u8>) -> Result<HttpResponse, String> { Ok(HttpResponse { status, headers: BTreeMap::new(), body, url: None }) }

    /// Git's own receive-pack behind HTTP, as `git http-backend` runs it; the packs it got go to `packs`.
    fn serve<'a>(server: &'a Path, packs: &'a mut Vec<Vec<u8>>) -> impl FnMut(&str, &str, &[(String, String)], Upload) -> Result<HttpResponse, String> + 'a {
        move |url, method, _, upload| {
            if method == "GET" {
                assert_eq!(url, "https://e.test/r.git/info/refs?service=git-receive-pack");
                let refs = git(server, &["receive-pack", "--stateless-rpc", "--advertise-refs", "."], b"");
                return answer(200, [pkt_line(b"# service=git-receive-pack\n"), b"0000".to_vec(), refs].concat());
            }
            assert_eq!(url, "https://e.test/r.git/git-receive-pack");
            let mut body = Vec::new();
            upload.body.read_to_end(&mut body).unwrap();
            assert_eq!(body.len() as u64, upload.length);
            packs.push(body.windows(4).position(|w| w == b"PACK").map_or(Vec::new(), |at| body[at..].to_vec()));
            answer(200, git(server, &["receive-pack", "--stateless-rpc", "."], &body))
        }
    }

    const URL: &str = "https://e.test/r.git";

    /// The ids of a pack's objects, each read back from its bytes.
    fn unpacked(pack: &[u8]) -> Vec<String> {
        let (body, trailer) = pack.split_at(pack.len() - 20);
        assert_eq!(Sha1::digest(body).as_slice(), trailer);
        assert_eq!(&body[..8], b"PACK\0\0\0\x02");
        let count = u32::from_be_bytes(body[8..12].try_into().unwrap());
        let mut at = 12;
        let shas = (0..count).map(|_| {
            let kind = ["", "commit", "tree", "blob", "tag"][usize::from(body[at] >> 4 & 7)];
            let (mut size, mut shift) = (usize::from(body[at] & 15), 4);
            while body[at] & 0x80 != 0 { at += 1; size |= usize::from(body[at] & 0x7f) << shift; shift += 7; }
            at += 1;
            let mut raw = Vec::new();
            let mut packed = ZlibDecoder::new(&body[at..]);
            packed.read_to_end(&mut raw).unwrap();
            at += packed.total_in() as usize;
            assert_eq!(raw.len(), size);
            object_sha(kind, &raw)
        }).collect();
        assert_eq!(at, body.len());
        shas
    }

    #[test]
    fn a_push_brings_git_what_it_lacks_and_nothing_else() {
        let dir = temp("git");
        let server = dir.join("server");
        fs::create_dir_all(&server).unwrap();
        git(&server, &["-c", "init.defaultBranch=main", "init", "--bare", "."], b"");
        git(&server, &["config", "receive.fsckObjects", "true"], b"");
        git(&server, &["config", "receive.unpackLimit", "1"], b"");
        let mut repo = Made::new(&dir);
        let big = "a line\n".repeat(40_000);
        let first = repo.commit(&[("a.txt", "one\n"), ("lib/deep/b.txt", "two\n"), ("lib.txt", big.as_str()), ("empty", "")], &[], "first");
        repo.set("refs/heads/main", &first);
        let mut packs = Vec::new();
        let (said, good) = push_with(&args(&[URL]), &repo.dir.join("."), &mut serve(&server, &mut packs)).unwrap();
        assert!(good && said.contains("* [new branch] HEAD -> main"), "{said}");
        assert_eq!(git(&server, &["show", "main:lib/deep/b.txt"], b""), b"two\n");
        assert_eq!(git(&server, &["show", "main:lib.txt"], b""), big.as_bytes());

        // One file changed: its commit, the folders above it and itself. Then a tag object
        let second = repo.commit(&[("a.txt", "one\n"), ("lib/deep/b.txt", "three\n"), ("lib.txt", big.as_str()), ("empty", "")], &[&first], "second");
        repo.set("refs/heads/main", &second);
        let tag = format!("object {second}\ntype commit\ntag v1\ntagger A <a@e.test> 1700000000 +0000\n\nv1\n");
        let tag_sha = object_sha("tag", tag.as_bytes());
        repo.meta["tags"][&tag_sha] = json!(tag);
        repo.set("refs/tags/v1", &tag_sha);
        fs::create_dir_all(repo.dir.join("sub")).unwrap();
        let (said, good) = push_with(&args(&[URL, "main", "v1"]), &repo.dir.join("sub"), &mut serve(&server, &mut packs)).unwrap();
        assert!(good && said.contains(&format!("   {}..{} main -> main", &first[..7], &second[..7])) && said.contains("* [new tag] v1 -> v1"), "{said}");
        let sent = unpacked(&packs[1]);
        assert_eq!(sent.len(), 6);
        assert!(sent.contains(&second) && sent.contains(&tag_sha) && sent.contains(&object_sha("blob", b"three\n")) && !sent.contains(&first));

        git(&server, &["index-pack", "--strict", "--fix-thin", "--stdin"], &packs[1]);
        git(&server, &["fsck", "--strict", "--full"], b"");

        let (said, good) = push_with(&args(&[URL]), &repo.dir, &mut serve(&server, &mut packs)).unwrap();
        assert!(good && said == "Everything up-to-date\n", "{said}");
        assert_eq!(packs.len(), 2);

        // Another history is refused before anything is sent, unless it is forced
        let other = repo.commit(&[("z", "z\n")], &[], "other");
        repo.set("refs/heads/main", &other);
        let (said, good) = push_with(&args(&[URL]), &repo.dir, &mut serve(&server, &mut packs)).unwrap();
        assert!(!good && said.contains("! [rejected] HEAD -> main (non-fast-forward)") && packs.len() == 2, "{said}");
        let (said, good) = push_with(&args(&["-f", URL, "main", &format!("{}:refs/heads/kept", &first[..10])]), &repo.dir, &mut serve(&server, &mut packs)).unwrap();
        assert!(good && said.contains("(forced update)") && said.contains("-> kept"), "{said}");
        assert_eq!(git(&server, &["rev-parse", "main", "kept"], b""), format!("{other}\n{first}\n").as_bytes());

        // What the server itself refuses is told for the ref it concerns
        git(&server, &["config", "receive.denyDeletes", "true"], b"");
        let third = repo.commit(&[("z", "zz\n")], &[&other], "third");
        repo.set("refs/heads/main", &third);
        let (said, good) = push_with(&args(&[URL, "main", ":kept"]), &repo.dir, &mut serve(&server, &mut packs)).unwrap();
        assert!(!good && said.contains("! [remote rejected] kept (") && said.contains("main -> main\n"), "{said}");
        assert_eq!(git(&server, &["rev-parse", "main"], b""), format!("{third}\n").as_bytes());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_push_is_done_only_where_the_server_says_so() {
        let dir = temp("report");
        let mut repo = Made::new(&dir);
        let first = repo.commit(&[("a", "a")], &[], "first");
        repo.set("refs/heads/main", &first);
        repo.meta["config"]["http.extraHeader"] = json!("X-Key: 1");
        repo.set("refs/heads/next", &first);
        let advert = |line: &str| [pkt_line(b"# service=git-receive-pack\n"), b"0000".to_vec(), pkt_line(line.as_bytes()), b"0000".to_vec()].concat();
        let empty = format!("{NONE} capabilities^{{}}\0report-status delete-refs\n");
        let push = |line: &[&str], report: &[&str]| {
            let report: Vec<u8> = report.iter().flat_map(|line| pkt_line(format!("{line}\n").as_bytes())).collect();
            push_with(&args(line), &repo.dir, &mut |_, method, headers, upload| {
                assert!(headers.contains(&("X-Key".to_string(), "1".to_string())));
                if method == "GET" { assert_eq!(upload.length, 0); return answer(200, advert(&empty)); }
                answer(200, report.clone())
            })
        };
        let both = [URL, "main", "next"];
        let (said, good) = push(&both, &["unpack ok", "ok refs/heads/main", "ng refs/heads/next hook declined"]).unwrap();
        assert!(!good && said.contains("* [new branch] main -> main") && said.contains("! [remote rejected] next -> next (hook declined)"), "{said}");
        let (said, good) = push(&both, &["unpack index-pack abnormal exit", "ng refs/heads/main unpacker error", "ng refs/heads/next unpacker error"]).unwrap();
        assert!(!good && said.contains("remote unpack failed: index-pack abnormal exit"), "{said}");
        assert!(!push(&both, &["unpack ok", "ok refs/heads/main"]).unwrap().1);
        assert!(!push(&both, &[]).unwrap().1);
        assert!(push(&[URL, "main:a\nb"], &[]).is_err());
        assert!(push(&[URL, "gone"], &[]).unwrap_err().contains("does not match any"));

        // Credentials go in a header, and not into what is said
        let mut seen = Vec::new();
        let error = push_with(&args(&["https://me:p%40ss@e.test/r"]), &repo.dir, &mut |url, _, headers, _| {
            seen = headers.to_vec();
            assert_eq!(url, "https://e.test/r/info/refs?service=git-receive-pack");
            answer(401, Vec::new())
        }).unwrap_err();
        assert!(seen.contains(&("Authorization".to_string(), "Basic bWU6cEBzcw==".to_string())) && !error.contains("p%40ss"), "{error}");

        // An object that is missing or damaged stops the push before it is sent
        let blob = object_sha("blob", b"a") + &"0".repeat(24);
        fs::write(repo.dir.join(".git/cas").join(&blob), "b").unwrap();
        assert!(push(&[URL], &[]).unwrap_err().contains("is damaged"));
        fs::remove_file(repo.dir.join(".git/cas").join(&blob)).unwrap();
        assert!(push(&[URL], &[]).unwrap_err().contains("is not in this repository"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pack_never_grows_past_what_a_request_carries() {
        let dir = temp("room");
        let mut repo = Made::new(&dir);
        let first = repo.commit(&[("a", "a")], &[], "first");
        repo.set("refs/heads/main", &first);
        let store = Store::open(&repo.dir).unwrap();
        let objects = store.missing(&[first], &BTreeSet::new()).unwrap();
        assert!(write_pack(&store, &objects, io::sink(), 100).unwrap_err().contains("over 64 MiB"));
        let _ = fs::remove_dir_all(&dir);
    }
}
