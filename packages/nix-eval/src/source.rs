// SPDX-License-Identifier: LGPL-2.1-or-later
//! A source tree (nixpkgs, or any other) as a mounted package serves it: an index of names and
//! sizes, and the files' contents in some hundred data files, of which an evaluation reads only
//! those it needs. `source-tree.mjs` writes the format; every multi-byte number is little-endian.
//!
//! ```text
//! source.json    what the tree is: name, narHash, store path, revision, lastModified
//! lib/index      "CNIXSRC1", then u32 counts [dirs, entries, files, names bytes, hot data files], then
//!                dirs:    [first entry, entry count]             in walk order; 0 is the root
//!                entries: [name offset, name length, kind, ref]  sorted by name (bytes) in a dir
//!                files:   [data file, offset, stored length, size]
//!                names:   the names and symlink targets
//! lib/narhashes  per dir: 32 bytes SHA-256 of its NAR, u64 NAR size
//! lib/data/<n>   files' contents one after another, each deflated unless stored length == size
//! data/<n>       the same, from the number of hot data files on
//! ```
//!
//! A run starts again whenever it reads a package file its device has not loaded. What lies under
//! `lib` is loaded together, once; a file elsewhere alone. So `lib` has what most evaluations read,
//! and an evaluation starts again only for each data file of rare things it needs.

use brix_store::{AccessorError, CanonPath, DirEntries, FileType, Hash, HashAlgo, SourceAccessor, Stat};
use bstr::BString;
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const MAGIC: &[u8; 8] = b"CNIXSRC1";
const HEADER: usize = 8 + 5 * 4;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    File,
    Executable,
    Symlink,
    Dir,
}

struct Entry {
    kind: Kind,
    /// The dir or file's number; a symlink target's offset in the names.
    at: u32,
    /// A symlink target's length.
    len: u32,
}

/// Data files kept in memory (512 KiB each): evaluation goes back and forth between them.
const KEPT: usize = 48;

pub struct PackedTree {
    root: PathBuf,
    index: Vec<u8>,
    dirs: usize,
    entries: usize,
    files: usize,
    names: usize,
    end: usize,
    /// The data files below this number are in `lib`.
    hot: u32,
    nar_hashes: Mutex<Option<Arc<Vec<u8>>>>,
    data: Mutex<HashMap<u32, (u64, Arc<Vec<u8>>)>>,
    clock: std::sync::atomic::AtomicU64,
}

fn io(path: &std::path::Path, e: std::io::Error) -> AccessorError {
    AccessorError::Io(format!("reading '{}': {e}", path.display()).into())
}

impl PackedTree {
    pub fn open(root: impl Into<PathBuf>) -> Result<PackedTree, String> {
        let root = root.into();
        let path = root.join("lib/index");
        let index = std::fs::read(&path).map_err(|e| format!("reading '{}': {e}", path.display()))?;
        PackedTree::from_index(root, index)
    }

    pub fn from_index(root: PathBuf, index: Vec<u8>) -> Result<PackedTree, String> {
        let bad = || format!("'{}' is not a source tree's index", root.join("lib/index").display());
        if index.len() < HEADER || &index[..8] != MAGIC {
            return Err(bad());
        }
        let count = |i: usize| u32::from_le_bytes(index[8 + i * 4..12 + i * 4].try_into().expect("four bytes")) as usize;
        let (dirs, entries, files, names) = (count(0), count(1), count(2), count(3));
        let hot = count(4) as u32;
        let (d, e) = (HEADER, HEADER + dirs * 8);
        let f = e + entries * 16;
        let n = f + files * 16;
        if dirs == 0 || n.checked_add(names) != Some(index.len()) {
            return Err(bad());
        }
        let end = index.len();
        Ok(PackedTree {
            root,
            index,
            dirs: d,
            entries: e,
            files: f,
            names: n,
            end,
            hot,
            nar_hashes: Mutex::new(None),
            data: Mutex::new(HashMap::new()),
            clock: Default::default(),
        })
    }

    fn word(&self, at: usize) -> Option<u32> {
        Some(u32::from_le_bytes(self.index.get(at..at + 4)?.try_into().ok()?))
    }

    fn name(&self, offset: u32, len: u32) -> Option<&[u8]> {
        self.index[self.names..self.end].get(offset as usize..(offset as usize).checked_add(len as usize)?)
    }

    /// Record `i` of a table of `width` words that ends at `end`.
    fn record<const W: usize>(&self, table: usize, end: usize, i: u32) -> Option<[u32; W]> {
        let at = table.checked_add((i as usize).checked_mul(W * 4)?)?;
        if at + W * 4 > end {
            return None;
        }
        let mut out = [0; W];
        for (k, word) in out.iter_mut().enumerate() {
            *word = self.word(at + k * 4)?;
        }
        Some(out)
    }

    fn entry(&self, i: u32) -> Option<(&[u8], Entry)> {
        let [offset, len, kind, at] = self.record::<4>(self.entries, self.files, i)?;
        let kind_len = kind >> 8;
        let kind = match kind & 0xff {
            0 => Kind::File,
            1 => Kind::Executable,
            2 => Kind::Symlink,
            3 => Kind::Dir,
            _ => return None,
        };
        Some((self.name(offset, len)?, Entry { kind, at, len: kind_len }))
    }

