// SPDX-License-Identifier: LGPL-2.1-or-later
//! What the evaluator sees of the sandbox: the drive and the mounted packages as its file system,
//! each packed source tree at the store path ordinary Nix gives it, and no network or builder of
//! its own.

use crate::source::PackedTree;
use brix_eval::{FetchAttr, FetchError, FetchRequest, FetchedFile, FetchedTree, Host};
use brix_store::{
    AccessorError, CanonPath, ContentAddressMethod, DirEntries, FileType, FixedOutputInfo, Hash, HashAlgo, HashFormat, MemoryAccessor,
    SourceAccessor, Stat, StoreDir, StorePath, XpSettings,
};
use bstr::{BStr, BString};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

/// A source tree: one mounted as the package `/pkg/<name>` (`source.json` says what it is), or a
/// directory of the drive that holds a flake.
#[derive(Clone)]
pub struct Source {
    pub name: String,
    /// The flake reference it was asked for by.
    pub reference: String,
    /// A mounted package, not a directory of the drive.
    pub is_package: bool,
    pub nar_hash: Hash,
    pub store_path: StorePath,
    pub rev: Option<String>,
    pub last_modified: u64,
    pub tree: Arc<dyn SourceAccessor>,
}

pub fn is_source_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'+' | b'-'))
        && !name.starts_with('.')
}

fn store_path(nar_hash: &Hash, name: &str) -> Result<StorePath, String> {
    let info = FixedOutputInfo {
        method: ContentAddressMethod::NixArchive.ingestion_method(),
        hash: nar_hash.clone(),
        references: Default::default(),
    };
    StoreDir::default().make_fixed_output_path(name, &info).map_err(|e| e.to_string())
}

impl Source {
    /// The source `name`, or `None` when no package of that name serves one.
    pub fn open(name: &str) -> Result<Option<Source>, String> {
        if !is_source_name(name) {
            return Ok(None);
        }
        Source::at(name, &Path::new("/pkg").join(name))
    }

    /// Every source tree this OS has mounted as a package.
    pub fn all() -> Vec<Source> {
        let Ok(entries) = std::fs::read_dir("/pkg") else { return Vec::new() };
        let mut names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
        names.sort();
        names.iter().filter_map(|name| Source::open(name).ok().flatten()).collect()
    }

    fn at(name: &str, dir: &Path) -> Result<Option<Source>, String> {
        let file = dir.join("source.json");
        let Ok(text) = std::fs::read(&file) else { return Ok(None) };
        let bad = |what: &str| format!("'{}': {what}", file.display());
        let json: serde_json::Value = serde_json::from_slice(&text).map_err(|e| bad(&e.to_string()))?;
        if json["format"] != "chronolog-nix-source/v1" {
            return Err(bad("not a source tree this nix reads"));
        }
        let nar_hash = json["narHash"].as_str().ok_or_else(|| bad("no narHash"))?;
        let nar_hash = Hash::parse_sri(nar_hash, XpSettings::default()).map_err(|e| bad(&e.to_string()))?;
        let store_name = json["name"].as_str().unwrap_or("source");
        let store_path = store_path(&nar_hash, store_name).map_err(|e| bad(&e))?;
        Ok(Some(Source {
            name: name.to_owned(),
            reference: name.to_owned(),
            is_package: true,
            nar_hash,
            store_path,
            rev: json["rev"].as_str().map(str::to_owned),
            last_modified: json["lastModified"].as_u64().unwrap_or(0),
            tree: Arc::new(LazyTree { dir: dir.to_owned(), tree: OnceLock::new() }),
        }))
    }

