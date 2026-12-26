//! What of a derivation's outputs becomes packages of this OS: its programs as commands with the data
//! files they read, and what other programs are built with, its headers and libraries.
//! `<keep>/package` holds `bin/<command>`, `share/…`, `dev/{include,lib,share}/…` and `package.json`, and in
//! `libraries/<name>/` what `dev` has, of each library that a program with this one needs too.

use crate::aterm::Derivation;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

pub const FORMAT: &str = "chronolog-pkg-build/v1";
/// Documentation and what a desktop reads.
const NOT_DATA: &[&str] = &[
    "aclocal", "appdata", "applications", "bash-completion", "cmake", "doc", "emacs", "fish", "gtk-doc", "icons", "info", "licenses", "locale", "man",
    "metainfo", "mime", "nvim", "pixmaps", "pkgconfig", "vim", "zsh",
];

/// The directories that a build with this library looks in, and what of `share` belongs to them.
const FOR_BUILDS: &[&str] = &["include", "lib", "share/aclocal", "share/cmake", "share/pkgconfig"];

fn told(path: &Path) -> impl Fn(std::io::Error) -> String + '_ {
    move |e| format!("{}: {e}", path.display())
}

/// The names in a directory in order; none for a directory that is not there.
fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

fn is_command_name(name: &str) -> bool {
    name.len() <= 64 && !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
}

/// A path of the store's own names: `/nix/store/<32>-<name>`.
fn store_path_at(bytes: &[u8]) -> Option<&str> {
    const START: &[u8] = b"/nix/store/";
    let rest = bytes.strip_prefix(START)?;
    if rest.len() < 34 || rest[32] != b'-' || !rest[..32].iter().all(u8::is_ascii_alphanumeric) {
        return None;
    }
    let len = 33 + rest[33..].iter().take_while(|c| c.is_ascii_alphanumeric() || b"+._?=-".contains(c)).count();
    std::str::from_utf8(&bytes[..START.len() + len]).ok()
}

/// Puts in a program's texts, at the same length, the place its data will have (`prefix`, for the
/// `share/<dir>` it carries) and `/bin/<name>` for a program of a store path.
fn settle_paths(bytes: &mut [u8], own: &BTreeSet<&str>, carried: &BTreeSet<String>, prefix: &str) {
    let mut at = 0;
    while let Some(found) = bytes[at..].windows(11).position(|w| w == b"/nix/store/") {
        at += found;
        let Some(path) = store_path_at(&bytes[at..]).map(str::to_owned) else {
            at += 11;
            continue;
        };
        let rest = &bytes[at + path.len()..];
        let word = |start: &str, ends: fn(u8) -> bool| {
            let name = rest.strip_prefix(start.as_bytes())?;
            let len = name.iter().position(|c| ends(*c))?;
            std::str::from_utf8(&name[..len]).ok().map(str::to_owned)
        };
        let command = word("/bin/", |c| c == 0).filter(|name| is_command_name(name));
        let data = word("/share/", |c| c == 0 || c == b'/').filter(|dir| carried.contains(dir));
        if let Some(name) = command {
            let len = path.len() + 5 + name.len();
            let place = if name == "bash" { "/bin/sh".to_owned() } else { format!("/bin/{name}") };
            bytes[at..at + len].copy_from_slice(format!("{}{place}", "/".repeat(len - place.len())).as_bytes());
        } else if data.is_some() && own.contains(path.as_str()) && prefix.len() <= path.len() {
            bytes[at..at + path.len()].copy_from_slice(format!("{prefix}{}", "/".repeat(path.len() - prefix.len())).as_bytes());
        }
        at += path.len();
    }
}