    fn in_dir(&self, dir: u32, name: &[u8]) -> Option<Entry> {
        let [first, count] = self.record::<2>(self.dirs, self.entries, dir)?;
        let (mut low, mut high) = (first, first.checked_add(count)?);
        while low < high {
            let mid = low + (high - low) / 2;
            let (at, entry) = self.entry(mid)?;
            match at.cmp(name) {
                std::cmp::Ordering::Equal => return Some(entry),
                std::cmp::Ordering::Less => low = mid + 1,
                std::cmp::Ordering::Greater => high = mid,
            }
        }
        None
    }

    fn find(&self, path: &CanonPath) -> Option<Entry> {
        let mut at = Entry { kind: Kind::Dir, at: 0, len: 0 };
        for part in path.components() {
            if at.kind != Kind::Dir {
                return None;
            }
            at = self.in_dir(at.at, part.as_ref())?;
        }
        Some(at)
    }

    fn data(&self, number: u32) -> Result<Arc<Vec<u8>>, AccessorError> {
        let now = self.clock.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut kept = self.data.lock().expect("one thread");
        if let Some((used, data)) = kept.get_mut(&number) {
            *used = now;
            return Ok(data.clone());
        }
        let dir = if number < self.hot { "lib/data" } else { "data" };
        let path = self.root.join(dir).join(number.to_string());
        let data = Arc::new(std::fs::read(&path).map_err(|e| io(&path, e))?);
        if kept.len() >= KEPT {
            if let Some(&oldest) = kept.iter().min_by_key(|(_, (used, _))| *used).map(|(n, _)| n) {
                kept.remove(&oldest);
            }
        }
        kept.insert(number, (now, data.clone()));
        Ok(data)
    }

    fn contents(&self, file: u32) -> Result<Vec<u8>, AccessorError> {
        let damaged = || AccessorError::Io(format!("the source tree at '{}' is damaged (file {file})", self.root.display()).into());
        let [number, offset, stored, size] = self.record::<4>(self.files, self.names, file).ok_or_else(damaged)?;
        let data = self.data(number)?;
        let raw = data.get(offset as usize..offset as usize + stored as usize).ok_or_else(damaged)?;
        if stored == size {
            return Ok(raw.to_vec());
        }
        let mut out = Vec::with_capacity(size as usize);
        flate2::read::DeflateDecoder::new(raw).take(size as u64 + 1).read_to_end(&mut out).map_err(|_| damaged())?;
        if out.len() != size as usize {
            return Err(damaged());
        }
        Ok(out)
    }

    fn missing(&self, path: &CanonPath) -> AccessorError {
        AccessorError::NotFound(self.show_path(path))
    }
}

impl SourceAccessor for PackedTree {
    fn maybe_lstat(&self, path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        let Some(entry) = self.find(path) else { return Ok(None) };
        let size = match entry.kind {
            Kind::File | Kind::Executable => self.record::<4>(self.files, self.names, entry.at).map(|r| r[3] as u64),
            _ => None,
        };
        Ok(Some(Stat {
            file_type: match entry.kind {
                Kind::File | Kind::Executable => FileType::Regular,
                Kind::Symlink => FileType::Symlink,
                Kind::Dir => FileType::Directory,
            },
            size,
            executable: entry.kind == Kind::Executable,
        }))
    }

    fn read_dir(&self, path: &CanonPath) -> Result<DirEntries, AccessorError> {
        let entry = self.find(path).ok_or_else(|| self.missing(path))?;
        match entry.kind {
            Kind::Dir => {}
            Kind::Symlink => return Err(AccessorError::IsASymlink(self.show_path(path))),
            _ => return Err(AccessorError::NotADirectory(self.show_path(path))),
        }
        let [first, count] = self.record::<2>(self.dirs, self.entries, entry.at).ok_or_else(|| self.missing(path))?;
        Ok((first..first.saturating_add(count))
            .map_while(|i| self.entry(i))
            .map(|(name, entry)| {
                let kind = match entry.kind {
                    Kind::File | Kind::Executable => FileType::Regular,
                    Kind::Symlink => FileType::Symlink,
                    Kind::Dir => FileType::Directory,
                };
                (BString::from(name), Some(kind))
            })
            .collect())
    }

    fn read_file(&self, path: &CanonPath) -> Result<Vec<u8>, AccessorError> {
        let entry = self.find(path).ok_or_else(|| self.missing(path))?;
        match entry.kind {
            Kind::File | Kind::Executable => {
                crate::trace_read(path);
                self.contents(entry.at)
            }
            Kind::Symlink => Err(AccessorError::IsASymlink(self.show_path(path))),
            Kind::Dir => Err(AccessorError::NotARegularFile(self.show_path(path))),
        }
    }

    fn read_link(&self, path: &CanonPath) -> Result<BString, AccessorError> {
        let entry = self.find(path).ok_or_else(|| self.missing(path))?;
        match entry.kind {
            Kind::Symlink => self.name(entry.at, entry.len).map(BString::from).ok_or_else(|| self.missing(path)),
            _ => Err(AccessorError::NotASymlink(self.show_path(path))),
        }
    }

    fn precomputed_nar_hash(&self, path: &CanonPath) -> Option<(Hash, u64)> {
        let entry = self.find(path)?;
        if entry.kind != Kind::Dir {
            return None;
        }
        let mut hashes = self.nar_hashes.lock().expect("one thread");
        if hashes.is_none() {
            *hashes = Some(Arc::new(std::fs::read(self.root.join("lib/narhashes")).ok()?));
        }
        let at = entry.at as usize * 40;
        let record = hashes.as_ref()?.get(at..at + 40)?;
        let hash = Hash::from_bytes(HashAlgo::Sha256, &record[..32]);
        Some((hash, u64::from_le_bytes(record[32..].try_into().ok()?)))
    }
}
