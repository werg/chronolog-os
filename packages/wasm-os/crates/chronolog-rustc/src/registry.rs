//! Crates of crates.io: which versions there are, and their archives, each checked against its SHA-256 before it is unpacked.
//!
//! `$CARGO_HOME/registry` has them as Cargo does: `index/<name>.ndjson`, `cache/<name>-<version>.crate` and `src/<name>-<version>/`.

use crate::os;
use crate::toml::{self, SemVer};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

type Fetch = Box<dyn Fn(&str, &Path) -> Result<(), String>>;

pub struct Registry {
    home: PathBuf,
    offline: bool,
    fetch: Fetch,
}

/// A crate that is unpacked: its folder, and the checksum of its archive where that is known.
pub struct Unpacked {
    pub dir: PathBuf,
    pub checksum: Option<String>,
}

impl Registry {
    pub fn new(offline: bool) -> Registry {
        let home = std::env::var("CARGO_HOME").map_or_else(|_| PathBuf::from("/mnt/.cargo"), PathBuf::from);
        let offline = offline || std::env::var("CARGO_NET_OFFLINE").is_ok_and(|v| v == "true" || v == "1");
        Registry { home, offline, fetch: Box::new(download) }
    }

    fn at(&self, folder: &str) -> PathBuf { self.home.join("registry").join(folder) }

    /// The version to use where none is locked: the newest that is here already, else the newest of the index.
    pub fn choose(&self, name: &str, requirement: &str) -> Result<String, String> {
        check_name(name)?;
        if let Some((_, version)) = self.unpacked(name).into_iter().filter(|(version, _)| toml::semver_matches(requirement, *version)).max() { return Ok(version); }
        let exact = requirement.trim().trim_start_matches(['^', '~', '=']).trim();
        self.index(name)?.lines().filter(|line| !line.contains("\"yanked\":true"))
            .filter_map(|line| { let version = field(line, "vers")?; Some((SemVer::parse(version)?, version)) })
            // One like 2.0.0-rc.1 is only for who asks for it
            .filter(|(version, text)| (!text.contains('-') || *text == exact) && toml::semver_matches(requirement, *version))
            .max().map(|(_, version)| version.to_string())
            .ok_or_else(|| format!("error: no version of `{name}` in the crates.io index matches `{requirement}`"))
    }

