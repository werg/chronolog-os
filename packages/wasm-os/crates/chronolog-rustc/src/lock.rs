//! `Cargo.lock`: the version and the checksum of every package that a workspace was built with. A build here resolves
//! only what it needs itself, so what the lock says of other targets, features and members is kept as it stands.

use crate::toml::{self, SemVer, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

pub const CRATES_IO: &str = "registry+https://github.com/rust-lang/crates.io-index";

/// A package as the lock tells it from others. One without a source is of the workspace, or named by its path.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Key {
    pub name: String,
    pub version: String,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Entry {
    pub checksum: Option<String>,
    pub dependencies: BTreeSet<Key>,
}

#[derive(Debug)]
pub struct Lock {
    path: PathBuf,
    format: i64,
    pub packages: BTreeMap<Key, Entry>,
    /// As it is in the file.
    written: BTreeMap<Key, Entry>,
    /// What the file has that is not kept here, so that the file cannot be written anew.
    foreign: Option<String>,
    exists: bool,
}

impl Lock {
    pub fn open(path: &Path) -> Result<Lock, String> {
        let mut lock = Lock { path: path.to_path_buf(), format: 4, packages: BTreeMap::new(), written: BTreeMap::new(), foreign: None, exists: false };
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(lock),
            Err(e) => return Err(format!("error: failed to read `{}`: {e}", path.display())),
        };
        let bad = |why: &str| format!("error: failed to parse lock file at `{}`: {why}", path.display());
        let doc = toml::parse(&text).map_err(|e| bad(&e))?;
        lock.exists = true;
        // (the first two formats name none)
        lock.format = match doc.get("version") { None => 1, Some(Value::Int(n)) => *n, Some(_) => return Err(bad("its version is no number")) };
        if !(1..=4).contains(&lock.format) { return Err(bad(&format!("version {} is not known here", lock.format))); }
        lock.foreign = doc.keys().find(|key| !matches!(key.as_str(), "version" | "package")).cloned();

        let mut listed: Vec<(Key, Option<String>, Vec<&str>)> = Vec::new();
        for package in doc.get("package").and_then(Value::as_array).unwrap_or(&[]) {
            let text = |key: &str| package.get(key).and_then(Value::as_str).map(str::to_string);
            let key = Key { name: text("name").ok_or_else(|| bad("a package has no name"))?, version: text("version").ok_or_else(|| bad("a package has no version"))?, source: text("source") };
            let dependencies = package.get("dependencies").and_then(Value::as_array).unwrap_or(&[]).iter().filter_map(Value::as_str).collect();
            listed.push((key, text("checksum"), dependencies));
        }
        for (key, checksum, dependencies) in &listed {
            let mut entry = Entry { checksum: checksum.clone(), dependencies: BTreeSet::new() };
            for dependency in dependencies {
                // `name`, `name version` or `name version (source)`, as much as it takes to tell them apart
                let mut words = dependency.splitn(3, ' ');
                let (name, version, source) = (words.next().unwrap_or(""), words.next(), words.next());
                let mut found = listed.iter().map(|(key, ..)| key).filter(|key| key.name == name && version.is_none_or(|version| key.version == version)
                    && source.is_none_or(|source| key.source.as_deref() == Some(source.trim_matches(['(', ')']))));
                match (found.next(), found.next()) {
                    (Some(key), None) => { entry.dependencies.insert(key.clone()); }
                    (None, _) => return Err(bad(&format!("`{}` depends on `{dependency}`, which is not there", key.name))),
                    _ => return Err(bad(&format!("`{}` depends on `{dependency}`, which could be several packages", key.name))),
                }
            }
            if lock.packages.insert(key.clone(), entry).is_some() { return Err(bad(&format!("`{} {}` is there twice", key.name, key.version))); }
        }
        lock.written = lock.packages.clone();
        Ok(lock)
    }

    /// The locked version of `name` from crates.io that `requirement` allows: the one that `parent` was built with,
    /// else the newest.
    pub fn find(&self, parent: &Key, name: &str, requirement: &str) -> Option<&Key> {
        let fits = |key: &&Key| key.name == name && key.source.as_deref().is_some_and(is_crates_io)
            && SemVer::parse(&key.version).is_some_and(|version| toml::semver_matches(requirement, version));
        let newest = |a: &&Key, b: &&Key| SemVer::parse(&a.version).cmp(&SemVer::parse(&b.version));
        self.packages.get(parent).and_then(|entry| entry.dependencies.iter().filter(fits).max_by(newest))
            .or_else(|| self.packages.keys().filter(fits).max_by(newest))
    }

    /// Records a package with what it was built with. `names` are all the names in its manifest's dependencies, where
    /// that may have changed since: a locked dependency that is not among them is dropped.
    pub fn update(&mut self, key: &Key, checksum: Option<String>, dependencies: &BTreeSet<Key>, names: Option<&[String]>) {
        if key.source.is_none() {
            // Its version was changed: it is the same package
            let before = self.packages.keys().find(|k| k.name == key.name && k.source.is_none() && k.version != key.version).cloned();
            if let Some(before) = before.filter(|_| !self.packages.contains_key(key)) {
                let entry = self.packages.remove(&before).unwrap_or_default();
                self.packages.insert(key.clone(), entry);
                for entry in self.packages.values_mut() {
                    if entry.dependencies.remove(&before) { entry.dependencies.insert(key.clone()); }
                }
            }
        }
        let entry = self.packages.entry(key.clone()).or_default();
        if entry.checksum.is_none() { entry.checksum = checksum; }
        if let Some(names) = names {
            entry.dependencies.retain(|old| match names.iter().filter(|name| **name == old.name).count() {
                0 => false,
                // Another version took its place
                1 => !dependencies.iter().any(|new| new.name == old.name && new != old),
                _ => true,
            });
        }
        entry.dependencies.extend(dependencies.iter().cloned());
    }

    pub fn checksum(&self, key: &Key) -> Option<&str> { self.packages.get(key)?.checksum.as_deref() }

    /// Writes the file where it says something else now. With `locked` that is an error instead.
    pub fn save(&mut self, locked: bool) -> Result<(), String> {
        self.drop_unused();
        if self.exists && self.packages == self.written { return Ok(()); }
        if locked { return Err(self.needs_update()); }
        if let Some(key) = &self.foreign {
            return Err(format!("error: `{}` has to be updated, and its `{key}` cannot be kept here", self.path.display()));
        }
        // (older formats are written as the newest that says the same)
        self.format = self.format.max(3);
        std::fs::write(&self.path, self.text()).map_err(|e| format!("error: failed to write `{}`: {e}", self.path.display()))?;
        (self.exists, self.written) = (true, self.packages.clone());
        Ok(())
    }

    pub fn needs_update(&self) -> String {
        format!("error: the lock file {} needs to be updated but --locked was passed to prevent this", self.path.display())
    }

    /// What no package of the workspace leads to any more goes.
    fn drop_unused(&mut self) {
        let mut next: Vec<Key> = self.packages.keys().filter(|key| key.source.is_none()).cloned().collect();
        let mut used = BTreeSet::new();
        while let Some(key) = next.pop() {
            if let Some(entry) = self.packages.get(&key) { if !used.contains(&key) { next.extend(entry.dependencies.iter().cloned()); } }
            used.insert(key);
        }
        self.packages.retain(|key, _| used.contains(key));
    }

    fn text(&self) -> String {
        let mut out = format!("# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = {}\n", self.format);
        for (key, entry) in &self.packages {
            out.push_str(&format!("\n[[package]]\nname = \"{}\"\nversion = \"{}\"\n", key.name, key.version));
            if let Some(source) = &key.source { out.push_str(&format!("source = \"{source}\"\n")); }
            if let Some(checksum) = &entry.checksum { out.push_str(&format!("checksum = \"{checksum}\"\n")); }
            if entry.dependencies.is_empty() { continue; }
            out.push_str("dependencies = [\n");
            for dependency in &entry.dependencies { out.push_str(&format!(" \"{}\",\n", self.short(dependency))); }
            out.push_str("]\n");
        }
        out
    }

    fn short(&self, key: &Key) -> String {
        let same = |version: bool| self.packages.keys().filter(|k| k.name == key.name && (!version || k.version == key.version)).count();
        match (same(false), same(true), &key.source) {
            (1, ..) => key.name.clone(),
            (_, 2.., Some(source)) => format!("{} {} ({source})", key.name, key.version),
            _ => format!("{} {}", key.name, key.version),
        }
    }
}

