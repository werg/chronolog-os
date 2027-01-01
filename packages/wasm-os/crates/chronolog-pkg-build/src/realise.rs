//! Making what the plan names, in `/nix/store`: programs of the sandbox in the place of the tools a
//! build starts with, sources, and each derivation's outputs by running its builder as Nix does.

use crate::aterm::{name_of, Derivation};
use crate::plan::{fetching, in_the_os, only_scripts, source_of, sources, tasks_with, wanted_outputs, Have, Plan, Record, Step, Task, Tool, BINARY_TOOLS};
use crate::{nar, os};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};

const STORE: &str = "/nix/store";
const WORK: &str = "/tmp/build";
const HOOK: &str = include_str!("cc/setup-hook");
const SITE: &str = include_str!("cc/config.site");
const CC: &str = include_str!("cc/cc.sh");
const CURL: &str = include_str!("cc/curl.sh");
/// The compiler's names, and the program of the OS each is.
const COMPILERS: &[(&str, &str)] = &[("cc", "cc"), ("gcc", "cc"), ("clang", "cc"), ("c++", "c++"), ("g++", "c++"), ("clang++", "c++")];

/// The archives of the cache, by their endings, and what unpacks each.
const ARCHIVES: &[(&str, &str)] = &[("nar.zst", "/bin/zstd"), ("nar.xz", "/bin/xz"), ("nar", "")];

pub enum Done<'b> {
    /// The derivation that was asked for: its outputs are in the store.
    Built(&'b Derivation),
    Wanted(Vec<Wanted>),
}

/// A file to download first.
pub struct Wanted {
    pub name: String,
    pub from: From,
}

pub enum From {
    /// nixpkgs' cache, which names it by this store path.
    Cache(String),
    /// The cache's record of this store path.
    Record(String),
    /// Any of these, each of which has the whole file.
    Addresses(Vec<String>),
}

pub struct Builder {
    pub plan: Plan,
    /// Where finished outputs stay between runs, each as an archive under its name in the store, and the downloads
    /// (`downloads/`, see main.rs).
    pub kept: PathBuf,
    /// Whether the package's own tests run too, where its recipe has them run.
    pub check: bool,
    /// Whether everything is built here, also what nixpkgs' cache has and serves here.
    pub from_source: bool,
}

fn told(path: &Path) -> impl Fn(std::io::Error) -> String + '_ {
    move |e| format!("{}: {e}", path.display())
}

fn write(path: &Path, bytes: impl AsRef<[u8]>) -> Result<(), String> {
    fs::write(path, bytes).map_err(told(path))
}

fn write_program(path: &Path, text: &str) -> Result<(), String> {
    write(path, text)?;
    os::make_executable(path)
}

fn make_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(told(path))
}

/// Copies a tree with its links, and with what of it is executable. Its files are all of one age
/// (`nar::unpack`).
fn copy(from: &Path, to: &Path) -> Result<(), String> {
    let kind = fs::symlink_metadata(from).map_err(told(from))?.file_type();
    if kind.is_symlink() {
        let target = fs::read_link(from).map_err(told(from))?;
        return os::symlink(&target.to_string_lossy(), to);
    }
    if kind.is_dir() {
        make_dir(to)?;
        for entry in fs::read_dir(from).map_err(told(from))? {
            let entry = entry.map_err(told(from))?;
            copy(&entry.path(), &to.join(entry.file_name()))?;
        }
        return Ok(());
    }
    fs::copy(from, to).map_err(told(from))?;
    if os::is_executable(from) {
        os::make_executable(to)?;
    }
    os::make_old(to).map_err(told(to))
}

/// Removes what is compiled for another computer, programs and libraries, and answers whether there was any.
fn drop_compiled(path: &Path) -> Result<bool, String> {
    let kind = fs::symlink_metadata(path).map_err(told(path))?.file_type();
    if kind.is_dir() {
        let mut any = false;
        for entry in fs::read_dir(path).map_err(told(path))?.collect::<Vec<_>>() {
            any |= drop_compiled(&entry.map_err(told(path))?.path())?;
        }
        return Ok(any);
    }
    if !kind.is_file() {
        return Ok(false);
    }
    let mut start = Vec::new();
    File::open(path).and_then(|file| file.take(8).read_to_end(&mut start)).map_err(told(path))?;
    let compiled = start.starts_with(b"\x7fELF") || start == b"!<arch>\n";
    if compiled {
        fs::remove_file(path).map_err(told(path))?;
    }
    Ok(compiled)
}

