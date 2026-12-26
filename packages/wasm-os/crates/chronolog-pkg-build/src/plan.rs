//! What of a plan is to be done. The sandbox has programs of its own for the tools a build starts
//! with (shell, coreutils, compiler, …): a derivation of one of them is not built, its output is a
//! directory of links to those. Everything else the wanted derivation needs is realised as written.

use crate::aterm::{name_of, Derivation};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const FORMAT: &str = "chronolog-nix-plan/v1";

pub struct Plan {
    pub roots: Vec<String>,
    pub derivations: BTreeMap<String, Derivation>,
    pub sources: Map<String, Value>,
}

impl Plan {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let Value::Object(mut plan) = serde_json::from_slice(bytes).map_err(|e| format!("the plan is no JSON: {e}"))? else {
            return Err("the plan is no JSON object".into());
        };
        if plan.get("format").and_then(Value::as_str) != Some(FORMAT) {
            return Err(format!("the plan is not a {FORMAT}"));
        }
        let roots = plan["roots"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
        let mut derivations = BTreeMap::new();
        for (path, text) in plan["derivations"].as_object().into_iter().flatten() {
            derivations.insert(path.clone(), Derivation::parse(text.as_str().unwrap_or_default())?);
        }
        let Some(Value::Object(sources)) = plan.remove("sources") else { return Err("the plan has no sources".into()) };
        Ok(Self { roots, derivations, sources })
    }

