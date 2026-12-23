// SPDX-License-Identifier: LGPL-2.1-or-later
//! A source tree (nixpkgs, or any other) as a mounted package serves it: an index of names and
//! sizes, and the files' contents in blocks, of which an evaluation reads only those it needs.
//! `source-tree.mjs` writes the format; every multi-byte number is little-endian.
//!
//! ```text
//! source.json    what the tree is: name, narHash, store path, revision, lastModified
//! lib/index      "CNIXSRC2", then u32 counts [dirs, entries, files, blocks, names bytes, blocks in lib,
//!                parts of area 0, parts of area 1], then
//!                dirs:    [first entry, entry count]             in walk order; 0 is the root
//!                entries: [name offset, name length, kind, ref]  sorted by name (bytes) in a dir
//!                files:   [block, offset in it, size]
//!                blocks:  [position, stored length, size]
//!                names:   the names and symlink targets
//! lib/narhashes  per dir: 32 bytes SHA-256 of its NAR, u64 NAR size
//! lib/data       the first blocks one after another: each some files' contents, deflated together
//! data/<a>/p<i>  the other blocks, cut into parts of PART_BYTES: part i of area a. Area 0 has the
//!                *.nix files; a position counts through its parts, then those of area 1
//! data/<a>/<l>.<i>  parts i << l up to (i + 1) << l of area a, one after another (l > 0)
//! ```
//!
//! A run starts again whenever it reads a package file its device has not loaded. What lies under
//! `lib` is loaded together, once; a file elsewhere alone. So `lib` has what most evaluations read,
//! and an evaluation that needs a part it has not read takes twice as many around it as the time
//! before: it starts again with the logarithm of the parts it needs. Every size of `data` is made of
//! the same chunks, so a device fetches and keeps each once.

use brix_store::{AccessorError, CanonPath, DirEntries, FileType, Hash, HashAlgo, SourceAccessor, Stat};
use bstr::BString;
use std::collections::HashMap;
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const MAGIC: &[u8; 8] = b"CNIXSRC2";
const HEADER: usize = 8 + 8 * 4;
const PART_BYTES: u64 = 512 * 1024;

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

/// Blocks kept in memory (64 KiB each): evaluation goes back and forth between them.
const KEPT: usize = 48;

/// The parts of one area outside `lib`.
struct Area {
    parts: u32,
    /// What was opened of it: the file, its first part, and one past its last.
    open: Vec<(File, u32, u32)>,
}

impl Area {
    /// The open file with `part`, and its first part.
    fn with(&mut self, dir: &std::path::Path, part: u32) -> std::io::Result<(&mut File, u32)> {
        if !self.open.iter().any(|(_, first, end)| (*first..*end).contains(&part)) {
            // Up to the level whose one file is the whole area.
            let level = (self.open.len() as u32).min(self.parts.next_power_of_two().trailing_zeros());
            let open = |level: u32| {
                let name = if level == 0 { format!("p{part}") } else { format!("{level}.{}", part >> level) };
                File::open(dir.join(name)).map(|file| (file, level))
            };
            // A tree not stored in an OS (`putSourceTree`) has the parts alone.
            let (file, level) = open(level).or_else(|e| if e.kind() == ErrorKind::NotFound { open(0) } else { Err(e) })?;
            let i = part >> level;
            self.open.push((file, i << level, (i + 1) << level));
        }
        let (file, first, _) = self.open.iter_mut().rev().find(|(_, first, end)| (*first..*end).contains(&part)).expect("opened above");
        Ok((file, *first))
    }
}

pub struct PackedTree {
    root: PathBuf,
    index: Vec<u8>,
    dirs: usize,
    entries: usize,
    files: usize,
    blocks: usize,
    names: usize,
    end: usize,
    /// The blocks below this number are in `lib`.
    hot: u32,
    lib: Mutex<Option<File>>,
    nar_hashes: Mutex<Option<Arc<Vec<u8>>>>,
    /// The blocks last used, by number, with when.
    kept: Mutex<HashMap<u32, (u64, Arc<Vec<u8>>)>>,
    areas: Mutex<[Area; 2]>,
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
        let (dirs, entries, files, blocks, names) = (count(0), count(1), count(2), count(3), count(4));
        let hot = count(5) as u32;
        let areas = [6, 7].map(|i| Area { parts: count(i) as u32, open: Vec::new() });
        let (d, e) = (HEADER, HEADER + dirs * 8);
        let f = e + entries * 16;
        let b = f + files * 12;
        let n = b + blocks * 12;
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
            blocks: b,
            names: n,
            end,
            hot,
            lib: Mutex::new(None),
            nar_hashes: Mutex::new(None),
            kept: Mutex::new(HashMap::new()),
            areas: Mutex::new(areas),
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

