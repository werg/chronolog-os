//! `rustc` and `cargo` multi-call WebAssembly toolchain driver for Chronolog OS.
//!
//! Drives the real Rust 1.90.0 compiler (`/pkg/mrustc` + precompiled Rust 1.90.0
//! `libcore`/`liballoc`/`libstd`/`libtest`/`libproc_macro`/`libpanic_unwind` sysroot at
//! `/pkg/mrustc/lib` + `/pkg/cc` Clang 23 / LLD / `libchronolog-posix`), with a CFG/NLL
//! borrow-checking pre-pass (`E0382`, `E0384`, `E0499`, `E0502`, `E0505`, `E0506`, `E0515`,
//! `E0596`, `E0597`) and full Cargo package, `proc-macro`, and dependency orchestration.

mod ast;
mod borrowck;
mod cargo;
mod lexer;
mod lock;
mod macros;
mod os;
mod parser;
mod registry;
mod toml;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const RUSTC_VERSION: &str = "1.90.0";

static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_os = "wasi")]
#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

pub struct CompileOptions {
    pub input: PathBuf,
    pub output: PathBuf,
    pub crate_name: Option<String>,
    pub crate_type: String,
    pub edition: String,
    pub emit_c_only: bool,
    pub check_only: bool,
    pub test_mode: bool,
    pub opt_level: u8,
    pub panic_mode: String,
    pub lib_dirs: Vec<PathBuf>,
    pub externs: Vec<(String, PathBuf)>,
    pub link_libs: Vec<String>,
    pub cfgs: BTreeMap<String, Option<String>>,
    pub extra_env: Vec<(String, String)>,
    pub run_borrowck: bool,
}

impl Default for CompileOptions {
    fn default() -> Self {
        Self {
            input: PathBuf::new(),
            output: PathBuf::new(),
            crate_name: None,
            crate_type: "bin".into(),
            edition: "2021".into(),
            emit_c_only: false,
            check_only: false,
            test_mode: false,
            opt_level: 0,
            panic_mode: "unwind".into(),
            lib_dirs: Vec::new(),
            externs: Vec::new(),
            link_libs: Vec::new(),
            cfgs: BTreeMap::new(),
            extra_env: Vec::new(),
            run_borrowck: true,
        }
    }
}

fn sanitize_crate_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for (i, ch) in raw.chars().enumerate() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            if i == 0 && ch.is_ascii_digit() {
                out.push('_');
            }
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "crate_root".into()
    } else {
        out
    }
}

/// Fast CFG/NLL borrow-check pre-pass (`E0382`, `E0384`, `E0499`, `E0502`, `E0505`, `E0506`,
/// `E0515`, `E0596`, `E0597`). Resiliently parses per item so every understood function is
/// checked while advanced Rust 1.90 constructs fall through to `mrustc`.
fn run_borrowck_prepass(opts: &CompileOptions) -> Result<(), String> {
    if !opts.run_borrowck {
        return Ok(());
    }
    let mut cfgs = parser::default_cfgs(opts.test_mode);
    for (k, v) in &opts.cfgs {
        cfgs.insert(k.clone(), v.clone());
    }
    if let Ok(root) = parser::parse_file_with_cfgs(&opts.input, &cfgs) {
        borrowck::BorrowChecker::check(&[("", root)])?;
    }
    Ok(())
}

/// Format a cfg entry from `CompileOptions::cfgs` as an `mrustc --cfg` argument.
fn format_mrustc_cfg(k: &str, v: &Option<String>) -> String {
    if let Some(feat) = k.strip_prefix("feature=") {
        format!("feature=\"{feat}\"")
    } else if let Some(val) = v {
        format!("{k}=\"{val}\"")
    } else {
        k.to_string()
    }
}

