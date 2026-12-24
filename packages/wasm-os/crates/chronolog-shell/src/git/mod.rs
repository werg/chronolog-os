//! Chronolog-native Rust Git client running directly over `chronolog_proc` host imports
//! (`source_query`, `source_push`, `cas_get`, `cas_put`, `sha1`) and `/mnt` or `/tmp` VFS.
//!
//! Wire-compatible with `chronolog/source` (`chronolog-source/v3`) and `git-remote-chronolog`
//! (`chronolog-source-tree/v2`), with ZERO `.git/objects` loose-file churn, ZERO zlib
//! compression overhead, and ZERO subprocesses!
//!
//! What a command prints follows real Git's output where its input is a pipe. An option that is
//! not listed for a command is refused.

mod apply;
mod diff;
mod graph;
mod history;
mod host;
mod remote;
mod repo;
mod sequence;
mod work;

#[cfg(test)]
mod tests;

use crate::input::Input;
use repo::{config_key, norm_abs, Context};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

/// Why a command did not finish, and its exit status.
#[derive(Debug)]
pub struct Fail {
    pub code: i32,
    pub message: String,
}

impl Fail {
    pub fn new(code: i32, message: impl Into<String>) -> Fail {
        Fail { code, message: message.into() }
    }
    pub fn fatal(message: impl std::fmt::Display) -> Fail {
        Fail::new(128, format!("fatal: {message}"))
    }
    pub fn usage(message: impl std::fmt::Display) -> Fail {
        Fail::new(129, format!("error: {message}"))
    }
    /// An exit status that says something by itself.
    pub fn silent(code: i32) -> Fail {
        Fail::new(code, "")
    }
}

impl From<String> for Fail {
    fn from(message: String) -> Fail {
        let code = if message.starts_with("fatal:") { 128 } else { 1 };
        Fail::new(code, message)
    }
}

impl From<&str> for Fail {
    fn from(message: &str) -> Fail {
        Fail::from(message.to_string())
    }
}

impl PartialEq<&str> for Fail {
    fn eq(&self, other: &&str) -> bool {
        self.message == *other
    }
}

pub type Res = Result<(), Fail>;

pub struct Io<'a> {
    pub ctx: Context,
    pub stdin: &'a Input<'a>,
    pub out: &'a mut Vec<u8>,
    pub err: &'a mut Vec<u8>,
}

macro_rules! out {
    ($io:expr, $($t:tt)*) => {{ let _ = writeln!($io.out, $($t)*); }};
}
macro_rules! note {
    ($io:expr, $($t:tt)*) => {{ let _ = writeln!($io.err, $($t)*); }};
}
pub(crate) use {note, out};

// `collect()` into a set and `sort()` each bring their own copy of the standard library's merge
// sort for every type, some kilobytes of wasm apiece. These share the set's insert and one sort.
pub(crate) fn set_of<T: Ord>(items: impl Iterator<Item = T>) -> std::collections::BTreeSet<T> {
    let mut set = std::collections::BTreeSet::new();
    for item in items { set.insert(item); }
    set
}

pub(crate) fn map_of<K: Ord, V>(items: impl Iterator<Item = (K, V)>) -> BTreeMap<K, V> {
    let mut map = BTreeMap::new();
    for (key, value) in items { map.insert(key, value); }
    map
}

pub(crate) fn sort_names(names: &mut [String]) {
    names.sort_unstable();
}

/// A command's options as given.
pub struct Opts {
    flags: Vec<(&'static str, Option<String>)>,
    /// What stands before `--`.
    pub args: Vec<String>,
    /// What stands after `--`.
    pub paths: Vec<String>,
    pub dashdash: bool,
}

impl Opts {
    pub fn has(&self, name: &str) -> bool {
        self.flags.iter().any(|(n, _)| *n == name)
    }
    pub fn value(&self, name: &str) -> Option<&str> {
        self.flags.iter().rev().find(|(n, _)| *n == name).and_then(|(_, v)| v.as_deref())
    }
    pub fn values(&self, name: &str) -> Vec<&str> {
        self.flags.iter().filter(|(n, _)| *n == name).filter_map(|(_, v)| v.as_deref()).collect()
    }
    /// Which of these switches was given last.
    pub fn last(&self, names: &[&str]) -> Option<&'static str> {
        self.flags.iter().rev().map(|(n, _)| *n).find(|n| names.contains(n))
    }
    /// Arguments and paths in one list, for commands that take only one kind.
    pub fn all(&self) -> Vec<String> {
        self.args.iter().chain(&self.paths).cloned().collect()
    }
}

