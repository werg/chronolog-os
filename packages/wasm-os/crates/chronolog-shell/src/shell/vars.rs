//! Variables and their attributes: which of them a command gets, which stay as they are, and the
//! builtins that declare and remove them.
use crate::input::Input;
use super::builtins::{identifier, SET_OPTIONS};
use super::{quoted, tokenize, Shell, Token};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::rc::Rc;

/// What a variable's name can have besides its value. What the shell was started with has none.
#[derive(Clone, Copy)]
enum Mark {
    /// Set here and not exported: no command gets it.
    Hidden,
    /// Exported before it has a value.
    Later,
    Readonly,
    /// `declare -i`: what it is given is calculated.
    Integer,
    /// `declare -l`: what it is given gets small letters.
    Lower,
    /// `declare -u`: capitals.
    Upper,
    /// Declared, whether or not it has a value.
    Declared,
}

const MARKS: [Mark; 7] = [Mark::Hidden, Mark::Later, Mark::Readonly, Mark::Integer, Mark::Lower, Mark::Upper, Mark::Declared];

/// How many `declare -n` lead from one to the next before they count as a circle.
const MAX_REFERENCES: usize = 32;

#[derive(Clone, Default)]
pub struct Attributes {
    marks: [BTreeSet<String>; MARKS.len()],
    /// `declare -n`: the variable that each use of this one is about; empty before it has one.
    references: BTreeMap<String, String>,
}

/// The variables of a shell that starts with those of `env`. IFS is always the usual one, and set: a
/// script may keep it and put it back.
pub(super) fn first(mut env: Rc<BTreeMap<String, String>>) -> (Rc<BTreeMap<String, String>>, Rc<Attributes>) {
    Rc::make_mut(&mut env).insert("IFS".into(), super::expand::DEFAULT_IFS.into());
    let mut own = Attributes::default();
    own.marks[Mark::Hidden as usize].insert("IFS".into());
    (env, Rc::new(own))
}

/// What a `local` variable hides until its function returns.
#[derive(Clone)]
struct Outer {
    value: Option<String>,
    array: Option<BTreeMap<usize, String>>,
    assoc: Option<BTreeMap<String, String>>,
    marks: [bool; MARKS.len()],
    reference: Option<String>,
}

/// What ends with a function.
#[derive(Clone, Default)]
pub struct Scope {
    hides: BTreeMap<String, Outer>,
    /// `local -`: the options of `set` as they were.
    options: Option<[bool; SET_OPTIONS.len()]>,
}

/// `BASH_VERSION` and `BASH_VERSINFO`: the bash this shell is written after. As arrays, no command
/// gets them.
pub(super) fn version() -> BTreeMap<String, BTreeMap<usize, String>> {
    let array = |items: &[&str]| items.iter().map(|s| s.to_string()).enumerate().collect();
    [
        ("BASH_VERSION".to_string(), array(&["5.3.0(1)-release"])),
        ("BASH_VERSINFO".to_string(), array(&["5", "3", "0", "1", "release", "wasm32-unknown-wasi"])),
    ].into()
}

/// A word that assigns to an array: what is in the parentheses (`items`), or what one element gets.
pub(super) struct ArrayWord<'a> {
    name: &'a str,
    element: Option<&'a str>,
    append: bool,
    rhs: &'a str,
    items: Option<&'a str>,
}

pub(super) fn array_word(raw: &str) -> Option<ArrayWord<'_>> {
    // A key may have a `=` of its own
    let from = raw.find(['[', '=']).filter(|at| raw[*at..].starts_with('[')).and_then(|at| Some(at + super::expand::close_bracket(&raw[at..])?)).unwrap_or(0);
    let equals = from + raw[from..].find('=')?;
    let (lhs, rhs) = (&raw[..equals], &raw[equals + 1..]);
    let (lhs, append) = lhs.strip_suffix('+').map_or((lhs, false), |lhs| (lhs, true));
    let (name, element) = lhs.strip_suffix(']').and_then(|s| s.split_once('[')).map_or((lhs, None), |(name, key)| (name, Some(key)));
    let items = match element {
        Some(_) => None,
        None => Some(rhs.strip_prefix('(')?.strip_suffix(')')?),
    };
    identifier(name).then_some(ArrayWord { name, element, append, rhs, items })
}

