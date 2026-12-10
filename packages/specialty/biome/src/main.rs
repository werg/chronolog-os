// SPDX-License-Identifier: MIT
//! Single-file Biome parser, formatter and linter commands for WASI.
use biome_analyze::{
    AnalysisFilter, AnalyzerOptions, ControlFlow, Never, RuleCategories, RuleFilter,
};
use biome_css_formatter::context::CssFormatOptions;
use biome_css_syntax::{CssDeclarationOrRuleBlock, CssFileSource};
use biome_diagnostics::{Diagnostic, PrintDescription};
use biome_js_formatter::context::JsFormatOptions;
use biome_js_syntax::JsFileSource;
use biome_json_formatter::context::JsonFormatOptions;
use biome_json_syntax::JsonObjectValue;
use biome_rowan::{AstNode, AstNodeList, AstSeparatedList};
use std::{
    collections::BTreeSet,
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "biome format|lint|check [--write] <files ... | --stdin-file-path NAME>";
const LIMIT: u64 = 4 * 1024 * 1024;

fn report(name: &str, diag: &impl Diagnostic) {
    let code = diag.category().map_or("parse", |c| c.name());
    let start = diag.location().span.map_or(0, |r| u32::from(r.start()));
    eprintln!("{name}:{start}: {code}: {}", PrintDescription(diag));
}

fn process(
    path: &Path,
    text: &str,
    lint: bool,
    format: bool,
    write: bool,
    stdin: bool,
) -> Result<bool, String> {
    let name = path.to_string_lossy();
    let mut clean = true;
    macro_rules! check_parse {
        ($parsed:ident) => {
            if $parsed.has_errors() {
                for diag in $parsed.diagnostics() {
                    report(&name, diag);
                }
                return Ok(false);
            }
        };
    }
    macro_rules! formatted {
        ($expr:expr) => {{
            if !format {
                return Ok(clean);
            }
            $expr
                .map_err(|e| e.to_string())?
                .print()
                .map_err(|e| e.to_string())?
                .into_code()
        }};
    }

    let output = match path.extension().and_then(|s| s.to_str()) {
        Some("json") => {
            let parsed = biome_json_parser::parse_json(text, Default::default());
            check_parse!(parsed);
            if lint {
                for object in parsed
                    .syntax()
                    .descendants()
                    .filter_map(JsonObjectValue::cast)
                {
                    let mut names = BTreeSet::new();
                    for member in object.json_member_list().iter().flatten() {
                        if let Ok(key) = member.name().and_then(|n| n.inner_string_text()) {
                            if !names.insert(key.to_string()) {
                                eprintln!("{name}: duplicate JSON key {key}");
                                clean = false;
                            }
                        }
                    }
                }
            }
            formatted!(biome_json_formatter::format_node(
                JsonFormatOptions::new(),
                &parsed.syntax()
            ))
        }
        Some("css") => {
            let parsed = biome_css_parser::parse_css(text, Default::default());
            check_parse!(parsed);
            if lint {
                for block in parsed
                    .syntax()
                    .descendants()
                    .filter_map(CssDeclarationOrRuleBlock::cast)
                {
                    if block.items().is_empty() {
                        eprintln!("{name}: empty CSS rule block");
                        clean = false;
                    }
                }
            }
            formatted!(biome_css_formatter::format_node(
                CssFormatOptions::new(CssFileSource::css()),
                &parsed.syntax()
            ))
        }
        Some("js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts") => {
            let source = JsFileSource::try_from(path).map_err(|_| USAGE)?;
            let parsed = biome_js_parser::parse(text, source, Default::default());
            check_parse!(parsed);
            if lint {
                let rules = [
                    RuleFilter::Group("correctness"),
                    RuleFilter::Group("suspicious"),
                ];
                let filter = AnalysisFilter {
                    enabled_rules: Some(&rules),
                    categories: RuleCategories::LINT,
                    ..Default::default()
                };
                let opts = AnalyzerOptions {
                    file_path: path.to_path_buf(),
                    ..Default::default()
                };
                let (_, errors) = biome_js_analyze::analyze(
                    &parsed.tree(),
                    filter,
                    &opts,
                    source,
                    None,
                    |signal| {
                        if let Some(diag) = signal.diagnostic() {
                            report(&name, &diag);
                            clean = false;
                        }
                        ControlFlow::<Never>::Continue(())
                    },
                );
                for error in errors {
                    eprintln!("{name}: {}", PrintDescription(&error));
                    clean = false;
                }
            }
            formatted!(biome_js_formatter::format_node(
                JsFormatOptions::new(source),
                &parsed.syntax()
            ))
        }
        _ => {
            return Err(format!(
                "{name}: expected JavaScript, TypeScript, CSS or JSON"
            ));
        }
    };

    if stdin {
        io::stdout()
            .write_all(output.as_bytes())
            .map_err(|e| e.to_string())?;
    } else if text != output {
        if write {
            fs::write(path, output).map_err(|e| format!("{name}: {e}"))?;
        } else {
            eprintln!("{name}: would reformat");
            clean = false;
        }
    }
    Ok(clean)
}

fn run() -> Result<bool, String> {
    let mut args = env::args().skip(1);
    let (lint, format) = match args.next().as_deref() {
        Some("format") => (false, true),
        Some("lint") => (true, false),
        Some("check") => (true, true),
        Some("--help" | "-h") => {
            println!("{USAGE}");
            return Ok(true);
        }
        _ => return Err(USAGE.into()),
    };
    let mut files = Vec::new();
    let mut write = false;
    let mut stdin = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--write" if format => write = true,
            "--stdin-file-path" if !stdin => {
                stdin = true;
                files.push(args.next().ok_or(USAGE)?);
            }
            flag if flag.starts_with('-') => return Err(USAGE.into()),
            _ => files.push(arg),
        }
    }
    if files.is_empty() || (stdin && (files.len() != 1 || write)) {
        return Err(USAGE.into());
    }
    let cwd = PathBuf::from(env::var_os("PWD").unwrap_or_else(|| "/mnt".into()));
    let mut ok = true;
    for file in files {
        let path = cwd.join(file);
        let input: Box<dyn Read> = if stdin {
            Box::new(io::stdin().lock())
        } else {
            Box::new(fs::File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?)
        };
        let mut text = String::new();
        input
            .take(LIMIT + 1)
            .read_to_string(&mut text)
            .map_err(|e| e.to_string())?;
        if text.len() as u64 > LIMIT {
            return Err("source exceeds 4 MiB".into());
        }
        ok &= process(&path, &text, lint, format, write, stdin)?;
    }
    Ok(ok)
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("biome: {e}");
            ExitCode::from(2)
        }
    }
}