    /// The flake in the directory `dir` of the drive, as its files are now.
    pub fn drive(reference: &str, dir: &str) -> Result<Source, String> {
        let tree: Arc<dyn SourceAccessor> = Arc::new(DriveTree { root: dir.to_owned() });
        let hashed = brix_store::nar::hash_path(
            &*tree,
            &CanonPath::root(),
            ContentAddressMethod::NixArchive.ingestion_method(),
            HashAlgo::Sha256,
            &mut |_: &CanonPath| Ok(true),
        );
        let nar_hash = hashed.map_err(|e| format!("hashing '{dir}': {e}"))?.0;
        Ok(Source {
            name: String::new(),
            reference: reference.to_owned(),
            is_package: false,
            store_path: store_path(&nar_hash, "source")?,
            nar_hash,
            rev: None,
            last_modified: 0,
            tree,
        })
    }

    pub fn mount_point(&self) -> CanonPath {
        CanonPath::new(StoreDir::default().display(&self.store_path)).expect("a store path is absolute")
    }

    /// The attributes `fetchTree` gives for it, as a locked input has them.
    pub fn attrs(&self) -> BTreeMap<String, FetchAttr> {
        let mut attrs = BTreeMap::new();
        attrs.insert("narHash".into(), FetchAttr::String(self.nar_hash.to_string(HashFormat::Sri, true)));
        attrs.insert("lastModified".into(), FetchAttr::Int(self.last_modified));
        attrs.insert(
            "lastModifiedDate".into(),
            FetchAttr::String(brix_flake::lockfile::format_last_modified_date(self.last_modified)),
        );
        if let Some(rev) = &self.rev {
            attrs.insert("rev".into(), FetchAttr::String(rev.clone()));
            attrs.insert("shortRev".into(), FetchAttr::String(rev.chars().take(7).collect()));
        }
        attrs
    }
}

/// A packed tree whose index is read when evaluation first looks into it.
pub struct LazyTree {
    dir: PathBuf,
    tree: OnceLock<Result<PackedTree, String>>,
}

impl LazyTree {
    pub fn get(&self) -> Result<&PackedTree, AccessorError> {
        self.tree.get_or_init(|| PackedTree::open(&self.dir)).as_ref().map_err(|e| AccessorError::Io(e.as_str().into()))
    }
}

impl SourceAccessor for LazyTree {
    fn maybe_lstat(&self, path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        self.get()?.maybe_lstat(path)
    }
    fn read_dir(&self, path: &CanonPath) -> Result<DirEntries, AccessorError> {
        self.get()?.read_dir(path)
    }
    fn read_file(&self, path: &CanonPath) -> Result<Vec<u8>, AccessorError> {
        self.get()?.read_file(path)
    }
    fn read_link(&self, path: &CanonPath) -> Result<BString, AccessorError> {
        self.get()?.read_link(path)
    }
    fn precomputed_nar_hash(&self, path: &CanonPath) -> Option<(Hash, u64)> {
        self.get().ok()?.precomputed_nar_hash(path)
    }
}

/// A directory of the drive as a source tree of its own, without the repository's `.git`. What is
/// read from it is covered by its hash, so it is not noted.
struct DriveTree {
    root: String,
}

impl DriveTree {
    fn at(&self, path: &CanonPath) -> CanonPath {
        CanonPath::new([self.root.as_bytes(), path.abs()].concat()).expect("both parts are absolute paths")
    }
}

impl SourceAccessor for DriveTree {
    fn maybe_lstat(&self, path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        if path.components().next().is_some_and(|c| c == ".git") {
            return Ok(None);
        }
        Files::stat(&self.at(path))
    }
    fn read_dir(&self, path: &CanonPath) -> Result<DirEntries, AccessorError> {
        let mut entries = Files::dir(&self.at(path))?;
        if path.is_root() {
            entries.remove(BStr::new(".git"));
        }
        Ok(entries)
    }
    fn read_file(&self, path: &CanonPath) -> Result<Vec<u8>, AccessorError> {
        Files::file(&self.at(path))
    }
    fn read_link(&self, path: &CanonPath) -> Result<BString, AccessorError> {
        Files::link(&self.at(path))
    }
}

/// The sandbox's files at their own paths: the drive (`/mnt`), the packages (`/pkg`) and `/tmp`.
pub struct Files;

