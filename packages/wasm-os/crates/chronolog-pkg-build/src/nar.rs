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

/// Takes the bytes of an archive one after another.
type Sink<'a> = dyn FnMut(&[u8]) -> std::io::Result<()> + 'a;

fn string(to: &mut Sink, bytes: &[u8]) -> std::io::Result<()> {
    to(&(bytes.len() as u64).to_le_bytes())?;
    to(bytes)?;
    to(&[0; 7][..(8 - bytes.len() % 8) % 8])
}

fn strings(to: &mut Sink, values: &[&str]) -> std::io::Result<()> {
    values.iter().try_for_each(|value| string(to, value.as_bytes()))
}

fn node(to: &mut Sink, path: &Path, executable: &dyn Fn(&Path, &[u8]) -> bool) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let kind = fs::symlink_metadata(path).map_err(fail)?.file_type();
    strings(to, &["(", "type"]).map_err(fail)?;
    if kind.is_symlink() {
        let target = fs::read_link(path).map_err(fail)?;
        strings(to, &["symlink", "target", &target.to_string_lossy()]).map_err(fail)?;
    } else if kind.is_dir() {
        strings(to, &["directory"]).map_err(fail)?;
        let mut names = fs::read_dir(path).map_err(fail)?.map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned())).collect::<Result<Vec<_>, _>>().map_err(fail)?;
        names.sort();
        for name in names {
            strings(to, &["entry", "(", "name", &name, "node"]).map_err(fail)?;
            node(to, &path.join(&name), executable)?;
            strings(to, &[")"]).map_err(fail)?;
        }
    } else {
        let bytes = fs::read(path).map_err(fail)?;
        strings(to, &["regular"]).map_err(fail)?;
        if executable(path, &bytes) {
            strings(to, &["executable", ""]).map_err(fail)?;
        }
        strings(to, &["contents"]).map_err(fail)?;
        string(to, &bytes).map_err(fail)?;
    }
    strings(to, &[")"]).map_err(fail)?;
    Ok(())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A SHA-256 as Nix writes it in its own 32 digits.
pub fn base32(hash: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdfghijklmnpqrsvwxyz";
    let at = |i: usize| u16::from(hash.get(i).copied().unwrap_or(0));
    (0..52).rev().map(|n| {
        let (byte, bit) = (n * 5 / 8, n * 5 % 8);
        char::from(DIGITS[usize::from((at(byte) | at(byte + 1) << 8) >> bit) & 31])
    }).collect()
}

/// The SHA-256 of a text, in hexadecimal.
pub fn text_hash(text: &str) -> String {
    hex(&Sha256::digest(text))
}

/// The Nix archive of what is at `path`.
pub fn pack(path: &Path, to: &mut Sink, executable: &dyn Fn(&Path, &[u8]) -> bool) -> Result<(), String> {
    strings(to, &["nix-archive-1"]).map_err(|e| e.to_string())?;
    node(to, path, executable)
}

/// The hash of what is at `path`, in hexadecimal: of a file's bytes, or with `archive` of its Nix archive.
pub fn hash(path: &Path, algo: &str, archive: bool, executable: &dyn Fn(&Path, &[u8]) -> bool) -> Result<String, String> {
    let mut h = hasher(algo)?;
    if archive {
        pack(path, &mut |bytes| { h.update(bytes); Ok(()) }, executable)?;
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

/// Makes at `to` what a Nix archive holds. Every file is as old as every other, as in Nix's store: no
/// rule of a makefile then takes one of them for out of date.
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
                crate::os::make_old(to).map_err(fail)?;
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
        let mut again = Vec::new();
        let packed = pack(&dir.join("good"), &mut |bytes| { again.extend_from_slice(bytes); Ok(()) }, &|path, _| crate::os::is_executable(path));
        let bad: Vec<_> = [archive("../run"), archive(".."), good[..good.len() - 1].to_vec(), [&good[..], b"x"].concat()].iter().enumerate()
            .map(|(i, bytes)| unpack(bytes, &dir.join(i.to_string())).is_err()).collect();
        let outside = dir.join("run").exists();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((made, packed), (Ok(()), Ok(())));
        assert!(again == good, "the archive of what an archive holds is the same archive");
        assert_eq!(sum.unwrap(), hex(&Sha256::digest(&good)));
        assert_eq!((bad, outside), (vec![true; 4], false));
    }
}
