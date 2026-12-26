//! `jq.wasm` (`/pkg/jq`): Full jq filter engine compiled to `wasm32-wasip1` via `jaq`.
//!
//! Supports: `-r` (raw output), `-c` (compact), `-n` (null input), `-s` (slurp),
//! `-e` (exit status), `--arg name val`, `--argjson name json`, filter, and optional file paths.

use jaq_core::load::{Arena, File, Loader};
use jaq_core::{Compiler, Ctx, RcIter};
use jaq_json::Val;
use serde_json::Value;
use std::env;
use std::fs;
use std::io::{self, Read, Write};

fn resolve_path(p: &str) -> String {
    if p.starts_with('/') {
        return p.to_string();
    }
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    if cwd == "/" { format!("/{p}") } else { format!("{cwd}/{p}") }
}

fn parse_stream(text: &str) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let de = serde_json::Deserializer::from_str(text).into_iter::<Value>();
    for item in de {
        out.push(item.map_err(|e| format!("parse error: {e}"))?);
    }
    Ok(out)
}

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut raw = false;
    let mut compact = false;
    let mut null_input = false;
    let mut slurp = false;
    let mut exit_status = false;
    let mut vars: Vec<(String, Val)> = Vec::new();
    let mut filter: Option<String> = None;
    let mut files: Vec<String> = Vec::new();

    let mut i = 1;
    while i < args.len() {
        let a = &args[i];
        if filter.is_none() && a == "--arg" && i + 2 < args.len() {
            vars.push((args[i + 1].clone(), Val::from(args[i + 2].clone())));
            i += 3;
            continue;
        }
        if filter.is_none() && a == "--argjson" && i + 2 < args.len() {
            let v: Value = match serde_json::from_str(&args[i + 2]) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("jq: --argjson {}: {e}", args[i + 1]);
                    std::process::exit(2);
                }
            };
            vars.push((args[i + 1].clone(), Val::from(v)));
            i += 3;
            continue;
        }
        if filter.is_none() && a.starts_with('-') && a.len() > 1 {
            for ch in a[1..].chars() {
                match ch {
                    'r' => raw = true,
                    'c' => compact = true,
                    'n' => null_input = true,
                    's' => slurp = true,
                    'e' => exit_status = true,
                    _ => {}
                }
            }
            i += 1;
            continue;
        }
        if filter.is_none() {
            filter = Some(a.clone());
        } else {
            files.push(a.clone());
        }
        i += 1;
    }

    let filter_src = filter.unwrap_or_else(|| ".".to_string());
    let program = File {
        code: filter_src.as_str(),
        path: (),
    };
    let loader = Loader::new(jaq_std::defs().chain(jaq_json::defs()));
    let arena = Arena::default();
    let modules = match loader.load(&arena, program) {
        Ok(m) => m,
        Err(errs) => {
            eprintln!("jq: compile error: {errs:?}");
            std::process::exit(3);
        }
    };
    let var_names: Vec<String> = vars.iter().map(|(k, _)| format!("${k}")).collect();
    let var_vals: Vec<Val> = vars.into_iter().map(|(_, v)| v).collect();
    let compiler = Compiler::default()
        .with_funs(jaq_std::funs().chain(jaq_json::funs()))
        .with_global_vars(var_names.iter().map(|s| s.as_str()));
    let compiled = match compiler.compile(modules) {
        Ok(c) => c,
        Err(errs) => {
            eprintln!("jq: compile error: {errs:?}");
            std::process::exit(3);
        }
    };

    let mut inputs: Vec<Value> = Vec::new();
    if null_input {
        inputs.push(Value::Null);
    } else if files.is_empty() {
        let mut buf = String::new();
        let _ = io::stdin().read_to_string(&mut buf);
        match parse_stream(&buf) {
            Ok(v) => inputs.extend(v),
            Err(e) => {
                eprintln!("jq: {e}");
                std::process::exit(4);
            }
        }
    } else {
        for f in &files {
            let abs = resolve_path(f);
            let text = match fs::read_to_string(&abs) {
                Ok(t) => t,
                Err(e) => {
                    eprintln!("jq: {f}: {e}");
                    std::process::exit(2);
                }
            };
            match parse_stream(&text) {
                Ok(v) => inputs.extend(v),
                Err(e) => {
                    eprintln!("jq: {f}: {e}");
                    std::process::exit(4);
                }
            }
        }
    }

    if slurp {
        inputs = vec![Value::Array(inputs)];
    }

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut last_truthy = false;
    let empty_inputs = RcIter::new(core::iter::empty());

    for val in inputs {
        let jaq_in = Val::from(val);
        let ctx = Ctx::new(var_vals.clone(), &empty_inputs);
        for item in compiled.run((ctx, jaq_in)) {
            match item {
                Ok(v) => {
                    let jv: Value = v.into();
                    last_truthy = !matches!(jv, Value::Null | Value::Bool(false));
                    if raw {
                        if let Value::String(s) = &jv {
                            let _ = writeln!(out, "{s}");
                            continue;
                        }
                    }
                    let rendered = if compact {
                        serde_json::to_string(&jv).unwrap_or_default()
                    } else {
                        serde_json::to_string_pretty(&jv).unwrap_or_default()
                    };
                    let _ = writeln!(out, "{rendered}");
                }
                Err(e) => {
                    eprintln!("jq: error: {e}");
                    std::process::exit(5);
                }
            }
        }
    }
    let _ = out.flush();
    if exit_status && !last_truthy {
        std::process::exit(1);
    }
}