fn remove(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(entry) if entry.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => Ok(()),
    }.map_err(told(path))
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// `value` as a word of a shell script.
fn quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// What Nix writes for a structured attribute that a shell variable can hold.
fn shell_word(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(quoted(text)),
        Value::Number(n) => n.as_i64().map(|n| n.to_string()),
        Value::Bool(yes) => Some(if *yes { "1" } else { "''" }.into()),
        Value::Null => Some("''".into()),
        _ => None,
    }
}

/// `.attrs.sh`: the attributes as shell variables.
fn shell_attrs(attrs: &Map<String, Value>) -> String {
    let is_name = |key: &str| !key.is_empty() && !key.starts_with(|c: char| c.is_ascii_digit()) && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let mut out = String::new();
    for (key, value) in attrs.iter().filter(|(key, _)| is_name(key)) {
        let (flag, words): (&str, Option<String>) = match value {
            Value::Array(items) => ("-a ", items.iter().map(|v| shell_word(v).map(|w| w + " ")).collect::<Option<String>>().map(|w| format!("({w})"))),
            Value::Object(items) => ("-A ", items.iter().map(|(k, v)| shell_word(v).map(|w| format!("[{}]={w} ", quoted(k)))).collect::<Option<String>>().map(|w| format!("({w})"))),
            single => ("", shell_word(single)),
        };
        if let Some(words) = words {
            out.push_str(&format!("declare {flag}{key}={words}\n"));
        }
    }
    out
}

/// What a recipe writes, as `builtins.placeholder`, where it means the path of one of its own outputs.
/// Nix puts the path there when the builder starts.
fn placeholder(output: &str) -> String {
    format!("/{}", nar::base32(&Sha256::digest(format!("nix-output:{output}"))))
}

/// `text` with the paths of `drv`'s outputs where it has their placeholders.
fn placed(drv: &Derivation, text: &str) -> String {
    drv.outputs.iter().fold(text.to_owned(), |text, o| text.replace(&placeholder(&o.name), &o.path))
}

/// What tells stdenv to run a package's tests.
const TESTS: [&str; 2] = ["doCheck", "doInstallCheck"];

/// A builder's environment, and the files it finds in its directory `dir`. Without `check` the recipe's tests are off.
fn environment(drv: &Derivation, dir: &str, check: bool) -> Result<(BTreeMap<String, String>, Vec<(String, String)>), String> {
    let mut env: BTreeMap<String, String> = [
        ("PATH", "/path-not-set"), ("HOME", "/homeless-shelter"), ("NIX_STORE", STORE), ("NIX_BUILD_CORES", "1"), ("TERM", "xterm-256color"),
        ("NIX_BUILD_TOP", dir), ("TMPDIR", dir), ("TEMPDIR", dir), ("TMP", dir), ("TEMP", dir), ("PWD", dir),
        // It looks through ELF files for the build directory, over named pipes: there are neither here.
        ("noAuditTmpdir", "1"),
    ].map(|(k, v)| (k.to_owned(), v.to_owned())).into();
    let mut files = Vec::new();
    if let Some(attrs) = drv.env.get("__json") {
        let mut attrs: Map<String, Value> = serde_json::from_str(&placed(drv, attrs)).map_err(|e| format!("structured attributes are no JSON: {e}"))?;
        for test in TESTS.iter().filter(|_| !check) {
            attrs.get_mut(*test).map(|on| *on = false.into());
        }
        attrs.insert("outputs".into(), drv.outputs.iter().map(|o| (o.name.clone(), json!(o.path))).collect::<Map<_, _>>().into());
        env.insert("NIX_ATTRS_SH_FILE".into(), format!("{dir}/.attrs.sh"));
        env.insert("NIX_ATTRS_JSON_FILE".into(), format!("{dir}/.attrs.json"));
        files.push((".attrs.sh".into(), shell_attrs(&attrs)));
        files.push((".attrs.json".into(), Value::Object(attrs).to_string()));
    } else {
        let in_files: BTreeSet<&str> = drv.env.get("passAsFile").map(|names| names.split_whitespace().collect()).unwrap_or_default();
        for (key, value) in &drv.env {
            if in_files.contains(key.as_str()) {
                env.insert(format!("{key}Path"), format!("{dir}/.attr-{key}"));
                files.push((format!(".attr-{key}"), placed(drv, value)));
            } else {
                let off = !check && TESTS.contains(&key.as_str());
                env.insert(key.clone(), if off { String::new() } else { placed(drv, value) });
            }
        }
    }
    Ok((env, files))
}

