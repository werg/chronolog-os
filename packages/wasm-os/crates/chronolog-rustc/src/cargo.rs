//! Real Cargo package builder, dependency graph resolver, and test runner
//! (`new`, `init`, `check`, `build`, `run`, `test`, `clean`) backed by Rust 1.90.0 (`/pkg/mrustc`).
//!
//! Features:
//! - Full TOML `Cargo.toml` parsing (`[package]`, `[lib]`, `[[bin]]`, `[workspace]`,
//!   `[workspace.dependencies]`, `[features]`, `[dependencies]`, `[dev-dependencies]`,
//!   `[build-dependencies]`, `[target.'cfg(...)'.dependencies]`).
//! - Real multi-crate separate compilation into `target/<profile>/deps/lib<crate>.rlib`
//!   with recursive transitive dependency resolution and SemVer matching.
//! - Crates from crates.io, each checked against its checksum (registry.rs).
//! - Real `build.rs` compilation and execution with full `CARGO_*` environment variables.
//! - `Cargo.lock` is read, kept and written at the top of the workspace (lock.rs).

use crate::lock::{Key, Lock, CRATES_IO};
use crate::registry::Registry;
use crate::toml::{self, SemVer, Value};
use crate::{compile_file, os, parse_cfg_flag, CompileOptions, RUSTC_VERSION};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Clone, Debug, Default)]
struct DepSpec {
    /// Key name in `[dependencies]` (alias used in Rust code).
    alias: String,
    /// Actual crate package name (`package = "..."` or `alias`).
    package: String,
    version: Option<String>,
    path: Option<String>,
    /// Where else it is to come from, which is not supported: `git` or `registry`.
    elsewhere: Option<&'static str>,
    default_features: bool,
    features: Vec<String>,
    optional: bool,
}

#[derive(Clone, Debug, Default)]
struct Manifest {
    dir: PathBuf,
    name: String,
    version: String,
    edition: String,
    lib_name: Option<String>,
    lib_path: Option<String>,
    is_proc_macro: bool,
    bins: Vec<(String, String)>,
    workspace_exclude: Vec<String>,
    has_lib: bool,
    has_build_rs: bool,
    build_rs_path: PathBuf,
    deps: Vec<DepSpec>,
    dev_deps: Vec<DepSpec>,
    build_deps: Vec<DepSpec>,
    /// The packages of all dependencies, those of other targets too.
    dep_names: Vec<String>,
    workspace_members: Vec<String>,
    workspace_deps: BTreeMap<String, DepSpec>,
    features: BTreeMap<String, Vec<String>>,
}

fn str_list(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_dep_entry(
    alias: &str,
    val: &Value,
    ws_deps: &BTreeMap<String, DepSpec>,
) -> DepSpec {
    let mut d = DepSpec {
        alias: alias.to_string(),
        package: alias.to_string(),
        default_features: true,
        ..Default::default()
    };
    match val {
        Value::Str(ver) => {
            d.version = Some(ver.clone());
        }
        Value::Table(t) => {
            if t.get("workspace").and_then(Value::as_bool) == Some(true) {
                if let Some(ws) = ws_deps.get(alias) {
                    d = ws.clone();
                    d.alias = alias.to_string();
                }
            }
            if let Some(p) = t.get("package").and_then(Value::as_str) {
                d.package = p.to_string();
            }
            if let Some(v) = t.get("version").and_then(Value::as_str) {
                d.version = Some(v.to_string());
            }
            if let Some(p) = t.get("path").and_then(Value::as_str) {
                d.path = Some(p.to_string());
            }
            if let Some(from) = ["git", "registry"].into_iter().find(|key| t.contains_key(*key)) {
                d.elsewhere = Some(from);
            }
            if let Some(df) = t
                .get("default-features")
                .or_else(|| t.get("default_features"))
                .and_then(Value::as_bool)
            {
                d.default_features = df;
            }
            if let Some(opt) = t.get("optional").and_then(Value::as_bool) {
                d.optional = opt;
            }
            let extra = str_list(t.get("features"));
            for f in extra {
                if !d.features.contains(&f) {
                    d.features.push(f);
                }
            }
        }
        _ => {}
    }
    d
}

/// Evaluate a `[target.'cfg(...)']` key for our `wasm32-wasip1` target.
fn target_cfg_matches_wasi(key: &str) -> bool {
    let k = key.trim();
    if k == "wasm32-wasip1" || k == "wasm32-unknown-wasip1" || k == "wasm32-wasi" {
        return true;
    }
    let Some(inner) = k.strip_prefix("cfg(").and_then(|s| s.strip_suffix(')')) else {
        return false;
    };
    eval_target_cfg(inner.trim())
}

fn eval_target_cfg(expr: &str) -> bool {
    let e = expr.trim();
    if let Some(rest) = e.strip_prefix("not(").and_then(|s| s.strip_suffix(')')) {
        return !eval_target_cfg(rest);
    }
    if let Some(rest) = e.strip_prefix("all(").and_then(|s| s.strip_suffix(')')) {
        return split_cfg_args(rest).into_iter().all(|a| eval_target_cfg(&a));
    }
    if let Some(rest) = e.strip_prefix("any(").and_then(|s| s.strip_suffix(')')) {
        return split_cfg_args(rest).into_iter().any(|a| eval_target_cfg(&a));
    }
    if let Some((lhs, rhs)) = e.split_once('=') {
        let k = lhs.trim();
        let v = rhs.trim().trim_matches('"').trim_matches('\'');
        match k {
            "target_arch" => v == "wasm32",
            "target_os" => v == "wasi",
            "target_env" => v == "p1",
            "target_family" => v == "wasm",
            "target_pointer_width" => v == "32",
            "target_endian" => v == "little",
            "target_vendor" => v == "unknown",
            "panic" => v == "unwind",
            _ => false,
        }
    } else {
        matches!(e, "wasm" | "wasi")
    }
}

fn split_cfg_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (i, ch) in s.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                out.push(s[start..i].trim().to_string());
                start = i + 1;
            }
            _ => {}
        }
    }
    let tail = s[start..].trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

