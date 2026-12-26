//! `tendril-build.wasm` (`/pkg/tendril-build`, also aliased as `/pkg/oxc` & `/pkg/ast`):
//!
//! Pure-Rust, zero-Node, `wasm32-wasip1` JavaScript/TypeScript compiler, Tendriller on-sandbox
//! page builder, reducer determinism linter, and LSP-grade AST symbol outliner powered by Oxc.
//!
//! Subcommands:
//!   tendril-build check <file...>                    Syntax + semantic diagnostics (JSON or human)
//!   tendril-build ast <file>                         LSP-grade symbol outline, imports & diagnostics (JSON)
//!   tendril-build lint <file...>                     Chronolog reducer determinism linter & builtin detector
//!   tendril-build transpile <in> [--out <out>] [--minify]
//!                                                    Transpile TS/TSX/JSX -> ES2022 JS (+ optional minify)
//!   tendril-build page <page-dir> --out <out-dir> [--importmap <json-file>] [--config <json-file>] [--minify]
//!                                                    Full on-sandbox Tendriller page build over /mnt (zero node_modules!)

use chronolog_proc_sdk as sdk;
use oxc_allocator::Allocator;
use oxc_ast::ast::{Declaration, Expression, ImportOrExportKind, Statement};
use oxc_codegen::{Codegen, CodegenOptions};
use oxc_minifier::{Minifier, MinifierOptions};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::{GetSpan, SourceType};
use oxc_transformer::{TransformOptions, Transformer};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
use std::fs;
use std::path::Path;

fn resolve_path(p: &str) -> String {
    if p.starts_with('/') {
        return norm_posix(p);
    }
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    norm_posix(&format!("{cwd}/{p}"))
}

fn norm_posix(raw: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    format!("/{}", parts.join("/"))
}

fn parent_dir(path: &str) -> String {
    match path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => path[..i].to_string(),
    }
}

struct LineIndex {
    starts: Vec<usize>,
    len: usize,
}

impl LineIndex {
    fn new(src: &str) -> Self {
        let mut starts = Vec::with_capacity(src.len() / 40 + 2);
        starts.push(0);
        for (i, &b) in src.as_bytes().iter().enumerate() {
            if b == b'\n' {
                starts.push(i + 1);
            }
        }
        Self { starts, len: src.len() }
    }

    fn line_col(&self, offset: usize) -> (usize, usize) {
        let clamped = offset.min(self.len);
        let idx = self.starts.partition_point(|&s| s <= clamped).saturating_sub(1);
        (idx + 1, clamped - self.starts[idx] + 1)
    }
}

fn content_hash(bytes: &[u8]) -> String {
    let h = sdk::sha256_hex(bytes);
    if !h.is_empty() {
        return h;
    }
    // Native test fallback when the Wasm host `chronolog_proc.sha256` import is stubbed.
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in bytes {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x9e3779b97f4a7c15) ^ (b as u64);
    }
    format!("{h1:016x}{h2:016x}{:016x}", bytes.len())
}

fn source_type_for(path: &str) -> SourceType {
    SourceType::from_path(Path::new(path)).unwrap_or_else(|_| SourceType::mjs())
}

fn collect_ast_js(path: &str, src: &str) -> Value {
    let allocator = Allocator::default();
    let st = source_type_for(path);
    let parsed = Parser::new(&allocator, src, st).parse();
    let lines = LineIndex::new(src);

    let mut diagnostics: Vec<Value> = parsed
        .errors
        .iter()
        .map(|err| {
            let (line, col) = err
                .labels
                .as_ref()
                .and_then(|l| l.first())
                .map(|l| lines.line_col(l.offset()))
                .unwrap_or((1, 1));
            json!({ "severity": "error", "message": err.to_string(), "line": line, "column": col })
        })
        .collect();

    let mut symbols: Vec<Value> = Vec::new();
    let mut imports: Vec<Value> = Vec::new();

    let push_decl = |decl: &Declaration, exported: bool, symbols: &mut Vec<Value>| {
        let span = decl.span();
        let (line, _) = lines.line_col(span.start as usize);
        let (end_line, _) = lines.line_col(span.end as usize);
        match decl {
            Declaration::FunctionDeclaration(f) => {
                if let Some(id) = &f.id {
                    symbols.push(json!({ "name": id.name.as_str(), "kind": "function", "exported": exported, "line": line, "endLine": end_line }));
                }
            }
            Declaration::ClassDeclaration(c) => {
                if let Some(id) = &c.id {
                    symbols.push(json!({ "name": id.name.as_str(), "kind": "class", "exported": exported, "line": line, "endLine": end_line }));
                }
            }
            Declaration::VariableDeclaration(v) => {
                for d in &v.declarations {
                    if let Some(id) = d.id.get_binding_identifier() {
                        symbols.push(json!({ "name": id.name.as_str(), "kind": "variable", "exported": exported, "line": line, "endLine": end_line }));
                    }
                }
            }
            Declaration::TSTypeAliasDeclaration(t) => {
                symbols.push(json!({ "name": t.id.name.as_str(), "kind": "type", "exported": exported, "line": line, "endLine": end_line }));
            }
            Declaration::TSInterfaceDeclaration(i) => {
                symbols.push(json!({ "name": i.id.name.as_str(), "kind": "interface", "exported": exported, "line": line, "endLine": end_line }));
            }
            Declaration::TSEnumDeclaration(e) => {
                symbols.push(json!({ "name": e.id.name.as_str(), "kind": "enum", "exported": exported, "line": line, "endLine": end_line }));
            }
            _ => {}
        }
    };

    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(imp) => {
                let specs: Vec<String> = imp
                    .specifiers
                    .as_ref()
                    .map(|list| {
                        list.iter()
                            .map(|s| s.name().to_string())
                            .collect()
                    })
                    .unwrap_or_default();
                let (line, _) = lines.line_col(imp.span.start as usize);
                imports.push(json!({
                    "source": imp.source.value.as_str(),
                    "typeOnly": imp.import_kind == ImportOrExportKind::Type,
                    "specifiers": specs,
                    "line": line
                }));
            }
            Statement::ExportNamedDeclaration(exp) => {
                if let Some(decl) = &exp.declaration {
                    push_decl(decl, true, &mut symbols);
                }
                if let Some(source) = &exp.source {
                    let (line, _) = lines.line_col(exp.span.start as usize);
                    imports.push(json!({ "source": source.value.as_str(), "reexport": true, "line": line }));
                }
            }
            Statement::ExportDefaultDeclaration(exp) => {
                let (line, _) = lines.line_col(exp.span.start as usize);
                let (end_line, _) = lines.line_col(exp.span.end as usize);
                symbols.push(json!({ "name": "default", "kind": "export-default", "exported": true, "line": line, "endLine": end_line }));
            }
            Statement::ExportAllDeclaration(exp) => {
                let (line, _) = lines.line_col(exp.span.start as usize);
                imports.push(json!({ "source": exp.source.value.as_str(), "reexport": true, "line": line }));
            }
            _ => {
                if let Some(decl) = stmt.as_declaration() {
                    push_decl(decl, false, &mut symbols);
                }
            }
        }
    }

    if parsed.errors.is_empty() {
        let sem = SemanticBuilder::new().with_check_syntax_error(true).build(&parsed.program);
        for err in sem.errors {
            let (line, col) = err
                .labels
                .as_ref()
                .and_then(|l| l.first())
                .map(|l| lines.line_col(l.offset()))
                .unwrap_or((1, 1));
            diagnostics.push(json!({ "severity": "error", "message": err.to_string(), "line": line, "column": col }));
        }
    }

    json!({
        "path": path,
        "language": if st.is_typescript() { "typescript" } else { "javascript" },
        "ok": diagnostics.is_empty(),
        "symbols": symbols,
        "imports": imports,
        "diagnostics": diagnostics
    })
}