    /// The derivation it is for.
    pub fn root(&self) -> Result<&String, String> {
        match &self.roots[..] {
            [root] => Ok(root),
            _ => Err("the plan is not for one package".into()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Tool {
    /// The compiler with its binary tools.
    Compiler,
    /// What fetches, from the files already downloaded.
    Curl,
    /// These commands of the OS.
    Commands(&'static [&'static str]),
    /// These commands of a package, where the OS has the first of them, with the setup hook nixpkgs'
    /// package of the tool has.
    Package(&'static [&'static str], &'static str),
    /// A command in Python that needs no building: this file of the source its recipe names runs it. With
    /// nixpkgs' setup hook too.
    Python(&'static str, &'static str, &'static str),
}

const PKG_CONFIG: Tool = Tool::Package(&["pkg-config", "pkgconf"], include_str!("cc/pkg-config-hook"));

const CMAKE: Tool = Tool::Package(&["cmake", "ctest", "cpack"], include_str!("cc/cmake-hook"));

const COREUTILS: &[&str] = &[
    "[", "arch", "b2sum", "base32", "base64", "basename", "basenc", "cat", "chgrp", "chmod", "chown", "chroot", "cksum", "comm", "cp",
    "csplit", "cut", "date", "dd", "df", "dir", "dircolors", "dirname", "du", "echo", "env", "expand", "expr", "factor", "false", "fmt",
    "fold", "groups", "head", "hostid", "id", "install", "join", "kill", "link", "ln", "logname", "ls", "md5sum", "mkdir", "mkfifo", "mknod",
    "mktemp", "mv", "nice", "nl", "nohup", "nproc", "numfmt", "od", "paste", "pathchk", "pinky", "pr", "printenv", "printf", "ptx", "pwd",
    "readlink", "realpath", "rm", "rmdir", "seq", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "shred", "shuf", "sleep",
    "sort", "split", "stat", "stty", "sum", "sync", "tac", "tail", "tee", "test", "timeout", "touch", "tr", "true", "truncate", "tsort",
    "tty", "uname", "unexpand", "uniq", "unlink", "uptime", "users", "vdir", "wc", "who", "whoami", "yes",
];
pub const BINARY_TOOLS: &[&str] = &["ld", "ar", "nm", "ranlib", "strip", "objcopy", "objdump", "size", "readelf"];

/// By the name of the derivation, without its version.
const TOOLS: &[(&str, Tool)] = &[
    ("bash", Tool::Commands(&["bash", "sh"])),
    ("bash-interactive", Tool::Commands(&["bash", "sh"])),
    ("binutils", Tool::Commands(BINARY_TOOLS)),
    ("binutils-wrapper", Tool::Commands(BINARY_TOOLS)),
    ("bzip2", Tool::Commands(&["bzip2", "bunzip2", "bzcat"])),
    ("clang-wrapper", Tool::Compiler),
    ("cmake", CMAKE),
    ("cmake-minimal", CMAKE),
    ("coreutils", Tool::Commands(COREUTILS)),
    ("coreutils-full", Tool::Commands(COREUTILS)),
    ("curl", Tool::Curl),
    ("diffutils", Tool::Commands(&["cmp", "diff", "diff3", "sdiff"])),
    ("ed", Tool::Commands(&["ed"])),
    ("file", Tool::Commands(&["file"])),
    ("findutils", Tool::Commands(&["find", "xargs"])),
    ("gawk", Tool::Commands(&["gawk", "awk"])),
    ("gcc-wrapper", Tool::Compiler),
    // `iconv` is a part of the C library, and the C library here has it too
    ("glibc-iconv", Tool::Commands(&[])),
    // Data for glibc's locales, which tests ask for; the C library here reads none
    ("glibc-locales", Tool::Commands(&[])),
    ("gnugrep", Tool::Commands(&["grep", "egrep", "fgrep"])),
    ("gnumake", Tool::Commands(&["make"])),
    ("gnum4", Tool::Commands(&["m4"])),
    ("gnupatch", Tool::Commands(&["patch"])),
    ("gnused", Tool::Commands(&["sed"])),
    ("gnutar", Tool::Commands(&["tar"])),
    ("gzip", Tool::Commands(&["gzip", "gunzip", "zcat"])),
    ("patch", Tool::Commands(&["patch"])),
    ("meson", Tool::Python("meson", "meson.py", include_str!("cc/meson-hook"))),
    ("ninja", Tool::Package(&["ninja"], include_str!("cc/ninja-hook"))),
    // It edits ELF files, and nothing built here is one
    ("patchelf", Tool::Commands(&[])),
    ("python3", Tool::Commands(&["python3", "python"])),
    ("perl", Tool::Package(&["perl"], include_str!("cc/perl-hook"))),
    ("pkg-config-wrapper", PKG_CONFIG),
    ("pkgconf-wrapper", PKG_CONFIG),
    ("python3-minimal", Tool::Commands(&["python3", "python"])),
    ("xz", Tool::Commands(&["xz", "unxz", "xzcat", "lzma", "unlzma"])),
    ("zstd", Tool::Commands(&["zstd", "unzstd", "zstdcat"])),
];

/// What cannot be built here, and is asked for by name so that it is said before anything runs.
const ABSENT: &[(&str, &str)] = &[
    ("cargo", "Rust programs need rustc"), ("clang", "a compiler"), ("cmake", "`pkg add cmake` brings it"),
    ("cmake-minimal", "`pkg add cmake` brings it"), ("gcc", "a compiler"), ("ghc", "Haskell"),
    ("glibc", "the C library here is wasi-libc"), ("go", "Go programs need the Go compiler"), ("linux-headers", "there is no Linux kernel"),
    ("llvm", "a compiler"), ("musl", "the C library here is wasi-libc"), ("ninja", "`pkg add ninja` brings it"), ("nodejs", "it needs Node"),
    ("openjdk", "it needs Java"), ("perl", "its build scripts need Perl"), ("pkg-config-wrapper", "it needs pkg-config"),
    ("pkgconf-wrapper", "it needs pkg-config"), ("rustc", "Rust programs need rustc"),
];

/// `gnused` of `bootstrap-stage1-gnused-static-4.10`: without the bootstrap stage, the variant and the version.
fn plain_name(name: &str) -> &str {
    let mut name = name;
    if let Some(rest) = name.strip_prefix("bootstrap-") {
        // The compiler of a stage; a stage's standard environment is a derivation to run
        name = rest.strip_prefix("stage").and_then(|r| r.split_once('-')).map_or(rest, |(_, r)| r);
        name = name.strip_prefix("xgcc-").unwrap_or(name);
    }
    let version = name.match_indices('-').find(|(i, _)| name[i + 1..].starts_with(|c: char| c.is_ascii_digit())).map_or(name.len(), |(i, _)| i);
    let name = &name[..version];
    ["-static", "-musl", "-mes"].iter().find_map(|v| name.strip_suffix(v)).unwrap_or(name)
}

/// Whether the OS has a command of this name.
pub fn in_the_os(name: &str) -> bool {
    std::path::Path::new("/bin").join(name).exists()
}

pub fn tool_of(drv_path: &str) -> Option<Tool> {
    let plain = plain_name(name_of(drv_path));
    TOOLS.iter().find(|(tool, _)| *tool == plain).map(|(_, tool)| *tool)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
    /// Its outputs are at hand from an earlier build.
    Kept,
    /// A file known by its hash, whose archive in nixpkgs' cache was downloaded.
    Archive,
    /// The same, before anybody looked for it there.
    Ask,
    Tool(Tool),
    /// Built already for nixpkgs' cache, and nothing in it is a program for another computer.
    Cached,
    /// `builtin:fetchurl`, which Nix does itself.
    Fetch,
    Run,
}

/// What there is of a derivation's outputs.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Have {
    Outputs,
    Archive,
    /// Not even a word on whether the cache has it.
    Nothing,
    /// The cache does not have it.
    NoArchive,
}

pub struct Task {
    pub path: String,
    pub step: Step,
    /// The derivations whose outputs it uses.
    pub needs: Vec<String>,
    /// The outputs whose records in nixpkgs' cache are to be read before it is known what this task is.
    pub ask: Vec<String>,
    /// The sources that what the cache has refers to.
    pub sources: Vec<String>,
}

/// What nixpkgs' cache has under a store path, from its record there (`.narinfo`), whose signature is checked by who fetched it.
pub enum Record {
    Unknown,
    /// None, or nothing that can be used here.
    Nothing,
    Has { nar_hash: String, references: Vec<String> },
}

impl Record {
    pub fn parse(text: &str) -> Self {
        let field = |name: &str| text.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix(": "));
        match field("NarHash").and_then(|hash| hash.strip_prefix("sha256:")) {
            Some(hash) => Self::Has {
                nar_hash: hash.to_owned(),
                references: field("References").unwrap_or_default().split_whitespace().map(|name| format!("/nix/store/{name}")).collect(),
            },
            None => Self::Nothing,
        }
    }
}

/// What a build uses of these are scripts and data, though there are programs for another computer beside
/// them, which are left out: a build that looks for one finds that there is none.
const SCRIPTS_OF: &[&str] = &["gettext"];

pub fn only_scripts(drv_path: &str) -> bool {
    SCRIPTS_OF.contains(&plain_name(name_of(drv_path)))
}

/// The outputs of a plan by their paths, and which of them another derivation or a record names.
struct Named<'p> {
    made_by: BTreeMap<&'p str, &'p String>,
    named: BTreeSet<String>,
}

fn hash_of(path: &str) -> &str {
    path.strip_prefix("/nix/store/").and_then(|name| name.get(..32)).unwrap_or(path)
}

impl<'p> Named<'p> {
    fn new(plan: &'p Plan, record: &dyn Fn(&str) -> Record) -> Result<Self, String> {
        let (mut made_by, mut named) = (BTreeMap::new(), BTreeSet::new());
        for (path, drv) in &plan.derivations {
            let own: BTreeSet<&str> = drv.outputs.iter().map(|o| hash_of(&o.path)).collect();
            for output in drv.outputs.iter().filter(|o| !o.path.is_empty()) {
                made_by.insert(output.path.as_str(), path);
                if let Record::Has { references, .. } = if drv.is_fixed() { Record::Nothing } else { record(&output.path) } {
                    named.extend(references.iter().map(|path| hash_of(path)).filter(|hash| !own.contains(hash)).map(str::to_owned));
                }
            }
            let text = used_by(drv)?;
            named.extend(text.split("/nix/store/").skip(1).filter_map(|rest| rest.get(..32)).filter(|hash| !own.contains(hash)).map(str::to_owned));
        }
        Ok(Self { made_by, named })
    }

