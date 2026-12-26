//! Real Cargo package builder, dependency graph resolver, and test runner
//! (`new`, `init`, `check`, `build`, `run`, `test`, `clean`) backed by Rust 1.90.0 (`/pkg/mrustc`).
//!
//! Features:
//! - Full TOML `Cargo.toml` parsing (`[package]`, `[lib]`, `[[bin]]`, `[workspace]`,
//!   `[workspace.dependencies]`, `[features]`, `[dependencies]`, `[dev-dependencies]`,
//!   `[build-dependencies]`, `[target.'cfg(...)'.dependencies]`).
//! - Real multi-crate separate compilation into `target/<profile>/deps/lib<crate>.rlib`
//!   with recursive transitive dependency resolution and SemVer matching.
//! - Real `crates.io` fetching (sparse index + `.crate` tarball over `/pkg/chronolog-tools` `curl`)
//!   with offline cache lookup in `$CARGO_HOME/registry/src`.
//! - Real `build.rs` compilation and execution with full `CARGO_*` environment variables.
//! - Deterministic `Cargo.lock` generation.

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
    has_lib: bool,
    has_build_rs: bool,
    build_rs_path: PathBuf,
    deps: Vec<DepSpec>,
    dev_deps: Vec<DepSpec>,
    build_deps: Vec<DepSpec>,
    workspace_members: Vec<String>,
    workspace_deps: BTreeMap<String, DepSpec>,
    features: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug)]
struct ResolvedPkg {
    name: String,
    version: String,
    source: Option<String>,
    dep_names: Vec<String>,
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
            .unwrap_or("0.1.0")
            .to_string();
        if let Some(ed) = pkg.get("edition").and_then(Value::as_str) {
            m.edition = ed.to_string();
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
                "Chronolog OS Cargo {RUSTC_VERSION} (wasm32-wasip1)\n\nUsage: cargo <command> [options]\n\nCommands:\n  new <path> [--lib]   Create a new Rust package\n  init [--lib]         Create a new package in an existing directory\n  check                Analyze the current package without linking\n  build [--release]    Compile the current package to WebAssembly\n  run [--release]      Build and execute a binary of the package\n  test [--release]     Build and run #[test] unit tests\n  clean                Remove the target directory"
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

fn cmd_new(args: &[String]) -> Result<i32, String> {
    let is_lib = args.iter().any(|a| a == "--lib");
    let Some(dir_str) = args.iter().find(|a| !a.starts_with('-')) else {
        return Err("usage: cargo new <path> [--lib]".into());
    };
    let dir = os::resolve_path(Path::new(dir_str));
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("invalid package name")?
        .to_string();
    std::fs::create_dir_all(dir.join("src")).map_err(|e| e.to_string())?;
    write_skeleton(&dir, &name, is_lib)?;
    eprintln!(
        "     Created {} `{name}` package",
        if is_lib { "library" } else { "binary (application)" }
    );
    Ok(0)
}

fn cmd_init(args: &[String]) -> Result<i32, String> {
    let is_lib = args.iter().any(|a| a == "--lib");
    let dir = os::current_dir();
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("app")
        .to_string();
    std::fs::create_dir_all(dir.join("src")).map_err(|e| e.to_string())?;
    write_skeleton(&dir, &name, is_lib)?;
    eprintln!(
        "     Created {} `{name}` package",
        if is_lib { "library" } else { "binary (application)" }
    );
    Ok(0)
}

fn write_skeleton(dir: &Path, name: &str, is_lib: bool) -> Result<(), String> {
    let toml = format!(
        "[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\n"
    );
    std::fs::write(dir.join("Cargo.toml"), toml).map_err(|e| e.to_string())?;
    if is_lib {
        let lib = "pub fn add(left: i64, right: i64) -> i64 {\n    left + right\n}\n\n#[test]\nfn it_works() {\n    let result = add(2, 2);\n    assert_eq!(result, 4);\n}\n";
        std::fs::write(dir.join("src/lib.rs"), lib).map_err(|e| e.to_string())?;
    } else {
        let main = "fn main() {\n    println!(\"Hello, world!\");\n}\n";
        std::fs::write(dir.join("src/main.rs"), main).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn cargo_home() -> PathBuf {
    std::env::var("CARGO_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/mnt/.cargo"))
}

/// Scan `$CARGO_HOME/registry/src` (and one level of index subdirectories like `index.crates.io-*`)
/// for the highest cached version of `package` matching `ver_req`.
fn find_cached_crate(package: &str, ver_req: &str) -> Option<(PathBuf, String)> {
    let src_root = cargo_home().join("registry/src");
    let prefix = format!("{package}-");
    let mut candidates: Vec<(SemVer, String, PathBuf)> = Vec::new();

    let mut scan_dir = |dir: &Path| {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let Some(fname) = p.file_name().and_then(|s| s.to_str()) else { continue };
            if let Some(ver_str) = fname.strip_prefix(&prefix) {
                if let Some(sv) = SemVer::parse(ver_str) {
                    if toml::semver_matches(ver_req, sv) && (p.join("Cargo.toml").exists() || p.join("src/lib.rs").exists()) {
                        candidates.push((sv, ver_str.to_string(), p));
                    }
                }
            }
        }
    };

    scan_dir(&src_root);
    if let Ok(entries) = std::fs::read_dir(&src_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && !p.join("Cargo.toml").exists() && !p.join("src/lib.rs").exists() {
                scan_dir(&p);
            }
        }
    }

    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    candidates.pop().map(|(_, ver, path)| (path, ver))
}

fn sparse_index_url(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    match lower.len() {
        1 => format!("https://index.crates.io/1/{lower}"),
        2 => format!("https://index.crates.io/2/{lower}"),
        3 => format!("https://index.crates.io/3/{}/{lower}", &lower[..1]),
        _ => format!("https://index.crates.io/{}/{}/{lower}", &lower[..2], &lower[2..4]),
    }
}

fn find_curl() -> &'static str {
    if Path::new("/pkg/chronolog-tools").exists() {
        "/pkg/chronolog-tools"
    } else if Path::new("/pkg/curl").exists() {
        "/pkg/curl"
    } else {
        "curl"
    }
}

