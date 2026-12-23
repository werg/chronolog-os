// SPDX-License-Identifier: LGPL-2.1-or-later
//! One command's evaluation: what is evaluated (an installable, a file, an expression), and what the
//! command does with the value.

use crate::args::{Args, AutoArg};
use crate::host::{SandboxHost, Source};
use crate::memo::Memo;
use crate::{plan, print, Failure, Outcome};
use brix_eval::managed_api::{GcConfig, GcEvaluator, GcValue};
use brix_eval::{Arena, Config, Evaluator, FetchedTree, Origin, PrintOptions, ValueType};
use brix_store::{CanonPath, HashFormat, SourcePath, StoreDir, StorePath};
use serde_json::json;
use std::path::Path;

pub const SYSTEM: &str = "x86_64-linux";
const NIXPKGS: &str = "nixpkgs";

pub struct Session<'a> {
    pub ev: GcEvaluator<'a>,
    pub args: Args,
    pub sources: Vec<Source>,
    pub system: String,
    cwd: String,
}

/// The value a command works on, and how it was named.
pub struct Selected {
    pub value: GcValue,
    pub name: String,
}

impl<'a> Session<'a> {
    pub fn error(&self, e: brix_eval::Error) -> Failure {
        Failure { status: 1, message: e.render(self.args.show_trace).into() }
    }

    fn expr(&mut self, text: &str) -> Outcome<GcValue> {
        let cwd = self.cwd.clone();
        self.ev.eval_source(text.as_bytes(), &cwd, Origin::String).map_err(|e| self.error(e))
    }

    fn auto_args(&mut self) -> Outcome<GcValue> {
        let mut values = Vec::new();
        for (name, value) in std::mem::take(&mut self.args.auto_args) {
            let value = match value {
                AutoArg::Text(text) => self.ev.string(text.as_bytes()).map_err(|e| self.error(e))?,
                AutoArg::Expr(text) => self.expr(&text)?,
            };
            values.push((name, value));
        }
        let values: Vec<_> = values.iter().map(|(name, value)| (name.as_bytes(), value.clone())).collect();
        self.ev.attrs(&values).map_err(|e| self.error(e))
    }

    /// `value`, with a function called on `--arg`s where its formals allow.
    fn called(&mut self, value: &GcValue, auto: &GcValue) -> Outcome<GcValue> {
        self.ev.auto_call(value, auto).map_err(|e| self.error(e))
    }

    /// `findAlongAttrPath`; `None` when an attribute is missing.
    fn along(&mut self, from: &GcValue, path: &str, auto: &GcValue) -> Outcome<Option<GcValue>> {
        let mut at = self.called(from, auto)?;
        for part in split_attr_path(path)? {
            self.ev.force(&at).map_err(|e| self.error(e))?;
            let next = match self.ev.value_type(&at).map_err(|e| self.error(e))? {
                ValueType::Attrs => self.ev.get_attr(&at, part.as_bytes()).map_err(|e| self.error(e))?,
                ValueType::List => match part.parse::<usize>() {
                    Ok(index) => self.ev.list_item(&at, index).map_err(|e| self.error(e))?,
                    Err(_) => None,
                },
                _ => None,
            };
            let Some(next) = next else { return Ok(None) };
            at = self.called(&next, auto)?;
        }
        Ok(Some(at))
    }

    /// What the command line names: attributes of `--file`/`--expr`, or installables.
    pub fn select(&mut self) -> Outcome<Vec<Selected>> {
        let auto = self.auto_args()?;
        let mut operands = std::mem::take(&mut self.args.operands);
        let root = match (self.args.expr.take(), self.args.file.take()) {
            (Some(text), _) => Some((self.expr(&text)?, "expression".to_owned())),
            (_, Some(file)) => Some((self.file(&file)?, file)),
            _ => None,
        };
        if operands.is_empty() {
            operands.push(if root.is_some() { String::new() } else { ".".to_owned() });
        }
        let mut out = Vec::new();
        for operand in operands {
            let value = match &root {
                Some((root, name)) => self.along(root, &operand, &auto)?.ok_or_else(|| missing(&operand, name))?,
                None => self.installable(&operand, &auto)?,
            };
            out.push(Selected { value, name: operand });
        }
        Ok(out)
    }