    /// The contents of block `number`.
    fn block(&self, number: u32) -> Result<Arc<Vec<u8>>, AccessorError> {
        let now = self.clock.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let mut kept = self.kept.lock().expect("one thread");
        if let Some((used, block)) = kept.get_mut(&number) {
            *used = now;
            return Ok(block.clone());
        }
        let damaged = || AccessorError::Io(format!("the source tree at '{}' is damaged (block {number})", self.root.display()).into());
        let [at, stored, size] = self.record::<3>(self.blocks, self.names, number).ok_or_else(damaged)?;
        let mut deflated = vec![0; stored as usize];
        if number < self.hot {
            let path = self.root.join("lib/data");
            let mut lib = self.lib.lock().expect("one thread");
            if lib.is_none() {
                *lib = Some(File::open(&path).map_err(|e| io(&path, e))?);
            }
            let file = lib.as_mut().expect("opened above");
            file.seek(SeekFrom::Start(at as u64)).and_then(|_| file.read_exact(&mut deflated)).map_err(|e| io(&path, e))?;
        } else {
            self.parts(at as u64, &mut deflated)?;
        }
        let mut out = Vec::with_capacity(size as usize);
        flate2::read::DeflateDecoder::new(&deflated[..]).take(size as u64 + 1).read_to_end(&mut out).map_err(|_| damaged())?;
        if out.len() != size as usize {
            return Err(damaged());
        }
        if kept.len() >= KEPT {
            if let Some(&oldest) = kept.iter().min_by_key(|(_, (used, _))| *used).map(|(n, _)| n) {
                kept.remove(&oldest);
            }
        }
        let block = Arc::new(out);
        kept.insert(number, (now, block.clone()));
        Ok(block)
    }

    fn contents(&self, file: u32) -> Result<Vec<u8>, AccessorError> {
        let damaged = || AccessorError::Io(format!("the source tree at '{}' is damaged (file {file})", self.root.display()).into());
        let [number, offset, size] = self.record::<3>(self.files, self.blocks, file).ok_or_else(damaged)?;
        let block = self.block(number)?;
        Ok(block.get(offset as usize..offset as usize + size as usize).ok_or_else(damaged)?.to_vec())
    }

    /// Reads from position `at` of the parts outside `lib`: `out` lies in one, or goes on in the next.
    fn parts(&self, at: u64, mut out: &mut [u8]) -> Result<(), AccessorError> {
        let mut areas = self.areas.lock().expect("one thread");
        let (mut part, mut offset) = ((at / PART_BYTES) as u32, at % PART_BYTES);
        let mut area = 0;
        if part >= areas[0].parts {
            part -= areas[0].parts;
            area = 1;
        }
        let dir = self.root.join("data").join(area.to_string());
        while !out.is_empty() {
            let (now, rest) = out.split_at_mut(out.len().min((PART_BYTES - offset) as usize));
            let read = areas[area].with(&dir, part).and_then(|(file, first)| {
                file.seek(SeekFrom::Start((part - first) as u64 * PART_BYTES + offset))?;
                file.read_exact(now)
            });
            read.map_err(|e| io(&dir, e))?;
            out = rest;
            part += 1;
            offset = 0;
        }
        Ok(())
    }

    fn missing(&self, path: &CanonPath) -> AccessorError {
        AccessorError::NotFound(self.show_path(path))
    }
}

impl SourceAccessor for PackedTree {
    fn maybe_lstat(&self, path: &CanonPath) -> Result<Option<Stat>, AccessorError> {
        let Some(entry) = self.find(path) else { return Ok(None) };
        let size = match entry.kind {
            Kind::File | Kind::Executable => self.record::<3>(self.files, self.blocks, entry.at).map(|r| r[2] as u64),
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
