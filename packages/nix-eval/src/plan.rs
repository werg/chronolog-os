// SPDX-License-Identifier: LGPL-2.1-or-later
//! What evaluation hands over: derivations as JSON, the plan a builder executes, and the converted
//! packages this OS has or can add in place of building.

use crate::args::Args;
use crate::host::Source;
use crate::session::Session;
use crate::{print, Failure, Outcome};
use brix_store::{Derivation, DerivationOutput, HashFormat, StoreDir, StoreObject, StorePath, VirtualStore};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// The version of the JSON `nix derivation show` prints.
const DERIVATION_JSON_VERSION: u32 = 4;
pub const PLAN_FORMAT: &str = "chronolog-nix-plan/v1";
/// The OS image's list of converted packages (packages/wasm-os/src/nix-catalogue.mjs).
const CATALOGUE: &str = "/pkg/catalogue/packages.json";

fn text(bytes: &[u8]) -> Outcome<&str> {
    std::str::from_utf8(bytes).map_err(|_| Failure::new("the derivation holds a string that is not UTF-8, which JSON cannot"))
}

fn object(entries: impl IntoIterator<Item = (String, Value)>) -> Value {
    Value::Object(entries.into_iter().collect::<BTreeMap<_, _>>().into_iter().collect::<Map<_, _>>())
}

fn output_json(output: &DerivationOutput) -> Value {
    match output {
        DerivationOutput::InputAddressed(path) => json!({ "path": path.as_str() }),
        DerivationOutput::CAFixed(ca) => json!({ "hash": ca.hash.to_string(HashFormat::Sri, true), "method": ca.method.render() }),
        DerivationOutput::CAFloating { method, hash_algo } => {
            json!({ "hashAlgo": hash_algo.to_string(), "method": method.render() })
        }
        DerivationOutput::Deferred => json!({}),
        DerivationOutput::Impure { method, hash_algo } => {
            json!({ "hashAlgo": hash_algo.to_string(), "impure": true, "method": method.render() })
        }
    }
}

/// One derivation as `nix derivation show` prints it, keys sorted.
fn derivation_json(drv: &Derivation) -> Outcome<Value> {
    let mut env = Vec::new();
    let mut structured = None;
    for (key, value) in &drv.env {
        if key == brix_store::derivation::STRUCTURED_ATTRS_ENV {
            let parsed = serde_json::from_slice(value);
            structured = Some(parsed.map_err(|e| Failure::new(format!("derivation '{}' has malformed structured attrs: {e}", drv.name)))?);
        } else {
            env.push((text(key)?.to_owned(), json!(text(value)?)));
        }
    }
    let mut drvs = Vec::new();
    for (path, outputs) in &drv.input_drvs {
        let outputs = outputs.iter().map(|o| text(o)).collect::<Outcome<Vec<_>>>()?;
        drvs.push((path.as_str().to_owned(), json!({ "dynamicOutputs": {}, "outputs": outputs })));
    }
    let mut outputs = Vec::new();
    for (name, output) in &drv.outputs {
        outputs.push((text(name)?.to_owned(), output_json(output)));
    }
    let args = drv.args.iter().map(|a| text(a)).collect::<Outcome<Vec<_>>>()?;
    let srcs: Vec<&str> = drv.input_srcs.iter().map(StorePath::as_str).collect();
    let mut entries = vec![
        ("args".to_owned(), json!(args)),
        ("builder".to_owned(), json!(text(&drv.builder)?)),
        ("env".to_owned(), object(env)),
        ("inputs".to_owned(), json!({ "drvs": object(drvs), "srcs": srcs })),
        ("name".to_owned(), json!(drv.name)),
        ("outputs".to_owned(), object(outputs)),
        ("system".to_owned(), json!(text(&drv.platform)?)),
        ("version".to_owned(), json!(DERIVATION_JSON_VERSION)),
    ];
    if let Some(structured) = structured {
        entries.push(("structuredAttrs".to_owned(), structured));
    }
    Ok(object(entries))
}

fn derivation<'s>(store: &'s VirtualStore, path: &StorePath) -> Outcome<&'s Derivation> {
    store
        .derivation(path)
        .ok_or_else(|| Failure::new(format!("'{}' was not instantiated by this evaluation", StoreDir::default().display(path))))
}

/// `roots` and every derivation they need, each after all it needs.
fn build_order(store: &VirtualStore, roots: &[StorePath]) -> Outcome<Vec<StorePath>> {
    let mut order = Vec::new();
    let mut seen = BTreeSet::new();
    let mut stack: Vec<(StorePath, bool)> = roots.iter().rev().map(|r| (r.clone(), false)).collect();
    while let Some((path, inputs_done)) = stack.pop() {
        if inputs_done {
            order.push(path);
        } else if seen.insert(path.clone()) {
            stack.push((path.clone(), true));
            stack.extend(derivation(store, &path)?.input_drvs.keys().rev().map(|input| (input.clone(), false)));
        }
    }
    Ok(order)
}