    /// Whether the cache's outputs of a derivation serve here, with the derivations and the sources they
    /// refer to: `Err` with the outputs to ask about, `Ok(None)` when it is to be built. A program for
    /// Linux refers to its C library, which nothing here is or stands in for.
    #[allow(clippy::type_complexity)]
    fn cached(&self, plan: &Plan, path: &str, record: &dyn Fn(&str) -> Record) -> Result<Option<(Vec<String>, Vec<String>)>, Vec<String>> {
        let (mut needs, mut sources, mut ask) = (BTreeSet::new(), BTreeSet::new(), Vec::new());
        let outputs: Vec<&str> = self.wanted(&plan.derivations[path]).collect();
        if outputs.is_empty() {
            return Ok(None);
        }
        for output in outputs {
            match record(output) {
                Record::Unknown => ask.push(output.to_owned()),
                Record::Nothing => return Ok(None),
                Record::Has { references, .. } => for reference in references {
                    match self.made_by.get(reference.as_str()) {
                        Some(made) if *made == path => {}
                        // The libraries of programs that are left out are not needed
                        Some(made) if !absent(made) && (tool_of(made).is_some() || !only_scripts(path)) => { needs.insert((*made).clone()); }
                        None if plan.sources.contains_key(&reference) => { sources.insert(reference); }
                        _ if only_scripts(path) => {}
                        _ => return Ok(None),
                    }
                },
            }
        }
        if ask.is_empty() { Ok(Some((needs.into_iter().collect(), sources.into_iter().collect()))) } else { Err(ask) }
    }