fn find_tar() -> &'static str {
    if Path::new("/bin/tar").exists() {
        "/bin/tar"
    } else if Path::new("/pkg/tar").exists() {
        "/pkg/tar"
    } else {
        "tar"
    }
}

/// Resolve the exact version to download from `crates.io` sparse index if `ver_req` is a range.
fn resolve_version_from_index(package: &str, ver_req: &str) -> Result<String, String> {
    let cleaned = ver_req.trim().trim_start_matches(['^', '~', '=']).trim();
    // If the user pinned an exact X.Y.Z version (with no range operators or commas), use it directly.
    if !ver_req.contains(',')
        && !ver_req.contains('>')
        && !ver_req.contains('<')
        && !ver_req.contains('*')
        && cleaned.split('.').count() == 3
        && SemVer::parse(cleaned).is_some()
    {
        return Ok(cleaned.to_string());
    }

    let cache_root = cargo_home();
    let idx_dir = cache_root.join("registry/index");
    std::fs::create_dir_all(&idx_dir).map_err(|e| e.to_string())?;
    let idx_file = idx_dir.join(format!("{package}.ndjson"));
    let url = sparse_index_url(package);
    let curl = find_curl();
    let rc = os::run(
        curl,
        &[
            "curl".into(),
            "-fsSL".into(),
            "-o".into(),
            idx_file.to_string_lossy().to_string(),
            url.clone(),
        ],
        &cache_root.to_string_lossy(),
    )?;
    if rc != 0 {
        return Err(format!(
            "error: failed to query crates.io sparse index `{url}` (exit {rc}); pin an exact version or populate `{}`",
            cache_root.join("registry/src").display()
        ));
    }
    let text = std::fs::read_to_string(&idx_file).map_err(|e| e.to_string())?;
    let mut best: Option<(SemVer, String)> = None;
    for line in text.lines() {
        if line.contains("\"yanked\":true") {
            continue;
        }
        if let Some(pos) = line.find("\"vers\":\"") {
            let rest = &line[pos + 8..];
            if let Some(end) = rest.find('"') {
                let vstr = &rest[..end];
                if let Some(sv) = SemVer::parse(vstr) {
                    if toml::semver_matches(ver_req, sv) && best.as_ref().map_or(true, |(b, _)| sv > *b) {
                        best = Some((sv, vstr.to_string()));
                    }
                }
            }
        }
    }
    best.map(|(_, v)| v).ok_or_else(|| {
        format!("error: no non-yanked version of `{package}` matches `{ver_req}` in crates.io index")
    })
}