    fn file(&mut self, file: &str) -> Outcome<GcValue> {
        if let Some(name) = file.strip_prefix('<').and_then(|f| f.strip_suffix('>')) {
            return self.expr(&format!("import <{name}>"));
        }
        if file == "-" {
            let mut text = Vec::new();
            std::io::Read::read_to_end(&mut std::io::stdin(), &mut text).map_err(|e| Failure::new(format!("reading stdin: {e}")))?;
            let cwd = self.cwd.clone();
            return self.ev.eval_source(&text, &cwd, Origin::Stdin).map_err(|e| self.error(e));
        }
        let path = absolute(&self.cwd, file)?;
        let path = SourcePath::new(self.ev.root_accessor(), path);
        self.ev.eval_main_file(&path).map_err(|e| self.error(e))
    }

    fn installable(&mut self, text: &str, auto: &GcValue) -> Outcome<GcValue> {
        let (reference, attr) = text.split_once('#').unwrap_or((text, ""));
        let (attr, _outputs) = attr.split_once('^').unwrap_or((attr, ""));
        let source = self.sources.iter().find(|s| s.reference == reference).cloned();
        let source = source.ok_or_else(|| Failure::new(format!("cannot find flake '{reference}'")))?;
        let flake = self.flake(&source)?;
        let system = self.system.clone();
        let candidates = if attr.is_empty() {
            vec![format!("packages.{system}.default"), format!("defaultPackage.{system}")]
        } else {
            vec![format!("packages.{system}.{attr}"), format!("legacyPackages.{system}.{attr}"), attr.to_owned()]
        };
        for path in &candidates {
            if let Some(value) = self.along(&flake, path, auto)? {
                return Ok(value);
            }
        }
        Err(Failure::new(format!("flake '{reference}' does not provide attribute '{}'", candidates.join("', '"))))
    }

    /// The flake in `source`, called with its inputs.
    fn flake(&mut self, source: &Source) -> Outcome<GcValue> {
        let nixpkgs = self.sources.iter().find(|s| s.name == NIXPKGS).cloned();
        let root = self.source_info(source)?;
        let nixpkgs = match &nixpkgs {
            Some(nixpkgs) => self.source_info(nixpkgs)?,
            None => self.expr("null")?,
        };
        let known: Vec<String> = self.sources.iter().filter(|s| s.is_package).map(|s| format!("\"{}\"", s.name)).collect();
        let known = self.expr(&format!("[ {} ]", known.join(" ")))?;
        let function = self
            .ev
            .eval_source(include_bytes!("call-flake.nix"), "/", Origin::Internal { name: "call-flake.nix".into() })
            .map_err(|e| self.error(e))?;
        let argument = self
            .ev
            .attrs(&[(b"root", root), (b"nixpkgs", nixpkgs), (b"known", known)])
            .map_err(|e| self.error(e))?;
        self.ev.apply(&function, &argument).map_err(|e| self.error(e))
    }

    fn source_info(&mut self, source: &Source) -> Outcome<GcValue> {
        let path = self.ev.store_path_string(&source.store_path).map_err(|e| self.error(e))?;
        let mut attrs = vec![(b"outPath".to_vec(), path)];
        for (name, value) in source.attrs() {
            let value = match value {
                brix_eval::FetchAttr::String(s) => self.ev.string(s.as_bytes()),
                brix_eval::FetchAttr::Int(n) => self.ev.int(n as i64),
                brix_eval::FetchAttr::Bool(b) => self.ev.bool(b),
            };
            attrs.push((name.into_bytes(), value.map_err(|e| self.error(e))?));
        }
        let attrs: Vec<_> = attrs.iter().map(|(name, value)| (name.as_slice(), value.clone())).collect();
        self.ev.attrs(&attrs).map_err(|e| self.error(e))
    }