impl Builder {
    /// The archive of an output: one file, since each file kept is a write the log carries out.
    fn kept_at(&self, store_path: &str) -> PathBuf {
        self.kept.join(format!("{}.nar", store_path.rsplit('/').next().unwrap_or(store_path)))
    }

    fn downloads(&self) -> PathBuf {
        self.kept.join("downloads")
    }

    pub fn run(&self) -> Result<Done<'_>, String> {
        let root = self.plan.root()?;
        for dir in [Path::new(STORE), Path::new(WORK), &self.downloads()] {
            make_dir(dir)?;
        }
        let record = |path: &str| self.record(path);
        let (tasks, missing) = loop {
            let tasks = tasks_with(&self.plan, &|drv| self.have(drv), &in_the_os, &record)?;
            let asked: Vec<_> = tasks.iter().flat_map(|t| t.ask.iter().map(|path| Wanted { name: name_of(path).to_owned(), from: From::Record(path.clone()) })).collect();
            if !asked.is_empty() {
                return Ok(Done::Wanted(asked));
            }
            let mut missing = Vec::new();
            let mut all_serve = true;
            for task in tasks.iter().filter(|t| t.step == Step::Cached) {
                let outputs = wanted_outputs(&self.plan, &self.plan.derivations[&task.path], &record)?;
                let to_come: Vec<_> = outputs.iter().filter(|path| self.archive_of(path).is_none()).collect();
                missing.extend(to_come.iter().map(|path| (task.path.clone(), path.to_string())));
                for path in outputs.iter().filter(|path| to_come.is_empty() && !exists(Path::new(path))) {
                    if !self.take(path, only_scripts(&task.path))? {
                        // It is built here, with all of its outputs
                        outputs.iter().try_for_each(|path| remove(Path::new(path)))?;
                        all_serve = false;
                        break;
                    }
                }
            }
            if all_serve {
                break (tasks, missing);
            }
        };
        self.put_sources(&sources(&self.plan, &tasks))?;
        let first = fetching(&self.plan, &tasks);
        let (fetches, rest): (Vec<&Task>, Vec<&Task>) = tasks.iter().partition(|t| first.contains(&t.path));
        let mut wanted: Vec<_> = missing.iter().map(|(_, path)| Wanted { name: name_of(path).to_owned(), from: From::Cache(path.clone()) }).collect();
        let mut waiting: BTreeSet<&String> = missing.iter().map(|(task, _)| task).collect();
        // Derivations that fetch one file in different ways have one output, which is made or asked for once
        let outputs = |task: &Task| self.plan.derivations[&task.path].outputs.iter().map(|o| o.path.as_str()).collect::<Vec<_>>();
        let (mut made, mut awaited) = (BTreeSet::new(), BTreeSet::new());
        for task in fetches {
            if made.contains(&outputs(task)) {
                continue;
            }
            if waiting.contains(&task.path) || awaited.contains(&outputs(task)) || task.needs.iter().any(|need| waiting.contains(need)) {
                waiting.insert(&task.path);
                continue;
            }
            if let Some(from) = self.make(task)? {
                waiting.insert(&task.path);
                awaited.insert(outputs(task));
                wanted.push(Wanted { name: name_of(&task.path).to_owned(), from });
            } else {
                made.insert(outputs(task));
            }
        }
        if !wanted.is_empty() {
            return Ok(Done::Wanted(wanted));
        }
        for task in rest {
            if made.insert(outputs(task)) {
                self.make(task)?;
            }
        }
        Ok(Done::Built(&self.plan.derivations[root]))
    }

    fn have(&self, drv: &Derivation) -> Have {
        let archive = |ending: &str| drv.output("out").is_some_and(|o| exists(&self.archive_at(&o.path, ending)));
        if drv.outputs.iter().all(|o| !o.path.is_empty() && exists(&self.kept_at(&o.path))) {
            Have::Outputs
        } else if ARCHIVES.iter().any(|(ending, _)| archive(ending)) {
            Have::Archive
        } else if archive("absent") {
            Have::NoArchive
        } else {
            Have::Nothing
        }
    }

    fn record(&self, store_path: &str) -> Record {
        if self.from_source || exists(&self.archive_at(store_path, "absent")) {
            return Record::Nothing;
        }
        fs::read_to_string(self.archive_at(store_path, "narinfo")).map_or(Record::Unknown, |text| Record::parse(&text))
    }

    fn archive_of(&self, store_path: &str) -> Option<(PathBuf, &'static str)> {
        ARCHIVES.iter().map(|(ending, unpack)| (self.archive_at(store_path, ending), *unpack)).find(|(file, _)| exists(file))
    }

    /// The bytes of the archive under `store_path` as Nix makes it, which the cache has packed.
    fn read_archive(&self, store_path: &str) -> Result<Vec<u8>, String> {
        let name = name_of(store_path);
        let (mut file, unpack) = self.archive_of(store_path).ok_or_else(|| format!("the archive of {name} is gone"))?;
        if !unpack.is_empty() {
            let plain = PathBuf::from(format!("{WORK}/archive"));
            let to = File::create(&plain).map_err(told(&plain))?;
            let status = os::run(unpack, &["-dc".into(), file.to_string_lossy().into_owned()], &BTreeMap::new(), "/", Some(&to))?;
            if status != 0 {
                return Err(format!("the archive of {name} was not unpacked (status {status})"));
            }
            file = plain;
        }
        fs::read(&file).map_err(told(&file))
    }

    /// Puts an output from the cache in the store, or answers that it does not serve here: it holds
    /// what a compiler made for another computer. Where only scripts are used, that is left out.
    fn take(&self, store_path: &str, scripts: bool) -> Result<bool, String> {
        let (name, to) = (name_of(store_path), Path::new(store_path));
        let Record::Has { nar_hash, .. } = self.record(store_path) else { return Err(format!("the record of {name} is gone")) };
        let archive = self.read_archive(store_path)?;
        if nar::base32(&Sha256::digest(&archive)) != nar_hash {
            return Err(format!("{name} is not what nixpkgs' cache signed"));
        }
        nar::unpack(&archive, to).map_err(|e| format!("the archive of {name} is damaged: {e}"))?;
        if drop_compiled(to)? && !scripts {
            write(&self.archive_at(store_path, "absent"), "")?;
            return Ok(false);
        }
        println!("took {name} from nixpkgs' cache");
        Ok(true)
    }

    fn archive_at(&self, store_path: &str, ending: &str) -> PathBuf {
        let hash = store_path.strip_prefix("/nix/store/").and_then(|name| name.get(..32)).unwrap_or(store_path);
        self.downloads().join(format!("{hash}.{ending}"))
    }

    /// Does one task. Answers from where a file is to be downloaded first.
    fn make(&self, task: &Task) -> Result<Option<From>, String> {
        let drv = &self.plan.derivations[&task.path];
        let name = name_of(&task.path);
        match task.step {
            Step::Kept => {
                for output in &drv.outputs {
                    let kept = self.kept_at(&output.path);
                    nar::unpack(&fs::read(&kept).map_err(told(&kept))?, Path::new(&output.path)).map_err(|e| format!("the kept {name} is damaged: {e}"))?;
                }
                return Ok(None);
            }
            Step::Tool(tool) => {
                let curl = CURL.replace("@DOWNLOADS@", &self.downloads().to_string_lossy()).replace("@WANTED@", &format!("{WORK}/wanted"));
                for output in &drv.outputs {
                    put_tool(Path::new(&output.path), tool, &curl, &|| source_of(drv))?;
                }
                return Ok(None);
            }
            Step::Cached => return Ok(None),
            Step::Ask => {
                let output = drv.output("out").ok_or_else(|| format!("{name} has no output"))?;
                return Ok(Some(From::Cache(output.path.clone())));
            }
            Step::Archive => {
                let output = drv.output("out").ok_or_else(|| format!("{name} has no output"))?;
                nar::unpack(&self.read_archive(&output.path)?, Path::new(&output.path)).map_err(|e| format!("the archive of {name} is damaged: {e}"))?;
            }
            Step::Fetch => {
                let url = drv.env.get("url").ok_or_else(|| format!("{name} has no address"))?;
                let output = drv.output("out").ok_or_else(|| format!("{name} has no output"))?;
                let algo = output.algo.trim_start_matches("r:");
                let mut addresses = vec![url.clone()];
                if !output.algo.starts_with("r:") {
                    addresses.push(format!("https://tarballs.nixos.org/{algo}/{}", output.hash));
                }
                let at = |address: &String| self.downloads().join(nar::text_hash(address));
                let Some(file) = addresses.iter().map(at).find(|file| exists(file)) else { return Ok(Some(From::Addresses(addresses))) };
                if drv.env.get("unpack").is_some_and(|v| v == "1") {
                    return Err(format!("{name} is an archive that Nix itself unpacks, which is not done here"));
                }
                fs::copy(&file, &output.path).map_err(told(&file))?;
                if drv.env.get("executable").is_some_and(|v| v == "1") {
                    os::make_executable(Path::new(&output.path))?;
                }
            }
            Step::Run => {
                let wanted = PathBuf::from(format!("{WORK}/wanted"));
                let _ = fs::remove_file(&wanted);
                let ended = self.build(&task.path, drv)?;
                let addresses: Vec<String> = fs::read_to_string(&wanted).unwrap_or_default().lines().map(str::to_owned).collect();
                if ended != 0 && drv.is_fixed() && !addresses.is_empty() {
                    let mut seen = BTreeSet::new();
                    return Ok(Some(From::Addresses(addresses.into_iter().filter(|a| seen.insert(a.clone())).collect())));
                }
                if ended != 0 {
                    return Err(format!("{name} was not built: its builder ended with status {ended}"));
                }
            }
        }
        for output in &drv.outputs {
            let path = Path::new(&output.path);
            if !exists(path) {
                return Err(format!("{name} was not built: its builder left no output '{}'", output.name));
            }
            if !output.hash.is_empty() {
                let (algo, archive) = output.algo.strip_prefix("r:").map_or((output.algo.as_str(), false), |algo| (algo, true));
                let found = nar::hash(path, algo, archive, &|path, _| os::is_executable(path))?;
                if found != output.hash {
                    return Err(format!("{name} is not what its recipe names: {algo} {found} instead of {}", output.hash));
                }
            }
            let kept = self.kept_at(&output.path);
            // It has its name once it is whole: a part of it would be taken for the output by the next run
            let part = PathBuf::from(format!("{}.part", kept.display()));
            let written = (|| -> Result<(), String> {
                let mut file = BufWriter::new(File::create(&part).map_err(told(&part))?);
                nar::pack(path, &mut |bytes| file.write_all(bytes), &|path, _| os::is_executable(path))?;
                file.flush().map_err(told(&part))?;
                fs::rename(&part, &kept).map_err(told(&kept))
            })();
            if written.is_err() { let _ = fs::remove_file(&part); }
            written?;
        }
        println!("{} {name}", if drv.is_fixed() { "fetched" } else { "built" });
        Ok(None)
    }

    /// Runs the derivation's builder and answers its exit status. What a root's builder says is this
    /// run's output; what another says is told when it fails.
    fn build(&self, path: &str, drv: &Derivation) -> Result<i32, String> {
        let name = name_of(path);
        let dir = format!("{WORK}/{name}");
        make_dir(Path::new(&dir))?;
        let quiet = !self.plan.roots.iter().any(|root| root == path);
        let (env, files) = environment(drv, &dir, self.check && !quiet)?;
        for (file, text) in files {
            write(&Path::new(&dir).join(file), text)?;
        }
        let log = PathBuf::from(format!("{WORK}/{name}.log"));
        let output = if quiet { Some(File::create(&log).map_err(told(&log))?) } else { None };
        let args: Vec<String> = drv.args.iter().map(|arg| placed(drv, arg)).collect();
        let status = os::run(&drv.builder, &args, &env, &dir, output.as_ref())?;
        drop(output);
        if quiet && status != 0 && !drv.is_fixed() {
            print!("{}", String::from_utf8_lossy(&fs::read(&log).unwrap_or_default()));
        }
        let _ = fs::remove_dir_all(&dir);
        Ok(status)
    }

    fn put_sources(&self, wanted: &BTreeSet<String>) -> Result<(), String> {
        // Files of a source tree, which only `nix` reads
        let mut from_trees = Vec::new();
        for path in wanted {
            let source = self.plan.sources.get(path).ok_or_else(|| format!("the plan lacks {path}"))?;
            let to = Path::new(path);
            if let Some(text) = source["text"].as_str() {
                write(to, text)?;
            } else if let Some(from) = source["from"]["path"].as_str() {
                if source["from"]["package"].is_string() {
                    from_trees.push((path, source));
                    continue;
                }
                copy(Path::new(from), to)?;
                check_source(to, source)?;
            }
        }
        if from_trees.is_empty() {
            return Ok(());
        }
        let read = read_trees(&from_trees)?;
        for ((path, source), read) in from_trees.iter().zip(&read) {
            put_read(Path::new(path), read)?;
            check_source(Path::new(path), source)?;
        }
        Ok(())
    }
}