fn collect_ast_line_based(path: &str, src: &str, lang: &str) -> Value {
    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    for (idx, line) in src.lines().enumerate() {
        let trimmed = line.trim();
        let ln = idx + 1;
        if lang == "python" {
            if let Some(rest) = trimmed.strip_prefix("def ").or_else(|| trimmed.strip_prefix("async def ")) {
                let name = rest.split('(').next().unwrap_or("").trim();
                if !name.is_empty() {
                    symbols.push(json!({ "name": name, "kind": "function", "exported": !name.starts_with('_'), "line": ln }));
                }
            } else if let Some(rest) = trimmed.strip_prefix("class ") {
                let name = rest.split(['(', ':']).next().unwrap_or("").trim();
                if !name.is_empty() {
                    symbols.push(json!({ "name": name, "kind": "class", "exported": !name.starts_with('_'), "line": ln }));
                }
            } else if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
                imports.push(json!({ "source": trimmed, "line": ln }));
            }
        } else if lang == "rust" {
            let exported = trimmed.starts_with("pub ");
            let body = trimmed.strip_prefix("pub ").unwrap_or(trimmed);
            for (kw, kind) in [("fn ", "function"), ("async fn ", "function"), ("struct ", "struct"), ("enum ", "enum"), ("trait ", "trait")] {
                if let Some(rest) = body.strip_prefix(kw) {
                    let name = rest.split(['(', '<', '{', ' ', ';']).next().unwrap_or("").trim();
                    if !name.is_empty() {
                        symbols.push(json!({ "name": name, "kind": kind, "exported": exported, "line": ln }));
                    }
                    break;
                }
            }
            if trimmed.starts_with("use ") {
                imports.push(json!({ "source": trimmed, "line": ln }));
            }
        }
    }
    json!({
        "path": path,
        "language": lang,
        "ok": true,
        "symbols": symbols,
        "imports": imports,
        "diagnostics": []
    })
}

fn lint_reducer(path: &str, src: &str) -> Value {
    let allocator = Allocator::default();
    let st = source_type_for(path);
    let parsed = Parser::new(&allocator, src, st).parse();
    let lines = LineIndex::new(src);
    let mut violations: Vec<Value> = Vec::new();
    let mut builtins: BTreeSet<String> = BTreeSet::new();
    let mut imports: BTreeSet<String> = BTreeSet::new();

    for err in &parsed.errors {
        let (line, col) = err
            .labels
            .as_ref()
            .and_then(|l| l.first())
            .map(|l| lines.line_col(l.offset()))
            .unwrap_or((1, 1));
        violations.push(json!({ "code": "syntax_error", "message": err.to_string(), "line": line, "column": col }));
    }

    for stmt in &parsed.program.body {
        if let Statement::ImportDeclaration(imp) = stmt {
            let spec = imp.source.value.as_str();
            imports.insert(spec.to_string());
            if spec.starts_with("chronolog:") {
                builtins.insert(spec.to_string());
            }
        }
    }

    // Walk AST expressions via SemanticBuilder / lightweight identifier + member inspection
    let sem = SemanticBuilder::new().build(&parsed.program);
    for node in sem.semantic.nodes().iter() {
        match node.kind() {
            oxc_ast::AstKind::IdentifierReference(ident) => {
                let name = ident.name.as_str();
                let code = match name {
                    "fetch" | "XMLHttpRequest" | "WebSocket" => Some("nondeterministic_network"),
                    "setTimeout" | "setInterval" => Some("nondeterministic_timer"),
                    "eval" | "Function" => Some("dynamic_code_eval"),
                    "process" => Some("ambient_host_process"),
                    "Intl" => Some("locale_dependent_intl"),
                    _ => None,
                };
                if let Some(code) = code {
                    let (line, col) = lines.line_col(ident.span.start as usize);
                    violations.push(json!({ "code": code, "symbol": name, "line": line, "column": col }));
                }
            }
            oxc_ast::AstKind::StaticMemberExpression(mem) => {
                if let Expression::Identifier(obj) = &mem.object {
                    let pair = (obj.name.as_str(), mem.property.name.as_str());
                    if matches!(
                        pair,
                        ("Date", "now")
                            | ("Math", "random")
                            | ("performance", "now")
                            | ("crypto", "randomUUID")
                            | ("crypto", "getRandomValues")
                    ) {
                        let (line, col) = lines.line_col(mem.span.start as usize);
                        violations.push(json!({
                            "code": "nondeterministic_api",
                            "symbol": format!("{}.{}", pair.0, pair.1),
                            "line": line,
                            "column": col
                        }));
                    }
                }
            }
            oxc_ast::AstKind::NewExpression(ne) => {
                if let Expression::Identifier(id) = &ne.callee {
                    if id.name.as_str() == "Date" && ne.arguments.is_empty() {
                        let (line, col) = lines.line_col(ne.span.start as usize);
                        violations.push(json!({ "code": "nondeterministic_clock", "symbol": "new Date()", "line": line, "column": col }));
                    }
                }
            }
            _ => {}
        }
    }

    json!({
        "path": path,
        "ok": violations.is_empty(),
        "builtins": builtins.into_iter().collect::<Vec<_>>(),
        "imports": imports.into_iter().collect::<Vec<_>>(),
        "violations": violations
    })
}

