// SPDX-License-Identifier: LGPL-2.1-or-later
//! The nixpkgs packages converted to WebAssembly, which this OS has or can add: `nix run`, `nix shell`
//! and `nix profile` over them. A package counts as the one asked for when it was converted from the
//! very derivation the installable evaluates to; another version is never run in its place.

use crate::args::Args;
use crate::host::Source;
use crate::process::{self, Output};
use crate::session::{self, NIXPKGS, SYSTEM};
use crate::{Failure, Outcome};
use brix_store::StoreDir;
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// The OS image's list (packages/wasm-os/src/nix-catalogue.mjs `putNixCatalogueMount`).
const LIST: &str = "/pkg/catalogue/packages.json";

struct Command {
    name: String,
    cas_ref: String,
    /// The OS image mounts this very package.
    image: bool,
}

/// A package converted from a derivation of nixpkgs.
pub struct Converted {
    attr: String,
    version: String,
    nixpkgs_rev: String,
    pub drv_path: String,
    /// What `nix run` starts: `meta.mainProgram`, else the package's name.
    program: String,
    commands: Vec<Command>,
    /// Why its commands cannot start here, if so.
    refused: Option<String>,
}

impl Converted {
    /// Whether its commands are the ones that run here: another package may have their names.
    pub fn installed(&self) -> bool {
        let added: BTreeMap<String, String> =
            std::env::var("CHRONOLOG_PACKAGES").ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        self.commands.iter().all(|c| added.get(&c.name).map_or(c.image, |cas_ref| *cas_ref == c.cas_ref))
    }

    fn command_names(&self) -> String {
        self.commands.iter().map(|c| c.name.as_str()).collect::<Vec<_>>().join(", ")
    }

    /// One line on how to run it here.
    pub fn advice(&self) -> String {
        let (name, commands) = (format!("{} {}", self.attr, self.version), self.command_names());
        if let Some(why) = &self.refused {
            format!("{name} is converted to WebAssembly, but {why}")
        } else if self.installed() {
            format!("{name} is here already, converted to WebAssembly: run {commands}")
        } else {
            format!("{name} is converted to WebAssembly: `pkg add {}` installs {commands}", self.attr)
        }
    }
}

/// The catalogue, or `None` in an OS without one.
pub fn read() -> Option<Vec<Converted>> {
    let list: Value = serde_json::from_slice(&std::fs::read(LIST).ok()?).ok()?;
    let profile = list["exceptions"].as_str();
    let field = |v: &Value, key: &str| v[key].as_str().map(str::to_owned);
    // One without a derivation is not a package of nixpkgs (this nix is one).
    let packages = list["packages"].as_array()?.iter().filter(|p| p["drvPath"].is_string());
    packages
        .map(|p| {
            let commands = p["commands"].as_array()?;
            let exceptions = || {
                let other = commands.iter().any(|c| c["exceptions"].is_string() && c["exceptions"].as_str() != profile);
                other.then(|| "it needs an OS made with WebAssembly exceptions".to_owned())
            };
            Some(Converted {
                attr: field(p, "attr")?,
                version: field(p, "version")?,
                nixpkgs_rev: field(p, "nixpkgsRev")?,
                drv_path: field(p, "drvPath")?,
                program: field(p, "program")?,
                refused: field(p, "unavailable").map(|why| format!("it {why}")).or_else(exceptions),
                commands: commands
                    .iter()
                    .map(|c| Some(Command { name: field(c, "name")?, cas_ref: field(c, "ref")?, image: c["image"] == true }))
                    .collect::<Option<_>>()?,
            })
        })
        .collect()
}

/// The attribute of nixpkgs that `name` is for this system.
fn nixpkgs_attr(name: &str) -> Option<&str> {
    let attr = name.strip_prefix("nixpkgs#").or_else(|| name.strip_prefix("flake:nixpkgs#"))?;
    let attr = attr.split('^').next().unwrap_or(attr);
    let attr = attr.strip_prefix("legacyPackages.").and_then(|a| a.strip_prefix(SYSTEM)?.strip_prefix('.')).unwrap_or(attr);
    (!attr.is_empty()).then_some(attr)
}