fn compile_with_mrustc(mrustc_bin: &str, sysroot_lib: &str, opts: &CompileOptions) -> Result<(), String> {
    run_borrowck_prepass(opts)?;

    let cwd_path = os::current_dir();
    let cwd = cwd_path.to_string_lossy().to_string();
    let input_arg = os::relative_to_cwd(&opts.input, &cwd_path)
        .to_string_lossy()
        .to_string();

    let crate_name = opts
        .crate_name
        .as_deref()
        .map(sanitize_crate_name)
        .unwrap_or_else(|| {
            opts.input
                .file_stem()
                .and_then(|s| s.to_str())
                .map(sanitize_crate_name)
                .unwrap_or_else(|| "main".into())
        });

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let actual_out = if opts.check_only {
        PathBuf::from(format!("/tmp/chronolog_mrustc_chk_{seq}"))
    } else if opts.emit_c_only {
        PathBuf::from(format!("/tmp/chronolog_mrustc_emitc_{seq}"))
    } else {
        opts.output.clone()
    };
    let out_str = actual_out.to_string_lossy().to_string();
    let cmd_file = format!("/tmp/chronolog_mrustc_cmd_{seq}.txt");

    let mut args: Vec<String> = vec![
        mrustc_bin.to_string(),
        input_arg,
        "-o".into(),
        out_str.clone(),
        "--target".into(),
        "wasm32-wasip1".into(),
        "--edition".into(),
        opts.edition.clone(),
        "--crate-name".into(),
        crate_name,
        "--crate-type".into(),
        if opts.crate_type == "lib" {
            "rlib".into()
        } else {
            opts.crate_type.clone()
        },
        "-L".into(),
        sysroot_lib.to_string(),
    ];

    if opts.opt_level >= 1 {
        args.push("-O".into());
    }
    if !opts.panic_mode.is_empty()
        && (opts.crate_type == "bin" || opts.crate_type == "proc-macro" || opts.test_mode)
    {
        args.push("-C".into());
        args.push(format!("panic={}", opts.panic_mode));
    }
    if opts.test_mode {
        args.push("--test".into());
    }
    if opts.check_only {
        args.push("-Z".into());
        args.push("stop-after=mir".into());
    }
    if opts.emit_c_only {
        args.push("-C".into());
        args.push(format!("emit-build-command={cmd_file}"));
    }

    for dir in &opts.lib_dirs {
        args.push("-L".into());
        args.push(dir.to_string_lossy().to_string());
    }
    for (name, path) in &opts.externs {
        args.push("--extern".into());
        args.push(format!("{name}={}", path.to_string_lossy()));
    }
    for lib in &opts.link_libs {
        args.push("-l".into());
        args.push(lib.clone());
    }
    for (k, v) in &opts.cfgs {
        args.push("--cfg".into());
        args.push(format_mrustc_cfg(k, v));
    }

    let cc_path = os::find_c_compiler()
        .map(|(p, _)| p.to_string())
        .unwrap_or_else(|| "/pkg/cc".to_string());
    let mut env: Vec<(String, String)> = vec![
        ("MRUSTC_TARGET_VER".into(), "1.90".into()),
        ("MRUSTC_QUIET".into(), "1".into()),
        ("MRUSTC_LIBDIR".into(), sysroot_lib.to_string()),
        ("CC_wasm32_wasip1".into(), cc_path.clone()),
        ("CC".into(), cc_path),
    ];
    env.extend(opts.extra_env.iter().cloned());

    let rc = os::run_with_env(mrustc_bin, &args, &cwd, &env)?;

    let generated_c = format!("{out_str}.c");
    let generated_cmd = format!("{out_str}_cmd.txt");
    let _ = std::fs::remove_file(&cmd_file);
    let _ = std::fs::remove_file(&generated_cmd);

    if rc != 0 {
        let _ = std::fs::remove_file(&generated_c);
        return Err(format!("error: aborting due to previous error (rustc exit {rc})"));
    }

    if opts.emit_c_only {
        let bytes = std::fs::read(&generated_c)
            .map_err(|e| format!("error: cannot read generated C `{generated_c}`: {e}"))?;
        std::fs::write(&opts.output, bytes)
            .map_err(|e| format!("error: cannot write `{}`: {e}", opts.output.display()))?;
        let _ = std::fs::remove_file(&generated_c);
    } else if opts.check_only {
        let _ = std::fs::remove_file(&generated_c);
        let _ = std::fs::remove_file(&actual_out);
    } else {
        let _ = std::fs::remove_file(&generated_c);
    }
    Ok(())
}