/// What `nix` reads at each source's place in its tree: a text, or a directory's entries by name.
fn read_trees(wanted: &[(&String, &Value)]) -> Result<Vec<Value>, String> {
    let mut expr = String::from(
        "let read = path: kind: if kind == \"directory\" then builtins.mapAttrs (name: read (path + \"/${name}\")) (builtins.readDir path) else builtins.readFile path;\n\
         at = package: path: let whole = builtins.findFile builtins.nixPath package + path; in read whole (builtins.readFileType whole); in [\n",
    );
    for (_, source) in wanted {
        let text = |value: &Value| json!(value.as_str().unwrap_or_default()).to_string().replace("${", "\\${");
        let path = format!("/{}", source["from"]["path"].as_str().unwrap_or_default());
        expr.push_str(&format!("(at {} {})\n", text(&source["from"]["package"]), text(&json!(path))));
    }
    expr.push(']');
    let (file, out) = (PathBuf::from(format!("{WORK}/sources.nix")), PathBuf::from(format!("{WORK}/sources.json")));
    write(&file, expr)?;
    let output = File::create(&out).map_err(told(&out))?;
    let args = ["eval", "--json", "--file", &file.to_string_lossy()].map(str::to_owned);
    let env = std::env::vars().collect();
    let status = os::run("/pkg/nix", &args, &env, "/", Some(&output))?;
    drop(output);
    let bytes = fs::read(&out).map_err(told(&out))?;
    if status != 0 {
        return Err(format!("the sources were not read: {}", String::from_utf8_lossy(&bytes)));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("the sources were not read: {e}"))
}