    /// The derivation a value is: its `.drv` path, which evaluation has added to the store by then.
    pub fn derivation(&mut self, selected: &Selected) -> Outcome<StorePath> {
        let not = |name: &str| Failure::new(format!("'{name}' does not evaluate to a derivation"));
        self.ev.force(&selected.value).map_err(|e| self.error(e))?;
        if self.ev.value_type(&selected.value).map_err(|e| self.error(e))? != ValueType::Attrs {
            return Err(not(&selected.name));
        }
        let path = self.ev.get_attr(&selected.value, b"drvPath").map_err(|e| self.error(e))?;
        let path = path.ok_or_else(|| not(&selected.name))?;
        let path = self.ev.string_bytes(&path).map_err(|e| self.error(e))?;
        StoreDir::default().parse(&path).map_err(|e| Failure::new(e.to_string()))
    }

    fn render(&mut self, value: &GcValue) -> Outcome<Vec<u8>> {
        let mut text: Vec<u8> = if self.args.raw {
            let text = self
                .ev
                .coerce(value, brix_eval::Coercion::COPY)
                .and_then(|text| self.ev.string_bytes(&text))
                .map_err(|e| self.error(e))?;
            return Ok(text);
        } else if self.args.json {
            self.ev.to_json(value).map_err(|e| self.error(e))?
        } else {
            self.ev.print_value(value, &PrintOptions::for_eval()).map_err(|e| self.error(e))?.into()
        };
        text.push(b'\n');
        Ok(text)
    }

    fn stats(&self) {
        if !self.args.stats {
            return;
        }
        let (switches, deepest) = stacker::counts();
        #[cfg(target_arch = "wasm32")]
        let memory = core::arch::wasm32::memory_size(0) * 64 / 1024;
        #[cfg(not(target_arch = "wasm32"))]
        let memory = 0;
        // The runtime's monotonic clock counts the fuel a run has used.
        let fuel = std::time::Instant::now().duration_since(*crate::START.get().expect("set by main")).as_micros();
        eprintln!(
            "stats: {fuel} fuel, {memory} MiB of memory, {} store objects, {switches} stack switches, {deepest} segments deep",
            self.ev.services().virtual_store().len(),
        );
    }
}

fn missing(attr: &str, of: &str) -> Failure {
    Failure::new(format!("attribute '{attr}' in selection path '{attr}' not found in {of}"))
}

/// `parseAttrPath`: names separated by dots, quoted where a name has one.
fn split_attr_path(path: &str) -> Outcome<Vec<String>> {
    let (mut out, mut name, mut quoted, mut any) = (Vec::new(), String::new(), false, false);
    for c in path.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                any = true;
            }
            '.' if !quoted => {
                out.push(std::mem::take(&mut name));
                any = false;
            }
            c => name.push(c),
        }
    }
    if quoted {
        return Err(Failure::new(format!("missing closing quote in selection path '{path}'")));
    }
    if any || !name.is_empty() {
        out.push(name);
    }
    Ok(out)
}

fn absolute(cwd: &str, path: &str) -> Outcome<CanonPath> {
    let full = if path.starts_with('/') { path.to_owned() } else { format!("{cwd}/{path}") };
    CanonPath::new(full).map_err(|e| Failure::new(e.to_string()))
}

