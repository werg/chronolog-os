//! `pkg` (also `chronolog pkg`): what is installed, and installing from the catalogue of nixpkgs
//! packages converted for Chronolog OS.
//!
//! The catalogue's list is mounted by the OS image at `/pkg/catalogue/packages.json`: each package's
//! commands and their refs. Installing changes the OS, so it takes a root run (a passed `sudo`
//! vote): `pkg add` files that request, naming the exact refs, and the approved run stages them.

use crate::chronolog_cli::{installed_packages_map, stage_command, stage_sudo_request};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

pub(crate) const LIST: &str = "/pkg/catalogue/packages.json";
/// The sudo topic's limit on a request's arguments, less `chronolog pkg install`.
const MAX_CHANGES: usize = 125;

type Env = BTreeMap<String, String>;

struct Command {
    name: String,
    cas_ref: String,
    /// The OS image mounts this very package.
    image: bool,
    /// It needs the exceptions profile, which this OS lacks.
    refused: bool,
    /// No command, but files the package's commands read.
    tree: bool,
}

struct Package {
    attr: String,
    version: String,
    description: String,
    commands: Vec<Command>,
    /// Why this OS's runtime cannot start it, if so.
    unavailable: Option<String>,
}

fn parse_list(text: &str) -> Option<Vec<Package>> {
    let list: Value = serde_json::from_str(text).ok()?;
    let profile = list["exceptions"].as_str();
    let field = |v: &Value, key: &str| v[key].as_str().map(str::to_string);
    list["packages"].as_array()?.iter().map(|p| {
        Some(Package {
            attr: field(p, "attr")?,
            version: field(p, "version")?,
            description: field(p, "description")?,
            unavailable: field(p, "unavailable"),
            commands: p["commands"].as_array()?.iter().map(|c| {
                let needs = c["exceptions"].as_str();
                Some(Command { name: field(c, "name")?, cas_ref: field(c, "ref")?, image: c["image"] == true, refused: needs.is_some() && needs != profile, tree: c["tree"] == true })
            }).collect::<Option<_>>()?,
        })
    }).collect()
}

impl Command {
    /// Whether `/pkg/<name>` runs this package now: an installed one hides the image's.
    fn installed(&self, pkgs: &Env) -> bool {
        pkgs.get(&self.name).map_or(self.image, |cas_ref| *cas_ref == self.cas_ref)
    }
}

impl Package {
    fn installed(&self, pkgs: &Env) -> bool {
        self.commands.iter().all(|c| c.installed(pkgs))
    }

    /// What it is run by.
    fn names(&self) -> Vec<&str> {
        self.commands.iter().filter(|c| !c.tree).map(|c| c.name.as_str()).collect()
    }

    fn command_names(&self) -> String {
        self.names().join(", ")
    }

    /// `row` with what keeps it from running here.
    fn marked(&self, mut row: Value) -> Value {
        if let Some(why) = &self.unavailable {
            row["unavailable"] = json!(why);
        }
        row
    }

    /// How well it answers `words`: 0 when a word is nowhere in it.
    fn score(&self, words: &[String]) -> u32 {
        let names: Vec<String> = std::iter::once(&self.attr).chain(self.commands.iter().map(|c| &c.name)).map(|n| n.to_lowercase()).collect();
        let description = self.description.to_lowercase();
        let mut total = 1;
        for word in words {
            total += if names.iter().any(|n| n == word) { 3 }
                else if names.iter().any(|n| n.starts_with(word.as_str())) { 2 }
                else if names.iter().any(|n| n.contains(word.as_str())) || description.contains(word.as_str()) { 1 }
                else { return 0 };
        }
        total
    }
}

const USAGE: &str = "usage: pkg [list] | pkg search [word...] | pkg info <name> | pkg add <package...> | pkg remove <package...> | pkg build <package | directory | address>   (--json for list and search)";