fn transpile_source_with_allocator(
    allocator: &mut Allocator,
    path: &str,
    src: &str,
    minify: bool,
    import_map: &BTreeMap<String, String>,
) -> Result<(String, Vec<String>), String> {
    allocator.reset();
    let st = source_type_for(path);
    let mut parsed = Parser::new(allocator, src, st).parse();
    if !parsed.errors.is_empty() {
        let errs: Vec<String> = parsed.errors.iter().map(|e| e.to_string()).collect();
        return Err(errs.join("\n"));
    }
    let mut relative_imports = Vec::new();
    let mut bare_imports = Vec::new();
    let mut record_spec = |s: &str| {
        if s.starts_with("./") || s.starts_with("../") {
            relative_imports.push(s.to_string());
        } else if !s.starts_with('/') && !s.contains(':') {
            bare_imports.push(s.to_string());
        }
    };
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ImportDeclaration(imp) => {
                if imp.import_kind != ImportOrExportKind::Type {
                    record_spec(imp.source.value.as_str());
                }
            }
            Statement::ExportNamedDeclaration(exp) => {
                if let Some(s) = &exp.source {
                    record_spec(s.value.as_str());
                }
            }
            Statement::ExportAllDeclaration(exp) => {
                record_spec(exp.source.value.as_str());
            }
            _ => {}
        }
    }

    // Fast pre-check avoids SemanticBuilder work on files with no dynamic import().
    let mut cached_scoping = None;
    let has_dynamic_import = src.contains("import(") || src.contains("import (");
    let needs_transform = st.is_typescript() || st.is_jsx();
    if has_dynamic_import || needs_transform {
        let sem = SemanticBuilder::new().build(&parsed.program);
        if has_dynamic_import {
            for node in sem.semantic.nodes().iter() {
                if let oxc_ast::AstKind::ImportExpression(ie) = node.kind() {
                    if let Expression::StringLiteral(lit) = &ie.source {
                        record_spec(lit.value.as_str());
                    }
                }
            }
        }
        if needs_transform {
            cached_scoping = Some(sem.semantic.into_scoping());
        }
    }

    let mut code = if !needs_transform && !minify {
        // Plain JS/ESM without minification: parser already validated syntax and extracted imports.
        src.to_string()
    } else {
        if needs_transform {
            let scoping = cached_scoping.unwrap_or_else(|| SemanticBuilder::new().build(&parsed.program).semantic.into_scoping());
            let ret = Transformer::new(allocator, Path::new(path), &TransformOptions::default())
                .build_with_scoping(scoping, &mut parsed.program);
            if !ret.errors.is_empty() {
                let errs: Vec<String> = ret.errors.iter().map(|e| e.to_string()).collect();
                return Err(errs.join("\n"));
            }
        }
        if minify {
            Minifier::new(MinifierOptions::default()).minify(allocator, &mut parsed.program);
        }
        let codegen_opts = CodegenOptions {
            minify,
            ..CodegenOptions::default()
        };
        Codegen::new().with_options(codegen_opts).build(&parsed.program).code
    };

    // Rewrite relative .ts/.tsx/.jsx specifiers to .mjs in emitted output (including backticks from Oxc minifier)
    for spec in &relative_imports {
        for ext in [".tsx", ".ts", ".jsx"] {
            if let Some(stem) = spec.strip_suffix(ext) {
                for q in ['"', '\'', '`'] {
                    let from = format!("{q}{spec}{q}");
                    if code.contains(&from) {
                        code = code.replace(&from, &format!("{q}{stem}.mjs{q}"));
                    }
                }
            }
        }
    }
    // Rewrite bare specifiers matched by importmap.json (so both main-thread modules AND
    // Dedicated Web Workers — which do not inherit document <script type="importmap"> — resolve cleanly!)
    for spec in &bare_imports {
        if let Some(mapped) = import_map.get(spec) {
            for q in ['"', '\'', '`'] {
                let from = format!("{q}{spec}{q}");
                if code.contains(&from) {
                    code = code.replace(&from, &format!("{q}{mapped}{q}"));
                }
            }
        }
    }
    Ok((code, relative_imports))
}