fn io_error(path: &CanonPath, e: std::io::Error) -> AccessorError {
    match e.kind() {
        std::io::ErrorKind::NotFound => AccessorError::NotFound(path.abs().into()),
        _ => AccessorError::Io(format!("reading '{}': {e}", path.abs()).into()),
    }
}

fn real(path: &CanonPath) -> Result<&Path, AccessorError> {
    path.to_str().map(Path::new).ok_or_else(|| AccessorError::NonUtf8(path.abs().into()))
}

impl Files {
    fn stat(path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        match std::fs::symlink_metadata(real(path)?) {
            Ok(m) => {
                let kind = m.file_type();
                let file_type = if kind.is_dir() {
                    FileType::Directory
                } else if kind.is_symlink() {
                    FileType::Symlink
                } else if kind.is_file() {
                    FileType::Regular
                } else {
                    FileType::Unknown
                };
                // Preview 1 has no mode bits: a file on the drive counts as not executable, here
                // and in the hash of a tree that holds it.
                Ok(Some(Stat { file_type, size: kind.is_file().then(|| m.len()), executable: false }))
            }
            Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Ok(None),
            Err(e) => Err(io_error(path, e)),
        }
    }
    fn dir(path: &CanonPath) -> Result<DirEntries, AccessorError> {
        let mut out = DirEntries::new();
        for entry in std::fs::read_dir(real(path)?).map_err(|e| io_error(path, e))? {
            let name = entry.map_err(|e| io_error(path, e))?.file_name();
            let name = name.to_str().ok_or_else(|| AccessorError::NonUtf8(path.abs().into()))?;
            out.insert(BString::from(name), None);
        }
        Ok(out)
    }
    fn file(path: &CanonPath) -> Result<Vec<u8>, AccessorError> {
        std::fs::read(real(path)?).map_err(|e| io_error(path, e))
    }
    fn link(path: &CanonPath) -> Result<BString, AccessorError> {
        let target = std::fs::read_link(real(path)?).map_err(|e| io_error(path, e))?;
        Ok(BString::from(target.to_str().ok_or_else(|| AccessorError::NonUtf8(path.abs().into()))?))
    }
}

fn stat_text(stat: &Option<Stat>) -> &'static str {
    match stat.as_ref().map(|s| s.file_type) {
        None => "missing",
        Some(FileType::Regular) => "file",
        Some(FileType::Directory) => "directory",
        Some(FileType::Symlink) => "symlink",
        Some(_) => "other",
    }
}

fn dir_text(entries: &DirEntries) -> Vec<u8> {
    entries.keys().flat_map(|name| name.iter().copied().chain([0])).collect()
}

/// The digest of what the drive answers now to a question an evaluation asked it (`memo::note`).
pub fn ask(kind: &str, path: &CanonPath) -> Option<String> {
    Some(crate::memo::digest(&match kind {
        "stat" => stat_text(&Files::stat(path).ok()?).into(),
        "dir" => dir_text(&Files::dir(path).ok()?),
        "file" => Files::file(path).ok()?,
        "link" => Files::link(path).ok()?.into(),
        _ => return None,
    }))
}

impl SourceAccessor for Files {
    fn maybe_lstat(&self, path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        let stat = Files::stat(path)?;
        crate::memo::note("stat", path, stat_text(&stat).as_bytes());
        Ok(stat)
    }
    fn read_dir(&self, path: &CanonPath) -> Result<DirEntries, AccessorError> {
        let entries = Files::dir(path)?;
        crate::memo::note("dir", path, &dir_text(&entries));
        Ok(entries)
    }
    fn read_file(&self, path: &CanonPath) -> Result<Vec<u8>, AccessorError> {
        let contents = Files::file(path)?;
        crate::memo::note("file", path, &contents);
        Ok(contents)
    }
    fn read_link(&self, path: &CanonPath) -> Result<BString, AccessorError> {
        let target = Files::link(path)?;
        crate::memo::note("link", path, &target);
        Ok(target)
    }
    fn display_prefix(&self) -> &BStr {
        BStr::new("")
    }
}