fn parse_manifest(path: &Path, ws_deps: &BTreeMap<String, DepSpec>) -> Result<Manifest, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("error: failed to read `{}`: {e}", path.display()))?;
    let doc = toml::parse(&text)
        .map_err(|e| format!("error: failed to parse `{}`: {e}", path.display()))?;
    let dir = path.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();

    let mut m = Manifest {
        dir: dir.clone(),
        edition: "2021".into(),
        ..Default::default()
    };

    if let Some(ws) = doc.get("workspace").and_then(Value::as_table) {
        m.workspace_members = str_list(ws.get("members"));
        m.workspace_exclude = str_list(ws.get("exclude"));
        if let Some(wdeps) = ws.get("dependencies").and_then(Value::as_table) {
            for (k, v) in wdeps {
                m.workspace_deps.insert(k.clone(), parse_dep_entry(k, v, ws_deps));
            }
        }
    }

    let eff_ws = if m.workspace_deps.is_empty() {
        ws_deps
    } else {
        &m.workspace_deps
    };

    if let Some(pkg) = doc.get("package").and_then(Value::as_table) {
        m.name = pkg.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        m.version = pkg
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("0.0.0")
            .to_string();
        if let Some(ed) = pkg.get("edition").and_then(Value::as_str) {
            m.edition = ed.to_string();
        }
        // `version.workspace = true`
        let inherits = |key: &str| pkg.get(key).and_then(|v| v.get("workspace")).and_then(Value::as_bool) == Some(true);
        if inherits("version") || inherits("edition") {
            let (top, ws) = find_workspace(&dir).ok_or_else(|| format!("error: `{}` inherits from a workspace, and there is none", path.display()))?;
            let of = |key: &str| ws.get("package").and_then(|package| package.get(key)).and_then(Value::as_str).map(str::to_string)
                .ok_or_else(|| format!("error: `workspace.package.{key}` is not in `{}`", top.join("Cargo.toml").display()));
            if inherits("version") { m.version = of("version")?; }
            if inherits("edition") { m.edition = of("edition")?; }
        }
        if let Some(b) = pkg.get("build").and_then(Value::as_str) {
            m.build_rs_path = dir.join(b);
            m.has_build_rs = m.build_rs_path.exists();
        } else if pkg.get("build").and_then(Value::as_bool) != Some(false) {
            let def = dir.join("build.rs");
            if def.exists() {
                m.build_rs_path = def;
                m.has_build_rs = true;
            }
        }
    }

    if let Some(lib) = doc.get("lib").and_then(Value::as_table) {
        m.lib_name = lib.get("name").and_then(Value::as_str).map(String::from);
        m.lib_path = lib.get("path").and_then(Value::as_str).map(String::from);
        m.is_proc_macro = lib
            .get("proc-macro")
            .or_else(|| lib.get("proc_macro"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
    }

    if let Some(bins) = doc.get("bin").and_then(Value::as_array) {
        for b in bins {
            if let Some(bt) = b.as_table() {
                let bname = bt
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&m.name)
                    .to_string();
                let bpath = bt
                    .get("path")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| format!("src/bin/{bname}.rs"));
                m.bins.push((bname, bpath));
            }
        }
    }

    if let Some(feats) = doc.get("features").and_then(Value::as_table) {
        for (k, v) in feats {
            m.features.insert(k.clone(), str_list(Some(v)));
        }
    }

    let collect_deps = |tbl: Option<&BTreeMap<String, Value>>, dst: &mut Vec<DepSpec>| {
        if let Some(t) = tbl {
            for (k, v) in t {
                dst.push(parse_dep_entry(k, v, eff_ws));
            }
        }
    };

    collect_deps(doc.get("dependencies").and_then(Value::as_table), &mut m.deps);
    collect_deps(doc.get("dev-dependencies").and_then(Value::as_table), &mut m.dev_deps);
    collect_deps(doc.get("build-dependencies").and_then(Value::as_table), &mut m.build_deps);

    let other_targets = doc.get("target").and_then(Value::as_table).into_iter().flatten().filter_map(|(_, target)| target.as_table());
    for table in std::iter::once(&doc).chain(other_targets) {
        for kind in ["dependencies", "dev-dependencies", "build-dependencies"] {
            for (alias, dep) in table.get(kind).and_then(Value::as_table).into_iter().flatten() {
                m.dep_names.push(parse_dep_entry(alias, dep, eff_ws).package);
            }
        }
    }

    if let Some(targets) = doc.get("target").and_then(Value::as_table) {
        for (tkey, tval) in targets {
            if target_cfg_matches_wasi(tkey) {
                if let Some(tt) = tval.as_table() {
                    collect_deps(tt.get("dependencies").and_then(Value::as_table), &mut m.deps);
                    collect_deps(tt.get("dev-dependencies").and_then(Value::as_table), &mut m.dev_deps);
                    collect_deps(tt.get("build-dependencies").and_then(Value::as_table), &mut m.build_deps);
                }
            }
        }
    }

    if m.name.is_empty() && m.workspace_members.is_empty() {
        return Err(format!("error: missing `package.name` in `{}`", path.display()));
    }

    let lib_file = m
        .lib_path
        .as_deref()
        .map(|p| dir.join(p))
        .unwrap_or_else(|| dir.join("src/lib.rs"));
    m.has_lib = lib_file.exists();
    if m.bins.is_empty() && dir.join("src/main.rs").exists() {
        m.bins.push((m.name.clone(), "src/main.rs".into()));
    }
    Ok(m)
}

fn find_manifest_dir() -> Result<PathBuf, String> {
    let mut cur = os::current_dir();
    loop {
        if cur.join("Cargo.toml").exists() {
            return Ok(cur);
        }
        if !cur.pop() {
            return Err("error: could not find `Cargo.toml` in current or any parent directory".into());
        }
    }
}

/// The top of the workspace that a package belongs to, and the `[workspace]` there.
fn find_workspace(package: &Path) -> Option<(PathBuf, BTreeMap<String, Value>)> {
    // (a path to a dependency goes up and down again)
    let mut dir = PathBuf::new();
    for part in package.components() {
        match part {
            std::path::Component::ParentDir => { dir.pop(); }
            std::path::Component::CurDir => {}
            part => dir.push(part),
        }
    }
    for top in dir.ancestors() {
        let Some(doc) = std::fs::read_to_string(top.join("Cargo.toml")).ok().and_then(|text| toml::parse(&text).ok()) else { continue };
        let Some(ws) = doc.get("workspace").and_then(Value::as_table) else { continue };
        if !str_list(ws.get("exclude")).iter().any(|path| dir.starts_with(top.join(path))) { return Some((top.to_path_buf(), ws.clone())); }
    }
    None
}

fn find_workspace_deps(pkg_dir: &Path) -> BTreeMap<String, DepSpec> {
    let mut cur = pkg_dir.to_path_buf();
    while cur.pop() {
        let toml_path = cur.join("Cargo.toml");
        if toml_path.exists() {
            if let Ok(m) = parse_manifest(&toml_path, &BTreeMap::new()) {
                if !m.workspace_deps.is_empty() {
                    return m.workspace_deps;
                }
            }
        }
    }
    BTreeMap::new()
}

pub fn run_cargo(args: &[String]) -> Result<i32, String> {
    let cmd = args.first().map(String::as_str).unwrap_or("--help");
    match cmd {
        "-V" | "--version" | "version" => {
            println!("cargo {RUSTC_VERSION} (chronolog wasm32-wasip1)");
            Ok(0)
        }
        "-h" | "--help" | "help" => {
            println!(
                "Chronolog OS Cargo {RUSTC_VERSION} (wasm32-wasip1)\n\nUsage: cargo <command> [options]\n\nCommands:\n  new <path> [--lib]   Create a new Rust package\n  init [--lib]         Create a new package in an existing directory\n  check                Analyze the current package without linking\n  build [--release]    Compile the current package to WebAssembly\n  run [--release]      Build and execute a binary of the package\n  test [--release]     Build and run #[test] unit tests\n  clean                Remove the target directory\n\nOptions: --features <list>, --all-features, --no-default-features, --bin <name>, --lib, --workspace, -p <package>, --locked, --offline, --frozen"
            );
            Ok(0)
        }
        "new" => cmd_new(&args[1..]),
        "init" => cmd_init(&args[1..]),
        "clean" => {
            let root = find_manifest_dir()?;
            let target = root.join("target");
            if target.exists() {
                std::fs::remove_dir_all(&target).map_err(|e| format!("clean failed: {e}"))?;
            }
            Ok(0)
        }
        "check" | "build" | "run" | "test" => cmd_build_like(cmd, &args[1..]),
        other => Err(format!("error: no such subcommand: `{other}`")),
    }
}

/// What `new` and `init` are asked for: whether a library, a name other than the directory's, the edition and the path.
#[derive(Debug, PartialEq)]
struct NewPackage {
    is_lib: Option<bool>,
    name: Option<String>,
    edition: String,
    path: Option<String>,
}

fn parse_new(args: &[String]) -> Result<NewPackage, String> {
    let mut new = NewPackage { is_lib: None, name: None, edition: "2021".into(), path: None };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (option, attached) = option_of(arg);
        match option {
            "--lib" => new.is_lib = Some(true),
            "--bin" => new.is_lib = Some(false),
            "-q" | "--quiet" | "-v" | "--verbose" => {}
            "--name" => new.name = Some(value_of(option, attached, &mut args)?),
            "--edition" => new.edition = value_of(option, attached, &mut args)?,
            // (no repository is made)
            "--vcs" => { value_of(option, attached, &mut args)?; }
            _ if arg.starts_with('-') || new.path.is_some() => return Err(format!("error: unexpected argument '{arg}'")),
            _ => new.path = Some(arg.clone()),
        }
    }
    Ok(new)
}

/// An argument's option, and the value attached to it: `--features=a`.
fn option_of(arg: &str) -> (&str, Option<String>) {
    match arg.split_once('=') {
        Some((option, value)) if option.starts_with("--") => (option, Some(value.to_string())),
        _ => (arg, None),
    }
}

