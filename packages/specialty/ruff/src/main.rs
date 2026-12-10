// SPDX-License-Identifier: MIT
//! A single-threaded WASI command over the upstream Ruff linter and formatter.
//! No directory discovery, host config files, caches or Python subprocesses.
use ruff_linter::{
    linter::{ParseSource, lint_fix, lint_only},
    rule_selector::{PreviewOptions, RuleSelector},
    settings::{LinterSettings, flags::Noqa, types::UnsafeFixes},
    source_kind::SourceKind,
};
use ruff_python_formatter::{PyFormatOptions, format_module_source};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str =
    "ruff check [--fix] [--select F,E,I] <file.py ...|->\nruff format [--check] <file.py ...|->";
const LIMIT: u64 = 4 * 1024 * 1024;

fn source(path: &Path, stdin: bool) -> Result<String, String> {
    let mut text = String::new();
    let input: Box<dyn Read> = if stdin {
        Box::new(io::stdin().lock())
    } else {
        Box::new(fs::File::open(path).map_err(|e| e.to_string())?)
    };
    input
        .take(LIMIT + 1)
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    if text.len() as u64 > LIMIT {
        return Err("Python source exceeds 4 MiB".into());
    }
    Ok(text)
}

fn run() -> Result<bool, String> {
    let mut args = env::args().skip(1);
    let format = match args.next().as_deref() {
        Some("format") => true,
        Some("check") => false,
        Some("--help" | "-h") => {
            println!("{USAGE}");
            return Ok(true);
        }
        _ => return Err(USAGE.into()),
    };
    let mut check = false;
    let mut fix = false;
    let mut files = vec![];
    let mut selectors = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" if format => check = true,
            "--fix" if !format => fix = true,
            "--select" if !format && selectors.is_none() => {
                selectors = Some(args.next().ok_or(USAGE)?)
            }
            "-" => files.push(arg),
            flag if flag.starts_with('-') => return Err(USAGE.into()),
            _ => files.push(arg),
        }
    }
    if files.is_empty() || (files.len() > 1 && files.iter().any(|s| s == "-")) {
        return Err(USAGE.into());
    }

    let cwd = PathBuf::from(env::var_os("PWD").unwrap_or_else(|| "/mnt".into()));
    let mut settings = None;
    if !format {
        let mut lint = LinterSettings::new(&cwd);
        lint.src = vec![cwd.clone(), cwd.join("src")];
        if let Some(selectors) = selectors {
            let mut rules = vec![];
            for selector in selectors.split(',') {
                let parsed = selector
                    .parse::<RuleSelector>()
                    .map_err(|_| format!("invalid selector: {selector}"))?;
                rules.extend(parsed.rules(&PreviewOptions::default()));
            }
            lint.rules = rules.into_iter().collect();
        }
        settings = Some(lint);
    }

    let mut ok = true;
    for name in files {
        let stdin = name == "-";
        let path = cwd.join(if stdin { "stdin.py" } else { &name });
        let text = source(&path, stdin).map_err(|e| format!("{name}: {e}"))?;
        let output = if let Some(lint) = &settings {
            let input = SourceKind::Python {
                code: text.clone(),
                is_stub: name.ends_with(".pyi"),
            };
            let kind = input.py_source_type();
            let (result, edited) = if fix {
                let out = lint_fix(
                    &path,
                    None,
                    Noqa::Enabled,
                    UnsafeFixes::Disabled,
                    lint,
                    &input,
                    kind,
                )
                .map_err(|e| e.to_string())?;
                (
                    out.result,
                    Some(out.transformed.into_owned().expect_python()),
                )
            } else {
                (
                    lint_only(
                        &path,
                        None,
                        lint,
                        Noqa::Enabled,
                        &input,
                        kind,
                        ParseSource::None,
                    ),
                    None,
                )
            };
            for diag in result.diagnostics {
                ok = false;
                let at = diag.ruff_start_location().unwrap_or_default();
                let msg = format!(
                    "{name}:{}:{}: {} {}",
                    at.line,
                    at.column,
                    diag.secondary_code_or_id(),
                    diag.primary_message()
                );
                if stdin && fix {
                    eprintln!("{msg}");
                } else {
                    println!("{msg}");
                }
            }
            edited
        } else {
            let printed = format_module_source(&text, PyFormatOptions::from_extension(&path))
                .map_err(|e| format!("{name}: {e}"))?;
            if check {
                if printed.as_code() != text {
                    println!("Would reformat: {name}");
                    ok = false;
                }
                None
            } else {
                Some(printed.into_code())
            }
        };
        if let Some(output) = output {
            if stdin {
                io::stdout()
                    .write_all(output.as_bytes())
                    .map_err(|e| e.to_string())?;
            } else if output != text {
                fs::write(&path, output).map_err(|e| format!("{name}: {e}"))?;
            }
        }
    }
    Ok(ok)
}

fn main() -> ExitCode {
    match run() {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("ruff: {e}");
            ExitCode::from(2)
        }
    }
}
