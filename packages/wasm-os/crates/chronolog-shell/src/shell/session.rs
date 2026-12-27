//! What a session keeps between commands: the directory stack, aliases, `shopt` and `umask`.
use super::builtins::SET_OPTIONS;
use super::{quoted, Shell, Token};
use crate::coreutils::resolve_path;
use std::io::Write;
use std::path::Path;
use std::rc::Rc;

/// The options of `shopt` that change what this shell does.
const SHOPTS: [&str; 10] = ["dotglob", "expand_aliases", "extglob", "globstar", "inherit_errexit", "lastpipe", "nocaseglob", "nocasematch", "nullglob", "promptvars"];

/// Bash's others, whether each is on at the start, and whether another value only changes how the
/// prompt, history and completion feel: that is kept. For the rest this shell does what the first value says.
const OTHER_SHOPTS: [(&str, bool, bool); 47] = [
    ("array_expand_once", false, false), ("assoc_expand_once", false, false), ("autocd", false, true), ("bash_source_fullpath", false, false),
    ("cdable_vars", false, false), ("cdspell", false, true), ("checkhash", false, true), ("checkjobs", false, true), ("checkwinsize", true, true),
    ("cmdhist", true, true), ("compat31", false, false), ("compat32", false, false), ("compat40", false, false), ("compat41", false, false),
    ("compat42", false, false), ("compat43", false, false), ("compat44", false, false), ("complete_fullquote", true, true), ("direxpand", false, true),
    ("dirspell", false, true), ("execfail", false, false), ("extdebug", false, false), ("extquote", true, false), ("failglob", false, false),
    ("force_fignore", true, true), ("globasciiranges", true, false), ("globskipdots", true, false), ("gnu_errfmt", false, true), ("histappend", false, true),
    ("histreedit", false, true), ("histverify", false, true), ("hostcomplete", true, true), ("huponexit", false, false), ("interactive_comments", true, false),
    ("lithist", false, true), ("localvar_inherit", false, false), ("localvar_unset", false, false), ("mailwarn", false, true),
    ("no_empty_cmd_completion", false, true), ("noexpand_translation", false, false), ("patsub_replacement", true, false), ("progcomp", true, true),
    ("progcomp_alias", false, true), ("shift_verbose", false, false), ("sourcepath", true, false), ("varredir_close", false, false), ("xpg_echo", false, false),
];

#[derive(Clone, Copy)]
pub(super) struct Shopts {
    pub dotglob: bool,
    pub expand_aliases: bool,
    /// `@(a|b)` and the like, which `[[` always has.
    pub extglob: bool,
    pub globstar: bool,
    /// `$(...)` keeps `set -e`.
    pub inherit_errexit: bool,
    pub nocaseglob: bool,
    pub nocasematch: bool,
    /// The last command of a pipeline runs in the shell itself
    pub lastpipe: bool,
    pub nullglob: bool,
    /// A prompt's variables and substitutions are replaced.
    pub promptvars: bool,
    /// A bit for each of `OTHER_SHOPTS` that is on.
    others: u64,
}

impl Default for Shopts {
    fn default() -> Self {
        let others = OTHER_SHOPTS.iter().enumerate().map(|(at, (_, on, _))| u64::from(*on) << at).sum();
        Shopts {
            dotglob: false, expand_aliases: false, extglob: false, globstar: false, inherit_errexit: false, nocaseglob: false, nocasematch: false,
            lastpipe: false, nullglob: false, promptvars: true, others,
        }
    }
}

