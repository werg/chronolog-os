//! `pkg-build --plan FILE --describe`: which derivation the plan is for and the commands of this OS its
//! build uses, or why it cannot be built here.
//!
//! `pkg-build --plan FILE --keep DIR`: builds a package from its derivation, as `nix build --plan`
//! writes it, with the programs of this OS, and with `--check` runs its own tests too. What the build uses is taken
//! from nixpkgs' cache where that serves here, or with `--from-source` built as well. `pkg build` runs it
//! (src/pkg-build.mjs).
//!
//! Exit status 0: DIR/package holds the package, and DIR the outputs. 75: DIR/wanted.json names files to
//! download to DIR/downloads first: `store`, an output that nixpkgs' cache may have (`<store hash>.nar.zst`,
//! `.nar.xz` or `.nar`, or an empty `<store hash>.absent`), `record`, one whose record there is wanted
//! (`<store hash>.narinfo`, once its signature is checked, or `.absent`), or `urls`, addresses that each have the file
//! (`<SHA-256 of the address>`). 1: it was not built, and the output says why.

mod aterm;
mod nar;
mod os;
mod package;
mod plan;
mod realise;

use realise::{Builder, Done, From};
use serde_json::json;
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "usage: pkg-build --plan <file of nix build --plan> (--describe | --keep <directory> [--check] [--from-source] [--fuel <most to use>])";
const EX_TEMPFAIL: u8 = 75;

fn run() -> Result<ExitCode, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (flags, args): (Vec<&str>, Vec<&str>) = args.into_iter().partition(|arg| ["--check", "--from-source"].contains(arg));
    let (file, keep) = match args[..] {
        ["--plan", file, "--describe"] => (file, None),
        ["--plan", file, "--keep", keep, "--fuel", fuel] => {
            return within(fuel.parse().map_err(|_| USAGE)?, &[&["--plan", file, "--keep", keep], &flags[..]].concat());
        }
        ["--plan", file, "--keep", keep] if keep.starts_with('/') => (file, Some(keep)),
        _ => return Err(USAGE.into()),
    };
    let bytes = std::fs::read(file).map_err(|e| format!("{file}: {e}"))?;
    let plan = plan::Plan::parse(&bytes)?;
    let Some(keep) = keep else {
        let tasks = plan::tasks(&plan, &|_| plan::Have::Nothing, &plan::in_the_os)?;
        println!("{}", json!({ "derivation": plan.root()?, "uses": realise::commands(&tasks) }));
        return Ok(ExitCode::SUCCESS);
    };
    let kept = PathBuf::from(keep);
    let builder = Builder { plan, kept: kept.clone(), check: flags.contains(&"--check"), from_source: flags.contains(&"--from-source") };
    match builder.run()? {
        Done::Built(drv) => {
            let made_by = |path: &str| builder.plan.derivations.values().find(|drv| drv.outputs.iter().any(|o| o.path == path));
            let made = package::make(drv, &made_by, &kept.join("package"))?;
            package::start_each(drv, &made, &|program, flag| os::run(program, &[flag.into()], &Default::default(), "/", None))?;
            Ok(ExitCode::SUCCESS)
        }
        Done::Wanted(files) => {
            let files: Vec<_> = files.into_iter().map(|wanted| match wanted.from {
                From::Cache(path) => json!({ "name": wanted.name, "store": path }),
                From::Record(path) => json!({ "name": wanted.name, "record": path }),
                From::Addresses(urls) => json!({ "name": wanted.name, "urls": urls }),
            }).collect();
            println!("to download first: {}", files.iter().filter_map(|f| f["name"].as_str()).collect::<Vec<_>>().join(", "));
            let list = kept.join("wanted.json");
            std::fs::write(&list, json!(files).to_string()).map_err(|e| format!("{}: {e}", list.display()))?;
            Ok(ExitCode::from(EX_TEMPFAIL))
        }
    }
}

/// Builds in a process of its own with at most `fuel`. A run that uses up its fuel ends without
/// its output; this one goes on and says so, below what the build printed.
fn within(fuel: u64, args: &[&str]) -> Result<ExitCode, String> {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let dir = std::env::current_dir().map_err(|e| e.to_string())?;
    match os::run_within("/bin/pkg-build", &args, &std::env::vars().collect(), &dir.to_string_lossy(), os::To::Both, Some(fuel))? {
        os::OUT_OF_FUEL => Err(format!("the build needs more than the {fuel} instructions it may use")),
        status => Ok(ExitCode::from(status as u8)),
    }
}

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() -> ExitCode {
    run().unwrap_or_else(|message| {
        eprintln!("pkg-build: {message}");
        ExitCode::FAILURE
    })
}
