//! What a session keeps between commands: the directory stack, aliases, `shopt` and `umask`.
use super::{quoted, Shell};
use crate::coreutils::resolve_path;
use std::io::Write;
use std::path::Path;
use std::rc::Rc;

impl Shell {
    /// `pushd [directory]`, `popd` and `dirs [-c|-p|-l|-v]`.
    pub(super) fn directories(&mut self, command: &str, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let (mut lines, mut long, mut numbered) = (false, false, false);
        let mut operand = None;
        for arg in args {
            match arg.as_str() {
                "-c" if command == "dirs" => {
                    Rc::make_mut(&mut self.dir_stack).clear();
                    return 0;
                }
                "-p" if command == "dirs" => lines = true,
                "-l" if command == "dirs" => long = true,
                "-v" if command == "dirs" => numbered = true,
                _ if command == "pushd" && operand.is_none() && !arg.starts_with(['-', '+']) => operand = Some(arg),
                _ => {
                    let _ = writeln!(stderr, "sh: {command}: {arg}: invalid argument");
                    return 2;
                }
            }
        }
        if command != "dirs" {
            let target = match (command, operand) {
                ("pushd", Some(directory)) => Some(directory.clone()),
                _ => self.dir_stack.first().cloned(),
            };
            let Some(target) = target else {
                let why = if command == "popd" { "directory stack empty" } else { "no other directory" };
                let _ = writeln!(stderr, "sh: {command}: {why}");
                return 1;
            };
            let from = self.cwd.clone();
            if self.dispatch("cd", &[target], &[], stdout, stderr) != 0 { return 1; }
            let stack = Rc::make_mut(&mut self.dir_stack);
            match (command, operand) {
                ("popd", _) => { stack.remove(0); }
                ("pushd", Some(_)) => stack.insert(0, from),
                _ => stack[0] = from,
            }
        }
        let home = self.env.get("HOME").filter(|h| h.len() > 1);
        let all = std::iter::once(&self.cwd).chain(self.dir_stack.iter()).map(|dir| {
            match home.and_then(|h| dir.strip_prefix(h.as_str())).filter(|rest| !long && (rest.is_empty() || rest.starts_with('/'))) {
                Some(rest) => format!("~{rest}"),
                None => dir.clone(),
            }
        });
        if numbered {
            for (at, dir) in all.enumerate() { let _ = writeln!(stdout, "{at:2}  {dir}"); }
        } else {
            let _ = writeln!(stdout, "{}", all.collect::<Vec<_>>().join(if lines { "\n" } else { " " }));
        }
        0
    }

    /// `alias` and `unalias`. As in a bash script, an alias is kept and listed but not expanded.
    pub(super) fn alias(&mut self, command: &str, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let remove = command == "unalias";
        if remove && args.first().is_some_and(|a| a == "-a") {
            self.aliases = Rc::default();
            return 0;
        }
        let names = &args[usize::from(args.first().is_some_and(|a| a == "-p" || a == "--"))..];
        let show = |stdout: &mut Vec<u8>, name: &str, value: &str| {
            let _ = writeln!(stdout, "alias {name}='{}'", value.replace('\'', "'\\''"));
        };
        if names.is_empty() {
            if remove {
                let _ = writeln!(stderr, "unalias: usage: unalias [-a] name [name ...]");
                return 2;
            }
            for (name, value) in self.aliases.iter() { show(stdout, name, value); }
            return 0;
        }
        let mut rc = 0;
        for word in names {
            let found = if remove {
                Rc::make_mut(&mut self.aliases).remove(word).is_some()
            } else if let Some((name, value)) = word.split_once('=').filter(|(name, _)| !name.is_empty()) {
                Rc::make_mut(&mut self.aliases).insert(name.into(), value.into());
                true
            } else if let Some(value) = self.aliases.get(word) {
                show(stdout, word, value);
                true
            } else {
                false
            };
            if !found {
                let _ = writeln!(stderr, "sh: {command}: {}: not found", quoted(word));
                rc = 1;
            }
        }
        rc
    }