/// A text with `/usr` for each path of the store: that is where this OS shows the headers and libraries of
/// all its packages. Other bytes (an archive, a shared library) stay as they are.
fn for_usr(bytes: Vec<u8>) -> Vec<u8> {
    if bytes.contains(&0) || !bytes.windows(11).any(|w| w == b"/nix/store/") {
        return bytes;
    }
    let mut settled = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if let Some(path) = store_path_at(&bytes[at..]) {
            settled.extend(b"/usr");
            at += path.len();
        } else {
            settled.push(bytes[at]);
            at += 1;
        }
    }
    settled
}

/// Copies to `to` what other programs are built with, and names the files; none for outputs without a header,
/// a library or a word of one (`.pc`). libtool's own files are left out: they name places that are not there.
fn for_builds(outputs: &[&Path], to: &Path) -> Result<Vec<String>, String> {
    let mut found = BTreeMap::new();
    for output in outputs {
        for dir in FOR_BUILDS {
            let mut files = Vec::new();
            files_below(output, dir, &mut files);
            for file in files.into_iter().filter(|file| !file.ends_with(".la")) {
                found.entry(file).or_insert(*output);
            }
        }
    }
    let library = |file: &str| {
        let name = file.rsplit('/').next().unwrap_or(file);
        file.starts_with("include/") || name.ends_with(".a") || name.ends_with(".so") || name.ends_with(".pc")
    };
    if !found.keys().any(|file| library(file)) {
        return Ok(Vec::new());
    }
    for (file, output) in &found {
        let place = to.join(file);
        fs::create_dir_all(place.parent().unwrap_or(to)).map_err(told(&place))?;
        fs::write(&place, for_usr(fs::read(output.join(file)).map_err(told(&place))?)).map_err(told(&place))?;
    }
    Ok(found.into_keys().collect())
}

/// The libraries that whoever uses these outputs needs too, as nixpkgs propagates them, and theirs: each with
/// the files for builds, in `to/<name>`. `made_by` knows the derivation of an output.
fn needed<'d>(drv: &'d Derivation, made_by: &dyn Fn(&str) -> Option<&'d Derivation>, to: &Path) -> Result<Vec<Value>, String> {
    let (mut seen, mut next, mut libraries) = (vec![drv], vec![drv], BTreeMap::new());
    while let Some(drv) = next.pop() {
        for output in &drv.outputs {
            let list = fs::read_to_string(Path::new(&output.path).join("nix-support/propagated-build-inputs")).unwrap_or_default();
            for other in list.split_whitespace().filter_map(made_by) {
                if seen.iter().any(|one| std::ptr::eq(*one, other)) {
                    continue;
                }
                seen.push(other);
                next.push(other);
                let (pname, version, _) = described(other);
                if !is_command_name(&pname) || libraries.contains_key(&pname) {
                    continue;
                }
                let outputs: Vec<&Path> = other.outputs.iter().map(|o| Path::new(&o.path)).collect();
                let files = for_builds(&outputs, &to.join(&pname))?;
                if !files.is_empty() {
                    libraries.insert(pname, (version, files));
                }
            }
        }
    }
    Ok(libraries.into_iter().map(|(pname, (version, dev))| json!({ "pname": pname, "version": version, "dev": dev })).collect())
}

/// The files below `dir`, links followed.
fn files_below(dir: &Path, name: &str, out: &mut Vec<String>) {
    for entry in names(&dir.join(name)) {
        let path = format!("{name}/{entry}");
        match fs::metadata(dir.join(&path)) {
            Ok(meta) if meta.is_dir() => files_below(dir, &path, out),
            Ok(meta) if meta.is_file() => out.push(path),
            _ => {}
        }
    }
}

/// `pname`, `version` and the program a package is known by, from the derivation's attributes.
fn described(drv: &Derivation) -> (String, String, Option<String>) {
    let attrs: Map<String, Value> = drv.env.get("__json").and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default();
    let get = |key: &str| {
        let text = drv.env.get(key).cloned().or_else(|| attrs.get(key)?.as_str().map(str::to_owned))
            .or_else(|| attrs.get("env")?.get(key)?.as_str().map(str::to_owned));
        text.filter(|text| !text.is_empty())
    };
    let name = get("name").unwrap_or_default();
    let version_at = name.match_indices('-').find(|(i, _)| name[i + 1..].starts_with(|c: char| c.is_ascii_digit())).map(|(i, _)| i);
    (get("pname").unwrap_or_else(|| name[..version_at.unwrap_or(name.len())].to_owned()),
        get("version").unwrap_or_else(|| version_at.map_or("0", |i| &name[i + 1..]).to_owned()), get("NIX_MAIN_PROGRAM"))
}