pub(crate) fn run(args: &[String], cwd: &str, env: &Env, list: Option<&str>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let json_mode = args.iter().any(|a| a == "--json" || a == "-j");
    let pos: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "--json" && *a != "-j").collect();
    let sub = pos.first().copied().unwrap_or("list");
    let rest = pos.get(1..).unwrap_or_default();
    let pkgs = installed_packages_map(env);
    let catalogue = || list.and_then(parse_list);

    match sub {
        "list" | "ls" => {
            if json_mode {
                let _ = writeln!(stdout, "{}", serde_json::to_string(&pkgs).unwrap_or_default());
            } else {
                let known = catalogue().unwrap_or_default();
                for (name, cas_ref) in &pkgs {
                    let why = known.iter().find(|p| p.commands.iter().any(|c| c.cas_ref == *cas_ref)).and_then(|p| p.unavailable.as_ref());
                    let _ = writeln!(stdout, "{name}\t{cas_ref}{}", why.map(|why| format!("\t{why}")).unwrap_or_default());
                }
                if pkgs.is_empty() {
                    let _ = writeln!(stderr, "nothing was added to this OS; the programs it came with are in /pkg (ls /pkg)");
                }
            }
            0
        }
        "info" => info(rest, &pkgs, catalogue(), list, stdout, stderr),
        "search" => {
            let Some(found) = catalogue() else { return no_catalogue(sub, stderr) };
            let words: Vec<String> = rest.iter().flat_map(|w| w.split_whitespace()).map(str::to_lowercase).collect();
            let mut found: Vec<(u32, Package)> = found.into_iter().map(|p| (p.score(&words), p)).filter(|(score, _)| *score > 0).collect();
            found.sort_by(|(a, p), (b, q)| b.cmp(a).then_with(|| p.attr.cmp(&q.attr)));
            if json_mode {
                let rows: Vec<Value> = found.iter().map(|(_, p)| p.marked(json!({ "attr": p.attr, "version": p.version, "description": p.description,
                    "commands": p.names(), "installed": p.installed(&pkgs) }))).collect();
                let _ = writeln!(stdout, "{}", serde_json::to_string(&rows).unwrap_or_default());
                return 0;
            }
            for (_, p) in &found {
                let installed = if p.installed(&pkgs) { " [installed]" } else { "" };
                let mark = p.unavailable.as_ref().map(|why| format!("{installed} [{why}]")).unwrap_or_else(|| installed.to_string());
                let _ = writeln!(stdout, "{} {}{mark}\n  {}\n  commands: {}", p.attr, p.version, p.description, p.command_names());
            }
            if found.is_empty() {
                let said: Vec<String> = words.iter().filter_map(|w| absent(w, list?).map(|say| format!("{w}: {say}"))).collect();
                if !said.is_empty() {
                    let _ = writeln!(stderr, "{}", said.join("\n"));
                    return 1;
                }
                let _ = writeln!(stderr, "pkg search: nothing matches: {}", words.join(" "));
                return 1;
            }
            0
        }
        "add" => {
            if rest.is_empty() {
                let _ = writeln!(stderr, "usage: pkg add <package...>   (find one with: pkg search <word>)");
                return 2;
            }
            let Some(known) = catalogue() else { return no_catalogue(sub, stderr) };
            add(rest, cwd, env, &pkgs, &known, list, stdout, stderr)
        }
        "build" => crate::pkg_build::request(rest, cwd, stdout, stderr),
        "install" => install(rest, env, catalogue().as_deref(), stdout, stderr),
        "remove" | "rm" => remove(rest, cwd, env, &pkgs, catalogue().as_deref(), stdout, stderr),
        "help" | "--help" | "-h" => {
            let _ = writeln!(stdout, "{USAGE}");
            0
        }
        other => {
            let _ = writeln!(stderr, "pkg: unknown subcommand: {other}\n{USAGE}");
            2
        }
    }
}

/// The package in the catalogue that has the program `cmd` and runs here; the one with the fewest
/// commands is the one made for it.
pub(crate) fn provider(cmd: &str, list: &str) -> Option<String> {
    let packages = parse_list(list)?;
    let has = |p: &&Package| p.unavailable.is_none() && p.commands.iter().any(|c| c.name == cmd && !c.refused);
    packages.iter().filter(has).min_by_key(|p| p.commands.len()).map(|p| p.attr.clone())
}