fn put_read(to: &Path, read: &Value) -> Result<(), String> {
    match read {
        Value::String(text) => write(to, text),
        Value::Object(entries) => {
            make_dir(to)?;
            entries.iter().try_for_each(|(name, entry)| put_read(&to.join(name), entry))
        }
        _ => Err(format!("{} was not read", to.display())),
    }
}

/// Checks a source against its hash. A tree read as text does not say which files are programs, but
/// its hash does: none, those that begin as a script does, or all.
fn check_source(path: &Path, source: &Value) -> Result<(), String> {
    let Some(sri) = source["hash"].as_str() else { return Ok(()) };
    let (algo, wanted) = nar::from_sri(sri)?;
    let archive = source["method"].as_str() == Some("nar");
    if nar::hash(path, &algo, archive, &|path, _| os::is_executable(path))? == wanted {
        return Ok(());
    }
    let guesses: [fn(&[u8]) -> bool; 2] = [|bytes| bytes.starts_with(b"#!"), |_| true];
    for programs in guesses.into_iter().filter(|_| archive) {
        if nar::hash(path, &algo, archive, &|_, bytes| programs(bytes))? == wanted {
            return make_executable(path, programs);
        }
    }
    let filtered = if source["filtered"].as_bool() == Some(true) { " (its recipe leaves files out, which is not done here)" } else { "" };
    Err(format!("{} is not the source its recipe names{filtered}", path.display()))
}