/// Makes the package of `drv`, whose outputs are in place, in `to`. `made_by` knows the derivation of an output.
pub fn make<'d>(drv: &'d Derivation, made_by: &dyn Fn(&str) -> Option<&'d Derivation>, to: &Path) -> Result<Value, String> {
    let _ = fs::remove_dir_all(to);
    fs::create_dir_all(to.join("bin")).map_err(told(to))?;
    let outputs: Vec<&Path> = drv.outputs.iter().map(|o| Path::new(&o.path)).collect();
    let own: BTreeSet<&str> = drv.outputs.iter().map(|o| o.path.as_str()).collect();
    let (pname, version, main) = described(drv);

    let mut carried = BTreeSet::new();
    let mut data = Vec::new();
    for output in &outputs {
        for dir in names(&output.join("share")).into_iter().filter(|dir| !NOT_DATA.contains(&dir.as_str())) {
            let mut files = Vec::new();
            files_below(output, &format!("share/{dir}"), &mut files);
            for file in files {
                let place = to.join(&file);
                fs::create_dir_all(place.parent().unwrap_or(to)).map_err(told(&place))?;
                fs::copy(output.join(&file), &place).map_err(told(&place))?;
                data.push(file);
            }
            carried.insert(dir);
        }
    }
    let mut programs = BTreeMap::new();
    let mut left_out = Vec::new();
    for output in &outputs {
        for name in names(&output.join("bin")) {
            let bytes = fs::read(output.join("bin").join(&name)).unwrap_or_default();
            if !is_command_name(&name) {
                left_out.push(json!({ "name": name, "reason": "not a command name" }));
            } else if bytes.starts_with(b"\0asm") {
                programs.entry(name).or_insert(bytes);
            } else {
                left_out.push(json!({ "name": name, "reason": if bytes.starts_with(b"#!") { "script" } else { "not a WebAssembly program" } }));
            }
        }
    }
    let primary = [main.as_deref(), Some(&*pname)].into_iter().flatten().find(|name| programs.contains_key(*name)).map(str::to_owned)
        .or_else(|| programs.keys().next().cloned());
    let dev = for_builds(&outputs, &to.join("dev"))?;
    let libraries = if dev.is_empty() { Vec::new() } else { needed(drv, made_by, &to.join("libraries"))? };
    let primary = match primary {
        Some(name) => name,
        None if !dev.is_empty() && is_command_name(&pname) => pname.clone(),
        None => return Err(format!("{pname} has no program or library to install")),
    };
    let prefix = format!("/pkg/{primary}/lib");
    let mut commands: Vec<Value> = Vec::new();
    let mut known: BTreeMap<Vec<u8>, String> = BTreeMap::new();
    for (name, mut bytes) in programs {
        settle_paths(&mut bytes, &own, &carried, &prefix);
        if let Some(first) = known.get(&bytes) {
            commands.push(json!({ "name": name, "aliasOf": first }));
            continue;
        }
        fs::write(to.join("bin").join(&name), &bytes).map_err(told(to))?;
        commands.push(json!({ "name": name }));
        known.insert(bytes, name);
    }
    data.sort();
    data.dedup();
    let package = json!({ "format": FORMAT, "name": primary, "pname": pname, "version": version, "commands": commands, "data": data, "dev": dev, "libraries": libraries, "leftOut": left_out });
    fs::write(to.join("package.json"), package.to_string()).map_err(told(to))?;
    Ok(package)
}