/// Read a command line. `spec` lists the options a command takes as `s|long` (or `long`), with `=`
/// after one that has a value and `=?` after one whose value may only be attached. `-5` is the
/// value of `max-count` where that is listed.
pub fn parse(command: &str, spec: &'static str, args: &[String]) -> Result<Opts, Fail> {
    let table: Vec<(Option<char>, &'static str, u8)> = spec.split_whitespace().map(|item| {
        let (item, kind) = match (item.strip_suffix("=?"), item.strip_suffix('=')) {
            (Some(i), _) => (i, 2),
            (None, Some(i)) => (i, 1),
            _ => (item, 0),
        };
        match item.split_once('|') {
            Some((short, long)) => (short.chars().next(), long, kind),
            None => (item.chars().next().filter(|_| item.len() == 1), item, kind),
        }
    }).collect();
    let refuse = |what: String| Fail::usage(format!("{what}\ngit {command}: this built-in git does not support it"));
    let mut opts = Opts { flags: Vec::new(), args: Vec::new(), paths: Vec::new(), dashdash: false };
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        if opts.dashdash {
            opts.paths.push(arg.clone());
        } else if arg == "--" {
            opts.dashdash = true;
        } else if let Some(long) = arg.strip_prefix("--") {
            let (name, value) = long.split_once('=').map_or((long, None), |(n, v)| (n, Some(v.to_string())));
            let Some(&(_, name, kind)) = table.iter().find(|(_, n, _)| *n == name) else {
                return Err(refuse(format!("unknown option `{name}'")));
            };
            let value = match (kind, value) {
                (0, Some(_)) => return Err(refuse(format!("option `{name}' takes no value"))),
                (1, None) => {
                    let value = args.get(i).cloned().ok_or_else(|| Fail::usage(format!("option `{name}' requires a value")))?;
                    i += 1;
                    Some(value)
                }
                (_, value) => value,
            };
            opts.flags.push((name, value));
        } else if arg.len() > 1 && arg.starts_with('-') {
            let body = &arg[1..];
            if body.bytes().all(|b| b.is_ascii_digit()) {
                if let Some(&(_, name, _)) = table.iter().find(|(_, n, _)| *n == "max-count") {
                    opts.flags.push((name, Some(body.to_string())));
                    continue;
                }
            }
            for (at, c) in body.char_indices() {
                let Some(&(_, name, kind)) = table.iter().find(|(s, _, _)| *s == Some(c)) else {
                    return Err(refuse(format!("unknown switch `{c}'")));
                };
                if kind == 0 {
                    opts.flags.push((name, None));
                    continue;
                }
                let rest = &body[at + c.len_utf8()..];
                let value = if !rest.is_empty() {
                    Some(rest.to_string())
                } else if kind == 1 {
                    let value = args.get(i).cloned().ok_or_else(|| Fail::usage(format!("switch `{c}' requires a value")))?;
                    i += 1;
                    Some(value)
                } else {
                    None
                };
                opts.flags.push((name, value));
                break;
            }
        } else {
            opts.args.push(arg.clone());
        }
    }
    Ok(opts)
}

const COMMANDS: &str = "add|am|apply|bisect|blame|branch|cat-file|check-ignore|checkout|cherry-pick|clean|clone|commit|config|describe|diff|fetch|format-patch|grep|init|log|ls-files|ls-remote|ls-tree|merge|merge-base|mv|pull|push|rebase|reflog|remote|reset|restore|rev-list|rev-parse|revert|rm|shortlog|show|stash|status|switch|symbolic-ref|tag";

/// Runs a command of the shell for `git bisect run`.
pub type Exec<'a> = dyn FnMut(&[String], &mut Vec<u8>, &mut Vec<u8>) -> i32 + 'a;

pub fn run(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin: &Input,
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
) -> i32 {
    run_with(args, cwd, env, stdin, stdout, stderr, None)
}

pub fn run_with(
    args: &[String],
    cwd: &str,
    env: &BTreeMap<String, String>,
    stdin: &Input,
    stdout: &mut Vec<u8>,
    stderr: &mut Vec<u8>,
    exec: Option<&mut Exec>,
) -> i32 {
    let ctx = Context { cwd: cwd.to_string(), env: env.clone(), overrides: Vec::new() };
    let mut io = Io { ctx, stdin, out: stdout, err: stderr };
    match dispatch(&mut io, args, exec) {
        Ok(()) => 0,
        Err(fail) => {
            if !fail.message.is_empty() {
                let _ = writeln!(io.err, "{}", fail.message);
            }
            fail.code
        }
    }
}