fn value_of(option: &str, attached: Option<String>, args: &mut std::slice::Iter<String>) -> Result<String, String> {
    attached.or_else(|| args.next().cloned()).ok_or_else(|| format!("error: a value is required for '{option}'"))
}

fn cmd_new(args: &[String]) -> Result<i32, String> {
    let new = parse_new(args)?;
    let path = new.path.as_deref().ok_or("usage: cargo new <path> [--lib] [--name <name>]")?;
    let dir = os::resolve_path(Path::new(path));
    if dir.symlink_metadata().is_ok() {
        return Err(format!("error: destination `{}` already exists\n\nUse `cargo init` to initialize the directory", dir.display()));
    }
    write_skeleton(&dir, &new)
}

fn cmd_init(args: &[String]) -> Result<i32, String> {
    let new = parse_new(args)?;
    let dir = new.path.as_deref().map_or_else(os::current_dir, |path| os::resolve_path(Path::new(path)));
    if dir.join("Cargo.toml").exists() {
        return Err("error: `cargo init` cannot be run on existing Cargo packages".into());
    }
    write_skeleton(&dir, &new)
}

/// Writes `Cargo.toml`, and a first source file where there is none.
fn write_skeleton(dir: &Path, new: &NewPackage) -> Result<i32, String> {
    let name = match &new.name {
        Some(name) => name.as_str(),
        None => dir.file_name().and_then(|s| s.to_str()).unwrap_or("app"),
    };
    if name.is_empty() || name.starts_with(|c: char| c.is_ascii_digit()) || !name.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("error: invalid character in package name: `{name}`\nUse --name to give it another name than its directory's"));
    }
    let (main, lib) = (dir.join("src/main.rs"), dir.join("src/lib.rs"));
    let is_lib = new.is_lib.unwrap_or_else(|| lib.exists() && !main.exists());
    std::fs::create_dir_all(dir.join("src")).map_err(|e| e.to_string())?;
    let (source, text) = if is_lib {
        (lib, "pub fn add(left: i64, right: i64) -> i64 {\n    left + right\n}\n\n#[test]\nfn it_works() {\n    let result = add(2, 2);\n    assert_eq!(result, 4);\n}\n")
    } else {
        (main, "fn main() {\n    println!(\"Hello, world!\");\n}\n")
    };
    if !source.exists() {
        std::fs::write(&source, text).map_err(|e| e.to_string())?;
    }
    let toml = format!("[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"{}\"\n\n[dependencies]\n", new.edition);
    std::fs::write(dir.join("Cargo.toml"), toml).map_err(|e| e.to_string())?;
    eprintln!("     Created {} `{name}` package", if is_lib { "library" } else { "binary (application)" });
    Ok(0)
}

/// Expand active features for a manifest, returning:
/// - `active_features`: set of enabled feature names on this crate
/// - `enabled_optional_deps`: set of optional dependency aliases enabled via `dep:foo` or `foo`
/// - `dep_extra_features`: map from dep alias -> extra features enabled via `dep/feat` or `dep?/feat`
fn resolve_features(
    manifest: &Manifest,
    use_default: bool,
    requested: &[String],
) -> (BTreeSet<String>, BTreeSet<String>, BTreeMap<String, Vec<String>>) {
    let mut active: BTreeSet<String> = BTreeSet::new();
    let mut enabled_opt: BTreeSet<String> = BTreeSet::new();
    let mut dep_feats: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut queue: Vec<String> = Vec::new();

    if use_default && manifest.features.contains_key("default") {
        queue.push("default".into());
    }
    for f in requested {
        queue.push(f.clone());
    }

    let opt_dep_names: BTreeSet<&str> = manifest
        .deps
        .iter()
        .filter(|d| d.optional)
        .map(|d| d.alias.as_str())
        .collect();

    while let Some(feat) = queue.pop() {
        if let Some(dep) = feat.strip_prefix("dep:") {
            enabled_opt.insert(dep.to_string());
            continue;
        }
        if let Some((dep_part, sub_feat)) = feat.split_once('/') {
            let (dep, weak) = dep_part
                .strip_suffix('?')
                .map(|d| (d, true))
                .unwrap_or((dep_part, false));
            if !weak && opt_dep_names.contains(dep) {
                enabled_opt.insert(dep.to_string());
            }
            dep_feats
                .entry(dep.to_string())
                .or_default()
                .push(sub_feat.to_string());
            continue;
        }
        if opt_dep_names.contains(feat.as_str()) {
            enabled_opt.insert(feat.clone());
        }
        if !active.insert(feat.clone()) {
            continue;
        }
        if let Some(implied) = manifest.features.get(&feat) {
            for imp in implied {
                queue.push(imp.clone());
            }
        }
    }
    (active, enabled_opt, dep_feats)
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}

/// Recursively compute the newest modification time of Rust sources & `Cargo.toml` under `dir`.
fn newest_source_mtime(dir: &Path) -> Option<SystemTime> {
    let mut newest: Option<SystemTime> = file_mtime(&dir.join("Cargo.toml"));
    let mut stack = vec![dir.join("src")];
    if dir.join("build.rs").exists() {
        if let Some(mt) = file_mtime(&dir.join("build.rs")) {
            newest = Some(newest.map_or(mt, |cur| cur.max(mt)));
        }
    }
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if let Some(mt) = file_mtime(&p) {
                newest = Some(newest.map_or(mt, |cur| cur.max(mt)));
            }
        }
    }
    newest
}

fn artifact_is_fresh(
    artifact: &Path,
    extra_outputs: &[PathBuf],
    stamp_path: &Path,
    expected_stamp: &str,
    src_newest: Option<SystemTime>,
    dep_paths: &[(String, PathBuf)],
) -> bool {
    let Some(art_mtime) = file_mtime(artifact) else {
        return false;
    };
    for p in extra_outputs {
        if !p.exists() {
            return false;
        }
    }
    let Ok(cur_stamp) = std::fs::read_to_string(stamp_path) else {
        return false;
    };
    if cur_stamp != expected_stamp {
        return false;
    }
    if let Some(src_mt) = src_newest {
        if art_mtime < src_mt {
            return false;
        }
    }
    for (_, dp) in dep_paths {
        if let Some(dmt) = file_mtime(dp) {
            if art_mtime < dmt {
                return false;
            }
        }
    }
    true
}

fn format_build_stamp(
    edition: &str,
    opt_level: u8,
    crate_type: &str,
    cfgs: &BTreeMap<String, Option<String>>,
    externs: &[(String, PathBuf)],
) -> String {
    let mut s = format!("ed={edition}\nopt={opt_level}\nty={crate_type}\n");
    for (k, v) in cfgs {
        match v {
            Some(val) => s.push_str(&format!("cfg={k}={val}\n")),
            None => s.push_str(&format!("cfg={k}\n")),
        }
    }
    for (n, p) in externs {
        s.push_str(&format!("ext={n}={}\n", p.display()));
    }
    s
}

