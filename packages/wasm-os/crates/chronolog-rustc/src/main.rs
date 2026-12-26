//! `rustc` and `cargo` multi-call WebAssembly compiler for Chronolog OS.
//!
//! Compiles Rust 2021 programs (single files or multi-file Cargo packages) to
//! WebAssembly executables inside the Chronolog OS sandbox using `/pkg/cc`
//! (Clang 23 + `wasm-ld` + `libchronolog-posix`) or `/pkg/wcc`.

mod ast;
mod borrowck;
mod cargo;
mod codegen;
mod lexer;
mod macros;
mod os;
mod parser;
mod runtime_c;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};

static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);

#[cfg(target_os = "wasi")]
#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

pub struct CompileOptions {
    pub input: PathBuf,
    pub output: PathBuf,
    pub emit_c_only: bool,
    pub check_only: bool,
    pub test_mode: bool,
    pub opt_level: u8,
    pub extra_libs: Vec<(String, PathBuf)>,
    pub cfgs: BTreeMap<String, Option<String>>,
}

pub fn compile_file(opts: &CompileOptions) -> Result<(), String> {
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

    #[cfg(target_os = "wasi")]
    let c_tmp = {
        let _ = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        PathBuf::from("/tmp/chronolog_rustc_unit.c")
    };
    #[cfg(not(target_os = "wasi"))]
    let c_tmp = {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        PathBuf::from(format!("/tmp/chronolog_rustc_{}_{}.c", std::process::id(), seq))
    };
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
    args.push(c_str.clone());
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

fn run_rustc(args: &[String]) -> Result<i32, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        println!("Chronolog OS rustc (wasm32-wasip1)\n\nUsage: rustc [options] <input.rs>\n\nOptions:\n  -o <file>         Write output to <file>\n  --test            Build a #[test] harness\n  -O                Optimize output (-O2)\n  --emit=c          Emit generated C11 instead of linking Wasm\n  --check           Parse and typecheck without linking\n  -V, --version     Print version info");
        return Ok(0);
    }
    if args.iter().any(|a| a == "-V" || a == "--version" || a == "-vV") {
        println!("rustc 1.85.0-chronolog (wasm32-wasip1)");
        if args.iter().any(|a| a == "-vV") {
            println!("binary: rustc\nhost: wasm32-wasip1\nrelease: 1.85.0-chronolog");
        }
        return Ok(0);
    }

    let mut input: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut emit_c_only = false;
    let mut check_only = false;
    let mut test_mode = false;
    let mut opt_level = 0u8;
    let mut cfgs: BTreeMap<String, Option<String>> = BTreeMap::new();

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-o" => {
                i += 1;
                output = args.get(i).map(PathBuf::from);
            }
            "--cfg" => {
                i += 1;
                if let Some(spec) = args.get(i) {
                    parse_cfg_flag(spec, &mut cfgs);
                }
            }
            "-O" => opt_level = 2,
            "--test" => test_mode = true,
            "--check" => check_only = true,
            "--emit=c" => emit_c_only = true,
            _ if a.starts_with("-C") => {
                if a.contains("opt-level=2") || a.contains("opt-level=3") {
                    opt_level = 2;
                }
                if a == "-C" {
                    i += 1;
                    if args.get(i).is_some_and(|v| v.contains("opt-level=2") || v.contains("opt-level=3")) {
                        opt_level = 2;
                    }
                }
            }
            "--edition" | "--crate-type" | "--crate-name" | "--out-dir" | "-L" | "--extern" | "--target" => {
                i += 1;
            }
            _ if a.starts_with("--edition=") || a.starts_with("--crate-type=") || a.starts_with("--crate-name=") || a.starts_with("--target=") || a.starts_with("-L") => {}
            _ if a.starts_with('-') => {}
            _ => input = Some(PathBuf::from(a)),
        }
        i += 1;
    }

    let input = input.ok_or("error: no input file given")?;
    let input = os::resolve_path(&input);
    let default_out = input
        .file_stem()
        .map(|s| {
            if emit_c_only {
                PathBuf::from(format!("{}.c", s.to_string_lossy()))
            } else {
                PathBuf::from(s)
            }
        })
        .unwrap_or_else(|| PathBuf::from("a.out"));
    let output = os::resolve_path(&output.unwrap_or(default_out));

    compile_file(&CompileOptions {
        input,
        output,
        emit_c_only,
        check_only,
        test_mode,
        opt_level,
        extra_libs: vec![],
        cfgs,
    })?;
    Ok(0)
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
        let dir = std::env::temp_dir().join(format!("chronolog_rustc_test_{}_{}_{}", std::process::id(), seq, test_mode));
        let _ = std::fs::create_dir_all(&dir);
        let rs = dir.join("main.rs");
        let bin = dir.join("main_bin");
        std::fs::write(&rs, src).unwrap();
        compile_file(&CompileOptions {
            input: rs,
            output: bin.clone(),
            emit_c_only: false,
            check_only: false,
            test_mode,
            opt_level: 1,
            extra_libs: vec![],
            cfgs: BTreeMap::new(),
        })
        .expect("compile_file failed");
        let out = std::process::Command::new(&bin).output().expect("run failed");
        let _ = std::fs::remove_dir_all(&dir);
        (out.status.code().unwrap_or(1), String::from_utf8_lossy(&out.stdout).into_owned())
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
            emit_c_only: false,
            check_only: true,
            test_mode: false,
            opt_level: 0,
            extra_libs: vec![],
            cfgs: BTreeMap::new(),
        });
        let _ = std::fs::remove_dir_all(&dir);
        res
    }

    #[test]
    fn compiles_structs_enums_traits_generics_iterators_and_hashmap() {
        let src = r#"
use std::collections::HashMap;

trait Area {
    fn area(&self) -> f64;
}

struct Rect {
    w: f64,
    h: f64,
}

impl Rect {
    fn new(w: f64, h: f64) -> Self {
        Self { w, h }
    }
}

impl Area for Rect {
    fn area(&self) -> f64 {
        self.w * self.h
    }
}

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

fn max_of<T>(a: T, b: T) -> T {
    if a > b { a } else { b }
}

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
        r.area(),
        eval(&expr),
        evens_sum,
        max_of(17, 29),
        alice,
        parsed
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
fn test_add() {
    assert_eq!(add(2, 3), 5);
}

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
    fn compiles_macro_rules_async_await_dyn_trait_and_derives() {
        let src = r#"
macro_rules! sum_all {
    ($($x:expr),* $(,)?) => {{
        let mut _s: i64 = 0;
        $( _s += $x; )*
        _s
    }};
}

macro_rules! make_adder {
    ($name:ident, $k:expr) => {
        fn $name(v: i64) -> i64 { v + $k }
    };
}

make_adder!(add_ten, 10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Pt {
    x: i64,
    y: i64,
}

trait Shape {
    fn area(&self) -> i64;
}

struct Square { side: i64 }
struct Rect2 { w: i64, h: i64 }

impl Shape for Square {
    fn area(&self) -> i64 { self.side * self.side }
}
impl Shape for Rect2 {
    fn area(&self) -> i64 { self.w * self.h }
}

fn measure(s: &dyn Shape) -> i64 {
    s.area()
}

async fn compute_double(n: i64) -> i64 {
    n * 2
}

async fn pipeline(n: i64) -> i64 {
    let a = compute_double(n).await;
    let b = async { a + 5 }.await;
    let (u, v) = join!(compute_double(3), compute_double(4));
    b + u + v
}

fn main() {
    let p0 = Pt::default();
    let p1 = Pt { x: 3, y: 4 };
    let p2 = p1; // Copy works without moving!
    assert_eq!(p1, p2);
    assert_ne!(p0, p1);
    let sq = Square { side: 5 };
    let r = Box::new(Rect2 { w: 4, h: 6 });
    let dyn_r: Box<dyn Shape> = r;
    let ans = block_on(pipeline(10));
    println!(
        "mac={} add={} dbg={} dyn={} async={} str={}",
        sum_all!(1, 2, 3, 4, 5),
        add_ten(7),
        p1,
        measure(&sq) + dyn_r.area(),
        ans,
        concat!("rust-", "2021")
    );
}
"#;
        let (code, stdout) = compile_and_run_host(src, false);
        assert_eq!(code, 0, "stdout: {stdout}");
        assert_eq!(
            stdout.trim(),
            "mac=15 add=17 dbg=Pt { x: 3, y: 4 } dyn=49 async=39 str=rust-2021"
        );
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
