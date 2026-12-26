//! `cargo` CLI subcommands (`new`, `init`, `check`, `build`, `run`, `test`, `clean`)
//! with workspace members, `[features]`, `build.rs` build scripts, path dependencies,
//! `crates.io` registry fetching over `/dev/chronolog` (`curl`), and `Cargo.lock`.

use crate::{compile_file, os, parse_cfg_flag, CompileOptions};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Default)]
struct Manifest {
    name: String,
    version: String,
    bins: Vec<(String, String)>,
    has_lib: bool,
    has_build_rs: bool,
    path_deps: Vec<(String, String)>,
    registry_deps: Vec<(String, String)>,
    workspace_members: Vec<String>,
    default_features: Vec<String>,
    features: BTreeMap<String, Vec<String>>,
}

fn parse_str_array(val: &str) -> Vec<String> {
    let trimmed = val.trim().trim_start_matches('[').trim_end_matches(']');
    trimmed
        .split(',')
        .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_manifest(path: &Path) -> Result<Manifest, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("error: failed to read `{}`: {e}", path.display()))?;
    let mut m = Manifest::default();
    let mut section = String::new();
    let mut cur_bin_name = String::new();
    let mut cur_bin_path = String::new();

    let flush_bin = |m: &mut Manifest, bn: &mut String, bp: &mut String| {
        if !bn.is_empty() && !bp.is_empty() {
            m.bins.push((std::mem::take(bn), std::mem::take(bp)));
        }
    };

    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            flush_bin(&mut m, &mut cur_bin_name, &mut cur_bin_path);
            section = line.trim_matches(|c| c == '[' || c == ']').trim().to_string();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let key = k.trim();
        let val = v.trim();
        let unquote = |s: &str| s.trim_matches('"').trim_matches('\'').to_string();
        match section.as_str() {
            "package" => match key {
                "name" => m.name = unquote(val),
                "version" => m.version = unquote(val),
                _ => {}
            },
            "workspace" => {
                if key == "members" {
                    m.workspace_members = parse_str_array(val);
                }
            }
            "features" => {
                let items = parse_str_array(val);
                if key == "default" {
                    m.default_features = items.clone();
                }
                m.features.insert(key.to_string(), items);
            }
            "bin" => match key {
                "name" => cur_bin_name = unquote(val),
                "path" => cur_bin_path = unquote(val),
                _ => {}
            },
            "dependencies" => {
                if let Some(pos) = val.find("path") {
                    let rest = &val[pos + 4..];
                    if let Some((_, rhs)) = rest.split_once('=') {
                        let p = rhs.split(',').next().unwrap_or("").trim().trim_end_matches('}').trim();
                        m.path_deps.push((key.to_string(), unquote(p)));
                    }
                } else if val.starts_with('"') || val.starts_with('\'') {
                    m.registry_deps.push((key.to_string(), unquote(val)));
                } else if let Some(pos) = val.find("version") {
                    let rest = &val[pos + 7..];
                    if let Some((_, rhs)) = rest.split_once('=') {
                        let ver = rhs.split(',').next().unwrap_or("").trim().trim_end_matches('}').trim();
                        m.registry_deps.push((key.to_string(), unquote(ver)));
                    }
                }
            }
            _ => {}
        }
    }
    flush_bin(&mut m, &mut cur_bin_name, &mut cur_bin_path);
    if m.name.is_empty() && m.workspace_members.is_empty() {
        return Err(format!("error: missing `package.name` in `{}`", path.display()));
    }
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    m.has_lib = dir.join("src/lib.rs").exists();
    m.has_build_rs = dir.join("build.rs").exists();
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

