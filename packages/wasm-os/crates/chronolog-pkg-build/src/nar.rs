//! The hashes Nix names files by: of a file's bytes, or of its Nix archive.

use sha2::{digest::DynDigest, Digest, Sha256, Sha512};
use std::fs;
use std::path::Path;

fn hasher(algo: &str) -> Result<Box<dyn DynDigest>, String> {
    match algo {
        "sha1" => Ok(Box::new(sha1::Sha1::new())),
        "sha256" => Ok(Box::new(Sha256::new())),
        "sha512" => Ok(Box::new(Sha512::new())),
        _ => Err(format!("hashes with {algo} are not known here")),
    }
}

fn string(h: &mut dyn DynDigest, bytes: &[u8]) {
    h.update(&(bytes.len() as u64).to_le_bytes());
    h.update(bytes);
    h.update(&[0; 7][..(8 - bytes.len() % 8) % 8]);
}

fn strings(h: &mut dyn DynDigest, values: &[&str]) {
    values.iter().for_each(|value| string(h, value.as_bytes()));
}

fn node(h: &mut dyn DynDigest, path: &Path, executable: &dyn Fn(&Path, &[u8]) -> bool) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let kind = fs::symlink_metadata(path).map_err(fail)?.file_type();
    strings(h, &["(", "type"]);
    if kind.is_symlink() {
        let target = fs::read_link(path).map_err(fail)?;
        strings(h, &["symlink", "target", &target.to_string_lossy()]);
    } else if kind.is_dir() {
        strings(h, &["directory"]);
        let mut names = fs::read_dir(path).map_err(fail)?.map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned())).collect::<Result<Vec<_>, _>>().map_err(fail)?;
        names.sort();
        for name in names {
            strings(h, &["entry", "(", "name", &name, "node"]);
            node(h, &path.join(&name), executable)?;
            strings(h, &[")"]);
        }
    } else {
        let bytes = fs::read(path).map_err(fail)?;
        strings(h, &["regular"]);
        if executable(path, &bytes) {
            strings(h, &["executable", ""]);
        }
        strings(h, &["contents"]);
        string(h, &bytes);
    }
    strings(h, &[")"]);
    Ok(())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The SHA-256 of a text, in hexadecimal.
pub fn text_hash(text: &str) -> String {
    hex(&Sha256::digest(text))
}

/// The hash of what is at `path`, in hexadecimal: of a file's bytes, or with `archive` of its Nix archive.
pub fn hash(path: &Path, algo: &str, archive: bool, executable: &dyn Fn(&Path, &[u8]) -> bool) -> Result<String, String> {
    let mut h = hasher(algo)?;
    if archive {
        strings(&mut *h, &["nix-archive-1"]);
        node(&mut *h, path, executable)?;
    } else {
        h.update(&fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?);
    }
    Ok(hex(&h.finalize()))
}

/// `sha256-<base64>` as an algorithm and hexadecimal digits.
pub fn from_sri(sri: &str) -> Result<(String, String), String> {
    let (algo, digits) = sri.split_once('-').ok_or_else(|| format!("'{sri}' is not a hash"))?;
    Ok((algo.to_owned(), hex(&chronolog_proc_sdk::b64_decode(digits)?)))
}