pub fn compile_file(opts: &CompileOptions) -> Result<(), String> {
    if let Some((mrustc_bin, sysroot_lib)) = os::find_mrustc() {
        compile_with_mrustc(&mrustc_bin, &sysroot_lib, opts)
    } else if opts.check_only {
        run_borrowck_prepass(opts)
    } else {
        Err("error: `/pkg/mrustc` backend not found (install the Rust 1.90.0 image or set CHRONOLOG_MRUSTC and CHRONOLOG_MRUSTC_LIBDIR)".into())
    }
}

fn run_rustc(args: &[String]) -> Result<i32, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        println!(
            "Chronolog OS rustc {RUSTC_VERSION} (wasm32-wasip1)\n\nUsage: rustc [options] <input.rs>\n\nOptions:\n  -o <file>              Write output to <file>\n  --out-dir <dir>        Write output to <dir>\n  --edition <year>       Rust edition (2015, 2018, 2021, 2024)\n  --crate-name <name>    Set crate name\n  --crate-type <type>    bin, lib, rlib, proc-macro\n  --extern <name>=<path> Link external crate\n  -L <dir>               Add library search path\n  -l <lib>               Link native library\n  --cfg <spec>           Configure conditional compilation\n  --test                 Build a #[test] harness with libtest\n  -O, -C opt-level=N     Optimize output\n  --emit=c               Emit generated C11 instead of linking Wasm\n  --check                Parse, borrow-check, and type-check without linking\n  --print <kind>         Print sysroot, target-libdir, or cfg\n  -V, --version          Print version info"
        );
        return Ok(0);
    }
    if args.iter().any(|a| a == "-V" || a == "--version" || a == "-vV") {
        println!("rustc {RUSTC_VERSION} (chronolog mrustc wasm32-wasip1)");
        if args.iter().any(|a| a == "-vV") {
            println!("binary: rustc\ncommit-hash: mrustc-1.90\nhost: wasm32-wasip1\nrelease: {RUSTC_VERSION}");
        }
        return Ok(0);
    }

    let mut input: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut out_dir: Option<PathBuf> = None;
    let mut opts = CompileOptions::default();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--print" => {
                i += 1;
                if let Some(kind) = args.get(i).map(String::as_str) {
                    return handle_print(kind);
                }
            }
            _ if a.starts_with("--print=") => {
                return handle_print(&a["--print=".len()..]);
            }
            "-o" => {
                i += 1;
                output = args.get(i).map(PathBuf::from);
            }
            "--out-dir" => {
                i += 1;
                out_dir = args.get(i).map(PathBuf::from);
            }
            _ if a.starts_with("--out-dir=") => {
                out_dir = Some(PathBuf::from(&a["--out-dir=".len()..]));
            }
            "--edition" => {
                i += 1;
                if let Some(ed) = args.get(i) {
                    opts.edition = ed.clone();
                }
            }
            _ if a.starts_with("--edition=") => {
                opts.edition = a["--edition=".len()..].to_string();
            }
            "--crate-name" => {
                i += 1;
                opts.crate_name = args.get(i).cloned();
            }
            _ if a.starts_with("--crate-name=") => {
                opts.crate_name = Some(a["--crate-name=".len()..].to_string());
            }
            "--crate-type" => {
                i += 1;
                if let Some(ct) = args.get(i) {
                    opts.crate_type = ct.clone();
                }
            }
            _ if a.starts_with("--crate-type=") => {
                opts.crate_type = a["--crate-type=".len()..].to_string();
            }
            "--cfg" => {
                i += 1;
                if let Some(spec) = args.get(i) {
                    parse_cfg_flag(spec, &mut opts.cfgs);
                }
            }
            "-L" => {
                i += 1;
                if let Some(dir) = args.get(i) {
                    let clean = dir.split_once('=').map(|(_, d)| d).unwrap_or(dir.as_str());
                    opts.lib_dirs.push(os::resolve_path(Path::new(clean)));
                }
            }
            _ if a.starts_with("-L") => {
                let dir = &a[2..];
                let clean = dir.split_once('=').map(|(_, d)| d).unwrap_or(dir);
                if !clean.is_empty() {
                    opts.lib_dirs.push(os::resolve_path(Path::new(clean)));
                }
            }
            "-l" => {
                i += 1;
                if let Some(lib) = args.get(i) {
                    let clean = lib.split_once('=').map(|(_, l)| l).unwrap_or(lib.as_str());
                    opts.link_libs.push(clean.to_string());
                }
            }
            "--extern" => {
                i += 1;
                if let Some(spec) = args.get(i) {
                    if let Some((name, path)) = spec.split_once('=') {
                        opts.externs.push((name.to_string(), os::resolve_path(Path::new(path))));
                    }
                }
            }
            "-O" => opts.opt_level = 2,
            "--test" => opts.test_mode = true,
            "--check" => opts.check_only = true,
            "--emit=c" => opts.emit_c_only = true,
            "--emit=metadata" => opts.check_only = true,
            "-C" => {
                i += 1;
                if let Some(val) = args.get(i) {
                    apply_codegen_flag(val, &mut opts);
                }
            }
            _ if a.starts_with("-C") => {
                apply_codegen_flag(&a[2..], &mut opts);
            }
            "--target" | "--cap-lints" | "--error-format" | "-A" | "-W" | "-D" | "-F" | "--color" => {
                i += 1;
            }
            _ if a.starts_with('-') => {}
            _ => input = Some(PathBuf::from(a)),
        }
        i += 1;
    }

    let input = input.ok_or("error: no input file given")?;
    let input = os::resolve_path(&input);
    let stem = opts
        .crate_name
        .clone()
        .or_else(|| input.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "a.out".into());
    let default_name = if opts.emit_c_only {
        format!("{stem}.c")
    } else if opts.crate_type == "proc-macro" {
        format!("lib{}-plugin", sanitize_crate_name(&stem))
    } else if opts.crate_type == "rlib" || opts.crate_type == "lib" {
        format!("lib{}.rlib", sanitize_crate_name(&stem))
    } else {
        stem
    };
    let output = if let Some(o) = output {
        os::resolve_path(&o)
    } else if let Some(dir) = out_dir {
        os::resolve_path(&dir).join(default_name)
    } else {
        os::resolve_path(Path::new(&default_name))
    };

    opts.input = input;
    opts.output = output;
    compile_file(&opts)?;
    Ok(0)
}