/// A value as `declare -p` writes it, for a script to read again.
fn written(value: &str) -> String {
    if !value.contains(|c: char| c.is_control()) {
        return format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"").replace('$', "\\$").replace('`', "\\`"));
    }
    crate::format::shell_word(value)
}

impl Shell {
    fn marked(&self, mark: Mark, name: &str) -> bool {
        self.attributes.marks[mark as usize].contains(name)
    }

    fn mark(&mut self, mark: Mark, name: &str, on: bool) {
        if self.marked(mark, name) == on { return; }
        let names = &mut Rc::make_mut(&mut self.attributes).marks[mark as usize];
        if on { names.insert(name.into()); } else { names.remove(name); }
    }

    /// The variable that `name` stands for, where `declare -n` made it stand for another.
    pub(super) fn target(&self, name: &str) -> Option<String> {
        let references = &self.attributes.references;
        let mut found = references.get(name).filter(|target| !target.is_empty())?;
        for _ in 0..MAX_REFERENCES {
            match references.get(found).filter(|target| !target.is_empty()) {
                Some(next) => found = next,
                None => break,
            }
        }
        Some(found.clone())
    }

    pub(super) fn is_reference(&self, name: &str) -> bool {
        self.attributes.references.contains_key(name)
    }

    /// The variables a command gets.
    pub fn exported(&self) -> Rc<BTreeMap<String, String>> {
        let hidden = &self.attributes.marks[Mark::Hidden as usize];
        if !hidden.iter().any(|name| self.env.contains_key(name)) { return Rc::clone(&self.env); }
        Rc::new(self.env.iter().filter(|(k, _)| !hidden.contains(*k)).map(|(k, v)| (k.clone(), v.clone())).collect())
    }

    pub(super) fn is_exported(&self, name: &str) -> bool {
        self.env.contains_key(name) && !self.marked(Mark::Hidden, name)
    }

    pub(super) fn export(&mut self, name: &str, on: bool) {
        let set = self.env.contains_key(name);
        self.mark(Mark::Hidden, name, !on);
        self.mark(Mark::Later, name, on && !set);
    }

    /// Give a variable a value. The error says why it keeps its own.
    pub(super) fn assign(&mut self, name: &str, value: String) -> Result<(), String> {
        if self.attributes.references.get(name).is_some_and(String::is_empty) { return self.refer(name, &value); }
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        if self.is_readonly(name) { return Err(format!("{name}: {}", super::arith::READONLY)); }
        let value = self.calculated(name, value)?;
        if self.set_dynamic(name, &value) { return Ok(()); }
        if self.assocs.contains_key(name) {
            Rc::make_mut(&mut self.assocs).entry(name.into()).or_default().insert("0".into(), value);
        } else if self.arrays.contains_key(name) {
            Rc::make_mut(&mut self.arrays).entry(name.into()).or_default().insert(0, value);
        } else if Rc::make_mut(&mut self.env).insert(name.into(), value).is_none() {
            // A new variable is the shell's own, unless it was to be exported
            if self.marked(Mark::Later, name) { self.mark(Mark::Later, name, false); }
            else { self.mark(Mark::Hidden, name, !self.allexport); }
        }
        Ok(())
    }

    /// What `name` is given when `value` is assigned to it.
    fn calculated(&mut self, name: &str, value: String) -> Result<String, String> {
        if self.marked(Mark::Integer, name) { return self.calculate(&value).map(|n| n.to_string()).map_err(|e| format!("{value}: {e}")); }
        Ok(if self.marked(Mark::Upper, name) { value.to_uppercase() } else if self.marked(Mark::Lower, name) { value.to_lowercase() } else { value })
    }