    /// The crate, unpacked. `locked` is the checksum that the lock has for it. One that somebody unpacked here without
    /// its archive is used as it is, like Cargo does.
    pub fn get(&self, name: &str, version: &str, locked: Option<&str>) -> Result<Unpacked, String> {
        check_name(name)?;
        if version.is_empty() || version.contains("..") || !version.bytes().all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b)) {
            return Err(format!("error: `{version}` is no version of `{name}`"));
        }
        let id = format!("{name}-{version}");
        let archive = self.at("cache").join(format!("{id}.crate"));
        let told = |path: &Path, e: std::io::Error| format!("error: {}: {e}", path.display());
        if let Some((_, dir)) = self.folders().into_iter().find(|(folder, _)| *folder == id) {
            let checksum = std::fs::read(&archive).ok().map(|bytes| sha256(&bytes));
            if let (Some(locked), Some(found)) = (locked, &checksum) {
                if locked != found { return Err(mismatch(&id, locked, found, &archive)); }
            }
            return Ok(Unpacked { dir, checksum });
        }
        let expected = match locked {
            Some(checksum) => checksum.to_string(),
            None => self.index(name)?.lines().find(|line| field(line, "vers") == Some(version)).and_then(|line| field(line, "cksum")).map(str::to_string)
                .ok_or_else(|| format!("error: crates.io has no version {version} of `{name}`"))?,
        };
        let right = |path: &Path| std::fs::read(path).is_ok_and(|bytes| sha256(&bytes) == expected);
        if !right(&archive) {
            if self.offline { return Err(format!("error: `{name} {version}` is not in `{}`, and --offline was given", self.at("cache").display())); }
            std::fs::create_dir_all(self.at("cache")).map_err(|e| told(&archive, e))?;
            eprintln!(" Downloading {name} v{version}");
            // It has its name once it is known to be right
            let part = self.at("cache").join(format!("{id}.part"));
            (self.fetch)(&format!("https://static.crates.io/crates/{name}/{}.crate", id.replace('+', "%2B")), &part)?;
            let found = sha256(&std::fs::read(&part).map_err(|e| told(&part, e))?);
            if found != expected {
                let _ = std::fs::remove_file(&part);
                return Err(mismatch(&id, &expected, &found, &archive));
            }
            std::fs::rename(&part, &archive).map_err(|e| told(&archive, e))?;
        }

        // Unpacked beside its place, so that a crate that is there is whole, and no archive writes into another's folder
        let (src, beside) = (self.at("src"), self.at("unpacking").join(&id));
        let _ = std::fs::remove_dir_all(&beside);
        std::fs::create_dir_all(&beside).and_then(|()| std::fs::create_dir_all(&src)).map_err(|e| told(&beside, e))?;
        let line = ["tar", "-xzf", &archive.to_string_lossy(), "-C", &beside.to_string_lossy()].map(String::from);
        let status = os::run(tar(), &line, &self.home.to_string_lossy())?;
        let dir = src.join(&id);
        // (what an unpacking that did not end left there)
        let _ = std::fs::remove_dir_all(&dir);
        let done = if status != 0 { Err(format!("error: failed to unpack `{}`: tar ended with {status}", archive.display())) }
            else { std::fs::rename(beside.join(&id), &dir).map_err(|e| told(&dir, e)) };
        let _ = std::fs::remove_dir_all(&beside);
        done.map(|()| Unpacked { dir, checksum: Some(expected) })
    }

    /// The folders with a crate, by name: those of `src`, and those of an index's own folder there.
    fn folders(&self) -> Vec<(String, PathBuf)> {
        let list = |dir: &Path| -> Vec<PathBuf> { std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path()).filter(|path| path.is_dir()).collect() };
        let is_crate = |dir: &PathBuf| dir.join("Cargo.toml").exists() || dir.join("src/lib.rs").exists();
        let (mut crates, others): (Vec<PathBuf>, Vec<PathBuf>) = list(&self.at("src")).into_iter().partition(is_crate);
        for other in others { crates.extend(list(&other).into_iter().filter(is_crate)); }
        crates.into_iter().filter_map(|dir| Some((dir.file_name()?.to_str()?.to_string(), dir))).collect()
    }

    /// The versions of a crate that are unpacked here.
    fn unpacked(&self, name: &str) -> Vec<(SemVer, String)> {
        self.folders().into_iter().filter_map(|(folder, _)| {
            let version = folder.strip_prefix(name)?.strip_prefix('-')?;
            Some((SemVer::parse(version)?, version.to_string()))
        }).collect()
    }

    /// The index's lines on a crate, one for each version.
    fn index(&self, name: &str) -> Result<String, String> {
        let file = self.at("index").join(format!("{name}.ndjson"));
        if !self.offline {
            std::fs::create_dir_all(self.at("index")).map_err(|e| format!("error: {}: {e}", file.display()))?;
            let lower = name.to_ascii_lowercase();
            let folder = match lower.len() { 1 => "1".to_string(), 2 => "2".to_string(), 3 => format!("3/{}", &lower[..1]), _ => format!("{}/{}", &lower[..2], &lower[2..4]) };
            (self.fetch)(&format!("https://index.crates.io/{folder}/{lower}"), &file)?;
        }
        std::fs::read_to_string(&file).map_err(|e| match self.offline {
            true => format!("error: no version of `{name}` is known in `{}`, and --offline was given", self.home.join("registry").display()),
            false => format!("error: {}: {e}", file.display()),
        })
    }
}

/// Names go into paths and addresses.
fn check_name(name: &str) -> Result<(), String> {
    if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') { return Ok(()); }
    Err(format!("error: `{name}` is no name of a crate"))
}

fn sha256(bytes: &[u8]) -> String { Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect() }

fn mismatch(id: &str, expected: &str, found: &str, archive: &Path) -> String {
    format!("error: checksum for `{id}` is not what it should be\n  expected {expected}\n  found    {found}\n  in `{}`", archive.display())
}

/// A text of a line of the index. Its keys are written without spaces, and these values have nothing to escape.
fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let mark = format!("\"{key}\":\"");
    let rest = &line[line.find(&mark)? + mark.len()..];
    Some(&rest[..rest.find('"')?])
}

