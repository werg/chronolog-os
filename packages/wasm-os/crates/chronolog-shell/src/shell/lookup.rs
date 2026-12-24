//! Which program a name is: PATH's directories beside this shell's own commands, for `command -v`,
//! `type`, `which` and for running a script by its name.
use super::Shell;
use crate::coreutils;
use std::fs;
use std::io::{Read, Write};

/// The words bash reads as its grammar.
const KEYWORDS: &str = "if then else elif fi case esac for select while until do done in function time { } ! [[ ]] coproc";
/// The commands that are part of bash, which PATH does not choose.
const BUILTINS: [&str; 52] = [
    ".", ":", "[", "alias", "break", "builtin", "caller", "cd", "command", "compgen", "continue", "declare", "dirs", "echo", "eval",
    "exec", "exit", "export", "false", "getopts", "hash", "jobs", "kill", "let", "local", "mapfile", "popd", "printf",
    "pushd", "pwd", "read", "readarray", "readonly", "return", "set", "shift", "shopt", "source", "test", "trap",
    "times", "true", "type", "typeset", "umask", "unalias", "unset", "wait", "ulimit", "disown", "bg", "fg",
];

/// PATH's directories that stand for the shell's own commands and the packages.
const SYSTEM: [&str; 6] = ["/pkg", "/bin", "/usr/bin", "/usr/local/bin", "/sbin", "/usr/sbin"];

pub(super) fn builtin_names() -> impl Iterator<Item = String> {
    BUILTINS.iter().map(|name| name.to_string())
}

pub(super) fn is_builtin(name: &str) -> bool {
    BUILTINS.contains(&name)
}

impl Shell {
    /// The executable file `name` in PATH's directories, and whether it stands before the system's
    /// own, whose commands this shell has or the packages do.
    pub(super) fn on_path(&self, name: &str) -> Option<(String, bool)> {
        let mut before = true;
        for dir in self.env.get("PATH")?.split(':') {
            if SYSTEM.contains(&dir) {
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

    /// The file that running `name` starts, as `type -p` prints it.
    fn program_file(&self, name: &str) -> Option<String> {
        if name.contains('/') {
            let path = coreutils::resolve_path(&self.cwd, name);
            let own = super::system_command(&path).is_some_and(|name| coreutils::locate(name, &self.env).is_some());
            return (own || fs::metadata(&path).is_ok_and(|m| m.is_file()) && runs(&path)).then(|| name.to_string());
        }
        let found = self.on_path(name);
        // Only a PATH with the system's directories finds what the system has
        let system = self.env.get("PATH").is_none_or(|path| path.split(':').any(|dir| SYSTEM.contains(&dir) || dir.starts_with("/pkg/")));
        if !system || found.as_ref().is_some_and(|(_, before)| *before) { return found.map(|(file, _)| file); }
        match coreutils::locate(name, &self.env) {
            Some(at) => Some(at.strip_prefix("builtin:").map(|name| format!("/bin/{name}")).unwrap_or(at)),
            None => found.map(|(file, _)| file),
        }
    }

    /// `type [-afptP] name...`
    pub(super) fn type_words(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let flags = args.iter().take_while(|a| a.len() > 1 && a.starts_with('-') && *a != "--").count();
        let (flags, names) = args.split_at(flags);
        let names = &names[usize::from(names.first().is_some_and(|a| a == "--"))..];
        let has = |letter| flags.iter().any(|f| f.contains(letter));
        if let Some(letter) = flags.iter().flat_map(|f| f.chars().skip(1)).find(|c| !"afptP".contains(*c)) {
            let _ = writeln!(stderr, "sh: type: -{letter}: invalid option\ntype: usage: type [-afptP] name [name ...]");
            return 2;
        }
        let mut rc = 0;
        for name in names {
            let mut found: Vec<(&str, String)> = Vec::new();
            if !has('P') {
                if KEYWORDS.split_whitespace().any(|k| k == name) { found.push(("keyword", "a shell keyword".into())); }
                if let Some(function) = self.functions.get(name).filter(|_| !has('f')) {
                    found.push(("function", format!("a function\n{}", super::syntax::definition(name, &function.body))));
                }
                if is_builtin(name) { found.push(("builtin", "a shell builtin".into())); }
            }
            found.extend(self.program_file(name).map(|path| ("file", path)));
            if found.is_empty() {
                if !has('t') && !has('p') && !has('P') { let _ = writeln!(stderr, "sh: type: {name}: not found"); }
                rc = 1;
            }
            if !has('a') { found.truncate(1); }
            for (kind, what) in found {
                let _ = if has('t') { writeln!(stdout, "{kind}") } else if !has('p') && !has('P') { writeln!(stdout, "{name} is {what}") }
                    else if kind == "file" { writeln!(stdout, "{what}") } else { Ok(()) };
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