    /// Whether `calculated` may give `name` something else than what is assigned.
    fn calculates(&self, name: &str) -> bool {
        [Mark::Integer, Mark::Lower, Mark::Upper].into_iter().any(|mark| self.marked(mark, name))
    }

    /// `-i`, `-l` and `-u`, and with `+` their end. Both cases at once are neither.
    fn mark_values(&mut self, name: &str, flags: &[String]) {
        let has = |sign, letter| flags.iter().any(|f| f.starts_with(sign) && f.contains(letter));
        for (letter, mark, other) in [('i', Mark::Integer, None), ('l', Mark::Lower, Some(('u', Mark::Upper))), ('u', Mark::Upper, Some(('l', Mark::Lower)))] {
            if has('-', letter) {
                self.mark(mark, name, !other.is_some_and(|(letter, _)| has('-', letter)));
                if let Some((_, other)) = other { self.mark(other, name, false); }
            }
            if has('+', letter) { self.mark(mark, name, false); }
        }
    }

    /// What `name+=value` assigns.
    pub(super) fn added(&self, name: &str, value: &str) -> String {
        let old = self.value_of(name);
        let target = self.target(name);
        if self.marked(Mark::Integer, target.as_deref().unwrap_or(name)) {
            format!("({}) + ({})", if old.is_empty() { "0" } else { &old }, if value.is_empty() { "0" } else { value })
        } else {
            format!("{old}{value}")
        }
    }

    /// As `assign`, and say why when it fails.
    pub(super) fn assign_or_say(&mut self, name: &str, value: String, stderr: &mut Vec<u8>) -> bool {
        let done = self.assign(name, value);
        if let Err(e) = &done { let _ = writeln!(stderr, "sh: {e}"); }
        done.is_ok()
    }

    pub(super) fn is_readonly(&self, name: &str) -> bool {
        self.marked(Mark::Readonly, name)
    }

    /// `declare -n name=target`
    fn refer(&mut self, name: &str, target: &str) -> Result<(), String> {
        if !target.is_empty() && !identifier(target) {
            return Err(format!("`{target}': a reference can only be to a variable's name"));
        }
        if target == name { return Err(format!("{name}: nameref variable self references not allowed")); }
        Rc::make_mut(&mut self.attributes).references.insert(name.into(), target.into());
        Ok(())
    }

    /// Set variables for one command (`A=1 cmd`), which gets them; what was there, to put back.
    pub(super) fn lend(&mut self, assigns: &[(String, String)], stderr: &mut Vec<u8>) -> Vec<(String, Option<String>, bool)> {
        let mut saved = Vec::new();
        for (name, value) in assigns {
            if self.is_readonly(name) {
                let _ = writeln!(stderr, "sh: {name}: readonly variable");
                continue;
            }
            let hidden = self.marked(Mark::Hidden, name);
            self.mark(Mark::Hidden, name, false);
            saved.push((name.clone(), Rc::make_mut(&mut self.env).insert(name.clone(), value.clone()), hidden));
        }
        saved
    }

    pub(super) fn give_back(&mut self, saved: Vec<(String, Option<String>, bool)>) {
        for (name, value, hidden) in saved.into_iter().rev() {
            self.mark(Mark::Hidden, &name, hidden);
            match value {
                Some(value) => { Rc::make_mut(&mut self.env).insert(name, value); }
                None => { Rc::make_mut(&mut self.env).remove(&name); }
            }
        }
    }