/// What the catalogue says of a command it does not have: why, and what to use instead.
pub(crate) fn absent(name: &str, list: &str) -> Option<String> {
    let list: Value = serde_json::from_str(list).ok()?;
    let note = list["absent"].as_array()?.iter().find(|note| note["names"].as_array().is_some_and(|names| names.iter().any(|n| n == name)))?;
    note["say"].as_str().map(str::to_string)
}

fn no_catalogue(sub: &str, stderr: &mut Vec<u8>) -> i32 {
    let _ = writeln!(stderr, "pkg {sub}: this OS has no package catalogue; its image is older than `pkg {sub}` or it was made without one");
    1
}

fn info(args: &[&str], pkgs: &Env, catalogue: Option<Vec<Package>>, list: Option<&str>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(name) = args.first() else {
        let _ = writeln!(stderr, "pkg info: missing package name");
        return 2;
    };
    if let Some(cas_ref) = pkgs.get(*name) {
        let has_lib = std::fs::metadata(format!("/pkg/{name}/lib")).map(|m| m.is_dir()).unwrap_or(false);
        let manifest = std::fs::read_to_string(format!("/pkg/{name}/manifest.json")).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
        let info = json!({ "name": name, "ref": cas_ref, "mount": format!("/pkg/{name}"), "hasLib": has_lib, "manifest": manifest });
        let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(&info).unwrap_or_default());
        return 0;
    }
    let attr = attribute(name);
    if let Some(p) = catalogue.iter().flatten().find(|p| p.attr == attr) {
        let info = p.marked(json!({ "attr": p.attr, "version": p.version, "description": p.description, "installed": p.installed(pkgs),
            "commands": p.commands.iter().map(|c| json!({ "name": c.name, "ref": c.cas_ref })).collect::<Vec<_>>() }));
        let _ = writeln!(stdout, "{}", serde_json::to_string_pretty(&info).unwrap_or_default());
        return 0;
    }
    let why = list.and_then(|list| absent(attr, list)).map(|say| format!("; {say}")).unwrap_or_default();
    let _ = writeln!(stderr, "pkg info: not installed, and not a package of the catalogue: {name}{why}");
    1
}

/// `figlet`, `nixpkgs:figlet` and `nixpkgs#figlet` name the same package.
fn attribute(spec: &str) -> &str {
    spec.strip_prefix("nixpkgs:").or_else(|| spec.strip_prefix("nixpkgs#")).unwrap_or(spec)
}

fn add(specs: &[&str], cwd: &str, env: &Env, pkgs: &Env, catalogue: &[Package], list: Option<&str>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut wanted: BTreeMap<&str, (&str, &str)> = BTreeMap::new();
    for spec in specs {
        let attr = attribute(spec);
        let Some(package) = catalogue.iter().find(|p| p.attr == attr) else {
            let hint = if let Some(rest) = spec.strip_prefix("pypi:") {
                format!("Python packages install with: pip install {rest}")
            } else if let Some(rest) = spec.strip_prefix("npm:") {
                format!("npm packages install with: npm install {rest}")
            } else if let Some((p, c)) = catalogue.iter().find_map(|p| Some((p, p.commands.iter().find(|c| c.name == attr)?))) {
                format!("it {} {}: pkg add {}", if c.tree { "comes with" } else { "is a command of" }, p.attr, p.attr)
            } else if let Some(say) = list.and_then(|list| absent(attr, list)) {
                say
            } else {
                "look for it with: pkg search <word>".to_string()
            };
            let _ = writeln!(stderr, "pkg add: no package named {attr}; {hint}");
            return 1;
        };
        if package.installed(pkgs) {
            let _ = writeln!(stdout, "{attr} {} is already installed: {}", package.version, package.command_names());
            continue;
        }
        if let Some(why) = &package.unavailable {
            let _ = writeln!(stderr, "pkg add: {attr} {why}; add it again once this one is updated, or look for another with: pkg search <word>");
            return 1;
        }
        if let Some(c) = package.commands.iter().find(|c| c.refused) {
            let _ = writeln!(stderr, "pkg add: {} of {attr} uses Wasm exceptions, which this OS was created without (exceptions: 'wasm-eh-v1')", c.name);
            return 1;
        }
        for c in package.commands.iter().filter(|c| !c.installed(pkgs)) {
            if let Some((other, _)) = wanted.insert(&c.name, (attr, &c.cas_ref)).filter(|(other, _)| *other != attr) {
                let _ = writeln!(stderr, "pkg add: {other} and {attr} both provide {}; add one of them", c.name);
                return 1;
            }
        }
    }
    if wanted.is_empty() {
        return 0;
    }
    let changes: Vec<String> = wanted.iter().map(|(name, (_, cas_ref))| format!("{name}={cas_ref}")).collect();
    let changes: Vec<&str> = changes.iter().map(String::as_str).collect();
    if env.contains_key("CHRONOLOG_OS_TOPIC") {
        return install(&changes, env, Some(catalogue), stdout, stderr);
    }
    request("install", &changes, &format!("pkg add {}", specs.join(" ")), cwd, env, stdout, stderr)
}