fn dispatch(io: &mut Io, args: &[String], exec: Option<&mut Exec>) -> Res {
    let mut idx = 0;
    while idx < args.len() {
        let value = || args.get(idx + 1).ok_or_else(|| Fail::usage(format!("{} requires a value", args[idx])));
        match args[idx].as_str() {
            "-C" => {
                let to = norm_abs(&io.ctx.cwd, value()?);
                if !Path::new(&to).is_dir() {
                    return Err(Fail::fatal(format!("cannot change to '{}': No such file or directory", args[idx + 1])));
                }
                io.ctx.cwd = to;
                idx += 2;
            }
            "-c" => {
                let setting = value()?;
                let (key, value) = setting.split_once('=').unwrap_or((setting, "true"));
                io.ctx.overrides.push((config_key(key.trim()), value.to_string()));
                idx += 2;
            }
            // Nothing is paged or coloured here
            "--no-pager" | "-P" | "--no-optional-locks" => idx += 1,
            "version" | "--version" | "-v" => {
                out!(io, "git version 2.47.0.chronolog");
                return Ok(());
            }
            "--help" | "-h" | "help" => break,
            other if other.starts_with('-') => return Err(Fail::usage(format!("unknown option: {other}"))),
            _ => break,
        }
    }
    let rest = &args[idx..];
    let Some((command, rest)) = rest.split_first().filter(|(c, _)| !matches!(c.as_str(), "--help" | "-h" | "help")) else {
        out!(io, "usage: git [-C <path>] [-c <name>=<value>] <{COMMANDS}> [args...]");
        return Ok(());
    };
    match command.as_str() {
        "init" => work::init(io, rest),
        "config" => work::config(io, rest),
        "status" => work::status_command(io, rest),
        "add" | "stage" => work::add(io, rest),
        "rm" => work::rm(io, rest),
        "mv" => work::mv(io, rest),
        "commit" => work::commit(io, rest),
        "diff" => work::diff_command(io, rest),
        "branch" => work::branch(io, rest),
        "checkout" => work::checkout(io, rest),
        "switch" => work::switch(io, rest),
        "restore" => work::restore(io, rest),
        "reset" => work::reset(io, rest),
        "tag" => work::tag(io, rest),
        "clean" => work::clean(io, rest),
        "ls-files" => work::ls_files(io, rest),
        "check-ignore" => work::check_ignore(io, rest),
        "log" => history::log(io, rest),
        "show" => history::show(io, rest),
        "reflog" => history::reflog(io, rest),
        "rev-list" => history::rev_list(io, rest),
        "rev-parse" => history::rev_parse(io, rest),
        "merge-base" => history::merge_base_command(io, rest),
        "describe" => history::describe(io, rest),
        "shortlog" => history::shortlog(io, rest),
        "blame" => history::blame(io, rest),
        "grep" => history::grep(io, rest),
        "cat-file" => history::cat_file(io, rest),
        "ls-tree" => history::ls_tree(io, rest),
        "symbolic-ref" => history::symbolic_ref(io, rest),
        "bisect" => history::bisect(io, rest, exec),
        "merge" => sequence::merge(io, rest),
        "rebase" => sequence::rebase(io, rest),
        "cherry-pick" => sequence::cherry_pick(io, rest, false),
        "revert" => sequence::cherry_pick(io, rest, true),
        "stash" => sequence::stash(io, rest),
        "format-patch" => apply::format_patch(io, rest),
        "am" => apply::am(io, rest),
        "apply" => crate::patch::apply(rest, &io.ctx.cwd, io.stdin, true).map(|_| ()).map_err(|e| Fail::new(1, format!("error: {e}"))),
        "remote" => remote::remote(io, rest),
        "clone" => remote::clone(io, rest),
        "push" => remote::push(io, rest),
        "pull" => remote::pull(io, rest),
        "fetch" => remote::fetch(io, rest),
        "ls-remote" => remote::ls_remote(io, rest),
        other => Err(Fail::new(1, format!("git: '{other}' is not a command this built-in git supports"))),
    }
}

/// The text of a file in the index, for `git apply --3way`.
pub fn index_reader(cwd: &str) -> Result<impl Fn(&Path) -> Result<String, String>, String> {
    let ctx = Context { cwd: cwd.to_string(), env: BTreeMap::new(), overrides: Vec::new() };
    let repo = ctx.repo().map_err(|e| e.message)?;
    Ok(move |path: &Path| {
        let name = path.strip_prefix(&repo.root).ok().and_then(Path::to_str).ok_or("outside repository")?;
        let entry = repo.meta.index.get(name).ok_or_else(|| format!("{name}: not in index"))?;
        let bytes = repo.blob(entry).map_err(|e| e.message)?;
        String::from_utf8(bytes).map_err(|_| format!("{name}: invalid UTF-8"))
    })
}