    /// A variable's value, or an array's first; empty when it has none.
    pub(super) fn value_of(&self, name: &str) -> Cow<'_, str> {
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        if let Some(value) = self.dynamic(name) { return Cow::Owned(value); }
        self.env.get(name)
            .or_else(|| self.arrays.get(name)?.get(&0))
            .or_else(|| self.assocs.get(name)?.get("0"))
            .map_or(Cow::Borrowed(""), |v| Cow::Borrowed(v))
    }

    /// `[[ -v name ]]` and `[[ -v name[key] ]]`
    pub(super) fn is_set(&mut self, word: &str) -> bool {
        // An array's name alone is its first element
        let (name, key) = word.strip_suffix(']').and_then(|s| s.split_once('[')).unwrap_or((word, "0"));
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        if let Some(assoc) = self.assocs.get(name) { return assoc.contains_key(key); }
        let Ok(index) = self.calculate(key) else { return false };
        match self.arrays.get(name) {
            Some(items) => {
                let last = items.last_key_value().map_or(0, |(&k, _)| k as i64 + 1);
                usize::try_from(if index < 0 { index + last } else { index }).is_ok_and(|i| items.contains_key(&i))
            }
            None => index == 0 && (self.env.contains_key(name) || self.dynamic(name).is_some()),
        }
    }

    pub(super) fn has_value(&self, name: &str) -> bool {
        self.env.contains_key(name) || self.arrays.contains_key(name) || self.assocs.contains_key(name)
    }

    /// Take a variable's value and whether it is exported away.
    pub(super) fn forget(&mut self, name: &str) {
        if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name); }
        if self.arrays.contains_key(name) { Rc::make_mut(&mut self.arrays).remove(name); }
        if self.assocs.contains_key(name) { Rc::make_mut(&mut self.assocs).remove(name); }
        for mark in MARKS.into_iter().filter(|mark| !matches!(mark, Mark::Readonly)) { self.mark(mark, name, false); }
        if self.is_reference(name) { Rc::make_mut(&mut self.attributes).references.remove(name); }
    }

    /// Keep a variable's value until the function that runs returns, and begin without one. False
    /// for a read-only one of the script itself; a calling function's own may be hidden.
    fn localize(&mut self, name: &str) -> bool {
        let Some(scope) = self.local_scopes.last() else { return true };
        if scope.hides.contains_key(name) { return true; }
        if self.is_readonly(name) && !self.local_scopes.iter().any(|scope| scope.hides.contains_key(name)) { return false; }
        let exported = self.is_exported(name);
        let outer = Outer {
            value: self.env.get(name).cloned(),
            array: self.arrays.get(name).cloned(),
            assoc: self.assocs.get(name).cloned(),
            marks: MARKS.map(|mark| self.marked(mark, name)),
            reference: self.attributes.references.get(name).cloned(),
        };
        if let Some(scope) = self.local_scopes.last_mut() { scope.hides.insert(name.into(), outer); }
        self.forget(name);
        self.mark(Mark::Readonly, name, false);
        // A local of an exported variable is exported too
        if exported { self.export(name, true); }
        true
    }

    pub(super) fn restore(&mut self, scope: Scope) {
        for (name, outer) in scope.hides {
            self.forget(&name);
            for (mark, on) in MARKS.into_iter().zip(outer.marks) { self.mark(mark, &name, on); }
            if let Some(target) = outer.reference { Rc::make_mut(&mut self.attributes).references.insert(name.clone(), target); }
            if let Some(value) = outer.value { Rc::make_mut(&mut self.env).insert(name, value); }
            else if let Some(array) = outer.array { Rc::make_mut(&mut self.arrays).insert(name, array); }
            else if let Some(assoc) = outer.assoc { Rc::make_mut(&mut self.assocs).insert(name, assoc); }
        }
        for (name, on) in SET_OPTIONS.iter().zip(scope.options.into_iter().flatten()) {
            if let Some(slot) = self.set_slot(name) { *slot = on; }
        }
    }

    /// Make `name` what `declare`'s flags say before `name=(...)` fills it; false when it cannot be.
    pub(super) fn prepare_array(&mut self, command: &str, flags: &[String], name: &str, stderr: &mut Vec<u8>) -> bool {
        let has = |letter| flags.iter().any(|f| f.starts_with('-') && f.contains(letter));
        // The builtin says why
        if self.is_local(command, has('g')) && !self.localize(name) { return false; }
        self.mark_values(name, flags);
        !has('A') || self.make_assoc(command, name, stderr)
    }

    fn is_local(&self, command: &str, global: bool) -> bool {
        command == "local" || matches!(command, "declare" | "typeset") && !global && !self.local_scopes.is_empty()
    }

    fn make_assoc(&mut self, command: &str, name: &str, stderr: &mut Vec<u8>) -> bool {
        if self.arrays.contains_key(name) {
            let _ = writeln!(stderr, "sh: {command}: {name}: cannot convert indexed to associative array");
            return false;
        }
        if !self.assocs.contains_key(name) {
            let value = if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name) } else { None };
            let assoc = value.map(|v| ("0".to_string(), v)).into_iter().collect();
            Rc::make_mut(&mut self.assocs).insert(name.into(), assoc);
        }
        true
    }

    fn make_array(&mut self, command: &str, name: &str, stderr: &mut Vec<u8>) -> bool {
        if self.assocs.contains_key(name) {
            let _ = writeln!(stderr, "sh: {command}: {name}: cannot convert associative to indexed array");
            return false;
        }
        if !self.arrays.contains_key(name) {
            let value = if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name) } else { None };
            Rc::make_mut(&mut self.arrays).insert(name.into(), value.into_iter().enumerate().collect());
        }
        true
    }

    /// The command that declares `name` as it is, as `declare -p` prints it; None when nothing did.
    fn declaration(&self, name: &str) -> Option<String> {
        let reference = self.attributes.references.get(name);
        let (kind, value) = if let Some(target) = reference {
            ("", Some(target).filter(|t| !t.is_empty()).map(|t| written(t)))
        } else if let Some(items) = self.arrays.get(name) {
            ("a", Some(format!("({})", items.iter().map(|(i, v)| format!("[{i}]={}", written(v))).collect::<Vec<_>>().join(" "))))
        } else if let Some(items) = self.assocs.get(name) {
            let key = |k: &str| if k.contains(|c: char| c.is_control()) || quoted(k) != k { written(k) } else { k.to_string() };
            ("A", Some(format!("({})", items.iter().map(|(k, v)| format!("[{}]={} ", key(k), written(v))).collect::<String>())))
        } else {
            ("", self.env.get(name).map(|v| written(v)))
        };
        if value.is_none() && reference.is_none() && !self.marked(Mark::Declared, name) && !self.marked(Mark::Later, name) { return None; }
        let exported = self.is_exported(name) || self.marked(Mark::Later, name);
        let flags = [("i", self.marked(Mark::Integer, name)), ("n", reference.is_some()), ("r", self.is_readonly(name)), ("x", exported), ("l", self.marked(Mark::Lower, name)), ("u", self.marked(Mark::Upper, name))];
        let flags: String = std::iter::once(kind).chain(flags.iter().filter(|(_, on)| *on).map(|(flag, _)| *flag)).collect();
        Some(format!("declare -{} {name}{}", if flags.is_empty() { "-" } else { &flags }, value.map(|v| format!("={v}")).unwrap_or_default()))
    }

    /// Every name that something was declared of.
    fn declared_names(&self) -> BTreeSet<&String> {
        self.env.keys().chain(self.arrays.keys()).chain(self.assocs.keys()).chain(self.attributes.references.keys())
            .chain(&self.attributes.marks[Mark::Declared as usize]).chain(&self.attributes.marks[Mark::Later as usize]).collect()
    }

    /// `declare -f` and `-F`: functions, as commands or by their names.
    fn declare_functions(&self, names: &[String], commands: bool, stdout: &mut Vec<u8>) -> i32 {
        let all: Vec<String> = if names.is_empty() { self.functions.keys().cloned().collect() } else { names.to_vec() };
        let mut rc = 0;
        for name in &all {
            let _ = match self.functions.get(name) {
                None => {
                    rc = 1;
                    Ok(())
                }
                Some(function) if commands => writeln!(stdout, "{}", super::syntax::definition(name, &function.body)),
                Some(_) if names.is_empty() => writeln!(stdout, "declare -f {name}"),
                Some(_) => writeln!(stdout, "{name}"),
            };
        }
        rc
    }

    /// `export`, `readonly`, `declare`, `typeset` and `local`.
    pub(super) fn declare(&mut self, command: &str, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let flags = args.iter().take_while(|a| a.len() > 1 && a.starts_with(['-', '+']) && *a != "--").count();
        let (flags, names) = args.split_at(flags);
        let names = &names[usize::from(names.first().is_some_and(|a| a == "--"))..];
        let has = |sign, letter| flags.iter().any(|f| f.starts_with(sign) && f.contains(letter));
        let known = match command {
            "export" => "fnp",
            "readonly" => "aAfp",
            _ => "aAfFgilnprtux",
        };
        if let Some(letter) = flags.iter().flat_map(|f| f.chars().skip(1)).find(|c| !known.contains(*c)) {
            let _ = writeln!(stderr, "sh: {command}: -{letter}: invalid option");
            return 2;
        }
        if command == "local" && self.local_scopes.is_empty() {
            let _ = writeln!(stderr, "sh: local: can only be used in a function");
            return 1;
        }
        if has('-', 'f') || has('-', 'F') {
            // Of a function's attributes there is the one that a shell this one starts has it as well
            if command == "export" && !names.is_empty() || has('-', 'x') {
                let mut rc = 0;
                for name in names {
                    if !self.functions.contains_key(name) {
                        let _ = writeln!(stderr, "sh: {command}: {name}: not a function");
                        rc = 1;
                    } else if has('-', 'n') {
                        Rc::make_mut(&mut self.exported_functions).remove(name);
                    } else {
                        Rc::make_mut(&mut self.exported_functions).insert(name.clone());
                    }
                }
                return rc;
            }
            if matches!(command, "export" | "readonly") || has('-', 'x') || has('-', 'r') || has('-', 't') { return 0; }
            return self.declare_functions(names, !has('-', 'F'), stdout);
        }
        let export = command == "export" && !has('-', 'n') || has('-', 'x');
        if names.is_empty() || has('-', 'p') && !matches!(command, "export" | "readonly") {
            if names.is_empty() && command == "local" { return 0; }
            let mut rc = 0;
            for name in names {
                match self.declaration(name) {
                    Some(line) => { let _ = writeln!(stdout, "{line}"); }
                    None => {
                        let _ = writeln!(stderr, "sh: {command}: {name}: not found");
                        rc = 1;
                    }
                }
            }
            if names.is_empty() {
                let wanted = |name: &str| (!export || self.is_exported(name) || self.marked(Mark::Later, name))
                    && (!(command == "readonly" || has('-', 'r')) || self.is_readonly(name))
                    && (!has('-', 'a') || self.arrays.contains_key(name)) && (!has('-', 'A') || self.assocs.contains_key(name))
                    && [('i', Mark::Integer), ('l', Mark::Lower), ('u', Mark::Upper)].into_iter().all(|(letter, mark)| !has('-', letter) || self.marked(mark, name)) && (command == "export" || !has('-', 'n') || self.is_reference(name));
                for name in self.declared_names().into_iter().filter(|name| wanted(name)) {
                    if let Some(line) = self.declaration(name) { let _ = writeln!(stdout, "{line}"); }
                }
            }
            return rc;
        }
        let local = self.is_local(command, has('-', 'g'));
        let unexport = command == "export" && has('-', 'n') || has('+', 'x');
        let refers = command != "export" && has('-', 'n');
        let mut rc = 0;
        for word in names {
            let (name, value) = word.split_once('=').map_or((word.as_str(), None), |(name, value)| (name, Some(value)));
            if command == "local" && word == "-" {
                let options = SET_OPTIONS.map(|name| self.set_slot(name).is_some_and(|slot| *slot));
                if let Some(scope) = self.local_scopes.last_mut() { scope.options.get_or_insert(options); }
                continue;
            }
            if !identifier(name) {
                let _ = writeln!(stderr, "sh: {command}: `{word}': not a valid identifier");
                rc = 1;
                continue;
            }
            // `export` and `readonly` on their own leave a local as it is
            if local && !self.localize(name) {
                let _ = writeln!(stderr, "sh: {command}: {name}: readonly variable");
                rc = 1;
                continue;
            }
            if refers {
                let old = self.is_reference(name).then(|| self.target(name)).flatten();
                let target = value.map(str::to_string).or(old).unwrap_or_default();
                self.forget(name);
                if let Err(e) = self.refer(name, &target) {
                    let _ = writeln!(stderr, "sh: {command}: {e}");
                    rc = 1;
                }
                continue;
            }
            if has('+', 'n') && self.is_reference(name) {
                let target = self.attributes.references.get(name).cloned().unwrap_or_default();
                self.forget(name);
                if !self.assign_or_say(name, target, stderr) { rc = 1; }
                continue;
            }
            let target = self.target(name);
            let name = target.as_deref().unwrap_or(name);
            if has('-', 'A') && !self.make_assoc(command, name, stderr) || has('-', 'a') && !self.make_array(command, name, stderr) {
                rc = 1;
                continue;
            }
            self.mark(Mark::Declared, name, true);
            self.mark_values(name, flags);
            if let Some(Err(e)) = value.map(|value| self.assign(name, value.to_string())) {
                let _ = writeln!(stderr, "sh: {command}: {e}");
                rc = 1;
                continue;
            }
            if export { self.export(name, true); }
            if unexport { self.export(name, false); }
            if command == "readonly" || has('-', 'r') { self.mark(Mark::Readonly, name, true); }
        }
        rc
    }

    /// `unset [-f|-v|-n] name...`, where a name may be an array's element.
    pub(super) fn unset(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let functions = args.first().is_some_and(|a| a == "-f");
        let mut rc = 0;
        for arg in args.iter().skip(usize::from(args.first().is_some_and(|a| matches!(a.as_str(), "-f" | "-v" | "-n" | "--")))) {
            if functions {
                if self.functions.contains_key(arg) { Rc::make_mut(&mut self.functions).remove(arg); }
                continue;
            }
            let element = arg.strip_suffix(']').and_then(|s| s.split_once('['));
            let name = element.map_or(arg.as_str(), |(name, _)| name);
            // `-n`: the reference itself goes
            let target = if args[0] == "-n" { None } else { self.target(name) };
            let name = target.as_deref().unwrap_or(name);
            if self.is_readonly(name) {
                let _ = writeln!(stderr, "sh: unset: {name}: cannot unset: readonly variable");
                rc = 1;
            } else if let Some((_, key)) = element {
                if self.assocs.contains_key(name) {
                    if let Some(assoc) = Rc::make_mut(&mut self.assocs).get_mut(name) { assoc.remove(key); }
                } else if self.arrays.contains_key(name) {
                    let index = self.calculate(key).ok();
                    if let Some(items) = Rc::make_mut(&mut self.arrays).get_mut(name) {
                        let last = items.last_key_value().map_or(0, |(&k, _)| k as i64 + 1);
                        if let Some(index) = index.and_then(|i| usize::try_from(if i < 0 { i + last } else { i }).ok()) { items.remove(&index); }
                    }
                } else if key == "0" {
                    self.forget(name);
                }
            } else if self.has_value(name) || self.declaration(name).is_some() {
                self.forget(name);
            } else if self.functions.contains_key(name) {
                Rc::make_mut(&mut self.functions).remove(name);
            }
        }
        rc
    }

    /// `name=(...)`, `name+=(...)`, `name[key]=value` and `name[key]+=value`; None for another word.
    pub(super) fn array_assign(&mut self, raw: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Option<i32> {
        let ArrayWord { name, element, append, rhs, items } = array_word(raw)?;
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        if self.is_readonly(name) {
            self.fail(1, &format!("{name}: readonly variable"), stderr);
            return Some(1);
        }
        let assoc = self.assocs.contains_key(name);
        if let Some(key) = element {
            let index = if assoc { None } else {
                let Some(index) = self.index(name, key, stdin, stderr) else { return Some(1) };
                Some(index)
            };
            let key = if assoc { self.expand_single(key, stdin, stderr) } else { String::new() };
            let mut value = self.expand_single(rhs, stdin, stderr);
            if self.calculates(name) {
                let old = match index {
                    Some(index) => self.arrays.get(name).and_then(|a| a.get(&index)),
                    None => self.assocs.get(name).and_then(|a| a.get(&key)),
                };
                if append && self.marked(Mark::Integer, name) { value = format!("({}) + ({value})", old.map_or("0", String::as_str)); }
                match self.calculated(name, value) {
                    Ok(number) => value = number,
                    Err(e) => {
                        self.fail(1, &e, stderr);
                        return Some(1);
                    }
                }
            }
            let append = append && !self.marked(Mark::Integer, name);
            match index {
                None => {
                    let slot = Rc::make_mut(&mut self.assocs).entry(name.into()).or_default().entry(key).or_default();
                    if append { slot.push_str(&value); } else { *slot = value; }
                }
                Some(index) => {
                    let scalar = if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name) } else { None };
                    let array = Rc::make_mut(&mut self.arrays).entry(name.into()).or_default();
                    if let Some(scalar) = scalar { array.entry(0).or_insert(scalar); }
                    if append { value.insert_str(0, array.get(&index).map_or("", String::as_str)); }
                    array.insert(index, value);
                }
            }
            return Some(self.exit_requested.unwrap_or(0));
        }
        let mut array = BTreeMap::new();
        let mut keyed = BTreeMap::new();
        if append {
            if assoc { keyed = self.assocs.get(name).cloned().unwrap_or_default(); }
            else if let Some(prev) = self.arrays.get(name) { array.clone_from(prev); }
            else if let Some(prev) = self.env.get(name) { array.insert(0, prev.clone()); }
        }
        let mut next = array.last_key_value().map_or(0, |(&key, _)| key.saturating_add(1));
        for item in tokenize(items?) {
            let word = match item {
                Token::Newline => continue,
                Token::Word(word) => word,
                _ => return Some(2),
            };
            // `[key]=value`
            let keyed_word = word.strip_prefix('[').and_then(|rest| rest.split_once("]="));
            if assoc {
                let Some((key, value)) = keyed_word else {
                    self.fail(1, &format!("{name}: {word}: must use subscript when assigning associative array"), stderr);
                    return Some(1);
                };
                let key = self.expand_single(key, stdin, stderr);
                let value = self.expand_single(value, stdin, stderr);
                keyed.insert(key, value);
            } else if let Some((key, value)) = keyed_word {
                let Some(index) = self.index(name, key, stdin, stderr) else { return Some(1) };
                let value = self.expand_single(value, stdin, stderr);
                array.insert(index, value);
                next = index.saturating_add(1);
            } else {
                let mut values = Vec::new();
                self.expand_word_into(&word, stdin, stderr, &mut values);
                for value in values {
                    array.insert(next, value);
                    next = next.saturating_add(1);
                }
            }
        }
        if self.calculates(name) {
            for value in array.values_mut().chain(keyed.values_mut()) {
                match self.calculated(name, std::mem::take(value)) {
                    Ok(number) => *value = number,
                    Err(e) => {
                        self.fail(1, &e, stderr);
                        return Some(1);
                    }
                }
            }
        }
        if assoc {
            Rc::make_mut(&mut self.assocs).insert(name.into(), keyed);
        } else {
            if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name); }
            Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        }
        Some(self.exit_requested.unwrap_or(0))
    }

    /// An indexed array's subscript; a negative one counts from the end.
    fn index(&mut self, name: &str, key: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Option<usize> {
        let index = self.arithmetic(key, stdin, stderr)?;
        let last = self.arrays.get(name).and_then(|a| a.last_key_value()).map_or(0, |(&k, _)| k as i64 + 1);
        let found = usize::try_from(if index < 0 { index + last } else { index }).ok();
        if found.is_none() { self.fail(1, &format!("{name}[{key}]: bad array subscript"), stderr); }
        found
    }

    /// The variables as `name=value` lines, as `set` without arguments lists them.
    pub(super) fn list_variables(&self, stdout: &mut Vec<u8>) {
        for (k, v) in self.env.iter() { let _ = writeln!(stdout, "{k}={}", quoted(v)); }
    }
}