/// Ask the people present for a root run of `chronolog pkg <sub> <changes...>`.
fn request(sub: &str, changes: &[&str], shown: &str, cwd: &str, env: &Env, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    if changes.len() > MAX_CHANGES {
        let _ = writeln!(stderr, "pkg: too many commands for one request ({} of at most {MAX_CHANGES}); name fewer packages at a time", changes.len());
        return 1;
    }
    let argv: Vec<String> = ["chronolog", "pkg", sub].iter().chain(changes).map(|s| s.to_string()).collect();
    stage_sudo_request("sudo", &argv, shown, cwd, env, stdout, stderr)
}

/// Package changes stage to the OS topic itself, which accepts them only from a root run
/// (a passed sudo vote). The OS topic names itself in `CHRONOLOG_OS_TOPIC` for such a run.
fn root_topic<'a>(sub: &str, args: &[&str], env: &'a Env, stderr: &mut Vec<u8>) -> Option<&'a str> {
    let topic = env.get("CHRONOLOG_OS_TOPIC").map(String::as_str).filter(|t| t.starts_with("os/"));
    if topic.is_none() {
        let _ = writeln!(stderr, "chronolog pkg {sub}: needs root; ask the people present with: sudo chronolog pkg {sub} {}", args.join(" "));
    }
    topic
}

/// `install <name> <cas-ref> [description...]`, or `install <name>=<cas-ref>...` for several at once.
fn install(args: &[&str], env: &Env, catalogue: Option<&[Package]>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let pairs: Option<Vec<(&str, &str)>> = args.iter().map(|a| a.split_once('=').filter(|(name, r)| !name.is_empty() && r.starts_with("cas:"))).collect();
    let inputs: Vec<Value> = match (pairs, args) {
        (Some(pairs), [_, ..]) => pairs.iter().map(|(name, cas_ref)| {
            let known = catalogue.unwrap_or_default().iter().find(|p| p.commands.iter().any(|c| c.cas_ref == *cas_ref));
            match known {
                Some(p) => json!({ "name": name, "ref": cas_ref, "description": p.description }),
                None => json!({ "name": name, "ref": cas_ref }),
            }
        }).collect(),
        (None, [name, cas_ref, description @ ..]) if !name.contains('=') => {
            let mut input = json!({ "name": name, "ref": cas_ref });
            if !description.is_empty() {
                input["description"] = json!(description.join(" "));
            }
            vec![input]
        }
        _ => {
            let _ = writeln!(stderr, "usage: chronolog pkg install <name> <cas-ref> [description...] | chronolog pkg install <name>=<cas-ref>...");
            return 2;
        }
    };
    let Some(topic) = root_topic("install", args, env, stderr) else { return 1 };
    stage_all(topic, "installPackage", "installs", &inputs, stdout, stderr)
}

fn stage_all(topic: &str, action: &str, verb: &str, inputs: &[Value], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    for input in inputs {
        let name = input["name"].as_str().unwrap_or_default();
        let status = stage_command(topic, action, input.clone(), "pkg", &format!("root {verb} {name} when this command commits"), stdout, stderr);
        if status != 0 {
            return status;
        }
    }
    0
}

/// In a package's record: somebody asked for the package itself.
const ASKED: &str = "*";