fn is_crates_io(source: &str) -> bool { source == CRATES_IO || source == "sparse+https://index.crates.io/" }

#[cfg(test)]
mod tests {
    use super::*;

    const SUM: &str = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4";

    fn file(tag: &str, text: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("chronolog-lock-{tag}-{}.lock", std::process::id()));
        std::fs::write(&path, text).unwrap();
        path
    }

    fn package(name: &str, version: &str, rest: &str) -> String {
        format!("\n[[package]]\nname = \"{name}\"\nversion = \"{version}\"\n{rest}")
    }

    fn of(name: &str, version: &str) -> Key { Key { name: name.into(), version: version.into(), source: Some(CRATES_IO.into()) } }
    fn own(name: &str, version: &str) -> Key { Key { source: None, ..of(name, version) } }

    /// As Cargo writes it: `app` needs two versions of `bits`, and `win` only where this does not build.
    fn sample() -> String {
        let crates = format!("source = \"{CRATES_IO}\"\nchecksum = \"{SUM}\"\n");
        ["# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n".to_string(),
            package("app", "0.1.0", "dependencies = [\n \"bits 1.3.2\",\n \"other\",\n \"win\",\n]\n"), package("bits", "1.3.2", &crates), package("bits", "2.4.0", &crates),
            package("other", "1.0.0", &format!("{crates}dependencies = [\n \"bits 2.4.0\",\n]\n")), package("win", "0.5.0", &crates)].concat()
    }

    #[test]
    fn a_lock_that_says_the_same_is_left_and_serves_the_versions_it_names() {
        let path = file("same", &sample());
        let mut lock = Lock::open(&path).unwrap();
        assert_eq!(lock.text(), sample());
        assert_eq!(lock.find(&own("app", "0.1.0"), "bits", ">=1"), Some(&of("bits", "1.3.2")));
        assert_eq!(lock.find(&of("other", "1.0.0"), "bits", ">=1"), Some(&of("bits", "2.4.0")));
        assert_eq!(lock.find(&own("new", "0.1.0"), "bits", ">=1"), Some(&of("bits", "2.4.0")));
        assert_eq!(lock.find(&own("app", "0.1.0"), "bits", "3"), None);
        // A build here needs no `win`, and that changes nothing
        let names = ["bits", "other", "win"].map(String::from);
        lock.update(&own("app", "0.1.0"), None, &BTreeSet::from([of("bits", "1.3.2"), of("other", "1.0.0")]), Some(&names));
        lock.update(&of("other", "1.0.0"), Some("x".into()), &BTreeSet::new(), None);
        lock.save(true).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), sample());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn what_changed_is_written_and_refused_where_the_lock_is_to_stay() {
        let path = file("changed", &sample());
        let mut lock = Lock::open(&path).unwrap();
        // `other` and `win` are gone from the manifest, and with them the second `bits`
        lock.update(&own("app", "0.2.0"), None, &BTreeSet::from([of("bits", "1.3.3")]), Some(&["bits".to_string()]));
        lock.update(&of("bits", "1.3.3"), Some(SUM.into()), &BTreeSet::new(), None);
        assert!(lock.save(true).unwrap_err().contains("--locked"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), sample());
        lock.save(false).unwrap();
        let again = Lock::open(&path).unwrap();
        assert_eq!(again.packages.keys().collect::<Vec<_>>(), [&own("app", "0.2.0"), &of("bits", "1.3.3")]);
        assert_eq!(again.checksum(&of("bits", "1.3.3")), Some(SUM));
        std::fs::remove_file(&path).unwrap();
        // There is none: with --locked that is an error, also where nothing is needed
        assert!(Lock::open(&path).unwrap().save(true).is_err());
    }

    #[test]
    fn a_damaged_lock_is_an_error_and_what_is_not_understood_is_not_lost() {
        for (tag, text) in [("gone", package("a", "1.0.0", "dependencies = [\n \"b\",\n]\n")), ("twice", package("a", "1.0.0", "").repeat(2)), ("new", "version = 9\n".to_string())] {
            let path = file(tag, &text);
            assert!(Lock::open(&path).is_err(), "{tag}");
            let _ = std::fs::remove_file(&path);
        }
        let path = file("foreign", &format!("{}\n[[patch.unused]]\nname = \"p\"\nversion = \"1.0.0\"\n", sample()));
        let mut lock = Lock::open(&path).unwrap();
        lock.save(true).unwrap();
        lock.update(&own("app", "0.2.0"), None, &BTreeSet::new(), None);
        assert!(lock.save(false).unwrap_err().contains("`patch`"));
        let _ = std::fs::remove_file(&path);
    }
}