fn run_build_script(
    manifest: &Manifest,
    deps_dir: &Path,
    out_dir: &Path,
    profile: &str,
    opt_level: u8,
    active_features: &BTreeSet<String>,
    build_externs: &[(String, PathBuf)],
    cfgs: &mut BTreeMap<String, Option<String>>,
    extra_env: &mut Vec<(String, String)>,
    link_libs: &mut Vec<String>,
    lib_dirs: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if !manifest.has_build_rs {
        return Ok(());
    }
    let pkg_out = out_dir.join("build").join(&manifest.name);
    std::fs::create_dir_all(&pkg_out).map_err(|e| e.to_string())?;
    let build_bin = pkg_out.join("build-script-build");
    let cap_file = pkg_out.join("build-script.out");
    let stamp_file = pkg_out.join(".build-script.stamp");

    let mut script_env = package_env(manifest, &pkg_out, profile, opt_level, active_features);
    let mut stamp = format!("profile={profile}\nopt={opt_level}\ned={}\n", manifest.edition);
    for f in active_features {
        stamp.push_str(&format!("feat={f}\n"));
    }
    for (n, p) in build_externs {
        stamp.push_str(&format!("bext={n}={}\n", p.display()));
    }

    let mut newest = file_mtime(&manifest.build_rs_path);
    if let Some(mt) = file_mtime(&manifest.dir.join("Cargo.toml")) {
        newest = Some(newest.map_or(mt, |cur| cur.max(mt)));
    }
    let bin_fresh = artifact_is_fresh(&build_bin, &[], &stamp_file, &stamp, newest, build_externs);
    if !bin_fresh {
        compile_file(&CompileOptions {
            input: manifest.build_rs_path.clone(),
            output: build_bin.clone(),
            crate_name: Some("build_script_build".into()),
            crate_type: "bin".into(),
            edition: manifest.edition.clone(),
            opt_level: 0,
            lib_dirs: vec![deps_dir.to_path_buf()],
            externs: build_externs.to_vec(),
            extra_env: script_env.clone(),
            run_borrowck: false,
            ..Default::default()
        })?;
        let _ = std::fs::write(&stamp_file, &stamp);
    }

    let out_fresh = bin_fresh
        && file_mtime(&cap_file)
            .zip(file_mtime(&build_bin))
            .is_some_and(|(o, b)| o >= b);
    if !out_fresh {
        let sh = if Path::new("/bin/sh").exists() { "/bin/sh" } else { "sh" };
        let cmd_str = format!("'{}' > '{}'", build_bin.display(), cap_file.display());
        script_env.push(("OUT_DIR".into(), pkg_out.to_string_lossy().to_string()));
        let rc = os::run_with_env(
            sh,
            &["sh".into(), "-c".into(), cmd_str],
            &manifest.dir.to_string_lossy(),
            &script_env,
        )?;
        if rc != 0 {
            let _ = std::fs::remove_file(&cap_file);
            return Err(format!("error: build script for `{}` exited with status {rc}", manifest.name));
        }
    }
    extra_env.push(("OUT_DIR".into(), pkg_out.to_string_lossy().to_string()));
    if let Ok(output) = std::fs::read_to_string(&cap_file) {
        for line in output.lines() {
            if let Some(cfg_spec) = line
                .strip_prefix("cargo:rustc-cfg=")
                .or_else(|| line.strip_prefix("cargo::rustc-cfg="))
            {
                parse_cfg_flag(cfg_spec, cfgs);
            } else if let Some(kv) = line
                .strip_prefix("cargo:rustc-env=")
                .or_else(|| line.strip_prefix("cargo::rustc-env="))
            {
                if let Some((k, v)) = kv.split_once('=') {
                    extra_env.push((k.trim().to_string(), v.trim().to_string()));
                }
            } else if let Some(lib) = line
                .strip_prefix("cargo:rustc-link-lib=")
                .or_else(|| line.strip_prefix("cargo::rustc-link-lib="))
            {
                let clean = lib.split_once('=').map(|(_, l)| l).unwrap_or(lib);
                link_libs.push(clean.trim().to_string());
            } else if let Some(dir) = line
                .strip_prefix("cargo:rustc-link-search=")
                .or_else(|| line.strip_prefix("cargo::rustc-link-search="))
            {
                let clean = dir.split_once('=').map(|(_, d)| d).unwrap_or(dir);
                lib_dirs.push(PathBuf::from(clean.trim()));
            }
        }
    }
    Ok(())
}

fn package_env(
    m: &Manifest,
    out_dir: &Path,
    profile: &str,
    opt_level: u8,
    active_features: &BTreeSet<String>,
) -> Vec<(String, String)> {
    let ver = if m.version.is_empty() { "0.1.0" } else { &m.version };
    let sv = SemVer::parse(ver).unwrap_or(SemVer { major: 0, minor: 1, patch: 0 });
    let mut env = vec![
        ("CARGO_MANIFEST_DIR".into(), m.dir.to_string_lossy().to_string()),
        ("CARGO_PKG_NAME".into(), m.name.clone()),
        ("CARGO_PKG_VERSION".into(), ver.to_string()),
        ("CARGO_PKG_VERSION_MAJOR".into(), sv.major.to_string()),
        ("CARGO_PKG_VERSION_MINOR".into(), sv.minor.to_string()),
        ("CARGO_PKG_VERSION_PATCH".into(), sv.patch.to_string()),
        ("CARGO_PKG_VERSION_PRE".into(), String::new()),
        ("CARGO_CRATE_NAME".into(), m.name.replace('-', "_")),
        ("OUT_DIR".into(), out_dir.to_string_lossy().to_string()),
        ("TARGET".into(), "wasm32-wasip1".into()),
        ("HOST".into(), "wasm32-wasip1".into()),
        ("PROFILE".into(), profile.to_string()),
        ("OPT_LEVEL".into(), opt_level.to_string()),
        ("CARGO_CFG_TARGET_ARCH".into(), "wasm32".into()),
        ("CARGO_CFG_TARGET_OS".into(), "wasi".into()),
        ("CARGO_CFG_TARGET_ENV".into(), "p1".into()),
        ("CARGO_CFG_TARGET_FAMILY".into(), "wasm".into()),
        ("CARGO_CFG_TARGET_POINTER_WIDTH".into(), "32".into()),
        ("CARGO_CFG_TARGET_ENDIAN".into(), "little".into()),
        ("CARGO_CFG_TARGET_VENDOR".into(), "unknown".into()),
        ("CARGO_CFG_PANIC".into(), "unwind".into()),
    ];
    for f in active_features {
        let key = format!("CARGO_FEATURE_{}", f.to_ascii_uppercase().replace('-', "_"));
        env.push((key, "1".into()));
    }
    env
}

struct BuildContext {
    deps_dir: PathBuf,
    out_dir: PathBuf,
    profile: String,
    opt_level: u8,
    ws_deps: BTreeMap<String, DepSpec>,
    /// Built dependency artifact paths (`.rlib` or `-plugin`).
    built_deps: BTreeMap<Key, PathBuf>,
    registry: Registry,
    lock: Lock,
    /// `--locked`: what the lock does not have is an error.
    locked: bool,
}