pub fn show(store: &VirtualStore, roots: &[StorePath], recursive: bool) -> Outcome<Vec<u8>> {
    let paths = if recursive { build_order(store, roots)? } else { roots.to_vec() };
    let mut entries = Vec::new();
    for path in &paths {
        entries.push((path.as_str().to_owned(), derivation_json(derivation(store, path)?)?));
    }
    let shown = json!({ "derivations": object(entries), "version": DERIVATION_JSON_VERSION });
    let mut out = serde_json::to_vec_pretty(&shown).map_err(|e| Failure::new(e.to_string()))?;
    out.push(b'\n');
    Ok(out)
}

/// The plan: what a builder needs to realise `roots` with nothing else but the mounted source trees
/// and the drive. docs/NIX_DERIVATION_ARCHITECTURE.md describes it.
fn plan(s: &Session<'_>, roots: &[StorePath], order: &[StorePath]) -> Outcome<Vec<u8>> {
    let dir = StoreDir::default();
    let store = s.ev.services().virtual_store();
    let mut trees = s.sources.clone();
    trees.extend(Source::all().into_iter().filter(|source| !s.sources.iter().any(|known| known.name == source.name)));
    let mut derivations = Map::new();
    let mut wanted = BTreeSet::new();
    for path in order {
        let drv = derivation(&store, path)?;
        let aterm = drv.to_aterm(&dir).map_err(|e| Failure::new(e.to_string()))?;
        derivations.insert(dir.display(path), json!(text(&aterm)?));
        wanted.extend(drv.input_srcs.iter().cloned());
    }
    let mut sources = Map::new();
    let mut pending: Vec<StorePath> = wanted.iter().cloned().collect();
    while let Some(path) = pending.pop() {
        let (value, references) = match store.get(&path) {
            Some(StoreObject::Text { contents, references }) => (json!({ "text": text(contents)? }), references.clone()),
            Some(StoreObject::SourceTree { source, method, hash, filtered }) => {
                let at = source.path.abs().to_string();
                let from = trees.iter().find_map(|tree| {
                    let mount = tree.mount_point().abs().to_string();
                    let below = at.strip_prefix(&mount)?;
                    (tree.is_package && (below.is_empty() || below.starts_with('/')))
                        .then(|| json!({ "package": tree.name, "path": below.trim_start_matches('/') }))
                });
                let mut value = json!({
                    "from": from.unwrap_or_else(|| json!({ "path": at })),
                    "method": method.render(),
                    "hash": hash.to_string(HashFormat::Sri, true),
                });
                if *filtered {
                    // Which files the filter kept is not recorded: the hash tells a copy that is wrong.
                    value["filtered"] = json!(true);
                }
                (value, BTreeSet::new())
            }
            _ => match trees.iter().find(|tree| tree.store_path == path) {
                Some(tree) if tree.is_package => (json!({ "from": { "package": tree.name, "path": "" }, "method": "nar" }), BTreeSet::new()),
                _ => return Err(Failure::new(format!("'{}' is used by a derivation and was not made by this evaluation", dir.display(&path)))),
            },
        };
        sources.insert(dir.display(&path), value);
        for reference in references {
            if !derivations.contains_key(&dir.display(&reference)) && wanted.insert(reference.clone()) {
                pending.push(reference);
            }
        }
    }
    sources.sort_keys();
    let mut packages = Map::new();
    for source in trees.iter().filter(|source| source.is_package) {
        packages.insert(source.name.clone(), json!({ "storePath": dir.display(&source.store_path),
            "narHash": source.nar_hash.to_string(HashFormat::Sri, true), "rev": source.rev }));
    }
    let plan = json!({
        "format": PLAN_FORMAT,
        "roots": roots.iter().map(|r| dir.display(r)).collect::<Vec<_>>(),
        "packages": packages,
        "derivations": derivations,
        "sources": sources,
    });
    let mut out = serde_json::to_vec(&plan).map_err(|e| Failure::new(e.to_string()))?;
    out.push(b'\n');
    Ok(out)
}

/// A package of the catalogue: converted from nixpkgs to run here.
struct Converted {
    attr: String,
    version: String,
    commands: Vec<String>,
    /// Commands that need exceptions, which this OS was made without.
    refused: bool,
}

impl Converted {
    fn mounted(&self) -> bool {
        self.commands.iter().all(|c| Path::new("/pkg").join(c).exists())
    }

    /// One line on how to run it here, and whether it can be now.
    fn advice(&self) -> (String, bool) {
        let commands = self.commands.join(", ");
        if self.refused {
            (format!("{} {} is converted for this OS, but {commands} needs an OS made with WebAssembly exceptions", self.attr, self.version), false)
        } else if self.mounted() {
            (format!("{} {} is here already, converted to WebAssembly: run {commands}", self.attr, self.version), true)
        } else {
            (format!("{} {} is converted to WebAssembly: `pkg add {}` installs {commands}", self.attr, self.version, self.attr), false)
        }
    }
}