fn download(url: &str, to: &Path) -> Result<(), String> {
    let curl = ["/pkg/chronolog-tools", "/pkg/curl"].into_iter().find(|path| Path::new(path).exists()).unwrap_or("curl");
    let line = ["curl", "-fsSL", "-o", &to.to_string_lossy(), url].map(String::from);
    let status = os::run(curl, &line, &os::current_dir().to_string_lossy())?;
    if status == 0 { Ok(()) } else { Err(format!("error: failed to download `{url}` (curl ended with {status})")) }
}

fn tar() -> &'static str { ["/bin/tar", "/pkg/tar"].into_iter().find(|path| Path::new(path).exists()).unwrap_or("tar") }

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    pub const ITOA: &[u8] = include_bytes!("../../../../../tests/fixtures/itoa-1.0.19.crate");
    pub const ITOA_SUM: &str = "3bd1574e617a9a6c1f8f8181bd7e841e1f20e4277607ef28945765188d6284d4";

    /// A registry that serves `itoa`, and the addresses it was asked for.
    pub fn registry(tag: &str, offline: bool, archive: &'static [u8]) -> (Registry, Rc<RefCell<Vec<String>>>) {
        let home = std::env::temp_dir().join(format!("chronolog-registry-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let asked = Rc::new(RefCell::new(Vec::new()));
        let seen = asked.clone();
        let fetch = Box::new(move |url: &str, to: &Path| {
            seen.borrow_mut().push(url.to_string());
            let line = |version: &str, sum: &str, yanked: bool| format!("{{\"name\":\"itoa\",\"vers\":\"{version}\",\"deps\":[],\"cksum\":\"{sum}\",\"features\":{{}},\"yanked\":{yanked}}}\n");
            let body = match url {
                "https://index.crates.io/it/oa/itoa" => [line("1.0.18", "0", false), line("1.0.19", ITOA_SUM, false), line("1.0.20", "0", true), line("2.0.0-rc.1", "0", false)].concat().into_bytes(),
                "https://static.crates.io/crates/itoa/itoa-1.0.19.crate" => archive.to_vec(),
                other => return Err(format!("no {other}")),
            };
            std::fs::write(to, body).map_err(|e| e.to_string())
        });
        (Registry { home, offline, fetch }, asked)
    }

    fn end(registry: Registry) { let _ = std::fs::remove_dir_all(&registry.home); }

    #[test]
    fn a_crate_is_unpacked_once_its_checksum_is_right() {
        let (mut registry, asked) = registry("right", false, ITOA);
        assert_eq!(registry.choose("itoa", "1").unwrap(), "1.0.19");
        let got = registry.get("itoa", "1.0.19", None).unwrap();
        assert!(got.dir.join("src/lib.rs").exists());
        assert_eq!(got.checksum.as_deref(), Some(ITOA_SUM));
        let count = asked.borrow().len();
        // From here on it takes no network, and the lock's checksum is checked against the archive that is here
        registry.offline = true;
        assert_eq!(registry.choose("itoa", "^1.0").unwrap(), "1.0.19");
        assert!(registry.get("itoa", "1.0.19", Some(ITOA_SUM)).is_ok());
        assert!(registry.get("itoa", "1.0.19", Some(&"0".repeat(64))).is_err_and(|e| e.contains("checksum")));
        std::fs::remove_dir_all(&got.dir).unwrap();
        assert!(registry.get("itoa", "1.0.19", Some(ITOA_SUM)).unwrap().dir.join("Cargo.toml").exists());
        assert!(registry.get("itoa", "1.0.18", Some("0")).is_err_and(|e| e.contains("--offline")));
        assert!(registry.choose("serde", "1").is_err_and(|e| e.contains("--offline")));
        assert_eq!(asked.borrow().len(), count);
        end(registry);
    }

    #[test]
    fn another_archive_is_refused_and_leaves_nothing() {
        let (registry, _) = registry("wrong", false, b"another archive");
        for locked in [None, Some(ITOA_SUM)] {
            assert!(registry.get("itoa", "1.0.19", locked).is_err_and(|e| e.contains("checksum") && e.contains(ITOA_SUM)));
        }
        assert!(registry.folders().is_empty());
        assert_eq!(std::fs::read_dir(registry.at("cache")).unwrap().count(), 0);
        for (name, version) in [("../itoa", "1.0.0"), ("itoa", "1/../.."), ("itoa", "..")] { assert!(registry.get(name, version, None).is_err()); }
        end(registry);
    }
}
