// SPDX-License-Identifier: LGPL-2.1-or-later
//! What evaluation hands over: derivations as JSON, and the plan a builder executes.

use crate::catalogue;
use crate::host::Source;
use crate::session::Session;
use crate::{print, Failure, Outcome};
use brix_store::{Derivation, DerivationOutput, HashFormat, StoreDir, StoreObject, StorePath, VirtualStore};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

/// The version of the JSON `nix derivation show` prints.
const DERIVATION_JSON_VERSION: u32 = 4;
pub const PLAN_FORMAT: &str = "chronolog-nix-plan/v1";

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
    let converted = catalogue::read().unwrap_or_default();
    let mut missing = Vec::new();
    for (name, drv) in wanted {
        let found = converted.iter().find(|c| c.drv_path == dir.display(drv).to_string());
        if let Some(found) = found {
            eprintln!("{}", found.advice());
        }
        if !found.is_some_and(|c| c.installed()) {
            missing.push(name);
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