/// Starts each program of a finished package with `--version`, then with `--help`. One that cannot
/// say anything of itself is no command to install. An exit status below 126 is the program's own
/// (some know neither word); from there on it did not start or was stopped, but for C's `exit(-1)`.
pub fn start_each(drv: &Derivation, package: &Value, run: &dyn Fn(&str, &str) -> Result<i32, String>) -> Result<(), String> {
    for name in package["commands"].as_array().into_iter().flatten().filter(|c| c["aliasOf"].is_null()).filter_map(|c| c["name"].as_str()) {
        let Some(program) = drv.outputs.iter().map(|o| format!("{}/bin/{name}", o.path)).find(|path| Path::new(path).exists()) else { continue };
        let mut status = 0;
        for flag in ["--version", "--help"] {
            status = run(&program, flag)?;
            if status < 126 || status == 255 {
                break;
            }
        }
        if (126..255).contains(&status) {
            return Err(format!("{name} was built, but it does not run (status {status})"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_commands_and_their_data_and_names_what_it_leaves_out() {
        let root = std::env::temp_dir().join(format!("pkg-build-package-{}", std::process::id()));
        // The program names its store path; the files lie at another place, which the test may write to
        let out = root.join("out");
        fs::create_dir_all(out.join("bin")).unwrap();
        fs::create_dir_all(out.join("share/fonts/a")).unwrap();
        fs::create_dir_all(out.join("share/man")).unwrap();
        fs::write(out.join("share/fonts/a/x"), "x").unwrap();
        fs::write(out.join("share/man/m"), "m").unwrap();
        fs::write(out.join("bin/show"), b"\0asm program").unwrap();
        fs::write(out.join("bin/alias"), b"\0asm program").unwrap();
        fs::write(out.join("bin/script"), "#!/bin/sh\n").unwrap();
        let text = format!(r#"Derive([("out","{}","","")],[],[],"","/bin/sh",[],[("name","show-2.0"),("pname","show"),("version","2.0")])"#, out.display());
        let drv = Derivation::parse(&text).unwrap();
        let made = make(&drv, &|_| None, &root.join("package")).unwrap();
        let program = fs::read(root.join("package/bin/alias")).unwrap();
        let start = |status: i32| start_each(&Derivation::parse(&text).unwrap(), &made, &|program, flag| {
            Ok(if program.ends_with("/bin/alias") && flag == "--version" { status } else { status + 2 })
        });
        let started = [start(0), start(1), start(134)];
        let font = fs::read(root.join("package/share/fonts/a/x")).unwrap();
        fs::remove_file(out.join("bin/show")).unwrap();
        fs::remove_file(out.join("bin/alias")).unwrap();
        let none = make(&drv, &|_| None, &root.join("package"));
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(made, json!({ "format": FORMAT, "name": "show", "pname": "show", "version": "2.0", "commands": [{ "name": "alias" }, { "name": "show", "aliasOf": "alias" }],
            "data": ["share/fonts/a/x"], "dev": [], "libraries": [], "leftOut": [{ "name": "script", "reason": "script" }] }));
        assert_eq!(started, [Ok(()), Ok(()), Err("alias was built, but it does not run (status 136)".to_owned())]);
        assert_eq!((program.as_slice(), font.as_slice()), (&b"\0asm program"[..], &b"x"[..]));
        assert_eq!(none.unwrap_err(), "show has no program or library to install");
    }

    #[test]
    fn a_library_is_a_package_for_builds_with_usr_for_the_store() {
        let root = std::env::temp_dir().join(format!("pkg-build-library-{}", std::process::id()));
        let (out, dev) = (root.join("out"), root.join("dev"));
        for dir in [out.join("lib/pkgconfig"), dev.join("include/z"), out.join("share/man"), dev.join("share/pkgconfig")] {
            fs::create_dir_all(dir).unwrap();
        }
        let store = "/nix/store/00000000000000000000000000000000-z-1.3";
        fs::write(out.join("lib/libz.a"), format!("!<arch>\n\0{store}")).unwrap();
        fs::write(out.join("lib/libz.la"), "libtool").unwrap();
        fs::write(out.join("lib/pkgconfig/z.pc"), format!("prefix={store}\nincludedir={store}-dev/include\nLibs: -L{store}/lib -lz\n")).unwrap();
        fs::write(dev.join("include/z/z.h"), "int z;").unwrap();
        fs::write(out.join("share/man/m"), "m").unwrap();
        let text = format!(r#"Derive([("dev","{}","",""),("out","{}","","")],[],[],"","/bin/sh",[],[("name","z-1.3")])"#, dev.display(), out.display());
        // It needs y, which needs x and it again; the list also names a path that nothing here made
        let place = |name: &str| root.join(name).display().to_string();
        let other = |name: &str| Derivation::parse(&format!(r#"Derive([("out","{}","","")],[],[],"","/bin/sh",[],[("name","{name}-1")])"#, place(name))).unwrap();
        for (of, needs) in [("dev", vec!["y", "gone"]), ("y", vec!["x", "dev"])] {
            fs::create_dir_all(root.join(of).join("nix-support")).unwrap();
            fs::write(root.join(of).join("nix-support/propagated-build-inputs"), needs.into_iter().map(place).collect::<Vec<_>>().join(" ")).unwrap();
        }
        for name in ["x", "y"] {
            fs::create_dir_all(root.join(name).join("include")).unwrap();
            fs::write(root.join(name).join(format!("include/{name}.h")), "").unwrap();
        }
        let all = [Derivation::parse(&text).unwrap(), other("x"), other("y")];
        let made_by = |path: &str| all.iter().find(|drv| drv.outputs.iter().any(|o| o.path == path));
        let made = make(&all[0], &made_by, &root.join("package")).unwrap();
        let read = |file: &str| fs::read_to_string(root.join("package/dev").join(file)).unwrap();
        let (pc, archive, header) = (read("lib/pkgconfig/z.pc"), read("lib/libz.a"), read("include/z/z.h"));
        assert!(root.join("package/libraries/x/include/x.h").exists());
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(made, json!({ "format": FORMAT, "name": "z", "pname": "z", "version": "1.3", "commands": [], "data": [],
            "dev": ["include/z/z.h", "lib/libz.a", "lib/pkgconfig/z.pc"], "leftOut": [],
            "libraries": [{ "pname": "x", "version": "1", "dev": ["include/x.h"] }, { "pname": "y", "version": "1", "dev": ["include/y.h"] }] }));
        assert_eq!(pc, "prefix=/usr\nincludedir=/usr/include\nLibs: -L/usr/lib -lz\n");
        assert_eq!((archive, header.as_str()), (format!("!<arch>\n\0{store}"), "int z;"));
    }

    #[test]
    fn settles_store_paths_at_their_length() {
        let own = "/nix/store/00000000000000000000000000000000-show-2.0";
        let other = "/nix/store/11111111111111111111111111111111-bash-5.3";
        let text = format!("\0{own}/share/fonts\0{own}/share/man\0{other}/bin/bash\0{other}/lib\0/nix/store/x");
        let mut bytes = text.clone().into_bytes();
        settle_paths(&mut bytes, &[own].into(), &["fonts".to_owned()].into(), "/pkg/show/lib");
        let settled = String::from_utf8(bytes).unwrap();
        let parts: Vec<&str> = settled.split('\0').collect();
        assert_eq!(settled.len(), text.len());
        assert!(parts[1].starts_with("/pkg/show/lib//") && parts[1].ends_with("/share/fonts"));
        assert_eq!(parts[2], format!("{own}/share/man"));
        assert!(parts[3].starts_with("//") && parts[3].ends_with("/bin/sh"));
        assert_eq!(parts[4..], [format!("{other}/lib").as_str(), "/nix/store/x"]);
    }
}