pub struct SandboxHost {
    root: Arc<dyn SourceAccessor>,
    /// Known sources, for a locked input with the same NAR hash.
    sources: OnceLock<Vec<Source>>,
    pure: bool,
}

impl SandboxHost {
    pub fn new(pure: bool) -> SandboxHost {
        let root: Arc<dyn SourceAccessor> = if pure { Arc::new(MemoryAccessor::new()) } else { Arc::new(Files) };
        SandboxHost { root, sources: OnceLock::new(), pure }
    }

    pub fn know(&self, sources: &[Source]) {
        let _ = self.sources.set(sources.iter().filter(|s| s.is_package).cloned().collect());
    }

    fn sources(&self) -> &[Source] {
        self.sources.get().map_or(&[], Vec::as_slice)
    }
}

fn describe(attrs: &BTreeMap<String, FetchAttr>) -> String {
    let text = |name: &str| match attrs.get(name) {
        Some(FetchAttr::String(s)) => Some(s.as_str()),
        _ => None,
    };
    match (text("type"), text("owner"), text("repo"), text("url")) {
        (Some(kind), Some(owner), Some(repo), _) => match text("rev") {
            Some(rev) => format!("{kind}:{owner}/{repo}/{rev}"),
            None => format!("{kind}:{owner}/{repo}"),
        },
        (_, _, _, Some(url)) => url.to_owned(),
        _ => attrs.keys().cloned().collect::<Vec<_>>().join(", "),
    }
}

impl Host for SandboxHost {
    fn root_accessor(&self) -> Arc<dyn SourceAccessor> {
        self.root.clone()
    }

    fn allowed_paths(&self) -> Vec<CanonPath> {
        if self.pure { Vec::new() } else { vec![CanonPath::root()] }
    }

    /// Only a tree this OS has mounted: one with the NAR hash the request is locked to.
    fn fetch_tree(&self, request: &FetchRequest) -> Result<FetchedTree, FetchError> {
        let wanted = match request.attrs.get("narHash") {
            Some(FetchAttr::String(hash)) => {
                Some(Hash::parse_any(hash, None, XpSettings::default()).map_err(|e| FetchError::new(e.to_string()))?)
            }
            _ => None,
        };
        let known = self.sources();
        // The packages are listed only for a tree that is not one of those the command named.
        let others = if known.iter().any(|s| Some(&s.nar_hash) == wanted.as_ref()) { Vec::new() } else { Source::all() };
        if let Some(source) = known.iter().chain(&others).find(|s| Some(&s.nar_hash) == wanted.as_ref()) {
            return Ok(FetchedTree {
                accessor: source.tree.clone(),
                store_path: source.store_path.clone(),
                attrs: source.attrs(),
                locked_attrs: request.attrs.clone(),
                locked_url: describe(&request.attrs),
                display_prefix: Some(source.mount_point().abs().to_string()),
            });
        }
        let have: Vec<&str> = others.iter().map(|s| s.name.as_str()).collect();
        Err(FetchError::new(format!(
            "'{}' is not a source tree this OS has mounted (it has: {}). This nix downloads nothing during evaluation: \
             mount the tree as a package (packages/nix-eval/source-tree.mjs) or lock the input to one of these",
            describe(&request.attrs),
            if have.is_empty() { "none".to_owned() } else { have.join(", ") },
        )))
    }

    fn fetch_file(&self, url: &str, _name: &str) -> Result<FetchedFile, String> {
        Err(format!(
            "'{url}' cannot be downloaded during evaluation in this OS: use pkgs.fetchurl with a hash (the builder \
             fetches it), or save the file on the drive with curl and read it from there"
        ))
    }

    fn build(
        &self,
        requests: &[brix_eval::BuildRequest],
        _view: &dyn brix_eval::EvalStoreView,
    ) -> Result<Vec<StorePath>, String> {
        Err(format!(
            "'{}' would have to be built to go on evaluating (import from derivation), which this nix does not do",
            requests.first().map(|r| StoreDir::default().display(&r.drv_path)).unwrap_or_default(),
        ))
    }
}