impl Shopts {
    fn slot(&mut self, name: &str) -> Option<&mut bool> {
        Some(match name {
            "dotglob" => &mut self.dotglob,
            "expand_aliases" => &mut self.expand_aliases,
            "extglob" => &mut self.extglob,
            "globstar" => &mut self.globstar,
            "inherit_errexit" => &mut self.inherit_errexit,
            "nocaseglob" => &mut self.nocaseglob,
            "nocasematch" => &mut self.nocasematch,
            "lastpipe" => &mut self.lastpipe,
            "nullglob" => &mut self.nullglob,
            "promptvars" => &mut self.promptvars,
            _ => return None,
        })
    }
}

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
            if self.dispatch("cd", &[target], &crate::input::Input::none(), stdout, stderr) != 0 { return 1; }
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

    /// The command `tokens` with the alias its first word is in its place, where `shopt -s expand_aliases` has it.
    pub(super) fn unaliased(&self, tokens: &[Token]) -> Result<Option<Vec<Token>>, String> {
        let mut seen: Vec<&str> = Vec::new();
        let mut found: Option<Vec<Token>> = None;
        if !self.shopts.expand_aliases { return Ok(None); }
        loop {
            let Some(Token::Word(word)) = found.as_deref().unwrap_or(tokens).first() else { break };
            let Some((name, value)) = self.aliases.get_key_value(word).filter(|(name, _)| !seen.contains(&name.as_str())) else { break };
            let mut tokens = super::tokenize(value).into_iter().chain(found.as_deref().unwrap_or(tokens)[1..].iter().cloned()).collect::<Vec<_>>();
            if tokens.iter().any(|t| matches!(t, Token::Invalid | Token::Pipe | Token::AndIf | Token::OrIf | Token::Semi | Token::Newline | Token::Background)) {
                return Err(format!("alias {name}: one of several commands is not supported here: use a function"));
            }
            seen.push(name);
            found = Some(std::mem::take(&mut tokens));
        }
        Ok(found)
    }

    /// `alias` and `unalias`. As in a bash script, an alias is expanded only with `shopt -s expand_aliases`.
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

    /// `shopt [-pqsu] [-o] [name...]`. An option this shell does not have is refused, never ignored.
    pub(super) fn shopt(&mut self, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let flags = args.iter().take_while(|a| a.len() > 1 && a.starts_with('-') && *a != "--").count();
        let (flags, names) = args.split_at(flags);
        let names = &names[usize::from(names.first().is_some_and(|a| a == "--"))..];
        let has = |letter| flags.iter().any(|f| f.contains(letter));
        if let Some(letter) = flags.iter().flat_map(|f| f.chars().skip(1)).find(|c| !"pqsuo".contains(*c)) {
            let _ = writeln!(stderr, "sh: shopt: -{letter}: invalid option\nshopt: usage: shopt [-pqsu] [-o] [optname ...]");
            return 2;
        }
        if has('s') && has('u') {
            let _ = writeln!(stderr, "sh: shopt: cannot set and unset shell options simultaneously");
            return 1;
        }
        let of_set = has('o');
        let sets = has('s') || has('u');
        let mut all = if of_set { SET_OPTIONS.to_vec() } else { SHOPTS.iter().copied().chain(OTHER_SHOPTS.map(|(name, ..)| name)).collect() };
        if !of_set { all.sort_unstable(); }
        let names: Vec<&str> = if names.is_empty() { all } else { names.iter().map(String::as_str).collect() };
        let listed = args.len() == flags.len();
        let mut rc = 0;
        for name in names {
            let other = OTHER_SHOPTS.iter().position(|(other, ..)| !of_set && *other == name);
            let mut on = other.is_some_and(|at| self.shopts.others >> at & 1 == 1);
            if let Some(at) = other.filter(|_| sets && !listed && on != has('s')) {
                if OTHER_SHOPTS[at].2 {
                    self.shopts.others ^= 1 << at;
                } else {
                    let _ = writeln!(stderr, "sh: shopt: {name}: cannot be turned {} here", if on { "off" } else { "on" });
                    rc = 1;
                }
                continue;
            }
            let slot = if other.is_some() { Some(&mut on) } else if of_set { self.set_slot(name) } else { self.shopts.slot(name) };
            let Some(slot) = slot else {
                let _ = writeln!(stderr, "sh: shopt: {name}: invalid {}option name", if of_set { "" } else { "shell " });
                rc = 1;
                continue;
            };
            if sets && !listed {
                *slot = has('s');
                continue;
            }
            let on = *slot;
            if !listed && !on { rc = 1; }
            if has('q') || sets && on != has('s') { continue; }
            let _ = match (has('p'), of_set) {
                (true, true) => writeln!(stdout, "set {}o {name}", if on { '-' } else { '+' }),
                (true, false) => writeln!(stdout, "shopt -{} {name}", if on { 's' } else { 'u' }),
                (false, _) => writeln!(stdout, "{name:<20}\t{}", if on { "on" } else { "off" }),
            };
        }
        rc
    }

    /// The pattern as this shell's options have it match text.
    pub(super) fn pattern(&self, pattern: &str) -> crate::glob::Glob {
        crate::glob::Glob::extended(pattern, self.shopts.extglob).any_case(self.shopts.nocasematch)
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
            let _ = crate::access::set_mode(path, (if directory { 0o777 } else { 0o666 }) & !mask);
        }
    }

    /// What `touch`, `mkdir`, `tee` and `mkfifo` are about to make.
    pub(super) fn to_be_made(&self, command: &str, args: &[String]) -> Vec<String> {
        if self.umask.is_none() || !matches!(command, "touch" | "mkdir" | "tee" | "mkfifo" | "mknod") || args.iter().any(|a| a.starts_with("-m")) {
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
