//! Which program a name is: PATH's directories beside this shell's own commands, for `command -v`,
//! `type`, `which` and for running a script by its name.
use super::Shell;
use crate::coreutils;
use std::fs;
use std::io::{Read, Write};

/// The words bash reads as its grammar.
const KEYWORDS: &str = "if then else elif fi case esac for select while until do done in function time { } ! [[ ]] coproc";
/// The commands that are part of bash, which PATH does not choose.
const BUILTINS: [&str; 49] = [
    ".", ":", "[", "alias", "break", "builtin", "cd", "command", "continue", "declare", "dirs", "echo", "eval",
    "exec", "exit", "export", "false", "getopts", "hash", "jobs", "kill", "let", "local", "mapfile", "popd", "printf",
    "pushd", "pwd", "read", "readarray", "readonly", "return", "set", "shift", "shopt", "source", "test", "trap",
    "true", "type", "typeset", "umask", "unalias", "unset", "wait", "ulimit", "disown", "bg", "fg",
];

pub(super) fn is_builtin(name: &str) -> bool {
    BUILTINS.contains(&name)
}

impl Shell {
    /// The executable file `name` in PATH's directories, and whether it stands before the system's
    /// own, whose commands this shell has or the packages do.
    pub(super) fn on_path(&self, name: &str) -> Option<(String, bool)> {
        let mut before = true;
        for dir in self.env.get("PATH")?.split(':') {
            if matches!(dir, "/pkg" | "/bin" | "/usr/bin" | "/usr/local/bin" | "/sbin" | "/usr/sbin") {
                before = false;
                continue;
            }
            if dir.starts_with("/pkg/") { continue; }
            let file = coreutils::resolve_path(&self.cwd, &format!("{}/{name}", if dir.is_empty() { "." } else { dir }));
            if fs::metadata(&file).is_ok_and(|m| m.is_file()) && runs(&file) { return Some((file, before)); }
        }
        None
    }

    /// What running `name` would run: a path, or `builtin:name`.
    pub(super) fn find_program(&self, name: &str) -> Option<String> {
        let found = (!is_builtin(name)).then(|| self.on_path(name)).flatten();
        match found {
            Some((file, true)) => Some(file),
            after => coreutils::locate(name, &self.env).or(after.map(|(file, _)| file)),
        }
    }

    /// `type -t name...`
    pub(super) fn type_words(&mut self, names: &[String], stdout: &mut Vec<u8>) -> i32 {
        let mut rc = 0;
        for name in names {
            let kind = if self.functions.contains_key(name) {
                Some("function")
            } else if KEYWORDS.split_whitespace().any(|k| k == name) {
                Some("keyword")
            } else if is_builtin(name) {
                Some("builtin")
            } else if name.contains('/') {
                let path = coreutils::resolve_path(&self.cwd, name);
                (fs::metadata(&path).is_ok_and(|m| m.is_file()) && runs(&path)).then_some("file")
            } else {
                self.find_program(name).map(|_| "file")
            };
            match kind {
                Some(kind) => { let _ = writeln!(stdout, "{kind}"); }
                None => rc = 1,
            }
        }
        rc
    }
}

/// A Wasm program, or a file with an executable mode.
fn runs(path: &str) -> bool {
    let mut head = [0; 4];
    fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok_and(|()| &head == b"\0asm")
        || crate::access::access(path).is_ok_and(|bits| bits & crate::access::EXECUTE != 0)
}