fn transpile_source(
    path: &str,
    src: &str,
    minify: bool,
    import_map: &BTreeMap<String, String>,
) -> Result<(String, Vec<String>), String> {
    let mut allocator = Allocator::default();
    transpile_source_with_allocator(&mut allocator, path, src, minify, import_map)
}

fn resolve_local_file_cached(
    cache: &mut HashMap<(String, String), Option<String>>,
    from_dir: &str,
    spec: &str,
) -> Option<String> {
    let key = (from_dir.to_string(), spec.to_string());
    if let Some(hit) = cache.get(&key) {
        return hit.clone();
    }
    let resolved = resolve_local_file(from_dir, spec);
    cache.insert(key, resolved.clone());
    resolved
}

fn resolve_local_file(from_dir: &str, spec: &str) -> Option<String> {
    let base = norm_posix(&format!("{from_dir}/{spec}"));
    if Path::new(&base).is_file() {
        return Some(base);
    }
    // If specifier already carries an explicit known extension, avoid probing 8 extra suffixes.
    if base.ends_with(".mjs")
        || base.ends_with(".js")
        || base.ends_with(".ts")
        || base.ends_with(".tsx")
        || base.ends_with(".jsx")
        || base.ends_with(".json")
        || base.ends_with(".css")
        || base.ends_with(".html")
    {
        return None;
    }
    let mut candidate = String::with_capacity(base.len() + 10);
    for suffix in [
        ".mjs",
        ".js",
        ".ts",
        ".tsx",
        ".jsx",
        "/index.mjs",
        "/index.js",
        "/index.ts",
    ] {
        candidate.clear();
        candidate.push_str(&base);
        candidate.push_str(suffix);
        if Path::new(&candidate).is_file() {
            return Some(candidate);
        }
    }
    None
}

fn output_rel_path(page_dir: &str, abs_file: &str) -> String {
    let prefix = if page_dir == "/" { "/".to_string() } else { format!("{page_dir}/") };
    let rel = abs_file.strip_prefix(&prefix).unwrap_or(abs_file.trim_start_matches('/'));
    for ext in [".tsx", ".ts", ".jsx"] {
        if let Some(stem) = rel.strip_suffix(ext) {
            return format!("{stem}.mjs");
        }
    }
    rel.to_string()
}

fn resolve_module_entries(
    cache: &mut HashMap<(String, String), Option<String>>,
    page_dir: &str,
    spec: &str,
) -> Vec<String> {
    if let Some(file) = resolve_local_file_cached(cache, page_dir, spec) {
        return vec![file];
    }
    let dir_path = norm_posix(&format!("{page_dir}/{spec}"));
    let mut found = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir_path) {
        let mut names: Vec<String> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        names.sort();
        for name in names {
            if name.ends_with(".mjs")
                || name.ends_with(".js")
                || name.ends_with(".ts")
                || name.ends_with(".tsx")
                || name.ends_with(".jsx")
            {
                let full = norm_posix(&format!("{dir_path}/{name}"));
                if Path::new(&full).is_file() {
                    found.push(full);
                }
            }
        }
    }
    found
}