/// What a removal takes along, and the first named package that one which stays still needs.
struct Removal<'a> {
    along: Vec<&'a str>,
    needed: Option<(&'a str, Vec<&'a str>)>,
}

/// The packages that stay without `gone`: those asked for, and what they need. The same rule as
/// package-needs.mjs. A package with no record was asked for.
fn staying<'a>(pkgs: &'a Env, why: &BTreeMap<String, Vec<String>>, gone: &BTreeSet<&str>) -> BTreeSet<&'a str> {
    let left = || pkgs.keys().map(String::as_str).filter(|name| !gone.contains(name));
    let mut stay: BTreeSet<&str> = left().filter(|name| why.get(*name).is_none_or(|by| by.iter().any(|b| b == ASKED))).collect();
    loop {
        let more: Vec<&str> = left().filter(|name| !stay.contains(name) && why.get(*name).is_some_and(|by| by.iter().any(|b| stay.contains(b.as_str())))).collect();
        if more.is_empty() {
            return stay;
        }
        stay.extend(more);
    }
}

fn plan_removal<'a>(pkgs: &'a Env, env: &Env, names: &[&'a str]) -> Removal<'a> {
    let why: BTreeMap<String, Vec<String>> = env.get("CHRONOLOG_PACKAGE_NEEDS").and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default();
    let named: BTreeSet<&str> = names.iter().copied().collect();
    let after = staying(pkgs, &why, &named);
    let along = staying(pkgs, &why, &BTreeSet::new()).into_iter().filter(|name| !named.contains(name) && !after.contains(name)).collect();
    let needed = names.iter().find_map(|name| {
        let by: Vec<&str> = why.get(*name)?.iter().filter_map(|b| after.get(b.as_str()).copied()).collect();
        (!by.is_empty()).then_some((*name, by))
    });
    Removal { along, needed }
}

/// `a`, `a and b`, `a, b and c`.
fn listed(names: &[&str]) -> String {
    match names {
        [rest @ .., last] if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => names.concat(),
    }
}

/// `remove <package...>`: a package of the catalogue is all the commands installed from it, any other
/// name one installed command. What came only with them is asked for too, by name: a vote covers what
/// it says. So an approved run removes exactly what it names.
fn remove(args: &[&str], cwd: &str, env: &Env, pkgs: &Env, catalogue: Option<&[Package]>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    if args.is_empty() {
        let _ = writeln!(stderr, "usage: chronolog pkg remove <package...>");
        return 2;
    }
    let mut names: Vec<&str> = Vec::new();
    for arg in args {
        let package = catalogue.unwrap_or_default().iter().find(|p| p.attr == attribute(arg));
        let own: Vec<&str> = package.map(|p| p.commands.iter().filter(|c| pkgs.get(&c.name) == Some(&c.cas_ref)).map(|c| c.name.as_str()).collect()).unwrap_or_default();
        if !own.is_empty() {
            names.extend(own);
        } else if pkgs.contains_key(*arg) {
            names.push(arg);
        } else if package.is_some_and(|p| p.commands.iter().any(|c| c.image)) || std::path::Path::new(&format!("/pkg/{arg}")).exists() {
            let _ = writeln!(stderr, "pkg remove: {arg} is part of the OS image, which cannot be changed from here");
            return 1;
        } else {
            let _ = writeln!(stderr, "pkg remove: not installed: {arg}");
            return 1;
        }
    }
    names.sort_unstable();
    names.dedup();
    if env.contains_key("CHRONOLOG_OS_TOPIC") {
        let Some(topic) = root_topic("remove", args, env, stderr) else { return 1 };
        let inputs: Vec<Value> = names.iter().map(|name| json!({ "name": name })).collect();
        return stage_all(topic, "removePackage", "removes", &inputs, stdout, stderr);
    }
    let Removal { along, needed } = plan_removal(pkgs, env, &names);
    if let Some((name, by)) = needed {
        let _ = writeln!(stderr, "pkg remove: {name} stays: {} {} it", listed(&by), if by.len() > 1 { "need" } else { "needs" });
        return 1;
    }
    let mut all = [names.as_slice(), along.as_slice()].concat();
    all.sort_unstable();
    let status = request("remove", &all, &format!("pkg remove {}", args.join(" ")), cwd, env, stdout, stderr);
    if status == 0 && !along.is_empty() {
        let _ = writeln!(stdout, "{} {} with {}: nothing else needs {}", listed(&along), if along.len() > 1 { "go" } else { "goes" }, listed(&names), if along.len() > 1 { "them" } else { "it" });
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    const REFS: [&str; 4] = ["cas:sha256-aa", "cas:sha256-bb", "cas:sha256-cc", "cas:sha256-dd"];

    fn list() -> String {
        json!({ "format": "chronolog-nix-catalogue/v1", "exceptions": null,
            "absent": [{ "names": ["re2go"], "say": "it is re2c with another output language: re2c --lang go" }], "packages": [
            { "attr": "figlet", "version": "2.2.5", "description": "Large letters out of ordinary text",
              "commands": [{ "name": "figlet", "ref": REFS[0] }, { "name": "chkfont", "ref": REFS[1] }] },
            { "attr": "gawk", "version": "5.4.1", "description": "GNU awk", "commands": [{ "name": "awk", "ref": REFS[2], "exceptions": "wasm-eh-v1" }] },
            { "attr": "zip", "version": "3.0", "description": "Archiver", "unavailable": "needs a newer page version", "commands": [{ "name": "zip", "ref": "cas:sha256-ee" }] },
            { "attr": "jq", "version": "1.8", "description": "JSON processor", "commands": [{ "name": "jq", "ref": REFS[3], "image": true }] },
            { "attr": "nix", "version": "2", "description": "Evaluates", "commands": [{ "name": "nix", "ref": "cas:sha256-a0" }, { "name": "nixpkgs", "ref": "cas:sha256-a1", "tree": true }] },
        ] }).to_string()
    }

    fn pkg(command: &str, env: &[(&str, &str)]) -> (i32, String, String) {
        let env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let args: Vec<String> = command.split_whitespace().map(str::to_string).collect();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let status = run(&args, "/mnt", &env, Some(&list()), &mut out, &mut err);
        (status, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
    }

    #[test]
    fn search_ranks_names_over_descriptions_and_marks_what_is_installed() {
        let (status, out, _) = pkg("search json", &[]);
        assert_eq!((status, out.as_str()), (0, "jq 1.8 [installed]\n  JSON processor\n  commands: jq\n"));
        let (_, out, _) = pkg("search --json", &[("CHRONOLOG_PACKAGES", r#"{"figlet":"cas:sha256-aa","chkfont":"cas:sha256-bb","jq":"cas:sha256-other"}"#)]);
        let rows: Value = serde_json::from_str(&out).unwrap();
        let installed: Vec<_> = rows.as_array().unwrap().iter().map(|r| (r["attr"].as_str().unwrap(), r["installed"].as_bool().unwrap())).collect();
        assert_eq!(installed, [("figlet", true), ("gawk", false), ("jq", false), ("nix", false), ("zip", false)], "another jq hides the image's");
        assert_eq!(pkg("search nothing-like-it", &[]).0, 1);
        let added = |packages| [("CHRONOLOG_PACKAGES", packages)];
        let whole = added(r#"{"nix":"cas:sha256-a0","nixpkgs":"cas:sha256-a1"}"#);
        assert_eq!(pkg("search nix", &whole).1, "nix 2 [installed]\n  Evaluates\n  commands: nix\n", "what it reads is no command");
        assert_eq!(pkg("search nix", &added(r#"{"nix":"cas:sha256-a0"}"#)).1, "nix 2\n  Evaluates\n  commands: nix\n", "and without it, it is not whole");
    }

    #[test]
    fn add_refuses_what_it_cannot_install_and_says_what_to_do() {
        let (status, out, _) = pkg("add jq", &[]);
        assert_eq!((status, out.as_str()), (0, "jq 1.8 is already installed: jq\n"));
        let (status, _, err) = pkg("add awk", &[]);
        assert_eq!((status, err.as_str()), (1, "pkg add: no package named awk; it is a command of gawk: pkg add gawk\n"));
        assert_eq!(pkg("add nixpkgs", &[]).2, "pkg add: no package named nixpkgs; it comes with nix: pkg add nix\n");
        assert!(pkg("add nixpkgs:gawk", &[]).2.contains("uses Wasm exceptions"));
        assert!(pkg("add pypi:rich", &[]).2.contains("pip install rich"));
        // Outside Wasm a topic write fails: that it was tried shows that the request was made.
        assert_eq!(pkg("add nixpkgs#figlet", &[]).2, "chronolog sudo: chronolog_proc:topic_write_failed:-1\n");
        assert_eq!(pkg("add figlet", &[("CHRONOLOG_OS_TOPIC", "os/dev")]).2, "chronolog pkg: chronolog_proc:topic_write_failed:-1\n");
    }

    #[test]
    fn a_command_no_package_has_is_answered_with_what_to_use() {
        for (command, start) in [("add re2go", "pkg add: no package named re2go; "), ("search re2go", "re2go: "), ("info re2go", "pkg info: not installed, and not a package of the catalogue: re2go; ")] {
            assert_eq!(pkg(command, &[]), (1, String::new(), format!("{start}it is re2c with another output language: re2c --lang go\n")));
        }
        assert_eq!(absent("figlet", &list()), None);
    }

    #[test]
    fn what_this_runtime_cannot_start_says_so_before_anyone_tries() {
        assert_eq!(pkg("search archiver", &[]).1, "zip 3.0 [needs a newer page version]\n  Archiver\n  commands: zip\n");
        assert_eq!(pkg("list", &[("CHRONOLOG_PACKAGES", r#"{"figlet":"cas:sha256-aa","zip":"cas:sha256-ee"}"#)]).1,
            "figlet\tcas:sha256-aa\nzip\tcas:sha256-ee\tneeds a newer page version\n");
        let (status, _, err) = pkg("add zip", &[]);
        assert!(status == 1 && err.starts_with("pkg add: zip needs a newer page version;"), "{err}");
    }

    #[test]
    fn a_removal_takes_what_came_only_with_it() {
        let env = |needs: &str| -> Env { [("CHRONOLOG_PACKAGE_NEEDS".to_string(), needs.to_string())].into() };
        let pkgs: Env = ["markdown-it-py", "mdurl", "rich", "tree"].iter().map(|n| (n.to_string(), "cas:sha256-aa".to_string())).collect();
        let plan = |needs: &str, names: &[&str]| -> (Vec<String>, Option<String>) {
            let names: Vec<&str> = names.iter().map(|n| pkgs.get_key_value(*n).unwrap().0.as_str()).collect();
            let Removal { along, needed } = plan_removal(&pkgs, &env(needs), &names);
            (along.iter().map(|n| n.to_string()).collect(), needed.map(|(name, by)| format!("{name}<{}", by.join(","))))
        };
        let came = r#"{"markdown-it-py":["rich"],"mdurl":["markdown-it-py"]}"#;
        assert_eq!(plan(came, &["rich"]), (vec!["markdown-it-py".into(), "mdurl".into()], None));
        assert_eq!(plan(r#"{"markdown-it-py":["rich"],"mdurl":["*","markdown-it-py"]}"#, &["rich"]), (vec!["markdown-it-py".into()], None));
        assert_eq!(plan(r#"{"markdown-it-py":["mdurl","rich"],"mdurl":["markdown-it-py"]}"#, &["rich"]).0.len(), 2, "a circle is not a reason to stay");
        assert_eq!(plan(came, &["mdurl"]).1.as_deref(), Some("mdurl<markdown-it-py"));
        assert_eq!(plan("{}", &["rich"]), (vec![], None), "without records everything was asked for");
    }

    #[test]
    fn remove_leaves_the_image_alone() {
        assert_eq!(pkg("remove jq", &[]).2, "pkg remove: jq is part of the OS image, which cannot be changed from here\n");
        assert_eq!(pkg("remove figlet", &[]).2, "pkg remove: not installed: figlet\n");
        assert_eq!(pkg("remove figlet", &[("CHRONOLOG_PACKAGES", r#"{"figlet":"cas:sha256-aa"}"#)]).2, "chronolog sudo: chronolog_proc:topic_write_failed:-1\n");
    }
}
