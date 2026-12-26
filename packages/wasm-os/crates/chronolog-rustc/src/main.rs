//! `rustc` and `cargo` multi-call WebAssembly toolchain driver for Chronolog OS.
//!
//! Drives the real Rust 1.90.0 compiler (`/pkg/mrustc` + precompiled Rust 1.90.0
//! `libcore`/`liballoc`/`libstd`/`libtest`/`libpanic_unwind` sysroot at `/pkg/mrustc/lib`
//! + `/pkg/cc` Clang 23 / LLD / `libchronolog-posix`), with a fast borrow-checking pre-pass
//! (`E0382`, `E0384`, `E0596`, `E0499`, `E0502`) and full Cargo package/dependency orchestration.

mod ast;
mod borrowck;
mod cargo;
mod codegen;
mod lexer;
mod macros;
mod os;
mod parser;
mod runtime_c;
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
    pub extra_libs: Vec<(String, PathBuf)>,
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
            extra_libs: Vec::new(),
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

/// Fast AST borrow-check pre-pass (`E0382`, `E0384`, `E0596`, `E0499`, `E0502`).
/// Only rejects when our lightweight parser understands the file cleanly; advanced Rust 1.90
/// constructs fall through to `mrustc` so valid Rust code is never false-rejected.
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
    if !opts.panic_mode.is_empty() && (opts.crate_type == "bin" || opts.test_mode) {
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

/// Legacy host fallback compiler used only when `/pkg/mrustc` is absent (e.g. host `cargo test`).
fn compile_fallback(opts: &CompileOptions) -> Result<(), String> {
    let mut cfgs = parser::default_cfgs(opts.test_mode);
    for (k, v) in &opts.cfgs {
        cfgs.insert(k.clone(), v.clone());
    }
    let mut crates = Vec::new();
    for (lib_name, lib_path) in &opts.extra_libs {
        let cr = parser::parse_file_with_cfgs(lib_path, &cfgs)?;
        crates.push((lib_name.as_str(), cr));
    }
    let root = parser::parse_file_with_cfgs(&opts.input, &cfgs)?;
    crates.push(("", root));

    borrowck::BorrowChecker::check(&crates)?;

    let c_source = codegen::Codegen::generate(&crates, opts.test_mode)?;
    if opts.check_only {
        return Ok(());
    }
    if opts.emit_c_only {
        std::fs::write(&opts.output, c_source)
            .map_err(|e| format!("error: cannot write `{}`: {e}", opts.output.display()))?;
        return Ok(());
    }

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let c_tmp = PathBuf::from(format!("/tmp/chronolog_rustc_{}_{}.c", std::process::id(), seq));
    std::fs::write(&c_tmp, &c_source)
        .map_err(|e| format!("error: cannot write temporary C file: {e}"))?;

    let (cc_path, is_cc) = os::find_c_compiler().ok_or_else(|| {
        "error: no C/Wasm backend compiler found (install `/pkg/cc` or `/pkg/wcc`)".to_string()
    })?;

    let out_str = opts.output.to_string_lossy().to_string();
    let c_str = c_tmp.to_string_lossy().to_string();
    let mut args = vec![cc_path.to_string()];
    if is_cc {
        if opts.opt_level >= 2 {
            args.push("-O2".into());
        } else {
            args.push("-O1".into());
        }
        args.push("-Wno-unused-function".into());
        args.push("-Wno-unused-variable".into());
        args.push("-Wno-unused-parameter".into());
    }
    args.push(c_str);
    args.push("-o".into());
    args.push(out_str);
    if is_cc {
        args.push("-lm".into());
    }

    let cwd = os::current_dir().to_string_lossy().to_string();
    let rc = os::run(cc_path, &args, &cwd);
    let _ = std::fs::remove_file(&c_tmp);
    match rc? {
        0 => Ok(()),
        code => Err(format!("error: backend `{cc_path}` exited with status {code}")),
    }
}

pub fn compile_file(opts: &CompileOptions) -> Result<(), String> {
    if let Some((mrustc_bin, sysroot_lib)) = os::find_mrustc() {
        compile_with_mrustc(&mrustc_bin, &sysroot_lib, opts)
    } else {
        compile_fallback(opts)
    }
}

fn run_rustc(args: &[String]) -> Result<i32, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        println!(
            "Chronolog OS rustc {RUSTC_VERSION} (wasm32-wasip1)\n\nUsage: rustc [options] <input.rs>\n\nOptions:\n  -o <file>              Write output to <file>\n  --out-dir <dir>        Write output to <dir>\n  --edition <year>       Rust edition (2015, 2018, 2021, 2024)\n  --crate-name <name>    Set crate name\n  --crate-type <type>    bin, lib, rlib\n  --extern <name>=<path> Link external crate\n  -L <dir>               Add library search path\n  -l <lib>               Link native library\n  --cfg <spec>           Configure conditional compilation\n  --test                 Build a #[test] harness with libtest\n  -O, -C opt-level=N     Optimize output\n  --emit=c               Emit generated C11 instead of linking Wasm\n  --check                Parse, borrow-check, and type-check without linking\n  --print <kind>         Print sysroot, target-libdir, or cfg\n  -V, --version          Print version info"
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

    fn compile_and_run_host(src: &str, test_mode: bool) -> (i32, String) {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "chronolog_rustc_test_{}_{}_{}",
            std::process::id(),
            seq,
            test_mode
        ));
        let _ = std::fs::create_dir_all(&dir);
        let rs = dir.join("main.rs");
        let bin = dir.join("main_bin");
        std::fs::write(&rs, src).unwrap();
        compile_file(&CompileOptions {
            input: rs,
            output: bin.clone(),
            test_mode,
            opt_level: 1,
            ..Default::default()
        })
        .expect("compile_file failed");
        let out = std::process::Command::new(&bin).output().expect("run failed");
        let _ = std::fs::remove_dir_all(&dir);
        (
            out.status.code().unwrap_or(1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    }

    fn check_only_err(src: &str) -> Result<(), String> {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("chronolog_rustc_chk_{}_{}", std::process::id(), seq));
        let _ = std::fs::create_dir_all(&dir);
        let rs = dir.join("main.rs");
        std::fs::write(&rs, src).unwrap();
        let res = compile_file(&CompileOptions {
            input: rs,
            output: dir.join("out"),
            check_only: true,
            ..Default::default()
        });
        let _ = std::fs::remove_dir_all(&dir);
        res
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
    fn compiles_structs_enums_traits_generics_iterators_and_hashmap() {
        let src = r#"
use std::collections::HashMap;

trait Area {
    fn area(&self) -> f64;
}

struct Rect { w: f64, h: f64 }
impl Rect { fn new(w: f64, h: f64) -> Self { Self { w, h } } }
impl Area for Rect { fn area(&self) -> f64 { self.w * self.h } }

enum Expr {
    Num(i64),
    Add(Box<Expr>, Box<Expr>),
    Mul(Box<Expr>, Box<Expr>),
}

fn eval(e: &Expr) -> i64 {
    match e {
        Expr::Num(n) => n,
        Expr::Add(a, b) => eval(&*a) + eval(&*b),
        Expr::Mul(a, b) => eval(&*a) * eval(&*b),
    }
}

fn max_of<T>(a: T, b: T) -> T { if a > b { a } else { b } }

fn parse_sum(s: &str) -> Result<i64, String> {
    let mut total: i64 = 0;
    for part in s.split(",") {
        let n = part.trim().parse::<i64>()?;
        total += n;
    }
    Ok(total)
}

fn main() {
    let r = Rect::new(3.0, 4.0);
    let expr = Expr::Mul(
        Box::new(Expr::Add(Box::new(Expr::Num(2)), Box::new(Expr::Num(3)))),
        Box::new(Expr::Num(7)),
    );
    let evens_sum: i64 = (1..=10).filter(|x| x % 2 == 0).map(|x| x * x).sum();
    let mut scores: HashMap<String, i64> = HashMap::new();
    scores.insert(String::from("alice"), 42);
    let alice = scores.get("alice").unwrap_or(0);
    let parsed = parse_sum("10, 20, 12").unwrap();
    println!(
        "area={:.1} expr={} evens={} max={} alice={} parsed={}",
        r.area(), eval(&expr), evens_sum, max_of(17, 29), alice, parsed
    );
}
"#;
        let (code, stdout) = compile_and_run_host(src, false);
        assert_eq!(code, 0);
        assert_eq!(stdout.trim(), "area=12.0 expr=35 evens=220 max=29 alice=42 parsed=42");
    }

    #[test]
    fn runs_unit_test_harness_including_should_panic() {
        let src = r#"
fn add(a: i64, b: i64) -> i64 { a + b }

#[test]
fn test_add() { assert_eq!(add(2, 3), 5); }

#[test]
#[should_panic]
fn test_oob_panics() {
    let v = vec![1, 2, 3];
    let _ = v[10];
}
"#;
        let (code, stdout) = compile_and_run_host(src, true);
        assert_eq!(code, 0, "stdout: {stdout}");
        assert!(stdout.contains("running 2 tests"), "stdout: {stdout}");
        assert!(stdout.contains("2 passed; 0 failed"), "stdout: {stdout}");
    }

    #[test]
    fn borrow_checker_rejects_moves_immut_assign_and_aliasing() {
        let e382 = check_only_err(r#"
fn take(s: String) -> usize { s.len() }
fn main() {
    let s = String::from("hello");
    let _ = take(s);
    println!("{}", s);
}
"#).unwrap_err();
        assert!(e382.contains("E0382"), "expected E0382, got: {e382}");

        let e384 = check_only_err(r#"
fn main() {
    let x = 1;
    x = 2;
}
"#).unwrap_err();
        assert!(e384.contains("E0384"), "expected E0384, got: {e384}");

        let e596 = check_only_err(r#"
fn main() {
    let v = vec![1, 2];
    v.push(3);
}
"#).unwrap_err();
        assert!(e596.contains("E0596"), "expected E0596, got: {e596}");

        let e499 = check_only_err(r#"
fn bump(a: &mut i64, b: &mut i64) { *a += 1; *b += 1; }
fn main() {
    let mut x = 1;
    bump(&mut x, &mut x);
}
"#).unwrap_err();
        assert!(e499.contains("E0499"), "expected E0499, got: {e499}");

        let e502 = check_only_err(r#"
fn main() {
    let mut x = 1;
    let r = &x;
    let m = &mut x;
    println!("{} {}", *r, *m);
}
"#).unwrap_err();
        assert!(e502.contains("E0502"), "expected E0502, got: {e502}");
    }
}