    /// `shopt [-s|-u|-q] name...`
    pub(super) fn shopt(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let action = args.first().map_or("", String::as_str);
        let names = args.get(1..).unwrap_or_default();
        let mut rc = 0;
        for name in names {
            let option = match name.as_str() {
                "nullglob" => &mut self.nullglob,
                "globstar" => &mut self.globstar,
                _ => break,
            };
            match action {
                "-s" => *option = true,
                "-u" => *option = false,
                "-q" => rc |= i32::from(!*option),
                _ => break,
            }
        }
        let known = matches!(action, "-s" | "-u" | "-q") && !names.is_empty() && names.iter().all(|n| n == "nullglob" || n == "globstar");
        if !known {
            let _ = writeln!(stderr, "shopt: only -s, -u and -q of nullglob and globstar are supported");
            return 1;
        }
        rc
    }

    /// `umask [-S] [mode]`
    pub(super) fn umask(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let symbolic = args.first().is_some_and(|a| a == "-S");
        let mask = self.umask.unwrap_or(0o022);
        let Some(word) = args.get(usize::from(symbolic || args.first().is_some_and(|a| a == "-p" || a == "--"))) else {
            if symbolic {
                let allowed = |shift: u32| ['r', 'w', 'x'].iter().enumerate()
                    .filter(|(bit, _)| (mask >> shift) & (4 >> bit) == 0).map(|(_, c)| *c).collect::<String>();
                let _ = writeln!(stdout, "u={},g={},o={}", allowed(6), allowed(3), allowed(0));
            } else {
                let _ = writeln!(stdout, "{mask:04o}");
            }
            return 0;
        };
        let new = if word.starts_with(|c: char| c.is_ascii_digit()) {
            u32::from_str_radix(word, 8).ok().filter(|m| *m <= 0o777)
        } else {
            symbolic_mask(word, mask)
        };
        let Some(new) = new else {
            let _ = writeln!(stderr, "sh: umask: {word}: invalid mode");
            return 1;
        };
        self.umask = Some(new);
        0
    }

    /// Whether a file made at `path` now gets the mode `umask` says, once a script has set one.
    pub(super) fn makes(&self, path: &str) -> bool {
        self.umask.is_some() && !Path::new(path).exists()
    }

    pub(super) fn made(&self, path: &str, directory: bool) {
        if let Some(mask) = self.umask {
            // A file system that keeps no modes leaves the usual one
            let _ = crate::access::set_mode(path, (if directory { 0o777 } else { 0o666 }) & !mask);
        }
    }

    /// What `touch`, `mkdir` and `tee` are about to make.
    pub(super) fn to_be_made(&self, command: &str, args: &[String]) -> Vec<String> {
        if self.umask.is_none() || !matches!(command, "touch" | "mkdir" | "tee") || args.iter().any(|a| a.starts_with("-m")) {
            return Vec::new();
        }
        let parents = command == "mkdir" && args.iter().any(|a| a == "-p" || a == "--parents");
        let mut paths = Vec::new();
        for arg in args.iter().filter(|a| !a.starts_with('-')) {
            let mut path = resolve_path(&self.cwd, arg);
            while self.makes(&path) {
                paths.push(path.clone());
                if !parents { break; }
                path = resolve_path(&path, "..");
            }
        }
        paths
    }
}

/// `u=rwx,g+r,o-w`: what is allowed, which the mask leaves out.
fn symbolic_mask(word: &str, mask: u32) -> Option<u32> {
    let mut allowed = !mask & 0o777;
    for clause in word.split(',') {
        let at = clause.find(['=', '+', '-'])?;
        let (who, rest) = clause.split_at(at);
        let mut whom = 0;
        for c in who.chars() {
            whom |= match c {
                'u' => 0o700,
                'g' => 0o070,
                'o' => 0o007,
                'a' => 0o777,
                _ => return None,
            };
        }
        if whom == 0 { whom = 0o777; }
        let mut bits = 0;
        for c in rest[1..].chars() {
            bits |= match c {
                'r' => 0o444,
                'w' => 0o222,
                'x' => 0o111,
                _ => return None,
            };
        }
        match rest.as_bytes()[0] {
            b'=' => allowed = allowed & !whom | bits & whom,
            b'+' => allowed |= bits & whom,
            _ => allowed &= !(bits & whom),
        }
    }
    Some(!allowed & 0o777)
}
