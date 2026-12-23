// SPDX-License-Identifier: LGPL-2.1-or-later
//! The `nix` command of Chronolog OS: the evaluator brix over the sandbox's files. It evaluates and
//! instantiates; it says plainly where its work ends, and hands the derivations over as a plan.

mod args;
mod catalogue;
mod host;
mod memo;
mod plan;
mod process;
mod session;
mod source;

use args::Args;
use std::io::Write;

/// What a command ends with: output is written as it goes.
pub type Outcome<T> = Result<T, Failure>;

/// A command that did not succeed, with its exit status and what is left to say.
#[derive(Debug)]
pub struct Failure {
    pub status: i32,
    pub message: Vec<u8>,
}

impl Failure {
    pub fn new(message: impl AsRef<[u8]>) -> Failure {
        Failure { status: 1, message: [b"error: ", message.as_ref()].concat() }
    }
    pub fn usage(message: impl AsRef<[u8]>) -> Failure {
        Failure { status: 2, ..Failure::new(message) }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Failure {
        Failure::new(message)
    }
}

pub fn trace_read(path: &brix_store::CanonPath) {
    if std::env::var_os("NIX_TRACE_READS").is_some() {
        eprintln!("read {}", path.rel());
    }
}

const HELP: &str = "\
nix: evaluate Nix expressions and nixpkgs inside this sandbox (evaluator: brix, for Nix 2.35)

  nix eval nixpkgs#hello.drvPath          a value (--raw, --json, --apply F, --expr E, -f FILE)
  nix eval --expr '1 + 2'
  nix-instantiate '<nixpkgs>' -A hello    the .drv path (--eval for the value; -E for an expression)
  nix derivation show nixpkgs#hello       the derivation as JSON (-r: with all it depends on)
  nix build nixpkgs#hello --dry-run       what would be built, and what the catalogue has
  nix build nixpkgs#hello --plan FILE     the derivations and sources a builder needs, as one file
  nix run nixpkgs#figlet -- hi            run a package that was converted to WebAssembly
  nix shell nixpkgs#lua5_4 -c lua x.lua   run a command with such packages here
  nix profile install nixpkgs#figlet      add one to this OS (also: nix profile list, remove)

An installable is nixpkgs#ATTR, ./DIR#ATTR (a flake on the drive), or an attribute with -f/--expr.
Converted packages are those `pkg search` finds. Adding one asks the people present, as `pkg add` does.
Options: --system S (default x86_64-linux), -I NAME=PATH, --arg N EXPR, --argstr N S, --show-trace, --stats.
Evaluation downloads and builds nothing.
";

pub static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

fn main() {
    let _ = START.set(std::time::Instant::now());
    let status = stacker::run(|| {
        let argv: Vec<String> = std::env::args().collect();
        match run(&argv) {
            Ok(()) => 0,
            Err(failure) => {
                let mut stderr = std::io::stderr().lock();
                if !failure.message.is_empty() {
                    let _ = stderr.write_all(&failure.message).and_then(|()| stderr.write_all(b"\n"));
                }
                failure.status
            }
        }
    });
    let _ = std::io::stdout().flush();
    std::process::exit(status);
}

pub fn print(bytes: &[u8]) -> Outcome<()> {
    std::io::stdout().lock().write_all(bytes).map_err(|e| Failure::new(format!("writing the output: {e}")))
}

fn run(argv: &[String]) -> Outcome<()> {
    let program = argv.first().map_or("nix", |a| a.rsplit('/').next().unwrap_or(a));
    let program = program.strip_suffix(".wasm").unwrap_or(program);
    let rest = argv.get(1..).unwrap_or_default();
    match program {
        "nix-instantiate" => return session::instantiate(Args::parse(rest)?),
        "nix-build" => return session::legacy_build(Args::parse(rest)?),
        // The source tree's package has this program too, for whoever types its name.
        "nixpkgs" => return Err(Failure::usage("nixpkgs is the source tree nix reads, not a command. Try: nix eval nixpkgs#hello.drvPath")),
        _ => {}
    }
    let (words, mut args) = split_command(rest);
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    // What follows is another program's.
    let theirs = match words.as_slice() {
        ["run"] => args.iter().position(|a| a == "--"),
        ["shell"] => args.iter().position(|a| a == "-c" || a == "--command"),
        _ => None,
    };
    let theirs = theirs.map(|at| args.split_off(at).split_off(1));
    if args.iter().any(|a| a == "--version") {
        return print(b"nix (Chronolog OS, brix) 2.35.3\n");
    }
    match words.as_slice() {
        [] | ["help", ..] => print(HELP.as_bytes()),
        _ if args.iter().any(|a| a == "--help" || a == "-h") => print(HELP.as_bytes()),
        ["eval"] => session::eval(Args::parse(&args)?),
        ["instantiate"] => session::instantiate(Args::parse(&args)?),
        ["derivation", "show"] | ["show-derivation"] => session::derivation_show(Args::parse(&args)?),
        ["build"] => session::build(Args::parse(&args)?),
        ["run" | "shell"] => catalogue::obtain(words[0], Args::parse(&args)?, theirs),
        ["profile", "install" | "add"] => catalogue::obtain("profile install", Args::parse(&args)?, None),
        ["profile", action @ ("list" | "remove")] => catalogue::profile(action, Args::parse(&args)?),
        ["develop"] => Err(Failure::usage(
            "nix develop needs a built stdenv, which this OS does not have. `nix eval .#devShells.x86_64-linux.default.drvPath` \
             evaluates the shell, and `nix shell nixpkgs#TOOL` or `pkg search` finds converted tools for it.",
        )),
        ["flake", ..] => Err(Failure::usage(
            "nix flake commands are not supported: they fetch and lock inputs over the network. A flake on the drive \
             evaluates with `nix eval ./DIR#ATTR`; its nixpkgs input is this OS's nixpkgs unless flake.lock pins another.",
        )),
        ["store" | "copy" | "path-info" | "daemon" | "log" | "repl" | "search", ..] => Err(Failure::usage(format!(
            "nix {} is not supported in this OS{}",
            words[0],
            if words[0] == "search" { ": `pkg search WORD` searches the converted packages" } else { ", which has no Nix store" },
        ))),
        _ => Err(Failure::usage(format!("'{}' is not a command this nix has (see nix --help)", words.join(" ")))),
    }
}

/// The command's words (`derivation show`), and its other arguments.
fn split_command(args: &[String]) -> (Vec<String>, Vec<String>) {
    let mut rest = args.to_vec();
    let mut words = Vec::new();
    // Global options without a value may come first (nix --offline eval …).
    let Some(first) = rest.iter().position(|a| !a.starts_with('-')) else { return (words, rest) };
    if let Some(value) = first.checked_sub(1).map(|i| rest[i].as_str()) {
        // `nix --extra-experimental-features X eval`: the value is not the command.
        if matches!(value, "--extra-experimental-features" | "--experimental-features") {
            rest.drain(first - 1..=first);
            return split_command(&rest);
        }
    }
    words.push(rest.remove(first));
    if matches!(words[0].as_str(), "derivation" | "profile" | "flake" | "store") && rest.get(first).is_some_and(|a| !a.starts_with('-')) {
        words.push(rest.remove(first));
    }
    (words, rest)
}
