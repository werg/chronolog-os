// SPDX-License-Identifier: LGPL-2.1-or-later
//! The options the commands share, under the names Nix gives them.

use crate::{Failure, Outcome};

#[derive(Debug, Clone)]
pub enum AutoArg {
    Expr(String),
    Text(String),
}

#[derive(Debug, Default, Clone)]
pub struct Args {
    /// Installables, or the attribute paths below `--file`/`--expr`.
    pub operands: Vec<String>,
    pub expr: Option<String>,
    pub file: Option<String>,
    /// `-A`.
    pub attrs: Vec<String>,
    pub apply: Option<String>,
    pub raw: bool,
    pub json: bool,
    pub strict: bool,
    /// `nix-instantiate --eval`.
    pub eval: bool,
    /// `nix-instantiate -E`: the operands are expressions.
    pub operand_is_expr: bool,
    pub recursive: bool,
    pub dry_run: bool,
    pub plan: Option<String>,
    pub show_trace: bool,
    pub stats: bool,
    pub no_cache: bool,
    pub pure: bool,
    pub system: Option<String>,
    pub search: Vec<(String, String)>,
    pub auto_args: Vec<(String, AutoArg)>,
}

impl Args {
    /// What the arguments ask, without how the answer is reported.
    pub fn question(&self) -> Args {
        Args { stats: false, no_cache: false, show_trace: false, ..self.clone() }
    }

    pub fn parse(args: &[String]) -> Outcome<Args> {
        let mut out = Args::default();
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            let mut value = |what: &str| {
                rest.next().cloned().ok_or_else(|| Failure::usage(format!("'{arg}' needs {what}")))
            };
            match arg.as_str() {
                "--expr" => out.expr = Some(value("an expression")?),
                "-E" => out.operand_is_expr = true,
                "-f" | "--file" => out.file = Some(value("a file")?),
                "-A" | "--attr" => out.attrs.push(value("an attribute path")?),
                "--apply" => out.apply = Some(value("a function")?),
                "--raw" => out.raw = true,
                "--json" => out.json = true,
                "--strict" => out.strict = true,
                "--eval" => out.eval = true,
                "-r" | "--recursive" => out.recursive = true,
                "--dry-run" => out.dry_run = true,
                "--plan" => out.plan = Some(value("a file to write")?),
                "--show-trace" => out.show_trace = true,
                "--stats" => out.stats = true,
                "--no-eval-cache" => out.no_cache = true,
                "--pure-eval" => out.pure = true,
                "--system" => out.system = Some(value("a system, such as x86_64-linux")?),
                "-I" | "--include" => {
                    let entry = value("NAME=PATH")?;
                    out.search.push(match entry.split_once('=') {
                        Some((name, path)) => (name.to_owned(), path.to_owned()),
                        None => (String::new(), entry),
                    });
                }
                "--arg" => {
                    let name = value("a name and an expression")?;
                    out.auto_args.push((name, AutoArg::Expr(value("a name and an expression")?)));
                }
                "--argstr" => {
                    let name = value("a name and a string")?;
                    out.auto_args.push((name, AutoArg::Text(value("a name and a string")?)));
                }
                "--extra-experimental-features" | "--experimental-features" => {
                    value("feature names")?;
                }
                // What these ask for is what happens here anyway.
                "--impure" | "--offline" | "--no-link" | "--quiet" | "-L" | "--print-build-logs" | "--no-write-lock-file"
                | "--no-update-lock-file" | "--read-only" | "--readonly-mode" | "--pretty" => {}
                "-o" | "--out-link" => {
                    return Err(Failure::usage("--out-link is not supported: this nix builds nothing (see nix build --dry-run)"));
                }
                other if other.starts_with('-') && other != "-" => {
                    return Err(Failure::usage(format!("option '{other}' is not supported (see nix --help)")));
                }
                _ => out.operands.push(arg.clone()),
            }
        }
        if out.raw && out.json {
            return Err(Failure::usage("--raw and --json are mutually exclusive"));
        }
        if out.expr.is_some() && out.file.is_some() {
            return Err(Failure::usage("--expr and --file are mutually exclusive"));
        }
        Ok(out)
    }
}