    fn wanted<'d>(&self, drv: &'d Derivation) -> impl Iterator<Item = &'d str> + use<'_, 'd, 'p> {
        drv.outputs.iter().map(|o| o.path.as_str()).filter(|path| self.named.contains(hash_of(path)))
    }
}

/// Those of a derivation's outputs that anything in the plan names.
pub fn wanted_outputs<'d>(plan: &Plan, drv: &'d Derivation, record: &dyn Fn(&str) -> Record) -> Result<Vec<&'d str>, String> {
    Ok(Named::new(plan, record)?.wanted(drv).collect())
}

fn absent(drv_path: &str) -> bool {
    ABSENT.iter().any(|(name, _)| *name == plain_name(name_of(drv_path))) && tool_of(drv_path).is_none()
}

/// Attributes that say what a finished output may refer to. A name that only they hold is not needed to build.
const CHECKS: &[&str] = &["allowedReferences", "allowedRequisites", "disallowedReferences", "disallowedRequisites", "outputChecks"];

fn used_by(drv: &Derivation) -> Result<String, String> {
    let mut text = drv.builder.clone();
    for arg in &drv.args {
        text.push('\n');
        text.push_str(arg);
    }
    for (key, value) in &drv.env {
        if key == "__json" {
            let mut attrs: Map<String, Value> = serde_json::from_str(value).map_err(|e| format!("structured attributes are no JSON: {e}"))?;
            attrs.retain(|key, _| !CHECKS.contains(&key.as_str()));
            text.push_str(&Value::Object(attrs).to_string());
        } else if !CHECKS.contains(&key.as_str()) {
            text.push('\n');
            text.push_str(value);
        }
    }
    Ok(text)
}

/// Where the source of a recipe is.
pub fn source_of(drv: &Derivation) -> Result<String, String> {
    match drv.env.get("__json") {
        Some(attrs) => serde_json::from_str::<Value>(attrs).ok().and_then(|attrs| attrs["src"].as_str().map(str::to_owned)),
        None => drv.env.get("src").cloned(),
    }.ok_or_else(|| "a recipe names no source".into())
}

/// What to do for the plan's roots, each after what it needs. `have` says what is at hand
/// of a derivation. What a recipe fetches is known by its hash, so nixpkgs' cache can give it, whoever
/// that is; its derivation runs only when the cache has none.
pub fn tasks(plan: &Plan, have: &dyn Fn(&Derivation) -> Have, there: &dyn Fn(&str) -> bool) -> Result<Vec<Task>, String> {
    tasks_with(plan, have, there, &|_| Record::Nothing)
}