impl BuildContext {
    /// Recursively resolve and compile a dependency crate into `deps/lib<name>.rlib`
    /// (or `deps/lib<name>-plugin` for `[lib] proc-macro = true` crates).
    fn build_dep(
        &mut self,
        parent: &Key,
        parent_dir: &Path,
        dep: &DepSpec,
        extra_features: &[String],
    ) -> Result<(String, PathBuf, Key), String> {
        if let Some(from) = dep.elsewhere.filter(|_| dep.path.is_none()) {
            return Err(format!("error: `{}` is to come from `{from}`, and only crates.io and paths are supported here", dep.package));
        }
        let (dep_dir, resolved_ver, source, checksum) = if let Some(ref rel) = dep.path {
            let d = parent_dir.join(rel);
            let ver = if d.join("Cargo.toml").exists() {
                parse_manifest(&d.join("Cargo.toml"), &self.ws_deps)
                    .map(|m| m.version)
                    .unwrap_or_else(|_| "0.0.0".into())
            } else {
                "0.0.0".into()
            };
            (d, ver, None, None)
        } else {
            let ver_req = dep.version.as_deref().unwrap_or("*");
            let source = Some(CRATES_IO.to_string());
            let key = match self.lock.find(parent, &dep.package, ver_req) {
                Some(key) => key.clone(),
                None if self.locked => return Err(self.lock.needs_update()),
                None => Key { name: dep.package.clone(), version: self.registry.choose(&dep.package, ver_req)?, source: source.clone() },
            };
            let crate_ = self.registry.get(&key.name, &key.version, self.lock.checksum(&key))?;
            // (an old lock may lack the checksum, which is no reason to refuse it)
            (crate_.dir, key.version, key.source, crate_.checksum.filter(|_| !self.locked))
        };

        let manifest = if dep_dir.join("Cargo.toml").exists() {
            parse_manifest(&dep_dir.join("Cargo.toml"), &self.ws_deps)?
        } else {
            // Minimal crate without Cargo.toml (just src/lib.rs in registry cache)
            Manifest {
                dir: dep_dir.clone(),
                name: dep.package.clone(),
                version: resolved_ver.clone(),
                edition: "2021".into(),
                has_lib: dep_dir.join("src/lib.rs").exists(),
                ..Default::default()
            }
        };

        let mut req_feats = dep.features.clone();
        for f in extra_features {
            if !req_feats.contains(f) {
                req_feats.push(f.clone());
            }
        }
        let (active_feats, enabled_opt, sub_dep_feats) =
            resolve_features(&manifest, dep.default_features, &req_feats);

        let crate_name = manifest
            .lib_name
            .clone()
            .unwrap_or_else(|| manifest.name.replace('-', "_"));
        let lib_rs = manifest
            .lib_path
            .as_deref()
            .map(|p| manifest.dir.join(p))
            .unwrap_or_else(|| manifest.dir.join("src/lib.rs"));

        let key = Key { name: if source.is_some() { dep.package.clone() } else { manifest.name.clone() }, version: resolved_ver.clone(), source };
        if let Some(artifact) = self.built_deps.get(&key) {
            return Ok((dep.alias.replace('-', "_"), artifact.clone(), key));
        }

        // Build transitive dependencies first
        let mut child_externs: Vec<(String, PathBuf)> = Vec::new();
        let mut children: BTreeSet<Key> = BTreeSet::new();
        for sub in &manifest.deps {
            if sub.optional && !enabled_opt.contains(&sub.alias) {
                continue;
            }
            let extra = sub_dep_feats.get(&sub.alias).map(Vec::as_slice).unwrap_or(&[]);
            let (alias_ident, rlib, child) = self.build_dep(&key, &manifest.dir, sub, extra)?;
            child_externs.push((alias_ident, rlib));
            children.insert(child);
        }

        // Build any build-dependencies for this dep's build.rs
        let mut build_externs: Vec<(String, PathBuf)> = Vec::new();
        if manifest.has_build_rs {
            for bd in &manifest.build_deps {
                let (alias_ident, rlib, child) = self.build_dep(&key, &manifest.dir, bd, &[])?;
                build_externs.push((alias_ident, rlib));
                children.insert(child);
            }
        }
        // What a crate of crates.io depends on never changes
        self.lock.update(&key, checksum, &children, key.source.is_none().then_some(manifest.dep_names.as_slice()));

        let mut cfgs: BTreeMap<String, Option<String>> = BTreeMap::new();
        for f in &active_feats {
            cfgs.insert(format!("feature={f}"), None);
        }
        let mut extra_env = package_env(&manifest, &self.out_dir, &self.profile, self.opt_level, &active_feats);
        let mut link_libs = Vec::new();
        let mut lib_dirs = vec![self.deps_dir.clone()];

        if manifest.has_build_rs {
            run_build_script(
                &manifest,
                &self.deps_dir,
                &self.out_dir,
                &self.profile,
                self.opt_level,
                &active_feats,
                &build_externs,
                &mut cfgs,
                &mut extra_env,
                &mut link_libs,
                &mut lib_dirs,
            )?;
        }

        let (crate_type, artifact_path, extra_outputs) = if manifest.is_proc_macro {
            let p = self.deps_dir.join(format!("lib{crate_name}-plugin"));
            let hir = PathBuf::from(format!("{}.hir", p.display()));
            ("proc-macro", p, vec![hir])
        } else {
            let p = self.deps_dir.join(format!("lib{crate_name}.rlib"));
            let hir = PathBuf::from(format!("{}.hir", p.display()));
            let obj = PathBuf::from(format!("{}.o", p.display()));
            ("rlib", p, vec![hir, obj])
        };

        let stamp_path = self.deps_dir.join(format!(".{crate_name}.stamp"));
        // Every version of a crate is built to the same file, and the sources of another may be older than it
        let stamp = format!("ver={resolved_ver}\n{}", format_build_stamp(&manifest.edition, self.opt_level, crate_type, &cfgs, &child_externs));
        let src_newest = newest_source_mtime(&manifest.dir);

        if !artifact_is_fresh(&artifact_path, &extra_outputs, &stamp_path, &stamp, src_newest, &child_externs) {
            eprintln!(
                "   Compiling {} v{} ({})",
                manifest.name,
                resolved_ver,
                manifest.dir.display()
            );
            compile_file(&CompileOptions {
                input: lib_rs,
                output: artifact_path.clone(),
                crate_name: Some(crate_name),
                crate_type: crate_type.into(),
                edition: manifest.edition.clone(),
                opt_level: self.opt_level,
                lib_dirs,
                externs: child_externs,
                link_libs,
                cfgs,
                extra_env,
                run_borrowck: false,
                ..Default::default()
            })?;
            let _ = std::fs::write(&stamp_path, &stamp);
        }

        self.built_deps.insert(key.clone(), artifact_path.clone());
        Ok((dep.alias.replace('-', "_"), artifact_path, key))
    }
}

/// What `check`, `build`, `run` and `test` are asked for.
#[derive(Debug, Default, PartialEq)]
struct BuildOptions {
    release: bool,
    no_default_features: bool,
    all_features: bool,
    features: Vec<String>,
    bin: Option<String>,
    lib_only: bool,
    workspace: bool,
    locked: bool,
    offline: bool,
    packages: Vec<String>,
    /// For the program or the tests.
    passthrough: Vec<String>,
}

fn parse_options(cmd: &str, args: &[String]) -> Result<BuildOptions, String> {
    let mut options = BuildOptions::default();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (option, attached) = option_of(arg);
        match option {
            "--" => options.passthrough.extend(args.by_ref().cloned()),
            "--release" | "-r" => options.release = true,
            "--no-default-features" => options.no_default_features = true,
            "--all-features" => options.all_features = true,
            "--features" | "-F" => {
                let list = value_of(option, attached, &mut args)?;
                options.features.extend(list.split([',', ' ']).filter(|s| !s.is_empty()).map(String::from));
            }
            "--bin" => options.bin = Some(value_of(option, attached, &mut args)?),
            "--lib" => options.lib_only = true,
            "--locked" => options.locked = true,
            "--offline" => options.offline = true,
            "--frozen" => (options.locked, options.offline) = (true, true),
            "--workspace" | "--all" => options.workspace = true,
            "--package" | "-p" => options.packages.push(value_of(option, attached, &mut args)?),
            "--target" => {
                let target = value_of(option, attached, &mut args)?;
                if target != "wasm32-wasip1" { return Err(format!("error: this builds for wasm32-wasip1 only, not for {target}")); }
            }
            "-j" | "--jobs" | "--color" => { value_of(option, attached, &mut args)?; }
            // (all binaries are built anyway)
            "-q" | "--quiet" | "-v" | "-vv" | "--verbose" | "--bins" => {}
            _ if arg.strip_prefix("-j").is_some_and(|n| n.parse::<u32>().is_ok()) => {}
            _ if arg.starts_with('-') => return Err(format!("error: option '{option}' is not supported here")),
            _ if cmd == "test" => options.passthrough.push(arg.clone()),
            _ if cmd == "run" => {
                // The program's arguments begin
                options.passthrough.push(arg.clone());
                options.passthrough.extend(args.by_ref().cloned());
            }
            _ => return Err(format!("error: unexpected argument '{arg}'")),
        }
    }
    Ok(options)
}