fn build_tendriller_page(
    page_dir: &str,
    out_dir: &str,
    importmap_path: Option<&str>,
    config_path: Option<&str>,
    minify: bool,
    lint_path: Option<&str>,
    incremental: bool,
) -> Result<Value, String> {
    // Optional combined reducer lint pass in the same Wasm process (eliminates a second shell+Wasm boot)
    let lint_report = if let Some(lp) = lint_path {
        if Path::new(lp).is_file() {
            let src = fs::read_to_string(lp).map_err(|e| format!("read lint {lp}: {e}"))?;
            let rep = lint_reducer(lp, &src);
            let ok = rep.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let combined = json!({ "ok": ok, "files": [rep] });
            if !ok {
                return Ok(json!({
                    "ok": false,
                    "protocol": "tendriller-page-build/v3-wasm",
                    "stage": "lint",
                    "lint": combined
                }));
            }
            Some(combined)
        } else {
            None
        }
    } else {
        None
    };

    let manifest_path = format!("{page_dir}/tendril.json");
    let manifest: Value = if Path::new(&manifest_path).is_file() {
        let raw = fs::read_to_string(&manifest_path).map_err(|e| format!("read tendril.json: {e}"))?;
        serde_json::from_str(&raw).map_err(|e| format!("parse tendril.json: {e}"))?
    } else {
        json!({})
    };

    let entry_rel = manifest.get("entry").and_then(|v| v.as_str()).unwrap_or("page.mjs");
    let html_rel = manifest.get("html").and_then(|v| v.as_str()).unwrap_or("index.html");
    let worker_rel = manifest.get("worker").and_then(|v| v.as_str()).unwrap_or("worker.mjs");

    fs::create_dir_all(out_dir).map_err(|e| format!("mkdir {out_dir}: {e}"))?;
    let mut created_dirs: HashSet<String> = HashSet::new();
    created_dirs.insert(out_dir.to_string());
    let mut resolve_cache: HashMap<(String, String), Option<String>> = HashMap::new();
    let mut allocator = Allocator::default();

    let mut queue: Vec<String> = Vec::new();
    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut written: BTreeMap<String, Value> = BTreeMap::new();

    let entry_abs = resolve_local_file_cached(&mut resolve_cache, page_dir, entry_rel)
        .ok_or_else(|| format!("entry file not found: {page_dir}/{entry_rel}"))?;
    queue.push(entry_abs.clone());

    let (import_map_val, import_map, import_map_hash): (Option<Value>, BTreeMap<String, String>, String) =
        if let Some(im_path) = importmap_path {
            let im_raw = fs::read_to_string(im_path).map_err(|e| format!("read importmap {im_path}: {e}"))?;
            let im_hash = content_hash(im_raw.as_bytes());
            let im_val: Value = serde_json::from_str(&im_raw).map_err(|e| format!("parse importmap: {e}"))?;
            let mut map = BTreeMap::new();
            if let Some(obj) = im_val.get("imports").and_then(|v| v.as_object()) {
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        map.insert(k.clone(), s.to_string());
                    }
                }
            }
            (Some(im_val), map, im_hash)
        } else {
            (None, BTreeMap::new(), String::new())
        };

    // Load optional incremental cache when requested and build parameters match
    let cache_path = format!("{out_dir}/.tendril-build-cache.json");
    let prev_cache: Option<Value> = if incremental && Path::new(&cache_path).is_file() {
        fs::read_to_string(&cache_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(|v| {
                v.get("version").and_then(|x| x.as_u64()) == Some(1)
                    && v.get("minify").and_then(|x| x.as_bool()) == Some(minify)
                    && v.get("importmapHash").and_then(|x| x.as_str()) == Some(import_map_hash.as_str())
            })
    } else {
        None
    };
    let prev_files = prev_cache.as_ref().and_then(|v| v.get("files")).and_then(|v| v.as_object());
    let prev_copy = prev_cache.as_ref().and_then(|v| v.get("copy")).and_then(|v| v.as_object());
    let mut next_cache_files: BTreeMap<String, Value> = BTreeMap::new();
    let mut next_cache_copy: BTreeMap<String, Value> = BTreeMap::new();
    let mut reused_files: usize = 0;
    let mut rebuilt_files: usize = 0;

    let worker_abs = resolve_local_file_cached(&mut resolve_cache, page_dir, worker_rel);
    if let Some(w) = &worker_abs {
        queue.push(w.clone());
    } else if let Some(dom) = resolve_local_file_cached(&mut resolve_cache, page_dir, "domain.mjs") {
        // Auto-generate worker.mjs importing servePageWorker + domain.mjs (rewriting the bare
        // specifier via import_map because Dedicated Workers do not inherit HTML importmaps!)
        let worker_helper = import_map
            .get("@tendriller/kit/helpers/page-worker")
            .map(String::as_str)
            .unwrap_or("@tendriller/kit/helpers/page-worker");
        let generated = format!(
            "import {{ servePageWorker }} from '{worker_helper}';\nimport {{ definition }} from './domain.mjs';\nservePageWorker({{ definition }});\n"
        );
        let out_worker = format!("{out_dir}/worker.mjs");
        fs::write(&out_worker, generated.as_bytes()).map_err(|e| format!("write worker.mjs: {e}"))?;
        written.insert(
            "worker.mjs".to_string(),
            json!({ "bytes": generated.len(), "sha256": sdk::sha256_hex(generated.as_bytes()), "generated": true }),
        );
        rebuilt_files += 1;
        queue.push(dom);
    }

    // Extra module entrypoints declared in tendril.json `modules` (e.g. `sim/simulation-worker.mjs` or `sim`)
    if let Some(modules) = manifest.get("modules").and_then(|v| v.as_array()) {
        for item in modules {
            if let Some(spec) = item.as_str() {
                for abs in resolve_module_entries(&mut resolve_cache, page_dir, spec) {
                    queue.push(abs);
                }
            }
        }
    }

    while let Some(abs) = queue.pop() {
        if !visited.insert(abs.clone()) {
            continue;
        }
        let src_bytes = fs::read(&abs).map_err(|e| format!("read {abs}: {e}"))?;
        let rel_out = output_rel_path(page_dir, &abs);
        let out_file = format!("{out_dir}/{rel_out}");
        let src_hash = if incremental { Some(content_hash(&src_bytes)) } else { None };

        // Incremental cache fast-path: skip Oxc parsing/transform/minification/write when unchanged
        if let (Some(sh), Some(pf)) = (src_hash.as_deref().filter(|s| !s.is_empty()), prev_files) {
            if let Some(entry) = pf.get(&rel_out) {
                let cached_src = entry.get("srcHash").and_then(|v| v.as_str());
                let cached_out = entry.get("outHash").and_then(|v| v.as_str());
                let cached_bytes = entry.get("bytes").and_then(|v| v.as_u64());
                let cached_imports = entry.get("relImports").and_then(|v| v.as_array());
                if cached_src == Some(sh)
                    && cached_out.is_some()
                    && cached_bytes.is_some()
                    && cached_imports.is_some()
                {
                    if let Ok(meta) = fs::metadata(&out_file) {
                        if meta.len() == cached_bytes.unwrap() {
                            written.insert(
                                rel_out.clone(),
                                json!({ "bytes": cached_bytes.unwrap(), "sha256": cached_out.unwrap(), "cached": true }),
                            );
                            next_cache_files.insert(rel_out, entry.clone());
                            reused_files += 1;
                            let dir = parent_dir(&abs);
                            for spec_val in cached_imports.unwrap() {
                                if let Some(spec) = spec_val.as_str() {
                                    if let Some(dep) = resolve_local_file_cached(&mut resolve_cache, &dir, spec) {
                                        queue.push(dep);
                                    }
                                }
                            }
                            continue;
                        }
                    }
                }
            }
        }

        let src = String::from_utf8(src_bytes).map_err(|e| format!("utf8 {abs}: {e}"))?;
        if let Some(parent) = Path::new(&out_file).parent().and_then(|p| p.to_str()) {
            if created_dirs.insert(parent.to_string()) {
                let _ = fs::create_dir_all(parent);
            }
        }
        if abs.ends_with(".json") || abs.ends_with(".css") || abs.ends_with(".txt") {
            let out_hash = sdk::sha256_hex(src.as_bytes());
            fs::write(&out_file, src.as_bytes()).map_err(|e| format!("write {out_file}: {e}"))?;
            written.insert(rel_out.clone(), json!({ "bytes": src.len(), "sha256": out_hash }));
            if let Some(sh) = src_hash {
                next_cache_files.insert(rel_out, json!({ "srcHash": sh, "outHash": out_hash, "bytes": src.len(), "relImports": [] }));
            }
            rebuilt_files += 1;
            continue;
        }
        let (code, rel_imports) = transpile_source_with_allocator(&mut allocator, &abs, &src, minify, &import_map)?;
        let out_hash = sdk::sha256_hex(code.as_bytes());
        fs::write(&out_file, code.as_bytes()).map_err(|e| format!("write {out_file}: {e}"))?;
        written.insert(rel_out.clone(), json!({ "bytes": code.len(), "sha256": out_hash }));
        if let Some(sh) = src_hash {
            next_cache_files.insert(
                rel_out,
                json!({ "srcHash": sh, "outHash": out_hash, "bytes": code.len(), "relImports": rel_imports }),
            );
        }
        rebuilt_files += 1;
        let dir = parent_dir(&abs);
        for spec in rel_imports {
            if let Some(dep) = resolve_local_file_cached(&mut resolve_cache, &dir, &spec) {
                queue.push(dep);
            }
        }
    }

    // Copy optional static assets listed in tendril.json `copy`
    if let Some(copies) = manifest.get("copy").and_then(|v| v.as_array()) {
        for item in copies {
            if let Some(rel) = item.as_str() {
                let src_path = norm_posix(&format!("{page_dir}/{rel}"));
                if Path::new(&src_path).is_file() {
                    let clean_rel = rel.trim_start_matches('/').to_string();
                    let dst = format!("{out_dir}/{clean_rel}");
                    let bytes = fs::read(&src_path).map_err(|e| format!("read {src_path}: {e}"))?;
                    let digest = content_hash(&bytes);
                    let reused = if let Some(pc) = prev_copy {
                        if let Some(entry) = pc.get(&clean_rel) {
                            !digest.is_empty()
                                && entry.get("srcHash").and_then(|v| v.as_str()) == Some(digest.as_str())
                                && fs::metadata(&dst).map(|m| m.len() == bytes.len() as u64).unwrap_or(false)
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if reused {
                        written.insert(clean_rel.clone(), json!({ "bytes": bytes.len(), "sha256": digest, "cached": true }));
                        reused_files += 1;
                    } else {
                        if let Some(p) = Path::new(&dst).parent().and_then(|p| p.to_str()) {
                            if created_dirs.insert(p.to_string()) {
                                let _ = fs::create_dir_all(p);
                            }
                        }
                        fs::write(&dst, &bytes).map_err(|e| format!("write {dst}: {e}"))?;
                        written.insert(clean_rel.clone(), json!({ "bytes": bytes.len(), "sha256": digest }));
                        rebuilt_files += 1;
                    }
                    if incremental {
                        next_cache_copy.insert(clean_rel, json!({ "srcHash": digest, "bytes": bytes.len() }));
                    }
                }
            }
        }
    }

    let write_if_changed = |path: &str, bytes: &[u8]| -> Result<bool, String> {
        if incremental {
            if let Ok(existing) = fs::read(path) {
                if existing == bytes {
                    return Ok(false);
                }
            }
        }
        fs::write(path, bytes).map_err(|e| format!("write {path}: {e}"))?;
        Ok(true)
    };

    // Copy configuration.json if supplied
    if let Some(cfg_path) = config_path {
        let bytes = fs::read(cfg_path).map_err(|e| format!("read config {cfg_path}: {e}"))?;
        let dst = format!("{out_dir}/configuration.json");
        let changed = write_if_changed(&dst, &bytes)?;
        written.insert("configuration.json".to_string(), json!({ "bytes": bytes.len(), "sha256": sdk::sha256_hex(&bytes), "cached": !changed }));
    }

    // Process index.html and inject <script type="importmap"> before module scripts when supplied
    let html_src_path = norm_posix(&format!("{page_dir}/{html_rel}"));
    let mut html = if Path::new(&html_src_path).is_file() {
        fs::read_to_string(&html_src_path).map_err(|e| format!("read {html_src_path}: {e}"))?
    } else {
        let entry_out = output_rel_path(page_dir, &entry_abs);
        format!("<!doctype html><html><head><meta charset=\"utf-8\"></head><body><script type=\"module\" src=\"./{entry_out}\"></script></body></html>\n")
    };
    if let Some(im_val) = import_map_val {
        let im_tag = format!("<script type=\"importmap\">{}</script>\n", serde_json::to_string(&im_val).unwrap_or_default());
        if let Some(idx) = html.find("<script") {
            html.insert_str(idx, &im_tag);
        } else if let Some(idx) = html.find("</head>") {
            html.insert_str(idx, &im_tag);
        } else {
            html = format!("{im_tag}{html}");
        }
    }
    let out_html = format!("{out_dir}/index.html");
    let html_changed = write_if_changed(&out_html, html.as_bytes())?;
    written.insert("index.html".to_string(), json!({ "bytes": html.len(), "sha256": sdk::sha256_hex(html.as_bytes()), "cached": !html_changed }));

    // Emit deterministic tendriller-boot.json
    let entry_out = output_rel_path(page_dir, &entry_abs);
    let boot = json!({
        "format": "tendriller-boot/v1",
        "protocol": "tendriller-page-build/v3-wasm",
        "entry": entry_out,
        "worker": "worker.mjs",
        "files": written.keys().cloned().collect::<Vec<_>>()
    });
    let boot_str = serde_json::to_string_pretty(&boot).unwrap_or_default() + "\n";
    let boot_changed = write_if_changed(&format!("{out_dir}/tendriller-boot.json"), boot_str.as_bytes())?;
    written.insert("tendriller-boot.json".to_string(), json!({ "bytes": boot_str.len(), "sha256": sdk::sha256_hex(boot_str.as_bytes()), "cached": !boot_changed }));

    if incremental {
        let cache_doc = json!({
            "version": 1,
            "minify": minify,
            "importmapHash": import_map_hash,
            "files": next_cache_files,
            "copy": next_cache_copy
        });
        let cache_bytes = serde_json::to_string(&cache_doc).unwrap_or_default();
        let _ = write_if_changed(&cache_path, cache_bytes.as_bytes());
    }

    let total_bytes: usize = written
        .values()
        .filter_map(|v| v.get("bytes").and_then(|b| b.as_u64()))
        .map(|b| b as usize)
        .sum();

    let mut report = json!({
        "ok": true,
        "protocol": "tendriller-page-build/v3-wasm",
        "outDir": out_dir,
        "totalBytes": total_bytes,
        "reusedFiles": reused_files,
        "rebuiltFiles": rebuilt_files,
        "files": written
    });
    if let Some(lr) = lint_report {
        if let Some(obj) = report.as_object_mut() {
            obj.insert("lint".to_string(), lr);
        }
    }
    Ok(report)
}

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() {
    let args: Vec<String> = env::args().collect();
    let prog = args.first().map(|s| s.rsplit('/').next().unwrap_or(s.as_str())).unwrap_or("tendril-build");
    // Multicall convenience: `/pkg/ast <file>` invokes `ast` directly
    let (sub, rest): (&str, &[String]) = if prog == "ast" {
        ("ast", if args.len() > 1 { &args[1..] } else { &[] })
    } else if args.len() >= 2 {
        (args[1].as_str(), &args[2..])
    } else {
        eprintln!("usage: tendril-build <page|transpile|lint|ast|check> [args...]");
        std::process::exit(2);
    };

    match sub {
        "ast" => {
            let Some(file) = rest.first() else {
                eprintln!("ast: file path required");
                std::process::exit(2);
            };
            let abs = resolve_path(file);
            let src = match fs::read_to_string(&abs) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("ast: {file}: {e}");
                    std::process::exit(1);
                }
            };
            let report = if abs.ends_with(".py") {
                collect_ast_line_based(&abs, &src, "python")
            } else if abs.ends_with(".rs") {
                collect_ast_line_based(&abs, &src, "rust")
            } else {
                collect_ast_js(&abs, &src)
            };
            println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
            if report.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                std::process::exit(1);
            }
        }
        "check" => {
            if rest.is_empty() {
                eprintln!("check: file path(s) required");
                std::process::exit(2);
            }
            let mut results = Vec::new();
            let mut all_ok = true;
            for f in rest {
                let abs = resolve_path(f);
                let src = match fs::read_to_string(&abs) {
                    Ok(s) => s,
                    Err(e) => {
                        all_ok = false;
                        results.push(json!({ "path": abs, "ok": false, "diagnostics": [{ "severity": "error", "message": e.to_string() }] }));
                        continue;
                    }
                };
                let r = collect_ast_js(&abs, &src);
                if r.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                    all_ok = false;
                }
                results.push(r);
            }
            println!("{}", serde_json::to_string_pretty(&json!({ "ok": all_ok, "files": results })).unwrap_or_default());
            if !all_ok {
                std::process::exit(1);
            }
        }
        "lint" => {
            if rest.is_empty() {
                eprintln!("lint: file path(s) required");
                std::process::exit(2);
            }
            let mut reports = Vec::new();
            let mut all_ok = true;
            for f in rest {
                let abs = resolve_path(f);
                let src = match fs::read_to_string(&abs) {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("lint: {f}: {e}");
                        std::process::exit(1);
                    }
                };
                let rep = lint_reducer(&abs, &src);
                if rep.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                    all_ok = false;
                }
                reports.push(rep);
            }
            println!("{}", serde_json::to_string_pretty(&json!({ "ok": all_ok, "files": reports })).unwrap_or_default());
            if !all_ok {
                std::process::exit(1);
            }
        }
        "transpile" | "bundle" => {
            let mut input_file: Option<String> = None;
            let mut out_file: Option<String> = None;
            let mut minify = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--out" | "-o" if i + 1 < rest.len() => {
                        out_file = Some(resolve_path(&rest[i + 1]));
                        i += 2;
                    }
                    "--minify" | "-m" => {
                        minify = true;
                        i += 1;
                    }
                    other => {
                        if input_file.is_none() {
                            input_file = Some(resolve_path(other));
                        }
                        i += 1;
                    }
                }
            }
            let Some(abs) = input_file else {
                eprintln!("transpile: input file required");
                std::process::exit(2);
            };
            let src = match fs::read_to_string(&abs) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("transpile: {abs}: {e}");
                    std::process::exit(1);
                }
            };
            match transpile_source(&abs, &src, minify, &BTreeMap::new()) {
                Ok((code, _)) => {
                    if let Some(out) = out_file {
                        if let Err(e) = fs::write(&out, code.as_bytes()) {
                            eprintln!("transpile: write {out}: {e}");
                            std::process::exit(1);
                        }
                    } else {
                        print!("{code}");
                    }
                }
                Err(e) => {
                    eprintln!("transpile error:\n{e}");
                    std::process::exit(1);
                }
            }
        }
        "page" => {
            let mut page_dir: Option<String> = None;
            let mut out_dir: Option<String> = None;
            let mut importmap: Option<String> = None;
            let mut config: Option<String> = None;
            let mut lint_path: Option<String> = None;
            let mut minify = false;
            let mut incremental = false;
            let mut i = 0;
            while i < rest.len() {
                match rest[i].as_str() {
                    "--out" | "-o" if i + 1 < rest.len() => {
                        out_dir = Some(resolve_path(&rest[i + 1]));
                        i += 2;
                    }
                    "--importmap" if i + 1 < rest.len() => {
                        importmap = Some(resolve_path(&rest[i + 1]));
                        i += 2;
                    }
                    "--config" if i + 1 < rest.len() => {
                        config = Some(resolve_path(&rest[i + 1]));
                        i += 2;
                    }
                    "--lint" if i + 1 < rest.len() => {
                        lint_path = Some(resolve_path(&rest[i + 1]));
                        i += 2;
                    }
                    "--minify" | "-m" => {
                        minify = true;
                        i += 1;
                    }
                    "--incremental" => {
                        incremental = true;
                        i += 1;
                    }
                    other => {
                        if page_dir.is_none() {
                            page_dir = Some(resolve_path(other));
                        }
                        i += 1;
                    }
                }
            }
            let Some(pdir) = page_dir else {
                eprintln!("page: <page-dir> --out <out-dir> required");
                std::process::exit(2);
            };
            let odir = out_dir.unwrap_or_else(|| format!("{pdir}/dist"));
            match build_tendriller_page(
                &pdir,
                &odir,
                importmap.as_deref(),
                config.as_deref(),
                minify,
                lint_path.as_deref(),
                incremental,
            ) {
                Ok(report) => {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
                    if report.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("tendril-build page error: {e}");
                    std::process::exit(1);
                }
            }
        }
        other => {
            eprintln!("tendril-build: unknown subcommand '{other}' (expected page|transpile|lint|ast|check)");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(tag: &str) -> String {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = format!("/tmp/chronolog-build-test-{tag}-{nanos}");
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn dynamic_imports_traversed_and_rewritten() {
        let dir = tmp_dir("dyn");
        let src = format!("{dir}/src");
        let out = format!("{dir}/out");
        fs::create_dir_all(format!("{src}/sim")).unwrap();
        fs::write(
            format!("{src}/tendril.json"),
            r#"{"entry":"page.mjs","worker":"worker.mjs","modules":["sim"]}"#,
        )
        .unwrap();
        fs::write(
            format!("{src}/page.mjs"),
            r#"
            const loadLazy = () => import('./lazy.ts');
            const loadKit = () => import('@tendriller/kit/helpers/agent-connect');
            export { loadLazy, loadKit };
            "#,
        )
        .unwrap();
        fs::write(format!("{src}/lazy.ts"), "export const x: number = 42;\n").unwrap();
        fs::write(
            format!("{src}/worker.mjs"),
            "import { servePageWorker } from '@tendriller/kit/helpers/page-worker';\nexport { servePageWorker };\n",
        )
        .unwrap();
        fs::write(
            format!("{src}/sim/simulation-worker.mjs"),
            "import { createRollback } from '@tendriller/kit/helpers/simulation-runtime';\nexport { createRollback };\n",
        )
        .unwrap();
        let im_path = format!("{dir}/importmap.json");
        fs::write(
            &im_path,
            r#"{"imports":{
                "@tendriller/kit/helpers/agent-connect":"/_tendril/sdk/kit-agent-connect.mjs",
                "@tendriller/kit/helpers/page-worker":"/_tendril/sdk/kit-page-worker.mjs",
                "@tendriller/kit/helpers/simulation-runtime":"/_tendril/sdk/kit-simulation-runtime.mjs"
            }}"#,
        )
        .unwrap();

        let rep = build_tendriller_page(&src, &out, Some(&im_path), None, true, None, true).unwrap();
        assert_eq!(rep["ok"], true);
        let files = rep["files"].as_object().unwrap();
        assert!(files.contains_key("page.mjs"));
        assert!(files.contains_key("lazy.mjs"));
        assert!(files.contains_key("worker.mjs"));
        assert!(files.contains_key("sim/simulation-worker.mjs"));

        let page_out = fs::read_to_string(format!("{out}/page.mjs")).unwrap();
        assert!(page_out.contains("./lazy.mjs"), "page_out={page_out}");
        assert!(page_out.contains("/_tendril/sdk/kit-agent-connect.mjs"), "page_out={page_out}");
        let sim_out = fs::read_to_string(format!("{out}/sim/simulation-worker.mjs")).unwrap();
        assert!(sim_out.contains("/_tendril/sdk/kit-simulation-runtime.mjs"), "sim_out={sim_out}");

        // Warm incremental rebuild reuses all 4 files
        let rep2 = build_tendriller_page(&src, &out, Some(&im_path), None, true, None, true).unwrap();
        assert_eq!(rep2["reusedFiles"].as_u64().unwrap(), 4);
        assert_eq!(rep2["rebuiltFiles"].as_u64().unwrap(), 0);

        // Editing 1 file rebuilds only that 1 file
        fs::write(format!("{src}/lazy.ts"), "export const x: number = 99;\n").unwrap();
        let rep3 = build_tendriller_page(&src, &out, Some(&im_path), None, true, None, true).unwrap();
        assert_eq!(rep3["reusedFiles"].as_u64().unwrap(), 3);
        assert_eq!(rep3["rebuiltFiles"].as_u64().unwrap(), 1);
        assert!(fs::read_to_string(format!("{out}/lazy.mjs")).unwrap().contains("99"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn combined_lint_blocks_nondeterministic_domain() {
        let dir = tmp_dir("lint");
        let src = format!("{dir}/src");
        let out = format!("{dir}/out");
        fs::create_dir_all(&src).unwrap();
        fs::write(format!("{src}/page.mjs"), "export const ok = 1;\n").unwrap();
        fs::write(format!("{src}/domain.mjs"), "export const bad = () => Math.random();\n").unwrap();
        let domain_path = format!("{src}/domain.mjs");
        let rep = build_tendriller_page(&src, &out, None, None, false, Some(&domain_path), false).unwrap();
        assert_eq!(rep["ok"], false);
        assert_eq!(rep["stage"], "lint");
        let _ = fs::remove_dir_all(&dir);
    }
}