/// The same, where what nixpkgs' cache has of a derivation is taken instead of building it, if it serves here:
/// `record` says what the cache has under a path. What was asked for is built, whatever the cache has.
pub fn tasks_with(plan: &Plan, have: &dyn Fn(&Derivation) -> Have, there: &dyn Fn(&str) -> bool, record: &dyn Fn(&str) -> Record) -> Result<Vec<Task>, String> {
    let named = Named::new(plan, record)?;
    let mut asking = false;
    let mut order = Vec::new();
    let mut seen = BTreeSet::new();
    let mut users: BTreeMap<String, String> = BTreeMap::new();
    // With what it needs once that is in the order
    #[allow(clippy::type_complexity)]
    let mut stack: Vec<(String, Option<(Step, Vec<String>, Vec<String>)>)> = plan.roots.iter().rev().map(|root| (root.clone(), None)).collect();
    while let Some((path, needs)) = stack.pop() {
        if let Some((step, needs, rest)) = needs {
            let (ask, sources) = if step == Step::Cached { (Vec::new(), rest) } else { (rest, Vec::new()) };
            order.push(Task { path, step, needs, ask, sources });
            continue;
        }
        if !seen.insert(path.clone()) {
            continue;
        }
        let drv = plan.derivations.get(&path).ok_or_else(|| format!("the plan lacks {path}"))?;
        // What is asked for by its own name is built, also a tool
        // and `ed-1.22.6.tar.lz`, whose hash the recipe names, is the source of one
        let tool = tool_of(&path).filter(|_| !plan.roots.contains(&path) && !drv.is_fixed())
            .filter(|tool| !matches!(tool, Tool::Package(names, _) if !there(names[0])));
        let step = match (tool, have(drv)) {
            (_, Have::Outputs) => Some(Step::Kept),
            (Some(tool @ Tool::Python(..)), _) => {
                let source = source_of(drv)?;
                let from = drv.input_drvs.iter().map(|(input, _)| input).find(|input| {
                    plan.derivations.get(*input).is_some_and(|made| made.outputs.iter().any(|o| o.path == source))
                }).ok_or_else(|| format!("the plan lacks the source of {}", name_of(&path)))?.clone();
                stack.push((path, Some((Step::Tool(tool), vec![from.clone()], Vec::new()))));
                stack.push((from, None));
                continue;
            }
            (Some(tool), _) => Some(Step::Tool(tool)),
            (None, Have::Archive) if drv.is_fixed() => Some(Step::Archive),
            (None, Have::Nothing) if drv.is_fixed() => Some(Step::Ask),
            _ if drv.builder == "builtin:fetchurl" => Some(Step::Fetch),
            _ => None,
        };
        if let Some(step) = step {
            order.push(Task { path, step, needs: Vec::new(), ask: Vec::new(), sources: Vec::new() });
            continue;
        }
        let mut ask = Vec::new();
        if !plan.roots.contains(&path) && !drv.is_fixed() {
            match named.cached(plan, &path, record) {
                Ok(Some((needs, sources))) => {
                    for need in &needs {
                        users.entry(need.clone()).or_insert_with(|| path.clone());
                    }
                    stack.push((path, Some((Step::Cached, needs.clone(), sources))));
                    stack.extend(needs.into_iter().rev().map(|input| (input, None)));
                    continue;
                }
                Ok(None) => {}
                Err(outputs) => ask = outputs,
            }
        }
        asking |= !ask.is_empty();
        if let Some((name, why)) = ABSENT.iter().find(|(name, _)| *name == plain_name(name_of(&path))) {
            // What the cache has may do without it
            if asking {
                order.push(Task { path, step: Step::Run, needs: Vec::new(), ask, sources: Vec::new() });
                continue;
            }
            // Through what: the package itself comes first
            let mut chain = Vec::new();
            let mut at = &path;
            while let Some(user) = users.get(at) {
                chain.insert(0, name_of(user));
                at = user;
            }
            let through = if chain.len() > 1 { format!(", by way of {}", chain[1..].join(", ")) } else { String::new() };
            return Err(format!("this build needs {name}{through}, and the sandbox has none ({why})"));
        }
        let used = used_by(drv)?;
        let mut needs = Vec::new();
        for (input, _) in &drv.input_drvs {
            let made = plan.derivations.get(input).ok_or_else(|| format!("the plan lacks {input}"))?;
            if made.outputs.iter().any(|o| !o.path.is_empty() && used.contains(&o.path)) {
                needs.push(input.clone());
                users.entry(input.clone()).or_insert_with(|| path.clone());
            }
        }
        stack.push((path, Some((Step::Run, needs.clone(), ask))));
        stack.extend(needs.into_iter().rev().map(|input| (input, None)));
    }
    Ok(order)
}

/// The derivations that fetch, and all they need: they run first, so that everything there is to download is known at once.
pub fn fetching(plan: &Plan, tasks: &[Task]) -> BTreeSet<String> {
    let mut wanted = BTreeSet::new();
    for task in tasks.iter().rev() {
        if matches!(task.step, Step::Fetch | Step::Ask) || plan.derivations[&task.path].is_fixed() || wanted.contains(&task.path) {
            wanted.insert(task.path.clone());
            wanted.extend(task.needs.iter().cloned());
        }
    }
    wanted
}