/// Resolve a `crates.io` dependency from `$CARGO_HOME/registry/src` or download + unpack it.
fn resolve_registry_crate(package: &str, ver_req: &str) -> Result<(PathBuf, String), String> {
    if let Some(found) = find_cached_crate(package, ver_req) {
        return Ok(found);
    }
    let ver = resolve_version_from_index(package, ver_req)?;
    let cache_root = cargo_home();
    let src_root = cache_root.join("registry/src");
    let dl_dir = cache_root.join("registry/cache");
    std::fs::create_dir_all(&dl_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&src_root).map_err(|e| e.to_string())?;
    let crate_dir = src_root.join(format!("{package}-{ver}"));
    if crate_dir.join("Cargo.toml").exists() || crate_dir.join("src/lib.rs").exists() {
        return Ok((crate_dir, ver));
    }
    let archive = dl_dir.join(format!("{package}-{ver}.crate"));
    let url = format!("https://static.crates.io/crates/{package}/{package}-{ver}.crate");
    eprintln!(" Downloading {package} v{ver} ({url})");
    let rc = os::run(
        find_curl(),
        &[
            "curl".into(),
            "-fsSL".into(),
            "-o".into(),
            archive.to_string_lossy().to_string(),
            url,
        ],
        &cache_root.to_string_lossy(),
    )?;
    if rc != 0 {
        return Err(format!(
            "error: failed to download crate `{package} {ver}` from crates.io (exit {rc}); pre-populate `{}` for offline builds",
            crate_dir.display()
        ));
    }
    let trc = os::run(
        find_tar(),
        &[
            "tar".into(),
            "-xzf".into(),
            archive.to_string_lossy().to_string(),
            "-C".into(),
            src_root.to_string_lossy().to_string(),
        ],
        &cache_root.to_string_lossy(),
    )?;
    if trc != 0 || (!crate_dir.join("Cargo.toml").exists() && !crate_dir.join("src/lib.rs").exists()) {
        return Err(format!(
            "error: failed to unpack crate `{package} {ver}` into `{}`",
            crate_dir.display()
        ));
    }
    Ok((crate_dir, ver))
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
    /// Built dependency artifact paths (`.rlib` or `-plugin`) keyed by `name@ver`.
    built_deps: BTreeMap<String, PathBuf>,
    /// Lockfile records collected during dependency resolution.
    locked: BTreeMap<String, ResolvedPkg>,
}