/// The package converted from what `name` evaluates to, or why there is none.
fn find<'c>(converted: &'c [Converted], name: &str, args: &Args) -> Outcome<&'c Converted> {
    let by_flake = args.expr.is_none() && args.file.is_none();
    let attr = nixpkgs_attr(name).filter(|_| by_flake && args.system.as_deref().is_none_or(|s| s == SYSTEM));
    let known = converted.iter().find(|c| attr == Some(c.attr.as_str()));
    let not_converted = |what: &str| {
        Failure::new(format!(
            "{what} has not been converted to WebAssembly, so it cannot run here. `pkg search WORD` looks for another; \
             `nix build … --plan FILE` has the derivations that build it"
        ))
    };
    if let Some(attr) = attr {
        // The same attribute of the same nixpkgs is the same derivation. Without nixpkgs here, the
        // catalogue's is the only one there is.
        let rev = Source::open(NIXPKGS)?.map(|source| source.rev);
        match (known, &rev) {
            (Some(known), None) => return Ok(known),
            (Some(known), Some(Some(rev))) if *rev == known.nixpkgs_rev => return Ok(known),
            (None, None) => return Err(not_converted(&format!("nixpkgs#{attr}"))),
            _ => {}
        }
    }
    let question = Args { operands: vec![name.to_owned()], ..args.clone() };
    let answer = session::with(Some("installable"), question, |s| {
        let selected = s.select()?;
        let drv = s.derivation(&selected[0])?;
        let name = s.ev.services().virtual_store().derivation(&drv).map(|d| d.name.to_string());
        Ok(json!([StoreDir::default().display(&drv), name]).to_string().into_bytes())
    })?;
    let answer: (String, Option<String>) = serde_json::from_slice(&answer).map_err(|e| Failure::new(e.to_string()))?;
    let (drv_path, package) = (answer.0, answer.1.unwrap_or_default());
    if let Some(same) = converted.iter().find(|c| c.drv_path == drv_path) {
        return Ok(same);
    }
    let shown = if name.is_empty() { &package } else { name };
    let other = known.or_else(|| converted.iter().find(|c| package.strip_prefix(&c.attr).is_some_and(|rest| rest.starts_with('-'))));
    Err(match other {
        Some(other) => Failure::new(format!(
            "'{shown}' is {package}, and the one converted to WebAssembly is another build: {} {}.\n  asked for: {drv_path}\n  \
             converted: {}\nTo use that one: nix run nixpkgs#{} or pkg add {}",
            other.attr, other.version, other.drv_path, other.attr, other.attr
        )),
        None => not_converted(&format!("'{shown}' ({package})")),
    })
}

/// A status another program ended with, which has said what there is to say.
fn status(status: i32) -> Outcome<()> {
    if status == 0 { Ok(()) } else { Err(Failure { status, message: Vec::new() }) }
}

/// `nix run`, `nix shell` and `nix profile install`: run what is converted and installed, ask for what
/// is converted, build nothing. `rest` is what follows `--` or `--command`.
pub fn obtain(command: &str, mut args: Args, rest: Option<Vec<String>>) -> Outcome<()> {
    if command == "shell" && rest.as_ref().is_some_and(Vec::is_empty) {
        return Err(Failure::usage("nix shell --command needs a command"));
    }
    let mut rest = rest.unwrap_or_default();
    if command == "run" && args.operands.len() > 1 {
        let own = args.operands.split_off(1);
        rest.splice(0..0, own);
    }
    if args.operands.is_empty() {
        args.operands.push(if args.expr.is_some() || args.file.is_some() { String::new() } else { ".".to_owned() });
    }
    let Some(converted) = read() else {
        return Err(Failure::new(format!(
            "nix {command} takes packages from the catalogue of nixpkgs packages converted to WebAssembly, and this OS has none \
             this nix reads ({LIST})"
        )));
    };
    let names = std::mem::take(&mut args.operands);
    let packages = names.iter().map(|name| find(&converted, name, &args)).collect::<Outcome<Vec<_>>>()?;
    if command == "profile install" {
        return add(&packages, Output::Same).and_then(status);
    }
    let program = match command {
        "run" => {
            let package = packages[0];
            if !package.commands.iter().any(|c| c.name == package.program) {
                return Err(Failure::new(format!(
                    "{} {} has no program '{}', which `nix run` starts. Name one of its commands: nix shell nixpkgs#{} -c {}",
                    package.attr, package.version, package.program, package.attr, package.command_names().replace(", ", " | ")
                )));
            }
            Some(package.program.clone())
        }
        _ if rest.is_empty() => None,
        _ => Some(rest.remove(0)),
    };
    let missing: Vec<&Converted> = packages.iter().copied().filter(|c| !c.installed()).collect();
    if !missing.is_empty() {
        // Adding a package changes the OS for everyone in it, so it takes the same vote as `pkg add`.
        status(add(&missing, Output::Error)?)?;
        let names: Vec<String> = missing.iter().map(|c| format!("{} {}", c.attr, c.version)).collect();
        return Err(Failure::new(format!("{} is not installed yet, so nothing ran. Once the request above is approved, run this again", names.join(", "))));
    }
    match program {
        None => {
            for package in &packages {
                eprintln!("{}", package.advice());
            }
            Ok(())
        }
        Some(program) if !program.contains('/') && std::path::Path::new("/pkg").join(&program).exists() => status(process::run(&program, &rest, Output::Same)?),
        // A command of the shell, or a script.
        Some(program) => {
            rest.insert(0, program);
            status(process::shell("\"$@\"", &rest, Output::Same)?)
        }
    }
}

fn add(packages: &[&Converted], output: Output) -> Outcome<i32> {
    let attrs: Vec<String> = packages.iter().map(|c| c.attr.clone()).collect();
    process::shell("pkg add \"$@\"", &attrs, output)
}

/// `nix profile list` and `nix profile remove`: an OS has one profile, its installed packages.
pub fn profile(action: &str, args: Args) -> Outcome<()> {
    let names: Vec<String> = args.operands.iter().map(|name| nixpkgs_attr(name).unwrap_or(name).to_owned()).collect();
    status(process::shell(&format!("pkg {action} \"$@\""), &names, Output::Same)?)
}