fn make_executable(path: &Path, programs: fn(&[u8]) -> bool) -> Result<(), String> {
    let kind = fs::symlink_metadata(path).map_err(told(path))?.file_type();
    if kind.is_dir() {
        for entry in fs::read_dir(path).map_err(told(path))? {
            make_executable(&entry.map_err(told(path))?.path(), programs)?;
        }
    } else if kind.is_file() && programs(&fs::read(path).map_err(told(path))?) {
        os::make_executable(path)?;
    }
    Ok(())
}

/// The program of the OS that a tool of a recipe is. The OS's own `sh` is a smaller shell than the one
/// a recipe's bash has under that name.
fn program_of(name: &'static str) -> &'static str {
    if name == "sh" { "bash" } else { name }
}

/// The commands of the OS that the tools among `tasks` are.
pub fn commands(tasks: &[Task]) -> BTreeSet<&'static str> {
    let own = ["sh"]; // of the builder itself, and of its stand-ins
    own.into_iter().chain(tasks.iter().flat_map(|task| match task.step {
        Step::Tool(Tool::Commands(names) | Tool::Package(names, _)) => names.iter().map(|name| program_of(name)).collect(),
        Step::Tool(Tool::Compiler) => COMPILERS.iter().map(|(_, program)| *program).chain(BINARY_TOOLS.iter().copied()).collect(),
        Step::Tool(Tool::Curl) => vec!["cat", "sha256sum"],
        Step::Tool(Tool::Python(..)) => vec!["python3"],
        _ => Vec::new(),
    })).collect()
}