pub fn run_cargo(args: &[String]) -> Result<i32, String> {
    let cmd = args.first().map(String::as_str).unwrap_or("--help");
    match cmd {
        "-V" | "--version" | "version" => {
            println!("cargo 1.85.0-chronolog (wasm32-wasip1)");
            Ok(0)
        }
        "-h" | "--help" | "help" => {
            println!("Chronolog OS Cargo (wasm32-wasip1)\n\nUsage: cargo <command> [options]\n\nCommands:\n  new <path> [--lib]   Create a new Rust package\n  init [--lib]         Create a new package in an existing directory\n  check                Analyze the current package without linking\n  build [--release]    Compile the current package to WebAssembly\n  run [--release]      Build and execute a binary of the package\n  test [--release]     Build and run #[test] unit tests\n  clean                Remove the target directory");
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
    eprintln!("     Created {} `{name}` package", if is_lib { "library" } else { "binary (application)" });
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
    eprintln!("     Created {} `{name}` package", if is_lib { "library" } else { "binary (application)" });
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

/// Resolve a `crates.io` dependency from `/mnt/.cargo/registry/src/<name>-<ver>` or
/// fetch `https://static.crates.io/crates/<name>/<name>-<ver>.crate` via `/pkg/chronolog-tools/curl`.
fn resolve_registry_crate(name: &str, ver_spec: &str) -> Result<PathBuf, String> {
    let ver = ver_spec.trim_start_matches(['^', '~', '=']).trim();
    let cache_root = std::env::var("CARGO_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/mnt/.cargo"));
    let src_dir = cache_root.join("registry/src").join(format!("{name}-{ver}"));
    let lib_rs = src_dir.join("src/lib.rs");
    if lib_rs.exists() {
        return Ok(lib_rs);
    }
    let dl_dir = cache_root.join("registry/cache");
    std::fs::create_dir_all(&dl_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(cache_root.join("registry/src")).map_err(|e| e.to_string())?;
    let archive = dl_dir.join(format!("{name}-{ver}.crate"));
    let url = format!("https://static.crates.io/crates/{name}/{name}-{ver}.crate");
    let curl = if Path::new("/pkg/chronolog-tools").exists() {
        "/pkg/chronolog-tools"
    } else if Path::new("/pkg/curl").exists() {
        "/pkg/curl"
    } else {
        "curl"
    };
    eprintln!(" Downloading {name} v{ver} ({url})");
    let curl_args = vec![
        "curl".to_string(),
        "-fsSL".into(),
        "-o".into(),
        archive.to_string_lossy().to_string(),
        url,
    ];
    let rc = os::run(curl, &curl_args, &cache_root.to_string_lossy())?;
    if rc != 0 {
        return Err(format!("error: failed to download crate `{name} {ver}` from crates.io (exit {rc}); pre-populate `{}` for offline builds", src_dir.display()));
    }
    let tar = if Path::new("/bin/tar").exists() { "/bin/tar" } else if Path::new("/pkg/tar").exists() { "/pkg/tar" } else { "tar" };
    let tar_args = vec![
        "tar".to_string(),
        "-xzf".into(),
        archive.to_string_lossy().to_string(),
        "-C".into(),
        cache_root.join("registry/src").to_string_lossy().to_string(),
    ];
    let trc = os::run(tar, &tar_args, &cache_root.to_string_lossy())?;
    if trc != 0 || !lib_rs.exists() {
        return Err(format!("error: failed to unpack crate `{name} {ver}` into `{}`", src_dir.display()));
    }
    Ok(lib_rs)
}

fn write_lockfile(root: &Path, manifest: &Manifest) {
    let mut lock = String::from("# This file is automatically @generated by Chronolog Cargo.\nversion = 3\n\n");
    lock.push_str(&format!(
        "[[package]]\nname = \"{}\"\nversion = \"{}\"\n",
        manifest.name,
        if manifest.version.is_empty() { "0.1.0" } else { &manifest.version }
    ));
    for (dep, ver) in &manifest.registry_deps {
        lock.push_str(&format!("\n[[package]]\nname = \"{dep}\"\nversion = \"{}\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n", ver.trim_start_matches(['^', '~', '='])));
    }
    let _ = std::fs::write(root.join("Cargo.lock"), lock);
}

fn run_build_script(root: &Path, out_dir: &Path, cfgs: &mut BTreeMap<String, Option<String>>) -> Result<(), String> {
    let build_rs = root.join("build.rs");
    if !build_rs.exists() {
        return Ok(());
    }
    let build_bin = out_dir.join("build-script-build");
    compile_file(&CompileOptions {
        input: build_rs,
        output: build_bin.clone(),
        emit_c_only: false,
        check_only: false,
        test_mode: false,
        opt_level: 0,
        extra_libs: vec![],
        cfgs: BTreeMap::new(),
    })?;
    let cap_file = out_dir.join("build-script.out");
    let sh = if Path::new("/bin/sh").exists() { "/bin/sh" } else { "sh" };
    let cmd_str = format!("'{}' > '{}'", build_bin.display(), cap_file.display());
    let rc = os::run(sh, &["sh".into(), "-c".into(), cmd_str], &root.to_string_lossy())?;
    if rc != 0 {
        return Err(format!("error: build.rs exited with status {rc}"));
    }
    if let Ok(output) = std::fs::read_to_string(&cap_file) {
        for line in output.lines() {
            if let Some(cfg_spec) = line.strip_prefix("cargo:rustc-cfg=").or_else(|| line.strip_prefix("cargo::rustc-cfg=")) {
                parse_cfg_flag(cfg_spec, cfgs);
            } else if let Some(kv) = line.strip_prefix("cargo:rustc-env=").or_else(|| line.strip_prefix("cargo::rustc-env=")) {
                if let Some((k, v)) = kv.split_once('=') {
                    std::env::set_var(k.trim(), v.trim());
                }
            }
        }
    }
    let _ = std::fs::remove_file(&cap_file);
    Ok(())
}

fn cmd_build_like(cmd: &str, args: &[String]) -> Result<i32, String> {
    let root = find_manifest_dir()?;
    let manifest = parse_manifest(&root.join("Cargo.toml"))?;

    // Workspace dispatch when root `Cargo.toml` defines `[workspace] members = [...]`
    if !manifest.workspace_members.is_empty() && manifest.name.is_empty() {
        for member in &manifest.workspace_members {
            let member_dir = root.join(member);
            if member_dir.join("Cargo.toml").exists() {
                let code = build_package(&member_dir, cmd, args)?;
                if code != 0 {
                    return Ok(code);
                }
            }
        }
        return Ok(0);
    }
    build_package(&root, cmd, args)
}

fn build_package(root: &Path, cmd: &str, args: &[String]) -> Result<i32, String> {
    let manifest = parse_manifest(&root.join("Cargo.toml"))?;
    let mut release = false;
    let mut no_default_features = false;
    let mut extra_features: Vec<String> = Vec::new();
    let mut bin_filter: Option<String> = None;
    let mut passthrough: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--release" | "-r" => release = true,
            "--no-default-features" => no_default_features = true,
            "--features" | "-F" => {
                i += 1;
                if let Some(list) = args.get(i) {
                    extra_features.extend(list.split([',', ' ']).filter(|s| !s.is_empty()).map(String::from));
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

    let profile = if release { "release" } else { "debug" };
    let out_dir = root.join("target").join(profile);
    if cmd != "check" || manifest.has_build_rs {
        std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;
    }

    // Activate features into cfgs
    let mut cfgs: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut active: Vec<String> = Vec::new();
    if !no_default_features {
        active.extend(manifest.default_features.clone());
    }
    active.extend(extra_features);
    let mut idx = 0;
    while idx < active.len() {
        let f = active[idx].clone();
        idx += 1;
        cfgs.insert(format!("feature={f}"), None);
        if let Some(implied) = manifest.features.get(&f) {
            for imp in implied {
                if !active.contains(imp) {
                    active.push(imp.clone());
                }
            }
        }
    }

    // Run `build.rs` if present
    if manifest.has_build_rs {
        run_build_script(root, &out_dir, &mut cfgs)?;
    }

    // Collect path deps + registry deps + local `src/lib.rs`
    let mut extra_libs: Vec<(String, PathBuf)> = Vec::new();
    for (dep_name, dep_rel) in &manifest.path_deps {
        let dep_lib = root.join(dep_rel).join("src/lib.rs");
        if dep_lib.exists() {
            extra_libs.push((dep_name.replace('-', "_"), dep_lib));
        }
    }
    for (dep_name, dep_ver) in &manifest.registry_deps {
        let dep_lib = resolve_registry_crate(dep_name, dep_ver)?;
        extra_libs.push((dep_name.replace('-', "_"), dep_lib));
    }
    if manifest.has_lib {
        extra_libs.push((manifest.name.replace('-', "_"), root.join("src/lib.rs")));
    }
    if !manifest.registry_deps.is_empty() || !manifest.path_deps.is_empty() {
        write_lockfile(root, &manifest);
    }

    let (target_name, entry_rel) = if cmd == "test" && manifest.bins.is_empty() && manifest.has_lib {
        (manifest.name.clone(), "src/lib.rs".to_string())
    } else if let Some(ref wanted) = bin_filter {
        manifest
            .bins
            .iter()
            .find(|(n, _)| n == wanted)
            .cloned()
            .ok_or_else(|| format!("error: no bin target named `{wanted}`"))?
    } else if let Some(first) = manifest.bins.first() {
        first.clone()
    } else if manifest.has_lib {
        (manifest.name.clone(), "src/lib.rs".to_string())
    } else {
        return Err("error: no `src/main.rs` or `src/lib.rs` found".into());
    };

    let entry_path = root.join(&entry_rel);
    let out_bin = out_dir.join(if cmd == "test" {
        format!("{target_name}-test")
    } else {
        target_name.clone()
    });
    let opts = CompileOptions {
        input: entry_path.clone(),
        output: out_bin.clone(),
        emit_c_only: false,
        check_only: cmd == "check",
        test_mode: cmd == "test",
        opt_level: if release { 2 } else { 0 },
        extra_libs: extra_libs
            .into_iter()
            .filter(|(_, p)| p != &entry_path)
            .collect(),
        cfgs,
    };

    eprintln!(
        "   {} {} v{} ({})",
        if cmd == "check" { "Checking" } else { "Compiling" },
        manifest.name,
        if manifest.version.is_empty() { "0.1.0" } else { &manifest.version },
        root.display()
    );
    compile_file(&opts)?;
    eprintln!("    Finished `{profile}` target(s)");

    if cmd == "run" || cmd == "test" {
        let bin_str = out_bin.to_string_lossy().to_string();
        let mut run_args = vec![bin_str.clone()];
        run_args.extend(passthrough);
        let cwd = os::current_dir().to_string_lossy().to_string();
        eprintln!("     Running `{bin_str}`");
        return os::run(&bin_str, &run_args, &cwd);
    }
    Ok(0)
}