/// The directories of a workspace's members. The last part of a member's path may have one `*`.
fn member_dirs(root: &Path, manifest: &Manifest) -> Result<Vec<PathBuf>, String> {
    let excluded: Vec<PathBuf> = manifest.workspace_exclude.iter().map(|path| root.join(path)).collect();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for member in &manifest.workspace_members {
        let member = member.trim_end_matches('/');
        let found = match member.split_once('*') {
            None => {
                let dir = root.join(member);
                if !dir.join("Cargo.toml").exists() {
                    return Err(format!("error: failed to load manifest for workspace member `{}`: it has no Cargo.toml", dir.display()));
                }
                vec![dir]
            }
            Some((_, after)) if after.contains(['*', '/']) => return Err(format!("error: the workspace member `{member}` is a pattern that is not supported here")),
            Some((before, after)) => {
                let (parent, start) = before.rsplit_once('/').unwrap_or(("", before));
                let parent = root.join(parent);
                let entries = std::fs::read_dir(&parent).map_err(|e| format!("error: workspace member `{member}`: {}: {e}", parent.display()))?;
                let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|name| name.len() >= start.len() + after.len() && name.starts_with(start) && name.ends_with(after)).collect();
                names.sort();
                names.iter().map(|name| parent.join(name)).filter(|dir| dir.join("Cargo.toml").exists()).collect()
            }
        };
        for dir in found {
            if !excluded.contains(&dir) && !dirs.contains(&dir) { dirs.push(dir); }
        }
    }
    Ok(dirs)
}

fn cmd_build_like(cmd: &str, args: &[String]) -> Result<i32, String> {
    let options = parse_options(cmd, args)?;
    let root = find_manifest_dir()?;
    let ws_deps = find_workspace_deps(&root);
    let manifest = parse_manifest(&root.join("Cargo.toml"), &ws_deps)?;
    let is_virtual = manifest.name.is_empty();
    if !is_virtual && !options.workspace && options.packages.is_empty() {
        return build_package(&root, &ws_deps, cmd, &options);
    }

    let member_deps = if manifest.workspace_deps.is_empty() { &ws_deps } else { &manifest.workspace_deps };
    let mut dirs = member_dirs(&root, &manifest)?;
    if !is_virtual && !dirs.contains(&root) { dirs.insert(0, root.clone()); }
    let mut chosen = dirs.iter().map(|dir| parse_manifest(&dir.join("Cargo.toml"), member_deps)).collect::<Result<Vec<_>, _>>()?;
    if let Some(unknown) = options.packages.iter().find(|name| !chosen.iter().any(|m| m.name == **name)) {
        return Err(format!("error: package(s) `{unknown}` not found in workspace `{}`", root.display()));
    }
    if !options.packages.is_empty() { chosen.retain(|m| options.packages.contains(&m.name)); }
    if let Some(bin) = &options.bin {
        chosen.retain(|m| m.bins.iter().any(|(name, _)| name == bin));
        if chosen.is_empty() { return Err(format!("error: no bin target named `{bin}`")); }
    }
    if cmd == "run" {
        chosen.retain(|m| !m.bins.is_empty());
        if chosen.len() != 1 {
            let bins: Vec<&str> = chosen.iter().flat_map(|m| m.bins.iter().map(|(name, _)| name.as_str())).collect();
            return Err(match bins.is_empty() {
                true => "error: a bin target must be available for `cargo run`".into(),
                false => format!("error: `cargo run` could not determine which binary to run. Use the `--bin` option to specify a binary.\navailable binaries: {}", bins.join(", ")),
            });
        }
    }
    for member in &chosen {
        let code = build_package(&member.dir, member_deps, cmd, &options)?;
        if code != 0 { return Ok(code); }
    }
    Ok(0)
}

