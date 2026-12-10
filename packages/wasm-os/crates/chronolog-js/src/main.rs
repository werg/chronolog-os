//! `js.wasm` (`/pkg/js`): Chronolog-native Wasm JavaScript runtime powered by Boa + `chronolog_proc`.
//!
//! Usage:
//!   js -e "console.log(1 + 2)"
//!   js /mnt/script.js [args...]
//!   echo "console.log('hi')" | js
//!
//! Exposes `console.log` / `console.error`, `process.argv` / `process.env`, and `chronolog`:
//!   chronolog.readFile(path)
//!   chronolog.writeFile(path, text)
//!   chronolog.sql(query, paramsJson?)
//!   chronolog.exec(query, paramsJson?)
//!   chronolog.query(topic, queryJson?)
//!   chronolog.sha256(text)

use boa_engine::object::ObjectInitializer;
use boa_engine::property::Attribute;
use boa_engine::{js_string, Context, JsArgs, JsError, JsValue, NativeFunction, Source};
use chronolog_proc_sdk as sdk;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, Read};

fn resolve_path(p: &str) -> String {
    if p.starts_with('/') {
        return p.to_string();
    }
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    if cwd == "/" { format!("/{p}") } else { format!("{cwd}/{p}") }
}

fn fmt_args(args: &[JsValue], ctx: &mut Context) -> String {
    let mut parts = Vec::with_capacity(args.len());
    for a in args {
        let s = a
            .to_string(ctx)
            .map(|js| js.to_std_string_escaped())
            .unwrap_or_else(|_| "[object]".to_string());
        parts.push(s);
    }
    parts.join(" ")
}

fn install_globals(ctx: &mut Context, script_args: &[String]) {
    let console = ObjectInitializer::new(ctx)
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                println!("{}", fmt_args(args, ctx));
                Ok(JsValue::undefined())
            }),
            js_string!("log"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                eprintln!("{}", fmt_args(args, ctx));
                Ok(JsValue::undefined())
            }),
            js_string!("error"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                eprintln!("{}", fmt_args(args, ctx));
                Ok(JsValue::undefined())
            }),
            js_string!("warn"),
            1,
        )
        .build();
    let _ = ctx.register_global_property(js_string!("console"), console, Attribute::all());

    let chronolog = ObjectInitializer::new(ctx)
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let path = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let abs = resolve_path(&path);
                let text = fs::read_to_string(&abs)
                    .map_err(|e| JsError::from_opaque(js_string!(format!("readFile({abs}): {e}")).into()))?;
                Ok(JsValue::from(js_string!(text)))
            }),
            js_string!("readFile"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let path = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let data = args.get_or_undefined(1).to_string(ctx)?.to_std_string_escaped();
                let abs = resolve_path(&path);
                fs::write(&abs, data.as_bytes())
                    .map_err(|e| JsError::from_opaque(js_string!(format!("writeFile({abs}): {e}")).into()))?;
                Ok(JsValue::undefined())
            }),
            js_string!("writeFile"),
            2,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let sql = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let params: Vec<Value> = if let Some(p) = args.get(1) {
                    if p.is_undefined() || p.is_null() {
                        Vec::new()
                    } else {
                        serde_json::from_str(&p.to_string(ctx)?.to_std_string_escaped()).unwrap_or_default()
                    }
                } else {
                    Vec::new()
                };
                let topic = args
                    .get(2)
                    .filter(|v| !v.is_undefined())
                    .and_then(|v| v.to_string(ctx).ok())
                    .map(|s| s.to_std_string_escaped())
                    .unwrap_or_else(|| "db".to_string());
                let res = sdk::query_sql(&topic, &sql, &params)
                    .map_err(|e| JsError::from_opaque(js_string!(e).into()))?;
                Ok(JsValue::from(js_string!(serde_json::to_string(&res).unwrap_or_default())))
            }),
            js_string!("sql"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let sql = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let params: Vec<Value> = if let Some(p) = args.get(1) {
                    if p.is_undefined() || p.is_null() {
                        Vec::new()
                    } else {
                        serde_json::from_str(&p.to_string(ctx)?.to_std_string_escaped()).unwrap_or_default()
                    }
                } else {
                    Vec::new()
                };
                let topic = args
                    .get(2)
                    .filter(|v| !v.is_undefined())
                    .and_then(|v| v.to_string(ctx).ok())
                    .map(|s| s.to_std_string_escaped())
                    .unwrap_or_else(|| "db".to_string());
                sdk::exec_sql(&topic, &json!({ "statements": [{ "sql": sql, "params": params }] }))
                    .map_err(|e| JsError::from_opaque(js_string!(e).into()))?;
                Ok(JsValue::from(true))
            }),
            js_string!("exec"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let topic = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                let q: Value = args
                    .get(1)
                    .filter(|v| !v.is_undefined())
                    .and_then(|v| v.to_string(ctx).ok())
                    .and_then(|s| serde_json::from_str(&s.to_std_string_escaped()).ok())
                    .unwrap_or(Value::Null);
                let res = sdk::query_topic(&topic, &q)
                    .map_err(|e| JsError::from_opaque(js_string!(e).into()))?;
                Ok(JsValue::from(js_string!(serde_json::to_string(&res).unwrap_or_default())))
            }),
            js_string!("query"),
            1,
        )
        .function(
            NativeFunction::from_fn_ptr(|_, args, ctx| {
                let s = args.get_or_undefined(0).to_string(ctx)?.to_std_string_escaped();
                Ok(JsValue::from(js_string!(sdk::sha256_hex(s.as_bytes()))))
            }),
            js_string!("sha256"),
            1,
        )
        .build();
    let _ = ctx.register_global_property(js_string!("chronolog"), chronolog, Attribute::all());

    let argv_json = serde_json::to_string(script_args).unwrap_or_else(|_| "[]".to_string());
    let env_map: std::collections::BTreeMap<String, String> = env::vars().collect();
    let env_json = serde_json::to_string(&env_map).unwrap_or_else(|_| "{}".to_string());
    let bootstrap = format!(
        "globalThis.process = {{ argv: {argv_json}, env: {env_json} }};"
    );
    let _ = ctx.eval(Source::from_bytes(bootstrap.as_bytes()));
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let (code, script_args) = if args.len() >= 3 && (args[1] == "-e" || args[1] == "--eval") {
        (args[2].clone(), args[3..].to_vec())
    } else if args.len() >= 2 && !args[1].starts_with('-') {
        let abs = resolve_path(&args[1]);
        match fs::read_to_string(&abs) {
            Ok(s) => (s, args[2..].to_vec()),
            Err(e) => {
                eprintln!("js: {}: {e}", args[1]);
                std::process::exit(1);
            }
        }
    } else {
        let mut buf = String::new();
        let _ = io::stdin().read_to_string(&mut buf);
        (buf, Vec::new())
    };

    let mut ctx = Context::default();
    install_globals(&mut ctx, &script_args);
    match ctx.eval(Source::from_bytes(code.as_bytes())) {
        Ok(_) => {}
        Err(err) => {
            eprintln!("js: {err}");
            std::process::exit(1);
        }
    }
}