impl BuildContext {
    /// Recursively resolve and compile a dependency crate into `deps/lib<name>.rlib`
    /// (or `deps/lib<name>-plugin` for `[lib] proc-macro = true` crates).
    fn build_dep(
        &mut self,
        parent_dir: &Path,
        dep: &DepSpec,
        extra_features: &[String],
    ) -> Result<(String, PathBuf, String), String> {
        let (dep_dir, resolved_ver, source) = if let Some(ref rel) = dep.path {
            let d = parent_dir.join(rel);
            let ver = if d.join("Cargo.toml").exists() {
                parse_manifest(&d.join("Cargo.toml"), &self.ws_deps)
                    .map(|m| m.version)
                    .unwrap_or_else(|_| "0.1.0".into())
            } else {
                "0.1.0".into()
            };
            (d, ver, None)
        } else {
            let ver_req = dep.version.as_deref().unwrap_or("*");
            let (d, v) = resolve_registry_crate(&dep.package, ver_req)?;
            (
                d,
                v,
                Some("registry+https://github.com/rust-lang/crates.io-index".to_string()),
            )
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

        let cache_key = format!("{}@{}", manifest.name, resolved_ver);
        if let Some(artifact) = self.built_deps.get(&cache_key) {
            return Ok((dep.alias.replace('-', "_"), artifact.clone(), manifest.name));
        }

        // Build transitive dependencies first
        let mut child_externs: Vec<(String, PathBuf)> = Vec::new();
        let mut child_names: Vec<String> = Vec::new();
        for sub in &manifest.deps {
            if sub.optional && !enabled_opt.contains(&sub.alias) {
                continue;
            }
            let extra = sub_dep_feats.get(&sub.alias).map(Vec::as_slice).unwrap_or(&[]);
            let (alias_ident, rlib, pkg_name) = self.build_dep(&manifest.dir, sub, extra)?;
            child_externs.push((alias_ident, rlib));
            child_names.push(pkg_name);
        }

        // Build any build-dependencies for this dep's build.rs
        let mut build_externs: Vec<(String, PathBuf)> = Vec::new();
        if manifest.has_build_rs {
            for bd in &manifest.build_deps {
                let (alias_ident, rlib, _) = self.build_dep(&manifest.dir, bd, &[])?;
                build_externs.push((alias_ident, rlib));
            }
        }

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
        let stamp = format_build_stamp(&manifest.edition, self.opt_level, crate_type, &cfgs, &child_externs);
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

        self.built_deps.insert(cache_key, artifact_path.clone());
        self.locked.entry(manifest.name.clone()).or_insert(ResolvedPkg {
            name: manifest.name.clone(),
            version: resolved_ver,
            source,
            dep_names: child_names,
        });
        Ok((dep.alias.replace('-', "_"), artifact_path, manifest.name))
    }
}

fn write_lockfile(root: &Path, manifest: &Manifest, locked: &BTreeMap<String, ResolvedPkg>, root_deps: &[String]) {
    let mut lock = String::from("# This file is automatically @generated by Chronolog Cargo.\nversion = 3\n\n");
    lock.push_str(&format!(
        "[[package]]\nname = \"{}\"\nversion = \"{}\"\n",
        manifest.name,
        if manifest.version.is_empty() { "0.1.0" } else { &manifest.version }
    ));
    if !root_deps.is_empty() {
        lock.push_str("dependencies = [\n");
        for d in root_deps {
            lock.push_str(&format!(" \"{d}\",\n"));
        }
        lock.push_str("]\n");
    }
    for pkg in locked.values() {
        if pkg.name == manifest.name {
            continue;
        }
        lock.push_str(&format!(
            "\n[[package]]\nname = \"{}\"\nversion = \"{}\"\n",
            pkg.name, pkg.version
        ));
        if let Some(ref src) = pkg.source {
            lock.push_str(&format!("source = \"{src}\"\n"));
        }
        if !pkg.dep_names.is_empty() {
            lock.push_str("dependencies = [\n");
            for d in &pkg.dep_names {
                lock.push_str(&format!(" \"{d}\",\n"));
            }
            lock.push_str("]\n");
        }
    }
    let _ = std::fs::write(root.join("Cargo.lock"), lock);
}

fn cmd_build_like(cmd: &str, args: &[String]) -> Result<i32, String> {
    let root = find_manifest_dir()?;
    let ws_deps = find_workspace_deps(&root);
    let manifest = parse_manifest(&root.join("Cargo.toml"), &ws_deps)?;

    if !manifest.workspace_members.is_empty() && manifest.name.is_empty() {
        for member in &manifest.workspace_members {
            let member_dir = root.join(member);
            if member_dir.join("Cargo.toml").exists() {
                let code = build_package(&member_dir, &manifest.workspace_deps, cmd, args)?;
                if code != 0 {
                    return Ok(code);
                }
            }
        }
        return Ok(0);
    }
    build_package(&root, &ws_deps, cmd, args)
}

fn build_package(
    root: &Path,
    ws_deps: &BTreeMap<String, DepSpec>,
    cmd: &str,
    args: &[String],
) -> Result<i32, String> {
    let manifest = parse_manifest(&root.join("Cargo.toml"), ws_deps)?;
    let mut release = false;
    let mut no_default_features = false;
    let mut all_features = false;
    let mut extra_features: Vec<String> = Vec::new();
    let mut bin_filter: Option<String> = None;
    let mut passthrough: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--release" | "-r" => release = true,
            "--no-default-features" => no_default_features = true,
            "--all-features" => all_features = true,
            "--features" | "-F" => {
                i += 1;
                if let Some(list) = args.get(i) {
                    extra_features.extend(
                        list.split([',', ' '])
                            .filter(|s| !s.is_empty())
                            .map(String::from),
                    );
                }
            }
            "--bin" => {
                i += 1;
                if i < args.len() {
                    bin_filter = Some(args[i].clone());
                }
            }
            "--" => {
                passthrough.extend(args[i + 1..].iter().cloned());
                break;
            }
            a if !a.starts_with('-') && cmd == "test" => passthrough.push(a.to_string()),
            _ => {}
        }
        i += 1;
    }

    if all_features {
        extra_features.extend(manifest.features.keys().cloned());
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
        locked: BTreeMap::new(),
    };

    // Build all normal dependencies (and dev-dependencies when running `cargo test`)
    let mut externs: Vec<(String, PathBuf)> = Vec::new();
    let mut root_dep_names: Vec<String> = Vec::new();

    for dep in &manifest.deps {
        if dep.optional && !enabled_opt.contains(&dep.alias) {
            continue;
        }
        let extra = dep_extra_feats.get(&dep.alias).map(Vec::as_slice).unwrap_or(&[]);
        let (alias_ident, path, pkg_name) = ctx.build_dep(root, dep, extra)?;
        externs.push((alias_ident, path));
        root_dep_names.push(pkg_name);
    }

    if cmd == "test" {
        for dep in &manifest.dev_deps {
            let (alias_ident, path, pkg_name) = ctx.build_dep(root, dep, &[])?;
            externs.push((alias_ident, path));
            if !root_dep_names.contains(&pkg_name) {
                root_dep_names.push(pkg_name);
            }
        }
    }

    if !root_dep_names.is_empty() {
        write_lockfile(root, &manifest, &ctx.locked, &root_dep_names);
    }

    // Build build-dependencies and run `build.rs`
    let mut build_externs: Vec<(String, PathBuf)> = Vec::new();
    if manifest.has_build_rs {
        for bd in &manifest.build_deps {
            let (alias_ident, path, _) = ctx.build_dep(root, bd, &[])?;
            build_externs.push((alias_ident, path));
        }
    }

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
            if lib_src.contains("#[test]") || manifest.bins.is_empty() {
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
            if let Some(ref wanted) = bin_filter {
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

    let (target_name, entry_path, crate_type) = if let Some(ref wanted) = bin_filter {
        let (n, rel) = manifest
            .bins
            .iter()
            .find(|(n, _)| n == wanted)
            .cloned()
            .ok_or_else(|| format!("error: no bin target named `{wanted}`"))?;
        (n, root.join(rel), "bin")
    } else if let Some((n, rel)) = manifest.bins.first() {
        (n.clone(), root.join(rel), "bin")
    } else if manifest.has_lib {
        (
            lib_crate_name.clone(),
            lib_entry.clone(),
            if manifest.is_proc_macro { "proc-macro" } else { "rlib" },
        )
    } else {
        return Err("error: no `src/main.rs` or `src/lib.rs` found".into());
    };

    let out_bin = if crate_type == "proc-macro" {
        out_dir.join(format!("lib{target_name}-plugin"))
    } else if crate_type == "rlib" {
        out_dir.join(format!("lib{target_name}.rlib"))
    } else {
        out_dir.join(&target_name)
    };

    eprintln!(
        "   {} {} v{} ({})",
        if cmd == "check" { "Checking" } else { "Compiling" },
        manifest.name,
        manifest.version,
        root.display()
    );
    compile_file(&CompileOptions {
        input: entry_path,
        output: out_bin.clone(),
        crate_name: Some(target_name.replace('-', "_")),
        crate_type: crate_type.into(),
        edition: manifest.edition.clone(),
        check_only: cmd == "check",
        test_mode: false,
        opt_level,
        lib_dirs,
        externs,
        link_libs,
        cfgs,
        extra_env,
        ..Default::default()
    })?;
    eprintln!("    Finished `{profile}` target(s)");

    if cmd == "run" {
        let bin_str = out_bin.to_string_lossy().to_string();
        let mut run_args = vec![bin_str.clone()];
        run_args.extend(passthrough);
        let cwd = os::current_dir().to_string_lossy().to_string();
        eprintln!("     Running `{bin_str}`");
        return os::run(&bin_str, &run_args, &cwd);
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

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