fn build_package(
    root: &Path,
    ws_deps: &BTreeMap<String, DepSpec>,
    cmd: &str,
    options: &BuildOptions,
) -> Result<i32, String> {
    let manifest = parse_manifest(&root.join("Cargo.toml"), ws_deps)?;
    let BuildOptions { release, no_default_features, all_features, features, bin: bin_filter, lib_only, passthrough, .. } = options;
    let (release, no_default_features) = (*release, *no_default_features);
    let mut extra_features = features.clone();
    if *all_features {
        extra_features.extend(manifest.features.keys().cloned());
    }
    if *lib_only && !manifest.has_lib {
        return Err(format!("error: no library targets found in package `{}`", manifest.name));
    }
    if let Some(wanted) = bin_filter.as_ref().filter(|wanted| !manifest.bins.iter().any(|(name, _)| name == *wanted)) {
        return Err(format!("error: no bin target named `{wanted}`"));
    }
    if cmd == "run" && bin_filter.is_none() && manifest.bins.len() != 1 {
        let bins: Vec<&str> = manifest.bins.iter().map(|(name, _)| name.as_str()).collect();
        return Err(match bins.is_empty() {
            true => "error: a bin target must be available for `cargo run`".into(),
            false => format!("error: `cargo run` could not determine which binary to run. Use the `--bin` option to specify a binary.\navailable binaries: {}", bins.join(", ")),
        });
    }

    let profile = if release { "release" } else { "debug" };
    let opt_level = if release { 2 } else { 0 };
    let out_dir = root.join("target").join(profile);
    let deps_dir = out_dir.join("deps");
    std::fs::create_dir_all(&deps_dir).map_err(|e| e.to_string())?;

    let (active_feats, enabled_opt, dep_extra_feats) =
        resolve_features(&manifest, !no_default_features, &extra_features);

    let mut ctx = BuildContext {
        deps_dir: deps_dir.clone(),
        out_dir: out_dir.clone(),
        profile: profile.to_string(),
        opt_level,
        ws_deps: ws_deps.clone(),
        built_deps: BTreeMap::new(),
        registry: Registry::new(options.offline),
        lock: Lock::open(&find_workspace(root).map_or_else(|| root.to_path_buf(), |(top, _)| top).join("Cargo.lock"))?,
        locked: options.locked,
    };
    let key = Key { name: manifest.name.clone(), version: manifest.version.clone(), source: None };

    // Build all normal dependencies (and dev-dependencies when running `cargo test`)
    let mut externs: Vec<(String, PathBuf)> = Vec::new();
    let mut root_deps: BTreeSet<Key> = BTreeSet::new();

    for dep in &manifest.deps {
        if dep.optional && !enabled_opt.contains(&dep.alias) {
            continue;
        }
        let extra = dep_extra_feats.get(&dep.alias).map(Vec::as_slice).unwrap_or(&[]);
        let (alias_ident, path, dep_key) = ctx.build_dep(&key, root, dep, extra)?;
        externs.push((alias_ident, path));
        root_deps.insert(dep_key);
    }

    if cmd == "test" {
        for dep in &manifest.dev_deps {
            let (alias_ident, path, dep_key) = ctx.build_dep(&key, root, dep, &[])?;
            externs.push((alias_ident, path));
            root_deps.insert(dep_key);
        }
    }

    // Build build-dependencies and run `build.rs`
    let mut build_externs: Vec<(String, PathBuf)> = Vec::new();
    if manifest.has_build_rs {
        for bd in &manifest.build_deps {
            let (alias_ident, path, dep_key) = ctx.build_dep(&key, root, bd, &[])?;
            build_externs.push((alias_ident, path));
            root_deps.insert(dep_key);
        }
    }
    ctx.lock.update(&key, None, &root_deps, Some(&manifest.dep_names));
    ctx.lock.save(options.locked)?;

    let mut cfgs: BTreeMap<String, Option<String>> = BTreeMap::new();
    for f in &active_feats {
        cfgs.insert(format!("feature={f}"), None);
    }
    let mut extra_env = package_env(&manifest, &out_dir, profile, opt_level, &active_feats);
    let mut link_libs: Vec<String> = Vec::new();
    let mut lib_dirs: Vec<PathBuf> = vec![deps_dir.clone()];

    if manifest.has_build_rs {
        run_build_script(
            &manifest,
            &deps_dir,
            &out_dir,
            profile,
            opt_level,
            &active_feats,
            &build_externs,
            &mut cfgs,
            &mut extra_env,
            &mut link_libs,
            &mut lib_dirs,
        )?;
    }

    let lib_crate_name = manifest
        .lib_name
        .clone()
        .unwrap_or_else(|| manifest.name.replace('-', "_"));
    let lib_entry = manifest
        .lib_path
        .as_deref()
        .map(|p| root.join(p))
        .unwrap_or_else(|| root.join("src/lib.rs"));

    // For `cargo test`, test the library crate (if present) and/or binary crate(s).
    if cmd == "test" {
        let mut ran_any = false;
        if manifest.has_lib {
            // Also compile lib rlib if bins exist so bin tests can use `lib_crate_name`
            if !manifest.bins.is_empty() {
                let lib_rlib = deps_dir.join(format!("lib{lib_crate_name}.rlib"));
                let stamp_path = deps_dir.join(format!(".{lib_crate_name}.stamp"));
                let stamp = format_build_stamp(&manifest.edition, opt_level, "rlib", &cfgs, &externs);
                let extra_out = vec![
                    PathBuf::from(format!("{}.hir", lib_rlib.display())),
                    PathBuf::from(format!("{}.o", lib_rlib.display())),
                ];
                if !artifact_is_fresh(&lib_rlib, &extra_out, &stamp_path, &stamp, newest_source_mtime(root), &externs) {
                    compile_file(&CompileOptions {
                        input: lib_entry.clone(),
                        output: lib_rlib.clone(),
                        crate_name: Some(lib_crate_name.clone()),
                        crate_type: "rlib".into(),
                        edition: manifest.edition.clone(),
                        opt_level,
                        lib_dirs: lib_dirs.clone(),
                        externs: externs.clone(),
                        link_libs: link_libs.clone(),
                        cfgs: cfgs.clone(),
                        extra_env: extra_env.clone(),
                        ..Default::default()
                    })?;
                    let _ = std::fs::write(&stamp_path, &stamp);
                }
                externs.push((lib_crate_name.clone(), lib_rlib));
            }
            let lib_src = std::fs::read_to_string(&lib_entry).unwrap_or_default();
            if lib_src.contains("#[test]") || manifest.bins.is_empty() || *lib_only {
                let test_bin = out_dir.join(format!("{}-lib-test", manifest.name));
                eprintln!(
                    "   Compiling {} v{} ({})",
                    manifest.name, manifest.version, root.display()
                );
                compile_file(&CompileOptions {
                    input: lib_entry.clone(),
                    output: test_bin.clone(),
                    crate_name: Some(lib_crate_name.clone()),
                    crate_type: "bin".into(),
                    edition: manifest.edition.clone(),
                    test_mode: true,
                    opt_level,
                    lib_dirs: lib_dirs.clone(),
                    externs: externs.clone(),
                    link_libs: link_libs.clone(),
                    cfgs: cfgs.clone(),
                    extra_env: extra_env.clone(),
                    ..Default::default()
                })?;
                eprintln!("    Finished `{profile}` target(s)");
                let bin_str = test_bin.to_string_lossy().to_string();
                let mut run_args = vec![bin_str.clone()];
                run_args.extend(passthrough.iter().cloned());
                eprintln!("     Running `{bin_str}`");
                let rc = os::run(&bin_str, &run_args, &os::current_dir().to_string_lossy())?;
                if rc != 0 {
                    return Ok(rc);
                }
                ran_any = true;
            }
        }
        for (bname, brel) in &manifest.bins {
            if *lib_only { break; }
            if let Some(wanted) = bin_filter {
                if bname != wanted {
                    continue;
                }
            }
            let bpath = root.join(brel);
            let bsrc = std::fs::read_to_string(&bpath).unwrap_or_default();
            if !bsrc.contains("#[test]") && ran_any {
                continue;
            }
            let test_bin = out_dir.join(format!("{bname}-test"));
            eprintln!(
                "   Compiling {} v{} ({})",
                manifest.name, manifest.version, root.display()
            );
            compile_file(&CompileOptions {
                input: bpath,
                output: test_bin.clone(),
                crate_name: Some(bname.replace('-', "_")),
                crate_type: "bin".into(),
                edition: manifest.edition.clone(),
                test_mode: true,
                opt_level,
                lib_dirs: lib_dirs.clone(),
                externs: externs.clone(),
                link_libs: link_libs.clone(),
                cfgs: cfgs.clone(),
                extra_env: extra_env.clone(),
                ..Default::default()
            })?;
            eprintln!("    Finished `{profile}` target(s)");
            let bin_str = test_bin.to_string_lossy().to_string();
            let mut run_args = vec![bin_str.clone()];
            run_args.extend(passthrough.iter().cloned());
            eprintln!("     Running `{bin_str}`");
            let rc = os::run(&bin_str, &run_args, &os::current_dir().to_string_lossy())?;
            if rc != 0 {
                return Ok(rc);
            }
            ran_any = true;
        }
        if !ran_any {
            return Err("error: no `src/main.rs` or `src/lib.rs` found".into());
        }
        return Ok(0);
    }

    // If package has both `src/lib.rs` and binary target(s), compile `src/lib.rs` as an rlib first!
    if manifest.has_lib && !manifest.bins.is_empty() {
        let lib_rlib = deps_dir.join(format!("lib{lib_crate_name}.rlib"));
        let stamp_path = deps_dir.join(format!(".{lib_crate_name}.stamp"));
        let stamp = format_build_stamp(&manifest.edition, opt_level, "rlib", &cfgs, &externs);
        let extra_out = vec![
            PathBuf::from(format!("{}.hir", lib_rlib.display())),
            PathBuf::from(format!("{}.o", lib_rlib.display())),
        ];
        if cmd == "check"
            || !artifact_is_fresh(&lib_rlib, &extra_out, &stamp_path, &stamp, newest_source_mtime(root), &externs)
        {
            eprintln!(
                "   {} {} v{} ({})",
                if cmd == "check" { "Checking" } else { "Compiling" },
                manifest.name,
                manifest.version,
                root.display()
            );
            compile_file(&CompileOptions {
                input: lib_entry.clone(),
                output: lib_rlib.clone(),
                crate_name: Some(lib_crate_name.clone()),
                crate_type: "rlib".into(),
                edition: manifest.edition.clone(),
                check_only: cmd == "check",
                opt_level,
                lib_dirs: lib_dirs.clone(),
                externs: externs.clone(),
                link_libs: link_libs.clone(),
                cfgs: cfgs.clone(),
                extra_env: extra_env.clone(),
                ..Default::default()
            })?;
            if cmd != "check" {
                let _ = std::fs::write(&stamp_path, &stamp);
            }
        }
        externs.push((lib_crate_name.clone(), lib_rlib));
    }

    let mut targets: Vec<(String, PathBuf, &str)> = Vec::new();
    if !*lib_only {
        for (name, rel) in manifest.bins.iter().filter(|(name, _)| bin_filter.as_ref().is_none_or(|wanted| wanted == name)) {
            targets.push((name.clone(), root.join(rel), "bin"));
        }
    }
    if targets.is_empty() {
        if !manifest.has_lib { return Err("error: no `src/main.rs` or `src/lib.rs` found".into()); }
        targets.push((lib_crate_name.clone(), lib_entry.clone(), if manifest.is_proc_macro { "proc-macro" } else { "rlib" }));
    }

    eprintln!(
        "   {} {} v{} ({})",
        if cmd == "check" { "Checking" } else { "Compiling" },
        manifest.name,
        manifest.version,
        root.display()
    );
    let mut built = PathBuf::new();
    for (target_name, input, crate_type) in targets {
        built = match crate_type {
            "proc-macro" => out_dir.join(format!("lib{target_name}-plugin")),
            "rlib" => out_dir.join(format!("lib{target_name}.rlib")),
            _ => out_dir.join(&target_name),
        };
        compile_file(&CompileOptions {
            input,
            output: built.clone(),
            crate_name: Some(target_name.replace('-', "_")),
            crate_type: crate_type.into(),
            edition: manifest.edition.clone(),
            check_only: cmd == "check",
            test_mode: false,
            opt_level,
            lib_dirs: lib_dirs.clone(),
            externs: externs.clone(),
            link_libs: link_libs.clone(),
            cfgs: cfgs.clone(),
            extra_env: extra_env.clone(),
            ..Default::default()
        })?;
    }
    eprintln!("    Finished `{profile}` target(s)");

    if cmd == "run" {
        let bin_str = built.to_string_lossy().to_string();
        let mut run_args = vec![bin_str.clone()];
        run_args.extend(passthrough.iter().cloned());
        let cwd = os::current_dir().to_string_lossy().to_string();
        eprintln!("     Running `{bin_str}`");
        return os::run(&bin_str, &run_args, &cwd);
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &[&str]) -> Vec<String> { line.iter().map(|a| a.to_string()).collect() }

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chronolog_cargo_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn options_take_their_values_and_unknown_ones_are_refused() {
        let run = parse_options("run", &args(&["--features=a,b", "--bin=x", "-j4", "-F", "c", "first", "--release"])).unwrap();
        assert_eq!(run, BuildOptions { features: args(&["a", "b", "c"]), bin: Some("x".into()), passthrough: args(&["first", "--release"]), ..Default::default() });
        let test = parse_options("test", &args(&["name", "-r", "-p", "app", "--", "--nocapture"])).unwrap();
        assert_eq!(test, BuildOptions { release: true, packages: args(&["app"]), passthrough: args(&["name", "--nocapture"]), ..Default::default() });
        for line in [&["--lock"][..], &["--manifest-path", "x"], &["extra"], &["--bin"], &["--target", "x86_64-unknown-linux-gnu"]] { assert!(parse_options("build", &args(line)).is_err(), "{line:?}"); }
    }

    #[test]
    fn a_member_has_the_version_and_the_lock_of_its_workspace() {
        let dir = temp("inherit");
        std::fs::create_dir_all(dir.join("app")).unwrap();
        std::fs::create_dir_all(dir.join("out")).unwrap();
        std::fs::write(dir.join("Cargo.toml"), "[workspace]\nmembers = [\"app\"]\nexclude = [\"out\"]\n\n[workspace.package]\nversion = \"1.2.3\"\nedition = \"2018\"\n").unwrap();
        std::fs::write(dir.join("app/Cargo.toml"), "[package]\nname = \"app\"\nversion.workspace = true\nedition = { workspace = true }\n\n[dependencies]\nitoa = \"1\"\nours = { git = \"https://e.test/ours\" }\n\n[target.'cfg(windows)'.dependencies]\nw = { package = \"windows-sys\", version = \"0.5\" }\n").unwrap();
        let app = parse_manifest(&dir.join("app/Cargo.toml"), &BTreeMap::new()).unwrap();
        assert_eq!((app.version.as_str(), app.edition.as_str()), ("1.2.3", "2018"));
        // The lock keeps what other targets need, and this builds without it
        assert_eq!(app.dep_names, ["itoa", "ours", "windows-sys"]);
        assert_eq!(app.deps.iter().map(|dep| dep.elsewhere).collect::<Vec<_>>(), [None, Some("git")]);
        assert_eq!(find_workspace(&dir.join("app/../app")).unwrap().0, dir);
        assert!(find_workspace(&dir.join("out")).is_none_or(|(top, _)| top != dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_lock_decides_the_version_and_the_checksum_of_a_crate() {
        use crate::registry::tests::{registry, ITOA, ITOA_SUM};
        let dir = temp("locked");
        let itoa = DepSpec { alias: "itoa".into(), package: "itoa".into(), version: Some("1".into()), default_features: true, ..Default::default() };
        let app = Key { name: "app".into(), version: "0.1.0".into(), source: None };
        let build = |text: Option<&str>, locked: bool| {
            if let Some(text) = text { std::fs::write(dir.join("Cargo.lock"), text).unwrap(); } else { let _ = std::fs::remove_file(dir.join("Cargo.lock")); }
            let (registry, _) = registry("cargo", false, ITOA);
            let mut ctx = BuildContext { deps_dir: dir.clone(), out_dir: dir.clone(), profile: "debug".into(), opt_level: 0, ws_deps: BTreeMap::new(), built_deps: BTreeMap::new(),
                registry, lock: Lock::open(&dir.join("Cargo.lock")).unwrap(), locked };
            // (there is no compiler for it in these tests: it ends where the crate is there)
            let error = ctx.build_dep(&app, &dir, &itoa, &[]).unwrap_err();
            (error, ctx.lock.packages.into_iter().map(|(key, entry)| (key.version, entry.checksum)).collect::<Vec<_>>())
        };
        assert!(build(None, true).0.contains("--locked"));
        assert_eq!(build(None, false).1, [("1.0.19".to_string(), Some(ITOA_SUM.to_string()))]);
        let locked = |version: &str, sum: &str| format!("version = 4\n\n[[package]]\nname = \"itoa\"\nversion = \"{version}\"\nsource = \"{CRATES_IO}\"\nchecksum = \"{sum}\"\n");
        assert!(build(Some(&locked("1.0.19", &"0".repeat(64))), false).0.contains("checksum"));
        assert!(build(Some(&locked("1.0.18", "0")), true).0.contains("itoa-1.0.18.crate"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_package_replaces_nothing() {
        let dir = temp("new");
        assert!(cmd_new(&args(&[dir.to_str().unwrap()])).unwrap_err().contains("already exists"));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/lib.rs"), "// mine").unwrap();
        cmd_init(&args(&["--name", "kept", dir.to_str().unwrap()])).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("src/lib.rs")).unwrap(), "// mine");
        assert!(!dir.join("src/main.rs").exists() && std::fs::read_to_string(dir.join("Cargo.toml")).unwrap().contains("name = \"kept\""));
        assert!(cmd_init(&args(&[dir.to_str().unwrap()])).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn workspace_members_may_be_a_pattern_and_must_be_there() {
        let dir = temp("members");
        for name in ["crates/b", "crates/a", "crates/out"] {
            std::fs::create_dir_all(dir.join(name)).unwrap();
            std::fs::write(dir.join(name).join("Cargo.toml"), "").unwrap();
        }
        std::fs::create_dir_all(dir.join("crates/docs")).unwrap();
        let mut manifest = Manifest { workspace_members: args(&["crates/*"]), workspace_exclude: args(&["crates/out"]), ..Default::default() };
        assert_eq!(member_dirs(&dir, &manifest).unwrap(), [dir.join("crates/a"), dir.join("crates/b")]);
        manifest.workspace_members = args(&["gone"]);
        assert!(member_dirs(&dir, &manifest).unwrap_err().contains("gone"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_proc_macro_manifest() {
        let dir = std::env::temp_dir().join(format!("chronolog_cargo_pm_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(dir.join("src"));
        std::fs::write(dir.join("src/lib.rs"), "").unwrap();
        let manifest_path = dir.join("Cargo.toml");
        std::fs::write(
            &manifest_path,
            "[package]\nname = \"my-macros\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[lib]\nproc-macro = true\n",
        )
        .unwrap();
        let m = parse_manifest(&manifest_path, &BTreeMap::new()).unwrap();
        assert!(m.is_proc_macro);
        assert!(m.has_lib);
        assert_eq!(m.name, "my-macros");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn incremental_dep_cache_respects_stamp_and_outputs() {
        let dir = std::env::temp_dir().join(format!("chronolog_cargo_cache_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(dir.join("src"));
        let src = dir.join("src/lib.rs");
        std::fs::write(&src, "pub fn f() -> i32 { 1 }\n").unwrap();
        let art = dir.join("libfoo.rlib");
        let hir = dir.join("libfoo.rlib.hir");
        let obj = dir.join("libfoo.rlib.o");
        let stamp = dir.join(".foo.stamp");
        std::fs::write(&art, "").unwrap();
        std::fs::write(&hir, "").unwrap();
        std::fs::write(&obj, "").unwrap();
        std::fs::write(&stamp, "stamp_v1").unwrap();
        let newest = newest_source_mtime(&dir);
        assert!(artifact_is_fresh(&art, &[hir.clone(), obj.clone()], &stamp, "stamp_v1", newest, &[]));
        assert!(!artifact_is_fresh(&art, &[hir.clone(), obj.clone()], &stamp, "stamp_v2", newest, &[]));
        let _ = std::fs::remove_file(&obj);
        assert!(!artifact_is_fresh(&art, &[hir, obj], &stamp, "stamp_v1", newest, &[]));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