fn put_tool(path: &Path, tool: Tool, curl: &str, source: &dyn Fn() -> Result<String, String>) -> Result<(), String> {
    let bin = path.join("bin");
    make_dir(&bin)?;
    let link = |name: &'static str| os::symlink(&format!("/bin/{}", program_of(name)), &bin.join(name));
    let hooked = |hook: &str| {
        let support = path.join("nix-support");
        make_dir(&support)?;
        write(&support.join("setup-hook"), hook)
    };
    match tool {
        Tool::Commands(names) => names.iter().try_for_each(|name| link(name)),
        Tool::Package(names, hook) => {
            names.iter().try_for_each(|name| link(name))?;
            hooked(hook)
        }
        Tool::Python(name, file, hook) => {
            write_program(&bin.join(name), &format!("#!/bin/sh\nexec /bin/python3 {} \"$@\"\n", quoted(&format!("{}/{file}", source()?))))?;
            hooked(hook)
        }
        Tool::Curl => write_program(&bin.join("curl"), curl),
        Tool::Compiler => {
            for (name, program) in COMPILERS {
                write_program(&bin.join(name), &CC.replace("@PROGRAM@", program))?;
            }
            BINARY_TOOLS.iter().try_for_each(|name| link(name))?;
            hooked(HOOK)?;
            write(&path.join("nix-support/config.site"), SITE)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_recipes_sh_is_bash_and_its_other_tools_have_their_own_names() {
        let dir = std::env::temp_dir().join(format!("pkg-build-tools-{}", std::process::id()));
        let made = put_tool(&dir, Tool::Commands(&["bash", "sh", "sed"]), "", &|| Err("it needs no source".into()));
        let targets = ["bash", "sh", "sed"].map(|name| fs::read_link(dir.join("bin").join(name)).ok());
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(made, Ok(()));
        assert_eq!(targets, ["/bin/bash", "/bin/bash", "/bin/sed"].map(|to| Some(PathBuf::from(to))));
    }

    #[test]
    fn writes_attributes_as_nix_does() {
        let attrs = json!({ "name": "it's", "n": 3, "yes": true, "no": false, "none": null, "list": ["a b", 1], "map": { "x": "y" }, "deep": [["a"]], "a-b": "left out" });
        let text = shell_attrs(attrs.as_object().unwrap());
        let mut lines: Vec<&str> = text.lines().collect();
        lines.sort();
        assert_eq!(lines, ["declare -A map=(['x']='y' )", "declare -a list=('a b' 1 )", "declare n=3", r"declare name='it'\''s'", "declare no=''", "declare none=''", "declare yes=1"]);
    }

    #[test]
    fn gives_a_builder_its_environment_or_files() {
        let drv = Derivation::parse(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("big","text"),("k","v"),("out","/nix/store/a-x"),("passAsFile","big")])"#).unwrap();
        let (env, files) = environment(&drv, "/tmp/build/x", true).unwrap();
        assert_eq!((env["k"].as_str(), env["out"].as_str(), env["bigPath"].as_str()), ("v", "/nix/store/a-x", "/tmp/build/x/.attr-big"));
        assert!(!env.contains_key("big"));
        assert_eq!(files, [(".attr-big".to_owned(), "text".to_owned())]);
        let drv = Derivation::parse(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("__json","{\"k\":\"v\"}")])"#).unwrap();
        let (env, files) = environment(&drv, "/d", true).unwrap();
        assert!(!env.contains_key("k") && env["NIX_ATTRS_SH_FILE"] == "/d/.attrs.sh");
        assert!(files[0].1.contains("declare -A outputs=(['out']='/nix/store/a-x' )"));
    }

    #[test]
    fn leaves_a_recipes_tests_out_unless_they_are_asked_for() {
        let plain = Derivation::parse(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("doCheck","1"),("doInstallCheck","1")])"#).unwrap();
        let whole = Derivation::parse(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("__json","{\"doCheck\":true}")])"#).unwrap();
        for (check, word, shell) in [(false, "", "declare doCheck=''"), (true, "1", "declare doCheck=1")] {
            let (env, _) = environment(&plain, "/d", check).unwrap();
            assert_eq!((env["doCheck"].as_str(), env["doInstallCheck"].as_str()), (word, word));
            let (_, files) = environment(&whole, "/d", check).unwrap();
            assert!(files[0].1.contains(shell), "{}", files[0].1);
            assert!(!files[0].1.contains("doInstallCheck"));
        }
    }

    #[test]
    fn puts_an_outputs_path_where_its_placeholder_is_and_leaves_that_of_an_output_it_lacks() {
        // `nix eval --expr 'builtins.placeholder "out"'`
        let out = "/1rz4g4znpzjwh1xymhjpm42vipw92pr73vdgl6xs1hycac8kf2n9";
        assert_eq!(placeholder("out"), out);
        let other = placeholder("dev");
        let drv = Derivation::parse(&format!(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("big","{out}/big"),("k","{out}/bin {other}"),("passAsFile","big")])"#)).unwrap();
        let (env, files) = environment(&drv, "/d", true).unwrap();
        assert_eq!(env["k"], format!("/nix/store/a-x/bin {other}"));
        assert_eq!(files, [(".attr-big".to_owned(), "/nix/store/a-x/big".to_owned())]);
        let drv = Derivation::parse(&format!(r#"Derive([("out","/nix/store/a-x","","")],[],[],"","/bin/sh",[],[("__json","{{\"k\":\"{out}\"}}")])"#)).unwrap();
        assert!(environment(&drv, "/d", true).unwrap().1[0].1.contains("declare k='/nix/store/a-x'"));
    }

    #[test]
    fn copies_a_tree_with_links_and_programs_and_no_file_newer_than_another() {
        let root = std::env::temp_dir().join(format!("pkg-build-copy-{}", std::process::id()));
        let (from, to) = (root.join("from"), root.join("to"));
        fs::create_dir_all(from.join("bin")).unwrap();
        fs::write(from.join("text"), "text").unwrap();
        write_program(&from.join("bin/run"), "#!/bin/sh\n").unwrap();
        os::symlink("run", &from.join("bin/also")).unwrap();
        copy(&from, &to).unwrap();
        let modified = |file: &str| fs::metadata(to.join(file)).unwrap().modified().unwrap();
        assert_eq!((fs::read_to_string(to.join("text")).unwrap().as_str(), fs::read_link(to.join("bin/also")).unwrap()), ("text", PathBuf::from("run")));
        assert_eq!((os::is_executable(&to.join("bin/run")), os::is_executable(&to.join("text"))), (true, false));
        assert_eq!(modified("text"), modified("bin/run"));
        assert!(copy(&from.join("missing"), &root.join("x")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn takes_a_source_only_with_its_hash() {
        let dir = std::env::temp_dir().join(format!("pkg-build-source-{}", std::process::id()));
        put_read(&dir, &json!({ "run": "#!/bin/sh\n", "a": "text\n" })).unwrap();
        let sum = nar::hash(&dir, "sha256", true, &|_, bytes| bytes.starts_with(b"#!")).unwrap();
        let bytes: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&sum[i * 2..i * 2 + 2], 16).unwrap()).collect();
        let sri = format!("sha256-{}", chronolog_proc_sdk::b64_encode(&bytes));
        let right = check_source(&dir, &json!({ "method": "nar", "hash": sri }));
        let marked = (os::is_executable(&dir.join("run")), os::is_executable(&dir.join("a")));
        let wrong = check_source(&dir, &json!({ "method": "nar", "hash": "sha256-WJG1tSLV3whtD/CxEPvZ0hu0/HFjrzTQgoai6Eb2vgM=" }));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((right, marked), (Ok(()), (true, false)));
        assert!(wrong.unwrap_err().contains("is not the source"));
    }
}