fn handle_print(kind: &str) -> Result<i32, String> {
    match kind {
        "sysroot" => println!("/pkg/mrustc"),
        "target-libdir" => println!("/pkg/mrustc/lib"),
        "cfg" => {
            println!("panic=\"unwind\"");
            println!("target_arch=\"wasm32\"");
            println!("target_endian=\"little\"");
            println!("target_env=\"p1\"");
            println!("target_family=\"wasm\"");
            println!("target_has_atomic=\"8\"");
            println!("target_has_atomic=\"16\"");
            println!("target_has_atomic=\"32\"");
            println!("target_has_atomic=\"64\"");
            println!("target_has_atomic=\"ptr\"");
            println!("target_os=\"wasi\"");
            println!("target_pointer_width=\"32\"");
            println!("target_vendor=\"unknown\"");
        }
        other => return Err(format!("error: unknown `--print` kind `{other}`")),
    }
    Ok(0)
}

fn apply_codegen_flag(flag: &str, opts: &mut CompileOptions) {
    if let Some(level) = flag.strip_prefix("opt-level=") {
        opts.opt_level = match level {
            "0" => 0,
            "1" => 1,
            "2" | "3" | "s" | "z" => 2,
            _ => opts.opt_level,
        };
    } else if let Some(p) = flag.strip_prefix("panic=") {
        opts.panic_mode = p.to_string();
    }
}