/// Makes at `to` what a Nix archive holds.
pub fn unpack(archive: &[u8], to: &Path) -> Result<(), String> {
    let mut reader = Reader(archive);
    reader.expect("nix-archive-1")?;
    reader.node(to, 0)?;
    if reader.0.is_empty() { Ok(()) } else { Err("it goes on after its end".into()) }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8], String> {
        if len > self.0.len() {
            return Err("it ends too early".into());
        }
        let (taken, rest) = self.0.split_at(len);
        self.0 = rest;
        Ok(taken)
    }

    fn string(&mut self) -> Result<&'a [u8], String> {
        let len = u64::from_le_bytes(self.take(8)?.try_into().unwrap());
        let len = usize::try_from(len).map_err(|_| "a length in it is too large")?;
        let value = self.take(len)?;
        self.take((8 - len % 8) % 8)?;
        Ok(value)
    }

    fn text(&mut self) -> Result<&'a str, String> {
        std::str::from_utf8(self.string()?).map_err(|_| "a name in it is not UTF-8".into())
    }

    fn expect(&mut self, wanted: &str) -> Result<(), String> {
        if self.string()? == wanted.as_bytes() { Ok(()) } else { Err(format!("it has no '{wanted}' where one belongs")) }
    }

    fn node(&mut self, to: &Path, depth: usize) -> Result<(), String> {
        let fail = |e: std::io::Error| format!("{}: {e}", to.display());
        if depth > 128 {
            return Err("its directories go too deep".into());
        }
        self.expect("(")?;
        self.expect("type")?;
        match self.text()? {
            "symlink" => {
                self.expect("target")?;
                crate::os::symlink(self.text()?, to)?;
                self.expect(")")
            }
            "regular" => {
                let mut part = self.text()?;
                let executable = part == "executable";
                if executable {
                    self.expect("")?;
                    part = self.text()?;
                }
                if part != "contents" {
                    return Err("a file in it has no contents".into());
                }
                fs::write(to, self.string()?).map_err(fail)?;
                if executable {
                    crate::os::make_executable(to)?;
                }
                self.expect(")")
            }
            "directory" => {
                fs::create_dir(to).map_err(fail)?;
                loop {
                    match self.text()? {
                        ")" => return Ok(()),
                        "entry" => {}
                        _ => return Err("a directory in it is not one".into()),
                    }
                    self.expect("(")?;
                    self.expect("name")?;
                    let name = self.text()?;
                    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\0']) {
                        return Err(format!("it names a file '{name}'"));
                    }
                    self.expect("node")?;
                    self.node(&to.join(name), depth + 1)?;
                    self.expect(")")?;
                }
            }
            _ => Err("it holds something that is no file".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_as_nix_does() {
        let dir = std::env::temp_dir().join(format!("pkg-build-nar-{}", std::process::id()));
        fs::create_dir_all(dir.join("d")).unwrap();
        fs::write(dir.join("d/run"), "#!/bin/sh\n").unwrap();
        fs::write(dir.join("a"), "hello\n").unwrap();
        // `nix hash path --base16` of the same tree, with d/run executable
        let script = |_: &Path, bytes: &[u8]| bytes.starts_with(b"#!");
        let hashes = [hash(&dir, "sha256", true, &script), hash(&dir.join("a"), "sha256", false, &script)];
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(hashes[0].as_deref(), Ok("90fe1d09abc849f40877afc883be6f11942709b0e8028718f5aae9b92b890552"));
        assert_eq!(hashes[1].as_deref(), Ok("5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"));
        assert_eq!(from_sri("sha256-WJG1tSLV3whtD/CxEPvZ0hu0/HFjrzTQgoai6Eb2vgM=").unwrap().1, "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03");
    }

    fn archive(entry: &str) -> Vec<u8> {
        let mut out = Vec::new();
        for value in ["nix-archive-1", "(", "type", "directory", "entry", "(", "name", entry, "node", "(", "type", "regular", "executable", "", "contents", "#!/bin/sh\n", ")", ")", ")"] {
            out.extend((value.len() as u64).to_le_bytes());
            out.extend(value.as_bytes());
            out.extend(&[0; 7][..(8 - value.len() % 8) % 8]);
        }
        out
    }

    #[test]
    fn unpacks_an_archive_and_no_name_that_leaves_it() {
        let dir = std::env::temp_dir().join(format!("pkg-build-unpack-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let good = archive("run");
        let made = unpack(&good, &dir.join("good"));
        let sum = hash(&dir.join("good"), "sha256", true, &|path, _| crate::os::is_executable(path));
        let bad: Vec<_> = [archive("../run"), archive(".."), good[..good.len() - 1].to_vec(), [&good[..], b"x"].concat()].iter().enumerate()
            .map(|(i, bytes)| unpack(bytes, &dir.join(i.to_string())).is_err()).collect();
        let outside = dir.join("run").exists();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(made, Ok(()));
        assert_eq!(sum.unwrap(), hex(&Sha256::digest(&good)));
        assert_eq!((bad, outside), (vec![true; 4], false));
    }
}