/// What a command prints: `body`'s answer, or the one kept on the drive for the same question.
fn answer(command: &str, args: Args, body: impl FnOnce(&mut Session<'_>) -> Outcome<Vec<u8>>) -> Outcome<()> {
    let text = with(Some(command), args, body)?;
    print(&text)
}

/// Runs `body` with an evaluator over the sandbox. With a `command`, its answer is kept.
fn with(command: Option<&str>, args: Args, body: impl FnOnce(&mut Session<'_>) -> Outcome<Vec<u8>>) -> Outcome<Vec<u8>> {
    let cwd = std::env::var("PWD").ok().filter(|p| p.starts_with('/')).unwrap_or_else(|| "/".to_owned());
    let mut sources: Vec<Source> = Vec::new();
    let by_expression = args.expr.is_some() || args.file.is_some();
    if !by_expression {
        let default = [".".to_owned()];
        let operands = if args.operands.is_empty() { &default[..] } else { &args.operands };
        for operand in operands {
            let reference = operand.split('#').next().unwrap_or_default();
            if !sources.iter().any(|s| s.reference == reference) {
                sources.push(flake_source(&cwd, reference)?);
            }
        }
    }
    let mut nix_path = args.search.clone();
    // A source package given by its mount is searched at its store path, as ordinary Nix has it.
    for (_, path) in &mut nix_path {
        if let Some(source) = path.strip_prefix("/pkg/").map(|p| p.trim_end_matches('/')).and_then(|name| Source::open(name).transpose()) {
            let source = source?;
            *path = source.mount_point().abs().to_string();
            sources.push(source);
        }
    }
    if let Ok(entries) = std::env::var("NIX_PATH") {
        nix_path.extend(entries.split(':').filter_map(|e| e.split_once('=')).map(|(n, p)| (n.to_owned(), p.to_owned())));
    }
    if !sources.iter().any(|s| s.name == NIXPKGS) {
        sources.extend(Source::open(NIXPKGS)?);
    }
    if let Some(nixpkgs) = sources.iter().find(|s| s.name == NIXPKGS) {
        if !nix_path.iter().any(|(name, _)| name == NIXPKGS) {
            nix_path.push((NIXPKGS.to_owned(), nixpkgs.mount_point().abs().to_string()));
        }
    }
    let pure = args.pure || !by_expression;
    // Everything the answer depends on, but for what evaluation reads from the drive (memo::READS).
    // A program on stdin is read by evaluation too, and has no place in either.
    let memo = command.filter(|_| args.file.as_deref() != Some("-")).map(|command| {
        let sources: Vec<_> = sources.iter().map(|s| (&s.name, s.nar_hash.to_string(HashFormat::Sri, true))).collect();
        Memo::new(&json!([command, format!("{:?}", args.question()), sources, nix_path, if pure { "" } else { cwd.as_str() }]))
    });
    if let Some(answer) = memo.as_ref().filter(|_| !args.no_cache).and_then(Memo::answer) {
        if args.stats {
            eprintln!("stats: answered from the drive (--no-eval-cache evaluates again)");
        }
        return Ok(answer);
    }
    let system = args.system.clone().unwrap_or_else(|| SYSTEM.to_owned());
    let config = Config {
        nix_path: if pure { Vec::new() } else { nix_path },
        current_system: (!pure).then(|| system.clone()),
        show_trace: args.show_trace,
        timings: args.stats,
        experimental_features: ["flakes", "nix-command", "fetch-tree"].map(str::to_owned).into(),
        ..Config::default()
    };
    // The process ends when the command has: nothing is freed.
    let arena: &'static Arena = Box::leak(Box::new(Arena::new()));
    let host: &'static SandboxHost = Box::leak(Box::new(SandboxHost::new(pure)));
    let evaluator = Evaluator::new(arena, config, host);
    for source in &sources {
        let tree = FetchedTree {
            accessor: source.tree.clone(),
            store_path: source.store_path.clone(),
            attrs: source.attrs(),
            locked_attrs: Default::default(),
            locked_url: String::new(),
            display_prefix: Some(source.mount_point().abs().to_string()),
        };
        evaluator.mount_fetched_tree(&tree).map_err(|e| Failure { status: 1, message: e.render(false).into() })?;
    }
    host.know(&sources);
    // Little is garbage in a run this short, and the ceiling on memory is far.
    let gc = GcConfig { threshold_bytes: 64 << 20, chunk_bytes: 1 << 20, ..GcConfig::default() };
    let ev = GcEvaluator::new(evaluator, gc).map_err(|e| Failure { status: 1, message: e.render(false).into() })?;
    let mut session = Session { ev, args, sources, system, cwd };
    let result = body(&mut session);
    session.stats();
    if let (Some(memo), Ok(answer)) = (&memo, &result) {
        memo.keep(answer);
    }
    std::mem::forget(session);
    result
}

/// The source tree a flake reference names.
fn flake_source(cwd: &str, reference: &str) -> Outcome<Source> {
    let id = reference.strip_prefix("flake:").unwrap_or(reference);
    let path = reference.strip_prefix("path:").unwrap_or(reference);
    if path.starts_with(['.', '/']) || reference.is_empty() {
        let dir = absolute(cwd, if path.is_empty() { "." } else { path })?;
        let dir = dir.to_str().ok_or_else(|| Failure::new("the flake's path is not UTF-8"))?.to_owned();
        if !Path::new(&dir).join("flake.nix").exists() {
            return Err(Failure::new(format!("'{dir}' does not contain a 'flake.nix'")));
        }
        return Ok(Source::drive(reference, &dir)?);
    }
    if let Some(mut source) = Source::open(id)? {
        source.reference = reference.to_owned();
        return Ok(source);
    }
    Err(Failure::new(format!(
        "flake '{reference}' is not one of this OS's source trees, and this nix downloads nothing. `nixpkgs#ATTR` is the \
         nixpkgs mounted at /pkg/nixpkgs, if this OS has it; a flake on the drive is ./DIR#ATTR"
    )))
}

pub fn eval(args: Args) -> Outcome<()> {
    let apply = args.apply.clone();
    answer("eval", args, |s| {
        let selected = s.select()?;
        let [selected] = selected.as_slice() else {
            return Err(Failure::usage("nix eval takes one installable"));
        };
        let mut value = selected.value.clone();
        if let Some(apply) = apply {
            let function = s.expr(&apply)?;
            value = s.ev.apply(&function, &value).map_err(|e| s.error(e))?;
        }
        s.render(&value)
    })
}

pub fn instantiate(mut args: Args) -> Outcome<()> {
    // The operand is a file or an expression, and -A chooses in it.
    let operand = match args.operands.len() {
        0 => "./default.nix".to_owned(),
        1 => args.operands.remove(0),
        _ => return Err(Failure::usage("nix-instantiate takes one file or expression here (choose attributes with -A)")),
    };
    if args.expr.is_none() && args.file.is_none() {
        if args.operand_is_expr {
            args.expr = Some(operand);
        } else {
            args.file = Some(operand);
        }
    }
    args.operands = std::mem::take(&mut args.attrs);
    answer("instantiate", args, |s| {
        let selected = s.select()?;
        let mut out = Vec::new();
        for selected in &selected {
            if s.args.eval {
                let text = if s.args.json || s.args.strict || s.args.raw {
                    s.render(&selected.value)?
                } else {
                    s.ev.force(&selected.value).map_err(|e| s.error(e))?;
                    let text: Vec<u8> = s.ev.print_ambiguous(&selected.value).map_err(|e| s.error(e))?.into();
                    [text, b"\n".to_vec()].concat()
                };
                out.extend_from_slice(&text);
            } else {
                let drv = s.derivation(selected)?;
                out.extend_from_slice(StoreDir::default().display(&drv).as_bytes());
                out.push(b'\n');
            }
        }
        Ok(out)
    })
}

pub fn derivation_show(args: Args) -> Outcome<()> {
    answer("derivation show", args, |s| {
        let mut roots = Vec::new();
        for selected in &s.select()? {
            roots.push(s.derivation(selected)?);
        }
        let store = s.ev.services().virtual_store();
        plan::show(&store, &roots, s.args.recursive)
    })
}

pub fn legacy_build(mut args: Args) -> Outcome<()> {
    let operand = if args.operands.is_empty() { "./default.nix".to_owned() } else { args.operands.remove(0) };
    if args.operand_is_expr {
        args.expr = Some(operand);
    } else {
        args.file = Some(operand);
    }
    args.operands = std::mem::take(&mut args.attrs);
    build(args)
}

pub fn build(args: Args) -> Outcome<()> {
    with(None, args, |s| {
        let mut wanted = Vec::new();
        for selected in &s.select()? {
            wanted.push((selected.name.clone(), s.derivation(selected)?));
        }
        plan::build(s, &wanted).map(|()| Vec::new())
    })
    .map(drop)
}

pub fn obtain(command: &str, args: Args) -> Outcome<()> {
    plan::obtain(command, &args)
}