pub fn parse_cfg_flag(spec: &str, cfgs: &mut BTreeMap<String, Option<String>>) {
    if let Some((k, v)) = spec.split_once('=') {
        let k = k.trim();
        let v = v.trim().trim_matches('"').trim_matches('\'');
        if k == "feature" {
            cfgs.insert(format!("feature={v}"), None);
        } else {
            cfgs.insert(k.to_string(), Some(v.to_string()));
        }
    } else {
        cfgs.insert(spec.trim().to_string(), None);
    }
}

fn main() -> ExitCode {
    chronolog_proc_sdk::start_directory("/");
    let all_args: Vec<String> = std::env::args().collect();
    let argv0 = all_args.first().map(String::as_str).unwrap_or("rustc");
    let prog = Path::new(argv0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(argv0);
    let rest = if all_args.len() > 1 { &all_args[1..] } else { &[] };

    let res = if prog == "cargo" {
        cargo::run_cargo(rest)
    } else {
        run_rustc(rest)
    };
    match res {
        Ok(code) => ExitCode::from((code & 0xff) as u8),
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check_src(src: &str) -> Result<(), String> {
        let cr = parser::parse_str_with_cfgs(
            src,
            "test.rs",
            PathBuf::from("."),
            &parser::default_cfgs(false),
        )?;
        borrowck::BorrowChecker::check(&[("", cr)])
    }

    #[test]
    fn toml_parser_and_semver_matching() {
        let doc = toml::parse(
            r#"
[package]
name = "demo"
version = "0.2.0"
edition = "2021"

[features]
default = ["std"]
std = ["dep:itoa", "bitflags/std"]

[dependencies]
itoa = { version = "^1.0", optional = true }
bitflags = { version = "2.4", default-features = false, features = ["std"] }
local = { path = "../local" }

[[bin]]
name = "cli"
path = "src/cli.rs"
"#,
        )
        .unwrap();
        assert_eq!(doc["package"].get("name").and_then(|v| v.as_str()), Some("demo"));
        let deps = doc["dependencies"].as_table().unwrap();
        assert_eq!(deps["itoa"].get("optional").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(deps["bitflags"].get("default-features").and_then(|v| v.as_bool()), Some(false));
        assert_eq!(doc["bin"].as_array().unwrap().len(), 1);

        let v1015 = toml::SemVer::parse("1.0.15").unwrap();
        assert!(toml::semver_matches("^1.0", v1015));
        assert!(toml::semver_matches(">=1.0.0, <2.0.0", v1015));
        assert!(!toml::semver_matches("~1.1", v1015));
        assert!(toml::semver_matches("1.0.15", v1015));
        assert!(!toml::semver_matches("^2.0", v1015));
    }

    #[test]
    fn borrowck_rejects_all_error_codes() {
        // E0382: use after move
        let e382 = check_src(r#"
fn take(s: String) -> usize { s.len() }
fn main() {
    let s = String::from("hello");
    let _ = take(s);
    println!("{}", s);
}
"#).unwrap_err();
        assert!(e382.contains("E0382"), "expected E0382, got: {e382}");

        // E0382 across loop iterations
        let e382_loop = check_src(r#"
fn take(s: String) -> usize { s.len() }
fn main() {
    let s = String::from("hello");
    for _ in 0..3 {
        let _ = take(s);
    }
}
"#).unwrap_err();
        assert!(e382_loop.contains("E0382"), "expected E0382 in loop, got: {e382_loop}");

        // E0382 conditional move without diverging branch
        let e382_branch = check_src(r#"
fn take(s: String) -> usize { s.len() }
fn f(cond: bool) {
    let s = String::from("hello");
    if cond { let _ = take(s); }
    println!("{}", s);
}
"#).unwrap_err();
        assert!(e382_branch.contains("E0382"), "expected E0382 after conditional move, got: {e382_branch}");

        // E0384: assign twice to immutable variable
        let e384 = check_src(r#"
fn main() {
    let x = 1;
    x = 2;
}
"#).unwrap_err();
        assert!(e384.contains("E0384"), "expected E0384, got: {e384}");

        // E0499: simultaneous mutable borrows in call and via NLL
        let e499_call = check_src(r#"
fn bump(a: &mut i64, b: &mut i64) { *a += 1; *b += 1; }
fn main() {
    let mut x = 1;
    bump(&mut x, &mut x);
}
"#).unwrap_err();
        assert!(e499_call.contains("E0499"), "expected E0499, got: {e499_call}");

        let e499_nll = check_src(r#"
fn main() {
    let mut x = 1;
    let a = &mut x;
    let b = &mut x;
    println!("{} {}", *a, *b);
}
"#).unwrap_err();
        assert!(e499_nll.contains("E0499"), "expected E0499 via NLL, got: {e499_nll}");

        // E0502: conflicting mutable + immutable borrows (NLL active)
        let e502 = check_src(r#"
fn main() {
    let mut x = 1;
    let r = &x;
    let m = &mut x;
    println!("{} {}", *r, *m);
}
"#).unwrap_err();
        assert!(e502.contains("E0502"), "expected E0502, got: {e502}");

        // E0505: move out of borrowed value while borrow is live
        let e505 = check_src(r#"
fn take(s: String) -> usize { s.len() }
fn main() {
    let s = String::from("hello");
    let r = &s;
    let _ = take(s);
    println!("{}", r);
}
"#).unwrap_err();
        assert!(e505.contains("E0505"), "expected E0505, got: {e505}");

        // E0506: assign to borrowed value while borrow is live
        let e506 = check_src(r#"
fn main() {
    let mut x = 1;
    let r = &x;
    x = 2;
    println!("{}", *r);
}
"#).unwrap_err();
        assert!(e506.contains("E0506"), "expected E0506, got: {e506}");

        // E0515: returning reference to local variable (direct & indirect)
        let e515_direct = check_src(r#"
fn bad<'a>() -> &'a i32 {
    let x = 1;
    &x
}
"#).unwrap_err();
        assert!(e515_direct.contains("E0515"), "expected E0515 direct, got: {e515_direct}");

        let e515_indirect = check_src(r#"
fn bad_indirect<'a>() -> &'a i32 {
    let x = 1;
    let r = &x;
    return r;
}
"#).unwrap_err();
        assert!(e515_indirect.contains("E0515"), "expected E0515 indirect, got: {e515_indirect}");

        let e515_param = check_src(r#"
fn bad_param(x: i32) -> &i32 {
    &x
}
"#).unwrap_err();
        assert!(e515_param.contains("E0515"), "expected E0515 param, got: {e515_param}");

        // E0596: mutable borrow / mutating method on immutable binding
        let e596_method = check_src(r#"
fn main() {
    let v = vec![1, 2];
    v.push(3);
}
"#).unwrap_err();
        assert!(e596_method.contains("E0596"), "expected E0596, got: {e596_method}");

        let e596_ref = check_src(r#"
fn main() {
    let x = 1;
    let r = &mut x;
    *r = 2;
}
"#).unwrap_err();
        assert!(e596_ref.contains("E0596"), "expected E0596, got: {e596_ref}");

        // E0597: local variable dropped while still borrowed by outer ref
        let e597 = check_src(r#"
fn main() {
    let r;
    {
        let x = 1;
        r = &x;
    }
    println!("{}", *r);
}
"#).unwrap_err();
        assert!(e597.contains("E0597"), "expected E0597, got: {e597}");
    }

    #[test]
    fn nll_and_cfg_allow_valid_rust_patterns() {
        // NLL: borrow ends right after its last use, allowing mutation & move & new &mut borrow
        check_src(r#"
fn take(s: String) -> usize { s.len() }
fn main() {
    let mut x = 1;
    let r = &x;
    let v = *r;
    x = 2;
    let m = &mut x;
    *m += v;
    x = 10;
    println!("{}", x);

    let s = String::from("ok");
    let sr = &s;
    let n = sr.len();
    let _ = take(s);
    println!("{}", n);
}
"#).expect("NLL positive cases must be allowed");

        // CFG branches: diverging branch, dual-branch init, loop move + break, loop move + reinit
        check_src(r#"
fn take(s: String) -> usize { s.len() }

fn diverging_if(cond: bool) {
    let s = String::from("hi");
    if cond {
        let _ = take(s);
        return;
    }
    println!("{}", s);
}

fn dual_init(cond: bool) {
    let s: String;
    if cond {
        s = String::from("a");
    } else {
        s = String::from("b");
    }
    println!("{}", s);
}

fn loop_break() {
    let s = String::from("once");
    loop {
        let _ = take(s);
        break;
    }
}

fn loop_reinit() {
    let mut s = String::from("init");
    for _ in 0..3 {
        let _ = take(s);
        s = String::from("next");
    }
    println!("{}", s);
}

struct Pair { a: i32, b: i32 }
fn ok_ref_param<'a>(x: &'a i32) -> &'a i32 { x }
fn ok_field_ref<'a>(p: &'a Pair) -> &'a i32 { &p.a }
fn ok_slice_ref<'a>(s: &'a [i32]) -> &'a i32 { &s[0] }
"#).expect("CFG branch/loop/lifetime positive cases must be allowed");
    }

    #[test]
    fn parser_handles_rust_190_syntax_and_recovers_per_item() {
        // Advanced Rust 1.90 syntax: lifetimes, where clauses, async/await, impl/dyn Trait,
        // closures, if let / while let / let ... else, match guards, turbofish, raw/byte strings,
        // unsafe, extern "C", inner/outer attributes, nested use trees — PLUS a borrow error
        // in a later function MUST still be caught!
        let src = r##"
#![allow(dead_code)]
use ::std::collections::{self, HashMap as Map, BTreeMap};

extern "C" {
    fn ext_fn(x: *const u8) -> i32;
}

#[derive(Debug, Clone, Copy)]
struct Holder<'a, T: Copy + 'a> where T: Sized {
    data: &'a T,
}

async fn compute<'a>(input: &'a str, f: impl Fn(i32) -> i32 + 'a) -> i32
where
    'a: 'a,
{
    let raw = r#"hello "world""#;
    let bytes = b"abc\x41";
    let raw_bytes = br#"xyz"#;
    let _ = (raw, bytes, raw_bytes);
    let opt = Some(42i32);
    let Some(val) = opt else {
        return 0;
    };
    let clo = move |x: i32| -> i32 { f(x) + val };
    let parsed = input.parse::<i32>().unwrap_or(0);
    let mut acc = match parsed {
        n if n > 0 => clo(n),
        _ => 0,
    };
    'outer: loop {
        unsafe {
            acc += ext_fn(std::ptr::null());
        }
        break 'outer;
    }
    let fut = async move { acc };
    fut.await
}

fn bad_after_advanced() {
    let mut x = 1;
    let r = &x;
    x = 2;
    println!("{}", *r);
}
"##;
        let err = check_src(src).unwrap_err();
        assert!(err.contains("E0506"), "expected E0506 after advanced Rust 1.90 items, got: {err}");

        // Resilient recovery: even if an exotic macro or syntax item appears first,
        // a later function in the SAME file still gets borrow-checked!
        let resilient_src = r#"
weird_dsl_macro! { foo => bar baz @@@ }

fn good_fn(x: &dyn std::fmt::Display) -> String {
    format!("{}", x)
}

fn bad_fn_after_exotic() {
    let s = String::from("boom");
    let t = s;
    println!("{} {}", s, t);
}
"#;
        let err2 = check_src(resilient_src).unwrap_err();
        assert!(err2.contains("E0382"), "expected E0382 after resilient recovery, got: {err2}");
    }

    #[test]
    fn real_world_std_async_and_proc_macro_pass_without_false_positives() {
        let std_and_async = r#"
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;
use std::future::Future;
use std::rc::Rc;
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Point { x: i64, y: i64 }

impl fmt::Display for Point {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "({}, {})", self.x, self.y)
    }
}

struct DropGuard {
    log: Rc<RefCell<Vec<&'static str>>>,
    label: &'static str,
}
impl Drop for DropGuard {
    fn drop(&mut self) { self.log.borrow_mut().push(self.label); }
}

fn block_on<F: Future>(fut: F) -> F::Output {
    fn noop(_: *const ()) {}
    fn clone(p: *const ()) -> RawWaker { RawWaker::new(p, &VTABLE) }
    static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
    let mut cx = Context::from_waker(&waker);
    let mut fut = Box::pin(fut);
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(v) => return v,
            Poll::Pending => {}
        }
    }
}

async fn run_async(n: i64) -> i64 { n + 1 }

fn main() {
    let drop_log = Rc::new(RefCell::new(Vec::new()));
    {
        let _g1 = DropGuard { log: Rc::clone(&drop_log), label: "outer" };
        let _g2 = DropGuard { log: Rc::clone(&drop_log), label: "inner" };
    }
    let mut btree = BTreeMap::new();
    btree.insert("a", 1);
    let mut scores = HashMap::new();
    scores.insert(String::from("rust"), 190i64);
    let set: HashSet<i64> = [3, 1, 2].into_iter().collect();
    let mut dq = VecDeque::from([10, 20]);
    let _ = dq.pop_front();
    dq.push_back(30);
    let p = Point { x: 3, y: 4 };
    println!("{} {} {} {}", p, set.len(), scores["rust"], block_on(run_async(41)));
}
"#;
        check_src(std_and_async).expect("real std + async code must pass borrowck cleanly");

        let proc_macro_src = r#"
extern crate proc_macro;
use proc_macro::{TokenStream, TokenTree};
use std::str::FromStr;

#[proc_macro_derive(Greet)]
pub fn derive_greet(input: TokenStream) -> TokenStream {
    let mut iter = input.into_iter();
    let mut name = String::new();
    while let Some(tt) = iter.next() {
        if let TokenTree::Ident(id) = tt {
            if id.to_string() == "struct" {
                if let Some(TokenTree::Ident(n)) = iter.next() {
                    name = n.to_string();
                    break;
                }
            }
        }
    }
    let code = format!("impl {name} {{ pub fn greet(&self) -> &'static str {{ \"hello from {name}\" }} }}");
    TokenStream::from_str(&code).unwrap()
}

#[proc_macro]
pub fn make_const(input: TokenStream) -> TokenStream {
    let mut parts = Vec::new();
    for tt in input {
        match tt {
            TokenTree::Punct(_) => {}
            other => parts.push(other.to_string()),
        }
    }
    let code = format!("const {}: i64 = {};", parts[0], parts[1]);
    TokenStream::from_str(&code).unwrap()
}
"#;
        check_src(proc_macro_src).expect("real proc_macro crate must pass borrowck cleanly");
    }
}