/// The catalogue, or `None` in an OS without one.
fn catalogue() -> Option<Vec<Converted>> {
    let list: Value = serde_json::from_slice(&std::fs::read(CATALOGUE).ok()?).ok()?;
    let profile = list["exceptions"].as_str();
    let field = |v: &Value, key: &str| v[key].as_str().map(str::to_owned);
    list["packages"]
        .as_array()?
        .iter()
        .map(|p| {
            let commands = p["commands"].as_array()?;
            Some(Converted {
                attr: field(p, "attr")?,
                version: field(p, "version")?,
                refused: commands.iter().any(|c| c["exceptions"].is_string() && c["exceptions"].as_str() != profile),
                commands: commands.iter().map(|c| field(c, "name")).collect::<Option<_>>()?,
            })
        })
        .collect()
}

/// The attribute a user named, when it is one of nixpkgs.
fn nixpkgs_attr(name: &str) -> Option<&str> {
    let attr = name.strip_prefix("nixpkgs#").or_else(|| name.strip_prefix("flake:nixpkgs#"))?;
    let attr = attr.split('^').next().unwrap_or(attr);
    let attr = attr.strip_prefix("legacyPackages.").and_then(|a| a.split_once('.')).map_or(attr, |(_, a)| a);
    (!attr.is_empty()).then_some(attr)
}

pub fn build(s: &mut Session<'_>, wanted: &[(String, StorePath)]) -> Outcome<()> {
    let dir = StoreDir::default();
    let roots: Vec<StorePath> = wanted.iter().map(|(_, drv)| drv.clone()).collect();
    let order = build_order(&s.ev.services().virtual_store(), &roots)?;
    if let Some(file) = &s.args.plan {
        let bytes = plan(s, &roots, &order)?;
        if file == "-" {
            return print(&bytes);
        }
        std::fs::write(file, &bytes).map_err(|e| Failure::new(format!("writing '{file}': {e}")))?;
        eprintln!("{file}: {} derivations and their sources, for a builder ({} bytes)", order.len(), bytes.len());
        return Ok(());
    }
    let converted = catalogue();
    let mut missing = Vec::new();
    for (name, drv) in wanted {
        let version = s.ev.services().virtual_store().derivation(drv).and_then(|d| d.env.get(&b"version"[..]).cloned());
        let found = converted.iter().flatten().find(|c| {
            nixpkgs_attr(name) == Some(c.attr.as_str()) && version.as_ref().is_none_or(|v| v == c.version.as_str())
        });
        match found {
            Some(found) => {
                let (advice, here) = found.advice();
                eprintln!("{advice}");
                if !here {
                    missing.push(name);
                }
            }
            None => missing.push(name),
        }
    }
    if s.args.dry_run {
        eprintln!("these {} derivations would be built:", order.len());
        for path in &order {
            eprintln!("  {}", dir.display(path));
        }
        return Ok(());
    }
    if missing.is_empty() {
        return Ok(());
    }
    Err(Failure::new(format!(
        "nothing was built. '{}' takes {} derivations for {}, from a bootstrap compiler up, and this nix does not run builders. \
         Next: `pkg search WORD` for a converted package, `nix build … --dry-run` for the list, or `nix build … --plan FILE` \
         for the derivations and sources a builder executes",
        missing.iter().map(|m| m.as_str()).collect::<Vec<_>>().join("', '"),
        order.len(),
        s.system,
    )))
}

/// `nix shell`, `nix run`, `nix profile install`: a converted package, never a build.
pub fn obtain(command: &str, args: &Args) -> Outcome<()> {
    if args.operands.is_empty() {
        return Err(Failure::usage(format!("nix {command} needs a package, such as nixpkgs#ripgrep")));
    }
    let Some(converted) = catalogue() else {
        return Err(Failure::new(format!(
            "nix {command} takes packages from the catalogue of nixpkgs packages converted to WebAssembly, which this OS has \
             not mounted ({CATALOGUE})"
        )));
    };
    // `nix run PACKAGE -- ARG…`: the rest are the program's.
    let packages = if command == "run" { &args.operands[..1] } else { &args.operands[..] };
    let mut all_here = true;
    for name in packages {
        let attr = nixpkgs_attr(name).ok_or_else(|| {
            Failure::new(format!("'{name}': nix {command} takes converted packages of nixpkgs only (nixpkgs#NAME); it builds nothing"))
        })?;
        match converted.iter().find(|c| c.attr == attr) {
            Some(found) => {
                let (advice, here) = found.advice();
                println!("{advice}");
                all_here &= here;
            }
            None => {
                return Err(Failure::new(format!(
                    "nixpkgs#{attr} has not been converted to WebAssembly, so it cannot run here. `pkg search {attr}` looks for \
                     another; `nix derivation show nixpkgs#{attr}` evaluates it"
                )));
            }
        }
    }
    // What was asked for is not here yet: installing takes the approval `pkg add` asks for.
    if all_here { Ok(()) } else { Err(Failure::new("not installed yet: adding a package to this OS needs approval, which the command above asks for")) }
}