/// The input sources the tasks read, with those that a text among them names.
pub fn sources(plan: &Plan, tasks: &[Task]) -> BTreeSet<String> {
    let mut pending: Vec<&str> = tasks.iter().filter(|t| t.step == Step::Run)
        .flat_map(|t| plan.derivations[&t.path].input_srcs.iter().map(String::as_str))
        .chain(tasks.iter().flat_map(|t| t.sources.iter().map(String::as_str))).collect();
    let mut out = BTreeSet::new();
    while let Some(path) = pending.pop() {
        if out.insert(path.to_owned()) {
            if let Some(text) = plan.sources.get(path).and_then(|s| s["text"].as_str()) {
                pending.extend(plan.sources.keys().map(String::as_str).filter(|other| text.contains(other)));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nar;
    use serde_json::json;

    const HASH: &str = "00000000000000000000000000000000";

    fn plan(drvs: &[(&str, &[&str], &str)]) -> Plan {
        let path = |name: &str| format!("/nix/store/{HASH}-{name}");
        let derivations: Map<String, Value> = drvs.iter().map(|(name, inputs, extra)| {
            let fixed = name.contains(".tar.");
            let inputs_text: Vec<String> = inputs.iter().map(|i| format!(r#"("{}.drv",["out"])"#, path(i))).collect();
            (format!("{}.drv", path(name)), json!(format!(
                r#"Derive([("out","{}","{}","{}")],[{}],[],"x86_64-linux","/bin/sh",[],[("allowedRequisites","{}"),("needs","{extra}")])"#,
                path(name), if fixed { "sha256" } else { "" }, if fixed { "aa" } else { "" }, inputs_text.join(","), path("glibc-2.44"),
            )))
        }).collect();
        let root = format!("{}.drv", path(drvs[0].0));
        Plan::parse(json!({ "format": FORMAT, "roots": [root], "derivations": derivations, "sources": {}, "packages": {} }).to_string().as_bytes()).unwrap()
    }

    #[test]
    fn links_tools_fetches_sources_and_leaves_out_what_only_a_check_names() {
        let at = |name: &str| format!("/nix/store/{HASH}-{name}");
        let p = plan(&[
            ("x-1.0", &["bash-5.3", "ed-1.22.tar.lz", "glibc-2.44"], &format!("{} {}", at("bash-5.3"), at("ed-1.22.tar.lz"))),
            ("bash-5.3", &["glibc-2.44"], &at("glibc-2.44")), ("ed-1.22.tar.lz", &[], ""), ("glibc-2.44", &[], ""),
        ]);
        let named = |have: Have| -> Vec<(String, Step)> {
            let tasks = tasks(&p, &|drv| if drv.is_fixed() { have } else { Have::Nothing }, &|_| false).unwrap();
            tasks.iter().map(|t| (name_of(&t.path).to_owned(), t.step)).collect()
        };
        let bash = ("bash-5.3".to_owned(), Step::Tool(tool_of(&format!("{}.drv", at("bash-5.3"))).unwrap()));
        for (have, step) in [(Have::Nothing, Step::Ask), (Have::Archive, Step::Archive), (Have::NoArchive, Step::Run), (Have::Outputs, Step::Kept)] {
            assert_eq!(named(have), [bash.clone(), ("ed-1.22.tar.lz".into(), step), ("x-1.0".into(), Step::Run)]);
        }
        let all = tasks(&p, &|_| Have::Nothing, &|_| false).unwrap();
        assert_eq!(fetching(&p, &all).iter().map(|path| name_of(path)).collect::<Vec<_>>(), ["ed-1.22.tar.lz"]);
    }

    #[test]
    fn says_what_is_missing_before_anything_runs() {
        let p = plan(&[("x-1.0", &["glibc-2.44"], &format!("/nix/store/{HASH}-glibc-2.44")), ("glibc-2.44", &[], "")]);
        assert!(tasks(&p, &|_| Have::Nothing, &|_| false).err().unwrap().contains("needs glibc, and"));
        let p = plan(&[("x-1.0", &["y-2.0"], &format!("/nix/store/{HASH}-y-2.0")), ("y-2.0", &["perl-5.42"], &format!("/nix/store/{HASH}-perl-5.42")), ("perl-5.42", &[], "")]);
        assert!(tasks(&p, &|_| Have::Nothing, &|_| false).err().unwrap().contains("needs perl, by way of y-2.0, and"));
    }

    #[test]
    fn takes_a_package_for_its_tool_only_where_the_os_has_it() {
        let at = |name: &str| format!("/nix/store/{HASH}-{name}");
        for (name, command, why) in [("perl-5.42", "perl", "Perl"), ("pkg-config-wrapper-0.29", "pkg-config", "pkg-config"), ("cmake-minimal-4.4.4", "cmake", "pkg add cmake")] {
            let p = plan(&[("x-1.0", &[name], &at(name)), (name, &[], "")]);
            let steps = tasks(&p, &|_| Have::Nothing, &|there| there == command).unwrap();
            assert!(matches!(steps[0].step, Step::Tool(Tool::Package(names, _)) if names[0] == command), "{name}");
            let refused = tasks(&p, &|_| Have::Nothing, &|_| false).err().unwrap();
            assert!(refused.contains("the sandbox has none") && refused.contains(why), "{refused}");
        }
    }

    #[test]
    fn takes_scripts_from_the_cache_and_builds_programs() {
        // Each name with a hash of its own, as in a store
        let at = |name: &str| format!("/nix/store/{}-{name}", nar::base32(name.as_bytes()).chars().rev().take(32).collect::<String>());
        let names = ["x-1.0", "stdenv-linux", "zlib-1.3", "gettext-1.0", "autoconf-2.73", "perl-5.42", "bash-5.3", "glibc-2.44", "xgcc-16.2"];
        let inputs = |name: &str| -> &[&str] {
            match name {
                "x-1.0" => &names[1..5],
                "autoconf-2.73" => &["stdenv-linux", "perl-5.42", "bash-5.3"],
                "bash-5.3" | "glibc-2.44" | "perl-5.42" => &[],
                "xgcc-16.2" => &["glibc-2.44"],
                _ => &["bash-5.3"],
            }
        };
        let mut p = plan(&names.map(|name| (name, inputs(name), "")));
        let own: Vec<(String, String)> = names.iter().map(|name| (format!("/nix/store/{HASH}-{name}"), at(name))).collect();
        let renamed = |text: &str| own.iter().fold(text.to_owned(), |text, (from, to)| text.replace(from, to));
        p.roots = vec![renamed(&p.roots[0])];
        p.derivations = std::mem::take(&mut p.derivations).into_iter().map(|(path, mut drv)| {
            let name = name_of(&path).to_owned();
            drv.outputs.iter_mut().for_each(|o| o.path = renamed(&o.path));
            drv.input_drvs = drv.input_drvs.into_iter().map(|(input, outputs)| (renamed(&input), outputs)).collect();
            drv.env = [("needs".to_owned(), inputs(&name).iter().map(|name| at(name)).collect::<Vec<_>>().join(" "))].into();
            (renamed(&path), drv)
        }).collect();
        p.sources.insert(at("setup.sh"), json!({ "text": "" }));

        let steps = |record: &dyn Fn(&str) -> Record| -> Result<Vec<(String, Step, usize)>, String> {
            let tasks = tasks_with(&p, &|_| Have::Nothing, &|_| true, record)?;
            Ok(tasks.iter().map(|t| (name_of(&t.path).to_owned(), t.step, t.ask.len())).filter(|(_, step, _)| !matches!(step, Step::Tool(_))).collect())
        };
        let step = |name: &str, step: Step, ask: usize| (name.to_owned(), step, ask);
        // First it asks, for all but what was asked for and the tools
        assert_eq!(steps(&|_| Record::Unknown).unwrap(), [step("stdenv-linux", Step::Run, 1), step("zlib-1.3", Step::Run, 1),
            step("gettext-1.0", Step::Run, 1), step("autoconf-2.73", Step::Run, 1), step("x-1.0", Step::Run, 0)]);
        // Then it builds what is a program for Linux, but for one of which only scripts are used
        let has = |names: &[&str]| Record::parse(&format!("NarHash: sha256:abc\nReferences: {}\n", names.iter().map(|name| at(name)[11..].to_owned()).collect::<Vec<_>>().join(" ")));
        let record = |path: &str| match name_of(path) {
            "zlib-1.3" => has(&["glibc-2.44"]),
            "gettext-1.0" => has(&["glibc-2.44", "xgcc-16.2", "bash-5.3", "gettext-1.0"]),
            "autoconf-2.73" => has(&["perl-5.42", "bash-5.3", "autoconf-2.73"]),
            "stdenv-linux" => has(&["bash-5.3", "setup.sh"]),
            _ => has(&[]),
        };
        assert_eq!(steps(&record).unwrap(), [step("stdenv-linux", Step::Cached, 0), step("zlib-1.3", Step::Run, 0),
            step("gettext-1.0", Step::Cached, 0), step("autoconf-2.73", Step::Cached, 0), step("x-1.0", Step::Run, 0)]);
        let tasks = tasks_with(&p, &|_| Have::Nothing, &|_| true, &record).unwrap();
        assert_eq!(sources(&p, &tasks).into_iter().collect::<Vec<_>>(), [at("setup.sh")]);
        assert!(tasks.iter().any(|t| name_of(&t.path) == "perl-5.42"), "with the tools it refers to");
        // What refers to something the plan does not know is built
        let strange = |path: &str| if name_of(path) == "autoconf-2.73" { has(&["other-1.0"]) } else { record(path) };
        assert!(steps(&strange).unwrap().contains(&step("autoconf-2.73", Step::Run, 0)));
        assert!(matches!(Record::parse("NarHash: md5:abc\n"), Record::Nothing));
    }

    #[test]
    fn runs_a_python_tool_from_its_source_alone() {
        let at = |name: &str| format!("/nix/store/{HASH}-{name}");
        let mut p = plan(&[
            ("x-1.0", &["meson-1.12.1"], &at("meson-1.12.1")), ("meson-1.12.1", &["python3.13-setuptools-80", "source.tar.gz"], &at("python3.13-setuptools-80")),
            ("python3.13-setuptools-80", &["glibc-2.44"], &at("glibc-2.44")), ("glibc-2.44", &[], ""), ("source.tar.gz", &[], ""),
        ]);
        let meson = format!("{}.drv", at("meson-1.12.1"));
        assert!(tasks(&p, &|_| Have::Nothing, &|_| false).err().unwrap().contains("names no source"));
        for (key, value) in [("src", at("source.tar.gz")), ("__json", json!({ "src": at("source.tar.gz") }).to_string())] {
            p.derivations.get_mut(&meson).unwrap().env = [(key.to_owned(), value)].into();
            let tasks = tasks(&p, &|_| Have::Nothing, &|_| false).unwrap();
            assert_eq!(tasks.iter().map(|t| (name_of(&t.path), matches!(t.step, Step::Ask), matches!(t.step, Step::Tool(Tool::Python("meson", ..))))).collect::<Vec<_>>(),
                [("source.tar.gz", true, false), ("meson-1.12.1", false, true), ("x-1.0", false, false)]);
        }
    }

    #[test]
    fn stands_nothing_in_for_glibcs_locales_and_refuses_glibc() {
        let at = |name: &str| format!("/nix/store/{HASH}-{name}");
        let p = plan(&[("x-1.0", &["glibc-locales-2.42"], &at("glibc-locales-2.42")), ("glibc-locales-2.42", &["glibc-2.44"], ""), ("glibc-2.44", &[], "")]);
        let tasks = tasks(&p, &|_| Have::Nothing, &|_| true).unwrap();
        assert_eq!(tasks.iter().map(|t| (name_of(&t.path), t.step)).collect::<Vec<_>>(),
            [("glibc-locales-2.42", Step::Tool(Tool::Commands(&[]))), ("x-1.0", Step::Run)]);
        let p = plan(&[("x-1.0", &["glibc-2.44"], &at("glibc-2.44")), ("glibc-2.44", &[], "")]);
        assert!(super::tasks(&p, &|_| Have::Nothing, &|_| true).err().unwrap().contains("needs glibc, and"));
    }

    #[test]
    fn knows_a_tool_by_its_name() {
        for name in ["gnused-4.10", "gnused-static-4.10", "bootstrap-stage1-gcc-wrapper-16.2.0", "bootstrap-stage-xgcc-gcc-wrapper-16.2.0", "bootstrap-coreutils-musl-9.11"] {
            assert!(tool_of(&format!("/nix/store/{HASH}-{name}.drv")).is_some(), "{name}");
        }
        for name in ["bootstrap-stage1-stdenv-linux", "gnu-config-2024-01-01"] {
            assert!(tool_of(&format!("/nix/store/{HASH}-{name}.drv")).is_none(), "{name}");
        }
    }
}
